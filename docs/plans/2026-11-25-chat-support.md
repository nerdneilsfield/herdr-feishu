# 支持 Orca Chat 形态：设计与实施计划

Plan readiness: ready（第二版，2026-11-25）。第一版（`061efe4`）经两位外部审阅，问题已并入，见文末“审阅处理”。T0 在真实 orcad 上的实测已完成，结论写进 T0 的 Evidence，并按实测修正了“事实依据”与“设计”里不符的章节；下一步 T1。

## 目标与范围

在现有终端形态之外，支持 Orca 的 Chat 形态（Orca 托管的结构化 agent 会话）。飞书里能：在选择卡上看到并选中 Chat；发消息；看回复卡（助手文本和工具调用）；在审批卡上点 Orca 给的选项；在提问卡上点选项；在回复卡上取消当前回合；看历史；启动新 Chat；关闭 Chat；未绑定的 Chat 完成或需要处理时收到提醒并一键切过去。终端形态的现有行为不变，包括不新增会拦截文字的命令。

用户的决定（2026-11-25）：两种形态都支持；Chat 走“CLI + 直连 `orcad` Unix socket 的 `agentSession.*` RPC”，接受协议无文档、随 Orca 版本变化的风险。

不做：改权限模式；多问题、多选、自由文本的提问作答（提示去 Orca 回答）；流式订阅；其他 host 上的会话；直连创建会话（启动用 CLI）；改名。

Authorization：implementation。

## 事实依据

- 调研报告 `/tmp/orca-chat-research.md`（本机 Orca 1.4.268 实测），探测脚本 `/tmp/orca-chat-probe/`，T0 的探测与录音在 `/tmp/orca-chat-t0/`（`p1`–`p8`、`rec/`）。
- 两位审阅者对 Orca 源码（检出 1.4.214）的核对，本计划引用的源码位置均来自审阅意见，T0 在 1.4.268 上复核。

### RPC 传输

- 元数据文件 `<userData>/orca-runtime.json`：`transports[kind=unix].endpoint`、`authToken`、`runtimeId`、`pid`。`<userData>` 取 `ORCA_USER_DATA_PATH`，未设置时取 `~/.orca`：本项目默认使用的 CLI `~/.orca/cli/bin/orca-ide` 就是一个把 `ORCA_USER_DATA_PATH` 设为 `~/.orca` 的包装脚本，两者保持一致。新增可选环境变量 `ORCA_USER_DATA_PATH` 覆盖它。
- 每个请求开一个连接，写一行 `{id, authToken, method, params}`。服务端对慢请求每 10 秒写一行 `{"_keepalive":true}`（`orca/src/main/runtime/rpc/transports/unix-socket-transport.ts:200-210`），客户端要循环读行、跳过心跳、只接受 `id` 相同的那一行作为响应，然后关闭。提前断开会让服务端中止请求。
- 方法不存在的错误码是 `method_not_found`（`orca/src/main/runtime/rpc/dispatch/rpc-request-admission-prologue.ts:50-54`）。
- 不支持流式订阅，只能轮询。

### 写操作

- `send`、`cancel`、`respondToApproval`、`respondToQuestion` 带 `envelope: { sessionId, clientOperationId, expectedRuntimeFence, payloadFingerprint }`。`clientOperationId` 为 `<毫秒时间戳>-<32 位 hex>`；`payloadFingerprint` 为 `{method, sessionId, fields}` 递归排序键、丢弃 undefined 后的 JSON 的 sha256；审批与提问的 method 写成 `agentSession.respondTo:approval`、`agentSession.respondTo:question`。`expectedRuntimeFence` 在服务端被忽略（审阅者引 `agent-session-mutation-envelope.ts:66`），只需是正整数，不能用来防旧卡。
- **`close` 不带 envelope**，参数严格为 `{ sessionId }`（`structured-agent-session-close-method.ts:19-23`）。
- 写操作的结果有两层：外层 RPC 的 `ok`，以及外层成功时内层 `result.value`；内层业务拒绝是 `{ ok: false, refusal: { code, details, message } }`（`structured-agent-session-mutation-admission.ts:88-99,218-226`）。T0 实测（1.4.268）：会话不存在时写操作是外层 `ok:true` + 内层 `refusal.code = "agent_session_ownership_unknown"`（`details.reason: "sessionNotAttached"`），已关闭、没有活的 owner 时同码、`reason: "noLiveOwner"`；读操作没有内层，是外层错误 `agent_session_identity_required`（`error.data.refusal.details.reason: "recordMissing"`）。其余已知码：`agent_session_operation_conflict`（`fingerprintMismatch` 指纹不匹配、`operationIdReused`、`operationIdInvalid`）、`agent_session_item_revision_stale`（`details.reason: "promptMoved"`）、`agent_session_already_resolved`（`promptAlreadyResolved`）、`agent_session_operation_invalid`（`promptGone`、`optionRejected`）。取消成功时 `result.value` 带 `cancelled`：对当前回合为 `true`，对不存在或已结束的回合、以及空闲时不带 `turnId`，一律 `cancelled:false`，不报错。
- `cancel` 接受可选 `turnId`，只取消该回合（`structured-agent-session-params.ts:133-137`），`turnId` 进指纹的 fields。
- `send` 在写入 journal 后就返回，`submission.dispatchState` 可能还是 `pending`（`structured-agent-session-send-compatibility.ts:36-45`），返回不代表回合已开始。返回的 `result.value` 是 `{ submission }`（正常发出）或 `{ queued: { messageId, position, state } }`（回合进行中）。T0 实测：回合进行中不带 `delivery` 的 `send` 会被当成 steer 注入当前回合（消息成为当前回合里的用户条目），带 `delivery:"queue-if-active"` 才进 `queuedMessages` 等当前回合结束后另起一条；空闲时带不带都一样立刻发出。

### 读操作

- `history({ sessionId, direction: "tail", limit })`：`limit` 1–200，`direction` 取 `tail`/`before`/`after`。响应是 `result.page`，含 `working`、`queuedMessages`、`actionablePromptIds`、`latestTurn`、`items[]`、`submissions`、`hasOlder`。`latestTurn` 形如 `{ itemId, observedAt, turn: { turnId, state, outcome, … } }`（`agent-session-wire.ts:43-50`），`/clear` 后为 null。条目有 `itemId`、`revision`、`turnScope`；子 agent 的条目带 `agentId`。
- `turn.state` 取值是 `running`/`completed`/`interrupted`/`unverifiable`（`agent-session-journal-types.ts` 的 `AGENT_JOURNAL_TURN_LIFECYCLE_STATES`；T0 实测到前三个），`turn.outcome` 是 `success`/`failure`/`cancellation`/`superseded`（T0 实测到 `success`、`cancellation`）。没有 `failed` 这个状态——失败是 `completed` + `outcome:"failure"`；终态就是 `state !== "running"`。
- 条目属于哪个回合看 `turnScope`：`turnScope.kind === "turn"` 且 `turnScope.turnItemId === latestTurn.itemId` 的条目属于该回合，用户消息一般是 `turnScope.kind === "thread"`。条目本身不带 `turnId`（只有 `turn` 条目的 `body.turnId`）；找某一回合的助手正文按 `turnItemId` 匹配。
- `currentRequests({ sessionId, version, cursor })`：把待处理请求的 JSON 按 UTF-16 单元分片，T0 实测边界是 24576（第一片 `nextCursor` 为 24576，最后一片为 null）。先用随机 uuid 起步，第一次回 `restart:true` 和新 `marker`，再带 `marker.version` 循环读到 `nextCursor === null` 并拼接；中途列表变化或带旧 version 也会返回 `restart: true` 和新 `marker`，要用新 version 从头读（`agent-session-current-requests.ts:26,65-83`）。
- 审批 item：`body.kind:"approval"`、`toolName`、`description`、`detail`、`options:[{id, label, intent}]`、`revision`。提问 item：`body.kind:"question"`、`questions[{id, question, multiSelect, options[{id, label}]}]`，应答 `answers:[{questionId, optionIds}]`。
- 1.4.268 没有 `agentSession.availability`（外层 `method_not_found`，T0 实测）；`agentSession.subscribeAvailability` 回 `method_not_supported`（需要流式传输）。无副作用的可用性探测改用 `agentSession.agents`（无参、只读；多一个键就 `invalid_argument`），按 1.4.268 实测返回注册的 agent 与能力。`history` 会拉起 structured session host，不适合当探测用。

### CLI

- `agent launch --agent=<id> --surface chat --worktree=id:<id> --json` 返回 `outcome.kind:"structured"`、`outcome.sessionId`。**不带 `--prompt` 也能启动空 Chat**（T0 实测，退出码 0）。开不了 Chat 的 agent（如 claude-agent-teams、cline）报 `agent_launch_surface_unavailable`、退出码 1，创建任何东西之前就被拒（`agent-launch-mode.ts:285`）；agent 名不存在报 `invalid_argument`。只读的能力查询是 `agentSession.createSupport`，返回 `{supported, reason}`（claude/codex/opencode 为 true）。
- `worktree ps --json` 的 Chat 行：`address:"orca_session_id:<id>"`、`orcaSessionId`、`state`、`agentType`、`conversationName`、`lastAssistantMessage`，运行中有 `structuredHostOwned:true`（取消之后 `interrupted:true`、没有 `structuredHostOwned`）。隐藏 workspace 或 Chat 标签会让行消失；T0 另测得：不带 `--prompt` 启动、还没发过消息的 Chat 也不在行里（20 秒内都没出现），发出第一条消息后才出现，而 `agent show <id>` 对它仍返回 `{kind:"chat", places:[]}`。所以行消失既可能是隐藏，也可能是刚建还没用。
- `agent read <id> --json` 在 RPC 不可用时用来读文本历史。

## 设计

### 目标类型与持久状态

```ts
type Target =
  | { kind: "terminal"; worktreeId: string; paneKey: string; handle: string }
  | { kind: "chat"; worktreeId: string; sessionId: string };
```

`targetKey(t)`：终端是 `paneKey`，Chat 是 `chat:<sessionId>`。队列、在途记录、状态事件、提醒去重用这个键。飞书消息的投递去重（`deliveries`）仍以飞书 `messageId` 为键，不变。

`PersistedState.version` 升到 3。迁移：用版本 2 的 schema 读入（`inFlight` 缺失默认为 `{}`；`binding` 和 `binding.target` 可以为 null），非空的 `binding.target` 补上 `kind: "terminal"`，其余原样保留，`version` 改为 3。`emptyState()`、`trimState()` 和 schema 里写死的版本号都改成 3。版本 1 仍拒绝。

### RPC 客户端

新增 `server/orca-rpc.ts`，只做传输：每次调用读一次元数据文件（`orcad` 重启后 endpoint、token、`runtimeId` 会变），连接，写请求，按上文规则读响应，带超时。写操作生成 `clientOperationId` 和指纹（`node:crypto`）。返回 `{ ok: true, result } | { ok: false, code, message, kind }`，其中 `kind` 区分 `unreachable`（读不到元数据、连接失败、超时）、`incompatible`（`method_not_found`、`invalid_argument`、鉴权失败）、`error`（其他服务端错误）。

`authToken` 只存在于这个文件的局部变量里：

- 读元数据时 `JSON.parse` 失败、文件缺字段，一律抛固定文案“Orca 运行时元数据不可读”，不带原始异常，也不作为 `cause` 传出。
- 错误信息只包含服务端返回的 `code` 和截断后的 `message`，不包含请求体、文件内容、socket 原始错误。
- `server/log.ts` 的脱敏正则加上 `authToken`、`auth_token`。
- 返回给上层的 `detail` 也遵守以上规则：上层会把 `detail` 原样发到飞书私聊，那一路不经过日志脱敏。

### 适配层

`server/orca.ts` 扩展：

- 快照保留 Chat 行（`address` 以 `orca_session_id:` 开头，或 `structuredHostOwned: true`），`WorkspaceSummary` 增加 `chats: ChatSummary[]`。`StatusChange` 的 `key` 用 `targetKey`，`previous`/`next` 为 `TargetSummary`。
- Chat 方法见下。终端方法不变。

