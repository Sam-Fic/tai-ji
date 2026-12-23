// machine.test.ts — WORKFLOW_RUN_MACHINE 转移表契约（设计 §4 状态机 逐条正反验证）。
//
// 纯函数测试：transitionRunStatus 是零 IO 包装，表外转移由内核抛
// IllegalTransitionError（errorPolicy: 'throw'，错误类型单源 @zhushanwen/state-machine）。

import { describe, expect, it } from "vitest";
import { IllegalTransitionError } from "@zhushanwen/state-machine";

import { WORKFLOW_EVENT_TYPES, type WorkflowEventType, type WorkflowRunEvent } from "../domain/events.ts";
import {
  WORKFLOW_RUN_MACHINE,
  transitionRunStatus,
  type WorkflowRunMachineState,
} from "../domain/machine.ts";
import type { ExecutionOwner, ModelSelection, RunStatus, WorkflowRunSpec } from "../domain/types.ts";

const OWNER: ExecutionOwner = { pid: 4242, pidStartTimeSec: 1_700_000_000 };
const MODEL: ModelSelection = { provider: "provider-a", modelId: "model-a" };
const SPEC: WorkflowRunSpec = { scriptSource: "export default 1;", args: {}, workspace: "/ws" };

function created(seq = 1): WorkflowRunEvent {
  return {
    seq,
    ts: 1000 + seq,
    type: "run.created",
    runId: "wf-0b6c0a9e-0f0e-4f4f-9a9a-0123456789ab",
    mainSessionId: "sess-1",
    owner: OWNER,
    spec: SPEC,
  };
}

function started(seq = 2): WorkflowRunEvent {
  return {
    seq,
    ts: 1000 + seq,
    type: "step.started",
    stepIndex: 0,
    kind: "agent",
    attempt: 1,
    name: "step-0",
    inputHash: "hash-0",
    model: MODEL,
  };
}

function bound(seq = 3): WorkflowRunEvent {
  return { seq, ts: 1000 + seq, type: "step.bound", stepIndex: 0, attempt: 1, subagentId: "sa-step-0" };
}

function settled(seq = 3): WorkflowRunEvent {
  return { seq, ts: 1000 + seq, type: "step.settled", stepIndex: 0, attempt: 1, outcome: "done" };
}

function overridden(seq = 2): WorkflowRunEvent {
  return { seq, ts: 1000 + seq, type: "model.overridden", model: MODEL };
}

function interrupted(seq = 2): WorkflowRunEvent {
  return { seq, ts: 1000 + seq, type: "run.interrupted", reason: "user_stop" };
}

function resumed(seq = 3): WorkflowRunEvent {
  return { seq, ts: 1000 + seq, type: "run.resumed", owner: OWNER };
}

function runSettled(seq: number, outcome: "completed" | "failed" | "cancelled"): WorkflowRunEvent {
  return { seq, ts: 1000 + seq, type: "run.settled", outcome };
}

/** 8 类事件各一代表事件（seq 2，用于终态吸收 / 表外遍历）。 */
const eventByType: Record<WorkflowEventType, () => WorkflowRunEvent> = {
  "run.created": () => created(2),
  "step.started": () => started(2),
  "step.bound": () => bound(2),
  "step.settled": () => settled(2),
  "model.overridden": () => overridden(2),
  "run.interrupted": () => interrupted(2),
  "run.resumed": () => resumed(2),
  "run.settled": () => runSettled(2, "cancelled"),
};

const TERMINAL_STATES: readonly WorkflowRunMachineState[] = ["completed", "failed", "cancelled"];

describe("WORKFLOW_RUN_MACHINE 词表与声明", () => {
  it("状态词表 = init + 五值 RunStatus，三终态显式 terminal:true", () => {
    expect([...WORKFLOW_RUN_MACHINE.states]).toEqual([
      "init",
      "running",
      "interrupted",
      "completed",
      "failed",
      "cancelled",
    ]);
    expect([...WORKFLOW_RUN_MACHINE.terminalStates]).toEqual(["completed", "failed", "cancelled"]);
    expect(WORKFLOW_RUN_MACHINE.definition.initial).toBe("init");
  });

  it("事件词表键集从 WORKFLOW_EVENT_TYPES 派生（无第二份词表）", () => {
    expect([...WORKFLOW_RUN_MACHINE.events]).toEqual([...WORKFLOW_EVENT_TYPES]);
  });
});

