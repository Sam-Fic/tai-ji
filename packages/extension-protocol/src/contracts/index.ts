import { ExtensionLogAgentsAssemblyContract as Contract1 } from "./agents-assembly__log"
import { ExtensionLogAskUserContract as Contract3 } from "./ask-user__log"
import { BackgroundBashContract as Contract4 } from "./background-bash"
import { ExtensionLogBaseToolEnhanceContract as Contract5 } from "./base-tool-enhance__log"
import { CacheProbeContract as Contract6 } from "./cache-probe"
import { ExtensionLogConfigLoaderContract as Contract7 } from "./config-loader__log"
import { DeliveryPortAckContract as Contract8 } from "./delivery-port-ack"
import { DeliveryPortOutboxContract as Contract9 } from "./delivery-port-outbox"
import { ExtensionLogEngineSdkEnvContract as Contract10 } from "./engine-sdk/env__log"
import { ExtensionLogEngineSdkSpawnContract as Contract11 } from "./engine-sdk/spawn__log"
import { GoalContextExceededContract as Contract12 } from "./goal-context-exceeded"
import { GoalContextContract as Contract13 } from "./goal-context"
import { GoalHistoryContract as Contract14 } from "./goal-history"
import { GoalStateContract as Contract15 } from "./goal-state"
import { GoalLogContract as Contract16 } from "./goal__log"
import { ExtensionLogInjectorContract as Contract17 } from "./injector__log"
import { ExtensionLogLlmSharedContract as Contract18 } from "./llm-shared__log"
import { ManagedSessionNotifyContract as Contract19 } from "./managed-session-notify"
import { ExtensionLogMemberReusePoolContract as Contract20 } from "./member-reuse-pool__log"
import { ExtensionLogMigrateConfigContract as Contract21 } from "./migrate-config__log"
import { ExtensionLogModelResolverContract as Contract22 } from "./model-resolver__log"
import { ExtensionLogModelConfigContract as Contract22b } from "./model-config__log"
import { ExtensionLogNetworkProxyContract as Contract23 } from "./network-proxy__log"
import { ExtensionLogPendingNotificationsContract as Contract24 } from "./pending-notifications__log"
import { PendingRegisterContract as Contract25 } from "./pending__register"
import { PendingUnregisterContract as Contract26 } from "./pending__unregister"
import { ExtensionLogPiCanvasContract as Contract27 } from "./pi-canvas__log"
import { ExtensionLogPiArtifactContract as Contract100 } from "./pi-artifact__log"
import { ExtensionLogPiDeliveryPortContract as Contract28 } from "./pi-delivery-port__log"
import { ExtensionLogPiEngineCliContract as Contract29 } from "./pi-engine-cli__log"
import { ExtensionLogPiEngineQueryContract as Contract30 } from "./pi-engine-query__log"
import { ExtensionLogPiEngineContract as Contract32 } from "./pi-engine__log"
import { ExtensionLogPiExecSkillsContract as Contract33 } from "./pi-exec-skills__log"
import { ExtensionLogPiHostContract as Contract35 } from "./pi-host__log"
import { ExtensionLogPiPermissionAstContract as Contract36 } from "./pi-permission/ast__log"
import { ExtensionLogPiPermissionContract as Contract37 } from "./pi-permission__log"
import { ExtensionLogPiPlanContract as Contract38 } from "./pi-plan__log"
import { PiRespawnNoticeContract as Contract39 } from "./pi-respawn-notice"
import { PiSchedulerDispatchedContract as Contract40 } from "./pi-scheduler__dispatched"
import { ExtensionLogPiSystemPromptTraceContract as Contract42 } from "./pi-system-prompt-trace__log"
import { PlanContextContract as Contract43 } from "./plan-context"
import { PlanStateContract as Contract44 } from "./plan-state"
import { ExtensionLogProviderAggregationContract as Contract45 } from "./provider-aggregation__log"
import { ExtensionLogProviderLiveSyncContract as Contract46 } from "./provider-live-sync__log"
import { QuotaWatchFinishedContract as Contract93 } from "./quota-watch__finished"
import { ExtensionLogRawMirrorContract as Contract47 } from "./raw-mirror__log"
import { ExtensionLogRecordEventsContract as Contract48 } from "./record-events__log"
import { RenameSessionContract as Contract49 } from "./rename-session"
import { ExtensionLogRenameSessionContract as Contract50 } from "./rename-session__log"
import { ExtensionLogRetryRulesContract as Contract51 } from "./retry-rules__log"
import { ExtensionLogRunEventLogContract as Contract53 } from "./run-event-log__log"
import { ExtensionLogRunStateEvidenceContract as Contract55 } from "./run-state-evidence__log"
import { ExtensionLogSchedulerContract as Contract56 } from "./scheduler__log"
import { ExtensionLogSessionManagerContract as Contract57 } from "./session-manager__log"
import { ExtensionLogSessionReaderContract as Contract58 } from "./session-reader__log"
import { ExtensionLogSessionRunnerContract as Contract59 } from "./session-runner__log"
import { SmartContextContract as Contract60 } from "./smart-context"
import { SmartContextFiredContract as Contract61 } from "./smart-context__fired"
import { ExtensionLogSmartContextContract as Contract62 } from "./smart-context__log"
import { StructuredOutputHookContract as Contract63 } from "./structured-output__hook"
import { StructuredOutputRetryReminderContract as Contract64 } from "./structured-output__retry-reminder"
import { SubagentBgNotifyAckContract as Contract65 } from "./subagent-bg-notify-ack"
import { SubagentBgNotifyLedgerContract as Contract66 } from "./subagent-bg-notify-ledger"
import { SubagentBgNotifyContract as Contract67 } from "./subagent-bg-notify"
import { SubagentGroupNotifyContract as Contract98 } from "./subagent-group-notify"
import { SubagentForkNoticeContract as Contract99 } from "./subagent-fork-notice"
import { SubagentDirectiveContract as Contract68 } from "./subagent-directive"
import { SubagentEngineChangedContract as Contract69 } from "./subagent-engine-changed"
import { SubagentIdentityContract as Contract70 } from "./subagent-identity"
import { SubagentEntryContract as Contract71 } from "./subagent-record"
import { ExtensionLogWorkflow2TrayContract as Contract97 } from "./workflow2-tray__log"
import { SubagentManifestInvalidStatusContract as Contract73 } from "./subagent__manifest-invalid-status"
import { SubagentManifestWriteFailedContract as Contract74 } from "./subagent__manifest-write-failed"
import { SubagentStateWriteFailedContract as Contract75 } from "./subagent__state-write-failed"
import { SubagentWorktreeRebuildConflictContract as Contract76 } from "./subagent__worktree-rebuild-conflict"
import { ExtensionLogSubagentsContract as Contract77 } from "./subagents__log"
import { ExtensionLogTaijiSystemPromptExtensionContract as Contract79 } from "./taiji-system-prompt-extension__log"
import { TaijiCurrentSystemPromptContract as Contract81 } from "./taiji__current-system-prompt"
import { TaijiSystemPromptContract as Contract83 } from "./taiji__system-prompt"
import { TodoContextContract as Contract84 } from "./todo-context"
import { ExtensionLogTodoContract as Contract85 } from "./todo__log"
import { UnifiedHooksToolErrorContract as Contract87 } from "./unified-hooks__tool-error"
import { WorkflowRecordContract as Contract88 } from "./workflow-record"
import { WorkflowResultContract as Contract89 } from "./workflow-result"
import { ZcodeImportCompactionContract as Contract92 } from "./zcode-import__compaction"
import { QuotaWatchHintContract as Contract94 } from "./quota-watch__hint"
import { CrossSessionSendContract as Contract95 } from "./session-manager-cross-send"
import { SkillNoticeContract as Contract96 } from "./skill-notice"

