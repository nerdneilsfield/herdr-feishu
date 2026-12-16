import type {
  AgentState,
  BindingScope,
  CardBuilders,
  FeishuPort,
  HerdrPort,
  LiveReplies,
  ReplyView,
  TerminalSummary,
} from "./contracts.js";
import { PHASE, targetKey } from "./contracts.js";
import { excerpt } from "./history.js";
import { idHint, logError, logInfo } from "./log.js";

/** waiting 与 blocked 都表示 CLI 在等人操作。 */
export function isPromptState(state: AgentState | null | undefined): boolean {
  return state === "waiting" || state === "blocked";
}

function isActive(state: AgentState | null | undefined): boolean {
  return state === "working" || isPromptState(state);
}

/**
 * 轮次结束：state 变成 done 并且二选一：本进程发起的（hadSent）或上一状态还在轮次里；
 * 或者上一状态也是 done 但 stateStartedAt 变了。herdr 里 done 的 stateStartedAt 只在新的
 * completion_seq 出现时刷新，所以 done→done 是两次轮询之间又跑完了一轮（含 2 秒内的短轮次），
 * 不论是不是本进程发起的、有没有绑定。上一状态是 null（行刚出现，或原来是普通 shell）不算，除非 hadSent。
 */
export function turnEnded(previous: TerminalSummary | null, next: TerminalSummary | null, hadSent: boolean): boolean {
  if (next?.state !== "done") return false;
  if (previous?.state === "done") return previous.stateStartedAt !== next.stateStartedAt;
  return hadSent || isActive(previous?.state);
}

/** 当前轮次的回复卡。封口之后不再更新，留到下一轮开始才换掉。 */
interface Turn {
  sealed: boolean;
  messageId: string | null;
  /** 轮次开始的时间，来自快照的 stateStartedAt。 */
  startedAt: number;
  view: ReplyView;
  write: Promise<void>;
  writing: boolean;
  pending: { version: number; view: ReplyView } | null;
  creationFailed: boolean;
}

interface Attention {
  terminal: TerminalSummary;
  screen: string[];
  seq: number;
  /** 建卡在途时为 null。 */
  messageId: string | null;
  expired: boolean;
}

/**
 * 只跟进当前绑定的终端。herdr 没有事件流：忙闲、轮次开始与结束的规则都在这里，
 * session 和 notifications 只问它。herdr 不提供 lastAssistantMessage，最终正文是画面尾部。
 */
