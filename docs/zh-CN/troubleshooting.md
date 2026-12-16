[English](../en/troubleshooting.md) | **简体中文**

# 排错

按症状查原因和处理办法。先看日志：用 systemd 运行时是 `journalctl --user -u herdr-feishu.service`，否则是运行 `herdr-feishu` 的那个终端。日志每行形如 `[herdr-feishu] {"event": …}`。

日志不含 App Secret 和你发的提示词，但错误行会带底层库的错误消息，分享日志前先读一遍。

排查 herdr 一侧时，用运行 herdr-feishu 的同一个用户执行：

```bash
herdr session list
herdr --session <名字> status server --json
```

`herdr` 在 `HERDR_FEISHU_HERDR_CLI` 指向别处时，用那个路径。

## 进程一启动就退出

**日志是 `herdr-feishu: missing required env: …`。** 缺少必填变量。变量没有进入启动进程的环境。在启动的 shell 里导出它们，或检查 systemd 的 `EnvironmentFile=`（每行 `KEY=value`，不带 `export` 和引号），或检查 `--env-file` 指向的文件。变量名以 `HERDR_FEISHU_` 开头，旧的 `ORCA_FEISHU_` 名字不再读取。

**日志是 `state file is corrupt: <路径>`。** 状态文件不是合法 JSON，或者结构不对。用 `mv` 把文件移开再启动，绑定会丢失，需要重新选择终端，其余内容会重建。

**日志是 `could not resolve bot identity` 或其他飞书/Lark 错误。** 多半是 App ID 或 App Secret 填错，没有添加 Bot 能力，或者 `HERDR_FEISHU_DOMAIN` 与账号不匹配。重新核对这两个值和 Bot 能力；Lark 账号要设 `HERDR_FEISHU_DOMAIN=lark`。

## 机器人不回消息

进程在运行，但发消息没有任何回复。按顺序检查：

