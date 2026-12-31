// workflow 事件契约闭包锁（core domain ↔ 契约包 `@zhushanwen/extension-protocol/workflow-contract`）。
//
// 为什么是编译期锁而不是快照：run log 事件形状的权威只有契约包一处，core 的
// workflow/domain/events.ts 只做重导出 + 成员名别名。任何一侧悄悄改形（加必填字段、
// 改可选性、删联合成员）都必须让 typecheck 立刻红——两处声明分叉时旧代码会按旧形状
// 读写，运行时没有任何信号。
//
// 断言必须被 const 锚点消费：裸 type alias 结果为 never 时 tsc 不报错（与
// engine-manifest.test.ts 的契约锁同款形态）。

import type {
  WorkflowEvent as ProtocolWorkflowEvent,
  WorkflowEventEnvelope as ProtocolWorkflowEventEnvelope,
  WorkflowEventType as ProtocolWorkflowEventType,
} from "@zhushanwen/extension-protocol/workflow-contract";
import { WORKFLOW_EVENT_TYPES as PROTOCOL_WORKFLOW_EVENT_TYPES } from "@zhushanwen/extension-protocol/workflow-contract";
type AssertMutuallyAssignable<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : never
  : never;

import { describe, expect, it } from "vitest";

import { WORKFLOW_EVENT_TYPES } from "../domain/events.ts";
import type {
  ModelOverriddenEvent,
  RunCreatedEvent,
  RunInterruptedEvent,
  RunResumedEvent,
  RunSettledEvent,
  StepBoundEvent,
  StepSettledEvent,
  StepStartedEvent,
  WorkflowEventEnvelope,
  WorkflowEventType,
  WorkflowRunEvent,
} from "../domain/events.ts";
import type { WorkflowRunEvent as BarrelWorkflowRunEvent } from "../index.ts";

// ── 1. 联合本体双向锁（core 别名 ≡ 契约包 WorkflowEvent；信封与词表同锁）──
type _CoreProtocolEvent = AssertMutuallyAssignable<WorkflowRunEvent, ProtocolWorkflowEvent>;
type _CoreProtocolEnvelope = AssertMutuallyAssignable<WorkflowEventEnvelope, ProtocolWorkflowEventEnvelope>;
type _CoreProtocolEventType = AssertMutuallyAssignable<WorkflowEventType, ProtocolWorkflowEventType>;
type _CoreProtocolWordList = AssertMutuallyAssignable<
  WorkflowRunEvent["type"],
  (typeof PROTOCOL_WORKFLOW_EVENT_TYPES)[number]
>;

// ── 2. 8 个成员别名并集 ≡ 判别联合（别名漏成员 / 多成员即红）──
type _CoreMemberAliasUnion = AssertMutuallyAssignable<
  | RunCreatedEvent
  | StepStartedEvent
  | StepBoundEvent
  | StepSettledEvent
  | ModelOverriddenEvent
  | RunInterruptedEvent
  | RunResumedEvent
  | RunSettledEvent,
  WorkflowRunEvent
>;

// ── 3. 成员所在键集逐对锁（互赋值挡不住的洞：可选字段单侧改名/删除仍双向可赋值，
//       只有键集互等能拦——engine-manifest.test.ts 的字段键集配对锁同款理由）──
type _CoreProtocolKeyPairLock = [
  AssertMutuallyAssignable<keyof RunCreatedEvent, keyof Extract<ProtocolWorkflowEvent, { type: "run.created" }>>,
  AssertMutuallyAssignable<keyof StepStartedEvent, keyof Extract<ProtocolWorkflowEvent, { type: "step.started" }>>,
  AssertMutuallyAssignable<keyof StepBoundEvent, keyof Extract<ProtocolWorkflowEvent, { type: "step.bound" }>>,
  AssertMutuallyAssignable<keyof StepSettledEvent, keyof Extract<ProtocolWorkflowEvent, { type: "step.settled" }>>,
  AssertMutuallyAssignable<keyof ModelOverriddenEvent, keyof Extract<ProtocolWorkflowEvent, { type: "model.overridden" }>>,
  AssertMutuallyAssignable<keyof RunInterruptedEvent, keyof Extract<ProtocolWorkflowEvent, { type: "run.interrupted" }>>,
  AssertMutuallyAssignable<keyof RunResumedEvent, keyof Extract<ProtocolWorkflowEvent, { type: "run.resumed" }>>,
  AssertMutuallyAssignable<keyof RunSettledEvent, keyof Extract<ProtocolWorkflowEvent, { type: "run.settled" }>>,
];

// ── 4. barrel 出口锁（`./workflow` 子入口的公开类型面 = 同一联合，不可另生一份）──
type _BarrelEvent = AssertMutuallyAssignable<BarrelWorkflowRunEvent, WorkflowRunEvent>;

const _contractLock: [
  _CoreProtocolEvent,
  _CoreProtocolEnvelope,
  _CoreProtocolEventType,
  _CoreProtocolWordList,
  _CoreMemberAliasUnion,
  _CoreProtocolKeyPairLock,
  _BarrelEvent,
] = [true, true, true, true, true, [true, true, true, true, true, true, true, true], true];

/** 判别值全集（8 类；测试夹具，与两侧词表对账用）。 */
const EVENT_TYPE_FIXTURE: readonly WorkflowEventType[] = [
  "run.created",
  "step.started",
  "step.bound",
  "step.settled",
  "model.overridden",
  "run.interrupted",
  "run.resumed",
  "run.settled",
];

describe("workflow 事件契约闭包（core domain ↔ 契约包 workflow-contract）", () => {
  it("编译期闭包锁已消费（never 即编译失败）", () => {
    expect(_contractLock).toHaveLength(7);
  });

  it("事件词表两侧同一份（core 重导出不另写词表）且恰为 8 个判别值", () => {
    expect(WORKFLOW_EVENT_TYPES).toBe(PROTOCOL_WORKFLOW_EVENT_TYPES);
    expect([...WORKFLOW_EVENT_TYPES].sort()).toEqual([...EVENT_TYPE_FIXTURE].sort());
  });
});
