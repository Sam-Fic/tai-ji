/**
 * Workflow2 trunk barrel（subagent-core 对扩展侧的唯一消费面）。
 *
 * 领域核心 / 存储 / 沙箱 / 引擎的公共出口。引擎中立：本 barrel 零 pi SDK /
 * 零宿主专属依赖（闭包红线 scripts/check-subagent-core-closure.mjs）。
 */

export {
  // 领域类型与词表
  RUN_OUTCOMES,
  LIFECYCLE_STATES,
  INTERRUPT_CAUSES,
  JournalCorruptedError,
  LegacyFormatError,
  isEventType,
  type WorkflowSettlementOutcome,
  type LifecycleState,
  type StepStatus,
  type RunLogLevel,
  type InterruptCause,
  type UsageSummary,
  type RunLogEntry,
  type Step,
  type PhaseOccurrence,
  type WorkflowRunSpec,
  type StepOutcomeEnvelope,
  type WorkflowRun,
  type WorkflowEventBase,
  type WorkflowEventType,
  type WorkflowRunEvent,
  type WorkflowRunSettlement,
} from "./domain/types.ts";
export {
  WORKFLOW_RUN_MACHINE,
  transitionLifecycle,
} from "./domain/machine.ts";
export { reduce, applyEvent } from "./domain/reduce.ts";
export { MAX_RUN_LOG_EVENTS, MAX_RUN_LOG_MESSAGE_CHARS } from "./domain/types.ts";
export { generateWorkflowRunId, isWorkflowRunId } from "./domain/ids.ts";
export {
  extractScriptOutcomeTag,
  buildNotifyFirstLine,
  outcomeToContractReason,
  computeRunOutcome,
  NON_CLEAN_REMINDER,
  type ScriptOutcomeTag,
} from "./domain/script-outcome.ts";
export { parseCallSiteSkeleton } from "./domain/skeleton.ts";
export type {
  BranchArm,
  BranchArmId,
  BranchRegion,
  CallSite,
  CallSiteKind,
  CallSiteSkeleton,
} from "./domain/skeleton-types.ts";
export { createCallSiteBinder, type CallSiteBinder } from "./domain/callsite-bind.ts";
export {
  workflowRunJournalPath,
  workflowRunLockPath,
  readJournalEvents,
  readJournalText,
  JournalWriter,
  RESULT_SPILL_THRESHOLD_BYTES,
  type PendingEvent,
} from "./storage/journal-store.ts";
export { assertNotLegacyRunOnly, listNewFormatRunIds, legacyRecordPath } from "./storage/legacy-guard.ts";
export { redactRunViewEcho } from "./storage/redact.ts";
export { SpillWriter, runArtifactsDir } from "./storage/spill.ts";
export { checkScriptStaticSafety, type SandboxStaticViolation } from "./sandbox/static-check.ts";
export { buildWorkerScript, type WorkerDataPayload } from "./sandbox/worker-script-builder.ts";
export { WorkflowWorkerHost, type WorkerOutboundMessage, type WorkerExitInfo } from "./sandbox/worker-host.ts";
export {
  Workflow2Engine,
  hasResidentWorkflowRun,
  setModelOnResidentWorkflowRun,
  Workflow2Error,
  isWorkflow2Error,
  type StartRunInput,
  type StartRunResult,
  type ResumeRunInput,
} from "./engine/engine.ts";
export type {
  AgentStepOpts,
  StepDispatchResult,
  Workflow2EnginePorts,
  RunSummaryRow,
  StepDetailRow,
} from "./engine/ports.ts";
export { envelopeOfDispatch } from "./engine/ports.ts";
export { ReplaySettleOrder } from "./engine/replay-order.ts";
export { acquireLock, acquireLockSync, type LockRelease } from "../shared/file-lock.ts";
export { writeAtomicFileSync } from "../shared/atomic-write.ts";
export { resolvePiWorkflowRunsDir } from "../execution/assembly/workflow-state-root.ts";
