import { describe, expect, it, vi } from "vitest";
import { registerNotifications } from "../server/notifications.js";
import type { CardBuilders, FeishuCard, NotificationDeps, SessionController, TerminalSummary } from "../server/contracts.js";
import { FakeHerdr, PANE, T0, WORKTREE, terminal, workspace } from "./fake-herdr.js";

const OTHER = "term_2";
const other = (state: TerminalSummary["state"], n: number) =>
  terminal({ paneKey: OTHER, handle: OTHER, title: "别的终端", state, stateStartedAt: T0 + n });

async function flush() { for (let i = 0; i < 10; i++) await Promise.resolve(); }

function setup(boundTargetKey: string | null = PANE) {
  const herdr = new FakeHerdr();
  herdr.workspaces = [workspace([terminal({ paneKey: PANE }), other("done", 0)], { name: "api" })];
  const notified = new Set<string>();
  const apply = vi.fn();
  const poll = vi.fn(async () => {});
  const startup = vi.fn(async () => {});
  const pumpQueue = vi.fn();
  const session = {
    boundTargetKey: () => boundTargetKey,
    boundChatId: () => "chat-1",
    markNotified: async (key: string) => { if (notified.has(key)) return false; notified.add(key); return true; },
    liveReplies: { apply, poll },
    startup,
    pumpQueue,
  } as unknown as SessionController;
  const feishu = {
    sendText: vi.fn(async () => {}),
    sendCard: vi.fn(async (_chatId: string, _card: FeishuCard) => "msg-1"),
    updateCard: vi.fn(async () => {}),
  };
  const cards = {
    terminalEvent: (input: Record<string, unknown>) => ({ kind: "terminalEvent", ...input }),
  } as unknown as CardBuilders;
  const stop = registerNotifications(herdr, { session: () => session, feishu, cards } as unknown as NotificationDeps);
  return { herdr, feishu, apply, poll, startup, pumpQueue, stop, notified };
}

describe("registerNotifications: 未绑定终端", () => {
  it("轮次结束发短卡，同一次结束只提醒一次", async () => {
    const t = setup();
    t.herdr.setRow(other("working", 50));
    await flush();
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    t.herdr.setRow(other("done", 100));
    await flush();
    expect(t.feishu.sendCard).toHaveBeenCalledWith("chat-1", {
      kind: "terminalEvent", workspace: { id: WORKTREE, name: "api", session: "s" }, terminal: other("done", 100), ended: true,
    });
    t.herdr.emit({ key: OTHER, previous: other("working", 0), next: other("done", 100), worktreeId: WORKTREE });
    await flush();
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);
    expect([...t.notified]).toEqual([`${OTHER}:done:${T0 + 100}`]);
    expect(t.apply).not.toHaveBeenCalled();
    t.stop();
  });

  it("进入 blocked 发需要处理的短卡；回到 working 不提醒", async () => {
    const t = setup();
    t.herdr.setRow(other("blocked", 100));
    await flush();
    expect(t.feishu.sendCard).toHaveBeenLastCalledWith("chat-1", expect.objectContaining({ ended: false }));
    t.herdr.setRow(other("working", 200));
    await flush();
    expect(t.feishu.sendCard).toHaveBeenCalledTimes(1);
    t.stop();
  });

  it("行消失不提醒", async () => {
    const t = setup();
    t.herdr.setRow(other("working", 50));
    t.herdr.setRow(null);
    await flush();
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    t.stop();
  });
});

describe("registerNotifications: 绑定终端与轮询", () => {
  it("绑定终端的变化交给 liveReplies，不发短卡", async () => {
    const t = setup(PANE);
    t.herdr.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 50 }));
    await flush();
    expect(t.apply).toHaveBeenCalledTimes(1);
    expect(t.feishu.sendCard).not.toHaveBeenCalled();
    t.stop();
  });

  it("每个成功周期：startup、liveReplies.poll、pumpQueue 各一次；取消订阅后不再触发", async () => {
    const t = setup();
    t.herdr.emit();
    await flush();
    expect(t.startup).toHaveBeenCalledTimes(1);
    expect(t.poll).toHaveBeenCalledTimes(1);
    expect(t.pumpQueue).toHaveBeenCalledTimes(1);
    t.stop();
    t.herdr.emit();
    expect(t.pumpQueue).toHaveBeenCalledTimes(1);
  });
});
