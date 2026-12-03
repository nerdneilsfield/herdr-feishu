import { describe, expect, it } from "vitest";
import type { QueuedMessage, Target, TerminalSummary } from "../server/contracts.js";
import { QUEUE_LIMIT_PER_TERMINAL } from "../server/contracts.js";
import {
  applySendDecision,
  canAdvance,
  checkPendingKey,
  claimDequeue,
  claimSlot,
  clearQueue,
  decideSend,
  emptySessionState,
  isBusy,
  loadBoundView,
  markSaved,
  markSaveRetry,
  markSentAtDispatch,
  onTick,
  opsOf,
  planTerminalSend,
  placeQueued,
  releaseSlot,
  reopenOnSnapshot,
  reopenTarget,
  sendBaseline,
  settleClose,
  settleEsc,
  settleSend,
  settleSwitchCheck,
  startClose,
  startSwitch,
  takePendingKey,
  undoClaim,
  type BoundView,
  type PendingKey,
  type SessionState,
  type TargetView,
} from "../server/state.js";

// ───────── 夹具 ─────────

const TERM_KEY = "leaf-1";
const TERM2_KEY = "leaf-2";

function termTarget(paneKey = TERM_KEY): Target {
  return { kind: "terminal", worktreeId: "w1", paneKey, handle: "term_1" };
}

function termRow(
  state: "working" | "waiting" | "blocked" | "done" | null,
  over: Partial<TerminalSummary> = {},
): TargetView {
  return { kind: "terminal", row: rawRow(state, over) };
}
function rawRow(
  state: "working" | "waiting" | "blocked" | "done" | null,
  over: Partial<TerminalSummary> = {},
): TerminalSummary {
  return {
    paneKey: TERM_KEY, handle: "term_1", title: "claude", agent: "claude", state,
    stateStartedAt: state === null ? null : 100, lastAssistantMessage: null, tool: null,
    ...over,
  };
}

function boundOf(target: Target, view: "unknown" | TargetView): BoundView {
  return {
    target, generation: 1, view, sent: null, interrupt: null, turn: null,
    lastMessage: null, attention: null,
  };
}
function stateOf(bound: BoundView | null): SessionState {
  const s = emptySessionState();
  s.bound = bound;
  s.chatId = "oc_chat";
  s.connected = true;
  return s;
}
/** 出队消息移进在途记录（终端在核对通过后由 planTerminalSend 做这一步）。 */
function moveInFlight(s: SessionState, key: string): void {
  const queue = s.queue[key]!;
  s.inFlight[key] = queue.shift()!;
  if (queue.length === 0) delete s.queue[key];
}
function msg(id: string, text = id): QueuedMessage {
  return { id, text, at: 1000 };
}
function keyPress(key: PendingKey["key"], generation = 1): PendingKey {
  return { key, state: "waiting", stateStartedAt: 100, generation, reply: () => {}, ref: { worktreeId: "w1", paneKey: TERM_KEY, handle: "term_1" } };
}
const sendLabel = (target: Target, generation = 1) =>
  ({ kind: "send", generation, target }) as const;
const textsOf = (effects: Array<{ kind: string; text?: string }>): string[] =>
  effects.filter((e) => e.kind === "sendText").map((e) => (e as { text: string }).text);

// ───────── 忙闲 ─────────

describe("忙闲", () => {
  it("终端：working、写槽、关闭中、已发出、打断等待算忙；waiting/blocked 与普通 shell 不算", () => {
    const target = termTarget();
    expect(isBusy(stateOf(boundOf(target, termRow("working"))), boundOf(target, termRow("working")))).toBe(true);
    expect(isBusy(stateOf(boundOf(target, termRow("waiting"))), boundOf(target, termRow("waiting")))).toBe(false);
    expect(isBusy(stateOf(boundOf(target, termRow("blocked"))), boundOf(target, termRow("blocked")))).toBe(false);
    expect(isBusy(stateOf(boundOf(target, termRow(null))), boundOf(target, termRow(null)))).toBe(false);
    expect(isBusy(stateOf(boundOf(target, "unknown")), boundOf(target, "unknown"))).toBe(true);
    const sent = boundOf(target, termRow("done"));
    sent.sent = { opId: "op-s", baseline: { kind: "terminal", stateStartedAt: 100, lastMessage: null }, polls: 0 };
    expect(isBusy(stateOf(sent), sent)).toBe(true);
  });
});

// ───────── 发送方式 ─────────

