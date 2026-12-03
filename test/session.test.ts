import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCardBuilders } from "../server/cards.js";
import { emptyState, type CardAction, type CardResponse, type CardBuilders, type FeishuCard, type FeishuPort, type PersistedState, type ShellJob, type ShellPort, type Store, type Target, type TerminalKey, type TerminalSummary, type TickEvent } from "../server/contracts.js";
import { REJECT_AGENT_RUNNING, REJECT_NO_AGENT, REJECT_PROMPT_CHANGED, targetKey } from "../server/contracts.js";
import { createSession } from "../server/session.js";
import { FakeHerdr, PANE, REF, T0, WORKTREE, terminal, workspace } from "./fake-herdr.js";

// 事件序列测试：全部入口投递进执行器，断言 herdr 调用、飞书输出与持久状态。
// 验收表对照 docs/plans/2026-11-25-session-executor.md 的“验收”。

const CHAT = "oc_dm";
const TERM_TARGET: Target = { kind: "terminal", worktreeId: WORKTREE, paneKey: PANE, handle: "term_1" };

let counter = 0;
const nextId = (prefix: string): string => `${prefix}_${(counter += 1)}`;

function fakeFeishu() {
  const texts: Array<{ chatId: string; text: string }> = [];
  const cards: Array<{ chatId: string; card: FeishuCard; messageId: string }> = [];
  const updates: Array<{ messageId: string; card: FeishuCard }> = [];
  let sendCardGate: Promise<void> | null = null;
  let sendCardFails = false;
  const port: FeishuPort = {
    sendText: async (chatId, text) => { texts.push({ chatId, text }); },
    sendCard: async (chatId, card) => {
      if (sendCardGate) await sendCardGate;
      if (sendCardFails) throw new Error("sendCard failed");
      const messageId = `card_${cards.length}`;
      cards.push({ chatId, card, messageId });
      return messageId;
    },
    updateCard: async (messageId, card) => { updates.push({ messageId, card }); },
  };
  return {
    port, texts, cards, updates,
    lines: () => texts.map((t) => t.text),
    cardText: (i: number) => JSON.stringify(cards[i]?.card ?? {}),
    updateText: (i = -1) => JSON.stringify((i < 0 ? updates.at(i) : updates[i])?.card ?? {}),
    /** 把 sendCard 按在“建卡在途”。 */
    setSendCardGate: (p: Promise<void> | null) => { sendCardGate = p; },
    setSendCardFails: (v: boolean) => { sendCardFails = v; },
  };
}

const fakeShell = (): ShellPort => ({
  start: async ({ id, command, cwd, chatId }) => ({ id, command, cwd, chatId, startedAt: T0, endedAt: null, exitCode: null, pid: 4321, logPath: `/tmp/jobs/${id}.log`, notified: false }),
  poll: async (job) => job,
  readTail: async () => "output-tail",
  kill: async () => {},
});

interface HarnessOpts {
  persisted?: Partial<PersistedState>;
  saveFails?: boolean;
  now?: () => number;
  shell?: ShellPort;
}

async function makeSession(opts: HarnessOpts = {}) {
  const herdr = new FakeHerdr();
  const persisted: PersistedState = { ...emptyState(), ...opts.persisted };
  const feishu = fakeFeishu();
  let clock = 10_000;
  const now = opts.now ?? (() => clock);
  const saved: number[] = [];
  let saveFails = opts.saveFails === true;
  /** 每次写盘的深拷贝快照（“重启后”的断言看它，不看共享的内存对象）。 */
  const snapshots: PersistedState[] = [];
  const store: Store = {
    load: async () => persisted,
    save: async (state) => {
      if (saveFails) throw new Error("disk full");
      saved.push(clock);
      snapshots.push(JSON.parse(JSON.stringify(state)) as PersistedState);
    },
  };
  const cards: CardBuilders = createCardBuilders(() => clock);
  const session = await createSession({
    ownerOpenId: "ou_owner",
    store,
    herdr,
    feishu: feishu.port,
    cards,
    shell: opts.shell ?? fakeShell(),
    defaultCwd: "/tmp",
    shellPollMs: 4,
    cardWriteIntervalMs: 1,
    now,
  });
  const stopTicks = herdr.onTick((tick: TickEvent) => session.postTick(tick));
  const drive = {
    /** 时间前进一拍：回复卡节流、finalWait 递减都靠它。 */
    advance(ms = 1): void { clock += ms; },
    /**
     * 微任务排空：效果被 gate 按住时 idle() 永不返回（挂住的效果不算回投），
     * 这种场景用它把已投递的事件处理到挂起点。
     */
    async flush(rounds = 30): Promise<void> {
      for (let i = 0; i < rounds; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    },
    async text(text: string, id?: string): Promise<string> {
      const messageId = id ?? nextId("om");
      await session.handleText({ messageId, chatId: CHAT, text });
      await session.idle();
      return messageId;
    },
    /**
     * 投递文字但不等待 idle：效果被 gate 按住时 idle 不会返回，这种场景配合 flush 用。
     */
    post(text: string, id?: string): string {
      const messageId = id ?? nextId("om");
      void session.handleText({ messageId, chatId: CHAT, text });
      return messageId;
    },
    async card(action: CardAction, messageId = "card_0", chatId = CHAT): Promise<CardResponse> {
      const pending = session.handleCardAction({ messageId, chatId, action });
      await session.idle();
      return await pending;
    },
    /**
     * 投递卡片动作并返回响应 Promise，不等待 idle：效果被 gate 按住时用。
     */
    postCard(action: CardAction, messageId = "card_0", chatId = CHAT): Promise<CardResponse> {
      return session.handleCardAction({ messageId, chatId, action });
    },
    /** 一个成功的轮询周期，带这一周期的变化。 */
    async tick(...changes: Parameters<FakeHerdr["emit"]>): Promise<void> {
      herdr.emit(...changes);
      await session.idle();
    },
    async tickFailed(): Promise<void> {
      herdr.emitFailed();
      await session.idle();
    },
    async startup(): Promise<void> {
      session.postStartup();
      await session.idle();
    },
    async close(): Promise<void> {
      await stopTicks();
      await session.close();
    },
    /** 之后写盘是否失败（第 11 条：切换写盘失败后重试）。 */
    setSaveFails: (v: boolean) => { saveFails = v; },
    persisted,
    saved,
    snapshots,
    /** 最近一次写盘的快照（没有写过盘时为 null）。 */
    lastSnapshot: () => snapshots.at(-1) ?? null,
  };
  return { herdr, feishu, session, drive, persisted };
}

/** 绑定终端的持久状态：直接预置，跳过选择卡流程（选择卡另有测试）。 */
function boundPersisted(target: Target, queue: Record<string, Array<{ id: string; text: string; at: number; forAgent?: boolean }>> = {}): Partial<PersistedState> {
  return {
    binding: { chatId: CHAT, openId: "ou_owner", target, bindingRevision: 1, pickerMessageId: null, pickerRevision: 0, pickerWorkspaceId: null },
    queue,
  };
}

afterEach(() => { vi.restoreAllMocks(); });

async function driveStartupAndTick(t: Awaited<ReturnType<typeof makeSession>>): Promise<void> {
  await t.drive.startup();
  await t.drive.tick();
}

// ───────── 验收：切换 ─────────

describe("切换", () => {
  beforeEach(() => { counter = 0; });

  it("切换核对进行中手发文字：回“切换中”，不发送", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    // 从短卡发起切换（核对在途，freshGate 永不放行）。
    t.herdr.freshGate = new Promise(() => undefined);
    t.herdr.terminals.set(WORKTREE, [terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" }, "picker-card");
    await t.drive.flush();
    // 切换中手发。
    t.drive.post("切换中的消息");
    await t.drive.flush();
    expect(t.herdr.sends).toEqual([]);
    expect(t.feishu.lines().at(-1)).toBe("切换中：此消息未发送，请切换后重发。");
    await t.drive.close();
  });

  it("新的切换取代旧的：先点 B 再点 C，B 的结果回来只结清；C 照常采纳", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    // 快照里有两个终端。
    t.herdr.workspaces[0]!.agents.push(terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" }), terminal({ paneKey: "tab-c:leaf-c", handle: "term_c" }));
    t.herdr.terminals.set(WORKTREE, [terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" }), terminal({ paneKey: "tab-c:leaf-c", handle: "term_c" })]);
    // 先点 B（核对按住），再点 C（取代 B）。
    let releaseB: (() => void) | undefined;
    t.herdr.freshGates = [new Promise<void>((resolve) => { releaseB = resolve; })];
    const b = t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" }, "picker-card");
    await t.drive.flush();
    const c = t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-c:leaf-c" }, "picker-card");
    await t.drive.flush();
    // C 的核对先完成：采纳 C。
    expect(await c).toMatchObject({ toast: { type: "success" } });
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-c:leaf-c" });
    // B 的迟到结果：只结清，不动 C。
    releaseB?.();
    await t.drive.flush();
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-c:leaf-c" });
    expect(await b).toMatchObject({ toast: { type: "info" } });
    await t.drive.close();
  });

  it("选择卡：旧卡/旧 revision 的点击不再过期，被点的卡成为当前选择卡；旧卡上已不存在的终端仍报“不存在”；未绑定的文字回选择卡", async () => {
    const t = await makeSession();
    t.herdr.workspaces = [workspace([])];
    await t.drive.text("你好");
    expect(t.feishu.lines().at(-1)).toBe("当前未绑定终端，请先选择终端。");
    expect(t.feishu.cards.at(-1)?.card).toBeDefined();
    const stale = await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: 0 }, "old_card");
    expect(stale).toMatchObject({ toast: { type: "loading" } });
    expect(t.drive.persisted.binding).toMatchObject({ pickerMessageId: "old_card" });
    const adoptedRev = t.drive.persisted.binding!.pickerRevision;
    expect(adoptedRev).toBeGreaterThan(0);
    const gone = await t.drive.card({ action: "select_terminal", worktreeId: WORKTREE, paneKey: "tab-x:leaf-x", pickerRevision: 0 }, "older_card");
    expect(gone.toast.content).not.toContain("过期");
    expect(t.drive.persisted.binding).toMatchObject({ pickerMessageId: "older_card" });
    await t.drive.close();
  });
});

// ───────── 验收：终端 ─────────

describe("终端：发送与回合", () => {
  beforeEach(() => { counter = 0; });

  function termHarness(persisted: Partial<PersistedState> = {}) {
    return makeSession({ persisted: boundPersisted(TERM_TARGET, (persisted as { queue?: Record<string, unknown[]> }).queue as never) });
  }

  async function bindTerm(t: Awaited<ReturnType<typeof makeSession>>, row: TerminalSummary): Promise<void> {
    t.herdr.workspaces = [workspace([row])];
    await driveStartupAndTick(t);
  }

  it("短回合 done→done：send 之后的周期识别为本轮结束，提醒一次", async () => {
    const t = await termHarness();
    await bindTerm(t, terminal({ paneKey: PANE }));
    await t.drive.text("短回合");
    expect(t.herdr.sends).toHaveLength(1);
    // 发送后快照一直是 done、时间与正文更新了：按本轮结束收尾。
    t.herdr.setRow(terminal({ paneKey: PANE, stateStartedAt: T0 + 100, lastAssistantMessage: "短回答" }));
    await t.drive.tick();
    // done→done（hadSent）算结束：最终卡与提醒（“已受理”是这次手发的回复）。
    expect(t.feishu.lines()).toEqual(["herdr 已受理（非任务完成），进展将在回复卡显示。", "title-tab-1:leaf-1 · 已完成"]);
    await t.drive.close();
  });

  it("终端核对自身触发的轮询看到 done→done 不当作结束（手发时 sent 已设置、但收尾只认变化）", async () => {
    const t = await termHarness();
    await bindTerm(t, terminal({ paneKey: PANE }));
    await t.drive.text("正常一条");
    expect(t.herdr.sends).toHaveLength(1);
    // done→done 没有新正文、时间没变：不提醒（等正文回填或画面兜底）。
    await t.drive.tick();
    await t.drive.tick();
    await t.drive.tick();
    // 等满回填周期后走画面兜底。
    t.herdr.screen = ["画面兜底"];
    await t.drive.tick();
    expect(t.feishu.lines()).toEqual(["herdr 已受理（非任务完成），进展将在回复卡显示。", "title-tab-1:leaf-1 · 已完成"]);
    expect(JSON.stringify(t.feishu.cards.at(-1)!.card)).toContain("画面兜底");
    await t.drive.close();
  });

  it("终端发送结果 not_found：提示且不重发；绑定丢失回选择卡", async () => {
    const t = await termHarness();
    await bindTerm(t, terminal({ paneKey: PANE }));
    // 发消息前终端从快照里消失（worktree 被删）：核对判它不存在。
    t.herdr.workspaces = [];
    t.herdr.terminals.delete(WORKTREE);
    await t.drive.text("发给不存在终端的消息");
    expect(t.herdr.sends).toHaveLength(0);
    expect(t.drive.persisted.binding?.target).toBeNull();
    expect(t.feishu.lines().join("\n")).toContain("绑定的终端已不存在");
    expect(t.feishu.cards.at(-1)?.card).toBeDefined();
    await t.drive.close();
  });

  it("出队写盘失败：终端出队在核对通过、写盘成功才派发（写盘失败放回队首）", async () => {
    const t = await termHarness({ queue: {} });
    await bindTerm(t, terminal({ paneKey: PANE, state: "working" }));
    await t.drive.text("排队的");
    expect(t.drive.persisted.queue[PANE]!.map((m) => m.text)).toEqual(["排队的"]);
    await t.drive.close();
    const failing = await makeSession({ persisted: t.drive.persisted, saveFails: true });
    failing.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(failing);
    // 回合结束 → 出队 → 核对通过 → 写盘失败 → 放回队首。
    expect(failing.herdr.sends).toEqual([]);
    expect(failing.drive.persisted.queue[PANE]!.map((m) => m.text)).toEqual(["排队的"]);
    expect(failing.feishu.lines()).toContain("状态写盘失败，排队的消息暂停发送");
    await failing.drive.close();
  });

  it("普通 shell 连发两条：第二条在第一条 CLI 调用返回前入队，之后照常发出", async () => {
    const t = await makeSession();
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await t.drive.startup();
    await t.drive.tick();
    await t.drive.text("hi");
    const b = t.drive.persisted.binding!;
    await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.card({ action: "new_terminal", worktreeId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    // 第一条发出：send 被按住，仍在途。
    let release!: () => void;
    t.herdr.sendGate = new Promise<void>((resolve) => { release = resolve; });
    t.drive.post("echo one");
    await t.drive.flush();
    // 第二条到达：写槽被占 → 入队。
    t.drive.post("echo two");
    await t.drive.flush();
    expect(t.drive.persisted.queue["tab-new:leaf-new"]?.map((m) => m.text)).toEqual(["echo two"]);
    release();
    await t.drive.flush();
    // 出队照常发给这个普通 shell（不要求 agent 行）。
    expect(t.herdr.sends.map((s) => s.text)).toEqual(["echo one", "echo two"]);
    expect(t.drive.persisted.queue["tab-new:leaf-new"]).toBeUndefined();
    await t.drive.close();
  });

  it("Esc 打断：状态离开 working 后清等待，消息按出队发出", async () => {
    const t = await termHarness();
    t.drive.persisted.sendBehavior = "interrupt";
    await bindTerm(t, terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 }));
    await t.drive.text("要打断的");
    expect(t.herdr.keys).toEqual([{ ref: expect.objectContaining({ paneKey: PANE }), key: "esc" }]);
    expect(t.drive.persisted.queue[PANE]!.map((m) => m.text)).toEqual(["要打断的"]);
    // Esc 生效：状态离开 working。
    t.herdr.setRow(terminal({ paneKey: PANE }));
    await t.drive.tick();
    // 打断等待清了、终端空闲：消息发出。
    expect(t.herdr.sends.map((s) => s.text)).toEqual(["要打断的"]);
    await t.drive.close();
  });
});

describe("终端：按键", () => {
  beforeEach(() => { counter = 0; });

  it("连按 ↓ ↓ Enter：依次发出，一次只发一个", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    const row = terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 });
    t.herdr.workspaces = [workspace([row])];
    t.herdr.screen = ["提示画面"];
    await driveStartupAndTick(t);
    // 需要处理卡在 tick 的 readScreen 后发出来。
    expect(t.feishu.cards.length).toBeGreaterThanOrEqual(1);
    const attention = t.feishu.cards.at(-1)!;
    const sendKeyAction = (key: TerminalKey): CardAction => ({ action: "send_key", paneKey: PANE, stateStartedAt: T0, key });
    // 连按三个键：每个都受理（点击时提示没变）。
    await t.drive.card(sendKeyAction("down"), attention.messageId);
    await t.drive.card(sendKeyAction("down"), attention.messageId);
    await t.drive.card(sendKeyAction("enter"), attention.messageId);
    expect(t.herdr.keys.filter((k) => k.key !== "esc").map((k) => k.key)).toEqual(["down", "down", "enter"]);
    // 发完键重读画面，卡片更新（写槽在读画面结束后释放）。
    expect(t.feishu.updates.length).toBeGreaterThan(0);
    await t.drive.close();
  });

  it("桌面已处理提示 A 并弹出 B：旧卡按键不发，回“提示已变化”", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    const rowA = terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 });
    t.herdr.workspaces = [workspace([rowA])];
    t.herdr.screen = ["提示 A"];
    await driveStartupAndTick(t);
    const attention = t.feishu.cards.at(-1)!;
    // 提示换成 B（时刻也变了）。
    t.herdr.setRow(terminal({ paneKey: PANE, state: "blocked", stateStartedAt: T0 + 100 }));
    await t.drive.tick();
    // 旧卡上的按键：stateStartedAt 对不上 → 不发。
    const r = await t.drive.card({ action: "send_key", paneKey: PANE, stateStartedAt: T0, key: "enter" }, attention.messageId);
    expect(r).toMatchObject({ toast: { type: "warning", content: "提示已变化，请看最新的卡" } });
    expect(t.herdr.keys.filter((k) => k.key !== "esc")).toEqual([]);
    await t.drive.close();
  });

  it("终端 /close 期间手发：拒绝；写槽被核对占着时 /close 也当场拒绝", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    let releaseFresh: (() => void) | undefined;
    t.herdr.freshGate = new Promise<void>((resolve) => { releaseFresh = resolve; });
    t.drive.post("占住写槽的");
    await t.drive.flush();
    // 手发核对在途（占写槽）：/close 被拒。
    t.drive.post("/close");
    await t.drive.flush();
    expect(t.feishu.lines().at(-1)).toBe("正在发送，稍后再关");
    releaseFresh?.();
    await t.drive.flush();
    await t.drive.tick();
    // 手发完成，写槽空出来：这次 /close 受理。
    t.drive.post("/close");
    await t.drive.flush();
    expect(t.herdr.closed).toEqual(["term_1"]);
    await t.drive.close();
  });
});

