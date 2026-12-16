import { describe, expect, it } from "vitest";
import type { StatusChange } from "../server/contracts.js";
import { REJECT_AGENT_RUNNING, REJECT_NO_AGENT, REJECT_PROMPT_CHANGED } from "../server/contracts.js";
import { createHerdrPort, type ExecResult } from "../server/herdr.js";

// 字段形状取自本机 herdr 0.9.5 的 `api snapshot` 与错误输出（2026-12-03 实测）。
function agent(fields: Record<string, unknown>): Record<string, unknown> {
  return {
    agent: "codex", agent_status: "idle", cwd: "/tmp/repo", focused: false, foreground_cwd: "/tmp/repo",
    interactive_ready: true, name: "cx1", pane_id: "w2:p1", revision: 0, state_change_seq: 11, tab_id: "w2:t1",
    terminal_id: "term_a", workspace_id: "w2", ...fields,
  };
}

function snapshot(agents: Record<string, unknown>[], panes?: Record<string, unknown>[]): ExecResult {
  const paneRows = panes ?? agents.map((a) => ({
    agent: a.agent, agent_status: a.agent_status, cwd: "/tmp/repo", focused: false, foreground_cwd: "/tmp/repo",
    pane_id: a.pane_id, revision: 0, tab_id: a.tab_id, terminal_id: a.terminal_id, workspace_id: a.workspace_id,
  }));
  return {
    stdout: JSON.stringify({
      id: "cli:api:snapshot",
      result: {
        type: "session_snapshot",
        snapshot: {
          version: "0.9.5", protocol: 22, agents, panes: paneRows, tabs: [], layouts: [],
          workspaces: [
            { active_tab_id: "w1:t1", agent_status: "unknown", focused: true, label: "probe", number: 1, pane_count: 1, tab_count: 1, workspace_id: "w1" },
            {
              active_tab_id: "w2:t1", agent_status: "idle", focused: false, label: "repo", number: 2, pane_count: 1, tab_count: 1, workspace_id: "w2",
              worktree: { checkout_path: "/tmp/repo", is_linked_worktree: false, repo_key: "/tmp/repo/.git", repo_name: "repo", repo_root: "/tmp/repo" },
            },
          ],
        },
      },
    }),
    stderr: "",
  };
}

function herdrError(code: string, message: string): ExecResult {
  return { stdout: "", stderr: JSON.stringify({ error: { code, message }, id: "cli:request" }), failure: "other" };
}

/** 假 exec：快照按队列逐个吐出（用完重复最后一个）；其余命令按 handler 回答并记下参数。 */
// 成功时 agent prompt 输出 JSON，pane run 与 pane send-keys 什么都不输出（实测）。
function setup(snapshots: ExecResult[], handler: (args: string[]) => ExecResult = (args) => (
  args[0] === "agent" ? { stdout: '{"id":"cli:agent:prompt","result":{"type":"agent_prompted"}}', stderr: "" } : { stdout: "", stderr: "" }
)) {
  let t = 1000;
  const calls: string[][] = [];
  const queue = [...snapshots];
  const port = createHerdrPort({
    cli: "herdr", pollMs: 60_000, now: () => (t += 1000),
    // 一个在跑的 session "s"；其余调用都必须带 --session s，记录时去掉这两个参数。
    exec: async (args) => {
      if (args[0] === "session") return { stdout: JSON.stringify({ sessions: [{ name: "s", running: true }, { name: "off", running: false }] }), stderr: "" };
      if (args[0] !== "--session" || args[1] !== "s") throw new Error(`no --session: ${args.join(" ")}`);
      const rest = args.slice(2);
      if (rest[0] === "api") return queue.length > 1 ? queue.shift()! : queue[0]!;
      calls.push(rest);
      return handler(rest);
    },
  });
  // 每个成功的轮询周期一条记录，装着这一周期的变化（onPoll 先于变化事件）；失败的轮询没有记录。
  const ticks: Array<{ changes: StatusChange[] }> = [];
  port.onPoll(() => ticks.push({ changes: [] }));
  port.onChange((change) => ticks.at(-1)?.changes.push(change));
  return { port, calls, ticks };
}

const ref = { worktreeId: "s/w2", paneKey: "s/term_a", handle: "s/term_a" };