describe("发送方式决策", () => {
  it("终端 working：queue 入队；steer 按语义直发（并入当前回合）；interrupt 发 Esc", () => {
    const s = stateOf(boundOf(termTarget(), termRow("working")));
    expect(decideSend(s, "queue")).toEqual({ kind: "queue", hint: null });
    expect(decideSend(s, "steer")).toEqual({ kind: "send" });
    expect(decideSend(s, "interrupt")).toEqual({ kind: "interrupt" });
  });

  it("状态未知（启动装填后、第一次读取前）：三种方式都入队，不直发、不打断", () => {
    const bound = boundOf(termTarget(), "unknown");
    const s = stateOf(bound);
    expect(decideSend(s, "queue")).toEqual({ kind: "queue", hint: "reading" });
    expect(decideSend(s, "steer")).toEqual({ kind: "queue", hint: "reading" });
    expect(decideSend(s, "interrupt")).toEqual({ kind: "queue", hint: "interrupt-ineffective" });
  });

  it("不忙时三种方式都直发", () => {
    const bound = boundOf(termTarget(), termRow("done"));
    const s = stateOf(bound);
    expect(decideSend(s, "queue")).toEqual({ kind: "send" });
    expect(decideSend(s, "steer")).toEqual({ kind: "send" });
    expect(decideSend(s, "interrupt")).toEqual({ kind: "send" });
  });

  it("切换进行中一律拒发：回复切换文案、不发送", () => {
    const bound = boundOf(termTarget(), termRow("done"));
    const s = stateOf(bound);
    s.switching = { target: termTarget(TERM2_KEY), opId: "op-sw", reopen: false };
    for (const behavior of ["queue", "steer", "interrupt"] as const) {
      expect(decideSend(s, behavior)).toEqual({ kind: "reject", reason: "switching" });
    }
    const applied = applySendDecision(s, { decision: decideSend(s, "queue"), message: msg("m1"), opId: "op-1" });
    expect(textsOf(applied.effects)).toEqual(["切换中：此消息未发送，请切换后重发。"]);
    expect(s.queue[TERM_KEY]).toBeUndefined();
  });

  it("关闭中一律拒发（queue、steer、interrupt），不排队", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    opsOf(s, TERM_KEY).closing = "op-c";
    for (const behavior of ["queue", "steer", "interrupt"] as const) {
      expect(decideSend(s, behavior)).toEqual({ kind: "reject", reason: "closing" });
      const applied = applySendDecision(s, { decision: decideSend(s, behavior), message: msg("m1"), opId: "op-1" });
      expect(textsOf(applied.effects)).toEqual(["这个终端正在关闭，消息未发送。"]);
    }
    expect(s.queue[TERM_KEY]).toBeUndefined();
  });

  it("steer：写槽被占时按普通消息入队、等回合结束再发", () => {
    const bound = boundOf(termTarget(), termRow("working"));
    const s = stateOf(bound);
    opsOf(s, TERM_KEY).writeSlot = "op-w";
    expect(decideSend(s, "steer")).toEqual({ kind: "queue", hint: null });
  });

  it("steer 在打断等待中不直发；interrupt 已在等待中只入队、不再发起第二次取消", () => {
    const bound = boundOf(termTarget(), termRow("working"));
    const s = stateOf(bound);
    applySendDecision(s, { decision: decideSend(s, "interrupt"), message: msg("m1", "先打断"), opId: "op-1" });
    expect(decideSend(s, "steer")).toEqual({ kind: "queue", hint: null });
    expect(decideSend(s, "interrupt")).toEqual({ kind: "queue", hint: "interrupt-ineffective" });
    // 第二条打断消息排在队首那条打断消息的后面、普通消息之前；没有第二次 Esc。
    placeQueued(s, TERM_KEY, msg("n1"), "tail");
    const second = applySendDecision(s, { decision: decideSend(s, "interrupt"), message: msg("m2", "也打断"), opId: "op-2" });
    expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1", "m2", "n1"]);
    expect(textsOf(second.effects)).toEqual(["打断没有生效，已排队，本轮结束后发送。"]);
    expect(second.effects.every((e) => e.kind !== "escTerminal")).toBe(true);
  });

  it("steer 下第一条在途、第二条到达、再 /close：第二条入队；/close 在写槽被占时当场拒绝", () => {
    const bound = boundOf(termTarget(), termRow("done"));
    const s = stateOf(bound);
    // 第一条直发，占写槽。
    const first = applySendDecision(s, { decision: decideSend(s, "steer"), message: msg("m1"), opId: "op-1" });
    expect(first.effects[0]!.kind).toBe("verifyTerminal");
    expect(opsOf(s, TERM_KEY).writeSlot).toBe("op-1");
    // 第二条：写槽被占，按普通消息入队。
    const second = applySendDecision(s, { decision: decideSend(s, "steer"), message: msg("m2"), opId: "op-2" });
    expect(second.queued).toEqual({ depth: 1 });
    expect(textsOf(second.effects)).toEqual(["已排队（第 1 条），本轮结束后发送。发 /queue 可查看。"]);
    // /close：写槽被占，当场拒绝、不排队等待。
    const close = startClose(s, { target: termTarget(), opId: "op-3" });
    if (close.ok) throw new Error("expected busy");
    expect(close.reason).toBe("busy");
    expect(textsOf(close.effects)).toEqual(["正在发送，稍后再关"]);
    expect(opsOf(s, TERM_KEY).closing).toBeNull();
  });

  it("interrupt 受理：消息放到队首、占写槽、记下消息 id、发 Esc", () => {
    const bound = boundOf(termTarget(), termRow("working"));
    const s = stateOf(bound);
    const applied = applySendDecision(s, { decision: decideSend(s, "interrupt"), message: msg("m1", "打断这条"), opId: "op-1" });
    expect(s.queue[TERM_KEY]).toEqual([{ id: "m1", text: "打断这条", at: 1000, forAgent: true }]);
    expect(applied.effects[0]).toMatchObject({ kind: "escTerminal", opId: "op-1", ref: { paneKey: TERM_KEY, handle: "term_1" } });
    expect(opsOf(s, TERM_KEY).writeSlot).toBe("op-1");
    expect(s.bound!.interrupt).toEqual({ polls: 0, cancelDone: false, messageId: "m1" });
  });

  it("打断消息的放置：新的排在内存里记下的那条打断消息后面；找不到 id 时放队首", () => {
    const s = stateOf(boundOf(termTarget(), termRow("working")));
    applySendDecision(s, { decision: decideSend(s, "interrupt"), message: msg("i1", "打断一"), opId: "op-1" });
    placeQueued(s, TERM_KEY, msg("n1"), "tail");
    // 队首已有打断消息 i1：新的打断消息按记下的 id 找位置，排在它后面、普通消息之前。
    const queued = placeQueued(s, TERM_KEY, msg("i2", "打断二"), { after: "i1" });
    expect(queued).toEqual({ ok: true, depth: 2 });
    expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["i1", "i2", "n1"]);
    // 记下的 id 不在队列里（等待已清）：放到队首。
    s.bound!.interrupt = null;
    expect(placeQueued(s, TERM_KEY, msg("i3"), { after: "没有的" })).toEqual({ ok: true, depth: 1 });
    expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["i3", "i1", "i2", "n1"]);
  });

  it("队列满：入队被拒并提示；interrupt 不再发起取消", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    for (let i = 0; i < QUEUE_LIMIT_PER_TERMINAL; i++) placeQueued(s, TERM_KEY, msg(`f${i}`), "tail");
    const decision = decideSend(s, "queue");
    expect(decision.kind).toBe("send"); // 空闲但要直发——构造忙一点的状态更有代表性：
    const busy = stateOf(boundOf(termTarget(), termRow("working")));
    for (let i = 0; i < QUEUE_LIMIT_PER_TERMINAL; i++) placeQueued(busy, TERM_KEY, msg(`f${i}`), "tail");
    const applied = applySendDecision(busy, { decision: decideSend(busy, "queue"), message: msg("m-new"), opId: "op-1" });
    expect(applied.queued).toBeNull();
    expect(textsOf(applied.effects)).toEqual([`队列已满（上限 ${QUEUE_LIMIT_PER_TERMINAL} 条），本条未加入。先发 /queue 查看或清空。`]);
    const interrupted = applySendDecision(busy, { decision: decideSend(busy, "interrupt"), message: msg("m-new"), opId: "op-2" });
    expect(interrupted.effects).toHaveLength(1); // 只有满队列的提示，没有 Esc
    expect(busy.bound!.interrupt).toBeNull();
  });

  it("终端直发拆两步：先核对（从登记起占写槽，核对期间终端忙），不直接登记发送", () => {
    const bound = boundOf(termTarget(), termRow("done"));
    const s = stateOf(bound);
    const applied = applySendDecision(s, { decision: decideSend(s, "queue"), message: msg("m1", "hi"), opId: "op-1" });
    expect(applied.effects).toHaveLength(1);
    expect(applied.effects[0]!.kind).toBe("verifyTerminal");
    expect(opsOf(s, TERM_KEY).writeSlot).toBe("op-1");
    expect(isBusy(s, s.bound!)).toBe(true); // 核对期间忙：不会再出队、不会并发手发
    expect(s.bound!.sent).toBeNull(); // sent 在派发写调用的步骤里才设置
  });
});

// ───────── 推进队列 ─────────

describe("推进队列", () => {
  it("各拦截原因：未绑定、切换中、忙、空、退避、不可用；核对期间终端忙", () => {
    expect(canAdvance(stateOf(null))).toEqual({ ok: false, reason: "unbound" });
    const switching = stateOf(boundOf(termTarget(), termRow("done")));
    placeQueued(switching, TERM_KEY, msg("m1"), "tail");
    switching.switching = { target: termTarget(TERM2_KEY), opId: "op-sw", reopen: false };
    expect(canAdvance(switching)).toEqual({ ok: false, reason: "switching" });
    expect(canAdvance(stateOf(boundOf(termTarget(), "unknown")))).toEqual({ ok: false, reason: "busy" });
    expect(canAdvance(stateOf(boundOf(termTarget(), termRow("done"))))).toEqual({ ok: false, reason: "empty" });
    const backoff = stateOf(boundOf(termTarget(), termRow("done")));
    placeQueued(backoff, TERM_KEY, msg("m1"), "tail");
    opsOf(backoff, TERM_KEY).backoffSeq = 0;
    expect(canAdvance(backoff)).toEqual({ ok: false, reason: "backoff" });
    const unavailable = stateOf(boundOf(termTarget(), termRow("done")));
    placeQueued(unavailable, TERM_KEY, msg("m1"), "tail");
    unavailable.connected = false;
    expect(canAdvance(unavailable)).toEqual({ ok: false, reason: "unavailable" });
    // 终端核对占写槽：核对期间终端忙，不会出第二条。
    const term = stateOf(boundOf(termTarget(), termRow("done")));
    placeQueued(term, TERM_KEY, msg("m1"), "tail");
    placeQueued(term, TERM_KEY, msg("m2"), "tail");
    claimDequeue(term, TERM_KEY, "op-v");
    expect(canAdvance(term)).toEqual({ ok: false, reason: "busy" });
    const ok = stateOf(boundOf(termTarget(), termRow("done")));
    placeQueued(ok, TERM_KEY, msg("m1"), "tail");
    expect(canAdvance(ok)).toEqual({ ok: true, key: TERM_KEY });
  });

  it("出队受理：终端只占写槽、消息留在队首", () => {
    const term = stateOf(boundOf(termTarget(), termRow("done")));
    placeQueued(term, TERM_KEY, msg("m1"), "tail");
    const claimedTerm = claimDequeue(term, TERM_KEY, "op-2");
    expect(claimedTerm).toEqual({ message: { ...msg("m1"), forAgent: true } });
    expect(term.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]); // 仍在队首
    expect(term.inFlight[TERM_KEY]).toBeUndefined();
    expect(opsOf(term, TERM_KEY).writeSlot).toBe("op-2");
  });

  it("出队写盘失败：放回队首、释放槽、不派发发送，提示一次并退避到下一个成功 tick", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    placeQueued(s, TERM_KEY, msg("m1"), "tail");
    claimDequeue(s, TERM_KEY, "op-1");
    moveInFlight(s, TERM_KEY);
    const first = undoClaim(s, TERM_KEY, "op-1");
    expect(textsOf(first)).toEqual(["状态写盘失败，排队的消息暂停发送"]);
    expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]);
    expect(s.inFlight[TERM_KEY]).toBeUndefined();
    expect(opsOf(s, TERM_KEY).writeSlot).toBeNull();
    // 退避到下一个成功 tick，不依赖下一次写盘。
    expect(canAdvance(s)).toEqual({ ok: false, reason: "backoff" });
    onTick(s, 1);
    expect(canAdvance(s)).toEqual({ ok: true, key: TERM_KEY });
    // 同一故障期间再失败：不再提示。
    claimDequeue(s, TERM_KEY, "op-2");
    moveInFlight(s, TERM_KEY);
    expect(textsOf(undoClaim(s, TERM_KEY, "op-2"))).toEqual([]);
    // 写盘恢复（markSaved）后：下一次失败会再提示。
    markSaved(s);
    claimDequeue(s, TERM_KEY, "op-3");
    moveInFlight(s, TERM_KEY);
    expect(textsOf(undoClaim(s, TERM_KEY, "op-3"))).toEqual(["状态写盘失败，排队的消息暂停发送"]);
  });

  it("/queue clear：清空排队消息，同时清掉打断等待", () => {
    const s = stateOf(boundOf(termTarget(), termRow("working")));
    applySendDecision(s, { decision: decideSend(s, "interrupt"), message: msg("m1", "打断这条"), opId: "op-1" });
    placeQueued(s, TERM_KEY, msg("n1"), "tail");
    const dropped = clearQueue(s, TERM_KEY);
    expect(dropped.map((m) => m.id)).toEqual(["m1", "n1"]);
    expect(s.queue[TERM_KEY]).toBeUndefined();
    expect(s.bound!.interrupt).toBeNull();
  });
});