// ───────── 验收：/shell 与会话操作交错 ─────────

describe("/shell", () => {
  beforeEach(() => { counter = 0; });

  it("/shell pwd：启动、结果卡发回；重启后照样跟进，状态文件里 shellJobs 与队列并存", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    await t.drive.text("/behavior interrupt");
    // 会话状态（队列空）与 shell 任务（持久）并存。
    await t.drive.text("/shell pwd");
    const jobs = t.drive.persisted.shellJobs;
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.command).toBe("pwd");
    await t.drive.close();
    // 模拟重启：任务还没结束，轮询定时器转起来，poll 到结束就补发结果卡。
    const finished: ShellJob = { ...jobs[0]!, endedAt: T0 + 1, exitCode: 0, notified: false };
    const third = await makeSession({
      persisted: t.drive.persisted,
      shell: {
        start: async (i) => ({ id: i.id, command: i.command, cwd: i.cwd, chatId: i.chatId, startedAt: T0, endedAt: null, exitCode: null, pid: 1, logPath: "/tmp/x.log", notified: false }),
        poll: async () => finished,
        readTail: async () => "/tmp",
        kill: async () => {},
      },
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(third.feishu.cards.length).toBeGreaterThan(0);
    expect(JSON.stringify(third.feishu.cards.at(-1)!.card)).toContain("pwd");
    await third.drive.close();
  });

  it("危险命令先出确认卡；点确认才执行，取消则不执行", async () => {
    const t = await makeSession();
    t.herdr.workspaces = [workspace([])];
    await t.drive.text("/shell rm -rf /tmp/some-dir");
    expect(t.drive.persisted.shellPending?.command).toBe("rm -rf /tmp/some-dir");
    expect(t.feishu.cards.length).toBe(1);
    expect(JSON.stringify(t.feishu.cards[0]!.card)).toContain("删除文件");
    const deny = await t.drive.card({ action: "shell_cancel", id: t.drive.persisted.shellPending?.id ?? "" }, "card_0");
    expect(deny).toMatchObject({ toast: { type: "success", content: "已取消" } });
    expect(t.drive.persisted.shellPending).toBeNull();
    expect(t.drive.persisted.shellJobs).toHaveLength(0);
    await t.drive.close();
  });
});

// ───────── 命令杂项 ─────────

describe("命令与只读查询", () => {
  beforeEach(() => { counter = 0; });

  it("/behavior 查看与切换；/queue 查看与清空", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [{ id: "q1", text: "第一条", at: 1 }, { id: "q2", text: "第二条", at: 2 }] }) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working" })])];
    await driveStartupAndTick(t);
    await t.drive.text("/behavior");
    expect(t.feishu.lines().at(-1)).toContain("忙时新消息的处理方式");
    await t.drive.text("/behavior steer");
    expect(t.feishu.lines().at(-1)).toBe("已切换为：插入（直接发到正在跑的终端）");
    await t.drive.text("/queue");
    expect(t.feishu.lines().at(-1)).toContain("排队中 2 条");
    await t.drive.text("/queue clear");
    expect(t.feishu.lines().at(-1)).toBe("已清空 2 条排队消息。");
    expect(t.drive.persisted.queue[PANE]).toBeUndefined();
    await t.drive.close();
  });

  it("/history（终端）：发历史卡；/overview 与 /status 不改绑定", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    t.herdr.screen = ["问", "答"];
    await driveStartupAndTick(t);
    await t.drive.text("/history");
    const historyCard = t.feishu.cards.at(-1)!;
    expect(JSON.stringify(historyCard.card)).toContain("问");
    // 翻页点击走的是发出来的那张卡。
    await t.drive.card({ action: "history_page", latest: false }, historyCard.messageId);
    await t.drive.text("/overview");
    expect(JSON.stringify(t.feishu.cards.at(-1)!.card)).toContain("master");
    await t.drive.text("/status");
    expect(JSON.stringify(t.feishu.cards.at(-1)!.card)).toContain("claude");
    expect(t.drive.persisted.binding?.target).toEqual(TERM_TARGET);
    await t.drive.close();
  });

  it("/close 未绑定：提示没有可关闭的", async () => {
    const t = await makeSession();
    t.herdr.workspaces = [workspace([])];
    await t.drive.text("/close");
    expect(t.feishu.lines().at(-1)).toBe("当前未绑定终端，没有可关闭的终端。");
    await t.drive.close();
  });

  it("tick：未绑定终端的回合结束发短卡，同一次只提醒一次", async () => {
    const t = await makeSession();
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await t.drive.startup();
    // 未绑定的终端结束：短卡 + “切到这个终端”。
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100 }));
    await t.drive.tick();
    expect(t.feishu.cards).toHaveLength(1);
    expect(JSON.stringify(t.feishu.cards[0]!.card)).toContain("轮次已结束");
    // 再来一次同样的变化：不重复提醒。
    t.herdr.emit({ key: PANE, previous: terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 }), next: terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100 }), worktreeId: WORKTREE });
    await t.drive.tick();
    expect(t.feishu.cards).toHaveLength(1);
    await t.drive.close();
  });
});

