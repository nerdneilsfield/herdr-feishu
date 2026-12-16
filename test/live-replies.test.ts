import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLiveReplies } from "../server/live-replies.js";
import type { CardBuilders, FeishuCard, TerminalSummary } from "../server/contracts.js";
import { PHASE } from "../server/contracts.js";
import { FakeHerdr, PANE, TARGET, T0, terminal, workspace } from "./fake-herdr.js";

const NOW = T0 + 10_000;
const START = NOW - 2_000;
const scope = { target: TARGET, chatId: "c" };

async function flush() { for (let i = 0; i < 100; i++) await Promise.resolve(); }

function row(state: TerminalSummary["state"], n = 100, over: Partial<TerminalSummary> = {}): TerminalSummary {
  return terminal({ paneKey: PANE, state, stateStartedAt: T0 + n, ...over });
}

function setup(initial: TerminalSummary = row("done", 0)) {
  const herdr = new FakeHerdr();
  herdr.workspaces = [workspace([initial])];
  herdr.screen = ["screen-1"];
  const feishu = {
    sendText: vi.fn(async (_c: string, _t: string) => {}),
    sendCard: vi.fn(async (_c: string, _card: FeishuCard) => `msg-${feishu.sendCard.mock.calls.length}`),
    updateCard: vi.fn(async (_id: string, _card: FeishuCard) => {}),
  };
  const cards = {
    reply: (view: Record<string, unknown>) => ({ kind: "reply", ...view }),
    attention: (input: Record<string, unknown>) => ({ kind: "attention", ...input }),
  } as unknown as CardBuilders;
  const settled = vi.fn();
  const left = vi.fn();
  const live = createLiveReplies({ herdr, feishu: feishu as never, cards, onTurnSettled: settled, onAgentLeft: left });
  live.bind(scope);
  herdr.onChange((c) => live.apply(c));
  herdr.onPoll(() => { void live.poll(); });
  /** 一个成功周期；next 为新行（null 表示行消失）。 */
  const cycle = (t: number, next?: TerminalSummary | null) => {
    vi.setSystemTime(NOW + t);
    if (next === undefined) herdr.emit();
    else herdr.setRow(next);
  };
  const lastReply = () => {
    const calls = [...feishu.sendCard.mock.calls.map((c) => c[1]), ...feishu.updateCard.mock.calls.map((c) => c[1])];
    return calls.filter((c) => (c as { kind: string }).kind === "reply").at(-1) as unknown as Record<string, unknown>;
  };
  return { herdr, feishu, live, settled, left, cycle, lastReply };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); });

describe("回复卡", () => {
  it("working 开卡，done 时用画面尾部写最终卡并发完成提醒，随后通知 session", async () => {
    const t = setup();
    t.cycle(0, row("working", START - T0));
    await flush();
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);
    expect(t.lastReply()).toMatchObject({ phase: PHASE.WORKING, title: `title-${PANE}` });
    t.herdr.screen = ["最终答案"];
    t.cycle(3_000, row("done", 5_000));
    await flush();
    expect(t.feishu.updateCard).toHaveBeenLastCalledWith("msg-1", expect.objectContaining({ phase: PHASE.DONE, text: "最终答案", incomplete: true }));
    expect(t.feishu.sendText).toHaveBeenCalledWith("c", `title-${PANE} · ${PHASE.DONE}`);
    expect(t.settled).toHaveBeenCalledTimes(1);
  });

  it("手动刷新：画面变了也不写卡，点“刷新”才写；轮次结束照常写最终卡", async () => {
    const t = setup();
    t.cycle(0, row("working", 100));
    await flush();
    t.live.setLive(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(t.lastReply()).toMatchObject({ live: false });
    const writes = () => t.feishu.sendCard.mock.calls.length + t.feishu.updateCard.mock.calls.length;
    const before = writes();
    t.herdr.screen = ["changed"];
    t.cycle(1_500);
    await flush();
    t.cycle(3_000);
    await flush();
    expect(writes()).toBe(before);
    expect(t.live.refreshReply("msg-other")).toBe(false);
    expect(t.live.refreshReply("msg-1")).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await flush();
    expect(t.lastReply()).toMatchObject({ screen: ["changed"], live: false });
    t.herdr.screen = ["最终答案"];
    t.cycle(5_000, row("done", 5_000));
    await flush();
    expect(t.lastReply()).toMatchObject({ phase: PHASE.DONE, text: "最终答案" });
    expect(t.live.refreshReply("msg-1")).toBe(false);
  });

  it("进行中画面变了才重画", async () => {
    const t = setup();
    t.cycle(0, row("working", 100));
    await flush();
    t.herdr.screen = ["a"];
    t.cycle(1_500);
    await flush();
    expect(t.lastReply()).toMatchObject({ screen: ["a"] });
    const updates = t.feishu.updateCard.mock.calls.length;
    t.cycle(3_000);
    await flush();
    expect(t.feishu.updateCard.mock.calls.length).toBe(updates);
  });

  it("没有回复卡时（建卡失败）最终正文并进提醒", async () => {
    const t = setup();
    t.feishu.sendCard.mockRejectedValue(new Error("boom"));
    t.cycle(0, row("working", 100));
    await flush();
    t.herdr.screen = ["答案"];
    t.cycle(3_000, row("done", 5_000));
    await flush();
    expect(t.feishu.sendText).toHaveBeenCalledWith("c", `title-${PANE} · ${PHASE.DONE}\n答案`);
    expect(t.settled).toHaveBeenCalledTimes(1);
  });

  it("waiting 回到 working 是同一轮：不开新卡", async () => {
    const t = setup();
    t.cycle(0, row("working", 100));
    await flush();
    t.cycle(2_000, row("blocked", 200));
    await flush();
    t.cycle(4_000, row("working", 300));
    await flush();
    expect(t.feishu.sendCard.mock.calls.filter((c) => (c[1] as unknown as { kind: string }).kind === "reply")).toHaveLength(1);
  });

  it("行消失：回复卡封口为已结束，并通知 session", async () => {
    const t = setup();
    t.cycle(0, row("working", 100));
    await flush();
    t.cycle(2_000, null);
    await flush();
    expect(t.feishu.updateCard).toHaveBeenLastCalledWith("msg-1", expect.objectContaining({ phase: PHASE.ENDED, reason: "agent 已退出" }));
    expect(t.left).toHaveBeenCalledTimes(1);
    expect(t.settled).not.toHaveBeenCalled();
  });
});

