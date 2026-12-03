[English](../en/setup.md) | **简体中文**

# 安装与部署

第一次使用，先看[快速入门](./quickstart.md)：它按一条线从零走到在手机上收到回复。本文是完整的部署说明，包含 systemd 常驻、升级和卸载。

本文带你从零开始：创建飞书/Lark 应用，在 herdr server 所在的机器上运行 herdr-feishu，完成第一次对话，再把它交给 systemd 常驻运行。日常怎么用见[使用指南](./usage.md)，全部设置见[参考](./reference.md)，出了问题见[排错](./troubleshooting.md)。

飞书和 Lark 是同一个产品在国内和海外的两个名字，步骤相同，只有开发者后台的地址和 `HERDR_FEISHU_DOMAIN` 设置不同。

## 前提

- 运行 herdr-feishu 的机器上装了 herdr，它的 server 正在运行：`herdr server`（无界面），或者一个 detach 之后仍在运行的普通 `herdr` 会话。`herdr status server --json` 报告 server 在运行，就说明 CLI 和 server 都可用。已用 herdr 0.9.5 测试。
- `herdr` 在运行 herdr-feishu 的进程的 `PATH` 里，或者用 `HERDR_FEISHU_HERDR_CLI` 指定它的路径。
- 这台机器上装了 Node.js 22 或更高版本和 npm。
- 你有一个能创建企业自建应用的飞书/Lark 账号。如果组织要审核应用发布，第 6 步发布的版本需要管理员批准。

herdr-feishu 只连一个 herdr 会话，默认连 herdr 的默认会话。要连命名会话，在 herdr-feishu 的环境里设 herdr 自己的 `HERDR_SESSION=<名字>`，herdr CLI 会继承它。

## 1. 创建应用

为本项目单独创建一个飞书应用，不要和其他程序共用同一个应用的凭据。下面的后台菜单名称取自飞书官方文档，括号里是英文界面（Lark）里对应的名称。后台改版后可能略有出入，以后台为准。

1. 打开开发者后台，创建企业自建应用：
   - 飞书：<https://open.feishu.cn/app>
   - Lark：<https://open.larksuite.com/app>
2. 在 **基础信息 > 凭证与基础信息**（Basic Information > Credentials and Basic Information）里复制 **App ID** 和 **App Secret**。App ID 以 `cli_` 开头。App Secret 等同于密码：不要提交到仓库，也不要发进聊天。
3. 在 **应用能力 > 添加应用能力**（Application Capabilities > Add Application Capabilities）里添加 **机器人**（Bot）能力。

## 2. 开通权限

在 **开发配置 > 权限管理 > API 权限**（Development Configuration > Permission Management > API Permissions）里，以应用身份开通下面两项：

| 权限名称 | 权限标识 | 用途 |
| --- | --- | --- |
| 读取用户发给机器人的单聊消息 | `im:message.p2p_msg:readonly` | 读取发给机器人的私聊消息 |
| 以应用的身份发消息 | `im:message:send_as_bot` | 以应用身份发送消息 |

herdr-feishu 还会修改自己发过的卡片，例如把选择卡改成“当前终端”。更新卡片的接口接受 `im:message`、`im:message:send_as_bot`、`im:message:update` 中的任意一项，所以 `im:message:send_as_bot` 已经够用。飞书只允许更新 14 天内发送的消息，同一条消息每秒最多更新 5 次。

herdr-feishu 只服务私聊，不需要群聊权限。

## 3. 取得 open_id

herdr-feishu 只回应一个用户，用 open_id 识别。open_id 以 `ou_` 开头，并且属于某一个应用：同一个人在另一个应用里的 open_id 不同。以 `cli_` 开头的是 App ID，不是 open_id。

