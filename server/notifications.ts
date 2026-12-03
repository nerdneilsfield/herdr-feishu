import type { StatusChange } from "./contracts.js";
import { isPromptState, turnEnded } from "./live-replies.js";

/**
 * 未绑定目标的快照变化要不要提醒（纯函数；发送与去重由 tick 步骤做）。
 * 行消失（关掉或隐藏）不是轮次结束，也不需要处理；未绑定的目标没有 sentAt，
 * 轮次结束只按状态转换判断。“等人处理”在快照里是 waiting 或 blocked。
 */
export function unboundNotice(change: StatusChange): "ended" | "prompt" | null {
  const { previous, next } = change;
  if (!next) return null;
  const ended = turnEnded(previous, next, false);
  const prompt = isPromptState(next.state) && !isPromptState(previous?.state);
  return ended ? "ended" : prompt ? "prompt" : null;
}

/** 提醒的幂等键：同一个目标的同一次状态变化只提醒一次。 */
export function noticeKey(change: StatusChange, kind: "ended" | "prompt"): string {
  const next = change.next!;
  return `${change.key}:${kind === "ended" ? "done" : next.state}:${next.stateStartedAt}`;
}