1. 在日志里找 `feishu.message.received`。没有，说明飞书没有把消息送到进程：确认应用版本已经发布，事件 `im.message.receive_v1` 已添加，订阅方式是长连接。见[安装与部署](./setup.md#5-打开长连接并订阅)。
2. 有 `feishu.message.received`，同时有 `feishu.message.rejected`，看 `reason`：
   - `sender_not_allowed`：发送者的 open_id 不是 `HERDR_FEISHU_OWNER_OPEN_ID`。核对 open_id，它以 `ou_` 开头，并且只在这个应用里有效。
   - `not_p2p`：消息来自群聊，只服务私聊。
   - `unsupported_content_type`：不是文字或富文本消息，比如图片和文件，这类消息不回复。
   - `bot_sender`：消息来自机器人。
3. 收到并接受了消息，机器人回复“处理这条消息时出错，未发送，请稍后重试。”，日志里有 `session.failed`，把这一行的 `scope` 和错误消息作为线索。

## 卡片按钮没有反应

点了按钮没有任何提示。日志里没有 `feishu.card.action.received`，说明卡片回调没有送到：在开发者后台确认已订阅 **Card callback interaction**（`card.action.trigger`），订阅方式是长连接，并且发布了新版本。文字消息能用而按钮不能，多半是这一项没有配。

按钮有提示时，看提示：

| 提示 | 原因 | 办法 |
| --- | --- | --- |
| “这条确认已失效” | `/shell` 的确认卡已经被新的确认取代，或这条命令已经确认、取消过 | 重新发送 `/shell` 命令。 |
| “无操作权限” | 点按钮的人不是 `HERDR_FEISHU_OWNER_OPEN_ID` | 用 owner 账号操作。 |
| “请求无效，请使用最新卡片重试” | 按钮内容不是已知动作 | 发 `/sessions` 或 `/status` 拿新卡。 |
| “提示已变化，请看最新的卡” | 终端的提示在这张卡发出后变了 | 用最新的“herdr · 需要处理”卡。 |
| “这个终端已不是当前绑定，未发送” | 在一个已经不是当前目标的终端的卡上按了键 | 先切换回那个终端，或看最新的卡。 |
| “正在处理…” | 操作超过 2.5 秒，仍在后台进行 | 等卡片更新。 |

## 提示“herdr 未连接”

**现象。** 选择卡写着“⚠️ herdr 未连接，操作不可用”，或者机器人回复“herdr 未连接，消息未发送”“herdr 未连接，关不了终端。”之类。

**原因。** herdr-feishu 每 2 秒读一次 herdr 的状态：先 `herdr session list --json`，再对每个在跑的 session 执行 `herdr --session <名字> api snapshot`。最近一次读取失败；只要有一个在跑的 session 读不出快照，整次轮询就算失败。常见原因：herdr server 没在运行（herdr 报 `server_not_running`）；`HERDR_FEISHU_HERDR_CLI` 的路径或进程的 `PATH` 里找不到 `herdr`。已停止的 session 不显示，没有在跑的 session 时选择卡会这么说。

**怎么查。**

1. 用运行 herdr-feishu 的同一个用户执行 `herdr session list`，再对每个显示在跑的 session 执行 `herdr --session <名字> status server --json`。报告 server 在运行，说明 CLI 和 server 都可用。
2. 命令找不到时，把 `HERDR_FEISHU_HERDR_CLI` 设成正确的路径，或者修正单元里的 `PATH`。
3. 日志里的 `herdr.poll.failed` 标记状态从正常变成失败的那一刻，只记一次。

**怎么办。** 启动 herdr server（`herdr server`，或一个普通的 `herdr` 会话），或者修正 `HERDR_FEISHU_HERDR_CLI`。herdr-feishu 不需要重启，下一次轮询成功后自行恢复。在 herdr 连不上时启动的进程运行正常。

## 机器人说正在关闭、正在切换或正在发送

**现象。** 发文字后：“这个终端正在关闭，消息未发送。”或“切换中：此消息未发送，请切换后重发。”。发 `/close` 后：“这个终端正在关闭，请稍候。”“切换中，请稍后再关闭。”或“正在发送，稍后再关”。

**原因。** 这条消息或 `/close` 到达时，前一次 `/close`、切换或发送还没有返回。正在关闭的终端不会收到任何消息，也不会为它排队。切换期间发的文字同样不会发送。

**怎么办。** 等到“已关闭当前终端，已解除绑定。”和新的选择卡，或者等切换、发送结束，再重发。被拒绝的消息没有发出。如果 `/close` 回复“关闭结果不确定，已解除绑定，丢掉 n 条排队消息：……”，机器人按已关闭处理并列出了丢掉的消息；到 herdr 里核对，需要的话重发。

## herdr 重启后终端不在了

**现象。** 机器人回复“绑定的终端已不存在（herdr 可能重启过），已解除绑定。请重新选择终端。”或“当前终端不可用（不存在或已关闭），消息未发送，请重新选择终端。”，或者启动时说“上次绑定的终端已不在（herdr 可能重启过）”，随后发一张选择卡。

**原因。** 绑定用的是 herdr 的 `terminal_id`。herdr server 重启后，旧的终端和它们的进程都没了；被关掉的终端也不在了。把 pane 移到别的 workspace 不会导致这个现象：`terminal_id` 不变。

**怎么办。** 在新的选择卡上重新选终端。绑定解除时，这个终端的队列一并丢弃，机器人会列出丢掉的内容。

## “需要处理”卡上的按键没有效果

点了键没有反应，或者看到“终端已不存在，按键未发送”“herdr 拒绝了这次按键”。

- “提示已变化，请看最新的卡”：这张卡属于已经不是当前的提示，用最新的卡。
- “核对失败，按键未发送，请稍后再按”：发键前读不到 herdr，没有发送，卡仍然有效。过一会儿再按。
- “按键结果不确定，请看终端”：键发出去了，但没有拿到明确结果。先到 herdr 里看终端再决定。
- 提示“已发送”但画面没变，是 agent CLI 没有对这个键做出反应，herdr-feishu 只负责把键送到终端。claude 的目录信任对话框不认数字键，要用 **↑**、**↓** 和 **Enter**。

## 没有收到完成提醒，或回复卡不更新

herdr-feishu 靠每 2 秒轮询得知变化，没有事件流，所以下面这些情况是预期内的：

- herdr-feishu 停止期间结束的轮次，重启后不会补发提醒。
- 不是从这个聊天发出、在两次轮询之间开始又结束的一轮，可能不提醒。在两次轮询之间出现又被回答掉的 blocked 提示，可能没有卡。
- 刚选中的终端，已经结束的那一轮不提醒；选中时正在跑的那一轮，要等它结束才有卡。
- 回复卡最多每秒更新一次，飞书对同一条消息每秒最多接受 5 次更新。
- 回答只在一轮结束时出现在回复卡上，在 agent 变空闲后几秒。内容是终端画面的尾部，不是 agent 的回答文字，所以可能带着 CLI 的输入框和状态栏。卡片写不进去时，画面尾部会附在提醒文字里。
- 重启之后，仍然忙的目标保留它排队的消息，等这一轮结束。刚选中、切换或重启后、读到状态之前发的消息也会排队。
- agent 的队列只在这一轮完成时推进，agent 停在提示上等你处理时不发。
- 轮询只看到一个很短的轮次从结束到结束时，上一轮的回复卡会以“不完整”收尾。
- 状态文件写不进去时，排队的消息暂停发送，机器人提示“状态写盘失败，排队的消息暂停发送”。检查状态文件所在目录的权限和剩余空间；写盘恢复后，下一次轮询成功就会继续发送。
- 你切走期间或 herdr-feishu 停止期间 agent 退出，为它排的消息会被丢弃，机器人回复“终端里的 agent 已退出，这些排队消息没有发出：……”。它们不会被当作命令敲进 shell，需要的话重发。

如果什么都不更新，先确认轮询是否正常，办法见“herdr 未连接”一节。

## 机器人说发送结果不确定

**现象。** “发送结果不确定，请到 herdr 核对，未自动重发”，或排队的消息提示“不确定是否送达”。

**原因。** herdr-feishu 发出了请求，但没有拿到明确的结果，比如请求超时。消息可能已经送到。

**怎么办。** 到 herdr 里看终端，再决定要不要重发。herdr-feishu 自己绝不重发，所以同一条消息不会送达两次。

## 机器人说消息没有发出，请先处理提示

**现象。** “agent 正在等待你处理提示，这条消息没有发出。请先处理提示，再重发。”

**原因。** agent 停在审批或提问上。herdr 对 blocked 的 agent 会在写入任何内容之前拒绝提示词，所以通常什么都没有写进去。这句话说得比较谨慎，到终端看一眼最保险。

**怎么办。** 用“需要处理”卡上的按键处理这个提示，然后重发消息。这条消息不会自动重发。

## shell 命令没有启动

**现象。** 发 `/shell` 后机器人回复“命令未能启动。”。

**原因。** herdr-feishu 没能启动 shell。常见原因是工作目录不存在，或 `$SHELL` 指向的程序不能执行。工作目录是当前目标所在 workspace 的目录，没有绑定时是启动 herdr-feishu 时所在的目录。

**怎么办。** 检查工作目录是否存在。`$SHELL` 不是绝对路径时 herdr-feishu 用 `/bin/sh`；检查 systemd 单元有没有设置它。

## /new 建不了 workspace

**现象。** “没能创建 workspace（当前 workspace 不是 git 仓库）。”，或括号里是别的原因。

**原因。** `/new` 在绑定终端所在的 workspace 上运行 `herdr worktree create`，而 herdr 里没有这个 workspace 的 git 信息。其他原因来自 herdr，例如分支名已经存在。

**怎么办。** 绑定一个由 herdr 从 git 仓库打开的 workspace 里的终端，或者直接在 herdr 里建 workspace。

## 启动 agent 的列表是空的，或缺某个 agent

**现象。** “herdr · 启动 agent”卡写着“这个 herdr 上还没有登记 agent CLI。请先在 herdr 里安装。”，或者你装了的某个 agent 不在列表里。

**原因。** 列表里是 herdr 支持的 agent 种类中，herdr-feishu 进程的 `PATH` 里有同名可执行文件的那些。systemd 单元不读 shell 的配置文件，它的 `PATH` 很短。

**怎么办。** 把 agent 可执行文件所在的目录加进进程的 `PATH`，然后重启 herdr-feishu，再点一次 **启动 agent**。

## 状态文件损坏

见“进程一启动就退出”一节里的 `state file is corrupt`。
