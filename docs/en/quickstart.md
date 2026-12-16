**English** | [简体中文](../zh-CN/quickstart.md)

# Quick start

This guide takes you from nothing to sending a prompt from your phone in Feishu/Lark and seeing the agent's reply. You do not need to have created a Feishu app or used herdr before.

## What you get

When you finish, you can pick a herdr terminal in a private chat with the bot, send prompts to the claude or codex running in it, follow progress on a reply card, and get a message when a turn ends.

The chain has four parts. Three of them run on one machine; only the Feishu app lives on Feishu's servers:

```text
Feishu app (bot) <-- long connection --> herdr-feishu process <-- herdr CLI --> herdr server <--> agents such as claude, codex
```

| Part | What it does | Where it comes from |
| --- | --- | --- |
| Feishu app | Provides the bot; sends and receives messages and cards | You create it in the Feishu developer console |
| herdr-feishu | Relays between the chat and herdr | This project, installed with npm |
| herdr server | Hosts workspaces, terminals and agents | [herdr](https://herdr.dev) |
| Agent CLI | The program that does the work, such as claude or codex | You install it and sign in |

herdr-feishu opens the connection to Feishu itself, so the machine needs no public address.

You need:

- A Linux or macOS machine that can stay on.
- Node.js 22 or later, and npm.
- A Feishu account that can create a custom (self-built) app. If your personal account belongs to no organization, create one in Feishu first (the official process is linked at the end).
- About 30 minutes, most of it in the developer console. This is an estimate.

For Lark (international), the steps are the same. The console is in English there and its label names can differ from the Chinese names used below; the English names in [Setup](./setup.md) follow the official English documentation.

## 1. Install herdr and keep a server running

herdr-feishu controls the herdr server through the `herdr` command, so install herdr first. On Linux and macOS, use the official installer:

```bash
curl -fsSL https://herdr.dev/install.sh | sh
```

On macOS you can also run `brew install herdr`. Other methods are in the [herdr install documentation](https://herdr.dev/tui/docs/install/).

Check that the command works. If the shell cannot find `herdr`, open a new terminal or check that the install directory is on `PATH`:

```bash
herdr --version
```

Then keep a server running in the background. Choose one:

- With a graphical terminal or an SSH login, run `herdr`. It starts the default session or attaches to the existing one. Inside the interface, press `ctrl+b`, release, then press `q` to detach. After you detach, the server and the programs in it keep running.
- For a pure background server without an interface, run `herdr server` in a terminal that stays open, such as one inside tmux. The command occupies that terminal.

Check that the server is running:

```bash
herdr status server --json
```

`"running":true` in the output means the server is running. When it is not running, the output starts with `{"status":"not_running","running":false,`.

herdr-feishu needs a workspace to pick. If you have none, create one for your project directory. Replace `<project directory>` and `<name>` with your own values:

```bash
herdr workspace create --cwd <project directory> --label <name>
```

You can also create a workspace in the herdr interface; see the [herdr documentation](https://herdr.dev/tui/docs/quick-start/).

## 2. Check that an agent CLI is installed and signed in

herdr-feishu does not install agents. Install at least one of claude or codex on this machine, sign in, and confirm it works in a terminal.

The "启动 agent" list in the chat shows only agents whose executable is on the `PATH` of the herdr-feishu process. In step 4, start herdr-feishu from a terminal where `claude` or `codex` runs, or set `PATH` accordingly.

## 3. Create the Feishu app

You do this in the Feishu developer console. It yields an App ID, an App Secret and your own open_id. The menu names below come from the official Feishu documentation. The console can change, and the console is authoritative.

### 3.1 Create the app and get the App ID and App Secret

1. Open the Feishu developer console at <https://open.feishu.cn/app>, sign in, and create an enterprise self-built app (**企业自建应用**). Enter a name and a description. The name is what you search for in Feishu to find the bot.
2. Open the app. Under **基础信息** (Basic Information), in **凭证与基础信息** (Credentials and Basic Information), find the **App ID** and the **App Secret**. The App ID starts with `cli_`. Note both values for step 4.

### 3.2 Add the bot capability

Under **应用能力 > 添加应用能力** (Application Capabilities > Add Application Capabilities), add **机器人** (Bot).

### 3.3 Grant permissions

Under **开发配置 > 权限管理** (Development Configuration > Permission Management), open **API 权限** (API Permissions), and enable these two at the application level:

| Permission name | Permission identifier |
| --- | --- |
| 读取用户发给机器人的单聊消息 | `im:message.p2p_msg:readonly` |
| 以应用的身份发消息 | `im:message:send_as_bot` |

herdr-feishu serves private chats only, so no group-chat permission is needed. `im:message:send_as_bot` already covers updating cards that the bot has sent.

### 3.4 Get your own open_id

herdr-feishu answers one person, identified by an open_id. An open_id looks like `ou_c99c5f35d542efc7ee492afe11af19ef` and starts with `ou_`. It belongs to one app: the same person has a different open_id in another app, so you must get it from this app. A value that starts with `cli_` is the App ID, not an open_id.

The simplest way is the API Explorer:

1. Open <https://open.feishu.cn/api-explorer>, find the **发送消息** (Send message) API, and select the app you just created.
2. On the **查询参数** (Query Parameters) tab, set `user_id_type` to `open_id` and click **快速复制 open_id** (Copy open_id).
3. In the window that opens, search for or select yourself and click **复制成员 ID** (Copy Member ID).
4. Check that the value starts with `ou_`.

This method is not available in private Feishu deployments. Alternatively, call the **通过手机号或邮箱获取用户 ID** (get user ID by mobile number or email) API, which needs the extra permission `contact:user.id:readonly`.

Do not publish the app yet, and do not configure event subscriptions yet. The console saves them only after herdr-feishu is running; see step 5.

## 4. Install and start herdr-feishu

Install it first. The command installs the latest GitHub Release and gives you the `herdr-feishu` command:

```bash
npm install -g https://github.com/nerdneilsfield/herdr-feishu/releases/latest/download/herdr-feishu.tgz
```

If npm reports that it cannot write to the global directory, use a Node installed through a version manager such as nvm, or point npm's global prefix at a directory in your home. Do not use `sudo` for this.

> **Caution:** The App Secret is a password. Anyone who holds it can impersonate your app. Do not commit it to git, send it in a chat, or paste it into an issue or a shared log. The steps below store it in a file with mode 600 that only your account can read.

> **Caution:** Plain text the bot receives is sent to the agent as a prompt, and `/shell` runs arbitrary commands on this machine as your account. If `HERDR_FEISHU_OWNER_OPEN_ID` holds someone else's open_id, that person gets these abilities. Make sure it is your own open_id.

Create the environment file. Create the file and set its mode before you put anything in it:

```bash
mkdir -p ~/.config/herdr-feishu
touch ~/.config/herdr-feishu/env
chmod 600 ~/.config/herdr-feishu/env
```

Open `~/.config/herdr-feishu/env` in an editor and write three lines, with the values from step 3. Use one `KEY=value` per line, without `export` and without quotes:

```ini
HERDR_FEISHU_APP_ID=<App ID>
HERDR_FEISHU_APP_SECRET=<App Secret>
HERDR_FEISHU_OWNER_OPEN_ID=<your open_id>
```

For Lark (international), add the line `HERDR_FEISHU_DOMAIN=lark` and use <https://open.larksuite.com/app> instead of the Feishu console address in step 3.

Start it in the foreground:

```bash
herdr-feishu --env-file ~/.config/herdr-feishu/env
```

When startup works, these lines appear in the log in this order, with other lines in between. The example omits some fields, and IDs show only their last 6 characters:

```text
[herdr-feishu] {"event":"startup.config.loaded",...}
[herdr-feishu] {"event":"feishu.connect.started",...}
[herdr-feishu] {"event":"feishu.connected",...}
[herdr-feishu] {"event":"startup.ready","herdrReady":true}
```

`startup.ready` means the process is connected to Feishu. `"herdrReady":true` means it also reached herdr; if it is `false`, go back to step 1 and check the server. If a required variable is missing, the process prints `herdr-feishu: missing required env: …` and exits. Check the variable names and the line format in the environment file.

Leave this terminal running and continue with step 5.

## 5. Turn on the long connection in the console and publish

herdr-feishu opens a WebSocket long connection itself to receive messages and card clicks. The console lets you save the long-connection subscription method only while a client is connected, so step 4 must come first.

Go back to the developer console and open your app:

1. Under **开发配置 > 事件与回调** (Development Configuration > Events and Callbacks), open **事件配置** (Event Configuration). Set **订阅方式** (Subscription Method) to **使用长连接接收事件** (Receive events using long connection) and save.
2. On the same page, add the event **接收消息** (`im.message.receive_v1`).
3. Open **回调配置** (Callback Configuration). Set **订阅方式** to **使用长连接接收回调** (Receive callbacks using long connection) and save.
4. In the callback configuration, add **卡片回传交互** (`card.action.trigger`). Without it, text messages work but card buttons do nothing.
5. Under **应用发布 > 版本管理与发布** (Application Publishing > Version Management and Publishing), click **创建版本** (Create Version), fill in the version number and release notes, make sure you are inside the app's availability scope, and submit for release.

Permission, event and callback changes, and the bot capability, take effect only after you publish a version. If your organization requires administrator review, wait for the approval. A self-built app needs approval from your organization's administrator, not from Feishu. Where the availability scope is set depends on the console; the console is authoritative.

There is no separate verification step after publishing; go on to step 6.

## 6. Your first conversation

1. In Feishu, search for your app's name, open a private chat with the bot, and send any text, for example "hello". This message is not forwarded to an agent.
2. The bot answers with a card titled "herdr · 选择 session". If it says "目前没有在跑的 herdr session", start herdr on the host. If the workspace card of your session says "这个 session 里没有 workspace", create a workspace as in step 1, then send `/sessions`.
3. Press **展开** on your session, then **展开** on the workspace you want. The card becomes "herdr · 选择终端".
4. If the list already shows a terminal running claude or codex, press **切换** on it. Otherwise press **启动 agent**, then press **选择** next to the agent you want. The bot opens a new herdr tab in that workspace and runs the agent there. The card becomes "herdr · 当前终端".
5. Send the agent a text, for example "list the files in the current directory". The bot first answers "herdr 已受理（非任务完成），进展将在回复卡显示。". That sentence only means herdr accepted the text.
6. A reply card follows. Its title bar reads "herdr · 处理中" and it shows the last lines of the terminal screen. When the turn ends, the title bar becomes "herdr · 已完成" and the bot sends one more message, "`<title>` · 已完成".

You have now sent a prompt from your phone and seen the reply.

The first time an agent starts in a directory, it can stop at a dialog such as a directory-trust prompt. The bot then sends a "herdr · 需要处理" card with the terminal screen and a row of key buttons. Pressing a button presses that key in the terminal, so read the screen first.

The reply card shows the terminal screen, not a cleaned-up answer, so it also contains the agent's input box and status bar. To see everything, look in herdr.

## 7. The commands to know first

A command must be the whole message. Any other text is treated as a prompt.

| Command | What it does |
| --- | --- |
| `/sessions` | Sends a new session picker card, used to change terminals |
| `/status` | Shows the terminal the chat is bound to |
| `/history` | Shows the last 40 lines of the terminal screen |
| `/queue` | Lists messages queued while the agent is busy; `/queue clear` empties the queue |
| `/shell <command>` | Runs a command on this machine |
| `/help` | Shows the help card |

> **Caution:** `/shell` runs arbitrary commands on this machine as the account that runs herdr-feishu, with no sandbox. For a command that matches a pattern such as deleting files, shutting down, privilege escalation or stopping herdr, the bot first sends a "herdr · 确认执行" card, and the command runs only after you press **执行**. That list guards against slips; it is not a security boundary, and commands that match no pattern run immediately. The full patterns are in the [Reference](./reference.md#shell-commands).

While the agent is working, a message you send is queued by default and sent when the turn ends. For more, see [Usage](./usage.md); for every command, button and setting, see the [Reference](./reference.md).

## Common snags

First look at the log in the terminal that runs `herdr-feishu`. Each line looks like `[herdr-feishu] {"event":…}`.

| Symptom | Cause and fix |
| --- | --- |
| The console will not save "Receive events using long connection" | The console needs a connected client at that moment. Make sure `herdr-feishu` is running and the log has `feishu.connected`, then save again. |
| The bot does not answer, and the log has no `feishu.message.received` | The message did not reach the process. Check that the app version is published (the bot capability also needs publishing), that the **接收消息** event is added, that the subscription method is long connection and saved, and that your account is in the app's availability scope. |
| The log has `feishu.message.rejected` with `reason` `sender_not_allowed` | The sender is not `HERDR_FEISHU_OWNER_OPEN_ID`. Get the open_id again, check that it starts with `ou_` and was obtained in this app, and that it is not the `cli_` App ID. |
| `reason` is `not_p2p` | The message came from a group chat. Only private chats are served; write in the one-to-one chat with the bot. |
| Text works but card buttons do nothing | **卡片回传交互** (`card.action.trigger`) is not subscribed, the callback method is not long connection, or you did not publish a new version after the change. |
| Cards say "herdr 未连接" | The herdr server is not running, or herdr-feishu cannot find `herdr`. Run `herdr session list` and `herdr --session <name> status server --json` as the same account. If the command is not found, set `HERDR_FEISHU_HERDR_CLI=<path to herdr>`. herdr-feishu recovers without a restart once the server is back. |
| The "启动 agent" list is empty or lacks claude or codex | The list contains only agents whose executable is on the `PATH` of the herdr-feishu process. Start herdr-feishu from a terminal where `claude` or `codex` runs, or add their directory to `PATH`, restart, and press **启动 agent** again. |
| The log shows `could not resolve bot identity` or another Feishu error at startup | Usually the App ID or App Secret is wrong, the bot capability is missing, or you use Lark without `HERDR_FEISHU_DOMAIN=lark`. |

More symptoms are in [Troubleshooting](./troubleshooting.md). To keep herdr-feishu running in the background and start it at boot, see [Setup](./setup.md#run-under-systemd).

## References

herdr documentation:

- Install: <https://herdr.dev/tui/docs/install/>
- Quick start: <https://herdr.dev/tui/docs/quick-start/>
- Session state (detach and the server): <https://herdr.dev/tui/docs/session-state/>
- CLI reference: <https://herdr.dev/tui/docs/cli-reference/>

Feishu documentation (in Chinese):

- Subscribe to events over a long connection: <https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case>
- Configure the callback subscription method: <https://open.feishu.cn/document/event-subscription-guide/callback-subscription/configure-callback-request-address>
- Card callback interaction (3-second response limit): <https://open.feishu.cn/document/feishu-cards/card-callback-communication>
- App configuration guide (create the app, bot, permissions, events, publishing): <https://open.feishu.cn/document/develop-a-card-interactive-bot/faqs>
- Receive message event (permissions for `im.message.receive_v1`): <https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/events/receive>
- Send message (permissions and bot capability requirement): <https://open.feishu.cn/document/server-docs/im-v1/message/create>
- How to get an Open ID: <https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid>
- Self-built app development process (creating an organization, publishing, administrator approval): <https://open.feishu.cn/document/home/introduction-to-custom-app-development/self-built-application-development-process>
