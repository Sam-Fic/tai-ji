// @zhushanwen/extension-protocol
// pi extension 跨层契约包：类型 + helper 函数 + 共享行为原语，零运行时依赖。
//
// 包结构：
// - core/                  通用协议层（所有 extension 共用：GuiComponent + 布局原语 + 传输编码 + 双模 widget helper）
// - extensions/            有运行时定制逻辑的 extension（marker + helper；子协议模块不在此逐名列举，
//                          唯一清单 = 本文件导出段各 `── ./extensions/<name>` 注释，防双副本漂移）
// - pending-entries        pending 事件流差集核心（纯算法，落盘形态语义）
// - background-task        base-tool-enhance 后台任务 registry.json 文件契约（src 平级文件）
//
// 含 node 内建依赖的后台任务行为原语（进程处置 / registry 文件 IO / output tail）
// 经独立子出口 `./background-task`（src/background-task-entry.ts）暴露，**不进
// index 桶出口**——renderer/core 等浏览器消费方结构性不触达 node 内建。
//
// contracts 域（CONTRACTS 双 schema 索引 + 产出点断言 + 单契约常量）同样经独立
// 子出口 `./contracts`（src/contracts-entry.ts）暴露，不进本桶——94 schema 模块
// 全量索引，进桶会把冷载成本传染给每个裸名消费方（含 @taiji/shared 全部消费者）。
// 例外：跨会话 custom_message 的 customType 常量从单契约文件直出（不经全索引），
// 供 runtime / UI / 扩展共用同一身份，schema 与断言仍只走 ./contracts 子出口。
//
// core 只保留结构性、中性的通用原语（card/stats-line/progress-bar/list-tree/
// columns/tab-bar/ansi-text）。特定 extension 的领域数据结构不进协议层——
// extension 用通用原语组合表达，形状太特殊时走 custom 通道。

// ── core：通用类型 ──
export type {
  GuiComponent,
  GuiComponentType,
  GuiComponentProps,
  GuiRenderResult,
  HostContainerAction,
  PlanDocMeta,
  PlanReviewComment,
  PlanReviewDecision,
  PlanReviewRequest,
  PlanReviewResponse,
  StatItem,
  TreeItem,
  TreeItemIcon,
  WidgetMeta,
  WidgetMetaSeverity,
  WidgetMetaStatus,
} from './core/types'

// ── core：通用常量 ──
export { PROTOCOL_VERSION } from './core/types'
export { WIDGET_META_STATUS_VALUES, WIDGET_META_SEVERITY_VALUES } from './core/types'
export { GUI_WIDGET_MARKER, PLAN_REVIEW_MARKER, PERMISSION_APPROVAL_TITLE } from './core/markers'

// ── core：通用 helper ──
export {
  isGuiCapable,
  isGuiComponent,
  isGuiRenderResult,
  guiResult,
  guiComponent,
  guiSetWidget,
  setWidgetDual,
  validateWidgetIconPaths,
  extractGui,
  firstContentText,
  readDetailsSummary,
  resultContentText,
  firstLine,
} from './core/helpers'
export type { DualWidgetContent, WidgetIconPathsValidation, WidgetIconPathsRejection } from './core/helpers'

// ── core：ctx 接口 ──
export type { GuiContext } from './core/gui-context'

// ── core：select+marker 通道 RPC 原语（D8：传输核 + 失败折叠契约 + 错误回包形状单源）──
export type { MarkerRpcResult, MarkerRpcOptions, ChannelErrorResult } from './core/select-rpc'
export { callMarkerRpc, isChannelErrorResult, formatChannelErrorText } from './core/select-rpc'

// ── ./extensions/ask-user：富交互解码契约（GUI 提问已迁统一表单协议 ui-form；askUserInteract 已退役，ASK_USER_MARKER 留作 legacy 帧识别随 D7 窗口末清理）──
export type { AskUserQuestion, AskUserOption, AskUserAnswers } from './extensions/ask-user/types'
export { ASK_USER_MARKER } from './extensions/ask-user/marker'
export {
  getAskUserAnswer,
  getAskUserOther,
  isAskUserQuestion,
} from './extensions/ask-user/helpers'

