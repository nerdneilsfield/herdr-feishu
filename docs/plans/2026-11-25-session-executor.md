# 会话状态串行化重构：设计与实施计划

Plan readiness: ready（第三版，2026-11-25）。第一版（`e408b29`）、第二版（`bbe05c6`）各经两位外部审阅，问题已并入，见文末“审阅处理”。

## 为什么重构

Chat 支持（`docs/plans/2026-11-25-chat-support.md`）经过四轮代码审阅，每轮都在补“await 期间状态被别的入口改了”的窗口，每补一个又翻出新的。根因：

- 飞书消息回调不被 SDK 等待（`channel.ts:247-256`），每条 `handleText` 并发进入 session；卡片回调、2 秒一次的轮询（`onPoll`、`onChange`）、启动核对、出队、关闭、切换、按钮、打断等待、`/shell` 后台任务，都是各自独立的异步流程。
- 它们读写同一份状态，中间夹着 30–60 秒的 RPC/CLI 和写盘 await，现在靠十几种局部机制（`saveChain`、`serializeChatWrite`、`sending`、`flushing`、`closingChats`、`switching`、`keyWrite`、`reading`、代次复查、`valid(v)`）分别挡，键空间不同、覆盖互有缺口。终端路径有同类且更宽的窗口。

还有一类竞态不在本进程里：我们读到“空闲”与消息到达 Orca 之间，桌面端可能恰好开始新回合，消息会被 Orca 并入那一回合。本地串行挡不住它。第二版曾用 `delivery: "queue-if-active"` 把它交给 Orca 排队，但审阅指出消息会藏进 Orca 自己的队列：飞书看不到、`/queue clear` 管不到，Orca 在回合失败或取消后还会暂停它。两害相权，第三版不用 Orca 排队，接受这个窗口（读到空闲到发出之间，通常几十毫秒，需要桌面端恰好在这时开新回合），写进已知限制。

用户决定（2026-11-25）：先重构，经审阅通过后再发布 0.4.0。

## 目标与范围

所有修改会话状态（内存与持久状态）的逻辑收进一个串行执行器，使“await 期间状态被别处修改”在结构上不存在。终端、Chat、`/shell`、选择卡一起纳入。飞书侧交互、卡片样式、命令与文案不变；持久状态仍是版本 3，格式不变。对外行为只在修正竞态的地方变化，变化点列在“行为变化”。

不在范围：新功能；`orca-rpc.ts` 的协议细节。

Authorization：实现（用户 2026-11-25 决定先重构）。

## 设计

### 核心规则

1. **状态只在执行器里改。** 一个全局执行器（单用户、单私聊，流量低，全局串行最容易推理），按到达顺序一次处理一个事件。处理函数叫“步骤”。执行器循环逐个捕获步骤抛出的异常：记日志、继续处理下一个事件，不让一次失败停掉循环。
2. **步骤里不等外部 I/O。** 步骤只读写内存，并在持久状态确有变化时 `await` 一次写盘。需要 RPC、CLI、飞书 HTTP、shell 时登记“效果”，步骤结束后由执行器发起；I/O 完成（含抛错、超时）后，结果作为 `effectDone` 事件回到执行器。效果派发统一包在 try/catch 里，同步抛错与 Promise 拒绝都回投 `effectDone`，保证每个效果都有结果事件。
3. **每个效果带操作 id 和标签。** 标签记发起时的绑定代次、目标键、`runtimeId`（Chat RPC），以及相关回合标识。结果分两部分处理：
   - **结清本操作**：无论标签是否过期都做——按操作 id 释放它占的槽、清理它的在途记录、按结果把消息放回队首或报告、记 `deliveries`、把它发出的卡片（按返回的 `messageId`）置为过期或写终态。
   - **更新当前视图**：只有标签仍与当前绑定一致才做——更新忙闲、回合、回复卡等。
4. **每个目标（按 `targetKey`）同时最多一个写操作、一个读操作。** 槽按操作 id 占用与释放，与是否当前绑定无关。

### 两层状态

```ts
// 每个目标的操作状态：所有目标都有（有操作在进行时），切换不丢弃
interface TargetOps {
  key: string;
  writeSlot: OpId | null;            // 发送、取消、关闭、按键（终端）、审批/提问应答
  readSlot: OpId | null;             // 读回合/读请求（Chat）、切换与启动时的终端核对
  closing: OpId | null;              // 正在关闭
  pendingKeys: Array<{ key: TerminalKey; stateStartedAt: number | null; generation: number; reply: Reply }>; // 终端按键 FIFO
}

// 当前绑定目标的视图状态：只有一个
interface BoundView {
  target: Target;
  generation: number;
  view: "unknown" | TargetView;      // Chat：最近一次读回合；终端：最近一次快照行
  sent: { opId: OpId; baseline: TurnBaseline; polls: number } | null;  // 已发出、未观察到回合开始
  interrupt: { turnId: string | null; polls: number } | null;           // 打断等待
  turn: TurnCard | null;             // 当前回合回复卡（含取消 token）
  requests: Map<string, RequestCard>;// Chat 审批/提问卡，或终端需要处理卡
  readFailures: number;
}
```

切换不丢弃 `TargetOps`：A 正在关闭或发送时切到 B 再切回 A，A 的写槽与 `closing` 仍在，新的发送与关闭都要等它。切换只替换 `BoundView`，而且是在核对成功之后（见“切换”）。

### 忙闲

- **Chat 忙** = `view === "unknown"` 或 写槽被占 或 `closing` 或 `sent` 或 `interrupt` 或 `view.working` 或 `view.actionablePromptIds` 非空。
- **终端忙** = `view === "unknown"` 或 写槽被占 或 `closing` 或 `sent` 或 `interrupt` 或 `view.state === "working"`。终端的 `waiting`/`blocked` 不算忙，与现在一致（此时带回车的发送会得到 `prompt_blocked`）。

### 发送方式

所有发送都不带 `delivery`。

- **queue**（默认）：忙时消息入持久队列，不忙时直接发送。
- **steer**：状态已知、写槽空闲、不在关闭、不在打断等待中时直接发送（Orca 并入当前回合）；否则按普通消息入队，等回合结束再发。不再有 steer 标记。
- **interrupt**：正在关闭时与其他方式一样拒绝。状态未知、写槽被占、已在打断等待中，或（仅 Chat）当前回合没有 `turnId`（T0 实测两轮之间可能如此）时，只入队并提示“打断没有生效，已排队”。队列已满时直接拒绝，不发起打断。`/queue clear` 同时清掉打断等待。否则把消息放到队首（持久），然后发起打断：Chat 是带受理时 `turnId` 的 `cancelChat`，终端是 Esc。消息之后按普通出队规则发出，所以打断失败、超时、切换、进程退出都不会丢消息。队首已有一条打断消息时，新的打断消息排在它后面。

### 关键流程

