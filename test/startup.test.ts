import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cliUsage, parseCliArgs, readConfig, runCli, startBridge } from "../index.server.js";
import type { BridgeConfig, FeishuCard, FeishuPort, SessionController, Store, TerminalSummary } from "../server/contracts.js";
import { emptyState } from "../server/contracts.js";
import { fakeShell } from "./fake-shell.js";
import { FakeHerdr, PANE, REF, T0, terminal, workspace } from "./fake-herdr.js";

// 真实装配：真的 session、真的通知模块，只有 herdr、飞书和存储是假的。

const config: BridgeConfig = {
  feishuAppId: "test-app", feishuAppSecret: "test-secret", ownerOpenId: "owner", herdrCli: "herdr-ide", stateFile: "/tmp/herdr-feishu-test/state.json",
};

function fakeFeishu(events: string[] = []): { port: FeishuPort; feishu: { sendText: ReturnType<typeof vi.fn>; sendCard: ReturnType<typeof vi.fn>; updateCard: ReturnType<typeof vi.fn> } } {
  const sendText = vi.fn(async (_chatId: string, _text: string) => { events.push("text"); });
  const sendCard = vi.fn(async (_chatId: string, _card: FeishuCard) => { events.push("card"); return "reply-1"; });
  const updateCard = vi.fn(async (_messageId: string, _card: FeishuCard) => {});
  return { port: { sendText, sendCard, updateCard }, feishu: { sendText, sendCard, updateCard } };
}

function stateWithBinding() {
  const state = emptyState();
  state.binding = { chatId: "c", openId: "owner", target: { kind: "terminal", ...REF }, bindingRevision: 1, pickerMessageId: null, pickerRevision: 0, pickerWorkspaceId: null };
  return state;
}

/** 可控的启动：记录 channel.start 与首条消息的先后。 */
function harness(agents: TerminalSummary[], events: string[] = []) {
  const herdr = new FakeHerdr();
  herdr.workspaces = [workspace(agents)];
  const { port, feishu } = fakeFeishu(events);
  let session: SessionController | undefined;
  const channel = {
    port,
    start: vi.fn(async (created: SessionController) => { events.push("channel.start"); session = created; }),
    stop: vi.fn(async () => {}),
  };
  const store: Store = { load: async () => stateWithBinding(), save: vi.fn(async () => {}) };
  return { herdr, feishu, channel, store, session: () => session };
}

const shutdowns: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const shutdown of shutdowns.splice(0)) await shutdown();
  vi.unstubAllEnvs();
});

describe("startup assembly with a restored binding", () => {
  it("follows a running bound terminal without user input; a turn end finalizes and reminds exactly once", async () => {
    const t = harness([terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 })]);
    const shutdown = await startBridge(config, { ...t, shell: fakeShell() });
    shutdowns.push(shutdown);
    expect(t.channel.start).toHaveBeenCalledTimes(1);
    expect(t.session()).toBeDefined();
    // 上次绑定的终端正在跑：回复卡直接开出来。
    await vi.waitFor(() => expect(JSON.stringify(t.feishu.sendCard.mock.calls)).toContain("处理中"));
    expect(JSON.stringify(t.feishu.sendCard.mock.calls)).not.toContain("选择 workspace");

    t.herdr.screen = ["final answer"]; // 回合结束时读画面当最终正文
    t.herdr.setRow(terminal({ paneKey: PANE, state: "done", stateStartedAt: T0 + 100, lastAssistantMessage: "final answer" }));
    await vi.waitFor(() => expect(t.feishu.sendText).toHaveBeenCalledExactlyOnceWith("c", "title-tab-1:leaf-1 · 已完成"));
    expect(JSON.stringify(t.feishu.updateCard.mock.calls.at(-1)?.[1])).toContain("final answer");
    expect(JSON.stringify(t.feishu.updateCard.mock.calls.at(-1)?.[1])).toContain("已完成");
    // 多出来的轮询不会重复提醒。
    t.herdr.emit();
    await new Promise((r) => setTimeout(r, 10));
    expect(t.feishu.sendText).toHaveBeenCalledTimes(1);

    await shutdown();
    await shutdown();
    expect(t.channel.stop).toHaveBeenCalledTimes(1);
    // 关掉之后 herdr 的变化不再产生任何卡片。
    const cards = t.feishu.sendCard.mock.calls.length;
    t.herdr.setRow(terminal({ paneKey: PANE, state: "working", stateStartedAt: T0 + 200 }));
    await new Promise((r) => setTimeout(r, 10));
    expect(t.feishu.sendCard.mock.calls.length).toBe(cards);
  });

  it("checks the restored binding only after Feishu is connected, and drops a stale one with a picker", async () => {
    const events: string[] = [];
    const t = harness([], events);
    const shutdown = await startBridge(config, { ...t, shell: fakeShell() });
    shutdowns.push(shutdown);
    expect(events[0]).toBe("channel.start");
    // startup 事件在执行器里跑：核对（效果）回来才发文字与选择卡。
    await vi.waitFor(() => expect(events).toEqual(["channel.start", "text", "card"]));
    expect(t.feishu.sendText.mock.calls[0]![1]).toContain("上次绑定的终端已不在");
    expect(JSON.stringify(t.feishu.sendCard.mock.calls[0]![1])).toContain("选择 workspace");
  });

  it("with no herdr snapshot yet, waits for the first successful poll before checking the binding", async () => {
    const events: string[] = [];
    const t = harness([], events);
    t.herdr.ready = false;
    const shutdown = await startBridge(config, { ...t, shell: fakeShell() });
    shutdowns.push(shutdown);
    expect(events).toEqual(["channel.start"]);
    t.herdr.ready = true;
    t.herdr.emit();
    await vi.waitFor(() => expect(events).toEqual(["channel.start", "text", "card"]));
  });

});