// ── ./extensions/scheduler：scheduler 任务契约 + 时间格式化（扩展与插件同源单实现；任务库
// 快照文件契约 store.ts 含 node:fs，走 `./scheduler-store` 独立子出口，不进本桶出口——
// 浏览器消费方结构性不触达 node 内建，先例 = background-task-entry。判形契约三符号
// （schema 版本常量 / 文件形状类型 / 形状校验函数）已移入零 node 依赖的 types.js，
// 经本桶出口供 @taiji/shared/execution 的 M0 scheduler 小域契约单源消费）──
export type {
  ScheduleSpec,
  TaskKind,
  TaskStatus,
  ScheduledTask,
  SchedulerExecutionRecord,
  SchedulerStoreFile,
} from './extensions/scheduler/types'
export {
  HISTORY_LIMIT,
  appendExecutionRecord,
  SCHEDULER_MODAL_VIEW_ID,
  SCHEDULER_STORE_SCHEMA_VERSION,
  isSchedulerStoreFile,
} from './extensions/scheduler/types'
export {
  MS_PER_DAY,
  MS_PER_HOUR,
  MS_PER_MINUTE,
  MS_PER_SECOND,
  formatDuration,
  formatSchedule,
  formatRelativeTime,
} from './extensions/scheduler/format'

// ── ./extensions/scheduler-create：scheduler 创建确认的共享资产（定制交互 helper 已随统一表单协议退役；ScheduleDraft/FormResult 类型 + 形状/时间折叠检查；实现在 extensions/universal/goal/src/scheduler——交互入口 uiFormInteract，runtime event-adapter 保留 legacy 分支至退役窗口）──
export type {
  ScheduleKind,
  ScheduleDraft,
  ScheduleFormResult,
} from './extensions/scheduler-create/types'
export { SCHEDULE_CREATE_MARKER } from './extensions/scheduler-create/marker'
export {
  isScheduleDraft,
  isScheduleFormResult,
  dateToOnceCron,
  onceCronToDate,
} from './extensions/scheduler-create/helpers'

// ── ./extensions/plan：plan 生命周期 wire 契约（枚举/derivePhase）+
// 审阅回传值域契约（D3①⑤/D9③：值域检查 + error envelope + selfReview 有界截断）+
// 旧 entry legacy 读取（D-B4-1：lifecycle/resumeHint 映射 + entry customType 常量单源）——
// 纯数据 + 纯函数零 pi 依赖，runtime（派生归一）/ renderer（呈现映射）消费；领域机器已迁
// pi-goal plan/machine.ts（8→5 收窄，单一写者纪律），wire 枚举不收窄（旧会话回放）──
export type {
  PlanLifecycleState,
  PlanPhase,
} from './extensions/plan/state-machine'
export {
  PLAN_LIFECYCLE_STATES,
  derivePhase,
} from './extensions/plan/state-machine'
export {
  CANVAS_REVIEWER_DISPATCH_SLOT_KEY,
  setCanvasReviewerDispatcher,
  readCanvasReviewerDispatcher,
  clearCanvasReviewerDispatcher,
} from './extensions/canvas/reviewer-dispatch-slot'
export type { PlanReviewResponseEnvelope } from './extensions/plan/review-contract'
export {
  PLAN_SELF_REVIEW_MAX_BYTES,
  truncateSelfReview,
  isPlanReviewRequest,
  isPlanReviewResponse,
  parsePlanReviewResponse,
} from './extensions/plan/review-contract'
export {
  PLAN_STATE_CUSTOM_TYPE,
  readLifecycleState,
  readResumeHint,
  readPlanDocMetas,
} from './extensions/plan/legacy-entries'

// ── ./extensions/ui-form：统一提问表单协议（plan / scheduler / ask-user 三方提问的统一入口：select 通道 + marker + 类型化问题集；设计 ui-presentation-protocol，ask-user / scheduler-create 两定制协议随 u5/u6 迁移退役）──
export type {
  FormQuestion,
  ChoiceQuestion,
  TextQuestion,
  ScheduleQuestion,
  FormOption,
  FormAnswers,
} from './extensions/ui-form/types'
export { UI_FORM_MARKER } from './extensions/ui-form/marker'
export { uiFormInteract } from './extensions/ui-form/helpers'
export type {
  UiFormInteractResult,
  UiFormInteractOptions,
} from './extensions/ui-form/helpers'
export { isFormQuestion, isFormAnswers } from './extensions/ui-form/guards'

