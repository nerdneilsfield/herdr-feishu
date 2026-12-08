import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { createCardBuilders } from "./server/cards";
import { createFeishuChannel } from "./server/channel";
import { targetKey } from "./server/contracts";
import type { BridgeConfig, CardBuilders, FeishuChannel, HerdrPort, ShellPort, Store } from "./server/contracts";
import { idHint, logError, logInfo } from "./server/log";
import { createHerdrPort } from "./server/herdr";
import { registerNotifications } from "./server/notifications";
import { createSession } from "./server/session";
import { createShellPort, defaultShell } from "./server/shell";
import { createFileStore } from "./server/store";

// 独立进程的入口：读环境变量，装配各个部件，连飞书，收到 SIGINT/SIGTERM 时关闭。
// 它和 herdr 跑在同一台机器上。

const LARK_DOMAIN = "https://open.larksuite.com";
/** 适配层轮询 herdr 取状态的周期。 */
const POLL_MS = 2_000;
/** 收尾的宽限期：在途的 CLI 调用最长 60 秒，不能让 Ctrl-C 等那么久。 */
const SHUTDOWN_GRACE_MS = 10_000;

// 打包时 tsup 用 define 注入真实版本；从源码直接跑（tsx cli.ts）时没有这个常量，退回占位值。
declare const __CLI_VERSION__: string | undefined;
const CLI_VERSION: string = typeof __CLI_VERSION__ === "string" ? __CLI_VERSION__ : "0.0.0-dev";

export function defaultStateFile(): string {
  return join(homedir(), ".herdr-feishu", "state.json");
}

/** 空或 "feishu" 用 SDK 默认（国内）；"lark" 为国际版；其余当作完整 URL（私有部署）。 */
function resolveDomain(value: string | undefined): string | undefined {
  const v = value?.trim();
  if (!v || v.toLowerCase() === "feishu") return undefined;
  return v.toLowerCase() === "lark" ? LARK_DOMAIN : v;
}

/** 缺任何必需项都明确报错，不退化为无鉴权或空运行。 */
export function readConfig(env: NodeJS.ProcessEnv): BridgeConfig {
  const missing = ["HERDR_FEISHU_APP_ID", "HERDR_FEISHU_APP_SECRET", "HERDR_FEISHU_OWNER_OPEN_ID"].filter(
    (k) => !env[k],
  );
  if (missing.length > 0) {
    throw new Error(`herdr-feishu: missing required env: ${missing.join(", ")}`);
  }
  const feishuDomain = resolveDomain(env.HERDR_FEISHU_DOMAIN);
  return {
    feishuAppId: env.HERDR_FEISHU_APP_ID!,
    feishuAppSecret: env.HERDR_FEISHU_APP_SECRET!,
    ...(feishuDomain ? { feishuDomain } : {}),
    ownerOpenId: env.HERDR_FEISHU_OWNER_OPEN_ID!,
    herdrCli: env.HERDR_FEISHU_HERDR_CLI || "herdr",
    stateFile: env.HERDR_FEISHU_STATE_FILE || defaultStateFile(),
  };
}

/** 装配需要的全部外部部件。main 传真实实现，测试传假的。 */
export interface BridgeParts {
  herdr: HerdrPort;
  channel: FeishuChannel;
  store: Store;
  shell: ShellPort;
  cards?: CardBuilders;
  /** 测试注入时钟。 */
  now?: () => number;
}

/**
 * 装配：先让 herdr 适配层取到基线快照，再建 session、挂上通知，最后连飞书——
 * 飞书消息进来时 session 必须已就绪。返回关闭函数，重复调用没有副作用。
 */
export async function startBridge(config: BridgeConfig, parts: BridgeParts): Promise<() => Promise<void>> {
  const { herdr, channel, store } = parts;
  const cards = parts.cards ?? createCardBuilders(parts.now);
  logInfo("startup.session.loading", { stateFile: config.stateFile });
  await herdr.start();
  const session = await createSession({
    ownerOpenId: config.ownerOpenId,
    store,
    herdr,
    feishu: channel.port,
    cards,
    shell: parts.shell,
    defaultCwd: process.cwd(),
    now: parts.now,
  });
  const stopNotifications = registerNotifications(herdr, { session: () => session, feishu: channel.port, cards });
  await channel.start(session);
  // 飞书连上了才核对上次的绑定、推进队列：这两件事都要往聊天里发消息。
  await session.startup();
  const readyScope = session.currentScope();
  logInfo("startup.ready", { herdrReady: herdr.isReady(), target: readyScope ? idHint(targetKey(readyScope.target)) : undefined });
  let stopped = false;
  return async () => {
    if (stopped) return;
    stopped = true;
    logInfo("shutdown.started");
    stopNotifications();
    // 并行收尾，各自吞掉错误。
    await Promise.allSettled([channel.stop(), session.close(), herdr.close()]);
  };
}