// Windows forbids these characters in filenames; customType identities keep their original spelling.
export function toContractFileName(customType: string): string {
  return customType.split('/').map((segment) => segment.replace(/[^A-Za-z0-9._-]/g, '__')).join('/') + '.ts'
}

export const CONTRACTS = {
  'agents-assembly:log': { ...Contract1, id: 'agents-assembly:log' },
  'ask-user:log': { ...Contract3, id: 'ask-user:log' },
  'background-bash': { ...Contract4, id: 'background-bash' },
  'base-tool-enhance:log': { ...Contract5, id: 'base-tool-enhance:log' },
  'cache-probe': { ...Contract6, id: 'cache-probe' },
  'config-loader:log': { ...Contract7, id: 'config-loader:log' },
  'delivery-port-ack': { ...Contract8, id: 'delivery-port-ack' },
  'delivery-port-outbox': { ...Contract9, id: 'delivery-port-outbox' },
  'engine-sdk/env:log': { ...Contract10, id: 'engine-sdk/env:log' },
  'engine-sdk/spawn:log': { ...Contract11, id: 'engine-sdk/spawn:log' },
  'goal-context-exceeded': { ...Contract12, id: 'goal-context-exceeded' },
  'goal-context': { ...Contract13, id: 'goal-context' },
  'goal-history': { ...Contract14, id: 'goal-history' },
  'goal-state': { ...Contract15, id: 'goal-state' },
  'goal:log': { ...Contract16, id: 'goal:log' },
  'injector:log': { ...Contract17, id: 'injector:log' },
  'llm-shared:log': { ...Contract18, id: 'llm-shared:log' },
  'managed-session-notify': { ...Contract19, id: 'managed-session-notify' },
  'member-reuse-pool:log': { ...Contract20, id: 'member-reuse-pool:log' },
  'migrate-config:log': { ...Contract21, id: 'migrate-config:log' },
  'model-resolver:log': { ...Contract22, id: 'model-resolver:log' },
  'model-config:log': { ...Contract22b, id: 'model-config:log' },
  'network-proxy:log': { ...Contract23, id: 'network-proxy:log' },
  'pending-notifications:log': { ...Contract24, id: 'pending-notifications:log' },
  'pending:register': { ...Contract25, id: 'pending:register' },
  'pending:unregister': { ...Contract26, id: 'pending:unregister' },
  'pi-canvas:log': { ...Contract27, id: 'pi-canvas:log' },
  'pi-artifact:log': { ...Contract100, id: 'pi-artifact:log' },
  'pi-delivery-port:log': { ...Contract28, id: 'pi-delivery-port:log' },
  'pi-engine-cli:log': { ...Contract29, id: 'pi-engine-cli:log' },
  'pi-engine-query:log': { ...Contract30, id: 'pi-engine-query:log' },
  'pi-engine:log': { ...Contract32, id: 'pi-engine:log' },
  'pi-exec-skills:log': { ...Contract33, id: 'pi-exec-skills:log' },
  'pi-host:log': { ...Contract35, id: 'pi-host:log' },
  'pi-permission/ast:log': { ...Contract36, id: 'pi-permission/ast:log' },
  'pi-permission:log': { ...Contract37, id: 'pi-permission:log' },
  'pi-plan:log': { ...Contract38, id: 'pi-plan:log' },
  'pi-respawn-notice': { ...Contract39, id: 'pi-respawn-notice' },
  'pi-scheduler:dispatched': { ...Contract40, id: 'pi-scheduler:dispatched' },
  'pi-system-prompt-trace:log': { ...Contract42, id: 'pi-system-prompt-trace:log' },
  'plan-context': { ...Contract43, id: 'plan-context' },
  'plan-state': { ...Contract44, id: 'plan-state' },
  'provider-aggregation:log': { ...Contract45, id: 'provider-aggregation:log' },
  'provider-live-sync:log': { ...Contract46, id: 'provider-live-sync:log' },
  'quota-watch:finished': { ...Contract93, id: 'quota-watch:finished' },
  'skill-notice': { ...Contract96, id: 'skill-notice' },
  'quota-watch:hint': { ...Contract94, id: 'quota-watch:hint' },
  'raw-mirror:log': { ...Contract47, id: 'raw-mirror:log' },
  'record-events:log': { ...Contract48, id: 'record-events:log' },
  'rename-session': { ...Contract49, id: 'rename-session' },
  'rename-session:log': { ...Contract50, id: 'rename-session:log' },
  'retry-rules:log': { ...Contract51, id: 'retry-rules:log' },
  'run-event-log:log': { ...Contract53, id: 'run-event-log:log' },
  'run-state-evidence:log': { ...Contract55, id: 'run-state-evidence:log' },
  'scheduler:log': { ...Contract56, id: 'scheduler:log' },
  'session-manager:log': { ...Contract57, id: 'session-manager:log' },
  'session-reader:log': { ...Contract58, id: 'session-reader:log' },
  'session-runner:log': { ...Contract59, id: 'session-runner:log' },
  'smart-context': { ...Contract60, id: 'smart-context' },
  'smart-context:fired': { ...Contract61, id: 'smart-context:fired' },
  'smart-context:log': { ...Contract62, id: 'smart-context:log' },
  'structured-output:hook': { ...Contract63, id: 'structured-output:hook' },
  'structured-output:retry-reminder': { ...Contract64, id: 'structured-output:retry-reminder' },
  'subagent-bg-notify-ack': { ...Contract65, id: 'subagent-bg-notify-ack' },
  'subagent-bg-notify-ledger': { ...Contract66, id: 'subagent-bg-notify-ledger' },
  'subagent-bg-notify': { ...Contract67, id: 'subagent-bg-notify' },
  'subagent-group-notify': { ...Contract98, id: 'subagent-group-notify' },
  'subagent-fork-notice': { ...Contract99, id: 'subagent-fork-notice' },
  'subagent-directive': { ...Contract68, id: 'subagent-directive' },
  'subagent-engine-changed': { ...Contract69, id: 'subagent-engine-changed' },
  'subagent-identity': { ...Contract70, id: 'subagent-identity' },
  'subagent-record': { ...Contract71, id: 'subagent-record' },
  'subagent:manifest-invalid-status': { ...Contract73, id: 'subagent:manifest-invalid-status' },
  'subagent:manifest-write-failed': { ...Contract74, id: 'subagent:manifest-write-failed' },
  'subagent:state-write-failed': { ...Contract75, id: 'subagent:state-write-failed' },
  'subagent:worktree-rebuild-conflict': { ...Contract76, id: 'subagent:worktree-rebuild-conflict' },
  'subagents:log': { ...Contract77, id: 'subagents:log' },
  'taiji-system-prompt-extension:log': { ...Contract79, id: 'taiji-system-prompt-extension:log' },
  'taiji:current-system-prompt': { ...Contract81, id: 'taiji:current-system-prompt' },
  'taiji:system-prompt': { ...Contract83, id: 'taiji:system-prompt' },
  'todo-context': { ...Contract84, id: 'todo-context' },
  'todo:log': { ...Contract85, id: 'todo:log' },
  'unified-hooks:tool-error': { ...Contract87, id: 'unified-hooks:tool-error' },
  'workflow-record': { ...Contract88, id: 'workflow-record' },
  'workflow-result': { ...Contract89, id: 'workflow-result' },
  // [E28 收口] 'workflow-state-link' 契约项已随生产面归零移除（workflow-record-entry
  // 读侧分类族拆除后零生产消费——session-reader 旧指针链已不识别该条目，wire 字面量
  // 只存于历史盘上数据，按解析词表纪律不再登记活性契约）。
  'workflow2-tools:log': { ...ContractW2_Workflow2Tools, id: 'workflow2-tools:log' },
  'workflow2-lifecycle:log': { ...ContractW2_Workflow2Lifecycle, id: 'workflow2-lifecycle:log' },
  'workflow2-commands:log': { ...ContractW2_Workflow2Commands, id: 'workflow2-commands:log' },
  'workflow2-tui:log': { ...ContractW2_Workflow2Tui, id: 'workflow2-tui:log' },
  'workflow2:log': { ...ContractW2_Workflow2, id: 'workflow2:log' },
  'zcode-import:compaction': { ...Contract92, id: 'zcode-import:compaction' },
  'session-manager:cross-session-send': { ...Contract95, id: 'session-manager:cross-session-send' },
  'workflow2-tray:log': { ...Contract97, id: 'workflow2-tray:log' },
  'workflow-next:log': { ...ContractWorkflowNext, id: 'workflow-next:log' },
  'workflow-next-commands:log': { ...ContractWorkflowNextCommands, id: 'workflow-next-commands:log' },
  'workflow-next-event-publisher:log': { ...ContractWorkflowNextEventPublisher, id: 'workflow-next-event-publisher:log' },
  'workflow-next-lifecycle:log': { ...ContractWorkflowNextLifecycle, id: 'workflow-next-lifecycle:log' },
  'workflow-next-tools:log': { ...ContractWorkflowNextTools, id: 'workflow-next-tools:log' },
  'workflow-next-tray:log': { ...ContractWorkflowNextTray, id: 'workflow-next-tray:log' },
} as const

