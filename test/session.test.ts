import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BindingScope, CardAction, CardBuilders, FeishuCard, FeishuPort, IncomingText, PersistedState, SessionController, Target, TerminalSummary } from "../server/contracts.js";
import { emptyState } from "../server/contracts.js";
import { createFileStore } from "../server/store.js";
import { createSession } from "../server/session.js";
import { registerNotifications } from "../server/notifications.js";
import { fakeShell, type FakeShell } from "./fake-shell.js";
import { REJECT_AGENT_RUNNING, REJECT_NO_AGENT, REJECT_PROMPT_CHANGED } from "../server/contracts.js";
import { HANDLE, PANE, REF, T0, WORKTREE, terminal, workspace, FakeHerdr } from "./fake-herdr.js";

const OWNER = "ou_owner";
const CHAT = "chat_p2p";
const OTHER_PANE = "term_2";
const OTHER = terminal({ paneKey: OTHER_PANE, handle: OTHER_PANE });
const REF2 = { worktreeId: WORKTREE, paneKey: OTHER_PANE, handle: OTHER_PANE };

/** 绑定目标是不是终端时取 paneKey。 */
function scopePane(scope: BindingScope | null): string | null {
  return scope?.target.kind === "terminal" ? scope.target.paneKey : null;
}
function targetPaneKey(state: PersistedState): string | null {
  const t = state.binding?.target;
  return t?.kind === "terminal" ? t.paneKey : null;
}
function targetHandle(state: PersistedState): string | null {
  const t = state.binding?.target;
  return t?.kind === "terminal" ? t.handle : null;
}
function targetOf(state: PersistedState): Target | null {
  return state.binding?.target ?? null;
}

class FakeFeishu implements FeishuPort {
  texts: Array<{ chatId: string; text: string }> = [];
  cards: Array<{ chatId: string; card: FeishuCard }> = [];
  updates: Array<{ messageId: string; card: FeishuCard }> = [];
  failUpdate = false;
  seq = 0;

  async sendText(chatId: string, text: string): Promise<void> {
    this.texts.push({ chatId, text });
  }
  async sendCard(chatId: string, card: FeishuCard): Promise<string> {
    const id = `m-${++this.seq}`;
    this.cards.push({ chatId, card });
    return id;
  }
  async updateCard(messageId: string, card: FeishuCard): Promise<void> {
    if (this.failUpdate) throw new Error("update failed");
    this.updates.push({ messageId, card });
  }
}

/** 只做透传的卡片构造器：用例直接读卡片的输入。 */
const fakeCards: CardBuilders = {
  overview: (input) => ({ kind: "overview", ...input }),
  reply: (input) => ({ kind: "reply", ...input }),
  help: (input) => ({ kind: "help", ...input }),
  history: (input) => ({ kind: "history", ...input }),
  herdrSessionPicker: (input) => ({ kind: "herdrSessionPicker", ...input }),
  workspacePicker: (input) => ({ kind: "workspacePicker", ...input }),
  sessionPicker: (input) => ({ kind: "sessionPicker", ...input }),
  shellResult: (input) => ({ kind: "shellResult", ...input }),
  shellConfirm: (input) => ({ kind: "shellConfirm", ...input }),
  current: (input) => ({ kind: "current", paneKey: input.terminal.paneKey, ...input }),
  attention: (input) => ({ kind: "attention", ...input }),
  agentPicker: (input) => ({ kind: "agentPicker", ...input }),
  terminalEvent: (input) => ({ kind: "terminalEvent", ...input }),
};

function text(over: Partial<IncomingText> = {}): IncomingText {
  return { messageId: `msg-${Math.random().toString(36).slice(2)}`, chatId: CHAT, text: "hello", ...over };
}

interface Fixture {
  session: SessionController;
  herdr: FakeHerdr;
  feishu: FakeFeishu;
  shell: FakeShell;
  storePath: string;
  sessions: SessionController[];
  /** 每个_session 的通知订阅，收尾时取消。 */
  stops: Array<() => void>;
  reopen(): Promise<SessionController>;
}

const fixtures: Fixture[] = [];

async function setup(
  agents: TerminalSummary[] = [terminal({ paneKey: PANE })],
  state?: PersistedState,
  /** 在建 session 之前改替身：例如给启动核对准备好脚本。 */
  configure?: (herdr: FakeHerdr) => void,
): Promise<Fixture> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-session-"));
  const storePath = path.join(dir, "state.json");
  if (state) await createFileStore(storePath).save(state);
  const herdr = new FakeHerdr();
  herdr.workspaces = [workspace(agents)];
  configure?.(herdr);
  const feishu = new FakeFeishu();
  const shell = fakeShell();
  const make = async (): Promise<SessionController> => {
    const session = await createSession({
      ownerOpenId: OWNER, store: createFileStore(storePath), herdr, feishu, cards: fakeCards, shell, defaultCwd: "/tmp", shellPollMs: 5,
    });
    // 真实装配里由通知模块把 herdr 的变化和轮询交给 session；飞书连上之后才调用 startup()。
    fx.stops.push(registerNotifications(herdr, { session: () => session, feishu, cards: fakeCards }));
    await session.startup();
    fx.sessions.push(session);
    return session;
  };
  const fx: Fixture = { session: null as unknown as SessionController, herdr, feishu, shell, storePath, sessions: [], stops: [], reopen: make };
  fixtures.push(fx);
  fx.session = await make();
  return fx;
}

afterEach(async () => {
  for (const fx of fixtures.splice(0)) {
    for (const stop of fx.stops) stop();
    await Promise.all(fx.sessions.map((s) => s.close().catch(() => undefined)));
  }
  vi.restoreAllMocks();
});

const load = (fx: Fixture): Promise<PersistedState> => createFileStore(fx.storePath).load();
const sentTexts = (fx: Fixture): string[] => fx.feishu.texts.map((t) => t.text);
const cardsOf = (fx: Fixture, kind: string): FeishuCard[] => fx.feishu.cards.map((c) => c.card).filter((c) => c.kind === kind);
/** 最后发出去的那张卡，按用例关心的字段读。卡片构造器是透传的，字段就是构造器的输入。 */
function lastCard<T extends object>(fx: Fixture): T {
  return fx.feishu.cards.at(-1)!.card as T;
}
function lastUpdate<T extends object>(fx: Fixture): T {
  return fx.feishu.updates.at(-1)!.card as T;
}
interface AttentionCard { kind: "attention"; expired: boolean; screen: string[]; terminal: TerminalSummary }

async function openPicker(fx: Fixture): Promise<{ messageId: string; revision: number }> {
  await fx.session.handleText(text({ messageId: "m-picker", text: "hi" }));
  const b = (await load(fx)).binding;
  if (!b?.pickerMessageId) throw new Error("no picker sent");
  return { messageId: b.pickerMessageId, revision: b.pickerRevision };
}

/** 两层选择：展开 workspace，再点那个终端。 */
async function selectTerminal(fx: Fixture, paneKey = PANE): Promise<void> {
  const picker = await openPicker(fx);
  const expanded = await fx.session.handleCardAction({
    messageId: picker.messageId, chatId: CHAT, action: { action: "select_workspace", workspaceId: WORKTREE, pickerRevision: picker.revision },
  });
  expect(expanded.toast.type).toBe("loading");
  await vi.waitFor(() => expect(fx.feishu.updates.at(-1)?.card.kind).toBe("sessionPicker"));
  const selected = await fx.session.handleCardAction({
    messageId: picker.messageId, chatId: CHAT, action: { action: "select_terminal", worktreeId: WORKTREE, paneKey, pickerRevision: picker.revision },
  });
  expect(selected.toast.type).toBe("loading");
  await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(paneKey));
  // 选择卡就地改成“当前终端”。
  await vi.waitFor(() => expect(fx.feishu.updates.at(-1)?.card.kind).toBe("current"));
}

/** 已经绑定到 PANE 的夹具。 */
async function bound(over: Partial<TerminalSummary> = {}): Promise<Fixture> {
  const fx = await setup([terminal({ paneKey: PANE, ...over })]);
  await selectTerminal(fx);
  return fx;
}

/** 打开选择卡并展开 workspace，停在第二层（带“新开终端”“启动 agent”的那张）。 */
async function expandedPicker(fx: Fixture): Promise<{ messageId: string; revision: number }> {
  const picker = await openPicker(fx);
  await fx.session.handleCardAction({ messageId: picker.messageId, chatId: CHAT, action: { action: "select_workspace", workspaceId: WORKTREE, pickerRevision: picker.revision } });
  await vi.waitFor(() => expect(lastUpdate<{ kind: string }>(fx).kind).toBe("sessionPicker"));
  return picker;
}
const onPicker = (fx: Fixture, picker: { messageId: string; revision: number }, action: CardAction) =>
  fx.session.handleCardAction({ messageId: picker.messageId, chatId: CHAT, action });

/** 「启动 agent」→ agent CLI 列表；返回这张卡。 */
async function agentListed(fx: Fixture): Promise<{ messageId: string; revision: number }> {
  const picker = await expandedPicker(fx);
  await onPicker(fx, picker, { action: "launch_agent", worktreeId: WORKTREE, pickerRevision: picker.revision });
  await vi.waitFor(() => expect(lastUpdate<{ kind: string; agents: unknown[] }>(fx)).toMatchObject({ kind: "agentPicker" }));
  return picker;
}

