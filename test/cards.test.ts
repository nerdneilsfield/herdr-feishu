import { describe, expect, test } from "vitest";
import type { CardBuilders, ReplyView, StatusSnapshot, TerminalSummary, WorkspaceSummary } from "../server/contracts.js";
import { TERMINAL_KEYS } from "../server/contracts.js";
import { excerpt } from "../server/history.js";
import { createCardBuilders, displayTitle } from "../server/cards.js";

const builders = createCardBuilders();
const PANE = "4fccc568-ada6-4537-9463-56d62622cf89:8cec0b9f-2f97-4430-bf65-dcb3a684313c";
/** 需要处理卡上按钮的文字 → 键名。 */
const LABEL_TO_KEY: Record<string, string> = { "1": "1", "2": "2", "3": "3", "4": "4", "↑": "up", "↓": "down", Tab: "tab", Enter: "enter", y: "y", n: "n", Esc: "esc" };

function terminal(over: Partial<TerminalSummary> & { paneKey: string }): TerminalSummary {
  return { handle: "term_1", title: "Claude", agent: "claude", state: "done", stateStartedAt: 1000, lastAssistantMessage: null, tool: null, ...over };
}

function workspace(agents: TerminalSummary[] = [], over: Partial<WorkspaceSummary> = {}): WorkspaceSummary {
  return { id: "r1::/tmp/proj", session: "", name: "master", projectName: "proj", repoId: "r1", directory: "/tmp/proj", status: "idle", terminalCount: agents.length, agents, ...over };
}

function collectButtons(card: Record<string, unknown>): Array<Record<string, unknown>> {
  const body = card["body"] as { elements: Array<Record<string, unknown>> };
  const out: Array<Record<string, unknown>> = [];
  const walk = (nodes: Array<Record<string, unknown>>): void => {
    for (const node of nodes) {
      if (node["tag"] === "button") out.push(node);
      else if (node["tag"] === "column_set") for (const col of node["columns"] as Array<Record<string, unknown>>) walk(col["elements"] as Array<Record<string, unknown>>);
    }
  };
  walk(body.elements);
  return out;
}

/** 飞书 2.0 回调值在 behaviors 里；按钮顶层 value 不会回到 card.action.trigger。 */
function callbackValue(button: Record<string, unknown>): Record<string, unknown> {
  const behaviors = button["behaviors"] as Array<Record<string, unknown>>;
  const { revision, ...value } = (behaviors.find((b) => b["type"] === "callback")?.["value"] ?? {}) as Record<string, unknown>;
  expect(revision).toEqual(expect.any(Number));
  return value;
}

const labels = (card: Record<string, unknown>): string[] => collectButtons(card).map((b) => (b["text"] as { content: string }).content);

/** 按文档顺序收集卡片里的全部文字，包括 column_set 里的。 */
function collectMarkdown(card: Record<string, unknown>): string {
  const body = card["body"] as { elements: Array<Record<string, unknown>> };
  const out: string[] = [];
  const walk = (nodes: Array<Record<string, unknown>>): void => {
    for (const node of nodes) {
      if (node["tag"] === "markdown") out.push(node["content"] as string);
      else if (node["tag"] === "column_set") {
        for (const col of node["columns"] as Array<Record<string, unknown>>) {
          walk(col["elements"] as Array<Record<string, unknown>>);
        }
      }
    }
  };
  walk(body.elements);
  return out.join("\n");
}

const blocks = (card: Record<string, unknown>): string[] =>
  (card["body"] as { elements: Array<{ content?: string }> }).elements.filter((e) => typeof e.content === "string").map((e) => e.content!);
const header = (card: Record<string, unknown>): { title: string; template: string } => {
  const h = card["header"] as { title: { content: string }; template: string };
  return { title: h.title.content, template: h.template };
};

