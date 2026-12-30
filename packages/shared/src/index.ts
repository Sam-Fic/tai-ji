export type {
  ClientMessageType, ClientMessage, ClientMessageMap,
  SetProviderData, ProviderModelRefreshReply,
  ServerMessageType, ServerMessage, ServerMessageMap, ServerMessageMapBase, ServerMessageUnion,
  // chat-log 方案 A（log-core 契约前移）：快照在飞块 / 拍批 delta 类型（core 折叠器与
  // renderer 消费方跨包具名消费）
  InflightBlock, InflightTool, InflightSnapshot, Delta, Progress,
  PathVersion, ConfirmedEntry, NoticeRecord, FileChangeRecord,
  ChatLogNoticeDiagnostics,
  ReplyPayloadMap,
  BashDispatchReceipt,
  BatchDeleteResult,
  RenameMode,
  RenameStyle,
  UiLocale,
  SystemPromptConfig,
  CommandSourceInfo,
  DefaultModelSource,
  WorktreeErrorCode, WorktreeUnknownErrorCode, WorktreeEnvelopeCode,
  // hook 否决类分类码（message.send / message.bash / delivery.submit blocked）：runtime 落码 +
  // core useChat toast 抑制判别跨包共用
  MessageBlockedCode,
  TerminalConfig, TerminalInstanceSummary, TerminalRoutingErrorCode, TerminalErrorCode, TerminalUnknownErrorCode, TerminalEnvelopeCode,
  SkillCacheScope, SkillCacheInvalidatedPayload,
  SessionTraceHeaderPayload, SessionTraceMalformedLine, SessionTraceSessionEndPayload,
  SessionViewSnapshot,
  // plugin headerAction 帧载荷（plugin-header-action-modal-points AP-1）
  HeaderActionUpdatePayload,
  // 插件 UI 快照（plugin.ui.snapshot 拉取 reply，ADR-0097 拉为主）——runtime store /
  // renderer bridge 跨包具名消费
  ViewSnapshotItem, PluginUiSnapshotPayload,
  // plugin 系下行帧类型全集成员类型（清单常量 PLUGIN_DOWNLINK_TYPES 在下方值导出段）
  PluginDownlinkType,
  // views.update 载荷可选 meta（composer-tray-protocol D7）：角标/状态/进度动态信息
  // （runtime views-api / plugin-sdk 跨包具名消费）
  PluginViewMeta,
  // plan 模式派生视图域（plan-state entry 派生视图 + 产物元数据，形状与 extension-protocol 同形）
  PlanDocMeta, PlanStateView,
  ConnectionTestResultRow,
  // delivery 域 DTO（投递所有权内核 D5/D7，u-contracts 定义 → u3a 收编根入口）：
  // session.delivery 帧条目 + 四 RPC 的 reply 具名类型。protocol.ts 内联引用其形状，
  // 跨包具名消费（core chat 域 / renderer 队列区）经本出口。
  DeliveryFrameEntry, DeliverySubmitReply, DeliveryCancelReply,
  DeliveryDrainReplyEntry, DeliveryDrainReply, DeliveryResyncReply,
  // delivery.peek / delivery.edit（chat-flow-consistency D6 队列区原位编辑）：reply 具名类型
  DeliveryPeekReply, DeliveryEditReply,
  // 消息撤回（message revoke，U3）：revokeMessage RPC 的错误码闭集 + reply 判别 union
  RevokeMessageErrorCode, SessionRevokeMessageReply,
  // 编辑重发（edit-resend）：editAndResend RPC 的 reply 判别 union（错误臂复用撤回六码闭集）
  SessionEditAndResendReply,
  // workflow 域重做（next，B5/G5-3）：session.workflowAction 动作词表 + 两条拉取 RPC 的
  // reply 具名类型（G5-4 renderer store / runtime queries 跨包消费；DTO 本体 SSOT =
  // workflow-next.ts，本行只登记 protocol 侧增量）
  WorkflowActionVerb, WorkflowNextListReply,
  // subagent.setModel 应答族：chat 两型判别 union（形状 SSOT = protocol.ts 具名类型段）
  SubagentSetModelReply, SubagentChatSetModelReply,
  SubagentSetModelEffectiveReply, SubagentSetModelRecordedReply,
  // 引擎默认模型族（engine-provider-unification D5）：setSubagentEngineDefaultModel 的
  // reply 具名类型 + per-engine 模型清单条目（core api 域 / settings UI 跨包具名消费）
  SubagentEngineDefaultModelMutationReply, SubagentEngineModelInfo,
  // 插件清单域（provider-plugin-access U5）：v2-plugins 清单条目 + listAvailable / catalog
  // reply 具名类型（runtime plugin-catalog service ↔ core plugin 域跨包具名消费）
  // ProviderInstancesCorruption = provider-instances 设计 R6：实例文件降级态定位信息（config.providers 帧
  // instancesCorruption；runtime store 产出、core settings 域透传、设置页损坏提示消费，跨包同一形状）
  PluginProviderFamilyMeta, PluginCatalogEntry, PluginListAvailableReply, PluginCatalogReply, ProviderInstancesCorruption,
  // provider-plugin-access D9（u-protocol 补登记）：plugin:event 广播载荷 + plugin.invoke
  // reply 信封（core plugin 域 invokePlugin/onPluginEvent 跨包具名消费）
  PluginEventPayload, PluginInvokeReply,
  // 两段式安装 reply（provider-plugin-access U4/U6）：确认卡知情面 + 提交结果
  //（core plugin 域 preparePluginInstall/confirmPluginInstall 跨包具名消费）
  PluginPrepareInstallReply, PluginConfirmInstallReply,
  // 版本下拉数据源 reply（core plugin 域 listPluginVersions 跨包具名消费）
  PluginListVersionsReply,
  // 连接目标快照 + project 写命令统一回执（connection-datasync-ssot u-foundation）：
  // 快照形状 = supervisor 生产（main/preload IPC 链）与 core 连接控制器消费跨包共用；
  // 命令回执 = runtime 写通道（u6a）与 renderer project store（u5）跨包共用
  RuntimeTargetSnapshot, ProjectCommandReply,
  // project.load 回执（connection-datasync-ssot u6a）：状态整表 + revision 水位——
  // core mock project 域 / renderer project store 首发命令 revision 来源，跨包共用
  ProjectLoadReply,
  // 派发模型档位域（model-tiers）：写请求 tiers 元素 + 读回三态 view（协议面形状；
  // 档位条目形状 SSOT 在 extension-protocol model-tiers 契约，runtime 写服务 / core
  // mock / renderer composable 跨包具名消费）
  ModelTierInput, ModelTiersView,
} from './protocol'
// 消息撤回（U3）：__taiji_nav__ 信令命令名常量——U4 runtime 编排跨包消费；
// 本文件对 protocol.ts 是显式 allowlist（非 export *），漏登记会使常量对下游不可达。
export { TAIJI_NAV_COMMAND } from './protocol'
// 编辑重发（edit-resend）：__taiji_nav__ label 闭集的「编辑」取值——runtime 编辑重发编排
// 跨包消费（同一 allowlist 纪律）。
export { TAIJI_NAV_LABEL_EDITED } from './protocol'
// plugin 系下行帧类型全集（wire SSOT 运行时可迭代投影，成员类型 PluginDownlinkType
// 在上方 type 块）——renderer 侧 bridge 对账测试取数源（plugin-downlink-contract）
export { PLUGIN_DOWNLINK_TYPES } from './protocol'
// ClientMessageType 全集运行时清单（协议 SSOT 可迭代投影）——runtime 路由对账测试
// 取数源（plugin.listVersions 漏登记 handles 事故后立的门禁，互锁注释见 protocol.ts）
export { CLIENT_MESSAGE_TYPES } from './protocol'
// subagent.setModel「记账已写」错误码分型词表（D3 缺陷七）：renderer badge 亮灯判定
// 的跨包消费常量（机制权威 = subagent-core model-switch.ts 处置表，词表扩位同批）。
export { SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES } from './protocol'
export type { SubagentSetModelAccountedErrorCode } from './protocol'
// hook 否决类分类码值常量（msg-pipeline-debloat D4-2 同族）：runtime 落码点 +
// core useChat 判别点统一引用，跨包禁止手抄字面量。
export { MESSAGE_BLOCKED_CODE } from './protocol'
// 重同步触发路径词表（chat-log T-c）：session.history / session.subscribe 请求体可选 reason 的
// 值域 SSOT + runtime 归一判别，core 调用点与 runtime handler 统一引用，禁手抄字面量。
export { RESYNC_REASONS, isResyncReason } from './protocol'
export type { ResyncReason } from './protocol'
// 挂起 UI 请求终结原因词表（extension:requestsInvalidated.reason 值域 SSOT）：runtime 发帧侧
// 引用成员，wire 类型 = 成员联合；核心/两壳统一经本出口消费，禁手抄字面量。
export { PENDING_UI_TERMINATION_REASONS, isPendingUiTerminationReason } from './protocol'
export type { PendingUiTerminationReason } from './protocol'
// 应答被 runtime 拒绝的两条错误码（extension.ui_response 受理失败归因词表 SSOT）：runtime
// 写侧与 @taiji/ui isUiResponseRejectedCode 读侧同引本表，跨层禁手抄字面量。
export { UI_RESPONSE_REJECTED_CODES, isUiResponseRejectedCode } from './protocol'
export type { UiResponseRejectedCode } from './protocol'
// worktree 默认基线哨兵 'auto'（C-comm-22）：renderer Settings 缺省值 + runtime
// DefaultBaseResolver 判别点统一引用，跨包禁止手抄字面量。
export { WORKTREE_AUTO_BASE_BRANCH } from './protocol'
// 消息撤回（U5，设计 D7）：撤回草稿还原纯函数族（剥标记 / 整批两层切条）——
// core useChat reply 消费侧跨包取用，同 allowlist 纪律。
export { stripDeliveryMarkers, restoreRevokedDraft } from './revoke-restore'
export type {
  MessageRole, MessageStatus, ToolCallStatus,
  ToolCall, ThinkingBlock, ContentBlockType, ContentBlock, Usage, Message,
  BlockChunks,
  FileChangeStatus, FileChange, ChangeSetStatus,
  CompactionSummary, BranchSummary,
  BgNotifyRecord, BgNotifyDetails,
  SubagentGroupNotifyDetails, SubagentGroupNotifyMember,
  BackgroundBashEndReason, BackgroundBashDetails,
  WorkflowResultOutcome, WorkflowResultNotify,
  SubagentDirectiveData,
  CrossSessionSendDetails,
  NoticeDisplayChannel,
  PiRespawnNoticeVariant,
  SendPromptReason,
} from './message'
export { parseSmartContextNoticeDetails, SMART_CONTEXT_NOTICE_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
export type { SmartContextNoticeDetails, SmartContextUserNoticeSource } from '@zhushanwen/extension-protocol'
export type { SkillNoticeReasonKind } from './message'
export { parseBgNotifyDetails, parseCrossSessionSendDetails, COMPLETE_NOTIFY_CUSTOM_TYPES, resolveNoticeDisplay, subagentDirectiveRowVisible, overrideSubagentDirectiveDisplay, SUBAGENT_DIRECTIVE_CUSTOM_TYPE, parseSubagentDirective, PI_RESPAWN_NOTICE_CUSTOM_TYPE, SKILL_NOTICE_CUSTOM_TYPE, SKILL_NOTICE_REASONS, parseRespawnNoticeVariant, parseBackgroundBashDetails, parseWorkflowResultNotify, parseQuotaWatchFinishedNotify, parseSubagentGroupNotifyDetails, DELIVERY_PREVIEW_MAX_CHARS, decodeNewlineEscapes, ASSISTANT_ERROR_FALLBACK_TEXT, joinBlockChunks, parseManagedSessionNotify } from './message'
// w21 pi-entry：pi session entry wire 类型（runtime 实时重构 ↔ core reducer ↔ protocol payload 三方共用）
export type {
  PiEntry, PiEntryBase, PiMessageEntry, PiMessageBody,
  PiModelChangeEntry, PiCustomEntry, PiLabelEntry, PiCompactionEntry, PiBranchSummaryEntry,
  PiCustomMessageEntry, PiToolCallEntryForm, PiContextEditEntry,
} from './pi-entry'
export type { Segment } from './segments'
export { segmentsToText, textToSegments, segmentsToPrompt, normalizeContent, normalizeSegmentOrder, needsBoundarySpace } from './segments'
export type { SegmentsMetadataFile, SegmentsMetadataEntry } from './message-metadata'
// [消息域重构] sidecar 条目身份解析单点（先 messageId 后旧键只读回落）——runtime
// attachment-store 去重判定消费（L1 落地时补 barrel 导出）
export { segmentsEntryMessageId } from './message-metadata'
export type {
  SessionStatus, SessionSummary, SessionGroup, SessionSurface,
} from './session'
// 会话列表行谓词单源（E 程序 G8/M3）：deriveSessionListStatus / isSessionListRunning /
// hasSessionBackgroundWork / hasPendingUiAsk / isSubagentRunning /
// sessionSummaryEquals —— runtime
// publisher、core、双壳共同 import 防副本漂移；规则本体见模块头注释，副本拦截 =
// scripts/check-session-predicate-single-source.mjs。
export {
  deriveSessionListStatus, isSessionListRunning, hasSessionBackgroundWork, hasPendingUiAsk,
  isSubagentRunning, sessionSummaryEquals,
} from './session-list-predicates'
export type { SessionListOutcome } from './session-list-predicates'
// session 归档域共享契约（session-archive 设计 §7 D3 簿记 schema + D5 RPC 消息，
// 实施计划 u-foundation：ArchiveSummary / 簿记 schema 与解析校验 / 三 RPC payload /
// 错误码词表——runtime ArchiveService、renderer 归档视图、session-reader 三端共同
// import 防止裁量漂移；纯类型/常量/纯函数无 node 依赖，barrel 安全）。
export type {
  ArchiveLedgerStatus,
  ArchiveSummaryTurn,
  ArchiveConversationSummary,
  ArchiveLedgerStaging,
  ArchiveLedgerArchived,
  ArchiveLedger,
  ArchiveLedgerParseResult,
  ArchiveSummary,
  ArchiveErrorCode,
  SessionArchiveRequest, SessionArchiveReply,
  SessionUnarchiveRequest, SessionUnarchiveReply,
  SessionPurgeArchiveRequest, SessionPurgeArchiveReply,
  SessionPurgeArchiveBatchRequest, SessionPurgeArchiveBatchReply,
  SessionPurgeBatchEntryResult,
  ConfigArchivesReply,
} from './archive'
export {
  ARCHIVE_LEDGER_STATUSES,
  ARCHIVE_LEDGER_STATUS_COVERAGE_LOCK,
  ARCHIVE_ERROR_CODES,
  ARCHIVE_ERROR_CODE_COVERAGE_LOCK,
  parseArchiveLedger,
} from './archive'
export type {
  ProviderStatus, ProviderInfo, BuiltinProviderTemplate, BuiltinOAuthConfig, ModelInfo,
  ProviderInstance, ProviderInstancesFile, DiscoveredModelDefinition,
  SkillInfo, AgentInfo,
  ScanSourceType, ScannedSkillInfo, ScannedAgentInfo,
  DiscoveryConfig, DiscoveryConfigV1, SkillDirConfig,
  ProviderId, ModelId,
  ProviderKind,
} from './provider'
// pi 凭据缺失判定词表 + 出站呈现映射（U3/AX5；C-comm-01 分层修复自 services
// session-model-control 上移：纯常量/纯函数无 node 依赖，barrel 安全；runtime
// 切换链分型与 infra 出站映射共用同一判定）
export {
  PI_CREDENTIAL_MISSING_PREFIX, PI_VIRTUAL_ROUTE_NO_CREDENTIALS_PATTERN,
  formatCredentialMissingPresentation, formatTurnErrorPresentation,
} from './provider'
// Provider 渠道标签原语（provider-instance-identity K3）：同名消歧标签单点产出——
// 设置页行名 / 路由页标签位 / 选择器分组标题共用，禁各消费点自拼 `name (id)` 串防跨表面漂移；
// 纯函数零 IO，barrel 安全
export { buildProviderLabelIndex, splitCompositeModelId } from './provider-label'
export type { CompositeModelIdParts, ProviderLabelRow } from './provider-label'
// 模型候选过滤/排序单源（provider/model 两级 enabled + scopedModels 白名单过滤与按序重排）：
// runtime aggregateModelsWithScoped 与 renderer 模型候选同调本函数；纯函数零 IO，barrel 安全
export { selectModelCandidates } from './model-candidates'
export type { ModelCandidate } from './model-candidates'
export { isOptionalField, isPlainRecord, isRecord } from './record-guards'
// 模型路由域（provider-aggregation U1 契约根：类型全集 + 校验/标记纯函数 SSOT；
// runtime store 写侧、路由页编排 U9、设置页 U5、选择器 U6、pi 路由扩展 U2 共同 import，
// 纯类型/常量/纯函数无 node 依赖，barrel 安全）
export type {
  AggregationRoutesVersion,
  AggregationTimeWindowTable,
  AggregationMemberConditionType,
  AggregationQuotaCondition,
  AggregationMember,
  AggregationSpecialDateMode,
  AggregationSpecialDate,
  AggregationRouteMode,
  AggregationRoute,
  AggregationRoutesFile,
  AggregationRoutesParseResult,
  AggregationErrorCode,
  AggregationProviderIdErrorCode,
  AggregationRouteValidationResult,
  AggregationDanglingReason,
  AggregationMemberIssue,
  AggregationValidModelIndex,
  AggregationRouteCard,
  AggregationRouteView,
  AggregationRouteSaved,
  AggregationRouteDeleted,
  AggregationQuotaFreshnessProbe,
  AggregationProviderRouteRef,
  AggregationProviderRouteRefs,
} from '@zhushanwen/extension-protocol/aggregation'
export {
  AGGREGATION_PROVIDER_ID,
  AGGREGATION_ROUTES_VERSION,
  AGGREGATION_MEMBER_CONDITION_TYPES,
  AGGREGATION_SPECIAL_DATE_MODES,
  AGGREGATION_ROUTE_MODES,
  AGGREGATION_ERROR_CODES,
  AGGREGATION_PROVIDER_ID_RESERVED,
  AGGREGATION_PROVIDER_ID_ERROR_CODES,
  AGGREGATION_DANGLING_REASONS,
  AGGREGATION_QUOTA_THRESHOLD_MAX,
  AGGREGATION_QUOTA_FRESHNESS_MS,
  ROUTE_ID_MAX_LENGTH,
  ROUTE_ID_PATTERN,
  TIME_WINDOW_DAYS,
  TIME_WINDOW_SLOTS_PER_DAY,
  emptyAggregationRoutesFile,
  parseAggregationRoutesSection,
  isValidRouteId,
  generateRouteIdFromName,
  validateAggregationRouteUpsert,
  annotateDanglingMembers,
  buildAggregationModelRef,
  isAggregationModelRef,
  aggregationRouteIdFromRef,
  collectOrphanAggregationRefs,
  collectProviderRouteRefs,
  isAggregationQuotaDataFresh,
} from '@zhushanwen/extension-protocol/aggregation'
// v1→v2 discovery.json 迁移纯函数（discovery-migrate.ts）
export { migrateDiscoveryV1ToV2 } from './discovery-migrate'
export type { ToolPermission, ThemeMode, ThemePreset } from './settings'
export type { PanelLeaf, WindowState } from './panel'
// LLM 重试配置域（类型 + D8 合法域常量 + 校验纯函数，renderer 表单与 runtime 写入侧共用）
export type { LlmRetryConfig, LlmRetryProviderConfig } from './llm-retry'
export { LLM_RETRY_DOMAIN, LLM_RETRY_TAIJI_DEFAULTS, validateLlmRetryConfig } from './llm-retry'
// LLM 重试规则域（subagent-observability §3.3.12：类型 + 校验 + 判定管线纯函数，SSOT；
// retry-rules extension bundle 自包含复制同语义实现时以本出口为准）
export type {
  RetryRuleDecision,
  RetryRuleMatch,
  RetryRuleMatchOperator,
  RetryRuleSource,
  RetryRuleVerdict,
  RetryableErrorRule,
  RetryRulesExtConfig,
  RetryRulesRemoteConfig,
  RetryRulesValidationResult,
  RetryRuleHttpStatusClass,
} from './retry-rules'
export {
  appendRetryMarker,
  DEFAULT_RETRY_RULES_EXT_CONFIG,
  evaluateRetryRules,
  extractJsonSegment,
  isDangerousRetryPattern,
  isRetryRulesExtConfig,
  isRetryRulesRemoteConfig,
  matchRetryRule,
  mergeRetryRules,
  RETRY_REWRITE_MARKER,
  RETRY_REWRITE_MARKER_PREFIX,
  RETRY_RULES_BASELINE,
  RETRY_RULES_DOMAIN,
  RETRY_RULE_HTTP_STATUS_CLASSES,
  RETRY_RULE_KINDS_BY_CLASS,
  RETRY_RULE_MATCH_OPERATORS,
  RETRY_RULE_VERDICTS,
  validateRetryRuleFields,
  validateRetryRuleList,
} from './retry-rules'
// 对话流提示行共享词表（chat-log T-b2：runtime notice 生产点与 core 投影规则同一份事实）
export {
  TRUNCATED_STOP_REASONS,
  buildNoticeFrame,
  nextNoticeKey,
  type ChatNoticeRecordPayload,
} from './chat-notice'
// LLM 网络代理域（llm-network-proxy 设计 §5 U1：类型 + 校验 + 匹配语义纯函数，SSOT；
// extension 侧 bundle 隔离复制同语义实现时以本出口为准）
export type {
  NetworkProxyConfig,
  NetworkProxyProtocol,
  NetworkProxyServer,
  NetworkProxyStats,
  NetworkProxyStatsRange,
  NetworkProxyTestResult,
  NetworkProxyTestStage,
  NetworkProxyValidationResult,
} from './network-proxy'
export {
  DEFAULT_NETWORK_PROXY_CONFIG,
  NETWORK_PROXY_PROTOCOLS,
  matchesHostPattern,
  normalizeHostname,
  validateNetworkProxyConfig,
} from './network-proxy'
// 套餐额度调用计数刷新阈值域（quota-call-refresh §G4：类型 + 边界常量，runtime 落盘校验与
// renderer monitor 计数热读同一份默认值，两侧不各自硬编码）
export type { QuotaCallRefreshConfig } from './quota-call-refresh'
export {
  QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT,
  QUOTA_CALL_REFRESH_THRESHOLD_MIN,
  QUOTA_CALL_REFRESH_THRESHOLD_MAX,
} from './quota-call-refresh'
// codemode 域 WS 协议契约（codemode 设计 D1/A1：开关命令对请求响应 + settings.json 损坏错误态形状，renderer 与 runtime 共用）
export type {
  CodemodeSettingsCorruption,
  CodemodeEnabledResult,
  CodemodeSetEnabledRequest,
  CodemodeSetEnabledResult,
} from './codemode'
// mcp 域 WS 协议契约（pi-mcp-management 设计：mcp.list/add/update/setEnabled/remove/test/testCancel 七命令 + 条目/徽标/损坏错误态形状，renderer 与 runtime 共用）
export type {
  McpExposureLevel,
  McpServerEntryValue,
  McpOauthConfig,
  McpServerEntry,
  McpConfigCorruption,
  McpListRequest,
  McpListResult,
  McpAddRequest,
  McpUpdateRequest,
  McpRemoveRequest,
  McpSetEnabledRequest,
  McpMutationResult,
  McpTestRequest,
  McpTestHandle,
  McpTestCancelRequest,
  McpTestCancelResult,
  McpTestResultEvent,
  McpProbeState,
  McpServerStatusBadge,
} from './mcp'
export * from './extension'
export * from './extension-features'
export * from './extension-aliases'
export * from './git'
export * from './plugin'

export { BASE_PORT, DEV_PORT_OFFSET, MAX_PORT, ENV_WHITELIST_PREFIXES, AMBIENT_ENV_NAMES, SUBAGENT_TOOL_NAMES, WORKFLOW_TOOL_NAMES, SUBAGENT_RECORD_CUSTOM_TYPE, PROVIDER_API_TYPES, KNOWN_PI_API_TYPES, SYSTEM_PROMPT_MAX_LENGTH, RENAME_INSTRUCTION_MAX_LENGTH, LIST_DIR_MAX_ENTRIES, ARTIFACT_TICKET_TTL_MS, ARTIFACT_MAX_RESPONSE_BYTES, HTML_CACHE_DOMAIN, PRESET_SKILL_DIRS, PRESET_AGENT_DIRS, PRESET_EXTENSION_DIRS, DEFAULT_DISCOVERY_CONFIG, IMAGE_LIMITS, MAX_WS_PAYLOAD_BYTES, IMAGE_RAW_SAFE_MAX_BYTES, IMAGE_RAW_SAFE_MAX_MB, FILE_READ_BINARY_MAX_BYTES, PLUGIN_NOTIFY_LIMITS, UI_TOAST_LIMITS, ENGINE_LAUNCH_ENV_KEYS, PRESET_FALLBACK_ENV_KEYS, DISCOVERY_AGENT_DIRS_ENV, MAX_SPEAK_CHARS, TTS_CACHE_MAX_FILES, TTS_CACHE_MAX_BYTES, NARROW_WINDOW_MAX_WIDTH_PX, DEFAULT_MIN_WINDOW_WIDTH_PX } from './constants'

export type { ProviderApiType } from './constants'
// 崩溃韧性共享契约 SSOT（实施计划 u-foundation：
// 出站帧检查阈值 D3 / 全量读预检阈值 D5 / 历史双预算 D4 / 日志保留期 D6-⑦）。
// 注意：readLogKeepDays 是 Node-only 函数（函数体访问 process.env）——本 barrel 被
// renderer（浏览器）整包 import，import 本身安全（constants.ts 模块顶层无 process 访问），
// 但 renderer 严禁调用（process 未定义 ReferenceError）；main / runtime 专用，
// 完整警示见 constants.ts 内 JSDoc。
export { OUTBOUND_FRAME_WARN_BYTES, OUTBOUND_FRAME_TRUNCATE_BYTES, PLUGIN_EVENT_PAYLOAD_MAX_BYTES, RING_BUDGET_BYTES, READ_PRECHECK_MAX_BYTES, BYTES_PER_MB, HISTORY_BUDGET, DEFAULT_LOG_KEEP_DAYS, readLogKeepDays, NOTICE_APPEND_TEXT_MAX_BYTES, NOTICE_APPEND_DETAILS_MAX_BYTES, NOTICE_APPEND_TOO_LARGE, NOTICE_APPEND_LOG_UNAVAILABLE, CHAT_LOG_SNAPSHOT_NOTICES_BUDGET_BYTES } from './constants'
// runtime 实例标识 env 名（connection-datasync-ssot §6.1：main spawn 注入方与
// runtime auth 应答读取方跨包共用，禁字面量分叉）。
export { RUNTIME_ID_ENV } from './constants'
// holder 进程生命周期 env 名族（SSOT，见 constants.ts JSDoc——main / holder / runtime
// 三方共用，禁字面量分叉）。
export { PI_HOLDER_SOCKET_ENV, APP_VERSION_ENV, PI_BINARY_SHA256_ENV, MAIN_PID_ENV, HOLDER_BUFFER_MAX_BYTES_ENV } from './constants'
// Electron IPC 通道名 SSOT（u-foundation：全量 invoke / 推送通道常量——preload 与
// main 两侧注册 import 消费，renderer 经 preload electronAPI 方法面间接使用）。
export {
  RENDERER_LOG, IMAGE_CACHE_WRITE, DEBUG_RUN_LOG_RETENTION, DIAGNOSTICS_EXPORT_BUNDLE, DIAGNOSTICS_HEAP_SAMPLE, SESSION_EXPORT_JSONL, LOCAL_FILE_READ, ARTIFACT_CACHE_PUT, ARTIFACT_LOOPBACK_URL,
  RUNTIME_PORT, RUNTIME_ERROR, RUNTIME_RESTARTING, RUNTIME_FAILED, GET_RUNTIME_START_ERROR, RUNTIME_RESTART,
  // 连接目标快照读口（connection-datasync-ssot §6.1，u1 同批接线 preload / renderer ipc）
  GET_RUNTIME_TARGET_SNAPSHOT,
  CREATE_WINDOW, GET_WINDOWS, FOCUS_WINDOW, WINDOW_LIST_UPDATED, WINDOW_MINIMIZE, WINDOW_TOGGLE_MAXIMIZE, WINDOW_TOGGLE_FULLSCREEN, WINDOW_IS_FULLSCREEN, WINDOW_CLOSE, FULLSCREEN_CHANGED, TERMINAL_FOCUS_CHANGED,
  PICK_DIRECTORY, PICK_FILE, OPEN_EXTERNAL, REVEAL_IN_FOLDER, GET_DATA_DIR,
  SHORTCUT, SHORTCUT_FORWARD,
  BROWSER_CREATE, BROWSER_NAVIGATE, BROWSER_HIDE, BROWSER_SHOW, BROWSER_FOCUS, BROWSER_SET_RECT, BROWSER_DESTROY, BROWSER_BACK, BROWSER_FORWARD, BROWSER_SET_ZOOM, BROWSER_GET_ZOOM, BROWSER_GET_SELECTION, BROWSER_OVERLAY_STATE, BROWSER_SHIELDS, BROWSER_FORWARD_KEYS, BROWSER_STATE,
  UPDATE_CHECK, UPDATE_DOWNLOAD, UPDATE_INSTALL, UPDATE_GET_PRELOADED, UPDATE_GET_LAUNCH_RESULT, PI_GET_GUIDANCE, PI_RETRY_SETUP, PI_GUIDANCE_CHANGED, UPDATE_GET_PROXY_CONFIG, UPDATE_SET_PROXY_CONFIG, UPDATE_TEST_PROXY, UPDATE_GET_PENDING, UPDATE_GET_SETTINGS, UPDATE_GET_COMPATIBLE_RESTART_CAPABILITY, UPDATE_SET_SETTINGS, UPDATE_OPEN_MANUAL_DIR, UPDATE_PROGRESS, UPDATE_ERROR,
  GET_REMOTE_ACCESS_INFO, ROTATE_REMOTE_ACCESS_TOKEN, SET_REMOTE_ACCESS_ENABLED, RL_GET_STATUS, RL_STATUS_UPDATED, RL_CONNECT, RL_DISCONNECT, RL_RESTART_RUNTIME, RL_DISCOVER, RL_DISCOVER_RESULT, RL_HOSTS_LIST, RL_HOSTS_SAVE, RL_HOSTS_REMOVE,
  SOUND_LIST, SOUND_PLAY,
  QUOTA_REFRESH_COOKIE,
  READ_FONT_BYTES,
} from './ipc-channels'
// local-file 源码读取通道 payload 类型（DetailPane 消费，C-comm-22 唯一类型源）+
// artifact:* 桌面缓存拉取链通道类型（remote-host-parity E9/E10：preload / renderer
// lib/ipc / main html-cache 三方共用同一形态声明）。
export type {
  LocalFileReadReason,
  LocalFileReadResult,
  ArtifactCachePutPayload,
  ArtifactCachePutResult,
  ArtifactCachePutFailureReason,
  ArtifactLoopbackUrlPayload,
  ArtifactLoopbackUrlResult,
} from './ipc-payloads'
// renderer-log 通道 payload 类型（u2：preload ElectronAPI 签名与 main
// handler 校验共用同一形态声明，防两端漂移；main 侧仍做运行时再校验，见 ipc-payloads.ts 头注释）。
export type { RendererErrorSource, RendererMemorySnapshot, RendererLogPayload } from './ipc-payloads'
// image-cache 落盘通道 payload 类型（u7 D6-⑨：core 编排层 / preload
// ElectronAPI 签名 / main handler 校验三方共用同一形态声明，防漂移）。
export type {
  ImageCacheWriteImage,
  ImageCacheWritePayload,
  ImageCacheWriteImageResult,
  ImageCacheWriteResult,
} from './ipc-payloads'
// debug:run-log-retention 通道返回类型（A9② 验收调试口：preload
// ElectronAPI 签名与 main handler 返回共用同一形态声明，防漂移）。
export type { DebugRunLogRetentionResult } from './ipc-payloads'
// diagnostics:export-bundle 通道契约（crash-forensics u3a：请求 payload / 三态返回类型 /
// 知情提示文案常量——main handler、preload ElectronAPI 与 u3b renderer 确认对话框三方共用）。
export {
  DIAGNOSTIC_EXPORT_PRIVACY_NOTICE,
  type DiagnosticExportBundlePayload,
  type DiagnosticExportSummary,
  type DiagnosticExportError,
  type DiagnosticExportBundleResult,
} from './ipc-payloads'
// session:export-jsonl 通道契约（请求 payload / 三态返回
// 类型——main handler、preload ElectronAPI 与 renderer 域函数三方共用同一形态声明，防漂移）。
export type {
  SessionJsonlExportPayload,
  SessionJsonlExportError,
  SessionJsonlExportResult,
} from './ipc-payloads'
// browser:shields 遮蔽面上报通道契约（display-containers §6.7：payload 形状 /
// ShieldFace 单项——preload ElectronAPI 签名、renderer ipc 封装与聚合上报、
// main display-gate 校验三方共用同一形态声明，防漂移）。
export type { ShieldRect, ShieldFace, ShieldsFacesPayload } from './ipc-payloads'
// browser:overlay-state 浮层开合/内容上报通道契约（display-containers §7.4：内容
// 种类闭集——core overlay 域、main display-gate 校验、preload ElectronAPI 签名与
// renderer ipc 封装四方共用同一词表，防漂移）。
export type { OverlayContentKind } from './ipc-payloads'
// browser:state view 状态推送载荷（display-containers W2：main 组装点 / preload
// ElectronAPI 签名 / renderer ipc 封装三方共用同一形态声明，防漂移）。
export type { BrowserFrameState } from './ipc-payloads'
// quota:refresh-cookie 通道契约（请求 payload / 返回类型——main quota handler、
// preload ElectronAPI 签名与 renderer 刷新入口三方共用同一形态声明，防漂移）。
export type { QuotaRefreshCookiePayload, QuotaRefreshCookieResult } from './ipc-payloads'
// font:read-bytes 通道契约（font-system §3.3 D10：请求 payload / 二态返回类型——main
// font handler、preload ElectronAPI 签名与 renderer FileFontSource 三方共用同一形态
// 声明，防漂移）。
export type { ReadFontBytesPayload, ReadFontBytesResult } from './ipc-payloads'
// font:read-bytes 重放失效 reason 字面量（font-system：main REASON_* 与 UI statusFor 映射的双侧同源常量）。
export { FONT_READ_REASON_NOT_FOUND, FONT_READ_REASON_UNREADABLE } from './ipc-payloads'
// renderer 堆采样上报（diagnostics:heap-sample 通道 payload：preload 签名 / main handler
// 运行时校验 / renderer heap-observer 三方共用，防漂移）。
export type { RendererHeapSample, RendererHeapSampleTrigger } from './ipc-payloads'
// 崩溃条目清单事件 Schema SSOT（docs/architecture/crash-forensics-and-watchdog.md §3.3 D1，
// 实施计划 u1a：layer/event/reason 枚举 + 字段集 + writer 接口——u1b runtime 与
// u1c main 两 writer 共用，禁止复制定义；纯类型/常量无 node 依赖，barrel 安全）。
export type {
  CrashLogLayer,
  MinidumpLayer,
  CrashRunLogEventName,
  CrashLogReason,
  CrashLogMemPressure,
  CrashLogSystemReport,
  MinidumpSummary,
  CrashRunLogEvent,
  CrashLogFileRole,
  CrashLogWriterOptions,
  CrashLogWriter,
} from './crash-log-schema'
export { CRASH_LOG_LAYERS, CRASH_LOG_EVENTS, CRASH_LOG_KNOWN_REASONS, MINIDUMP_LAYERS } from './crash-log-schema'
// 出站 env 契约 SSOT + 子进程 env 构建器（纯常量/纯函数无 node 依赖，renderer barrel 安全）。
// main 进程 safe-env 薄封装与 runtime infra/spawn-env.ts 门面均经此消费。
export type { BuildOutboundChildEnvOptions, SpawnEnvForwardEntry } from './spawn-env-contract'
export {
  SPAWN_ENV_OUTBOUND_DENY_LIST,
  SPAWN_ENV_FORWARD_REFERENCE,
  composeChildEnvBase,
  buildOutboundChildEnv,
} from './spawn-env-contract'
export { DEFAULT_PI_SYSTEM_PROMPT, DEFAULT_PI_SYSTEM_PROMPT_VERSION } from './pi-default-prompt'
// 推荐扩展列表 SSOT（runtime 读取，前端经 extension.recommended WS 拉取）
// 带类型断言：空 JSON [] 会被 TS 推断为 never[]，断言为 RecommendedExtension[] 保证未来追加条目时类型正确
import recommendedExtensionsRaw from './recommended-extensions.json'
import type { RecommendedExtension } from './extension'
const recommendedExtensions = recommendedExtensionsRaw as RecommendedExtension[]
export { recommendedExtensions }
// 强制安装扩展列表 SSOT（runtime boot 时自动安装+升级）
// 带类型断言：resolveJsonModule 对 JSON 字符串值宽化推断，断言只约束形状不约束值域
// ——tier 字段拼写错误编译期恒过（非编译期可捕获）；值域防线在 runtime 侧 boot 校验
// （组合根 exitIfMandatoryExtensionTierInvalid：非法 tier 列出违规条目后 fail-fast）。
import mandatoryExtensionsRaw from './mandatory-extensions.json'
import type { MandatoryExtension } from './extension'
const mandatoryExtensions = mandatoryExtensionsRaw as MandatoryExtension[]
export { mandatoryExtensions }
// 注意：paths.ts（getDataDir/getPiAgentDir）刻意不在此 barrel 导出。
// 它们依赖 node:os / node:path，而本 barrel 被 renderer（浏览器）整包 import。
// Node-only 消费方（main/runtime）从子路径 import：'@taiji/shared/paths'
export * from './file-tree'
// file:changed 失效提示帧载荷 DTO（realtime-file-refresh E1）：runtime 组合根构造、renderer 消费
export * from './file-changed'
// file.readBinary / readBinaryIfChanged 领域 DTO（remote-host-parity F18/F19/E14）：二进制字节读 reply 契约
export * from './file-binary'
// local-file:// 协议 URL 构造（浏览器安全纯函数；本体不进 paths.ts——见该模块 barrel 注释）
export * from './local-file-url'
export type { RecentWorkspaceRecord } from './workspace'
export type { Project, ProjectStoreState } from './project'
// 默认项目领域规则（connection-datasync-ssot §6.6① 归一化迁 runtime）：id 常量 + 工厂
// （makeDefaultProject）+ 谓词（isDefaultProjectOf）+ 归一化纯函数（normalizeProjectState）
// ——runtime ProjectStore / renderer project store / core mock 三方共用的单一登记处，
// 跨包禁止手抄副本（工厂/谓词/回退链副本收敛见 dmg-r2-2）。
export {
  DEFAULT_PROJECT_ID,
  makeDefaultProject,
  isDefaultProjectOf,
  normalizeProjectState,
} from './project'
// [subagent-observability §3.3.3⑤] FailureCause 族 = sdk 权威的 type-only re-export
// （subagent.ts 内转出口；wire 载体 = Subagent.lastTurn.failure，renderer 红点
// 判据与 u8 测试的数据源）。SubagentLastTurn = 轮回执事实快照契约（F4）。
export type {
  Subagent,
  SubagentStatus,
  SubagentModelSource,
  ClosedDisplayStatus,
  SubagentModelOverrideStatus,
  SubagentRecentEffectiveModel,
  SubagentLastTurn,
  FailureCause,
  FailureCauseClass,
  FailureRetryability,
  AgentUsageTotal,
} from './subagent'
// 远程访问配置契约 SSOT（remote-access.json：main 写入侧与 runtime 握手热读侧共用；
// 含 IPC 信封类型 RemoteAccessInfo，main/preload/renderer 三端共同 import；含无策略
// shape 谓词（main/runtime 双侧 shape 判据单源）；纯类型/常量/纯函数无 node 依赖，barrel 安全）。
export type { RemoteAccessConfig, RemoteAccessUrl, RemoteAccessInfo } from './remote-access'
export { REMOTE_ACCESS_FILENAME, REMOTE_TOKEN_HEX64, isRemoteAccessConfigShape } from './remote-access'
// 桌面端远程互连契约 SSOT（desktop-remote-connect 设计 M1 契约骨架——main/runtime/renderer
// 三条开发流共同 import；纯类型/常量/纯函数无 node 依赖，barrel 安全）。
export type { RuntimeHostInfo, RemoteLinkPhase, RemoteLinkFailureKind, RemoteLinkStatus, RemoteHostRecord, RemoteHostView, RemoteConnectParts, DiscoveredHost, RemoteDiscoverResult } from './remote-link'
export { REMOTE_PROTOCOL_VERSION, REMOTE_RESTART_EXIT_CODE, REMOTE_RESTART_FRAME_TYPE, REMOTE_RESTART_ACK_FRAME_TYPE, REMOTE_REMOTE_ACCESS_FRAME_TYPE, REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE, REMOTE_ACCESS_DETAIL_IN_FLIGHT, REMOTE_ACCESS_DETAIL_REVERTED_TO, HEALTH_BODY_MAX_BYTES, HEALTH_LAN_BOUND_APP_ID, REMOTE_HOST_MAX_LENGTH, REMOTE_LABEL_MAX_LENGTH, parseConnectionString, formatConnectionString, discoveredHostConnectable, discoveredHostNeedsUpgrade } from './remote-link'
// 导入会话 RPC 契约（pi / zcode 多源，runtime/renderer 两端共同 import；多源扩展见 docs/architecture/session-import-sources.md）
export type {
  ImportSourceKind, ImportWarning, ImportErrorCode,
  ImportDegradation, ImportDegradationSummary,
  ImportCandidatesRequest, ImportCandidatesReply, ImportCandidate, ImportCandidateDir,
  ImportRequest, ImportReply,
} from './import-session'
// 虚拟 session ID 工厂（subagent 三段式）——跨层协议级 key 约定 SSOT
export {
  SUBAGENT_PREFIX,
  subagentVirtualId,
  isSubagentVirtualId,
  extractSubagentId,
  extractMainSessionId,
  resolveVirtualSessionId,
} from './virtual-session-id'
// vid RPC 门（RPC command 入口统一拦截虚拟会话 id）——core transport request / renderer boot 共用
export {
  VID_RESOLVABLE_RPC,
  VID_RPC_REJECTED_CODE,
  VidRpcRejectedError,
  gateVidRpcSessionId,
} from './vid-rpc-gate'
// 终端实例编号格式谓词（`term:<sid>:<seq>`，terminal-multi-instance §0.5 P7 精确前缀口径）——
// runtime terminal-service / renderer terminal-instance-registry / core terminal-write-queue 三包共用 SSOT
export {
  TERMINAL_ID_ROOT,
  terminalIdPrefixOf,
  isTerminalIdOfSession,
  sessionIdOfTerminalId,
  seqOfTerminalId,
} from './terminal-id'
// Coding Plan 额度查询类型
export type {
  QuotaWindow,
  QuotaWins,
  NormalizedQuotaRow,
  ProviderQuotaFetcher,
  QuotaAuthKind,
  QuotaFetchFailureReason,
  QuotaFetchOutcome,
  QuotaFetcherConfig,
  QuotaParamNormalize,
  QuotaParamNormalizeResult,
  // 凭证来源与 configure payload（D3/§7.1，coding-plan-quota-config-ux）
  QuotaCredentialSource,
  QuotaConfigurePayload,
} from './quota-types'
export { extractQuotaWorkspaceId, mapLegacyWorkspaceParams, normalizeQuotaParamValue, normalizeCookieHeader, mergeCookieHeader, resolveQuotaCredentialSource, supportsExclusiveCredential, formatQuotaPct, QUOTA_PCT_DECIMALS } from './quota-types'
export type { QuotaPreset, QuotaParamSpec } from './quota-presets'
export { QUOTA_PRESETS, isQuotaPreset, matchQuotaPreset, resolveQuotaPresets } from './quota-presets'
// cookie 登录态刷新目标（quota:refresh-cookie 通道的导航信息 SSOT：main 隐藏窗口
// 刷新器与 renderer 入口判定共用，与 runtime baseline-fetchers 的请求解析规则分治）
export type { QuotaRefreshTarget, QuotaFetcherProviderLike } from './quota-refresh-targets'
export { QUOTA_REFRESH_TARGETS, getQuotaRefreshTarget, resolveQuotaFetcherId } from './quota-refresh-targets'
// 语音合成朗读（TTS）契约类型（ai-voice-tts 设计 §7.1/§7.3；协议载荷形状 SSOT，纯类型无 node 依赖）
export type {
  TtsProviderId,
  TtsErrorCode,
  PerModelCapabilities,
  FormOption,
  BaseUrlOption,
  NumberRange,
  TtsCapabilities,
  TtsFormModel,
  TtsConfig,
  InternalSpeechRequest,
  SanitizedTtsProviderState,
  SanitizedTtsConfig,
  TtsApiKeyInput,
} from './tts-types'
// 朗读文本清洗（D7 纯函数，renderer 发送前 + runtime 幂等兜底双端共用）
export { cleanTextForSpeech } from './speech-text'
// normalizeSubagentStatus 已下沉至 runtime（packages/runtime/src/services/session/subagent-status.ts，
// 单消费者归位）；shared 仅保留 runtime 归一层消费的 deriveClosedDisplay 展示派生。
// SUBAGENT_STATUS_ALL：枚举值全集（B3 护栏，renderer bucket 测试的全集覆盖矩阵数据源）。
// SUBAGENT_OUTCOME_PLACEHOLDER：③级占位文案（D6 三端锚点 SSOT 值，core 同值字面量 /
// runtime 钉子断言 / renderer 思考行判据的消费入口）。
// SUBAGENT_MODEL_SOURCE_ALL：SubagentModelSource 值全集（S-9 双侧对拍锚点——与
// subagent-core subagent-model.ts 的 SUBAGENT_MODEL_SOURCES 对拍，消费方 = core 对拍单测）。
// SUBAGENT_STOPPED_STOP_REASONS：「已停族」停因词表（G9/F21 composer 停发门单一源，
// 值域对齐 subagent-core SubagentStopReason 全枚举，消费方 = renderer isSubagentStopped）。
export { deriveClosedDisplay, SUBAGENT_STATUS_ALL, SUBAGENT_OUTCOME_PLACEHOLDER, SUBAGENT_MODEL_SOURCE_ALL, SUBAGENT_STOPPED_STOP_REASONS } from './subagent'
// workflow-result 完成通知的 reason 词表与运行时常量（消息域保留契约；旧 workflow 派生视图类型已删）
export type { WorkflowDoneReason } from './message'
export { WORKFLOW_DONE_REASON_ALL, WORKFLOW_DONE_REASON_COVERAGE_LOCK } from './message'
// pi-preset 用具名导出（S-SH-3）：避免 export * 导致的命名冲突与 tree-shaking 不友好。
// 所有 type / const / 运行时检查均显式列出，新增导出时同步在此登记。
export type {
  ToolMode,
  ExtensionMode,
  ThinkingLevel,
  PiLaunchPreset,
  PresetPromptConfig,
  PresetPromptSegment,
  PresetUsageEntry,
  PiPresetsFile,
  PresetExportPayload,
} from './pi-preset'
export {
  BUILTIN_TOOLS,
  BUILTIN_PRESET_IDS,
  DEFAULT_PRESETS,
  PI_THINKING_LEVELS,
  isPiLaunchPreset,
} from './pi-preset'
export type { UpdateSource, UpdateSourcePref, CompatDecision, CompatFace, CompatChainLink, CompatAnchor, CompatEntry, CompatEntrySkipped, CompatManifest, CompatVerdictSummary, CompatibleRestartCapability, PiGuidance, PiInterruptionLabel, LatestReleaseInfo, ReleaseAsset, UpdateStage, UpdateState, IProxyConfig, UpdateSettings, UpdateErrorPayload, ProxyTestResult, LaunchResultStatus, LaunchResult, UpdateCheckResult, UpdateInstallResult } from './update'
export { resolveLatestReleaseCompatDecision, resolvePiInterruptionLabel, releaseChangesPi } from './update'
export { LAUNCH_RESULT_STATUSES, UPDATE_STALE_RELEASE } from './update'
export type { UpdatePhase, UpdateTransitionEvent, UpdateProgress, UpdateErrorInfo, UpdateProgressFrame, UpdateActionReceipt, UpdateStatusSnapshotBase, UpdateStatusSnapshot, UpdateErrorSnapshot, UpdateCheckRequestPayload } from './update-domain'
export { UPDATE_STATUS_FRAME_TYPE, UPDATE_CHECK_FRAME_TYPE, UPDATE_DOWNLOAD_FRAME_TYPE, UPDATE_INSTALL_FRAME_TYPE, UPDATE_CLIENT_FRAME_TYPES, UPDATE_PROGRESS_FRAME_TYPE, UPDATE_ERROR_FRAME_TYPE, UPDATE_SERVER_FRAME_TYPES, UPDATE_PHASES, UPDATE_TRANSITION_EVENTS, UPDATE_PHASE_TRANSITIONS, UPDATE_PROGRESS_PHASES, applyUpdatePhaseTransition, isUpdateProgress, isUpdateStatusSnapshot, isUpdateErrorSnapshot, isUpdateProgressFrame, isUpdateActionReceipt, isUpdateCheckRequestPayload, isUpdateRpcRequestPayload } from './update-domain'
export type { B1UpdateMessageType, B1UpdateFrameDirection, B1UpdateAction, B1UpdateOutcome, B1UpdateResultRefKind, B1UpdateResultRef, B1UpdateCheckRequest, B1UpdateDownloadRequest, B1UpdateInstallRequest, B1UpdateInstallAccepted, B1UpdateProgressFrame, B1UpdateResultFrame, B1UpdateProxyHint, B1UpdateMessage } from './update-b1-ipc'
export { B1_UPDATE_CHECK_REQUEST_TYPE, B1_UPDATE_DOWNLOAD_REQUEST_TYPE, B1_UPDATE_INSTALL_REQUEST_TYPE, B1_UPDATE_INSTALL_ACCEPTED_TYPE, B1_UPDATE_RESULT_TYPE, B1_UPDATE_PROGRESS_TYPE, B1_UPDATE_PROXY_HINT_TYPE, B1_UPDATE_MESSAGE_TYPES, B1_UPDATE_FRAME_DIRECTIONS, B1_MAIN_TO_RUNTIME_MESSAGE_TYPES, B1_RUNTIME_TO_MAIN_MESSAGE_TYPES, B1_UPDATE_ACTIONS, B1_RESULT_ACTION_DIRECTIONS, B1_UPDATE_OUTCOMES, B1_UPDATE_RESULT_REF_KINDS, isB1UpdateCheckResult, isB1UpdateResultRef, isB1UpdateCheckRequest, isB1UpdateDownloadRequest, isB1UpdateInstallRequest, isB1UpdateInstallAccepted, isB1UpdateProgressFrame, isB1UpdateProxyHint, isB1UpdateResultFrame, isB1UpdateMessage } from './update-b1-ipc'
export { UPDATE_CHANNEL_SEMANTICS } from './ipc-channels'
// 用量统计类型（W1 数据层）
export type { UsageMetrics } from './usage-stats'
// 用量账本域出口（行格式五型 + 来源/引擎词表 + 分析 RPC 形状 + 分位口径；runtime 与 renderer 同源）
export * from './usage-ledger'
// Composer 生成指标类型 SSOT（帧 session.stats_update /
// RPC session.getGenStats 的 type→payload 登记在 protocol.ts，形状经 GenStatsFrame 引用防漂移）
export type { GenStatsDistribution, GenStatsSpeed, GenStatsCacheRatio, GenStatsCacheMiss, GenStatsTtft, GenStatsFrame } from './gen-stats'
// 迁移功能（从其他 agent 迁移配置）类型
export type {
  ProviderSource,
  AgentSource,
  SourceDetectResult,
  ProviderPreviewItem,
  ProviderPreviewOrphanItem,
  ProviderImportPreview,
  ProviderImportedItem,
  ProviderImportResult,
} from './migration'
// 系统提示音默认映射 SSOT（main + renderer 共享，纯数据/类型无 node 依赖）
export type { SoundPlatform, SoundKind } from './sound-defaults'
export { DEFAULT_SUCCESS_PLATFORM, DEFAULT_ERROR_PLATFORM, getDefaultSound } from './sound-defaults'
// composer 多 skill 注入的标记语法与预算估算 SSOT（D3/D6/D7；
// runtime 注入器、序列化/反解析、scripts 探针三方同源消费，纯文本语法层无 node 依赖）
export type { ParsedSkillMarker, ParsedSkillsBlock, SkillDataBlockRange } from './skill-marker'
export {
  SKILL_MARKER_TAG,
  SKILLS_BLOCK_TAG,
  SKILL_DATA_BLOCK_TAG,
  SKILL_FALLBACK_GUIDANCE,
  CONTEXT_WINDOW_RATIO,
  CJK_TOKENS_PER_CHAR,
  NON_CJK_CHARS_PER_TOKEN,
  CODE_DENSE_NON_CJK_RATIO,
  CODE_DENSE_NON_CJK_CHARS_PER_TOKEN,
  CJK_CHAR_RE,
  escapeSkillAttr,
  unescapeSkillAttr,
  buildSkillMarker,
  parseSkillMarkers,
  buildSkillsFallbackBlock,
  parseSkillsFallbackBlocks,
  buildSkillDataBlockExpansions,
  buildSkillDataBlockFallback,
  findSkillDataBlockRange,
  estimateTokens,
} from './skill-marker'
// runtime 自登记文件契约（runtime single-instance-guard 写 / supervisor port-discoverer 读，
// 唯一共享形状——两侧各自重声明会漂移，漂移后果 = 残留 runtime 占端口不被收割）
export { RUNTIME_INSTANCE_FILE } from './runtime-instance'
export type { RuntimeInstanceRecord } from './runtime-instance'
export { displayAgentName, displayWorkflowName } from './display-name'
// 插件视图归属作用域（provider-plugin-access U2 分区键泛化）：scope 联合 + scope 串
// 推导与 wire 形态检查——runtime 快照存储 / core 渲染缓存 / renderer bridge 三方共用
// 的跨包契约（type 与可执行函数同源单模块）。
export type { PluginViewScope, SessionViewScope, GlobalViewScope } from './plugin-view-scope'
export { pluginViewScopeKey, pluginViewScopeMountPrefix, pluginViewScopeFromWire } from './plugin-view-scope'
// session occupancy 域（chat-flow-consistency D1 契约根）：turn 相位值域 + 「回合进行中」
// 判定集合与函数（laneOf 投递判定 / 发送位形态与角标 / Alt+⏎ 分流 / 活动条 / 前端回合判定
// 统一引用）。形状 SSOT = ./session-occupancy，protocol.ts 的 'session.occupancy' 帧内联引用
// 其类型；SessionPhase/IDLE_SESSION_PHASE 随 D5 六行预测表退役自 core send-route.ts 迁入。
export type { SessionTurnPhase, ActiveTurnPhase, SessionPhase } from './session-occupancy'
export { ACTIVE_TURN_PHASES, isActiveTurnPhase, IDLE_SESSION_PHASE } from './session-occupancy'
// handoff 域（chat-flow-consistency U9 / 特殊流程 S2）：交接 prompt 固定模板常量——
// runtime 发送侧（handoff-prompt）与 core 派生侧（交接回合识别，apply-entry-convert）
// 同源引用，识别判定与发送值不漂移。措辞冻结约束见 ./handoff 头注。
export { HANDOFF_PROMPT_TEMPLATE } from './handoff'
// readiness 域（startup-readiness-and-current-state 设计 §7.1 能力契约层，u-m0 M0 契约期）：
// 跨进程能力枚举 + readiness 快照 + sessions 恢复进度通知载荷 + 契约封闭性白名单。
// 形状 SSOT = ./readiness；core 登记表 DataSourceDescriptor.requires 跨包引用
// RemoteCapability（设计 §7.4）。protocol.ts 的 runtime.readiness /
// runtime.readinessChanged / runtime.sessionsRecoveryProgress 三帧内联引用其类型。
export type {
  RemoteCapability,
  ReadinessProgress,
  ReadinessCapabilityEntry,
  ReadinessSnapshot,
  SessionsRecoveryProgressPayload,
} from './readiness'
export { READINESS_CAPABILITY_ENTRY_FIELDS, READINESS_SNAPSHOT_FIELDS } from './readiness'
// 平台能力契约域（多 OS 体验统一，ADR-0207）：平台词表 + 窗口外壳能力派生——
// renderer usePlatformChrome.getChromeCaps 与 main 窗口分支的共同契约；常量字段
// （nativeTrafficLights/inAppCornerRadius/dragStripRequired）承载裁决后的事实，
// 消费方禁写平台 if（门禁见 docs/architecture/cross-platform-divergences.md）。
export type { PlatformKind } from './platform-kind'
export type { ChromeCapabilities } from './platform-capabilities'
export { deriveChromeCapabilities } from './platform-capabilities'
export type {
  CompatPlatform,
  FsSemantics,
  CompatRestartCapabilities,
} from './fs-semantics'
export {
  COMPAT_PLATFORMS,
  COMPATIBLE_RESTART_CAPABILITIES,
  deriveFsSemantics,
  deriveCompatRestartCapabilities,
} from './fs-semantics'
export { PI_VERSION, PI_PLATFORM_MATRIX, piBinaryName, piPackageName, extractPiDist } from './pi-distribution'
export type { PiPlatform, PiArch, PiAssetAnchor, PiAssets } from './pi-distribution'
// 日志内插值压平（runtime / renderer 同口径单源，P4-2 / P5-6）：用户可控字符串进 console 前必过
export { sanitizeLogValue } from './log-sanitize'

// artifact 桥 / 发现 / 摘要（browser-safe 纯函数）
export * from './artifact-bridge'
export { MESSAGE_ID_UUID_SEGMENT, MESSAGE_ID_UUID_RE, MESSAGE_MARKER_PREFIX, MESSAGE_MARKER_SUFFIX, MESSAGE_MARKER_SEPARATOR, markerLiteral, appendMessageMarker, extractMessageId, stripMarkers, isMessageId } from './message-identity'
export { extractLastMessageId } from './message-identity-last'
// Provider 官网目录直拉域（类型 + per-provider 配置 SSOT + 解析/合并纯函数；runtime discovery
// 服务与设置页锁定 toggle 共用，覆盖语义矩阵全文见模块头注释）
export type {
  CatalogDiscoveryProfile,
  DiscoveredModel,
  ProviderDiscoveryConfig,
  InstanceModelEntryLike,
  DiscoveryMergeResult,
} from './provider-catalog-discovery'
export {
  PROVIDER_CATALOG_DISCOVERY,
  OPENDESIGN_DISCOVERY,
  DISCOVERY_TIER_MAPS,
  resolveTierMap,
  resolveDiscoveryConfig,
  resolveModelsEndpoint,
  discoveryAuthHeaderFor,
  isExcludedModelId,
  applyExclusions,
  parseCatalog,
  isUserLocked,
  buildDiscoveredEntry,
  mergeDiscoveryIntoInstance,
} from './provider-catalog-discovery'