// ───────── 发送结果 ─────────

describe("发送结果的结清", () => {
  /** 出队在途、已设 sent 的终端状态。 */
  function inFlightTerm(): { s: SessionState; opId: string } {
    const bound = boundOf(termTarget(), termRow("done"));
    const s = stateOf(bound);
    placeQueued(s, TERM_KEY, msg("m1", "第一条"), "tail");
    const opId = "op-send";
    claimDequeue(s, TERM_KEY, opId);
    moveInFlight(s, TERM_KEY);
    markSentAtDispatch(s, TERM_KEY, opId, 1, sendBaseline(bound));
    return { s, opId };
  }
  const settle = (s: SessionState, opId: string, result: Parameters<typeof settleSend>[1]["result"]) =>
    settleSend(s, { key: TERM_KEY, opId, label: sendLabel(termTarget()), result });

  it("ok：删在途、sent 留着等回合判定观察到；出队的 ok 不另发文字", () => {
    const { s, opId } = inFlightTerm();
    const effects = settle(s, opId, { ok: true });
    expect(s.inFlight[TERM_KEY]).toBeUndefined();
    expect(s.bound!.sent).not.toBeNull();
    expect(effects).toEqual([]);
  });

  it("手发的 ok：报告受理文案", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    const effects = settleSend(s, { key: TERM_KEY, opId: "op-h", label: sendLabel(termTarget()), result: { ok: true } });
    expect(textsOf(effects)).toEqual(["herdr 已受理（非任务完成），进展将在回复卡显示。"]);
  });

  it("not_connected：放回队首、撤销 sent、进入退避；至少等下一个成功 tick；同一条连续失败只提示一次", () => {
    const { s, opId } = inFlightTerm();
    onTick(s, 7); // 出队发生在一个成功 tick 之后
    const effects = settle(s, opId, { ok: false, reason: "not_connected" });
    expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]);
    expect(s.inFlight[TERM_KEY]).toBeUndefined();
    expect(s.bound!.sent).toBeNull();
    expect(opsOf(s, TERM_KEY).backoffSeq).toBe(7);
    expect(textsOf(effects)).toEqual(["排队的消息还没发出：herdr 暂时不可用。仍保留在队列中，稍后自动再试；/queue 可查看或清空。"]);
    // 退避期间不推进；同一个 tick（seq 不比它大）不解退避。
    expect(canAdvance(s)).toEqual({ ok: false, reason: "backoff" });
    onTick(s, 7);
    expect(canAdvance(s)).toEqual({ ok: false, reason: "backoff" });
    // 下一个在此之后开始的成功 tick 解除退避。
    onTick(s, 8);
    expect(opsOf(s, TERM_KEY).backoffSeq).toBeNull();
    expect(canAdvance(s)).toEqual({ ok: true, key: TERM_KEY });
    // 再失败一次：同一条消息，不再提示。
    const again = claimDequeue(s, TERM_KEY, "op-retry");
    expect(again!.message.id).toBe("m1");
    moveInFlight(s, TERM_KEY);
    markSentAtDispatch(s, TERM_KEY, "op-retry", 1, sendBaseline(s.bound!));
    expect(textsOf(settle(s, "op-retry", { ok: false, reason: "not_connected" }))).toEqual([]);
  });

  it("rejected / prompt_blocked：删在途、撤销 sent、报告；不放回", () => {
    const rejected = inFlightTerm();
    expect(textsOf(settle(rejected.s, rejected.opId, { ok: false, reason: "rejected" }))).toEqual(["排队消息「第一条」没有发出（herdr 拒绝了它）。"]);
    expect(rejected.s.queue[TERM_KEY]).toBeUndefined();
    expect(rejected.s.bound!.sent).toBeNull();

    const blocked = inFlightTerm();
    expect(textsOf(settle(blocked.s, blocked.opId, { ok: false, reason: "prompt_blocked" }))).toEqual([
      "agent 正在等待你处理提示，这条消息没有发出。请先处理提示，再重发。",
    ]);
    expect(blocked.s.bound!.sent).toBeNull();
  });

  it("终端的 not_found：报告一条，不解绑（终端在不在由核对与关闭处理）", () => {
    const term = stateOf(boundOf(termTarget(), termRow("done")));
    const termEffects = settleSend(term, { key: TERM_KEY, opId: "op-h", label: sendLabel(termTarget()), result: { ok: false, reason: "not_found" } });
    expect(textsOf(termEffects)).toEqual(["当前终端不可用（不存在或已关闭），消息未发送，请重新选择终端。"]);
    expect(term.bound).not.toBeNull();
  });

  it("unknown：删在途、保留 sent 继续观察、报告不确定、不重发", () => {
    const { s, opId } = inFlightTerm();
    const effects = settle(s, opId, { ok: false, reason: "unknown" });
    expect(s.inFlight[TERM_KEY]).toBeUndefined();
    expect(s.bound!.sent).not.toBeNull();
    expect(textsOf(effects)).toEqual(["排队消息「第一条」不确定是否送达，请看终端。"]);
  });

  it("出队后切走、发送结果才回来：仍按结果结清（放回队首），不动新绑定", () => {
    const bound = boundOf(termTarget(), termRow("done"));
    const s = stateOf(bound);
    placeQueued(s, TERM_KEY, msg("m1", "A 的消息"), "tail");
    const opId = "op-send";
    claimDequeue(s, TERM_KEY, opId);
    moveInFlight(s, TERM_KEY);
    markSentAtDispatch(s, TERM_KEY, opId, 1, sendBaseline(bound));
    // 期间切到 B（generation 2），B 自己也有一条在途。
    s.generation = 1;
    const b = boundOf(termTarget(TERM2_KEY), termRow("done"));
    b.generation = 2;
    b.sent = { opId: "op-b", baseline: { kind: "terminal", stateStartedAt: null, lastMessage: null }, polls: 0 };
    s.bound = b;
    // A 的发送结果带着旧标签回来。
    const effects = settleSend(s, { key: TERM_KEY, opId, label: sendLabel(termTarget(), 1), result: { ok: false, reason: "not_connected" } });
    expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]); // A 的队列照常结清
    expect(opsOf(s, TERM_KEY).writeSlot).toBeNull();
    expect(textsOf(effects)).toHaveLength(1);
    expect(s.bound).toBe(b); // B 没被动：sent 还在、绑定没换
    expect(s.bound!.sent!.opId).toBe("op-b");
  });

  it("效果抛错/超时（结果 unknown 一类）也释放写槽：无永久忙", () => {
    const { s, opId } = inFlightTerm();
    settle(s, opId, { ok: false, reason: "unknown" });
    expect(opsOf(s, TERM_KEY).writeSlot).toBeNull();
    expect(isBusy(s, s.bound!)).toBe(true); // sent 保留（可能已提交），但没有占死的槽
  });
});