describe("readConfig", () => {
  beforeEach(() => {
    vi.stubEnv("HERDR_FEISHU_APP_ID", "test-app");
    vi.stubEnv("HERDR_FEISHU_APP_SECRET", "test-secret");
    vi.stubEnv("HERDR_FEISHU_OWNER_OPEN_ID", "owner");
    vi.stubEnv("HOME", "/home/someone");
    vi.stubEnv("HERDR_FEISHU_HERDR_CLI", "");
    vi.stubEnv("HERDR_FEISHU_STATE_FILE", "");
    vi.stubEnv("HERDR_FEISHU_DOMAIN", "");
  });

  it("requires the three Feishu variables", () => {
    vi.stubEnv("HERDR_FEISHU_OWNER_OPEN_ID", "");
    expect(() => readConfig(process.env)).toThrow(/missing required env: HERDR_FEISHU_OWNER_OPEN_ID/);
  });

  it("defaults: herdr from PATH and a state file under ~/.herdr-feishu", () => {
    expect(readConfig(process.env)).toEqual({
      feishuAppId: "test-app",
      feishuAppSecret: "test-secret",
      ownerOpenId: "owner",
      herdrCli: "herdr",
      stateFile: "/home/someone/.herdr-feishu/state.json",
    });
    vi.stubEnv("HERDR_FEISHU_HERDR_CLI", "/opt/bin/herdr");
    vi.stubEnv("HERDR_FEISHU_STATE_FILE", "/var/lib/bridge/state.json");
    expect(readConfig(process.env)).toMatchObject({ herdrCli: "/opt/bin/herdr", stateFile: "/var/lib/bridge/state.json" });
  });

  it.each([
    ["lark", "https://open.larksuite.com"],
    ["https://open.example.corp", "https://open.example.corp"],
  ])("passes HERDR_FEISHU_DOMAIN=%s through to the SDK", (value, expected) => {
    vi.stubEnv("HERDR_FEISHU_DOMAIN", value);
    expect(readConfig(process.env).feishuDomain).toBe(expected);
  });

  it("omits the domain for the default (China) Feishu", () => {
    for (const value of ["", "feishu", " "]) {
      vi.stubEnv("HERDR_FEISHU_DOMAIN", value);
      expect(readConfig(process.env)).not.toHaveProperty("feishuDomain");
    }
  });
});

describe("cli", () => {
  it("parseCliArgs reads the options and rejects unknown or positional args", () => {
    expect(parseCliArgs(["--env-file", "/tmp/x.env"])).toEqual({ envFile: "/tmp/x.env" });
    expect(parseCliArgs(["--help"])).toEqual({ help: true });
    expect(parseCliArgs(["--version"])).toEqual({ version: true });
    expect(() => parseCliArgs(["--nope"])).toThrow();
    expect(() => parseCliArgs(["extra"])).toThrow();
  });

  it("--help lists every env var and the two default paths", () => {
    const text = cliUsage();
    for (const name of [
      "HERDR_FEISHU_APP_ID", "HERDR_FEISHU_APP_SECRET", "HERDR_FEISHU_OWNER_OPEN_ID",
      "HERDR_FEISHU_DOMAIN", "HERDR_FEISHU_HERDR_CLI", "HERDR_FEISHU_STATE_FILE",
    ]) {
      expect(text).toContain(name);
    }
    expect(text).toContain("HERDR_SESSION");
    expect(text).toContain(".herdr-feishu/state.json");
  });

  it("--help and --version print and return 0", async () => {
    const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      expect(await runCli(["--help"])).toBe(0);
      expect(String(stdout.mock.calls[0]![0])).toContain("Usage: herdr-feishu");
      stdout.mockClear();
      expect(await runCli(["--version"])).toBe(0);
      expect(String(stdout.mock.calls[0]![0])).toMatch(/^\S+\n$/);
    } finally {
      stdout.mockRestore();
    }
  });

  it("an unknown arg or an unreadable --env-file returns non-zero with a message", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      expect(await runCli(["--nope"])).toBe(1);
      expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toContain("Usage: herdr-feishu");
      stderr.mockClear();
      expect(await runCli(["--env-file", "/nonexistent/herdr-feishu-missing.env"])).toBe(1);
      expect(stderr.mock.calls.map((c) => String(c[0])).join("")).toContain("--env-file");
    } finally {
      stderr.mockRestore();
    }
  });

  it("with no config, startup fails with a non-zero code and names the required vars", async () => {
    vi.stubEnv("HERDR_FEISHU_APP_ID", "");
    vi.stubEnv("HERDR_FEISHU_APP_SECRET", "");
    vi.stubEnv("HERDR_FEISHU_OWNER_OPEN_ID", "");
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args) => { errors.push(args.map(String).join(" ")); });
    try {
      expect(await runCli([])).toBe(1);
      expect(errors.join("\n")).toContain("missing required env");
    } finally {
      spy.mockRestore();
    }
  });
});