- **收到文字**：步骤完成去重（`deliveries` 以飞书 `messageId` 为键，不变）、命令解析、按上面的发送方式处理、写盘，登记回复飞书的效果。`closing` 期间手发一律拒绝（与现在一致），队列保留不出队。
- **推进队列**：每个步骤结束前检查一次当前绑定目标：不忙、队列非空、可用性允许、不在退避中，就取队首，先把它移进在途记录并写盘；**写盘成功才派发发送**，写盘失败则放回队首、不派发，提示一次“状态写盘失败，排队的消息暂停发送”，该目标进入退避，下一个成功 `tick` 时重试（同一故障只提示一次）。
- **`sent` 的设置点**：在派发真正的写调用（Chat `sendChat`、终端 `terminal send`）的那个步骤里设置，基线取该步骤里的回合标识。终端的发送因此拆成两步：先登记 `verifyTerminal`，它从登记起就**占写槽**（而不是读槽），所以核对期间终端是忙的，不会再出队、不会并发手发、`/close` 会被拒绝；终端出队时，消息在核对通过、即将派发 `send` 的那个步骤里才移进在途并写盘。核对内容是：存在、刷新句柄；手发不要求 agent 行（普通 shell 终端是“新开终端”的正常用途），出队（含打断排队后的那条）还要求不在 `working` 且有 agent 行。核对结果回来后，步骤再判断一次是否仍可发送，可以就设 `sent` 并登记 `send`。核对自身触发的轮询发生在 `sent` 之前，不会被误认成本轮结束；`send` 内部的立即轮询发生在 `sent` 之后，`done→done` 能被识别。
- **发送结果**（结清本操作）：`ok` → 删在途；`not_connected`、`incompatible` → 放回队首、撤销 `sent`、该目标进入退避，至少等到下一个在此之后开始的成功 `tick` 才重试（同一条消息连续失败只提示一次）；`rejected`、`not_found` → 删在途、撤销 `sent`、报告；`prompt_blocked` → 删在途、撤销 `sent`、报告“可能已写进输入框但没有提交”、不重发；`unknown` → 删在途、保留 `sent` 继续观察（可能已提交）、报告不确定、不重发。
- **终端按键**：卡片点击进入步骤，校验 token、绑定，把 `{ key, stateStartedAt, generation, reply }` 加入 `pendingKeys`（每个按键都带它点击时对应的提示和绑定代次，取自被点击的那张卡）；写槽空闲时取一个，登记“刷新终端”效果（同样占写槽，直到发键与读画面结束或比对失败才释放），结果回来后比对：绑定代次未变、终端仍在该提示（状态与 `stateStartedAt` 等于按键记下的值），才登记发键效果，发完再读画面；不一致就不发，并作废剩余同提示的按键。连按 ↓ ↓ Enter 依次执行，不被拒绝。
- **读（Chat）**：`tick` 时若可用、读槽空闲，登记 `readChatTurn`。它的结果事件里，若有待处理请求或有未结算的请求卡，紧接着登记 `readChatRequests`（同一读槽）。这样请求读取不会被回合读取挤掉。`view === "unknown"` 时第一次成功读取只作基线。
- **回合判定**：沿用 chat-support 与终端现有规则（作为纯函数保留在 live-replies），输入是视图变化与 `sent`。`sent` 与 `interrupt` 的周期计数只在“本操作的写效果已结束之后”的成功 `tick` 上加，避免取消 RPC 很慢时提前判失败。
- **打断收尾**：Chat 的 `cancelChat` 结果——`gone` 解绑并丢弃该目标队列；`incompatible` 提示不兼容；`cancelled:false` 或 3 个周期内没看到受理时的回合结束，提示“打断没有生效，已排队”。消息一直在队首，无需额外恢复。终端 Esc 同理。
- **关闭**：步骤里确定目标；写槽被占则当场回复“正在发送，稍后再关”（不排队等待）；否则设 `closing`、占写槽、登记关闭效果。结果（结清本操作）：
  - 成功、`not_found`、`gone` → 丢弃该目标的队列与在途、在 `TargetOps` 上记“已关闭”；若它仍是当前绑定再解绑并回选择卡，否则只报告“A 已关闭”。
  - `unknown`（超时等）→ 同样丢弃该目标队列，并把丢掉的消息逐条列给用户（用户本意是关闭，远端可能已关，自动出队会把它拉起来）；记“已关闭”；若它仍是当前绑定，解绑并回选择卡。
  - 确定失败（`not_connected`、`incompatible`、`still_running` 等）→ 清 `closing`、释放写槽，队列保留，报告原因。
  - 成功或不确定时的“丢弃队列、解绑”必须落盘才算生效：写盘失败时内存里照常生效（不再出队、不再发送），并在之后每个成功 `tick` 重试写盘，直到成功。重试期间进程若崩溃，重启会恢复磁盘上的旧绑定与队列——这个窗口要求写盘持续失败且恰好崩溃，写进已知限制。
  - “已关闭”的目标在本进程内不能再被切换核对选中，迟到的核对结果按失败处理；用户要继续用它，需要在 Orca 里重新打开后从选择卡重新选：只有快照差分里它先消失过、再重新出现（`previous === null && next !== null`），或本进程重新启动它时，才清掉这个标记；关闭前已在途的轮询里它仍在，不算重新出现。
- **切换**：卡片点击进入步骤：校验、在会话顶层状态（与 `BoundView` 并列，未绑定时也存在）记下“切换进行中（目标 B，操作 id）”、登记核对效果（终端 `verifyTerminal`；Chat 可用时 `readChatTurn`，不可用时只查快照，与现在一致允许选中只读 Chat），回调的 toast 在核对完成后给出（见“卡片回调”）。切换进行中，手发文字一律回复“切换中：此消息未发送，请切换后重发”（与现在一致），队列不推进。核对成功、操作 id 仍是最新的切换、目标未被标记“已关闭”时，才递增代次、把旧 `BoundView` 的卡片置为过期、建新的 `BoundView`（视图用核对结果作基线）。核对失败时，只有结果的操作 id 仍是当前“切换进行中”记下的那个，才清掉这个标记并保留原绑定；被更新的切换取代的旧结果什么都不清（例如先点 B 再点 C，B 的结果先回来，C 的“切换进行中”保持不变）。
- **启动**：执行器构造时（在 `channel.start` 之前）就把磁盘上的绑定装成 `view: "unknown"` 的 `BoundView`，所以任何早到的文字都按忙处理。`startup` 事件登记可用性探测；探测完成后，Chat 再登记 `readChatTurn`（占读槽，与 `tick` 的读取共用，不会并行）；终端登记 `verifyTerminal`。启动时发现的在途记录照现在报告“可能已发出”并丢弃。读失败计数属于 `BoundView`，启动重试不重建它。
- **请求卡**：审批、提问卡的发卡效果返回 `messageId` 后，若该卡已过期（切换、已在别处处理），立即登记一次置过期的更新。点击时校验 token 属于当前 `BoundView`、写槽空闲，登记应答效果；结果按现有规则写卡（已允许、请求已更新等）。
- **`/shell`**：`shellJobs`、`shellPending` 的修改都进执行器（确认、启动、轮询到结束、通知）；`shell.start`、`shell.poll`、`readTail`、发结果卡是效果。轮询仍是 2 秒定时器，但它只投递事件。

### 卡片回调

步骤不做外部 I/O，能立即结束。需要等效果结果才能给出 toast 的动作（审批/提问应答、取消、按键、切换），步骤把 `reply` 存在该操作上，`effectDone` 时调用，文案与现在相同。`channel.ts` 的 2.5 秒竞速不变：超时先回 loading，结果仍体现在卡片上。不新增“toast 转文字”的补发。

### 持久化

- 只在持久状态有变化的步骤里写盘，`tick` 等无变化的步骤不写。
- 写盘失败（如磁盘满）：记日志，内存状态照常作为准；不涉及“发出后不可撤回”的效果照常派发。出队发送是例外：写盘失败时不派发（见“推进队列”），因为磁盘上的旧状态里它还在队首，若照发，重启后会再发一次。手发消息（非出队）的 `deliveries` 写盘失败时照常发送：重启后飞书不会重投同一条已处理的消息。
- `saveChain` 删除：所有写盘都在执行器内顺序发生。

### 持久状态

版本仍为 3，格式不变。

### 可用性

`orca.ts` 继续维护 Chat 可用性缓存与 `runtimeId` 规则（旧运行时的错误不降级新运行时），`tick` 事件携带当前可用性；可用性从不可用变为可用时，执行器在该步骤结束前推进队列。

### 选择卡与只读命令

`/history`、`/overview`、`/status`、`listTerminals` 这类只读查询不改会话状态，可以在执行器外执行；它们需要回写的状态（`pickerMessageId`、`pickerWorkspaceId`、历史翻页位置、`sessionCardEpoch`）作为事件回到执行器，按代次校验后写入。`/new`、启动 agent、新开终端是效果，成功后按“切换”流程绑定。

### 库的选择

执行器只是“事件队列 + 逐个处理 + 效果回投”，Node 标准库实现，约几十行。并发度固定为 1，`p-queue` 一类库没有收益。考虑过 XState：本项目的状态主要是数据（队列、映射、卡片），用它建模省不掉领域逻辑，不采用。回复卡“每秒最多一次、只写最新内容”的节流沿用 live-replies 现有实现，不做通用合并层。

### 删除的机制

`sending`、`flushing`、`closingChats`、`chatWrites`/`serializeChatWrite`、`keyWrite`、`switching` 标志、`saveChain`、live-replies 的 `reading` 与 `valid(v)`/`version`、`pumpQueue`、`flushQueue`/`flushQueueOnce` 中的复查、`onTurnSettled`/`onChatGone`/`onAgentLeft` 回调、`startupState` 重试循环、`waitInterrupt`/`waitChatInterrupt`、各处 await 之后的 `isCurrentScope` 复查。

## 行为变化

