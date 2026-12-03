export interface TerminalRef { worktreeId: string; paneKey: string; handle: string }

export type AgentState = "working" | "waiting" | "blocked" | "done";

export interface TerminalSummary {
  /** herdr 的 terminal_id，终端换 pane 也不变。 */
  paneKey: string;
  /**
   * herdr 下恒等于 terminal_id（与 paneKey 相同）：pane_id 会随 pane 换 workspace 而变、
   * server 重启后还会被复用，所以任何地方都不存 pane_id；适配层每次操作前从快照按 terminal_id 查当前 pane_id。
   * 不可选、不可发送时为 null。
   */
  handle: string | null;
  title: string;
  /** agent CLI 的种类；普通 shell 终端为 null。 */
  agent: string | null;
  /** 没有 agent 行时为 null。 */
  state: AgentState | null;
  stateStartedAt: number | null;
  /** herdr 不提供，恒为 null。 */
  lastAssistantMessage: string | null;
  /** herdr 不提供，恒为 null。 */
  tool: { name: string; input: string | null } | null;
  /** agent start 还在等 agent 就绪：state 为 working（按忙处理、消息排队），但不是一轮对话，不开回复卡。 */
  starting?: boolean;
  /** 终端此刻所在的 workspace；终端被拖到别的 workspace 后绑定靠它跟过去。 */
  worktreeId?: string;
}

export interface WorkspaceSummary {
  /** herdr 的 workspace id。 */
  id: string;
  name: string;
  projectName: string;
  repoId: string;
  /** /shell 的 cwd。 */
  directory: string;
  status: string;
  terminalCount: number;
  agents: TerminalSummary[];
}

export type SendResult =
  | { ok: true }
  /**
   * 确定没有送达：CLI 明确拒绝或请求没有发出。可以重试。
   * `prompt_blocked`：agent 正在等人处理提示，herdr 在写入任何字节之前就拒绝了，输入框没有被动过。
   */
  | { ok: false; reason: "not_connected" | "not_found" | "prompt_blocked" | "rejected"; detail?: string }
  /** 不能证明没有送达：超时、传输中断、输出无法解析、runtime_timeout。不得自动重发。 */
  | { ok: false; reason: "unknown"; detail?: string };

/** send 的 rejected 里适配层与会话约定的 detail：会话据此给出具体说明。 */
export const REJECT_AGENT_RUNNING = "an agent is running in this terminal";
export const REJECT_NO_AGENT = "no agent in this terminal";
export const REJECT_PROMPT_CHANGED = "prompt changed";

/** 键名白名单是信任边界：卡片 value 里的键名由 channel.ts 按这张表校验，不接受任意字节。 */
export const TERMINAL_KEYS = ["enter", "esc", "up", "down", "tab", "1", "2", "3", "4", "y", "n"] as const;
export type TerminalKey = (typeof TERMINAL_KEYS)[number];

export interface StatusChange { key: string; previous: TerminalSummary | null; next: TerminalSummary | null; worktreeId: string }

/**
 * 适配层的周期事件：成功带这一周期的变化列表；失败只有 seq。
 * seq 在周期开始时分配、单调递增；退避按“在此之后开始的成功周期”解除。
 */
export interface TickEvent {
  seq: number;
  ok: boolean;
  changes?: StatusChange[];
}

export interface StatusSnapshot {
  herdr: { version: string; status: string } | null; // herdr status
  herdrError: string | null;
  pollOk: boolean;
  lastPollAt: number | null;
  /** herdr 恒为 false。 */
  truncated: boolean;
  host: HostStatus;            // 沿用现有类型
  processRssBytes: number;
}

/** 绑定、队列、在途记录、状态事件共用的目标。 */
export type Target = { kind: "terminal"; worktreeId: string; paneKey: string; handle: string };

/** 队列、在途记录、状态事件、提醒去重的键：paneKey。 */
export function targetKey(target: Target): string {
  return target.paneKey;
}

