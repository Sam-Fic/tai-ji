import { describe, expect, it } from "vitest";
import { applyEvent, replayRun } from "../domain/apply.ts";
import { deriveRunView } from "../application/run-view.ts";
import { agentInputHash, effectInputHash } from "../domain/input-hash.ts";
import { inspectResumability } from "../domain/resumability.ts";
import type { WorkflowRun } from "../domain/types.ts";
import type {
  RunCreatedEvent,
  RunInterruptedEvent,
  RunResumedEvent,
  RunSettledEvent,
  StepSettledEvent,
  StepStartedEvent,
  WorkflowRunEvent,
} from "../domain/events.ts";

const RUN_ID = "wf-0b6c0a9e-0f0e-4f4f-9a9a-0123456789ab";
const OWNER = { pid: 4242, pidStartTimeSec: 1_700_000_000 };
const MODEL = { provider: "provider-a", modelId: "model-a" };

const HASH_ROOT = agentInputHash({ prompt: "root task", name: "planner" });
const HASH_LEFT = agentInputHash({ prompt: "left branch", name: "reviewer", agent: "code-reviewer" });
const HASH_RIGHT = effectInputHash({ name: "write-file", input: { path: "out.txt" } });
const HASH_JOIN = agentInputHash({ prompt: "merge results", name: "merger" });

function created(seq: number): RunCreatedEvent {
  return {
    seq,
    ts: 1000 + seq,
    type: "run.created",
    runId: RUN_ID,
    mainSessionId: "sess-main-1",
    owner: OWNER,
    spec: { scriptSource: "export default 1;", args: {}, workspace: "/ws" },
  };
}

function started(
  seq: number,
  stepIndex: number,
  kind: StepStartedEvent["kind"],
  inputHash: string,
  attempt = 1,
  causedBy?: readonly number[],
): StepStartedEvent {
  return {
    seq,
    ts: 1000 + seq,
    type: "step.started",
    stepIndex,
    kind,
    attempt,
    name: `step-${stepIndex}`,
    inputHash,
    model: MODEL,
    ...(causedBy !== undefined ? { causedBy: [...causedBy] } : {}),
  };
}

function settled(seq: number, stepIndex: number, attempt = 1): StepSettledEvent {
  return { seq, ts: 1000 + seq, type: "step.settled", stepIndex, attempt, outcome: "done" };
}

function viewOf(run: WorkflowRun, events: readonly WorkflowRunEvent[]) {
  return deriveRunView({
    run,
    events,
    ownerIsSelf: true,
    resumability: inspectResumability({
      status: run.status,
      settledReplayable: true,
      frontierReleased: true,
      modelAvailable: true,
    }),
    artifactsDir: "/tmp/artifacts",
    runLogPath: "/tmp/run.jsonl",
  });
}

describe("dispatchChain 折叠与重放确定性", () => {
  const CHAIN_A = [{ line: 3, column: 17 }, { line: 12, column: 5 }];
  const CHAIN_B = [{ line: 9, column: 3 }];

  function startedWithChain(seq: number, stepIndex: number, chain: typeof CHAIN_A): StepStartedEvent {
    return {
      seq,
      ts: 1000 + seq,
      type: "step.started",
      stepIndex,
      kind: "agent",
      attempt: 1,
      name: `step-${stepIndex}`,
      inputHash: HASH_ROOT,
      model: MODEL,
      dispatchChain: chain,
    };
  }

  it("dispatchChain 经 applyEvent 折叠与 replayRun 回放一致，且逐帧透传视图（不参与 inputHash）", () => {
    const events: WorkflowRunEvent[] = [
      created(1),
      startedWithChain(2, 0, CHAIN_A),
      settled(3, 0),
      startedWithChain(4, 1, CHAIN_B),
      settled(5, 1),
      { seq: 6, ts: 1006, type: "run.settled", outcome: "completed" } satisfies RunSettledEvent,
    ];
    const hot = replayRun(events);
    expect(hot.steps.map((s) => s.dispatchChain)).toEqual([CHAIN_A, CHAIN_B]);

    const view = viewOf(hot, events);
    expect(view.steps.map((s) => s.dispatchChain)).toEqual([CHAIN_A, CHAIN_B]);
    // dispatchChain 不参与 inputHash：hash 只由 prompt/name/agent/schema 组成
    expect(HASH_ROOT).toBe(agentInputHash({ prompt: "root task", name: "planner" }));
  });

  it("老事件无 dispatchChain：折叠与视图均不造键（可选字段缺席语义）", () => {
    const run = replayRun([
      created(1),
      started(2, 0, "agent", HASH_ROOT),
      settled(3, 0),
    ]);
    expect(run.steps[0]?.dispatchChain).toBeUndefined();
    expect(viewOf(run, [created(1), started(2, 0, "agent", HASH_ROOT), settled(3, 0)]).steps[0]?.dispatchChain).toBeUndefined();
  });
});

/** 根→左分支前缀事件组（created/started/settled/started——metrics 重复块消重收敛）。 */
function rootLeftPrefixEvents(): WorkflowRunEvent[] {
  return [
    created(1),
    started(2, 0, "agent", HASH_ROOT, 1, []),
    settled(3, 0),
    started(4, 1, "agent", HASH_LEFT, 1, [0]),
  ];
}