```ts
interface ChatSummary {
  sessionId: string; worktreeId: string; agent: string | null;
  title: string;                       // conversationName，没有就用 agentType
  state: AgentState; stateStartedAt: number | null;
  lastAssistantMessage: string | null;
}

interface ChatTurnView {
  working: boolean;
  actionablePromptIds: string[];
  turn: { turnId: string; state: string } | null;   // latestTurn.turn；/clear 后为 null
  /** 本回合的根条目（去掉带 agentId 的子 agent 条目），同一 itemId 只留最高 revision，按出现顺序。 */
  items: ChatItem[];
}

type ChatItem =
  | { itemId: string; kind: "user" | "assistant"; text: string }
  | { itemId: string; kind: "tool"; name: string; input: string | null; status: string | null };

type ChatRequest =
  | { itemId: string; revision: number; kind: "approval"; toolName: string; description: string; detail: string;
      options: Array<{ id: string; label: string }> }
  | { itemId: string; revision: number; kind: "question";
      questions: Array<{ id: string; question: string; multiSelect: boolean; options: Array<{ id: string; label: string }> }> };

type ChatResult =
  | { ok: true }
  | { ok: false; reason: "not_connected" | "gone" | "stale" | "resolved" | "rejected" | "incompatible" | "unknown"; detail?: string };

interface OrcaPort {
  // ……现有终端方法……
  chatAvailability(): "available" | "unreachable" | "incompatible";
  /** history tail，limit 200，按上面的规则投影；会话不存在时返回 null。 */
  readChatTurn(sessionId: string): Promise<ChatTurnView | null>;
  readChatHistory(sessionId: string, before: string | null, limit: number): Promise<{ items: ChatItem[]; olderCursor: string | null }>;
  /** currentRequests 完整读取（分片拼接、restart 重读，最多重读 3 次）。 */
  pendingChatRequests(sessionId: string): Promise<ChatRequest[]>;
  sendChat(sessionId: string, text: string): Promise<SendResult>;
  cancelChat(sessionId: string, turnId: string): Promise<ChatResult & { cancelled?: boolean }>;
  respondApproval(sessionId: string, itemId: string, revision: number, optionId: string): Promise<ChatResult>;
  respondQuestion(sessionId: string, itemId: string, revision: number, questionId: string, optionId: string): Promise<ChatResult>;
  launchChat(worktreeId: string, agent: string):
    Promise<{ ok: true; target: { kind: "chat"; worktreeId: string; sessionId: string } } | { ok: false; reason: "unsupported" | "failed"; detail: string }>;
  closeChat(sessionId: string): Promise<ChatResult>;
}
```

结果映射：外层 RPC 失败按 `kind` 映射（`unreachable` → `not_connected`，`incompatible` → `incompatible`，其余 → `unknown`，超时也是 `unknown`）；读操作的外层错误 `agent_session_identity_required`（`recordMissing`）→ `gone`；写操作内层拒绝：`fingerprintMismatch` → `incompatible`，`agent_session_item_revision_stale` → `stale`，`agent_session_already_resolved` → `resolved`，`agent_session_ownership_unknown`（`sessionNotAttached`、`noLiveOwner`）→ `gone`，其他拒绝 → `rejected`。`sendChat` 的 `SendResult` 同样只有能证明没生效的才是确定失败，`unknown` 不重发。

**可用性**：

- 启动时和之后每个成功的轮询周期，若当前不是 `available`，调一次 `agentSession.agents`（无参、只读）：返回结果即 `available`，`method_not_found`/`invalid_argument` 等即 `incompatible`，连不上即 `unreachable`。
- `unreachable` 是暂时的：下一个周期重探，恢复后自动变回 `available`。
- `incompatible`（`method_not_found`、指纹不匹配、我们的参数被 `invalid_argument` 拒绝）保持到元数据里的 `runtimeId` 变化（`orcad` 换了版本或重启）再重探，避免对不兼容的运行时反复试写。
- 不是 `available` 时，Chat 仍出现在选择卡上（数据来自 CLI 快照），可以选中、读 `/history`（回退 CLI 的 `agent read`）；发消息、审批、提问、取消、关闭回固定文案：`unreachable` 为“暂时连不上 Orca 的 Chat 接口，请稍后再试”，`incompatible` 为“当前 Orca 版本的 Chat 接口与本程序不兼容，请到 Orca 里操作”。

### 回合与忙闲

绑定目标是 Chat 时，每个成功的轮询周期调一次 `readChatTurn`。规则写在 `server/live-replies.ts`，与终端分支并列。T0 实测的取值：等审批、等提问期间 `working` 为真、`latestTurn.turn.state` 仍是 `running`、`actionablePromptIds` 非空；普通工作期间 `working` 为真、`actionablePromptIds` 为空；两次轮询之间（上一条排队消息刚发出、新回合还没开）也可能 `working` 为真而 `latestTurn` 还是上一个回合。所以忙不忙看 `working`，等没等提示看 `actionablePromptIds`。

- **已发出、未观察到**：`sendChat` 调用前记下当前 `turn?.turnId`（基线）和周期计数；之后第一次看到 `working` 为真、或 `turn.turnId` 与基线不同时清除。5 个成功周期仍没看到，就清除并记日志（与终端的兜底一致，防止永久忙）。确定没送达时撤销。
- **忙**：`working` 为真，或存在“已发出、未观察到”，或本进程正在对它发送（与终端共用同一终端/会话的发送串行化），或 `actionablePromptIds` 非空。等审批/等提问本来就让 `working` 为真，`actionablePromptIds` 只是额外保证提示还没结算时不推进队列。
- **回合开始**：看到一个新的 `turn.turnId`，且 `turn.state` 仍是 `running`。开新回复卡。
- **回合结束**：当前跟踪的回合 `turn.state` 变成 `!== "running"`（`completed`/`interrupted`/`unverifiable`；没有 `failed` 状态，失败是 `completed` + `outcome:"failure"`），或者 `turn.turnId` 变成了另一个值。前一种用本回合最后一段助手文本作最终正文，`outcome` 为 `cancellation` 标“已取消”、`failure` 标“失败”；后一种说明两次轮询之间旧回合已结束，若 `items` 里还能按 `turnScope.turnItemId === 旧 latestTurn.itemId` 找到旧回合的助手文本就用，找不到就封口为“已结束，正文请看 /history”。然后发完成提醒，在 `finally` 里推进队列。每个 `turnId` 只结束一次（内存里记已结束的 `turnId`，与提醒去重键 `chat:<sessionId>:<turnId>` 一起防重复）。
- `turn` 变成 null（`/clear`）不算回合结束：若有回复卡还开着，封口为“会话已清空”，不发完成提醒，不推进队列。
- **推进队列**：`!working && actionablePromptIds.length === 0 && 无“已发出、未观察到” && 未在发送`，在每个成功周期检查（与终端的节拍推进一致）。等提示期间 `working` 为真，队列自然不推进。

回复卡显示本回合的助手文本（截到卡片上限）和最近 5 个工具调用的名称与状态，内容变化才更新，频率不超过每秒一次；回合进行中带一个“取消”按钮。

未绑定 Chat 的完成和需要处理提醒，按终端同样的方式从 CLI 快照的状态变化得出；两次快照之间完整跑完的短回合可能没有提醒，与终端一致，写进差别表。

### 审批与提问

- 只为绑定的 Chat 处理。每个成功周期，若 `actionablePromptIds` 非空，或内存里有未结算的审批/提问卡，就调 `pendingChatRequests`。
- 卡片在内存里跟踪（不持久化），键为 `itemId`，记录 `revision`、卡片 `messageId`、状态（open、settled、expired）。新出现的 `itemId` 发卡；同一 `itemId` 的 `revision` 变了，把旧卡置为过期并发新卡；open 的卡对应的 `itemId` 不在列表里了，置为“已在别处处理”。本进程点击成功的卡先置为 settled，不会被后续周期覆盖成“已在别处处理”。进程重启后内存清空，旧卡的点击会被拒绝（见下），待处理的请求在下一个周期重新发卡。
- 审批卡：工具名、描述、`detail`（截断），按钮为 item 的选项，文字用 `label`。
- 提问卡：只有“一个问题、单选”的 item 给选项按钮；其他只显示内容并提示“请到 Orca 里回答”。
- 按钮 value 不放会话、条目这些长字段：进程内为每张卡生成一个短 token，value 是 `{ action, o: <选项序号>, t: <token> }`，选项序号放在最前面，避免飞书 SDK 按 value 前 128 字符去重时把同一张卡的不同按钮当成同一次点击。token 在内存里映射到 `(sessionId, itemId, revision, 选项列表)`，未知 token 回 toast“卡片已过期，请看最新的卡”。来源校验用回调里的 `evt.chatId` 与当前绑定的 `chatId` 比较，与终端按键一致；绑定已不是这个 Chat 时拒绝。
- 结果：`resolved` 回“这个请求已经处理过了”；`stale` 回“请求已更新，请看最新的卡”；成功后卡片更新为“已允许 / 已拒绝 / 已回答：<选项>”。

### 取消与忙时处置

- 取消只通过回复卡上的“取消”按钮，不新增文字命令（终端里以 `/` 开头的未知文字仍按原样转发，行为不变）。按钮 value 用同样的短 token，映射到 `(sessionId, turnId)`；`cancelChat` 带这个 `turnId`，只取消这一回合。回合已结束时回“这一轮已经结束了”。
- 忙时处置对 Chat：`queue` 用本进程的队列；`steer` 直接 `sendChat`——T0 实测对运行中的回合直接 `send`（不带 `delivery`）Orca 就把它当 steer 注入当前回合，`delivery:"queue-if-active"` 才会排队另起一条；`interrupt` 先对当前回合 `cancelChat`（实测带 `turnId` 只取消该回合，成功返回 `cancelled:true`，回合变 `interrupted`/`outcome:"cancellation"`；对已结束或不存在的回合返回 `cancelled:false`），等这个 `turnId` 进入终态（最多 3 个成功周期）再发，没等到就入队并提示，与终端一致。

### 选择、启动、关闭、历史、状态

- 第一层选择卡和 `/overview` 的计数与状态包含 Chat（“2 个终端、1 个 Chat”）。第二层把 Chat 列在终端后面，标“Chat”。
- `cards.current`、`/status` 支持 Chat：显示 agent、标题、状态、可用性。
- “启动 agent”选完 CLI 后再选形态：“终端”或“Chat”。Chat 调 `launchChat`，成功后自动绑定。`unsupported` 时回“这个 agent 不支持 Chat，请选终端”，不自动回退。刚启动、快照里还没有这个会话时，不当作消失。
- `/close` 对 Chat 调 `closeChat`，成功后解除绑定、清队列。
- `/history` 对 Chat 用 `readChatHistory` 分页；不可用时回退 `agent read`。
- 未绑定 Chat 的提醒短卡带“切到这个会话”，点击时用快照和 `readChatTurn` 核对它还在。

### 会话是否还在

不以“快照里没有这一行”判定 Chat 消失（隐藏会让行消失，刚建还没发过消息也不会出现）。判定依据是 RPC：读操作外层错误 `agent_session_identity_required`（`recordMissing`）或写操作内层拒绝 `agent_session_ownership_unknown`（`sessionNotAttached`/`noLiveOwner`），两者都映射成 `gone`。此时按“绑定丢失”处理：回复卡封口，审批/提问卡过期，清队列，解除绑定，回选择卡（Chat 没有 shell 可以留下，这一点与终端的“agent 离开”不同）。可用性不是 `available` 时不做判定，保留绑定。

T0 实测的一个限制：`close` 之后 journal 还在，`history`/`options`/`handoffStatus`/`conversationOutline` 仍返回旧内容，`cancel`/`setOption` 仍回 `ok`，只有 `respondTo*` 回 `noLiveOwner`；对已关闭的会话再 `send` 会把会话重新拉起（快照里也再次出现）。所以“关闭”只能靠写操作是否 `ownership_unknown` 判定，历史读得到不等于会话还在；只读可用时不要仅凭读操作解绑。

启动时若绑定的是 Chat：可用时调 `readChatTurn` 核对，不存在就解绑；不可用时保留绑定，提示当前只读。

### 卡片动作

新增：`select_chat`（第二层选择）、`switch_chat`（提醒短卡）、`pick_surface`（启动时选形态）、`chat_option`（审批与提问按钮，`{o, t}`）、`chat_cancel`（回复卡取消，`{t}`）。全部在 `channel.ts` 用 zod 校验：token 为固定长度的十六进制，选项序号为小整数。

