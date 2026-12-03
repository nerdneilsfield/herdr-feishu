# 用 herdr 替换 Orca

Plan readiness: ready.

## 目标与范围

飞书侧的交互不变（命令、两级选择卡、队列、回复卡、提醒、按键卡、`/shell`），底层从 Orca 换成 herdr 0.9.5 的 TUI server（`herdr [--session <name>] server`）。
Owner 的决定（2026-12-03）：删掉 Chat 形态；回合结束的正文和 `/history` 只用终端画面；环境变量改名为 `HERDR_FEISHU_*`，默认状态文件 `~/.herdr-feishu/state.json`，不迁移旧状态；`/new <名字>` 在绑定 workspace 的 repo 上建 git worktree，不是 git 仓库就报错。
调研：`docs/zh-CN/herdr-migration-research.md`（另一 agent 的报告）与本文的事实一节。

## 实测事实（本机 herdr 0.9.5，测试 session `fsprobe`）

- `herdr api snapshot` 一次返回 `workspaces`、`tabs`、`panes`、`agents`。手动启动的 agent 也在 `agents` 里（`name` 为 null）。普通 shell pane 的 `agent_status` 是 `unknown` 且没有 `agent` 字段。
- 成功输出在 stdout：`{"id":…,"result":{…}}`；失败在 stderr：`{"error":{"code","message"},"id":…}`，退出码 1。`pane read` 成功时输出纯文本。
- 错误码：`server_not_running`、`pane_not_found`、`agent_not_found`、`agent_blocked`（agent prompt 在写入前拒绝）、`agent_not_ready`（agent start 时 agent 卡在启动对话框，agent 仍在）。
- `pane run <pane> <text>`、`agent prompt <pane> <text>`、`pane send-text` 把文字原样当一个参数，`--help` 不会被当成 flag。
- `pane send-keys <pane> enter esc up down tab 1 y n` 都接受。
- pane 跨 workspace 移动：`pane_id` 变，`terminal_id` 不变。server 完整重启：`pane_id` 会复用，旧 `terminal_id` 消失（见调研报告）。
- 状态 `idle|working|blocked|done|unknown`；`state_change_seq` 每次状态变化递增；`completion_seq` 标记完成的那次空闲，被查看后 `done` 变 `idle`，`completion_seq` 不变。没有时间戳，没有 transcript、工具信息。

## 设计

- 终端身份：`paneKey` = `terminal_id`（绑定、队列、去重的键），`handle` = 当前 `pane_id`（发命令用，每次从最新快照取）。server 重启后旧 `terminal_id` 不在，按“目标已不在”处理，不会投错进程。
- 状态映射：`working`→working，`blocked`→blocked，`idle`/`done`→done，`unknown` 且有 agent→working（忙，不出队）。没有 agent 的 pane 是普通 shell（state null）。
- `stateStartedAt`：适配层本地时间，只在映射后的状态或 `completion_seq` 变化时刷新。idle/done 互换不产生事件；两次轮询之间跑完的一轮也能看到。
- `lastAssistantMessage`、`tool`、`sessionId` 恒为 null；回合结束直接截画面（`pane read --source recent-unwrapped`）。
- 发送：有 agent 的 pane 用 `agent prompt`（`agent_blocked` → `prompt_blocked`），普通 shell 用 `pane run`。
- 新开终端：`tab create --workspace <id> --cwd <dir> --no-focus`；启动 agent 再接 `agent start <kind>-<随机> --kind <kind> --pane <id>`，`agent_not_ready` 也算启动成功。
- 已装 agent：herdr 支持的 kind 中，PATH 里有可执行文件的。
- 仍调 CLI、轮询快照，不直连 socket、不订阅事件：CLI 单次约 11 ms，无注入问题；事件不带 `completion_seq`，最终仍要读快照。漏了短暂变化再加订阅。
- `/shell` 危险规则改为拦 `herdr server stop|reload`、`herdr workspace close`、`herdr session stop|delete`。

## 执行

### T1：删掉 Chat（仍在 Orca 上）

Status: done（1f678ef）
删 `contracts.ts` 的 Chat 类型、方法、卡片构造器与动作，`session.ts`/`state.ts`/`cards.ts`/`channel.ts`/`history.ts`/`live-replies.ts` 的 Chat 分支，`server/orca-rpc.ts` 与 `test/orca-rpc.test.ts`，测试中的 Chat 用例。“启动 agent”选了 agent 后直接以终端启动。
验收：`npm run typecheck`、`npm test` 通过。

### T2：herdr 适配层

Status: done（a830751）
新 `server/herdr.ts` 替换 `server/orca.ts`；`OrcaPort`→`HerdrPort`；去掉 `readTranscript`；配置与入口改名；`shell.ts` 规则；卡片文案；`test/herdr.test.ts` 用实测输出验证状态映射、`stateStartedAt` 规则、错误码。
验收：typecheck、test 通过；用 fsprobe session 和 codex 冒烟：选终端、发消息、回复卡、回合结束、按键。

### T3：文档

Status: done
`AGENTS.md`、README 改成 herdr 的事实与缺口。

## 进度

冒烟（2026-12-03，`HERDR_SESSION=fsprobe`，真实 herdr 0.9.5 + codex，飞书端口为替身）：选 workspace、选终端、发消息、回复卡刷新、回合结束提醒、审批时的按键卡按 y、`/history`、`/status`、新开终端并往 shell 发命令、`/close`、从卡片启动 codex 并自动绑定、`/new` 建 worktree，均按预期。
冒烟中发现并修正：`pane run`/`pane send-keys` 成功时没有输出被当成结果不明；agent 启动期间 `unknown`+`launch_pending` 被当成一轮结束。
herdr server 完整重启：`w2:p7` 被复用、terminal_id 变了，本程序启动时提示“上次绑定的终端已不在”并解绑，之后的消息没有进入那个 pane。
未验证：真实飞书应用端到端。