describe("schema 2.0", () => {
  test("全部卡片顶层 schema 为 2.0，按钮用 behaviors callback 而不是 1.0 的 action 容器", () => {
    const cards = [
      builders.herdrSessionPicker({ sessions: ["s"], workspaces: [workspace()], page: 0, pickerRevision: 1, currentSession: null, connected: true }),
      builders.workspacePicker({ session: "s", workspaces: [workspace()], page: 0, pickerRevision: 1, currentWorktreeId: null, connected: true, truncated: false }),
      builders.sessionPicker({ workspace: workspace(), terminals: [terminal({ paneKey: PANE })], pickerRevision: 1, currentPaneKey: null, connected: true, truncated: false }),
      builders.current({ terminal: terminal({ paneKey: PANE }), workspace: workspace() }),
      builders.attention({ terminal: terminal({ paneKey: PANE, state: "waiting" }), screen: ["❯ 1. red"], expired: false, seq: 0 }),
      builders.agentPicker({ workspace: workspace(), agents: [{ id: "claude", name: "Claude" }], pickerRevision: 1 }),
      builders.terminalEvent({ workspace: workspace(), terminal: terminal({ paneKey: PANE }), ended: true }),
      builders.help({ commands: true }),
      builders.history({ terminal: terminal({ paneKey: PANE }), workspace: null, messages: [], hasOlder: false, screen: null }),
      builders.overview({ workspaces: [], currentPaneKey: null, boundWorktreeId: null, boundChatId: null, status: status() }),
      builders.shellResult({ job: job(), output: "" }),
      builders.shellConfirm({ pending: { id: "p1", command: "rm -rf build", cwd: "/tmp", chatId: "c", risk: "删除文件", at: 0 }, connected: true }),
      builders.reply(reply()),
    ];
    for (const card of cards) {
      expect(card["schema"]).toBe("2.0");
      const body = card["body"] as { elements: Array<Record<string, unknown>> };
      expect(body.elements.some((el) => el["tag"] === "action")).toBe(false);
      for (const btn of collectButtons(card)) {
        expect(btn["value"]).toBeUndefined();
        expect(Array.isArray(btn["behaviors"])).toBe(true);
      }
    }
  });
});

describe("workspace picker", () => {
  const picker = (workspaces: WorkspaceSummary[], over: Partial<Parameters<CardBuilders["workspacePicker"]>[0]> = {}) =>
    builders.workspacePicker({ session: "s", workspaces, page: 0, pickerRevision: 7, currentWorktreeId: null, connected: true, truncated: false, ...over });

  test("一行一个 workspace：项目名、状态、终端数、运行与待处理；“当前”按绑定的 workspace 判断", () => {
    const text = collectMarkdown(picker([
      workspace([
        terminal({ paneKey: "a", state: "working" }),
        terminal({ paneKey: "b", state: "waiting" }),
        terminal({ paneKey: "c", state: "blocked" }),
      ], { name: "修复登录", projectName: "web", status: "permission", terminalCount: 4 }),
      workspace([], { name: "文档", id: "r2::/tmp/docs", projectName: "docs" }),
    ], { currentWorktreeId: "r2::/tmp/docs" }));
    expect(text).toContain("**修复登录**");
    expect(text).toContain("web · permission · 4 个终端 · 1 运行中 · ⚠️ 2 待处理");
    // 绑定的是普通 shell 终端时它不在 agent 行里，所以“当前”只看绑定的 workspace。
    expect(text).not.toContain("⚠️ 2 待处理 · **当前**");
    expect(text).toContain("**文档**\ndocs · idle · 0 个终端 · **当前**");
  });

  test("展开按钮带 workspace id 和 picker revision", () => {
    const buttons = collectButtons(picker([workspace()])).filter((b) => callbackValue(b)["action"] === "select_workspace");
    expect(buttons).toHaveLength(1);
    expect(callbackValue(buttons[0]!)).toEqual({ action: "select_workspace", workspaceId: "r1::/tmp/proj", pickerRevision: 7 });
  });

  test("每页五个，只显示存在的翻页按钮；列表不全时说明", () => {
    const many = Array.from({ length: 7 }, (_, i) => workspace([], { id: `r${i}::/p`, name: `W${i}` }));
    const p0 = labels(picker(many));
    expect(p0.filter((l) => l === "展开")).toHaveLength(5);
    expect(p0).toContain("下一页");
    expect(p0).not.toContain("上一页");
    const p1 = labels(picker(many, { page: 1 }));
    expect(p1.filter((l) => l === "展开")).toHaveLength(2);
    expect(p1).toContain("上一页");
    expect(p1).not.toContain("下一页");
    expect(collectMarkdown(picker(many))).toContain("第 1/2 页");
    expect(collectMarkdown(picker([workspace()], { truncated: true }))).toContain("列表不全");
  });

  test("离线和空列表都明说", () => {
    const offline = picker([], { connected: false });
    expect(collectMarkdown(offline)).toContain("未连接");
    expect(header(offline).template).toBe("orange");
    expect(collectMarkdown(picker([]))).toContain("没有 workspace");
    expect(collectMarkdown(picker([]))).not.toContain("未连接");
  });
});

