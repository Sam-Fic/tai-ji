
export const CORE_PACKAGE_VERSION = "6.0.1";


export {
  configureCore,
  getHostServices,
  DEFAULT_DATA_ROOT,
  type DiscoveryRoot,
  type HostServices,
} from "./core/host-services.ts";


export { getLogger, type CoreLogger, type LogLevel } from "./core/logger.ts";


export {
  configureNotifyDomain,
  type NotifyDomainPorts,
} from "./core/notify-ports.ts";


export type { AgentEvent, AgentOutcome } from "./execution/pi/types.ts";
export type { PiRunnerPort } from "./execution/pi/port.ts";

export type { ModelInfo } from "./execution/assembly/model-resolver.ts";
export type { SubagentStream } from "./execution/assembly/stream-sink.ts";


export { markAllSpawnedChildrenDead } from "./execution/pi/process/spawned-children.ts";


export {
  setLogAppendListener,
  notifyLogAppended,
} from "./execution/persistence/log-notify.ts";

export {
  markChildExitedInMirror,
} from "./execution/pi/process/spawned-children.ts";


export { isModelRef, parseModelSelector, type ParsedModelSelector } from "./shared/model-ref.ts";



export { CLOSED_REASONS, NEW_STOP_REASONS, TURN_TERMINAL_STOP_REASONS, STOP_REASONS, ReopenDeniedError } from "./execution/domain/subagent-types.ts";
export { DEFAULT_AGENT_NAME } from "./execution/domain/subagent-model.ts";
export { subagentSessionIdOf } from "./execution/domain/subagent-session-ref.ts";
export type { AgentEventLogEntry, BgResponse, CancelResponse, CloseResponse, DisplayItem, ForkFromResponse, ListResponse, MessageResponse, SubagentListItem, SubagentView, SubagentToolResult } from "./execution/assembly/types.ts";
export type { SubagentClosedReason, TurnOutcome, SubagentStatus, SubagentProjectedOutcome, SubagentReopenGeneration } from "./execution/domain/subagent-types.ts";
export type { SubagentState, ModelOverride } from "./execution/domain/subagent-model.ts";

export type {
  ChatSetModelReply,
  ModelSwitchTarget,
  SetModelReply,
} from "./execution/service/model-switch.ts";

export { ACCOUNTED_SET_MODEL_ERROR_CODES } from "./execution/service/model-switch.ts";


export {
  computeElapsedSeconds,
  deriveSettlementOutcome,
  getAllToolCalls,
  getFullText,
  projectSettlementOutcome,
  rebuildResult,
} from "./execution/persistence/subagent-execution.ts";


export { SubagentService } from "./execution/subagent-service.ts";
export {
  getSubagentService,
  setSubagentService,
  type SubagentServiceInit,
} from "./execution/service/service-bootstrap.ts";

export { notifyGateAllowsDelivery } from "./execution/subagent-service.ts";


export {
  buildNotifyId,
} from "./execution/notify/notifier.ts";
export {
  isExcludedReconcileRecord,
  isReconcileCandidateRecord,
  isReconcileNotifyCandidate,
  NOTIFY_RECONCILE_SCAN_LIMIT,
  runNotifyReconcileMaintenance,
} from "./execution/notify/notify-reconcile.ts";
export type {
  NotifyReconcileResult,
  NotifyReconcileSource,
  ReconcileNotifyFacts,
  ReconcileNotifyRecord,
} from "./execution/notify/notify-reconcile.ts";


export {
  ModelConfigService,
  getModelConfigService,
  setModelConfigService,
} from "./execution/assembly/model-config-service.ts";


export {
  assertModelInCatalog,
  type PiRegistryModelEntry,
  type ModelCatalogOptions,
  type ModelCatalogSource,
} from "./shared/model-catalog.ts";


export {
  scopedModelKey,
  assertModelWithinScoped,
  readScopedModels,
  getScopedModelsPath,
} from "./execution/assembly/scoped-models.ts";


export { readEffectiveModelTiers } from "./execution/assembly/model-tiers.ts";


