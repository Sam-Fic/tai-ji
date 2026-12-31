/**
 * workflow 域（重做 next）barrel —— 仅导出契约面：domain/types、domain/events、
 * application/errors 三模块。
 *
 * 边界：sandbox 的 checkScriptStatic（./sandbox/static-check）与 WORKFLOW_FACADE_NAMES
 * （./sandbox/facade-names，名单唯一权威模块）经本 barrel 具名导出（供 hook 与宿主校验
 * 脚本复用同一份预检实现，避免 tsImport 深路径）；只用具名重导出——`export *` 无法文本枚举，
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
  WorkflowDispatchFrame,
  WorkflowStaticDag,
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
  StepBoundEvent,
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

// ── B2 纯函数领域规则（machine / apply / ids / ops / resumability / model / hash / replay / derive） ──

export { WORKFLOW_RUN_MACHINE, transitionRunStatus } from "./domain/machine.ts";
export type { WorkflowRunMachineState } from "./domain/machine.ts";
export { applyEvent, replayRun } from "./domain/apply.ts";
export { generateWorkflowRunId, isWorkflowRunId } from "./domain/ids.ts";
export { deriveOps } from "./domain/ops.ts";
export type { DeriveOpsInput } from "./domain/ops.ts";
export { inspectResumability } from "./domain/resumability.ts";
export type { ResumabilityFacts } from "./domain/resumability.ts";
export { effectiveModelForFrontier, resolveStepModel } from "./domain/model-resolve.ts";
export type { StepModelInput } from "./domain/model-resolve.ts";
export { agentInputHash, effectInputHash } from "./domain/input-hash.ts";
export {
  createReplayReleaseState,
  releaseReplayPrefix,
  replaySettleOrder,
} from "./domain/replay-order.ts";
export type { ReplayReleaseState } from "./domain/replay-order.ts";
export {
  addTokenCounters,
  createdAtOf,
  deriveElapsed,
  deriveStepCost,
  deriveStepDurationMs,
  deriveStepTotalTokens,
  deriveTerminal,
  deriveWorkflowName,
  sumSettledUsage,
} from "./domain/derive.ts";
export type { ModelPricing } from "./domain/derive.ts";

// ── B3 持久化 / ownership / 锁（工作线程沙箱原语留内部，不经 barrel 对外） ──

export {
  workflowRunLockPath,
  workflowRunLogPath,
  workflowRunsDir,
  workflowRunSpillDir,
  workflowActionRepliesDir,
  workflowActionReplyPath,
  encodeWorkflowModelArg,
  decodeWorkflowModelArg,
} from "./persistence/paths.ts";
export {
  RunLogStoreError,
  RunLogWriter,
  appendRunLogEvent,
  readRunLogEvents,
  readRunLogEventsWithBytes,
  repairRunLogTail,
} from "./persistence/run-log-store.ts";
export type { PendingRunLogEvent, RunLogStoreErrorKind } from "./persistence/run-log-store.ts";
export {
  SPILL_THRESHOLD_BYTES,
  maxSpillPart,
  parseSpillPart,
  readSpillEnvelope,
  resolveSpillRef,
  spillFileName,
  spillOutcomeEnvelope,
} from "./persistence/spill.ts";
export {
  classifyOwnerLiveness,
  currentExecutionOwner,
  isOwnerAlive,
  toOwnerAlive,
} from "./engine/ownership.ts";
export type { OwnerProbes } from "./engine/ownership.ts";
export { withRunLogLock } from "./engine/run-lock.ts";

// ── B4 写事务 / 引擎 / 服务 / effect 注册表 ──

export { RunRepository } from "./persistence/run-repository.ts";
export type {
  ReadRunResult,
  RegisteredRunActor,
  RunEventPublisherInput,
  RunMutationContext,
  RunMutationResult,
  RunRepositoryOptions,
} from "./persistence/run-repository.ts";
export { RunActor } from "./engine/run-actor.ts";
export type { ReplayContext, RunActorInit, TrackedCall } from "./engine/run-actor.ts";
export { WorkflowEngine } from "./engine/engine.ts";
export type { StartRunInput, WorkflowEngineOptions } from "./engine/engine.ts";
export type {
  AgentDispatchInput,
  AgentDispatchResult,
  AgentStepOpts,
  SettlementDeliveryInput,
  WorkflowPorts,
} from "./engine/ports.ts";
export { withRunLogLockAsync } from "./engine/run-lock.ts";
export { WorkflowService, mapWorkflowError } from "./application/workflow-service.ts";
export { checkScriptStatic, SCRIPT_STATIC_RULE_IDS } from "./sandbox/static-check.ts";
export { WORKFLOW_FACADE_NAMES } from "./sandbox/facade-names.ts";
export type { ScriptStaticRuleId, ScriptStaticViolation } from "./sandbox/static-check.ts";
export { deriveRunView } from "./application/run-view.ts";
export type { ModelPricingLookup, RunViewInput } from "./application/run-view.ts";
export { attributeInstances } from "./application/instance-attribution.ts";
export { parseStaticDag } from "./dag/parse-static-dag.ts";
export { parseWorkflowDag } from "./dag/workflow-dag-parser.ts";
export type { WorkflowDagParseResult } from "./dag/workflow-dag-parser.ts";
export {
  EffectHandlerError,
  createEffectRegistry,
  effectEnvelopeOfResult,
} from "./application/effect-registry.ts";
export type { EffectContext, EffectHandler, WorkflowEffectRegistry } from "./application/effect-registry.ts";