/** 上次进程留下的状态：绑定到 PANE，可能还带着队列。 */
function persisted(queue: string[] = []): PersistedState {
  const state = emptyState();
  state.binding = {
    chatId: CHAT, openId: OWNER, target: { kind: "terminal", ...REF }, bindingRevision: 1, pickerMessageId: "m-old", pickerRevision: 3,
  };
  if (queue.length > 0) state.queue[PANE] = queue.map((q, i) => ({ id: `q-${i}`, text: q, at: 1 }));
  return state;
}

describe("session: 选择终端并发消息 (A2)", () => {
  it("未绑定的首条文本只弹选择卡，不转发", async () => {
    const fx = await setup();
    await fx.session.handleText(text({ messageId: "m1", text: "继续检查背压" }));
    expect(fx.feishu.cards).toHaveLength(1);
    expect(fx.feishu.cards[0]!.card.kind).toBe("herdrSessionPicker");
    expect(fx.herdr.sends).toHaveLength(0);
    expect(fx.session.currentScope()).toBeNull();
    const b = (await load(fx)).binding;
    expect(b?.pickerRevision).toBe(1);
    expect(b?.target).toBeNull();
  });

  it("A2: 选 workspace → 选终端 → 文本发给这个终端，发送前核对过它", async () => {
    const fx = await setup();
    await selectTerminal(fx);
    const st = await load(fx);
    expect(st.binding?.target).toEqual({ kind: "terminal", ...REF });
    expect(fx.herdr.listCalls).toEqual([WORKTREE]);

    await fx.session.handleText(text({ messageId: "m2", text: "继续检查 KCP 背压处理" }));
    expect(fx.herdr.sends).toEqual([{ ref: REF, text: "继续检查 KCP 背压处理", as: "agent" }]);
    expect(fx.feishu.texts.at(-1)?.text).toBe("herdr 已受理（非任务完成），进展将在回复卡显示。");
    // 选终端时核对一次，转发前再核对一次。
    expect(fx.herdr.freshCalls).toEqual([REF, REF]);
  });

  it("普通 shell 终端也能选，消息原样发进去", async () => {
    const shellPane = "term_3";
    const shell = terminal({ paneKey: shellPane, handle: "term_3", title: "zsh", agent: null, state: null, stateStartedAt: null });
    const fx = await setup();
    fx.herdr.terminals.set(WORKTREE, [terminal({ paneKey: PANE }), shell]);
    await selectTerminal(fx, shellPane);
    expect(fx.session.currentScope()?.target).toEqual({ kind: "terminal", worktreeId: WORKTREE, paneKey: shellPane, handle: "term_3" });
    expect(fx.session.currentScope()?.chatId).toBe(CHAT);
    await fx.session.handleText(text({ messageId: "m-sh", text: "ls -la" }));
    expect(fx.herdr.sends).toEqual([{ ref: { worktreeId: WORKTREE, paneKey: shellPane, handle: "term_3" }, text: "ls -la", as: "shell" }]);
  });
});

describe("session: 切换绑定", () => {
  it("运行中的终端可以绑定：选择卡原地更新，不往终端发任何东西", async () => {
    const fx = await setup([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 500 })]);
    const picker = await openPicker(fx);
    await selectTerminal(fx);
    expect(fx.feishu.updates.at(-1)?.messageId).toBe(picker.messageId);
    expect(fx.herdr.sends).toHaveLength(0);
    const st = await load(fx);
    expect(st.binding?.bindingRevision).toBe(1);
    expect(fx.session.currentScope()?.chatId).toBe(CHAT);
  });

  it("重复点击当前终端是幂等的", async () => {
    const fx = await bound();
    const st = await load(fx);
    const cur = { messageId: st.binding!.pickerMessageId!, revision: st.binding!.pickerRevision };
    const again = await fx.session.handleCardAction({
      messageId: cur.messageId, chatId: CHAT, action: { action: "select_terminal", worktreeId: WORKTREE, paneKey: PANE, pickerRevision: cur.revision },
    });
    expect(again.toast.content).toContain("已是当前终端");
    expect(scopePane(fx.session.currentScope())).toBe(PANE);
    expect(fx.herdr.sends).toHaveLength(0);
  });

  it("目标终端不存在时不切换，保留原绑定", async () => {
    const fx = await bound();
    await fx.session.handleText(text({ messageId: "c-sessions", text: "/sessions" }));
    const cur = { messageId: "m-" + fx.feishu.seq, revision: (await load(fx)).binding!.pickerRevision };
    const res = await fx.session.handleCardAction({
      messageId: cur.messageId, chatId: CHAT, action: { action: "select_terminal", worktreeId: WORKTREE, paneKey: "term_9", pickerRevision: cur.revision },
    });
    expect(res.toast.type).toBe("loading");
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("未切换：目标终端不存在"));
    expect(scopePane(fx.session.currentScope())).toBe(PANE);
  });


  it("updateCard 失败不回滚已保存的绑定", async () => {
    const fx = await setup();
    fx.feishu.failUpdate = true;
    const picker = await openPicker(fx);
    await fx.session.handleCardAction({ messageId: picker.messageId, chatId: CHAT, action: { action: "select_workspace", workspaceId: WORKTREE, pickerRevision: picker.revision } });
    await vi.waitFor(() => expect(fx.herdr.listCalls).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    await fx.session.handleCardAction({ messageId: picker.messageId, chatId: CHAT, action: { action: "select_terminal", worktreeId: WORKTREE, paneKey: PANE, pickerRevision: picker.revision } });
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(PANE));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("已切换到新终端，但卡片更新失败"));
    expect((await load(fx)).binding?.target).toEqual({ kind: "terminal", ...REF });
  });
});

  it("发送在途时绑定变了：消息仍然发给发出时绑定的那个终端", async () => {
    const fx = await setup([terminal({ paneKey: PANE }), OTHER]);
    await selectTerminal(fx);
    let release!: () => void;
    fx.herdr.sendGate = new Promise<void>((r) => { release = r; });
    const sending = fx.session.handleText(text({ messageId: "m3", text: "snapshot me" }));
    await vi.waitFor(() => expect(fx.herdr.sends).toHaveLength(1));
    await fx.session.handleText(text({ messageId: "m-picker2", text: "/sessions" }));
    const cur = { messageId: "m-" + fx.feishu.seq, revision: (await load(fx)).binding!.pickerRevision };
    await fx.session.handleCardAction({
      messageId: cur.messageId, chatId: CHAT, action: { action: "select_terminal", worktreeId: WORKTREE, paneKey: OTHER_PANE, pickerRevision: cur.revision },
    });
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE));
    release();
    await sending;
    expect(fx.herdr.sends).toEqual([{ ref: REF, text: "snapshot me", as: "agent" }]);
  });