- interrupt 改为“消息先入队首，再打断”，打断成功后消息由出队发出；没有回合 `turnId` 时只入队；用户看到的文案不变。
- 写槽被占或状态未知时的 steer 消息按普通消息入队，等回合结束再发（现在是排在前一条发送之后立刻发）。
- `/close` 结果不确定时丢弃该目标的排队消息并列出（现在是保留）。
- 已知限制（写进用户文档）：读到空闲到发出之间桌面端恰好开新回合，消息会被并入那一回合；`/close` 生效后若状态写盘持续失败且进程恰好崩溃，重启后会恢复关闭前的绑定与队列。
- 已知限制（第四轮补）：轮询只看到 `done→done` 的短回合时，上一回合以“不完整”收尾（正文请看 `/history`）；消息正在发送时切走、agent 退出、再切回，可能先后收到两条说法不同的提示（不会重发）。
- Orca 在会话有待处理审批或提问时，会把普通发送放进它自己的队列（Orca 源码 `journal-sql-send-admission.ts`）。Chat 的忙闲定义已把待处理请求算作忙，所以本程序不会在这时发送。

## 模块划分

- `server/executor.ts`（新）：事件队列、步骤调度、效果派发与结果回投、操作 id。不含领域逻辑。
- `server/state.ts`（新）：`TargetOps`、`BoundView` 与纯函数（忙闲、发送方式决策、推进队列判断、发送结果的结清规则）。
- `server/session.ts`：各事件的步骤函数。
- `server/live-replies.ts`：回合判定、回复卡与请求卡内容生成保留为纯函数；卡片写入改为效果；保留回复卡节流。
- `server/notifications.ts`：未绑定提醒的纯函数，由 `tick` 步骤调用。
- `server/orca.ts`：在 R2 把 `onPoll`/`onChange` 换成投递 `tick`/`tickFailed`（带变化列表与可用性）。
- `index.server.ts`：先构造执行器并装入磁盘绑定，再 `channel.start`，再投递 `startup`。

## 验收

### 回归用例（事件到达顺序的单元测试）

| 场景 | 预期 |
| --- | --- |
| 选中已结束的空闲 Chat | 不发旧回合的卡和提醒 |
| 绑定后第一次读取前发消息，新回合在读取前完成 | 消息入队（状态未知）；读到基线后发出，回复卡与提醒属于新回合 |
| 切回正在运行或等待审批的 Chat | 排队与 queue 模式的手发都不进入当前回合；steer 模式按 steer 语义并入 |
| 启动后、启动核对完成前收到文字或轮询成功 | 按忙处理，入队 |
| 启动核对与 `tick` 的读取 | 共用读槽，不并行；较新的观察不被旧结果覆盖 |
| 启动核对结果迟到，绑定已切到 B | 只结清本操作，不改 B |
| 启动时 Chat 一直读不到状态 | 连续 3 个成功轮询后提示一次，不随重试清零 |
| 读到空闲并出队后桌面开始新回合 | 已知限制，不测 |
| 出队后、发送结果回来前切走 | 发送结果仍清理在途记录、按结果放回或报告 |
| `/close` 期间手发（queue、steer、interrupt） | 拒绝；关闭后会话不被拉起 |
| 在 A 上 `/close`，期间切到 B（再切回 A） | 关闭 A；A 的写槽与关闭状态保留；关闭成功后丢弃 A 的队列，不动 B |
| steer 下第一条在途、第二条到达、再 `/close` | 第二条入队；`/close` 在写槽被占时当场拒绝 |
| `/close` 结果不确定 | 丢弃该目标队列并列出；之后迟到的切换核对不能选中它 |
| 切换核对进行中手发文字 | 回复“切换中”，不发送 |
| interrupt：取消 A 后已开始 B | 消息在队首，等 B 结束后按出队发出 |
| interrupt：当前回合没有 `turnId` | 只入队，不取消 |
| 终端核对自身触发的轮询看到 `done→done` | 不当作本轮结束（`sent` 尚未设置） |
| 出队写盘失败 | 不发送，消息留在队首，提示一次 |
| 发送结果 `not_connected` | 放回队首，至少等下一个成功 tick 再试 |
| interrupt：受理时是 A，执行时已是 B | 取消请求带 A 的 `turnId`，不取消 B |
| interrupt：取消失败、超时、切换、进程退出 | 消息仍在队首，提示“打断没有生效，已排队” |
| 审批卡发卡途中切换、请求读取倒序 | 不发错会话；刚发出的卡收到 `messageId` 后置过期；读取不并行，不倒序 |
| 读回合后紧接读请求 | 待审批时一定会发卡 |
| 旧运行时的错误迟到 | 不把新运行时锁成只读 |
| 终端：短回合在立即轮询里 `done→done` | 识别为本轮结束 |
| 终端：桌面已处理提示 A 并弹出 B，旧卡按键或 FIFO 里剩下的键 | 按按键自带的 `stateStartedAt` 比对不一致，不发键 |
| 终端：连按 ↓ ↓ Enter | 依次发出 |
| 终端：`/close` 期间手发、切换期间迟到结果 | 与 Chat 同样的规则 |
| 写盘失败 | 执行器继续运行，槽被释放，无永久忙 |
| 效果抛错或超时 | 槽按操作 id 释放 |
| `/shell` 与会话操作交错 | 状态文件不丢 `shellJobs` 也不丢队列 |

### 其余

- 现有测试中与行为相关的部分迁移为事件序列测试；只验证旧并发机制的测试删除。
- 真实冒烟：chat-support 计划第一至第四轮的冒烟场景全部复跑，外加终端的发消息、连按键、切换、`/close`，以及 `/shell`。

## 执行

| 任务 | 内容 | 验收 |
| --- | --- | --- |
| R1 | `executor.ts`、`state.ts`、事件与效果类型、纯函数；单元测试覆盖执行器（顺序、异常隔离、效果必回投、写盘只在有变化时）与 `state.ts` 的规则。不改现有模块。 | 类型检查与新测试通过；现有测试不受影响 |
| R2 | 一次性切换：`session.ts` 的全部入口（终端、Chat、`/shell`、选择卡、命令）改为步骤函数；`orca.ts` 改为投递 `tick`；`index.server.ts` 改装配顺序；live-replies 卡片写入改为效果；删除旧并发机制。不分“先 Chat 后终端”，避免两套机制争同一份状态。 | 上表回归用例全部通过；全部行为测试通过；终端与 Chat 冒烟 |
| R3 | 两位外部审阅者审代码，修复，复跑冒烟；更新 `AGENTS.md` 架构一节与用户文档中的行为变化 | 审阅无阻断项 |

R2 很大，实现 agent 可以按能通过类型检查的阶段推进，但只有整体完成才提交。每个任务由 opencode 上的实现 agent 完成，主 agent 验收、提交并发 `/compact`。

## 审阅处理

第一版（`e408b29`）由 `bd9d7a9b…`（GPT-6.2）和 `5790b29c…`（Gemini 4）审阅：

- 读到空闲与发送之间的外部竞态，本地串行挡不住 → 出队与打断后的发送带 `queue-if-active`；interrupt 改为“先入队首再打断”。
- 切换丢弃旧目标状态，丢掉写槽、关闭状态、打断中的消息，核对失败无法保留原绑定 → 两层状态，`TargetOps` 按目标保留；核对成功后才替换 `BoundView`。
- 效果结果按标签过期整体丢弃会漏清在途、队列、槽、已发出的卡 → 结果分“结清本操作”与“更新当前视图”两部分。
- 槽在抛错、超时、过期路径上不释放 → 按操作 id 释放，效果必回投。
- 终端立即轮询先于发送结果，短回合漏判 → `sent` 在派发时设置。
- 终端按键少了发前复检、连按被拒 → 复合效果与按键 FIFO。
- 读回合与读请求争读槽 → 读请求在读回合结果中接续登记。
- 启动核对与 `tick` 读取并行、启动前到达的文字看到未初始化状态 → 构造时装入 `unknown`，启动读取占读槽。
- 卡片回调“先回已提交”改变了文案 → 保存 `reply`，等结果再回，删掉 toast 转文字。
- `/shell` 与“只在步骤里写盘”矛盾 → `/shell` 纳入执行器，I/O 作为效果。
- 写盘失败与每个 tick 都 fsync → 只在有变化时写；失败时继续运行并说明重启后的结果。
- 终端 `waiting`/`blocked` 被算成忙 → 忙闲按形态分开定义。
- 关闭期间拒发还是入队、关闭失败如何恢复 → 写明拒发、失败时清 `closing` 释放写槽、成功时丢弃该目标队列。
- R1 改 `orca.ts` 会让旧代码编不过；R2 两套机制并存会争同一份状态 → R1 只做新模块与纯测试；R2 一次性切换。
- 删去：toast 转文字补发、通用卡片合并层、把只读查询做成效果。

### 第二版（`bbe05c6`）的审阅

两位审阅者确认第一版的结构问题大多已解决，指出：