// ───────── 补回 R2 删除测试时丢掉的用户可见行为覆盖 ─────────
// 每组对应 /tmp/herdr-feishu-chat/R2-TESTS.md 的一项；预期结果取自 7b7c46a 的旧测试。

type T = Awaited<ReturnType<typeof makeSession>>;

/** 会记录 start/poll/kill 的 shell 端口，可手动让任务结束。 */
function recordingShell() {
  const started: Array<{ id: string; command: string; cwd: string; chatId: string }> = [];
  const killed: string[] = [];
  const tails = new Map<string, string>();
  const jobs = new Map<string, ShellJob>();
  let n = 0;
  let pollGate: Promise<void> | null = null;
  /** 按先后取用的多道闸门（kill 的死活确认与定时轮询同时按住时用）。 */
  const pollGates: Promise<void>[] = [];
  let pollCalls = 0;
  const port: ShellPort = {
    start: async (i) => {
      started.push({ ...i });
      const job: ShellJob = { id: i.id, command: i.command, cwd: i.cwd, chatId: i.chatId, startedAt: T0, endedAt: null, exitCode: null, pid: 1000 + (n++), logPath: `/tmp/jobs/${i.id}.log`, notified: false };
      jobs.set(i.id, job);
      return job;
    },
    poll: async (job) => { pollCalls += 1; const gate = pollGates.length > 0 ? pollGates.shift()! : pollGate; if (gate) await gate; return jobs.get(job.id) ?? job; },
    readTail: async (job) => tails.get(job.id) ?? "命令输出",
    kill: async (job) => { killed.push(job.id); },
  };
  const finish = (id: string, code: number, output = "最终输出"): void => {
    const job = jobs.get(id)!;
    jobs.set(id, { ...job, endedAt: T0 + 1, exitCode: code });
    tails.set(id, output);
  };
  return { port, started, killed, tails, jobs, finish, polls: () => pollCalls, setPollGate: (p: Promise<void> | null) => { pollGate = p; }, setPollGates: (ps: Promise<void>[]) => { pollGates.push(...ps); } };
}

/** 卡片里某个 action 的按钮 value（用于取审批/取消 token）。 */
function buttonsOf(card: FeishuCard): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const walk = (nodes: unknown): void => {
    if (!Array.isArray(nodes)) return;
    for (const n of nodes) {
      if (!n || typeof n !== "object") continue;
      const node = n as Record<string, unknown>;
      if (node.tag === "button") {
        const value = (node.behaviors as Array<Record<string, unknown>> | undefined)?.[0]?.value;
        if (value && typeof value === "object") out.push(value as Record<string, unknown>);
      } else if (node.tag === "column_set") {
        for (const c of (node.columns as Array<Record<string, unknown>>) ?? []) walk(c.elements);
      } else if (Array.isArray(node.elements)) walk(node.elements);
    }
  };
  walk((card as unknown as { body?: { elements?: unknown } }).body?.elements);
  return out;
}

/** 两层选择卡：展开 workspace、再点终端。 */
async function selectTerminalTwoLevel(t: T, paneKey = PANE): Promise<void> {
  const b = t.drive.persisted.binding!;
  await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
  await t.drive.card({ action: "select_terminal", worktreeId: WORKTREE, paneKey, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
}

// 1. 重启时发现在途记录 ─────────

describe("补覆盖：重启与在途记录", () => {
  beforeEach(() => { counter = 0; });

  it("重启时发现在途记录：不重发，提示“可能已经发出”，记录清掉", async () => {
    const base = boundPersisted(TERM_TARGET);
    const t = await makeSession({ persisted: { ...base, inFlight: { [PANE]: { id: "q-x", text: "上次可能已经发出去的一条", at: 1 } } } });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await t.drive.startup();
    expect(t.herdr.sends).toHaveLength(0);
    expect(t.feishu.lines().join("\n")).toContain("可能已经发出");
    expect(t.drive.persisted.inFlight).toEqual({});
    await t.drive.close();
  });

  it("出队前先把队首移进在途并落盘：发送途中队列里没有它", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [{ id: "q1", text: "在途的一条", at: 1 }] }) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    let releaseSend: (() => void) | undefined;
    t.herdr.sendGate = new Promise<void>((resolve) => { releaseSend = resolve; });
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100, lastAssistantMessage: "做完了" }));
    await t.drive.flush();
    expect(t.drive.persisted.inFlight[PANE]?.text).toBe("在途的一条");
    expect(t.drive.persisted.queue[PANE] ?? []).toEqual([]);
    releaseSend?.();
    await t.drive.flush();
    expect(t.drive.persisted.inFlight[PANE]).toBeUndefined();
    expect(t.herdr.sends.map((s) => s.text)).toEqual(["在途的一条"]);
    await t.drive.close();
  });
});

// 2. /shell ─────────

describe("补覆盖：/shell", () => {
  beforeEach(() => { counter = 0; });

  it("危险命令确认后按原样执行；引号与管道不切碎；cwd 是绑定 workspace 目录", async () => {
    const sh = recordingShell();
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET), shell: sh.port });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    await t.drive.text("/shell git log --oneline | head -3");
    expect(sh.started.at(-1)).toMatchObject({ command: "git log --oneline | head -3", cwd: "/tmp/proj" });
    // 危险命令：先确认，命令原样（含引号与管道）。
    await t.drive.text('/shell rm -rf "/tmp/a b" | cat');
    expect(sh.started).toHaveLength(1);
    const pending = t.drive.persisted.shellPending!;
    expect(JSON.stringify(t.feishu.cards.at(-1)!.card)).toContain("删除文件");
    await t.drive.card({ action: "shell_confirm", id: pending.id }, t.feishu.cards.at(-1)!.messageId);
    expect(t.drive.persisted.shellPending).toBeNull();
    expect(sh.started.at(-1)).toMatchObject({ command: 'rm -rf "/tmp/a b" | cat', cwd: "/tmp/proj" });
    await t.drive.close();
  });

  it("/shell 列出任务、/shell log 看输出、/shell kill 发终止信号", async () => {
    const sh = recordingShell();
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET), shell: sh.port });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    await t.drive.text("/shell sleep 100");
    const id = sh.started[0]!.id;
    await t.drive.text("/shell");
    expect(t.feishu.lines().at(-1)).toContain(`#${id} 运行中`);
    await t.drive.text(`/shell log ${id}`);
    await new Promise((r) => setTimeout(r, 10));
    expect(JSON.stringify(t.feishu.cards.at(-1)!.card)).toContain("命令输出");
    await t.drive.text(`/shell kill ${id}`);
    expect(sh.killed).toEqual([id]);
    expect(t.feishu.lines().at(-1)).toContain(`已向 #${id} 发送终止信号`);
    await t.drive.close();
  });

  it("shell 任务结束后结果只发一次，重开也不重复报告", async () => {
    const sh = recordingShell();
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET), shell: sh.port });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    await t.drive.text("/shell ls");
    const id = sh.started[0]!.id;
    sh.finish(id, 2, "boom");
    await new Promise((r) => setTimeout(r, 30));
    const resultCards = (): number => t.feishu.cards.filter((c) => JSON.stringify(c.card).includes("boom")).length;
    expect(resultCards()).toBe(1);
    expect(t.drive.persisted.shellJobs.at(-1)?.notified).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(resultCards()).toBe(1);
    await t.drive.close();
    // 重开：已结束且 notified 的任务不再报告。
    const again = await makeSession({ persisted: t.drive.persisted, shell: sh.port });
    await new Promise((r) => setTimeout(r, 30));
    expect(again.feishu.cards.filter((c) => JSON.stringify(c.card).includes("boom"))).toHaveLength(0);
    await again.drive.close();
  });
});

// 3. 选择卡两层与多终端管理 ─────────