## 与终端形态的差别（写进用户文档）

| 能力 | 终端形态 | Chat 形态 |
| --- | --- | --- |
| 回复卡 | 终端画面尾部 | 助手文本和工具调用 |
| 权限审批 | 画面加按键 | Orca 给的选项按钮 |
| 提问 | 画面加按键 | 单个单选问题有选项按钮，其他去 Orca 回答 |
| 取消 | 忙时处置选 interrupt 时发 Esc | 回复卡上的“取消”按钮，只取消那一回合 |
| 历史 | 最近 100 条 | 可一直往前翻 |
| 依赖 | 只用 CLI | 还依赖无文档 RPC；Orca 升级可能导致 Chat 只读 |

## 验收对照

| ID | 行为 | 任务 | 检查与预期 |
| --- | --- | --- | --- |
| C0 | 未验证项实测 | T0 | 见 T0 |
| C1 | RPC 传输与 Chat 读写 | T1 | `test/orca-rpc.test.ts` 用本地临时 Unix socket 服务器：跳过心跳、按 id 匹配、超时为 unreachable；元数据损坏时错误和日志里不出现 token（用假 token 断言）；指纹对 T0 录制的样例与 Orca 算法一致；`close` 不带 envelope。`test/orca.test.ts`：录制夹具投影出预期的 `ChatTurnView`、`ChatRequest`；`currentRequests` 分片拼接与 restart 重读；内外两层结果映射成预期的 `ChatResult` |
| C2 | 状态迁移 | T2 | 版本 2 文件（含绑定与队列、缺 `inFlight`、`binding` 为 null、`target` 为 null 各一份）加载后为版本 3，保存再加载不变；版本 1 被拒 |
| C3 | 选中 Chat 并对话 | T2 | 选中 Chat → 发文本 → `sendChat`；发出后、下一次观察前再发一条进队列；回合开始开卡、结束发提醒并推进队列；两次轮询间 `turnId` 换了，旧回合也结束一次；`/clear` 不发提醒；终端原有测试全部通过 |
| C4 | 审批与提问 | T3 | 审批 item → 按钮与选项一致；点击成功后不被覆盖为“已在别处处理”；桌面处理后旧卡过期；revision 变化换卡；`stale`、`resolved` 各自的提示；未知 token 被拒；多问题 item 不给按钮 |
| C5 | 取消与忙时处置 | T3 | 取消按钮带回合；回合已换时不取消新回合；interrupt 取消后等原回合终态再发，没等到入队 |
| C6 | 启动、关闭、历史、提醒、可用性 | T4 | 启动 Chat 并绑定；`unsupported` 提示选终端；`/close`；`/history` 分页与回退；提醒卡切换；`unreachable` 恢复后自动可用；`incompatible` 在 `runtimeId` 不变时不重试写操作；隐藏导致的行消失不解绑 |
| C7 | 真实流程 | T3、T4 | `/tmp` 下的驱动脚本：T3 用 CLI 启动测试 Chat、结束时用 RPC 关闭，验证对话、审批（先 `setOption permissionMode=ask`）、单选提问、取消；T4 经 session 启动和关闭 |

## 执行

一次做一个任务：实现 → 类型检查和测试 → 看 diff → 提交 → 更新本文件。实现交给 opencode 上的 GLM-5.4（`bea798f4…`）或 DeepSeek-V4.1-Flash（`3fa566dc…`），主 agent 验收和提交；每个任务验收后给该 agent 发 `/compact`。任务说明写成 `/tmp/orca-feishu-chat/T<n>.md` 文件。

重负载命令前缀 `systemd-run --user --scope -q -p MemoryMax=8G -p MemorySwapMax=0 -p CPUQuota=400% --`。测试项目 worktree id `99c60c7b-83e5-44e5-970e-3d3714e59d93::/tmp/orca-feishu-spike/repo`。CLI 是 `~/.orca/cli/bin/orca-ide`。冒烟里创建的 Chat 会话用完要 `agentSession.close`，终端要关掉。不读取或输出 `authToken` 的值。

### T0：补齐未验证项

Status: done
Acceptance: C0
Targets: 不改仓库。脚本与录音在 `/tmp/orca-chat-t0/`（`p1`–`p8` 的 `.mjs`、`rec/`、若干 `.log`）；夹具在 `test/fixtures/orca/chat/`。本机 Orca 1.4.268，运行时已就绪。

- [x] `agentSession.availability` 在 1.4.268 上的参数与返回。
- [x] `latestTurn.turn.state` 的全部取值；history 条目里是否带 `turnId`（用于找旧回合的正文）。
- [x] 提问与审批等待时 `working`、`actionablePromptIds`、CLI 快照 `state` 的取值。
- [x] 工作中直接 `send`（不带 `delivery`、带 `delivery: "queue-if-active"`）的行为。
- [x] 带 `turnId` 的 `cancel`：对当前回合、对已结束回合的结果。
- [x] 各拒绝码的真实形状：过期 revision、已处理 item、不存在的 sessionId、故意算错的指纹、`close` 误带 envelope。
- [x] `agent launch --surface chat` 不带 `--prompt` 能否启动；对不支持 Chat 的 agent 的报错。
- [x] 录制 T1 夹具：`history`、`currentRequests`（含一次多片，用很长的 Bash 命令触发审批）、各写操作的成功与拒绝响应、无副作用的探测（`agentSession.agents`、`createSupport`；`availability` 在 1.4.268 上不存在）。去掉家目录路径和 token。
- [x] 结论写进 Evidence，并修正上文对应章节。

Evidence（1.4.268 实测；每条给出录音标签，夹具见下）：

1. **可用性**：`agentSession.availability` 不存在，`p1/availability-empty` 与 `availability-with-session` 都回外层 `method_not_found`（"Unknown method"）；`p1/subscribeAvailability` 回 `method_not_supported`。无副作用的探测是 `agentSession.agents`（`p1/agents-empty`，参数 `{}` 有效，多一个键即 `invalid_argument`）。另有一个只读查询 `agentSession.createSupport`（`p1/createSupport-*`）：claude/codex/opencode 为 `{supported:true, seedOptions:{permissionMode:"full-access"}}`，claude-agent-teams/cline/未知 agent 为 `{supported:false, reason:"agent"}`。**改动**：“事实依据 · 读操作”把 `availability` 换成 `agents`；“设计 · 可用性”的探测方式同步。
2. **回合状态与条目归属**：`turn.state` 只有 `running`/`completed`/`interrupted`/`unverifiable`（Orca 源码 `AGENT_JOURNAL_TURN_LIFECYCLE_STATES`；实测到前三个），`turn.outcome` 有 `success`/`failure`/`cancellation`/`superseded`（实测到 `success`、`cancellation`）。没有 `failed` 状态。找某一回合的助手正文要按 `turnScope.turnItemId === latestTurn.itemId`（`history-turn-completed`、`history-many-turns`、`p4/final-history`），条目本身不带 `turnId`；用户消息一般是 `turnScope.kind:"thread"`。**改动**：“事实依据 · 读操作”和“设计 · 回合结束”。
3. **等待时的取值**：等审批（`p3/approval-history`）与等提问（`p3/question-history`）都是 `working:true`、`latestTurn.turn.state:"running"`、`actionablePromptIds` 非空；CLI 快照 `state` 是 `blocked`（`p3/approval-ps`、`approval-agent-list`，等提问相同），不是 `waiting`。`history-between-turns` 与 `history-sent-turn-not-open` 说明：上一条消息刚发出、新回合还没开时也会 `working:true`、`latestTurn` 还是旧回合或 null。**改动**：“设计 · 回合与忙闲”补上取值并把忙闲/推进条件说清（`working` 覆盖等待，`actionablePromptIds` 只保证未结算不推进）。
4. **进行中直接 send**：`p4/steer-send` 不带 `delivery` → 返回 `value.queued`，消息作为用户条目进了当前回合（`history-steered`）；`p4/queued-send` 带 `delivery:"queue-if-active"` → 进 `queuedMessages` 等下一轮（`history-queued-message`）；空闲时两者立刻发出（`p4/idle-queued-send`）。**改动**：“事实依据 · 写操作”和“设计 · 忙时处置”。
5. **cancel 带 turnId**：`p2/cancel-current-turn` → `cancelled:true`，回合变 `interrupted`／`outcome:"cancellation"`；`p2/cancel-unknown-turn`、`cancel-finished-turn`、`cancel-idle-no-turn-id` 一律 `ok:true` + `cancelled:false`，不报错；`p2/cancel-wrong-fingerprint` → 内层 `agent_session_operation_conflict`/`fingerprintMismatch`；`p2/cancel-replay-same-operation` → `replayed:true`。**改动**：“事实依据 · 写操作”“设计 · 忙时处置”。
6. **拒绝码**：过期 revision `p3/approval-respond-stale-revision-ahead` → `agent_session_item_revision_stale`/`promptMoved`；已处理 item `p3/approval-respond-already-resolved` → `agent_session_already_resolved`/`promptAlreadyResolved`；不存在的 sessionId——读是外层 `agent_session_identity_required`/`recordMissing`（`p1/missing-history` 等），写是内层 `agent_session_ownership_unknown`/`sessionNotAttached`（`p1/missing-send` 等）；指纹错 `p1/invalid-send-op-id-format`、`p2/cancel-wrong-fingerprint` → `agent_session_operation_conflict`/`fingerprintMismatch`；未知 item/option → `agent_session_operation_invalid`（`promptGone`/`optionRejected`）；`close` 误带 envelope `p1/invalid-close-with-envelope` → `invalid_argument`（"Unrecognized key: envelope"）。**改动**：“事实依据 · 写操作”把读、写两条路径的码分开；“设计 · 结果映射”补 `sessionNotAttached`/`noLiveOwner` → `gone`。
7. **启动**：`p2/launch-no-prompt`、`p7/launch-no-prompt` 不带 `--prompt` 都能开出空 Chat（退出码 0，`outcome.kind:"structured"`）；`p5/launch-chat-claude-agent-teams`、`launch-chat-cline` 报 `agent_launch_surface_unavailable`（退出码 1）；`p5/launch-chat-no-such-agent` 报 `invalid_argument`。`p7` 还测得：不带 `--prompt` 的空 Chat 在 20 秒内都不出现在 `worktree ps`/`agent list`，发出第一条消息后才出现（`p8/ps-first-seen`）；`p8/agent-show-fresh` 对它有 `places:[]`。**改动**：“事实依据 · CLI”两条。
8. **夹具**：`test/fixtures/orca/chat/` 共 58 个 JSON，来自上面录音（生成脚本 `/tmp/orca-chat-t0/gen*.mjs`，已断言不含家目录、用户名、主机名与 token）。分类：CLI 启动与快照 22 个（`launch-chat-*`、`launch-without-surface`、`ps-*`、`agent-list-*`、`agent-read-chat-*`、`agent-show-chat-*`）；history 14 个（`history-*`，含空、进行中、完成、取消、`/clear`、审批等待、提问等待、steer、排队、两回合之间、多回合、已关闭、工具调用失败）；`currentRequests` 9 个（含分片、restart、旧 version、无请求、detail 截断）；其余 13 个 `rpc-*.json`：`rpc-writes.json`（76 次写操作的请求与响应）、`rpc-fingerprints.json`（40 个被服务端核对过的指纹）、`rpc-edge-calls.json`（会话不存在/已关闭/参数不合法）、`rpc-transport-errors.json`（7 种传输层错误）、`rpc-agents`、`rpc-options`、`rpc-handoff-status`、`rpc-conversation-outline`、`rpc-create-support*`、错误码单响应。

**未观测到**：`turn.state` 的 `unverifiable`、`outcome` 的 `failure`/`superseded`。设计按“终态 = `state !== "running"`、原因看 `outcome`”处理，不依赖某个具体终态。

### T1：RPC 传输与 Chat 读写

