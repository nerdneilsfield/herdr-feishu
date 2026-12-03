import { describe, expect, it } from "vitest";
import {
  expiredReplyView,
  isPromptState,
  newAttention,
  terminalFinalView,
  terminalProgressView,
  terminalTurnView,
  turnEnded,
  writeIntervalElapsed,
} from "../server/live-replies.js";
import { PHASE } from "../server/contracts.js";
import { PANE, T0, terminal } from "./fake-herdr.js";

// live-replies 现在只保留纯函数（回合判定与卡片内容生成）；状态驱动的行为
// （回复卡节流、防重入）都由执行器的步骤承接，对应测试在
// test/session.test.ts。这里只测纯函数本身。

describe("turnEnded：终端轮次结束的判定", () => {
  const done = (n: number) => terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + n });
  it("working → done 是结束；本进程发出的（hadSent）在 done→done 也算", () => {
    expect(turnEnded(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 }), done(100), false)).toBe(true);
    expect(turnEnded(done(0), done(100), true)).toBe(true);
  });
  it("done→done 且 stateStartedAt 变了（herdr 里是新的 completion_seq）：不论是不是本进程发的都算结束", () => {
    expect(turnEnded(done(0), done(100), false)).toBe(true);
  });
  it("done 没有变化、或上一状态是 null（行刚出现）且不是本进程发的：不算", () => {
    expect(turnEnded(done(0), done(0), false)).toBe(false);
    expect(turnEnded(null, done(100), false)).toBe(false);
    expect(turnEnded(null, done(100), true)).toBe(true);
  });
  it("上一状态还在轮次里（waiting/blocked）也算结束；行消失不算", () => {
    expect(turnEnded(terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 }), done(100), false)).toBe(true);
    expect(turnEnded(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 }), null, false)).toBe(false);
  });
});

describe("isPromptState", () => {
  it("waiting 与 blocked 是提示；working、done、null 不是", () => {
    expect(isPromptState("waiting")).toBe(true);
    expect(isPromptState("blocked")).toBe(true);
    expect(isPromptState("working")).toBe(false);
    expect(isPromptState("done")).toBe(false);
    expect(isPromptState(null)).toBe(false);
  });
});

describe("回复卡内容", () => {
  const row = (state: TerminalSummary2State, n = 100, tool: TerminalSummary2Tool = null) =>
    terminal({ paneKey: PANE, state, stateStartedAt: T0 + n, tool });
  type TerminalSummary2State = "working" | "waiting" | "blocked" | "done";
  type TerminalSummary2Tool = { name: string; input: string | null } | null;

  it("终端轮次开始：标题来自行、阶段按提示或工具", () => {
    const view = terminalTurnView(row("working"), 123, 999);
    expect(view).toMatchObject({ title: `title-${PANE}`, phase: PHASE.WORKING, startedAt: 123, updatedAt: 999, text: "", incomplete: false, tool: null, screen: null });
    expect(terminalTurnView(row("waiting"), 1, 2).phase).toBe(PHASE.WAITING);
    expect(terminalTurnView(row("working", 100, { name: "Bash", input: null }), 1, 2).phase).toBe(PHASE.TOOL);
  });

  it("进行中刷新：保留原 startedAt 与画面，阶段工具换成新的", () => {
    const turn = {
      messageId: null, sealed: false, creationFailed: false, startedAt: 123,
      view: terminalTurnView(row("working"), 123, 1),
    };
    const next = terminalProgressView(turn, row("working", 100, { name: "Read", input: null }), ["tail"], 999);
    expect(next).toMatchObject({ startedAt: 123, phase: PHASE.TOOL, tool: { name: "Read" }, screen: ["tail"], updatedAt: 999 });
  });

  it("终端最终卡：正文摘录、不完整标记、startedAt 没有卡时取快照", () => {
    const view = terminalFinalView(row("done"), null, "答案", false, 999);
    expect(view).toMatchObject({ phase: PHASE.DONE, text: "答案", incomplete: false, startedAt: T0 + 100, tool: null, screen: null });
    const empty = terminalFinalView(row("done"), null, "", true, 999);
    expect(empty.incomplete).toBe(true);
  });

  it("过期回复卡：封口为已结束、清空正文与画面", () => {
    const view = expiredReplyView(terminalTurnView(row("working"), 1, 2), "会话已切换。", 999);
    expect(view).toMatchObject({ phase: PHASE.ENDED, reason: "会话已切换。", text: "", tool: null, screen: null });
  });
});

describe("需要处理卡与节流", () => {
  it("新 attention：记下提示的状态与时刻，画面之后补", () => {
    const attention = newAttention(terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 + 9 }));
    expect(attention).toMatchObject({ state: "waiting", stateStartedAt: T0 + 9, screen: [], seq: 0, expired: false, messageId: null });
  });

  it("writeIntervalElapsed：距上次写卡满一个间隔才 true", () => {
    expect(writeIntervalElapsed(1000, 1999)).toBe(false);
    expect(writeIntervalElapsed(1000, 2000)).toBe(true);
  });
});
