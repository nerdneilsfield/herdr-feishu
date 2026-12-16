import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { access, constants } from "node:fs/promises";
import { delimiter, join } from "node:path";
import * as os from "node:os";
import { z } from "zod";
import {
  REJECT_AGENT_RUNNING,
  REJECT_NO_AGENT,
  REJECT_PROMPT_CHANGED,
  type AgentState,
  type HerdrPort,
  type SendResult,
  type StatusChange,
  type StatusSnapshot,
  type TerminalKey,
  type TerminalRef,
  type TerminalSummary,
  type WorkspaceSummary,
} from "./contracts.js";
import { logError } from "./log.js";

/** 一次 CLI 调用的原始结果。failure 只描述进程层面：没起来、被超时杀掉、或其他（含非零退出）。 */
export interface ExecResult { stdout: string; stderr: string; failure?: "spawn" | "timeout" | "other" }
export type Exec = (args: string[], timeoutMs: number) => Promise<ExecResult>;

export interface HerdrPortOptions {
  cli: string;
  pollMs: number;
  exec?: Exec;
  now?: () => number;
  /** 判断某个 agent 种类在本机是否可用；默认在 PATH 里找同名可执行文件。 */
  isInstalled?: (kind: string) => Promise<boolean>;
}

const READ_TIMEOUT_MS = 15_000;
/** agent start 要等 agent 就绪（herdr 默认 30 秒），worktree create 要跑 git。 */
const WRITE_TIMEOUT_MS = 60_000;
const SPAWN_ERRORS = new Set(["ENOENT", "EACCES"]);

function defaultExec(cli: string): Exec {
  return (args, timeoutMs) =>
    new Promise((resolve) => {
      execFile(cli, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
        if (!err) return resolve({ stdout, stderr });
        const e = err as NodeJS.ErrnoException & { killed?: boolean };
        const failure = typeof e.code === "string" && SPAWN_ERRORS.has(e.code) ? "spawn" : e.killed ? "timeout" : "other";
        resolve({ stdout, stderr, failure });
      });
    });
}

async function onPath(kind: string): Promise<boolean> {
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    try {
      await access(join(dir, kind), constants.X_OK);
      return true;
    } catch { /* 下一个目录 */ }
  }
  return false;
}

// herdr 成功时 stdout 是 {"id","result"}；失败时 stderr 是 {"error":{"code","message"},"id"}，退出码 1。
const envelopeSchema = z.looseObject({
  result: z.unknown().optional(),
  error: z.looseObject({ code: z.string(), message: z.string().optional() }).optional(),
});

type Call =
  | { ok: true; result: unknown }
  | { ok: false; kind: "herdr"; code: string; message: string }
  /** 没拿到可解析的 JSON：进程没起来、超时、输出不是 JSON（含用法错误，退出码 2）。 */
  | { ok: false; kind: "spawn" | "timeout" | "unparsed"; message: string };

const HERDR_STATES = ["idle", "working", "blocked", "done", "unknown"] as const;
const nullableString = z.string().nullish();
const paneSchema = z.looseObject({
  pane_id: z.string(),
  terminal_id: z.string(),
  workspace_id: z.string(),
  tab_id: z.string(),
  agent: nullableString,
  cwd: nullableString,
  foreground_cwd: nullableString,
  label: nullableString,
  terminal_title_stripped: nullableString,
});
const agentSchema = z.looseObject({
  pane_id: z.string(),
  terminal_id: z.string(),
  workspace_id: z.string(),
  agent: nullableString,
  name: nullableString,
  agent_status: z.enum(HERDR_STATES),
  state_change_seq: z.number().optional(),
  completion_seq: z.number().nullish(),
  launch_pending: z.boolean().optional(),
  terminal_title_stripped: nullableString,
});
const workspaceSchema = z.looseObject({
  workspace_id: z.string(),
  label: z.string(),
  active_tab_id: z.string(),
  pane_count: z.number(),
  agent_status: z.string(),
  worktree: z.looseObject({ repo_key: z.string(), repo_name: z.string(), checkout_path: z.string() }).nullish(),
});
const snapshotSchema = z.looseObject({
  snapshot: z.looseObject({
    workspaces: z.array(workspaceSchema),
    panes: z.array(paneSchema),
    agents: z.array(agentSchema),
  }),
});
const createdPaneSchema = z.looseObject({ root_pane: z.looseObject({ pane_id: z.string(), terminal_id: z.string() }) });
const createdWorkspaceSchema = z.looseObject({ workspace: z.looseObject({ workspace_id: z.string() }) });
const manifestsSchema = z.looseObject({ manifests: z.array(z.looseObject({ agent: z.string() })) });
const statusSchema = z.looseObject({ version: z.string().nullable(), status: z.string() });
// session list --json 没有 {id,result} 外壳。
const sessionListSchema = z.looseObject({ sessions: z.array(z.looseObject({ name: z.string(), running: z.boolean() })) });