Status: done
Depends on: T0
Acceptance: C1
Targets: `server/orca-rpc.ts`（新）、`server/orca.ts`（新增 Chat 方法；快照与事件不动）、`server/contracts.ts`（新增 Chat 类型和 `OrcaPort` 方法；`Target`、`WorkspaceSummary.chats`、`StatusChange` 的改动放到 T2）、`server/log.ts`、`index.server.ts`（`ORCA_USER_DATA_PATH`）、`test/orca-rpc.test.ts`（新）、`test/orca.test.ts`、`test/fake-orca.ts`（为新方法补桩，保持类型检查通过）、`test/fixtures/orca/`

Evidence:

改了这些文件：`server/orca-rpc.ts`（新）、`server/orca.ts`、`server/contracts.ts`、`server/log.ts`、`index.server.ts`、`test/orca-rpc.test.ts`（新）、`test/fake-relay.ts`（新，测试用假 orcad socket）、`test/orca.test.ts`、`test/fake-orca.ts`、`test/startup.test.ts`。

C1 各项 → 测试：

- RPC 传输（`test/orca-rpc.test.ts`）：「写一行请求并带回 result；只读调用不带 envelope」；「跳过心跳行、按 id 匹配，只认自己那一条」；「没等到响应 -> unreachable/timeout，且已经写出（可能已生效）」；「对端在响应前断开 -> unreachable/closed」；「连不上 socket -> unreachable/connect，确定没送出去」；「服务端错误码：对不上的归 incompatible，其余归 error」；「元数据读不出来：固定文案、不同原始异常，且 fake token 不出现在错误与日志里」；「写操作补 envelope：操作号格式、fence、指纹都对得上；close 不带 envelope」；「指纹与 T0 录制的 40 个样例逐一一致」（用 `rpc-fingerprints.json` 全部 40 条）。
- 投影（`test/orca.test.ts` · readChatTurn）：「完成的回合：只留本回合的根条目，用户消息（thread 作用域）不算」（用 `history-turn-completed`）；「等审批：working 为真、actionable 非空、条目里有工具，审批/提问条目本身不算 ChatItem」（`history-approval-wait`）；「回合刚开、还没有本回合条目：items 为空；turn 为 null 时（/clear）也为空」；「去掉子 agent 条目；同一 itemId 只留最高 revision；按首次出现排序」；「会话不存在（recordMissing）返回 null；其他失败抛错」。
- `currentRequests`（`test/orca.test.ts` · readChatHistory 与 pendingChatRequests）：「currentRequests：随机 version 起步 restart，换 marker.version 重读并拼接」（用 `current-requests-restart` + `current-requests-approval`，断言第二条请求带 marker.version 且无 cursor）；「currentRequests：多片按 nextCursor 拼接」（`big-restart` + `big-piece-1` + `big-piece-2`，断言第三片 cursor 为 24576）；「currentRequests：一直 restart 就放弃（最多 3 次）」；history 一页与翻页：「history 一页：根条目全留，hasOlder 时给出不透明 cursor；翻页带 direction=before 与 cursor」。
- 内外两层结果映射（`test/orca.test.ts` · 写操作与结果映射 / 可用性与启动）：「sendChat 成功；参数与指纹是单个 body」；「内层拒绝：stale / resolved / ownership_unknown / 指纹不匹配」；「提问应答带单一 answers，指纹域名为 agentSession.respondTo:question」；「cancelChat 带 turnId，读回 cancelled」；「外层失败：method_not_found -> incompatible；invalid_argument -> rejected；写出后断开 -> unknown」；「连不上运行时：sendChat -> not_connected，确定没送出去」；「close 参数只有 sessionId；closeChat 成功」；「chatAvailability：agents 成功即可用；method_not_found 不兼容；连接失败/其他错误不可达」；「launchChat：不带 --prompt 也能开；不支持 Chat 时 unsupported」；「launchChat 用 --flag=值 单参数形式」。
- 其他 Targets：`server/log.ts` 脱敏正则加了 `authToken`/`auth_token`（RPC 测试的“token 不出现在日志里”覆盖）；`index.server.ts` 读 `ORCA_USER_DATA_PATH` 传给适配层（`test/startup.test.ts`「passes ORCA_USER_DATA_PATH through only when set」）；`test/fake-orca.ts` 给新方法补最小桩，类型检查通过。

冒烟（脚本 `/tmp/orca-feishu-chat/t1-smoke/smoke.ts`，未进仓库；日志 `smoke.log`）：真实 `createOrcaPort`（默认 `~/.orca` 元数据、真实 CLI），在测试项目里操作。`chatAvailability()` = available；`launchChat(claude)` 开出 Chat（`sessionId 4d5a04a8…`）；`sendChat` 一句话 → 轮询到 `completed`，投影出的 `ChatTurnView.items` = 一条 assistant 文本 `T1-SMOKE`；`readChatHistory` 读到 user+assistant 两条、olderCursor 为 null；再 `sendChat` 一条等一个不会出现的旗标文件的 until 循环 → 等到 `working` + `running` 后 `cancelChat` → `cancelled:true`，回合变 `interrupted`；`closeChat` 成功。全部 PASS，最后 `agent list --json` 与 `terminal list --worktree=id:<测试项目>` 都为空。

与计划不一致或我做的决定：

1. RPC 把“没送出去”和“送出去没等到响应”分开：`kind` 仍是计划的 `unreachable`/`incompatible`/`error`，但 `unreachable` 带 `code`——`metadata`/`connect`（确定没送达）→ `not_connected`；`timeout`/`closed`（已写出，可能已生效）→ `unknown`。计划笼统写“`unreachable` → `not_connected`，超时也是 `unknown`”，但把超时并进 `unreachable` 会和前一条自相矛盾；按终端 `send` 的 `requestSent:false` 规则取严格解。
2. `chatAvailability()` 是无状态探测（`Promise<ChatAvailability>`，计划代码块漏写 Promise）。计划“`incompatible` 保持到 `runtimeId` 变化再重探”的节流是调用方的状态机，验收在 C6/T4，T1 不建缓存。
3. `ChatTurnView.items` 按计划注释取“本回合”的根条目（`turnScope.kind === "turn"` 且 `turnScope.turnItemId === latestTurn.itemId`），去掉带 `agentId` 的子 agent、同一 `itemId` 留最高 `revision`、按首次出现排序；`latestTurn` 为 null 时为空。`ChatItem` 不带 `turnScope`，只有投影到本回合，上层才能把文本/工具挂到回合上。由此“回合结束…若 `items` 里还能找到旧回合的助手文本”只在“跟踪的回合仍是 `latestTurn`”时命中，`turnId` 已换时走“找不到就封口”。
4. `readChatTurn`：记录不存在（`agent_session_identity_required`/`recordMissing`）返回 null，其他失败抛错（调用方只在可用时调）。`readChatHistory`：记录不存在返回空页 + null cursor，其他失败抛错。`olderCursor` 是不透明字符串 `<sequence>@<epoch>`（RPC 的 cursor 是 `{epoch, sequence}` 对象）。
5. `launchChat` 不 `pollOnce`：Chat 在发出第一条消息之前不进 `worktree ps`（T0），轮询无意义。
6. `sendChat` 的 `SendResult`：内层 `ownership_unknown` → `not_found`；外层 `incompatible`、内层 `stale`/`resolved` 等能证明没生效的 → `rejected`；`timeout`/`closed`/其他服务端错误 → `unknown`。`close` 按 T0 实测（对不存在的会话也回 ok）只看外层 `ok`。

### T2：目标联合、状态迁移、Chat 的选择与对话

Status: done
Depends on: T1
Acceptance: C2、C3
Targets: `server/contracts.ts`、`server/store.ts`、`server/session.ts`（含 `/status`、`/close`、`startup` 对 `Target` 的收窄；Chat 的 `/close`、`/history` 在本任务回“稍后支持”）、`server/live-replies.ts`、`server/notifications.ts`、`server/cards.ts`（选择卡两层、`current`、`overview`）、`server/channel.ts`（`select_chat`）、`server/history.ts`（对 `Target` 的收窄）、`server/orca.ts`（快照里的 Chat 行和事件）、对应测试

Evidence:

改了这些文件：`server/contracts.ts`（`Target`/`targetKey`/`TargetSummary`/`ChatSummary`/`isTerminalSummary`、`WorkspaceSummary.chats`、`StatusChange` 改用 `TargetSummary`、`Binding.target`、`BindingScope` 改为 `{generation, target, chatId}`、`ReplyView.tools`、版本号 3、`CardAction.select_chat`、`CardBuilders.sessionPicker.chats`/`chatCurrent`/`overview.currentChatSessionId`、`SessionController.boundTargetKey`、`OrcaPort.chatAvailabilityCached`）、`server/store.ts`（版本 3 schema + 版本 2 迁移）、`server/orca.ts`（快照保留 Chat 行并投影成 `chats`、事件键用 `targetKey`、可用性缓存），`server/live-replies.ts`（Chat 分支）、`server/session.ts`（目标化的绑定/队列/在途、`select_chat`、Chat 发送与排队、`/close`、`/history`、`startup` 的类型收窄、Chat 丢失解绑）、`server/cards.ts`（两层选择卡、`current`、`chatCurrent`、总览、回复卡的 Chat 内容）、`server/channel.ts`（`select_chat` 校验）、`server/notifications.ts`（`boundTargetKey`；未绑定 Chat 提醒留给 T4）、`index.server.ts`（日志字段），以及 `test/store.test.ts`、`test/orca.test.ts`、`test/live-replies.test.ts`、`test/session.test.ts`、`test/cards.test.ts`、`test/channel.test.ts`、`test/notifications.test.ts`、`test/fake-orca.ts`。

C2（`test/store.test.ts`）：「migrates a version 2 file: target gains kind: terminal, queue kept, version becomes 3」（含绑定与队列、缺 `inFlight`，加载为版本 3，保存再加载不变）；「migrates a version 2 file with binding null or target null」（`binding` 为 null 的一份、`target` 为 null 的一份）；既有的「refuses a version 1 state file instead of migrating or overwriting it」。

C3：
- `test/live-replies.test.ts` · Chat (C3)：「回合开始开卡；结束时更新成已完成、发提醒并推进队列」；「两次轮询之间 turnId 换了：旧回合只收尾一次（正文取上一帧），新回合开新卡」；「/clear：封口为已清空，不发完成提醒、不推进队列」；「recordMissing → 交给 session 解绑；不可用时不读回合」。
- `test/session.test.ts` · Chat (C3)：「选中 Chat → 文本走 sendChat；忙时第二条进队列，回合结束后自动发出」；「会话不在了（readChatTurn 返回 null）→ 解绑并回选择卡」。
- `test/orca.test.ts` · Chat 快照：「保留 Chat 行：workspace.chats 是会话摘要；变化事件的 key 是 chat:<sessionId>」。
- `test/cards.test.ts` · Chat 卡片：「第二层把 Chat 列在终端后面；切换按钮带 select_chat；当前的那个没有按钮」；「当前 Chat 卡显示 agent、标题、状态和可用性」；「总览里统计 Chat，并把当前的那个标出来」；「第一层 workspace 卡的计数含 Chat」。
- `test/channel.test.ts`：「select_chat 的合法 value 也透传」，非法列表加了 `select_chat` 的三种坏 value（缺字段、`sessionId` 为空、`pickerRevision` 非整数）。
- 终端原有测试全部通过（`test/session.test.ts`、`test/live-replies.test.ts`、`test/cards.test.ts`、`test/notifications.test.ts`）；改动只限测试里 `BindingScope`/`binding.target`/`boundTargetKey` 的形状。

冒烟（脚本 `/tmp/orca-feishu-chat/t2-smoke/smoke.ts`，未进仓库）：真 `createOrcaPort` + 真 `session`，飞书是打印卡片的假端口。用 CLI 开一个带初始 prompt 的 Chat（进快照）→ 两级选择卡选中它（第一层计数含 Chat、第二层列在终端后面、选中后就地改成「当前 Chat」）→ 发一条消息，回复卡更新成完成、收到完成提醒 → 回合进行中再发一条，进队列并在回合结束后自动发出、收到回答 → 再开一个终端 agent 并用选择卡切回去，发一条消息，回复卡与完成提醒正常（终端路径无回归）→ `closeChat` 与 `closeTerminal` 收尾。全部 PASS；最后 `agent list --json` 与 `terminal list --worktree=id:<测试项目>` 都为空。

与计划不一致或我做的决定：

