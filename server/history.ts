import type { HistoryMessage, HerdrPort, TerminalSummary } from "./contracts.js";
import { logError } from "./log.js";

/** 终端画面取多少行。 */
const SCREEN_LINES = 40;

export interface HistoryPage {
  messages: HistoryMessage[];
  hasOlder: boolean;
  /** 这一页是终端画面而不是对话记录。 */
  screen: string[] | null;
}

export function excerpt(text: string, limit: number): string {
  const marker = "\n[摘录已截断，请到 herdr 查看完整内容]";
  return text.length > limit ? text.slice(0, limit - marker.length) + marker : text;
}

/** herdr 没有对话记录：/history 只给终端画面。 */
export async function readHistory(herdr: HerdrPort, terminal: TerminalSummary): Promise<HistoryPage> {
  const screen = terminal.handle === null ? [] : await herdr.readScreen(terminal.handle, SCREEN_LINES).catch((err: unknown) => {
    logError("history.screen.failed", err);
    return [] as string[];
  });
  return { messages: [], hasOlder: false, screen };
}
