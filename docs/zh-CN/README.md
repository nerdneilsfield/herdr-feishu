<p align="center">
  <img src="../assets/logo.zh-CN.svg" alt="herdr-feishu：在飞书里遥控 herdr 的 agent" width="480">
</p>

[English](../../README.md) | **简体中文**

# herdr-feishu

herdr-feishu 是一个独立的 Node 进程。它和 [herdr](https://herdr.dev) server 跑在同一台机器上，让一个飞书或 Lark 用户在私聊里遥控 herdr 里的 agent。herdr 是给编码 agent 用的终端复用器。在聊天里可以选 workspace 和终端，发提示词，看终端画面，用按键回答 agent 的提示，在一轮结束时收到提醒，并在宿主机上执行 shell 命令。

它面向这样的用法：workspace 和 agent 跑在一台你能用手机连上的机器的 herdr server 里，herdr-feishu 是手机上的遥控器。

> **状态：** 实验性。已对真实的 herdr 0.9.5 server 和 codex 端到端跑通，飞书/Lark 一侧的连接用的是替身。真实应用、真实消息和卡片按钮还没有完整跑过。

**第一次使用？** 按[快速入门](./quickstart.md)走一遍，从零开始到在手机上发出第一条提示词，包括怎么创建飞书应用和查到自己的 open_id。

## 终端和 agent

你绑定的单位是 herdr 的一个终端（一个 herdr pane）。它要么是 agent（claude、codex 等），要么是普通 shell。选择卡把它们列在各自的 workspace 下，用法相同。和结构化的对话客户端相比，终端有这些限制：

- herdr 不提供对话记录、最后一条助手消息和工具名。回复卡在 agent 工作时显示终端画面；一轮结束时，最终卡显示画面最后 20 行，其中包含 CLI 自己的界面元素。
- `/history` 显示画面的尾部（40 行），不能往前翻。
- agent 需要你处理时，机器人显示画面和按键按钮，herdr 不暴露请求本身。
- 没有取消按钮，用 `interrupt` 设置或 **Esc** 按键按钮代替。

完整清单见[已知限制](./reference.md#已知限制)。

## 前提条件

- 一台装了 herdr 且 server 正在运行的机器：`herdr server`（无界面），或者一个 detach 之后仍在运行的普通 `herdr` 会话。已用 herdr 0.9.5 测试。
- Node.js 22 或更高版本，以及 npm。
- 一个能创建企业自建应用的飞书或 Lark 账号。

herdr-feishu 同时连这台机器上所有在跑的 herdr session，而不是只连一个。每次轮询它都用 `herdr session list --json` 列出 session，并给每条 herdr 命令显式加 `--session <名字>`，所以 herdr 的 `HERDR_SESSION` 变量对它没有影响。已停止的 session 不显示。

## 最短安装路径

1. 在飞书/Lark 开发者后台创建企业自建应用，添加机器人能力，开通权限，取得 App ID、App Secret 和你自己的 open_id。步骤见[安装与部署](./setup.md#1-创建应用)。
2. 在运行 herdr 的机器上全局安装：

   ```bash
   npm install -g https://github.com/nerdneilsfield/herdr-feishu/releases/latest/download/herdr-feishu.tgz
   ```

3. 设置环境变量并启动。使用 Lark（国际版）时再设 `HERDR_FEISHU_DOMAIN=lark`。也可以把变量写进文件，用 `herdr-feishu --env-file <文件路径>` 读入。

   ```bash
   export HERDR_FEISHU_APP_ID=<App ID>
   export HERDR_FEISHU_APP_SECRET=<App Secret>
   export HERDR_FEISHU_OWNER_OPEN_ID=<你的 open_id>
   herdr-feishu
   ```

4. 进程运行后，在开发者后台订阅长连接事件和卡片回调，并发布应用版本。步骤见[安装与部署](./setup.md#5-打开长连接并订阅)。
5. 在飞书/Lark 里和机器人私聊，发任意文字。机器人回复标题为“herdr · 选择 session”的卡片。

## 文档

- [快速入门](./quickstart.md)：第一次使用，从零走到在手机上收到回复。
- [安装与部署](./setup.md)：创建飞书/Lark 应用、安装、配置、第一次对话、systemd、升级。
- [使用指南](./usage.md)：按任务说明怎么选终端、发消息、回答提示、看画面、管理终端、跑 shell 命令。
- [参考](./reference.md)：环境变量、命令、卡片与按钮、队列规则、回复文案、状态文件、已知限制。
- [排错](./troubleshooting.md)：按症状查原因和处理办法。

## 衍生说明

herdr-feishu 衍生自 [paseo-feishu](https://github.com/nerdneilsfield/paseo-feishu)，中间经过它的 Orca 版本 orca-feishu。它保留了聊天一侧的交互，把下层换成了 herdr。仓库地址暂时仍是 <https://github.com/nerdneilsfield/herdr-feishu>。

## 许可证

MIT。见 [LICENSE](../../LICENSE)。