// ───────── 关闭 ─────────

describe("关闭", () => {
  it("受理：写槽被占当场拒绝；空闲则设 closing、占写槽、登记关闭效果", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    // 先占住写槽再关：
    opsOf(s, TERM_KEY).writeSlot = "op-w";
    const busy = startClose(s, { target: termTarget(), opId: "op-c" });
    if (busy.ok) throw new Error("expected busy");
    expect(busy.reason).toBe("busy");
    expect(textsOf(busy.effects)).toEqual(["正在发送，稍后再关"]);
    opsOf(s, TERM_KEY).writeSlot = null;
    const accepted = startClose(s, { target: termTarget(), opId: "op-c" });
    expect(accepted.ok).toBe(true);
    expect(opsOf(s, TERM_KEY).closing).toBe("op-c");
    expect(opsOf(s, TERM_KEY).writeSlot).toBe("op-c");
    expect(accepted.effects).toEqual([{
      kind: "closeTerminal", opId: "op-c", label: { kind: "close", target: termTarget() }, handle: "term_1",
    }]);
  });

  it("herdr 未连接时不受理关闭，回复固定文案", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    s.connected = false;
    const refused = startClose(s, { target: termTarget(), opId: "op-c" });
    if (refused.ok) throw new Error("expected unavailable");
    expect(refused.reason).toBe("unavailable");
    expect(textsOf(refused.effects)).toEqual(["herdr 未连接，关不了终端。"]);
  });

  it("切换核对进行中拒绝 /close，文案与「切换中」的拒发一致", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    s.switching = { target: termTarget(TERM2_KEY), opId: "op-sw", reopen: false };
    const refused = startClose(s, { target: termTarget(), opId: "op-c" });
    if (refused.ok) throw new Error("expected switching");
    expect(refused.reason).toBe("switching");
    expect(textsOf(refused.effects)).toEqual(["切换中，请稍后再关闭。"]);
    expect(opsOf(s, TERM_KEY).closing).toBeNull();
  });

  it("成功：丢弃队列与在途、记「已关闭」；仍是当前绑定就解绑并回选择卡；丢弃与解绑必须落盘", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    placeQueued(s, TERM_KEY, msg("m1", "第一条"), "tail");
    placeQueued(s, TERM_KEY, msg("m2", "第二条"), "tail");
    s.inFlight[TERM_KEY] = msg("m0", "在途那条");
    const { effects, mustPersist } = settleClose(s, { opId: "op-c", label: { kind: "close", target: termTarget() }, result: { ok: true } });
    expect(mustPersist).toBe(true); // 步骤据此写盘；失败时 markSaveRetry 置位、每个成功 tick 重试
    expect(s.queue[TERM_KEY]).toBeUndefined();
    expect(s.inFlight[TERM_KEY]).toBeUndefined();
    expect(opsOf(s, TERM_KEY).closed).toBe(true);
    expect(opsOf(s, TERM_KEY).closing).toBeNull();
    expect(opsOf(s, TERM_KEY).writeSlot).toBeNull();
    expect(s.bound).toBeNull();
    expect(textsOf(effects)).toEqual(["已关闭当前终端，已解除绑定，丢掉 2 条排队消息：第一条｜第二条。请重新选择终端。"]);
    expect(effects.some((e) => e.kind === "showPicker")).toBe(true);
  });

  it("not_found 与成功同样按已关闭处理", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    const { effects, mustPersist } = settleClose(s, { opId: "op-c", label: { kind: "close", target: termTarget() }, result: { ok: false, reason: "not_found" } });
    expect(mustPersist).toBe(true);
    expect(opsOf(s, TERM_KEY).closed).toBe(true);
    expect(s.bound).toBeNull();
    expect(textsOf(effects)[0]).toContain("要关闭的终端已经不存在");
  });

  it("关闭期间已切到别的目标：只报告「没有改动它」，不动现在的绑定", () => {
    const s = stateOf(boundOf(termTarget(TERM2_KEY), termRow("done")));
    const { effects, mustPersist } = settleClose(s, { opId: "op-c", label: { kind: "close", target: termTarget() }, result: { ok: true } });
    expect(mustPersist).toBe(true);
    expect(s.bound).not.toBeNull();
    expect(textsOf(effects)).toEqual(["已关闭当前终端；当前已绑定别的目标，没有改动它。"]);
  });

  it("结果不确定：丢弃队列并列出丢掉的消息、记「已关闭」、仍是当前绑定也解绑", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    placeQueued(s, TERM_KEY, msg("m1", "第一条"), "tail");
    const { effects, mustPersist } = settleClose(s, { opId: "op-c", label: { kind: "close", target: termTarget() }, result: { ok: false, reason: "unknown" } });
    expect(mustPersist).toBe(true);
    expect(s.queue[TERM_KEY]).toBeUndefined();
    expect(opsOf(s, TERM_KEY).closed).toBe(true);
    expect(s.bound).toBeNull();
    expect(textsOf(effects)).toEqual(["关闭结果不确定，已解除绑定，丢掉 1 条排队消息：第一条。请重新选择终端。"]);
    expect(effects.some((e) => e.kind === "showPicker")).toBe(true);
  });

  it("关键落盘失败的按 tick 重试：markSaveRetry 置位、markSaved 清掉", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    settleClose(s, { opId: "op-c", label: { kind: "close", target: termTarget() }, result: { ok: true } });
    markSaveRetry(s); // 步骤写盘失败时置位：内存已照常生效（不再出队、不再发送）
    expect(s.pendingSaveRetry).toBe(true);
    expect(canAdvance(stateOf(null))).toEqual({ ok: false, reason: "unbound" }); // 解绑后无从推进
    markSaved(s); // 某个成功 tick 的重试写盘成功
    expect(s.pendingSaveRetry).toBe(false);
  });

  it("确定失败：清 closing、释放写槽、队列保留、报告原因；不需要补写盘", () => {
    for (const result of [
      { ok: false as const, reason: "not_connected" as const },
      { ok: false as const, reason: "failed" as const, detail: "boom" },
    ]) {
      const s = stateOf(boundOf(termTarget(), termRow("done")));
      startClose(s, { target: termTarget(), opId: "op-c" });
      placeQueued(s, TERM_KEY, msg("m1"), "tail");
      const { effects, mustPersist } = settleClose(s, { opId: "op-c", label: { kind: "close", target: termTarget() }, result });
      expect(mustPersist).toBe(false);
      expect(opsOf(s, TERM_KEY).closing).toBeNull();
      expect(opsOf(s, TERM_KEY).writeSlot).toBeNull();
      expect(opsOf(s, TERM_KEY).closed).toBe(false);
      expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]);
      expect(textsOf(effects)).toHaveLength(1);
    }
  });

  it("在 A 上 /close、期间切到 B：A 的写槽与关闭状态保留；结果回来丢 A 的队列，不动 B", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    placeQueued(s, TERM_KEY, msg("m-a"), "tail");
    const accepted = startClose(s, { target: termTarget(), opId: "op-close" });
    expect(accepted.ok).toBe(true);
    // 期间切到 B。
    expect(startSwitch(s, { target: termTarget(TERM2_KEY), opId: "op-sw" })).toEqual({ ok: true });
    const adoption = settleSwitchCheck(s, { opId: "op-sw", target: termTarget(TERM2_KEY), result: { ok: true, view: termRow("done") } });
    expect(adoption.kind).toBe("adopted");
    // A 的写槽与关闭状态仍在（切换不丢弃 TargetOps）。
    const opsA = opsOf(s, TERM_KEY);
    expect(opsA.closing).toBe("op-close");
    expect(opsA.writeSlot).toBe("op-close");
    // B 有自己的队列，不受影响。
    placeQueued(s, TERM2_KEY, msg("m-b"), "tail");
    const { effects } = settleClose(s, { opId: "op-close", label: { kind: "close", target: termTarget() }, result: { ok: true } });
    expect(s.queue[TERM_KEY]).toBeUndefined();
    expect(opsA.closed).toBe(true);
    expect(s.queue[TERM2_KEY]!.map((m) => m.id)).toEqual(["m-b"]);
    expect(s.bound!.target).toEqual(termTarget(TERM2_KEY));
    expect(textsOf(effects)).toEqual(["已关闭当前终端；当前已绑定别的目标，没有改动它。", "丢掉 1 条排队消息：m-a"]);
  });

  it("「已关闭」的目标核对照常发起（现查还在由会话清标记），但核对结果不会采纳它；差分里先消失再重现或本进程重启它也清除", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    opsOf(s, TERM2_KEY).closed = true;
    expect(startSwitch(s, { target: termTarget(TERM2_KEY), opId: "op-sw" })).toEqual({ ok: true });
    expect(settleSwitchCheck(s, { opId: "op-sw", target: termTarget(TERM2_KEY), result: { ok: true, view: termRow("done") } }).kind).toBe("failed");
    // 一直在快照里（关闭前已在途的轮询）：不算重新出现。
    reopenOnSnapshot(s, TERM2_KEY, rawRow("done", { paneKey: TERM2_KEY }), rawRow("done", { paneKey: TERM2_KEY }));
    expect(opsOf(s, TERM2_KEY).closed).toBe(true);
    // 差分里先消失再重现：清掉标记，可以再选。
    reopenOnSnapshot(s, TERM2_KEY, null, rawRow("done", { paneKey: TERM2_KEY }));
    expect(opsOf(s, TERM2_KEY).closed).toBe(false);
    expect(startSwitch(s, { target: termTarget(TERM2_KEY), opId: "op-sw3" })).toEqual({ ok: true });
    // 核对在途时目标被关闭：迟到的核对结果按失败处理。
    opsOf(s, TERM2_KEY).closed = true;
    const late = settleSwitchCheck(s, { opId: "op-sw3", target: termTarget(TERM2_KEY), result: { ok: true, view: termRow("done") } });
    expect(late.kind).toBe("failed");
    expect(s.switching).toBeNull();
    expect(textsOf("effects" in late ? late.effects : [])).toEqual(["未切换：这个目标刚刚被关闭，保留原绑定。"]);
    // 本进程重新启动它：也清掉标记。
    opsOf(s, TERM2_KEY).closed = true;
    reopenTarget(s, TERM2_KEY);
    expect(opsOf(s, TERM2_KEY).closed).toBe(false);
  });
});