describe("session picker", () => {
  const picker = (terminals: TerminalSummary[], currentPaneKey: string | null = null) =>
    builders.sessionPicker({ workspace: workspace(terminals, { projectName: "herdr-feishu" }), terminals, pickerRevision: 3, currentPaneKey, connected: true, truncated: false });

  test("列出这个 workspace 的终端：种类和状态；当前的那个没有切换按钮", () => {
    const card = picker([
      terminal({ paneKey: "a", title: "甲", state: "working" }),
      terminal({ paneKey: "b", title: "乙", state: "waiting" }),
      terminal({ paneKey: "c", title: "zsh", agent: null, state: null, stateStartedAt: null }),
    ], "a");
    const text = collectMarkdown(card);
    expect(text).toContain("**master** · herdr-feishu\n3 个终端");
    expect(text).toContain("**甲**\nclaude · 运行中");
    expect(text).toContain("**乙**\nclaude · ⚠️ 等待处理");
    expect(text).toContain("**zsh**\nshell · 普通终端");
    expect(text).toContain("当前");
    const selects = collectButtons(card).filter((b) => callbackValue(b)["action"] === "select_terminal");
    expect(selects.map((b) => callbackValue(b)["paneKey"])).toEqual(["b", "c"]);
  });

  test("句柄还没签发的终端显示启动中，不可选", () => {
    const card = picker([terminal({ paneKey: PANE, handle: null })]);
    expect(collectMarkdown(card)).toContain("claude · 启动中");
    expect(collectMarkdown(card)).toContain("暂不可选");
    expect(collectButtons(card).filter((b) => callbackValue(b)["action"] === "select_terminal")).toHaveLength(0);
  });

  test("切换按钮的 value 里 paneKey 落在前 128 个字符内：同一个 workspace 里的终端靠它区分", () => {
    const card = picker([terminal({ paneKey: PANE })]);
    const value = collectButtons(card).map(callbackValue).find((v) => v["action"] === "select_terminal")!;
    expect(value).toEqual({ action: "select_terminal", paneKey: PANE, pickerRevision: 3, worktreeId: "r1::/tmp/proj" });
    expect(JSON.stringify(value).slice(0, 128)).toContain(PANE);
  });

  test("可以返回 workspace 列表；空 workspace 明说", () => {
    const back = collectButtons(picker([terminal({ paneKey: PANE })])).find((b) => callbackValue(b)["action"] === "back_workspaces");
    expect(callbackValue(back!)).toEqual({ action: "back_workspaces", pickerRevision: 3, session: "" });
    expect(collectMarkdown(picker([]))).toContain("还没有终端");
  });

  test("带“新开终端”和“启动 agent”两个按钮，都指明 workspace 和 picker revision", () => {
    const buttons = collectButtons(picker([])).map(callbackValue).filter((v) => v["action"] === "new_terminal" || v["action"] === "launch_agent");
    expect(buttons).toEqual([
      { action: "new_terminal", worktreeId: "r1::/tmp/proj", pickerRevision: 3 },
      { action: "launch_agent", worktreeId: "r1::/tmp/proj", pickerRevision: 3 },
    ]);
    // 两个按钮在同一个 value 前 128 个字符里就分得开，SDK 不会把它们当成同一次点击。
    expect(JSON.stringify(buttons[0]).slice(0, 128)).not.toBe(JSON.stringify(buttons[1]).slice(0, 128));
  });

  test("agent 还没报到的终端显示启动中，不说它是普通终端", () => {
    const text = collectMarkdown(picker([terminal({ paneKey: PANE, state: null, title: "Claude" })]));
    expect(text).toContain("**Claude**\nclaude · 启动中");
  });
});

