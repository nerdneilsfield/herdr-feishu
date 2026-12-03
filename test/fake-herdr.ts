import type {
  HerdrPort,
  SendResult,
  StatusChange,
  StatusSnapshot,
  TerminalKey,
  TerminalRef,
  TerminalSummary,
  TickEvent,
  Target,
  WorkspaceSummary,
} from "../server/contracts.js";

export const WORKTREE = "r1::/tmp/proj";
export const PANE = "tab-1:leaf-1";
export const HANDLE = "term_1";
export const REF: TerminalRef = { worktreeId: WORKTREE, paneKey: PANE, handle: HANDLE };
export const TARGET: Target = { kind: "terminal", worktreeId: WORKTREE, paneKey: PANE, handle: HANDLE };
/** 快照里 stateStartedAt 的基准：一个比测试里的“现在”早的 epoch 毫秒。
 *  要比本进程的 sentAt（发送那一刻的墙钟）早，否则“这次发送已经被观察到”的判断会被 T0 顶翻。 */
export const T0 = Date.now() - 600_000;

export function terminal(over: Partial<TerminalSummary> & { paneKey: string }): TerminalSummary {
  return {
    handle: HANDLE,
    title: `title-${over.paneKey}`,
    agent: "claude",
    state: "done",
    stateStartedAt: T0,
    lastAssistantMessage: null,
    tool: null,
    ...over,
  };
}

export function workspace(agents: TerminalSummary[], over: Partial<WorkspaceSummary> = {}): WorkspaceSummary {
  return { id: WORKTREE, name: "master", projectName: "proj", repoId: "r1", directory: "/tmp/proj", status: "idle", terminalCount: agents.length, agents, ...over };
}

export const HOST = {
  hostname: "test-host", platform: "linux", cpuCount: 4, loadAvg: [0, 0, 0] as [number, number, number],
  totalMemBytes: 1_000_000, freeMemBytes: 500_000, uptimeSec: 100,
};

/** 适配层判定“同一行”的规则：state、stateStartedAt、lastAssistantMessage 都相同。 */
function sameTurn(a: TerminalSummary, b: TerminalSummary): boolean {
  return a.state === b.state && a.stateStartedAt === b.stateStartedAt && a.lastAssistantMessage === b.lastAssistantMessage;
}

/**
 * 测试用的 herdr 端口：不跑 CLI，只记录调用。
 * 投递顺序照搬适配层：每个周期先跑轮询回调，再发这一周期的变化。
 */
export class FakeHerdr implements HerdrPort {
  ready = true;
  workspaces: WorkspaceSummary[] = [];
  /** terminal list 的结果，按 worktreeId；没设过的 workspace 用快照里的 agent 行。 */
  terminals = new Map<string, TerminalSummary[]>();
  truncatedFlag = false;
  status: StatusSnapshot | null = null;
  statusBehavior: (() => Promise<StatusSnapshot>) | null = null;

  sends: Array<{ ref: TerminalRef; text: string; as: "agent" | "shell" }> = [];
  keys: Array<{ ref: TerminalRef; key: TerminalKey }> = [];
  /** send / sendKey 的结果，按先后取用；用完都是 ok。 */
  sendResults: SendResult[] = [];
  keyResults: SendResult[] = [];
  screen: string[] = [];
  /** 设置后 readScreen 先等它：用来把一次读画面按在“在途”。 */
  screenGate: Promise<void> | null = null;
  screenCalls = 0;
  listCalls: string[] = [];
  freshCalls: TerminalRef[] = [];
  /** getTerminalFresh 的脚本，按先后取用；"throw" 表示 CLI 报错。用完按快照查。 */
  freshScript: Array<TerminalSummary | null | "throw"> = [];
  /** 设置后 getTerminalFresh 先等它：用来把一次切换按在“核对中”。 */
  freshGate: Promise<void> | null = null;
  /** 多个核对按住的闸门，按先后取用（先点 B 再点 C 的场景）。 */
  freshGates: Array<Promise<void>> = [];
  /** 设置后 send / listTerminals 先等它。 */
  sendGate: Promise<void> | null = null;
  listGate: Promise<void> | null = null;
  /** 设置后 closeTerminal 先等它：用来把一次关闭按在“等待中”。 */
  closeGate: Promise<void> | null = null;

