import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { applyEvent, replayRun } from "../domain/apply.ts";
import { agentInputHash } from "../domain/input-hash.ts";
import { createReplayReleaseState } from "../domain/replay-order.ts";
import type { WorkflowRunEvent } from "../domain/events.ts";
import type { ModelSelection, StepOutcomeEnvelope, WorkflowRunSpec } from "../domain/types.ts";
import { RunActor } from "../engine/run-actor.ts";
import { RunDriver } from "../engine/run-driver.ts";
import type { RunMutationContext, RunMutationResult, RunRepository } from "../persistence/run-repository.ts";
import { RunLogWriter, type PendingRunLogEvent } from "../persistence/run-log-store.ts";
import {
  WorkflowWorkerHost,
  type WorkflowWorkerHostDeps,
} from "../sandbox/worker-host.ts";
import { buildWorkerScript, type WorkerPayload } from "../sandbox/worker-script-builder.ts";
import type { WorkerInbound, WorkerOutbound } from "../sandbox/worker-protocol.ts";
import { FakeWorkflowPorts, okEnvelope } from "./helpers/engine-harness.ts";

type CallOutbound = Extract<WorkerOutbound, { type: "call" }>;
type StartedEvent = Extract<WorkflowRunEvent, { type: "step.started" }>;
type MessageListener = (message: unknown) => void;

const RUN_ID = "wf-12345678-1234-4234-8234-123456789abc";
const SESSION_ID = "session-causal";
const SPEC: WorkflowRunSpec = { scriptSource: "return 1;", args: {}, workspace: "/workspace" };
const MODEL: ModelSelection = { provider: "host", modelId: "default" };

type VmWorkerHandle = {
  readonly calls: CallOutbound[];
  readonly done: Promise<unknown>;
  send(message: WorkerInbound): void;
};

function startVmWorker(
  scriptSource: string,
  onCall?: (call: CallOutbound, send: (message: WorkerInbound) => void) => void,
): VmWorkerHandle {
  const calls: CallOutbound[] = [];
  const listeners = new Set<MessageListener>();
  let resolveDone!: (value: unknown) => void;
  let rejectDone!: (error: unknown) => void;
  const done = new Promise<unknown>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  const send = (message: WorkerInbound): void => {
    for (const listener of [...listeners]) listener(message);
  };
  const payload: WorkerPayload = {
    scriptSource,
    args: {},
    ctx: { runId: "wf-vm-causal", createdAt: 1_700_000_000_000, workspace: "/workspace" },
  };
  const port = {
    postMessage(raw: unknown): void {
      if (typeof raw !== "object" || raw === null || !("type" in raw)) return;
      const frame = raw as Record<string, unknown>;
      if (frame.type === "call") {
        const call = frame as unknown as CallOutbound;
        calls.push(call);
        onCall?.(call, send);
        return;
      }
      if (frame.type === "return") resolveDone(frame.value);
      else if (frame.type === "error") rejectDone(new Error(String(frame.message)));
    },
    on(event: string, listener: MessageListener): void {
      if (event === "message") listeners.add(listener);
    },
    removeAllListeners(): void {
      listeners.clear();
    },
    unref(): void {},
  };
  const requireModule = (id: string): unknown => {
    if (id === "node:worker_threads") return { parentPort: port, workerData: { args: {}, ctx: payload.ctx } };
    if (id === "node:fs" || id === "node:os") return {};
    if (id === "node:path") return { posix: {}, win32: {} };
    throw new Error(`unexpected worker require: ${id}`);
  };

  runInNewContext(buildWorkerScript(payload), {
    require: requireModule,
    AbortController,
    console: { log() {}, info() {}, warn() {}, error() {} },
  });
  return { calls, done, send };
}

function okCallResult(callId: number): WorkerInbound {
  return {
    type: "call-result",
    callId,
    envelope: { ok: true, value: `result-${callId}`, rawText: `result-${callId}` },
  };
}

describe("worker 出站帧（生成源码 + 真 worker 源，内存沙箱）", () => {
  it("causal 写侧退役：call 帧不再携带 causedByCallIds，派发链路照常完成", async () => {
    const worker = startVmWorker(
      [
        'const a = await agent({ prompt: "root", name: "root-step" });',
        "await Promise.resolve();",
        'const b = await effect("combine", { previous: a.value });',
        'await effect("combine", { previous: b.value });',
        'return "finished";',
      ].join("\n"),
      (call, send) => {
        queueMicrotask(() => send(okCallResult(call.callId)));
      },
    );

    await expect(worker.done).resolves.toBe("finished");
    expect(worker.calls.map((call) => call.callId)).toEqual([1, 2, 3]);
    for (const call of worker.calls) {
      expect(Object.hasOwn(call, "causedByCallIds")).toBe(false);
    }
  });
});

