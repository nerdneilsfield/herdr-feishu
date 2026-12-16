import type { HerdrPort, NotificationDeps, SessionController, StatusChange } from "./contracts.js";
import { isPromptState, turnEnded } from "./live-replies.js";
import { logError } from "./log.js";

/**
 * 把 herdr 的快照变化变成聊天里的消息。绑定终端的事交给 live-replies（回复卡、完成提醒、需要处理卡）；
 * 别的终端轮次结束、开始等人时发一张短卡，带“切到这个终端”按钮。
 * 返回取消订阅的函数。
 */
export function registerNotifications(herdr: HerdrPort, deps: NotificationDeps): () => void {
  function notifyUnbound(change: StatusChange, session: SessionController): void {
    const { previous, next } = change;
    const chatId = session.boundChatId();
    // 行消失（关掉或隐藏）不是轮次结束，也不需要处理。
    if (!next || !chatId) return;
    // 未绑定的终端没有 sentAt：轮次结束只按状态转换判断。
    const ended = turnEnded(previous, next, false);
    const prompt = isPromptState(next.state) && !isPromptState(previous?.state);
    if (!ended && !prompt) return;
    void (async () => {
      if (!(await session.markNotified(`${change.key}:${ended ? "done" : next.state}:${next.stateStartedAt}`))) return;
      const known = herdr.listWorkspaces().find((w) => w.id === change.worktreeId);
      const workspace = { id: change.worktreeId, name: known?.name ?? change.worktreeId, session: known?.session ?? "" };
      await deps.feishu.sendCard(chatId, deps.cards.terminalEvent({ workspace, terminal: next, ended }));
    })().catch((err) => logError("notifications.unbound.failed", err));
  }

  const offChange = herdr.onChange((change) => {
    const session = deps.session();
    if (!session) return;
    // 按绑定判断而不是 currentScope()：切换的核对期间绑定还没变，那个终端仍然由 live-replies 跟着。
    const bound = session.boundTargetKey();
    if (bound !== null && bound === change.key) session.liveReplies.apply(change);
    else notifyUnbound(change, session);
  });
  const offPoll = herdr.onPoll(() => {
    const session = deps.session();
    if (!session) return;
    // startup() 只在 herdr 有了第一份成功快照之后才真正执行一次。
    void session.startup().catch((err: unknown) => logError("notifications.startup.failed", err));
    void session.liveReplies.poll().catch((err: unknown) => logError("notifications.poll.failed", err));
    // 绑定终端空闲且队列非空时推进一次：切走再切回、核对失败之后队列靠这一步继续走。
    try { session.pumpQueue(); } catch (err) { logError("notifications.pump.failed", err); }
  });
  return () => {
    offChange();
    offPoll();
  };
}