// ───────── herdr 端口 ─────────
// 只暴露本项目用到的操作。适配层轮询快照，把相邻两份的差异变成事件。

export interface HerdrPort {
  /** 跑第一次轮询（基线）并开始循环。第一次失败也照常返回，isReady() 为 false。 */
  start(): Promise<void>;
  isReady(): boolean;
  /** 最新快照，不触发 CLI 调用。 */
  listWorkspaces(): WorkspaceSummary[];
  truncated(): boolean;
  /** 某个 workspace 下的全部终端，包含普通 shell 终端。 */
  listTerminals(worktreeId: string): Promise<TerminalSummary[]>;
  /** 立即轮询一次后返回该终端；不存在返回 null。按键前的核对用它。row.worktreeId 是它此刻所在的 workspace。 */
  getTerminalFresh(ref: TerminalRef): Promise<TerminalSummary | null>;
  /**
   * 发送文本并回车。as 由调用方按意图决定：agent 走 `agent prompt`（blocked 时写入前拒绝），
   * shell 走 `pane run`；适配层不自己判断终端当前有没有 agent。
   */
  send(ref: TerminalRef, text: string, as: "agent" | "shell"): Promise<SendResult>;
  /**
   * 发送一个按键，不回车。prompt：只在 agent 仍停在会话核对过的那个 blocked 提示上才发
   * （适配层记下的提示起点等于 stateStartedAt，且现看到的仍是它），否则 rejected（detail 为 REJECT_PROMPT_CHANGED）；
   * interrupt 是打断运行中的 agent 用的 Esc，不看提示。
   */
  sendKey(ref: TerminalRef, key: TerminalKey, expect: { kind: "prompt"; stateStartedAt: number | null } | { kind: "interrupt" }): Promise<SendResult>;
  /** 终端画面尾部若干行；handle 是 terminal_id，按最近一次快照取当前 pane，终端已不在时抛错。 */
  readScreen(handle: string, maxLines: number): Promise<string[]>;

  /**
   * 周期投递：每个轮询周期一次，成功带变化列表，失败只有 seq
   * （seq 在周期开始时分配；修改类调用触发的立即轮询也走这里，不触发同步回调）。
   */
  onTick(handler: (tick: TickEvent) => void): () => void;
  listInstalledAgents(): Promise<Array<{ id: string; name: string }>>;
  createTerminal(worktreeId: string): Promise<TerminalRef>;
  launchAgent(worktreeId: string, agent: string): Promise<TerminalRef>;
  /**
   * handle 是 terminal_id。not_found：终端已不在（视为已关闭）；unknown：超时或输出无法解析，
   * 不能证明关没关掉；not_connected：herdr 没连上；failed：herdr 明确拒绝。
   */
  closeTerminal(handle: string): Promise<{ ok: true } | { ok: false; reason: "not_found" | "unknown" | "not_connected" | "failed"; detail: string }>;
  /** 在该 workspace 所属仓库下创建 git worktree；不是 git 仓库时返回 ok: false。 */
  createWorkspace(worktreeId: string, name: string): Promise<{ ok: true; worktreeId: string } | { ok: false; detail: string }>;
  readStatus(): Promise<StatusSnapshot>;
  close(): Promise<void>;
}

// ───────── 绑定与轮次 ─────────

/** 回复卡的阶段。前三个表示轮次还在进行中。 */
export const PHASE = {
  WORKING: "处理中",
  TOOL: "正在使用工具",
  WAITING: "等待处理",
  DONE: "已完成",
  /** agent 行消失，这一轮不会再有结果。 */
  ENDED: "已结束",
} as const;

export interface ReplyView {
  title: string;
  phase: string;
  reason?: string;
  updatedAt: number;
  /** 轮次开始的时间；进行中显示已用时间。 */
  startedAt: number | null;
  /** 结束后的最终正文；进行中为空，画面另走 screen。 */
  text: string;
  incomplete: boolean;
  /** 快照里的当前工具。 */
  tool: { name: string; input: string | null } | null;
  /** 终端画面尾部；还没读过画面时为 null。 */
  screen: string[] | null;
}