1. **缓存的可用性**：新增 `OrcaPort.chatAvailabilityCached()`（同步）。适配层在每个成功的轮询周期、当前缓存不是 `available` 时后台探测一次（`agentSession.agents`）并缓存；`available` 之后不再重探。计划写的是同步的 `chatAvailability()`，T1 把它做成了异步探测；为不破坏 T1，我保留异步探测并另加同步读取。`incompatible` 保持到 `runtimeId` 变化、以及从 `available` 降级，都留给 T4（C6）。
2. **`ChatTurnView.items` 是本回合的条目**（T1 已定：`turnScope.turnItemId === latestTurn.itemId`）。因此“两次轮询之间旧回合结束”时，旧回合的正文从 live-replies 记住的**上一帧**视图里取；取不到就写“已结束，正文请看 /history”。
3. **`interrupt` 对 Chat 按 queue 处理**（T3 做取消）；用户会看到“…（Chat 的打断稍后支持）”。
4. **未绑定 Chat 的提醒不做**（notifications 跳过非终端行），留给 T4 的“提醒”。
5. **Chat 的 `/close`、`/history` 回“稍后支持”**（T4）。`/status` 用 `cards.chatCurrent` 显示 agent/标题/状态/可用性。
6. **行消失不解绑**：绑定的 Chat 忽略快照变化；只有 `readChatTurn` 返回 null（recordMissing）或写操作 `not_found`（= `gone`）才按“绑定丢失”处理（解绑 + 清队列 + 回选择卡）。可用性不是 `available` 时不做判定。
7. `BindingScope` 改为 `{generation, target, chatId}`；`SessionController.boundPaneKey` 改名 `boundTargetKey`（返回 `targetKey`）。终端测试里 `currentScope()?.paneKey` 换成 `scopePane(...)` 辅助函数；`orca.send`/`sendKey`/`getTerminalFresh` 仍收纯 `TerminalRef`（不把 `kind` 传进去），终端断言不变。
8. `sendChat` 返回 `not_found` 时按“会话不在了”解绑，而不是像终端那样只提示。

### T3：审批、提问、取消

Status: done
Depends on: T2
Acceptance: C4、C5、C7（对话、审批、提问、取消）
Targets: `server/session.ts`、`server/live-replies.ts`、`server/cards.ts`、`server/channel.ts`（`chat_option`、`chat_cancel`）、`server/contracts.ts`、对应测试

Evidence:

改了这些文件：`server/contracts.ts`（`CardAction.chat_option`/`chat_cancel`、`ReplyView.cancelToken`、`CardBuilders.chatApproval`/`chatQuestion`、`LiveReplies.chatTurnId`/`respondChatRequest`/`respondChatCancel`）、`server/cards.ts`（审批卡、提问卡、回复卡的“取消”按钮）、`server/channel.ts`（`chat_option`/`chat_cancel` 的 zod 校验）、`server/live-replies.ts`（审批/提问卡的内存跟踪、token、复检与写回；回复卡的取消 token；interrupt 用到的 `chatTurnId`）、`server/session.ts`（`waitChatInterrupt` + 忙时 interrupt 处置 + 两个卡片动作路由），以及 `test/live-replies.test.ts`、`test/session.test.ts`、`test/cards.test.ts`、`test/channel.test.ts`、`test/fake-orca.ts`。

C4（`test/live-replies.test.ts` · Chat 审批与提问）：「审批 item 发卡：按钮是选项 label；点击后写回已允许，settled 不被后续周期覆盖」；「revision 变了换卡并把旧卡置为过期；列表里没了置为已在别处处理；旧 token 失效」；「未知 token 被拒；stale 与 resolved 各自的提示」；「提问：单个单选给按钮；多问题 / 多选只显示内容并提示去 Orca」。
C4（`test/session.test.ts` · Chat 审批）：「审批卡经 session 点击 → respondApproval；别的聊天点击被拒」（来源校验：`evt.chatId` 与绑定不符时只回 info、不写）。
C4（`test/cards.test.ts`）：「审批卡与提问卡：token 在按钮 value 里；闭卡没有按钮」（含 value 前 128 字符能区分同一张卡的不同按钮）；「Chat 回复卡的取消按钮：value 是 chat_cancel + token」。
C4（`test/channel.test.ts`）：「chat_option / chat_cancel 的合法 value 透传」；非法列表加了 7 种坏 value（token 太短/大写/非 hex、序号为负/小数/过大、缺 token）。

C5（`test/live-replies.test.ts` · Chat 取消）：「回复卡带取消按钮；点击带上当前回合的 turnId；cancelled:false 回“这一轮已经结束了”」；「回合换了之后，旧卡的取消 token 不会取消新回合」；「回合结束时清掉取消 token：之后的点击回“这一轮已经结束了”」。
C5（`test/session.test.ts` · Chat interrupt）：「Chat 忙时 interrupt：取消当前回合、等它进终态再发」；「Chat 忙时 interrupt：cancel 没生效就入队并提示」。
终端原有测试全部通过。

冒烟（脚本 `/tmp/orca-feishu-chat/t3-smoke/smoke.ts`，未进仓库）：真 `createOrcaPort` + 真 session，飞书是打印卡片的假端口。用 CLI 开一个带初始 prompt 的 Chat、RPC `agentSession.setOption permissionMode=ask`、经选择卡选中；让它跑 `touch t3-probe.txt` → 收到审批卡 → 经 session 点“允许” → 卡片写成“已允许”、回合继续到结束；让它用 AskUserQuestion 问单选 → 收到提问卡 → 点选项 → 回答送达、回合结束；切回 full-access 后让它跑一个等旗标文件的 until 循环 → 回复卡出现“取消”按钮 → 点它 → 回合变 `interrupted`、提醒写成“已取消”；`/behavior interrupt` 后连发两条 → 第二条打断第一条、被发出并回答。全部 PASS；结束时 `agentSession.close` 关掉 Chat，`agent list`/`terminal list` 都为空。

与计划不一致或我做的决定：

1. **按钮 value 的键序**：计划写 `{ action, o, t }` 又说“选项序号放在最前面”，我按后者把 `o` 放在最前（`{ o, t, action }`）。整条 value 远小于 128 字符，两种写法都能区分；按计划的原话选。
2. **提问卡的 hint 条件**：只有“一个问题且单选”给按钮，其余（多问题、多选、可自由文本）不给按钮，提示“请到 Orca 里回答”。
3. **int64 之外的取消标记**：`ChatTurnView.turn` 只有 `{turnId, state}`（T1 定），拿不到 `outcome`；用 `state === "interrupted"` 判定并把回复卡标成“已取消”，提醒文案也相应用“已取消”。
4. **interrupt 先等“看到回合”**：忙可能来自“已发出、未观察到”（`sentAt`），此时还没有 turnId 可取消；`waitChatInterrupt` 先最多等 3 个成功周期看到回合，再取消并等它进终态。没看到回合 / 被拒 / `cancelled:false` / 超时都退回入队并提示“打断没有生效，已排队，本轮结束后发送。”。这也意味着：第一条消息发出后、回合还没被观察到的两三秒内再发一条 interrupt，仍会排队（不是稳定打断）。
5. **点击结果与卡片**：`resolved` 回“这个请求已经处理过了”并把卡置为已处理；`stale` 回“请求已更新，请看最新的卡”；`gone` 触发绑定丢失（与 T2 一致）；成功时审批卡写“已允许 / 已拒绝”、提问卡写“已回答：<选项>”。
6. **卡片跟踪与过期**：审批/提问卡只在内存里按 `itemId` 跟踪；绑定切换 / 会话丢失时把还开着的卡置为过期并清空表；建卡失败则删掉记录、下一个周期重发（token 一并换新）。

### T4：启动、关闭、历史、提醒、可用性

Status: done
Depends on: T3
Acceptance: C6、C7（启动与关闭）
Targets: `server/session.ts`、`server/history.ts`、`server/cards.ts`、`server/notifications.ts`、`server/channel.ts`（`pick_surface`、`switch_chat`）、`server/contracts.ts`、对应测试

Evidence:

改了这些文件：`server/contracts.ts`（`ChatTurnView.turn.outcome`、`PHASE.CANCELLED`/`FAILED`、`CHAT_UNAVAILABLE_TEXT`、`CardBuilders.surfacePicker`/`chatEvent`/`chatHistory`、`overview.chatAvailability`、`CardAction.pick_surface`/`switch_chat`）、`server/session.ts`（形态卡与 `pick_surface`、Chat 的 `/close`、`/history`、`switch_chat`、启动核对、`/overview`）、`server/history.ts`（`readChatHistoryPage`）、`server/notifications.ts`（未绑定 Chat 的短卡）、`server/live-replies.ts`（`outcome` → 已取消/失败；审批与取消先看可用性）、`server/cards.ts`（形态卡、Chat 短卡、Chat 历史卡、总览里的 Chat 接口状态）、`server/channel.ts`（两个新动作的校验），以及 Targets 之外的 `server/orca.ts`（可用性的保持与重探、写操作降级、`turn.outcome`）和 `server/orca-rpc.ts`（`runtimeId()`）；测试改了 `test/session.test.ts`、`test/notifications.test.ts`、`test/orca.test.ts`、`test/orca-rpc.test.ts`、`test/live-replies.test.ts`、`test/cards.test.ts`、`test/channel.test.ts`、`test/fake-orca.ts`。T2 的四项临时做法（未绑定 Chat 不提醒、`/close` 与 `/history` 回“稍后支持”、`available` 之后不重探）和 T3 的“拿不到 `outcome`”都已替换。

C6 各项 → 测试：