  // ---- 管理类调用：记录 + 可脚本化的结果（"throw" 表示 CLI 报错）----
  created: string[] = [];
  launched: Array<{ worktreeId: string; agent: string }> = [];
  closed: string[] = [];
  createdWorkspaces: Array<{ worktreeId: string; name: string }> = [];
  installedAgents: Array<{ id: string; name: string }> = [{ id: "claude", name: "Claude" }, { id: "codex", name: "Codex" }];
  createResults: Array<TerminalRef | "throw"> = [];
  launchResults: Array<TerminalRef | "throw"> = [];
  closeResults: Array<{ ok: true } | { ok: false; reason: "not_found" | "unknown" | "not_connected" | "failed"; detail: string }> = [];
  createWorkspaceResults: Array<{ ok: true; worktreeId: string } | { ok: false; detail: string } | "throw"> = [];
  /** launchAgent 之后 agent 行有没有马上进快照。真实的 herdr 要等 agent 自己报到，所以默认没有。 */
  launchRowReported = false;

  private tickHandlers = new Set<(tick: TickEvent) => void>();
  private tickSeq = 0;

  row(paneKey: string): TerminalSummary | null {
    for (const w of this.workspaces) {
      const found = w.agents.find((a) => a.paneKey === paneKey);
      if (found) return found;
    }
    return null;
  }

  /** 换掉快照里的一行，并像适配层那样在有变化时投递一次周期。 */
  setRow(next: TerminalSummary | null): void {
    const previous = next ? this.row(next.paneKey) : this.row(PANE);
    const paneKey = next?.paneKey ?? PANE;
    const w = this.workspaces[0];
    if (!w) throw new Error("no workspace in the fake snapshot");
    w.agents = w.agents.filter((a) => a.paneKey !== paneKey);
    if (next) w.agents.push(next);
    if (previous === null && next === null) return;
    if (previous && next && sameTurn(previous, next)) return;
    this.emit({ key: paneKey, previous, next, worktreeId: w.id });
  }

  /** 一个轮询周期，带这一周期的变化（可以没有）；失败的周期用 emitFailed。 */
  emit(...changes: StatusChange[]): void {
    const tick: TickEvent = { seq: ++this.tickSeq, ok: true, changes };
    for (const handler of this.tickHandlers) handler(tick);
  }

  /** 一个失败的轮询周期：只有 seq。 */
  emitFailed(): void {
    const tick: TickEvent = { seq: ++this.tickSeq, ok: false };
    for (const handler of this.tickHandlers) handler(tick);
  }

  async start(): Promise<void> {
    // 真实适配层在 start() 里跑第一次轮询，结果通过 onTick 投递（即使没有变化）。
    // 替身照样投一次：覆盖“第一个 tick 早于 startup 进入执行器”的装配顺序。
    this.emit();
  }
  isReady(): boolean {
    return this.ready;
  }
  listWorkspaces(): WorkspaceSummary[] {
    return this.workspaces;
  }
  truncated(): boolean {
    return this.truncatedFlag;
  }
  async listTerminals(worktreeId: string): Promise<TerminalSummary[]> {
    this.listCalls.push(worktreeId);
    if (this.listGate) await this.listGate;
    return this.terminals.get(worktreeId) ?? this.workspaces.find((w) => w.id === worktreeId)?.agents ?? [];
  }
  async getTerminalFresh(ref: TerminalRef): Promise<TerminalSummary | null> {
    this.freshCalls.push({ ...ref });
    const gate = this.freshGates.length > 0 ? this.freshGates.shift()! : this.freshGate;
    if (gate) await gate;
    this.emit();
    const scripted = this.freshScript.shift();
    if (scripted === "throw") throw new Error("cli failed");
    if (scripted !== undefined) return scripted;
    return this.row(ref.paneKey) ?? (this.terminals.get(ref.worktreeId) ?? []).find((t) => t.paneKey === ref.paneKey) ?? null;
  }
  async send(ref: TerminalRef, text: string, as: "agent" | "shell"): Promise<SendResult> {
    this.sends.push({ ref: { ...ref }, text, as });
    if (this.sendGate) await this.sendGate;
    const result = this.sendResults.shift() ?? { ok: true };
    // 真实适配层的 send 在返回前会立即轮询一次；替身也推一个周期。
    this.emit();
    return result;
  }
  async sendKey(ref: TerminalRef, key: TerminalKey): Promise<SendResult> {
    this.keys.push({ ref: { ...ref }, key });
    const result = this.keyResults.shift() ?? { ok: true };
    this.emit();
    return result;
  }
  async readScreen(_handle: string, maxLines: number): Promise<string[]> {
    this.screenCalls++;
    if (this.screenGate) await this.screenGate;
    return this.screen.slice(-maxLines);
  }

