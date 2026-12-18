import { PHASE, TERMINAL_KEYS } from "./contracts.js";
import type {
  AgentState,
  CardBuilders,
  FeishuCard,
  HistoryMessage,
  PendingShellCommand,
  ReplyView,
  StatusSnapshot,
  TerminalKey,
  TerminalSummary,
  WorkspaceSummary,
} from "./contracts.js";

// 飞书 Card JSON Schema 2.0 卡片构造器。
// 只做展示（排序、分页、按钮 value 装配）；一切语义校验由 session 层完成。
// CardKit 真机渲染未验证，见最终报告。

const SCHEMA = "2.0";
const PAGE_SIZE = 5;
/** 总览里的标题上限：一行同时要有状态、agent 和 workspace。 */
const OVERVIEW_TITLE_LIMIT = 28;

const STATE_TEXT: Record<AgentState, string> = {
  working: "运行中",
  waiting: "⚠️ 等待处理",
  blocked: "⚠️ 等待处理",
  done: "空闲",
};

const needsUser = (state: AgentState | null): boolean => state === "waiting" || state === "blocked";

/** 需要处理卡上的按键，按这个顺序排成每行两个。Esc 最可能误触，单独放最后一行。 */
const KEYPAD: TerminalKey[] = ["1", "2", "3", "4", "up", "down", "tab", "enter", "y", "n", "esc"];

/** 轮次还在进行中的阶段；已完成显示最终正文；已结束什么都不显示。 */
const IN_PROGRESS = new Set<string>([PHASE.WORKING, PHASE.TOOL, PHASE.WAITING]);

/** 回复卡标题配色只表达「要不要你动手」，其余保持中性。 */
const PHASE_TEMPLATE: Record<string, string> = {
  [PHASE.WORKING]: "blue",
  [PHASE.TOOL]: "blue",
  [PHASE.WAITING]: "orange",
  [PHASE.DONE]: "green",
  [PHASE.ENDED]: "grey",
};

function md(content: string): Record<string, unknown> {
  return { tag: "markdown", content };
}

// SDK 只取序列化 value 的前 128 字符。每个按钮都要在长路径之前区分。
let revision = Date.now();

function button(
  content: string,
  value: Record<string, unknown>,
  type = "default",
): Record<string, unknown> {
  // Card JSON 2.0 回传按钮值的位置是 behaviors，不是 1.0 的顶层 value。
  // 顶层 value 不会出现在 card.action.trigger 里，按钮点了等于没带动作。
  return {
    tag: "button",
    text: { tag: "plain_text", content },
    type,
    width: "fill",
    behaviors: [{ type: "callback", value: { revision: ++revision, ...value } }],
  };
}

function actionRows(buttons: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  for (let i = 0; i < buttons.length; i += 2) {
    rows.push({
      tag: "column_set",
      flex_mode: "none",
      columns: buttons.slice(i, i + 2).map(btn => ({
        tag: "column",
        width: "weighted",
        weight: 1,
        elements: [btn],
      })),
    });
  }
  return rows;
}

type NavigationDestination = "sessions" | "status" | "overview" | "history" | "help" | "commands" | "queue";

function nav(label: string, destination: NavigationDestination, primary = false) {
  return button(label, { action: "navigate", destination }, primary ? "primary" : "default");
}