- `queue-if-active` 让消息藏进 Orca 的队列（`/queue clear` 管不到、回合失败或取消后被 Orca 暂停、旧版 orcad 拒绝该字段）→ 不再使用，外部窗口写进已知限制。
- steer 标记与“状态未知先入队”矛盾、与 interrupt 的顺序不清、重启后残留 → 删除 steer 标记，steer 只在可直接发送时直发。
- `sent` 在终端核对之前设置，核对触发的轮询会被误判 → 终端发送拆成核对、发送两步，`sent` 在派发写调用时设置；`prompt_blocked` 撤销、`unknown` 保留。
- 切换核对进行中的手发、关闭后迟到的核对、关闭超时后自动出队拉起会话、`/close` 忙时是拒绝还是等待 → “切换进行中”拒发、“已关闭”标记、超时丢弃并列出、忙时当场拒绝。
- 按键 FIFO 只存键值 → 每个按键带点击时的提示与代次。
- 写盘失败后出队仍发送、重启会重发；`not_connected` 后立即重试 → 写盘成功才派发出队；退避到下一个成功 tick。
- interrupt 在没有 `turnId` 时会发出不限回合的取消 → 只入队。

### 第三版（`6f54f1c`）的复核

`5790b29c…` 与 `bd9d7a9b…` 指出并已修正：旧切换结果清掉新切换的保护（只有匹配当前操作 id 的结果能清）；关闭的丢弃与解绑未落盘时的处理（重试写盘、写进已知限制）；终端核对期间未占写槽（改为占写槽，出队在核对通过后才移入在途）；切换进行中挂在可能为空的 `BoundView` 上（移到会话顶层）；关闭结果不确定时未写解绑、已关闭标记会被旧快照误清；出队写盘失败后无写盘则永不恢复（改为退避到下一个成功 tick）；interrupt 在关闭中的处理、满队、`/queue clear` 与打断等待、终端无 `turnId` 的条件；残留的第二版文案。

## 现状（并发地图摘要）

2026-11-25 对 `4e5b466` 的只读调研：入口有飞书消息（并发、不被等待）、卡片回调（同一聊天串行、最多 2.5 秒）、`onPoll`（依次调 `startup`、`liveReplies.poll`、`pumpQueue`）、`onChange`、`flushQueue`、`onChatGone`、`onAgentLeft`、`startup` 重试、切换后台任务、`/shell` 定时器、`close`。`pollOnce` 会在 `getTerminalFresh`、`send`、`sendKey` 的 await 中途重入轮询回调。超时：CLI 读 15 秒、写 60 秒；RPC 30 秒；飞书 HTTP 20 秒；写卡 15 秒；关闭宽限 10 秒。

## R2 实施记录

R2 一次切换：`session.ts` 全部入口改为执行器步骤；`orca.ts` 换成 `onTick`；`index.server.ts` 先建执行器并装入磁盘绑定、再 `channel.start`、再投递 `startup`；`live-replies.ts` 只留回合判定与卡片内容纯函数；`notifications.ts` 只留未绑定提醒纯函数；`contracts.ts` 去掉 `LiveReplies`/`BindingScope`/`onChange`/`onPoll` 与旧 `SessionController`。持久状态仍是版本 3、格式不变。

“删除的机制”一节列出的旧机制已全部删除（`sending`、`flushing`、`closingChats`、`chatWrites`/`serializeChatWrite`、`keyWrite`、`switching` 标志、`saveChain`、live-replies 的 `reading` 与 `valid(v)`/`version`、`pumpQueue`、`flushQueue`/`flushQueueOnce` 复查、`onTurnSettled`/`onChatGone`/`onAgentLeft`、`startupState` 重试循环、`waitInterrupt`/`waitChatInterrupt`、await 后的 `isCurrentScope` 复查）。`state.ts` 用槽、`BoundView`、纯规则取代它们。

### 分工

前一个实现 agent（GLM-5.3）完成了绝大部分：`state.ts` 的领域规则与测试、`session.ts` 的步骤化重写、`orca.ts` 的 `onTick`、`live-replies.ts`/`notifications.ts` 纯函数化、`index.server.ts` 装配与大部分测试重写；它撞到用量上限时 `npm test` 有 24 个失败。接手后我做的是：判断这 24 个失败的归属并修完，修补 R2.md 余下的交付，写本节。下面“实现修正”与“测试与设计不符”两小节即接手后的改动；其余代码是前一个 agent 的。

### 验收表对应测试

事件序列测试在 `test/session.test.ts`（48 个），纯规则测试在 `test/state.test.ts`（R1 起就有，按同一张表命名）：

| 验收行 | 测试 |
| --- | --- |
| 选中已结束的空闲 Chat | session「选中已结束的空闲 Chat：第一次读取只作基线，不发旧回合的卡和提醒」 |
| 绑定后第一次读取前发消息 | session「绑定后第一次读取前发消息：按忙入队；读到基线后空闲才发出，回复卡与提醒属于新回合」 |
| 切回正在运行或等待审批的 Chat | session「切回正在运行的 Chat…」；state「切回正在运行的 Chat：queue 入队；steer 按语义直发」 |
| 启动后、启动核对完成前收到文字或轮询成功 | session「启动后、启动核对完成前收到文字：按忙处理入队」；state「loadBoundView：磁盘绑定装成 unknown…」 |
| 启动核对与 tick 的读取 | session「启动核对与 tick 的读取共用读槽：不会并行登记两次」；state「启动核对与 tick 的读取共用读槽…」 |
| 启动核对结果迟到，绑定已切到 B | session「启动核对结果迟到，绑定已切到 B：只结清本操作，不改 B 的视图」 |
| 启动时 Chat 一直读不到状态 | session「启动时 Chat 一直读不到状态：连续 3 个成功轮询后提示一次，不随重试清零」；state「状态一直读不到…」 |
| 读到空闲并出队后桌面开始新回合 | 已知限制，不测 |
| 出队后、发送结果回来前切走 | session「出队后、发送结果回来前切走：发送结果仍清理在途记录、按结果放回」；state「出队后切走、发送结果才回来：仍按结果结清（放回队首），不动新绑定」 |
| `/close` 期间手发 | session「/close 期间手发（queue、steer、interrupt）一律拒绝…」；state「关闭中一律拒发…」 |
| 在 A 上 `/close`、期间切到 B | session「在 A 上 /close、期间切到 B…」；state「在 A 上 /close、期间切到 B：A 的写槽与关闭状态保留…」 |
| steer 下第一条在途、第二条到达、再 `/close` | session「steer 下第一条在途、第二条到达、再 /close…」；state「steer 下第一条在途…」 |
| `/close` 结果不确定 | session「/close 结果不确定：丢弃队列并列出…」；state「结果不确定：丢弃队列并列出丢掉的消息…」 |
| 切换核对进行中手发文字 | session「切换核对进行中手发文字：回“切换中”，不发送」；state「切换进行中一律拒发…」 |
| interrupt：取消 A 后已开始 B | session「interrupt：取消成功后等受理回合结束；换了新回合 B 在跑也算生效…」 |
| interrupt：当前回合没有 `turnId` | session「interrupt：没有回合 turnId 时只入队，不取消」；state「interrupt：当前回合没有 turnId…」 |
| 终端核对自身触发的轮询看到 `done→done` | session「终端核对自身触发的轮询看到 done→done 不当作结束…」 |
| 出队写盘失败 | session「出队写盘失败：不发送…」（Chat）与「出队写盘失败：终端出队在核对通过、写盘成功才派发」；state「出队写盘失败：放回队首…」 |
| 发送结果 `not_connected` | session「发送结果 not_connected：放回队首，至少等下一个成功 tick 再试」；state同名 |
| interrupt：受理时是 A、执行时已是 B | session「interrupt：消息先入队首再取消；受理时是 A、执行时已是 B…」；state「受理时是 A、执行时已切到 B…」 |
| interrupt：取消失败、超时、切换、进程退出 | session「interrupt：受理后切到别的目标：消息留在原目标的队首」；state「取消失败、超时：提示一次，消息仍在队首…」；退出由队列持久化与重装覆盖（state「loadBoundView…」） |
| 审批卡发卡途中切换、请求读取倒序 | session「审批卡发卡途中切换：刚发出的卡收到 messageId 后置过期」 |
| 读回合后紧接读请求 | session「读回合后有待处理请求：接续读请求列表并发卡；点击后写回“已允许”」与「请求读取不倒序…」 |
| 旧运行时的错误迟到 | `test/orca.test.ts`「旧运行时发出的请求在新运行时才回来报错：不把健康的运行时降级」 |
| 终端：短回合在立即轮询里 `done→done` | session「短回合 done→done：send 之后的周期识别为本轮结束，提醒一次」 |
| 终端：旧卡按键 / FIFO 剩余键比对不一致 | session「桌面已处理提示 A 并弹出 B：旧卡按键不发…」；state「桌面已处理提示 A 并弹出 B：比对不一致不发…」 |
| 终端：连按 ↓ ↓ Enter | session「连按 ↓ ↓ Enter：依次发出，一次只发一个」；state同名 |
| 终端：`/close` 期间手发、切换期间迟到结果 | session「终端 /close 期间手发…」与「新的切换取代旧的…」 |
| 写盘失败 | session「写盘失败：执行器继续运行，槽被释放，无永久忙」 |
| 效果抛错或超时 | session「效果抛错：按 unknown 结清，槽释放，执行器继续」；state「效果抛错/超时（结果 unknown 一类）也释放写槽…」 |
| `/shell` 与会话操作交错 | session「/shell pwd：启动、结果卡发回；重启后照样跟进，状态文件里 shellJobs 与队列并存」 |

