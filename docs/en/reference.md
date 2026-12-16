**English** | [简体中文](../zh-CN/reference.md)

# Reference

Environment variables, commands, cards and buttons, queue rules, reply texts, the state file and known limits. For installation see [Setup](./setup.md), for task-oriented guidance see [Usage](./usage.md), and for fixing failures see [Troubleshooting](./troubleshooting.md).

The bot's replies and buttons are in Chinese. This page quotes them exactly.

## Environment variables

herdr-feishu reads these environment variables at startup. It can also load them from a file with `herdr-feishu --env-file <path>`, one `KEY=value` per line. The polling interval (2 seconds) is not configurable.

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `HERDR_FEISHU_APP_ID` | yes | | App ID of the Feishu/Lark app. |
| `HERDR_FEISHU_APP_SECRET` | yes | | App Secret of the app. Never written to the log. |
| `HERDR_FEISHU_OWNER_OPEN_ID` | yes | | open_id of the one user the bot serves. Messages and card clicks from anyone else are rejected. |
| `HERDR_FEISHU_DOMAIN` | no | Feishu (China) | Empty or `feishu`: Feishu. `lark`: Lark (`https://open.larksuite.com`). Any other value is used as a full URL, for private deployments. |
| `HERDR_FEISHU_HERDR_CLI` | no | `herdr` (found on `PATH`) | Path of the `herdr` CLI. |
| `HERDR_FEISHU_STATE_FILE` | no | `~/.herdr-feishu/state.json` | Where the state is saved. Shell job logs go in a `jobs/` directory next to it. |

herdr-feishu uses every running herdr session; there is nothing to choose. Each herdr call passes `--session <name>` explicitly, so herdr's `HERDR_SESSION` does not matter.