describe("补覆盖：选择卡与多终端管理", () => {
  beforeEach(() => { counter = 0; });

  it("选 workspace → 选终端 → 绑定；运行中的终端不发送任何东西", async () => {
    const t = await makeSession();
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await t.drive.tick();
    await t.drive.text("你好");
    expect(t.feishu.lines().at(-1)).toBe("当前未绑定终端，请先选择终端。");
    const b = t.drive.persisted.binding!;
    const open = await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    expect(open).toMatchObject({ toast: { type: "loading" } });
    expect(t.feishu.updateText()).toContain("herdr · 选择终端");
    const sel = await t.drive.card({ action: "select_terminal", worktreeId: WORKTREE, paneKey: PANE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    expect(sel).toMatchObject({ toast: { type: "success", content: "已切换" } });
    expect(t.drive.persisted.binding?.target).toEqual(TERM_TARGET);
    expect(t.feishu.updateText()).toContain("herdr · 当前终端");
    expect(t.herdr.sends).toHaveLength(0);
    await t.drive.close();
  });

  it("新开终端（普通 shell）绑定后：手发 echo hi 照常送进终端", async () => {
    const t = await makeSession();
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await t.drive.tick();
    await t.drive.text("hi");
    const b = t.drive.persisted.binding!;
    await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.card({ action: "new_terminal", worktreeId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-new:leaf-new", handle: "term_new" });
    // 普通 shell 没有 agent 行，不忙：queue 模式下也是直发；端口的 send 自带回车（--enter）。
    await t.drive.text("echo hi");
    expect(t.herdr.sends).toEqual([{ ref: { worktreeId: WORKTREE, paneKey: "tab-new:leaf-new", handle: "term_new" }, text: "echo hi", as: "shell" }]);
    await t.drive.close();
  });

  it("目标终端不存在时不切换，保留原绑定", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    const r = await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-9:leaf-9" }, "picker-card");
    expect(r).toMatchObject({ toast: { type: "error" } });
    expect(r.toast.content).toContain("未切换：目标终端不存在");
    expect(t.drive.persisted.binding?.target).toEqual(TERM_TARGET);
    await t.drive.close();
  });

  it("同一个 paneKey 换了新句柄：发送前刷新绑定，用新句柄发", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    t.herdr.workspaces[0]!.agents = [terminal({ paneKey: PANE, handle: "term_new" })];
    await t.drive.text("用新句柄");
    expect(t.herdr.sends.at(-1)).toMatchObject({ ref: { worktreeId: WORKTREE, paneKey: PANE, handle: "term_new" } });
    expect(t.drive.persisted.binding?.target).toMatchObject({ handle: "term_new" });
    await t.drive.close();
  });

  it("手发给 agent 的消息，核对时 agent 已退出：不发送、报告，绑定保留", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    t.herdr.freshScript = [terminal({ paneKey: PANE, agent: null, state: null, stateStartedAt: null })];
    await t.drive.text("给 agent 的");
    expect(t.herdr.sends).toEqual([]);
    expect(t.feishu.lines().join("\n")).toContain("agent 已退出，这条消息没有发出。");
    expect(t.drive.persisted.binding?.target).toEqual(TERM_TARGET);
    await t.drive.close();
  });

  it("选择卡：新开终端、启动 agent（终端形态）自动绑定；/new 建 workspace；/sessions 弹卡", async () => {
    // 新开终端。
    const created = await makeSession();
    created.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await created.drive.tick();
    await created.drive.text("hi");
    let b = created.drive.persisted.binding!;
    await created.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await created.drive.card({ action: "new_terminal", worktreeId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    expect(created.herdr.created).toEqual([WORKTREE]);
    expect(created.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-new:leaf-new", handle: "term_new" });
    expect(created.feishu.updateText()).toContain("herdr · 当前终端");
    await created.drive.close();

    // 启动 agent。
    const launched = await makeSession();
    launched.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await launched.drive.tick();
    await launched.drive.text("hi");
    b = launched.drive.persisted.binding!;
    await launched.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await launched.drive.card({ action: "launch_agent", worktreeId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    expect(launched.feishu.updateText()).toContain("Claude");
    await launched.drive.card({ action: "pick_agent_kind", worktreeId: WORKTREE, agent: "claude", pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    expect(launched.herdr.launched).toEqual([{ worktreeId: WORKTREE, agent: "claude" }]);
    expect(launched.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-launch:leaf-launch" });
    await launched.drive.close();

    // /new 与 /sessions。
    const cmd = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    cmd.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(cmd);
    await cmd.drive.text("/new demo");
    expect(cmd.herdr.createdWorkspaces).toEqual([{ worktreeId: "r1::/tmp/proj", name: "demo" }]);
    expect(cmd.feishu.lines().at(-1)).toBe("已创建 workspace「demo」。发 /sessions 刷新后就能选它。");
    await cmd.drive.text("/sessions");
    expect(JSON.stringify(cmd.feishu.cards.at(-1)!.card)).toContain("herdr · 选择 workspace");
    await cmd.drive.close();
  });
});

// 4. 安全：别的聊天/群聊点击被拒 ─────────

describe("补覆盖：安全", () => {
  beforeEach(() => { counter = 0; });

  it("群聊里点被转发的短卡或选择卡：一律拒绝，绑定不变", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE }), terminal({ paneKey: "tab-2:leaf-2", handle: "term_2" })])];
    await driveStartupAndTick(t);
    const short = await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-2:leaf-2" }, "picker-card", "chat_group");
    expect(short).toMatchObject({ toast: { type: "error", content: "无操作权限" } });
    expect(t.drive.persisted.binding?.target).toEqual(TERM_TARGET);
    // 选择卡被转发到群聊：不是已绑定的私聊，一律拒绝。
    await t.drive.text("/sessions");
    const b = t.drive.persisted.binding!;
    const stale = await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!, "chat_group");
    expect(stale).toMatchObject({ toast: { type: "error", content: "无操作权限" } });
    expect(t.herdr.created).toEqual([]);
    await t.drive.close();
  });
});

// 5. 去重：重投不穿透 ─────────

describe("补覆盖：消息去重", () => {
  beforeEach(() => { counter = 0; });

  it("未绑定、命令期间消费过的消息，重投后不会穿透到终端", async () => {
    const t = await makeSession();
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await t.drive.text("不该发出去", "m-first");
    await t.drive.text("/status", "m-cmd");
    await t.drive.tick();
    await selectTerminalTwoLevel(t);
    expect(t.drive.persisted.binding?.target).toEqual(TERM_TARGET);
    // 重投：已经在去重表里，不再转发。
    await t.drive.text("不该发出去", "m-first");
    await t.drive.text("/status", "m-cmd");
    expect(t.herdr.sends).toHaveLength(0);
    await t.drive.close();
  });
});

// 6. agent 退出 ─────────

describe("补覆盖：目标消失", () => {
  beforeEach(() => { counter = 0; });

  it("终端 agent 行消失：回复卡封口，清队列并说明丢了哪几条", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    await t.drive.text("第一件");
    await t.drive.text("第二件");
    expect(t.drive.persisted.queue[PANE]!.map((m) => m.text)).toEqual(["第一件", "第二件"]);
    t.herdr.setRow(null);
    await t.drive.tick();
    expect(t.feishu.lines().join("\n")).toContain("终端的 agent 已退出，丢掉 2 条排队消息：第一件｜第二件");
    expect(t.drive.persisted.queue[PANE]).toBeUndefined();
    expect(t.feishu.updates.some((u) => JSON.stringify(u.card).includes("agent 已退出"))).toBe(true);
    expect(t.herdr.sends).toHaveLength(0);
    await t.drive.close();
  });
});

// 7. 回复卡 ─────────

describe("补覆盖：回复卡", () => {
  beforeEach(() => { counter = 0; });

  it("建卡失败时完成的正文并进提醒", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    t.feishu.port.updateCard = async () => { throw new Error("card API down"); };
    t.herdr.screen = ["最终正文"]; // 回合结束时读画面当最终正文
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100, lastAssistantMessage: "最终正文" }));
    await t.drive.tick();
    const text = t.feishu.lines().join("\n");
    expect(text).toContain("· 已完成");
    expect(text).toContain("最终正文");
    await t.drive.close();
  });

  it("回复卡更新间隔不少于 1 秒", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    t.herdr.screen = ["frame-a"];
    await driveStartupAndTick(t);
    const before = t.feishu.updates.length;
    // 还没满 1 秒：画面变了也不写。
    t.herdr.screen = ["frame-b"];
    await t.drive.tick();
    expect(t.feishu.updates.length).toBe(before);
    // 时钟前进过 1 秒：积压的最新帧写出来。
    t.drive.advance(1100);
    await new Promise((r) => setTimeout(r, 20));
    await t.drive.flush();
    expect(t.feishu.updates.length).toBeGreaterThan(before);
    await t.drive.close();
  });
});

// 9. /history ─────────

describe("补覆盖：/history", () => {
  beforeEach(() => { counter = 0; });

  it("终端 /history 只有画面，没有更早的内容", async () => {
    {
    const fb = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    fb.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    fb.herdr.screen = ["画面行1", "画面行2"];
    await driveStartupAndTick(fb);
    await fb.drive.text("/history");
    expect(JSON.stringify(fb.feishu.cards.at(-1)!.card)).toContain("画面行1");
    await fb.drive.text("/history more");
    expect(fb.feishu.lines().at(-1)).toContain("没有更早的内容");
    await fb.drive.close();
    }
  });

  it("旧历史卡上的翻页按钮改读最新一页，不报过期", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    t.herdr.screen = ["画面行1"];
    await driveStartupAndTick(t);
    await t.drive.text("/history");
    await t.drive.card({ action: "history_page", latest: false }, "another-message");
    expect(t.feishu.lines().at(-1) ?? "").not.toContain("过期");
    expect(JSON.stringify(t.feishu.cards.at(-1)!.card)).toContain("画面行1");
    await t.drive.close();
  });
});

// 10. 未绑定目标的提醒 ─────────

describe("补覆盖：未绑定提醒", () => {
  beforeEach(() => { counter = 0; });

  it("未绑定终端进入 waiting 发短卡；点击后切换并把卡改成当前", async () => {
    const t = await makeSession();
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 })])];
    await t.drive.startup();
    await t.drive.text("hi");
    t.herdr.setRow(terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 + 100 }));
    await t.drive.tick();
    const ev = t.feishu.cards.at(-1)!;
    expect(JSON.stringify(ev.card)).toContain("终端在等人操作");
    const r = await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: PANE }, ev.messageId);
    expect(r).toMatchObject({ toast: { type: "success" } });
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: PANE });
    expect(t.feishu.updateText()).toContain("herdr · 当前终端");
    await t.drive.close();
  });

  it("已绑定目标的轮次结束不发短卡", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    t.herdr.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 100 }));
    await t.drive.tick();
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 200, lastAssistantMessage: "完成" }));
    await t.drive.tick();
    expect(t.feishu.cards.some((c) => JSON.stringify(c.card).includes("切到这个终端"))).toBe(false);
    await t.drive.close();
  });
});

// 11. 终端队列 ─────────

describe("补覆盖：终端队列", () => {
  beforeEach(() => { counter = 0; });

  it("一次轮次结束只发第一条；队列满会拒绝", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    await t.drive.text("第一件");
    await t.drive.text("第二件");
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100, lastAssistantMessage: "做完了" }));
    await t.drive.tick();
    expect(t.herdr.sends.map((s) => s.text)).toEqual(["第一件"]);
    expect(t.drive.persisted.queue[PANE]!.map((m) => m.text)).toEqual(["第二件"]);
    await t.drive.close();

    const full = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    full.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(full);
    for (let i = 0; i < 20; i++) await full.drive.text(`第 ${i} 条`);
    await full.drive.text("超了");
    expect(full.feishu.lines().at(-1)).toContain("队列已满");
    expect(full.drive.persisted.queue[PANE]).toHaveLength(20);
    await full.drive.close();
  });

  it("出队被拒（rejected）：移出队列并说明", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [{ id: "q1", text: "会被拒的", at: 1 }] }) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    t.herdr.sendResults = [{ ok: false, reason: "rejected" }];
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100, lastAssistantMessage: "做完了" }));
    await t.drive.tick();
    expect(t.feishu.lines().join("\n")).toContain("排队消息「会被拒的」没有发出（herdr 拒绝了它）");
    expect(t.drive.persisted.queue[PANE] ?? []).toEqual([]);
    await t.drive.close();
  });
});

// 12. 文案 ─────────

describe("补覆盖：文案", () => {
  beforeEach(() => { counter = 0; });

  it("/status、/sessions 在未绑定与 herdr 未连接时的回复", async () => {
    const t = await makeSession();
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await t.drive.text("/status");
    expect(t.feishu.lines().at(-1)).toBe("当前未绑定终端，请先选择终端。");
    await t.drive.close();

    const off = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    off.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(off);
    off.herdr.ready = false;
    await off.drive.tickFailed();
    await off.drive.text("/status");
    expect(off.feishu.lines().at(-1)).toBe("herdr 未连接，无法读取当前终端状态。");
    await off.drive.text("/sessions");
    expect(JSON.stringify(off.feishu.cards.at(-1)!.card)).toContain("herdr 未连接");
    await off.drive.close();
  });

  it("/close 带多余参数回用法；agent CLI 自己的斜杠命令当普通文字转发", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    await t.drive.text("/close now");
    expect(t.feishu.lines().at(-1)).toBe("用法：/close");
    t.drive.persisted.sendBehavior = "steer";
    for (const cmd of ["/helpful", "/compact", "/unknown"]) await t.drive.text(cmd);
    expect(t.herdr.sends.map((s) => s.text)).toEqual(["/helpful", "/compact", "/unknown"]);
    await t.drive.close();
  });
});

// ───────── 代码审阅修复（R2-FIX）─────────

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 需要处理卡上的某个按键按钮（send_key 的 value）。 */
function keyButton(card: FeishuCard): Record<string, unknown> {
  const hit = buttonsOf(card).find((v) => v.action === "send_key");
  if (!hit) throw new Error("no send_key button");
  return hit;
}

