import {
  QUEUE_LIMIT_PER_TERMINAL,
  RECORD_LIMIT,
  REJECT_AGENT_RUNNING,
  REJECT_NO_AGENT,
  REJECT_PROMPT_CHANGED,
  SHELL_JOB_LIMIT,
  targetKey,
} from "./contracts.js";
import type {
  BindingScope,
  CardAction,
  CardResponse,
  DeliveryState,
  FeishuCard,
  HerdrPort,
  IncomingCardAction,
  IncomingText,
  PendingShellCommand,
  PersistedState,
  QueuedMessage,
  SendBehavior,
  SendResult,
  SessionController,
  SessionDeps,
  ShellJob,
  StatusSnapshot,
  Target,
  TerminalRef,
  TerminalSummary,
  ToastType,
  WorkspaceSummary,
} from "./contracts.js";
import { describeRisk } from "./shell.js";
import { createLiveReplies, isPromptState } from "./live-replies.js";
import { readHistory } from "./history.js";
import { logError, logInfo } from "./log.js";

// channel 负责外部输入校验；这里负责绑定、去重、转发和卡片动作。
// 持久化的永远是最后一次成功的 Binding。

/** 告诉用户丢了哪些排队消息时，每条取前面多少字。 */
const DROPPED_HEAD = 30;
/** 发完 Esc 之后，最多等几个轮询周期看当前轮次有没有被打断。 */
const INTERRUPT_WAIT_POLLS = 3;

function short(id: string): string {
  return `…${id.slice(-6)}`;
}

function logErr(scope: string, err: unknown, sensitive: readonly string[] = []): void {
  logError("session.failed", err, { scope }, sensitive);
}

function scopeKey(scope: BindingScope): string {
  return targetKey(scope.target);
}

/** 刚开出来的终端还没进快照时，用调用返回的句柄拼一个“启动中”的摘要。 */
function startingSummary(ref: TerminalRef, agent: string | null): TerminalSummary {
  return { paneKey: ref.paneKey, handle: ref.handle, title: agent ?? "shell", agent, state: null, stateStartedAt: null, lastAssistantMessage: null, tool: null, worktreeId: ref.worktreeId };
}