export type ContractCustomType = keyof typeof CONTRACTS
export type ExtensionLogCustomType = Extract<ContractCustomType, `${string}:log`>
export type ExtensionLogName = ExtensionLogCustomType extends `${infer Name}:log` ? Name : never

// 断言纯核与完成通知轻量清单纳入登记表聚合图（contracts-index-sync 对账要求 contracts/
// 下全部非测试文件被 index 装载图覆盖——assert-core / complete-notify 此前仅被轻量层
// 子出口引用，不在本表装载图内即 file-unindexed）。经本表转出不影响轻量层：
// contracts-entry 直引 assert-core / complete-notify，不经本文件。
import { CompatContractViolation, assertDetails } from './assert-core'
import { COMPLETE_NOTIFY_CONTRACTS, COMPLETE_NOTIFY_CUSTOM_TYPES } from './complete-notify'
import type { CompleteNotifyContract } from './complete-notify'
import { ExtensionLogWorkflow2Contract as ContractW2_Workflow2 } from "./workflow2__log"
import { ExtensionLogWorkflow2CommandsContract as ContractW2_Workflow2Commands } from "./workflow2_commands__log"
import { ExtensionLogWorkflow2TuiContract as ContractW2_Workflow2Tui } from "./workflow2_tui__log"
import { ExtensionLogWorkflow2LifecycleContract as ContractW2_Workflow2Lifecycle } from "./workflow2_lifecycle__log"
import { ExtensionLogWorkflow2ToolsContract as ContractW2_Workflow2Tools } from "./workflow2_tools__log"
import { ExtensionLogWorkflowNextContract as ContractWorkflowNext } from "./workflow-next__log"
import { ExtensionLogWorkflowNextCommandsContract as ContractWorkflowNextCommands } from "./workflow-next_commands__log"
import { ExtensionLogWorkflowNextEventPublisherContract as ContractWorkflowNextEventPublisher } from "./workflow-next_event_publisher__log"
import { ExtensionLogWorkflowNextLifecycleContract as ContractWorkflowNextLifecycle } from "./workflow-next_lifecycle__log"
import { ExtensionLogWorkflowNextToolsContract as ContractWorkflowNextTools } from "./workflow-next_tools__log"
import { ExtensionLogWorkflowNextTrayContract as ContractWorkflowNextTray } from "./workflow-next_tray__log"
export { CompatContractViolation, assertDetails, COMPLETE_NOTIFY_CONTRACTS, COMPLETE_NOTIFY_CUSTOM_TYPES }
export { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE } from './session-manager-cross-send'
export type { CompleteNotifyContract }
