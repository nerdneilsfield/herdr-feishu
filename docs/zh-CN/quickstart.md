[English](../en/quickstart.md) | **简体中文**

# 快速入门

本文带你从零开始，在一台机器上跑起 herdr-feishu，并用手机在飞书里给 agent 发一条提示词、看到它的回复。你不需要事先创建过飞书应用，也不需要用过 herdr。

## 你会得到什么

做完之后，你可以在飞书和机器人的私聊里选一个 herdr 终端，给里面的 claude 或 codex 发提示词，在回复卡上看进展，一轮结束时收到提醒。

整条链路上有四个部分，全部运行在同一台机器上，只有飞书应用在飞书的服务器上：

```text
飞书应用（机器人） <-- 长连接 --> herdr-feishu 进程 <-- herdr CLI --> herdr server <--> claude / codex 等 agent
```

| 部分 | 作用 | 由谁提供 |
| --- | --- | --- |
| 飞书应用 | 提供机器人，收发消息和卡片 | 你在飞书开发者后台创建 |
| herdr-feishu | 在聊天和 herdr 之间转发 | 本项目，用 npm 安装 |
| herdr server | 托管 workspace、终端和 agent | [herdr](https://herdr.dev) |
| agent CLI | 真正干活的 claude、codex 等 | 你自己安装并登录 |

herdr-feishu 主动连接飞书，所以机器不需要公网地址。

你需要准备：

- 一台 Linux 或 macOS 机器，能长期开着。
- Node.js 22 或更高版本，以及 npm。
- 一个能创建企业自建应用的飞书账号。个人账号如果没有所属企业，先在飞书里创建一个企业（官方流程见文末链接）。
- 预计 30 分钟，其中大半花在飞书开发者后台。这个时间是估计值。

使用 Lark（国际版）时，步骤相同，开发者后台是英文界面，名称以后台为准，英文对照见 [English quick start](../en/quickstart.md)。

## 1. 安装 herdr 并让 server 保持运行

herdr-feishu 通过 `herdr` 命令控制 herdr server，所以先装 herdr。Linux 和 macOS 用官方安装脚本：

```bash
curl -fsSL https://herdr.dev/install.sh | sh
```

macOS 也可以用 Homebrew：`brew install herdr`。其他安装方式见 [herdr 安装文档](https://herdr.dev/tui/docs/install/)。

确认命令可用。如果提示找不到 `herdr`，重开终端，或检查安装目录是否在 `PATH` 里：

```bash
herdr --version
```

然后让 server 在后台持续运行。选下面一种：

- 有图形终端或能 SSH 登录时，运行 `herdr`，它会启动默认会话，或接入已有的会话。进入界面后，按 `ctrl+b`，松开，再按 `q`，detach 界面。detach 之后 server 和里面的程序继续运行。
- 想要纯后台、没有界面时，在一个常驻的终端（例如 tmux 里）运行 `herdr server`。这个命令会一直占用该终端。

检查 server 是否在运行：

```bash
herdr status server --json
```

输出里的 `running` 为 `true`，说明 server 在运行。未运行时的输出以 `{"status":"not_running","running":false,` 开头。

herdr-feishu 要选一个 workspace 来用。如果还没有，用下面的命令为你的项目目录建一个，`<项目目录>` 和 `<名字>` 换成你自己的：

```bash
herdr workspace create --cwd <项目目录> --label <名字>
```

在 herdr 界面里新建 workspace 也可以，操作见 [herdr 文档](https://herdr.dev/tui/docs/quick-start/)。

## 2. 确认 agent CLI 已安装并登录

herdr-feishu 不安装 agent。在这台机器上装好 claude 或 codex 中的至少一个，并在终端里登录、能正常对话。

聊天里“启动 agent”列表只显示可执行文件在 herdr-feishu 进程的 `PATH` 里的 agent。所以请在第 4 步用同一个终端启动 herdr-feishu，或者在环境里把 `PATH` 设对。

## 3. 创建飞书应用

这一步在飞书开发者后台完成，会得到 App ID、App Secret 和你自己的 open_id。后台菜单名取自飞书官方文档，改版后可能略有不同，以后台为准。

### 3.1 创建应用并取得 App ID 和 App Secret

1. 用浏览器打开飞书开发者后台 <https://open.feishu.cn/app>，登录后创建**企业自建应用**，填写名称和描述。名称就是你在飞书里搜索机器人时看到的名字。
2. 打开应用，在**基础信息**下的**凭证与基础信息**里，找到 **App ID** 和 **App Secret**。App ID 以 `cli_` 开头。先记下这两个值，第 4 步要用。

### 3.2 添加机器人能力

在**应用能力**下的**添加应用能力**里，添加**机器人**。

### 3.3 开通权限

在**开发配置**下的**权限管理**里，打开 **API 权限**，以应用身份开通这两项：

| 权限名称 | 权限标识 |
| --- | --- |
| 读取用户发给机器人的单聊消息 | `im:message.p2p_msg:readonly` |
| 以应用的身份发消息 | `im:message:send_as_bot` |

herdr-feishu 只服务私聊，不需要群聊权限。更新已发送的卡片所需的权限，`im:message:send_as_bot` 已经覆盖。

### 3.4 取得你自己的 open_id

herdr-feishu 只回应一个人，用 open_id 识别。open_id 形如 `ou_c99c5f35d542efc7ee492afe11af19ef`，以 `ou_` 开头。它属于某一个应用：同一个人在另一个应用里的 open_id 不同，所以要用这个应用取。以 `cli_` 开头的是 App ID，不是 open_id。

最简单的办法是用 API 调试台：

1. 打开 <https://open.feishu.cn/api-explorer>，在 API 调试台里找到**发送消息**接口，并选择你刚创建的应用。
2. 在**查询参数**页，把 `user_id_type` 设为 `open_id`，点**快速复制 open_id**。
3. 在弹出的窗口里搜索或选中你自己，点**复制成员 ID**。
4. 确认复制到的值以 `ou_` 开头。

这个办法在私有化部署的飞书里不可用。也可以调用**通过手机号或邮箱获取用户 ID**接口，它需要额外开通 `contact:user.id:readonly` 权限。

此时先不要发布应用，也先不要配置事件订阅。事件订阅要等 herdr-feishu 运行起来后才能保存，见第 5 步。

## 4. 安装并启动 herdr-feishu

先安装。命令从最新的 GitHub Release 安装，会得到 `herdr-feishu` 命令：

```bash
npm install -g https://github.com/nerdneilsfield/herdr-feishu/releases/latest/download/herdr-feishu.tgz
```

如果提示没有权限写入全局目录，请改用 Node 版本管理器（如 nvm）安装的 Node，或者把 npm 的全局目录设到你的家目录下，不要直接用 `sudo`。

> **注意：** App Secret 等同于密码，任何拿到它的人都能冒充你的应用。不要提交到 git 仓库，不要发进聊天，也不要贴进 issue 或日志分享。下面把它存放在权限为 600 的文件里，只有你自己的账号能读。

> **注意：** 机器人收到的普通文字会作为提示词发给 agent，`/shell` 命令会以你的账号在这台机器上执行任意命令。open_id 填错或填成别人的，会让那个人获得这些能力。务必确认 `HERDR_FEISHU_OWNER_OPEN_ID` 是你自己的 open_id。

创建环境文件，先建文件并设权限，再写入内容：

```bash
mkdir -p ~/.config/herdr-feishu
touch ~/.config/herdr-feishu/env
chmod 600 ~/.config/herdr-feishu/env
```

用编辑器打开 `~/.config/herdr-feishu/env`，写入三行，值换成你在第 3 步得到的。每行一个 `KEY=value`，不带 `export`，不带引号：

```ini
HERDR_FEISHU_APP_ID=<App ID>
HERDR_FEISHU_APP_SECRET=<App Secret>
HERDR_FEISHU_OWNER_OPEN_ID=<你的 open_id>
```

使用 Lark（国际版）时，再加一行 `HERDR_FEISHU_DOMAIN=lark`，并把第 3 步的开发者后台地址换成 <https://open.larksuite.com/app>。

在前台启动：

```bash
herdr-feishu --env-file ~/.config/herdr-feishu/env
```

启动成功时，日志里按顺序出现下面几行，中间还有别的行。示例省略了部分字段，ID 只显示末尾 6 位：

```text
[herdr-feishu] {"event":"startup.config.loaded",...}
[herdr-feishu] {"event":"feishu.connect.started",...}
[herdr-feishu] {"event":"feishu.connected",...}
[herdr-feishu] {"event":"startup.ready","herdrReady":true}
```

出现 `startup.ready` 说明进程已经连上飞书。`"herdrReady":true` 说明也连上了 herdr；如果是 `false`，回到第 1 步检查 server。缺少必填变量时，进程打印 `herdr-feishu: missing required env: …` 并退出，检查环境文件的变量名和每行格式。

保持这个终端运行，继续第 5 步。

## 5. 在飞书后台打开长连接并发布

herdr-feishu 自己建立 WebSocket 长连接来接收消息和卡片点击。后台只有在已经有客户端连着时，才允许保存“长连接”订阅方式，所以必须先完成第 4 步。

回到开发者后台，打开你的应用：

1. 在**开发配置**下的**事件与回调**里，打开**事件配置**。把**订阅方式**设为**使用长连接接收事件**，保存。
2. 在同一页添加事件**接收消息**（`im.message.receive_v1`）。
3. 打开**回调配置**。把**订阅方式**设为**使用长连接接收回调**，保存。
4. 在回调配置里添加**卡片回传交互**（`card.action.trigger`）。没有它，文字消息能用，卡片按钮点了没有反应。
5. 在**应用发布**下的**版本管理与发布**里，点**创建版本**，填写版本号和更新说明，确认你自己在应用的可用范围内，然后提交发布。

权限、事件和回调的改动，以及机器人能力，都要发布版本后才生效。如果你的企业要求管理员审核，等审核通过。自建应用不需要飞书官方审核，只需要企业管理员批准。可用范围的设置位置以后台为准。

发布后没有额外的验证步骤，直接进入第 6 步。

## 6. 第一次对话

1. 在飞书里搜索你的应用名称，打开和机器人的私聊，发任意文字，例如“你好”。这条文字不会转发给 agent。
2. 机器人回复标题为“herdr · 选择 session”的卡片。如果写着“目前没有在跑的 herdr session”，在宿主机上启动 herdr。如果你的 session 的 workspace 卡写着“这个 session 里没有 workspace”，回第 1 步建一个 workspace，再发 `/sessions`。
3. 点你的 session 后面的**展开**，再点要用的 workspace 后面的**展开**，卡片变成“herdr · 选择终端”。
4. 如果列表里已有运行着 claude 或 codex 的终端，点它的**切换**。否则点**启动 agent**，在列表里点要用的 agent 后面的**选择**。机器人会在这个 workspace 里新开一个 herdr tab 并运行该 agent，卡片变成“herdr · 当前终端”。
5. 给 agent 发一条文字，例如“列出当前目录的文件”。机器人先回复“herdr 已受理（非任务完成），进展将在回复卡显示。”，这句话只表示 herdr 收下了文字。
6. 回复卡随后出现，标题栏是“herdr · 处理中”，显示终端画面的最后几行。一轮结束时，标题栏变成“herdr · 已完成”，机器人另发一条“`<标题>` · 已完成”。

到这里，你已经从手机发出提示词并看到了回复。

agent 第一次在某个目录启动时，可能停在目录信任之类的对话框上。机器人会发“herdr · 需要处理”卡，显示终端画面和一排按键按钮，点按钮相当于在终端里按键。先看清画面再按。

回复卡显示的是终端画面，不是整理过的回答文字，所以里面会带着 agent 界面的输入框和状态栏。需要完整内容时，到 herdr 里看。

## 7. 先认识这几条命令

命令必须是整条消息。其他文字都当作提示词。

| 命令 | 作用 |
| --- | --- |
| `/sessions` | 重新发 session 选择卡，用来换终端 |
| `/status` | 显示当前绑定的终端 |
| `/history` | 显示当前终端画面的最后 40 行 |
| `/queue` | 查看 agent 忙时排队的消息；`/queue clear` 清空 |
| `/shell <命令>` | 在这台机器上执行命令 |
| `/help` | 显示帮助卡 |

> **注意：** `/shell` 以运行 herdr-feishu 的账号在这台机器上执行任意命令，没有沙箱。匹配到删除文件、关机、提权、停止 herdr 等模式的命令，机器人会先发“herdr · 确认执行”卡，点**执行**才会运行。这份清单只用来防手滑，不是安全边界，没匹配到的命令会直接运行。完整模式见[参考](./reference.md#shell-命令)。

agent 正在工作时再发消息，默认进队列，等这一轮结束再发。更多用法见[使用指南](./usage.md)，全部命令、按钮和设置见[参考](./reference.md)。

## 常见卡点

先看运行 `herdr-feishu` 的终端里的日志。每行形如 `[herdr-feishu] {"event":…}`。

| 现象 | 原因和处理 |
| --- | --- |
| 后台保存不了“使用长连接接收事件” | 后台要求此时有客户端连着。确认 `herdr-feishu` 正在运行且日志里有 `feishu.connected`，再保存。 |
| 给机器人发消息，没有任何回复，日志里也没有 `feishu.message.received` | 消息没到进程。检查：应用版本是否已发布（机器人能力也要发布才生效）；事件**接收消息**是否已添加；订阅方式是否为长连接并已保存；你的账号是否在应用的可用范围内。 |
| 日志里有 `feishu.message.rejected`，`reason` 是 `sender_not_allowed` | 发消息的人不是 `HERDR_FEISHU_OWNER_OPEN_ID`。重新取 open_id，确认以 `ou_` 开头，且是在这个应用里取的，不是 `cli_` 开头的 App ID。 |
| `reason` 是 `not_p2p` | 消息来自群聊。只服务私聊，请在和机器人的单聊里发。 |
| 文字能回复，卡片按钮点了没有反应 | 没有订阅**卡片回传交互**（`card.action.trigger`），或回调的订阅方式不是长连接，或改完没有发布新版本。 |
| 卡片写着“herdr 未连接” | herdr server 没在运行，或 herdr-feishu 找不到 `herdr`。用同一个账号运行 `herdr session list` 和 `herdr --session <名字> status server --json` 检查。找不到命令时设 `HERDR_FEISHU_HERDR_CLI=<herdr 的路径>`。server 恢复后不用重启 herdr-feishu。 |
| “启动 agent”列表是空的，或缺 claude、codex | 列表只含可执行文件在 herdr-feishu 进程 `PATH` 里的 agent。在能运行 `claude` 或 `codex` 的同一个终端里启动 herdr-feishu，或把它们所在目录加进 `PATH`，重启后再点**启动 agent**。 |
| 启动时日志是 `could not resolve bot identity` 等飞书错误 | 多半是 App ID 或 App Secret 填错、没有添加机器人能力，或使用 Lark 却没设 `HERDR_FEISHU_DOMAIN=lark`。 |

更多症状见[排错](./troubleshooting.md)。要让 herdr-feishu 在后台常驻、开机自启，见[安装与部署](./setup.md#用-systemd-常驻运行)。

## 参考

herdr 官方文档：

- 安装：<https://herdr.dev/tui/docs/install/>
- 快速开始：<https://herdr.dev/tui/docs/quick-start/>
- 会话状态（detach 与 server）：<https://herdr.dev/tui/docs/session-state/>
- CLI 参考：<https://herdr.dev/tui/docs/cli-reference/>

飞书官方文档：

- 长连接订阅事件：<https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case>
- 配置回调订阅方式：<https://open.feishu.cn/document/event-subscription-guide/callback-subscription/configure-callback-request-address>
- 卡片回传交互（3 秒响应时限）：<https://open.feishu.cn/document/feishu-cards/card-callback-communication>
- 应用配置说明（创建应用、机器人、权限、事件、发布的完整流程）：<https://open.feishu.cn/document/develop-a-card-interactive-bot/faqs>
- 接收消息事件（`im.message.receive_v1` 所需权限）：<https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/events/receive>
- 发送消息（权限与机器人能力要求）：<https://open.feishu.cn/document/server-docs/im-v1/message/create>
- 如何获取 Open ID：<https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid>
- 自建应用开发流程（创建企业、发布与管理员审核）：<https://open.feishu.cn/document/home/introduction-to-custom-app-development/self-built-application-development-process>