  onTick(handler: (tick: TickEvent) => void): () => void {
    this.tickHandlers.add(handler);
    return () => { this.tickHandlers.delete(handler); };
  }
  /** 新终端默认出现在 terminal list 里（适配层的修改类调用返回前会立即轮询）。 */
  private listNew(ref: TerminalRef, title: string): void {
    const existing = this.terminals.get(ref.worktreeId) ?? this.workspaces.find((w) => w.id === ref.worktreeId)?.agents ?? [];
    this.terminals.set(ref.worktreeId, [...existing, terminal({ paneKey: ref.paneKey, handle: ref.handle, title, agent: null, state: null, stateStartedAt: null })]);
  }

  async listInstalledAgents(): Promise<Array<{ id: string; name: string }>> {
    return this.installedAgents;
  }
  async createTerminal(worktreeId: string): Promise<TerminalRef> {
    this.created.push(worktreeId);
    const scripted = this.createResults.shift();
    if (scripted === "throw") throw new Error("terminal create failed");
    const ref = scripted ?? { worktreeId, paneKey: "tab-new:leaf-new", handle: "term_new" };
    this.listNew(ref, "zsh");
    return ref;
  }
  async launchAgent(worktreeId: string, agent: string): Promise<TerminalRef> {
    this.launched.push({ worktreeId, agent });
    const scripted = this.launchResults.shift();
    if (scripted === "throw") throw new Error("agent launch failed");
    const ref = scripted ?? { worktreeId, paneKey: "tab-launch:leaf-launch", handle: "term_launch" };
    // 在 terminal list 里它已经有了；agent 行要等它报到。
    this.listNew(ref, `title-${agent}`);
    if (this.launchRowReported) this.setRow(terminal({ paneKey: ref.paneKey, handle: ref.handle, agent, title: `title-${agent}` }));
    return ref;
  }
  async closeTerminal(handle: string): Promise<{ ok: true } | { ok: false; reason: "not_found" | "unknown" | "not_connected" | "failed"; detail: string }> {
    this.closed.push(handle);
    if (this.closeGate) await this.closeGate;
    const result = this.closeResults.shift() ?? { ok: true };
    if (!result.ok) return result;
    // 关掉之后适配层会立即轮询：agent 行消失，terminal list 里也没有了。
    for (const [id, list] of this.terminals) this.terminals.set(id, list.filter((t) => t.handle !== handle));
    for (const w of this.workspaces) {
      const gone = w.agents.find((a) => a.handle === handle);
      if (gone) this.emit({ key: gone.paneKey, previous: gone, next: null, worktreeId: w.id });
    }
    return result;
  }
  async createWorkspace(worktreeId: string, name: string): Promise<{ ok: true; worktreeId: string } | { ok: false; detail: string }> {
    this.createdWorkspaces.push({ worktreeId, name });
    const scripted = this.createWorkspaceResults.shift();
    if (scripted === "throw") throw new Error("worktree create crashed");
    return scripted ?? { ok: true, worktreeId: `${worktreeId}::/tmp/${name}` };
  }
  async readStatus(): Promise<StatusSnapshot> {
    if (this.statusBehavior) return this.statusBehavior();
    return this.status ?? {
      herdr: { version: "0.5.0", status: "running" }, herdrError: null, pollOk: this.ready, lastPollAt: 0,
      truncated: this.truncatedFlag, host: HOST, processRssBytes: 1024,
    };
  }
  async close(): Promise<void> {}
}