describe("R2-FIX：核心规则（写盘 await、claimSlot、启动顺序）", () => {
  beforeEach(() => { counter = 0; });

  it("tick 先于 startup：startup 之前不出队、不派发读取", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [{ id: "q1", text: "排队", at: 1 }] }) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    // 第一个周期早于 startup：只更新连通与可用性。
    await t.drive.tick();
    expect(t.herdr.sends).toEqual([]);
    expect(t.herdr.freshCalls).toEqual([]);
    expect(t.drive.persisted.queue[PANE]!.map((m) => m.text)).toEqual(["排队"]);
    await t.drive.startup();
    expect(t.herdr.freshCalls.length).toBeGreaterThan(0);
    expect(t.herdr.sends.map((s) => s.text)).toEqual(["排队"]);
    await t.drive.close();
  });

  it("本进程已派发的在途发送不会被 startup 当成上次进程的遗留清掉", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [{ id: "q1", text: "在发的", at: 1 }] }) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    let release!: () => void;
    t.herdr.sendGate = new Promise<void>((resolve) => { release = resolve; });
    t.session.postStartup();
    await t.drive.flush();
    expect(t.drive.lastSnapshot()!.inFlight[PANE]!.text).toBe("在发的"); // 已移进在途并落盘
    // 再投一次 startup：不能把这条在途当上次进程的遗留。
    t.session.postStartup();
    await t.drive.flush();
    expect(t.feishu.lines().join("\n")).not.toContain("可能已经发出");
    expect(t.drive.persisted.inFlight[PANE]!.text).toBe("在发的");
    release();
    await t.drive.flush();
    await t.drive.close();
  });

  it("A 发消息、核对在途时切到 B、A 的核对迟到：不写 B 的句柄；/close 关的是 B", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })])];
    t.herdr.terminals.set(WORKTREE, [terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    await driveStartupAndTick(t);
    let release!: () => void;
    t.herdr.freshGates = [new Promise<void>((resolve) => { release = resolve; })];
    t.drive.post("给 A 的");
    await t.drive.flush();
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    await t.drive.flush();
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    release();
    await t.drive.flush();
    // A 的核对迟到：绑定仍是 B，句柄没被 A 的核对改写。
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b", handle: "term_b" });
    await t.drive.text("/close");
    expect(t.herdr.closed).toEqual(["term_b"]);
    await t.drive.close();
  });

  it("发键前刷新本身失败：不发键，回“核对失败”，不作废需要处理卡，之后还能按", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 })])];
    t.herdr.screen = ["确认吗"];
    await driveStartupAndTick(t);
    const attention = t.feishu.cards.at(-1)!;
    const btn = keyButton(attention.card);
    t.herdr.freshScript = ["throw"]; // 刷新时的轮询失败
    const r = await t.drive.card({ action: "send_key", paneKey: PANE, stateStartedAt: T0, key: btn.key as TerminalKey }, attention.messageId);
    expect(r.toast.content).toBe("核对失败，按键未发送，请稍后再按");
    expect(t.herdr.keys).toEqual([]);
    // 卡没有过期（还有按键按钮），提示没变，下一次照常发出。
    expect(() => keyButton(t.feishu.updates.at(-1)!.card)).not.toThrow();
    const again = await t.drive.card({ action: "send_key", paneKey: PANE, stateStartedAt: T0, key: btn.key as TerminalKey }, attention.messageId);
    expect(again.toast.content).toBe("已发送");
    expect(t.herdr.keys).toHaveLength(1);
    await t.drive.close();
  });

  it("适配层现看一眼发现提示已变（rejected: prompt changed）：回“提示已变化，按键未发送，请看最新的卡”", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "blocked", stateStartedAt: T0 })])];
    t.herdr.screen = ["确认吗"];
    await driveStartupAndTick(t);
    const attention = t.feishu.cards.at(-1)!;
    t.herdr.keyResults = [{ ok: false, reason: "rejected", detail: REJECT_PROMPT_CHANGED }];
    const r = await t.drive.card({ action: "send_key", paneKey: PANE, stateStartedAt: T0, key: keyButton(attention.card).key as TerminalKey }, attention.messageId);
    expect(r.toast.content).toBe("提示已变化，按键未发送，请看最新的卡");
    await t.drive.close();
  });

  it("发送时终端里已启动 agent（rejected: agent running）与 agent 已退出（not_found: no agent）各有明确说明", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    t.herdr.sendResults = [{ ok: false, reason: "rejected", detail: REJECT_AGENT_RUNNING }, { ok: false, reason: "not_found", detail: REJECT_NO_AGENT }];
    await t.drive.text("第一条");
    await t.drive.text("第二条");
    expect(t.feishu.lines()).toEqual(["终端里启动了 agent，这条消息没有发出，请重发。", "agent 已退出，这条消息没有发出。"]);
    await t.drive.close();
  });

  it("启动中的 agent 行：不开回复卡；就绪后不算跑完一轮，不发“已完成”", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", starting: true })])];
    await driveStartupAndTick(t);
    expect(t.feishu.cards).toEqual([]);
    // 启动中按忙处理：消息排队。
    await t.drive.text("等启动");
    expect(t.herdr.sends).toEqual([]);
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100 }));
    await t.drive.tick();
    expect(t.feishu.cards).toEqual([]);
    expect(t.feishu.lines().some((l) => l.includes("已完成"))).toBe(false);
    await t.drive.close();
  });

  it.each(["steer", "interrupt"] as const)("/behavior %s 下启动中的 agent：消息排队，不发送，不按 Esc", async (behavior) => {
    const t = await makeSession({ persisted: { ...boundPersisted(TERM_TARGET), sendBehavior: behavior } });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", starting: true })])];
    await driveStartupAndTick(t);
    await t.drive.text("等启动");
    expect(t.herdr.sends).toEqual([]);
    expect(t.herdr.keys).toEqual([]);
    expect(t.drive.persisted.queue[PANE]).toHaveLength(1);
    await t.drive.close();
  });

  it("未绑定终端：启动中到就绪不提醒", async () => {
    const t = await makeSession();
    t.herdr.workspaces = [workspace([])];
    await t.drive.text("hi");
    const cardsBefore = t.feishu.cards.length;
    t.herdr.setRow(terminal({ paneKey: "tab-s:leaf-s", state: "working", starting: true }));
    await t.drive.tick();
    t.herdr.setRow(terminal({ paneKey: "tab-s:leaf-s", state: "done", stateStartedAt: T0 + 100 }));
    await t.drive.tick();
    expect(t.feishu.cards.length).toBe(cardsBefore);
    await t.drive.close();
  });

  it("/close 结果不确定后终端其实还在：再选它现查，清掉“已关闭”并切换；真关掉了就仍然拒绝", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    t.herdr.closeResults = [{ ok: false, reason: "unknown", detail: "timeout" }];
    await t.drive.text("/close");
    expect(t.drive.persisted.binding?.target).toBeNull();
    const pick: CardAction = { action: "select_terminal", worktreeId: WORKTREE, paneKey: PANE, pickerRevision: 1 };
    const back = await t.drive.card(pick, "picker-card");
    expect(back).toMatchObject({ toast: { type: "success", content: "已切换" } });
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: PANE });
    // 这次真的关掉了：终端不在快照里，再选就报不存在，且不会被当成还活着。
    await t.drive.text("/close");
    t.herdr.workspaces = [workspace([])];
    t.herdr.terminals.delete(WORKTREE);
    const gone = await t.drive.card(pick, "picker-card");
    expect(gone.toast.content).toContain("未切换：目标终端不存在");
    expect(t.drive.persisted.binding?.target).toBeNull();
    await t.drive.close();
  });

  it("/close A 在途时切到 B、再点旧卡选 A：核对读到 A 还活着，但关闭随后落定，仍拒绝，B 保持绑定", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    const both = [terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })];
    t.herdr.workspaces = [workspace(both)];
    t.herdr.terminals.set(WORKTREE, both);
    await driveStartupAndTick(t);
    let releaseClose!: () => void;
    t.herdr.closeGate = new Promise<void>((resolve) => { releaseClose = resolve; });
    t.drive.post("/close");
    await t.drive.flush();
    const toB = t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" }, "short-card");
    await t.drive.flush();
    expect((await toB).toast.type).toBe("success");
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    let releaseProbe!: () => void;
    t.herdr.freshGates = [new Promise<void>((resolve) => { releaseProbe = resolve; })];
    const back = t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: PANE });
    await t.drive.flush();
    releaseClose();
    await t.drive.flush();
    releaseProbe();
    await t.drive.flush();
    expect((await back).toast.content).toContain("这个目标刚刚被关闭");
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    await t.drive.close();
  });

  it("绑定的终端被拖到别的 workspace：绑定跟过去并落盘，/shell 的 cwd 用新的 workspace；旧卡上点它也不报不存在", async () => {
    const sh = recordingShell();
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET), shell: sh.port });
    const moved = (paneKey: string, handle: string): TerminalSummary => terminal({ paneKey, handle, worktreeId: "w9" });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })]), workspace([], { id: "w9", directory: "/tmp/w9" })];
    await driveStartupAndTick(t);
    const previous = t.herdr.row(PANE);
    t.herdr.workspaces[0]!.agents = [moved(PANE, "term_1")];
    await t.drive.tick({ key: PANE, previous, next: moved(PANE, "term_1"), worktreeId: "w9" });
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: PANE, worktreeId: "w9" });
    expect(t.drive.lastSnapshot()?.binding?.target).toMatchObject({ worktreeId: "w9" });
    await t.drive.text("/shell pwd");
    expect(sh.started.at(-1)).toMatchObject({ cwd: "/tmp/w9" });
    // 另一个被拖走的终端：旧卡上的 worktreeId 已过期，现查仍找得到，切换后绑定在新 workspace。
    t.herdr.workspaces[0]!.agents.push(moved("tab-b:leaf-b", "term_b"));
    const r = await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" }, "short-card");
    expect(r).toMatchObject({ toast: { type: "success" } });
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b", worktreeId: "w9" });
    await t.drive.close();
  });

  it("旧卡上的创建按钮：workspace 名字对不上（herdr 重启后 id 重排）就什么都不建，把卡换成最新的列表", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    const stale = "旧名字";
    const actions: CardAction[] = [
      { action: "new_terminal", worktreeId: WORKTREE, workspaceName: stale, pickerRevision: 0 },
      { action: "launch_agent", worktreeId: WORKTREE, workspaceName: stale, pickerRevision: 0 },
      { action: "pick_agent_kind", worktreeId: WORKTREE, workspaceName: stale, agent: "claude", pickerRevision: 0 },
      { action: "new_terminal", worktreeId: "w-missing", workspaceName: "master", pickerRevision: 0 },
    ];
    for (const action of actions) {
      const r = await t.drive.card(action, "old-card");
      expect(r).toMatchObject({ toast: { type: "warning", content: "workspace 列表已变化，已刷新，请重新选择" } });
      expect(t.feishu.updateText()).toContain("herdr · 选择 workspace");
    }
    expect(t.herdr.created).toEqual([]);
    expect(t.herdr.launched).toEqual([]);
    // 名字对得上照常创建；没带名字的旧卡也照旧放行。
    await t.drive.card({ action: "new_terminal", worktreeId: WORKTREE, workspaceName: "master", pickerRevision: 0 }, "old-card");
    expect(t.herdr.created).toEqual([WORKTREE]);
    await t.drive.close();
  });

  it("被拒绝的旧创建按钮把卡换回 workspace 列表后，没带 workspace 的“刷新”不再打开被拒绝的那个", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    await t.drive.card({ action: "refresh_agents", workspaceId: WORKTREE, pickerRevision: 0 }, "old-card");
    expect(t.drive.persisted.binding?.pickerWorkspaceId).toBe(WORKTREE);
    await t.drive.card({ action: "new_terminal", worktreeId: WORKTREE, workspaceName: "旧名字", pickerRevision: 0 }, "old-card");
    expect(t.drive.persisted.binding?.pickerWorkspaceId).toBeNull();
    await t.drive.card({ action: "refresh_agents", pickerRevision: 0 }, "old-card");
    expect(t.feishu.updateText()).toContain("herdr · 选择 workspace");
    await t.drive.close();
  });

  it("绑定终端被拖走后再点旧卡上的同一个终端：已是当前终端，不重新切换", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    const moved = terminal({ paneKey: PANE, worktreeId: "w9" });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })]), workspace([], { id: "w9", directory: "/tmp/w9" })];
    await driveStartupAndTick(t);
    const previous = t.herdr.row(PANE);
    t.herdr.workspaces[0]!.agents = [moved];
    await t.drive.tick({ key: PANE, previous, next: moved, worktreeId: "w9" });
    expect(t.drive.persisted.binding?.target).toMatchObject({ worktreeId: "w9" });
    const calls = t.herdr.freshCalls.length;
    const a = await t.drive.card({ action: "select_terminal", worktreeId: WORKTREE, paneKey: PANE, pickerRevision: 0 }, "old-card");
    const b = await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: PANE }, "short-card");
    expect(a.toast.content).toBe("已是当前终端，无需切换");
    expect(b.toast.content).toBe("已是当前终端，无需切换");
    expect(t.herdr.freshCalls.length).toBe(calls);
    await t.drive.close();
  });

  it("/status 时终端已被拖到别的 workspace：卡上是新 workspace 的目录", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })]), workspace([], { id: "w9", name: "moved-ws", directory: "/tmp/w9" })];
    await driveStartupAndTick(t);
    t.herdr.workspaces[0]!.agents = [terminal({ paneKey: PANE, worktreeId: "w9" })];
    await t.drive.text("/status");
    expect(t.feishu.cardText(t.feishu.cards.length - 1)).toContain("/tmp/w9");
    expect(t.drive.persisted.binding?.target).toMatchObject({ worktreeId: "w9" });
    await t.drive.close();
  });

  it("尚无绑定（从未私聊）时群聊点卡片：一律拒绝，不建立绑定", async () => {
    const t = await makeSession();
    const r = await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: PANE }, "card_x", "chat_group");
    expect(r).toMatchObject({ toast: { type: "error", content: "无操作权限" } });
    expect(t.drive.persisted.binding).toBeNull();
    await t.drive.close();
  });

  it("切到 B 时写盘失败：之后成功 tick 重试写盘，落盘快照里是 B", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })])];
    t.herdr.terminals.set(WORKTREE, [terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    await driveStartupAndTick(t);
    t.drive.setSaveFails(true);
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    await t.drive.flush();
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    expect(t.drive.lastSnapshot()?.binding?.target).not.toMatchObject({ paneKey: "tab-b:leaf-b" });
    t.drive.setSaveFails(false);
    await t.drive.tick();
    expect(t.drive.lastSnapshot()?.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    await t.drive.close();
  });

  it("新开 shell 连发两条命令：不设 sent、不排队", async () => {
    const t = await makeSession();
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await t.drive.tick();
    await t.drive.text("hi");
    const b = t.drive.persisted.binding!;
    await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.card({ action: "new_terminal", worktreeId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.text("echo one");
    await t.drive.text("echo two");
    expect(t.herdr.sends.map((s) => s.text)).toEqual(["echo one", "echo two"]);
    expect(t.drive.persisted.queue["tab-new:leaf-new"]).toBeUndefined();
    await t.drive.close();
  });
});

describe("R2-FIX：卡住与显示", () => {
  beforeEach(() => { counter = 0; });

  it("终端核对期间的轮询看到 done→done（新的 stateStartedAt，即新的一次完成）：是已结束的一轮，出最终卡并提醒", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    const done1 = terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 });
    t.herdr.workspaces = [workspace([done1])];
    t.herdr.terminals.set(WORKTREE, [done1]);
    await driveStartupAndTick(t);
    let release!: () => void;
    t.herdr.freshGates = [new Promise<void>((resolve) => { release = resolve; })];
    t.drive.post("核对中");
    await t.drive.flush();
    t.herdr.screen = ["别的"];
    const done2 = terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 50 });
    t.herdr.workspaces[0]!.agents = [done2];
    t.herdr.terminals.set(WORKTREE, [done2]);
    t.herdr.emit({ key: PANE, previous: done1, next: done2, worktreeId: WORKTREE });
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(1);
    expect(JSON.stringify(t.feishu.cards[0]!.card)).toContain("别的");
    expect(t.feishu.lines().join("\n")).toContain("已完成");
    release();
    await t.drive.flush();
    await t.drive.close();
  });

  it("提示变化：FIFO 中剩余的按键都被作废并各回一个 toast", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 })])];
    t.herdr.screen = ["确认吗"];
    await driveStartupAndTick(t);
    const attention = t.feishu.cards.at(-1)!;
    const btn = keyButton(attention.card);
    let release!: () => void;
    t.herdr.freshGates = [new Promise<void>((resolve) => { release = resolve; })];
    const first = t.drive.postCard({ action: "send_key", paneKey: PANE, stateStartedAt: T0, key: btn.key as TerminalKey }, attention.messageId);
    await t.drive.flush();
    const second = t.drive.postCard({ action: "send_key", paneKey: PANE, stateStartedAt: T0, key: btn.key as TerminalKey }, attention.messageId);
    await t.drive.flush();
    // 提示变了：核对不一致，两个按键都回“提示已变化”。
    t.herdr.setRow(terminal({ paneKey: PANE, state: "blocked", stateStartedAt: T0 + 100 }));
    release();
    await t.drive.flush();
    expect((await first).toast.content).toBe("提示已变化，请看最新的卡");
    expect((await second).toast.content).toBe("提示已变化，请看最新的卡");
    await t.drive.close();
  });

  it("关闭时 FIFO 剩余按键与挂着的按键回调都回“服务已关闭”；关闭后点卡片也回它", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 })])];
    t.herdr.screen = ["确认吗"];
    await driveStartupAndTick(t);
    const attention = t.feishu.cards.at(-1)!;
    const btn = keyButton(attention.card);
    let release!: () => void;
    t.herdr.freshGates = [new Promise<void>((resolve) => { release = resolve; })];
    const first = t.drive.postCard({ action: "send_key", paneKey: PANE, stateStartedAt: T0, key: btn.key as TerminalKey }, attention.messageId);
    await t.drive.flush();
    const second = t.drive.postCard({ action: "send_key", paneKey: PANE, stateStartedAt: T0, key: btn.key as TerminalKey }, attention.messageId);
    await t.drive.flush();
    await t.drive.close();
    expect((await first).toast.content).toBe("服务已关闭");
    expect((await second).toast.content).toBe("服务已关闭");
    const after = await t.session.handleCardAction({ messageId: "c", chatId: CHAT, action: { action: "navigate", destination: "help" } });
    expect(after.toast.content).toBe("服务已关闭");
    release?.();
  });

  it("收尾的画面读取迟到（读取发起后新回合开始）：A 的收尾与提醒不丢，B 的卡不被标成已完成", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await t.drive.startup();
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 }));
    await t.drive.flush();
    let release!: () => void;
    t.herdr.screenGate = new Promise<void>((resolve) => { release = resolve; });
    t.herdr.emit(); await t.drive.flush();
    t.herdr.emit(); await t.drive.flush();
    t.herdr.emit(); await t.drive.flush(); // finalWait 归零 → 派发收尾读画面（被 gate 按住）
    // 读取已经在途后新回合才开始。
    t.herdr.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 1000 }));
    await t.drive.flush();
    release();
    await t.drive.flush();
    // 节流窗过后，B 的回复卡（待写）也写出来。
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    const aCard = t.feishu.cards[0]!.messageId;
    const bCard = t.feishu.cards[1]!.messageId;
    // A 的收尾不丢：A 的卡写成“已完成”，提醒发出来。
    expect(t.feishu.updates.some((u) => u.messageId === aCard && JSON.stringify(u.card).includes("已完成"))).toBe(true);
    expect(t.feishu.lines().some((l) => l.includes("· 已完成"))).toBe(true);
    // B 的卡不被标成“已完成”。
    expect(t.feishu.updates.filter((u) => u.messageId === bCard).every((u) => !JSON.stringify(u.card).includes("已完成"))).toBe(true);
    await t.drive.close();
  });

  it("收尾的画面读取（新回合在读取发起前开始）：A 的收尾与提醒不丢，B 的卡不被标成已完成", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await t.drive.startup();
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 }));
    await t.drive.flush();
    // 新回合在兜底读取派发之前就开始。
    t.herdr.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 1000 }));
    await t.drive.flush();
    let release!: () => void;
    t.herdr.screenGate = new Promise<void>((resolve) => { release = resolve; });
    t.herdr.emit(); await t.drive.flush();
    t.herdr.emit(); await t.drive.flush(); // A 的 finalWait 归零 → 兜底读取（绑定 A 的卡）
    release();
    await t.drive.flush();
    // 节流窗过后，B 的回复卡（待写）也写出来。
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    const aCard = t.feishu.cards[0]!.messageId;
    const bCard = t.feishu.cards[1]!.messageId;
    expect(t.feishu.updates.some((u) => u.messageId === aCard && JSON.stringify(u.card).includes("已完成"))).toBe(true);
    expect(t.feishu.lines().some((l) => l.includes("· 已完成"))).toBe(true);
    expect(t.feishu.updates.filter((u) => u.messageId === bCard).every((u) => !JSON.stringify(u.card).includes("已完成"))).toBe(true);
    await t.drive.close();
  });

  it("/shell 轮询不重叠：上一轮未返回不发下一轮，结果卡只发一次", async () => {
    const shell = recordingShell();
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET), shell: shell.port });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    let release!: () => void;
    shell.setPollGate(new Promise<void>((resolve) => { release = resolve; }));
    t.drive.post("/shell echo hi");
    await t.drive.flush();
    await sleep(30);
    await t.drive.flush();
    expect(shell.polls()).toBe(1); // 定时器再触发也不发下一轮
    const id = shell.started[0]!.id;
    shell.finish(id, 0, "hi");
    release();
    await sleep(30);
    await t.drive.flush();
    expect(t.feishu.cards.filter((c) => JSON.stringify(c.card).includes("echo hi"))).toHaveLength(1);
    await t.drive.close();
  });
});