- **启动 Chat 并绑定**（`test/session.test.ts` · R2 事件序列）：「pick_surface(chat)：启动 Chat 后自动绑定，旧会话卡过期，选择卡更新」（R2 重构后取代原「C6: 「启动 agent」→ claude → Chat：launchChat 后自动绑定；新 Chat 还没进快照也不解绑，消息照发」）。
- **`unsupported` 提示选终端**（同上）：「C6: agent 不支持 Chat：提示选终端，不自动改开终端；形态卡留着，再点“终端”照常启动」；「C6: Chat 开不出来：如实转告原因，不切换；CLI 没返回也一样」。终端的启动多了一步选形态，原用例改写为「A8: 「启动 agent」先列出已安装的 CLI，点一个先问形态，点“终端”才启动并自动绑定；agent 还没报到时显示启动中」；卡片见 `test/cards.test.ts`「形态卡：终端 / Chat 两个按钮带 surface、agent、revision 和 workspace；surface 落在 value 前 128 个字符里」。
- **`/close`**（`test/session.test.ts` · Chat /close (C6)）：「C6: Chat 的 /close：closeChat 成功后解除绑定、清掉队列，之后不再往它发任何东西」；「C6: /close 等待期间队列不出队；等待期间切到别的目标时只报告，不动新绑定」；「C6: /close 关不掉（…）：如实转告，绑定和队列都保留」（`not_connected`、`incompatible`、`unknown`、`rejected` 各一份）；「C6: Chat 接口不可用时 /close 不发 RPC，回固定文案；有消息在发送时先不关；未绑定时有提示」。
- **`/history` 分页与回退**（`test/session.test.ts` · Chat /history (C6)）：「C6: Chat 接口可用时走 RPC 分页：/history more 带上一页的 olderCursor；翻页按钮只认发出来的那张卡」；「C6: Chat 接口不可用时回退 agent read，在最近 100 条里向前翻，卡片注明来源」；「C6: 用 RPC 翻到一半接口不可用：位置不动并说明；恢复后接着翻」；卡片见 `test/cards.test.ts`「Chat 历史：角色与工具调用都列出；回退 CLI 时注明来源，没有更早就不放“更早”」。
- **提醒卡切换**（`test/session.test.ts` · Chat 提醒与切换 (C6)）：「C6: 未绑定的 Chat 回合结束 → 带“切到这个会话”的短卡；点击后切换绑定，这张卡改成当前 Chat；同一次只提醒一次」；「C6: 会话已经不在就拒绝切换；快照里没有这一行时用 RPC 核对，隐藏的 Chat 也能切」；「C6: 群聊里点被转发的短卡：拒绝，绑定不变」。短卡的来源：`test/notifications.test.ts`「回合结束时发带“切到这个会话”的短卡；进入 blocked（等人审批或回答）时发需要处理的短卡；同一次只提醒一次」。卡片与校验：`test/cards.test.ts`「未绑定 Chat 的短卡：写明 workspace、会话和状态，带“切到这个会话”按钮」；`test/channel.test.ts`「pick_surface / switch_chat 的合法 value 透传（形态只有终端和 Chat）」，非法列表加了 7 种（缺字段、`surface` 不是 terminal/chat、大小写不对、agent 或 sessionId 为空、revision 非整数、带 `paneKey`）。
- **`unreachable` 恢复后自动可用**（`test/orca.test.ts` · Chat：可用性的保持与重探 (C6)）：「unreachable 每个成功轮询重探，恢复后自动 available；available 之后同一个运行时不重探」；会话层：`test/session.test.ts`「C6: 启动时 Chat 接口不可用（%s）：保留绑定、提示只读、不出队；恢复后自动发出」。
- **`incompatible` 在 `runtimeId` 不变时不重试写操作**（`test/orca.test.ts`）：「incompatible 保持到 runtimeId 变化：同一个运行时不重探；变了（orcad 重启）就重探，结果可能是 available 也可能是 incompatible」；「写操作得到 incompatible（method_not_found、指纹不匹配）→ 降级并保持：runtimeId 不变时不重探」；「带用户内容的写操作得到 invalid_argument（例如正文太长）：只拒绝这一次，可用性不变」；「写操作的其他失败（not_connected、unknown、业务拒绝）不改变可用性」；`runtimeId` 的读取：`test/orca-rpc.test.ts`「runtimeId 只读元数据、不发请求；元数据变了跟着变，读不出来为 null」。会话层不再出写：`test/session.test.ts`「C6: Chat 接口不可用时写操作回固定文案，都不发出：发消息、审批、取消、关闭」；`test/live-replies.test.ts`「Chat 接口不可用时审批、取消都回固定文案，不写；写出去才得到 incompatible / not_connected 也回固定文案」。
- **隐藏导致的行消失不解绑**（`test/session.test.ts`）：「C6: 隐藏导致的行消失不解绑：绑定和队列都保留，也不发提醒」；`test/notifications.test.ts`「行消失（关闭或隐藏）不是轮次结束：不发短卡」。
- **回合结论**：`test/live-replies.test.ts`「completed + outcome failure 标“失败”、cancellation 标“已取消”：提醒和回复卡的标题都是结论，已有的正文照常显示」；`test/orca.test.ts` · readChatTurn 投影（结束后带 `outcome`，进行中没有）；`test/cards.test.ts`「Chat 回合已取消 / 失败：标题就是结论，已有的正文照常显示」。
- **其他**：`/overview`（`test/session.test.ts`「C6: /overview 带着 Chat 接口状态」、`test/cards.test.ts`「Chat 接口状态：可用时不醒目，连不上或不兼容时带警示」）；启动核对（`test/session.test.ts`「C6: 启动时绑定的是 Chat：接口可用就按 RPC 核对（在就保留，记录不在才解绑）」）。终端原有测试全部通过（共 303 个，T4 新增 40 个）。

冒烟（脚本 `/tmp/orca-feishu-chat/t4-smoke/smoke.ts`，未进仓库；最后一次的日志 `smoke5.log`）：真实 `createOrcaPort` + 真实 session，飞书是打印卡片的假端口，只在测试项目里操作。

1. 选择卡“启动 agent”→ claude → 形态卡（终端 / Chat）→ Chat：`launchChat` 后自动绑定，选择卡就地改成“当前 Chat”；之后 4 秒（几个轮询周期）这个空 Chat 不在快照里，绑定不动。
2. 发六轮消息（一轮纯回复、两轮各三次 Bash、三轮短回复）：都是 `completed`／`outcome:"success"`，提醒“… · 已完成”。
3. `/history` 走 RPC：`/history more` 翻了 3 页到最早一轮，页与页之间没有重复的消息，点“回到最新”回到第一页。
4. 把可用性临时报成 `unreachable`：`/history` 回退 `agent read`，卡片注明来源、只有消息没有工具调用，`/history more` 翻到最早一条；恢复后仍是 `available`。
5. 回合进行中点回复卡的“取消”：回合变 `interrupted`／`outcome:"cancellation"`，提醒“… · 已取消”。
6. claude-agent-teams 选 Chat：回“这个 agent 不支持 Chat，请选终端。”，绑定不变，形态卡留着，没有多出终端或 Chat。
7. 用 CLI 另开一个带初始 prompt 的 Chat：绑定仍在第一个；它回合结束时收到“Orca · Chat 轮次已结束”短卡（带“切到这个会话”），点击后绑定切换，短卡改成“当前 Chat”。
8. `/close` 第二个、用选择卡选回第一个再 `/close`：都回“已关闭当前 Chat，已解除绑定”，并从快照里消失；`/overview` 显示“Chat 接口：可用”。

最后一次的两个会话是 `ffdf4555…`、`44ff3b02…`；冒烟脚本本身出过三次错（检查时序、回退用的数据不够一页、一个变量没定义），前几次跑出的会话也都关掉了。结束时 `agent list --json` 与 `terminal list --worktree=id:<测试项目>` 都为空，没有开过终端。

与计划不一致或我做的决定：

1. **启动多一步**：点 agent CLI 只是打开形态卡，这时还没有启动任何东西；终端也要再点一次“终端”（计划写的就是“选完 CLI 后再选形态”，终端路径因此多一次点击）。`unsupported` 时形态卡保留，可以直接改点“终端”。
2. **回复卡的结论写进标题**：新增 `PHASE.CANCELLED`、`PHASE.FAILED`，标题直接是“已取消”（灰）或“失败”（红），正文照常显示。T3 的做法是绿色的“已完成”加一行“原因：已取消”。没有 `outcome` 时仍按 T3 的规则用 `state === "interrupted"` 判已取消；`superseded` 没有处理，按“已完成”。
3. **可用性状态机放在适配层**（T2 的缓存所在），并比计划多做了一条：`available` 也只对探测时的那个运行时成立，`runtimeId` 变了同样重探。计划只写了 `incompatible` 保持到 `runtimeId` 变化；`available` 不重探的话，升级后的不兼容要等一次写操作失败才会发现。为此给 `OrcaRpc` 加了 `runtimeId()`（元数据只在那个文件里读）。
4. **启动核对先探一次**：T2 的核对读的是缓存，而缓存是第一次轮询之后在后台探的，启动那一刻多半还是 `unreachable`，实际是从不核对、也不提示。现在 `startup()` 对 Chat 绑定先调 `chatAvailability()`：可用就核对，不可用就保留绑定并发一句“现在只读”。
5. **`/close` 的两道保护**（T0：对已关闭的会话 `send` 会把它拉起来）：关闭成功后立即解绑（连同队列）；有消息正在发送时先不关并说明，关闭期间占住发送位，队列不会出队。`closeChat` 回 `gone` 时按“已经不存在”解绑，与终端的 `not_found` 一致。
6. **`/history` 的页**：RPC 每页 10 个 journal 条目（T0：`limit` 按 journal 条目数计，工具调用和回合条目都占名额），所以一页显示的内容可能少于 10 条；工具调用显示工具名、状态和 input 的摘录。位置是 RPC 的 cursor 时如果接口变得不可用，不回退（没有可以交给 CLI 的位置），提示重新 `/history`；回退之后的那一轮翻页不受接口恢复影响。
7. **未绑定 Chat 的“需要处理”只认快照里的 `blocked`**（Chat 没有见过 `waiting`）；行消失（关闭或隐藏）不发短卡。两次快照之间跑完的短回合没有提醒，与终端一致，留给 T5 的差别表。
8. **审批、取消在接口不可用时不再发 RPC**（T3 会发出去再报错），写出去才得到 `incompatible`／`not_connected` 时的提示也换成那两条固定文案。两条文案放在 `contracts.ts` 的 `CHAT_UNAVAILABLE_TEXT`，session、live-replies 和出队提示共用。
9. **没有验证到的**：`outcome:"failure"` 在真实 orcad 上没有触发过（没有确定的办法造出失败回合），只有按 T0 夹具形状写的单元测试；`unreachable`／`incompatible` 的降级与恢复、`runtimeId` 变化都是对着假 orcad 测的。带用户内容的写操作（`send`、`respondTo*`）得到 `invalid_argument`／`request_too_large`（例如正文超过 256 KB）只把这一次判为 `rejected`，不降级，响应用的是 T0 录下的那条；`cancel`、`close` 没有用户内容，`invalid_argument` 只能是请求形状不对，仍按 `incompatible` 降级。读操作（`agents` 探测等）对 `invalid_argument` 的判定没有动。
10. **没改的**：帮助卡里仍写“`/close` 关闭当前终端”“`/sessions` 选择终端”，T5 改文档时一并处理。

### T5：文档

Status: pending
Depends on: T4
Targets: `README.md`、`docs/zh-CN/README.md`、`docs/en/*.md`、`docs/zh-CN/*.md`、`AGENTS.md`

- [ ] 功能、卡片、两种形态的差别表、`ORCA_USER_DATA_PATH`、Chat 依赖无文档接口的说明。`AGENTS.md` 补上 RPC 客户端的位置和“不要记录 authToken”。

Evidence:

## 最终验收

用户用手机飞书：选一个 Chat 发消息，看到回复卡和提醒；在 `ask` 权限模式下点一次允许；回答一个单选提问；取消一个长回合；启动一个新 Chat 并关闭它。终端形态抽查一轮发消息和按键。

## 审阅处理

第一版（`061efe4`）由 `bd9d7a9b…`（GPT-6.2）和 `5790b29c…`（Gemini 4）审阅，问题与处理：

- `close` 不接受 envelope；写操作的业务拒绝在 `result.refusal` 里 → “写操作”与结果映射。
- 方法不存在是 `method_not_found`；心跳行 → “RPC 传输”。
- `expectedRuntimeFence` 被忽略，不能防旧卡 → 改用 `turnId` 与内存 token。
- `history` 的 `latestTurn` 嵌套、增量读取的修订与删除 → 放弃 `after` 增量，每周期读 tail 并按 `itemId` 取最高 revision。
- `currentRequests` 分片与 restart → 完整读取规则。
- 发送后到观察前的空窗 → “已发出、未观察到”。
- 两次轮询间换回合、`/clear` 误报 → 回合结束规则与 null 处理。
- 旧卡取消新回合 → 取消带 `turnId`；不新增 `/cancel` 命令，避免改变终端行为。
- 桌面处理后旧卡不过期、自己点完被覆盖、去重持久化导致重启丢卡、value 前 128 字符碰撞 → “审批与提问”。
- 隐藏导致的行消失被当成关闭 → “会话是否还在”。
- 探测拉起 host、误判、不能恢复、数据目录 → “可用性”与 `ORCA_USER_DATA_PATH`。
- 元数据解析异常和 `detail` 带出 token → “RPC 客户端”。
- 迁移：`deliveries` 仍以 `messageId` 为键，旧 schema 的合法空值，`trimState` 写死版本 → “目标类型与持久状态”。
- T1、T2 无法通过类型检查，T3 冒烟依赖 T4 → 各任务 Targets 与 C7。
- 第一层选择卡、`/overview`、`/status`、启动核对漏了 Chat → 已补。
- 启动不支持 Chat 的 agent 时不自动回退 → 改为提示选终端。
- 删去：改名、按钮 value 里的 `chatId`、`after` 增量同步。

## 进度与交接

设计第二版完成；T0 实测完成（结论见 T0 的 Evidence），相关章节已按 1.4.268 的真实行为修正。下一步 T1。

## 代码审阅处理（第二轮）

基线 `592060e` 由 A（GPT-6.2）、B（Gemini 4）复核 `git diff master...orca-port`，提出 21 项，要求逐条修且测试“修复前会失败”。实现由 GLM-5.4 完成，改动未提交（22 个文件 + 新增 `test/publish.test.ts`）。主 agent 复跑 typecheck、`npm test`（11 文件 348 个测试）、真实冒烟，并逐条核对；**21 项均由前一个 agent 完成**，主 agent 没有再改产品代码，只修了冒烟脚本的两处假阳性（见文末）。各条修法与测试如下。