// ───────── 切换 ─────────

describe("切换核对", () => {
  it("核对成功且是最新操作：递增代次、视图用核对结果作基线、旧卡过期", () => {
    const s = emptySessionState();
    s.chatId = "oc_chat";
    loadBoundView(s, termTarget()); // 启动装填：A，generation 1
    const previous = s.bound!;
    previous.turn = { messageId: null, sealed: false, creationFailed: false, startedAt: 100, view: { title: "x", phase: "处理中", updatedAt: 100, startedAt: 100, text: "", incomplete: false, tool: null, screen: null } };
    expect(startSwitch(s, { target: termTarget(TERM2_KEY), opId: "op-sw" })).toEqual({ ok: true });
    const adoption = settleSwitchCheck(s, { opId: "op-sw", target: termTarget(TERM2_KEY), result: { ok: true, view: termRow("working", { paneKey: TERM2_KEY }) } });
    if (adoption.kind !== "adopted") throw new Error("expected adopted");
    expect(s.switching).toBeNull();
    expect(s.bound!.target).toEqual(termTarget(TERM2_KEY));
    expect(s.bound!.generation).toBe(2);
    expect(s.bound!.view).toEqual(termRow("working", { paneKey: TERM2_KEY }));
    expect(adoption.previous).toBe(previous);
    expect(adoption.effects).toHaveLength(1);
    const expire = adoption.effects[0]!;
    if (expire.kind !== "expireCards") throw new Error("expected expireCards");
    expect(expire.turn).toBe(previous.turn);
  });

  it("核对失败：清掉「切换进行中」，保留原绑定并报告", () => {
    const s = emptySessionState();
    s.chatId = "oc_chat";
    loadBoundView(s, termTarget());
    startSwitch(s, { target: termTarget(TERM2_KEY), opId: "op-sw" });
    const failed = settleSwitchCheck(s, { opId: "op-sw", target: termTarget(TERM2_KEY), result: { ok: false, view: null, why: "terminal-gone" } });
    if (failed.kind !== "failed") throw new Error("expected failed");
    expect(s.switching).toBeNull();
    expect(s.bound!.target).toEqual(termTarget());
    expect(textsOf(failed.effects)).toEqual(["未切换：目标终端不存在，保留原绑定。"]);
    // 切换进行中手发文字一律拒发、队列不推进。
    startSwitch(s, { target: termTarget(TERM2_KEY), opId: "op-sw2" });
    expect(decideSend(s, "queue")).toEqual({ kind: "reject", reason: "switching" });
    placeQueued(s, TERM_KEY, msg("m1"), "tail");
    expect(canAdvance(s)).toEqual({ ok: false, reason: "switching" });
  });

  it("被更新的切换取代的旧结果：什么都不清（先点 B 再点 C，B 的结果先回来）", () => {
    const s = emptySessionState();
    s.chatId = "oc_chat";
    loadBoundView(s, termTarget());
    // 先点 B，再点 C：C 取代 B。
    expect(startSwitch(s, { target: termTarget(TERM2_KEY), opId: "op-b" })).toEqual({ ok: true });
    expect(startSwitch(s, { target: termTarget("leaf-3"), opId: "op-c" })).toEqual({ ok: true });
    expect(s.switching).toEqual({ target: termTarget("leaf-3"), opId: "op-c", reopen: false });
    // B 的核对结果先回来：只结清，不清 C 的「切换进行中」。
    const stale = settleSwitchCheck(s, { opId: "op-b", target: termTarget(TERM2_KEY), result: { ok: false, view: null, why: "terminal-gone" } });
    expect(stale.kind).toBe("stale");
    expect(s.bound!.target).toEqual(termTarget());
    expect(s.switching).toEqual({ target: termTarget("leaf-3"), opId: "op-c", reopen: false });
    // C 的结果回来：按 C 采纳。
    const adopted = settleSwitchCheck(s, { opId: "op-c", target: termTarget("leaf-3"), result: { ok: true, view: termRow("done") } });
    expect(adopted.kind).toBe("adopted");
    expect(s.bound!.target).toEqual(termTarget("leaf-3"));
    expect(s.switching).toBeNull();
  });

  it("切换核对进行中收到轮询成功：手发按忙处理入队（不并行读之外的另一层保障是读槽）", () => {
    const s = emptySessionState();
    s.chatId = "oc_chat";
    loadBoundView(s, termTarget()); // view unknown：启动核对完成前
    const decision = decideSend(s, "queue");
    expect(decision).toEqual({ kind: "queue", hint: "reading" });
    const applied = applySendDecision(s, { decision, message: msg("m1"), opId: "op-1" });
    expect(textsOf(applied.effects)).toEqual(["正在读取会话状态，消息已排队，读取完成后本轮结束后发送。"]);
  });
});

// ───────── 终端发送两步 ─────────

