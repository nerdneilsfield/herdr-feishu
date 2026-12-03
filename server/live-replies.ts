import type {
  AgentState,
  ReplyView,
  TerminalSummary,
} from "./contracts.js";
import { PHASE } from "./contracts.js";
import { excerpt } from "./history.js";
import type { AttentionCard, TurnCard } from "./state.js";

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

// ───────── 回复卡内容 ─────────

/** 回复卡与最终正文的长度上限。 */
export const FINAL_TEXT_LIMIT = 12_000;
/** 读一次终端画面取多少行。 */
export const SCREEN_LINES = 20;
/** 两次写回复卡之间的最小间隔（节流）。 */
export const WRITE_INTERVAL_MS = 1_000;

function phaseOf(row: TerminalSummary): string {
  if (isPromptState(row.state)) return PHASE.WAITING;
  return row.tool ? PHASE.TOOL : PHASE.WORKING;
}

/** 终端轮次开始时的回复卡内容。 */
export function terminalTurnView(row: TerminalSummary, startedAt: number, now: number): ReplyView {
  return {
    title: row.title,
    phase: phaseOf(row),
    updatedAt: now,
    startedAt,
    text: "",
    incomplete: false,
    tool: row.tool,
    screen: null,
  };
}

/** 终端轮次进行中的内容刷新（同一轮：阶段与工具变了，正文来自画面）。 */
export function terminalProgressView(turn: TurnCard, row: TerminalSummary, screen: string[] | null, now: number): ReplyView {
  return { ...turn.view, phase: phaseOf(row), tool: row.tool, screen, updatedAt: now };
}

/** 终端轮次结束后的最终卡。 */
export function terminalFinalView(row: TerminalSummary, turn: TurnCard | null, text: string, incomplete: boolean, now: number): ReplyView {
  return {
    title: row.title,
    phase: PHASE.DONE,
    updatedAt: now,
    startedAt: turn?.startedAt ?? row.stateStartedAt,
    text: excerpt(text, FINAL_TEXT_LIMIT),
    incomplete,
    tool: null,
    screen: null,
  };
}

/** agent 行消失：这一轮不会再有结果，已有的内容封口为“已结束”。 */
export function terminalEndedView(turn: TurnCard, now: number): ReplyView {
  return { ...turn.view, phase: PHASE.ENDED, reason: "agent 已退出", text: "", tool: null, screen: null, updatedAt: now };
}

/** 旧回合的卡在切换/解绑时置为过期。 */
export function expiredReplyView(view: ReplyView, reason: string, now: number): ReplyView {
  return { ...view, phase: PHASE.ENDED, reason, text: "", tool: null, screen: null, updatedAt: now };
}

// ───────── 需要处理卡 ─────────

/** 终端进入 waiting/blocked：开一张需要处理卡（画面稍后由读取效果补上）。 */
export function newAttention(row: TerminalSummary): AttentionCard {
  return {
    messageId: null,
    screen: [],
    seq: 0,
    expired: false,
    state: row.state ?? "waiting",
    stateStartedAt: row.stateStartedAt,
    terminal: row,
  };
}

// ───────── 写卡节流 ─────────

/** 距上次写卡已满一个间隔（回复卡“每秒最多一次”）。 */
export function writeIntervalElapsed(lastWriteAt: number, now: number): boolean {
  return now >= lastWriteAt + WRITE_INTERVAL_MS;
}
