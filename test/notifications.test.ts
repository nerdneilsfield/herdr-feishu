import { describe, expect, it } from "vitest";
import { noticeKey, unboundNotice } from "../server/notifications.js";
import type { StatusChange } from "../server/contracts.js";
import { PANE, T0, terminal } from "./fake-herdr.js";

// 未绑定提醒的判定是纯函数（notifications.ts）；发送、去重与绑定判断在 tick 步骤里，
// 对应的行为测试在 test/session.test.ts（“tick：未绑定目标的提醒”）。

const changeOf = (previous: ReturnType<typeof terminal> | null, next: ReturnType<typeof terminal> | null): StatusChange =>
  ({ key: PANE, previous, next, worktreeId: "r1::/tmp/proj" });

describe("unboundNotice：未绑定目标的快照变化", () => {
  it("轮次结束（working → done）提醒“结束”", () => {
    expect(unboundNotice(changeOf(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 50 }), terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100 })))).toBe("ended");
  });

  it("进入 waiting 或 blocked 提醒“需要处理”；回到 working 不提醒", () => {
    expect(unboundNotice(changeOf(terminal({ paneKey: PANE }), terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 + 100 })))).toBe("prompt");
    expect(unboundNotice(changeOf(terminal({ paneKey: PANE, state: "waiting", stateStartedAt: T0 + 100 }), terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 200 })))).toBeNull();
  });

  it("done→done 且 stateStartedAt 变了（两次轮询之间又跑完一轮）：提醒“结束”；没变不提醒", () => {
    expect(unboundNotice(changeOf(terminal({ paneKey: PANE }), terminal({ paneKey: PANE, stateStartedAt: T0 + 100 })))).toBe("ended");
    expect(unboundNotice(changeOf(terminal({ paneKey: PANE }), terminal({ paneKey: PANE })))).toBeNull();
  });

  it("行消失（关闭或隐藏）不是轮次结束：不提醒", () => {
    expect(unboundNotice(changeOf(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 50 }), null))).toBeNull();
  });
});

describe("noticeKey：提醒的幂等键", () => {
  it("带目标键、类别与 stateStartedAt：同一次状态变化只提醒一次", () => {
    const change = changeOf(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 50 }), terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100 }));
    expect(noticeKey(change, "ended")).toBe(`${PANE}:done:${T0 + 100}`);
    expect(noticeKey(change, "ended")).toEqual(noticeKey(change, "ended"));
    const later = changeOf(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 150 }), terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 200 }));
    expect(noticeKey(later, "ended")).not.toEqual(noticeKey(change, "ended"));
  });
});