describe("忙闲与发送标记", () => {
  it("markSent 之后忙；快照看到 working 后由状态接管，done 时轮次结束并清除标记", async () => {
    const t = setup();
    expect(t.live.isBusy(scope)).toBe(false);
    t.live.markSent(scope);
    expect(t.live.isBusy(scope)).toBe(true);
    t.live.unmarkSent(scope);
    expect(t.live.isBusy(scope)).toBe(false);
    t.live.markSent(scope);
    t.cycle(500, row("working", 600));
    await flush();
    expect(t.live.isBusy(scope)).toBe(true);
    t.cycle(3_000, row("done", 3_000));
    await flush();
    expect(t.live.isBusy(scope)).toBe(false);
    expect(t.settled).toHaveBeenCalledTimes(1);
  });

  it("发送后快照一直是旧的 done：5 个周期后按本轮结束收尾", async () => {
    const t = setup();
    t.live.markSent(scope);
    for (let i = 1; i <= 4; i++) { t.cycle(i * 1000); await flush(); }
    expect(t.settled).not.toHaveBeenCalled();
    t.cycle(5_000);
    await flush();
    expect(t.settled).toHaveBeenCalledTimes(1);
    expect(t.live.isBusy(scope)).toBe(false);
  });

  it("没有 agent 行的终端（普通 shell）永远不忙", () => {
    const t = setup();
    t.herdr.workspaces[0]!.agents = [];
    t.live.bind(scope);
    t.live.markSent(scope);
    expect(t.live.isBusy(scope)).toBe(false);
  });
});

describe("需要处理卡", () => {
  it("进入 blocked 发卡；状态变了就把旧卡标成过期", async () => {
    const t = setup();
    t.cycle(0, row("working", 100));
    await flush();
    t.herdr.screen = ["Allow? (y/n)"];
    t.cycle(2_000, row("blocked", 200));
    await flush();
    const sent = t.feishu.sendCard.mock.calls.map((c) => c[1] as unknown as Record<string, unknown>).find((c) => c.kind === "attention");
    expect(sent).toMatchObject({ screen: ["Allow? (y/n)"], expired: false });
    t.cycle(4_000, row("working", 300));
    await flush();
    expect(t.feishu.updateCard).toHaveBeenCalledWith("msg-2", expect.objectContaining({ kind: "attention", expired: true }));
  });

  it("绑定到一个已经 blocked 的终端：补发需要处理卡", async () => {
    const t = setup(row("blocked", 50));
    await flush();
    expect(t.feishu.sendCard.mock.calls.some((c) => (c[1] as unknown as { kind: string }).kind === "attention")).toBe(true);
  });

  it("rotateKeys 和 refreshAttention 递增 seq 并更新卡片", async () => {
    const t = setup(row("blocked", 50));
    await flush();
    t.live.rotateKeys(scope);
    await flush();
    expect(t.feishu.updateCard).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ seq: 1 }));
    t.herdr.screen = ["新画面"];
    await t.live.refreshAttention(scope);
    expect(t.feishu.updateCard).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ seq: 2, screen: ["新画面"] }));
  });
});

describe("启动中的 agent", () => {
  it("绑定到 starting 行：不开回复卡，按忙处理", async () => {
    const t = setup(row("working", 100, { starting: true }));
    await flush();
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    expect(t.live.isBusy(scope)).toBe(true);
  });

  it("starting → 就绪（done）不是轮次结束：不发完成提醒，不通知 session", async () => {
    const t = setup(row("working", 100, { starting: true }));
    t.cycle(1_000, row("done", 1_000));
    await flush();
    expect(t.feishu.sendText).not.toHaveBeenCalled();
    expect(t.settled).not.toHaveBeenCalled();
    expect(t.live.isBusy(scope)).toBe(false);
  });
});

describe("绑定与关闭", () => {
  it("重新绑定后旧终端的变化被忽略；close 之后什么都不做", async () => {
    const t = setup();
    t.live.bind({ target: { ...TARGET, paneKey: "other", handle: "other" }, chatId: "c" });
    t.cycle(0, row("working", 100));
    await flush();
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    t.live.close();
    t.live.markSent(scope);
    expect(t.live.isBusy(scope)).toBe(false);
  });
});
