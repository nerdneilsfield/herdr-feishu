**English** | [简体中文](../zh-CN/setup.md)

# Setup

If this is your first time, start with the [Quick start](./quickstart.md): it is one linear path from nothing to a reply on your phone. This page is the full deployment guide, including systemd, upgrades and uninstalling.

This guide takes you from nothing to a working bot: create a Feishu/Lark app, install herdr-feishu on the machine that runs the herdr server, have a first conversation, and then hand the process to systemd. For daily use see [Usage](./usage.md), for every setting see [Reference](./reference.md), and when something fails see [Troubleshooting](./troubleshooting.md).

Feishu and Lark are one product under two names, Feishu in China and Lark elsewhere. The steps are the same. Only the developer console address and the `HERDR_FEISHU_DOMAIN` setting differ.

## Before you begin

- herdr is installed on the machine that will run herdr-feishu, and its server is running there: `herdr server` (headless), or a normal `herdr` session that keeps running after you detach. If `herdr status server --json` reports a running server, the CLI and the server work. Tested with herdr 0.9.5.
- `herdr` is on the `PATH` of the process that runs herdr-feishu, or you set `HERDR_FEISHU_HERDR_CLI` to its path.
- Node.js 22 or later and npm are installed on that machine.
- You have a Feishu/Lark account that can create a custom (self-built) app. If your organization reviews app releases, an administrator has to approve the version you publish in step 6.

herdr-feishu works with one herdr session. It uses the default session; to use a named one, set herdr's own `HERDR_SESSION=<name>` in the environment of herdr-feishu. The herdr CLI inherits it.

## 1. Create the app

Create a separate Feishu/Lark app for this project. Do not share one app's credentials with other programs. Console labels below follow the official Feishu documentation, with the Chinese label first and the English one in parentheses (Lark). They may differ slightly after a console redesign; the console is authoritative.

1. Open the developer console and create a custom app (also called an enterprise self-built app):
   - Feishu: <https://open.feishu.cn/app>
   - Lark: <https://open.larksuite.com/app>
2. Under **基础信息 > 凭证与基础信息** (Basic Information > Credentials and Basic Information), copy the **App ID** and **App Secret**. The App ID starts with `cli_`. Treat the App Secret like a password: do not commit it or paste it into a chat.
3. Under **应用能力 > 添加应用能力** (Application Capabilities > Add Application Capabilities), add the **机器人** (Bot) capability.

## 2. Grant permissions

Under **开发配置 > 权限管理 > API 权限** (Development Configuration > Permission Management > API Permissions), enable these permissions at the application level:

| Permission name | Identifier | Used for |
| --- | --- | --- |
| 读取用户发给机器人的单聊消息 | `im:message.p2p_msg:readonly` | Reading private-chat messages sent to the bot |
| 以应用的身份发消息 | `im:message:send_as_bot` | Sending messages as the app |

herdr-feishu also edits cards it has already sent, for example turning the picker into a "当前终端" card. The card update API accepts any one of `im:message`, `im:message:send_as_bot` and `im:message:update`, so `im:message:send_as_bot` already covers it. Feishu only allows updating messages sent within the last 14 days, and at most 5 updates per second for one message.

Only private chats are served, so no group-chat permission is needed.

## 3. Find your open_id

herdr-feishu answers one user, identified by an open_id. An open_id starts with `ou_` and belongs to one app: the same person has a different open_id in another app. A value starting with `cli_` is an App ID, not an open_id.