describe("session: 发送结果", () => {
  it("重复的 messageId 只发一次；unknown 只记一次，绝不重发", async () => {
    const fx = await bound();
    fx.herdr.sendResults.push({ ok: false, reason: "unknown" });
    const m = text({ messageId: "m-u", text: "risky" });
    await fx.session.handleText(m);
    expect(fx.herdr.sends).toHaveLength(1);
    expect(sentTexts(fx).at(-1)).toBe("发送结果不确定，请到 herdr 核对，未自动重发");
    expect((await load(fx)).deliveries["m-u"]?.state).toBe("unknown");
    await fx.session.handleText(m);
    await fx.session.handleText(m);
    expect(fx.herdr.sends).toHaveLength(1);
  });

  it("未绑定、切换中、命令期间消费过的消息，重投后不会穿透到终端", async () => {
    const fx = await setup();
    await fx.session.handleText(text({ messageId: "m-first", text: "不该发出去" }));
    await fx.session.handleText(text({ messageId: "m-cmd", text: "/status" }));
    await selectTerminal(fx);
    await fx.session.handleText(text({ messageId: "m-first", text: "不该发出去" }));
    await fx.session.handleText(text({ messageId: "m-cmd", text: "/status" }));
    expect(fx.herdr.sends).toHaveLength(0);
  });

  it.each([
    ["not_found", "当前终端不可用"],
    ["rejected", "拒绝"],
    ["not_connected", "未连接"],
  ] as const)("%s 有明确的回复，消息记为 rejected", async (reason, expected) => {
    const fx = await bound();
    fx.herdr.sendResults.push({ ok: false, reason });
    await fx.session.handleText(text({ messageId: `m-${reason}`, text: "x" }));
    expect(sentTexts(fx).at(-1)).toContain(expected);
    expect((await load(fx)).deliveries[`m-${reason}`]?.state).toBe("rejected");
  });

  it("终端其实在等人（prompt_blocked）：herdr 写入前就拒绝了，如实说明，不入队", async () => {
    const fx = await bound();
    fx.herdr.sendResults.push({ ok: false, reason: "prompt_blocked" });
    await fx.session.handleText(text({ messageId: "m-pb", text: "x" }));
    expect(sentTexts(fx).at(-1)).toContain("这条消息没有发出");
    expect((await load(fx)).queue).toEqual({});
  });

  it("按意图发送：agent 退出了发给 agent 的消息、agent 起来了发给 shell 的命令，都不发并说明", async () => {
    const fx = await bound();
    fx.herdr.sendResults.push({ ok: false, reason: "not_found", detail: REJECT_NO_AGENT });
    await fx.session.handleText(text({ messageId: "m-exit", text: "x" }));
    expect(sentTexts(fx).at(-1)).toBe("agent 已退出，这条消息没有发出。");
    expect(fx.session.currentScope()).not.toBeNull();

    const sh = await setup();
    sh.herdr.terminals.set(WORKTREE, [terminal({ paneKey: PANE, agent: null, state: null, stateStartedAt: null })]);
    sh.herdr.workspaces[0]!.agents = [];
    await selectTerminal(sh);
    sh.herdr.sendResults.push({ ok: false, reason: "rejected", detail: REJECT_AGENT_RUNNING });
    await sh.session.handleText(text({ messageId: "m-agent", text: "ls" }));
    expect(sh.herdr.sends).toEqual([{ ref: REF, text: "ls", as: "shell" }]);
    expect(sentTexts(sh).at(-1)).toBe("终端里启动了 agent，这条消息没有发出，请重发。");
  });

  it("发送前发现绑定的终端已经不在：解除绑定、丢掉队列、回选择卡并说明原因", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "排队的一条" }));
    // herdr 重启过：旧的 terminal_id 已经不在。
    fx.herdr.freshScript.push(null);
    await fx.session.handleText(text({ messageId: "m-gone", text: "发不出去" }));
    expect(fx.herdr.sends).toHaveLength(0);
    const notice = sentTexts(fx).find((t) => t.includes("已解除绑定"));
    expect(notice).toBe("绑定的终端已不存在（herdr 可能重启过），已解除绑定，丢掉 1 条排队消息：排队的一条。请重新选择终端。");
    expect(lastCard<{ kind: string }>(fx).kind).toBe("herdrSessionPicker");
    const st = await load(fx);
    expect(st.binding?.target).toBeNull();
    expect(st.queue).toEqual({});
    expect(st.deliveries["m-gone"]?.state).toBe("rejected");
  });
});

  it("/status 和 /sessions：未绑定、已绑定、herdr 未连接时各有回复", async () => {
    const fx = await setup();
    await fx.session.handleText(text({ messageId: "c2", text: "/status" }));
    expect(sentTexts(fx).at(-1)).toContain("未绑定终端");
    await selectTerminal(fx);
    await fx.session.handleText(text({ messageId: "c3", text: "/status" }));
    const card = lastCard<Record<string, unknown>>(fx);
    expect(card).toMatchObject({ kind: "current", paneKey: PANE, workspace: { id: WORKTREE } });
    expect(card).not.toHaveProperty("bindingRevision");

    fx.herdr.ready = false;
    await fx.session.handleText(text({ messageId: "c4", text: "/status" }));
    expect(sentTexts(fx).at(-1)).toContain("herdr 未连接");
    await fx.session.handleText(text({ messageId: "c5", text: "/sessions" }));
    expect(lastCard<{ kind: string; connected: boolean; sessions: unknown[] }>(fx)).toMatchObject({ kind: "herdrSessionPicker", connected: false, sessions: [] });
  });

  it("本地命令不转发，用法不对有提示；终端里 CLI 自己的斜杠命令当普通文字转发", async () => {
    const fx = await bound();
    // 快照不会变（假的端口不模拟轮次），所以选 steer，免得后面的消息都排进队列。
    await fx.session.handleText(text({ messageId: "c-steer", text: "/behavior steer" }));
    for (const command of ["/help extra", "/history extra", "/history more extra", "/help", "/history"]) {
      await fx.session.handleText(text({ text: command }));
    }
    expect(fx.herdr.sends).toHaveLength(0);
    expect(sentTexts(fx).join("\n")).toContain("用法：/history 或 /history more");
    expect(sentTexts(fx).join("\n")).toContain("用法：/help");
    expect(lastCard<{ kind: string }>(fx).kind).toBe("history");
    for (const command of ["/helpful", "/historymore", "/compact", "帮助"]) {
      await fx.session.handleText(text({ text: command }));
    }
    expect(fx.herdr.sends.map((s) => s.text)).toEqual(["/helpful", "/historymore", "/compact", "帮助"]);
  });

