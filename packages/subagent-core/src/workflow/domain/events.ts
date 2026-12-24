/**
 * workflow 领域事件（8 类；唯一持久事实 = append-only run log 的条目形状）。
 *
 * 设计 SSOT：docs/architecture/workflow-domain-redesign.md §3.2（事件表）、§4（状态机）。
 * 信封只有 `{ seq, ts, type, ...载荷 }`——无格式版本字段 v（D13）；seq 从 1 严格 +1。
 *
 * 形状单源 = `@zhushanwen/extension-protocol/workflow-contract` 的 `WorkflowEvent`（wire 契约
 * 与 run log 条目本就是同一形状）：本文件只做重导出，并把 8 个成员名从判别联合 Extract 出来
 * 作为别名保留（既有消费方与 barrel 导出名不变）。为什么不再逐字段写一份：两处声明会静默
 * 分叉——字段加在契约侧时 core 侧按旧形状读写，类型层没有任何信号。互指派锁见
 * `src/workflow/__tests__/event-contract-closure.test.ts` 与 runtime 侧同款闭包锁。
 *
 * 载荷字段纪律（§3.2 逐条对齐）：
 * - `step.started.model` 必填（模型只在 step.started 固化，I8）；`step.started` 含
 *   kind / attempt / name / phase? / inputHash。
 * - `step.bound` 在成员派发拿到 subagentId 后、引擎 run 前固化 `(stepIndex, attempt, subagentId)`
 *   绑定（未落定 frontier 步的恢复折叠事实源，不依赖 step.settled 才落盘）。
 * - `step.settled.outcome` 仅 done | failed（step 的 cancelled 只由 run.settled 收敛
 *   产生，I6/I7）；失败信息在 result.error（Step 不另设 error 字段）。
 * - `run.interrupted.reason` 为 InterruptReason 稳定 token。
 * - `run.resumed` 只带 owner（无 replayCount / host / model——§8.3 已删）。
 * - `run.settled` outcome ∈ completed | failed | cancelled，附 result? / resultSpill? / error?。
 * 不设硬截断（D10/I9）。
 */

import type {
  WorkflowEvent,
  WorkflowEventEnvelope as ProtocolEventEnvelope,
} from "@zhushanwen/extension-protocol/workflow-contract";

/** 8 类领域事件词表（判别联合的 type 值域单源）。 */
export { WORKFLOW_EVENT_TYPES } from "@zhushanwen/extension-protocol/workflow-contract";
export type { WorkflowEventType } from "@zhushanwen/extension-protocol/workflow-contract";

/** 事件信封公共头（无 v；seq 从 1 严格 +1）。 */
export type WorkflowEventEnvelope = ProtocolEventEnvelope;

/** 首事件：冻结 spec、建立 owner、初始化实体（status=running，steps 空）。 */
export type RunCreatedEvent = Extract<WorkflowEvent, { type: "run.created" }>;

/** 步骤开始：attempt=1 新建 step；attempt>1 须 frontier 且 inputHash 与上一 attempt 相同（I5）。 */
export type StepStartedEvent = Extract<WorkflowEvent, { type: "step.started" }>;

/** 步骤绑定：子代理 record 取得 subagentId 后、引擎 run 前落盘（旧 attempt 迟到绑定 no-op）。 */
export type StepBoundEvent = Extract<WorkflowEvent, { type: "step.bound" }>;

/** 步骤落定：匹配当前 (stepIndex, attempt) 且该步 running；outcome 仅 done | failed。 */
export type StepSettledEvent = Extract<WorkflowEvent, { type: "step.settled" }>;

/** run 级模型覆盖（整替；只影响之后写入的 step.started）。 */
export type ModelOverriddenEvent = Extract<WorkflowEvent, { type: "model.overridden" }>;

/** 中断（stop / shutdown / tree / 崩溃收编）：清 owner，所有 running 步骤 → interrupted。 */
export type RunInterruptedEvent = Extract<WorkflowEvent, { type: "run.interrupted" }>;

/** 续跑：status=running、更新 owner；已落定步骤回放，frontier 以 attempt+1 重派。 */
export type RunResumedEvent = Extract<WorkflowEvent, { type: "run.resumed" }>;

/** 终局结算：status=outcome（终态）；清 owner；未终态步骤 → cancelled。 */
export type RunSettledEvent = Extract<WorkflowEvent, { type: "run.settled" }>;

/** 8 类领域事件判别联合（run log 单行条目形状）；= 契约包 `WorkflowEvent` 的别名。 */
export type WorkflowRunEvent = WorkflowEvent;