/**
 * 会话控制器：channel 与装配的入口。全部入口只投递事件进执行器，真正的工作在步骤里做；
 * 步骤登记的效果完成后，结果作为事件回到执行器（见 server/executor.ts、server/state.ts）。
 */
export interface SessionController {
  /**
   * 投递一条文字：入执行器即返回，不等步骤（去重、命令解析、发送决策都在步骤里）。
   * handler 抛错等于消息凭空消失，所以这里也不抛。
   */
  handleText(msg: IncomingText): Promise<void>;
  /**
   * 投递一个卡片动作并等 toast：步骤能立即判定的当场 resolve；
   * 要等效果结果的（审批/提问、取消、按键、切换）在效果结束时 resolve。
   * channel 的 2.5 秒竞速不变：超时先回 loading，迟到结果体现在卡片上。
   */
  handleCardAction(evt: IncomingCardAction): Promise<CardResponse>;
  /** 投递启动事件（channel.start 之后）：核对磁盘上的绑定、报告遗留的在途记录。 */
  postStartup(): void;
  /** 适配层的周期投递（herdr.onTick 的接收端）。 */
  postTick(tick: TickEvent): void;
  /**
   * 测试与有序收尾用：队列排空、没有步骤在跑、派发的效果都已回投时完成。
   * 有永不完成的效果时它不会完成。
   */
  idle(): Promise<void>;
  /** 停止接收新事件，等当前步骤与已派发效果结束；未处理的事件丢弃。 */
  close(): Promise<void>;
}

export interface FeishuChannel {
  port: FeishuPort;
  /** 注册 message / cardAction 监听并 connect()。session 就绪后才会被调用。 */
  start(session: SessionController): Promise<void>;
  /** 注销监听并 disconnect()。必须幂等，重复调用不报错。 */
  stop(): Promise<void>;
}

export interface SessionDeps {
  ownerOpenId: string;
  store: Store;
  herdr: HerdrPort;
  feishu: FeishuPort;
  cards: CardBuilders;
  /** 执行宿主机命令。与 herdr 无关，所以单独注入。 */
  shell: ShellPort;
  /** 未绑定终端或拿不到目录时的默认工作目录。 */
  defaultCwd: string;
  /** 后台任务的结果轮询周期，默认 2 秒。测试用它把等待压到毫秒级。 */
  shellPollMs?: number;
  /** 回复卡写协调器的节流间隔，默认 1 秒。测试用它压到毫秒级。 */
  cardWriteIntervalMs?: number;
  /** 测试注入时钟。 */
  now?: () => number;
}

export interface HistoryMessage {
  role: "user" | "assistant";
  text: string;
  /** 这条消息里调用的工具名。 */
  tools: string[];
}

export interface Binding {
  chatId: string;
  openId: string;
  target: Target | null;
  /** 每次成功切换 +1，用于并发检查。 */
  bindingRevision: number;
  pickerMessageId: string | null;
  /** 每次发出新的选择卡 +1；点旧卡时把它认作当前选择卡。 */
  pickerRevision: number;
  /** 选择卡当前停在哪一层：null = workspace 列表，否则是展开中的 workspace。刷新时留在原层。 */
  pickerWorkspaceId: string | null;
}

/** claimed: 已占位未发送；accepted: herdr 已受理；rejected: herdr 明确拒绝；unknown: 结果不确定，禁止自动重发。 */
export type DeliveryState = "claimed" | "accepted" | "rejected" | "unknown";

export interface NotifiedMarker {
  /** `${paneKey}:${state}:${stateStartedAt}` */
  key: string;
  at: number;
}

/** 去重记录的容量上限；内存与落盘用同一个值，避免只在写文件时裁剪。 */
export const RECORD_LIMIT = 500;