describe("session: 多终端管理 (A8)", () => {
  const NEW = { worktreeId: WORKTREE, paneKey: "term_new", handle: "term_new" };
  const LAUNCHED = { worktreeId: WORKTREE, paneKey: "term_launch", handle: "term_launch" };

  it("A8: 「新开终端」调用端口，自动绑定到新终端，选择卡改成「当前终端」；/close 能把它关掉", async () => {
    const fx = await setup();
    const picker = await expandedPicker(fx);
    expect((await onPicker(fx, picker, { action: "new_terminal", worktreeId: WORKTREE, pickerRevision: picker.revision })).toast.type).toBe("loading");
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(NEW.paneKey));
    expect(fx.herdr.created).toEqual([WORKTREE]);
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; paneKey: string }>(fx)).toMatchObject({ kind: "current", paneKey: NEW.paneKey }));
    expect(fx.feishu.updates.at(-1)?.messageId).toBe(picker.messageId);
    const st = await load(fx);
    expect(st.binding?.target).toEqual({ kind: "terminal", ...NEW });
    expect(st.binding?.pickerRevision).toBe(picker.revision + 1);
    expect(fx.herdr.created).toHaveLength(1);
    // 新终端是普通 shell：不忙，可以直接往里发。
    await fx.session.handleText(text({ messageId: "m1", text: "ls" }));
    expect(fx.herdr.sends).toEqual([{ ref: NEW, text: "ls", as: "shell" }]);

    await fx.session.handleText(text({ messageId: "c1", text: "/close" }));
    expect(fx.herdr.closed).toEqual(["term_new"]);
    expect(fx.session.currentScope()).toBeNull();
    expect(sentTexts(fx).at(-1)).toBe("已关闭当前终端，已解除绑定。请重新选择终端。");
    expect(lastCard<{ kind: string }>(fx).kind).toBe("herdrSessionPicker");
  });

  it("A8: 「启动 agent」先列出已安装的 CLI，点一个才启动并自动绑定；agent 还没报到时显示启动中", async () => {
    const fx = await setup();
    const picker = await expandedPicker(fx);
    await onPicker(fx, picker, { action: "launch_agent", worktreeId: WORKTREE, pickerRevision: picker.revision });
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; agents: unknown[] }>(fx)).toMatchObject({ kind: "agentPicker" }));
    expect(lastUpdate<{ agents: unknown[] }>(fx).agents).toEqual([{ id: "claude", name: "Claude" }, { id: "codex", name: "Codex" }]);
    expect(fx.herdr.launched).toHaveLength(0);

    expect((await onPicker(fx, picker, { action: "pick_agent_kind", worktreeId: WORKTREE, agent: "codex", pickerRevision: picker.revision })).toast.type).toBe("loading");
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(LAUNCHED.paneKey));
    expect(fx.herdr.launched).toEqual([{ worktreeId: WORKTREE, agent: "codex" }]);
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; terminal: TerminalSummary }>(fx)).toMatchObject({ kind: "current", terminal: { paneKey: LAUNCHED.paneKey, agent: "codex" } }));
    // agent 行还没进快照：卡片上说它在启动，不说它是普通终端。
    expect(lastUpdate<{ terminal: TerminalSummary }>(fx).terminal.state).toBeNull();
    expect((await load(fx)).binding?.target).toEqual({ kind: "terminal", ...LAUNCHED });
  });

  it("agent 已经报到时，「当前终端」卡显示它的状态；启动失败则不切换", async () => {
    const fx = await setup();
    fx.herdr.launchRowReported = true;
    const picker = await agentListed(fx);
    await onPicker(fx, picker, { action: "pick_agent_kind", worktreeId: WORKTREE, agent: "claude", pickerRevision: picker.revision });
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; terminal: TerminalSummary }>(fx)).toMatchObject({ kind: "current", terminal: { agent: "claude", state: "done" } }));

    const failed = await setup();
    failed.herdr.launchResults.push("throw");
    const p2 = await agentListed(failed);
    await onPicker(failed, p2, { action: "pick_agent_kind", worktreeId: WORKTREE, agent: "claude", pickerRevision: p2.revision });
    await vi.waitFor(() => expect(sentTexts(failed).at(-1)).toContain("没能启动 claude"));
    expect(failed.session.currentScope()).toBeNull();
    expect(lastUpdate<{ kind: string }>(failed).kind).toBe("agentPicker");
  });

  it("A8: /new <名字> 在绑定终端所属项目下新建 workspace；未绑定、名字为空给用法；失败原因原样转告", async () => {
    const unbound = await setup();
    await unbound.session.handleText(text({ text: "/new demo" }));
    expect(sentTexts(unbound).at(-1)).toContain("未绑定终端");
    expect(unbound.herdr.createdWorkspaces).toHaveLength(0);

    const fx = await bound();
    await fx.session.handleText(text({ text: "/new" }));
    expect(sentTexts(fx).at(-1)).toMatch(/^用法：\/new <名字>/);
    await fx.session.handleText(text({ text: "/new   demo  " }));
    expect(fx.herdr.createdWorkspaces).toEqual([{ worktreeId: WORKTREE, name: "demo" }]);
    expect(sentTexts(fx).at(-1)).toBe("已创建 workspace「demo」。发 /sessions 刷新后就能选它。");

    fx.herdr.createWorkspaceResults.push({ ok: false, detail: "Setup decision required: configure this project before creating worktrees" });
    await fx.session.handleText(text({ text: "/new demo2" }));
    expect(sentTexts(fx).at(-1)).toBe("没能创建 workspace（Setup decision required: configure this project before creating worktrees）。");
    fx.herdr.createWorkspaceResults.push({ ok: false, detail: "worktree create failed: not a git repository" });
    await fx.session.handleText(text({ text: "/new demo3" }));
    expect(sentTexts(fx).at(-1)).toContain("not a git repository");
    expect(fx.herdr.sends).toHaveLength(0);
    expect(scopePane(fx.session.currentScope())).toBe(PANE);
  });

  it("A8: /close 关闭当前终端：解除绑定、清掉它的队列并说明丢了哪几条", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "排队的一条" }));
    await fx.session.handleText(text({ messageId: "c1", text: "/close" }));
    expect(fx.herdr.closed).toEqual([HANDLE]);
    expect(fx.session.currentScope()).toBeNull();
    const st = await load(fx);
    expect(st.binding?.target).toBeNull();
    expect(st.queue).toEqual({});
    // 关闭之后适配层立即轮询，agent 行消失的那条通知先到：丢掉的排队消息由它说明。
    expect(sentTexts(fx).slice(-2)).toEqual([
      "终端的 agent 已退出，丢掉 1 条排队消息：排队的一条。",
      "已关闭当前终端，已解除绑定。请重新选择终端。",
    ]);
    expect(lastCard<{ kind: string }>(fx).kind).toBe("herdrSessionPicker");
  });

  it.each([
    ["unknown", "timeout: herdr did not answer", "不确定"],
    ["failed", "pane_close_failed: refused", "没能关闭这个终端"],
  ] as const)("/close 遇到 %s：如实转告，绑定和队列都保留", async (reason, detail, expected) => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "排队的一条" }));
    fx.herdr.closeResults.push({ ok: false, reason, detail });
    await fx.session.handleText(text({ text: "/close" }));
    expect(fx.herdr.closed).toEqual([HANDLE]);
    const last = sentTexts(fx).at(-1)!;
    expect(last).toContain(expected);
    expect(last).toContain(detail);
    expect(scopePane(fx.session.currentScope())).toBe(PANE);
    expect((await load(fx)).queue[PANE]).toHaveLength(1);
  });

  it("/close 遇到 not_found 就解除绑定；带多余参数、未绑定、herdr 未连接时各有提示", async () => {
    const fx = await bound();
    await fx.session.handleText(text({ text: "/close now" }));
    expect(sentTexts(fx).at(-1)).toBe("用法：/close");
    fx.herdr.ready = false;
    await fx.session.handleText(text({ text: "/close" }));
    expect(sentTexts(fx).at(-1)).toBe("herdr 未连接，关不了终端。");
    expect(fx.herdr.closed).toHaveLength(0);

    fx.herdr.ready = true;
    fx.herdr.closeResults.push({ ok: false, reason: "not_found", detail: "terminal_handle_stale" });
    await fx.session.handleText(text({ text: "/close" }));
    expect(sentTexts(fx).at(-1)).toBe("要关闭的终端已经不存在，已解除绑定。请重新选择终端。");
    expect(fx.session.currentScope()).toBeNull();
    await fx.session.handleText(text({ text: "/close" }));
    expect(sentTexts(fx).at(-1)).toBe("当前未绑定终端，没有可关闭的终端。");
  });

  it("A8: 未绑定终端进入 waiting → 发来带切换按钮的卡；点按钮后绑定切换，这张卡改成「当前终端」", async () => {
    const fx = await setup([terminal({ paneKey: PANE }), OTHER]);
    await selectTerminal(fx);
    const before = fx.feishu.cards.length;
    fx.herdr.setRow({ ...OTHER, state: "blocked", stateStartedAt: T0 + 300 });
    await vi.waitFor(() => expect(fx.feishu.cards.length).toBe(before + 1));
    const card = lastCard<{ kind: string; ended: boolean; workspace: { id: string }; terminal: TerminalSummary }>(fx);
    expect(card).toMatchObject({ kind: "terminalEvent", ended: false, workspace: { id: WORKTREE }, terminal: { paneKey: OTHER_PANE, state: "blocked" } });

    const messageId = `m-${fx.feishu.seq}`;
    const click = () => fx.session.handleCardAction({ messageId, chatId: CHAT, action: { action: "switch_terminal", worktreeId: WORKTREE, paneKey: OTHER_PANE } });
    expect((await click()).toast.type).toBe("loading");
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE));
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; paneKey: string }>(fx)).toMatchObject({ kind: "current", paneKey: OTHER_PANE }));
    expect(fx.feishu.updates.at(-1)?.messageId).toBe(messageId);
    expect((await load(fx)).binding?.target).toEqual({ kind: "terminal", ...REF2 });
    // 切到一个正在等人的终端：需要处理卡跟着到，可以直接按键。
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(1));
    expect(fx.herdr.sends).toHaveLength(0);
    expect((await click()).toast.content).toContain("已是当前终端");
  });

  it("轮次已结束的短卡也能切过去；终端已经不在就 toast，绑定不变", async () => {
    const fx = await setup([terminal({ paneKey: PANE }), OTHER]);
    await selectTerminal(fx);
    fx.herdr.setRow({ ...OTHER, state: "working", stateStartedAt: T0 + 200 });
    fx.herdr.setRow({ ...OTHER, state: "done", stateStartedAt: T0 + 300 });
    await vi.waitFor(() => expect(cardsOf(fx, "terminalEvent")).toHaveLength(1));
    expect(lastCard<{ ended: boolean }>(fx).ended).toBe(true);
    const click = () => fx.session.handleCardAction({ messageId: `m-${fx.feishu.seq}`, chatId: CHAT, action: { action: "switch_terminal", worktreeId: WORKTREE, paneKey: OTHER_PANE } });

    // 这张卡放了一会儿，终端已经被关掉了。核对放到后台，回调先返回“正在切换”。
    fx.herdr.freshScript.push(null);
    expect((await click()).toast.type).toBe("loading");
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("目标终端不存在"));
    expect(scopePane(fx.session.currentScope())).toBe(PANE);
    expect(fx.herdr.freshCalls.at(-1)).toEqual({ worktreeId: WORKTREE, paneKey: OTHER_PANE, handle: OTHER_PANE });

    expect((await click()).toast.type).toBe("loading");
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE));
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; paneKey: string }>(fx)).toMatchObject({ kind: "current", paneKey: OTHER_PANE }));
  });

  it("群聊里点被转发的短卡或选择卡：一律拒绝，绑定不变", async () => {
    const fx = await setup([terminal({ paneKey: PANE }), OTHER]);
    await selectTerminal(fx);
    // 短卡被转到群聊：evt.chatId 是群聊，不是绑定的那个聊天。
    const group = await fx.session.handleCardAction({
      messageId: "m-card", chatId: "chat_group", action: { action: "switch_terminal", worktreeId: WORKTREE, paneKey: OTHER_PANE },
    });
    expect(group.toast.content).toContain("无操作权限");
    expect(scopePane(fx.session.currentScope())).toBe(PANE);

    const picker = await openPicker(fx);
    const groupPicker = await fx.session.handleCardAction({
      messageId: picker.messageId, chatId: "chat_group", action: { action: "new_terminal", worktreeId: WORKTREE, pickerRevision: picker.revision },
    });
    expect(groupPicker.toast.content).toContain("无操作权限");
    expect(fx.herdr.created).toHaveLength(0);
    expect((await load(fx)).binding?.chatId).toBe(CHAT);
  });

  it("/close 关 A 的等待期间切到 B：只报告 A 已关闭，不动 B 的绑定", async () => {
    const fx = await setup([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 500 }), OTHER]);
    await selectTerminal(fx);
    await fx.session.handleText(text({ messageId: "q1", text: "A 的排队消息" }));
    let release!: () => void;
    fx.herdr.closeGate = new Promise<void>((r) => { release = r; });
    const closing = fx.session.handleText(text({ messageId: "c-close", text: "/close" }));
    await vi.waitFor(() => expect(fx.herdr.closed).toEqual([HANDLE]));
    // 关闭还没返回，用户切到了 B。
    await fx.session.handleText(text({ messageId: "c-sessions", text: "/sessions" }));
    const cur = { messageId: `m-${fx.feishu.seq}`, revision: (await load(fx)).binding!.pickerRevision };
    await fx.session.handleCardAction({
      messageId: cur.messageId, chatId: CHAT, action: { action: "select_terminal", worktreeId: WORKTREE, paneKey: OTHER_PANE, pickerRevision: cur.revision },
    });
    await vi.waitFor(() => expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE));
    release();
    await closing;
    // B 还是当前绑定，队列（属于 B）没被动。
    expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE);
    expect(targetPaneKey(await load(fx))).toBe(OTHER_PANE);
    expect(sentTexts(fx).at(-1)).toContain("当前已绑定别的终端");
  });


});

