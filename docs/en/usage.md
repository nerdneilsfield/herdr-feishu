**English** | [简体中文](../zh-CN/usage.md)

# Usage

This guide describes everyday use of herdr-feishu, one task at a time. For installation see [Setup](./setup.md), for the full lists of commands, buttons and limits see [Reference](./reference.md), and when something fails see [Troubleshooting](./troubleshooting.md).

The bot's replies and button labels are in Chinese. This guide quotes them exactly.

Two terms come up repeatedly. The **target** is the one terminal the chat is bound to; the plain text you send goes to it. A terminal is one herdr pane: an agent such as claude or codex, or a plain shell. The **reply card** is the card the bot keeps for each turn and updates while the agent works.

Send `/help` for the two-column menu. Choose **选择终端** to pick a terminal, or **消息队列** to inspect the queue and switch between queue, steer and interrupt. **刷新** refreshes the same card and **返回帮助** returns to the menu. Slow actions show “正在处理…”. For long output, **展开前文** reveals the lines above the visible tail.

## Pick a session, a workspace and a terminal

Send `/sessions`, or send any text while nothing is bound. The bot answers with a card titled "herdr · 选择 session".

1. The card lists the running herdr sessions, five per page, with the number of workspaces, how many agents are running or waiting for you, and "当前" for the session of the bound terminal. **上一页** and **下一页** turn the page, and **刷新** reloads the list. With no running session the bot says "目前没有在跑的 herdr session。请先在宿主机上启动 herdr。".
2. Press **展开** on a session. The card becomes "herdr · 选择 workspace · <session>" and lists its workspaces, five per page, with the project, status, number of terminals, and how many agents are running or waiting for you. **返回 session** goes back to the session list. An empty session says "这个 session 里没有 workspace。请先在 herdr 里创建。".
3. Press **展开** on a workspace. The card becomes "herdr · 选择终端" and lists the terminals of that workspace, agents and plain shells together.
4. Press **切换** on one. The card becomes "herdr · 当前终端", and the text you send now goes to that terminal.

On the terminal card, **刷新** stays on that level and **返回 workspace** goes back to that session's workspace list. The current target shows "当前" in place of a button.

Send `/status` at any time to see the current target: title, agent and state, workspace and directory. With nothing bound, the bot answers "当前未绑定终端，请先选择终端。".

Workspaces are shown as "<session> / <workspace name>" on the status, history and overview cards, because two sessions can have workspaces with the same name.

The binding follows the terminal, not its place in herdr: if you move a pane to another workspace in herdr, the binding stays.

## Send a message and follow the reply card

With a target bound, send plain text. The bot first answers "herdr 已受理（非任务完成），进展将在回复卡显示。". That sentence means herdr accepted the text. It does not mean the task is done. To an agent the text goes in as a prompt; to a plain shell it is typed and run as a command.

The bot then sends the reply card for the turn and updates it at most once a second while the agent works. The header reads "herdr · 处理中" or "herdr · 等待处理", and the card shows the terminal title, the last 20 lines of the screen and the elapsed time. The answer does not appear word by word, because herdr gives no assistant text and no tool name: the card is a view of the screen.

A reply card in progress has two buttons. **刷新** reads the screen now and updates the card. **改为手动刷新** turns automatic updates off: from then on the reply card is updated only when it is created, when you press **刷新**, and when the turn ends. The card then says "手动刷新：点“刷新”更新画面，本轮结束时自动更新。" and the button becomes **改为实时刷新**. The setting applies to every terminal and to later turns, and survives a restart. In manual mode the attention card and the "已完成" reminder are sent as usual.

When the turn ends, the header becomes "herdr · 已完成" and the card shows the last 20 lines of the screen, followed by "回答不完整（只有终端画面的尾部），请到 herdr 查看完整内容。". These lines include the agent CLI's own interface (input box, status bar), not only the answer. The final card appears a few seconds after the agent goes idle. When updating an existing card, the bot also sends "`<title>` · 已完成". A new completion card needs no separate text alert.

If the agent quits or its terminal is closed during a turn, the header becomes "herdr · 已结束" with the reason "agent 已退出", and the text message says "`<title>` · agent 已退出".

Selecting a terminal does not replay anything. The turn that had already ended is not announced. A turn that was already running when you selected the terminal gets no reply card until it ends.

## Send a message while the agent is busy

If you send a message while the agent is still on the previous turn, `/behavior` decides what happens. Send `/behavior` to see the setting, and `/behavior queue`, `/behavior steer` or `/behavior interrupt` to change it. The setting applies to every target and survives a restart.

A target that was just selected, switched to or restarted into also counts as busy until the bot has read its state, and so does one that is still sending an earlier message. Until then, whichever setting is active, the message is queued and the bot answers "正在读取会话状态，消息已排队，读取完成后本轮结束后发送。".

- `queue` (default): the message waits and is sent when the turn ends. The bot answers "已排队（第 n 条），本轮结束后发送。发 /queue 可查看。".
- `steer`: the message is sent into the running terminal at once. This happens only if the state has been read, no other message is being sent, and the target is not closing or waiting for an interrupt; otherwise the message is queued like a normal one and sent when the turn ends.
- `interrupt`: the message is put at the front of the queue, then the bot sends Esc to the terminal. If the agent does not stop within 3 polls, or another turn has started in the meantime, the message stays queued and the bot answers "打断没有生效，已排队，本轮结束后发送。". The same answer comes when no interrupt is started at all, because the state has not been read yet, another message is being sent, or an earlier interrupt is still waiting; the message is then only queued. If the queue is full the message is refused and nothing is interrupted.

While an `interrupt` is still waiting for the turn to stop, the next message is queued. It does not start a second interrupt.

