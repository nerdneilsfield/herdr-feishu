import { describe, expect, it, vi } from "vitest";
import { createExecutor, type EffectDone } from "../server/executor.js";

/** 测试用的极小领域：两个事件类型 + 字符串标签。 */
interface E {
  type: "a" | "b";
  value?: number;
}
interface L {
  tag: string;
}

describe("executor", () => {
  it("按到达顺序一次处理一个事件", async () => {
    const seen: number[] = [];
    const exec = createExecutor<E, L>({
      save: async () => {},
      log: () => {},
      step: (e) => {
        if (e.type === "a") seen.push(e.value!);
      },
    });
    exec.post({ type: "a", value: 1 });
    exec.post({ type: "a", value: 2 });
    exec.post({ type: "a", value: 3 });
    await exec.idle();
    expect(seen).toEqual([1, 2, 3]);
    await exec.close();
  });

  it("步骤抛错被隔离：记日志、继续下一个事件；已登记的效果照常派发", async () => {
    const log = vi.fn();
    const done: string[] = [];
    const exec = createExecutor<E, L>({
      save: async () => {},
      log,
      step: (e, ctx) => {
        if (e.type === "effectDone") {
          done.push(e.label.tag);
          return;
        }
        if (e.value === 2) {
          ctx.effect({ opId: ctx.nextOpId(), label: { tag: "from-throwing-step" }, run: async () => "x" });
          throw new Error("boom");
        }
        done.push(`event-${e.value}`);
      },
    });
    exec.post({ type: "a", value: 1 });
    exec.post({ type: "a", value: 2 });
    exec.post({ type: "a", value: 3 });
    await exec.idle();
    expect(log).toHaveBeenCalledWith("executor.step.failed", expect.any(Error), { type: "a" });
    expect(done).toContain("event-3");
    expect(done).toContain("from-throwing-step");
    await exec.close();
  });

  it("效果在步骤结束后才派发：步骤运行期间 I/O 不会开始", async () => {
    let started = false;
    const exec = createExecutor<E, L>({
      save: async () => {},
      log: () => {},
      step: (e, ctx) => {
        if (e.type !== "a") return;
        ctx.effect({ opId: ctx.nextOpId(), label: { tag: "io" }, run: async () => { started = true; return "x"; } });
        expect(started).toBe(false);
      },
    });
    exec.post({ type: "a" });
    await exec.idle();
    expect(started).toBe(true);
    await exec.close();
  });

  it("效果必回投：resolve、Promise 拒绝、同步抛错都变成 effectDone", async () => {
    const outcomes: Array<{ tag: string; outcome: EffectDone<L>["outcome"] }> = [];
    const exec = createExecutor<E, L>({
      save: async () => {},
      log: () => {},
      step: (e, ctx) => {
        if (e.type === "effectDone") {
          outcomes.push({ tag: e.label.tag, outcome: e.outcome });
          return;
        }
        if (e.type !== "a") return;
        ctx.effect({ opId: ctx.nextOpId(), label: { tag: "ok" }, run: async () => 42 });
        ctx.effect({ opId: ctx.nextOpId(), label: { tag: "reject" }, run: async () => { throw new Error("nope"); } });
        ctx.effect({
          opId: ctx.nextOpId(),
          label: { tag: "sync-throw" },
          run: (() => {
            throw new Error("sync");
          }) as unknown as () => Promise<unknown>,
        });
      },
    });
    exec.post({ type: "a" });
    await exec.idle();
    // 各自回投；并发效果的完成顺序不作承诺，按标签对齐断言。
    expect(outcomes.map((o) => o.tag).sort()).toEqual(["ok", "reject", "sync-throw"]);
    expect(outcomes.find((o) => o.tag === "ok")!.outcome).toEqual({ ok: true, value: 42 });
    expect(outcomes.find((o) => o.tag === "reject")!.outcome).toMatchObject({ ok: false });
    expect((outcomes.find((o) => o.tag === "reject")!.outcome as { error: Error }).error.message).toBe("nope");
    expect((outcomes.find((o) => o.tag === "sync-throw")!.outcome as { error: Error }).error.message).toBe("sync");
    await exec.close();
  });

  it("写盘只在步骤声明持久状态有变化时进行", async () => {
    const save = vi.fn(async () => {});
    const exec = createExecutor<E, L>({
      save,
      log: () => {},
      step: async (e, ctx) => {
        if (e.type !== "a") return;
        if (e.value === 1) await ctx.save(); // 有变化
        // value === 2：无变化，不写盘
      },
    });
    exec.post({ type: "a", value: 1 });
    exec.post({ type: "a", value: 2 });
    await exec.idle();
    expect(save).toHaveBeenCalledTimes(1);
    await exec.close();
  });

  it("写盘失败以 false 告诉步骤：步骤据此不派发被写盘把守的效果（出队的式样）", async () => {
    let failNext = true;
    const dispatched: string[] = [];
    const log = vi.fn();
    const exec = createExecutor<E, L>({
      save: async () => {
        if (failNext) {
          failNext = false;
          throw new Error("disk full");
        }
      },
      log,
      step: async (e, ctx) => {
        if (e.type === "effectDone") {
          dispatched.push(e.label.tag);
          return;
        }
        if (e.type !== "a") return;
        if (e.value === 1) {
          if (await ctx.save()) {
            ctx.effect({ opId: ctx.nextOpId(), label: { tag: "send" }, run: async () => "sent" });
          }
        }
      },
    });
    exec.post({ type: "a", value: 1 });
    await exec.idle();
    // 写盘失败：没有派发、记了日志，执行器继续运行（下一个事件照常处理）。
    expect(dispatched).toEqual([]);
    expect(log).toHaveBeenCalledWith("executor.save.failed", expect.any(Error));
    exec.post({ type: "a", value: 1 });
    await exec.idle();
    expect(dispatched).toEqual(["send"]);
    await exec.close();
  });

  it("操作 id 进程内唯一、单调递增", async () => {
    const ids: string[] = [];
    const exec = createExecutor<E, L>({
      save: async () => {},
      log: () => {},
      step: (e, ctx) => {
        if (e.type !== "a") return;
        ids.push(ctx.nextOpId());
        ids.push(ctx.nextOpId());
      },
    });
    exec.post({ type: "a" });
    exec.post({ type: "a" });
    await exec.idle();
    expect(ids).toEqual(["op-1", "op-2", "op-3", "op-4"]);
    await exec.close();
  });

  it("idle 等到派发的效果都已回投", async () => {
    let seen = false;
    const exec = createExecutor<E, L>({
      save: async () => {},
      log: () => {},
      step: (e, ctx) => {
        if (e.type === "effectDone") {
          seen = true;
          return;
        }
        if (e.type !== "a") return;
        ctx.effect({ opId: ctx.nextOpId(), label: { tag: "slow" }, run: () => new Promise((resolve) => setTimeout(resolve, 5)) });
      },
    });
    exec.post({ type: "a" });
    await exec.idle();
    expect(seen).toBe(true);
    await exec.close();
  });

  it("close：等当前步骤（含写盘）结束；积压与之后的事件丢弃并记日志", async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const saved: number[] = [];
    const log = vi.fn();
    const exec = createExecutor<E, L>({
      save: async () => {
        saved.push(1);
      },
      log,
      step: async (e, ctx) => {
        if (e.type === "a" && e.value === 1) {
          await gate;
          await ctx.save();
        }
      },
    });
    exec.post({ type: "a", value: 1 }); // 慢步骤（含写盘）在跑
    exec.post({ type: "a", value: 9 }); // 积压：close 时丢弃
    const closing = exec.close();
    release!();
    await closing;
    // close 等到了在途写盘完成，而不是立刻返回。
    expect(saved).toEqual([1]);
    exec.post({ type: "a", value: 2 });
    await exec.idle();
    expect(log).toHaveBeenCalledWith("executor.close.dropped", expect.any(Error), { count: 1 });
    expect(log).toHaveBeenCalledWith("executor.dropped", expect.any(Error), { type: "a" });
  });

  it("两类事件交错修改同一份状态：写盘串行、最后一份落盘包含两者的改动", async () => {
    // 验收行「/shell 与会话操作交错」的执行器层面保证：不会丢 shellJobs 也不丢队列。
    const db = { queue: 0, shellJobs: 0 };
    let disk = { queue: 0, shellJobs: 0 };
    const exec = createExecutor<E, L>({
      save: async () => {
        disk = { ...db };
      },
      log: () => {},
      step: async (e, ctx) => {
        if (e.type === "a") db.queue += 1;
        else db.shellJobs += 1;
        await ctx.save();
      },
    });
    for (let i = 0; i < 5; i++) {
      exec.post({ type: "a" });
      exec.post({ type: "b" });
    }
    await exec.idle();
    expect(db).toEqual({ queue: 5, shellJobs: 5 });
    expect(disk).toEqual({ queue: 5, shellJobs: 5 });
    await exec.close();
  });
});
