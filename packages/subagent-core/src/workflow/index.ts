/**
 * workflow 域（重做 next）barrel —— 仅导出契约面：domain/types、domain/events、
 * application/errors 三模块。
 *
 * 边界：sandbox/static-check 不经本 barrel 导出（其契约归独立模块，保证与静态检查
 * 组并行安全）；未来模块（machine / apply / ops / resumability / model-resolve /
 * engine / persistence）随批次逐批加入。只用具名重导出——`export *` 无法文本枚举，
 * 会被 scripts/check-core-dist-gate.mjs 门②（src↔dist 符号双向对账）拒收。
 *
 * IllegalTransitionError 刻意不在此导出（领域内部信号，应用边界统一映射成
 * WorkflowOpError，不向扩展 / UI 泄漏）。
 */

export {
  RUN_STATUSES,
  TERMINAL_RUN_STATUSES,
  STEP_KINDS,
  STEP_STATUSES,
  STEP_SETTLED_OUTCOMES,
  INTERRUPT_REASONS,
} from "./domain/types.ts";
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
  OwnerLiveness,
  OwnerAlive,
  TokenCounters,
  SpillRef,
  StepOutcomeEnvelope,
  Step,
  WorkflowRunSpec,
  WorkflowRun,
  RunOpDecision,
  RunOps,
  ResumabilityResult,
} from "./domain/types.ts";

export { WORKFLOW_EVENT_TYPES } from "./domain/events.ts";
export type {
  WorkflowEventEnvelope,
  WorkflowEventType,
  RunCreatedEvent,
  StepStartedEvent,
  StepSettledEvent,
  ModelOverriddenEvent,
  RunInterruptedEvent,
  RunResumedEvent,
  RunSettledEvent,
  WorkflowRunEvent,
} from "./domain/events.ts";

export { WORKFLOW_OP_ERROR_CODES, WORKFLOW_OP_ERROR_REASONS, WorkflowOpError } from "./application/errors.ts";
export type {
  WorkflowOpErrorCode,
  WorkflowOpErrorReason,
  WorkflowOpErrorDetail,
} from "./application/errors.ts";
