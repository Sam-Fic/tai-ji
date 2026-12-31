import { AsyncLocalStorage } from "node:async_hooks";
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

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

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
    if (id === "node:async_hooks") return { AsyncLocalStorage };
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

describe("worker 因果采集（生成源码 + 真 AsyncLocalStorage，内存沙箱）", () => {
  it("顺序 await 链：根调用携带空数组，后续调用读到已结算的前驱 callId", async () => {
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
    expect(worker.calls.map((call) => call.causedByCallIds)).toEqual([[], [1], [2]]);
  });

  it("Promise.all fan-in：并发兄弟不虚报彼此为上游，汇合后只带单值 store 的最后结算者", async () => {
    const firstTwo = deferred<void>();
    const thirdCall = deferred<CallOutbound>();
    let observedCalls = 0;
    const worker = startVmWorker(
      [
        "const results = await Promise.all([agent({ prompt: 'left' }), agent({ prompt: 'right' })]);",
        "await effect('join', { count: results.length });",
        "return results.length;",
      ].join("\n"),
      (call) => {
        observedCalls += 1;
        if (observedCalls === 2) firstTwo.resolve();
        if (observedCalls === 3) thirdCall.resolve(call);
      },
    );

    await firstTwo.promise;
    expect(worker.calls.map((call) => call.causedByCallIds)).toEqual([[], []]);

    // 先结算 callId=2，再结算 callId=1：单值 store 的最后覆盖者应为 1。
    worker.send(okCallResult(2));
    worker.send(okCallResult(1));

    const joinCall = await thirdCall.promise;
    expect(joinCall.causedByCallIds).toEqual([1]);
    worker.send(okCallResult(joinCall.callId));
    await expect(worker.done).resolves.toBe(2);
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

describe("run-driver 因果翻译与落事件（内存 actor / repo / fake worker）", () => {
  it("把 causedByCallIds 翻译成升序去重的上游 stepIndex：根为 []，自指/未知项过滤并告警，未采集帧省略字段", async () => {
    const actor = createRunActor([createdEvent()]);
    const { host, ports } = startRunDriver(actor);

    const call1Done = host.nextResult(10);
    host.emit({
      type: "call",
      callId: 10,
      kind: "agent",
      opts: { prompt: "seven", name: "same-agent" },
      causedByCallIds: [],
    });
    await call1Done;

    const call2Done = host.nextResult(20);
    host.emit({
      type: "call",
      callId: 20,
      kind: "agent",
      opts: { prompt: "seven", name: "same-agent" },
      causedByCallIds: [10, 10],
    });
    await call2Done;

    const call3Done = host.nextResult(30);
    host.emit({
      type: "call",
      callId: 30,
      kind: "agent",
      opts: { prompt: "nine", name: "other-agent" },
      causedByCallIds: [20, 10, 20, 30, 999],
    });
    await call3Done;

    const uncollectedDone = host.nextResult(40);
    host.emit({ type: "call", callId: 40, kind: "agent", opts: { prompt: "eleven", name: "plain" } });
    await uncollectedDone;

    const started = startEvents(actor.events);
    expect(started).toHaveLength(4);
    expect(started.map((event) => event.causedBy)).toEqual([[], [0], [0, 1], undefined]);
    expect(Object.hasOwn(started[0] ?? {}, "causedBy")).toBe(true);
    expect(Object.hasOwn(started[3] ?? {}, "causedBy")).toBe(false);

    const expectedHash = agentInputHash({ prompt: "seven", name: "same-agent" });
    expect(started[0]?.inputHash).toBe(expectedHash);
    expect(started[1]?.inputHash).toBe(expectedHash);
    expect(ports.logs.some((entry) => entry.message === "workflow causal predecessor callIds skipped")).toBe(true);
  });

  it("resume 回放旧 run 无 causedBy 事件流：旧 Step 为 undefined，历史重放重建映射且 attempt 复用逻辑 stepIndex", async () => {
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
    host.emit({
      type: "call",
      callId: 101,
      kind: "agent",
      opts: { prompt: "root", name: "first" },
      causedByCallIds: [],
    });
    await replayDone;

    const retryDone = host.nextResult(102);
    host.emit({
      type: "call",
      callId: 102,
      kind: "agent",
      opts: { prompt: "next", name: "second" },
      causedByCallIds: [101],
    });
    await retryDone;

    const nextDone = host.nextResult(103);
    host.emit({
      type: "call",
      callId: 103,
      kind: "agent",
      opts: { prompt: "after", name: "third" },
      causedByCallIds: [102],
    });
    await nextDone;

    const allStarted = startEvents(actor.events);
    const originalStarted = allStarted.slice(0, 2);
    const attemptTwo = allStarted.filter((event) => event.attempt === 2);
    expect(originalStarted.map((event) => event.causedBy)).toEqual([undefined, undefined]);
    expect(attemptTwo).toHaveLength(1);
    expect(attemptTwo[0]?.stepIndex).toBe(1);
    expect(attemptTwo[0]?.inputHash).toBe(hash1);
    expect(attemptTwo[0]?.causedBy).toEqual([0]);

    const downstream = allStarted.filter((event) => event.stepIndex === 2);
    expect(downstream).toHaveLength(1);
    expect(downstream[0]?.causedBy).toEqual([1]);
    expect(actor.run.steps.map((step) => step.causedBy)).toEqual([undefined, [0], [1]]);
  });
});
