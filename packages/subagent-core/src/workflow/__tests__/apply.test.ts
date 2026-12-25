// apply.test.ts — applyEvent / replayRun 事件应用契约（设计 §2.4 I1–I9、§3.2 事件表、§10 序列）。
//
// 纯函数表驱动测试：零 IO、零真实数据目录、无盲等。断言面 = 首帧/I2 先于状态机、
// I5/I6/I7 违反抛 RunInvariantError、表外转移抛 IllegalTransitionError、字段写入规则、
// 不可变性（入参深冻结不改 + 返回结构与入参不共享引用）、replayRun 等价。

import { describe, expect, it } from "vitest";
import { IllegalTransitionError } from "@zhushanwen/state-machine";

import { RunInvariantError, applyEvent, replayRun, type RunInvariant } from "../domain/apply.ts";
import type {
  RunCreatedEvent,
  RunInterruptedEvent,
  RunResumedEvent,
  RunSettledEvent,
  StepBoundEvent,
  StepSettledEvent,
  StepStartedEvent,
  WorkflowRunEvent,
} from "../domain/events.ts";
import type {
  ExecutionOwner,
  InterruptReason,
  ModelSelection,
  RunStatus,
  RunSettledOutcome,
  Step,
  StepSettledOutcome,
  WorkflowRun,
  WorkflowRunSpec,
} from "../domain/types.ts";

const RUN_ID = "wf-0b6c0a9e-0f0e-4f4f-9a9a-0123456789ab";
const OWNER_A: ExecutionOwner = { pid: 4242, pidStartTimeSec: 1_700_000_000 };
const OWNER_B: ExecutionOwner = { pid: 5252, pidStartTimeSec: 1_700_000_005 };
const MODEL_A: ModelSelection = { provider: "provider-a", modelId: "model-a" };
const MODEL_B: ModelSelection = { provider: "provider-b", modelId: "model-b", thinkingLevel: "high" };
const MODEL_C: ModelSelection = { provider: "provider-c", modelId: "model-c" };
const SPEC: WorkflowRunSpec = { scriptSource: "export default 1;", args: { goal: "g" }, workspace: "/ws" };

const t = (seq: number): number => 1000 + seq;

function created(seq = 1): RunCreatedEvent {
  return {
    seq,
    ts: t(seq),
    type: "run.created",
    runId: RUN_ID,
    mainSessionId: "sess-1",
    owner: OWNER_A,
    spec: SPEC,
  };
}

function started(
  seq: number,
  stepIndex: number,
  attempt = 1,
  overrides: Partial<StepStartedEvent> = {},
): StepStartedEvent {
  return {
    seq,
    ts: t(seq),
    type: "step.started",
    stepIndex,
    kind: "agent",
    attempt,
    name: `step-${stepIndex}`,
    inputHash: `hash-${stepIndex}`,
    model: MODEL_A,
    ...overrides,
  };
}

function settled(
  seq: number,
  stepIndex: number,
  attempt: number,
  outcome: StepSettledOutcome = "done",
  overrides: Partial<StepSettledEvent> = {},
): StepSettledEvent {
  return { seq, ts: t(seq), type: "step.settled", stepIndex, attempt, outcome, ...overrides };
}

function bound(seq: number, stepIndex: number, attempt: number, subagentId: string): StepBoundEvent {
  return { seq, ts: t(seq), type: "step.bound", stepIndex, attempt, subagentId };
}

function overridden(seq: number, model: ModelSelection = MODEL_B): WorkflowRunEvent {
  return { seq, ts: t(seq), type: "model.overridden", model };
}

function interrupted(seq: number, reason: InterruptReason = "user_stop"): RunInterruptedEvent {
  return { seq, ts: t(seq), type: "run.interrupted", reason };
}

function resumed(seq: number, owner: ExecutionOwner = OWNER_B): RunResumedEvent {
  return { seq, ts: t(seq), type: "run.resumed", owner };
}