describe("启动 agent 卡", () => {
  const agents = [
    { id: "claude", name: "Claude" },
    { id: "some-very-long-agent-id-that-would-push-later-fields-past-128-characters", name: "A Long Name" },
  ];

  test("一个 CLI 一行，启动按钮带 agent、revision 和 workspace", () => {
    const card = builders.agentPicker({ workspace: workspace(), agents, pickerRevision: 5 });
    const text = collectMarkdown(card);
    expect(text).toContain("在 **master** 里启动哪个 agent CLI？");
    expect(text).toContain("**Claude**\n`claude`");
    const picks = collectButtons(card).map(callbackValue).filter((v) => v["action"] === "pick_agent_kind");
    expect(picks[0]).toEqual({ action: "pick_agent_kind", agent: "claude", pickerRevision: 5, worktreeId: "r1::/tmp/proj" });
    // agent 落在 value 的前 128 个字符里：同一个 workspace 里的 CLI 靠它才分得开。
    expect(new Set(picks.map((v) => JSON.stringify(v).slice(0, 128))).size).toBe(2);
    expect(callbackValue(collectButtons(card).find((b) => callbackValue(b)["action"] === "back_workspaces")!)).toEqual({ action: "back_workspaces", pickerRevision: 5, session: "" });
  });

  test("刷新重读 agent 列表，返回终端回到当前 workspace", () => {
    const card = builders.agentPicker({ workspace: workspace(), agents, pickerRevision: 5 });
    expect(collectButtons(card).map(callbackValue)).toEqual(expect.arrayContaining([
      { action: "launch_agent", pickerRevision: 5, worktreeId: "r1::/tmp/proj" },
      { action: "select_workspace", pickerRevision: 5, workspaceId: "r1::/tmp/proj" },
    ]));
  });

  test("一个 agent CLI 都没登记时明说", () => {
    expect(collectMarkdown(builders.agentPicker({ workspace: workspace(), agents: [], pickerRevision: 1 }))).toContain("还没有登记 agent CLI");
    expect(collectButtons(builders.agentPicker({ workspace: workspace(), agents: [], pickerRevision: 1 })).map(callbackValue).filter((v) => v["action"] === "pick_agent_kind")).toEqual([]);
  });

  test("按钮是“选择”：点了直接在终端启动", () => {
    const card = builders.agentPicker({ workspace: workspace(), agents, pickerRevision: 5 });
    expect(collectMarkdown(card)).toContain("选定后会在 workspace 里新开一个终端运行它");
    const buttons = collectButtons(card).filter((b) => callbackValue(b)["action"] === "pick_agent_kind");
    expect(buttons.map((b) => (b["text"] as { content: string }).content)).toEqual(["选择", "选择"]);
  });

});