class MemoryRunLogWriter extends RunLogWriter {
  private nextSequence: number;

  constructor(nextSeq: number) {
    super("/virtual/run.jsonl", nextSeq);
    this.nextSequence = nextSeq;
  }

  override append(pending: PendingRunLogEvent): WorkflowRunEvent {
    const seq = this.nextSequence++;
    return { ...pending, seq, ts: 1_700_000_000_000 + seq } as WorkflowRunEvent;
  }
}

class MemoryRunRepository {
  async mutateActor(
    actor: RunActor,
    fn: (ctx: RunMutationContext) => Promise<void> | void,
  ): Promise<RunMutationResult | undefined> {
    if (actor.closed) return undefined;
    const pending: PendingRunLogEvent[] = [];
    let preview = actor.run;
    let committed: RunMutationResult | undefined;
    const ctx: RunMutationContext = {
      mainSessionId: actor.mainSessionId,
      runId: actor.runId,
      runLogPath: actor.runLogPath,
      artifactsDir: actor.artifactsDir,
      viaActor: true,
      get run() {
        return preview;
      },
      get events() {
        return actor.events;
      },
      currentRun: () => preview,
      stage: (event) => {
        const predicted = { ...event, seq: preview.seq + 1, ts: 1_700_000_000_000 + preview.seq + 1 } as WorkflowRunEvent;
        const next = applyEvent(preview, predicted);
        pending.push(event);
        preview = next;
        return next;
      },
      commit: () => {
        if (committed !== undefined) return committed;
        for (const item of pending) {
          const event = actor.writer.append(item);
          actor.run = applyEvent(actor.run, event);
          actor.events.push(event);
          preview = actor.run;
        }
        committed = { run: actor.run, events: [...actor.events] };
        return committed;
      },
    };
    await fn(ctx);
    return committed ?? { run: actor.run, events: [...actor.events] };
  }

  unregisterActor(): void {}
}

class RecordingWorkerHost extends WorkflowWorkerHost {
  private readonly hostDeps: WorkflowWorkerHostDeps;
  private readonly completed = new Map<number, StepOutcomeEnvelope>();
  private readonly waiters = new Map<number, Array<() => void>>();

  constructor(deps: WorkflowWorkerHostDeps) {
    super(deps);
    this.hostDeps = deps;
  }

  override start(): void {}

  override abort(_reason: string): void {}

  override dispose(): Promise<void> {
    return Promise.resolve();
  }

  override postCallResult(callId: number, envelope: StepOutcomeEnvelope): void {
    this.completed.set(callId, envelope);
    const waiters = this.waiters.get(callId) ?? [];
    this.waiters.delete(callId);
    for (const resolve of waiters) resolve();
  }

  nextResult(callId: number): Promise<void> {
    if (this.completed.has(callId)) return Promise.resolve();
    return new Promise((resolve) => {
      const current = this.waiters.get(callId) ?? [];
      current.push(resolve);
      this.waiters.set(callId, current);
    });
  }

  emit(frame: WorkerOutbound): void {
    this.hostDeps.onMessage(frame);
  }
}

function createRunActor(events: WorkflowRunEvent[]): RunActor {
  return new RunActor({
    run: replayRun(events),
    events: [...events],
    writer: new MemoryRunLogWriter(events.length + 1),
    runLogPath: "/virtual/run.jsonl",
    artifactsDir: "/virtual/artifacts",
  });
}

function startRunDriver(actor: RunActor) {
  const ports = new FakeWorkflowPorts("/workspace");
  const hosts: RecordingWorkerHost[] = [];
  const driver = new RunDriver({
    repo: new MemoryRunRepository() as unknown as RunRepository,
    ports,
    actor,
    createWorker: (deps) => {
      const host = new RecordingWorkerHost(deps);
      hosts.push(host);
      return host;
    },
  });
  driver.startWorker({
    scriptSource: SPEC.scriptSource,
    args: {},
    ctx: { runId: actor.runId, createdAt: 1, workspace: SPEC.workspace },
  });
  return { driver, actor, ports, host: hosts[0] as RecordingWorkerHost };
}

function createdEvent(): WorkflowRunEvent {
  return {
    seq: 1,
    ts: 1001,
    type: "run.created",
    runId: RUN_ID,
    mainSessionId: SESSION_ID,
    owner: { pid: 1234, pidStartTimeSec: 1_700_000_000 },
    spec: SPEC,
  };
}