describe("causedBy 折叠与重放确定性", () => {
  it("热跑增量 applyEvent 折叠与 replayRun 逐条回放产出的 causedBy 完全一致（根 [] 保留、乱序去重升序）", () => {
    const events: WorkflowRunEvent[] = [
      ...rootLeftPrefixEvents(),      settled(5, 1),
      started(6, 2, "effect", HASH_RIGHT, 1, [0, 0]),
      settled(7, 2),
      started(8, 3, "agent", HASH_JOIN, 1, [2, 1]),
      settled(9, 3),
      { seq: 10, ts: 1010, type: "run.settled", outcome: "completed" } satisfies RunSettledEvent,
    ];

    let hot: WorkflowRun | undefined;
    const hotCausedBySnapshots: Array<number[] | undefined>[] = [];
    for (const ev of events) {
      hot = applyEvent(hot, ev);
      hotCausedBySnapshots.push(hot.steps.map((s) => s.causedBy));
    }
    expect(hot).toBeDefined();
    if (hot === undefined) return;

    const replayed = replayRun(events);
    expect(replayed).toEqual(hot);
    expect(replayed.steps.map((s) => s.causedBy)).toEqual([
      [],
      [0],
      [0],
      [1, 2],
    ]);
    expect(hotCausedBySnapshots[hotCausedBySnapshots.length - 1]).toEqual(
      replayed.steps.map((s) => s.causedBy),
    );
  });

  it("重派 attempt+1：事件带新 causedBy 用新值，省略 causedBy 则不写键（与 phase 先例一致）", () => {
    const prefix: WorkflowRunEvent[] = [
      created(1),
      started(2, 0, "agent", HASH_ROOT, 1, []),
      settled(3, 0),
      started(4, 1, "agent", HASH_LEFT, 1, [0]),
      { seq: 5, ts: 1005, type: "run.interrupted", reason: "user_stop" } satisfies RunInterruptedEvent,
      { seq: 6, ts: 1006, type: "run.resumed", owner: OWNER } satisfies RunResumedEvent,
    ];

    const withNewParents = replayRun([
      ...prefix,
      started(7, 1, "agent", HASH_LEFT, 2, [0, 0]),
    ]);
    expect(withNewParents.steps[1]?.attempt).toBe(2);
    expect(withNewParents.steps[1]?.causedBy).toEqual([0]);
    expect(withNewParents.steps[1]?.inputHash).toBe(HASH_LEFT);

    const withoutParents = replayRun([
      ...prefix,
      started(7, 1, "agent", HASH_LEFT, 2),
    ]);
    const step1 = withoutParents.steps[1];
    expect(step1?.attempt).toBe(2);
    expect(step1?.causedBy).toBeUndefined();
    expect(step1 !== undefined && Object.hasOwn(step1, "causedBy")).toBe(false);
  });

  it("不同 causedBy 的同输入步骤 inputHash 完全一致，回放/派生不判 replay_mismatch 或失败", () => {
    const makeStream = (parents1: readonly number[] | undefined): WorkflowRunEvent[] => [
      created(1),
      started(2, 0, "agent", HASH_ROOT, 1, []),
      settled(3, 0),
      started(4, 1, "agent", HASH_LEFT, 1, parents1),
      settled(5, 1),
      { seq: 6, ts: 1006, type: "run.settled", outcome: "completed" } satisfies RunSettledEvent,
    ];

    const streamA = makeStream([0]);
    const streamB = makeStream(undefined);

    const runA = replayRun(streamA);
    const runB = replayRun(streamB);

    expect(runA.steps[1]?.inputHash).toBe(HASH_LEFT);
    expect(runB.steps[1]?.inputHash).toBe(HASH_LEFT);
    expect(runA.status).toBe("completed");
    expect(runB.status).toBe("completed");
    expect(runA.error).toBeUndefined();
    expect(runB.error).toBeUndefined();

    const viewA = viewOf(runA, streamA);
    const viewB = viewOf(runB, streamB);
    expect(viewA.status).toBe("completed");
    expect(viewB.status).toBe("completed");
    expect(viewA.error).toBeUndefined();
    expect(viewB.error).toBeUndefined();
    expect(viewA.steps.map((s) => s.inputHash)).toEqual(viewB.steps.map((s) => s.inputHash));
  });

  it("旧 run 事件流无 causedBy：回放 Step.causedBy 为 undefined 且无该键，deriveRunView 输出同样无 causedBy 键", () => {
    const legacyEvents: WorkflowRunEvent[] = [
      created(1),
      started(2, 0, "agent", HASH_ROOT),
      settled(3, 0),
      { seq: 4, ts: 1004, type: "run.settled", outcome: "completed" } satisfies RunSettledEvent,
    ];
    const run = replayRun(legacyEvents);
    const step0 = run.steps[0];
    expect(step0?.causedBy).toBeUndefined();
    expect(step0 !== undefined && Object.hasOwn(step0, "causedBy")).toBe(false);

    const view = viewOf(run, legacyEvents);
    expect(view.steps[0]?.causedBy).toBeUndefined();
    expect(view.steps[0] !== undefined && Object.hasOwn(view.steps[0], "causedBy")).toBe(false);
  });

  it("deriveRunView 透传 causedBy（含根步骤空数组 [] 原样保留且拷贝独立引用）", () => {
    const events: WorkflowRunEvent[] = rootLeftPrefixEvents();
    const run = replayRun(events);
    const view = viewOf(run, events);

    expect(view.steps[0]?.causedBy).toEqual([]);
    expect(view.steps[0] !== undefined && Object.hasOwn(view.steps[0], "causedBy")).toBe(true);
    expect(view.steps[1]?.causedBy).toEqual([0]);

    const step1CausedBy = view.steps[1]?.causedBy;
    if (step1CausedBy !== undefined) step1CausedBy.push(99);
    expect(run.steps[1]?.causedBy).toEqual([0]);
  });
});
