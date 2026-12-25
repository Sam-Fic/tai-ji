/**
 * workflow 领域类型（run 聚合根 / 值对象 / 词表）。
 *
 * 设计 SSOT：docs/architecture/workflow-domain-redesign.md §2（领域建模）、§8（字段派生审计）。
 * 领域层零 IO：本文件只定字段与词表，不含实现逻辑（纯函数归 domain 其余模块）。
 *
 * 字段面纪律：只含 §8.1 存储字段与 §8.2 派生字段所需类型；§8.3 已删字段
 * （lifecycle/outcome 双字段、partially_succeeded、event.v、logs/logsTruncated、
 * settlement 副本、interruptCause、host、memberSubagentId、reuse/callSiteId/
 * displayScriptPath/declaredPhases/executionId、run 级 usageTotal 存储字段等）不得回加。
 * 不设任何硬截断常量（D10/I9：不设条数 / 字符上限，大结果走 spill 无损外置）。
 *
 * 错误码 / 原因词表单源 = @zhushanwen/extension-protocol/workflow-contract（core 经该
 * 子路径引用），本文件只引用不重定义。
 */

import type {
  ExecutionOwner,
  InterruptReason,
  ModelSelection,
  RunStatus,
  SpillRef,
  StepKind,
  StepOutcomeEnvelope,
  StepStatus,
  TokenCounters,
  WorkflowOpErrorCode,
  WorkflowOpErrorReason,
  WorkflowRunSpec,
} from "@zhushanwen/extension-protocol/workflow-contract";

// 词表与值对象的单源 = @zhushanwen/extension-protocol/workflow-contract（core 经子路径引用并重导出，禁两处各写一份）。
export {
  RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  STEP_KINDS,
  STEP_STATUSES,
  STEP_SETTLED_OUTCOMES,
  INTERRUPT_REASONS,
} from "@zhushanwen/extension-protocol/workflow-contract";
export type {
  RunStatus,
  TerminalRunStatus,
  RunSettledOutcome,
  StepKind,
  StepStatus,
  StepSettledOutcome,
  InterruptReason,
  ModelSelection,
  ExecutionOwner,
  OwnerAlive,
  TokenCounters,
  SpillRef,
  StepOutcomeEnvelope,
  WorkflowRunSpec,
} from "@zhushanwen/extension-protocol/workflow-contract";

/** owner 活性判定三态（isOwnerAlive 返回值；unknown = fail-closed 不猜测）。 */
export type OwnerLiveness = "alive" | "dead" | "unknown";

// ── 实体 ────────────────────────────────────────────────────────────────────

/** 步骤（脚本每次 agent() / effect() 调用一行；扁平，无 attempts 嵌套）。 */
export interface Step { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  stepIndex: number;
  kind: StepKind;
  attempt: number;
  name: string;
  phase?: string;
  inputHash: string;
  status: StepStatus;
  startedAt: number;
  settledAt?: number;
  /** 必填：模型只在 step.started 固化（I8），step 不存「未定模型」态。 */
  model: ModelSelection;
  /** 仅 kind=agent。 */
  subagentId?: string;
  result?: StepOutcomeEnvelope;
  spill?: SpillRef;
  usage?: TokenCounters;
}

/**
 * 聚合根 WorkflowRun（运行期内存实体；冷路径按事件流重放一次重建，不把折叠当领域概念）。
 * runId / mainSessionId 挂聚合根，不在 spec 内（D13）。
 */
export interface WorkflowRun { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  runId: string;
  mainSessionId: string;
  spec: WorkflowRunSpec;
  status: RunStatus;
  owner?: ExecutionOwner;
  /** run 级模型覆盖（后写整替）；只影响之后写入的 step.started。 */
  modelOverride?: ModelSelection;
  /** 最近一次 run.interrupted 的稳定 token；只写不删（resume / 终态保留最后值）。 */
  interruptedReason?: InterruptReason;
  /** 按 stepIndex 升序。 */
  steps: Step[];
  result?: unknown;
  resultSpill?: SpillRef;
  /** failed / cancelled 的原因（纯展示文本；机器判据用 detail.reason / 事件字段）。 */
  error?: string;
  /** 已应用的最高 seq（严格 +1 校验锚）。 */
  seq: number;
  /** 末事件时间（终态时即 run.settled 的 ts；elapsed 派生右锚）。 */
  lastEventTs: number;
}

// ── 派生形状（§8.2；ops / resumability 的返回契约） ──────────────────────────

/** 单个变更操作的裁决：allowed=false 时带拒绝 code 与 detail.reason。 */
export interface RunOpDecision { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  allowed: boolean;
  code?: WorkflowOpErrorCode;
  reason?: WorkflowOpErrorReason;
}

/** 变更操作裁决集（只覆盖 { stop, discard, resume, setModel }；status 是只读查询）。 */
export interface RunOps { // oe-exempt:20261221:framework:B1 跨层契约类型（单实现常态）
  stop: RunOpDecision;
  discard: RunOpDecision;
  resume: RunOpDecision;
  setModel: RunOpDecision;
}

/** 可续判定结果（inspectResumability 单函数产出；随视图下发，消费方不自行推导）。 */
export type ResumabilityResult =
  | { resumable: true }
  | { resumable: false; code: WorkflowOpErrorCode; reason?: WorkflowOpErrorReason };
