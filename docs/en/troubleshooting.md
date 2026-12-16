**English** | [简体中文](../zh-CN/troubleshooting.md)

# Troubleshooting

Find the cause and the fix by symptom. Start with the log: `journalctl --user -u herdr-feishu.service` under systemd, otherwise the terminal where you ran `herdr-feishu`. Log lines look like `[herdr-feishu] {"event": …}`.

The log does not contain the App Secret or the text of your prompts. Error lines do include the message of the underlying library error, so read a log before sharing it.

To check the herdr side, run this as the user that runs herdr-feishu:

```bash
herdr session list
herdr --session <name> status server --json
```

If `HERDR_FEISHU_HERDR_CLI` points elsewhere, use that path.

## The process exits right after starting

**The log says `herdr-feishu: missing required env: …`.** A required variable is missing. It did not reach the environment of the process. Export the variables in the shell that starts it, or check `EnvironmentFile=` in the systemd unit (one `KEY=value` per line, no `export`, no quotes), or check the file given to `--env-file`. The names start with `HERDR_FEISHU_`; the old `ORCA_FEISHU_` names are not read.

**The log says `state file is corrupt: <path>`.** The state file is not valid JSON or has the wrong structure. Move the file away with `mv` and start again. The binding is lost, so choose a terminal again; the rest is rebuilt.

**The log says `could not resolve bot identity` or another Feishu/Lark error.** Most likely the App ID or App Secret is wrong, the Bot capability is off, or `HERDR_FEISHU_DOMAIN` does not match your account. Recheck both values and the Bot capability. For a Lark account set `HERDR_FEISHU_DOMAIN=lark`.

## The bot does not answer

The process runs, but a message gets no reply. Check in this order:

1. Look for `feishu.message.received` in the log. If it is missing, Feishu did not deliver the message to the process. Confirm that the app version is published, that the event `im.message.receive_v1` is added, and that the subscription method is the long connection. See [Setup](./setup.md#5-turn-on-the-long-connection-and-subscribe).
2. If `feishu.message.received` is there together with `feishu.message.rejected`, read `reason`:
   - `sender_not_allowed`: the sender's open_id is not `HERDR_FEISHU_OWNER_OPEN_ID`. Check the open_id. It starts with `ou_` and is valid only within this app.
   - `not_p2p`: the message came from a group chat. Only private chats are served.
   - `unsupported_content_type`: the message is not text or rich text, for example an image or a file. These get no reply.
   - `bot_sender`: the message came from a bot.
3. If the message was accepted and the bot answers "处理这条消息时出错，未发送，请稍后重试。", the log has a `session.failed` line. Use its `scope` and error message as the lead.

## Card buttons do nothing

You press a button and nothing happens, and the log has no `feishu.card.action.received`. The card callback is not arriving. In the developer console, confirm that **Card callback interaction** (`card.action.trigger`) is subscribed, that the method is the long connection, and that a new version was published. If text messages work and buttons do not, this is the most likely missing item.

When the button does show a message, look it up:

| Message | Cause | What to do |
| --- | --- | --- |
| "这条确认已失效" | The `/shell` confirmation card was replaced by a newer confirmation, or the command was already confirmed or cancelled | Send the `/shell` command again. |
| "无操作权限" | The person who pressed is not `HERDR_FEISHU_OWNER_OPEN_ID` | Use the owner's account. |
| "请求无效，请使用最新卡片重试" | The button's payload is not a known action | Send `/sessions` or `/status` for a new card. |
| "提示已变化，请看最新的卡" | A terminal's prompt changed after this card was sent | Use the newest "herdr · 需要处理" card. |
| "这个终端已不是当前绑定，未发送" | You pressed a key on the card of a terminal that is no longer the target | Switch back to that terminal, or use the newest card. |
| "正在处理…" | The action took more than 2.5 seconds and continues in the background | Wait for the card to update. |

## The bot says "herdr 未连接"

**Symptom.** The picker says "⚠️ herdr 未连接，操作不可用", or the bot answers "herdr 未连接，消息未发送", "herdr 未连接，关不了终端。" or similar.

**Cause.** herdr-feishu reads the state of herdr every 2 seconds: `herdr session list --json`, then `herdr --session <name> api snapshot` for each running session. The last read failed; if one running session's snapshot fails, the whole poll counts as failed. Typical reasons: the herdr server is not running (herdr reports `server_not_running`), the path in `HERDR_FEISHU_HERDR_CLI` or the `PATH` of the process does not contain `herdr`. A session that is stopped is not shown, and with no running session the picker says so.

**How to check.**

1. Run `herdr session list` as the user that runs herdr-feishu, then `herdr --session <name> status server --json` for each session shown as running. If it reports a running server, the CLI and the server work.
2. If the command is not found, set `HERDR_FEISHU_HERDR_CLI` to the right path, or fix the `PATH` of the unit.
3. The log line `herdr.poll.failed` marks the moment the state went from healthy to failing. It is logged once.

**What to do.** Start the herdr server (`herdr server`, or a normal `herdr` session) or fix `HERDR_FEISHU_HERDR_CLI`. herdr-feishu does not need a restart; it recovers after the next successful poll. A process that started while herdr was unreachable runs normally.

## The bot says the target is being closed, switched or sent to

**Symptom.** After a text: "这个终端正在关闭，消息未发送。" or "切换中：此消息未发送，请切换后重发。". After `/close`: "这个终端正在关闭，请稍候。", "切换中，请稍后再关闭。" or "正在发送，稍后再关".

**Cause.** The message or `/close` arrived before an earlier `/close`, switch or send had returned. Nothing is sent to a terminal that is being closed, and nothing is queued for it. Text sent during a switch is not sent either.

**What to do.** Wait for "已关闭当前终端，已解除绑定。" and the new picker, or for the switch or send to finish, then send again. A refused message was not sent. If `/close` answers "关闭结果不确定，已解除绑定，丢掉 n 条排队消息：……", the bot treated the terminal as closed and listed the dropped messages; check in herdr and resend if you need to.

## The terminal is gone after a herdr restart

**Symptom.** The bot answers "绑定的终端已不存在（herdr 可能重启过），已解除绑定。请重新选择终端。" or "当前终端不可用（不存在或已关闭），消息未发送，请重新选择终端。", or at startup says "上次绑定的终端已不在（herdr 可能重启过）", and then sends a picker.

**Cause.** The binding uses herdr's `terminal_id`. When the herdr server restarts, the old terminals and their processes are gone, and a closed terminal is gone too. Moving a pane to another workspace does not cause this: the `terminal_id` stays.

**What to do.** Choose a terminal again on the new picker. When the binding is removed, the terminal's queue is dropped with it, and the bot lists what was dropped.

## Keys on the "需要处理" card have no effect

You press a key and nothing happens, or you see "终端已不存在，按键未发送" or "herdr 拒绝了这次按键".

- "提示已变化，请看最新的卡": the card belongs to a prompt that is no longer current. Use the newest card.
- "核对失败，按键未发送，请稍后再按": herdr could not be read just before the key, so nothing was sent and the card is still valid. Press again.
- "按键结果不确定，请看终端": the key was sent but no clear result came back. Look at the terminal in herdr before you decide.
- If the toast says "已发送" but the screen does not change, the agent CLI did not react to the key. herdr-feishu only delivers the key to the terminal. claude's folder trust dialog ignores the digit keys; use **↑**, **↓** and **Enter**.

## No completion alert, or the reply card does not update

herdr-feishu learns about changes by polling every 2 seconds and has no event stream, so these cases are expected:

- A turn that ends while herdr-feishu is stopped is not announced after it starts again.
- A turn that starts and ends between two polls and was not sent from this chat may not be announced. A blocked prompt that appears and is answered between two polls may not get a card.
- A terminal you just selected does not announce a turn that had already ended, and a turn that was already running then gets its card only when it ends.
- The reply card updates at most once a second, and Feishu accepts at most 5 updates per second for one message.
- The answer appears on the reply card only when the turn ends, a few seconds after the agent goes idle. It is the tail of the screen, not the agent's answer text, so it can include the CLI's input box and status bar. When the card cannot be written, the screen tail is attached to the alert text.
- After a restart, a target that is still busy keeps its queued messages until that turn ends. A message sent right after selecting, switching or restarting, before the state has been read, is queued too.
- An agent's queue moves only when the turn is done, not while the agent waits at a prompt.
- If polling only sees a short turn go from ended to ended, the previous turn's reply card closes as incomplete.
- If the state file cannot be written, queued messages pause and the bot says "状态写盘失败，排队的消息暂停发送". Check the permissions and free space of the state file's directory; sending resumes on the next successful poll after the write works.
- If an agent quits while you are switched away or herdr-feishu is stopped, the messages queued for it are dropped and the bot answers "终端里的 agent 已退出，这些排队消息没有发出：……". They are never typed into the shell as commands; resend them if you need to.

If nothing updates at all, first check that polling works, as described under "herdr 未连接".

## The bot says the send result is uncertain

**Symptom.** "发送结果不确定，请到 herdr 核对，未自动重发", or a queued message "不确定是否送达".

**Cause.** herdr-feishu sent the request but got no clear result, for example because the request timed out. The message may have arrived.

**What to do.** Look at the terminal in herdr and decide whether to send it again. herdr-feishu never resends on its own, so the same message cannot arrive twice.

## The bot says the message was not sent because of a prompt

**Symptom.** "agent 正在等待你处理提示，这条消息没有发出。请先处理提示，再重发。"

**Cause.** The agent is blocked on an approval or question. herdr refuses a prompt to a blocked agent before it types anything, so nothing was typed.

**What to do.** Answer the prompt with the key buttons on the "需要处理" card, then send the message again. The message is not resent automatically.

## A shell command does not start

**Symptom.** After `/shell`, the bot answers "命令未能启动。".

**Cause.** herdr-feishu could not start the shell. Typical reasons are a working directory that does not exist, or a `$SHELL` that points to a program that cannot be executed. The working directory is the directory of the current target's workspace, or the directory where herdr-feishu was started when nothing is bound.

**What to do.** Check that the working directory exists. If `$SHELL` is not an absolute path, herdr-feishu uses `/bin/sh`; check whether the systemd unit sets it.

## A workspace cannot be created with /new

**Symptom.** "没能创建 workspace（当前 workspace 不是 git 仓库）。" or another reason in the brackets.

**Cause.** `/new` runs `herdr worktree create` from the bound terminal's workspace, and herdr has no git information for that workspace. Other reasons come from herdr, for example a branch name that already exists.

**What to do.** Bind a terminal in a workspace that herdr opened from a git repository, or create the workspace in herdr.

## The agent list is empty or lacks an agent

**Symptom.** The "herdr · 启动 agent" card says "这个 herdr 上还没有登记 agent CLI。请先在 herdr 里安装。", or an agent you have installed is missing.

**Cause.** The list contains the agent kinds herdr supports whose executable of the same name is on the `PATH` of the herdr-feishu process. A systemd unit does not read your shell profile, so its `PATH` is short.

**What to do.** Add the directory of the agent's executable to the `PATH` of the process, then restart herdr-feishu and press **启动 agent** again.

## The state file is corrupt

See the entry `state file is corrupt` under "The process exits right after starting".