describe("session: 队列 (A3)", () => {
  it("A3: 忙时两条都进队列；轮次结束只发第一条；首条结果 unknown 时移出并通知，下一次 done 不再发它", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "第一件" }));
    await fx.session.handleText(text({ messageId: "q2", text: "第二件" }));
    expect(fx.herdr.sends).toHaveLength(0);
    expect(sentTexts(fx).at(-1)).toContain("已排队（第 2 条）");
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["第一件", "第二件"]);

    fx.herdr.sendResults.push({ ok: false, reason: "unknown" });
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600 }));
    await vi.waitFor(() => expect(fx.herdr.sends.map((s) => s.text)).toEqual(["第一件"]));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("「第一件」没有发出（不确定是否送达，请看终端）"));
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["第二件"]);
    // 轮次结束的提醒照样发了。
    expect(sentTexts(fx)).toContain(`title-${PANE} · 已完成`);

    fx.herdr.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 700 }));
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 800 }));
    await vi.waitFor(() => expect(fx.herdr.sends.map((s) => s.text)).toEqual(["第一件", "第二件"]));
  });

  it("A3: 刚发出、快照还是 done 时发第二条也进队列；只看到 done→done 时仍有完成提醒", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    await fx.session.handleText(text({ messageId: "m1", text: "第一条" }));
    expect(fx.herdr.sends.map((s) => s.text)).toEqual(["第一条"]);
    await fx.session.handleText(text({ messageId: "m2", text: "第二条" }));
    expect(fx.herdr.sends).toHaveLength(1);
    expect(sentTexts(fx).at(-1)).toContain("已排队（第 1 条）");

    // 短轮次：两次轮询之间就结束了，快照只看到 done 换了时间。
    fx.herdr.screen = ["短轮次的回答"];
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 200 }));
    await vi.waitFor(() => expect(cardsOf(fx, "reply").at(-1)?.text).toBe("短轮次的回答"));
    expect(sentTexts(fx)).toContain(`title-${PANE} · 已完成`);
    // 提醒之后才出队。
    await vi.waitFor(() => expect(fx.herdr.sends.map((s) => s.text)).toEqual(["第一条", "第二条"]));
  });

  it("排队消息被拒（rejected / not_found）时移出队列并说明；队列满了会拒绝", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    for (let i = 0; i < 20; i++) await fx.session.handleText(text({ messageId: `q${i}`, text: `第 ${i} 条` }));
    await fx.session.handleText(text({ messageId: "q-over", text: "超了" }));
    expect(sentTexts(fx).at(-1)).toContain("队列已满");
    expect((await load(fx)).queue[PANE]).toHaveLength(20);

    fx.herdr.sendResults.push({ ok: false, reason: "rejected" });
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600 }));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("「第 0 条」没有发出（herdr 拒绝了它）"));
    expect((await load(fx)).queue[PANE]).toHaveLength(19);
  });

  it("出队前核对不了终端：消息还没发，留在队首，不当作结果不确定", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "别丢" }));
    fx.herdr.freshScript.push("throw");
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600 }));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("仍保留在队列中"));
    expect(fx.herdr.sends).toHaveLength(0);
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["别丢"]);
  });

  it("出队被拒（not_connected）：留在队首，下一次轮次结束再发", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "留着" }));
    fx.herdr.sendResults.push({ ok: false, reason: "not_connected" });
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600 }));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("仍保留在队列中"));
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["留着"]);
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 700 }));
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 800 }));
    await vi.waitFor(async () => expect((await load(fx)).queue).toEqual({}));
    expect(fx.herdr.sends.map((s) => s.text)).toEqual(["留着", "留着"]);
  });

  it("出队遇到 prompt_blocked：herdr 写入前就拒绝了，放回队首，下一次轮次结束再发", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "等提示处理完" }));
    fx.herdr.sendResults.push({ ok: false, reason: "prompt_blocked" });
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600 }));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("agent 正在等待你处理提示"));
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["等提示处理完"]);
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 700 }));
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 800 }));
    await vi.waitFor(async () => expect((await load(fx)).queue).toEqual({}));
    expect(fx.herdr.sends.map((s) => s.text)).toEqual(["等提示处理完", "等提示处理完"]);
  });

  it("/queue 查看与清空；/behavior 切换处置方式", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "排队的内容" }));
    await fx.session.handleText(text({ messageId: "c1", text: "/queue" }));
    expect(sentTexts(fx).at(-1)).toContain("排队的内容");
    await fx.session.handleText(text({ messageId: "c2", text: "/queue clear" }));
    expect(sentTexts(fx).at(-1)).toBe("已清空 1 条排队消息。");

    await fx.session.handleText(text({ messageId: "c3", text: "/behavior steer" }));
    expect(sentTexts(fx).at(-1)).toContain("插入");
    await fx.session.handleText(text({ messageId: "q2", text: "插进去" }));
    expect(fx.herdr.sends).toEqual([{ ref: REF, text: "插进去", as: "agent" }]);
    expect((await load(fx)).sendBehavior).toBe("steer");
  });

  it("/behavior interrupt：先发 Esc，轮次停下后再发消息；Esc 没送到也照发", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "c1", text: "/behavior interrupt" }));
    fx.herdr.keyResults.push({ ok: false, reason: "unknown" });
    // Esc 生效了：核对的时候这一轮已经停了（第一条给发送前的核对，第二条给 Esc 之后的核对）。
    const stopped = terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600 });
    fx.herdr.freshScript.push(stopped, stopped);
    await fx.session.handleText(text({ messageId: "q2", text: "打断它" }));
    expect(fx.herdr.keys).toEqual([{ ref: REF, key: "esc", expect: { kind: "interrupt" } }]);
    expect(fx.herdr.sends).toEqual([{ ref: REF, text: "打断它", as: "agent" }]);
    expect(sentTexts(fx).at(-1)).toBe("herdr 已受理（非任务完成），进展将在回复卡显示。");
  });

  it("/behavior interrupt：等了 3 个周期轮次还在跑 → 不发，排进队列并说明；轮次结束后再发", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "c1", text: "/behavior interrupt" }));
    const sending = fx.session.handleText(text({ messageId: "q2", text: "打断它" }));
    // 每个周期核对一次，三次都还在 working；中间两次要等下一个轮询周期。
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 5));
      fx.herdr.emit();
    }
    await sending;
    expect(fx.herdr.keys).toEqual([{ ref: REF, key: "esc", expect: { kind: "interrupt" } }]);
    expect(fx.herdr.sends).toHaveLength(0);
    expect(sentTexts(fx).at(-1)).toBe("打断没有生效，已排队，本轮结束后发送。");
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["打断它"]);
    expect((await load(fx)).deliveries["q2"]?.state).toBe("accepted");

    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600 }));
    await vi.waitFor(() => expect(fx.herdr.sends.map((s) => s.text)).toEqual(["打断它"]));
  });


  it("出队时核对不出结果：留在队首，之后每个空闲轮询周期自己再试", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "会重试的" }));
    fx.herdr.freshScript.push("throw");
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600 }));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("仍保留在队列中"));
    expect(fx.herdr.sends).toHaveLength(0);
    // 终端一直空闲：下一个成功的轮询周期自己推进，这次核对成功，消息发出去。
    fx.herdr.emit();
    await vi.waitFor(() => expect(fx.herdr.sends.map((s) => s.text)).toEqual(["会重试的"]));
    expect((await load(fx)).queue).toEqual({});
  });

  it("出队时绑定终端只剩 shell（agent 已退出）：不发，留在队首", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "留给 agent 的" }));
    const shell = terminal({ paneKey: PANE, agent: null, state: null, stateStartedAt: null, title: "zsh" });
    fx.herdr.freshScript.push(shell);
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600 }));
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("已经没有 agent"));
    expect(fx.herdr.sends).toHaveLength(0);
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["留给 agent 的"]);
  });

  it("核对期间队列被清空：不再发送", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "别发" }));
    let release!: () => void;
    fx.herdr.freshGate = new Promise<void>((r) => { release = r; });
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600 }));
    await vi.waitFor(() => expect(fx.herdr.freshCalls.length).toBeGreaterThan(0));
    await fx.session.handleText(text({ messageId: "c-clear", text: "/queue clear" }));
    release();
    await new Promise((r) => setTimeout(r, 30));
    expect(fx.herdr.sends).toHaveLength(0);
    expect((await load(fx)).queue).toEqual({});
  });

  it("空闲终端上两条消息几乎同时到达：第二条进队列，第一轮结束后才发", async () => {
    const fx = await bound();
    let release!: () => void;
    fx.herdr.sendGate = new Promise<void>((r) => { release = r; });
    const first = fx.session.handleText(text({ messageId: "m1", text: "第一条" }));
    await vi.waitFor(() => expect(fx.herdr.sends).toHaveLength(1));
    await fx.session.handleText(text({ messageId: "m2", text: "第二条" }));
    expect(fx.herdr.sends.map((s) => s.text)).toEqual(["第一条"]);
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["第二条"]);
    release();
    await first;
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 700 }));
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 800 }));
    await vi.waitFor(() => expect(fx.herdr.sends.map((s) => s.text)).toEqual(["第一条", "第二条"]));
  });

  it("出队进行中时新消息进队列，不会和出队同时发出", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "排队的" }));
    let release!: () => void;
    fx.herdr.sendGate = new Promise<void>((r) => { release = r; });
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600 }));
    await vi.waitFor(() => expect(fx.herdr.sends.map((s) => s.text)).toEqual(["排队的"]));
    await fx.session.handleText(text({ messageId: "m2", text: "新消息" }));
    expect(fx.herdr.sends.map((s) => s.text)).toEqual(["排队的"]);
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["新消息"]);
    release();
  });

  it("出队前先把队首移出队列记为在途并落盘：发送途中退出也不会重启后重发", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "在途的一条" }));
    let release!: () => void;
    fx.herdr.sendGate = new Promise<void>((r) => { release = r; });
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 600 }));
    await vi.waitFor(async () => expect((await load(fx)).inFlight[PANE]?.text).toBe("在途的一条"));
    // 发送还没返回：队列里已经没有它了。
    expect((await load(fx)).queue[PANE] ?? []).toEqual([]);
    release();
    await vi.waitFor(async () => expect((await load(fx)).inFlight).toEqual({}));
    expect(fx.herdr.sends.map((s) => s.text)).toEqual(["在途的一条"]);
  });
});