describe("未绑定终端的短卡", () => {
  test("写明 workspace、终端和状态，带“切到这个终端”按钮", () => {
    const card = builders.terminalEvent({ workspace: workspace(), terminal: terminal({ paneKey: PANE, title: "Relay", state: "waiting" }), ended: false });
    expect(collectMarkdown(card)).toContain("**master · Relay**\nclaude · ⚠️ 等待处理\n终端在等人操作。");
    expect(collectButtons(card).map(callbackValue)).toEqual([{ action: "switch_terminal", paneKey: PANE, worktreeId: "r1::/tmp/proj" }]);
    expect(header(card)).toEqual({ title: "herdr · 需要处理", template: "orange" });
    const ended = builders.terminalEvent({ workspace: workspace(), terminal: terminal({ paneKey: PANE, state: "done" }), ended: true });
    expect(collectMarkdown(ended)).toContain("claude · 空闲\n轮次已结束。");
    expect(header(ended)).toEqual({ title: "herdr · 轮次已结束", template: "blue" });
  });

  test("workspace 已经不在快照里时，用 worktreeId 顶上", () => {
    const card = builders.terminalEvent({ workspace: { id: "r1::/tmp/gone", name: "r1::/tmp/gone", session: "" }, terminal: terminal({ paneKey: PANE }), ended: true });
    expect(collectMarkdown(card)).toContain("**r1::/tmp/gone · Claude**");
  });

});

describe("需要处理卡", () => {
  const attention = (over: Partial<Parameters<CardBuilders["attention"]>[0]> = {}) =>
    builders.attention({ terminal: terminal({ paneKey: PANE, state: "waiting", stateStartedAt: 1795501795667 }), screen: ["  2. green", "Enter to select   "], expired: false, seq: 0, ...over });
  const KEYS = ["1", "2", "3", "4", "↑", "↓", "Tab", "Enter", "y", "n", "Esc"];

  test("显示终端画面，按键按钮都带 paneKey、stateStartedAt 和白名单里的键名", () => {
    const card = attention();
    expect(collectMarkdown(card)).toContain("**Claude**\nclaude · ⚠️ 等待处理");
    expect(collectMarkdown(card)).toContain("```\n  2. green\nEnter to select\n```");
    const values = collectButtons(card).map(callbackValue);
    expect(values.map((v) => v["key"])).toEqual(KEYS.map((k) => LABEL_TO_KEY[k]));
    for (const value of values) {
      expect(value).toEqual({ action: "send_key", key: value["key"], seq: 0, paneKey: PANE, stateStartedAt: 1795501795667 });
      expect(TERMINAL_KEYS).toContain(value["key"]);
    }
    expect(header(card)).toEqual({ title: "herdr · 需要处理", template: "orange" });
  });

  test("键名和 seq 落在 value 的前 128 个字符里：同一个键换过 seq 后，SDK 不会把它当成重复点击", () => {
    const press = (card: Record<string, unknown>, label: string): string =>
      JSON.stringify(callbackValue(collectButtons(card).find((b) => (b["text"] as { content: string }).content === label)!));
    const first = press(attention(), "↓");
    const next = press(attention({ seq: 1 }), "↓");
    expect(first.slice(0, 128)).not.toBe(next.slice(0, 128));
    expect(first.slice(0, 128)).toContain('"seq":0');
    // stateStartedAt 在 128 个字符之后也不碍事：同一张卡上不同键靠 key 区分，不同卡靠 messageId 区分。
    expect(first).toContain("1795501795667");
  });

  test("过期之后去掉按钮并说明；Esc 不设成危险色，Enter 是主操作", () => {
    const expired = attention({ expired: true });
    expect(collectButtons(expired)).toHaveLength(0);
    expect(collectMarkdown(expired)).toContain("提示已经变化");
    expect(collectMarkdown(expired)).not.toContain("按键会原样发到终端");
    expect(header(expired)).toEqual({ title: "herdr · 需要处理（已过期）", template: "grey" });
    const byLabel = Object.fromEntries(collectButtons(attention()).map((b) => [(b["text"] as { content: string }).content, b["type"]]));
    expect(byLabel["Esc"]).toBe("default");
    expect(byLabel["Enter"]).toBe("primary");
    expect(Object.values(byLabel)).not.toContain("danger");
  });
});