### 实现修正（接手后）

- `doneProbe`（启动可用性探测）现在把探测结果写回 `state.availability`，并把 `state.connected` 置真。否则探测返回 `available` 后、第一个成功 tick 之前，手发仍会按初始 `unreachable` 被拒、切换按未连接被拒——生产里 `orca.start()` 会先投一个 tick 遮住这个窗口，测试暴露了它。
- 终端“已发出、快照一直 done 没观察到”的收尾改为直接走画面兜底（登记 `readScreen` purpose `final`），不再先设 `finalWait` 等 3 个周期；与旧实现一致（旧 `finalize` 在 unobserved 分支就是用 `screenFallback`，只有 `done` 变化事件才等回填）。
- 修掉六处 `cardEffect(…, () => writeCard(() => feishu.updateCard(…)))` 的双重包裹：`cardEffect` 已经用 `writeCard` 包裹过一次，内层再包导致 `cardChain` 自等（外层的 `run` 等内层，内层又等外层的 `cardChain`），要等满 10 秒写卡超时才放行；表现为 `/close` 期间切换后卡住。改成直接传 `() => feishu.updateCard(…)`。
- 终端发送前核对发现终端不在了（`row === null`）时，除报告外按“绑定丢失”处理：`loseBinding` 丢队列、解绑、回选择卡（带 `expected` 目标，切走时不误伤）。设计把这一步留给 R2。

### 删除的测试与理由

旧测试按“并发机制 + 各自模块内部状态”来写，重构后那些机制不存在了，逐条改成事件序列测试：

- `test/live-replies.test.ts`：旧文件 50 个 `it`（回复卡、忙闲、需要处理卡、unobserved、agent 离开、Chat 回合、审批提问、取消、结论与可用性、审阅修复二/四轮）。这些行为现在由纯函数（`turnEnded`、`chatReplyView`、`requestCardOf`、`renderRequestCard`、`respondNote`、`newAttention`、`writeIntervalElapsed`）+ 执行器步骤实现；纯函数测试保留、场景测试迁到 `test/session.test.ts` 的事件序列。
- `test/notifications.test.ts`：旧文件 10 个 `it`（`registerNotifications` 订阅 `onChange`/`onPoll`、去重、绑定判断）。`registerNotifications` 已删除，改为 `unboundNotice`/`noticeKey` 纯函数测试；发送、去重与绑定判断的序列测试在 `session.test.ts`「tick：未绑定终端的回合结束发短卡…」。
- `test/session.test.ts`：旧文件 112 个 `it`（选择终端、忙闲、队列、打断、关闭、切换、按键、/history、/shell、在途记录、Chat 四轮审阅修复等）。与行为相关的迁成 48 个事件序列测试；只验证旧并发机制（`sending`/`flushing`/`switching`/`serializeChatWrite`/`saveChain`/`startupPending` 等在途复查）的用例删除，对应语义改由 R1 的 `test/state.test.ts` 纯规则测试覆盖。
- `test/channel.test.ts`：`SessionController` 换成新接口（`postStartup`/`postTick`/`idle`），删掉不再存在的 `liveReplies`、`pumpQueue`、`currentScope`、`markNotified` 桩；`channel` 的 2.5 秒竞速测试保留。
- `test/orca.test.ts`：`onPoll`/`onChange` 测试改为 `onTick`（成功带变化与可用性、失败只有 seq、seq 单调）。

### 测试与设计不符（按设计改测试）

先前 agent 留下的测试里有若干与设计或既有行为不符，按行为修正（不改弱断言）：

- 多处在效果被 gate 按住时用 `await drive.text()/card()/tick()`，而 `idle()` 明确要等效果回投，会挂死。新增 `drive.post()`（投递不等 idle）与 `drive.postCard()`（返回响应 Promise、不等 idle），这些用例改用 `post`/`postCard` + `flush`。
- `chatTurns` 脚本按“启动核对读一次、tick 再读一次”共两次读取来写；原来有几处少放一项，导致手发时已空闲。补齐脚本。
- 选择卡动作（`select_terminal`/`select_chat`）要求 `pickerMessageId`/`pickerRevision` 与真实发出的那张卡一致；原来几处拿一个从没发过的 `"picker-card"`/revision 1 去点，被当成过期。这些“切换”场景改用短卡动作 `switch_terminal`/`switch_chat`（本来就为短卡切换准备），或在关掉的目标上验证“已关闭”标记。
- 终端完成提醒的期望少了手发的“Orca 已受理…”一条（既有行为一直有）；补上。`/close` 当前绑定分支只发一条文字（丢弃列表并进这一条），原来写的 `lines().at(-2)` 应为 `at(-1)`；非当前绑定分支才是两条。
- `/queue clear` 清掉打断等待后，不该再有“打断没有生效”提示，期望由 1 改为 0，并补断言打断确已受理。
- 启动时 Chat 接口不可用会先发“上次绑定的 Chat 现在只读…”，手发拒绝文案是最后一条；断言改为看最后一条并包含只读提示。
- 终端“发送结果 not_found”用例原来没让终端消失、也没造排队消息；改为发消息前把终端从快照删掉，验证“绑定丢失回选择卡”。写盘失败用例先空闲手发（照发）再忙时入队，做出队写盘失败。效果抛错用例按设计（unknown 保留 `sent`）先走完观察期再发下一条。
- 只读查询用例断言用真实卡片生成器，`/overview` 卡里没有字面 `"workspace"`，改用工作区名 `master`。
- 请求读取次数：启动读取与 tick 读取各接续一次请求读取，实际是 2 次（原写 1 次）。

### 冒烟

本机 `~/.orca/cli/bin/orca-ide status --json` 返回 `runtime_unavailable`（`Orca is usually busy or restarting` 一类），等约 30 秒重试仍不可用。按任务约定不启动/重启 Orca，**真实冒烟跳过**，未在测试 worktree 里做任何操作、未新建测试仓库文件。R3 需在 orcad 可用时补跑：Chat 全部场景、终端发消息/连按键/切换/`/close`、`/shell`。

### 补回的覆盖

R2 删掉的旧测试里有一批验证的是用户可见行为，读代码看没有回归，但丢了回归保护。按 `/tmp/orca-feishu-chat/R2-TESTS.md` 的 12 组补成事件序列测试（`test/session.test.ts`，33 个），预期取自 `7b7c46a` 的旧测试：