/** 持久化的全部内容。不得包含 transcript、终端画面、密码、App Secret。 */
export interface PersistedState {
  version: 3;
  binding: Binding | null;
  /** messageId → 投递状态；有上限，超出时丢弃最旧的。 */
  deliveries: Record<string, { state: DeliveryState; at: number }>;
  /** 已发送过通知的幂等键；有上限。 */
  notified: NotifiedMarker[];
  /**
   * 排队等本轮结束后再发的消息，按终端的 paneKey 分组、先进先出。
   * herdr 没有“队列”这个概念，所以队列由本进程管理并持久化。
   */
  queue: Record<string, QueuedMessage[]>;
  /**
   * 已经从队首取出、正在发送、结果还没落盘的那一条，按 paneKey 分组。
   * 发送前先把它移出 queue 并落盘：进程在这里退出，重启后才不会把同一条再发一遍。
   */
  inFlight: Record<string, QueuedMessage>;
  /**
   * 终端忙时新消息怎么处理。steer：直接发送；interrupt：先发 Esc 再发；
   * queue：等本轮结束后再发。持久化，重启后保持用户的选择。
   */
  sendBehavior: SendBehavior;
  /** 后台 shell 任务，最新在后。进程与本进程解耦，记录持久化，重启后继续跟进。 */
  shellJobs: ShellJob[];
  /** 等待二次确认的命令；同一时刻最多一条。 */
  shellPending: PendingShellCommand | null;
}

/**
 * 一条后台 shell 任务。命令一旦启动就与本进程解耦：日志和退出码都写在文件里，
 * 所以重启后仍能判定它是死是活、并补发结果。
 */
export interface ShellJob {
  id: string;
  command: string;
  /** 实际工作目录。命令可以自己 cd 到别处。 */
  cwd: string;
  /** 发起它的聊天，结果回到这里。 */
  chatId: string;
  startedAt: number;
  /** null 表示还没结束。 */
  endedAt: number | null;
  /** 退出码；进程被杀或没写出退出码时为 null。 */
  exitCode: number | null;
  /** 进程 pid。detached 启动，用进程组 id 判断存活。 */
  pid: number | null;
  logPath: string;
  /** 结果是否已经推送过，避免重启后重复通知。 */
  notified: boolean;
}

/** 命中危险模式后暂存，等用户点确认。 */
export interface PendingShellCommand {
  id: string;
  command: string;
  cwd: string;
  chatId: string;
  /** 命中的风险标签，展示在确认卡上。 */
  risk: string;
  at: number;
}

/** 最多保留多少条 shell 任务记录。 */
export const SHELL_JOB_LIMIT = 20;

/**
 * 执行宿主机命令的端口。故意不放进 HerdrPort：这条路径与 herdr 无关，
 * 是本进程自己开进程，混在一起会让「端口只暴露 herdr 操作」这条约束失效。
 */
export interface ShellPort {
  /** 启动一条后台命令，立刻返回任务记录。 */
  start(input: { id: string; command: string; cwd: string; chatId: string }): Promise<ShellJob>;
  /** 补全任务的终态：读退出码文件，或判断进程已消失。已结束则原样返回。 */
  poll(job: ShellJob): Promise<ShellJob>;
  /** 日志尾部；超出 maxChars 时从尾部截断并注明。 */
  readTail(job: ShellJob, maxChars: number): Promise<string>;
  /** 结束整个进程组。 */
  kill(job: ShellJob): Promise<void>;
}

/** 命令与宿主机交互的方式。 */
export interface ShellConfig {
  /** 用哪个 shell 跑 -c。默认取本进程环境里的 $SHELL。 */
  shell: string;
  /** 日志与退出码文件的目录。 */
  jobsDir: string;
}

/** 终端忙时新消息的处置方式。interrupt 是否真的打断当前轮次取决于 CLI。 */
export type SendBehavior = "steer" | "interrupt" | "queue";