// ── ./extensions/session-manager：agent-managed session 协议（select 通道 + marker；实现在 extensions/universal/session/src/manager）──
export type {
  SessionManagerAction,
  SessionManagerParams,
  SessionManagerCreateParams,
  SessionManagerSendParams,
  SessionManagerHistoryParams,
  SessionManagerStatusParams,
  SessionManagerListParams,
  SessionManagerAbortParams,
  SessionManagerDeleteParams,
  SessionManagerArchiveParams,
  SessionManagerWatchParams,
  SessionManagerManageParams,
  SessionManagerSetModelParams,
  SessionManagerCreateResult,
  SessionManagerSendResult,
  SessionManagerHistoryResult,
  SessionManagerStatusResult,
  SessionManagerListResult,
  SessionManagerSessionSummary,
  SessionManagerAbortResult,
  SessionManagerDeleteResult,
  SessionManagerArchiveResult,
  SessionManagerSetModelResult,
  SessionManagerErrorResult,
  SessionManagerWatchReason,
  SessionManagerWatchRespondPayload,
} from './extensions/session-manager/types'
export {
  isSessionManagerCreateParams,
  isSessionManagerSendParams,
  isSessionManagerHistoryParams,
  isSessionManagerStatusParams,
  isSessionManagerListParams,
  isSessionManagerAbortParams,
  isSessionManagerDeleteParams,
  isSessionManagerArchiveParams,
  isSessionManagerNotifyId,
  isSessionManagerWatchParams,
  isSessionManagerManageParams,
  isSessionManagerSetModelParams,
  isSessionManagerWatchRespondPayload,
} from './extensions/session-manager/types'
export { SESSION_MANAGER_MARKER, SESSION_MANAGER_ACTIONS } from './extensions/session-manager/marker'

// ── ./contracts/session-manager-cross-send：跨会话 agent 文本 custom_message 通道词表
// （SSOT 在契约文件；常量与 assertDetails 在根桶 re-export，schema 仍走 ./contracts 子出口）──
export { SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE, assertCrossSessionSendDetails } from './contracts/session-manager-cross-send'
export type { CrossSessionSend, CrossSessionSendProducer } from './contracts/session-manager-cross-send'

// ── ./extensions/subagent-log：运行日志事件推送协议（事件报告帧经 select 通道 + marker；
// 写侧实现在 extensions/universal/subagent-workflow host/log-reporter + subagent-core 落盘出口
// notifyLogAppended，读侧在 runtime event-adapter marker 路由 → session-records派生视图）──
export type {
  SubagentLogDomain,
  SubagentRunLogEvent,
  SubagentLogReport,
} from './extensions/subagent-log/types'
export {
  SUBAGENT_LOG_MARKER,
} from './extensions/subagent-log/marker'
export {
  LOG_REPORT_ACK,
  isSubagentLogReport,
  isLogReportAck,
} from './extensions/subagent-log/types'

// ── ./extensions/subagent-notify：subagent-workflow 通知通道词表（custom_message customType 单源：
// 写侧 = 壳 sendMessage / subagent-core notifier+ledger，读侧 = shared/runtime/core；
// 等值锁在壳 __tests__/contract.notify-custom-types.test.ts）──
export {
  WORKFLOW_RESULT_CUSTOM_TYPE,
  SUBAGENT_BG_NOTIFY_CUSTOM_TYPE,
  SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE,
  SUBAGENT_FORK_NOTICE_CUSTOM_TYPE,
  SUBAGENT_DIRECTIVE_CUSTOM_TYPE,
} from './extensions/subagent-notify/custom-types'