| 组 | 测试名 |
| --- | --- |
| 重启/在途 | 「重启时发现在途记录：不重发，提示“可能已经发出”，记录清掉」；「出队前先把队首移进在途并落盘：发送途中队列里没有它」 |
| `/shell` | 「危险命令确认后按原样执行；引号与管道不切碎；cwd 是绑定 workspace 目录」；「/shell 列出任务、/shell log 看输出、/shell kill 发终止信号」；「shell 任务结束后结果只发一次，重开也不重复报告」 |
| 选择卡/多终端 | 「选 workspace → 选终端 → 绑定；运行中的终端不发送任何东西」；「新开终端（普通 shell）绑定后：手发 echo hi 照常送进终端」；「目标终端不存在时不切换，保留原绑定」；「同一个 paneKey 换了新句柄：发送前刷新绑定，用新句柄发」；「选择卡：新开终端、启动 agent（终端形态）自动绑定；/new 建 workspace；/sessions 弹卡」；「pick_surface(chat)：启动 Chat 后自动绑定，旧会话卡过期，选择卡更新」 |
| 安全 | 「群聊里点被转发的短卡或选择卡：一律拒绝，绑定不变」 |
| 去重 | 「未绑定、命令期间消费过的消息，重投后不会穿透到终端」 |
| 目标消失 | 「终端 agent 行消失：回复卡封口，清队列并说明丢了哪几条」；「Chat 会话不在了（读到 null）：解绑」；「隐藏导致的行消失不解绑：绑定与队列都保留，也不发提醒」 |
| 回复卡 | 「取消按钮带当前回合 turnId」；「建卡失败时完成的正文并进提醒」；「/clear：回复卡封口为会话已清空，不发完成提醒」；「回合结论：失败与已取消是回复卡与提醒的标题」；「回复卡更新间隔不少于 1 秒」 |
| 审批与提问 | 「revision 变了换卡（旧卡标注），旧 token 与未知 token 都被拒」；「无法显示的请求发提示卡；空字段审批照发；纯自由文本提问提示去 Orca」；「Chat 接口不可用时审批与取消回固定文案」 |
| `/history` | 「终端 /history more 向前翻；读不到记录回退到终端画面」；「翻页按钮只认发出的那张卡」；「Chat RPC 分页：/history more 带上一页的 olderCursor」 |
| 未绑定提醒 | 「未绑定终端进入 waiting 发短卡；点击后切换并把卡改成当前」；「未绑定 Chat 回合结束发短卡；点击后切换」；「已绑定目标的轮次结束不发短卡」 |
| 终端队列 | 「一次轮次结束只发第一条；队列满会拒绝」；「出队被拒（rejected）：移出队列并说明」 |
| 文案 | 「/status、/sessions 在未绑定与 Orca 未连接时的回复」；「/close 带多余参数回用法；agent CLI 自己的斜杠命令当普通文字转发」 |

补测过程中发现四处回归（设计“文案不变”，且不在“行为变化”里），已修代码：

- `/shell log <id>` 读输出后不发结果卡：登记 tail 效果时没有把任务记录挂到操作上，`doneShell` 的 `tail` 分支拿不到 job 就返回。补上 `opRecords.set(opId, { job })`。
- `/status` 在 Orca 未连接（该周期失败）时不回“Orca 未连接，无法读取当前终端状态。”：`sendStatus` 缺连通性判断，会走成“当前终端不可用”。补 `!state.connected` 分支。
- 出队（在途记录里那条）被 `rejected` / `not_found` / `unknown` 时用通用文案，丢掉了“排队消息「…」”的引用。`settleSend` 现在对在途消息按其结果用旧文案（手发仍用通用结论）；`test/state.test.ts` 里三条只验证通用文案的断言一并改正（它们编码了这次回归）。

- 普通 shell 终端（没有 agent 行）的手发被拒：核对把“有 agent 行”也要求在手发上，于是“新开终端 → 发命令”这条正常路径走不通。已改：手发（queue 直发、steer）只要求存在并刷新句柄；只有出队与打断（打断的消息也走出队）仍要求有 agent 行，没有时出队的消息报告未发送。设计正文原写“核对要求有 agent 行”过宽，已改；`test/state.test.ts` 里按它写的断言一并改正。

## 代码审阅处理

两位外部审阅者（GPT-6.2、Gemini 4）审 R1+R2（`4e5b466..16d79fb`）后提出的 20 项，逐条修法与测试如下。规则：先在公开入口按事件顺序写会失败的测试；“重启后”的断言检查 store 替身每次写盘的深拷贝快照（`drive.lastSnapshot()` / `drive.snapshots`），不看共享内存；`test/fake-orca.ts` 的 `start()` 现在像真实适配层一样在返回前投递一次 tick。

### 一、违反执行器核心规则

1. 写盘必须在步骤内 `await` 并如实使用结果。删掉全部 `void ctx.save()`（7 处）与 `.then(() => true, () => false)`（10 处）；`markSaved`/`markSaveRetry` 只在步骤内执行。`loseBinding`/`applyTerminalChange`/`handleShellCommand`/`handleQueueCommands`/`handleClose`/`doneCancel`/`doneReadTurn`/`doneRespond` 改成 async，调用处 `await`。`test/executor.test.ts` 的 `void ctx.save()` 也改成 `await`。
2. `doneAdopt` 的 `void settleAndAdopt(...)` 改为 `await`，采纳效果照常派发（旧会话卡过期、选择卡更新）。测试：「A 发消息、核对在途时切到 B、A 的核对迟到：不写 B 的句柄；/close 关的是 B」。
3. `doneShell` 的 `void reportShellJob(...)` 改为登记效果（`card` purpose `event`），不在步骤里直接发飞书。
4. 所有 `claimSlot` 的返回值都检查；拿不到槽不派发（`beginSwitch` 撤回切换并回 toast，`stepStartup`/`doneProbe`/`doneAdopt`/`stepTick` 直接返回）。`doneStartup`、`doneProbe` 的标签带 `generation`，除目标外还比较绑定代次，旧代次结果只结清本操作。测试：「tick 先于 startup」「选择卡旧结果不覆盖新卡」。

### 二、丢消息

5. 出队发送的结果一律落盘：`doneSend` 先记 `hadInFlight`，结果结清后（在途删除、放回队首）与解绑、`deliveries` 一起写盘。测试：「出队发送的结果落盘：快照里在途清空、队列不再有它」（另有 `not_connected`、`unknown` 的既有用例）。
6. 启动顺序选**“执行器在处理 `startup` 之前不做任何出队、不派发读取”**（不改装配顺序）：`stepTick` 与 `stepTail` 用 `startupDone` 闸住，tick 只更新快照与可用性。`stepStartup` 只清理**构造时快照**的遗留在途记录（`startupLeftovers`），本进程已派发的在途不被清。`canAdvance` 在该目标有在途记录时不出队。测试：「tick 先于 startup：startup 之前不出队、不派发读取」「本进程已派发的在途发送不会被 startup 当成上次进程的遗留清掉」。
7. 终端出队只在 `done` 时推进（waiting/blocked 不推进）；终端 steer 在 `working` 时照常直发（`steer` 随核对标签走，核对看到 working 不重新入队）。测试（state）：「终端出队只在 done 时推进」「终端 steer 在 working 时核对也直发」。`canAdvance` 对“只剩普通 shell（agent 为 null）”放行到核对，好把“agent 已退出”的说明发给用户（既有「排队消息发给已退出 agent 的终端」据此仍绿）。

### 三、发错目标、误操作、安全

8. `doneVerify` 只在标签代次仍是当前绑定时写回句柄。测试见第 2 条同名用例。
9. `getTerminalFresh` 在轮询失败时抛错（不再返回缓存行）；`doneKeyCheck` 的刷新失败按“不可确认”处理：不发键、作废剩余同提示按键、按连通性回“提示已变化，请看最新的卡”或未连接文案。测试：「发键前刷新轮询失败」。
10. `stepCard` 去掉 `ensureBinding(chatId)`，在权限/来源校验之前加“只接受已绑定私聊的 chatId”的守卫；尚无绑定（从未私聊）时所有卡片动作拒绝。测试：「尚无绑定（从未私聊）时群聊点卡片」；既有「群聊里点被转发的短卡或选择卡」的第二条断言随之改为“无操作权限”。
11. 切换写盘失败不再当作成功：`doneSwitch` 用 `ctx.save()` 的布尔值决定 `markSaved`/`markSaveRetry`，`stepTail` 在下个成功 tick 重试。测试：「切到 B 时写盘失败：之后成功 tick 重试写盘，落盘快照里是 B」。

### 四、卡住与显示

