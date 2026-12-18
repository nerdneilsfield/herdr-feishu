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
  /** `session/workspace_id`：不同 herdr session 的 workspace_id 会重名。 */
  id: string;
  /** 它所在的 herdr session 名。 */
  session: string;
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
  /** 最新一轮在跑的 herdr session 名，不触发 CLI 调用。 */
  listSessions(): string[];
  /** 最新快照，不触发 CLI 调用。全部 session 的 workspace。 */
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

  onChange(handler: (change: StatusChange) => void): () => void;
  /**
   * 每个**成功的**轮询周期调用一次，先于这个周期的变化事件（失败的轮询不调用：
   * 回复卡读画面、未观察到的发送收尾都按它计数，把失败的轮询算进去会提前收尾）。
   */
  onPoll(handler: () => void): () => void;
  /** worktreeId 决定问哪个 herdr session。 */
  listInstalledAgents(worktreeId: string): Promise<Array<{ id: string; name: string }>>;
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

export interface BindingScope {
  readonly target: Target;
  readonly chatId: string;
}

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
  /** 进行中的回复卡才有：当前是否实时刷新。有它时卡上带“刷新”和切换按钮。 */
  live?: boolean;
}

/**
 * 绑定终端的忙闲与回复卡。herdr 没有 turnId，轮次何时开始、何时结束规则都在实现里；
 * session 和 notifications 只问它。
 */
export interface LiveReplies {
  bind(scope: BindingScope | null): void;
  /** 终端有 agent，且正在 working（含启动中），或本进程刚发出、快照还没观察到。blocked 不算忙。 */
  isBusy(scope: BindingScope | null): boolean;
  /** 调用 CLI 发送**之前**登记这条消息：send 返回前会先轮询一次，回来再登记就晚了。 */
  markSent(scope: BindingScope): void;
  /** 撤销 markSent：这次发送确定没送达，不会开新轮次。unknown 不撤销。 */
  unmarkSent(scope: BindingScope): void;
  /** 绑定终端的那一行变了；next 为 null 表示行消失。别的终端的变化被忽略。 */
  apply(change: StatusChange): void;
  /** 每个轮询周期一次：读画面，推进未观察到的发送。 */
  poll(): Promise<void>;
  /** 需要处理卡上刚收到一次点击：给那张卡的按钮换一组 value。 */
  rotateKeys(scope: BindingScope): void;
  /**
   * 按下键之后重新读终端画面，用新的 seq 和新画面更新需要处理卡；返回的 Promise 在写完卡之后
   * （或过期/被换掉时）完成。session 在卡片回调里 await 它。
   */
  refreshAttention(scope: BindingScope): Promise<void>;
  /** 切换实时刷新：关掉后进行中的回复卡只在建卡、点“刷新”和轮次结束时更新。 */
  setLive(live: boolean): void;
  /** 回复卡上的“刷新”：messageId 是本轮进行中的回复卡时重读画面并更新，返回 true；否则返回 false。 */
  refreshReply(messageId: string): boolean;
  close(): void;
}

/** channel 与装配的入口。 */
export interface SessionController {
  /** 必须快速返回，不得等待 Agent turn。回复通过 FeishuPort 发出。 */
  handleText(msg: IncomingText): Promise<void>;
  /** 同步给出即时 toast；耗时处理自行放后台，完成后用 FeishuPort.updateCard 写回。 */
  handleCardAction(evt: IncomingCardAction): Promise<CardResponse>;
  liveReplies: LiveReplies;
  /**
   * 飞书连上之后调用：核对上次绑定的终端是否还在，开始跟进它，推进队列。
   * herdr 还没有一份成功的快照时什么都不做，下一次轮询再试；只真正执行一次。
   */
  startup(): Promise<void>;
  /**
   * 每个成功的轮询周期调用一次：绑定终端空闲（不忙、state 为 done）且队列非空时推进一次。
   * 切走再切回、核对失败、队首被拒之后，队列靠它自己继续走。
   */
  pumpQueue(): void;
  currentScope(): BindingScope | null;
  /** 绑定目标的 targetKey（paneKey），不看是否正在切换。通知用它判断一个终端是不是绑定的那个。 */
  boundTargetKey(): string | null;
  /** 绑定所在的聊天；所有者还没跟机器人说过话时为 null。未绑定终端的提醒发到这里。 */
  boundChatId(): string | null;
  /** 通知幂等记录。返回 true 表示首次（应当发送），false 表示已处理过。 */
  markNotified(key: string): Promise<boolean>;
  /** 停止接收新事务并等待在途写盘完成。 */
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
  /** 测试注入时钟。 */
  now?: () => number;
}