export function createLiveReplies(deps: {
  herdr: HerdrPort;
  feishu: FeishuPort;
  cards: CardBuilders;
  /** 轮次收尾之后调用，不论卡片和提醒成没成功。session 在这里推进队列。 */
  onTurnSettled(scope: BindingScope): void;
  /** 绑定终端的 agent 行消失。session 在这里清掉它的队列并告诉用户。 */
  onAgentLeft(scope: BindingScope): void;
  /** 初始是否实时刷新，默认 true。 */
  live?: boolean;
  now?: () => number;
}): LiveReplies {
  const { herdr, feishu, cards } = deps;
  const now = deps.now ?? Date.now;
  /** 已发出之后，快照一直没观察到这次发送：过这么多周期就按本轮结束收尾。 */
  const UNOBSERVED_POLLS = 5;
  const SCREEN_LINES = 20;
  const FINAL_TEXT_LIMIT = 12_000;
  /** 两次写卡之间的最小间隔。 */
  const WRITE_INTERVAL_MS = 1_000;
  /** 写卡/发文字的兜底上限：飞书 API 卡住时不能把收尾永远挂在那里。 */
  const WRITE_TIMEOUT_MS = 15_000;
  class WriteTimeout extends Error {}
  const TIMED_OUT = new WriteTimeout("card write timed out");
  /** 真的拒绝照原样抛出；只有真的卡住才变成 WriteTimeout。 */
  const bounded = <T>(p: Promise<T>, ms = WRITE_TIMEOUT_MS): Promise<T | WriteTimeout> =>
    new Promise<T | WriteTimeout>((resolve, reject) => {
      const timer = setTimeout(() => resolve(TIMED_OUT), ms);
      p.then(
        (value) => { clearTimeout(timer); resolve(value); },
        (error: unknown) => { clearTimeout(timer); reject(error); },
      );
    });

  let scope: BindingScope | null = null;
  let live = deps.live ?? true;
  let version = 0;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastWrite = -Infinity;

  /** 绑定终端在最近一份快照里的行；行消失后为 null。普通 shell 终端没有行。 */
  let row: TerminalSummary | null = null;
  /** 本进程发出、快照还没观察到的那次发送的时间；null 表示没有。 */
  let sentAt: number | null = null;
  /** 发送之后，快照仍是 done 且时间没更新的轮询周期数。 */
  let unobserved = 0;
  let turn: Turn | null = null;
  let attention: Attention | null = null;
  let reading = false;
  let attentionWrite: Promise<void> = Promise.resolve();

  const valid = (v: number): boolean => !closed && v === version;

  function cancelTimer(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  }

  function phaseOf(next: TerminalSummary): string {
    if (isPromptState(next.state)) return PHASE.WAITING;
    return next.tool ? PHASE.TOOL : PHASE.WORKING;
  }

  function currentRow(paneKey: string): TerminalSummary | null {
    for (const w of herdr.listWorkspaces()) {
      const found = w.agents.find((a) => a.paneKey === paneKey);
      if (found) return found;
    }
    return null;
  }

  function sameScreen(a: string[], b: string[] | null): boolean {
    return b !== null && a.length === b.length && a.every((line, i) => line === b[i]);
  }

  // ---- 回复卡的写入 ----

  /** 手动刷新时只有 force 的写入（建卡、点“刷新”、切换模式）才落到卡上；view 照常跟着状态走。 */
  function paint(t: Turn, force = false): void {
    if (t.creationFailed || t.sealed) return;
    if (!live && !force) return;
    t.pending = { version, view: t.view };
    drainWrite(t);
  }

  function drainWrite(t: Turn): void {
    if (t.writing || !t.pending) return;
    if (!valid(t.pending.version) || t.sealed || t.creationFailed) { t.pending = null; return; }
    if (now() < lastWrite + WRITE_INTERVAL_MS) { schedule(); return; }
    const pending = t.pending;
    const chatId = scope!.chatId;
    t.pending = null;
    t.writing = true;
    // 写卡必须封顶：飞书 API 卡住时 writing 不复位，回复卡从此停止更新。
    t.write = bounded((async () => {
      lastWrite = now();
      const card = cards.reply(pending.view);
      if (t.messageId) {
        // 排队期间本轮可能已封口：再更新会把最终内容覆盖回“处理中”。
        if (t.sealed) return;
        await feishu.updateCard(t.messageId, card);
      } else {
        const created = await feishu.sendCard(chatId, card);
        if (!t.messageId) t.messageId = created;
      }
    })()).then((r) => { if (r instanceof WriteTimeout) throw r; }).catch((err: unknown) => {
      // 超时不等于永久失败：下一帧可以再试一次建卡；真正的拒绝才算创建失败。
      if (!t.messageId && !(err instanceof WriteTimeout)) {
        t.creationFailed = true;
        logError("live.card.failed", err);
      }
    }).finally(() => {
      t.writing = false;
      // 一次慢写入期间只留最新的一帧。
      drainWrite(t);
    });
  }

  function schedule(): void {
    cancelTimer();
    const t = turn;
    if (closed || !t?.pending || t.writing || t.sealed || t.creationFailed) return;
    const due = lastWrite + WRITE_INTERVAL_MS;
    const dispatch = (): void => {
      timer = null;
      if (turn) drainWrite(turn);
    };
    if (due <= now()) dispatch();
    else timer = setTimeout(dispatch, due - now());
  }

  // ---- 轮次 ----

  function startTurn(next: TerminalSummary): void {
    const startedAt = next.stateStartedAt ?? now();
    const t: Turn = {
      sealed: false, messageId: null, startedAt, write: Promise.resolve(), writing: false, pending: null, creationFailed: false,
      view: { title: next.title, phase: phaseOf(next), updatedAt: now(), startedAt, text: "", incomplete: false, tool: next.tool, screen: null, live },
    };
    turn = t;
    paint(t, true);
    void refreshScreen(true);
  }

  /** 读一次画面，内容变了才重画。force：点了“刷新”或刚建卡，不看模式和状态，画面没变也重画。 */
  async function refreshScreen(force = false): Promise<void> {
    const s = scope;
    const t = turn;
    if (closed || !s || !t || t.sealed || reading || !herdr.isReady()) return;
    if (!force && (!live || row?.state !== "working")) return;
    const v = version;
    reading = true;
    try {
      const screen = await herdr.readScreen(s.target.handle, SCREEN_LINES);
      if (!valid(v) || turn !== t || t.sealed || (!force && sameScreen(screen, t.view.screen))) return;
      t.view = { ...t.view, screen, updatedAt: now() };
      paint(t, force);
    } catch (err) {
      logError("live.screen.failed", err, { paneKey: idHint(s.target.paneKey) });
    } finally {
      reading = false;
    }
  }

  /** herdr 没有 lastAssistantMessage：最终正文是画面尾部，标为不完整。 */
  async function screenText(handle: string): Promise<string> {
    const screen = herdr.isReady()
      ? await herdr.readScreen(handle, SCREEN_LINES).catch((err: unknown) => { logError("live.screen.failed", err); return [] as string[]; })
      : [];
    return screen.join("\n");
  }

  /** 写最终卡；写不成就把正文并进提醒。 */
  async function writeFinalCard(s: BindingScope, t: Turn | null, view: ReplyView, reminder: string): Promise<void> {
    const v = version;
    let finalized = false;
    try {
      // 上一次进展写卡可能永远不返回；不能让收尾通知跟着一起消失。
      if (t) await bounded(t.write);
      if (!valid(v)) return;
      const card = cards.reply(view);
      if (t?.creationFailed) throw new Error("progress card failed");
      if (t?.messageId) {
        const sent = await bounded(feishu.updateCard(t.messageId, card));
        if (sent instanceof WriteTimeout) throw new Error("update timed out");
      } else {
        const sent = await bounded(feishu.sendCard(s.chatId, card));
        if (sent instanceof WriteTimeout) throw new Error("create timed out");
        if (t) t.messageId = sent;
      }
      finalized = true;
    } catch { /* 只有卡片操作失败，才把正文并进提醒。 */ }
    if (!valid(v)) return;
    try {
      await bounded(feishu.sendText(s.chatId, finalized ? reminder : `${reminder}${view.text ? `\n${view.text}` : ""}`));
    } catch { /* 至多试一次，包括这条短提醒。 */ }
  }

  async function finalize(endRow: TerminalSummary, t: Turn | null, handle: string): Promise<void> {
    const s = scope!;
    const v = version;
    const reminder = `${endRow.title} · ${PHASE.DONE}`;
    try {
      const text = await screenText(handle);
      if (!valid(v)) return;
      const view: ReplyView = {
        title: endRow.title, phase: PHASE.DONE, updatedAt: now(),
        startedAt: t?.startedAt ?? endRow.stateStartedAt,
        text: excerpt(text, FINAL_TEXT_LIMIT), incomplete: true, tool: null, screen: null,
      };
      await writeFinalCard(s, t, view, reminder);
    } catch (err) {
      logError("live.finalize.failed", err, { paneKey: idHint(endRow.paneKey) });
    } finally {
      deps.onTurnSettled(s);
    }
  }

  /** 封住当前轮次的回复卡；没有在进行的卡时返回 null。 */
  function sealTurn(): Turn | null {
    const t = turn && !turn.sealed ? turn : null;
    if (t) {
      t.sealed = true;
      t.pending = null;
    }
    return t;
  }

  function endTurn(endRow: TerminalSummary): void {
    const t = sealTurn();
    logInfo("live.turn.ended", { paneKey: idHint(endRow.paneKey), hadCard: t !== null });
    void finalize(endRow, t, scope!.target.handle);
  }

  /**
   * 已发出、但快照一直没观察到这次发送：行还是 done，时间也没更新。
   * 不收尾的话 sentAt 永远不清，终端一直被当成忙。按本轮结束处理。
   */
  function settleUnobserved(): void {
    if (sentAt === null) {
      unobserved = 0;
      return;
    }
    const s = scope;
    if (!s) return;
    const latest = currentRow(s.target.paneKey);
    // 看到了 working，或者时间已经更新：这次发送已经被观察到，变化事件马上就到。
    if (!latest || latest.state !== "done" || (latest.stateStartedAt ?? 0) > sentAt) {
      unobserved = 0;
      return;
    }
    unobserved += 1;
    if (unobserved < UNOBSERVED_POLLS) return;
    logInfo("live.turn.unobserved", { paneKey: idHint(s.target.paneKey) });
    sentAt = null;
    unobserved = 0;
    void finalize(latest, sealTurn(), s.target.handle);
  }

  /** agent 行消失：agent 退出或 PTY 关闭，不会先变成 done。 */
  function agentLeft(): void {
    const s = scope!;
    const t = turn && !turn.sealed ? turn : null;
    if (t) {
      const v = version;
      t.sealed = true;
      t.pending = null;
      void (async () => {
        await bounded(t.write);
        if (!valid(v)) return;
        const view: ReplyView = { ...t.view, phase: PHASE.ENDED, reason: "agent 已退出", text: "", tool: null, screen: null, updatedAt: now() };
        try {
          if (t.messageId && !t.creationFailed) await bounded(feishu.updateCard(t.messageId, cards.reply(view)));
          else await bounded(feishu.sendText(s.chatId, `${t.view.title} · agent 已退出`));
        } catch (err) {
          logError("live.agent_left.failed", err, { paneKey: idHint(s.target.paneKey) });
        }
      })();
    }
    deps.onAgentLeft(s);
  }

  // ---- 需要处理卡 ----

  function writeAttention(write: Attention): Promise<void> {
    // 串行，并且画的是执行时的状态：换号和过期撞在一起时，最后落到飞书的是过期的那张。
    const run = attentionWrite.then(async () => {
      if (closed || write.messageId === null) return;
      try {
        const sent = await bounded(feishu.updateCard(write.messageId, cards.attention({
          terminal: write.terminal, screen: write.screen, expired: write.expired, seq: write.seq,
        })));
        if (sent instanceof WriteTimeout) logError("live.attention.update.timed_out", sent, { messageId: write.messageId });
      } catch (err) {
        logError("live.attention.update.failed", err, { messageId: write.messageId });
      }
    });
    attentionWrite = run.catch(() => undefined);
    return run;
  }

  function expireAttention(): void {
    const card = attention;
    if (!card || card.expired) return;
    card.expired = true;
    if (card.messageId) writeAttention(card);
  }

  function sendAttention(next: TerminalSummary): void {
    const s = scope!;
    const handle = s.target.handle;
    const v = version;
    const card: Attention = { terminal: next, screen: [], seq: 0, messageId: null, expired: false };
    attention = card;
    void (async () => {
      card.screen = await herdr.readScreen(handle, SCREEN_LINES).catch((err: unknown) => {
        logError("live.screen.failed", err, { paneKey: idHint(next.paneKey) });
        return [] as string[];
      });
      // 等画面的时候提示已经变了：不再发一张出来就过期的卡。
      if (!valid(v) || attention !== card || card.expired) return;
      card.messageId = await feishu.sendCard(s.chatId, cards.attention({
        terminal: card.terminal, screen: card.screen, expired: false, seq: card.seq,
      }));
      // 建卡在途时提示变了：卡已经发出去，补一次过期。
      if (card.expired) writeAttention(card);
    })().catch((err) => logError("live.attention.failed", err, { paneKey: idHint(next.paneKey) }));
  }

  // ---- 对外 ----

  function bind(next: BindingScope | null): void {
    expireAttention();
    ++version;
    cancelTimer();
    attention = null;
    scope = next;
    row = null;
    sentAt = null;
    unobserved = 0;
    turn = null;
    reading = false;
    if (!next) return;
    row = currentRow(next.target.paneKey);
    // 启动中的 agent 不是一轮对话：不开回复卡，等它就绪。
    if (!row || row.starting || !isActive(row.state)) return;
    // 绑定到一个轮次还没结束的终端：从现在开始跟进，结束时才提醒得到。
    startTurn(row);
    if (isPromptState(row.state)) sendAttention(row);
  }

  return {
    bind,

    isBusy(s) {
      if (closed || !s || !scope || targetKey(scope.target) !== targetKey(s.target)) return false;
      // row 只在终端有 agent 行时非空：普通 shell 终端永远不忙。启动中的 agent 是 working，按忙处理。
      return row !== null && (row.state === "working" || sentAt !== null);
    },

    markSent(s) {
      if (closed || !scope || targetKey(scope.target) !== targetKey(s.target) || !row) return;
      sentAt = now();
      unobserved = 0;
    },

    unmarkSent(s) {
      if (closed || !scope || targetKey(scope.target) !== targetKey(s.target)) return;
      sentAt = null;
      unobserved = 0;
    },

    apply(change) {
      const s = scope;
      if (closed || !s || change.key !== targetKey(s.target)) return;
      // 启动中的行当作没有：它就绪后的第一个状态是“就绪”，不是“跑完一轮”。
      const previous = row?.starting ? null : row;
      const next = change.next;
      // 判断轮次结束要用发送之前的 sentAt。
      const hadSent = sentAt !== null;
      row = next;
      // 快照看到了这次发送（working，或者新的 stateStartedAt），它就不再算“已发出、未观察到”。
      if (!next || next.state === "working" || (next.stateStartedAt ?? 0) > (sentAt ?? Infinity)) sentAt = null;

      // 需要处理卡：state 或 stateStartedAt 一变，旧卡上的按键就不能再用了。
      if (attention && (next?.state !== attention.terminal.state || next?.stateStartedAt !== attention.terminal.stateStartedAt)) expireAttention();

      if (turnEnded(previous, next, hadSent)) {
        // 这一轮结束了：sentAt 不能留着，否则 isBusy 一直是真，队列推不动，
        // 5 个周期后又会对同一轮再发一次“已完成”。
        sentAt = null;
        unobserved = 0;
        endTurn(next!);
        return;
      }
      if (!next) {
        agentLeft();
        return;
      }
      if (next.starting) return;

      if (isPromptState(next.state) && !(attention && !attention.expired)) sendAttention(next);

      // 轮次开始：state 变成 working（上一状态是 done，或者行刚出现）。
      // 从 waiting/blocked 回到 working 是同一轮次的继续，不开新卡。
      if (next.state === "working" && (previous === null || previous.state === "done")) startTurn(next);
      else if (turn && !turn.sealed) {
        turn.view = { ...turn.view, phase: phaseOf(next), tool: next.tool, updatedAt: now() };
        paint(turn);
      }
    },

    async poll() {
      if (closed) return;
      settleUnobserved();
      const t = turn;
      const s = scope;
      if (!s || !t || t.sealed || row?.state !== "working") return;
      // 快照里这一轮已经不在 working 了：这个周期的变化事件马上就到，不用再读一次画面。
      const latest = currentRow(s.target.paneKey);
      if (!latest || latest.state !== "working") return;
      await refreshScreen();
    },

    rotateKeys(s) {
      const card = attention;
      if (closed || !scope || targetKey(scope.target) !== targetKey(s.target) || !card || card.expired || card.messageId === null) return;
      card.seq += 1;
      writeAttention(card);
    },

    /** 按下键之后重读画面，用新的 seq 和新画面更新卡片；写卡完成后才返回。 */
    async refreshAttention(s) {
      const card = attention;
      const bound = scope?.target ?? null;
      if (closed || !bound || targetKey(bound) !== targetKey(s.target) || !card || card.expired || card.messageId === null) return;
      const v = version;
      let screen: string[];
      try {
        screen = await herdr.readScreen(bound.handle, SCREEN_LINES);
      } catch (err) {
        logError("live.screen.failed", err, { paneKey: idHint(bound.paneKey) });
        return;
      }
      if (!valid(v) || attention !== card || card.expired) return;
      card.screen = screen;
      card.seq += 1;
      await writeAttention(card);
    },

    setLive(next) {
      live = next;
      const t = turn;
      if (closed || !t || t.sealed) return;
      t.view = { ...t.view, live, updatedAt: now() };
      paint(t, true);
      if (live) void refreshScreen();
    },

    refreshReply(messageId) {
      const t = turn;
      if (closed || !t || t.sealed || t.messageId !== messageId) return false;
      void refreshScreen(true);
      return true;
    },

    close() {
      closed = true;
      bind(null);
    },
  };
}