/** 一条排队中的消息。真正发出时是普通发送：那时轮次已经结束。 */
export interface QueuedMessage {
  id: string;
  text: string;
  /** 入队时间，用于展示与排序。 */
  at: number;
  /**
   * 入队时这条消息是发给 agent 的（终端当下有 agent 行）。采纳一个已经没有 agent
   * 行的终端时，只丢弃这类消息，不把它们当 shell 命令敲进去；明确为 false 的是普通 shell
   * 上排队的命令，照常出队。旧状态文件没有这个字段：按 true 处理（宁可丢弃并告知，
   * 也不把它敲进 shell）。
   */
  forAgent?: boolean;
}

/** 每个终端的队列长度上限：排太多说明用错了地方，早报错比默默堆积好。 */
export const QUEUE_LIMIT_PER_TERMINAL = 20;

export function emptyState(): PersistedState {
  return {
    version: 3,
    binding: null,
    deliveries: {},
    notified: [],
    queue: {},
    inFlight: {},
    sendBehavior: "queue",
    shellJobs: [],
    shellPending: null,
  };
}

export interface Store {
  /** 文件不存在 → emptyState()。文件损坏 → 抛 StoreCorruptError，不得静默覆盖。 */
  load(): Promise<PersistedState>;
  /** 临时文件写入 + rename，原子。 */
  save(state: PersistedState): Promise<void>;
}

export class StoreCorruptError extends Error {
  constructor(
    readonly path: string,
    cause?: unknown,
  ) {
    super(`state file is corrupt: ${path}`, { cause });
    this.name = "StoreCorruptError";
  }
}

/** 宿主机状态：本进程与 herdr 同机，直接读本机即可。 */
export interface HostStatus {
  hostname: string;
  platform: string;
  cpuCount: number;
  loadAvg: [number, number, number];
  totalMemBytes: number;
  freeMemBytes: number;
  uptimeSec: number;
}

// ───────── 飞书端口 ─────────
// 只表达本项目需要的发送与更新，不做通用 Channel Adapter。

export type FeishuCard = Record<string, unknown>;

export interface FeishuPort {
  sendText(chatId: string, text: string): Promise<void>;
  /** 返回新卡片的 messageId，供 pickerMessageId 使用。 */
  sendCard(chatId: string, card: FeishuCard): Promise<string>;
  updateCard(messageId: string, card: FeishuCard): Promise<void>;
}

// ───────── 卡片构造器（cards.ts 实现；session.ts / notifications.ts 注入使用，测试用 fake）─────────
// 所有按钮 value 只带指示性字段（action / paneKey / worktreeId / stateStartedAt / revision），服务端必须重新校验。

export interface CardBuilders {
  reply(input: ReplyView): FeishuCard;
  help(input: { commands: boolean }): FeishuCard;
  /** 终端历史：screen 是终端画面尾部。 */
  history(input: { terminal: TerminalSummary; workspace: WorkspaceSummary | null; messages: HistoryMessage[]; hasOlder: boolean; screen: string[] | null }): FeishuCard;
  /** 一屏状态：herdr、宿主机、全部 workspace 与 agent。不改变绑定。 */
  overview(input: {
    workspaces: WorkspaceSummary[];
    currentPaneKey: string | null;
    boundWorktreeId: string | null;
    boundChatId: string | null;
    status: StatusSnapshot;
  }): FeishuCard;
  /** shell 任务的输出。结果本身是卡片，不是一段裸文本。 */
  shellResult(input: { job: ShellJob; output: string }): FeishuCard;
  /** 危险命令的二次确认：把完整命令和风险一起摆出来。 */
  shellConfirm(input: { pending: PendingShellCommand; connected: boolean }): FeishuCard;
  /** 第一层：选 workspace。 */
  workspacePicker(input: {
    workspaces: WorkspaceSummary[];
    page: number;
    pickerRevision: number;
    currentWorktreeId: string | null;
    connected: boolean;
    truncated: boolean;
  }): FeishuCard;
  /** 第二层：某个 workspace 下的终端，带“新开终端”“启动 agent”两个按钮。 */
  sessionPicker(input: {
    workspace: WorkspaceSummary;
    terminals: TerminalSummary[];
    pickerRevision: number;
    currentPaneKey: string | null;
    connected: boolean;
    truncated: boolean;
  }): FeishuCard;
  /** 点了“启动 agent”之后：在这个 workspace 里启动哪个 agent CLI。 */
  agentPicker(input: { workspace: WorkspaceSummary; agents: Array<{ id: string; name: string }>; pickerRevision: number }): FeishuCard;
  current(input: { terminal: TerminalSummary; workspace: WorkspaceSummary | null }): FeishuCard;
  /** 未绑定终端的短卡：轮次已结束，或者在等人操作，带“切到这个终端”按钮。 */
  terminalEvent(input: { workspace: Pick<WorkspaceSummary, "id" | "name">; terminal: TerminalSummary; ended: boolean }): FeishuCard;
  /**
   * 需要处理卡：终端画面加按键按钮；expired 为 true 时去掉按钮。
   * seq 进到每个按钮的 value 里：SDK 按 value 的前 128 个字符去重，seq 不变的话同一个键在这张卡上只能按一次。
   */
  attention(input: { terminal: TerminalSummary; screen: string[]; expired: boolean; seq: number }): FeishuCard;
}