describe("R2-FIX：卡片在途与交错的边界", () => {
  beforeEach(() => { counter = 0; });

  it("回复卡建卡在途时回合结束：等拿到 messageId 后 updateCard，不再多发一张", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    let release!: () => void;
    t.feishu.setSendCardGate(new Promise<void>((resolve) => { release = resolve; }));
    t.session.postStartup();
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(0); // 建卡在途
    t.herdr.screen = ["答案"]; // 回合结束时读画面当最终正文
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0, lastAssistantMessage: "答案" }));
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(0); // 不再另发一张
    release();
    await t.drive.flush();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(1);
    expect(t.feishu.updates.length).toBeGreaterThan(0);
    expect(JSON.stringify(t.feishu.updates.at(-1)!.card)).toContain("答案");
    await t.drive.close();
  });

  it("需要处理卡建卡在途时被过期：拿到 messageId 后补写过期", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 })])];
    t.herdr.screen = ["确认吗"];
    let release!: () => void;
    t.feishu.setSendCardGate(new Promise<void>((resolve) => { release = resolve; }));
    t.session.postStartup();
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(0);
    t.herdr.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 100 }));
    await t.drive.flush();
    release();
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(1);
    expect(t.feishu.updates.length).toBeGreaterThan(0);
    expect(buttonsOf(t.feishu.updates.at(-1)!.card)).toHaveLength(0); // 过期卡没有按键
    await t.drive.close();
  });

  it("选择卡旧结果不覆盖新卡：listTerminals 的 epoch 变了就丢弃", async () => {
    const t = await makeSession();
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await t.drive.startup();
    await t.drive.text("hi");
    const b = t.drive.persisted.binding!;
    // 展开 workspace：listTerminals 被按住。
    let release!: () => void;
    t.herdr.listGate = new Promise<void>((resolve) => { release = resolve; });
    const first = t.drive.postCard({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.flush();
    // 期间又点了一次同一个 workspace：epoch 前进，第一次的结果不得覆盖。
    const second = t.drive.postCard({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.flush();
    const updatesBefore = t.feishu.updates.length;
    release();
    await t.drive.flush();
    await first;
    await second;
    // 只有最新一次写得进去：旧结果被丢弃。
    expect(t.feishu.updates.length).toBe(updatesBefore + 1);
    await t.drive.close();
  });

  it("手发给终端 A、核对在途时切走、核对发现 A 不在：按“切换中”报告，不动当前绑定", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })])];
    t.herdr.terminals.set(WORKTREE, [terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    await driveStartupAndTick(t);
    let release!: () => void;
    t.herdr.freshGates = [new Promise<void>((resolve) => { release = resolve; })];
    t.drive.post("给 A 的");
    await t.drive.flush();
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    await t.drive.flush();
    // A 从快照里消失。
    t.herdr.workspaces[0]!.agents = t.herdr.workspaces[0]!.agents.filter((a) => a.paneKey !== PANE);
    t.herdr.terminals.set(WORKTREE, [terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    release();
    await t.drive.flush();
    // 迟到的核对（代次已变）：不发送、不解绑，只按“切换中”报告。
    expect(t.feishu.lines().join("\n")).toContain("切换中：此消息未发送，请切换后重发。");
    expect(t.herdr.sends).toEqual([]);
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    await t.drive.close();
  });

  it("pick_agent_kind 启动终端 agent 失败：文案为“没能启动 <agent>，请稍后再试。”", async () => {
    const t = await makeSession();
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await t.drive.tick();
    await t.drive.text("hi");
    const b = t.drive.persisted.binding!;
    await t.drive.card({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    await t.drive.card({ action: "launch_agent", worktreeId: WORKTREE, pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    t.herdr.launchResults = ["throw"];
    await t.drive.card({ action: "pick_agent_kind", worktreeId: WORKTREE, agent: "claude", pickerRevision: b.pickerRevision }, b.pickerMessageId!);
    expect(t.feishu.lines().at(-1)).toBe("没能启动 claude，请稍后再试。");
    await t.drive.close();
  });

  it("危险命令确认卡发送失败：清掉暂存并回“确认卡发送失败，命令未执行。”", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    t.feishu.setSendCardFails(true);
    await t.drive.text("/shell rm -rf /tmp/whatever");
    expect(t.drive.persisted.shellPending).toBeNull();
    expect(t.feishu.lines().at(-1)).toBe("确认卡发送失败，命令未执行。");
    await t.drive.close();
  });

  it("终端进入 waiting：回复卡阶段切到“等待处理”", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    t.herdr.setRow(terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 }));
    await t.drive.tick();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    expect(t.feishu.updateText()).toContain("等待处理");
    await t.drive.close();
  });

  it("写盘失败与 /shell 交错：恢复后快照里 shellJobs 与队列并存", async () => {
    const shell = recordingShell();
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET), shell: shell.port });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    t.drive.setSaveFails(true);
    await t.drive.text("/shell pwd"); // 启动成功、写盘失败
    expect(t.drive.persisted.shellJobs).toHaveLength(1);
    await t.drive.text("排队的一条"); // 忙 → 入队
    t.drive.setSaveFails(false);
    await t.drive.tick(); // 重试写盘
    const snap = t.drive.lastSnapshot()!;
    expect(snap.shellJobs).toHaveLength(1);
    expect(snap.queue[PANE]!.map((m) => m.text)).toEqual(["排队的一条"]);
    await t.drive.close();
  });
});