12. 普通 shell 终端发送后不设 `sent`（`doneVerify` 里 `row.agent === null` 跳过 `markSentAtDispatch`），第二条命令不会一直排队。测试：「新开 shell 连发两条命令」。
13. 收尾/进展的画面读取带发起时的那张回复卡（`OpRecord.screenTurn`），结果回来时只用于同一张卡；开局新回合后旧结果丢弃。测试：「收尾的画面读取迟到」。
14. `/shell` 轮询按任务去重（`shellPolling` 集合）：上一轮未返回不发下一轮，结果卡只发一次。测试：「/shell 轮询不重叠」。
15. 按键 FIFO 被作废时（`checkPendingKey` 返回 `dropped`）、进程关闭时都回调剩余按键的 `reply`；`handleCardAction` 在关闭后立即回“服务已关闭”。测试：「提示变化：FIFO 中剩余的按键都被作废」「关闭时 FIFO 剩余按键与挂着的按键回调都回“服务已关闭”」。
16. `doneProbe` 不再置 `state.connected`；连通只由 tick 的成功/失败决定。测试：「doneProbe 不把连通置真」。
17. 回复卡统一走写协调器：建卡在途时后续写入积压（含 finalize），拿到 `messageId` 后由 `cardDue` 改走 `updateCard`，不再多发一张。需要处理卡建卡在途时被过期，`doneCard` 用发起时的卡对象补写过期（与请求卡一致）。测试：「回复卡建卡在途时回合结束…不再多发一张」「需要处理卡建卡在途时被过期」。
18. 选择卡 `listTerminals`/`installedAgents` 结果校验 `sessionCardEpoch`，旧结果丢弃；手发给 A、切走后核对发现 A 不在仍回复“绑定的终端已不存在，消息未发送”；`pick_surface` 启动终端 agent 失败文案恢复“没能启动 <agent>，请稍后再试。”（按 `label.agent` 而非 `created` 区分新开终端）；`/shell` 确认卡发送失败回“确认卡发送失败，命令未执行。”并清掉暂存；终端进入 waiting/blocked 时回复卡阶段切到“等待处理”。测试：「选择卡旧结果不覆盖新卡」「手发给终端 A、核对在途时切走、核对发现 A 不在」「pick_surface 启动终端 agent 失败」「危险命令确认卡发送失败」「终端进入 waiting：回复卡阶段切到“等待处理”」。

### 五、删除多余代码

19. 删 `state.ts` 中无构造点也无消费点的 `SessionEffect` 成员（20 个只读/直接 I/O 成员，`dispatchRuleEffects` 只处理 12 种）、未用的 `QueryPurpose`（`agentPicker`/`surfacePicker`）、全程未读的 `EffectLabel.runtimeId`、未被生产代码调用的 `pushPendingKey`；`OUTCOME_TEXT`、`droppedText` 只留 `state.ts` 一份并统一为发布版格式（30 字加“…”），`session.ts` 改为 import。同步清理测试。

### 六、测试名不副实

20. 让下列验收行真的测到所述场景（新增/改写测试）：「绑定后第一次读取前发消息，新回合在读取前完成」；「tick 先于 startup」；「终端核对期间的轮询看到 done→done」；「interrupt：受理时是 A、执行时已是 B」；「提示变化：FIFO 中剩余的按键都被作废」；「写盘失败与 /shell 交错」。`test/executor.test.ts` 自身不再 `void ctx.save()`。

另有两处旧事件的测试需要先补一次 `startup`（新规则下 tick 在 startup 前不推进）：`补覆盖：未绑定提醒` 的两条；以及「启动核对结果迟到…」在切换前补一次 tick（真实进程里 `orca.start()` 的第一个 tick 早于 startup）。

### 冒烟（代码审阅处理后）

`~/.orca/cli/bin/orca-ide status --json` 仍返回 `runtime_unavailable`（`This terminal could not connect to Orca.`），按约定不启动/重启 Orca，**真实冒烟仍跳过**；R3 在 orcad 可用时补跑。





## 代码审阅处理（第二轮）

两位外部审阅者（GPT-6.2、Gemini 4）复审 `16d79fb..ff3de6a` 后提出的 10 项（前 5 项阻断），逐条修法与测试如下。规则同上一轮：先在公开入口按事件顺序写会失败的测试；“重启后”的断言查落盘快照。**测试时钟**用 `drive.advance(ms)` 越过回复卡的 1000ms 节流窗（节流靠 `writeIntervalElapsed` 的固定 1 秒，`scheduleCardDue` 的定时器按注入的 `cardWriteIntervalMs` 到点醒来），回复卡的重复提醒因此能测出来。

1. 【阻断】回复卡写协调器：
   - 立即派发时不再留下待写记录（`writer.pending.delete(turn)`），否则节流到期会把同一内容再写一遍、完成提醒发两次。
   - `writer.pending` 由单槽改为按回合（`Map<TurnCard,…>`）：新回合的进展不覆盖上一回合还没写出的终态与完成提醒，切换时旧卡的过期写入也不被覆盖；`stepCardDue` 每拍只写一张，写完的从表里删。
   - `writeReplyCardNow` 遇到 `turn.creationFailed` 时把正文并进文字提醒发出（发布版行为）。
   - 测试：「正常收尾只发一次提醒：推进时间超过节流窗后仍是一条」「建卡在途时回合结束、紧接着新回合开始：两回合的终态与提醒都不丢」「建卡失败时回合结束：正文并进文字提醒发出」。
2. 【阻断】迟到的核对与 `/status` 结果不改当前绑定：
   - `doneVerify` 先比绑定代次与目标；代次已变（含 A→B→A）就只结清本操作：不发送、不清绑定与队列（手发回“切换中：此消息未发送，请切换后重发。”，出队消息留在队首）。
   - `/status` 的查询记下发起时的代次与 workspace，`doneQuery` 只在代次未变时才写回句柄，否则只回查询结果。
   - 测试：「A 发消息、核对在途时切到 B、A 的核对迟到…」（上一轮）与「手发给终端 A、核对在途时切走、核对发现 A 不在：按“切换中”报告，不动当前绑定」；新增「/status 结果迟到（已切到 B）：不改 B 的绑定；/close 关的是 B」「A→B→A 期间第一次核对迟到返回“不存在”：不影响当前绑定与队列」。
3. 【阻断】终端出队只在 `done` 时发送：核对结果看到 `waiting`/`blocked`/其它非 `done` 就放回队首、释放写槽，等下一次 `done`（`planTerminalSend` 新增该分支，`steer` 手发例外不变）。测试：session「终端核对期间进入 waiting：出队不发送、留队首；下一个 done 才发」；state「核对时终端进了 waiting/blocked（非 done）：出队不发送、留队首，等下一次 done」。
4. 【阻断】普通 shell 终端的出队照常发送：删掉 `planTerminalSend` 里“出队必须有 agent 行”的拒发分支（agent 退出时已按设计清空该终端队列，shell 上只可能是它作为 shell 时排进来的）。测试：「普通 shell 连发两条：第二条在第一条 CLI 调用返回前入队，之后照常发出」；state「手发的核对结果：…出队遇普通 shell 照常发」。原「排队消息发给已退出 agent 的终端」按新行为改写。
5. 【阻断】收尾兜底画面绑定发起收尾时的那张回复卡：`finalWait` 记下收尾时的回合与行，兜底读取用它，`doneReadScreen(final)` 不再要求 `screenTurn === bound.turn`——新回合在读取发起前或发起后开始，都只写旧卡、不影响新回合。测试：「收尾的画面读取迟到（读取发起后新回合开始）：A 的收尾与提醒不丢，B 的卡不被标成已完成」「收尾的画面读取（新回合在读取发起前开始）：…」。
6. `getTerminalFresh` 的异常要区分出来：`/status` 不再吞成 null，失败走 `handleQueryFailure` 回“Orca 未连接，无法读取当前终端状态。”；`probeTerminal` 抛错按 `not-connected` 处理（回“未切换：Orca 未连接，保留原绑定。”），不报成“终端不存在”。测试：「/status 轮询失败…」「切换核对轮询失败…」。
7. `forwardText` 入队后写盘失败置 `markSaveRetry`，下一个成功 tick 补写。测试：「入队写盘失败：磁盘恢复后的成功 tick 补写，快照里有这条消息」。
8. `/shell kill` 的死活确认与定时轮询重叠时，结果卡只发一次：`doneShell` 的判重以落盘记录的 `notified` 为准（不只看本次结果里的 `notified`），避免第二个轮询把 `notified` 覆盖回 false 再发一遍。测试：「/shell kill 的死活确认与定时轮询重叠：结果卡只发一次」。
9. 补 `pick_surface(surface:"chat")` 的事件序列测试：启动 Chat 后自动绑定、旧会话的回复卡被置为过期、选择卡就地改成“当前 Chat”。测试：「pick_surface(chat)：启动 Chat 后自动绑定，旧会话卡过期，选择卡更新」。并把 `2026-11-25-chat-support.md` 中引用已不存在的「C6: 「启动 agent」→ claude → Chat…」那一行改指本测试；`session-executor.md` 的“补回覆盖”表补上本测试。
10. 删 `sendHistory` 多余的 `async`（无 `await`）。

### 冒烟（第二轮）

本轮 `~/.orca/cli/bin/orca-ide status --json` 返回 `ok: true`（orcad 可用），按约定不启动/重启 Orca，跑了真实冒烟（脚本 `/tmp/orca-feishu-chat/r2fix2-smoke/smoke.ts`，未进仓库）：真 `createOrcaPort` + 真 `createSession` + 真文件状态存储 + 真 host shell，假飞书；在测试 worktree `/tmp/orca-feishu-spike/repo` 里新开终端、自动绑定、`/status`、`/shell echo …`、`/close`，7 项全 PASS，收尾后该 worktree 的 `liveTerminalCount` 为 0。