export {
  IDENTITY_CUSTOM_TYPE,
  type SubagentIdentityData,
} from "./execution/persistence/session-reconstructor.ts";


export { bestEffort } from "./execution/assembly/best-effort.ts";

export {
  getOrCreateChannelRegistry,
  type UiChannelRegistry,
  type ChannelHandler,
} from "./execution/assembly/channel-registry-access.ts";
export { DialogGlobalQueue } from "./execution/ui/dialog-queue.ts";
export {
  cleanupEngineArtifacts,
  startEngineArtifactGcTimer,
} from "./execution/persistence/engine-artifact-gc.ts";
export { createUiRequestHandlerForMode } from "./execution/ui/ui-request-handler-factory.ts";
export { WorktreeManager } from "./execution/worktree/worktree-manager.ts";
export {
  createWorktreeCapability,
  type WorktreeCapability,
  type WorktreeCapabilityDeps,
} from "./execution/worktree/worktree-capability.ts";
export { SubprocessAgentRunner } from "./execution/assembly/subprocess-agent-runner.ts";


export {
  SubagentStore,
  type StatusFilter,
} from "./execution/persistence/subagent-store.ts";


export { SUBAGENT_RECORD_CUSTOM_TYPE } from "./execution/persistence/subagent-entry.ts";


export {
  SUBAGENT_RECORD_ENTRY_VERSION,
  classifySubagentEntryData,
  type SubagentRegisteredEntryData,
  type SubagentSettledEntryData,
} from "./execution/persistence/subagent-entry.ts";
export {
  createSubagentEventStream,
  foldSubagentEvents,
  INITIAL_RECORD_EVENT_FOLD_STATE,
  parseSubagentEventFileLine,
  isSubagentEventHeaderLine,
  subagentEventsPath,
  SUBAGENT_EVENTS_SUFFIX,
  type SubagentCreatedEvent,
  type SubagentEventStream,
  type SubagentEvent,
  type SubagentEventInput,
  type SubagentEventFoldState,
  type SubagentSettledEvent,
  applySubagentEvent,
} from "./execution/persistence/subagent-events.ts";

export {
  parentAgentSessionIdOf,
  sessionIdOfPiSessionFile,
  writeSubagentRoleBinding,
} from "./execution/persistence/agent-binding-sidecar.ts";

export {
  assertStatusProjection,
  checkSubagentStatusProjection,
  deriveSubagentStatusFromEvents,
  type StatusProjectionVerdict,
  type StatusProjectionTarget,
} from "./execution/domain/subagent-status-projection.ts";

export {
  readEventTail,
  splitCompleteLines,
  type EventLineParser,
  type EventTailChunk,
} from "./execution/persistence/event-tail.ts";

export { NotRegularFileError, openRegularFileSync } from "./shared/regular-file.ts";


export { AgentRegistry } from "./execution/assembly/agent-registry.ts";
export { parseAgentProfile } from "./execution/assembly/agent-registry.ts";


export { DirtyWorktreeError, ForkDepthExceededError } from "./execution/assembly/types.ts";


export {
  cancelHandler,
  closeHandler,
  endedMessageGuard,
  forkFromHandler,
  listHandler,
  messageHandler,
  recordToListItem,
  startHandler,
  type CancelHandlerResult,
  type CloseHandlerResult,
  type ForkFromHandlerResult,
  type ListHandlerResult,
  type MessageHandlerResult,
  type StartHandlerResult,
} from "./execution/assembly/subagent-actions-core.ts";


export { isProcessAlive } from "./execution/persistence/alive-store.ts";


export type { ConcurrencyPool } from "./execution/assembly/concurrency-pool.ts";


export { discoverAgents } from "./execution/assembly/agents-assembly.ts";


export type {
  AgentCallOpts,
  AgentResult,
  ExecutionTraceNode,
  ToolCallEntry,
  WorkerLogEntry,
} from "./shared/agent-call-types.ts";
export { SLUG_MAX_LENGTH } from "./shared/run-vocabulary.ts";
export { GROUP_MAX_MEMBERS } from "./shared/run-vocabulary.ts";