function navigation(current: NavigationDestination): Array<Record<string, unknown>> {
  if (current === "sessions") return actionRows([nav("返回帮助", "help")]);
  return actionRows([nav("刷新", current), nav("返回帮助", "help"),
    nav("选择终端", "sessions"), current === "history" ? nav("状态", "status") : nav("终端画面", "history")]);
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

const TITLE_LIMIT = 60;

export function displayTitle(raw: string | null | undefined, fallback: string, limit = TITLE_LIMIT): string {
  const text = oneLine(raw ?? "");
  if (!text) return fallback;
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** i;
  return `${value >= 10 || i === 0 ? Math.round(value) : value.toFixed(1)} ${units[i]}`;
}

function formatDuration(ms: number): string {
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  if (sec < 3600) return `${Math.floor(sec / 60)} 分钟`;
  if (sec < 86_400) return `${Math.floor(sec / 3600)} 小时`;
  return `${Math.floor(sec / 86_400)} 天`;
}

/** 活动时间读相对值：判断「新不新」时不需要换算日期。 */
function formatRelative(ts: number, now: number): string {
  if (ts <= 0) return "—";
  const diff = Math.max(0, now - ts);
  if (diff < 10_000) return "刚刚";
  if (diff < 60_000) return `${Math.floor(diff / 1_000)} 秒前`;
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}

function splitRow(content: Record<string, unknown>, action: Record<string, unknown>): Record<string, unknown> {
  return {
    tag: "column_set",
    flex_mode: "none",
    columns: [
      { tag: "column", width: "weighted", weight: 4, elements: [content] },
      { tag: "column", width: "weighted", weight: 1, elements: [action] },
    ],
  };
}

/** 终端画面放进代码块：去掉行尾空白和末尾的空行。 */
function screenBlock(screen: string[], empty: string): Record<string, unknown> {
  const lines = screen.map((line) => line.replace(/\s+$/, ""));
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.length === 0 ? md(empty) : md(`\`\`\`\n${lines.join("\n").replaceAll("```", "``\u200b`")}\n\`\`\``);
}

function details(content: string, elements: Record<string, unknown>[]) {
  return {
    tag: "collapsible_panel", expanded: false,
    header: {
      title: { tag: "plain_text", content },
      icon: { tag: "standard_icon", token: "down-small-ccm_outlined", size: "14px 14px" },
      icon_position: "right", icon_expanded_angle: -180,
    },
    elements,
  };
}

// 保留最新输出在首屏，折叠之前的上下文。单行很长时也按字符切开。
function outputBlocks(text: string, empty: string, visibleLines = 8) {
  const tail = text.trimEnd().slice(-12000);
  const lines = tail.split("\n");
  const last = lines.slice(-visibleLines).join("\n").slice(-1200);
  const earlier = tail.slice(0, tail.length - last.length).trimEnd();
  const visible = screenBlock(last.split("\n"), empty);
  return earlier ? [details("展开前文", [screenBlock(earlier.split("\n"), empty)]), visible] : [visible];
}

/** 一行里 agent 种类加状态；句柄还没签发、或者 agent 还没报到的终端只能看，不能发。 */
function terminalMeta(terminal: TerminalSummary): string {
  if (terminal.starting === true || terminal.handle === null || (terminal.agent !== null && terminal.state === null)) {
    return `${oneLine(terminal.agent ?? "agent")} · 启动中`;
  }
  const state = terminal.state === null ? "普通终端" : STATE_TEXT[terminal.state];
  return `${oneLine(terminal.agent ?? "shell")} · ${state}`;
}

function terminalLine(terminal: TerminalSummary): string {
  return `**${displayTitle(terminal.title, terminal.agent ?? "终端", OVERVIEW_TITLE_LIMIT)}**\n${terminalMeta(terminal)}`;
}

/** 历史里的每条消息一块：角色、工具名、正文。 */
function messageElements(messages: HistoryMessage[]): Array<Record<string, unknown>> {
  return messages.map((message) => {
    const who = message.role === "user" ? "用户" : "助手";
    const tools = message.tools.length > 0 ? ` · 工具：${message.tools.map(oneLine).join("、")}` : "";
    return md(`**${who}**${tools}\n${message.text}`);
  });
}

/** workspace 的显示名带上 herdr session：不同 session 里的 workspace 可以同名。 */
function wsName(w: Pick<WorkspaceSummary, "name" | "session">): string {
  return w.session ? `${oneLine(w.session)} / ${oneLine(w.name)}` : oneLine(w.name);
}

/** 总览里的一行 agent：标题、种类、状态，必要时带上所属 workspace。 */
function agentLine(workspace: WorkspaceSummary, agent: TerminalSummary, currentPaneKey: string | null, withWorkspace: boolean): string {
  const marks = [
    oneLine(agent.agent ?? "agent"),
    STATE_TEXT[agent.state ?? "done"],
    agent.paneKey === currentPaneKey ? "**当前**" : null,
    withWorkspace ? wsName(workspace) : null,
  ].filter(Boolean).join(" · ");
  return `**${displayTitle(agent.title, agent.agent ?? "agent", OVERVIEW_TITLE_LIMIT)}** · ${marks}`;
}

export function createCardBuilders(now: () => number = Date.now): CardBuilders {
  return {
    reply(input) {
      const busy = IN_PROGRESS.has(input.phase);
      const elements: Array<Record<string, unknown>> = [
        // 身份行在前、正文在后：手机上一眼就知道这是哪个终端的哪一轮。
        md(`**${displayTitle(input.title, "当前终端")}**`),
      ];
      if (input.reason) elements.push(md(`原因：${input.reason}`));
      if (busy) {
        // 进行中没有可靠的正文：对话记录里最新的一条可能属于上一轮。给当前工具和画面。
        if (input.text) elements.push(md(input.text));
        if (input.tool) {
          const label = `工具：${oneLine(input.tool.name)}`;
          elements.push(input.tool.input
            ? details(label, [screenBlock(input.tool.input.slice(0, 1000).split("\n"), "")])
            : md(label));
        }
        elements.push(...outputBlocks(input.screen?.join("\n") ?? "", "等待画面…", 5));
        if (input.startedAt !== null) elements.push(md(`已用时间：${formatDuration(Math.max(0, now() - input.startedAt))}`));
        if (input.live !== undefined) {
          if (!input.live) elements.push(md("手动刷新：点“刷新”更新画面，本轮结束时自动更新。"));
          elements.push(...actionRows([
            button("刷新", { action: "reply_refresh" }, "primary"),
            button(input.live ? "改为手动刷新" : "改为实时刷新", { action: "reply_live", live: !input.live }),
          ]));
        }
      } else if (input.phase !== PHASE.ENDED) {
        if (input.incomplete) elements.push(...outputBlocks(input.text, "暂无助手内容"));
        else elements.push(md(input.text || "暂无助手内容"));
        if (input.incomplete) elements.push(md("回答不完整（只有终端画面的尾部），请到 herdr 查看完整内容。"));
      }
      // 时间放到末尾：它不决定用户下一步做什么，不该占第一屏。
      elements.push(md(`最近更新：${formatRelative(input.updatedAt, now())}`));
      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: `herdr · ${input.phase}` },
          template: PHASE_TEMPLATE[input.phase] ?? "grey",
        },
        body: { elements },
      };
    },
    queue({ text, behavior, labels }) {
      return {
        schema: SCHEMA,
        header: { title: { tag: "plain_text", content: "herdr · 消息队列" }, template: "grey" },
        body: { elements: [
          md(text),
          md("**终端忙时，如何处理新消息？**"),
          {
            tag: "select_static", name: "send_behavior", width: "fill", initial_option: behavior,
            options: Object.entries(labels).map(([value, content]) => ({ value, text: { tag: "plain_text", content } })),
            behaviors: [{ type: "callback", value: { revision: ++revision, action: "set_behavior" } }],
          },
          ...navigation("queue"),
        ] },
      };
    },
    help({ commands }) {
      const home = [
        md("**终端** · 绑定后，普通文字会发送到当前终端。"),
        ...actionRows([nav("选择终端", "sessions", true), nav("当前状态", "status")]),
        md("**查看与管理**"),
        ...actionRows([nav("终端画面", "history"), nav("运行总览", "overview"),
          nav("消息队列", "queue"), nav("命令说明", "commands")]),
      ];
      return {
        schema: SCHEMA,
        header: { title: { tag: "plain_text", content: commands ? "herdr · 命令说明" : "herdr · 帮助" }, template: "grey" },
        body: { elements: !commands ? home : [
          // 一个块里写成列表：每个命令单独成块会在段落间拉出多余间距。
          md([
            "`/help` 打开帮助",
            "`/sessions` 选择终端",
            "`/close` 关闭当前终端",
            "`/new <名字>` 在当前项目下新建 workspace",
            "`/overview` 查看 herdr 与宿主机状态",
            "`/status` 查看当前终端",
            "`/behavior` 查看或切换忙时处置方式",
            "`/queue` 查看排队中的消息",
            "`/shell` 在宿主机上跑命令",
            "`/history` 查看终端画面",
            "`/history more` herdr 不提供更早记录",
          ].join("\n")),
          ...actionRows([nav("选择终端", "sessions"), nav("返回帮助", "help")]),
        ] },
      };
    },
    history({ terminal, workspace, messages, hasOlder, screen }) {
      const where = workspace ? ` · ${wsName(workspace)}` : "";
      const elements: Array<Record<string, unknown>> = [md(`**${displayTitle(terminal.title, "当前终端")}**\n${terminalMeta(terminal)}${where}`)];
      if (screen !== null) {
        elements.push(md("读不到对话记录，下面是终端画面的尾部。"));
        elements.push(...outputBlocks(screen.join("\n"), "（没有画面内容）"));
      }
      elements.push(...messageElements(messages));
      if (screen === null && !messages.length) elements.push(md("最近的对话记录里没有用户或助手消息。"));
      const value = { action: "history_page" };
      // 「更早」是主操作，放在第一个；没有更早时只留「回到最新」。画面没有可翻的，就不放按钮。
      if (screen === null) {
        elements.push(...actionRows([
          ...(hasOlder ? [button("更早", { latest: false, ...value }, "primary")] : []),
          button("回到最新", { latest: true, ...value }),
        ]));
      }
      elements.push(...navigation("history"));
      return {
        schema: SCHEMA,
        header: { title: { tag: "plain_text", content: "herdr · 终端历史（摘录）" }, template: "grey" },
        body: { elements },
      };
    },
    overview({ workspaces, currentPaneKey, boundWorktreeId, boundChatId, status }) {
      const { herdr, herdrError, host, pollOk, lastPollAt, truncated, processRssBytes } = status;
      const elements: Array<Record<string, unknown>> = [];

      // ── herdr ──
      elements.push(md("**herdr**"));
      if (herdr === null) {
        elements.push(md(`⚠️ 读不到状态：${oneLine(herdrError ?? "未知原因")}`));
      } else {
        elements.push(md(`${oneLine(herdr.version)} · 状态 ${oneLine(herdr.status)}`));
      }
      elements.push(md(pollOk
        ? `状态轮询：正常（${lastPollAt === null ? "—" : formatRelative(lastPollAt, now())}）`
        : "状态轮询：⚠️ 失败，下面的状态可能已过期，消息发不出去"));
      if (truncated) elements.push(md("⚠️ 列表不全：还有 workspace 没有列出。"));

      // ── 宿主 ──
      elements.push(md("**宿主机**"));
      const memUsed = host.totalMemBytes - host.freeMemBytes;
      const memPct = host.totalMemBytes > 0 ? Math.round((memUsed / host.totalMemBytes) * 100) : 0;
      elements.push(md([
        `${oneLine(host.hostname)} · ${oneLine(host.platform)} · ${host.cpuCount} 核`,
        `负载：${host.loadAvg.map((v) => v.toFixed(2)).join(" / ")}（1/5/15 分钟）`,
        `内存：${formatBytes(memUsed)} / ${formatBytes(host.totalMemBytes)}（${memPct}%）`,
        `开机：${formatDuration(host.uptimeSec * 1000)}`,
        `本进程内存：${formatBytes(processRssBytes)}`,
      ].join("\n")));

      // ── 终端 ──
      // 快照里只有 agent 行；普通 shell 终端要打开选择卡才看得到。
      const agents = workspaces.flatMap((w) => w.agents);
      const waiting = agents.filter((a) => needsUser(a.state));
      const running = agents.filter((a) => a.state === "working");
      elements.push(md("**终端**"));
      elements.push(md([
        `${agents.length} 个 agent`,
        waiting.length > 0 ? `**${waiting.length} 个待你处理**` : null,
        running.length > 0 ? `${running.length} 个运行中` : null,
      ].filter(Boolean).join(" · ")));
      // 需要你动手的排在最前面，其余按 workspace 分组。
      for (const w of workspaces) {
        for (const a of w.agents) if (needsUser(a.state)) elements.push(md(agentLine(w, a, currentPaneKey, true)));
      }
      for (const w of workspaces) {
        const rest = w.agents.filter((a) => !needsUser(a.state));
        const meta = [oneLine(w.projectName), oneLine(w.status), w.id === boundWorktreeId ? "**当前**" : null].filter(Boolean).join(" · ");
        elements.push(md(`**${wsName(w)}** · ${meta}`));
        for (const a of rest) elements.push(md(agentLine(w, a, currentPaneKey, false)));
      }
      if (workspaces.length === 0) elements.push(md("目前没有 workspace。"));
      else if (agents.length === 0) elements.push(md("目前没有打开的 agent。"));
      if (boundChatId === null) elements.push(md("尚未绑定终端；选择终端后才能发消息。"));

      elements.push(...navigation("overview"));
      // 有问题才用醒目色：待处理、herdr 读不到、轮询失败都算。
      const degraded = herdr === null || !pollOk;
      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: "herdr · 状态" },
          template: waiting.length > 0 || degraded ? "orange" : "grey",
        },
        body: { elements },
      };
    },
    shellResult(input) {
      const { job, output } = input;
      const running = job.endedAt === null;
      const failed = job.exitCode !== null && job.exitCode !== 0;
      // 配色只回答「成没成」：跑着是蓝，成功绿，非零退出红，没退出码是橙。
      const template = running ? "blue" : failed ? "red" : job.exitCode === null ? "orange" : "green";
      const state = running
        ? "运行中"
        : job.exitCode === null
          ? "已结束（没有退出码，可能被信号终止）"
          : `退出码 ${job.exitCode}`;
      const duration = formatDuration((job.endedAt ?? now()) - job.startedAt);
      const body = output.trim() === "" ? "（没有输出）" : output;
      return {
        schema: SCHEMA,
        header: { title: { tag: "plain_text", content: `herdr · shell #${job.id}` }, template },
        body: { elements: [
          md(`**${state}** · ${duration} · \`${oneLine(job.cwd)}\``),
          md(`\`\`\`\n${job.command}\n\`\`\``),
          ...outputBlocks(body, "（没有输出）"),
          ...(running ? [] : [md(`完整日志：\`${job.logPath}\``)]),
        ] },
      };
    },

    shellConfirm(input) {
      const { pending, connected } = input;
      return {
        schema: SCHEMA,
        header: { title: { tag: "plain_text", content: "herdr · 确认执行" }, template: "orange" },
        body: { elements: [
          md(`**${pending.risk}**\n命令不可恢复或影响面较大，确认后才会执行。`),
          md(`\`\`\`\n${pending.command}\n\`\`\``),
          md(`工作目录：\`${oneLine(pending.cwd)}\``),
          ...actionRows([
            button("执行", { action: "shell_confirm", id: pending.id }, "primary"),
            button("取消", { action: "shell_cancel", id: pending.id }),
          ]),
          ...(connected ? [] : [md("⚠️ herdr 未连接；shell 命令不经过 herdr，仍可执行。")]),
        ] },
      };
    },

    herdrSessionPicker(input) {
      const { sessions, workspaces, page, pickerRevision, currentSession, connected } = input;
      const totalPages = Math.max(1, Math.ceil(sessions.length / PAGE_SIZE));
      const safePage = Math.min(Math.max(0, page), totalPages - 1);
      const items = sessions.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);

      const elements: Array<Record<string, unknown>> = [];
      if (!connected) elements.push(md("⚠️ herdr 未连接，操作不可用"));
      else if (sessions.length === 0) elements.push(md("目前没有在跑的 herdr session。请先在宿主机上启动 herdr。"));

      for (const name of items) {
        const own = workspaces.filter((w) => w.session === name);
        const agents = own.flatMap((w) => w.agents);
        const running = agents.filter((a) => a.state === "working").length;
        const pending = agents.filter((a) => needsUser(a.state)).length;
        const meta = [
          `${own.length} 个 workspace`,
          running > 0 ? `${running} 运行中` : null,
          pending > 0 ? `⚠️ ${pending} 待处理` : null,
          name === currentSession ? "**当前**" : null,
        ].filter(Boolean).join(" · ");
        elements.push(splitRow(
          md(`**${oneLine(name)}**\n${meta}`),
          button("展开", { action: "select_session", session: name, pickerRevision }, "primary"),
        ));
      }

      const pager: Array<Record<string, unknown>> = [];
      if (safePage > 0) pager.push(button("上一页", { action: "page_agents", page: safePage - 1, pickerRevision }));
      if (safePage < totalPages - 1) pager.push(button("下一页", { action: "page_agents", page: safePage + 1, pickerRevision }));
      pager.push(button("刷新", { action: "page_agents", page: safePage, pickerRevision }));
      if (totalPages > 1) elements.push(md(`第 ${safePage + 1}/${totalPages} 页`));
      elements.push(...actionRows(pager));
      elements.push(...navigation("sessions"));

      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: "herdr · 选择 session" },
          template: connected ? "grey" : "orange",
        },
        body: { elements },
      };
    },

    workspacePicker(input) {
      const { session, workspaces, page, pickerRevision, currentWorktreeId, connected, truncated } = input;
      const totalPages = Math.max(1, Math.ceil(workspaces.length / PAGE_SIZE));
      const safePage = Math.min(Math.max(0, page), totalPages - 1);
      const items = workspaces.slice(safePage * PAGE_SIZE, safePage * PAGE_SIZE + PAGE_SIZE);

      const elements: Array<Record<string, unknown>> = [];
      if (!connected) elements.push(md("⚠️ herdr 未连接，操作不可用"));
      else if (workspaces.length === 0) elements.push(md("这个 session 里没有 workspace。请先在 herdr 里创建。"));

      for (const w of items) {
        const running = w.agents.filter((a) => a.state === "working").length;
        const pending = w.agents.filter((a) => needsUser(a.state)).length;
        // “当前”按绑定的 workspace 判断：绑定普通 shell 终端时，它不在 agent 行里。
        const meta = [
          w.projectName || null,
          oneLine(w.status),
          `${w.terminalCount} 个终端`,
          running > 0 ? `${running} 运行中` : null,
          pending > 0 ? `⚠️ ${pending} 待处理` : null,
          currentWorktreeId !== null && w.id === currentWorktreeId ? "**当前**" : null,
        ].filter(Boolean).join(" · ");
        elements.push(splitRow(
          md(`**${oneLine(w.name)}**\n${meta}`),
          button("展开", { action: "select_workspace", workspaceId: w.id, pickerRevision }, "primary"),
        ));
      }

      const pager: Array<Record<string, unknown>> = [];
      if (safePage > 0) pager.push(button("上一页", { action: "page_agents", page: safePage - 1, pickerRevision, session }));
      if (safePage < totalPages - 1) pager.push(button("下一页", { action: "page_agents", page: safePage + 1, pickerRevision, session }));
      pager.push(button("返回 session", { action: "back_sessions", pickerRevision }));
      pager.push(button("刷新", { action: "page_agents", page: safePage, pickerRevision, session }));
      if (totalPages > 1) elements.push(md(`第 ${safePage + 1}/${totalPages} 页`));
      elements.push(...actionRows(pager));
      elements.push(...navigation("sessions"));
      if (truncated) elements.push(md("⚠️ 列表不全：还有 workspace 没有列出。"));

      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: `herdr · 选择 workspace · ${oneLine(session)}` },
          template: connected ? "grey" : "orange",
        },
        body: { elements },
      };
    },

    sessionPicker(input) {
      const { workspace, terminals, pickerRevision, currentPaneKey, connected, truncated } = input;
      const elements: Array<Record<string, unknown>> = [
        md(`**${wsName(workspace)}**${workspace.projectName ? ` · ${oneLine(workspace.projectName)}` : ""}\n${terminals.length} 个终端`),
      ];
      if (terminals.length === 0) {
        elements.push(md("这个 workspace 下还没有终端。"));
      }
      for (const t of terminals) {
        const isCurrent = t.paneKey === currentPaneKey;
        // paneKey 放在 worktreeId 前面：SDK 按 value 前 128 个字符区分按钮，同一个 workspace 里的终端靠 paneKey 才分得开。
        const action = isCurrent
          ? md("当前")
          : t.handle === null
            ? md("暂不可选")
            : button("切换", { action: "select_terminal", paneKey: t.paneKey, pickerRevision, worktreeId: workspace.id }, "primary");
        elements.push(splitRow(md(terminalLine(t)), action));
      }
      elements.push(...actionRows([
        button("新开终端", { action: "new_terminal", worktreeId: workspace.id, pickerRevision }),
        button("启动 agent", { action: "launch_agent", worktreeId: workspace.id, pickerRevision }),
      ]));
      elements.push(...actionRows([
        button("返回 workspace", { action: "back_workspaces", pickerRevision, session: workspace.session }),
        button("刷新", { action: "refresh_agents", pickerRevision, workspaceId: workspace.id, session: workspace.session }),
      ]));
      elements.push(...navigation("sessions"));
      if (truncated) elements.push(md("⚠️ 列表不全：还有 workspace 没有列出。"));
      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: "herdr · 选择终端" },
          template: connected ? "grey" : "orange",
        },
        body: { elements },
      };
    },

    agentPicker({ workspace, agents, pickerRevision }) {
      const elements: Array<Record<string, unknown>> = [
        md(`在 **${oneLine(workspace.name)}** 里启动哪个 agent CLI？选定后会在 workspace 里新开一个终端运行它，并自动成为当前绑定。`),
      ];
      if (agents.length === 0) elements.push(md("这个 herdr 上还没有登记 agent CLI。请先在 herdr 里安装。"));
      for (const a of agents) {
        // agent 放在 worktreeId 前面：SDK 按 value 前 128 个字符区分按钮。
        elements.push(splitRow(
          md(`**${oneLine(a.name)}**\n\`${oneLine(a.id)}\``),
          button("选择", { action: "pick_agent_kind", agent: a.id, pickerRevision, worktreeId: workspace.id }, "primary"),
        ));
      }
      elements.push(...actionRows([
        button("返回 workspace", { action: "back_workspaces", pickerRevision, session: workspace.session }),
        button("返回终端", { action: "select_workspace", pickerRevision, workspaceId: workspace.id }),
      ]));
      elements.push(...actionRows([
        button("刷新", { action: "launch_agent", pickerRevision, worktreeId: workspace.id }),
        nav("返回帮助", "help"),
      ]));
      return {
        schema: SCHEMA,
        header: { title: { tag: "plain_text", content: "herdr · 启动 agent" }, template: "grey" },
        body: { elements },
      };
    },

    current({ terminal, workspace }) {
      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: "herdr · 当前终端" },
          template: "grey",
        },
        body: {
          elements: [
            md([
              `**${displayTitle(terminal.title, "当前终端")}**`,
              terminalMeta(terminal),
              workspace ? `workspace：${wsName(workspace)} · \`${oneLine(workspace.directory)}\`` : null,
            ].filter(Boolean).join("\n")),
            md("后续消息将发送到此终端。"),
            ...navigation("status"),
          ],
        },
      };
    },

    attention({ terminal, screen, expired, seq }) {
      const keyButtons = KEYPAD.map((key) => button(
        KEY_LABEL[key],
        // key 和 seq 放在 paneKey 前面：SDK 按 value 前 128 个字符区分两次点击，
        // 同一个键要能连按，所以每收到一次点击 seq 就变一次。
        { action: "send_key", key, seq, paneKey: terminal.paneKey, stateStartedAt: terminal.stateStartedAt },
        key === "enter" ? "primary" : "default",
      ));
      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: expired ? "herdr · 需要处理（已过期）" : "herdr · 需要处理" },
          template: expired ? "grey" : "orange",
        },
        body: {
          elements: [
            md(`**${displayTitle(terminal.title, "当前终端")}**\n${terminalMeta(terminal)}`),
            ...(expired ? [md("提示已经变化，这张卡上的按键不能再用了。请看最新的卡。")] : [md("终端在等人操作。按键会原样发到终端，先看清下面的画面再按；每按一次等卡片刷新后再按下一次：")]),
            screenBlock(screen, "（没有读到画面）"),
            ...(expired ? [] : actionRows(keyButtons)),
          ],
        },
      };
    },

    terminalEvent({ workspace, terminal, ended }) {
      return {
        schema: SCHEMA,
        header: {
          title: { tag: "plain_text", content: ended ? "herdr · 轮次已结束" : "herdr · 需要处理" },
          template: ended ? "blue" : "orange",
        },
        body: {
          elements: [
            md(`**${wsName(workspace)} · ${displayTitle(terminal.title, "终端")}**\n${terminalMeta(terminal)}\n${ended ? "轮次已结束。" : "终端在等人操作。"}`),
            // paneKey 放在 worktreeId 前面：SDK 按 value 前 128 个字符区分按钮。
            ...actionRows([button("切到这个终端", { action: "switch_terminal", paneKey: terminal.paneKey, worktreeId: workspace.id }, "primary")]),
          ],
        },
      };
    },
  };
}

const KEY_LABEL: Record<(typeof TERMINAL_KEYS)[number], string> = {
  "1": "1", "2": "2", "3": "3", "4": "4",
  up: "↑", down: "↓", tab: "Tab", enter: "Enter", esc: "Esc", y: "y", n: "n",
};