## 代码审阅处理（第三轮）

两位外部审阅者（GPT-6.2、Gemini 4）复审 `18b9926` 后提出的 3 项（均为阻断，第 1 项是安全）。逐条修法与测试如下，规则同前：先在公开入口按事件顺序写会失败的测试（已验证修复前 6 条新测试全红、修复后全绿）；涉重启/落盘的断言查 `drive.lastSnapshot()`。

1. 【阻断｜安全】排队消息被当成 shell 命令执行。场景：agent 忙时消息入队并落盘 → 本进程停机 → 停机期间 agent 退出、终端只剩 shell → 重启。首份快照就是基线，没有“agent 消失”事件可清队列，上一轮又放开了“普通 shell 照常出队”，于是给 agent 的自然语言被带回车写进 shell。切走期间 agent 退出、再切回来同理。
   - 修法：新增 `dropMessagesForExitedAgent`，在**采纳一个终端为当前绑定**的那一步（`adoptTerminalView`，被启动核对 `doneStartup` 与切换核对 `doneSwitch` 调用，后者覆盖启动 agent/新开终端后的绑定）执行：该终端没有 agent 行而它的持久队列或在途记录非空时，丢弃、落盘，并逐条列出“终端里的 agent 已退出，这些排队消息没有发出：……”。`adoptTerminalView` 相应改为 async，两处调用 `await`。之后在这个 shell 上新排的消息仍按普通 shell 的出队规则正常发送。
   - 测试：「重启：绑定的终端只剩 shell、遗留队列非空 → 不当命令发出，丢弃并落盘说明」（修复前：`orca.sends` 收到那两条，且没落盘丢弃）；「切走再切回：期间 agent 退出，切回时丢弃遗留队列；之后在这个 shell 连发两条仍都发出」。
2. 【阻断】终端回合收尾与后续回合交错（`session.ts` 的 `startTerminalTurn`/`endTerminalTurn` 一带）。场景一：A 结束但正文未回填，进入收尾等待；B 在 A 的兜底读取发起前就开始并结束，B 的结束清掉了 A 的等待，A 没有完成提醒。场景二：B 仍在运行时才发起 A 的兜底读取，把 B 的画面贴进 A 的完成卡。
   - 修法：A 的收尾等待只属于 A。`startTerminalTurn` 在创建新回合之前，若还挂着上一回合的 `finalWait`，就地把它以“不完整”收尾（`text: ""`、`incomplete: true`，正文请看卡片说明/`/history`）并发出完成提醒，再开始新回合；后续回合的开始与结束因此都不会把 A 的等待冲掉或替换成 B 的画面。上一轮“读取发起后才开始的新回合不影响 A 用读到的画面收尾”的性质不变（那时 `finalWait` 已归零、读取已在途）。
   - 测试：「A 结束未回填进入收尾等待后 B 紧接着开始并结束：A 的完成提醒不丢」（修复前提醒数为 0）；「B 仍在运行时 A 的兜底读取不发起：A 的卡不会被贴进 B 的画面」（修复前 A 的卡被写上 B 的画面）。
3. 【阻断】建卡超时后重试覆盖收尾信息（`queuePending` 与 `doneCard` 的 reply 分支）。场景：A 的建卡请求挂满超时，期间 A 已结束、终态与完成提醒进入待写；超时返回后的重试用普通写入覆盖了同一回合的待写记录，丢掉了 finalize（完成提醒，重试失败时连正文一起丢）。
   - 修法：`queuePending` 不再让普通写入覆盖同一回合已有的收尾信息：新的调用没带 `finalize` 时沿用该回合待写记录里的 `finalize`。重试仍走 `stepCardDue`，带 `finalize` 的记录在建卡成功时发完成提醒、失败时按“建卡失败”把正文并进文字提醒。
   - 测试：「建卡超时的重试保留收尾信息：正文（卡片）与完成提醒都不丢」；「建卡超时的重试最终也失败：正文并进文字提醒发出」（用 `sendCard` 第一次返回 undefined 等价于写卡链超时放行，第二次返回真实 id 或抛错）。

### 验证（第三轮）

`npm run typecheck` 通过；`npm test` 连跑 3 次均 13 文件 / 410 通过（R2-FIX2 的 404 + 第三轮 6）；`npm run build` 通过。`void ctx.save`、`.then(() => true` 仍为零；所有 `claimSlot(` 的返回值都检查。真实冒烟复跑 `/tmp/orca-feishu-smoke-full/smoke.ts` 16 项全 PASS（只在测试 worktree 里操作，结束时 `agent list` 与该 worktree 的 `terminal list` 均空，未动其他 workspace/终端/Chat，未重启或停止 orcad，未打印 authToken）。

## 代码审阅处理（第四轮）

两位外部审阅者复审 `934b8cf` 后提出的 2 项阻断（Gemini 判可发布，GPT-6.2 判两项）。逐条修法与测试如下，规则同前：先在公开入口按事件顺序写会失败的测试（已验证修复前 5 条新测试全红、修复后全绿）；重启/落盘断言查 `drive.lastSnapshot()`。

1. 【阻断】shell 命令可能被执行两次。上一轮的 `dropMessagesForExitedAgent` 在采纳没有 agent 行的终端时把**在途记录**也删了并提示“没有发出”。场景：普通 shell A 的一条排队命令已发起发送、未回执 → 切到 B → 切回 A → 清理删掉在途并报“没有发出” → 发送随后成功 → 用户按提示重发，执行两次。它还会丢掉在 shell 上合法排进来的命令。
   - 修法：`QueuedMessage` 增加可选字段 `forAgent?: boolean`，入队（`placeQueued`）时按当时的目标判定：Chat、或终端当下有 agent 行 → `true`；普通 shell（agent === null）→ `false`；视图未知 → 保守 `true`。清理（`dropMessagesForExitedAgent` 与“agent 行消失”那条路径）只丢弃 `forAgent !== false` 的排队消息并逐条列出，其余保留照常出队；旧状态文件没有这个字段的消息按 agent 处理（保守）。清理不再碰在途记录——它属于正在进行的发送，只由那次发送的结果结清。持久状态版本仍为 3，`store.ts` 的 schema 接受这个可选字段，不需要迁移。
   - 测试：「清理不碰在途：shell 命令已发起发送时切走再切回，不报“没有发出”，发送结果照常」；「shell 上合法排队的命令切走切回后仍发出（不因采纳时的清理被丢）」；「旧文件无字段的消息按 agent 处理丢弃；同一队列里明确标记的 shell 命令保留并发出」。
2. 【阻断】终端回合收尾仍可能被后续回合打乱。场景一：A 等正文时，B 在两次轮询之间完成，快照只看到 `done→done`，不经 `startTerminalTurn`，B 直接清掉了 A 的等待，A 没有完成提醒。场景二：B 首次被看到时已经是 `waiting`，A 的兜底读取把 B 的审批画面贴进 A 的完成卡。
   - 修法：把“上一回合仍在收尾等待时观察到新回合”统一成 `settleFinalWaitIncomplete` 一个入口。`applyTerminalChange` 里只要观察到同一终端出现新回合（`stateStartedAt` 变化，或 agent 行消失，不论新状态是 `working`、`waiting`、`blocked` 还是 `done`），先把 A 以“不完整，正文请看 /history”收尾并发完成提醒，再处理新回合；`startTerminalTurn` 也改调同一个入口（幂等）。A 的兜底读取只在没有新回合时才发起——新回合一到就把 `finalWait` 清掉，`stepTick` 的兜底自然不再发起。
   - 测试：「A 等正文时 B 在两次轮询之间跑完（只看到 done→done）：A 以“不完整”收尾，B 的正文不进 A 的卡」；「A 等正文时 B 首次被看到就是 waiting：A 以“不完整”收尾，B 的审批画面不贴进 A 的卡」。

### 验证（第四轮）

`npm run typecheck` 通过；`npm test` 连跑 3 次均 13 文件 / 415 通过（R2-FIX3 的 410 + 第四轮 5；`state.test.ts` 两处队列断言的期望随 `forAgent` 字段更新）；`npm run build` 通过。`void ctx.save`、`.then(() => true` 仍为零；所有 `claimSlot(` 的返回值都检查。真实冒烟复跑 `/tmp/orca-feishu-smoke-full/smoke.ts` 16 项全 PASS（约束同前）。