describe("终端发送两步（核对 → 发送）", () => {
  /** 出队已受理（核对在途）的终端状态：消息仍在队首、写槽被核对占着。 */
  function claimedTerm(): { s: SessionState; bound: BoundView } {
    const bound = boundOf(termTarget(), termRow("done"));
    const s = stateOf(bound);
    placeQueued(s, TERM_KEY, msg("m1", "排队消息"), "tail");
    claimDequeue(s, TERM_KEY, "op-verify");
    return { s, bound };
  }
  const plan = (s: SessionState, over: Partial<Parameters<typeof planTerminalSend>[1]> = {}) =>
    planTerminalSend(s, {
      key: TERM_KEY, opId: "op-verify",
      label: { kind: "verify", generation: 1, target: termTarget(), hand: null },
      row: rawRow("done"), error: false, ...over,
    });

  it("核对从登记起占写槽：核对期间终端忙、消息仍在队首、sent 尚未设置", () => {
    const { s, bound } = claimedTerm();
    expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]); // 还没移进在途
    expect(s.inFlight[TERM_KEY]).toBeUndefined();
    expect(opsOf(s, TERM_KEY).writeSlot).toBe("op-verify");
    expect(isBusy(s, bound)).toBe(true); // 不再出队、不并发手发、/close 被拒
    expect(bound.sent).toBeNull(); // 核对触发的轮询看到 done→done 不会当成结束
    const close = startClose(s, { target: termTarget(), opId: "op-c" });
    expect(close.ok).toBe(false);
  });

  it("核对通过：消息这时才移进在途，步骤写盘成功后设 sent 并登记发送（写槽沿用核对的操作 id）", () => {
    const { s } = claimedTerm();
    const ready = plan(s);
    if (ready.kind !== "ready") throw new Error("expected ready");
    // 写槽从核对起一直占着，发送沿用同一个操作 id。
    expect(opsOf(s, TERM_KEY).writeSlot).toBe("op-verify");
    expect(s.inFlight[TERM_KEY]!.id).toBe("m1");
    expect(s.queue[TERM_KEY]).toBeUndefined();
    expect(s.bound!.sent).toBeNull(); // sent 由步骤在写盘成功、即将派发 send 时设置
    expect(ready.effect).toEqual({
      kind: "sendTerminal", opId: "op-verify",
      label: { kind: "send", generation: 1, target: termTarget() },
      ref: { worktreeId: "w1", paneKey: TERM_KEY, handle: "term_1" },
      text: "排队消息", as: "agent",
    });
    expect(ready.baseline).toEqual({ kind: "terminal", stateStartedAt: 100, lastMessage: null });
    // 步骤写盘失败：undoClaim 放回队首并退避到下一个成功 tick。
    const effects = undoClaim(s, TERM_KEY, "op-verify");
    expect(textsOf(effects)).toEqual(["状态写盘失败，排队的消息暂停发送"]);
    expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]);
    expect(opsOf(s, TERM_KEY).writeSlot).toBeNull();
    expect(opsOf(s, TERM_KEY).backoffSeq).not.toBeNull();
  });

  it("核对时这一轮又忙了：写槽释放、消息留在队首静默等下一次", () => {
    const { s } = claimedTerm();
    const outcome = plan(s, { row: rawRow("working") });
    if (outcome.kind !== "restored") throw new Error("expected restored");
    expect(outcome.effects).toEqual([]);
    expect(opsOf(s, TERM_KEY).writeSlot).toBeNull();
    expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]);
    expect(s.inFlight[TERM_KEY]).toBeUndefined();
    expect(s.bound!.sent).toBeNull();
  });

  it("核对时终端进了 waiting/blocked（非 done）：出队不发送、留队首，等下一次 done", () => {
    for (const state of ["waiting", "blocked"] as const) {
      const { s } = claimedTerm();
      const outcome = plan(s, { row: rawRow(state) });
      if (outcome.kind !== "restored") throw new Error("expected restored");
      expect(opsOf(s, TERM_KEY).writeSlot).toBeNull();
      expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]);
      expect(s.inFlight[TERM_KEY]).toBeUndefined();
    }
  });

  it("终端核对异常：写槽释放、消息留在队首；同一条只提示一次", () => {
    const { s } = claimedTerm();
    const errored = plan(s, { row: null, error: true });
    if (errored.kind !== "restored") throw new Error("expected restored");
    expect(opsOf(s, TERM_KEY).writeSlot).toBeNull();
    expect(textsOf(errored.effects)).toEqual(["排队的消息还没发出：herdr 暂时不可用。仍保留在队列中，稍后自动再试；/queue 可查看或清空。"]);
    expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]);
    // 同一条消息接着核对异常：不再提示。
    claimDequeue(s, TERM_KEY, "op-verify2");
    const again = plan(s, { opId: "op-verify2", row: null, error: true });
    if (again.kind !== "restored") throw new Error("expected restored");
    expect(textsOf(again.effects)).toEqual([]);
    // 换一条消息、核对异常：会提示。
    const fresh = stateOf(boundOf(termTarget(), termRow("done")));
    placeQueued(fresh, TERM_KEY, msg("m9"), "tail");
    claimDequeue(fresh, TERM_KEY, "op-verify");
    const errored2 = plan(fresh, { row: null, error: true });
    if (errored2.kind !== "restored") throw new Error("expected restored");
    expect(textsOf(errored2.effects)).toEqual(["排队的消息还没发出：herdr 暂时不可用。仍保留在队列中，稍后自动再试；/queue 可查看或清空。"]);
  });

  it("终端不在了：写槽释放、这条报告；消息留在队首，解绑由 R2 的绑定丢失处理", () => {
    const { s } = claimedTerm();
    const outcome = plan(s, { row: null, error: false });
    if (outcome.kind !== "dropped") throw new Error("expected dropped");
    expect(opsOf(s, TERM_KEY).writeSlot).toBeNull();
    expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]);
    expect(textsOf(outcome.effects)).toEqual(["绑定的终端已不存在，消息未发送。"]);
  });

  it("手发的核对结果：忙了按普通消息入队；普通 shell 手发照发；出队遇普通 shell 照常发", () => {
    const busy = stateOf(boundOf(termTarget(), termRow("done")));
    opsOf(busy, TERM_KEY).writeSlot = "op-v"; // 手发核对的写槽
    const planBusy = planTerminalSend(busy, {
      key: TERM_KEY, opId: "op-v",
      label: { kind: "verify", generation: 1, target: termTarget(), hand: { id: "m1", text: "hi", at: 1, forAgent: true } },
      row: rawRow("working"), error: false,
    });
    if (planBusy.kind !== "restored") throw new Error("expected restored");
    expect(busy.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]);
    expect(textsOf(planBusy.effects)).toEqual(["已排队（第 1 条），本轮结束后发送。发 /queue 可查看。"]);

    // 普通 shell（没有 agent 行）的手发照发：核对只要求存在、刷新句柄；新开终端就是这种。
    const shell = stateOf(boundOf(termTarget(), termRow("done")));
    opsOf(shell, TERM_KEY).writeSlot = "op-v";
    const planShell = planTerminalSend(shell, {
      key: TERM_KEY, opId: "op-v",
      label: { kind: "verify", generation: 1, target: termTarget(), hand: { id: "m1", text: "hi", at: 1, forAgent: false } },
      row: rawRow("done", { agent: null, state: null, stateStartedAt: null }), error: false,
    });
    if (planShell.kind !== "ready") throw new Error("expected ready");
    expect(planShell.effect.text).toBe("hi");

    // 出队（hand 为 null，含打断排队后的那条）遇到普通 shell：照常发送、移进在途。
    const dequeue = stateOf(boundOf(termTarget(), termRow("done")));
    placeQueued(dequeue, TERM_KEY, msg("m1", "给 shell 的"), "tail");
    dequeue.queue[TERM_KEY]![0]!.forAgent = false; // 排队时它就是 shell 命令
    opsOf(dequeue, TERM_KEY).writeSlot = "op-v";
    const planDequeue = planTerminalSend(dequeue, {
      key: TERM_KEY, opId: "op-v",
      label: { kind: "verify", generation: 1, target: termTarget(), hand: null },
      row: rawRow("done", { agent: null, state: null, stateStartedAt: null }), error: false,
    });
    if (planDequeue.kind !== "ready") throw new Error("expected ready");
    expect(planDequeue.effect.text).toBe("给 shell 的");
    expect(dequeue.inFlight[TERM_KEY]!.id).toBe("m1");
    expect(dequeue.queue[TERM_KEY]).toBeUndefined();
  });

  it("意图与终端现状对不上就不发：发给 agent 的遇到 shell、发给 shell 的遇到 agent，都报告并丢弃，不进在途", () => {
    // 手发给 agent（受理时有 agent），核对时 agent 已退出。
    const hand = stateOf(boundOf(termTarget(), termRow("done")));
    opsOf(hand, TERM_KEY).writeSlot = "op-v";
    const gone = planTerminalSend(hand, {
      key: TERM_KEY, opId: "op-v",
      label: { kind: "verify", generation: 1, target: termTarget(), hand: { id: "m1", text: "hi", at: 1, forAgent: true } },
      row: rawRow("done", { agent: null, state: null, stateStartedAt: null }), error: false,
    });
    if (gone.kind !== "dropped") throw new Error("expected dropped");
    expect(textsOf(gone.effects)).toEqual(["agent 已退出，这条消息没有发出。"]);
    expect(opsOf(hand, TERM_KEY).writeSlot).toBeNull();

    // 排队时给 agent 的消息，出队核对时已是 shell：从队列移除，不进在途。
    const queued = stateOf(boundOf(termTarget(), termRow("done")));
    placeQueued(queued, TERM_KEY, msg("m1", "给 agent 的"), "tail");
    opsOf(queued, TERM_KEY).writeSlot = "op-v";
    const dropped = planTerminalSend(queued, {
      key: TERM_KEY, opId: "op-v",
      label: { kind: "verify", generation: 1, target: termTarget(), hand: null },
      row: rawRow("done", { agent: null, state: null, stateStartedAt: null }), error: false,
    });
    if (dropped.kind !== "dropped") throw new Error("expected dropped");
    expect(textsOf(dropped.effects)).toEqual(["agent 已退出，排队消息「给 agent 的」没有发出。"]);
    expect(queued.queue[TERM_KEY]).toBeUndefined();
    expect(queued.inFlight[TERM_KEY]).toBeUndefined();

    // 手发给 shell，核对时终端里已经有 agent：不发。
    const shell = stateOf(boundOf(termTarget(), termRow("done")));
    opsOf(shell, TERM_KEY).writeSlot = "op-v";
    const started = planTerminalSend(shell, {
      key: TERM_KEY, opId: "op-v",
      label: { kind: "verify", generation: 1, target: termTarget(), hand: { id: "m1", text: "ls", at: 1, forAgent: false } },
      row: rawRow("done"), error: false,
    });
    if (started.kind !== "dropped") throw new Error("expected dropped");
    expect(textsOf(started.effects)).toEqual(["终端里启动了 agent，这条消息没有发出，请重发。"]);
  });

  it("手发核对通过：不移动在途，步骤直接派发（手发的写盘失败不挡发送）", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    opsOf(s, TERM_KEY).writeSlot = "op-v";
    const ready = planTerminalSend(s, {
      key: TERM_KEY, opId: "op-v",
      label: { kind: "verify", generation: 1, target: termTarget(), hand: { id: "m1", text: "hi", at: 1, forAgent: true } },
      row: rawRow("done"), error: false,
    });
    if (ready.kind !== "ready") throw new Error("expected ready");
    expect(ready.inFlight).toBeNull();
    expect(s.inFlight[TERM_KEY]).toBeUndefined();
    expect(ready.effect.text).toBe("hi");
    expect(opsOf(s, TERM_KEY).writeSlot).toBe("op-v"); // 仍占着，由发送结果的结清释放
  });
});