// ───────── 代码审阅第二轮（R2-FIX2）─────────

describe("R2-FIX2：回复卡写协调器、迟到结果与 shell 轮询", () => {
  beforeEach(() => { counter = 0; });

  const reminders = (t: T): number => t.feishu.lines().filter((l) => l.includes("· 已完成")).length;

  it("正常收尾只发一次提醒：推进时间超过节流窗后仍是一条", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100, lastAssistantMessage: "答案正文" }));
    await t.drive.tick();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    expect(reminders(t)).toBe(1);
    // 再推进一个节流窗：旧实现把待写记录留着，会再写一遍、提醒发两次。
    t.drive.advance(2500);
    await sleep(20);
    await t.drive.flush();
    expect(reminders(t)).toBe(1);
    await t.drive.close();
  });

  it("建卡在途时回合结束、紧接着新回合开始：两回合的终态与提醒都不丢", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    let release!: () => void;
    t.feishu.setSendCardGate(new Promise<void>((resolve) => { release = resolve; }));
    t.session.postStartup();
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(0); // A 的建卡在途
    // A 结束（有正文）：终态与提醒积压。
    t.herdr.screen = ["A 的答案"]; // 回合结束时读画面当最终正文
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0, lastAssistantMessage: "A 的答案" }));
    await t.drive.flush();
    // B 紧接着开始：不能覆盖 A 的终态与提醒。
    t.herdr.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 1000 }));
    await t.drive.flush();
    release();
    await t.drive.flush();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    expect(reminders(t)).toBe(1);
    expect(t.feishu.updates.some((u) => JSON.stringify(u.card).includes("A 的答案"))).toBe(true);
    // B 也有自己的卡。
    expect(t.feishu.cards).toHaveLength(2);
    await t.drive.close();
  });

  it("建卡失败时回合结束：正文并进文字提醒发出", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    t.feishu.setSendCardFails(true);
    await t.drive.startup();
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(0); // 建卡失败
    t.herdr.screen = ["最终正文内容"]; // 回合结束时读画面当最终正文
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100, lastAssistantMessage: "最终正文内容" }));
    await t.drive.flush();
    const text = t.feishu.lines().join("\n");
    expect(text).toContain("· 已完成");
    expect(text).toContain("最终正文内容");
    await t.drive.close();
  });

  it("/status 结果迟到（已切到 B）：不改 B 的绑定；/close 关的是 B", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })])];
    t.herdr.terminals.set(WORKTREE, [terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    await driveStartupAndTick(t);
    let release!: () => void;
    t.herdr.freshGates = [new Promise<void>((resolve) => { release = resolve; })];
    t.drive.post("/status");
    await t.drive.flush();
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    await t.drive.flush();
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b" });
    release();
    await t.drive.flush();
    // A 的 /status 结果迟到：绑定仍是 B 的句柄。
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: "tab-b:leaf-b", handle: "term_b" });
    await t.drive.text("/close");
    expect(t.herdr.closed).toEqual(["term_b"]);
    await t.drive.close();
  });

  it("A→B→A 期间第一次核对迟到返回“不存在”：不影响当前绑定与队列", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [{ id: "q1", text: "排队的", at: 1 }] }) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })])];
    t.herdr.terminals.set(WORKTREE, [terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    // startup 的核对用已解决的闸门；紧接着出队的核对用按住的那个（迟到的就是它）。
    let release!: () => void;
    t.herdr.freshGates = [Promise.resolve(), new Promise<void>((resolve) => { release = resolve; })];
    void t.drive.startup();
    await t.drive.flush();
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    await t.drive.flush();
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: PANE });
    await t.drive.flush();
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: PANE });
    t.herdr.freshScript = [null]; // 迟到的核对报“终端不存在”
    release();
    await t.drive.flush();
    // 迟到的核对不得因“不存在”去清当前绑定与队列。
    expect(t.feishu.lines().join("\n")).not.toContain("已解除绑定");
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: PANE });
    await t.drive.close();
  });

  it("终端核对期间进入 waiting：出队不发送、留队首；下一个 done 才发", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [{ id: "q1", text: "排队的", at: 1 }] }) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 })])];
    // startup 的核对用已解决的闸门；紧接着出队的核对用按住的那个。
    let release!: () => void;
    t.herdr.freshGates = [Promise.resolve(), new Promise<void>((resolve) => { release = resolve; })];
    void t.drive.startup();
    await t.drive.flush();
    t.herdr.setRow(terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 }));
    await t.drive.flush();
    release();
    await t.drive.flush();
    expect(t.herdr.sends).toEqual([]);
    expect(t.drive.persisted.queue[PANE]?.map((m) => m.text)).toEqual(["排队的"]);
    // 下一个 done：出队发出。
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100 }));
    await t.drive.tick();
    expect(t.herdr.sends.map((s) => s.text)).toEqual(["排队的"]);
    await t.drive.close();
  });

  it("/status 轮询失败：回“herdr 未连接，无法读取当前终端状态。”，不改绑定", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    t.herdr.freshScript = ["throw"];
    await t.drive.text("/status");
    expect(t.feishu.lines().at(-1)).toBe("herdr 未连接，无法读取当前终端状态。");
    expect(t.drive.persisted.binding?.target).toEqual(TERM_TARGET);
    await t.drive.close();
  });

  it("切换核对轮询失败：按“herdr 未连接”拒绝，保留原绑定", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })])];
    t.herdr.terminals.set(WORKTREE, [terminal({ paneKey: PANE }), terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" })]);
    await driveStartupAndTick(t);
    t.herdr.freshScript = ["throw"];
    const r = await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    expect(r.toast.content).toBe("未切换：herdr 未连接，保留原绑定。");
    expect(t.drive.persisted.binding?.target).toMatchObject({ paneKey: PANE });
    await t.drive.close();
  });

  it("入队写盘失败：磁盘恢复后的成功 tick 补写，快照里有这条消息", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await driveStartupAndTick(t);
    t.drive.setSaveFails(true);
    await t.drive.text("排队的一条"); // 忙 → 入队；写盘失败
    t.drive.setSaveFails(false);
    await t.drive.tick(); // stepTail 重试写盘
    const snap = t.drive.lastSnapshot()!;
    expect(snap.queue[PANE]?.map((m) => m.text)).toEqual(["排队的一条"]);
    await t.drive.close();
  });

  it("/shell kill 的死活确认与定时轮询重叠：结果卡只发一次", async () => {
    const shell = recordingShell();
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET), shell: shell.port });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE })])];
    await driveStartupAndTick(t);
    await t.drive.text("/shell sleep 100");
    const id = shell.started[0]!.id;
    // kill 的死活确认与定时轮询都在途（按住）：死活确认先返回“还在跑”，
    // 它释放轮询占位后定时器又发起一轮，于是两轮普通轮询同时在途。
    let releaseKill!: () => void;
    let releasePoll1!: () => void;
    let releasePoll2!: () => void;
    shell.setPollGates([
      new Promise((r) => { releaseKill = r; }),
      new Promise((r) => { releasePoll1 = r; }),
      new Promise((r) => { releasePoll2 = r; }),
    ]);
    t.drive.post(`/shell kill ${id}`);
    await t.drive.flush();
    await sleep(30); // 定时轮询起来
    expect(shell.polls()).toBeGreaterThanOrEqual(2);
    releaseKill();
    await t.drive.flush();
    await sleep(30); // 释放占位后定时器再发一轮
    shell.finish(id, 0, "out");
    releasePoll1();
    releasePoll2();
    await sleep(30);
    await t.drive.flush();
    await sleep(30);
    await t.drive.flush();
    expect(t.feishu.cards.filter((c) => JSON.stringify(c.card).includes("out"))).toHaveLength(1);
    await t.drive.close();
  });
});

// ───────── 代码审阅第三轮（R2-FIX3）─────────