describe("session: 需要处理卡 (A5)", () => {
  const waiting = (stateStartedAt: number) => terminal({
    paneKey: PANE, state: "blocked", stateStartedAt, tool: { name: "AskUserQuestion", input: null },
  });
  const keyAction = (key: "2" | "enter" | "down", stateStartedAt: number) => ({
    messageId: "attention-card", chatId: CHAT as string, action: { action: "send_key" as const, paneKey: PANE, stateStartedAt, key },
  });

  it("A5: 注入 waiting → 收到带按键的卡；点 2 且核对一致 → 端口收到 sendKey('2')", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    fx.herdr.screen = ["❯ 1. red", "  2. green", "Enter to select"];
    fx.herdr.setRow(waiting(T0 + 200));
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(1));
    const card = cardsOf(fx, "attention")[0] as unknown as AttentionCard;
    expect(card).toMatchObject({ expired: false, screen: ["❯ 1. red", "  2. green", "Enter to select"] });
    expect(card.terminal).toMatchObject({ paneKey: PANE, state: "blocked", stateStartedAt: T0 + 200 });

    const res = await fx.session.handleCardAction(keyAction("2", T0 + 200));
    expect(res.toast).toEqual({ type: "success", content: "已发送" });
    expect(fx.herdr.keys).toEqual([{ ref: REF, key: "2", expect: { kind: "prompt", stateStartedAt: T0 + 200 } }]);
  });

  it("A5: 核对时 stateStartedAt 已经变了 → 不发键，回 toast", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    fx.herdr.setRow(waiting(T0 + 200));
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(1))
    fx.herdr.freshScript.push(waiting(T0 + 300));
    const res = await fx.session.handleCardAction(keyAction("enter", T0 + 200));
    expect(res.toast.content).toBe("提示已变化，请看最新的卡");
    expect(fx.herdr.keys).toHaveLength(0);
    // 终端不在了、或者已经不在等人，同样不发。
    fx.herdr.freshScript.push(null);
    expect((await fx.session.handleCardAction(keyAction("enter", T0 + 200))).toast.content).toContain("提示已变化");
    fx.herdr.freshScript.push(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 300 }));
    expect((await fx.session.handleCardAction(keyAction("enter", T0 + 200))).toast.content).toContain("提示已变化");
    expect(fx.herdr.keys).toHaveLength(0);
  });

  it("别的终端的卡、过期的键名：不发", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    const res = await fx.session.handleCardAction({
      messageId: "attention-card", chatId: CHAT, action: { action: "send_key", paneKey: OTHER_PANE, stateStartedAt: T0 + 200, key: "enter" },
    });
    expect(res.toast.content).toContain("不是当前绑定");
    expect(fx.herdr.keys).toHaveLength(0);
    expect(fx.herdr.freshCalls).toHaveLength(1);
  });

  it("提示一变，旧的需要处理卡被置为过期", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    fx.herdr.setRow(waiting(T0 + 200));
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(1))
    fx.herdr.setRow(waiting(T0 + 300));
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(2))
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; expired: boolean }>(fx)).toMatchObject({ kind: "attention", expired: true }));
    expect(fx.feishu.updates.at(-1)?.messageId).toBe("m-" + (fx.feishu.seq - 1));
  });

  it("A5: waiting → working 是同一轮次的继续，不开新的回复卡", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 200 }));
    await vi.waitFor(() => expect(cardsOf(fx, "reply")).toHaveLength(1))
    fx.herdr.setRow(waiting(T0 + 300));
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(1))
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 400 }));
    await vi.waitFor(() => expect(fx.session.liveReplies.isBusy(fx.session.currentScope())).toBe(true));
    for (let i = 0; i < 3; i++) {
      fx.herdr.emit();
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(cardsOf(fx, "reply")).toHaveLength(1);
  });

  it("终端在等人时不忙：消息直接发，被 CLI 拒绝也不入队", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    fx.herdr.setRow(waiting(T0 + 200));
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(1))
    expect(fx.session.liveReplies.isBusy(fx.session.currentScope())).toBe(false);
    fx.herdr.sendResults.push({ ok: false, reason: "prompt_blocked" });
    await fx.session.handleText(text({ messageId: "m-w", text: "回答" }));
    expect(fx.herdr.sends).toHaveLength(1);
    expect((await load(fx)).queue).toEqual({});
  });

  it("按下一个键之后重读画面，把卡片更新成新的 seq 和新画面", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    fx.herdr.screen = ["❯ 1. red", "  2. green"];
    fx.herdr.setRow(waiting(T0 + 200));
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(1));
    const before = cardsOf(fx, "attention").length;

    fx.herdr.screen = ["❯ 2. green", "moved down"];
    const res = await fx.session.handleCardAction(keyAction("down", T0 + 200));
    expect(res.toast.type).toBe("success");
    const updated = fx.feishu.updates.filter((u) => (u.card as { kind: string }).kind === "attention").at(-1)!.card as unknown as { screen: string[]; seq: number };
    expect(updated.screen).toEqual(["❯ 2. green", "moved down"]);
    expect(updated.seq).toBeGreaterThan(0);
    // 没有多开一张需要处理卡。
    expect(cardsOf(fx, "attention")).toHaveLength(before);
  });

  it("连着按两个键、第二个还在串行链里时切走：第二个键不会发到原终端", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    fx.herdr.setRow(waiting(T0 + 200));
    await vi.waitFor(() => expect(cardsOf(fx, "attention")).toHaveLength(1));
    expect((await fx.session.handleCardAction(keyAction("2", T0 + 200))).toast.type).toBe("success");
    expect(fx.herdr.keys.map((k) => k.key)).toEqual(["2"]);

    // 第二个键排进串行链，核对被按住。
    let release!: () => void;
    fx.herdr.freshGate = new Promise<void>((r) => { release = r; });
    const second = fx.session.handleCardAction(keyAction("2", T0 + 200));
    await vi.waitFor(() => expect(fx.herdr.freshCalls.length).toBeGreaterThan(1));
    // 核对期间关掉这个终端：绑定没了。
    await fx.session.handleText(text({ messageId: "c-close2", text: "/close" }));
    expect(fx.session.currentScope()).toBeNull();
    release();
    expect((await second).toast.content).toContain("不是当前绑定");
    expect(fx.herdr.keys.map((k) => k.key)).toEqual(["2"]);
  });
});