export {
  GROUP_ID_MAX_LENGTH,
  GROUP_ID_PATTERN,
  GROUP_COLLECT_PREFIX,
  GROUP_DONE_KEY_PREFIX,
  GROUP_DELIVERY_RULE,
  groupCollectId,
  groupDoneKey,
  groupFingerprint,
  isMemberSettled,
  isSkipStopReason,
  isGroupDue,
  memberFactKey,
  type MemberEdgeKind,
  type GroupMemberFacts,
} from "./execution/domain/group-types.ts";
export { assertValidGroupId } from "./execution/assembly/subagent-actions-core.ts";


export type { WorkflowScriptRegistry } from "./orchestration/models/workflow-script-registry.ts";
export { WorkflowScriptRegistryImpl } from "./orchestration/workflow-script-registry-impl.ts";

export {
  loadWorkflowScriptByPath,
  WorkflowScript,
} from "./orchestration/workflow-script-registry-impl.ts";

export {
  discoverWorkflows,
  getWorkflow,
  getWorkflowByPath,
  invalidateCache,
  loadWorkflows,
} from "./orchestration/config-loader.ts";
export type {
  CachedWorkflowMeta,
  WorkflowMeta,
  WorkflowScanConfig,
  WorkflowSource,
} from "./orchestration/config-loader.ts";


export { runRetentionMaintenanceSweep } from "./execution/persistence/run-state-evidence.ts";


export { ENV_ROOT_CWD } from "./execution/service/session-baselines.ts";

export { ENV_MAIN_SESSION_ID } from "./execution/service/session-baselines.ts";
export { getSubagentRecordsDir, getSubagentModelSwitchResultsDir, getSubagentMessageResultsDir } from "./execution/assembly/path-encoding.ts";


export {
  resolvePiWorkflowRunsDir,
  listWorkflowRunsDirs,
  setPiWorkflowMainSessionId,
  clearPiWorkflowMainSessionId,
  hasPiWorkflowMainSessionId,
} from "./execution/assembly/workflow-state-root.ts";


export { displayAgentName, displayWorkflowName } from "./shared/agent-ref.ts";
export {
  parseResourceMeta,
  parseResourceMetaDetailed,
} from "./shared/meta-parser.ts";
export { THINKING_ORDER } from "./shared/model-ref.ts";

export { GLOBAL_SLOT_KEYS, type GlobalSlotName } from "./shared/global-slots.ts";

export {
  assertSlugWithinLimit,
} from "./shared/entry-guards.ts";

export {
  conventionRootDirs,
  discoverResources,
  findWorkspaceRoot,
  getCachedFileContent,
  getCachedParsed,
  isTargetFile,
} from "./shared/resource-discovery.ts";
export type {
  DiscoveredResource,
  ResourceKind,
  ResourceSource,
  ScanConfig,
} from "./shared/resource-discovery.ts";
export { escapeXml, renderXmlSection } from "./shared/xml-injection.ts";
export { collapseToSingleLine } from "./shared/text-safety.ts";


export {
  AGENT_REF_EXT,
  normalizeRef,
  WORKFLOW_REF_EXT,
} from "./shared/agent-ref.ts";


export { normalizeWorkflowRef } from "./shared/agent-ref.ts";


export {
  formatAgentList,
  formatEmptyResourceList,
  formatModelList,
  formatModelTierList,
  formatWorkflowList,
  sortByCodepoint,
  summarizeDescription,
} from "./shared/injection-render.ts";
export type {
  AgentEntry,
  InvalidResource,
  ModelEntry,
  ModelTierEntry,
  ModelTierListFormatOptions,
  WorkflowEntry,
} from "./shared/injection-render.ts";

export {
  cleanupStaleTmpFiles,
  listStaleTmpFiles,
  parseAtomicTmpPath,
  writeAtomicFile,
  writeAtomicFileSync,
} from "./shared/atomic-write.ts";
export { boundedPrettySerialize } from "./shared/bounded-serialize.ts";
