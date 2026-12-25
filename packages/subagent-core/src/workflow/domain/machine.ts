/**
 * WORKFLOW_RUN_MACHINE —— workflow run 唯一状态机（设计 §4 状态机、§4.1 状态×操作）。
 *
 * 转移表（事件词表从 WORKFLOW_EVENT_TYPES 派生，无第二份词表）：
 *   init --run.created--> running
 *   running --step.started / step.bound / step.settled / model.overridden--> running（自环）
 *   running --run.interrupted--> interrupted
 *   running --run.settled[completed|failed|cancelled]--> completed | failed | cancelled
 *   interrupted --model.overridden--> interrupted（自环）
 *   interrupted --run.resumed--> running
 *   interrupted --run.settled[cancelled]--> cancelled（其它 outcome 无行命中 → 表外拒绝）
 *   completed / failed / cancelled 无出边（终态吸收，任意事件表外）
 *
 * errorPolicy 'throw'：表外转移抛 @zhushanwen/state-machine 的 IllegalTransitionError
 * （错误类型单源，不自建第二类）。
 */

import { defineStateMachine, type MachineEvent } from "@zhushanwen/state-machine";
import { WORKFLOW_EVENT_TYPES, type WorkflowEventType, type WorkflowRunEvent } from "./events.ts";
import type { RunStatus } from "./types.ts";

/** 状态词表：init（首事件前瞬态）+ 五个 RunStatus；三终态显式声明 terminal:true。 */
const WORKFLOW_RUN_STATES = {
  init: {},
  running: {},
  interrupted: {},
  completed: { terminal: true },
  failed: { terminal: true },
  cancelled: { terminal: true },
} as const;

/** 状态机态词表（init + RunStatus；init 无入边，只作 transition 起点）。 */
export type WorkflowRunMachineState = keyof typeof WORKFLOW_RUN_STATES;

/** 事件词表键集从 WORKFLOW_EVENT_TYPES 派生（禁抄第二份）。 */
const WORKFLOW_RUN_EVENTS = Object.fromEntries(
  WORKFLOW_EVENT_TYPES.map((type) => [type, {}]),
) as Record<WorkflowEventType, Record<string, never>>;

/** run.settled 载荷里的 outcome 选择器（guard 判据；纯事件名或坏载荷 → undefined → guard 落败）。 */
function settledOutcomeOf(event: MachineEvent<WorkflowEventType>): unknown {
  if (typeof event === "string") return undefined;
  return event.outcome;
}

export const WORKFLOW_RUN_MACHINE = defineStateMachine({
  name: "WORKFLOW_RUN_MACHINE",
  errorPolicy: "throw" as const,
  states: WORKFLOW_RUN_STATES,
  initial: "init",
  events: WORKFLOW_RUN_EVENTS,
  transitions: [
    { from: "init", on: "run.created", to: "running" },
    // running 自环：执行流事件与 run 级模型覆盖不改变 run 状态。
    { from: "running", on: "step.started", to: "running" },
    { from: "running", on: "step.bound", to: "running" },
    { from: "running", on: "step.settled", to: "running" },
    { from: "running", on: "model.overridden", to: "running" },
    // running 出边：中断 / 终局（run.settled 按 outcome 三分派，互补 guard 互斥）。
    { from: "running", on: "run.interrupted", to: "interrupted" },
    {
      from: "running",
      on: "run.settled",
      to: "completed",
      guard: (_ctx, event) => settledOutcomeOf(event) === "completed",
    },
    {
      from: "running",
      on: "run.settled",
      to: "failed",
      guard: (_ctx, event) => settledOutcomeOf(event) === "failed",
    },
    {
      from: "running",
      on: "run.settled",
      to: "cancelled",
      guard: (_ctx, event) => settledOutcomeOf(event) === "cancelled",
    },
    // interrupted 非终态：只允许 model.overridden / run.resumed / run.settled[cancelled]。
    { from: "interrupted", on: "model.overridden", to: "interrupted" },
    { from: "interrupted", on: "run.resumed", to: "running" },
    {
      from: "interrupted",
      on: "run.settled",
      to: "cancelled",
      guard: (_ctx, event) => settledOutcomeOf(event) === "cancelled",
    },
    // completed / failed / cancelled 无任何行——终态吸收，errorPolicy: 'throw' 抛 IllegalTransitionError。
  ],
});

/** 领域事件 → 状态机事件（载荷原样透传，guard 读 outcome）。 */
function toMachineEvent(event: WorkflowRunEvent): MachineEvent<WorkflowEventType> {
  return { ...event };
}

/**
 * 薄包装：领域事件驱动 run 状态转移，返回次态（恒为 RunStatus——init 无入边）。
 * 表外转移由内核抛 IllegalTransitionError（原样传播，领域错误类型单源）。
 */
export function transitionRunStatus(from: WorkflowRunMachineState, event: WorkflowRunEvent): RunStatus {
  const next = WORKFLOW_RUN_MACHINE.transition(from, toMachineEvent(event));
  if (next.state === null || next.state === "init") {
    throw new Error(
      `WORKFLOW_RUN_MACHINE 转移表不变量破坏：${from} --${event.type}--> ${String(next.state)}（次态必须是 RunStatus）`,
    );
  }
  return next.state;
}