async function main(): Promise<void> {
  const config = readConfig(process.env);
  logInfo("startup.config.loaded", {
    appId: idHint(config.feishuAppId),
    ownerId: idHint(config.ownerOpenId),
    domain: config.feishuDomain ?? "https://open.feishu.cn",
    stateFile: config.stateFile,
  });
  const shutdown = await startBridge(config, {
    herdr: createHerdrPort({ cli: config.herdrCli, pollMs: POLL_MS }),
    channel: createFeishuChannel(config),
    store: createFileStore(config.stateFile),
    shell: createShellPort({
      // 用本进程继承到的 $SHELL，而不是写死 /bin/sh：命令里的语法和 PATH
      // 与你在终端里跑的一致。拿不到就退回 /bin/sh。
      shell: defaultShell(process.env),
      jobsDir: join(dirname(config.stateFile), "jobs"),
    }),
  });
  let stopping = false;
  const stop = (signal: NodeJS.Signals): void => {
    // 第一次：正常收尾。收尾卡住（在途的 CLI 调用最长 60 秒）或者又来一次信号：直接退出。
    if (stopping) {
      logInfo("shutdown.forced", { signal });
      process.exit(1);
    }
    stopping = true;
    logInfo("shutdown.signal", { signal });
    const deadline = setTimeout(() => {
      logInfo("shutdown.timed_out");
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    shutdown()
      .catch((err: unknown) => logError("shutdown.failed", err))
      .finally(() => {
        clearTimeout(deadline);
        process.exit(0);
      });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

// ───────── 命令行 ─────────

export function cliUsage(): string {
  return [
    "herdr-feishu — drive herdr agents from a private Feishu/Lark chat.",
    "",
    "Usage: herdr-feishu [--env-file <path>] [--help] [--version]",
    "",
    "Options:",
    "  --env-file <path>  Read KEY=value lines from <path> into the environment before starting.",
    "  --help             Show this help and exit.",
    "  --version          Show the version and exit.",
    "",
    "Environment variables:",
    "  HERDR_FEISHU_APP_ID         required   Feishu/Lark app ID.",
    "  HERDR_FEISHU_APP_SECRET     required   Feishu/Lark app secret.",
    "  HERDR_FEISHU_OWNER_OPEN_ID  required   open_id of the one user the bot serves.",
    '  HERDR_FEISHU_DOMAIN         optional   Default: Feishu (China). "lark" for Lark; any other value is a URL.',
    "  HERDR_FEISHU_HERDR_CLI      optional   Default: herdr (resolved via PATH).",
    `  HERDR_FEISHU_STATE_FILE     optional   Default: ${defaultStateFile()}`,
    "",
    "The herdr session is selected with herdr's own HERDR_SESSION environment variable; the CLI inherits it.",
    "",
  ].join("\n");
}

export interface CliArgs {
  envFile?: string;
  help?: boolean;
  version?: boolean;
}

/** 未知参数或多余的位置参数会让 parseArgs 抛错，由 runCli 转成非零退出。 */
export function parseCliArgs(argv: readonly string[]): CliArgs {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      "env-file": { type: "string" },
      help: { type: "boolean" },
      version: { type: "boolean" },
    },
    allowPositionals: false,
  });
  return { envFile: values["env-file"], help: values.help, version: values.version };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 命令行入口：解析参数、可选先载入 env 文件，然后启动。返回进程退出码。
 * 打包成 dist/cli.js 后由 cli.ts 无条件调用；不从别的模块里判断 argv[1]。
 */
export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  let args: CliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`herdr-feishu: ${errorText(err)}\n\n${cliUsage()}`);
    return 1;
  }
  if (args.help) {
    process.stdout.write(cliUsage());
    return 0;
  }
  if (args.version) {
    process.stdout.write(`${CLI_VERSION}\n`);
    return 0;
  }
  if (args.envFile !== undefined) {
    try {
      process.loadEnvFile(args.envFile);
    } catch (err) {
      process.stderr.write(`herdr-feishu: cannot read --env-file ${args.envFile}: ${errorText(err)}\n`);
      return 1;
    }
  }
  try {
    await main();
  } catch (err) {
    logError("startup.failed", err);
    return 1;
  }
  return 0;
}
