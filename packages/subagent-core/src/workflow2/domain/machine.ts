/**
 * WORKFLOW_RUN_MACHINE —— workflow 运行的唯一状态机（workflow-redesign trunk）。
 *
 * design.md「领域模型核心摘要」8 条转移逐条落地：
 *   1. init --run.created--> running（首事件写盘 + 登记 pending；init 是首事件前的
 *      瞬态非持久态，持久态恒以 run.created 事件开场）
 *   2. running --(phase.entered / step.started / step.settled / model.overridden /
 *      run.logged)--> running（自环）
 *   3. running --run.interrupted--> interrupted（释放执行资源，不发完成通知）
 *   4. running --run.settled--> terminal（原子收敛在途步骤 + 注销 pending + 发唯一通知）
 *   5. interrupted --model.overridden--> interrupted（预置下次续跑模型）
 *   6. interrupted --run.resumed--> running（6 项校验通过持锁落盘）
 *   7. interrupted --run.settled [guard: outcome === 'cancelled']--> terminal（显式作废）
 *   8. terminal --任意事件--> 表外 IllegalTransitionError（吸收态不可逆）
 *
 * errorPolicy: 'throw'——表外转移抛 @zhushanwen/state-machine 的
 * IllegalTransitionError（领域词表单源复用，不自建第二类）。
 */

import { defineStateMachine, type MachineEvent } from "@zhushanwen/state-machine";
import type { WorkflowEventType } from "./types.ts";

/** 状态词表：init（瞬态）+ 3 持久态。 */
const WORKFLOW_RUN_STATES = {
  init: {},
  running: {},
  interrupted: {},
  terminal: { terminal: true },
} as const;

/** 事件词表 = 9 类领域事件（与事件流词表同源，无第二套词表）。 */
const WORKFLOW_RUN_EVENTS: Record<WorkflowEventType, Record<string, never>> = {
  "run.created": {},
  "phase.entered": {},
  "step.started": {},
  "step.settled": {},
  "run.logged": {},
  "model.overridden": {},
  "run.interrupted": {},
  "run.resumed": {},
  "run.settled": {},
};

export const WORKFLOW_RUN_MACHINE = defineStateMachine({
  name: "WORKFLOW_RUN_MACHINE",
  errorPolicy: "throw" as const,
  states: WORKFLOW_RUN_STATES,
  initial: "init",
  events: WORKFLOW_RUN_EVENTS,
  transitions: [
    // 1. 首事件创建（startRun 的写盘动作即本转移的执行体）
    { from: "init", on: "run.created", to: "running" },
    // 2. 运行态自环族
    { from: "running", on: "phase.entered", to: "running" },
    { from: "running", on: "step.started", to: "running" },
    { from: "running", on: "step.settled", to: "running" },
    { from: "running", on: "run.logged", to: "running" },
    { from: "running", on: "model.overridden", to: "running" },
    // 3/4. 运行态出边
    { from: "running", on: "run.interrupted", to: "interrupted" },
    { from: "running", on: "run.settled", to: "terminal" },
    // 5. 暂停态预置模型
    { from: "interrupted", on: "model.overridden", to: "interrupted" },
    // 6. 暂停态续跑
    { from: "interrupted", on: "run.resumed", to: "running" },
    // 7. 暂停态显式作废（guard 互斥行：非 cancelled 的 settled 表外拒止）
    {
      from: "interrupted",
      on: "run.settled",
      to: "terminal",
      guard: (_ctx, event) => eventOutcomeOf(event) === "cancelled",
    },
    // terminal 无任何行 —— 任意事件表外，errorPolicy: 'throw' 抛 IllegalTransitionError
  ],
});

/** 事件载荷 outcome 取值（guard 判据；纯事件名触发无载荷 → undefined → guard 落败）。 */
function eventOutcomeOf(event: MachineEvent<WorkflowEventType>): unknown {
  if (typeof event === "string") return undefined;
  return (event as { outcome?: unknown }).outcome;
}

/** 折叠视图机器态词表（含 init 瞬态）。 */
export type MachineLifecycle = "init" | "running" | "interrupted" | "terminal";

/**
 * 纯函数转移包装：事件 → 次态；表外转移由内核抛 IllegalTransitionError（原样
 * 传播——领域错误类型与机器内核同类单源）。
 */
export function transitionLifecycle(state: MachineLifecycle, event: { type: string; [key: string]: unknown }): MachineLifecycle {
  const next = WORKFLOW_RUN_MACHINE.transition(state, event as MachineEvent<WorkflowEventType>);
  return (next.state ?? state) as MachineLifecycle;
}