// ───────── 卡片动作（channel.ts 解析后交给 session.ts）─────────
// value 里的 paneKey / stateStartedAt / revision 只是待校验的指示，不是信任凭据。

export type CardAction =
  | { action: "navigate"; destination: "sessions" | "status" | "overview" | "history" | "help" | "commands" }
  | { action: "history_page"; latest: boolean }
  | { action: "select_workspace"; workspaceId: string; pickerRevision: number }
  | { action: "back_workspaces"; pickerRevision: number }
  | { action: "shell_confirm"; id: string }
  | { action: "shell_cancel"; id: string }
  | { action: "select_terminal"; worktreeId: string; paneKey: string; pickerRevision: number }
  /** workspaceId：终端列表卡带上，旧卡刷新时仍停在这个 workspace 的终端列表。 */
  | { action: "refresh_agents"; pickerRevision: number; workspaceId?: string }
  | { action: "page_agents"; page: number; pickerRevision: number }
  | { action: "send_key"; paneKey: string; stateStartedAt: number; key: TerminalKey }
  /** workspaceName：卡上画的 workspace 名；herdr 重启后 id 会重排，名字对不上就不创建。旧卡没有它。 */
  | { action: "new_terminal"; worktreeId: string; workspaceName?: string; pickerRevision: number }
  | { action: "launch_agent"; worktreeId: string; workspaceName?: string; pickerRevision: number }
  | { action: "pick_agent_kind"; worktreeId: string; workspaceName?: string; agent: string; pickerRevision: number }
  | { action: "switch_terminal"; worktreeId: string; paneKey: string };

/** channel 已完成鉴权、私聊及消息类型校验。 */
export interface IncomingText {
  messageId: string;
  chatId: string;
  text: string;
}

export interface IncomingCardAction {
  messageId: string;
  chatId: string;
  action: CardAction;
}

/** 卡片点击的同步响应：必须在 3 秒内由 channel.ts 返回，耗时工作放后台。 */
export type ToastType = "success" | "info" | "error" | "warning" | "loading";
// type 而非 interface：SDK 的 CardActionResponse 是 Record<string, unknown>，interface 没有索引签名，赋不过去。
export type CardResponse = { toast: { type: ToastType; content: string } };

// ───────── 配置（index.server.ts 读取后注入）─────────

export interface BridgeConfig {
  feishuAppId: string;
  feishuAppSecret: string;
  /** 省略时为国内 Feishu；"lark" 为国际版；其余按完整 URL 处理。 */
  feishuDomain?: string;
  ownerOpenId: string;
  /** herdr CLI 的路径或命令名（经 PATH 解析）。 */
  herdrCli: string;
  stateFile: string;
}