function finished(seq: number, outcome: RunSettledOutcome, overrides: Partial<RunSettledEvent> = {}): RunSettledEvent {
  return { seq, ts: t(seq), type: "run.settled", outcome, ...overrides };
}

const runOf = (...events: WorkflowRunEvent[]): WorkflowRun => replayRun(events);

function expectInvariant(fn: () => unknown, invariant: RunInvariant): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught, `应以 RunInvariantError(${invariant}) 拒绝`).toBeInstanceOf(RunInvariantError);
  expect((caught as RunInvariantError).invariant).toBe(invariant);
  expect((caught as RunInvariantError).name).toBe("RunInvariantError");
}

function expectIllegal(fn: () => unknown): void {
  expect(fn).toThrow(IllegalTransitionError);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

describe("首帧规则与 I2（先于状态机判定）", () => {
  it("prev===undefined 时 seq!==1 的 run.created → I2", () => {
    for (const seq of [0, 2, -1, 99]) {
      expectInvariant(() => applyEvent(undefined, created(seq)), "I2");
    }
  });

  it("首帧错型（seq=1 非 run.created）→ I2（RunInvariantError，非 IllegalTransitionError）", () => {
    const events: WorkflowRunEvent[] = [
      started(1, 0),
      settled(1, 0, 1),
      overridden(1),
      interrupted(1),
      resumed(1),
      finished(1, "cancelled"),
    ];
    for (const event of events) {
      expectInvariant(() => applyEvent(undefined, event), "I2");
    }
  });

  it("空事件流 replayRun → I2", () => {
    expectInvariant(() => replayRun([]), "I2");
  });

  it("合法首帧初始化实体（status=running / owner / spec / steps 空 / 簿记）", () => {
    const run = applyEvent(undefined, created(1));
    expect(run).toEqual({
      runId: RUN_ID,
      mainSessionId: "sess-1",
      spec: SPEC,
      status: "running",
      owner: OWNER_A,
      steps: [],
      seq: 1,
      lastEventTs: t(1),
    });
  });
});

describe("I1 身份字段首帧后不可变", () => {
  it("runId / mainSessionId / spec 跨事件保持", () => {
    const run = replayRun([
      created(1),
      started(2, 0),
      settled(3, 0, 1, "done"),
      started(4, 1),
      overridden(5),
      interrupted(6),
      resumed(7),
      started(8, 1, 2),
      settled(9, 1, 2, "done"),
      finished(10, "completed", { result: "ok" }),
    ]);
    expect(run.runId).toBe(RUN_ID);
    expect(run.mainSessionId).toBe("sess-1");
    expect(run.spec).toBe(SPEC);
    expect(run.spec).toEqual(SPEC);
  });
});

describe("I2 seq 严格 +1", () => {
  const base = runOf(created(1));

  it("断档 / 重复 / 倒退 / 跳号 → I2", () => {
    for (const seq of [1, 3, 5, 0, -2]) {
      expectInvariant(() => applyEvent(base, overridden(seq)), "I2");
    }
  });

  it("合法 +1 放行并更新 seq / lastEventTs", () => {
    const next = applyEvent(base, overridden(2));
    expect(next.seq).toBe(2);
    expect(next.lastEventTs).toBe(t(2));
  });
});

describe("step.started attempt=1（I5 stepIndex === 当前步数）", () => {
  it("字段逐条写入（无 settledAt/result/spill/usage/subagentId 键）", () => {
    const run = replayRun([
      created(1),
      started(2, 0, 1, { kind: "effect", name: "write-file", phase: "p1", inputHash: "h0", model: MODEL_A }),
    ]);
    expect(run.steps).toEqual([
      {
        stepIndex: 0,
        kind: "effect",
        attempt: 1,
        name: "write-file",
        phase: "p1",
        inputHash: "h0",
        status: "running",
        startedAt: t(2),
        model: MODEL_A,
      },
    ]);
  });

  it("phase 缺省不写 phase 键", () => {
    const step = replayRun([created(1), started(2, 0)]).steps[0] as Step;
    expect(Object.hasOwn(step, "phase")).toBe(false);
  });

  it("I5：跳号 / attempt=1 重复 / 越界 → I5", () => {
    expectInvariant(() => replayRun([created(1), started(2, 1)]), "I5");
    expectInvariant(() => replayRun([created(1), started(2, 0), started(3, 0)]), "I5");
    expectInvariant(() => replayRun([created(1), started(2, -1)]), "I5");
    const two = replayRun([created(1), started(2, 0), started(3, 1)]);
    expect(two.steps.map((s) => s.stepIndex)).toEqual([0, 1]);
  });
});

describe("I5 frontier attempt+1 重派", () => {
  it("合法重派：写新 attempt 字段、status=running、清空旧 attempt 残留", () => {
    const prev = runOf(created(1), started(2, 0, 1), interrupted(3), resumed(4));
    const staleStep: Step = {
      ...(prev.steps[0] as Step),
      settledAt: 500,
      subagentId: "sa-old",
      result: { ok: true, value: 1, rawText: "1" },
      spill: { ref: "wf-x-1.json", sha256: "abc" },
      usage: { input: 1, output: 2 },
    };
    const withStale: WorkflowRun = { ...prev, steps: [staleStep] };
    const next = applyEvent(
      withStale,
      started(5, 0, 2, { model: MODEL_B, kind: "effect", name: "renamed", phase: "p2", inputHash: "hash-0" }),
    );
    expect(next.status).toBe("running");
    expect(next.steps).toEqual([
      {
        stepIndex: 0,
        kind: "effect",
        attempt: 2,
        name: "renamed",
        phase: "p2",
        inputHash: "hash-0",
        status: "running",
        startedAt: t(5),
        model: MODEL_B,
      },
    ]);
    expect(withStale.steps[0]).toBe(staleStep);
    expect(staleStep.settledAt).toBe(500);
  });

  it("inputHash 不一致 → I5", () => {
    const prev = runOf(created(1), started(2, 0, 1), interrupted(3), resumed(4));
    expectInvariant(() => applyEvent(prev, started(5, 0, 2, { inputHash: "other-hash" })), "I5");
  });

  it("attempt 跳号（3 而非 2）→ I5", () => {
    const prev = runOf(created(1), started(2, 0, 1), interrupted(3), resumed(4));
    expectInvariant(() => applyEvent(prev, started(5, 0, 3)), "I5");
  });

  it("步不存在（stepIndex 越界）→ I5", () => {
    const prev = runOf(created(1), started(2, 0, 1), interrupted(3), resumed(4));
    expectInvariant(() => applyEvent(prev, started(5, 1, 2)), "I5");
  });

  it("非 frontier 状态（running / done / failed / cancelled）attempt>1 → I5", () => {
    expectInvariant(() => applyEvent(runOf(created(1), started(2, 0, 1)), started(3, 0, 2)), "I5");
    expectInvariant(
      () => applyEvent(runOf(created(1), started(2, 0, 1), settled(3, 0, 1, "done")), started(4, 0, 2)),
      "I5",
    );
    expectInvariant(
      () => applyEvent(runOf(created(1), started(2, 0, 1), settled(3, 0, 1, "failed")), started(4, 0, 2)),
      "I5",
    );
    const runningStepRun = runOf(created(1), started(2, 0, 1));
    const cancelledStepRun: WorkflowRun = {
      ...runningStepRun,
      steps: [{ ...(runningStepRun.steps[0] as Step), status: "cancelled", settledAt: t(3) }],
    };
    expectInvariant(() => applyEvent(cancelledStepRun, started(3, 0, 2)), "I5");
  });

  it("frontier 递推：attempt=2 再次中断后可 attempt=3", () => {
    const run = replayRun([
      created(1),
      started(2, 0, 1),
      interrupted(3),
      resumed(4),
      started(5, 0, 2, { model: MODEL_B }),
      interrupted(6),
      resumed(7),
      started(8, 0, 3, { model: MODEL_C }),
    ]);
    expect(run.steps[0]).toMatchObject({
      stepIndex: 0,
      attempt: 3,
      status: "running",
      startedAt: t(8),
      model: MODEL_C,
    });
    expect(run.steps[0]?.inputHash).toBe("hash-0");
  });
});

describe("I6 step.settled 匹配与写入", () => {
  it("done：写 status/settledAt/result/spill/subagentId/usage，attempt 保留", () => {
    const result = { ok: true as const, value: { a: 1 }, rawText: "1" };
    const spill = { ref: "wf-1-1.json", sha256: "abc" };
    const usage = { input: 10, output: 5, cacheRead: 2 };
    const run = replayRun([
      created(1),
      started(2, 0),
      settled(3, 0, 1, "done", { result, spill, subagentId: "sa-1", usage }),
    ]);
    expect(run.steps).toEqual([
      {
        stepIndex: 0,
        kind: "agent",
        attempt: 1,
        name: "step-0",
        inputHash: "hash-0",
        status: "done",
        startedAt: t(2),
        settledAt: t(3),
        model: MODEL_A,
        subagentId: "sa-1",
        result,
        spill,
        usage,
      },
    ]);
  });

  it("failed：失败信息只写 result.error 信封（无 Step.error 字段）", () => {
    const result = { ok: false as const, error: { code: "E_BOOM", message: "boom" } };
    const run = replayRun([created(1), started(2, 0), settled(3, 0, 1, "failed", { result })]);
    const step = run.steps[0] as Step;
    expect(step.status).toBe("failed");
    expect(step.result).toEqual(result);
    expect(step.settledAt).toBe(t(3));
    expect(Object.hasOwn(step, "error")).toBe(false);
  });

  it("最小载荷：仅新增 status / settledAt，无可选键", () => {
    const step = replayRun([created(1), started(2, 0), settled(3, 0, 1, "done")]).steps[0] as Step;
    expect(Object.hasOwn(step, "result")).toBe(false);
    expect(Object.hasOwn(step, "spill")).toBe(false);
    expect(Object.hasOwn(step, "usage")).toBe(false);
    expect(Object.hasOwn(step, "subagentId")).toBe(false);
  });

  it("stepIndex 不存在 → I6", () => {
    const prev = runOf(created(1), started(2, 0));
    expectInvariant(() => applyEvent(prev, settled(3, 5, 1)), "I6");
  });

  it("attempt 不匹配（stale attempt / 当前 attempt 已递增）→ I6", () => {
    expectInvariant(() => applyEvent(runOf(created(1), started(2, 0)), settled(3, 0, 2)), "I6");
    const attempt2Run = runOf(created(1), started(2, 0, 1), interrupted(3), resumed(4), started(5, 0, 2));
    expectInvariant(() => applyEvent(attempt2Run, settled(6, 0, 1)), "I6");
  });

  it("该步非 running（重复结算 / interrupted / failed 后再结算）→ I6", () => {
    expectInvariant(
      () => applyEvent(runOf(created(1), started(2, 0, 1), settled(3, 0, 1, "done")), settled(4, 0, 1, "done")),
      "I6",
    );
    expectInvariant(
      () => applyEvent(runOf(created(1), started(2, 0, 1), interrupted(3), resumed(4)), settled(5, 0, 1, "done")),
      "I6",
    );
    expectInvariant(
      () => applyEvent(runOf(created(1), started(2, 0, 1), settled(3, 0, 1, "failed")), settled(4, 0, 1, "done")),
      "I6",
    );
  });
});

describe("model.overridden（整替 modelOverride，I8 不回改历史）", () => {
  it("running 下写入覆盖；后写整替（旧 thinkingLevel 不残留）", () => {
    const run = replayRun([created(1), overridden(2, MODEL_B), overridden(3, MODEL_C)]);
    expect(run.status).toBe("running");
    expect(run.modelOverride).toEqual(MODEL_C);
    expect(Object.hasOwn(run.modelOverride as ModelSelection, "thinkingLevel")).toBe(false);
  });

  it("interrupted 下允许（自环）；status 保持 interrupted", () => {
    const run = replayRun([created(1), interrupted(2), overridden(3, MODEL_B)]);
    expect(run.status).toBe("interrupted");
    expect(run.modelOverride).toEqual(MODEL_B);
    expect(run.interruptedReason).toBe("user_stop");
  });

  it("不回改历史 step 的 model / inputHash（只影响之后写入的 step.started）", () => {
    const run = replayRun([created(1), started(2, 0, 1), overridden(3, MODEL_B)]);
    expect(run.steps[0]?.model).toEqual(MODEL_A);
    expect(run.steps[0]?.inputHash).toBe("hash-0");
  });
});

describe("run.interrupted（清 owner、running 步 → interrupted）", () => {
  it("所有 running 步 → interrupted，done 步保持；清 owner、写 interruptedReason", () => {
    const run = replayRun([
      created(1),
      started(2, 0, 1),
      settled(3, 0, 1, "done"),
      started(4, 1, 1),
      started(5, 2, 1),
      interrupted(6),
    ]);
    expect(run.status).toBe("interrupted");
    expect(Object.hasOwn(run, "owner")).toBe(false);
    expect(run.interruptedReason).toBe("user_stop");
    expect(run.steps.map((s) => [s.stepIndex, s.status])).toEqual([
      [0, "done"],
      [1, "interrupted"],
      [2, "interrupted"],
    ]);
    expect(run.steps[0]?.settledAt).toBe(t(3));
    expect(run.steps[1]?.settledAt).toBeUndefined();
    expect(run.seq).toBe(6);
    expect(run.lastEventTs).toBe(t(6));
  });

  it("四种 reason 均写入 interruptedReason", () => {
    const reasons: InterruptReason[] = ["user_stop", "shutdown", "tree", "owner_process_exited"];
    for (const reason of reasons) {
      expect(replayRun([created(1), interrupted(2, reason)]).interruptedReason).toBe(reason);
    }
  });

  it("interrupted 上再次 run.interrupted → 表外拒绝", () => {
    expectIllegal(() => replayRun([created(1), interrupted(2), interrupted(3)]));
  });
});

describe("run.resumed（更新 owner、保留 interruptedReason 与 frontier）", () => {
  it("interrupted → running，owner 更新，interruptedReason 保留，步骤仍为 interrupted", () => {
    const run = replayRun([
      created(1),
      started(2, 0, 1),
      interrupted(3),
      overridden(4, MODEL_B),
      resumed(5, OWNER_B),
    ]);
    expect(run.status).toBe("running");
    expect(run.owner).toEqual(OWNER_B);
    expect(run.interruptedReason).toBe("user_stop");
    expect(run.steps[0]?.status).toBe("interrupted");
    expect(run.modelOverride).toEqual(MODEL_B);
  });

  it("running 上 run.resumed → 表外拒绝", () => {
    expectIllegal(() => replayRun([created(1), resumed(2)]));
  });

  it("§10 start → stop → setModel → resume → attempt+1（新 step 固化 B，已落定步骤不改）", () => {
    const first = { ok: true as const, value: "first", rawText: "first" };
    const run = replayRun([
      created(1),
      started(2, 0, 1),
      settled(3, 0, 1, "done", { result: first }),
      started(4, 1, 1),
      interrupted(5),
      overridden(6, MODEL_B),
      resumed(7, OWNER_B),
      started(8, 1, 2, { model: MODEL_B }),
    ]);
    expect(run.status).toBe("running");
    expect(run.owner).toEqual(OWNER_B);
    expect(run.steps.map((s) => [s.stepIndex, s.attempt, s.status, s.model])).toEqual([
      [0, 1, "done", MODEL_A],
      [1, 2, "running", MODEL_B],
    ]);
    expect(run.steps[0]?.result).toEqual(first);
  });
});

describe("run.settled（终局收敛 I7）", () => {
  it("running + completed：status completed、清 owner、写 result、running 步 → cancelled + settledAt", () => {
    const run = replayRun([
      created(1),
      started(2, 0, 1),
      settled(3, 0, 1, "done"),
      started(4, 1, 1),
      finished(5, "completed", { result: { ok: 1 } }),
    ]);
    expect(run.status).toBe("completed");
    expect(Object.hasOwn(run, "owner")).toBe(false);
    expect(run.result).toEqual({ ok: 1 });
    expect(run.steps.map((s) => [s.status, s.settledAt])).toEqual([
      ["done", t(3)],
      ["cancelled", t(5)],
    ]);
    expect(run.seq).toBe(5);
    expect(run.lastEventTs).toBe(t(5));
  });

  it("running + failed：写 error；running 步收敛 cancelled", () => {
    const run = replayRun([created(1), started(2, 0, 1), finished(3, "failed", { error: "boom" })]);
    expect(run.status).toBe("failed");
    expect(run.error).toBe("boom");
    expect(run.steps[0]).toMatchObject({ status: "cancelled", settledAt: t(3) });
  });

  it("running + cancelled（discard）：status cancelled；写 resultSpill", () => {
    const resultSpill = { ref: "wf-x-out.json", sha256: "deadbeef" };
    const run = replayRun([created(1), started(2, 0, 1), finished(3, "cancelled", { resultSpill })]);
    expect(run.status).toBe("cancelled");
    expect(run.resultSpill).toEqual(resultSpill);
    expect(run.steps[0]?.status).toBe("cancelled");
  });

  it("interrupted + cancelled：frontier（interrupted）步 → cancelled + settledAt；interruptedReason 保留", () => {
    const run = replayRun([
      created(1),
      started(2, 0, 1),
      settled(3, 0, 1, "done"),
      started(4, 1, 1),
      interrupted(5),
      finished(6, "cancelled", { error: "discard" }),
    ]);
    expect(run.status).toBe("cancelled");
    expect(run.error).toBe("discard");
    expect(run.interruptedReason).toBe("user_stop");
    expect(Object.hasOwn(run, "owner")).toBe(false);
    expect(run.steps.map((s) => [s.status, s.settledAt])).toEqual([
      ["done", t(3)],
      ["cancelled", t(6)],
    ]);
  });

  it("interrupted + completed / failed → 表外拒绝（guard：interrupted 只允许 cancelled）", () => {
    for (const outcome of ["completed", "failed"] as const) {
      expectIllegal(() => replayRun([created(1), interrupted(2), finished(3, outcome)]));
    }
  });

  it("outcome 非三值坏载荷 → 表外拒绝", () => {
    const bogus = { seq: 3, ts: t(3), type: "run.settled", outcome: "bogus" } as unknown as WorkflowRunEvent;
    expectIllegal(() => replayRun([created(1), interrupted(2), bogus]));
  });
});

describe("I4 终态吸收（completed / failed / cancelled 无出边）", () => {
  const terminalRuns: Array<[RunStatus, WorkflowRun]> = [
    ["completed", runOf(created(1), finished(2, "completed"))],
    ["failed", runOf(created(1), finished(2, "failed"))],
    ["cancelled", runOf(created(1), finished(2, "cancelled"))],
  ];

  it.each(terminalRuns)("%s 终态 + 任意 8 类事件 → 表外拒绝", (_status, run) => {
    const seq = run.seq + 1;
    const events: WorkflowRunEvent[] = [
      created(seq),
      started(seq, 0),
      bound(seq, 0, 1, "sa-late"),
      settled(seq, 0, 1),
      overridden(seq),
      interrupted(seq),
      resumed(seq),
      finished(seq, "cancelled"),
    ];
    for (const event of events) {
      expectIllegal(() => applyEvent(run, event));
    }
  });
});

describe("不可变性（入参不被修改；新实体与入参不共享 steps 引用）", () => {
  it("running 分支族：深冻结入参不抛、返回新实体与新 steps 数组 / step 对象", () => {
    const prev = deepFreeze(runOf(created(1), started(2, 0, 1), settled(3, 0, 1, "done"), started(4, 1, 1)));
    const snapshot = structuredClone(prev);
    const events: WorkflowRunEvent[] = [
      started(5, 2, 1),
      settled(5, 1, 1, "failed"),
      overridden(5, MODEL_B),
      interrupted(5),
      finished(5, "completed", { result: "done" }),
    ];
    for (const event of events) {
      const next = applyEvent(prev, event);
      expect(next).not.toBe(prev);
      expect(next.steps).not.toBe(prev.steps);
      next.steps.forEach((step, index) => {
        expect(step).not.toBe(prev.steps[index]);
      });
      expect(prev).toEqual(snapshot);
    }
  });

  it("interrupted 分支族（resumed / overridden 自环 / settled cancelled）", () => {
    const prev = deepFreeze(runOf(created(1), started(2, 0, 1), interrupted(3)));
    const snapshot = structuredClone(prev);
    for (const event of [resumed(4, OWNER_B), overridden(4, MODEL_B), finished(4, "cancelled")] as WorkflowRunEvent[]) {
      const next = applyEvent(prev, event);
      expect(next).not.toBe(prev);
      expect(next.steps).not.toBe(prev.steps);
      expect(next.steps[0]).not.toBe(prev.steps[0]);
      expect(prev).toEqual(snapshot);
    }
  });

  it("首帧返回全新空 steps 数组；model.overridden 不共享 steps 对象", () => {
    const first = applyEvent(undefined, created(1));
    const second = applyEvent(undefined, created(1));
    expect(first.steps).toEqual([]);
    expect(first.steps).not.toBe(second.steps);
    const prev = runOf(created(1));
    const next = applyEvent(prev, overridden(2));
    expect(next.steps).not.toBe(prev.steps);
  });
});

describe("replayRun 等价与 §10 纯函数级序列", () => {
  it("replay 结果 === 逐事件 applyEvent 链式结果", () => {
    const events: WorkflowRunEvent[] = [
      created(1),
      started(2, 0, 1),
      settled(3, 0, 1, "done"),
      started(4, 1, 1),
      interrupted(5),
      overridden(6, MODEL_B),
      resumed(7, OWNER_B),
      started(8, 1, 2, { model: MODEL_B }),
      finished(9, "completed", { result: 42 }),
    ];
    let acc: WorkflowRun | undefined;
    for (const event of events) {
      acc = applyEvent(acc, event);
    }
    expect(replayRun(events)).toEqual(acc);
  });

  it("§10 start → stop → discard", () => {
    const run = replayRun([
      created(1),
      started(2, 0, 1),
      settled(3, 0, 1, "done"),
      started(4, 1, 1),
      interrupted(5),
      finished(6, "cancelled"),
    ]);
    expect(run.status).toBe("cancelled");
    expect(run.steps.map((s) => s.status)).toEqual(["done", "cancelled"]);
  });

  it("§10 start → discard（running 直接作废）", () => {
    const run = replayRun([created(1), started(2, 0, 1), finished(3, "cancelled")]);
    expect(run.status).toBe("cancelled");
    expect(run.steps[0]?.status).toBe("cancelled");
  });

  it("replay 首帧缺失 / seq 断档 → I2", () => {
    expectInvariant(() => replayRun([started(1, 0)]), "I2");
    expectInvariant(() => replayRun([created(1), started(3, 0)]), "I2");
    expectInvariant(() => replayRun([created(2)]), "I2");
  });

  it("已落定步骤在后续覆盖 / 中断 / 终局中保持结果与 settledAt 不变", () => {
    const result = { ok: true as const, value: "kept", rawText: "kept" };
    const run = replayRun([
      created(1),
      started(2, 0, 1),
      settled(3, 0, 1, "done", { result }),
      overridden(4, MODEL_B),
      interrupted(5),
      resumed(6),
      finished(7, "failed", { error: "late" }),
    ]);
    expect(run.steps[0]).toMatchObject({ status: "done", result, settledAt: t(3) });
    expect(run.status).toBe("failed");
    expect(run.owner).toBeUndefined();
  });
});

describe("step.bound 成员绑定事件", () => {
  it("匹配 (stepIndex, attempt) 且未落定 → 不可变写入 subagentId，后续 step.settled 保留同一绑定", () => {
    const prev = deepFreeze(runOf(created(1), started(2, 0, 1)));
    const snapshot = structuredClone(prev);
    const next = applyEvent(prev, bound(3, 0, 1, "sa-bound-1"));

    expect(next).not.toBe(prev);
    expect(next.steps).not.toBe(prev.steps);
    expect(next.steps[0]).not.toBe(prev.steps[0]);
    expect(next.steps[0]).toMatchObject({ status: "running", attempt: 1, subagentId: "sa-bound-1" });
    expect(prev).toEqual(snapshot);
    expect(prev.steps[0]?.subagentId).toBeUndefined();

    const settledRun = applyEvent(next, settled(4, 0, 1, "done", { subagentId: "sa-bound-1" }));
    expect(settledRun.steps[0]).toMatchObject({ status: "done", subagentId: "sa-bound-1" });
  });

  it("旧 attempt 迟到 step.bound → 载荷 no-op（不覆盖新 attempt），seq / lastEventTs 照常推进", () => {
    const run = replayRun([
      created(1),
      started(2, 0, 1),
      bound(3, 0, 1, "sa-attempt-1"),
      interrupted(4),
      resumed(5),
      started(6, 0, 2),
      bound(7, 0, 1, "sa-late-attempt-1"),
    ]);
    expect(run.seq).toBe(7);
    expect(run.lastEventTs).toBe(t(7));
    expect(run.steps[0]).toMatchObject({ attempt: 2, status: "running" });
    expect(run.steps[0]?.subagentId).toBeUndefined();
  });

  it("已落定 step 的迟到 step.bound → 不改写已落定 subagentId，seq 照常推进", () => {
    const run = replayRun([
      created(1),
      started(2, 0, 1),
      settled(3, 0, 1, "done", { subagentId: "sa-settled" }),
      bound(4, 0, 1, "sa-late"),
    ]);
    expect(run.seq).toBe(4);
    expect(run.steps[0]).toMatchObject({ status: "done", subagentId: "sa-settled" });
  });

  it("中断 frontier 只有 step.bound 无 step.settled 时重放仍恢复绑定；增量与重放 deepEqual", () => {
    const events: WorkflowRunEvent[] = [
      created(1),
      started(2, 0, 1),
      bound(3, 0, 1, "sa-frontier-1"),
      interrupted(4),
      resumed(5),
      started(6, 0, 2),
      bound(7, 0, 2, "sa-frontier-2"),
      settled(8, 0, 2, "done"),
    ];
    let incremental: WorkflowRun | undefined;
    for (const event of events) incremental = applyEvent(incremental, event);
    const replayed = replayRun(events);
    expect(incremental).toEqual(replayed);
    expect(replayed.steps[0]).toMatchObject({ attempt: 2, status: "done", subagentId: "sa-frontier-2" });

    const midFrontier = replayRun(events.slice(0, 4));
    expect(midFrontier.status).toBe("interrupted");
    expect(midFrontier.steps[0]).toMatchObject({ status: "interrupted", subagentId: "sa-frontier-1" });
  });

  it("interrupted 状态写 step.bound 属表外转移（拒绝）", () => {
    expectIllegal(() => replayRun([created(1), started(2, 0, 1), interrupted(3), bound(4, 0, 1, "sa-x")]));
  });
});