1. 【A7、B1】绑定后的第一次 `readChatTurn` 只作基线。修法：`server/live-replies.ts` 的 `pollChat` 记下 `baselineTurnId`；第一次读取里已结束的回合进 `ended`，正在跑的只当基线——不开卡、不提醒、不触发 `onTurnSettled`，它之后结束（状态变化）才算。测试：`test/live-replies.test.ts`「绑定后的第一次读取只作基线：空闲 Chat 上一轮早已完成…」「绑定到一个回合正在跑的 Chat：第一次读取只记基线、不开卡…」；`test/session.test.ts`「选中一个上一轮早已完成的 Chat…」。
2. 【B1 触发 B】基线未知不能当成 `null`。修法：`sentBaseline` 允许 `undefined`（发送早于第一次读取）；`markSent` 在 `lastView === null` 时置 `undefined`，第一次读取补上基线，`working`/running 即算观察到。测试：`test/live-replies.test.ts`「发送早于第一次读取（基线还不知道）…」「发送早于第一次读取，而第一次读取时新回合已经在跑…」；`test/session.test.ts`「选中后立刻连发两条（第一次读取之前）…」。
3. 【A2】重启恢复的初始忙闲。修法：`startup()` 把核对的 `working`、`actionablePromptIds` 作为 `initial` 交给 `liveReplies.bind`；忙时 `isBusy` 为真，`pumpQueue`/启动时的 `flushQueue` 都不出队，只有确认空闲才推进。测试：`test/session.test.ts`「重启时 Chat 正在跑（启动核对读到 working）：队列不出队…」「重启时 Chat 已空闲…」；`test/live-replies.test.ts`「启动核对给的初始忙闲…」。
4. 【A5、B4】`pollChat` 防重入。修法：加 `reading` 锁（覆盖读回合、读请求、发卡），上一轮没结束时跳过本次。测试：`test/live-replies.test.ts`「pollChat 防重入…」「上一轮还在读待处理请求时同样跳过…」。
5. 【A4、B4 触发 B】审批/提问卡与所属会话绑定。修法：每张卡记录 `sessionId`；点击用它（不是当前绑定）并要求等于当前会话，否则回“卡片已过期，请看最新的卡”；`sendCard` 返回后若绑定已切走或卡已过期/处理，立刻把刚发出的卡写成过期、不登记 token；旧会话的 `reconcile` 循环每步复检 `chat !== branch`。测试：`test/live-replies.test.ts`「旧会话的循环不能再往当前映射里写…」「发卡期间绑定切走：sendCard 一返回就把刚发出去的卡置为过期…」。
6. 【B3】审批条目接受 `null` 字段；解析不了的条目不再静默跳过。修法：`server/orca.ts` 的 `toolName`/`description`/`detail` 用 `nullableString`（null → 空串）；解析失败或未知 `body.kind` 记一次日志并作为 `unreadable` 返回，发一张“Orca · 需要处理”卡（同一 `itemId` 只发一次）。测试：`test/orca.test.ts`「审批条目的 toolName、description、detail 可以是 null…」「currentRequests：解析不了的条目不静默跳过…」；`test/live-replies.test.ts`「看不懂的待处理请求…」；`test/cards.test.ts`「显示不了的待处理请求…」。
7. 【B8】纯自由文本的单选提问不给按钮。修法：`single` 还要求 `options.length > 0`，否则显示内容并提示“请到 Orca 里回答”。测试：`test/live-replies.test.ts`「单个、单选、但没有选项（纯自由文本）的提问…」。
8. 【B2】协议层不兼容（`method_not_found`、指纹不匹配、鉴权失败）不映射成 `rejected`。修法：`SendResult` 加 `incompatible`；`sendChat`/`respondApproval`/`respondQuestion` 用 `chatContentFailure` 把 `invalid_argument`/`request_too_large`（用户内容）留作 `rejected`，其余按协议不兼容；`cancelChat` 无用户内容，`invalid_argument` 也算不兼容；队列路径把 `incompatible` 与 `not_connected` 一样留在队首等恢复，直发路径回不兼容的固定文案。测试：`test/orca.test.ts`「sendChat 的协议层不兼容…→ incompatible；用户内容问题…仍是 rejected」；`test/session.test.ts`「出队时接口不兼容…」「直发时接口不兼容…」。
9. 【A6】任一读写方法得到 `incompatible` 都降级缓存。修法：读操作失败统一走 `readFailure`（`history` 的 `method_not_found` 也降级），`/history` 随之回退 CLI。测试：`test/orca.test.ts`「读操作（history、currentRequests）得到 method_not_found：报错的同时降级为 incompatible…」。
10. 【B7】主动探测回写缓存。修法：`chatAvailability()` 走 `probeChat()`，写回 `chatAvailabilityCache` 与 `probedRuntimeId`。测试：`test/orca.test.ts`「chatAvailability() 的结果回写缓存…」。
11. 【A3】interrupt 等待要求 A 结束且没有别的回合在跑。修法：`waitChatInterrupt` 返回 `interrupted`/`working`/`gone`/`incompatible`：A 已是 `latestTurn` 且结束 → 成功；已开始 B（running）→ 按“打断没有生效”入队。测试：`test/session.test.ts`「取消之后另一个回合已经开始…」「A 已结束、只是 working 还没落下…」。
12. 【B5 触发 A】interrupt 等待期间的第二条串行化。修法：`interrupting` 还要 `claimedSend`；抢不到发送位的第二条直接进队列，不并发第二次取消。测试：`test/session.test.ts`「interrupt 等待期间又来一条…」；终端侧「终端 interrupt 等待期间的第二条…」。
13. 【B5 触发 B】等待中会话不见了的处理。修法：`readChatTurn` 返回 `null` 或 `cancelChat` 返回 `gone` → 走绑定丢失（拒发、解绑、回选择卡），不排进死会话；`incompatible` 按第 8 条。测试：`test/session.test.ts`「等待中会话不在了（…）…」「等待中接口变得不兼容…」。
14. 【A1】`/close` 进行中的发送路径。修法：`closingChats` 集合在 `/close` 受理时同步置位，直发/steer/interrupt 一律拒绝（回“这个 Chat 正在关闭，消息未发送。”），关闭期间 `sending` 占位使队列不出队；成功后解绑并清队列。测试：`test/session.test.ts`「/close 结果未回时发文字（忙时处置 queue/steer/interrupt）：不送达…」。
15. 【B9】`/overview` 的等待/运行计数、置顶、标题颜色把 Chat 算进去。测试：`test/cards.test.ts`「待处理与运行中的计数、置顶和标题颜色把 Chat 也算进去，与第一层选择卡一致」。
16. 【B10】提问卡回答后的标题。修法：改成与审批卡一致“Orca · 已处理”，中英文档同步。测试：`test/cards.test.ts`「提问卡回答之后的标题与审批卡一致：Orca · 已处理」。
17. 【B6】预发布用 `next` 标签。修法：工作流按版本号是否含 `-` 选 `--tag next`/`latest`。测试：`test/publish.test.ts`「版本号带 -（预发布）时发到 next 标签…」。
18. 【A8】发布不再重跑 `prepublishOnly`。修法：工作流 `npm publish … --ignore-scripts`（`prepublishOnly` 留给手动发布）；`NODE_AUTH_TOKEN` 只在 publish 那一步。测试：`test/publish.test.ts`「typecheck、test、build 在工作流里各跑一次…」「NODE_AUTH_TOKEN 只出现在 publish 这一步」。
19. 【B10】`AGENTS.md` 与现状矛盾的三处。修法：改成“终端形态只用 CLI；Chat 形态用 CLI + `server/orca-rpc.ts` 直连 `orcad` 的 Unix socket（无文档协议，见本计划）”。
20. 【B cut】删掉没被读取的 `chat_option` 选项序号 `o`（`contracts`、`channel`、`cards`、`live-replies` 与测试一起改，按钮靠 token 区分），以及 `live-replies.ts` 里同步检查之后、中间没有 `await` 的重复绑定复检。测试：`test/channel.test.ts`、`test/cards.test.ts` 相应更新（旧的带 `o` 的 value 仍被 zod 剥掉多余字段、可点）。
21. 【B cut】用户文档同步。`docs/en`、`docs/zh-CN` 的 reference/usage/troubleshooting/setup 更新了 `/close` 进行中、interrupt 等待、不兼容与 `rejected` 的区分、需要处理卡、提问卡“已处理”、重启队列、预发布安装等描述；`README.md`/`docs/*/README.md` 的概述未被本次行为改变推翻，未改。

验证：`npm run typecheck`、`npm test`（11 文件 348 个测试）、`npm run build` 全过。真实冒烟（`/tmp/orca-feishu-chat/fix-smoke/smoke.ts`，未进仓库；日志 `smoke2.log`）用真 `createOrcaPort` + 真 session，只在测试项目 `99c60c7b-…::/tmp/orca-feishu-spike/repo` 里操作：

- a. CLI 开一个带初始 prompt 的 Chat 并等它结束，经选择卡选中：没有“已完成”卡或提醒；马上连发两条，第一条直发、第二条排队，都归属新回合，回复卡正文是 SMOKE-B/SMOKE-C 而不是旧回合的 SMOKE-A（第 1、2 条）。再开一个空 Chat 并切回：选中空闲 Chat 没有新卡、没有提醒（第 1 条）。
- b. 用一个等旗标文件的 `while` 循环保证长回合真的在跑，期间重启 session（同一状态文件），排队两条：重启后第一次读取仍看到它在跑（基线），两条都不出队；放开旗标、这一轮结束后才依次发出，收到三次“已完成”提醒，队列清空（第 3 条）。
- c. `setOption permissionMode=ask` 后触发审批，点“允许”成功、卡片写成“已处理”；`/overview` 的待处理计数、置顶和标题颜色把 Chat 算进去；按钮 value 只有 `action` 与 `token`（第 5、6、15、20 条）。单选提问回答后标题是“Orca · 已处理”（第 7、16 条）。
- d. 回合进行中先发 `/close` 再发文字：文字被拒（“这个 Chat 正在关闭，消息未发送。”），关闭后解绑、队列为空，8 秒后 `agent list` 与快照里都没有它、journal 里也没有那条文字（第 14 条）。
- e. 结束时 `agent list --json` 与测试项目的 `terminal list` 都为空；用例里新建的 Chat 全部关闭。测试仓库里新建的文件：`fix-smoke-c.txt`、`fix-smoke-sleep-release`、`diag-release`（后两个是冒烟用的旗标，未删）。

主 agent 的判断：

- 前一个 agent 的 21 项都做完且有“修复前会失败”的测试；主 agent 未改产品代码。唯一需要处理的是冒烟脚本自身的两处假阳性：`sleep 30` 的提示实际几秒就结束了（长回合不是真的长），以及“任何一张卡是否显示旧回合回答”的断言把会话标题也算进去了（标题里本就带 `SMOKE-A`）。改用等旗标文件的 `while` 循环保证长回合，并把断言限定在回复卡正文（去掉标题行）后，a–e 全部通过。
- 与计划不一致处（沿用实现、不改）：第 2 条用了“第一次读取补基线”的第三种写法（等价于计划的第二种），行为正确；重启瞬时若核对接口不可用、`chatInitial` 为 `null`，`pumpQueue` 在第一次可用轮询里理论上仍可能先出队（窗口极窄，未在实测中触发），未为此加额外状态；`outcome:"failure"`/`unverifiable` 仍只有单元测试。

## 代码审阅处理（第三轮）

基线 `a82ada9` 由 A、B 复审第二轮的修复，问题归为两个根因加几项小问题，要求全部修且每条“修复前会失败”。本轮由主 agent 实现、自查、冒烟。逐条如下。