export interface NotificationDeps {
  /** session 尚未就绪时返回 null，此时事件直接忽略。 */
  session: () => SessionController | null;
  feishu: FeishuPort;
  cards: CardBuilders;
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
  /** 每次发出新的选择卡 +1；只用来在按钮 value 里区分卡，不用来拒绝旧卡。 */
  pickerRevision: number;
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
  /** 回复卡是否实时刷新；false 时只在点“刷新”和轮次结束时更新。全局，持久化。 */
  liveRefresh: boolean;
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
    liveRefresh: true,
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
  queue(input: { text: string; behavior: SendBehavior; labels: Record<SendBehavior, string> }): FeishuCard;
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
  /** 第一层：选 herdr session。workspaces 是全部 session 的，用来算每个 session 的计数。 */
  herdrSessionPicker(input: {
    sessions: string[];
    workspaces: WorkspaceSummary[];
    page: number;
    pickerRevision: number;
    currentSession: string | null;
    connected: boolean;
  }): FeishuCard;
  /** 第二层：选某个 session 里的 workspace。workspaces 只含这个 session 的。 */
  workspacePicker(input: {
    session: string;
    workspaces: WorkspaceSummary[];
    page: number;
    pickerRevision: number;
    currentWorktreeId: string | null;
    connected: boolean;
    truncated: boolean;
  }): FeishuCard;
  /** 第三层：某个 workspace 下的终端，带“新开终端”“启动 agent”两个按钮。 */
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
  terminalEvent(input: { workspace: Pick<WorkspaceSummary, "id" | "name" | "session">; terminal: TerminalSummary; ended: boolean }): FeishuCard;
  /**
   * 需要处理卡：终端画面加按键按钮；expired 为 true 时去掉按钮。
   * seq 进到每个按钮的 value 里：SDK 按 value 的前 128 个字符去重，seq 不变的话同一个键在这张卡上只能按一次。
   */
  attention(input: { terminal: TerminalSummary; screen: string[]; expired: boolean; seq: number }): FeishuCard;
}

// ───────── 卡片动作（channel.ts 解析后交给 session.ts）─────────
// value 里的 paneKey / stateStartedAt / revision 只是待校验的指示，不是信任凭据。

export type CardAction =
  | { action: "set_behavior"; behavior: SendBehavior }
  | { action: "navigate"; destination: "sessions" | "status" | "overview" | "history" | "help" | "commands" | "queue" }
  | { action: "history_page"; latest: boolean }
  | { action: "reply_refresh" }
  | { action: "reply_live"; live: boolean }
  | { action: "select_session"; session: string; pickerRevision: number }
  | { action: "back_sessions"; pickerRevision: number }
  | { action: "select_workspace"; workspaceId: string; pickerRevision: number }
  /** session 缺省（0.2.0 及更早的旧卡）时回到 session 列表。 */
  | { action: "back_workspaces"; pickerRevision: number; session?: string }
  | { action: "shell_confirm"; id: string }
  | { action: "shell_cancel"; id: string }
  | { action: "select_terminal"; worktreeId: string; paneKey: string; pickerRevision: number }
  /** 卡上带着它所在的层：workspaceId → 终端列表，session → workspace 列表，都没有 → session 列表。 */
  | { action: "refresh_agents"; pickerRevision: number; workspaceId?: string; session?: string }
  | { action: "page_agents"; page: number; pickerRevision: number; session?: string }
  | { action: "send_key"; paneKey: string; stateStartedAt: number; key: TerminalKey }
  | { action: "new_terminal"; worktreeId: string; pickerRevision: number }
  | { action: "launch_agent"; worktreeId: string; pickerRevision: number }
  | { action: "pick_agent_kind"; worktreeId: string; agent: string; pickerRevision: number }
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
export type CardResponse = { card?: { type: "raw"; data: FeishuCard }; toast: { type: ToastType; content: string } };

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