describe("合法转移（设计 §4 全部出边）", () => {
  const cases: Array<{ label: string; from: WorkflowRunMachineState; event: WorkflowRunEvent; to: RunStatus }> = [
    { label: "init --run.created--> running", from: "init", event: created(2), to: "running" },
    { label: "running --step.started--> running", from: "running", event: started(), to: "running" },
    { label: "running --step.bound--> running", from: "running", event: bound(2), to: "running" },
    { label: "running --step.settled--> running", from: "running", event: settled(), to: "running" },
    { label: "running --model.overridden--> running", from: "running", event: overridden(), to: "running" },
    { label: "running --run.interrupted--> interrupted", from: "running", event: interrupted(), to: "interrupted" },
    { label: "running --run.settled[completed]--> completed", from: "running", event: runSettled(2, "completed"), to: "completed" },
    { label: "running --run.settled[failed]--> failed", from: "running", event: runSettled(2, "failed"), to: "failed" },
    { label: "running --run.settled[cancelled]--> cancelled", from: "running", event: runSettled(2, "cancelled"), to: "cancelled" },
    { label: "interrupted --model.overridden--> interrupted", from: "interrupted", event: overridden(2), to: "interrupted" },
    { label: "interrupted --run.resumed--> running", from: "interrupted", event: resumed(2), to: "running" },
    {
      label: "interrupted --run.settled[cancelled]--> cancelled",
      from: "interrupted",
      event: runSettled(2, "cancelled"),
      to: "cancelled",
    },
  ];

  it.each(cases)("$label", ({ from, event, to }) => {
    expect(transitionRunStatus(from, event)).toBe(to);
  });
});

describe("表外转移拒绝（IllegalTransitionError 单源）", () => {
  function expectIllegal(from: WorkflowRunMachineState, event: WorkflowRunEvent): void {
    let caught: unknown;
    try {
      transitionRunStatus(from, event);
    } catch (error) {
      caught = error;
    }
    expect(caught, `${from} + ${event.type} 应被表外拒绝`).toBeInstanceOf(IllegalTransitionError);
    const illegal = caught as IllegalTransitionError;
    expect(illegal.machine).toBe("WORKFLOW_RUN_MACHINE");
    expect(illegal.from).toBe(from);
    expect(illegal.on).toBe(event.type);
  }

  it("终态吸收：三终态 × 全部 8 类事件均表外拒绝", () => {
    for (const state of TERMINAL_STATES) {
      for (const type of WORKFLOW_EVENT_TYPES) {
        expectIllegal(state, eventByType[type]());
      }
    }
  });

  it("init 只接受 run.created：其余事件全部表外拒绝", () => {
    for (const type of WORKFLOW_EVENT_TYPES) {
      if (type === "run.created") continue;
      expectIllegal("init", eventByType[type]());
    }
  });

  it("running 拒 run.created / run.resumed", () => {
    expectIllegal("running", created(2));
    expectIllegal("running", resumed(2));
  });

  it("interrupted 只允许 model.overridden / run.resumed / run.settled[cancelled]：其余表外拒绝", () => {
    expectIllegal("interrupted", created(2));
    expectIllegal("interrupted", started(2));
    expectIllegal("interrupted", bound(2));
    expectIllegal("interrupted", settled(2));
    expectIllegal("interrupted", interrupted(2));
  });

  it("interrupted + run.settled 仅 cancelled 放行：completed / failed 表外拒绝", () => {
    expectIllegal("interrupted", runSettled(2, "completed"));
    expectIllegal("interrupted", runSettled(2, "failed"));
  });

  it("run.settled 的 outcome 非三值（坏载荷）→ 无行命中表外拒绝", () => {
    const bogus = { seq: 2, ts: 1002, type: "run.settled", outcome: "bogus" } as unknown as WorkflowRunEvent;
    expectIllegal("running", bogus);
    expectIllegal("interrupted", bogus);
  });

  it("纯事件名无载荷：running + 'run.settled' guard 全落败 → 表外拒绝", () => {
    for (const from of ["running", "interrupted"] as const) {
      expect(() => WORKFLOW_RUN_MACHINE.transition(from, "run.settled")).toThrow(IllegalTransitionError);
    }
  });

  it("词表外状态：经包装器不会出现（from 受类型约束），机器本体按 errorPolicy 拒绝", () => {
    const bogus = { seq: 2, ts: 1002, type: "run.created" } as unknown as WorkflowRunEvent;
    expect(() => transitionRunStatus("completed", bogus)).toThrow(IllegalTransitionError);
  });
});