/** CLI 的错误详情压成一行、限长，用在给用户看的句子里。 */
function detailLine(detail: string): string {
  const line = detail.replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

function head(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > DROPPED_HEAD ? `${line.slice(0, DROPPED_HEAD)}…` : line;
}

function droppedText(dropped: readonly QueuedMessage[]): string {
  if (dropped.length === 0) return "";
  return `丢掉 ${dropped.length} 条排队消息：${dropped.map((q) => head(q.text)).join("｜")}`;
}

/** 一次发送给用户看的结论。 */
type Failure = Exclude<SendResult, { ok: true }>;

function outcomeText(result: SendResult): string {
  if (result.ok) return "herdr 已受理（非任务完成），进展将在回复卡显示。";
  switch (result.reason) {
    case "unknown": return "发送结果不确定，请到 herdr 核对，未自动重发";
    case "not_connected": return "herdr 未连接，消息未发送";
    case "prompt_blocked": return "agent 正在等待你处理提示，这条消息没有发出。请先处理提示，再重发。";
    case "not_found":
      return result.detail === REJECT_NO_AGENT
        ? "agent 已退出，这条消息没有发出。"
        : "当前终端不可用（不存在或已关闭），消息未发送，请重新选择终端。";
    case "rejected":
      return result.detail === REJECT_AGENT_RUNNING
        ? "终端里启动了 agent，这条消息没有发出，请重发。"
        : "herdr 拒绝了这条消息，消息未发送。";
  }
}

/** 排队消息没发出去时给用户看的原因。 */
function dropReason(result: Failure): string {
  if (result.reason === "unknown") return "不确定是否送达，请看终端";
  if (result.reason === "not_found") return result.detail === REJECT_NO_AGENT ? "agent 已退出" : "目标已不存在";
  return "herdr 拒绝了它";
}

const NOT_CONNECTED_TEXT = "herdr 未连接，消息未发送";

export async function createSession(deps: SessionDeps): Promise<SessionController> {
  const { ownerOpenId, store: storeDep, herdr, feishu, cards } = deps;
  const now = deps.now ?? Date.now;

  let state: PersistedState = await storeDep.load();
  let closed = false;
  /** startup() 的进度：herdr 还没有成功的快照时留在 pending，每次轮询再试。 */
  let startupState: "pending" | "running" | "done" = "pending";
  /** 按键串行：同一张卡上连着按，键要按顺序到终端。 */
  let keyWrite: Promise<unknown> = Promise.resolve();
  /** 正在出队的终端：轮次结束和启动可能同时触发，不能把队首发两次。 */
  const flushing = new Set<string>();
  /**
   * 正在发送的终端：CLI 调用没返回、interrupt 还在等，都算忙。第二条消息进队列。
   * 同步占位（在任何 await 之前），两个几乎同时到达的 handler 才不会都直发。
   */
  const sending = new Set<string>();
  /** 等下一个轮询周期的 Promise，close() 时全部结束，不能永远挂起。 */
  const pollWaiters = new Set<() => void>();
  /** 队首因为 not_connected 留在队里时，提示只发一次，避免每个轮询周期都发。 */
  const retryNotice = new Map<string, string>();

  function currentScope(): BindingScope | null {
    const binding = state.binding;
    const target = binding?.target;
    return !closed && binding && target ? { target, chatId: binding.chatId } : null;
  }

  function isCurrentScope(scope: BindingScope): boolean {
    const binding = state.binding;
    return !closed && binding !== null && binding.target !== null
      && targetKey(binding.target) === scopeKey(scope) && binding.chatId === scope.chatId;
  }

  /** 快照里某个 paneKey 的 agent 行；普通 shell 终端没有这一行。 */
  function rowOf(paneKey: string): TerminalSummary | null {
    for (const w of herdr.listWorkspaces()) {
      const found = w.agents.find((a) => a.paneKey === paneKey);
      if (found) return found;
    }
    return null;
  }

  /**
   * 绑定跟着终端走：终端被拖到别的 workspace 后，用快照里它此刻所在的 workspace 刷新绑定并落盘
   * （/shell 的 cwd 与 /new 都按绑定所在的 workspace 取）。handle 恒等于 terminal_id，不会变。
   * 返回应该用的 TerminalRef。
   */
  async function followTerminal(scope: BindingScope, fresh: TerminalSummary | null): Promise<TerminalRef> {
    const asRef = (t: Target): TerminalRef => ({ worktreeId: t.worktreeId, paneKey: t.paneKey, handle: t.handle });
    const binding = state.binding;
    const target = binding?.target;
    if (!binding || !target || target.paneKey !== scope.target.paneKey) return asRef(scope.target);
    if (!fresh?.worktreeId || fresh.worktreeId === target.worktreeId) return asRef(target);
    state.binding = { ...binding, target: { ...target, worktreeId: fresh.worktreeId } };
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save workspace follow", err);
    }
    return asRef(state.binding.target ?? target);
  }

  /** 核对绑定终端并让绑定跟上它所在的 workspace；getTerminalFresh 返回 null 表示终端不存在。 */
  async function verifyBound(scope: BindingScope): Promise<TerminalSummary | null> {
    const target = scope.target;
    const fresh = await herdr.getTerminalFresh({ worktreeId: target.worktreeId, paneKey: target.paneKey, handle: target.handle });
    await followTerminal(scope, fresh);
    return fresh;
  }

  const liveReplies = createLiveReplies({
    herdr,
    feishu,
    cards,
    now,
    // 轮次收尾的 finally 里会走到这里：卡片或提醒出错也不会把队列卡住。
    onTurnSettled: (scope) => flushQueue(scopeKey(scope)),
    onAgentLeft: (scope) => { void dropQueue(scopeKey(scope), "终端的 agent 已退出"); },
    live: state.liveRefresh,
  });
  // 上次绑定的终端要等飞书连上、startup() 核对过之后才开始跟进：
  // 太早绑定的话，回复卡会发到一个还没连上的飞书。

  // 写盘串行化：所有 save 经同一条 promise 链，避免并发交错。
  let saveChain: Promise<void> = Promise.resolve();
  // close() 等待后台任务；最终关闭期限由宿主负责。
  const pending = new Set<Promise<void>>();

  function enqueueSave(): Promise<void> {
    const op = saveChain.then(() => storeDep.save(state));
    saveChain = op.catch(() => undefined);
    return op;
  }

  function runBackground(work: Promise<void>, scope: string): void {
    const tracked = work.catch((err: unknown) => {
      logErr(scope, err);
    });
    pending.add(tracked);
    void tracked.finally(() => {
      pending.delete(tracked);
    });
  }

  async function safeSendText(chatId: string, text: string): Promise<void> {
    try {
      await feishu.sendText(chatId, text);
    } catch (err) {
      logErr(`sendText to ${short(chatId)}`, err, [text]);
    }
  }

  function toast(type: ToastType, content: string): CardResponse {
    return { toast: { type, content } };
  }

  /** 点卡的人必须在绑定所在的聊天里；还没有绑定时不限（channel 已校验是所有者的私聊）。 */
  function isBoundChat(chatId: string): boolean {
    return state.binding === null || state.binding.chatId === chatId;
  }

  /** 把一张已有的卡改成给定内容；失败只发一句文字。 */
  async function paintCard(chatId: string, messageId: string, card: FeishuCard, failText: string): Promise<boolean> {
    if (closed) return false;
    try {
      await feishu.updateCard(messageId, card);
      return true;
    } catch (err) {
      logErr(`updateCard ${short(messageId)}`, err);
      await safeSendText(chatId, failText);
      return false;
    }
  }

  /** 选择卡画在哪张卡上，这张卡就成为当前选择卡。它停在哪一层由卡上按钮自己带着。 */
  async function rememberPicker(messageId: string): Promise<void> {
    const binding = state.binding;
    if (!binding) return;
    state.binding = { ...binding, pickerMessageId: messageId };
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save picker level", err);
    }
  }

  /** 第一层：herdr session 列表。 */
  function herdrSessionCard(page: number, rev: number): FeishuCard {
    const connected = herdr.isReady();
    const boundId = state.binding?.target?.worktreeId;
    return cards.herdrSessionPicker({
      sessions: connected ? herdr.listSessions() : [],
      workspaces: connected ? herdr.listWorkspaces() : [],
      page,
      pickerRevision: rev,
      currentSession: boundId ? herdr.listWorkspaces().find((w) => w.id === boundId)?.session ?? null : null,
      connected,
    });
  }

  // 发出新的选择卡：revision +1，记录新 pickerMessageId。本条触发文本不转发。
  async function sendPicker(chatId: string, page = 0): Promise<void> {
    const nextRev = (state.binding?.pickerRevision ?? 0) + 1;
    const card = herdrSessionCard(page, nextRev);
    let messageId: string;
    try {
      messageId = await feishu.sendCard(chatId, card);
    } catch (err) {
      logErr(`sendCard to ${short(chatId)}`, err);
      return;
    }
    if (closed) return;
    state.binding = {
      chatId: state.binding?.chatId ?? chatId,
      openId: ownerOpenId,
      target: state.binding?.target ?? null,
      bindingRevision: state.binding?.bindingRevision ?? 0,
      pickerMessageId: messageId,
      pickerRevision: nextRev,
    };
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save picker state", err);
    }
  }

  /** 第一层：把点的那张卡画成 herdr session 列表（返回、刷新、翻页）。 */
  async function paintHerdrSessionPicker(chatId: string, messageId: string, page: number, rev: number): Promise<void> {
    const painted = await paintCard(chatId, messageId, herdrSessionCard(page, rev), "刷新失败：卡片更新失败");
    if (painted) await rememberPicker(messageId);
  }

  /** 第二层：把点的那张卡画成某个 session 里的 workspace 列表。session 已经不在跑了就回到 session 列表。 */
  async function paintWorkspacePicker(chatId: string, messageId: string, session: string, page: number, rev: number): Promise<void> {
    const connected = herdr.isReady();
    if (connected && !herdr.listSessions().includes(session)) {
      await paintHerdrSessionPicker(chatId, messageId, 0, rev);
      return;
    }
    const painted = await paintCard(chatId, messageId, cards.workspacePicker({
      session,
      workspaces: connected ? herdr.listWorkspaces().filter((w) => w.session === session) : [],
      page,
      pickerRevision: rev,
      currentWorktreeId: state.binding?.target?.worktreeId ?? null,
      connected,
      truncated: herdr.truncated(),
    }), "刷新失败：卡片更新失败");
    if (painted) await rememberPicker(messageId);
  }

  /**
   * 第三层：把点的那张卡画成某个 workspace 下的终端列表。要读一次终端列表，
   * 所以在后台跑，不在 3 秒的卡片回调里等它。
   */
  async function paintSessionPicker(chatId: string, workspaceId: string, messageId: string, rev: number): Promise<void> {
    const workspace = herdr.isReady() ? herdr.listWorkspaces().find((w) => w.id === workspaceId) ?? null : null;
    if (!workspace) {
      await safeSendText(chatId, herdr.isReady() ? "这个 workspace 已不可用，请重新打开选择卡。" : "herdr 未连接，读不了终端列表，请稍后刷新。");
      return;
    }
    let terminals: TerminalSummary[];
    try {
      terminals = await herdr.listTerminals(workspaceId);
    } catch (err) {
      logErr("listTerminals", err);
      await safeSendText(chatId, "终端列表读取失败，请稍后刷新。");
      return;
    }
    const painted = await paintCard(chatId, messageId, cards.sessionPicker({
      workspace,
      terminals,
      pickerRevision: rev,
      currentPaneKey: state.binding?.target?.paneKey ?? null,
      connected: true,
      truncated: herdr.truncated(),
    }), "刷新失败：卡片更新失败");
    if (painted) await rememberPicker(messageId);
  }

  async function sendNavigationCard(chatId: string, card: FeishuCard): Promise<void> {
    if (closed) return;
    await feishu.sendCard(chatId, card);
  }

  function workspaceOf(scope: BindingScope): WorkspaceSummary | null {
    return herdr.listWorkspaces().find((w) => w.id === scope.target.worktreeId) ?? null;
  }

  async function sendStatus(chatId: string): Promise<void> {
    const scope = currentScope();
    if (!scope) {
      await safeSendText(chatId, "当前未绑定终端，请先选择终端。");
      return;
    }
    if (!herdr.isReady()) {
      await safeSendText(chatId, "herdr 未连接，无法读取当前终端状态。");
      return;
    }
    try {
      const terminal = await verifyBound(scope);
      if (!herdr.isReady()) {
        await safeSendText(chatId, "herdr 未连接，无法读取当前终端状态。");
        return;
      }
      if (!terminal) {
        await safeSendText(chatId, "当前终端不可用（不存在或已关闭），请重新选择终端。");
        return;
      }
      await sendNavigationCard(chatId, cards.current({ terminal, workspace: workspaceOf(scope) }));
    } catch (err) {
      logErr("read status", err);
      await safeSendText(chatId, "状态读取失败，请稍后重试。");
    }
  }

  /** herdr 没有对话记录：/history 只给终端画面，没有“更早”可翻。 */
  async function sendHistory(chatId: string, more: boolean): Promise<void> {
    const scope = currentScope();
    if (!scope) {
      await safeSendText(chatId, "当前未绑定终端，请先选择终端。");
      return;
    }
    if (more) {
      await safeSendText(chatId, "herdr 没有对话记录，/history 显示的是终端画面，没有更早的内容。");
      return;
    }
    if (!herdr.isReady()) {
      await safeSendText(chatId, "herdr 未连接，历史未读取。");
      return;
    }
    try {
      const terminal = await verifyBound(scope);
      if (!terminal) {
        await safeSendText(chatId, "当前终端不可用（不存在或已关闭），无法读取历史。");
        return;
      }
      const page = await readHistory(herdr, terminal);
      await feishu.sendCard(chatId, cards.history({
        terminal, workspace: workspaceOf(scope), messages: page.messages, hasOlder: page.hasOlder, screen: page.screen,
      }));
    } catch (err) {
      // SDK/CLI 的错误对象可能带着终端内容：只记类型，不记原始消息。
      logInfo("session.history.failed", { errorType: err instanceof Error ? err.name : typeof err });
      await safeSendText(chatId, "历史读取或发送失败，请稍后重试。");
    }
  }

  /** 结果回传的正文上限。完整日志留在文件里，正文只给结论。 */
  const SHELL_LOG_TAIL = 3000;
  /** 轮询周期。只为了知道「结束了没有」，不需要更密；有任务在跑时才转。 */
  const SHELL_POLL_MS = deps.shellPollMs ?? 2000;
  let shellPoll: NodeJS.Timeout | null = null;
  let shellPolling = false;
  let shellSeq = 0;

  /**
   * 后台任务的默认工作目录：当前绑定终端此刻所在 workspace 的目录（终端被拖走后先让绑定跟上）。
   * 拿不到就退回进程目录，而不是猜一个可能不存在的路径。
   */
  async function resolveShellCwd(): Promise<string> {
    const scope = currentScope();
    if (!scope || !herdr.isReady()) return deps.defaultCwd;
    try {
      await verifyBound(scope);
    } catch (err) {
      logErr("verify before shell", err);
    }
    const target = state.binding?.target;
    if (!target) return deps.defaultCwd;
    return herdr.listWorkspaces().find((w) => w.id === target.worktreeId)?.directory ?? deps.defaultCwd;
  }

  /**
   * 只在有未结束的任务时轮询。命令跑在独立进程里，退出码写在文件里，
   * 所以本进程重启后照样能判定结果——这正是「重启 herdr」这类命令要的。
   */
  function ensureShellPoller(): void {
    if (closed || shellPoll || !state.shellJobs.some((j) => j.endedAt === null)) return;
    shellPoll = setInterval(() => { void pollShellJobs(); }, SHELL_POLL_MS);
    shellPoll.unref();
  }

  function stopShellPoller(): void {
    if (shellPoll) clearInterval(shellPoll);
    shellPoll = null;
  }

  async function pollShellJobs(): Promise<void> {
    if (closed || shellPolling) return;
    shellPolling = true;
    try {
      let changed = false;
      for (const job of [...state.shellJobs]) {
        if (job.endedAt !== null) continue;
        const next = await deps.shell.poll(job).catch((err: unknown) => {
          logErr("shell poll", err);
          return job;
        });
        if (next.endedAt === job.endedAt && next.exitCode === job.exitCode) continue;
        const index = state.shellJobs.findIndex((j) => j.id === job.id);
        if (index < 0) continue;
        state.shellJobs[index] = next;
        changed = true;
        if (next.endedAt !== null) await reportShellJob(next);
      }
      if (changed) await enqueueSave().catch((err) => logErr("save shell jobs", err));
      if (!state.shellJobs.some((j) => j.endedAt === null)) stopShellPoller();
    } finally {
      shellPolling = false;
    }
  }

  /** 结果用卡片：命令、目录、退出码、耗时和输出要一起看才有意义。 */
  async function sendShellResult(job: ShellJob): Promise<void> {
    const output = await deps.shell.readTail(job, SHELL_LOG_TAIL).catch(() => "");
    try {
      await feishu.sendCard(job.chatId, cards.shellResult({ job, output }));
    } catch (err) {
      logErr("shell result card", err);
      // 卡片发不出去也不能让结果消失：退回一条文字，至少把退出码说清楚。
      await safeSendText(job.chatId, `#${job.id} 结果卡片发送失败；退出码 ${job.exitCode ?? "未知"}，日志：${job.logPath}`).catch(() => undefined);
    }
  }

  async function reportShellJob(job: ShellJob): Promise<void> {
    if (job.notified || closed) return;
    job.notified = true;
    await sendShellResult(job);
  }

  async function startShellJob(chatId: string, command: string, cwd: string): Promise<void> {
    const id = `${now().toString(36)}-${++shellSeq}`;
    let job: ShellJob;
    try {
      job = await deps.shell.start({ id, command, cwd, chatId });
    } catch (err) {
      logErr("shell start", err, [command]);
      await safeSendText(chatId, "命令未能启动。");
      return;
    }
    state.shellJobs.push(job);
    if (state.shellJobs.length > SHELL_JOB_LIMIT) {
      // 只丢已经结束的记录。丢掉还在跑的，就等于永远收不到它的结果，
      // 也丢掉了它的 pid，进程从此没人管。
      const over = state.shellJobs.length - SHELL_JOB_LIMIT;
      const doomed = new Set(
        state.shellJobs.filter((j) => j.endedAt !== null).slice(0, over).map((j) => j.id),
      );
      state.shellJobs = state.shellJobs.filter((j) => !doomed.has(j.id));
    }
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save shell job", err);
    }
    logInfo("shell.started", { id, cwd, pid: job.pid });
    await safeSendText(chatId, `已启动 #${job.id}\n${command}\n工作目录：${cwd}\n结束时把结果发到这里；/shell log ${job.id} 看当前输出。`);
    ensureShellPoller();
    // 立刻看一次：大部分命令一秒内就结束了，没必要等一个轮询周期才回结果。
    void pollShellJobs();
  }

  async function handleShellCommand(chatId: string, rest: string): Promise<void> {
    if (rest === "") {
      await listShellJobs(chatId);
      return;
    }
    const [word, ...tail] = rest.split(/\s+/);
    if ((word === "log" || word === "kill") && tail.length === 1) {
      const job = state.shellJobs.find((j) => j.id === tail[0]);
      if (!job) {
        await safeSendText(chatId, `没有 #${tail[0]} 这条记录。发 /shell 看最近的任务。`);
        return;
      }
      if (word === "log") {
        await sendShellResult(job);
        return;
      }
      // 先确认一次死活：pid 可能早就被系统复用，不该对着一个陌生的进程组开枪。
      const settled = await deps.shell.poll(job).catch(() => job);
      const index = state.shellJobs.findIndex((j) => j.id === job.id);
      if (index >= 0) state.shellJobs[index] = settled;
      if (settled.endedAt !== null) {
        await enqueueSave().catch((err) => logErr("save shell kill", err));
        await safeSendText(chatId, `#${job.id} 已经结束了。`);
        return;
      }
      await deps.shell.kill(job).catch((err: unknown) => logErr("shell kill", err));
      await safeSendText(chatId, `已向 #${job.id} 发送终止信号。`);
      void pollShellJobs();
      return;
    }
    const cwd = await resolveShellCwd();
    const risk = describeRisk(rest);
    if (risk) {
      const pending: PendingShellCommand = { id: `${now().toString(36)}-p${++shellSeq}`, command: rest, cwd, chatId, risk, at: now() };
      state.shellPending = pending;
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save shell pending", err);
      }
      try {
        await feishu.sendCard(chatId, cards.shellConfirm({ pending, connected: herdr.isReady() }));
      } catch (err) {
        logErr("shell confirm card", err);
        await safeSendText(chatId, "确认卡发送失败，命令未执行。");
      }
      return;
    }
    await startShellJob(chatId, rest, cwd);
  }

  async function listShellJobs(chatId: string): Promise<void> {
    const recent = state.shellJobs.slice(-5).reverse();
    const usage = "用法：/shell <命令>｜/shell log <id>｜/shell kill <id>";
    if (recent.length === 0) {
      await safeSendText(chatId, `还没有 shell 任务。\n${usage}`);
      return;
    }
    const lines = recent.map((j) => {
      const status = j.endedAt === null ? "运行中" : j.exitCode === null ? "已结束（无退出码）" : `退出码 ${j.exitCode}`;
      return `#${j.id} ${status}｜${j.command.replace(/\s+/g, " ").slice(0, 60)}`;
    });
    await safeSendText(chatId, `最近 ${recent.length} 条：\n${lines.join("\n")}\n\n${usage}`);
  }

  async function handleShellConfirm(evt: IncomingCardAction, id: string, approve: boolean): Promise<CardResponse> {
    const pending = state.shellPending;
    if (!pending || pending.id !== id) return toast("info", "这条确认已失效");
    if (evt.chatId !== pending.chatId) return toast("error", "无操作权限");
    state.shellPending = null;
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save shell pending clear", err);
    }
    if (!approve) {
      await safeSendText(pending.chatId, "已取消，未执行。");
      return toast("success", "已取消");
    }
    runBackground(startShellJob(pending.chatId, pending.command, pending.cwd), "shell_confirm");
    return toast("loading", "正在执行…");
  }

  const BEHAVIOR_LABEL: Record<SendBehavior, string> = {
    queue: "排队（本轮结束后再发）",
    steer: "插入（直接发到正在跑的终端）",
    interrupt: "打断（先发 Esc，轮次停下后再发；没停下就排队）",
  };

  /** /behavior 切换忙时处置方式；/queue 查看或清空队列。都是本地命令，不产生 agent turn。 */
  async function handleQueueCommands(chatId: string, command: "/behavior" | "/queue", args: string[]): Promise<void> {
    if (command === "/behavior") {
      if (args.length === 0) {
        const lines = (Object.keys(BEHAVIOR_LABEL) as SendBehavior[])
          .map((k) => `${k === state.sendBehavior ? "**→**" : "　"} \`${k}\` ${BEHAVIOR_LABEL[k]}`)
          .join("\n");
        await safeSendText(chatId, `忙时新消息的处理方式：\n${lines}\n\n用 /behavior queue|steer|interrupt 切换。`);
        return;
      }
      const value = args[0];
      if (value !== "queue" && value !== "steer" && value !== "interrupt") {
        await safeSendText(chatId, "用法：/behavior queue|steer|interrupt");
        return;
      }
      state.sendBehavior = value;
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save send behavior", err);
      }
      await safeSendText(chatId, `已切换为：${BEHAVIOR_LABEL[value]}`);
      return;
    }

    const key = state.binding?.target ? targetKey(state.binding.target) : null;
    if (!key) {
      await safeSendText(chatId, "当前未绑定终端，没有队列。");
      return;
    }
    if (args[0] === "clear") {
      const removed = state.queue[key]?.length ?? 0;
      delete state.queue[key];
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save queue clear", err);
      }
      await safeSendText(chatId, `已清空 ${removed} 条排队消息。`);
      return;
    }
    if (args.length > 0) {
      await safeSendText(chatId, "用法：/queue 或 /queue clear");
      return;
    }
    const queue = state.queue[key] ?? [];
    if (queue.length === 0) {
      await safeSendText(chatId, `队列为空。当前方式：${BEHAVIOR_LABEL[state.sendBehavior]}`);
      return;
    }
    const lines = queue
      .map((q, i) => `${i + 1}. ${q.text.replace(/\s+/g, " ").slice(0, 80)}`)
      .join("\n");
    await safeSendText(chatId, `排队中 ${queue.length} 条（本轮结束后逐条发送）：\n${lines}\n\n用 /queue clear 清空。`);
  }

  async function enqueueMessage(key: string, text: string): Promise<{ ok: true; depth: number } | { ok: false; reason: "full" }> {
    const list = state.queue[key] ?? (state.queue[key] = []);
    if (list.length >= QUEUE_LIMIT_PER_TERMINAL) return { ok: false, reason: "full" };
    list.push({ id: `q-${now()}-${list.length}`, text, at: now() });
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save queue", err, [text]);
    }
    return { ok: true, depth: list.length };
  }

  /** 终端的排队消息不会再发了：清掉，并告诉用户丢了哪些。 */
  async function dropQueue(key: string, reason: string): Promise<void> {
    const dropped = state.queue[key];
    if (!dropped || dropped.length === 0) return;
    delete state.queue[key];
    delete state.inFlight[key];
    retryNotice.delete(key);
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save queue drop", err);
    }
    const chatId = state.binding?.chatId;
    if (chatId) await safeSendText(chatId, `${reason}，${droppedText(dropped)}。`);
  }

  /**
   * 绑定的终端保不住了：清掉绑定和它的队列，回选择卡并说明原因。
   * expected 非空时只在当前绑定仍是这个终端时才动：关一个终端期间切到了别的，不能误伤那一个。
   */
  async function loseBinding(cause: string, expected?: Target): Promise<void> {
    const binding = state.binding;
    const target = binding?.target;
    if (!binding || !target) return;
    if (expected && targetKey(target) !== targetKey(expected)) return;
    const key = targetKey(target);
    const dropped = state.queue[key] ?? [];
    liveReplies.bind(null);
    delete state.queue[key];
    delete state.inFlight[key];
    retryNotice.delete(key);
    state.binding = { ...binding, target: null, bindingRevision: binding.bindingRevision + 1 };
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save lost binding", err);
    }
    const lost = droppedText(dropped);
    await safeSendText(binding.chatId, `${cause}，已解除绑定${lost ? `，${lost}` : ""}。请重新选择终端。`);
    await sendPicker(binding.chatId);
  }

  function flushQueue(key: string): void {
    if (closed || flushing.has(key) || sending.has(key) || !herdr.isReady()) return;
    flushing.add(key);
    runBackground(flushQueueOnce(key).finally(() => flushing.delete(key)), "queue_flush");
  }

  /**
   * 每个成功的轮询周期调用一次：绑定终端空闲（不忙、队列非空）时就推进一次。
   * 切走再切回、轮次收尾时核对失败、队首被拒之后，队列靠它自己继续走。
   * unknown 的那条已经移出队列，这里不会把没把握的消息重发。
   */
  function pumpQueue(): void {
    if (closed || !herdr.isReady()) return;
    const scope = currentScope();
    if (!scope) return;
    const key = scopeKey(scope);
    const queue = state.queue[key];
    if (!queue || queue.length === 0) return;
    if (sending.has(key) || flushing.has(key)) return;
    if (liveReplies.isBusy(scope)) return;
    // 只有轮次确实结束了才推进：blocked 时排队的消息会被 herdr 拒掉，启动中的 agent 是 working。
    if (rowOf(scope.target.paneKey)?.state !== "done") return;
    flushQueue(key);
  }

  /** 发送前把队首移出队列、记为在途并落盘。返回 false 表示队首已经不是那一条（被清空或换了），不要发。 */
  async function claimInFlight(key: string, expected: QueuedMessage): Promise<boolean> {
    const queue = state.queue[key];
    if (!queue || queue[0]?.id !== expected.id) return false;
    queue.shift();
    if (queue.length === 0) delete state.queue[key];
    retryNotice.delete(key);
    state.inFlight[key] = expected;
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save in-flight", err, [expected.text]);
    }
    return true;
  }

  /** 确定没送达：把在途记录放回队首，下次再试。 */
  function restoreInFlight(key: string, message: QueuedMessage): void {
    delete state.inFlight[key];
    const queue = state.queue[key] ?? (state.queue[key] = []);
    queue.unshift(message);
  }

  /** 留在队首等下次：提示只发一次，别让每个轮询周期都推一条。 */
  async function notifyQueueRetry(chatId: string, key: string, message: QueuedMessage, reason: string): Promise<void> {
    logInfo("session.queue.flush.retry", { key: short(key), reason });
    if (retryNotice.get(key) === message.id) return;
    retryNotice.set(key, message.id);
    await safeSendText(chatId, `排队的消息还没发出：${reason}。仍保留在队列中，稍后自动再试；/queue 可查看或清空。`);
  }

  /**
   * 把队列里的第一条发出去，一次只发一条：让每条排队的消息都被单独的轮次承接。
   * 发送前先把队首移出队列、记为在途并落盘——发送途中进程退出，重启后才不会把它再发一遍。
   * 发不出去的按结果处置：确定没送达的回到队首，其余移出队列并告诉用户。
   */
  async function flushQueueOnce(key: string): Promise<void> {
    const queue = state.queue[key];
    const target = state.binding?.target;
    if (!queue || queue.length === 0 || !target || targetKey(target) !== key) return;
    const chatId = state.binding?.chatId ?? "";
    const next = queue[0]!;
    const snapshot: BindingScope = { target, chatId };
    let fresh: TerminalSummary | null = null;
    let verified = true;
    try {
      fresh = await verifyBound(snapshot);
    } catch (err) {
      logErr("verify before flush", err);
      verified = false;
    }
    const scope = currentScope();
    // 等核对的时候绑定可能换了、队列被清空或被换了队首。
    if (!scope || scopeKey(scope) !== key) return;
    if (state.queue[key]?.[0]?.id !== next.id) return;
    if (sending.has(key) || liveReplies.isBusy(scope)) return;

    if (!herdr.isReady() || !verified) {
      // 消息还没发出去，留在队首。
      await notifyQueueRetry(chatId, key, next, "herdr 暂时不可用");
      return;
    }
    if (!fresh) {
      // 绑定保不住：loseBinding 会连队列一起清掉，并告诉用户。
      await loseBinding("绑定的终端已不存在（herdr 可能重启过）", target);
      return;
    }
    if (fresh.state === null) {
      // 终端只剩普通 shell：agent 已经退出。排队消息是给 agent 的，不能当命令写进 shell。
      await notifyQueueRetry(chatId, key, next, "这个终端已经没有 agent 了，请重新选择");
      return;
    }
    // 还在轮次里（含启动中、等人处理）：等下一次 pumpQueue，不往里写。
    if (fresh.state !== "done") return;

    // 占住发送位：出队和直发共用它，出队进行中来的新消息进队列，不和出队同时发出。
    sending.add(key);
    try {
      if (!(await claimInFlight(key, next))) return;
      const live = currentScope();
      if (!live || scopeKey(live) !== key) {
        restoreInFlight(key, next);
        await enqueueSave().catch((err) => logErr("save queue restore", err));
        return;
      }
      // 登记在发送之前：发送返回前会先轮询一次，回来再登记就晚了。
      liveReplies.markSent(live);
      let result: SendResult;
      try {
        const ref = await followTerminal(live, fresh);
        result = await herdr.send(ref, next.text, "agent");
      } catch (err) {
        logErr("queue flush send", err, [next.text]);
        result = { ok: false, reason: "unknown" };
      }
      delete state.inFlight[key];
      // ok、unknown 都留着 markSent：unknown 可能已经送达，等快照或兜底收尾；其余确定没开新轮次，撤销。
      if (!result.ok && result.reason !== "unknown") liveReplies.unmarkSent(live);

      if (result.ok) {
        logInfo("session.queue.flushed", { key: short(key), remaining: state.queue[key]?.length ?? 0 });
        await enqueueSave().catch((err) => logErr("save queue after flush", err));
        return;
      }
      // herdr 在写入任何字节之前拒绝（没连上、agent 在等提示）：确定没送达，放回队首等下次。
      if (result.reason === "not_connected" || result.reason === "prompt_blocked") {
        restoreInFlight(key, next);
        await enqueueSave().catch((err) => logErr("save queue restore", err));
        await notifyQueueRetry(chatId, key, next, result.reason === "prompt_blocked" ? "agent 正在等待你处理提示" : "herdr 暂时不可用");
        return;
      }
      await enqueueSave().catch((err) => logErr("save queue after flush", err));
      retryNotice.delete(key);
      logInfo("session.queue.flush.dropped", { key: short(key), reason: result.reason });
      // rejected、not_found、unknown 都移出队列。unknown 不能证明没送达，绝不能留在队首重发。
      await safeSendText(chatId, `排队消息「${head(next.text)}」没有发出（${dropReason(result)}）。`);
    } finally {
      sending.delete(key);
    }
  }

  /** 状态页：只读，不改绑定。herdr、宿主机、终端三层一起看。 */
  async function sendOverview(chatId: string): Promise<void> {
    let status: StatusSnapshot;
    try {
      status = await herdr.readStatus();
    } catch (err) {
      logErr("overview", err);
      await safeSendText(chatId, "状态读取失败，请稍后重试。");
      return;
    }
    const bound = state.binding?.target ?? null;
    await sendNavigationCard(
      chatId,
      cards.overview({
        workspaces: herdr.listWorkspaces(),
        currentPaneKey: bound?.paneKey ?? null,
        boundWorktreeId: bound?.worktreeId ?? null,
        boundChatId: state.binding?.chatId ?? null,
        status,
      }),
    );
  }

  async function navigate(chatId: string, destination: "sessions" | "status" | "overview" | "history" | "help" | "commands"): Promise<void> {
    switch (destination) {
      case "sessions": return sendPicker(chatId);
      case "overview": return sendOverview(chatId);
      case "status": return sendStatus(chatId);
      case "history": return sendHistory(chatId, false);
      case "help":
      case "commands": return sendNavigationCard(chatId, cards.help({ commands: destination === "commands" }));
    }
  }

  /** 内存里的去重表也要封顶：只在落盘时裁剪会让长时间运行越走越慢。 */
  function trimInMemory(): void {
    const deliveries = Object.keys(state.deliveries);
    if (deliveries.length > RECORD_LIMIT) {
      for (const key of deliveries.slice(0, deliveries.length - RECORD_LIMIT)) delete state.deliveries[key];
    }
    if (state.notified.length > RECORD_LIMIT) state.notified.splice(0, state.notified.length - RECORD_LIMIT);
  }

  /** 记下投递结果。 */
  function recordDelivery(messageId: string, result: SendResult): string {
    const delivery: DeliveryState = result.ok ? "accepted" : result.reason === "unknown" ? "unknown" : "rejected";
    state.deliveries[messageId] = { state: delivery, at: now() };
    trimInMemory();
    return result.ok ? "accepted" : result.reason;
  }

  /** 等到下一个轮询周期；close() 时立刻结束，不能永远挂起。 */
  function nextPoll(): Promise<void> {
    return new Promise((resolve) => {
      const finish = (): void => {
        pollWaiters.delete(finish);
        off();
        resolve();
      };
      const off = herdr.onPoll(finish);
      pollWaiters.add(finish);
    });
  }

  /** Esc 之后核对的结果：打断了、还在跑、agent 已经不在了（终端消失，或只剩 shell）。 */
  type InterruptOutcome = { kind: "interrupted" } | { kind: "working" } | { kind: "gone"; vanished: boolean };

  /**
   * Esc 能不能打断当前轮次取决于 agent。发完 Esc 之后每个轮询周期核对一次，最多等 3 个周期：
   * 状态离开 working 才算生效。核对不出结果也算没生效；终端消失、或者只剩普通 shell（agent 退出）
   * 都不能算打断成功：前者要解绑，后者再发就会把消息当成 shell 命令执行。
   */
  async function waitInterrupt(target: TerminalRef): Promise<InterruptOutcome> {
    for (let i = 0; i < INTERRUPT_WAIT_POLLS; i++) {
      let fresh: TerminalSummary | null = null;
      let ok = true;
      try {
        fresh = await herdr.getTerminalFresh(target);
      } catch (err) {
        logErr("verify interrupt", err);
        ok = false;
      }
      if (ok) {
        if (fresh === null) return { kind: "gone", vanished: true };
        if (fresh.state === null) return { kind: "gone", vanished: false };
        if (fresh.state !== "working") return { kind: "interrupted" };
      }
      if (i < INTERRUPT_WAIT_POLLS - 1) await nextPoll();
    }
    return { kind: "working" };
  }

  async function handleText(msg: IncomingText): Promise<void> {
    try {
      await routeText(msg);
    } catch (err) {
      // 没有这一层，handler 抛错就等于消息凭空消失：用户看不到任何回应。
      logErr(`handleText ${short(msg.messageId)}`, err, [msg.text]);
      await safeSendText(msg.chatId, "处理这条消息时出错，未发送，请稍后重试。");
    }
  }

  async function routeText(msg: IncomingText): Promise<void> {
    if (closed) {
      logInfo("session.message.ignored", { messageId: msg.messageId, reason: "closed" });
      return;
    }
    // 去重放在入口：未绑定/命令这些不转发的消息也要记一笔，
    // 否则重投后已绑定，它们会被当成普通提示词转给终端。
    if (state.deliveries[msg.messageId]) {
      logInfo("session.message.ignored", { messageId: msg.messageId, reason: "duplicate", deliveryState: state.deliveries[msg.messageId]?.state });
      return;
    }
    const consume = async (): Promise<void> => {
      state.deliveries[msg.messageId] = { state: "rejected", at: now() };
      try {
        logInfo("session.consume.started", { messageId: msg.messageId });
        await enqueueSave();
        logInfo("session.consume.succeeded", { messageId: msg.messageId });
      } catch (err) {
        logErr("save consumed", err);
      }
    };
    const cmd = msg.text.trim();
    const [first, ...args] = cmd.split(/\s+/);
    if (first === "/help" || first === "/history") {
      logInfo("session.routed", { messageId: msg.messageId, action: first === "/help" ? "help" : "history" });
      await consume();
      if (first === "/help") {
        if (args.length) await safeSendText(msg.chatId, "用法：/help");
        else await navigate(msg.chatId, "help");
      } else if (!args.length || (args.length === 1 && args[0] === "more")) {
        await sendHistory(msg.chatId, args.length === 1);
      } else await safeSendText(msg.chatId, "用法：/history 或 /history more");
      return;
    }
    if (first === "/behavior" || first === "/queue") {
      await consume();
      await handleQueueCommands(msg.chatId, first, args);
      return;
    }
    if (first === "/shell") {
      await consume();
      // 命令原样取用：`/shell` 之后到行尾都是命令，不按空格切词，
      // 否则引号、管道、重定向都会被切碎。
      await handleShellCommand(msg.chatId, cmd.slice(first.length).trim());
      return;
    }
    if (cmd === "/sessions" || cmd === "/status" || cmd === "/overview") {
      const action = cmd === "/sessions" ? "picker" : cmd === "/overview" ? "overview" : "status";
      logInfo("session.routed", { messageId: msg.messageId, action });
      await consume();
      await navigate(msg.chatId, action === "picker" ? "sessions" : action === "overview" ? "overview" : "status");
      return;
    }
    if (first === "/new") {
      await consume();
      await handleNewWorkspace(msg.chatId, cmd.slice(first.length).trim());
      return;
    }
    if (first === "/close") {
      await consume();
      if (cmd !== "/close") await safeSendText(msg.chatId, "用法：/close");
      else await handleClose(msg.chatId);
      return;
    }
    const target = state.binding?.target;
    if (!target) {
      logInfo("session.routed", { messageId: msg.messageId, action: "picker", reason: "unbound" });
      await consume();
      await sendPicker(msg.chatId);
      return;
    }
    // 同一原子快照的目标：此后不再重新读取绑定。
    const targetScope = currentScope();
    if (!targetScope) return;
    const targetChatId = msg.chatId;
    const body = msg.text;
    const key = scopeKey(targetScope);
    // 同步占位（在第一个 await 之前）：两个几乎同时到达的 handler 不会都直发；
    // 抢不到发送位就当成忙，第二条进队列。
    const claimedSend = !sending.has(key);
    if (claimedSend) sending.add(key);
    try {
      logInfo("session.routed", { messageId: msg.messageId, action: "forward", key: short(key), herdrReady: herdr.isReady() });
      state.deliveries[msg.messageId] = { state: "claimed", at: now() };
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save claim", err);
      }
      const reject = async (): Promise<void> => {
        state.deliveries[msg.messageId] = { state: "rejected", at: now() };
        await enqueueSave().catch((err) => logErr("save rejected", err));
      };
      if (!herdr.isReady()) {
        await reject();
        await safeSendText(targetChatId, NOT_CONNECTED_TEXT);
        return;
      }

      // 发送前核对终端还在不在、在哪个 workspace：herdr 重启后旧的 terminal_id 已不存在，agent 退出后终端只剩 shell。
      let fresh: TerminalSummary | null = null;
      let verified = true;
      try {
        fresh = await verifyBound(targetScope);
      } catch (err) {
        logErr("verify terminal", err);
        verified = false;
      }
      if (!herdr.isReady()) {
        await reject();
        await safeSendText(targetChatId, NOT_CONNECTED_TEXT);
        return;
      }
      if (!verified) {
        await reject();
        await safeSendText(targetChatId, "核对终端状态失败，消息未发送，请稍后重试。");
        return;
      }
      if (!fresh) {
        await reject();
        await loseBinding("绑定的终端已不存在（herdr 可能重启过）", target);
        return;
      }
      const sendRef = await followTerminal(targetScope, fresh);
      // 发给谁由这里按意图决定：终端有 agent 就发给 agent，否则是 shell 命令。
      const as = fresh.state === null ? "shell" : "agent";
      // 终端忙的时候，按用户选的行为处理：排队；直接发（steer）；或先发 Esc 再发（interrupt）。
      // 忙闲以本进程看到的快照和发送为准：那也是“轮次结束”能对上的依据。上一条还在发送中也算忙。
      // 启动中的 agent 还在初始化：不论选的是哪种方式，都排队等它就绪。
      const starting = fresh.starting === true;
      const busy = liveReplies.isBusy(targetScope) || !claimedSend;
      const behavior = state.sendBehavior;
      const interrupting = busy && !starting && behavior === "interrupt";
      let result: SendResult | null = null;
      let queueInstead = starting || (busy && behavior === "queue");
      if (interrupting) {
        // 单独发一个 Esc，再核对是否停下，最后才发新消息：新消息不会被一起打断，也不绕过 blocked 检查。
        let esc: SendResult;
        try {
          esc = await herdr.sendKey(sendRef, "esc", { kind: "interrupt" });
        } catch (err) {
          logErr(`interrupt ${short(key)}`, err);
          esc = { ok: false, reason: "unknown" };
        }
        if (!esc.ok) logInfo("session.interrupt.esc.failed", { key: short(key), reason: esc.reason });
        const outcome = await waitInterrupt(sendRef);
        if (!isCurrentScope(targetScope)) {
          await reject();
          if (!closed) await safeSendText(targetChatId, "绑定已切换：此消息未发送，请重发。");
          return;
        }
        if (outcome.kind === "gone") {
          // 终端不见了、或者 agent 已经退出：都不能当作打断成功，再发就会写进别的上下文。
          await reject();
          if (outcome.vanished) await loseBinding("绑定的终端已不存在（herdr 可能重启过）", target);
          else await safeSendText(targetChatId, "agent 已退出，消息未发送。");
          return;
        }
        if (outcome.kind === "interrupted") {
          liveReplies.markSent(targetScope);
          try {
            result = await herdr.send(sendRef, body, "agent");
          } catch (err) {
            logErr(`send to ${short(key)}`, err, [body]);
            result = { ok: false, reason: "unknown" };
          }
        } else {
          // 打断没生效：这时候把消息发进去只会被当成对当前轮次的追加，改成本轮结束后再发。
          queueInstead = true;
        }
      }
      if (queueInstead) {
        const queued = await enqueueMessage(key, body);
        if (!queued.ok) {
          await reject();
          await safeSendText(targetChatId, `队列已满（上限 ${QUEUE_LIMIT_PER_TERMINAL} 条），本条未加入。先发 /queue 查看或清空。`);
          return;
        }
        state.deliveries[msg.messageId] = { state: "accepted", at: now() };
        await enqueueSave().catch((err) => logErr("save queued delivery", err));
        logInfo("session.forward.queued", { messageId: msg.messageId, key: short(key), depth: queued.depth });
        if (isCurrentScope(targetScope)) {
          await safeSendText(targetChatId, interrupting
            ? "打断没有生效，已排队，本轮结束后发送。"
            : starting
              ? `agent 还在启动，已排队（第 ${queued.depth} 条），就绪后发送。发 /queue 可查看。`
              : `已排队（第 ${queued.depth} 条），本轮结束后发送。发 /queue 可查看。`);
        }
        return;
      }
      if (result === null) {
        liveReplies.markSent(targetScope);
        try {
          result = await herdr.send(sendRef, body, as);
        } catch (err) {
          logErr(`send to ${short(key)}`, err, [body]);
          result = { ok: false, reason: "unknown" };
        }
      }
      // ok、unknown 都留着 markSent：unknown 可能已经送达，等快照或兜底收尾；其余确定没开新轮次，撤销。
      if (!result.ok && result.reason !== "unknown") liveReplies.unmarkSent(targetScope);
      const outcome = recordDelivery(msg.messageId, result);
      logInfo("session.forward.result", { messageId: msg.messageId, key: short(key), outcome });
      try {
        await enqueueSave();
      } catch (err) {
        logErr("save delivery", err);
      }
      if (!isCurrentScope(targetScope)) return;
      await safeSendText(targetChatId, outcomeText(result));
    } finally {
      if (claimedSend) sending.delete(key);
    }
  }

  /**
   * 绑定翻转：落盘只影响崩溃恢复，不影响当前内存路由。
   * pickerMessageId 非空表示是从选择卡切过去的：这张卡就地改成“当前终端”，并成为当前选择卡。
   */
  function adoptTarget(chatId: string, target: Target, pickerMessageId: string | null): void {
    const binding = state.binding;
    state.binding = {
      chatId: binding?.chatId ?? chatId,
      openId: ownerOpenId,
      target,
      bindingRevision: (binding?.bindingRevision ?? 0) + 1,
      pickerMessageId: pickerMessageId ?? binding?.pickerMessageId ?? null,
      pickerRevision: pickerMessageId ? (binding?.pickerRevision ?? 0) + 1 : binding?.pickerRevision ?? 0,
    };
    liveReplies.bind(currentScope());
  }

  /** 绑定到一个核对过的终端；workspace 以快照里它此刻所在的为准。 */
  function adoptTerminal(chatId: string, worktreeId: string, summary: TerminalSummary, pickerMessageId: string | null): void {
    adoptTarget(chatId, {
      kind: "terminal", worktreeId: summary.worktreeId ?? worktreeId, paneKey: summary.paneKey, handle: summary.handle ?? summary.paneKey,
    }, pickerMessageId);
  }

  /** 绑定已经翻转：落盘，然后把点的那张卡改成“当前终端”。卡片失败不回滚，只发文字确认。 */
  async function settleSwitch(cardMessageId: string, summary: TerminalSummary): Promise<void> {
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save binding", err);
    }
    const bound = currentScope();
    if (!bound) return;
    await paintCard(
      bound.chatId,
      cardMessageId,
      cards.current({ terminal: summary, workspace: workspaceOf(bound) }),
      "已切换到新终端，但卡片更新失败，下次打开选择卡即可看到最新状态。",
    );
  }

  /** 新开或启动的终端回来了：取一下摘要就切过去，并把选择卡改成“当前终端”。 */
  async function adoptCreatedTerminal(ref: TerminalRef, agent: string | null, pickerMessageId: string): Promise<void> {
    let summary: TerminalSummary | null = null;
    try {
      summary = await herdr.getTerminalFresh(ref);
    } catch (err) {
      logErr("verify new terminal", err);
    }
    if (closed) return;
    // agent 行要等它自己报到才进快照；在那之前它看着像普通终端。
    if (!summary) summary = startingSummary(ref, agent);
    else if (agent && summary.agent === null) summary = { ...summary, agent, title: summary.title === "shell" ? agent : summary.title };
    adoptTerminal(state.binding?.chatId ?? "", ref.worktreeId, summary, pickerMessageId);
    await settleSwitch(pickerMessageId, summary);
  }

  /**
   * 切到一个终端：核对它还在（在后台，不在 3 秒的卡片回调里等），按它此刻所在的 workspace 绑定，
   * 把点的那张卡改成“当前终端”。pickerMessageId 非空时这张卡也成为当前选择卡。
   */
  async function switchToTerminal(
    chatId: string, worktreeId: string, paneKey: string, cardMessageId: string, pickerMessageId: string | null,
  ): Promise<void> {
    let summary: TerminalSummary | null = null;
    try {
      summary = await herdr.getTerminalFresh({ worktreeId, paneKey, handle: paneKey });
    } catch (err) {
      logErr(`verify ${short(paneKey)}`, err);
    }
    if (closed) return;
    if (!summary?.handle) {
      await safeSendText(chatId, !herdr.isReady()
        ? "未切换：herdr 未连接，保留原绑定。"
        : "未切换：目标终端不存在，保留原绑定。");
      return;
    }
    adoptTerminal(chatId, worktreeId, summary, pickerMessageId);
    await settleSwitch(cardMessageId, summary);
  }

  async function handleSelect(evt: IncomingCardAction, action: Extract<CardAction, { action: "select_terminal" }>): Promise<CardResponse> {
    if (!isBoundChat(evt.chatId)) return toast("error", "无操作权限");
    const binding = state.binding;
    // 幂等：重复点击当前终端没有任何副作用。
    if (binding?.target?.paneKey === action.paneKey && binding.target.worktreeId === action.worktreeId) {
      return toast("info", "已是当前终端，无需切换");
    }
    if (!herdr.isReady()) return toast("error", "herdr 未连接，无法核对终端");
    runBackground(switchToTerminal(binding?.chatId ?? evt.chatId, action.worktreeId, action.paneKey, evt.messageId, evt.messageId), "select_terminal");
    return toast("loading", "正在切换终端…");
  }

  /**
   * 未绑定终端短卡上的“切到这个终端”：终端还在就切过去，这张卡改成“当前终端”。
   * 核对要走一次 CLI，可能比 3 秒的卡片回调还慢，所以放后台；回调立刻回“正在切换”，
   * 结果让这张卡自己更新，或者发一条文字说明。
   */
  async function handleSwitchTerminal(evt: IncomingCardAction, action: Extract<CardAction, { action: "switch_terminal" }>): Promise<CardResponse> {
    // 只能由绑定所在的那个聊天点：转发出去的短卡在群聊里被点，不能把绑定写进群聊。
    if (state.binding === null || state.binding.chatId !== evt.chatId) return toast("error", "无操作权限");
    if (!herdr.isReady()) return toast("error", "herdr 未连接，无法核对终端");
    const bound = state.binding.target;
    if (bound?.paneKey === action.paneKey && bound.worktreeId === action.worktreeId) {
      return toast("info", "已是当前终端，无需切换");
    }
    runBackground(switchToTerminal(state.binding.chatId, action.worktreeId, action.paneKey, evt.messageId, null), "switch_terminal");
    return toast("loading", "正在切换终端…");
  }

  /** 第二层选择卡上的“新开终端”：开一个普通终端并自动切过去。 */
  async function handleNewTerminal(evt: IncomingCardAction, action: Extract<CardAction, { action: "new_terminal" }>): Promise<CardResponse> {
    if (!isBoundChat(evt.chatId)) return toast("error", "无操作权限");
    if (!herdr.isReady()) return toast("error", "herdr 未连接，开不了终端");
    const chatId = state.binding?.chatId ?? evt.chatId;
    runBackground(
      (async () => {
        let ref: TerminalRef | null = null;
        try {
          ref = await herdr.createTerminal(action.worktreeId);
        } catch (err) {
          logErr("createTerminal", err);
        }
        if (closed) return;
        if (!ref) {
          await safeSendText(chatId, "没能新开终端，请稍后再试。");
          return;
        }
        await adoptCreatedTerminal(ref, null, evt.messageId);
      })(),
      "new_terminal",
    );
    return toast("loading", "正在新开终端…");
  }

  /** 第二层选择卡上的“启动 agent”：先把这张卡换成 agent CLI 的列表。 */
  async function handleLaunchAgent(evt: IncomingCardAction, action: Extract<CardAction, { action: "launch_agent" }>): Promise<CardResponse> {
    if (!isBoundChat(evt.chatId)) return toast("error", "无操作权限");
    if (!herdr.isReady()) return toast("error", "herdr 未连接，启动不了 agent");
    const chatId = state.binding?.chatId ?? evt.chatId;
    runBackground(
      (async () => {
        let agents: Array<{ id: string; name: string }>;
        try {
          agents = await herdr.listInstalledAgents(action.worktreeId);
        } catch (err) {
          logErr("listInstalledAgents", err);
          await safeSendText(chatId, "读不到已安装的 agent CLI，请稍后再试。");
          return;
        }
        const workspace = herdr.listWorkspaces().find((w) => w.id === action.worktreeId);
        if (!workspace) {
          await safeSendText(chatId, "这个 workspace 已不可用，请重新打开选择卡。");
          return;
        }
        await paintCard(chatId, evt.messageId, cards.agentPicker({ workspace, agents, pickerRevision: action.pickerRevision }), "没能打开 agent 列表：卡片更新失败");
      })(),
      "launch_agent",
    );
    return toast("loading", "正在读取已安装的 agent…");
  }

  /** 在 agent CLI 列表上点了一个：启动它并自动切过去。 */
  async function handlePickAgentKind(evt: IncomingCardAction, action: Extract<CardAction, { action: "pick_agent_kind" }>): Promise<CardResponse> {
    if (!isBoundChat(evt.chatId)) return toast("error", "无操作权限");
    if (!herdr.isReady()) return toast("error", "herdr 未连接，启动不了 agent");
    const chatId = state.binding?.chatId ?? evt.chatId;
    runBackground(
      (async () => {
        let ref: TerminalRef | null = null;
        try {
          ref = await herdr.launchAgent(action.worktreeId, action.agent);
        } catch (err) {
          logErr("launchAgent", err);
        }
        if (closed) return;
        if (!ref) {
          await safeSendText(chatId, `没能启动 ${action.agent}，请稍后再试。`);
          return;
        }
        await adoptCreatedTerminal(ref, action.agent, evt.messageId);
      })(),
      "pick_agent_kind",
    );
    return toast("loading", `正在启动 ${action.agent}…`);
  }

  /** /close：关闭当前绑定的终端。关的是用户自己选的，不做二次确认。 */
  async function handleClose(chatId: string): Promise<void> {
    const target = state.binding?.target;
    if (!target) {
      await safeSendText(chatId, "当前未绑定终端，没有可关闭的终端。");
      return;
    }
    if (!herdr.isReady()) {
      await safeSendText(chatId, "herdr 未连接，关不了终端。");
      return;
    }
    let result: Awaited<ReturnType<HerdrPort["closeTerminal"]>>;
    try {
      result = await herdr.closeTerminal(target.handle);
    } catch (err) {
      logErr("closeTerminal", err);
      result = { ok: false, reason: "unknown", detail: "pane close 没有返回" };
    }
    if (result.ok) {
      await closeBoundOrReport(chatId, target, "已关闭当前终端");
      return;
    }
    if (result.reason === "not_found") {
      await closeBoundOrReport(chatId, target, "要关闭的终端已经不存在");
      return;
    }
    if (result.reason === "not_connected") {
      await safeSendText(chatId, "herdr 未连接，关不了终端。绑定保留。");
      return;
    }
    await safeSendText(chatId, result.reason === "unknown"
      ? `关闭结果不确定（${detailLine(result.detail)}）。绑定保留，请看一眼终端，需要的话再发 /close。`
      : `没能关闭这个终端（${detailLine(result.detail)}）。绑定保留。`);
  }

  /**
   * 关掉的那个终端就是当前绑定时走正常的解绑；关闭期间已经切到别的终端时只处理那个终端的队列、
   * 报一句结果，不动现在这个绑定。
   */
  async function closeBoundOrReport(chatId: string, target: Target, cause: string): Promise<void> {
    const bound = state.binding?.target;
    if (bound && targetKey(bound) === targetKey(target)) {
      await loseBinding(cause, target);
      return;
    }
    await dropQueue(targetKey(target), "终端已关闭");
    await safeSendText(chatId, `${cause}；当前已绑定别的终端，没有改动它。`);
  }

  /** /new <名字>：在当前绑定终端所在 workspace 的仓库下新建 git worktree workspace。 */
  async function handleNewWorkspace(chatId: string, name: string): Promise<void> {
    const usage = "用法：/new <名字>（在当前绑定终端所在的项目下新建 workspace）";
    const scope = currentScope();
    if (!scope) {
      await safeSendText(chatId, `当前未绑定终端，不知道在哪个项目下新建。${usage}`);
      return;
    }
    if (!name) {
      await safeSendText(chatId, usage);
      return;
    }
    if (!herdr.isReady()) {
      await safeSendText(chatId, "herdr 未连接，建不了 workspace。");
      return;
    }
    // 终端可能已被拖到别的 workspace：先让绑定跟上，再按它此刻所在的 workspace 建。
    try {
      await verifyBound(scope);
    } catch (err) {
      logErr("verify before new workspace", err);
    }
    const worktreeId = state.binding?.target?.worktreeId ?? scope.target.worktreeId;
    let result: Awaited<ReturnType<HerdrPort["createWorkspace"]>>;
    try {
      result = await herdr.createWorkspace(worktreeId, name);
    } catch (err) {
      logErr("createWorkspace", err);
      result = { ok: false, detail: "worktree create 没有返回" };
    }
    if (result.ok) {
      await safeSendText(chatId, `已创建 workspace「${name}」。发 /sessions 刷新后就能选它。`);
      return;
    }
    await safeSendText(chatId, `没能创建 workspace（${detailLine(result.detail)}）。`);
  }

  /** 选择卡上的刷新与翻页：留在点的那张卡上，也留在它当前那一层。 */
  async function handlePickerRefresh(
    evt: IncomingCardAction, rev: number, page: number, level: { workspaceId?: string; session?: string },
  ): Promise<CardResponse> {
    if (!isBoundChat(evt.chatId)) return toast("error", "无操作权限");
    // 列表查询和卡片更新都是网络调用。卡片回调必须在 3 秒内返回，所以耗时工作放后台。
    const chatId = state.binding?.chatId ?? evt.chatId;
    runBackground(
      // 刷新留在卡上按钮带着的那一层；那一层已经没了就往上退一层。
      (async () => {
        const { workspaceId, session } = level;
        if (herdr.isReady() && workspaceId && herdr.listWorkspaces().some((w) => w.id === workspaceId)) {
          await paintSessionPicker(chatId, workspaceId, evt.messageId, rev);
        } else if (session) {
          await paintWorkspacePicker(chatId, evt.messageId, session, page, rev);
        } else {
          await paintHerdrSessionPicker(chatId, evt.messageId, page, rev);
        }
      })(),
      "refresh_picker",
    );
    return toast("loading", "正在刷新…");
  }

  /** 需要处理卡上的按键。发键之前重新核对终端，旧卡上的按键不能落到新的提示或 shell 里。 */
  async function sendKey(evt: IncomingCardAction, action: Extract<CardAction, { action: "send_key" }>): Promise<CardResponse> {
    const binding = state.binding;
    if (!binding?.target || binding.target.paneKey !== action.paneKey || evt.chatId !== binding.chatId) {
      return toast("info", "这个终端已不是当前绑定，未发送");
    }
    if (closed) return toast("error", "服务已关闭");
    if (!herdr.isReady()) return toast("error", NOT_CONNECTED_TEXT);
    const paneKey = action.paneKey;
    // 串行：连着按两次，第二个键要等第一个键发出去再核对，顺序也不能乱。
    const response = keyWrite.then(async (): Promise<CardResponse> => {
      // 排队等待期间绑定可能已经切走、进程可能已经关闭：真正写键之前再确认一次。
      const current = state.binding;
      if (closed) return toast("error", "服务已关闭");
      if (!current?.target || current.target.paneKey !== paneKey || current.chatId !== evt.chatId) {
        return toast("info", "这个终端已不是当前绑定，未发送");
      }
      const scope: BindingScope = { target: current.target, chatId: current.chatId };
      let fresh: TerminalSummary | null;
      try {
        fresh = await verifyBound(scope);
      } catch (err) {
        logErr("verify before key", err);
        return toast("error", "终端状态核对失败，按键未发送，请再按一次");
      }
      if (!herdr.isReady()) return toast("error", "herdr 未连接，按键未发送");
      // 核对之后绑定可能已经切走：写键之前再确认一次（连续按键的第二下最可能撞上）。
      const latest = state.binding;
      if (closed) return toast("error", "服务已关闭");
      if (!latest?.target || latest.target.paneKey !== paneKey || latest.chatId !== evt.chatId) {
        return toast("info", "这个终端已不是当前绑定，未发送");
      }
      if (!fresh || !isPromptState(fresh.state) || fresh.stateStartedAt !== action.stateStartedAt) {
        return toast("warning", "提示已变化，请看最新的卡");
      }
      let result: SendResult;
      try {
        const { worktreeId, paneKey: latestPane, handle } = latest.target;
        result = await herdr.sendKey({ worktreeId, paneKey: latestPane, handle }, action.key, { kind: "prompt", stateStartedAt: action.stateStartedAt });
      } catch (err) {
        logErr("sendKey", err);
        result = { ok: false, reason: "unknown" };
      }
      if (result.ok) return toast("success", "已发送");
      if (result.reason === "unknown") return toast("warning", "按键结果不确定，请看终端");
      if (result.reason === "not_found") return toast("error", "终端已不存在，按键未发送");
      if (result.reason === "not_connected") return toast("error", "herdr 未连接，按键未发送");
      if (result.reason === "rejected" && result.detail === REJECT_PROMPT_CHANGED) return toast("warning", "提示已变化，按键未发送，请看最新的卡");
      return toast("warning", "herdr 拒绝了这次按键");
    });
    keyWrite = response.then(() => undefined, () => undefined);
    return response;
  }

  async function handleCardAction(evt: IncomingCardAction): Promise<CardResponse> {
    if (closed) return toast("error", "服务已关闭");
    const action = evt.action;
    switch (action.action) {
      case "navigate": {
        runBackground(navigate(evt.chatId, action.destination), "navigate");
        return toast("loading", "正在打开…");
      }
      case "history_page":
        runBackground(sendHistory(evt.chatId, !action.latest), "history_page");
        return toast("loading", "正在读取历史…");
      case "reply_refresh":
        if (!isBoundChat(evt.chatId)) return toast("error", "无操作权限");
        return liveReplies.refreshReply(evt.messageId)
          ? toast("loading", "正在刷新…")
          : toast("info", "这一轮已结束，卡上是最终内容");
      case "reply_live": {
        if (!isBoundChat(evt.chatId)) return toast("error", "无操作权限");
        state.liveRefresh = action.live;
        liveReplies.setLive(action.live);
        try {
          await enqueueSave();
        } catch (err) {
          logErr("save live refresh", err);
        }
        return toast("success", action.live ? "已改为实时刷新" : "已改为手动刷新：点“刷新”更新画面");
      }
      case "select_session": {
        if (!isBoundChat(evt.chatId)) return toast("error", "无操作权限");
        runBackground(paintWorkspacePicker(evt.chatId, evt.messageId, action.session, 0, action.pickerRevision), "select_session");
        return toast("loading", "正在打开…");
      }
      case "back_sessions": {
        if (!isBoundChat(evt.chatId)) return toast("error", "无操作权限");
        runBackground(paintHerdrSessionPicker(evt.chatId, evt.messageId, 0, action.pickerRevision), "back_sessions");
        return toast("loading", "正在返回…");
      }
      case "select_workspace": {
        if (!isBoundChat(evt.chatId)) return toast("error", "无操作权限");
        runBackground(paintSessionPicker(evt.chatId, action.workspaceId, evt.messageId, action.pickerRevision), "select_workspace");
        return toast("loading", "正在打开…");
      }
      case "back_workspaces": {
        if (!isBoundChat(evt.chatId)) return toast("error", "无操作权限");
        runBackground(
          action.session
            ? paintWorkspacePicker(evt.chatId, evt.messageId, action.session, 0, action.pickerRevision)
            : paintHerdrSessionPicker(evt.chatId, evt.messageId, 0, action.pickerRevision),
          "back_workspaces",
        );
        return toast("loading", "正在返回…");
      }
      case "select_terminal":
        return handleSelect(evt, action);
      case "new_terminal":
        return handleNewTerminal(evt, action);
      case "launch_agent":
        return handleLaunchAgent(evt, action);
      case "pick_agent_kind":
        return handlePickAgentKind(evt, action);
      case "switch_terminal":
        return handleSwitchTerminal(evt, action);
      case "send_key": {
        // 一收到点击就给这张卡的按钮换 value：SDK 按 value 去重，不换的话同一个键只能按一次。
        const scope = currentScope();
        if (scope && scope.target.paneKey === action.paneKey) liveReplies.rotateKeys(scope);
        const response = await sendKey(evt, action);
        if (response.toast.type === "success") {
          // 发完键重读画面，把卡片更新成新的 seq 和新画面；这要读一次终端、写一次飞书，
          // 可能超过 3 秒，channel 的 2.5 秒竞速到点就先回 loading，写卡在后台完成。
          const after = currentScope();
          if (after && after.target.paneKey === action.paneKey) await liveReplies.refreshAttention(after);
        }
        return response;
      }
      case "shell_confirm":
        return handleShellConfirm(evt, action.id, true);
      case "shell_cancel":
        return handleShellConfirm(evt, action.id, false);
      case "refresh_agents":
        return handlePickerRefresh(evt, action.pickerRevision, 0, action);
      case "page_agents":
        return handlePickerRefresh(evt, action.pickerRevision, action.page, { session: action.session });
    }
  }

  async function markNotified(key: string): Promise<boolean> {
    if (closed) return false;
    if (state.notified.some((n) => n.key === key)) return false;
    state.notified.push({ key, at: now() });
    trimInMemory();
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save notified", err);
    }
    return true;
  }

  /** 上次退出时可能已经发出的消息：不重发，告诉用户去终端核对，然后丢弃记录。 */
  async function reportLeftoverInFlight(): Promise<void> {
    const leftover = Object.entries(state.inFlight);
    if (leftover.length === 0) return;
    state.inFlight = {};
    try {
      await enqueueSave();
    } catch (err) {
      logErr("save in-flight clear", err);
    }
    const chatId = state.binding?.chatId;
    if (!chatId) return;
    for (const [, msg] of leftover) {
      await safeSendText(chatId, `上次退出时「${head(msg.text)}」可能已经发出，没有重发，请到对应的终端或 herdr 里核对。`);
    }
  }

  async function startup(): Promise<void> {
    if (startupState !== "pending" || closed || !herdr.isReady()) return;
    startupState = "running";
    const binding = state.binding;
    try {
      if (binding?.target) {
        const target = binding.target;
        let fresh: TerminalSummary | null = null;
        let verified = true;
        try {
          fresh = await verifyBound({ target, chatId: binding.chatId });
        } catch (err) {
          logErr("verify binding", err);
          verified = false;
        }
        if (closed) return;
        // 这一次轮询没成、或核对不出结果：不能当成终端还在（也不能当成不在），下一次轮询再试。
        if (!herdr.isReady() || !verified) {
          startupState = "pending";
          return;
        }
        // herdr 重启后旧的 terminal_id 不再存在：绑定解除，不会误绑到被复用的 pane_id。
        if (!fresh) await loseBinding("上次绑定的终端已不在（herdr 可能重启过）", target);
      }
      await reportLeftoverInFlight();
    } catch (err) {
      logErr("startup", err);
      startupState = "pending";
      return;
    }
    startupState = "done";
    liveReplies.bind(currentScope());
    // 上次进程留下的队列：绑定终端现在不忙的推进一次；其余靠每个成功轮询的 pumpQueue。
    const scope = currentScope();
    if (scope) flushQueue(scopeKey(scope));
  }

  async function close(): Promise<void> {
    closed = true;
    stopShellPoller();
    liveReplies.close();
    // 还在等下一个轮询周期的核对（例如 interrupt 之后）：立刻结束，不能永远挂起。
    for (const finish of [...pollWaiters]) finish();
    await saveChain;
    await Promise.allSettled([...pending]);
    await saveChain;
  }

  const controller: SessionController = {
    liveReplies,
    startup,
    handleText,
    handleCardAction,
    pumpQueue,
    currentScope,
    boundTargetKey: () => state.binding?.target ? targetKey(state.binding.target) : null,
    boundChatId: () => state.binding?.chatId ?? null,
    markNotified,
    close,
  };
  // 上次进程留下的任务：可能已经跑完（补发结果），也可能还在跑（继续跟进）。
  ensureShellPoller();
  return controller;
}
