/**
 * workflow 领域事件（8 类；唯一持久事实 = append-only run log 的条目形状）。
 *
 * 设计 SSOT：docs/architecture/workflow-domain-redesign.md §3.2（事件表）、§4（状态机）。
 * 信封只有 `{ seq, ts, type, ...载荷 }`——无格式版本字段 v（D13）；seq 从 1 严格 +1。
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
  ExecutionOwner,
  InterruptReason,
  ModelSelection,
  RunSettledOutcome,
  SpillRef,
  StepKind,
  StepOutcomeEnvelope,
  StepSettledOutcome,
  TokenCounters,
  WorkflowRunSpec,
} from "./types.ts";

/** 8 类领域事件词表（判别联合的 type 值域单源）。 */
export { WORKFLOW_EVENT_TYPES } from "@zhushanwen/extension-protocol/workflow-contract";
export type { WorkflowEventType } from "@zhushanwen/extension-protocol/workflow-contract";

/** 事件信封公共头（无 v；seq 从 1 严格 +1）。 */
export interface WorkflowEventEnvelope { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  seq: number;
  ts: number;
}

/** 首事件：冻结 spec、建立 owner、初始化实体（status=running，steps 空）。 */
export type RunCreatedEvent = WorkflowEventEnvelope & {
  type: "run.created";
  runId: string;
  mainSessionId: string;
  owner: ExecutionOwner;
  spec: WorkflowRunSpec;
};

/**
 * 步骤开始：attempt=1 新建 step（stepIndex===当前步数）；attempt>1 必须是 frontier
 * 且 inputHash 与上一 attempt 相同（I5）。model 必填（I8 固化点）。
 */
export type StepStartedEvent = WorkflowEventEnvelope & {
  type: "step.started";
  stepIndex: number;
  kind: StepKind;
  attempt: number;
  name: string;
  phase?: string;
  inputHash: string;
  model: ModelSelection;
};

/**
 * 步骤绑定：子代理 record 创建/复用取得 subagentId 后、引擎 run 前落盘；只写未落定且
 * attempt 匹配的 step.subagentId（旧 attempt 迟到绑定 no-op，见 apply.ts）。
 */
export type StepBoundEvent = WorkflowEventEnvelope & {
  type: "step.bound";
  stepIndex: number;
  attempt: number;
  subagentId: string;
};

/** 步骤落定：必须匹配当前 (stepIndex, attempt) 且该步 running；outcome 仅 done | failed。 */
export type StepSettledEvent = WorkflowEventEnvelope & {
  type: "step.settled";
  stepIndex: number;
  attempt: number;
  outcome: StepSettledOutcome;
  result?: StepOutcomeEnvelope;
  spill?: SpillRef;
  subagentId?: string;
  usage?: TokenCounters;
};

/** run 级模型覆盖（整替；running / interrupted 均可写；只影响之后写入的 step.started）。 */
export type ModelOverriddenEvent = WorkflowEventEnvelope & {
  type: "model.overridden";
  model: ModelSelection;
};

/** 中断（stop / shutdown / tree / 崩溃收编）：清 owner，所有 running 步骤 → interrupted。 */
export type RunInterruptedEvent = WorkflowEventEnvelope & {
  type: "run.interrupted";
  reason: InterruptReason;
};

/** 续跑：status=running、更新 owner；已落定步骤回放，frontier 以 attempt+1 重派。 */
export type RunResumedEvent = WorkflowEventEnvelope & {
  type: "run.resumed";
  owner: ExecutionOwner;
};

/** 终局结算：status=outcome（终态）；清 owner；未终态步骤 → cancelled。 */
export type RunSettledEvent = WorkflowEventEnvelope & {
  type: "run.settled";
  outcome: RunSettledOutcome;
  result?: unknown;
  resultSpill?: SpillRef;
  error?: string;
};

/** 8 类领域事件判别联合（run log 单行条目形状）。 */
export type WorkflowRunEvent =
  | RunCreatedEvent
  | StepStartedEvent
  | StepBoundEvent
  | StepSettledEvent
  | ModelOverriddenEvent
  | RunInterruptedEvent
  | RunResumedEvent
  | RunSettledEvent;