describe("session: /history、/overview、/shell (A6)", () => {
  it("A6: /history 给终端画面（herdr 没有对话记录）；/history more 说明没有更早的内容", async () => {
    const fx = await bound({ state: "done", stateStartedAt: T0 + 100 });
    fx.herdr.screen = ["❯ done", "❯ input line"];
    type HistoryCard = { kind: string; messages: unknown[]; hasOlder: boolean; screen: string[] | null; workspace: { id: string } };
    await fx.session.handleText(text({ messageId: "h1", text: "/history" }));
    expect(lastCard<HistoryCard>(fx)).toMatchObject({ kind: "history", messages: [], hasOlder: false, screen: ["❯ done", "❯ input line"], workspace: { id: WORKTREE } });
    await fx.session.handleText(text({ messageId: "h2", text: "/history more" }));
    expect(sentTexts(fx).at(-1)).toContain("没有更早的内容");
    expect(fx.herdr.sends).toHaveLength(0);
  });

  it("历史卡片上的按钮：翻页说明没有更早的内容，“最新”重新读画面，都有回应", async () => {
    const fx = await bound();
    fx.herdr.screen = ["画面"];
    await fx.session.handleText(text({ text: "/history" }));
    const messageId = `m-${fx.feishu.seq}`;
    const more = await fx.session.handleCardAction({ messageId, chatId: CHAT, action: { action: "history_page", latest: false } });
    expect(more.toast.type).toBe("loading");
    await vi.waitFor(() => expect(sentTexts(fx).at(-1)).toContain("没有更早的内容"));
    const before = cardsOf(fx, "history").length;
    await fx.session.handleCardAction({ messageId, chatId: CHAT, action: { action: "history_page", latest: true } });
    await vi.waitFor(() => expect(cardsOf(fx, "history")).toHaveLength(before + 1));
  });

  it("A6: /overview 产出状态卡，不动绑定；状态读不到时也有回复", async () => {
    const fx = await bound();
    const before = (await load(fx)).binding;
    await fx.session.handleText(text({ messageId: "ov1", text: "/overview" }));
    const card = lastCard<Record<string, unknown>>(fx);
    expect(card).toMatchObject({
      kind: "overview", currentPaneKey: PANE, boundWorktreeId: WORKTREE, boundChatId: CHAT,
      status: { herdr: { version: "0.5.0", status: "running" }, pollOk: true },
    });
    expect((await load(fx)).binding).toEqual(before);
    expect(fx.herdr.sends).toHaveLength(0);

    fx.herdr.statusBehavior = async () => { throw new Error("status boom"); };
    await fx.session.handleText(text({ messageId: "ov2", text: "/overview" }));
    expect(sentTexts(fx).at(-1)).toContain("状态读取失败");
  });

  it("A6: /shell pwd 的工作目录是绑定 workspace 的目录；未绑定时用默认目录", async () => {
    const fx = await bound();
    await fx.session.handleText(text({ messageId: "s1", text: "/shell pwd" }));
    expect(fx.shell.started[0]).toMatchObject({ command: "pwd", cwd: "/tmp/proj", chatId: CHAT });
    const unbound = await setup();
    await unbound.session.handleText(text({ messageId: "s2", text: "/shell pwd" }));
    expect(unbound.shell.started[0]?.cwd).toBe("/tmp");
  });

  it("危险命令先确认：取消不执行，确认后执行；命令里的引号和管道保持原样", async () => {
    const fx = await bound();
    await fx.session.handleText(text({ messageId: "s3", text: "/shell   git log --oneline | head -3  " }));
    expect(fx.shell.started[0]?.command).toBe("git log --oneline | head -3");

    await fx.session.handleText(text({ messageId: "s4", text: "/shell rm -rf build" }));
    expect(fx.shell.started).toHaveLength(1);
    const id = (await load(fx)).shellPending!.id;
    const cancel = await fx.session.handleCardAction({ messageId: "c", chatId: CHAT, action: { action: "shell_cancel", id } });
    expect(cancel.toast.type).toBe("success");
    expect(fx.shell.started).toHaveLength(1);

    await fx.session.handleText(text({ messageId: "s5", text: "/shell rm -rf build" }));
    const second = (await load(fx)).shellPending!.id;
    const ok = await fx.session.handleCardAction({ messageId: "c", chatId: CHAT, action: { action: "shell_confirm", id: second } });
    expect(ok.toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.shell.started).toHaveLength(2));
    expect((await load(fx)).shellPending).toBeNull();
  });

  it("shell 任务结束时结果是一张卡片；结束后重启不重复报告；/shell 列出任务，/shell log 看输出", async () => {
    const fx = await bound();
    fx.shell.exit = { code: 2, output: "boom" };
    await fx.session.handleText(text({ messageId: "s6", text: "/shell ls" }));
    await vi.waitFor(() => expect(cardsOf(fx, "shellResult")).toHaveLength(1));
    expect(cardsOf(fx, "shellResult")[0]).toMatchObject({ job: { exitCode: 2 }, output: "boom" });
    // 先推结果再落盘：等记录本身落盘，再模拟重启。
    await vi.waitFor(async () => expect((await load(fx)).shellJobs.at(-1)?.notified).toBe(true));
    await fx.session.close();
    const before = fx.feishu.cards.length;
    const reopened = await fx.reopen();
    await new Promise((r) => setTimeout(r, 30));
    expect(fx.feishu.cards.length).toBe(before);
    await reopened.handleText(text({ messageId: "s7", text: "/shell" }));
    expect(sentTexts(fx).at(-1)).toContain("ls");
    const id = fx.shell.started[0]!.id;
    await reopened.handleText(text({ messageId: "s8", text: `/shell log ${id}` }));
    expect(cardsOf(fx, "shellResult").at(-1)).toMatchObject({ output: "boom" });
  });
});

describe("session: 启动、持久化与收尾", () => {
  it("重启后恢复绑定并继续转发", async () => {
    const fx = await setup([terminal({ paneKey: PANE })], persisted());
    expect(scopePane(fx.session.currentScope())).toBe(PANE);
    await fx.session.handleText(text({ messageId: "m-after", text: "after restart" }));
    expect(fx.herdr.sends).toEqual([{ ref: REF, text: "after restart", as: "agent" }]);
  });

  it("启动时上次绑定的终端已经不在：解除绑定、丢掉队列、回选择卡并说明原因", async () => {
    const fx = await setup([], persisted(["第一件排队消息比较长", "第二件"]));
    const notice = sentTexts(fx).find((t) => t.includes("已解除绑定"));
    expect(notice).toContain("上次绑定的终端已不在");
    expect(notice).toContain("丢掉 2 条排队消息：第一件排队消息比较长｜第二件");
    const st = await load(fx);
    expect(st.binding?.target).toBeNull();
    expect(st.queue).toEqual({});
    expect(fx.feishu.cards.at(-1)?.card.kind).toBe("herdrSessionPicker");
    expect(fx.herdr.sends).toHaveLength(0);
  });

  it("启动时队列非空而绑定终端不忙：推进一次", async () => {
    const fx = await setup([terminal({ paneKey: PANE })], persisted(["上次没发出去的"]));
    await vi.waitFor(() => expect(fx.herdr.sends.map((s) => s.text)).toEqual(["上次没发出去的"]));
    // 出队是发送成功之后才落盘的。
    await vi.waitFor(async () => expect((await load(fx)).queue).toEqual({}));
  });

  it("herdr 还没有快照时启动核对先不做，有了之后再做一次", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "herdr-session-"));
    const storePath = path.join(dir, "state.json");
    await createFileStore(storePath).save(persisted());
    const herdr = new FakeHerdr();
    herdr.ready = false;
    const feishu = new FakeFeishu();
    const session = await createSession({
      ownerOpenId: OWNER, store: createFileStore(storePath), herdr, feishu, cards: fakeCards, shell: fakeShell(), defaultCwd: "/tmp",
    });
    const fx: Fixture = { session, herdr, feishu, shell: fakeShell(), storePath, sessions: [session], stops: [], reopen: async () => session };
    fixtures.push(fx);
    // 真实装配里由通知模块在每个轮询周期重试 startup()。
    fx.stops.push(registerNotifications(herdr, { session: () => session, feishu, cards: fakeCards }));
    await session.startup();
    expect(feishu.texts).toEqual([]);
    herdr.ready = true;
    herdr.emit();
    await vi.waitFor(() => expect(feishu.texts.at(-1)?.text).toContain("已解除绑定"));
    herdr.emit();
    await new Promise((r) => setTimeout(r, 10));
    expect(feishu.texts.filter((t) => t.text.includes("已解除绑定"))).toHaveLength(1);
  });

  it("agent 行消失：回复卡封口，队列清空并告诉用户丢了哪几条", async () => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500 });
    await fx.session.handleText(text({ messageId: "q1", text: "第一件" }));
    await fx.session.handleText(text({ messageId: "q2", text: "第二件" }));
    fx.herdr.setRow(null);
    await vi.waitFor(() => expect(lastUpdate<{ kind: string; phase: string; reason?: string }>(fx)).toMatchObject({ kind: "reply", phase: "已结束", reason: "agent 已退出" }));
    expect(sentTexts(fx).at(-1)).toBe("终端的 agent 已退出，丢掉 2 条排队消息：第一件｜第二件。");
    expect((await load(fx)).queue).toEqual({});
    expect(fx.herdr.sends).toHaveLength(0);
  });

  it("markNotified 幂等；close 之后不再接收新事务", async () => {
    const fx = await bound();
    expect(await fx.session.markNotified(`${PANE}:done:1`)).toBe(true);
    expect(await fx.session.markNotified(`${PANE}:done:1`)).toBe(false);
    expect((await load(fx)).notified.map((n) => n.key)).toContain(`${PANE}:done:1`);
    await fx.session.close();
    await fx.session.handleText(text({ messageId: "m-late", text: "late" }));
    expect(fx.herdr.sends).toHaveLength(0);
    expect(await fx.session.markNotified("x")).toBe(false);
  });

  it("重启时发现在途记录：不重发，只告诉用户去看终端", async () => {
    const state = persisted([]);
    state.inFlight[PANE] = { id: "q-x", text: "上次可能已经发出去的一条", at: 1 };
    const fx = await setup([terminal({ paneKey: PANE })], state);
    expect(fx.herdr.sends).toHaveLength(0);
    expect(sentTexts(fx).join("\n")).toContain("可能已经发出");
    expect((await load(fx)).inFlight).toEqual({});
  });

  it("worktree 已被删除：发送前核对判终端不存在，解除绑定并回选择卡", async () => {
    const fx = await bound();
    fx.herdr.workspaces = [];
    fx.herdr.terminals.delete(WORKTREE);
    await fx.session.handleText(text({ messageId: "m-gone", text: "发不出去" }));
    expect(fx.herdr.sends).toHaveLength(0);
    expect(sentTexts(fx).some((t) => t.includes("已解除绑定"))).toBe(true);
    expect((await load(fx)).binding?.target).toBeNull();
    expect(lastCard<{ kind: string }>(fx).kind).toBe("herdrSessionPicker");
  });

  it("send 返回前快照就到了 done 和新正文：sentAt 发送前已登记，收尾只提醒一次且正文正确", async () => {
    const fx = await bound();
    let release!: () => void;
    fx.herdr.sendGate = new Promise<void>((r) => { release = r; });
    const sending = fx.session.handleText(text({ messageId: "m1", text: "短轮次" }));
    await vi.waitFor(() => expect(fx.herdr.sends).toHaveLength(1));
    // 发送还没返回，快照已经到 done 并带上新正文（“短轮次”）。
    fx.herdr.screen = ["短轮次的回答"];
    fx.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 900 }));
    release();
    await sending;
    await vi.waitFor(() => expect(cardsOf(fx, "reply").at(-1)?.text).toBe("短轮次的回答"));
    expect(sentTexts(fx).filter((t) => t.includes("已完成"))).toHaveLength(1);
    // 之后不会对同一轮再提醒一次。
    fx.herdr.emit();
    await new Promise((r) => setTimeout(r, 30));
    expect(sentTexts(fx).filter((t) => t.includes("已完成"))).toHaveLength(1);
    expect(fx.session.liveReplies.isBusy(fx.session.currentScope())).toBe(false);
  });
});