1. Open the [API Explorer](https://open.feishu.cn/api-explorer) (API 调试台).
2. Find the **发送消息** (Send message) API. On the **查询参数** (Query Parameters) tab, set `user_id_type` to `open_id` and click **快速复制 open_id** (Copy open_id).
3. In the window that opens, select yourself and click **复制成员 ID** (Copy Member ID).
4. Check that the value starts with `ou_`.

This method is not available in private deployments. Alternatively, call the **通过手机号或邮箱获取用户 ID** (Obtain user ID via email or mobile number) API, which needs the extra permission `contact:user.id:readonly`.

## 4. Install and start

On the machine that runs the herdr server, install globally from the latest GitHub Release (Node.js 22 or later):

```bash
npm install -g https://github.com/nerdneilsfield/herdr-feishu/releases/latest/download/herdr-feishu.tgz
```

This installs the command `herdr-feishu`. `herdr-feishu --help` prints its usage. To install one exact version, use that release's own asset: `npm install -g https://github.com/nerdneilsfield/herdr-feishu/releases/download/v<version>/herdr-feishu-<version>.tgz`.

All configuration comes from environment variables. The three required ones can be set in the shell that starts the process:

```bash
export HERDR_FEISHU_APP_ID=<App ID>
export HERDR_FEISHU_APP_SECRET=<App Secret>
export HERDR_FEISHU_OWNER_OPEN_ID=<your open_id>
```

You can also write the variables into a file and load it with `--env-file`. Put one `KEY=value` per line, without `export` and without quotes. Set the file's mode to 600, because it holds the App Secret:

```bash
herdr-feishu --env-file <path to file>
```

Set these only if they apply:

- Lark: `HERDR_FEISHU_DOMAIN=lark`. Without it the bot connects to Feishu.
- `herdr` is not on the `PATH`: `HERDR_FEISHU_HERDR_CLI=<path>`.
- You use a named herdr session: `HERDR_SESSION=<name>` (herdr's own variable, not a herdr-feishu one).
- You want the state file elsewhere: `HERDR_FEISHU_STATE_FILE=<path>`.

[Reference](./reference.md#environment-variables) describes each variable. Start it in the foreground:

```bash
herdr-feishu
```

The log shows `startup.config.loaded`, and `startup.ready` once the Feishu/Lark connection is up. If a required variable is missing, the log shows `herdr-feishu: missing required env: …` and the process exits with status 1.

If herdr cannot be reached at startup, the process still starts. Cards say "herdr 未连接" until a poll succeeds.

## 5. Turn on the long connection and subscribe

herdr-feishu receives events and card clicks over a WebSocket that it opens itself, so you do not need a public address. The console only lets you save the long-connection method while a client is connected, which is why this step comes after the process is running.

1. Under **开发配置 > 事件与回调 > 事件配置** (Development Configuration > Events and Callbacks > Event Configuration), set **订阅方式** (Subscription Method) to **使用长连接接收事件** (Receive events using long connection) and save.
2. On the same page, add the event **接收消息** (Receive message, `im.message.receive_v1`).
3. Open **回调配置** (Callback Configuration), set **订阅方式** to **使用长连接接收回调** (Receive callbacks using long connection) and save.
4. In the callback configuration, add **卡片回传交互** (Card callback interaction, `card.action.trigger`).

Without the callback, text messages work but card buttons do nothing.

## 6. Publish

Permission, event and callback changes take effect only after you publish a new version. Under **应用发布 > 版本管理与发布** (Application Publishing > Version Management and Publishing), choose **创建版本** (Create Version), fill in the details, make sure your own account is in the app's availability scope, and request publication. The bot capability also takes effect only after publishing. If an administrator has to review it, wait for the approval. Where the availability scope is set depends on the console; the console is authoritative.

## 7. First conversation

1. In Feishu/Lark, open a private chat with your bot and send any text. This message is not forwarded anywhere.
2. A card titled "herdr · 选择 workspace" lists the workspaces of the herdr server, five per page.
3. Press **展开** on a workspace. The card now lists its terminals. Press **切换** on one. The card becomes "herdr · 当前终端".
4. Send a text message. The bot answers "herdr 已受理（非任务完成），进展将在回复卡显示。" and the text appears in that terminal.
5. The reply card follows the turn. When the turn ends, the bot sends "`<title>` · 已完成" and the reply card shows the last lines of the terminal screen.

To start an agent from chat, press **启动 agent** on the list; for a plain shell, press **新开终端**. Either opens a new herdr tab in that workspace without taking focus away from your own herdr session. [Usage](./usage.md) covers the rest.

## Run under systemd

On Linux, a systemd user unit keeps the process running and restarts it after a failure. Keep the secrets in a file that only you can read, and create it with mode 600 before you put anything in it:

```bash
mkdir -p ~/.config/herdr-feishu
touch ~/.config/herdr-feishu/env
chmod 600 ~/.config/herdr-feishu/env
```

Edit the file and add your values:

```ini
HERDR_FEISHU_APP_ID=<App ID>
HERDR_FEISHU_APP_SECRET=<App Secret>
HERDR_FEISHU_OWNER_OPEN_ID=<your open_id>
```

`EnvironmentFile=` reads plain `KEY=value` lines, without `export` and without quotes. Put `HERDR_FEISHU_DOMAIN=lark` and any other variable from step 4 in the same file.

Create `~/.config/systemd/user/herdr-feishu.service`:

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

`ExecStart` needs the absolute path of the globally installed `herdr-feishu`. Find it with `command -v herdr-feishu`. If Node comes from a version manager, the path differs with the manager and the Node version. `%h` is your home directory. A systemd unit does not read your shell profile, so the unit needs a `PATH` line that contains the directory of `herdr` (and of `node`, if it comes from a version manager). The list of agents you can start from chat is also built from this `PATH`: an agent kind appears only if an executable of the same name is on it. If you use a named herdr session, add `Environment=HERDR_SESSION=<name>` to the unit. The `PATH` advice is an inference; it has not been tested here.

Start and watch it:

```bash
systemctl --user daemon-reload
systemctl --user enable --now herdr-feishu.service
journalctl --user -u herdr-feishu.service -f
```

herdr-feishu does not have to start after the herdr server. While herdr is unreachable, cards say "herdr 未连接", and the process recovers once a poll succeeds.

A user service normally stops when your last login session ends. `loginctl enable-linger` is meant to keep it running without a login session. This guide has not tested that on any system, so verify it yourself.

Stopping herdr-feishu does not stop agents, because they run inside the herdr server. A turn that finishes while herdr-feishu is stopped is not announced.

## Upgrade

Install the latest release again, then restart the process:

```bash
npm install -g https://github.com/nerdneilsfield/herdr-feishu/releases/latest/download/herdr-feishu.tgz
systemctl --user restart herdr-feishu.service
```

Without systemd, stop the foreground process and run `herdr-feishu` again.

That `latest` link always points at the newest stable release. A prerelease, one whose version contains a `-` such as `0.5.0-rc.1`, is marked as a prerelease on the Release page and is never the release that link serves. To try one, install that release on its own: `npm install -g https://github.com/nerdneilsfield/herdr-feishu/releases/download/v<version>/herdr-feishu-<version>.tgz`.

This project started as orca-feishu, which drove Orca. herdr-feishu does not read the old `ORCA_FEISHU_*` variables or the old state file `~/.orca-feishu/state.json`; it starts with an empty state in `~/.herdr-feishu/state.json`. Rename the variables in your environment file to the `HERDR_FEISHU_*` names (`HERDR_FEISHU_HERDR_CLI` replaces `ORCA_FEISHU_ORCA_CLI`), and choose a terminal again after the first start. `ORCA_USER_DATA_PATH` is no longer used.

The state file carries a version number. A file that is not valid JSON or has the wrong structure makes the process exit with `state file is corrupt`; see [Troubleshooting](./troubleshooting.md#the-process-exits-right-after-starting).

## Optional: bot menu

In the developer console you can add bot menu items that send a command as text. Use the command itself as the menu name and choose **Send text message** as the action:

| Menu name | Action |
| --- | --- |
| `/sessions` | Send text message |
| `/history` | Send text message |
| `/help` | Send text message |

Some console versions send the menu name as the message and have no separate content field. If yours has one, put the same command text there. Publish a new version afterwards. herdr-feishu does not read menu events: the text arrives as an ordinary private message.

## Uninstall

Stop the process with Ctrl-C, or stop and remove the service:

```bash
systemctl --user disable --now herdr-feishu.service
rm ~/.config/systemd/user/herdr-feishu.service
npm uninstall -g herdr-feishu
```

Stopping herdr-feishu does not affect any agent or terminal in herdr. It does not delete the state file or the `jobs/` directory next to it. Delete `~/.herdr-feishu/` yourself if you want them gone.

## Official Feishu documents

These pages are maintained by Feishu and can change.

- [App configuration instructions](https://open.feishu.cn/document/develop-a-card-interactive-bot/faqs?lang=en-US): bot, permission, event and callback setup.
- [How to obtain Open ID](https://open.feishu.cn/document/faq/trouble-shooting/how-to-obtain-openid)
- [Update sent message card](https://open.feishu.cn/document/server-docs/im-v1/message-card/patch): permissions and update limits.
- [Card callback communication](https://open.feishu.cn/document/feishu-cards/card-callback-communication): the 3-second response limit.
