// settlement-order-and-interrupt.test.ts
//
// 纯 mock 单测（零 fs / 零真实 worker / 零定时器）：
// 1. 终局路径「先投递后注销 pending」顺序契约（finalizeTerminal 与 engine.discard 两分支）；
// 2. closeAndCleanupActor 在 disposeWorker 抛错时仍清跟踪表、摘在册 actor 并原样抛错；
// 3. interruptRunningRuns 单 actor mutateActor/清理失败不阻断其余 actor（shutdown 不漏中断）。

import { describe, expect, it, vi } from "vitest";

import { replayRun } from "../domain/apply.ts";
import type { WorkflowRunEvent } from "../domain/events.ts";
import { WorkflowEngine } from "../engine/engine.ts";
import { RunActor } from "../engine/run-actor.ts";
import type { RunMutationContext, RunMutationResult, RunRepository } from "../persistence/run-repository.ts";
import { RunRepository as RealRunRepository } from "../persistence/run-repository.ts";
import type { RunLogWriter, PendingRunLogEvent } from "../persistence/run-log-store.ts";
import type { WorkflowWorkerHost } from "../sandbox/worker-host.ts";
import { closeAndCleanupActor, finalizeTerminal } from "../engine/run-settlement.ts";
import { FakeWorkflowPorts, workflowScript } from "./helpers/engine-harness.ts";

const SESSION = "sess-settlement";
const RUN_ID = "wf-0b6c0a9e-0f0e-4f4f-9a9a-0123456789ab";
const RUN_ID_2 = "wf-1b6c0a9e-0f0e-4f4f-9a9a-0123456789ac";

const SCRIPT = workflowScript("order-test", "export default 1;");

function createdEvent(runId: string): WorkflowRunEvent {
  return {
    seq: 1,
    ts: 1000,
    type: "run.created",
    runId,
    mainSessionId: SESSION,
    owner: { pid: 4242, pidStartTimeSec: 100 },
    spec: { scriptSource: SCRIPT, args: {}, workspace: "/ws" },
  };
}

function inMemoryWriter(nextSeq: number): RunLogWriter {
  const cursor = { seq: nextSeq };
  return {
    append(pending: PendingRunLogEvent): WorkflowRunEvent {
      const seq = cursor.seq;
      cursor.seq += 1;
      return { ...pending, seq, ts: 1000 + seq } as WorkflowRunEvent;
    },
  } as unknown as RunLogWriter;
}

function makeRunningActor(runId: string, repo: RunRepository): RunActor {
  const run = replayRun([createdEvent(runId)]);
  const actor = new RunActor({
    run,
    events: [createdEvent(runId)],
    writer: inMemoryWriter(2),
    runLogPath: `/virtual/${runId}.jsonl`,
    artifactsDir: "/virtual/artifacts",
  });
  repo.registerActor(actor);
  return actor;
}

function fakeMutationCtx(actor: RunActor, viaActor: boolean): RunMutationContext {
  return {
    mainSessionId: SESSION,
    runId: actor.runId,
    runLogPath: actor.runLogPath,
    artifactsDir: actor.artifactsDir,
    viaActor,
    run: actor.run,
    events: actor.events,
    currentRun: () => actor.run,
    stage: vi.fn(),
    commit: () => ({ run: actor.run, events: [...actor.events] }),
  };
}