Text sent while a switch is in progress is not sent; the bot answers "切换中：此消息未发送，请切换后重发。". A target that is being closed refuses messages as well.

Whether Esc stops a turn depends on the agent CLI.

Send `/queue` to list the queued messages of the current target, and `/queue clear` to remove them. Each target holds at most 20 messages; further ones are refused. The queue of an agent moves only when the turn is done, not while the agent waits at a prompt, and commands queued on a plain shell terminal go out as usual. If the state file cannot be written, queued messages pause, the bot says "状态写盘失败，排队的消息暂停发送", and sending resumes when the write works again. The full queue rules are in [Reference](./reference.md#busy-handling-and-the-queue).

## Answer an agent that needs you

When herdr reports an agent as blocked, which means the CLI shows an approval or question UI, the bot sends an "herdr · 需要处理" card. It shows the terminal screen and a pad of keys: **1**, **2**, **3**, **4**, **↑**, **↓**, **Tab**, **Enter**, **y**, **n**, **Esc**.

A key is sent to the terminal as it is (`herdr pane send-keys`), so read the screen before you press. After each press, wait for the card to refresh before the next. If the prompt changed before your press, the bot shows "提示已变化，请看最新的卡" and sends nothing. After a prompt changes, the old card becomes "herdr · 需要处理（已过期）" and loses its buttons.

herdr does not expose the content of the request and has no approve or deny call, so keys are the only way to answer. Ctrl-C is not offered. Some dialogs ignore some keys: claude's folder trust dialog ignores the digit keys, so use **↑**, **↓** and **Enter**.

A message sent to an agent that is blocked is refused by herdr before anything is typed. See [Troubleshooting](./troubleshooting.md#the-bot-says-the-message-was-not-sent-because-of-a-prompt).

## Stop a turn

There is no cancel button. To stop a turn, set `/behavior` to `interrupt` and send a message, so that the bot sends Esc first, or press **Esc** on the "需要处理" card when it is showing.

## Read the screen with /history

Send `/history` to see the last 40 lines of the current terminal's screen, under the title "herdr · 终端历史（摘录）". herdr keeps no transcript for the bot to read, so there is no older page: `/history more` answers "这次 /history 显示的是终端画面，没有更早的内容。".

## Manage terminals

These actions are on the second-level picker card ("herdr · 选择终端") or are commands.

**Open a terminal.** Press **新开终端**. herdr opens a plain shell in a new tab of that workspace, without taking focus, and it becomes the target.

**Start an agent.** Press **启动 agent** to list the agent kinds you can start. These are the kinds herdr supports whose executable of the same name is on the `PATH` of the herdr-feishu process. Press **选择** on one. herdr-feishu opens a new tab, runs `herdr agent start` in it, and the new agent becomes the target. If the agent stops at a start-up dialog, for example a folder trust prompt, you get the "需要处理" card for it.

**Switch.** Press **切换** on another terminal in the picker. The bot first checks that the terminal still exists. If it does not, the bot answers "未切换" with the reason and keeps the old binding.

**Close.** Send `/close` to close the bound pane (`herdr pane close`). The bot does not ask for confirmation. The binding is removed, the target's queue is dropped, the bot lists the queued messages it dropped, and it sends a new picker. While a target is being closed, a message sent to it is not delivered and the bot answers "这个终端正在关闭，消息未发送。"; a second `/close` before the first one finishes answers "这个终端正在关闭，请稍候。". If a message is still being sent, `/close` is refused with "正在发送，稍后再关"; during a switch it gets "切换中，请稍后再关闭。". If the outcome of the close is uncertain, the bot treats the target as closed, answers "关闭结果不确定，已解除绑定，丢掉 n 条排队消息：……" and lists the dropped messages.

**Create a workspace.** Send `/new <name>` to create a git worktree workspace from the repository of the bound terminal's workspace (`herdr worktree create --branch <name>`). A target must be bound, because it tells the bot which repository to use. On success the bot answers "已创建 workspace「<name>」。发 /sessions 刷新后就能选它。". If herdr has no git information for the bound workspace, the bot answers "没能创建 workspace（当前 workspace 不是 git 仓库）。".

**After the herdr server restarts.** The terminals and their processes are gone. The next time the bot checks, it removes the binding, lists the queued messages it dropped, says "绑定的终端已不存在（herdr 可能重启过）" and sends a picker. At startup it says "上次绑定的终端已不在（herdr 可能重启过）".

## Alerts about other terminals

When a terminal you are not bound to ends a turn or starts waiting for you, the bot sends a short card with one button: "herdr · 轮次已结束" or "herdr · 需要处理", with **切到这个终端**.

Press the button to switch the binding. If the terminal is gone, the bot answers with a note such as "未切换：目标终端不存在，保留原绑定。". The bot sends these cards only once it knows your chat, that is, after you have sent at least one message.

## Run commands on the host

`/shell <command>` runs a command on the machine where herdr-feishu runs. It does not go through herdr, so it also works while herdr is unreachable. The bot answers "已启动 #<id>" with the command and the working directory, and sends a result card when the command ends, with the exit code, the duration and the last 3000 characters of output.

The working directory is the directory of the workspace of the current target. With no binding, or when herdr cannot be read, it is the directory where herdr-feishu was started.

- `/shell` lists the 5 most recent jobs.
- `/shell log <id>` sends the current output of a job.
- `/shell kill <id>` sends SIGTERM to the job's process group.

A command that matches a dangerous pattern (deleting files, shutting down, privilege escalation, stopping herdr, and so on) first gets a "herdr · 确认执行" card with the reason, the command and the working directory. It runs only after you press **执行**; **取消** drops it. The list guards against slips and is not a barrier; the patterns are in [Reference](./reference.md#shell-commands).

Standard input is closed, so a command that waits for input fails at once instead of hanging.