describe("回复卡", () => {
  const NOW = 1_800_000_000_000;

  test("进行中：标题、当前工具、画面尾部、已用时间，最后是更新时间", () => {
    const card = createCardBuilders(() => NOW).reply({
      title: "修复登录回调丢失", phase: "正在使用工具", updatedAt: NOW - 125_000, startedAt: NOW - 60_000, text: "", incomplete: false,
      tool: { name: "Bash", input: "sleep 25; echo T1-LONG" }, screen: ["  125 egg", "  ⎿  running", "   "],
    });
    expect(blocks(card)).toEqual([
      "**修复登录回调丢失**",
      "```\n  125 egg\n  ⎿  running\n```",
      "已用时间：1 分钟",
      "最近更新：2 分钟前",
    ]);
    expect(card.body).toMatchObject({ elements: expect.arrayContaining([expect.objectContaining({
      tag: "collapsible_panel", expanded: false, header: expect.objectContaining({ title: { tag: "plain_text", content: "工具：Bash" } }),
    })]) });
    expect(JSON.stringify(card)).toContain("sleep 25");
    expect(header(card)).toEqual({ title: "herdr · 正在使用工具", template: "blue" });
  });

  test("长画面折叠前文，末行可见，终端中的围栏不能截断代码块", () => {
    const card = builders.reply({ ...reply(), screen: ["首行", "x".repeat(1500), "```", "最后一行"] });
    expect(JSON.stringify(card)).toContain("collapsible_panel");
    expect(JSON.stringify(card)).toContain("首行");
    expect(collectMarkdown(card)).not.toContain("首行");
    expect(collectMarkdown(card)).toContain("最后一行");
    expect(collectMarkdown(card).match(/```/g)).toHaveLength(2);
  });

  test("还没读到画面时说等待画面；有原因时跟在标题后面", () => {
    const card = createCardBuilders(() => NOW).reply({ title: "T", phase: "等待处理", updatedAt: NOW, startedAt: null, text: "", incomplete: false, tool: null, screen: null });
    expect(blocks(card)).toEqual(["**T**", "等待画面…", "最近更新：刚刚"]);
    expect(header(card).template).toBe("orange");
    const gone = createCardBuilders(() => NOW).reply({ title: "T", phase: "已结束", reason: "agent 已退出", updatedAt: NOW, startedAt: null, text: "", incomplete: false, tool: null, screen: null });
    // agent 已经退出：没有正文可显示，也不拿“暂无助手内容”充数。
    expect(blocks(gone)).toEqual(["**T**", "原因：agent 已退出", "最近更新：刚刚"]);
    expect(header(gone).template).toBe("grey");
  });

  test("结束之后显示最终正文；不完整时说明；标题配色只标出要人动手的状态", () => {
    const final = createCardBuilders(() => NOW).reply({ title: "T", phase: "已完成", updatedAt: NOW, startedAt: NOW - 1000, text: "最终答案", incomplete: false, tool: null, screen: null });
    expect(blocks(final)).toEqual(["**T**", "最终答案", "最近更新：刚刚"]);
    expect(header(final).template).toBe("green");
    const partial = createCardBuilders(() => NOW).reply({ title: "T", phase: "已完成", updatedAt: NOW, startedAt: null, text: "  ⎿  Interrupted", incomplete: true, tool: null, screen: null });
    expect(blocks(partial)).toEqual(["**T**", "```\n  ⎿  Interrupted\n```", "回答不完整（只有终端画面的尾部），请到 herdr 查看完整内容。", "最近更新：刚刚"]);
    expect(blocks(createCardBuilders(() => NOW).reply({ title: "T", phase: "已完成", updatedAt: NOW, startedAt: null, text: "", incomplete: false, tool: null, screen: null }))[1]).toBe("暂无助手内容");
    expect(header(createCardBuilders(() => NOW).reply({ ...reply(), phase: "没见过的阶段" })).template).toBe("grey");
  });

});

function reply(): ReplyView {
  return { title: "T", phase: "处理中", updatedAt: 0, startedAt: null, text: "", incomplete: false, tool: null, screen: null };
}

function job() {
  return { id: "j1", command: "ls", cwd: "/tmp", chatId: "c", startedAt: 0, endedAt: null, exitCode: null, pid: 1, logPath: "/tmp/j1.log", notified: false };
}

function status(over: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    herdr: { version: "0.5.0", status: "running" }, herdrError: null, pollOk: true, lastPollAt: 1_800_059_400_000, truncated: false,
    host: { hostname: "voyager", platform: "linux 6.8", cpuCount: 12, loadAvg: [0.5, 0.4, 0.3], totalMemBytes: 16 * 1024 ** 3, freeMemBytes: 8 * 1024 ** 3, uptimeSec: 3 * 86_400 },
    processRssBytes: 200 * 1024 ** 2,
    ...over,
  };
}

describe("历史、帮助、当前终端", () => {
  test("历史分角色展示，带上工具名；十段摘录都在卡片预算内", () => {
    const card = builders.history({
      terminal: terminal({ paneKey: PANE }), workspace: workspace(), hasOlder: true,
      messages: [
        { role: "user", text: "跑一下测试", tools: [] },
        { role: "assistant", text: "", tools: ["AskUserQuestion", "Bash"] },
        ...Array.from({ length: 8 }, (_, i) => ({ role: i % 2 ? "assistant" as const : "user" as const, text: excerpt("长".repeat(1400), 1000), tools: [] })),
      ],
      screen: null,
    });
    const text = collectMarkdown(card);
    expect(text).toContain("**用户**\n跑一下测试");
    expect(text).toContain("**助手** · 工具：AskUserQuestion、Bash\n");
    expect(text.length).toBeLessThanOrEqual(12_000);
    expect(text.match(/摘录已截断，请到 herdr 查看完整内容/g)).toHaveLength(8);
    expect(collectButtons(card).map(callbackValue)).toEqual(expect.arrayContaining([{ latest: false, action: "history_page" }, { latest: true, action: "history_page" }]));
    expect(header(card).title).toBe("herdr · 终端历史（摘录）");
  });

  test("读不到对话记录时显示画面尾部，没有可翻的按钮", () => {
    const card = builders.history({ terminal: terminal({ paneKey: PANE }), workspace: null, messages: [], hasOlder: false, screen: ["❯ done"] });
    const text = collectMarkdown(card);
    expect(text).toContain("读不到对话记录");
    expect(text).toContain("```\n❯ done\n```");
    expect(collectButtons(card).map(callbackValue).filter((v) => v["action"] === "history_page")).toEqual([]);
    const quiet = collectMarkdown(builders.history({ terminal: terminal({ paneKey: PANE }), workspace: null, messages: [], hasOlder: false, screen: null }));
    expect(quiet).toContain("没有用户或助手消息");
    // 有对话记录（只是这 100 条里没有消息）时，“回到最新”还在。
    expect(collectButtons(builders.history({ terminal: terminal({ paneKey: PANE }), workspace: null, messages: [], hasOlder: false, screen: null })).map(callbackValue))
      .toContainEqual({ latest: true, action: "history_page" });
  });

  test("同一消息重复渲染时，长 ID 前的 SDK 去重键也会变化", () => {
    const render = () => builders.herdrSessionPicker({
      sessions: ["s".repeat(160)], workspaces: [], page: 0, pickerRevision: 1, currentSession: null, connected: true,
    });
    const keys = [render(), render()].flatMap(card => collectButtons(card).map(b => {
      const [{ value }] = b.behaviors as [{ value: object }];
      expect(Object.keys(value)[0]).toBe("revision");
      return JSON.stringify(value).slice(0, 128);
    }));
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("帮助卡的命令说明和本地导航", () => {
    expect(collectButtons(builders.help({ commands: false })).map(callbackValue)).toEqual([
      { action: "navigate", destination: "sessions" },
      { action: "navigate", destination: "status" },
      { action: "navigate", destination: "history" },
      { action: "navigate", destination: "overview" },
      { action: "navigate", destination: "queue" },
      { action: "navigate", destination: "commands" },
    ]);
    const commands = blocks(builders.help({ commands: true })).find((c) => c.includes("/history more"))!;
    for (const command of ["/help", "/sessions", "/close", "/new <名字>", "/overview", "/status", "/behavior", "/queue", "/shell", "/history", "/history more"]) expect(commands).toContain(`\`${command}\``);
    expect(commands.split("\n")).toHaveLength(11);
    expect(collectMarkdown(builders.help({ commands: false }))).toContain("普通文字会发送到当前终端");
    expect(blocks(builders.help({ commands: false })).some((c) => c.includes("/sessions"))).toBe(false);
  });

  test("当前终端卡：标题、种类状态、workspace 与目录", () => {
    const card = builders.current({ terminal: terminal({ paneKey: PANE, title: "Relay", state: "working" }), workspace: workspace() });
    const text = collectMarkdown(card);
    expect(text).toContain("**Relay**\nclaude · 运行中\nworkspace：master · `/tmp/proj`");
    expect(text).toContain("后续消息将发送到此终端");
    expect(JSON.stringify(card)).not.toContain("bindingRevision");
    expect(header(card).template).toBe("grey");
  });
});

describe("状态总览", () => {
  const NOW = 1_800_060_000_000;
  const at = createCardBuilders(() => NOW);
  const overview = (workspaces: WorkspaceSummary[], over: Partial<Parameters<CardBuilders["overview"]>[0]> = {}) =>
    at.overview({ workspaces, currentPaneKey: null, boundWorktreeId: null, boundChatId: null, status: status(), ...over });

  test("herdr、宿主机、全部 workspace 与 agent 的状态在一屏里", () => {
    const text = collectMarkdown(overview([
      workspace([
        terminal({ paneKey: "run", title: "修登录", state: "working" }),
        terminal({ paneKey: "wait", title: "等我回答", state: "waiting" }),
      ]),
      workspace([], { id: "r2::/tmp/docs", name: "文档", projectName: "docs", status: "done" }),
    ], { currentPaneKey: "run", boundWorktreeId: "r2::/tmp/docs", boundChatId: "c" }));
    expect(text).toContain("**herdr**\n0.5.0 · 状态 running\n状态轮询：正常（10 分钟前）");
    expect(text).toContain("**宿主机**");
    expect(text).toContain("voyager · linux 6.8 · 12 核");
    expect(text).toContain("内存：8.0 GB / 16 GB（50%）");
    expect(text).toContain("2 个 agent · **1 个待你处理** · 1 个运行中");
    // 需要你动手的排最前，并带所属 workspace；其余按 workspace 分组，当前 workspace 标出来。
    expect(text.indexOf("等我回答 · claude · ⚠️ 等待处理 · master")).toBeLessThan(text.indexOf("**master** · proj · idle"));
    expect(text).toContain("**修登录** · claude · 运行中 · **当前**");
    expect(text).toContain("**文档** · docs · done · **当前**");
    expect(header(overview([])).template).toBe("grey");
  });

  test("读不到 herdr、轮询失败、列表不全都如实说明，并把标题标成橙色", () => {
    const card = overview([], { status: status({ herdr: null, herdrError: "connection refused", pollOk: false, truncated: true }) });
    const text = collectMarkdown(card);
    expect(text).toContain("读不到状态：connection refused");
    expect(text).toContain("状态轮询：⚠️ 失败");
    expect(text).toContain("列表不全");
    expect(text).toContain("目前没有 workspace");
    expect(header(card).template).toBe("orange");
    expect(header(overview([workspace([terminal({ paneKey: "w", state: "blocked" })])])).template).toBe("orange");
    expect(collectMarkdown(overview([workspace()]))).toContain("目前没有打开的 agent");
    expect(collectMarkdown(overview([]))).toContain("尚未绑定终端");
  });
});

describe("标题", () => {
  test("空标题用回退值，长标题截短，多行压成一行", () => {
    expect(displayTitle("修复登录回调丢失", "fb")).toBe("修复登录回调丢失");
    expect(displayTitle("", "fb")).toBe("fb");
    expect(displayTitle(null, "fb")).toBe("fb");
    expect(displayTitle("长".repeat(200), "fb")).toHaveLength(61);
    expect(displayTitle("a\nb   c", "fb")).toBe("a b c");
  });
});