describe("终局投递与 pending 注销顺序契约", () => {
  it("finalizeTerminal：先 closeAndCleanupActor（内部不注销）→ deliverSettlement → unregisterPending", async () => {
    const repo = new RealRunRepository({ ports: new FakeWorkflowPorts("/ws") });
    const ports = new FakeWorkflowPorts("/ws");
    const actor = makeRunningActor(RUN_ID, repo);
    const order: string[] = [];

    vi.spyOn(repo, "unregisterActor").mockImplementation(() => {
      order.push("unregisterActor");
    });
    vi.spyOn(ports, "deliverSettlement").mockImplementation(() => {
      order.push("deliverSettlement");
      return true;
    });
    vi.spyOn(ports, "unregisterPending").mockImplementation(() => {
      order.push("unregisterPending");
    });
    const clearSpy = vi.spyOn(actor, "clearTrackedCalls");

    const terminalRun = { ...actor.run, status: "completed" as const };
    await finalizeTerminal(repo, ports, actor, terminalRun, "completed");

    expect(order).toEqual(["unregisterActor", "deliverSettlement", "unregisterPending"]);
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(actor.closed).toBe(true);
  });

  it("finalizeTerminal：deliverSettlement 抛错/返回 false 不阻断 unregisterPending", async () => {
    const repo = new RealRunRepository({ ports: new FakeWorkflowPorts("/ws") });
    const ports = new FakeWorkflowPorts("/ws");
    const actor = makeRunningActor(RUN_ID, repo);
    vi.spyOn(ports, "deliverSettlement").mockImplementation(() => {
      throw new Error("delivery port boom");
    });
    const unregisterSpy = vi.spyOn(ports, "unregisterPending");

    await expect(
      finalizeTerminal(repo, ports, actor, { ...actor.run, status: "failed" }, "failed"),
    ).resolves.toBeUndefined();
    expect(unregisterSpy).toHaveBeenCalledWith(RUN_ID, "failed");
  });

  it("engine.discard（有 actor / 无 actor）都先 deliverSettlement 再 unregisterPending", async () => {
    for (const withActor of [true, false]) {
      const ports = new FakeWorkflowPorts("/ws");
      const engine = new WorkflowEngine({ ports });
      const baseRepo = new RealRunRepository({ ports });
      const actor = withActor ? makeRunningActor(RUN_ID, baseRepo) : undefined;
      const order: string[] = [];

      const cancelledEvents: WorkflowRunEvent[] = [
        createdEvent(RUN_ID),
        { seq: 2, ts: 2000, type: "run.interrupted", reason: "user_stop" },
        { seq: 3, ts: 3000, type: "run.settled", outcome: "cancelled" },
      ];
      const cancelledRun = replayRun(cancelledEvents);
      const beforeRun = replayRun(cancelledEvents.slice(0, 2));

      const fakeRepo = {
        getActor: () => actor,
        unregisterActor: () => {
          order.push("unregisterActor");
        },
        mutateRun: async (
          _input: unknown,
          fn: (ctx: RunMutationContext) => Promise<void> | void,
        ): Promise<RunMutationResult> => {
          const ctxActor = actor ?? makeRunningActor(RUN_ID, baseRepo);
          const ctx = { ...fakeMutationCtx(ctxActor, withActor), currentRun: () => beforeRun };
          if (ctxActor !== actor) repoCleanupQuietly(baseRepo, ctxActor);
          await fn(ctx);
          return { run: cancelledRun, events: cancelledEvents };
        },
      };
      if (withActor) {
        vi.spyOn(ports, "deliverSettlement").mockImplementation(() => {
          order.push("deliverSettlement");
          return true;
        });
        vi.spyOn(ports, "unregisterPending").mockImplementation(() => {
          order.push("unregisterPending");
        });
      } else {
        ports.deliverSettlement = () => {
          order.push("deliverSettlement");
          return true;
        };
        ports.unregisterPending = () => {
          order.push("unregisterPending");
        };
      }

      (engine as unknown as { repo: unknown }).repo = fakeRepo;
      const view = await engine.discard(SESSION, RUN_ID);
      expect(view.status).toBe("cancelled");
      expect(order.indexOf("deliverSettlement")).toBeGreaterThanOrEqual(0);
      expect(order.lastIndexOf("deliverSettlement")).toBeLessThan(order.indexOf("unregisterPending"));
      expect(order.filter((x) => x === "unregisterPending")).toHaveLength(1);
      if (withActor) expect(order.indexOf("unregisterActor")).toBeLessThan(order.indexOf("deliverSettlement"));
    }
  });
});

function repoCleanupQuietly(repo: RunRepository, actor: RunActor): void {
  repo.unregisterActor(actor);
}

describe("closeAndCleanupActor try/finally", () => {
  it("disposeWorker() 抛错：仍 clearTrackedCalls + unregisterActor，随后把原错误继续抛出且不注销 pending", async () => {
    const ports = new FakeWorkflowPorts("/ws");
    const repo = new RealRunRepository({ ports });
    const actor = makeRunningActor(RUN_ID, repo);
    actor.attachWorker({
      abort: vi.fn(),
      dispose: vi.fn(async () => {
        throw new Error("worker dispose boom");
      }),
    } as unknown as WorkflowWorkerHost);
    actor.trackCall({ callId: 7, stepIndex: 0, attempt: 1, kind: "agent", name: "n", inputHash: "h" });
    const clearSpy = vi.spyOn(actor, "clearTrackedCalls");
    const unregisterActorSpy = vi.spyOn(repo, "unregisterActor");
    const unregisterPendingSpy = vi.spyOn(ports, "unregisterPending");

    await expect(closeAndCleanupActor(repo, actor)).rejects.toThrow("worker dispose boom");
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(unregisterActorSpy).toHaveBeenCalledWith(actor);
    expect(actor.getTrackedCall(7)).toBeUndefined();
    expect(unregisterPendingSpy).not.toHaveBeenCalled();
  });
});

describe("interruptRunningRuns 单 actor 容错", () => {
  it("第 1 个 actor mutateActor reject → 记日志并继续中断第 2 个，返回数组只含成功 runId", async () => {
    const ports = new FakeWorkflowPorts("/ws");
    const engine = new WorkflowEngine({ ports });
    const baseRepo = new RealRunRepository({ ports });
    const actor1 = makeRunningActor(RUN_ID, baseRepo);
    const actor2 = makeRunningActor(RUN_ID_2, baseRepo);
    baseRepo.unregisterActor(actor1);
    baseRepo.unregisterActor(actor2);

    const mutateActor = vi.fn(
      async (actor: RunActor, fn: (ctx: RunMutationContext) => Promise<void> | void) => {
        if (actor === actor1) throw new Error("disk write failed for actor1");
        await fn(fakeMutationCtx(actor2, true));
        return { run: actor2.run, events: [...actor2.events] };
      },
    );
    const fakeRepo = {
      listActors: () => [actor1, actor2],
      mutateActor,
      unregisterActor: vi.fn(),
    };
    (engine as unknown as { repo: unknown }).repo = fakeRepo;

    const result = await engine.interruptRunningRuns(SESSION, "shutdown");

    expect(result).toEqual([RUN_ID_2]);
    expect(mutateActor).toHaveBeenCalledTimes(2);
    expect(actor1.closed).toBe(false);
    expect(actor2.closed).toBe(true);
    expect(ports.logs.some((l) => l.level === "error" && l.message.includes("interrupt running run failed"))).toBe(true);
    expect(ports.unregisterCalls).toEqual([{ id: RUN_ID_2, reason: "interrupted" }]);
  });
});