// ── ./extensions/smart-context：smart-context 通知通道词表（custom_message customType 单源：
// 写侧 = @zhushanwen/pi-smart-context 通知与后台压缩落盘信号，读侧 = runtime event-interpreter
// 落盘信号分诊；历史上扩展本地常量，runtime 分诊引入后收敛单源）──
export {
  SMART_CONTEXT_NOTICE_CUSTOM_TYPE,
  COMPACTION_ENTRY_APPENDED_SOURCE,
  parseCompactionPersistSignal,
} from './extensions/smart-context/notify-types'
export type { CompactionPersistSignal } from './extensions/smart-context/notify-types'
export { parseSmartContextNoticeDetails } from './extensions/smart-context/notify-types'
export type {
  SmartContextNoticeDetails,
  SmartContextUserNoticeSource,
} from './extensions/smart-context/notify-types'

// ── ./extensions/model-refresh：模型快照刷新内部命令名（单源：写侧 = provider-live-sync
// 注册 handler，读侧 = runtime SessionModelControl 按需触发；名字错配会静默双向失效）──
export { REFRESH_MODELS_COMMAND, REFRESH_MODELS_COMMAND_NAME } from './extensions/model-refresh'

// ── ./extensions/no-ask：no-ask 全托管模式共享契约（单源：谓词 slot / 孙进程 env 快照键 /
// 必停清单 / 拦截文案 / 无进展双阈值；消费方 = goal 装配 slot 与阈值判定，拦截点扩展读谓词与文案，goal 注入段派生清单）──
export type { NoAskSlotFn, NoAskDenyRule } from './extensions/no-ask'
export type { NormalizedGitCommand } from './extensions/no-ask-git'
export {
  NO_ASK_SLOT_KEY,
  TAIJI_AGENT_NO_ASK,
  deriveNoAskEffective,
  isNoAskActive,
  NO_ASK_DENY_RULES,
  NO_ASK_INTERCEPT_TEXT,
  NO_ASK_INTERCEPT_GUIDANCE,
  NO_PROGRESS_SOFT_LIMIT,
  NO_PROGRESS_HARD_LIMIT,
} from './extensions/no-ask'

// ── ./extensions/no-ask-git：必停判定的 git 命令归一化（纯函数；deny 基于（子命令, 参数）
// 而非原文相邻正则——全局选项插族/同效变体/别名两步链在归一化后等价判定；消费方 = permission 顶部门控）──
export { matchNoAskGitDeny, normalizeGitInvocation, tokenizeCommand } from './extensions/no-ask-git'

// ── ./system-notices：对话流系统消息登记表（规则即代码）──
// 写侧（各扩展 sendMessage / appendEntry）与读侧（runtime 分诊 / core 覆写 / ui 渲染）共用
// 同一张表：新增一条系统消息先登记，未登记的 customType 由
// scripts/check-system-notice-contract.mjs 在 pre-commit 拦截。字段语义与通道三分见
// registry.ts 文件头（代码即规范，无平行文档）。
export { SYSTEM_NOTICES, systemNoticeOf, systemNoticesOf, isDualReaderNotice } from './system-notices/registry'
export type {
  SystemNoticeRegistration,
  SystemNoticeEntry,
  SystemNoticeCustomType,
  SystemNoticeAudience,
  SystemNoticeChannel,
  SystemNoticeBody,
  SystemNoticeDedupe,
} from './system-notices/registry'

// [pi1-disposition-chat-flow D7①] plugin-bridge 协议段（marker/types/guards + 桶导出）
// 随 plugin-bridge 整体退役删除；select 通道原语（core/select-rpc.ts）为公共层保留。

// ── ./extensions/subagent-engine：引擎可发现性协议（engines.json 状态文件 + 引擎配置视图；实现在 extensions/universal/subagent-workflow + runtime RPC）──
export type {
  SubagentEnginesFile,
  SubagentEngineConfigView,
  SubagentEngineModelInfo,
} from './extensions/subagent-engine/contract'
export { SUBAGENTS_ENGINES_FILENAME } from './extensions/subagent-engine/contract'