type HerdrAgent = z.output<typeof agentSchema>;
/**
 * 一个机器上可以同时跑多个 herdr session，各自的 workspace_id、terminal_id、pane_id 互相会重名。
 * 快照读进来就把 workspace_id、terminal_id 改成 `session/原 id`，往后对外只用这种键；pane_id 保持原样，
 * 只和它所在的 session 一起交给 CLI。
 */
type HerdrPane = z.output<typeof paneSchema> & { session: string };
type HerdrWorkspace = z.output<typeof workspaceSchema> & { session: string };
interface Snapshot { workspaces: HerdrWorkspace[]; panes: HerdrPane[]; agents: HerdrAgent[] }

function scoped(session: string, id: string): string {
  return `${session}/${id}`;
}

/** `session/原 id` 拆回两半。herdr 的 id 里没有 /，session 名是目录名。 */
export function splitKey(key: string): { session: string; id: string } {
  const i = key.lastIndexOf("/");
  if (i <= 0) throw new Error(`not a session-scoped herdr id: ${key}`);
  return { session: key.slice(0, i), id: key.slice(i + 1) };
}

function tagSnapshot(session: string, snap: z.output<typeof snapshotSchema>["snapshot"]): Snapshot {
  return {
    workspaces: snap.workspaces.map((w) => ({ ...w, workspace_id: scoped(session, w.workspace_id), session })),
    panes: snap.panes.map((p) => ({ ...p, terminal_id: scoped(session, p.terminal_id), workspace_id: scoped(session, p.workspace_id), session })),
    agents: snap.agents.map((a) => ({ ...a, terminal_id: scoped(session, a.terminal_id), workspace_id: scoped(session, a.workspace_id) })),
  };
}

/** idle 与 done 都是“空闲可发”；unknown 是有 agent 但 herdr 判断不了，当作忙，不往里敲字。 */
export function mapState(status: HerdrAgent["agent_status"]): AgentState {
  if (status === "blocked") return "blocked";
  if (status === "idle" || status === "done") return "done";
  return "working";
}

/**
 * 决定 stateStartedAt 何时刷新的标记。done 用 completion_seq：被人查看后 done 变 idle，
 * completion_seq 不变，不能算新一轮。其余状态用 state_change_seq：两次轮询之间又进了一次
 * blocked 也要算新提示。
 */
function stateMark(agent: HerdrAgent, previousMark?: string): string {
  const state = mapState(agent.agent_status);
  if (state !== "done") return `${state}:${agent.state_change_seq ?? 0}`;
  // agent 的集成释放后重新上报时 completion_seq 会从 3 变成 null（实测，什么都没跑过）：不算新一轮。
  if (agent.completion_seq == null && previousMark?.startsWith("done:")) return previousMark;
  return `done:${agent.completion_seq ?? "none"}`;
}

/** starting：agent start 还在等 agent 就绪（launch_pending 且 unknown）。 */
interface Entry { worktreeId: string; summary: TerminalSummary; starting: boolean }

function sameTurn(a: TerminalSummary, b: TerminalSummary): boolean {
  return a.state === b.state && a.stateStartedAt === b.stateStartedAt;
}