describe("R2-FIX3：shell 遗留队列、收尾等待与建卡重试", () => {
  beforeEach(() => { counter = 0; });

  const reminders = (t: T): number => t.feishu.lines().filter((l) => l.includes("· 已完成")).length;

  it("重启：绑定的终端只剩 shell、遗留队列非空 → 不当命令发出，丢弃并落盘说明", async () => {
    const t = await makeSession({
      persisted: boundPersisted(TERM_TARGET, { [PANE]: [
        { id: "q1", text: "给 agent 的第一件", at: 1 },
        { id: "q2", text: "给 agent 的第二件", at: 2 },
      ] }),
    });
    // 停机期间 agent 退出：首份快照就是只剩 shell 的基线，没有“agent 消失”事件可清队列。
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, agent: null, state: null, stateStartedAt: null })])];
    await t.drive.startup();
    expect(t.herdr.sends).toEqual([]);
    expect(t.feishu.lines().join("\n")).toContain("终端里的 agent 已退出，这些排队消息没有发出：给 agent 的第一件｜给 agent 的第二件");
    expect(t.drive.persisted.queue[PANE]).toBeUndefined();
    expect(t.drive.lastSnapshot()?.queue[PANE]).toBeUndefined();
    await t.drive.close();
  });

  it("切走再切回：期间 agent 退出，切回时丢弃遗留队列；之后在这个 shell 连发两条仍都发出", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [{ id: "q1", text: "遗留的一条", at: 1 }] }) });
    // A 在跑：遗留队列留在原位（不因空闲被出队发送）。
    const aRow = terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 });
    const bRow = terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" });
    t.herdr.workspaces = [workspace([aRow, bRow])];
    t.herdr.terminals.set(WORKTREE, [aRow, bRow]);
    await driveStartupAndTick(t);
    // 切到 B：A 的遗留队列保留。
    await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    expect(t.drive.persisted.queue[PANE]?.map((m) => m.text)).toEqual(["遗留的一条"]);
    // 期间 A 的 agent 退出：只剩 shell。
    const aShell = terminal({ paneKey: PANE, agent: null, state: null, stateStartedAt: null });
    t.herdr.workspaces = [workspace([aShell, bRow])];
    t.herdr.terminals.set(WORKTREE, [aShell, bRow]);
    // 切回 A：采纳时丢弃遗留队列并逐条说明。
    await t.drive.card({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: PANE });
    expect(t.herdr.sends).toEqual([]);
    expect(t.feishu.lines().join("\n")).toContain("终端里的 agent 已退出，这些排队消息没有发出：遗留的一条");
    expect(t.drive.persisted.queue[PANE]).toBeUndefined();
    // 之后在这个 shell 上连发两条：第一条在途时第二条入队，随后都发出。
    let release!: () => void;
    t.herdr.sendGate = new Promise<void>((resolve) => { release = resolve; });
    t.drive.post("echo one");
    await t.drive.flush();
    void t.drive.post("echo two");
    await t.drive.flush();
    expect(t.drive.persisted.queue[PANE]?.map((m) => m.text)).toEqual(["echo two"]);
    release();
    await t.drive.flush();
    expect(t.herdr.sends.map((s) => s.text)).toEqual(["echo one", "echo two"]);
    expect(t.drive.persisted.queue[PANE]).toBeUndefined();
    await t.drive.close();
  });

  it("A 结束未回填进入收尾等待后 B 紧接着开始并结束：A 的完成提醒不丢", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await t.drive.startup(); // A 的回复卡
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0, lastAssistantMessage: null }));
    await t.drive.flush(); // A 结束但没有正文回填 → 收尾等待
    t.herdr.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 1000 }));
    await t.drive.flush(); // B 紧接着开始（在 A 的兜底读取发起之前）
    expect(reminders(t)).toBe(1); // A 以“不完整”收尾，提醒已发
    t.herdr.screen = ["B 的答案"]; // 回合结束时读画面当最终正文
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 1000, lastAssistantMessage: "B 的答案" }));
    await t.drive.flush(); // B 结束：它自己的收尾与提醒
    expect(reminders(t)).toBe(2);
    await t.drive.close();
  });

  it("B 仍在运行时 A 的兜底读取不发起：A 的卡不会被贴进 B 的画面", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await t.drive.startup(); // A 的回复卡
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0, lastAssistantMessage: null }));
    await t.drive.flush(); // A 进入收尾等待
    t.herdr.screen = ["B 正在跑的画面"];
    t.herdr.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 1000 }));
    await t.drive.flush(); // B 开始，且仍在运行
    // 推进若干成功周期：A 的兜底读取若发起，会读到 B 的画面。
    await t.drive.tick();
    await t.drive.tick();
    await t.drive.tick();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    const aCard = t.feishu.cards[0]!.messageId;
    expect(t.feishu.updates.filter((u) => u.messageId === aCard).every((u) => !JSON.stringify(u.card).includes("B 正在跑的画面"))).toBe(true);
    expect(reminders(t)).toBe(1);
    await t.drive.close();
  });

  it("建卡超时的重试保留收尾信息：正文（卡片）与完成提醒都不丢", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const realSendCard = t.feishu.port.sendCard.bind(t.feishu.port);
    let calls = 0;
    t.feishu.port.sendCard = async (chatId, card) => {
      calls += 1;
      // 第一次等价于写卡链超时放行：结果 ok、messageId 未知。第二次是重试。
      if (calls === 1) { await gate; return undefined as unknown as string; }
      return realSendCard(chatId, card);
    };
    t.session.postStartup();
    await t.drive.flush();
    expect(t.feishu.cards).toHaveLength(0); // 建卡在途
    // A 结束（有正文）：终态与完成提醒积压在 pending（建卡仍在途）。
    t.herdr.screen = ["最终答案"]; // 回合结束时读画面当最终正文
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0, lastAssistantMessage: "最终答案" }));
    await t.drive.flush();
    release(); // “超时”返回：重试不得用普通写入覆盖收尾信息
    await t.drive.flush();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    expect(t.feishu.lines().some((l) => l.includes("· 已完成"))).toBe(true);
    expect(t.feishu.cards.some((c) => JSON.stringify(c.card).includes("最终答案"))).toBe(true);
    await t.drive.close();
  });

  it("建卡超时的重试最终也失败：正文并进文字提醒发出", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    t.feishu.port.sendCard = async () => {
      calls += 1;
      if (calls === 1) { await gate; return undefined as unknown as string; }
      throw new Error("card API down");
    };
    t.session.postStartup();
    await t.drive.flush();
    t.herdr.screen = ["最终答案"]; // 回合结束时读画面当最终正文
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0, lastAssistantMessage: "最终答案" }));
    await t.drive.flush();
    release();
    await t.drive.flush();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    const text = t.feishu.lines().join("\n");
    expect(text).toContain("· 已完成");
    expect(text).toContain("最终答案");
    await t.drive.close();
  });
});

// ───────── 代码审阅第四轮（R2-FIX4）─────────

describe("R2-FIX4：清理不碰在途、收尾等待的单一入口", () => {
  beforeEach(() => { counter = 0; });

  const reminders = (t: T): number => t.feishu.lines().filter((l) => l.includes("· 已完成")).length;
  const shellRow = (over: Partial<TerminalSummary> = {}): TerminalSummary =>
    terminal({ paneKey: PANE, agent: null, state: null, stateStartedAt: null, ...over });

  it("清理不碰在途：shell 命令已发起发送时切走再切回，不报“没有发出”，发送结果照常", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [
      { id: "c1", text: "echo one", at: 1, forAgent: false },
      { id: "c2", text: "echo two", at: 2, forAgent: false },
    ] }) });
    const bRow = terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" });
    t.herdr.workspaces = [workspace([shellRow(), bRow])];
    t.herdr.terminals.set(WORKTREE, [shellRow(), bRow]);
    let release!: () => void;
    t.herdr.sendGate = new Promise<void>((resolve) => { release = resolve; });
    void t.drive.startup();
    await t.drive.flush(); // 出队 c1（send 按住，仍在途），c2 留队
    expect(t.drive.lastSnapshot()?.inFlight[PANE]?.text).toBe("echo one");
    // 切到 B，再切回 A：采纳时的清理不得动在途记录，也不得报“没有发出”。
    // （发送被按住，idle 不会返回，用 postCard + flush 推进。）
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    await t.drive.flush();
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: PANE });
    await t.drive.flush();
    expect(t.drive.persisted.inFlight[PANE]?.text).toBe("echo one");
    expect(t.drive.persisted.queue[PANE]?.map((m) => m.text)).toEqual(["echo two"]);
    expect(t.feishu.lines().join("\n")).not.toContain("没有发出");
    release();
    await t.drive.flush();
    expect(t.herdr.sends.map((s) => s.text)).toEqual(["echo one", "echo two"]);
    expect(t.drive.persisted.inFlight[PANE]).toBeUndefined();
    await t.drive.close();
  });

  it("shell 上合法排队的命令切走切回后仍发出（不因采纳时的清理被丢）", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [
      { id: "c1", text: "echo keep", at: 1, forAgent: false },
    ] }) });
    const bRow = terminal({ paneKey: "tab-b:leaf-b", handle: "term_b" });
    t.herdr.workspaces = [workspace([shellRow(), bRow])];
    t.herdr.terminals.set(WORKTREE, [shellRow(), bRow]);
    let release!: () => void;
    t.herdr.sendGate = new Promise<void>((resolve) => { release = resolve; });
    void t.drive.startup();
    await t.drive.flush(); // 出队 c1，send 按住
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: "tab-b:leaf-b" });
    await t.drive.flush();
    void t.drive.postCard({ action: "switch_terminal", worktreeId: WORKTREE, paneKey: PANE });
    await t.drive.flush();
    release();
    await t.drive.flush();
    expect(t.herdr.sends.map((s) => s.text)).toEqual(["echo keep"]);
    expect(t.feishu.lines().join("\n")).not.toContain("没有发出");
    await t.drive.close();
  });

  it("旧文件无字段的消息按 agent 处理丢弃；同一队列里明确标记的 shell 命令保留并发出", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET, { [PANE]: [
      { id: "legacy", text: "给旧 agent 的", at: 1 },
      { id: "cmd", text: "echo keep", at: 2, forAgent: false },
    ] }) });
    t.herdr.workspaces = [workspace([shellRow()])];
    await t.drive.startup();
    expect(t.feishu.lines().join("\n")).toContain("终端里的 agent 已退出，这些排队消息没有发出：给旧 agent 的");
    expect(t.feishu.lines().join("\n")).not.toContain("echo keep");
    expect(t.drive.persisted.queue[PANE]).toBeUndefined();
    await t.drive.tick();
    expect(t.herdr.sends.map((s) => s.text)).toEqual(["echo keep"]);
    await t.drive.close();
  });

  it("A 等正文时 B 首次被看到就是 waiting：A 以“不完整”收尾，B 的审批画面不贴进 A 的卡", async () => {
    const t = await makeSession({ persisted: boundPersisted(TERM_TARGET) });
    t.herdr.workspaces = [workspace([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })])];
    await t.drive.startup(); // A 的回复卡
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0, lastAssistantMessage: null }));
    await t.drive.flush(); // A 进入收尾等待
    t.herdr.screen = ["B 的审批画面"];
    t.herdr.setRow(terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 + 1000 }));
    await t.drive.flush(); // B 首次被看到就是 waiting
    // 推进若干成功周期：A 的兜底读取若发起，会把 B 的画面贴进 A 的卡。
    await t.drive.tick();
    await t.drive.tick();
    await t.drive.tick();
    t.drive.advance(1500);
    await sleep(20);
    await t.drive.flush();
    expect(reminders(t)).toBe(1);
    const aCard = t.feishu.cards[0]!.messageId;
    expect(t.feishu.updates.filter((u) => u.messageId === aCard).every((u) => !JSON.stringify(u.card).includes("B 的审批画面"))).toBe(true);
    await t.drive.close();
  });
});