// ── ./extensions/subagent-projection：subagent 投影判据单点（占用谓词 / 失败轮 / 失败分类
//    展示词——插件侧托盘 widget（subagent-workflow interface/gui/tray-widget.ts）与宿主
//    renderer（lib/subagent-bucket.ts re-export）同源消费；入参取两侧 record 形状（shared
//    `Subagent` / core `SubagentView`）
//    子集，本包不 import 两侧词表）──
export type { SubagentProjectionRecord, SubagentFailureLike } from './extensions/subagent-projection/predicates'
export {
  isRunningProjection,
  failedTurnOf,
  failureCauseLabel,
} from './extensions/subagent-projection/predicates'

// ── ./extensions/canvas：问题解决画布协议（U1 契约 SSOT：marker + 16 action 词表 +
// per-action × actor 权限矩阵 + 6 工具映射 + CanvasState/ReviewReport schema + 领域事件
// 词表 + 错误码表 + params 守卫；写侧 pi-canvas extension（extensions/taiji/canvas）与
// runtime CanvasService / renderer 视图三侧共用，对齐 session-manager 先例）──
export type {
  CanvasAction,
  CanvasActor,
  CanvasActionParams,
  CanvasMutateRequest,
  CanvasMarkerAction,
  CanvasMarkerParams,
  CanvasMarkerRequest,
  CanvasMutateReply,
  CanvasListReply,
  CanvasReadReply,
  CanvasCreateParams,
  CanvasGrowParams,
  CanvasGrowItem,
  CanvasPatchParams,
  CanvasDecideDirectionParams,
  CanvasSelectParams,
  CanvasTransitionParams,
  CanvasCommentParams,
  CanvasCommentRespondParams,
  CanvasReviewRequestParams,
  CanvasReviewEntryInput,
  CanvasReviewAppendParams,
  CanvasReviewResolveParams,
  CanvasConvergeCheckParams,
  CanvasExportParams,
  CanvasExportTarget,
  CanvasDispatchParams,
  CanvasReadParams,
  CanvasListParams,
  CanvasEnterParams,
} from './extensions/canvas/actions'
export {
  isCanvasMarkerRequest,
  isCanvasCreateParams,
  isCanvasGrowParams,
  isCanvasPatchParams,
  isCanvasDecideDirectionParams,
  isCanvasSelectParams,
  isCanvasTransitionParams,
  isCanvasCommentParams,
  isCanvasCommentRespondParams,
  isCanvasReviewRequestParams,
  isCanvasReviewAppendParams,
  isCanvasReviewResolveParams,
  isCanvasConvergeCheckParams,
  isCanvasExportParams,
  isCanvasDispatchParams,
  isCanvasReadParams,
  isCanvasListParams,
  isCanvasEnterParams,
  isArgumentMateriality,
  isArgumentPolarity,
} from './extensions/canvas/actions'
export type {
  CanvasNodeType,
  CanvasNodeLifecycle,
  CanvasEdgeType,
  ArgumentPolarity,
  ArgumentMateriality,
  SupportRating,
  CanvasNode,
  CanvasEdge,
  CanvasComment,
  CanvasDirectionDecision,
  ReviewDimension,
  ReviewSeverity,
  ReviewReportStatus,
  ReviewResolutionDisposition,
  ReviewEntry,
  ReviewReport,
  CanvasState,
  CanvasListEntry,
  CanvasEventType,
} from './extensions/canvas/state'
export {
  CANVAS_EVENT_TYPES,
  ACTION_EVENT_MAP,
} from './extensions/canvas/state'
export type { CanvasErrorCode, CanvasError } from './extensions/canvas/errors'
export {
  CANVAS_ERROR_CODES,
  CANVAS_ERROR_RECOVERY,
  canvasError,
} from './extensions/canvas/errors'
export type { CanvasToolName } from './extensions/canvas/matrix'
export {
  CANVAS_MARKER,
  CANVAS_ACTIONS,
  CANVAS_MARKER_ACTIONS,
} from './extensions/canvas/marker'
export {
  CANVAS_ACTOR_MATRIX,
  isActionAllowed,
  TOOL_ACTION_MAP,
  CANVAS_TOOL_NAMES,
  NON_TOOL_ACTIONS,
  toolOfAction,
  allToolActions,
  allCanvasActions,
} from './extensions/canvas/matrix'