/** 轮询记下的 term_a 当前提示起点：会话点击时核对过的值。 */
function promptOf(port: ReturnType<typeof setup>["port"]) {
  const a = port.listWorkspaces().flatMap((w) => w.agents).find((t) => t.paneKey === "s/term_a");
  return { kind: "prompt", stateStartedAt: a?.stateStartedAt ?? null } as const;
}
const interrupt = { kind: "interrupt" } as const;

function lastChanges(ticks: Array<{ changes: StatusChange[] }>): StatusChange[] {
  return ticks.at(-1)?.changes ?? [];
}

describe("herdr adapter", () => {
  it("maps states, ends a turn on a new completion and ignores done→idle after viewing", async () => {
    const { port, ticks } = setup([
      snapshot([agent({ agent_status: "working", state_change_seq: 14 })]),
      snapshot([agent({ agent_status: "done", state_change_seq: 16, completion_seq: 16 })]),
      // TUI 查看过以后 done 变 idle，completion_seq 不变：不是新一轮。
      snapshot([agent({ agent_status: "idle", state_change_seq: 17, completion_seq: 16 })]),
    ]);
    await port.start();
    expect(port.listWorkspaces().find((w) => w.id === "s/w2")?.agents[0]).toMatchObject({ paneKey: "s/term_a", handle: "s/term_a", state: "working", agent: "codex" });

    await port.getTerminalFresh(ref);
    const ended = lastChanges(ticks);
    expect(ended).toHaveLength(1);
    expect(ended[0]!.previous?.state).toBe("working");
    expect(ended[0]!.next?.state).toBe("done");

    await port.getTerminalFresh(ref);
    expect(lastChanges(ticks)).toEqual([]);
    await port.close();
  });

  it("a failed poll calls no handler and keeps the baseline; the next good poll reports the difference", async () => {
    const { port, ticks } = setup([
      snapshot([agent({ agent_status: "working", state_change_seq: 14 })]),
      { stdout: "", stderr: "boom", failure: "other" },
      snapshot([agent({ agent_status: "done", state_change_seq: 16, completion_seq: 16 })]),
    ]);
    await port.start();
    expect(ticks).toHaveLength(1);
    await expect(port.getTerminalFresh(ref)).rejects.toThrow();
    expect(port.isReady()).toBe(false);
    expect(ticks).toHaveLength(1);
    await port.getTerminalFresh(ref);
    expect(port.isReady()).toBe(true);
    expect(ticks).toHaveLength(2);
    expect(lastChanges(ticks)).toHaveLength(1);
    expect(lastChanges(ticks)[0]).toMatchObject({ previous: { state: "working" }, next: { state: "done" } });
    await port.close();
  });

  it("a completion_seq that drops from 3 to null with nothing run is not a new turn; 3, null, 5 is one change at 5", async () => {
    // 实测：agent 的集成释放后重新上报，同一个 terminal_id 的 completion_seq 从 3 变成 null。
    const { port, ticks } = setup([
      snapshot([agent({ agent_status: "done", state_change_seq: 5, completion_seq: 3 })]),
      snapshot([agent({ agent_status: "done", state_change_seq: 6, completion_seq: null })]),
      snapshot([agent({ agent_status: "done", state_change_seq: 9, completion_seq: 5 })]),
    ]);
    await port.start();
    const first = port.listWorkspaces().find((w) => w.id === "s/w2")?.agents[0]?.stateStartedAt;
    await port.getTerminalFresh(ref);
    expect(lastChanges(ticks)).toEqual([]);
    expect(port.listWorkspaces().find((w) => w.id === "s/w2")?.agents[0]?.stateStartedAt).toBe(first);
    await port.getTerminalFresh(ref);
    const [change] = lastChanges(ticks);
    expect(lastChanges(ticks)).toHaveLength(1);
    expect(change?.next?.stateStartedAt).not.toBe(first);
    await port.close();
  });

  it("marks a starting agent and reports the workspace each terminal is in now", async () => {
    const { port } = setup([snapshot([agent({ agent_status: "unknown", launch_pending: true })])]);
    await port.start();
    expect(await port.getTerminalFresh(ref)).toMatchObject({ state: "working", starting: true, worktreeId: "s/w2" });
    await port.close();
  });

  it("sees a whole turn that finished between two polls", async () => {
    const { port, ticks } = setup([
      snapshot([agent({ agent_status: "done", state_change_seq: 7, completion_seq: 7 })]),
      snapshot([agent({ agent_status: "done", state_change_seq: 9, completion_seq: 9 })]),
    ]);
    await port.start();
    await port.getTerminalFresh(ref);
    const [change] = lastChanges(ticks);
    expect(change?.next?.state).toBe("done");
    expect(change?.next?.stateStartedAt).not.toBe(change?.previous?.stateStartedAt);
    await port.close();
  });

  it("treats a second blocked prompt as a new prompt", async () => {
    const { port, ticks } = setup([
      snapshot([agent({ agent_status: "blocked", state_change_seq: 3 })]),
      snapshot([agent({ agent_status: "blocked", state_change_seq: 5 })]),
    ]);
    await port.start();
    await port.getTerminalFresh(ref);
    const [change] = lastChanges(ticks);
    expect(change?.next?.state).toBe("blocked");
    expect(change?.next?.stateStartedAt).not.toBe(change?.previous?.stateStartedAt);
    await port.close();
  });

  it("lists a starting agent as a busy agent row and reports its first idle as a new row, not a finished turn", async () => {
    // 实测 codex 启动：unknown + launch_pending，就绪后 idle（state_change_seq 30，completion_seq 为 null）。
    const { port, ticks } = setup([
      snapshot([]),
      snapshot([agent({ agent_status: "unknown", state_change_seq: 0, launch_pending: true })]),
      snapshot([agent({ agent_status: "idle", state_change_seq: 30 })]),
    ]);
    await port.start();
    expect(await port.getTerminalFresh(ref)).toMatchObject({ agent: "codex", state: "working", handle: "s/term_a" });
    const [appeared] = lastChanges(ticks);
    expect(appeared?.previous).toBeNull();
    expect(appeared?.next?.state).toBe("working");
    await port.getTerminalFresh(ref);
    const [ready] = lastChanges(ticks);
    expect(ready?.previous).toBeNull();
    expect(ready?.next?.state).toBe("done");
    await port.close();
  });

  it("treats an unknown agent as busy and a pane without an agent as a plain shell", async () => {
    const shell = { agent_status: "unknown", cwd: "/tmp", focused: true, foreground_cwd: "/tmp", pane_id: "w1:p1", revision: 0, tab_id: "w1:t1", terminal_id: "term_s", workspace_id: "w1" };
    const { port } = setup([snapshot([agent({ agent_status: "unknown" })], [shell, { ...shell, pane_id: "w2:p1", terminal_id: "term_a", workspace_id: "w2", tab_id: "w2:t1", agent: "codex" }])]);
    await port.start();
    expect((await port.getTerminalFresh(ref))?.state).toBe("working");
    expect(await port.getTerminalFresh({ worktreeId: "s/w1", paneKey: "s/term_s", handle: "s/w1:p1" })).toMatchObject({ state: null, agent: null });
    await port.close();
  });

  it("resolves the current pane from a fresh poll by terminal_id and sends as the caller says", async () => {
    // pane 换了 workspace：pane_id 变成 w3:p2，terminal_id 不变。
    const moved = agent({ pane_id: "w3:p2", workspace_id: "w3", tab_id: "w3:t1", agent_status: "blocked" });
    const shell = { agent_status: "unknown", pane_id: "w1:p1", tab_id: "w1:t1", terminal_id: "term_s", workspace_id: "w1", revision: 0, focused: false };
    const { port, calls } = setup([snapshot([moved], [{ ...moved, agent_status: "idle" }, shell])]);
    await port.start();
    expect(await port.send(ref, "--help", "agent")).toEqual({ ok: true });
    expect(await port.send({ worktreeId: "s/w1", paneKey: "s/term_s", handle: "s/term_s" }, "ls", "shell")).toEqual({ ok: true });
    // 意图是 agent 而现看一眼没有 agent 行：不发，按“agent 已不在”处理。
    expect(await port.send({ worktreeId: "s/w1", paneKey: "s/term_s", handle: "s/term_s" }, "hi", "agent")).toEqual({ ok: false, reason: "not_found", detail: REJECT_NO_AGENT });
    const fresh = await port.getTerminalFresh(ref);
    expect(await port.sendKey(ref, "y", { kind: "prompt", stateStartedAt: fresh!.stateStartedAt })).toEqual({ ok: true });
    await port.readScreen("s/term_a", 5);
    expect(calls).toEqual([
      ["agent", "prompt", "w3:p2", "--help"],
      ["pane", "run", "w1:p1", "ls"],
      ["pane", "send-keys", "w3:p2", "y"],
      ["pane", "read", "w3:p2", "--source", "recent-unwrapped", "--lines", "5"],
    ]);
    expect(await port.send({ worktreeId: "s/w2", paneKey: "s/term_gone", handle: "s/term_gone" }, "hi", "agent")).toMatchObject({ ok: false, reason: "not_found" });
    await expect(port.readScreen("s/term_gone", 5)).rejects.toThrow();
    await port.close();
  });

  it("refuses a key when the peek shows a newer prompt than the one the last poll recorded, without ticking or polling", async () => {
    const { port, calls, ticks } = setup([
      snapshot([agent({ agent_status: "blocked", state_change_seq: 3 })]),
      snapshot([agent({ agent_status: "blocked", state_change_seq: 4 })]),
    ]);
    await port.start();
    const before = ticks.length;
    expect(await port.sendKey(ref, "enter", promptOf(port))).toEqual({ ok: false, reason: "rejected", detail: REJECT_PROMPT_CHANGED });
    expect(calls).toEqual([]);
    expect(ticks.length).toBe(before);
    // peek 没有更新轮询状态：最近一次轮询记下的仍是 seq 3 的那份。
    expect(port.listWorkspaces().find((w) => w.id === "s/w2")?.agents[0]?.state).toBe("blocked");
    await port.close();
  });

  it("refuses a key meant for prompt #1 when the background poll already recorded prompt #2", async () => {
    const { port, calls } = setup([
      snapshot([agent({ agent_status: "blocked", state_change_seq: 3 })]),
      snapshot([agent({ agent_status: "blocked", state_change_seq: 4 })]),
    ]);
    await port.start();
    const prompt1 = promptOf(port);
    await port.getTerminalFresh(ref); // 后台轮询记下提示 #2
    // 现看一眼与轮询记下的都是 #2，但按键核对的是 #1。
    expect(await port.sendKey(ref, "enter", prompt1)).toEqual({ ok: false, reason: "rejected", detail: REJECT_PROMPT_CHANGED });
    expect(calls).toEqual([]);
    expect(await port.sendKey(ref, "enter", promptOf(port))).toEqual({ ok: true });
    await port.close();
  });

  it("sends as shell only when the peek shows no agent in that terminal; interrupt Esc needs no prompt", async () => {
    const { port, calls } = setup([snapshot([agent({ agent_status: "working" })])]);
    await port.start();
    expect(await port.send(ref, "ls", "shell")).toEqual({ ok: false, reason: "rejected", detail: REJECT_AGENT_RUNNING });
    expect(await port.sendKey(ref, "esc", promptOf(port))).toMatchObject({ ok: false, reason: "rejected" });
    expect(await port.sendKey(ref, "esc", interrupt)).toEqual({ ok: true });
    expect(calls).toEqual([["pane", "send-keys", "w2:p1", "esc"]]);
    await port.close();
  });

  it("a peek failure is not_connected for send, key and close, and leaves the poll state alone", async () => {
    const { port, calls, ticks } = setup([snapshot([agent({})]), { stdout: "", stderr: "boom", failure: "other" }]);
    await port.start();
    const before = ticks.length;
    expect(await port.send(ref, "hi", "agent")).toMatchObject({ ok: false, reason: "not_connected" });
    expect(await port.sendKey(ref, "y", promptOf(port))).toMatchObject({ ok: false, reason: "not_connected" });
    expect(await port.closeTerminal("s/term_a")).toMatchObject({ ok: false, reason: "not_connected" });
    expect(calls).toEqual([]);
    expect(ticks.length).toBe(before);
    expect(port.isReady()).toBe(true);
    await port.close();
  });

  it("polls right before writing, so a reused pane_id after a herdr restart is never hit", async () => {
    // 重启后 w2:p1 被另一个终端复用，旧的 term_a 不在了（现看一眼就能发现，不必先轮询）。
    const reused = agent({ terminal_id: "term_new" });
    const { port, calls } = setup([snapshot([agent({})]), snapshot([reused])]);
    await port.start();
    expect(await port.send(ref, "rm -rf x", "agent")).toMatchObject({ ok: false, reason: "not_found" });
    expect(await port.sendKey(ref, "y", promptOf(port))).toMatchObject({ ok: false, reason: "not_found" });
    expect(await port.closeTerminal("s/term_a")).toMatchObject({ ok: false, reason: "not_found" });
    expect(calls).toEqual([]);
    await port.close();
  });

  it("classifies the result of closing a terminal", async () => {
    const replies: ExecResult[] = [
      { stdout: "", stderr: "" },
      { stdout: "", stderr: "", failure: "timeout" },
      { stdout: "not json", stderr: "", failure: "other" },
      { stdout: "", stderr: "", failure: "spawn" },
      herdrError("server_not_running", "no herdr server is running"),
      herdrError("pane_not_found", "pane w2:p1 not found"),
      herdrError("internal", "boom"),
    ];
    const { port, calls } = setup([snapshot([agent({})])], () => replies.shift()!);
    await port.start();
    const reasons = [];
    for (let i = 0; i < 7; i += 1) {
      const r = await port.closeTerminal("s/term_a");
      reasons.push(r.ok ? "ok" : r.reason);
    }
    expect(reasons).toEqual(["ok", "unknown", "unknown", "not_connected", "not_connected", "not_found", "failed"]);
    expect(calls[0]).toEqual(["pane", "close", "w2:p1"]);
    await port.close();
  });

  it("closes the new pane when agent start fails, but keeps it when the agent is only stuck on a dialog", async () => {
    const created = { stdout: JSON.stringify({ id: "x", result: { type: "tab_created", root_pane: { pane_id: "w2:p5", terminal_id: "term_n" } } }), stderr: "" };
    let startReply = herdrError("agent_start_failed", "no such binary");
    // 建出来的 tab 在 agent start 失败后 pane_id 变了（w2:p7）：回滚按 terminal_id 现查，不用建出来时记下的 w2:p5。
    const moved = { pane_id: "w2:p7", terminal_id: "term_n", workspace_id: "w2", tab_id: "w2:t5", agent_status: "unknown", revision: 0, focused: false };
    const { port, calls } = setup([snapshot([agent({})], [moved])], (args) => (
      args[0] === "tab" ? created : args[0] === "agent" ? startReply : { stdout: "", stderr: "" }
    ));
    await port.start();
    await expect(port.launchAgent("s/w2", "codex")).rejects.toThrow("agent_start_failed");
    expect(calls.map((c) => c.slice(0, 2).join(" "))).toEqual(["tab create", "agent start", "pane close"]);
    expect(calls[2]).toEqual(["pane", "close", "w2:p7"]);
    calls.length = 0;
    startReply = herdrError("agent_not_ready", "agent is waiting on a dialog");
    expect(await port.launchAgent("s/w2", "codex")).toEqual({ worktreeId: "s/w2", paneKey: "s/term_n", handle: "s/term_n" });
    expect(calls.map((c) => c.slice(0, 2).join(" "))).toEqual(["tab create", "agent start"]);
    await port.close();
  });

  it("classifies herdr errors for sends", async () => {
    const replies: ExecResult[] = [
      herdrError("agent_blocked", "agent cx1 is blocked and requires interactive input"),
      herdrError("server_not_running", "no herdr server is running"),
      herdrError("pane_not_found", "pane w2:p1 not found"),
      { stdout: "", stderr: "", failure: "timeout" },
      { stdout: "", stderr: "", failure: "spawn" },
    ];
    const { port } = setup([snapshot([agent({})])], () => replies.shift()!);
    await port.start();
    const reasons = [];
    for (let i = 0; i < 5; i += 1) {
      const r = await port.send(ref, "hi", "agent");
      reasons.push(r.ok ? "ok" : r.reason);
    }
    expect(reasons).toEqual(["prompt_blocked", "not_connected", "not_found", "unknown", "not_connected"]);
    await port.close();
  });

  it("creates a worktree only from a workspace that has git metadata", async () => {
    const { port, calls } = setup([snapshot([agent({})])], () => ({
      stdout: JSON.stringify({ id: "cli:worktree:create", result: { type: "worktree_created", workspace: { workspace_id: "w4" } } }),
      stderr: "",
    }));
    await port.start();
    expect(await port.createWorkspace("s/w1", "feat")).toMatchObject({ ok: false });
    expect(calls).toEqual([]);
    expect(await port.createWorkspace("s/w2", "feat")).toEqual({ ok: true, worktreeId: "s/w4" });
    expect(calls).toEqual([["worktree", "create", "--workspace", "w2", "--branch", "feat", "--label", "feat", "--no-focus"]]);
    await port.close();
  });
});