function startEvents(events: readonly WorkflowRunEvent[]): StartedEvent[] {
  return events.filter((event): event is StartedEvent => event.type === "step.started");
}

describe("run-driver step.started（内存 actor / repo / fake worker）", () => {
  it("causal 写侧退役：新 run 的 step.started 不写 causedBy，翻译告警不再出现", async () => {
    const actor = createRunActor([createdEvent()]);
    const { host, ports } = startRunDriver(actor);

    const call1Done = host.nextResult(10);
    host.emit({ type: "call", callId: 10, kind: "agent", opts: { prompt: "seven", name: "same-agent" } });
    await call1Done;

    const call2Done = host.nextResult(20);
    host.emit({ type: "call", callId: 20, kind: "agent", opts: { prompt: "seven", name: "same-agent" } });
    await call2Done;

    const started = startEvents(actor.events);
    expect(started).toHaveLength(2);
    for (const event of started) {
      expect(Object.hasOwn(event, "causedBy")).toBe(false);
    }

    const expectedHash = agentInputHash({ prompt: "seven", name: "same-agent" });
    expect(started[0]?.inputHash).toBe(expectedHash);
    expect(started[1]?.inputHash).toBe(expectedHash);
    // 旧写侧的 callIds 翻译告警不再产生
    expect(ports.logs.some((entry) => entry.message.includes("causedBy"))).toBe(false);
  });

  it("resume：旧 run 无 causedBy 事件流照常重放（旧日志兼容），新 run 步骤不再写 causedBy", async () => {
    const hash0 = agentInputHash({ prompt: "root", name: "first" });
    const hash1 = agentInputHash({ prompt: "next", name: "second" });
    const legacyPending: PendingRunLogEvent[] = [
      {
        type: "step.started",
        stepIndex: 0,
        kind: "agent",
        attempt: 1,
        name: "first",
        inputHash: hash0,
        model: MODEL,
      },
      {
        type: "step.settled",
        stepIndex: 0,
        attempt: 1,
        outcome: "done",
        result: okEnvelope({ root: true }),
      },
      {
        type: "step.started",
        stepIndex: 1,
        kind: "agent",
        attempt: 1,
        name: "second",
        inputHash: hash1,
        model: MODEL,
      },
      { type: "run.interrupted", reason: "user_stop" },
      { type: "run.resumed", owner: { pid: 5678, pidStartTimeSec: 1_700_000_000 } },
    ];
    const legacyEvents: WorkflowRunEvent[] = [
      createdEvent(),
      ...legacyPending.map(
        (pending, index) =>
          ({ ...pending, seq: index + 2, ts: 1002 + index }) as WorkflowRunEvent,
      ),
    ];

    const legacyRun = replayRun(legacyEvents);
    expect(legacyRun.steps.map((step) => step.causedBy)).toEqual([undefined, undefined]);
    expect(Object.hasOwn(legacyRun.steps[0] ?? {}, "causedBy")).toBe(false);

    const actor = createRunActor(legacyEvents);
    actor.replay = {
      steps: legacyRun.steps.map((step) => ({ ...step })),
      envelopes: new Map([[0, okEnvelope({ root: true })]]),
      releaseState: createReplayReleaseState(legacyEvents),
      callIds: new Map(),
    };
    const { host } = startRunDriver(actor);

    const replayDone = host.nextResult(101);
    host.emit({ type: "call", callId: 101, kind: "agent", opts: { prompt: "root", name: "first" } });
    await replayDone;

    const retryDone = host.nextResult(102);
    host.emit({ type: "call", callId: 102, kind: "agent", opts: { prompt: "next", name: "second" } });
    await retryDone;

    const nextDone = host.nextResult(103);
    host.emit({ type: "call", callId: 103, kind: "agent", opts: { prompt: "after", name: "third" } });
    await nextDone;

    const allStarted = startEvents(actor.events);
    const originalStarted = allStarted.slice(0, 2);
    const attemptTwo = allStarted.filter((event) => event.attempt === 2);
    expect(originalStarted.map((event) => event.causedBy)).toEqual([undefined, undefined]);
    expect(attemptTwo).toHaveLength(1);
    expect(attemptTwo[0]?.stepIndex).toBe(1);
    expect(attemptTwo[0]?.inputHash).toBe(hash1);
    expect(Object.hasOwn(attemptTwo[0] ?? {}, "causedBy")).toBe(false);

    const downstream = allStarted.filter((event) => event.stepIndex === 2);
    expect(downstream).toHaveLength(1);
    expect(Object.hasOwn(downstream[0] ?? {}, "causedBy")).toBe(false);
    expect(actor.run.steps.map((step) => step.causedBy)).toEqual([undefined, undefined, undefined]);
  });
});