// ───────── 终端按键 ─────────

describe("终端按键 FIFO", () => {
  it("连按 ↓ ↓ Enter：写槽空闲时逐个取出，一次只发一个键；核对占写槽，期间终端忙", () => {
    const s = stateOf(boundOf(termTarget(), termRow("waiting")));
    opsOf(s, TERM_KEY).pendingKeys.push(keyPress("down"));
    opsOf(s, TERM_KEY).pendingKeys.push(keyPress("down"));
    opsOf(s, TERM_KEY).pendingKeys.push(keyPress("enter"));
    const keys: string[] = [];
    for (const op of ["op-k1", "op-k2", "op-k3"]) {
      const taken = takePendingKey(s, TERM_KEY, op);
      expect(taken).not.toBeNull();
      expect(taken!.effects[0]!.kind).toBe("refreshTerminal");
      expect(opsOf(s, TERM_KEY).writeSlot).toBe(op); // 刷新终端也占写槽：期间不并发手发、不出队
      const check = checkPendingKey(s, { key: TERM_KEY, opId: op, pending: taken!.pending, row: rawRow("waiting") });
      expect(check.action).toBe("send");
      expect(check.effects[0]).toMatchObject({ kind: "sendKey", key: taken!.pending.key, opId: op });
      keys.push(taken!.pending.key);
      releaseSlot(s, TERM_KEY, "write", op); // 发键与读画面结束（R2）：释放写槽，下一个键才能取
    }
    expect(keys).toEqual(["down", "down", "enter"]);
    expect(opsOf(s, TERM_KEY).pendingKeys).toHaveLength(0);
  });

  it("桌面已处理提示 A 并弹出 B：比对不一致不发、释放写槽，并作废剩余同提示的按键", () => {
    const s = stateOf(boundOf(termTarget(), termRow("waiting")));
    opsOf(s, TERM_KEY).pendingKeys.push(keyPress("down"));
    opsOf(s, TERM_KEY).pendingKeys.push(keyPress("enter")); // 同一个提示上连按的第二个键
    const taken = takePendingKey(s, TERM_KEY, "op-k1");
    expect(taken!.pending.key).toBe("down");
    const check = checkPendingKey(s, {
      key: TERM_KEY, opId: "op-k1", pending: taken!.pending,
      row: rawRow("blocked", { stateStartedAt: 200 }), // 提示变了：状态与时刻都不一样
    });
    expect(check.action).toBe("drop");
    expect(check.effects).toEqual([]);
    expect(opsOf(s, TERM_KEY).pendingKeys).toHaveLength(0); // 剩下的 enter 也作废了
    expect(opsOf(s, TERM_KEY).writeSlot).toBeNull();
  });

  it("绑定代次变了：不发这个键", () => {
    const s = stateOf(boundOf(termTarget(), termRow("waiting")));
    s.bound!.generation = 2;
    opsOf(s, TERM_KEY).pendingKeys.push(keyPress("down", 1)); // 点击时还是代次 1
    const taken = takePendingKey(s, TERM_KEY, "op-k1");
    const check = checkPendingKey(s, { key: TERM_KEY, opId: "op-k1", pending: taken!.pending, row: rawRow("waiting") });
    expect(check.action).toBe("drop");
    expect(opsOf(s, TERM_KEY).writeSlot).toBeNull();
  });

  it("写槽被占（发送/核对在途）：按键不取，留在 FIFO 等下一次", () => {
    const s = stateOf(boundOf(termTarget(), termRow("waiting")));
    opsOf(s, TERM_KEY).pendingKeys.push(keyPress("down"));
    opsOf(s, TERM_KEY).writeSlot = "op-other"; // 别的写操作在途
    expect(takePendingKey(s, TERM_KEY, "op-k1")).toBeNull();
    expect(opsOf(s, TERM_KEY).pendingKeys.map((p) => p.key)).toEqual(["down"]);
  });
});

// ───────── 打断 ─────────