If a required variable is empty or missing, the process logs `herdr-feishu: missing required env: <names>` and exits with status 1. Any other startup failure, including a state file that cannot be read (see [State file](#state-file)), also exits with status 1.

`/shell` commands run with the `$SHELL` of the herdr-feishu process, or `/bin/sh` if that is not an absolute path.

On SIGINT or SIGTERM the process closes the Feishu/Lark connection and exits. It waits at most 10 seconds. A second signal exits at once with status 1.

## Access control

- Only private chats are served. Group messages are ignored.
- Only the sender whose open_id equals `HERDR_FEISHU_OWNER_OPEN_ID` is served. Messages from bots are ignored.
- Only text and rich-text (post) messages are forwarded. Other message types are dropped without a reply.
- Card clicks from anyone else get the toast "无操作权限". A button whose payload is not one of the known actions gets "请求无效，请使用最新卡片重试".
- A message that Feishu delivers twice is handled once, by message ID.
- Card callbacks must be answered within 3 seconds. An action that has not finished after 2.5 seconds is answered with "正在处理…" first, continues in the background, and updates the card when done.

## Commands

A command must be the whole message. Any other text is a prompt: with a target bound it goes to that target, and without one the bot answers with the workspace picker and does not forward the text.

| Command | What it does |
| --- | --- |
| `/help` | Shows the help card. |
| `/sessions` | Sends a new workspace picker. |
| `/status` | Shows the current target. Without a binding: "当前未绑定终端，请先选择终端。" |
| `/overview` | Shows the state of herdr, the host and the agents: herdr version and the running sessions (for example "0.9.5 · 状态 2 个 session 在跑：a, b", or "没有在跑的 session"), poll health, host name, load, memory, uptime, and every workspace with its agents (plain shell terminals are not counted), those waiting for you listed first. |
| `/history` | Shows the last 40 lines of the current terminal's screen. |
| `/history more` | After a `/history`, answers "这次 /history 显示的是终端画面，没有更早的内容。" There is nothing older to page to. |
| `/behavior` | Shows how messages sent while the agent is busy are handled. `/behavior queue`, `/behavior steer` and `/behavior interrupt` change it. The choice is saved. |
| `/queue` | Lists the queued messages of the current target. `/queue clear` removes them. |
| `/new <name>` | Creates a git worktree workspace named `<name>` from the repository of the current target's workspace (`herdr worktree create --branch <name>`). Reply: "已创建 workspace「<name>」。发 /sessions 刷新后就能选它。" If herdr has no git information for the workspace: "没能创建 workspace（当前 workspace 不是 git 仓库）。" |
| `/close` | Closes the bound terminal (`herdr pane close`) without asking for confirmation, removes the binding and its queue, and sends a new picker. While the target is being closed, a message sent to it is refused with "这个终端正在关闭，消息未发送。", and a second `/close` gets "这个终端正在关闭，请稍候。". If a message is still being sent, `/close` is refused at once with "正在发送，稍后再关"; while a target switch is in progress it gets "切换中，请稍后再关闭。". If the outcome of the close is uncertain, the target is treated as closed and the bot answers "关闭结果不确定，已解除绑定，丢掉 n 条排队消息：……", listing each dropped message. |
| `/shell <command>` | Runs a command on the host. See [Shell commands](#shell-commands). |
| `/shell` | Lists the 5 most recent shell jobs. |
| `/shell log <id>` | Shows the current output of a job. |
| `/shell kill <id>` | Sends SIGTERM to the job's process group. |

A command with extra arguments gets a usage reply, for example "用法：/help", "用法：/history 或 /history more" or "用法：/close".

`/new` needs a bound target, to know which repository to use.

## Cards and buttons

All cards come from the bot and use Feishu card schema 2.0. Card titles start with "herdr · ". A navigation row at the bottom of most cards has **选择终端**, **总览**, **状态**, **历史** and **命令说明** (the card's own entry is left out; on the command list card the last button is **帮助**).

### Picking

Picking is three levels (session, workspace, terminal), in one card that is edited in place. Older picker, help and history cards keep working: pressing an old picker card makes it the current picker instead of being rejected. Only the key buttons of the "需要处理" card (they expire when the prompt changes) and the `/shell` confirmation card (it expires once replaced or handled, with the toast "这条确认已失效") expire.

| Card | Content | Buttons |
| --- | --- | --- |
| "herdr · 选择 session" | One row per running herdr session, five per page: workspace count, how many agents are running or waiting, and "当前" for the session of the bound terminal. With no running session: "目前没有在跑的 herdr session。请先在宿主机上启动 herdr。" | **展开**, **上一页**, **下一页**, **刷新** |
| "herdr · 选择 workspace · <session>" | Five workspaces of that session per page: project, status, terminal count, how many agents are running or waiting, and "当前" for the bound one. An empty session: "这个 session 里没有 workspace。请先在 herdr 里创建。" | **展开**, **上一页**, **下一页**, **返回 session**, **刷新** |
| "herdr · 选择终端" | The terminals of one workspace, agents and plain shells, with agent kind and state ("运行中", "空闲", "⚠️ 等待处理", "普通终端", "启动中"). | **切换** (the current target shows "当前"; a terminal that is still starting shows "暂不可选"), **新开终端**, **启动 agent**, **返回 workspace** (to the workspace list of that session), **刷新** |
| "herdr · 启动 agent" | The agent kinds herdr supports whose executable of the same name is on the `PATH` of the herdr-feishu process. | **选择** per agent, **返回 workspace**, **刷新** |
| "herdr · 当前终端" | Shown after switching and by `/status`: title, agent and state, workspace and directory. | Navigation row |

**新开终端** and **启动 agent** open a new herdr tab in the workspace without taking focus and bind the new terminal at once. **选择** on an agent kind opens the tab, runs `herdr agent start` and binds the agent; there is no further choice. **刷新** keeps you on the level you are on.

Because two sessions can have workspaces with the same name, workspaces are shown as "<session> / <workspace name>" on the "herdr · 当前终端" card, the history card, the overview, the header of the "herdr · 选择终端" card and the short "轮次已结束" / "需要处理" cards.

### During a turn

| Card | When | Content and buttons |
| --- | --- | --- |
| Reply card, header "herdr · 处理中" or "herdr · 等待处理" | The bound agent starts working | Title, the last 20 screen lines, elapsed time. With live refresh on, updated at most once a second; in manual mode only when you press "刷新" and when the turn ends, with a "手动刷新" note. Buttons: **刷新**, **改为手动刷新** (**改为实时刷新** in manual mode); the setting is global and saved. |
| Reply card, header "herdr · 已完成" | The turn ended | The last 20 screen lines, cut at 12,000 characters with a note, and "回答不完整（只有终端画面的尾部），请到 herdr 查看完整内容。". No buttons. |
| Reply card, header "herdr · 已结束" | The agent quit or its terminal closed | The reason "agent 已退出". |
| "herdr · 需要处理" | A terminal's agent is blocked on an approval or question | The terminal screen and these buttons: **1**, **2**, **3**, **4**, **↑**, **↓**, **Tab**, **Enter**, **y**, **n**, **Esc**. |
| "herdr · 需要处理（已过期）" | The prompt changed after the card was sent | The same card without buttons. |

Terminal keys are sent to the terminal as they are, with `herdr pane send-keys`. Before each key, herdr-feishu checks that the terminal still shows the same prompt. If not, the click gets "提示已变化，请看最新的卡" and nothing is sent. Other toasts: "已发送", "按键结果不确定，请看终端", "终端已不存在，按键未发送", "herdr 未连接，按键未发送", "核对失败，按键未发送，请稍后再按", "提示已变化，按键未发送，请看最新的卡", "herdr 拒绝了这次按键", "这个终端已不是当前绑定，未发送", "正在切换终端，请稍后再按".

When a turn ends, the bot also sends a short text, "`<title>` · 已完成". If the reply card could not be updated, the text carries the answer. When the agent quits, the text is "`<title>` · agent 已退出".

### Terminals you are not bound to

| Card | When | Buttons |
| --- | --- | --- |
| "herdr · 轮次已结束" | Another terminal finished a turn | **切到这个终端** |
| "herdr · 需要处理" (short, no screen) | Another terminal started waiting for input | **切到这个终端** |

They are sent only after the bot knows your chat, that is, once a binding record exists. If the terminal is gone when you press the button: "未切换：目标终端不存在，保留原绑定。" or a matching note.

### Other cards

| Card | Content | Buttons |
| --- | --- | --- |
| "herdr · 帮助" and "herdr · 命令说明" | A short guide, and the command list. | Navigation row |
| "herdr · 状态" | The `/overview` content. | **刷新**, **选择终端**, navigation row |
| "herdr · 终端历史（摘录）" | The last 40 screen lines. | Navigation row |
| "herdr · 确认执行" | A dangerous `/shell` command, with the reason, the command and the directory. | **执行**, **取消** |
| "herdr · shell #`<id>`" | The result of a shell job: state, duration, directory, command and output. | None |

## Busy handling and the queue

A target counts as busy while it is working, while an earlier message is still being sent, or right after you sent it something that polling has not yet seen. herdr state `unknown` on an agent is treated as busy too. So is a target that was just selected, switched to or restarted into, until the bot has read its state: while that is unknown, every `/behavior` queues the message and the bot answers "正在读取会话状态，消息已排队，读取完成后本轮结束后发送。". `/behavior` chooses what happens to a message sent in that time:

| Setting | Meaning | Bot confirms with |
| --- | --- | --- |
| `queue` (default) | Wait until the turn ends, then send. | "已排队（第 n 条），本轮结束后发送。发 /queue 可查看。" |
| `steer` | Send into the running terminal at once. It is sent directly only if the state has been read, no other message is being sent, and the target is not closing or waiting for an interrupt; otherwise the message is queued like a normal one and sent when the turn ends. | The normal acceptance message, or the queued reply. |
| `interrupt` | The message is put at the front of the queue first, then the interrupt starts: send Esc, wait up to 3 polls for the agent to stop, then send. If it does not stop, or another turn has started, the message stays at the front and goes out when the target is next idle. If the state has not been read yet, another message is being sent, or an earlier interrupt is still waiting, no interrupt is started and the message is only queued. If the queue is full the message is refused and nothing is interrupted. | The normal acceptance message, or "打断没有生效，已排队，本轮结束后发送。". |

Esc stops a turn only if the agent CLI treats it that way. After a failed interrupt, the message is never sent into the turn that is still running. While an `interrupt` is still waiting, the next message is queued; a second interrupt is not started. While the target is being closed or a switch is in progress, every setting refuses the message: "这个终端正在关闭，消息未发送。" or "切换中：此消息未发送，请切换后重发。". The setting is global, not per target, and survives restarts.

Queue rules:

- Each target has its own queue, first in first out, with room for 20 messages. A message beyond that is refused: "队列已满（上限 20 条），本条未加入。先发 /queue 查看或清空。"
- When the bound target is idle, the first message is sent, and the next one waits until that turn ends, so each queued message gets a turn of its own. An agent's queue moves only when its state is idle or finished ("空闲"), not while it waits at a prompt. Commands queued on a plain shell terminal (no agent) go out as usual. Only the bound target's queue moves; if you switch away and back, it resumes once the target is idle.
- If herdr cannot be reached, the message stays at the front and is tried again after herdr comes back. The bot tells you once.
- If the agent is blocked, herdr refuses the message before it types anything ("agent_blocked"). The bot answers "agent 正在等待你处理提示，这条消息没有发出。请先处理提示，再重发。" and the message is removed from the queue; it is not sent again.
- If herdr refuses the message or the terminal no longer exists, the message is removed and the bot says which one. If the result of a send is uncertain, the message is also removed and the bot asks you to check. It is never sent twice.
- If the agent quits or the binding is lost (terminal closed, herdr server restarted), the queue is dropped and the bot lists what was lost. If an agent quits while you are switched away or herdr-feishu is stopped, then when you select that terminal again or the process restarts, the messages that were queued for the agent are dropped too and the bot answers "终端里的 agent 已退出，这些排队消息没有发出：……"; they must not be typed into the shell as commands. Commands queued on the shell itself are not affected.
- If the state file cannot be written, a message being dequeued is not sent and stays at the front, and the bot says once "状态写盘失败，排队的消息暂停发送". The next successful poll tries again, and sending resumes once the write works.
- The queue is saved in the state file, and a restart carries on with it. A target that is still busy when the process starts keeps its queue waiting until that turn ends. A message that was being sent when the process stopped is not sent again; the bot tells you it may already have gone out.

## Send results

| Bot reply | Meaning |
| --- | --- |
| "herdr 已受理（非任务完成），进展将在回复卡显示。" | herdr accepted the text. It does not mean the task is done. |
| "herdr 未连接，消息未发送" | The last poll of herdr failed. |
| "当前终端不可用（不存在或已关闭），消息未发送，请重新选择终端。" | The terminal is gone. |
| "agent 正在等待你处理提示，这条消息没有发出。请先处理提示，再重发。" | The agent is blocked on a prompt. herdr refused the message. |
| "herdr 拒绝了这条消息，消息未发送。" | herdr refused the text for another reason. |
| "发送结果不确定，请到 herdr 核对，未自动重发" | The send was attempted but the outcome is unknown. Never resent. |
| "核对终端状态失败，消息未发送，请稍后重试。" | The check before sending failed. |
| "切换中：此消息未发送，请切换后重发。" | A switch is in progress. |

Messages to an agent go through `herdr agent prompt`. Messages to a plain shell go through `herdr pane run`.

## Shell commands

`/shell <command>` runs the rest of the line, unchanged, with [`$SHELL`](#environment-variables). The bot answers "已启动 #<id>" with the command and directory, and sends a result card when the job ends.

- The working directory is the directory of the workspace of the current target. Without a binding, or when herdr cannot be read, it is the directory herdr-feishu was started in.
- Standard input is closed, so a command that waits for input fails at once instead of hanging.
- Jobs run detached and keep running if herdr-feishu restarts. Their exit code is kept in a file, so the result is still reported afterwards. A job killed by a signal is reported as "已结束（没有退出码，可能被信号终止）".
- The result card shows at most the last 3,000 characters of output. The full log is `<jobs>/<id>.log`, and the card names the path.
- The 20 most recent jobs are kept. Only finished jobs are dropped.
- When a command cannot be started, the bot answers "命令未能启动。".

A command that matches one of these patterns gets an "herdr · 确认执行" card first, and runs only after **执行**:

| Reason shown | Matches |
| --- | --- |
| 删除文件 | `rm` |
| 改分区或磁盘 | `mkfs`, `fdisk`, `parted`, `dd` |
| 关机或重启 | `shutdown`, `reboot`, `halt`, `poweroff` |
| 停止或重启服务 | `systemctl` or `service` with `stop`, `restart`, `reload`, `disable`, `mask` |
| 杀进程 | `kill`, `pkill`, `killall` |
| 装或卸系统包 | `apt`, `apt-get`, `dnf`, `yum`, `pacman`, `brew`, `nix` with `upgrade`, `install`, `remove`, `purge`, `uninstall` and similar |
| 装或卸依赖 | `npm`, `pnpm`, `yarn`, `bun` with `install`, `add`, `remove`, `update`, `link` and similar |
| 动 herdr 自己 | `herdr` with `server stop`, `session stop`, `session delete`, `workspace close`, `worktree remove` |
| 丢弃 git 历史或改动 | `git reset --hard`, `git clean -f`, `git push --force` or `-f` |
| 递归改权限或属主 | `chmod` or `chown` with `-R` |
| 提权执行 | `sudo` |
| 覆盖系统文件 | `>` into `/etc`, `/usr`, `/boot`, `/var/lib` |

The list guards against slips and is not a barrier: a command can be rephrased to avoid the patterns, but only the owner can send one. A pending confirmation is saved; pressing an outdated one says "这条确认已失效". **取消** answers "已取消，未执行。".

## State file

The state is JSON at `HERDR_FEISHU_STATE_FILE`, written through a temporary file and a rename, with mode 600. It holds:

- the binding: the chat, the bound terminal, and which picker card is current;
- the message queue of each target and the `/behavior` setting;
- shell jobs (the last 20) and the pending confirmation;
- the IDs of the last 500 handled messages, so that a repeated delivery is not forwarded twice;
- the last 500 notification keys, so that the same event is not announced twice.

It does not hold terminal screens or secrets. Queued messages are stored as you wrote them. The terminal is identified by herdr's `terminal_id`.

The format has a version number, currently 3. A file that is not valid JSON, or has the wrong structure, makes the process exit with `state file is corrupt: <path>`. Move the file away and start again; the binding is lost and the rest is rebuilt. The state file of the old orca-feishu is not read, because the default path differs.

At startup the saved binding is checked against herdr. If the terminal no longer exists, the bot says "上次绑定的终端已不在（herdr 可能重启过）" and sends a picker. After a restart of the herdr server the old terminals are gone and their processes have ended, so the binding is always dropped. A binding saved by 0.2.0 or earlier holds ids without a session, so after an upgrade that terminal is not found: the bot says the bound terminal no longer exists and shows the picker, and you pick again. "返回 workspace" on an old picker card from 0.2.0 or earlier goes back to the session list. Moving a pane to another workspace does not change its `terminal_id`, so the binding survives that.

## Log

The log goes to the process's standard output and error as lines of the form `[herdr-feishu] {"event": …}`. Lines caused by a message carry `sourceMessageId`. The App Secret, URL query strings, bearer tokens and values of `app_secret`, `access_token`, `refresh_token`, `authToken`, `auth_token` and `password` are replaced with `[redacted]`.

## Known limits

- One bot, one user, private chat only.
- Text and rich-text messages only.
- Only terminal mode exists. There is no structured chat view: no transcript, no tool display, and no assistant text. The reply card shows the screen, and the final card shows the last 20 screen lines (cut at 12,000 characters), which include the agent CLI's own interface. `/history` shows only the last 40 screen lines.
- herdr does not expose the request behind a permission prompt and has no approve or deny call, so the screen and key buttons stand in. Ctrl-C is not offered. Some dialogs ignore some keys: claude's folder trust dialog ignores the digit keys, so use **↑**, **↓** and **Enter**.
- There is no cancel button. Whether Esc interrupts a terminal depends on the agent CLI.
- herdr is polled every 2 seconds with `herdr api snapshot`; there is no event subscription. A state that appears and disappears between two polls can be missed: a turn that starts and ends between two polls and was not sent from this chat may not be announced, and a short blocked prompt may not get a card.
- Events are not stored. A turn that ends while herdr-feishu is stopped is not announced when it starts again. A turn that had already ended when you selected the terminal is not announced either, and a turn that was already running then gets its card only when it ends.
- If you start a new turn in herdr yourself after the bot saw the target idle but before the message went out, the message is typed into that turn.
- After `/close` takes effect, if writing the state file keeps failing and the process crashes at that moment, the restart restores the binding and queue from before the close.
- If you switch away while a message is being sent, the agent quits, and you switch back, you may get two differently worded notices. The message is not sent again.
- After the herdr server restarts, the terminals and their processes are gone. Choose a terminal again.
- `/new` works only for a workspace that herdr reports git information for.
- Just before it writes a key, the adapter takes a fresh snapshot and sends the key only if the agent still shows the prompt the bot last checked; the window in which a prompt could still be swapped is the time between that snapshot and the key write (about a dozen milliseconds). A prompt that changed in that window gets "提示已变化，按键未发送，请看最新的卡".
- The binding follows a terminal to another workspace when the bot next reads that terminal's state (agent changes, a send, `/status`). A plain shell with no agent is only read on a send or `/status`, so until then `/shell` and `/new` may still use its old workspace.
- After the herdr server restarts, workspace ids are renumbered. Create buttons on older cards carry the workspace name: if the name no longer matches, nothing is created, the card is redrawn as the current workspace list and the bot answers "workspace 列表已变化，已刷新，请重新选择". Cards made before this check have no name and still act on the id as before.
- The agent kinds you can start are those herdr supports whose executable of the same name is on the `PATH` of the herdr-feishu process.
- At most 20 queued messages per target and 20 kept shell jobs.
- Verified end to end against a real herdr 0.9.5 server with codex, with Feishu/Lark replaced by a stand-in. A real Feishu/Lark app has not been run end to end.
