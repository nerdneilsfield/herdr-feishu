/**
 * 通用执行器：事件按到达顺序逐个处理，步骤外的一切 I/O 都是效果。
 * 不含任何领域逻辑（docs/plans/2026-11-25-session-executor.md“核心规则”）：
 *
 * - 状态只在步骤里改；步骤只读写内存，持久状态有变化时用 ctx.save() 写盘。
 *   写盘在步骤内顺序完成，失败以 false 告诉步骤（执行器已记日志），由步骤决定
 *   后果——例如“写盘成功才派发出队”，而手发消息的 deliveries 写盘失败照常发送。
 * - 步骤里登记的效果在步骤结束后派发；派发统一包住，同步抛错与 Promise 拒绝
 *   都回投为 effectDone，保证每个效果都有结果事件、它占下的槽都有机会释放。
 * - 步骤抛出的异常被隔离：记日志，继续处理下一个事件；已登记的效果照常派发。
 */

/** 登记一个效果：操作 id 与标签随结果事件回来，按它们结清与判断是否仍采纳。 */
export interface EffectDescriptor<L> {
  opId: string;
  label: L;
  run(): Promise<unknown>;
}

/** 效果的结果事件：I/O 完成（含抛错、超时）后回到执行器。 */
export interface EffectDone<L> {
  type: "effectDone";
  opId: string;
  label: L;
  outcome: { ok: true; value: unknown } | { ok: false; error: unknown };
}

/** 步骤里唯一允许的 I/O 通道。 */
export interface StepContext<L> {
  /** 生成操作 id：进程内唯一、单调递增。登记效果时用它标识。 */
  nextOpId(): string;
  /** 持久状态有变化时写盘。true=成功；false=失败（已记日志，内存状态照常为准）。 */
  save(): Promise<boolean>;
  /** 登记效果：本步骤结束后派发，完成（含抛错、超时）后回投为 effectDone。 */
  effect(effect: EffectDescriptor<L>): void;
}

export interface ExecutorDeps<E, L> {
  /** 处理一个事件（含 effectDone）：改内存状态、必要时 ctx.save()、用 ctx.effect() 登记效果。 */
  step(event: E | EffectDone<L>, ctx: StepContext<L>): void | Promise<void>;
  /** 写盘（原子写），由调用方注入；执行器保证它在步骤内顺序发生。 */
  save(): Promise<void>;
  /** 记日志：步骤异常、写盘失败、写盘失败后步骤的处置、关闭后丢弃的事件。 */
  log(scope: string, err: unknown, detail?: Record<string, unknown>): void;
}

export interface Executor<E, L> {
  /** 投递事件：入队即返回，按到达顺序处理。关闭后丢弃并记日志。 */
  post(event: E): void;
  /**
   * 队列排空、没有步骤在跑、派发的效果都已回投时完成。
   * 测试与有序收尾用；有永不完成的效果时它不会完成。
   */
  idle(): Promise<void>;
  /** 停止接收新事件，等当前步骤（含它的写盘）结束；未处理的事件丢弃并记日志。 */
  close(): Promise<void>;
}

export function createExecutor<E extends { type: string }, L>(deps: ExecutorDeps<E, L>): Executor<E, L> {
  const queue: Array<E | EffectDone<L>> = [];
  const idleWaiters = new Set<() => void>();
  const closeWaiters = new Set<() => void>();
  let running = false;
  let stopped = false;
  let parked: (() => void) | null = null;
  /** 已派发、结果还没回来的效果数：idle 的完成条件之一。 */
  let inFlightEffects = 0;
  let counter = 0;

  const idle = (): boolean => queue.length === 0 && inFlightEffects === 0;

  function notifyIdle(): void {
    for (const w of idleWaiters) w();
    idleWaiters.clear();
  }

  function enqueue(event: E | EffectDone<L>): void {
    if (stopped) {
      deps.log("executor.dropped", new Error("event after close"), { type: event.type });
      return;
    }
    queue.push(event);
    if (!running) void loop();
    else if (parked !== null) {
      const wake = parked;
      parked = null;
      wake();
    }
  }

  async function loop(): Promise<void> {
    running = true;
    try {
      for (;;) {
        const event = queue.shift();
        if (event === undefined) {
          if (stopped) return;
          if (idle()) notifyIdle();
          await new Promise<void>((resolve) => {
            parked = resolve;
          });
          continue;
        }
        await runStep(event);
        if (stopped) return;
      }
    } finally {
      running = false;
      parked = null;
      notifyIdle();
      for (const w of closeWaiters) w();
      closeWaiters.clear();
    }
  }

  async function runStep(event: E | EffectDone<L>): Promise<void> {
    const effects: Array<EffectDescriptor<L>> = [];
    const ctx: StepContext<L> = {
      nextOpId: () => `op-${(counter += 1)}`,
      save: async () => {
        try {
          await deps.save();
          return true;
        } catch (err) {
          deps.log("executor.save.failed", err);
          return false;
        }
      },
      effect: (e) => effects.push(e),
    };
    try {
      await deps.step(event, ctx);
    } catch (err) {
      // 异常隔离：记日志，继续下一个事件。已登记的效果照常派发——
      // 它们占下的槽只能靠结果事件释放，丢了效果就永远占着。
      deps.log("executor.step.failed", err, { type: event.type });
    }
    for (const e of effects) dispatch(e);
  }

  function dispatch(e: EffectDescriptor<L>): void {
    inFlightEffects += 1;
    void (async () => {
      let outcome: EffectDone<L>["outcome"];
      try {
        outcome = { ok: true, value: await e.run() };
      } catch (error) {
        outcome = { ok: false, error };
      }
      inFlightEffects -= 1;
      enqueue({ type: "effectDone", opId: e.opId, label: e.label, outcome });
    })();
  }

  return {
    post(event: E): void {
      enqueue(event);
    },

    idle(): Promise<void> {
      if (!running && idle()) return Promise.resolve();
      return new Promise<void>((resolve) => {
        idleWaiters.add(resolve);
      });
    },

    async close(): Promise<void> {
      stopped = true;
      if (queue.length > 0) deps.log("executor.close.dropped", new Error("pending events dropped"), { count: queue.length });
      queue.length = 0;
      if (parked !== null) {
        const wake = parked;
        parked = null;
        wake();
      }
      if (!running) return;
      await new Promise<void>((resolve) => {
        closeWaiters.add(resolve);
      });
    },
  };
}