**根因一：绑定后、第一次读到 Chat 状态之前被当成空闲。** 修法：`LiveReplies.bind` 接受完整回合视图 `{ view: ChatTurnView }`；给了就用它建立基线（已结束回合进 `ended`、正在跑的只当基线、`working`/`actionable` 照它设），没给则忙闲为“未知”。`server/live-replies.ts` 的 `ChatBranch` 加 `pendingBaseline`，未知时 `isBusy` 为真、新增 `chatStateUnknown(scope)`；`pollChat` 第一次读到视图即清掉它。`server/session.ts`：`routeText` 在未知时不分 `/behavior` 一律入队，回复“正在读取会话状态，消息已排队，读取完成后本轮结束后发送。”；`startup()` 与 `switchToChat`（`chatStillThere` 顺带返回 `readChatTurn` 的视图）把视图交给 `bind`；`adoptTarget` 加 `initialChat` 参数。这样：切回正在运行/等审批的 Chat，消息不再被注入当前回合；启动时 RPC 不可达、恢复后的第一个周期，队首也不会被发进正在跑的回合；绑定后第一次读取之前发出的消息进队列，不会在新回合完成后被当成旧回合而丢回复。测试：`test/session.test.ts`「选中一个正在跑的 Chat 后立刻发消息：忙闲未知，进队列、不注入当前回合…」「选中后立刻连发两条（第一次读取之前）：忙闲未知，两条都进队列…」「重启时 Chat 正在跑…」「C3: 选中 Chat → 文本走 sendChat…」；`test/live-replies.test.ts`「没有初始视图时忙闲未知，按忙处理…」「启动核对给的初始回合视图…」；`test/orca.test.ts`「两轮之间（history-between-turns）…」。

**根因二：Chat 发送与关闭没共用一把按会话的锁。** 修法：`server/session.ts` 加 `serializeChatWrite(sessionId, work)`（promise 链，键是 `sessionId`）；直发（含 steer、interrupt）、出队、`closeChat` 都经它。每次真正 `sendChat` 前（所有 await 之后）复查：`closingChats` 里没有这个会话、`isCurrentScope(targetScope)` 仍成立，否则按“正在关闭”/“已切换”拒绝或把队首放回。`/close` 在受理时就把目标定下来（`handleClose(chatId, bound)`），不再在写盘之后重读绑定——在 A 上 `/close`、写盘期间切到 B 时，关的仍是 A、不动 B。出队路径对 Chat 也在链内复检，绑定切走/会话在关闭时把队首放回。测试：`test/session.test.ts`「/close 等待写盘期间切到别的目标：关闭的是受理时的 Chat…」「steer 下消息受理后在落盘处被按住、期间绑定切走：这条不再发进原来的会话」。

**其他。** A 第 3 项：`waitChatInterrupt` 只有“没有回合在跑且 `working` 为假”才算打断成功；两轮之间（`working:true`、`latestTurn` 还是已结束的 A）算“打断没有生效”，入队并提示。测试：`test/session.test.ts`「A 已结束、只是 working 还没落下…入队并提示」（原用例断言“照常发送”，按新行为改）。A 第 6 项：`readChatTurn`/`readChatHistory`/`pendingChatRequests` 外层成功但 zod 解析失败时，调用 `shapeFailure` 把可用性降为 `incompatible`，`/history` 随之回退 CLI。测试：`test/orca.test.ts`「读方法外层成功但结构变了（zod 解析失败）…」。A 新回归：`RpcResult` 增加 `runtimeId`（请求发出时元数据里的运行时），`markChatIncompatible(runtimeId)` 只在“该运行时仍是当前的”时降级；旧运行时（orcad 重启前）的失败回来时不影响健康运行时。测试：`test/orca.test.ts`「旧运行时发出的请求在新运行时才回来报错…」（`FakeRelay` 新增 `gated` 响应）。B 测试缺口：给「sendChat 的协议层不兼容…用户内容问题仍是 rejected」补上 `invalid_argument`/`request_too_large` 返回 `rejected` 且可用性不变的断言。

验证：`npm run typecheck`、`npm test`（11 文件 355 个测试）、`npm run build` 全过。各条新测试都在改回修复前会失败（逐条手工回退核验过）。真实冒烟复用并扩展 `/tmp/orca-feishu-chat/fix-smoke/smoke.ts`（未进仓库，日志 `smoke3.log`），只在测试项目 `99c60c7b-…::/tmp/orca-feishu-spike/repo` 里操作，全程 `PROBLEMS: none`：

- a. 选中一个正在跑长回合的 Chat（旗标文件循环保证长回合），切走再切回后立刻手发一条：回复“正在读取会话状态，消息已排队…”，4 秒后仍在队列、没有被发进正在跑的这一轮；放开旗标后长回合结束才发出，SMOKE-RUNNING 是新回合（`turnScope: thread`）。
- b. 选中一个空闲 Chat 后立刻连发两条：两条先排队，读空闲后依次发出，各有一张回复卡和一次“已完成”提醒，正文是 SMOKE-B/SMOKE-C（没有丢回复、没有显示旧回合）。
- c. steer 下连发两条后立刻 `/close`：chatY 解绑，8 秒后不在 `agent list` 里，第二条没有成为新回合（没有被拉起）。
- d. 回归第二轮 a–e：选中已结束的 Chat 无卡无提醒；阻塞长回合期间重启 session 队列不出队、三次提醒、队列清空；ask 审批点允许 + `/overview` 计数与橙色标题 + 按钮 value 只有 action/token；单选提问回答后“Orca · 已处理”；回合中 `/close` 拒发、8 秒后 `agent list`/快照/journal 都没有它。结束时 `agent list` 与测试项目 `terminal list` 都为空。测试仓库里的文件：`fix-smoke-c.txt`、`fix-smoke-sleep-release`、`diag-release`（未删）。

文档：`docs/en`、`docs/zh-CN` 的 reference/usage 补上“刚绑定的 Chat 忙闲未知时一律入队”的说明与固定文案。

## 代码审阅处理（第四轮）

基线 `6570736` 由 A、B 与内部复核者复审第三轮的修复。第三轮的大部分已修好，以下是仍成立的窄窗口与新问题，用户要求全部修；都是原地复查或把时序前移的小改动，不引入新的状态机。本轮由主 agent 实现、自查、冒烟。逐条如下。

**1. 排队分支写盘后不复查（B 新问题）。** `routeText` 的 Chat 排队分支（`queueInstead`）在 `await enqueueSave()` 之后只按绑定发回复，不复查会话是否开始关闭、绑定是否已切走。写盘期间发生 `/close` 或切换时，这条会静默留在已关闭或旧会话的队列里、且没有回复。修法：写盘后复查 `closingChats` 与 `isCurrentScope`；命中就用 `revertChatQueue` 把它从队列移除、记 `rejected`，回复“会话已关闭，这条消息未发送。”或“会话已切换，这条消息未发送。”。`interrupt` 打断失败改走队列的那条（`notInterrupted`）同样复查。测试：`test/session.test.ts`「忙时排队：受理后在落盘处被按住、期间绑定切走：这条不会静默留在旧会话的队列里」。

**2. 出队在写盘后不复查忙闲与代次（A、B、内部复核残留一）。** `flushQueueOnce` 在 `claimInFlight` 写盘之后只复查关闭与目标键；写盘期间切走再切回、或会话又开始忙时会照发，把队首并进正在跑的回合。修法：`claimInFlight` 之后复查绑定代次仍等于出队开始时（`snapshot.generation`）；真正 `sendChat` 之前（写队列内）再复查代次、不在关闭中、`liveReplies.isBusy(cur)` 为假（含状态未知）；任一不满足就把在途记录放回队首。测试：`test/session.test.ts`「出队写盘期间会话又变忙（新回合开跑）：队首放回队列，不并进新的回合」。

**3. 启动窗口：绑定 Chat 时核对之前被当成空闲（A 第 2、5 项）。** `startup()` 在 `await orca.readChatTurn()` 期间还没有绑定 Chat，`isBusy`/`chatStateUnknown` 都返回假；这期间一次成功轮询会把落盘队首发进正在跑的回合，手发的文字也会直发。修法：`startup()` 一开始（任何 await 之前）若绑定的是 Chat，就先以“状态未知”`liveReplies.bind(currentScope())`；核对读到视图后再作为基线绑定。测试：`test/session.test.ts`「启动核对还没读完（绑定 Chat）时发消息与出队：忙闲未知，进队列、不出队；核对完成后按视图处理」。

**4. 启动核对的迟到结果装进别的绑定（A 新问题）。** 启动读 A 期间用户切到 B，A 的结果会盖住 B 的视图（之后打断 B 会拿 A 的 turnId）。修法：`startup()` 记下开始的代次，结束时代次变了就丢弃结果（`live-replies` 已由那次切换绑到新目标）。测试：`test/session.test.ts`「启动核对读到的是 A、期间用户切到了 B：迟到的结果不装到 B 上（B 的视图保留）」。

**5. interrupt 的 turnId 在写队列里延迟解析（A 新问题）。** `waitChatInterrupt` 在写队列里（每个轮询周期）重新解析当前回合，受理时是 A、执行时可能解析到 B 并取消 B。修法：受理、决定走 `interrupt` 时就把 `liveReplies.chatTurnId` 记下来传给 `waitChatInterrupt`；执行时当前回合不是记下的那个（或受理时没有可取消的回合）就返回“打断没有生效”，不取消任何回合，入队并提示。测试：`test/session.test.ts`「interrupt 的 turnId 取受理时的那个：受理时还没有可取消的回合，之后新回合出现也不取消它」（原实现会 `cancelChat(tB)`）。

**6. 读回合一直失败导致队列静默滞留（A、内部复核残留二）。** `readChatTurn` 持续报普通错误（例如 `agent_session_journal_unreadable`）而可用性探测仍成功时，状态一直未知、队列静默卡着。修法：保持阻止出队、不丢消息；`live-replies.ts` 的 `ChatBranch` 加 `readFailures`/`readFailureNotified`，状态未知且连续 3 个成功轮询周期读回合都失败时用 `notifyChatReadFailure` 发一次“读取会话状态失败（<错误码>），排队的消息暂不发送，请到 Orca 查看”，恢复（读到一次）后归零。测试：`test/live-replies.test.ts`「状态未知时接连 3 个成功周期读不到回合：提示一次并继续阻止出队；再失败不重复提示，恢复后不再提示」（`FakeOrca.chatTurns` 支持脚本化 `Error`）。

**7. B 测试缺口。** 补两条单元测试：`test/session.test.ts`「steer：第一条在途、第二条并发、再 /close：关闭被挡下（还有一条在发），两条都发出，没有在关闭之后再落地」（`handleCloseChat` 在发送位置占用时拒关）；「启动时 RPC 不可达、恢复后 Chat 正在跑：恢复后首个周期不当成空闲出队，等这一轮结束才发」。

验证：`npm run typecheck`、`npm test`（11 文件 363 个测试）、`npm run build` 全过。第 1–6 条新测试都在改回修复前会失败（逐条手工回退核验过）。真实冒烟复用并扩展 `/tmp/orca-feishu-chat/fix-smoke/smoke.ts`（未进仓库，日志 `smoke4.log`），只在测试项目 `99c60c7b-…::/tmp/orca-feishu-spike/repo` 里操作，全程 `PROBLEMS: none`：

- a. 选中一个正在跑长回合的 Chat（旗标文件循环保证长回合），切走再切回后立刻手发一条：回复“正在读取会话状态，消息已排队…”，4 秒后仍在队列、没有被发进正在跑的这一轮；放开旗标后长回合结束才发出，SMOKE-RUNNING 是新回合（`turnScope: thread`）。
- b. 阻塞的长回合期间重启 session：队列不出队，重启后立刻再发一条也进队列；长回合结束才逐条发出、三次提醒、队列清空，六回合都对。
- b2（新增）. 长回合运行中重启 session，启动核对完成前立刻发一条：进队列（`已排队（第 1 条）…`），核对读到正在跑的回合后不出队，长回合结束才发出、各有回复卡与提醒，SMOKE-WINDOW 是新回合。真实运行里 `startup()` 的两次 RPC 在这次发送落盘之前就回来了，所以命中“已知忙”而不是“未知”，但同样进队列、没有被注入（“未知”窗口本身由单元测试覆盖）。
- c / c3. ask 审批点允许、单选提问回答后“Orca · 已处理”、`/overview` 计数与橙色标题、按钮 value 只有 action/token；steer 下连发两条后立即 `/close`（chatY）：解绑、8 秒后不在 `agent list`、第二条没有成为新回合。
- d. 回合进行中先 `/close` 再立刻发文字：拒发，关闭后 `agent list`/快照/journal 都没有它。
- 结束时 `agent list` 与测试项目 `terminal list` 都为空。关闭的会话：chatX `6c114852`、chatY `5af20dcb`（均 `/close`）。测试仓库里的文件：`fix-smoke-c.txt`、`fix-smoke-sleep-release`、`diag-release`（未删）。