describe("打断收尾", () => {
  function interruptingTerm(): { s: SessionState; opId: string } {
    const bound = boundOf(termTarget(), termRow("working"));
    const s = stateOf(bound);
    const opId = "op-int";
    applySendDecision(s, { decision: decideSend(s, "interrupt"), message: msg("m1", "打断这条"), opId });
    return { s, opId };
  }
  const settle = (s: SessionState, opId: string, result: Parameters<typeof settleEsc>[1]["result"]) =>
    settleEsc(s, { key: TERM_KEY, opId, label: { kind: "cancel", generation: 1, target: termTarget() }, result });

  it("Esc 送达：周期从效果结束后起计；3 个周期没见回合结束提示一次，消息一直在队首", () => {
    const { s, opId } = interruptingTerm();
    expect(settle(s, opId, { ok: true })).toEqual([]);
    expect(s.bound!.interrupt!.cancelDone).toBe(true);
    expect(onTick(s, 1)).toEqual([]);
    expect(onTick(s, 2)).toEqual([]);
    expect(s.bound!.interrupt!.polls).toBe(2);
    const effects = onTick(s, 3);
    expect(s.bound!.interrupt).toBeNull();
    expect(textsOf(effects)).toEqual(["打断没有生效，已排队，本轮结束后发送。"]);
    expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]); // 消息没丢
  });

  it("Esc 失败、超时：提示一次，消息仍在队首", () => {
    for (const result of [{ ok: false as const, reason: "not_connected" as const }, { ok: false as const, reason: "unknown" as const }]) {
      const { s, opId } = interruptingTerm();
      const effects = settle(s, opId, result);
      expect(s.bound!.interrupt).toBeNull();
      expect(textsOf(effects)).toEqual(["打断没有生效，已排队，本轮结束后发送。"]);
      expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]);
    }
  });

  it("受理时是 A、执行时已切到 B：结果只结清，不动 B", () => {
    const { s } = interruptingTerm();
    // Esc 在途时切到 B。
    s.generation = 1;
    const b = boundOf(termTarget(TERM2_KEY), termRow("done"));
    b.generation = 2;
    s.bound = b;
    const effects = settleEsc(s, {
      key: TERM_KEY, opId: "op-int",
      label: { kind: "cancel", generation: 1, target: termTarget() },
      result: { ok: true },
    });
    expect(effects).toEqual([]); // 只结清：释放 A 的写槽
    expect(opsOf(s, TERM_KEY).writeSlot).toBeNull();
    expect(s.bound).toBe(b);
    expect(s.bound!.interrupt).toBeNull(); // B 没有被打断记录
    expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]); // A 的消息仍在 A 的队首
  });

  it("终端 Esc：送达则开始计周期；失败提示一次", () => {
    const bound = boundOf(termTarget(), termRow("working"));
    const s = stateOf(bound);
    applySendDecision(s, { decision: decideSend(s, "interrupt"), message: msg("m1", "打断终端"), opId: "op-int" });
    expect(s.bound!.interrupt).toEqual({ polls: 0, cancelDone: false, messageId: "m1" });
    const ok = settleEsc(s, { key: TERM_KEY, opId: "op-int", label: { kind: "cancel", generation: 1, target: termTarget() }, result: { ok: true } });
    expect(ok).toEqual([]);
    expect(s.bound!.interrupt!.cancelDone).toBe(true);
    const failed = settleEsc(s, { key: TERM_KEY, opId: "op-int", label: { kind: "cancel", generation: 1, target: termTarget() }, result: { ok: false, reason: "not_connected" } });
    expect(textsOf(failed)).toEqual(["打断没有生效，已排队，本轮结束后发送。"]);
    expect(s.bound!.interrupt).toBeNull();
    expect(s.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]);
  });
});

// ───────── 读取 ─────────

describe("读取与读槽", () => {
  it("启动核对与 tick 的读取共用读槽：占住时不能并行；迟到结果不误释放新操作的槽", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    expect(claimSlot(s, TERM_KEY, "read", "op-a")).toBe(true);
    expect(claimSlot(s, TERM_KEY, "read", "op-b")).toBe(false); // 不并行
    expect(releaseSlot(s, TERM_KEY, "read", "op-wrong")).toBe(false); // 迟到的旧结果：不误释放
    expect(s.bound!.view).toEqual(termRow("done")); // 也不会覆盖视图（视图更新是 R2 的判定，这里至少不改状态）
    expect(releaseSlot(s, TERM_KEY, "read", "op-a")).toBe(true);
    expect(claimSlot(s, TERM_KEY, "read", "op-b")).toBe(true); // 接续登记
    // 启动核对迟到、绑定已切到 B：只释放 A 的读槽，不动 B。
    const b = boundOf(termTarget(TERM2_KEY), termRow("done"));
    s.bound = b;
    expect(releaseSlot(s, TERM_KEY, "read", "op-b")).toBe(true);
    expect(s.bound).toBe(b);
  });

});

// ───────── 杂项 ─────────

describe("启动装填与基线", () => {
  it("loadBoundView：磁盘绑定装成 unknown（执行器构造时），任何早到的文字按忙处理", () => {
    const s = emptySessionState();
    s.chatId = "oc_chat";
    const bound = loadBoundView(s, termTarget());
    expect(bound.view).toBe("unknown");
    expect(bound.generation).toBe(1);
    expect(isBusy(s, bound)).toBe(true);
    expect(decideSend(s, "queue")).toEqual({ kind: "queue", hint: "reading" });
  });

  it("sendBaseline：终端取快照行的状态时刻与最近正文", () => {
    expect(sendBaseline(boundOf(termTarget(), termRow("done", { stateStartedAt: 55, lastAssistantMessage: "hi" })))).toEqual({
      kind: "terminal", stateStartedAt: 55, lastMessage: "hi",
    });
  });
});

// ───────── 代码审阅修复（R2-FIX）─────────

describe("代码审阅修复：终端推进、steer 与按键作废", () => {
  it("终端出队只在 done 时推进：waiting/blocked 不推进，done 才推进", () => {
    const waiting = stateOf(boundOf(termTarget(), termRow("waiting")));
    placeQueued(waiting, TERM_KEY, msg("m1"), "tail");
    expect(canAdvance(waiting)).toEqual({ ok: false, reason: "busy" });
    const blocked = stateOf(boundOf(termTarget(), termRow("blocked")));
    placeQueued(blocked, TERM_KEY, msg("m1"), "tail");
    expect(canAdvance(blocked)).toEqual({ ok: false, reason: "busy" });
    const done = stateOf(boundOf(termTarget(), termRow("done")));
    placeQueued(done, TERM_KEY, msg("m1"), "tail");
    expect(canAdvance(done)).toEqual({ ok: true, key: TERM_KEY });
  });

  it("有在途记录时不出队（那条发送还没结清，不能再取一条把它顶掉）", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    placeQueued(s, TERM_KEY, msg("m1"), "tail");
    s.inFlight[TERM_KEY] = msg("m0", "在途");
    expect(canAdvance(s)).toEqual({ ok: false, reason: "busy" });
  });

  it("终端 steer 在 working 时核对也直发；普通手发核对看到 working 仍入队", () => {
    const s = stateOf(boundOf(termTarget(), termRow("working")));
    const requested = applySendDecision(s, { decision: { kind: "send" }, message: msg("m1", "插入"), opId: "op-v", steer: true });
    expect(requested.effects[0]!.kind).toBe("verifyTerminal");
    const ready = planTerminalSend(s, {
      key: TERM_KEY, opId: "op-v",
      label: { kind: "verify", generation: 1, target: termTarget(), hand: { id: "m1", text: "插入", at: 1, steer: true, forAgent: true } },
      row: rawRow("working"), error: false,
    });
    expect(ready.kind).toBe("ready");

    const s2 = stateOf(boundOf(termTarget(), termRow("working")));
    const busy = planTerminalSend(s2, {
      key: TERM_KEY, opId: "op-v",
      label: { kind: "verify", generation: 1, target: termTarget(), hand: { id: "m1", text: "普通", at: 1, forAgent: true } },
      row: rawRow("working"), error: false,
    });
    expect(busy.kind).toBe("restored");
    expect(s2.queue[TERM_KEY]!.map((m) => m.id)).toEqual(["m1"]);
  });

  it("普通 shell 终端（没有 agent 行）手发核对通过：可发送", () => {
    const s = stateOf(boundOf(termTarget(), termRow("done")));
    const ready = planTerminalSend(s, {
      key: TERM_KEY, opId: "op-v",
      label: { kind: "verify", generation: 1, target: termTarget(), hand: { id: "m1", text: "echo hi", at: 1, forAgent: false } },
      row: rawRow("done", { agent: null, state: null, stateStartedAt: null }), error: false,
    });
    expect(ready.kind).toBe("ready");
  });

  it("按键比对不一致：返回被作废的剩余按键，调用方要给它们各回一个 toast", () => {
    const s = stateOf(boundOf(termTarget(), termRow("waiting")));
    opsOf(s, TERM_KEY).pendingKeys.push(keyPress("down"), keyPress("enter"));
    opsOf(s, TERM_KEY).writeSlot = "op-k1";
    const pending = opsOf(s, TERM_KEY).pendingKeys.shift()!;
    const check = checkPendingKey(s, { key: TERM_KEY, opId: "op-k1", pending, row: rawRow("blocked", { stateStartedAt: 200 }) });
    expect(check.action).toBe("drop");
    expect(check.dropped.map((p) => p.key)).toEqual(["enter"]);
    expect(opsOf(s, TERM_KEY).pendingKeys).toHaveLength(0);
  });
});
