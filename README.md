<p align="center">
  <img src="docs/assets/logo.svg" alt="herdr-feishu: Drive herdr agents from Feishu/Lark" width="480">
</p>

**English** | [简体中文](docs/zh-CN/README.md)

# herdr-feishu

herdr-feishu is a standalone Node process that runs on the same machine as a [herdr](https://herdr.dev) server and lets one Feishu or Lark user drive the agents in herdr from a private chat. herdr is a terminal multiplexer for coding agents. From the chat you pick a workspace and a terminal, send prompts, read the screen, press keys to answer an agent's prompt, get a message when a turn ends, and run shell commands on the host.

It is meant for this setup: workspaces and agents run in a herdr server on a machine you reach from your phone. herdr-feishu is the phone remote.

> **Status:** experimental. It has been run end to end against a real herdr 0.9.5 server with codex, with the Feishu/Lark connection replaced by a stand-in. A real Feishu/Lark app with real messages and card buttons has not been run end to end.

**New here?** Follow the [Quick start](docs/en/quickstart.md). It takes you from nothing to a prompt sent from your phone, including how to create the Feishu/Lark app and find your open_id.

## Terminals and agents

The unit you bind to is a herdr terminal (one herdr pane). It is either an agent (claude, codex, and others) or a plain shell. The picker lists both under their workspace, and you use them the same way. Compared with a structured chat client, a terminal has these limits:

- herdr gives no transcript, no last assistant message and no tool name. The reply card shows the terminal screen while the agent works. When the turn ends, the final card shows the last 20 screen lines, which include the CLI's own interface elements.
- `/history` shows the tail of the screen (40 lines) and cannot page back.
- When an agent needs you, the bot shows the screen and key buttons. herdr does not expose the request itself.
- There is no cancel button. Use the `interrupt` setting or the **Esc** key button.

The full list is under [Known limits](docs/en/reference.md#known-limits).

## Requirements

- A machine with herdr installed and its server running: `herdr server` (headless), or a normal `herdr` session that keeps running after you detach. Tested with herdr 0.9.5.
- Node.js 22 or later, and npm.
- A Feishu or Lark account that can create a custom (self-built) app.

herdr-feishu works with every running herdr session on the machine, not one. It lists them with `herdr session list --json` on each poll and passes `--session <name>` to every herdr call, so herdr's `HERDR_SESSION` variable does not matter to it. Stopped sessions are not shown.

## Shortest path to a running bot

1. In the Feishu/Lark developer console, create a custom app, add the Bot capability, grant the permissions, and collect the App ID, the App Secret and your own open_id. See [Setup](docs/en/setup.md#1-create-the-app).
2. On the machine that runs herdr, install globally:

   ```bash
   npm install -g https://github.com/nerdneilsfield/herdr-feishu/releases/latest/download/herdr-feishu.tgz
   ```

3. Set the environment variables and start. For Lark (international), also set `HERDR_FEISHU_DOMAIN=lark`. You can instead put the variables in a file and load it with `herdr-feishu --env-file <path>`.

   ```bash
   export HERDR_FEISHU_APP_ID=<App ID>
   export HERDR_FEISHU_APP_SECRET=<App Secret>
   export HERDR_FEISHU_OWNER_OPEN_ID=<your open_id>
   herdr-feishu
   ```

4. With the process running, subscribe to the long-connection events and the card callback in the developer console, and publish the app version. See [Setup](docs/en/setup.md#5-turn-on-the-long-connection-and-subscribe).
5. Open a private chat with the bot in Feishu/Lark and send any text. The bot answers with a card titled "herdr · 选择 session".

## Documentation

- [Quick start](docs/en/quickstart.md): the first-time path from nothing to a reply on your phone.
- [Setup](docs/en/setup.md): create the Feishu/Lark app, install, configure, first conversation, systemd, upgrade.
- [Usage](docs/en/usage.md): tasks in order: pick a terminal, send messages, answer prompts, read the screen, manage terminals, run shell commands.
- [Reference](docs/en/reference.md): environment variables, commands, cards and buttons, queue rules, reply texts, the state file, known limits.
- [Troubleshooting](docs/en/troubleshooting.md): find the cause and the fix by symptom.

## Derived from

herdr-feishu is derived from [paseo-feishu](https://github.com/nerdneilsfield/paseo-feishu), by way of its Orca version, orca-feishu. It keeps the chat interaction and replaces everything below it with herdr. The repository is still <https://github.com/nerdneilsfield/herdr-feishu>.

## License

MIT. See [LICENSE](LICENSE).