describe("session: herdr 特有行为", () => {
  it("终端被拖到另一个 workspace：绑定跟着走，/shell 的 cwd、/new 与发送都用新 workspace", async () => {
    const fx = await bound();
    fx.herdr.workspaces.push(workspace([], { id: "ws2", name: "other", directory: "/tmp/other", repoId: "r2" }));
    const moved = { ...fx.herdr.row(PANE)!, worktreeId: "ws2" };
    fx.herdr.workspaces[0]!.agents = [];
    fx.herdr.workspaces[1]!.agents = [moved];

    await fx.session.handleText(text({ messageId: "s1", text: "/shell pwd" }));
    expect(fx.shell.started[0]).toMatchObject({ command: "pwd", cwd: "/tmp/other" });
    expect(targetOf(await load(fx))).toEqual({ kind: "terminal", worktreeId: "ws2", paneKey: PANE, handle: HANDLE });

    await fx.session.handleText(text({ messageId: "n1", text: "/new feature" }));
    expect(fx.herdr.createdWorkspaces).toEqual([{ worktreeId: "ws2", name: "feature" }]);

    await fx.session.handleText(text({ messageId: "m1", text: "还在这儿" }));
    expect(fx.herdr.sends).toEqual([{ ref: { worktreeId: "ws2", paneKey: PANE, handle: HANDLE }, text: "还在这儿", as: "agent" }]);
  });

  it.each(["queue", "steer", "interrupt"] as const)("启动中的 agent（%s）：消息排队，不开回复卡；就绪不算一轮结束，之后才发出", async (behavior) => {
    const fx = await bound({ state: "working", stateStartedAt: T0 + 500, starting: true });
    await fx.session.handleText(text({ messageId: "c1", text: `/behavior ${behavior}` }));
    await fx.session.handleText(text({ messageId: "m1", text: "先排队" }));
    expect(fx.herdr.sends).toHaveLength(0);
    expect(fx.herdr.keys).toHaveLength(0);
    expect(sentTexts(fx).at(-1)).toContain("还在启动，已排队");
    expect((await load(fx)).queue[PANE]?.map((q) => q.text)).toEqual(["先排队"]);
    expect(cardsOf(fx, "reply")).toHaveLength(0);

    // 就绪：适配层把它当新行报出来（previous 为 null），而不是 working→done。
    const ready = terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 900 });
    fx.herdr.workspaces[0]!.agents = [ready];
    fx.herdr.emit({ key: PANE, previous: null, next: ready, worktreeId: WORKTREE });
    // 队列在下一个成功的轮询周期推进。
    fx.herdr.emit();
    await vi.waitFor(() => expect(fx.herdr.sends).toEqual([{ ref: REF, text: "先排队", as: "agent" }]));
    expect(sentTexts(fx).some((t) => t.includes("已完成"))).toBe(false);
    expect(cardsOf(fx, "reply")).toHaveLength(0);
  });

  it("herdr 重启后旧的 terminal_id 不存在：绑定解除，不会按复用的 pane 误绑到别的终端", async () => {
    // 重启后同一位置出现了另一个终端（新的 terminal_id）。
    const fx = await setup([terminal({ paneKey: "term_fresh", handle: "term_fresh" })], persisted(["旧队列"]));
    expect(fx.session.currentScope()).toBeNull();
    expect((await load(fx)).binding?.target).toBeNull();
    expect(sentTexts(fx).some((t) => t.includes("已解除绑定"))).toBe(true);
    expect(fx.herdr.sends).toHaveLength(0);
  });

  it("按键：herdr 说提示已变化（rejected, prompt changed）时如实回 toast", async () => {
    const fx = await bound({ state: "blocked", stateStartedAt: T0 + 200 });
    fx.herdr.keyResults.push({ ok: false, reason: "rejected", detail: REJECT_PROMPT_CHANGED });
    const res = await fx.session.handleCardAction({
      messageId: "attention-card", chatId: CHAT, action: { action: "send_key", paneKey: PANE, stateStartedAt: T0 + 200, key: "enter" },
    });
    expect(res.toast.content).toContain("提示已变化");
    expect(fx.herdr.keys).toEqual([{ ref: REF, key: "enter", expect: { kind: "prompt", stateStartedAt: T0 + 200 } }]);
  });
});

describe("session: 旧卡片仍然可用", () => {
  it("旧选择卡上的展开、返回、刷新、选终端都更新被点的那张卡，不拒绝也不无声丢弃", async () => {
    const fx = await setup([terminal({ paneKey: PANE }), OTHER]);
    const old = await openPicker(fx);
    // 又发了一张新的选择卡：旧卡的 revision 已经落后。
    await fx.session.handleText(text({ messageId: "c-s2", text: "/sessions" }));
    expect((await load(fx)).binding!.pickerRevision).toBe(old.revision + 1);
    const updatesOf = (kind: string): number => fx.feishu.updates.filter((u) => u.messageId === old.messageId && u.card.kind === kind).length;

    const act = async (action: CardAction): Promise<string> => (await onPicker(fx, old, action)).toast.type;
    expect(await act({ action: "select_session", session: "s", pickerRevision: old.revision })).toBe("loading");
    await vi.waitFor(() => expect(updatesOf("workspacePicker")).toBe(1));
    expect(await act({ action: "select_workspace", workspaceId: WORKTREE, pickerRevision: old.revision })).toBe("loading");
    await vi.waitFor(() => expect(updatesOf("sessionPicker")).toBe(1));
    expect(await act({ action: "refresh_agents", pickerRevision: old.revision, workspaceId: WORKTREE, session: "s" })).toBe("loading");
    await vi.waitFor(() => expect(updatesOf("sessionPicker")).toBe(2));
    expect(await act({ action: "back_workspaces", pickerRevision: old.revision, session: "s" })).toBe("loading");
    await vi.waitFor(() => expect(updatesOf("workspacePicker")).toBe(2));
    expect(await act({ action: "page_agents", page: 0, pickerRevision: old.revision, session: "s" })).toBe("loading");
    await vi.waitFor(() => expect(updatesOf("workspacePicker")).toBe(3));
    expect(await act({ action: "back_sessions", pickerRevision: old.revision })).toBe("loading");
    await vi.waitFor(() => expect(updatesOf("herdrSessionPicker")).toBe(1));
    // 0.2.0 及更早的旧卡没带 session：回到 session 列表，不报无效。
    expect(await act({ action: "back_workspaces", pickerRevision: old.revision })).toBe("loading");
    await vi.waitFor(() => expect(updatesOf("herdrSessionPicker")).toBe(2));
    expect(await act({ action: "select_terminal", worktreeId: WORKTREE, paneKey: OTHER_PANE, pickerRevision: old.revision })).toBe("loading");
    await vi.waitFor(() => expect(updatesOf("current")).toBe(1));
    expect(scopePane(fx.session.currentScope())).toBe(OTHER_PANE);
    expect(sentTexts(fx).some((t) => t.includes("过期"))).toBe(false);
  });

  it("旧选择卡上的新开终端、启动 agent 照常执行；旧的导航与历史卡按钮照常响应", async () => {
    const fx = await bound();
    const st = (await load(fx)).binding!;
    const old = { messageId: "m-ancient", revision: st.pickerRevision - 2 };
    expect((await onPicker(fx, old, { action: "new_terminal", worktreeId: WORKTREE, pickerRevision: old.revision })).toast.type).toBe("loading");
    await vi.waitFor(() => expect(fx.herdr.created).toEqual([WORKTREE]));
    for (const destination of ["help", "commands", "status", "overview", "sessions", "history"] as const) {
      const before = fx.feishu.cards.length;
      expect((await fx.session.handleCardAction({ messageId: "m-ancient", chatId: CHAT, action: { action: "navigate", destination } })).toast.type).toBe("loading");
      await vi.waitFor(() => expect(fx.feishu.cards.length).toBe(before + 1));
    }
  });
});