export function createHerdrPort(options: HerdrPortOptions): HerdrPort {
  const exec = options.exec ?? defaultExec(options.cli);
  const now = options.now ?? Date.now;
  const isInstalled = options.isInstalled ?? onPath;

  async function call(args: string[], timeoutMs: number): Promise<Call> {
    const r = await exec(args, timeoutMs);
    if (r.failure === "spawn") return { ok: false, kind: "spawn", message: (r.stderr || r.stdout).trim().slice(0, 300) || "herdr CLI not found" };
    // pane run、pane send-keys 成功时什么都不输出，只有退出码 0。
    if (!r.failure && r.stdout.trim() === "") return { ok: true, result: null };
    let json: unknown;
    try { json = JSON.parse(r.failure ? r.stderr : r.stdout); } catch { json = undefined; }
    const env = envelopeSchema.safeParse(json);
    if (!env.success || (!env.data.error && env.data.result === undefined)) {
      const text = (r.stderr.trim() || r.stdout.trim()).slice(0, 300);
      return { ok: false, kind: r.failure === "timeout" ? "timeout" : "unparsed", message: text || "herdr produced no JSON" };
    }
    if (env.data.error) return { ok: false, kind: "herdr", code: env.data.error.code, message: env.data.error.message ?? env.data.error.code };
    return { ok: true, result: env.data.result };
  }

  function failureText(c: Extract<Call, { ok: false }>): string {
    return c.kind === "herdr" ? `${c.code}: ${c.message}` : `${c.kind}: ${c.message}`;
  }

  async function read<S extends z.ZodType>(args: string[], schema: S, timeoutMs = READ_TIMEOUT_MS): Promise<z.output<S>> {
    const c = await call(args, timeoutMs);
    if (!c.ok) throw new Error(failureText(c));
    return schema.parse(c.result);
  }

  /** 在跑的 herdr session 名，按 herdr 列出的顺序。 */
  async function runningSessions(): Promise<string[]> {
    const r = await exec(["session", "list", "--json"], READ_TIMEOUT_MS);
    if (r.failure) throw new Error((r.stderr || r.stdout).trim().slice(0, 300) || `herdr session list failed (${r.failure})`);
    return sessionListSchema.parse(JSON.parse(r.stdout)).sessions.filter((s) => s.running).map((s) => s.name);
  }

  async function snapshotOf(session: string): Promise<Snapshot> {
    return tagSnapshot(session, (await read(["--session", session, "api", "snapshot"], snapshotSchema)).snapshot);
  }

  // ---- 轮询与快照 ----
  let entries: Map<string, Entry> | null = null; // agent 行，按 terminal_id；null 表示还没有基线
  let panes: HerdrPane[] = [];
  let workspaces: WorkspaceSummary[] = [];
  let sessions: string[] = [];
  /** terminal_id → 当前状态的标记与首次见到它的时间。 */
  const started = new Map<string, { mark: string; at: number }>();
  let pollOk = false;
  let lastPollAt: number | null = null;
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let chain: Promise<void> = Promise.resolve();
  const changeHandlers = new Set<(change: StatusChange) => void>();
  const pollHandlers = new Set<() => void>();

  function emit(change: StatusChange): void {
    for (const handler of changeHandlers) {
      try { handler(change); } catch (err) { logError("herdr.handler.failed", err); }
    }
  }

  /** 每个成功的轮询周期一次，先于这个周期的变化事件；失败的轮询不调用。 */
  function notifyPoll(): void {
    for (const handler of pollHandlers) {
      try { handler(); } catch (err) { logError("herdr.poll.handler.failed", err); }
    }
  }

  function diff(prev: Map<string, Entry>, next: Map<string, Entry>): void {
    for (const [key, e] of next) {
      const before = prev.get(key);
      if (!before) emit({ key, previous: null, next: e.summary, worktreeId: e.worktreeId });
      // 启动结束后的第一个状态当作新行：它是“就绪”，不是“跑完一轮”。
      else if (before.starting && !e.starting) emit({ key, previous: null, next: e.summary, worktreeId: e.worktreeId });
      else if (!sameTurn(before.summary, e.summary)) emit({ key, previous: before.summary, next: e.summary, worktreeId: e.worktreeId });
    }
    for (const [key, e] of prev) {
      if (!next.has(key)) emit({ key, previous: e.summary, next: null, worktreeId: e.worktreeId });
    }
  }

  function paneTitle(pane: HerdrPane): string {
    return pane.label || pane.terminal_title_stripped || "shell";
  }

  function agentSummary(agent: HerdrAgent, at: number, starting: boolean): TerminalSummary {
    return {
      paneKey: agent.terminal_id,
      handle: agent.terminal_id,
      title: agent.name || agent.terminal_title_stripped || agent.agent || "agent",
      agent: agent.agent ?? null,
      state: mapState(agent.agent_status),
      stateStartedAt: at,
      lastAssistantMessage: null,
      tool: null,
      worktreeId: agent.workspace_id,
      ...(starting ? { starting: true } : {}),
    };
  }

  function shellSummary(pane: HerdrPane): TerminalSummary {
    return {
      paneKey: pane.terminal_id, handle: pane.terminal_id, title: paneTitle(pane), agent: null, state: null,
      stateStartedAt: null, lastAssistantMessage: null, tool: null, worktreeId: pane.workspace_id,
    };
  }

  async function doPoll(): Promise<void> {
    if (closed) return;
    let names: string[];
    let snap: Snapshot;
    try {
      // 列出来在跑、却取不到快照的 session（比如刚好被停掉）让整轮失败，保留上一轮：不能把它的终端当成都关了。
      names = await runningSessions();
      const parts = await Promise.all(names.map(snapshotOf));
      snap = { workspaces: parts.flatMap((p) => p.workspaces), panes: parts.flatMap((p) => p.panes), agents: parts.flatMap((p) => p.agents) };
    } catch (err) {
      if (pollOk) logError("herdr.poll.failed", err);
      pollOk = false;
      return;
    }
    const at = now();
    const next = new Map<string, Entry>();
    const byWorkspace = new Map<string, TerminalSummary[]>();
    for (const agent of snap.agents) {
      // agent start 还在等 agent 就绪：先报 unknown，就绪后变 idle。按忙处理（消息排队，不往初始化中的 TUI 里敲字），
      // 并标记为启动中，diff 据此不把第一个 idle 当成一轮结束。启动就卡在对话框时报的是 blocked，照常列出。
      const starting = agent.launch_pending === true && agent.agent_status === "unknown";
      const prev = started.get(agent.terminal_id);
      const mark = stateMark(agent, prev?.mark);
      const since = prev && prev.mark === mark ? prev.at : at;
      started.set(agent.terminal_id, { mark, at: since });
      const summary = agentSummary(agent, since, starting);
      next.set(agent.terminal_id, { worktreeId: agent.workspace_id, summary, starting });
      byWorkspace.set(agent.workspace_id, [...(byWorkspace.get(agent.workspace_id) ?? []), summary]);
    }
    for (const key of started.keys()) if (!next.has(key)) started.delete(key);
    workspaces = snap.workspaces.map((w) => {
      const own = snap.panes.filter((p) => p.workspace_id === w.workspace_id);
      const root = own.find((p) => p.tab_id === w.active_tab_id) ?? own[0];
      return {
        id: w.workspace_id,
        session: w.session,
        name: w.label,
        projectName: w.worktree?.repo_name ?? "",
        repoId: w.worktree?.repo_key ?? "",
        directory: w.worktree?.checkout_path ?? root?.foreground_cwd ?? root?.cwd ?? "",
        status: w.agent_status,
        terminalCount: w.pane_count,
        agents: byWorkspace.get(w.workspace_id) ?? [],
      };
    });
    panes = snap.panes;
    sessions = names;
    pollOk = true;
    lastPollAt = at;
    const previous = entries;
    entries = next;
    notifyPoll();
    // 只有进程里的第一份成功快照是基线；失败期间保留的旧快照，恢复后照常比较。
    if (previous) diff(previous, next);
  }

  function pollOnce(): Promise<void> {
    chain = chain.then(doPoll, doPoll);
    return chain;
  }

  function kickPoll(): void {
    void pollOnce().catch(() => undefined);
  }

  function schedule(): void {
    if (closed) return;
    timer = setTimeout(() => { void pollOnce().finally(schedule); }, options.pollMs);
    timer.unref();
  }

  /**
   * 终端此刻的 pane：按 terminal_id 查最近一次快照（只给读画面用）。pane_id 换 workspace 时会变、
   * server 重启后会被复用，所以从不存 pane_id；会写入的操作改用 peek() 现查。
   */
  function currentPane(terminalId: string): HerdrPane | null {
    return panes.find((p) => p.terminal_id === terminalId) ?? null;
  }

  /**
   * 写入前现看一眼终端所在的 session：跑一次 api snapshot（约 11 ms），不碰 entries、panes、started、workspaces，也不发 tick——
   * 否则会话的“已发出、未观察到”记录会在文字发出之前就被清掉，还白白消耗观察周期。失败返回 null。
   */
  async function peek(session: string): Promise<Snapshot | null> {
    try {
      return await snapshotOf(session);
    } catch {
      return null;
    }
  }

  function classifySend(c: Call): SendResult {
    if (c.ok) return { ok: true };
    if (c.kind === "spawn") return { ok: false, reason: "not_connected", detail: c.message };
    if (c.kind !== "herdr") return { ok: false, reason: "unknown", detail: c.message };
    if (c.code === "server_not_running") return { ok: false, reason: "not_connected", detail: c.message };
    // agent prompt 在写入任何字节之前就拒绝了。
    if (c.code === "agent_blocked") return { ok: false, reason: "prompt_blocked", detail: c.message };
    if (c.code === "pane_not_found" || c.code === "agent_not_found") return { ok: false, reason: "not_found", detail: c.message };
    return { ok: false, reason: "unknown", detail: `${c.code}: ${c.message}` };
  }

  /** 现看一眼之后写入：check 看着这一眼的结果决定发不发，返回非 null 就是拒绝的结论。 */
  async function paneCall(
    terminalId: string,
    check: (snap: Snapshot) => SendResult | null,
    args: (paneId: string) => string[],
  ): Promise<SendResult> {
    const { session } = splitKey(terminalId);
    const snap = await peek(session);
    if (!snap) return { ok: false, reason: "not_connected", detail: "herdr snapshot failed" };
    const pane = snap.panes.find((p) => p.terminal_id === terminalId);
    if (!pane) return { ok: false, reason: "not_found", detail: "terminal is gone" };
    const refused = check(snap);
    if (refused) return refused;
    const result = classifySend(await call(["--session", session, ...args(pane.pane_id)], WRITE_TIMEOUT_MS));
    kickPoll();
    return result;
  }

  function directoryOf(worktreeId: string): string | null {
    return workspaces.find((w) => w.id === worktreeId)?.directory || null;
  }

  /** ref.handle 是 terminal_id；paneId 是刚建出来的 pane，只给紧接着的 agent start 用。 */
  async function createTab(worktreeId: string): Promise<{ ref: TerminalRef; paneId: string; session: string }> {
    const { session, id } = splitKey(worktreeId);
    const cwd = directoryOf(worktreeId);
    const { root_pane } = await read(
      ["--session", session, "tab", "create", "--workspace", id, ...(cwd ? ["--cwd", cwd] : []), "--no-focus"],
      createdPaneSchema, WRITE_TIMEOUT_MS,
    );
    const key = scoped(session, root_pane.terminal_id);
    return { ref: { worktreeId, paneKey: key, handle: key }, paneId: root_pane.pane_id, session };
  }

  return {
    async start() {
      await pollOnce();
      schedule();
    },

    isReady: () => pollOk,
    listSessions: () => sessions,
    listWorkspaces: () => workspaces,
    truncated: () => false,

    async listTerminals(worktreeId) {
      await pollOnce();
      if (!pollOk) throw new Error("herdr poll failed");
      return panes.filter((p) => p.workspace_id === worktreeId).map((p) => {
        const row = entries?.get(p.terminal_id);
        return row ? row.summary : shellSummary(p);
      });
    },

    async getTerminalFresh(ref) {
      await pollOnce();
      if (!pollOk) throw new Error("terminal state unconfirmable: herdr poll failed");
      const row = entries?.get(ref.paneKey);
      if (row) return row.summary;
      const pane = currentPane(ref.paneKey);
      return pane ? shellSummary(pane) : null;
    },

    send(ref, text, as) {
      if (text === "") return Promise.resolve({ ok: false, reason: "rejected", detail: "empty text" });
      // 由调用方按意图决定：agent 走 agent prompt（处理 bracketed paste，blocked 时写入前拒绝）；shell 走 pane run。
      // pane run 会把文字加回车敲进前台的任何东西，所以意图是 shell 而现看一眼已有 agent 时不发。
      return paneCall(
        ref.paneKey,
        (snap) => {
          const hasAgent = snap.agents.some((a) => a.terminal_id === ref.paneKey);
          if (as === "shell" && hasAgent) return { ok: false, reason: "rejected", detail: REJECT_AGENT_RUNNING };
          if (as === "agent" && !hasAgent) return { ok: false, reason: "not_found", detail: REJECT_NO_AGENT };
          return null;
        },
        (pane) => (as === "agent" ? ["agent", "prompt", pane, text] : ["pane", "run", pane, text]),
      );
    },

    sendKey(ref, key: TerminalKey, expect) {
      return paneCall(
        ref.paneKey,
        (snap) => {
          if (expect.kind === "interrupt") return null;
          // 只在 agent 仍停在会话核对过的那个 blocked 提示上才按：轮询记下的提示起点等于核对过的 stateStartedAt
          // （等待现看一眼期间后台轮询可能已记下新提示），且现看到的标记与轮询记下的一致。
          const row = snap.agents.find((a) => a.terminal_id === ref.paneKey);
          const rec = started.get(ref.paneKey);
          const same = row !== undefined && rec !== undefined && rec.at === expect.stateStartedAt
            && mapState(row.agent_status) === "blocked" && stateMark(row) === rec.mark;
          return same ? null : { ok: false, reason: "rejected", detail: REJECT_PROMPT_CHANGED };
        },
        (pane) => ["pane", "send-keys", pane, key],
      );
    },

    async readScreen(handle, maxLines) {
      const pane = currentPane(handle);
      if (!pane) throw new Error("terminal is gone");
      // pane read 成功时输出纯文本，失败时 stderr 是 JSON。
      const r = await exec(["--session", pane.session, "pane", "read", pane.pane_id, "--source", "recent-unwrapped", "--lines", String(maxLines)], READ_TIMEOUT_MS);
      if (r.failure) throw new Error((r.stderr || r.stdout).trim().slice(0, 300) || `herdr pane read failed (${r.failure})`);
      const lines = r.stdout.split("\n");
      while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();
      return lines.slice(-maxLines);
    },

    onChange(handler) {
      changeHandlers.add(handler);
      return () => { changeHandlers.delete(handler); };
    },

    onPoll(handler) {
      pollHandlers.add(handler);
      return () => { pollHandlers.delete(handler); };
    },

    async listInstalledAgents(worktreeId) {
      const { manifests } = await read(["--session", splitKey(worktreeId).session, "server", "agent-manifests", "--json"], manifestsSchema);
      const kinds = [...new Set(manifests.map((m) => m.agent))];
      const installed = await Promise.all(kinds.map(async (kind) => ((await isInstalled(kind)) ? kind : null)));
      return installed.flatMap((kind) => (kind ? [{ id: kind, name: kind }] : []));
    },

    async createTerminal(worktreeId) {
      const { ref } = await createTab(worktreeId);
      kickPoll();
      return ref;
    },

    async launchAgent(worktreeId, agent) {
      const { ref, paneId, session } = await createTab(worktreeId);
      const name = `${agent}-${randomBytes(3).toString("hex")}`;
      const c = await call(["--session", session, "agent", "start", name, "--kind", agent, "--pane", paneId], WRITE_TIMEOUT_MS);
      // agent_not_ready：agent 起来了，但卡在启动对话框（信任目录等），交给“需要处理”卡。
      if (!c.ok && !(c.kind === "herdr" && c.code === "agent_not_ready")) {
        // 没启动成功：刚建的 tab 不留成孤儿。按 terminal_id 现查当前 pane_id 再关，不用建出来时记下的 pane_id。
        const pane = (await peek(session))?.panes.find((p) => p.terminal_id === ref.paneKey);
        if (pane) await call(["--session", session, "pane", "close", pane.pane_id], WRITE_TIMEOUT_MS);
        kickPoll();
        throw new Error(failureText(c));
      }
      kickPoll();
      return ref;
    },

    async closeTerminal(handle) {
      const { session } = splitKey(handle);
      const snap = await peek(session);
      if (!snap) return { ok: false, reason: "not_connected", detail: "herdr snapshot failed" };
      const pane = snap.panes.find((p) => p.terminal_id === handle);
      if (!pane) return { ok: false, reason: "not_found", detail: "terminal is gone" };
      const c = await call(["--session", session, "pane", "close", pane.pane_id], WRITE_TIMEOUT_MS);
      kickPoll();
      if (c.ok) return { ok: true };
      const detail = failureText(c);
      if (c.kind === "spawn") return { ok: false, reason: "not_connected", detail };
      if (c.kind !== "herdr") return { ok: false, reason: "unknown", detail };
      if (c.code === "server_not_running") return { ok: false, reason: "not_connected", detail };
      if (c.code === "pane_not_found") return { ok: false, reason: "not_found", detail };
      return { ok: false, reason: "failed", detail };
    },

    async createWorkspace(worktreeId, name) {
      // 只对快照里带 git 来源的 workspace 建 worktree：没有来源时 herdr 会按 pane 当前目录找 repo，可能落到别的仓库。
      if (!workspaces.find((w) => w.id === worktreeId)?.repoId) return { ok: false, detail: "当前 workspace 不是 git 仓库" };
      const { session, id } = splitKey(worktreeId);
      const c = await call(["--session", session, "worktree", "create", "--workspace", id, "--branch", name, "--label", name, "--no-focus"], WRITE_TIMEOUT_MS);
      kickPoll();
      if (!c.ok) return { ok: false, detail: failureText(c) };
      const parsed = createdWorkspaceSchema.safeParse(c.result);
      return parsed.success
        ? { ok: true, worktreeId: scoped(session, parsed.data.workspace.workspace_id) }
        : { ok: false, detail: "worktree create returned no workspace id" };
    },

    async readStatus() {
      let herdr: StatusSnapshot["herdr"] = null;
      let herdrError: string | null = null;
      try {
        const names = await runningSessions();
        if (names.length === 0) {
          herdr = { version: "-", status: "没有在跑的 session" };
        } else {
          // status server --json 的输出没有 result 外壳。版本取第一个在跑的 session。
          const r = await exec(["--session", names[0]!, "status", "server", "--json"], READ_TIMEOUT_MS);
          const s = statusSchema.parse(JSON.parse(r.stdout));
          herdr = { version: s.version ?? "-", status: `${names.length} 个 session 在跑：${names.join(", ")}` };
        }
      } catch (err) {
        herdrError = (err instanceof Error ? err.message : String(err)).slice(0, 300) || "herdr status failed";
      }
      return {
        herdr, herdrError, pollOk, lastPollAt, truncated: false,
        host: {
          hostname: os.hostname(),
          platform: `${os.platform()} ${os.release()}`,
          cpuCount: os.cpus().length,
          loadAvg: os.loadavg() as [number, number, number],
          totalMemBytes: os.totalmem(),
          freeMemBytes: os.freemem(),
          uptimeSec: os.uptime(),
        },
        processRssBytes: process.memoryUsage().rss,
      };
    },

    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      await chain;
    },
  };
}