1. 打开 [API 调试台](https://open.feishu.cn/api-explorer)（API Explorer）。
2. 找到 **发送消息**（Send message）接口。在 **查询参数**（Query Parameters）页，把 `user_id_type` 设为 `open_id`，点 **快速复制 open_id**（Copy open_id）。
3. 在弹出的窗口里选中你自己，点 **复制成员 ID**（Copy Member ID）。
4. 确认复制到的值以 `ou_` 开头。

这个办法在私有化部署里不可用。也可以调用 **通过手机号或邮箱获取用户 ID** 接口（Obtain user ID via email or mobile number），它需要额外开通 `contact:user.id:readonly` 权限。

## 4. 安装并启动

在运行 herdr server 的机器上从最新的 GitHub Release 全局安装（需要 Node.js 22 或更高版本）：

```bash
npm install -g https://github.com/nerdneilsfield/herdr-feishu/releases/latest/download/herdr-feishu.tgz
```

安装后得到命令 `herdr-feishu`。`herdr-feishu --help` 打印用法。要装某一个固定版本，用那个版本自己的附件：`npm install -g https://github.com/nerdneilsfield/herdr-feishu/releases/download/v<版本>/herdr-feishu-<版本>.tgz`。

配置全部来自环境变量。必填的三项如下，可以在启动进程的 shell 里设置：

```bash
export HERDR_FEISHU_APP_ID=<App ID>
export HERDR_FEISHU_APP_SECRET=<App Secret>
export HERDR_FEISHU_OWNER_OPEN_ID=<你的 open_id>
```

也可以把变量写进一个文件，用 `--env-file` 读入。文件每行一个 `KEY=value`，不带 `export`，也不带引号。把文件权限设为 600，因为里面有 App Secret：

```bash
herdr-feishu --env-file <文件路径>
```

下面几项只在需要时设置：

- Lark：`HERDR_FEISHU_DOMAIN=lark`。不设置就连接飞书。
- `herdr` 不在 `PATH` 里：`HERDR_FEISHU_HERDR_CLI=<路径>`。
- 用的是命名的 herdr 会话：`HERDR_SESSION=<名字>`（herdr 自己的变量，不是 herdr-feishu 的设置）。
- 想把状态文件放在别处：`HERDR_FEISHU_STATE_FILE=<路径>`。

每个变量的完整说明见[参考](./reference.md#环境变量)。在前台启动：

```bash
herdr-feishu
```

日志先出现 `startup.config.loaded`，飞书/Lark 连接建立后出现 `startup.ready`。缺少必填变量时，日志是 `herdr-feishu: missing required env: …`，进程以状态码 1 退出。

启动时如果连不上 herdr，进程仍然启动，卡片上显示“herdr 未连接”，等某次轮询成功后恢复。

## 5. 打开长连接并订阅

herdr-feishu 自己建立 WebSocket 长连接来接收事件和卡片点击，所以不需要公网地址。后台只有在有客户端连着的时候才允许保存“长连接”订阅方式，因此这一步要在进程启动之后做。

1. 在 **开发配置 > 事件与回调 > 事件配置**（Development Configuration > Events and Callbacks > Event Configuration）里，把 **订阅方式**（Subscription Method）设为 **使用长连接接收事件**（Receive events using long connection），保存。
2. 在同一页添加事件 **接收消息**（Receive message，`im.message.receive_v1`）。
3. 打开 **回调配置**（Callback Configuration），把 **订阅方式** 设为 **使用长连接接收回调**（Receive callbacks using long connection），保存。
4. 在回调配置里添加 **卡片回传交互**（Card callback interaction，`card.action.trigger`）。

没有这个回调时，文字消息正常，卡片按钮点了没有反应。

## 6. 发布

权限、事件和回调的改动要发布新版本才生效。在 **应用发布 > 版本管理与发布**（Application Publishing > Version Management and Publishing）里选择 **创建版本**（Create Version），填写信息，确认你自己的账号在应用的可用范围内，然后申请发布。机器人能力同样要发布后才生效。如果需要企业管理员审核，等批准后再继续。可用范围的设置位置以后台为准。

## 7. 第一次对话

1. 在飞书/Lark 里打开和机器人的私聊，发任意文字。这条消息不会被转发。
2. 收到标题为“herdr · 选择 workspace”的卡片，列出 herdr server 里的 workspace，每页五个。
3. 点某个 workspace 的 **展开**，卡片变成它的终端列表。点某一项的 **切换**，卡片变成“herdr · 当前终端”。
4. 发一条文字。机器人回复“herdr 已受理（非任务完成），进展将在回复卡显示。”，这段文字出现在该终端里。
5. 回复卡跟着这一轮更新。一轮结束时，机器人发“`<标题>` · 已完成”，回复卡显示终端画面的最后几行。

想在聊天里直接开一个 agent，在列表上点 **启动 agent**；只要一个普通 shell，点 **新开终端**。两者都会在这个 workspace 里新开一个 herdr tab，不会抢走你自己 herdr 会话的焦点。更多操作见[使用指南](./usage.md)。

## 用 systemd 常驻运行

在 Linux 上，systemd 用户单元可以让进程常驻，并在失败后重启。把密钥放在只有你能读的文件里，先建文件并设为 600，再写入内容：

```bash
mkdir -p ~/.config/herdr-feishu
touch ~/.config/herdr-feishu/env
chmod 600 ~/.config/herdr-feishu/env
```

编辑这个文件，写入你的值：

```ini
HERDR_FEISHU_APP_ID=<App ID>
HERDR_FEISHU_APP_SECRET=<App Secret>
HERDR_FEISHU_OWNER_OPEN_ID=<你的 open_id>
```

`EnvironmentFile=` 读取普通的 `KEY=value` 行，不带 `export`，也不带引号。第 4 步里的 `HERDR_FEISHU_DOMAIN=lark` 等其他变量也写在这个文件里。

创建 `~/.config/systemd/user/herdr-feishu.service`：

```ini
[Unit]
Description=herdr-feishu: drive herdr agents from Feishu/Lark

[Service]
EnvironmentFile=%h/.config/herdr-feishu/env
ExecStart=/usr/bin/herdr-feishu
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
```

`ExecStart` 要写全局安装后 `herdr-feishu` 的绝对路径，用 `command -v herdr-feishu` 查。Node 由版本管理器安装时，这个路径会随版本管理器和 Node 版本而不同。`%h` 是你的家目录。systemd 单元不读 shell 的配置文件，所以单元里需要一行 `PATH`，包含 `herdr` 所在的目录（Node 由版本管理器提供时，还要包含 `node` 所在的目录）。在聊天里能启动哪些 agent，也是按这个 `PATH` 算的：只有 `PATH` 里有同名可执行文件的 agent 才会出现。用命名的 herdr 会话时，在单元里加 `Environment=HERDR_SESSION=<名字>`。`PATH` 这一点是推断，没有在这里测试过。

启动并查看日志：

```bash
systemctl --user daemon-reload
systemctl --user enable --now herdr-feishu.service
journalctl --user -u herdr-feishu.service -f
```

herdr-feishu 不必在 herdr server 之后启动。herdr 连不上期间，卡片上显示“herdr 未连接”，某次轮询成功后进程自行恢复。

用户服务通常在你最后一个登录会话结束时停止。`loginctl enable-linger` 的用途是让它在没有登录会话时继续运行。本文没有在任何系统上测试过这一点，请自行验证。

停止 herdr-feishu 不会停止 agent，因为 agent 跑在 herdr server 里。herdr-feishu 停止期间结束的轮次不会补发提醒。

## 升级

重新全局安装最新版本，然后重启进程：

```bash
npm install -g https://github.com/nerdneilsfield/herdr-feishu/releases/latest/download/herdr-feishu.tgz
systemctl --user restart herdr-feishu.service
```

不用 systemd 时，停掉前台进程再重新运行 `herdr-feishu`。

上面的 `latest` 链接始终指向最新的正式版。预发布版本（版本号里带 `-`，例如 `0.5.0-rc.1`）在 Release 页面上标为 prerelease，这个链接不会指向它。要试用，直接装那个版本：`npm install -g https://github.com/nerdneilsfield/herdr-feishu/releases/download/v<版本>/herdr-feishu-<版本>.tgz`。

这个项目最初叫 orca-feishu，操控的是 Orca。现在不再读旧的 `ORCA_FEISHU_*` 变量，也不读旧的状态文件 `~/.orca-feishu/state.json`，而是在 `~/.herdr-feishu/state.json` 里从空状态开始。把环境文件里的变量名改成 `HERDR_FEISHU_*`（`HERDR_FEISHU_HERDR_CLI` 取代 `ORCA_FEISHU_ORCA_CLI`），首次启动后重新选一次终端。`ORCA_USER_DATA_PATH` 不再使用。

状态文件有版本号。文件不是合法的 JSON 或结构不对时，进程会因 `state file is corrupt` 退出，处理办法见[排错](./troubleshooting.md#进程一启动就退出)。

## 可选：机器人菜单

在开发者后台可以添加机器人菜单项，点击后把一条命令当文字发出。菜单名直接用命令本身，动作选 **Send text message**（发送文字消息）：

| 菜单名 | 动作 |
| --- | --- |
| `/sessions` | 发送文字消息 |
| `/history` | 发送文字消息 |
| `/help` | 发送文字消息 |

有些版本的后台把菜单名当作消息内容发出，没有单独的内容字段；如果你的后台有这个字段，填同样的命令文字。改完要发布新版本。herdr-feishu 不读取菜单事件，收到的就是一条普通私聊文字。

## 卸载

按 Ctrl-C 停掉前台进程，或者停掉并删除服务：

```bash
systemctl --user disable --now herdr-feishu.service
rm ~/.config/systemd/user/herdr-feishu.service
npm uninstall -g herdr-feishu
```

停止 herdr-feishu 不影响 herdr 里的任何 agent 和终端。它不会删除状态文件和旁边的 `jobs/` 目录。想清掉它们，自己删除 `~/.herdr-feishu/`。

## 飞书官方文档

这些页面由飞书维护，内容可能变化。

- [应用配置说明](https://open.feishu.cn/document/develop-a-card-interactive-bot/faqs?lang=en-US)：机器人、权限、事件和回调的配置。
- [如何获取 Open ID](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid)
- [更新已发送的消息卡片](https://open.feishu.cn/document/server-docs/im-v1/message-card/patch)：权限与更新频率限制。
- [卡片回传交互通信](https://open.feishu.cn/document/feishu-cards/card-callback-communication)：3 秒响应时限。