// ── contracts：customType 双 schema 索引与产出点断言 ──
// 不在此桶出口——contracts/index.ts 全量急切 import 94 个 schema 模块组成 CONTRACTS
// 索引，进桶会把冷载成本传染给每个裸名消费方（含 @taiji/shared 全部消费者）。
// CONTRACTS / assert / 单契约常量统一经子出口 `./contracts`
// （contracts-entry.ts）暴露，消费方从该子出口 import。

// ── pending-entries 差集核心（pending 事件流落盘形态语义：register 去重 + unregister 抵消；纯算法零 node 依赖）──
export type {
  CollectPendingIdsOptions,
  MappedPendingStatus,
  PendingEntriesScan,
  PendingEntryEventView,
  PendingFieldsScan,
  ResolvedSettlementReason,
  SettlementReason,
} from './pending-entries'
export {
  PENDING_REGISTER_ENTRY_TYPE,
  PENDING_UNREGISTER_ENTRY_TYPE,
  PENDING_RESUMED_KEY,
  PENDING_RESUMED_LEGACY_KEY,
  classifyPendingEntryEvent,
  scanPendingEntries,
  scanPendingFields,
  applyPendingDiff,
  collectActivePendingIds,
  pendingBashTaskIdsOf,
  mapReasonToStatus,
  MAPPED_PENDING_STATUSES,
  SETTLEMENT_REASONS,
  resolveSettlementReason,
} from './pending-entries'

// ── background-task 协议（base-tool-enhance 后台任务 registry.json 契约；写侧实现在 extensions/universal/base-tool-enhance，收殓读侧在 runtime）──
// 行为原语（进程处置 / registry 文件 IO / output tail）不在此桶出口——经子出口
// `./background-task`（background-task-entry.ts）暴露，见文件头说明。
export type {
  BackgroundTaskState,
  BackgroundTaskEndReason,
  BackgroundTaskRegistryFile,
  BackgroundTaskRegistryEntry,
} from './background-task'
export {
  BACKGROUND_TASK_REGISTRY_FILENAME,
  BASE_TOOL_ENHANCE_DIRNAME,
  BACKGROUND_TASK_ID_PREFIX,
  BACKGROUND_TASK_REGISTRY_VERSION,
  BACKGROUND_TASK_STATES,
  MAX_TERMINAL_REGISTRY_ENTRIES,
  isActiveBackgroundTaskState,
  isTerminalBackgroundTaskState,
  isBackgroundTaskState,
  isBackgroundTaskRegistryEntry,
} from './background-task'

// ── background-task-query-slot 协议（活跃后台任务查询槽：bte 单例任务表 ↔ 消费方
// （structured-output 交付门禁）跨 extension 进程级通道；纯类型 + Symbol + Reflect，
// 无 node 内建依赖，进桶出口）──
export type {
  ActiveBackgroundTaskQuery,
  ActiveBackgroundTaskSummary,
  UnsettledBackgroundTaskSummary,
} from './background-task-query-slot'
export {
  BACKGROUND_TASK_QUERY_SLOT_KEY,
  setActiveBackgroundTaskQuery,
  getActiveBackgroundTaskQuery,
  _resetBackgroundTaskQueryForTest,
} from './background-task-query-slot'

// ── background-idle-config 协议（base-tool-enhance 空闲转后台阈值 idleBackgroundSec 跨层契约；配置权威在 extension，runtime 静默判定矩阵 T 公式消费同一实现）──
export {
  DEFAULT_IDLE_BACKGROUND_SEC,
  normalizeIdleBackgroundSec,
} from './background-idle-config'
export type { IdleBackgroundSecNormalization } from './background-idle-config'

// ── pi 会话 id 同域校验（零 node 内置依赖，四方正则一致性由 check-artifact-dir-formula-sync 域 11 守护；
// 供 universal 扩展直接经发布契约包消费，避免依赖 private 的 @taiji/shared）──
export { isPiSessionId } from './provider-store-paths'

// ── ./extensions/artifact：artifacts + preview + comment 基建契约模块 ──
export * from './extensions/artifact/index'
