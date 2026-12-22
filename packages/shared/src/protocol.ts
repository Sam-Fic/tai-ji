// Client → Runtime message types

import type { ProviderInfo, SkillInfo, AgentInfo, ModelInfo, SkillDirConfig, ScannedSkillInfo, ScannedAgentInfo, BuiltinProviderTemplate, ProviderId } from './provider'
// 模型路由域（provider-aggregation F2 契约前移）：形状 SSOT 在 ./aggregation，
// 本文件仅登记 type→payload 映射
import type {
  AggregationRoute,
  AggregationRouteDeleted,
  AggregationRouteSaved,
  AggregationRouteView,
} from '@zhushanwen/extension-protocol/aggregation'
import type { SessionGroup, SessionSummary, SessionStatus, SessionDataSource, SessionSurface } from './session'
import type { FileChange, ChangeSetStatus, Message } from './message'
// delivery 域帧 DTO（投递所有权内核 D7/ADR-0043）：segments 快照供草稿恢复
import type { Segment } from './segments'
// session occupancy 域（chat-flow-consistency D1 契约根）：turn 相位值域 SSOT，
// 形状与「回合进行中」判定集合 SSOT 在 ./session-occupancy
import type { SessionTurnPhase } from './session-occupancy'
import type { PiEntry, PiMessageEntry, PiToolCallEntryForm } from './pi-entry'
import type { DirListResult, FileNode } from './file-tree'
import type { FileChangedPayload } from './file-changed'
import type { FileReadBinaryIfChangedResult, FileReadBinaryResult } from './file-binary'
// 领域 DTO 已下沉到各自领域文件（E2 架构候选）：protocol.ts 仅保留 type→payload 映射 SSOT，
// 领域形状（ExtensionInfo / GitStatusResult / PluginInfo …）按领域就近归属。
import type { ExtensionInfo, RecommendedExtension, ExtensionInteractMethod, ExtensionUpgradeResult } from './extension'
import type { ProjectStoreState } from './project'
import type { GitStatusResult } from './git'
import type { PluginInfo } from './plugin'
import type { RecentWorkspaceRecord } from './workspace'
import type { LlmRetryConfig } from './llm-retry'
import type { RuntimeHostInfo, RemoteLinkStatus } from './remote-link'
// 重试规则域（subagent-observability §3.3.12）：形状 SSOT 在 ./retry-rules，本文件仅登记
// type→payload 映射
import type { RetryableErrorRule } from './retry-rules'
// 派发模型档位域（model-tiers）：档位条目形状 SSOT 在 @zhushanwen/extension-protocol/model-tiers
// （契约纯模块，D2 裁决零依赖；写侧校验/读侧三态/展开同在彼处），本文件仅登记协议面
// view 形状与 type→payload 映射
import type { ModelTier } from '@zhushanwen/extension-protocol/model-tiers'
// 网络代理域（llm-network-proxy 设计 §3.1/§5 U1）：形状 SSOT 在 ./network-proxy，
// 本文件仅登记 type→payload 映射
import type {
  NetworkProxyConfig,
  NetworkProxyStats,
  NetworkProxyStatsRange,
  NetworkProxyTestResult,
} from './network-proxy'
// 套餐额度调用计数刷新阈值域（quota-call-refresh 设计 §G4）：形状 SSOT 在
// ./quota-call-refresh，本文件仅登记 type→payload 映射
import type { QuotaCallRefreshConfig } from './quota-call-refresh'
import type { Subagent } from './subagent'
import type { WorkflowDag, WorkflowRunEventEntry, WorkflowRunRecord } from './workflow'
// workflow 域重做（next）DTO（B1 契约骨架；B5/G5-3 协议面消费）：run 派生视图 / 7 类事件 wire 形状 /
// 操作错误 wire 形状。同族旧域类型（WorkflowRunRecord 等）仍自 './workflow'——两域共存期各自 import。
import type { ModelSelection, WorkflowEvent, WorkflowOpErrorPayload, WorkflowRunView } from './workflow-next'
import type { PiLaunchPreset, PresetUsageEntry, ThinkingLevel } from './pi-preset'
import type { SourceDetectResult } from './migration'
import type {
  ProviderSource,
  ProviderImportPreview,
  ProviderImportResult,
} from './migration'
import type { ImportCandidatesRequest, ImportCandidatesReply, ImportRequest, ImportReply } from './import-session'
// 归档域 payload/reply 形状 SSOT 在 ./archive（session-archive 设计 D5 三 RPC + config.archives，
// 本文件仅登记 type→payload 映射——u-renderer-entry 发起侧接线；runtime 分发表属 u-rpc-wiring）
import type {
  SessionArchiveRequest,
  SessionArchiveReply,
  SessionUnarchiveRequest,
  SessionUnarchiveReply,
  SessionPurgeArchiveRequest,
  SessionPurgeArchiveReply,
  SessionPurgeArchiveBatchRequest,
  SessionPurgeArchiveBatchReply,
  ConfigArchivesReply,
} from './archive'
// codemode 域：payload/reply 形状 SSOT 在 ./codemode（codemode 设计 D1/A1，本文件仅登记
// type→payload 映射）
import type { CodemodeEnabledResult, CodemodeSetEnabledRequest, CodemodeSetEnabledResult } from './codemode'
// mcp 域：payload/reply 形状 SSOT 在 ./mcp（pi-mcp-management 设计，本文件仅登记 type→payload 映射）
import type {
  McpAddRequest,
  McpListResult,
  McpMutationResult,
  McpRemoveRequest,
  McpSetEnabledRequest,
  McpTestCancelRequest,
  McpTestCancelResult,
  McpTestHandle,
  McpTestRequest,
  McpTestResultEvent,
  McpUpdateRequest,
} from './mcp'
// composer-gen-stats：生成指标帧形状 SSOT（本文件仅登记 type→payload 映射）
import type { GenStatsFrame } from './gen-stats'
// quota.configure payload 形状 SSOT 引用（coding-plan-quota-config-ux §7.1 契约收敛）
import type { QuotaConfigurePayload } from './quota-types'
import type { QuotaPreset } from './quota-presets'
// readiness 域（startup-readiness-and-current-state 设计 §7.1，u-m0 M0 契约期）：
// 形状 SSOT 在 ./readiness，本文件仅登记 type→payload 映射
import type { ReadinessSnapshot, SessionsRecoveryProgressPayload } from './readiness'

// plan 生命周期状态类型（plan 状态机显式化 D2）：经包出口（@zhushanwen/extension-protocol）
// 直接引用 PlanLifecycleState（canonical = packages/extension-protocol/src/extensions/plan/state-machine，barrel 已 re-export），
// type-only 零运行时面（shared 不因此获得对该包的运行时依赖；类型解析由 devDependency 承载，
// plan-protocol.test.ts 的跨包 AssertExact 锁镜像漂移）。
// SubagentEngineModelInfo 同款直引：单源 = extension-protocol subagent-engine 契约范围，
// 消除 shared 侧双声明漂移（engine-provider-unification D5）。
import type { PlanLifecycleState, SubagentEngineModelInfo } from '@zhushanwen/extension-protocol'
import type {
  ArtifactInvalidation,
  ArtifactKey,
  ArtifactRef,
  CommentCommand,
  CommentCommandResult,
  CommentThread,
  DeliveryReceipt,
  ThreadView,
} from '@zhushanwen/extension-protocol'

// PluginViewMeta（widget 宿主元数据形状 SSOT 直引）：Partial<WidgetMeta>，字面量形状
// 单源于 extension-protocol core/types（插件 views.update 可选 meta，D7——镜像会造双源）。
import type { WidgetMeta } from '@zhushanwen/extension-protocol'

// canvas 域载荷形状 SSOT 直引（problem-solve-canvas U1 契约；canonical =
// packages/extension-protocol/src/extensions/canvas，barrel 已 re-export）——
// CanvasState / CanvasListEntry / CanvasMutateReply / CanvasMutateRequest 等形状
// 单源于彼处，shared 仅登记 type→payload 映射（type-only 零运行时面，
// PlanLifecycleState 直引先例同款；镜像会造双源，禁）。
import type {
  CanvasActor,
  CanvasEventType,
  CanvasListReply,
  CanvasMutateReply,
  CanvasMutateRequest,
  CanvasState,
} from '@zhushanwen/extension-protocol'

// tts.* 域载荷形状 SSOT 引用（ai-voice-tts 设计 §7.1：域形状归属 tts-types，本文件仅登记 type→payload 映射）
import type {
  SanitizedTtsConfig,
  TtsApiKeyInput,
  TtsConfig,
  TtsFormModel,
  TtsProviderId,
} from './tts-types'


/**
 * 测试连接按协议分组的单行结果（SSOT，2026-09-10 review S-9 手写重复收编）：
 * protocol `config.discoveredModels.results` 元素 / core transport / core TestConnectionResult /
 * runtime port ConnectionTestResult 四处同形状，全部引用本类型，漂移编译期红。
 */
export interface ConnectionTestResultRow {
  /** 协议（pi model.api） */
  api: string
  /** 该协议分组的代表模型 id */
  modelId: string
  ok: boolean
  /** 失败时的真实原因（HTTP 状态码与响应截断） */
  error?: string
  /** 请求往返耗时（毫秒，tester 实测；行内展示「200 · 0.8s」用）。缺省 = 未计时。 */
  durationMs?: number
}

// ── Client → Runtime message types

/** pi get_commands 返回的命令来源元信息（RpcSlashCommand.sourceInfo 透传）。
 *  sourceInfo.path 是 SKILL.md / extension 文件绝对路径，供 CommandDocPanel 直接读文件渲染。 */
export interface CommandSourceInfo {
  /** SKILL.md / extension 文件绝对路径 */
  path: string
  /** pi 来源分类（extension / prompt / skill） */
  source: string
  /** 作用域：user / project / temporary */
  scope?: string
  /** 包来源：package / top-level */
  origin?: string
  /** 基础目录（pi 用于相对路径解析的基准） */
  baseDir?: string
}

/**
 * UI 语言（renderer i18n 支持集）：跨进程 locale 通道的 wire 值域与磁盘值域 SSOT
 *（u-locale-channel）。runtime 写 `<dataDir>/ui-preferences.json`，extension 侧就地读取热生效。
 */
export type UiLocale = 'zh-CN' | 'en-US'

// ── ClientMessageType（保持向后兼容）──────────────────────────

export type ClientMessageType =
  | 'session.create' | 'session.delete' | 'session.deleteByCwd' | 'config.sessions' | 'session.switch' | 'session.restore' | 'session.history' | 'session.getCommands' | 'session.getContext'
  // 悬停详情卡消息计数：session.getMessageCount 按需拉取
  // 该会话的对话消息条数（用户+助手），runtime 流式计数 session JSONL，reply 同名
  //（payload 消费型，session.subscribe 模式）。拉取式（悬停时拉即最新），不做订阅/推送。
  | 'session.getMessageCount'
  // 权威拉取与冷读（会话架构四层分离 W2，设计 §3.3.2/§3.3.3）：session.getState 拉该 session
  // 的运行时状态（modelId / thinkingLevel）。活会话读 runtime 实例快照（与 session.state_changed
  // 同一数据源），冷会话读会话文件（extractLatestModelFromJsonl）——全程不 spawn pi 进程。
  // reply 同名 { sessionId, modelId?, thinkingLevel? }（无 updatedAt，§3.4.1）；字段缺省 =
  // 该维尚未就绪（显式未知，不编码为 0/空串）；会话不存在 = 结构化错误 SESSION_NOT_FOUND。
  | 'session.getState'
  // session.list（会话架构四层分离 W4b，设计 §3.3.1/§3.3.5）：通用列表查询，btw 线进通用
  // 列表的读取入口（取代 btw.list）。独立于 config.sessions——后者是「无参全量查询 + 全量
  // 广播」双用消息（广播侧 28 处零参调用点无处传参），过滤参数只放纯查询消息上，避免同一
  // type 的双语义。无参 = 全量（与 config.sessions 查询侧同形）。
  | 'session.list'
  // session.compactBackground（C2 /compact 后台化）：GUI 手动压缩触发——触发即回执、
  // 压缩后台执行（完成经 smart-context 落盘信号链出分界行 + 完成通知）。旧同步
  // session.compact 随本消息退役：GUI 压缩不再同步等待压缩全程（分钟级阻塞链撤销）。
  | 'session.compactBackground' | 'session.rename' | 'session.fork' | 'session.setProject'
  // composer-gen-stats（D4）：session.getGenStats 拉该 session
  // 当前模型的速度/缓存命中率快照（恢复路径——切 session 主动拉取，规避 broadcast 早于订阅的时序竞争）。
  // reply session.stats_update（payload 消费型，同 session.getContext → context.update 模式）。
  | 'session.getGenStats'
  // session-trace（design D4 数据通路 A1）：session.getTraceEntries 拉全量 trace 条目清单
  //（活跃走 RPC get_entries + header 首行补读；非活跃走文件直读），reply session.traceEntries。
  | 'session.getTraceEntries'
  // session-trace（design §3.1 失败路径 / D2）：现取当前 system prompt（pi RPC 无
  // get_system_prompt，通道在 builtin host-internals 包（不可禁）的 /__taiji_get_system_prompt__
  // 命令 → taiji:current-system-prompt custom entry → runtime 轮询拉取）。
  | 'session.fetchCurrentSystemPrompt'
  | 'session.handoff' | 'session.abortHandoff'
  // runtime-message-bus（slice:runtime-message-bus，wave:protocol-seq）：
  // session.subscribe 订阅某 session 的 live 事件流（bus.publish 推送的带 seq 消息），
  // reply { snapshot, stateSnapshot, lastSeq, gap? }（见 ReplyPayloadMap）。
  // session.unsubscribe 取消订阅，reply message.status ack。
  // wave:runtime-wiring 已在 ClientMessageMap 补登记 request payload 形状（见下方）。
  | 'session.subscribe' | 'session.unsubscribe'
  // 派发模型档位域（model-tiers，session 覆盖表三 RPC）：reply/broadcast 复用 session.modelTiers
  //（payload 带 sessionId，带 sid 帧走 IMessageBus.publish）。set 校验失败 sendError
  // set_model_tiers_failed 不落盘不广播；clearModelTiers = 删会话覆盖文件恢复继承（幂等回读）。
  | 'session.getModelTiers' | 'session.setModelTiers' | 'session.clearModelTiers'
  | 'session.getSubagents' | 'session.getSubagentHistory'
  // subagent 流状态拉取（B2 subagent-stream-chunk §4.1）：按 subagentId 读 SubagentTee 既有内存
  // 状态的只读快照——增量 chunk 消息的失步恢复与接入首次拉取通道。reply 与 request 同名
  //（session.subscribe 模式，sendCommand 按 id resolve）。
  | 'session.getSubagentStreamState'
  // plan 模式重设计（D1-⑥ 冷启动首次拉取）：getPlanState 读 session JSONL 内最后一条
  // plan-state entry 派生状态视图（stateSnapshot 是 bus 内存态、pi exit 即清空，
  // 冷送达/切换首次拉取靠本 RPC——与 session.getSubagents 首次拉取同构）。
  // abortPlan：PlanModeBar 左区退出按钮（确认 Popover 后）→ runtime 经 ensureActive 恢复后
  // client.prompt('/plan abort') 直发（绕 busy 预检，streaming 中可用）。
  | 'session.getPlanState' | 'session.abortPlan'
  // [U7] 子代理引擎配置（Settings 引擎选择器：动态引擎列表 + defaultEngine 读写）
  | 'session.getSubagentEngineConfig' | 'session.setSubagentDefaultEngine'
  // engine-provider-unification D5：settings per-engine 默认模型写入（engine-provider-unification
  // 设计 §3.3 D5）。payload：engineId 定位引擎，modelRef = 模型全 ref（zcode 形态 providerId/modelId）。
  | 'session.setSubagentEngineDefaultModel'
  | 'session.getWorkflows'
  | 'session.workflowAction' | 'session.subagentAction'
  // workflow 可视化（workflow-visualization 设计 §3.1-4/§3.1-5 / U2 协议冻结）：
  // getWorkflowRunEvents 拉单 run 事件流原文（大字段 2KB 截断 + truncatedFields 标注），
  // reply session.workflowRunEvents；getWorkflowDag 拉脚本静态 DAG 解析产物
  //（runtime 按 runId 内存缓存、仅缓存成功结果、失败不缓存），reply session.workflowDag。错误形态为设计内
  // 领域回执（结构化 code），与 error envelope 的 renderer 归一见各自 reply 类型注释。
  | 'session.getWorkflowRunEvents' | 'session.getWorkflowDag'
  // workflow 域重做（next）两条拉取 RPC（B5/G5-3 定义、G5-4 消费）：request/reply 同名
  //（session.list / session.import 同款 payload 消费型先例）。与旧域 getWorkflowRunEvents /
  // getWorkflowDag 的区别：next 域读面 = 只读投影 + run log 冷读（redesign §3.1），无 DAG /
  // 无事件字段截断通道。runtime 路由接线归 B5 批次收口（transport 分发表不在 G5-3 写面）。
  | 'session.workflowNextList' | 'session.workflowNextEvents'
  // session.forceQuit：强制退出卡死 session（杀 pi 子进程 + stopped 收敛，区别于 message.abort 的协作式中止）。
  | 'session.forceQuit'
  // session.revokeMessage（消息撤回设计 D2）：已送达消息的 session 树内回退撤回（S8 已消费层）。
  // 归 session 域而非 delivery 域——语义是 session 树操作不是投递操作；在途态由 UI 路由
  // 既有 delivery.cancel（D6 统一入口，RPC 层不合并），错开两域职责。
  // @deprecated（v13.1 E 档 V-12）：agent 侧撤回/编辑统一入口 = message_manage 工具
  // （subagent-workflow 扩展，marker 通道 manage action）；本 RPC 保留一版，renderer
  // 仍可调；不反向调用 message_manage（避免环）。
  | 'session.revokeMessage'
  // session.editAndResend（edit-resend 设计）：已送达 / 无内核条目目标的「树内回退 + 重发」
  // 单 RPC（runtime EditResendOrchestrator 编排：定位 → __taiji_nav__ 回退 → 复核 → 经
  // 投递内核投递编辑后文本）。归 session 域同 revokeMessage 先例；与 delivery.edit（在途
  // 队列条目原位编辑）是两个功能（Q3 裁决维持本命名，区别在 docs/edit-resend/api.md）。
  // @deprecated（v13.1 E 档 V-12）：同 revokeMessage——agent 入口归 message_manage。
  | 'session.editAndResend'
  // wave:runtime-patch ipc-converge-a3 W2：业务持久化写迁 WS（session 数据单一出口归 runtime）。
  // session.writeImage 粘贴截图落地 attachments；session.migrateImage landing tmpdir→attachments 迁移。
  // [消息域重构] session.writeSegments 已删除：segments.json sidecar 由 runtime 受理时直写
  // （消息域收敛——segments 快照随 delivery.submit 载荷上网，前端不再写 sidecar）。
  | 'session.writeImage' | 'session.migrateImage'
  // session.removeAttachment（mobile 债务 W2）：壳层移除附件 → runtime 删 attachments 文件。
  // 只收 fileName 不收 path（防路径穿越——落点由 getAttachmentsDir(sessionId) 推导）；
  // 回执 removed:false + reason 是裁决不是错误（referenced=已发送附件仍被对话引用，必须保留）。
  | 'session.removeAttachment'
  // session.importCandidates / session.import（docs/design/import-session.md（已删除，git 可追溯）§3.3 D5）：导入 pi 会话
  // 两步流——importCandidates 拉候选列表，import 执行导入；reply 同名（request/reply 同名模式）。
  | 'session.importCandidates' | 'session.import'
  // session.logDump（chat-log 方案 A，docs/chat-log/api.md「命令」节；验收 / 诊断用只读导出）：
  // 导出会话日志有序段全部记录（含 seq / epoch / kind / key），供 export(log) ≡ 文件重放对照
  // 与 bind 核对；reply 同名（payload 消费型同名模式）。
  | 'session.logDump'
  // body.subscribe（chat-log 方案 A，docs/chat-log/api.md「命令」节）：思考链按需拉正文
  // （streaming-perf-design §3.1）——用户点开流式中的思考卡时由 renderer 发起，runtime 回
  // from:0 全量体并把该连接的后续 message.delta_batch 携带该块 delta（点开前只收 progress）。
  // reply 与 request 同名（payload 消费型同名模式）。
  | 'body.subscribe'
  // notice.append（chat-log 方案 A，docs/chat-log/api.md「命令」节）：reply 携带 runtime 为该
  // notice 记录分配的 seq / epoch / key（n-<uuid>）——调用方据此把本地已直插的行改按记录 key
  // 幂等（mobile 壳接线归 resync-entries 枝）。
  | 'notice.append'
  // session 归档域三 RPC + 列表拉取（session-archive 设计 D5）：archive 归档（同步段搬移 +
  // 簿记骨架，后台压缩异步）、unarchive 恢复回原路径原分组、purgeArchive 彻底删除（= delete
  // 的归档态版本）；config.archives 拉归档列表（拉为主——打开归档视图时调用）。命名避开
  // session.restore（已承载「重开 dead session 重新 spawn pi」语义）。reply 与 request 同名
  //（payload 消费型，session.getSubagentStreamState 同模式）。
  | 'session.archive' | 'session.unarchive' | 'session.purgeArchive' | 'session.purgeArchiveBatch' | 'config.archives'
  | 'message.send' | 'message.abort'
  // delivery.*（投递所有权内核 D5，ADR-0046 配对）：renderer 统一提交/单条撤销/全量回收回草稿/
  // 断连重报四 RPC。submit 后内核永不拒绝（排队取代拒绝）。
  // [MF-1-8 退役] message.steer / message.follow_up 条目已删除（u5a 退役条件兑现：runtime
  // transport 路由 + dispatcher 转发路径同 commit 删除；消费方经 delivery.submit 统一提交）。
  // [u5a 部分保留] send.rejected 条目仍保留：runtime bash 通道 busy 时 publish（reserveBashSlot，
  // bash 通道属设计 §1.3 Out of Scope）——renderer handler 已删，frames 面仅此一处生产路径。
  | 'delivery.submit' | 'delivery.cancel' | 'delivery.drain' | 'delivery.resync'
  // delivery.peek / delivery.edit（chat-flow-consistency D6 队列区原位编辑）：✎ 编辑预填的
  // 只读取回通道 + 发送侧原位替换原语（收回-保序重投是 runtime 编排内部细节，上层不可见）。
  | 'delivery.peek' | 'delivery.edit'
  | 'message.bash' | 'message.abortBash'
  | 'config.getProviders' | 'config.setProvider' | 'config.deleteProvider' | 'config.setToolPermissions'
  | 'config.refreshProviderCatalogs'
  | 'config.listQuotaPresets'
  | 'config.discoverModels' | 'config.setDefaultModel'
  | 'config.scanSkills' | 'config.setSkill' | 'config.deleteSkill'
  | 'config.scanSessionSkills'
  | 'config.getGlobalSkills' | 'config.getProjectSkills'
  | 'config.scanAgents' | 'config.setAgent' | 'config.deleteAgent'
  | 'config.setSkillDirs' | 'config.setAgentDirs' | 'config.setExtensionDirs'
  | 'config.getSystemPrompt' | 'config.setSystemPrompt'
  | 'model.list' | 'model.switch' | 'session.setThinkingLevel'
  // subagent.setModel：subagent / workflow run 执行模型切换（subagent-model-switch
  // 设计 §7.1；u-foundation 定形 wire 契约，U1 接 runtime handler 消费）。
  | 'subagent.setModel'
  // [退役待删 R2-D] tool.approve/deny/always_allow 三条目已死：renderer 从不发送，runtime
  // 无 handler（发即收 unknown_type 错误信封）。真实审批路径 = extension.ui_request/ui_response
  // 交互通道 + config.setToolPermissions；随 runtime 裁决同批删条目。
  | 'tool.approve' | 'tool.deny' | 'tool.always_allow'
  | 'extension.ui_response' | 'extension.toggle' | 'extension.list'
  | 'extension.install' | 'extension.uninstall'
  | 'extension.installDir' | 'extension.installGit' | 'extension.finishInstall' | 'extension.cancelInstall'
  | 'extension.recommended'
  | 'extension.upgrade' | 'extension.setAutoUpgrade'
  | 'extension.getPendingRequests'
  | 'ping'
  // client.ack（chat-log 方案 A，docs/chat-log/api.md「命令」节）：消费方每应用一批记录 /
  // 提示后回水位；runtime transport 出站层据此判定消费方滞后并合并同块 delta（perf-batch /
  // conflation-ack 枝消费）。无 reply（ack 型 fire-and-forget）。
  | 'client.ack'
  // WS 传输层认证握手（S1-W1，spec §3.3 D4）：连接建立后的首条消息，校验通过前
  // runtime 不受理任何其他消息（10s 超时断开、失败 close 1008）。不走 handleMessage
  // 路由（ConnectionManager 传输层消费），reply 'auth.result'。
  | 'auth'
  | 'plugin.list' | 'plugin.toggle'
  | 'plugin.install' | 'plugin.uninstall'
  | 'plugin.approvePermissions' | 'plugin.revokePermissions' | 'plugin.denyPermissions'
  | 'plugin.executeCommand'
  // plugin.invoke（provider-plugin-access D9）：renderer → 插件的业务方法调用（区别于
  // executeCommand 的「用户可发现动作」语义——invoke 面向界面代码主动调用，不进命令
  // 面板）。reply 同名（PluginInvokeReply），复用 commands-executor 执行链。
  | 'plugin.invoke'
  // plugin.uiEvent（provider-plugin-access D8）：text-input 等输入组件的值回传通道
  // （输入值变更即回传，fire-and-forget——插件侧始终持有最新值，确认动作复用
  // action-bar 按钮点击）。
  | 'plugin.uiEvent'
  // 插件清单域（provider-plugin-access U5）：listAvailable = 清单 service 组装的可安装
  // 视图（含本地安装状态比对）；catalog = 清单原始目录条目。均无参只读，reply 同名。
  | 'plugin.listAvailable' | 'plugin.catalog'
  // 两段式安装（provider-plugin-access U4/U6）：prepare = 下载校验解压至暂存并返回
  // 确认卡知情面（停在确认停点，S27）；confirm = 提交落盘并激活；cancel = 清暂存
  //（未确认不发生安装落盘）。reply：prepare/confirm 同名（payload 消费型），cancel pong ack。
  | 'plugin.prepareInstall' | 'plugin.confirmInstall' | 'plugin.cancelInstall'
  // plugin.listVersions：npm registry 上该插件包的全部已发布版本（安装前版本下拉
  // 数据源；免钉版清单形态下 UI 默认选 latest，用户可改选任意历史版本）。
  | 'plugin.listVersions'
  | 'plugin.config.get' | 'plugin.config.set'
  | 'plugin.uiResponse'
  | 'plugin.mountPoints.sync'
  | 'plugin.ui.snapshot'
  // plugin.ui.clearMount：清挂载位全局域快照分区（provider-plugin-access U2 悬置二选一
  // 裁决 = ①调用防陈旧，家族切换时消费侧调用）。reply pong ack。
  | 'plugin.ui.clearMount'
  | 'file.read'
  // file.listDir：单层目录列举 RPC（remote-host-parity F4，远程目录浏览器唯一合规数据源；
  // 任意绝对路径/~/...，相对路径拒绝，不返回文件内容）。session 无关（跨会话）。
  | 'file.listDir'
  // file.readBinary / file.readBinaryIfChanged：二进制字节读 RPC（remote-host-parity
  // F18/F19/E14，图片族 + 桌面产物拉取共用一条字节通道）。归属根 = session cwd 树 ∪ 该
  // session 存储树域（越界 out_of_scope）；字节上限 FILE_READ_BINARY_MAX_BYTES（超限
  // too_large 不发超限帧）；IfChanged 哈希短路（unchanged 无 bytes，非法哈希 invalid_hash）。
  | 'file.readBinary'
  | 'file.readBinaryIfChanged'
  | 'file.tree' | 'file.tree.expand' | 'file.search' | 'file.search.cwd'
  // artifact.ticket（remote-host-parity F9）：产物端点票据签发 RPC——经已鉴权 WS 签发，
  // 绑定 sessionId；票据校验/撤销/轮换语义见 runtime ArtifactService。reply 同名（payload 消费型）。
  | 'artifact.ticket'
  | 'git.diff'
  | 'file.write.create' | 'file.write.rename' | 'file.write.delete'
  | 'git.status' | 'git.stage' | 'git.unstage' | 'git.commit' | 'git.checkout' | 'git.checkoutCwd' | 'git.createBranch'
  | 'workspace.listRecent' | 'workspace.record' | 'workspace.detect'
  | 'workspace.setPinned' | 'workspace.defaultSessionDir'
  | 'project.load'
  // project 写通道命令化（connection-datasync-ssot §6.6）：runtime 唯一写入口的四个
  // 编辑命令，替代 renderer deep-watch 整表回写（legacy 整表写端点已随命令化拆除）。
  // 请求携带期望 revision（最近一次读到的），runtime 校验一致才执行、执行后 +1，
  // 不匹配拒绝（过时窗口保护）；成功回执 = ProjectCommandReply（完整新状态 + revision
  // 新值）。payload 见 ClientMessageMap project 命令登记段。
  | 'project.createProject' | 'project.renameProject' | 'project.removeProject' | 'project.setActiveProject'
  | 'worktree.create' | 'worktree.listBranches' | 'worktree.list'
  | 'terminal.spawn' | 'terminal.write' | 'terminal.resize' | 'terminal.kill' | 'terminal.attach'
  | 'terminal.list'
  | 'config.getTerminalConfig' | 'config.setTerminalConfig'
  // 套餐额度调用计数刷新阈值（quota-call-refresh §G4）：reply/broadcast 键见
  // config.quotaCallRefresh（独立文件 quota-call-refresh.json，照 terminal 范式）。
  | 'config.getQuotaCallRefresh' | 'config.setQuotaCallRefresh'
  | 'config.getRetryConfig' | 'config.setRetryConfig'
  // 重试规则域（subagent-observability §3.3.12）：读 = 合并视图（内置层 + 用户自定义层）；
  // 写 = 仅 customRules 段（内置预设本体走 remote-config 热更新，不经 settings 写）。
  | 'config.getRetryRules' | 'config.setRetryRules'
  // 派发模型档位域（model-tiers，全局默认表两 RPC）：reply/broadcast 复用 config.modelTiers
  //（全局帧，ctx.broadcast）。错误形态同 session.setModelTiers。
  | 'config.getModelTiers' | 'config.setModelTiers'
  // 网络代理（llm-network-proxy 设计 §5 U1）：get/set 配置、test 测试连接（两段探测）、
  // getStats/resetStats 请求统计。reply/broadcast 键见 config.networkProxy / config.networkProxyStats。
  | 'config.getNetworkProxy' | 'config.setNetworkProxy' | 'config.testNetworkProxy'
  | 'config.getNetworkProxyStats' | 'config.resetNetworkProxyStats'
  | 'quota.fetch' | 'quota.getCached' | 'quota.configure' | 'quota.refresh'
  | 'usage.getAnalysis' | 'usage.clearLedger'
  | 'config.setWorktreeRootDir' | 'config.getWorktreeRootDir'
  | 'config.setSetupScript' | 'config.getSetupScript'
  | 'config.setBareSetupScript' | 'config.getBareSetupScript'
  | 'config.setTimeout' | 'config.getTimeout'
  | 'config.setDefaultBaseBranch' | 'config.getDefaultBaseBranch'
  | 'config.setAutoRenameEnabled' | 'config.getAutoRenameEnabled'
  | 'config.setRenameModel' | 'config.getRenameModel'
  | 'config.setRenameMode' | 'config.getRenameMode'
  | 'config.setRenamePrompt' | 'config.getRenamePrompt'
  | 'config.setRenameMaxLength' | 'config.getRenameMaxLength'
  | 'config.getSmartContextConfig'
  | 'config.setSmartContextEnabled'
  | 'config.setSmartContextCompactModel'
  | 'config.setSmartContextThresholds'
  | 'config.setSmartContextExcludedModels'
  | 'config.setSmartContextAutoCompactThresholdRatio'
  // codemode 开关命令对（codemode 设计 D1/A1）：get 读激活态（损坏错误态经 corruption 字段返回），
  // set 写增量条目（损坏拒入走 ok:false 信封）；payload/reply 形状见 codemode 域登记段。
  | 'config.getCodemodeEnabled' | 'config.setCodemodeEnabled'
  // u-locale-channel：renderer 上报 UI 语言 → runtime 写 <dataDir>/ui-preferences.json（ack 型 reply）。
  | 'config.setUiLocale'
  | 'preset.list' | 'preset.getDefault' | 'preset.setDefault'
  | 'preset.create' | 'preset.update' | 'preset.delete'
  | 'preset.recordUsage' | 'preset.getUsage'
  | 'preset.export' | 'preset.import'
  // 迁移：检测本机其他 agent（Claude/Codex/Pi/ZCode）的 skill/agent 配置目录。
  // 只读检测，不读文件内容（安全）。reply config.sourcesDetected。
  | 'config.detectSources'
  // wave 2：列出内置 provider 模板（import generated JSON，无参只读）。reply config.builtinProviders。
  | 'config.listBuiltinProviders'
  // 迁移 W2：Provider 导入两步流。Step1 preview（脱敏，apiKey 不进前端）→ Step2 apply（写 models.json）。
  // reply config.providersPreviewed / config.providersImported。
  | 'config.previewImportProviders' | 'config.applyImportProviders'
  // OAuth Login（路径 B 自实现，slice design I1/I2）：启动/中止 OAuth flow。
  // 中间态经 server→client 事件推送（auth.deviceCode / auth.authUrl / auth.success / auth.error）。
  | 'config.oauthLogin' | 'config.oauthCancel'
  // 环境变量检测（I3，wave-env-check）：只返回布尔不返回值（env 值可能含凭证）。
  | 'config.checkEnvVars'
  // OAuth 凭据查询（MF-1）：auth.json 是否已有该 provider 的 oauth 凭据（只返回布尔，token 不出协议）。reply config.hasOAuthReply。
  | 'config.hasOAuth'
  // OAuth 退出登录（B-1 场景 C）：移除 auth.json 中该 provider 的凭证（有进行中 flow 先中止）。reply config.oauthLogoutReply。
  | 'config.oauthLogout'
  // 2026-10-18：按需回显 provider 已存 API Key（眼睛按钮）。只对 api_key 凭据生效——
  // **OAuth token 永不出协议**（本 RPC 是用户显式点击触发的凭据回显，不随列表/广播下发）。
  // 明文凭据 carve-out（含远程客户端可达性裁决）登记见 ADR-0144。
  // reply config.providerApiKeyRevealed。
  | 'config.revealProviderApiKey'
  // wave4：provider 启用切换（写 enabledModels 白名单，reply config.providerUpdated）。替代旧 setProvider({enabled})。
  | 'config.toggleProviderEnabled'
  // wave4：按体系移除 provider（catalog 清凭据/custom 删条目，reply config.providerUpdated）。
  | 'config.removeProviderByKind'
  // provider-instances 设计：实例 CRUD 专用 RPC 四条（api.md 读写面定稿）——不复用
  // config.setProvider / removeProviderByKind（实例写路径零 pi 文件，与 catalog/custom
  // 写策略正交，塞进既有 handler 会让实例混入 catalog 写策略链）。四条 reply 均
  // config.providerUpdated；create 无 id 入参（id 由 runtime 三源占用判定自动生成），
  // reply payload 的 providerId = 实际生成的 id，UI 展示实际结果。
  | 'config.providerInstances.create'
  | 'config.providerInstances.update'
  | 'config.providerInstances.delete'
  | 'config.providerInstances.setEnabled'
  // scoped model：配置模型白名单 + 有序列表（reply config.scopedModels）。
  | 'config.setScopedModels'
  // aggregation.*（provider-aggregation F2 契约前移，实装归 U9）：模型路由页三 RPC——
  // getRouteView（join 视图拉取）/ saveRoute（单条路由 upsert：新建 + 端点/条件编辑；
  // id 冲突或字符集违规走统一 error envelope，错误码词表 AggregationErrorCode）/
  // deleteRoute（删除 + scopedModels 精确清理复合串——同一保存跨两权威，D10）。
  // 路由卡排序/开关不经本域——走既有 config.setScopedModels 通道（default 拉到第一位的
  // 编排自动保留，D10/D11）。reply 与 request 异名配对（routeView/routeSaved/routeDeleted，
  // preset.create→config 扇形先例的 payload 消费型同名段模式）；保存/删除成功后的视图
  // 失效广播复用 aggregation.routeView 帧（server-push，U9 接线）。payload/reply 形状
  // SSOT 在 ./aggregation。
  | 'aggregation.getRouteView' | 'aggregation.saveRoute' | 'aggregation.deleteRoute'
  // backgroundTask 域（docs/architecture/background-task-sidebar-view.md §3.3 D3，u-proto）：后台命令
  // 侧边栏的拉取/操作 RPC——list 拉全量并隐式把 session 加入 runtime watched 集合（D8③）；
  // output 按字节窗口 tail 输出尾部；kill 走 D6 分支矩阵；outputWatch / outputUnwatch 为
  // realtime-file-refresh E12 需求驱动订阅（打开 bashTask tab 订阅、关闭/终态退订）。回执/广播
  // 登记见 ServerMessageType。
  | 'backgroundTask.list' | 'backgroundTask.output' | 'backgroundTask.kill'
  | 'backgroundTask.outputWatch' | 'backgroundTask.outputUnwatch'
  // btw.*（btw-question 设计 D6，M2-a 协议根节点；W4b 线枚举帧退役）：btw 旁路线 2 个
  // 控制帧——create（建线 + fork 主会话当前进度）/ remove（关线销毁，单线级联）。
  // ack 必回（ReplyPayloadMap 两帧全登记）。发送复用 message.send（sessionId = btw 线
  // pi 真实会话 id）、帧族复用 message.*——**不设 btw.send / btw.close**（D6 不采用项：
  // 与 message.send 双轨重复 / 与 remove 职责重叠；__tests__/protocol.test.ts 负向检查
  // 锁定「恰好 2 帧、无 send/close」）。线枚举（原 btw.list { mainSid }）已随 W4b 退役——
  // btw 线进通用列表（session.list { surface:'btw', mainSessionId }，设计 §3.3.1/§5-W4b）。
  | 'btw.create' | 'btw.remove'
  // tts.*（ai-voice-tts 设计 §7.1，M0 四 RPC）：设置页语音菜单与朗读按钮的数据/动作范围——
  // getConfig（脱敏配置派生视图）/ configure（整对象透传 + apiKeys 联动带入）/ speak（朗读合成，
  // reply 只回 filePath）/ getCapabilities（表单派生视图数据源）。tts.* 域不触发 mutation 登记
  // 门禁（MUTATION_DOMAINS 只含 session/model/preset/config 四域）；错误统一走 sendError
  // 错误信封，错误码词表 TtsErrorCode 七值（tts-types.ts）。
  | 'tts.getConfig' | 'tts.configure' | 'tts.speak' | 'tts.getCapabilities'
  // mcp.*（pi-mcp-management 设计 §5 U2，M0 七 RPC）：设置页 MCP 分区对 pi 用户级 mcp.json 的管理面——
  // list（清单 + 损坏错误态，拉取一次模型 §3.1）/ add / update（编辑写回契约 D7 归 runtime store）/
  // setEnabled（启停专用操作，仅翻转 enabled 键 §3.1 最小语义）/ remove / test（连接测试异步任务
  // 句柄，D3）/ testCancel（取消进行中的连接测试，D3「取消」按钮）。写入生效语义 = 新会话生效
  //（D1）。payload/reply 形状见 mcp 域登记段；ADR-0065 mutation 归类（add/update/setEnabled/remove）
  // 由 mutation-reply-contract 登记。
  | 'mcp.list' | 'mcp.add' | 'mcp.update' | 'mcp.setEnabled' | 'mcp.remove' | 'mcp.test' | 'mcp.testCancel'
  // canvas.*（problem-solve-canvas 设计 §3.1，U1 契约）：画布三 RPC——list（托盘/入口
  // 清单拉取）/ get（单画布全量）/ mutate（GUI 直改唯一写入口，actor=user；agent 走
  // marker 通道不经 WS）。reply 与 request 同名（session.subscribe
  // 同款 payload 消费型同名模式）；canvas.updated 广播登记在 ServerMessageType 段。
  // mutation 门禁归类：canvas 域无「renderer 持显示副本 + reply 回显生效值」形态——
  // 全量状态经 canvas.get 拉取 + canvas.updated 广播失效收敛（拉为主，ADR-0097），
  // mutate reply 只回事件回执（eventId/evType/summary）或结构化错误，不进 MUTATION_DOMAINS。
  | 'canvas.list' | 'canvas.get' | 'canvas.mutate'
  // artifact / comment 域（artifacts + preview + comment 基建）：artifact.list 清单聚合；
  // comment.list / comment.execute 评论事务入口；comment.injectDeliveryReceipt 非打包态测试钩子。
  | 'artifact.list' | 'comment.list' | 'comment.execute' | 'comment.injectDeliveryReceipt'
  // runtime.readiness（startup-readiness-and-current-state 设计 §7.1/D1，u-m0 M0 契约期）：
  // readiness 快照拉取 RPC（出口三件套之一——按需与重连拉取，持续态唯一真相）。无参数；
  // reply 与 request 同名（payload 消费型同名模式）。payload/reply
  // 形状 SSOT 在 ./readiness（ReadinessSnapshot），消息映射登记见 ServerMessageMap /
  // ReplyPayloadMap 对应条目。实装随 M2（U6 其余实装）；M0 契约期先行定形。
  | 'runtime.readiness'
  // runtime.restart（desktop-remote-connect M1，远程受控重启 RPC）：客户端 main 发起，
  // server 端 connection-manager 在路由分发之前拦截处理（与 auth 同位——进程退出码语义
  // 是传输层职责，非业务 handler）：回 ack 帧后以 REMOTE_RESTART_EXIT_CODE 受控退出，
  // server 侧 supervisor 按退出码分类「请求重启」立即重新拉起。无参帧；reply 见
  // ServerMessageType 'runtime.restart.ack'。帧字面量常量 SSOT = ./remote-link
  // REMOTE_RESTART_FRAME_TYPE / REMOTE_RESTART_ACK_FRAME_TYPE。
  | 'runtime.restart'
  // runtime.remoteAccess（desktop-remote-connect M2，开关免重启示换绑 RPC）：客户端 main
  // 发起，server 端 connection-manager 在路由分发之前拦截处理（与 runtime.restart 同位——
  // 监听 socket 的换绑是传输层职责，业务 handler 层不感知监听拓扑）：close 当前监听 socket
  // 后按 payload.enabled 重 listen（'0.0.0.0' / '127.0.0.1'），关闭时对已连接非回环客户端
  // close(1008)。payload { enabled }；reply 'runtime.remoteAccess.ack'（换绑成败以 ack 为
  // 准，ADR-0122）。帧字面量常量 SSOT = ./remote-link
  // REMOTE_REMOTE_ACCESS_FRAME_TYPE / REMOTE_REMOTE_ACCESS_ACK_FRAME_TYPE。
  | 'runtime.remoteAccess'

// ── ClientMessageType 运行时清单（类型 ↔ 清单双向锁死）──────────────────────
// 对账消费方：runtime 路由对账测试（全部 handler 认领面 vs 本清单，漏登记差集即红灯）。
// 互锁：类型加成员而清单漏 → 下方完备性断言编译错（错误信息列缺失成员名）；
// 清单写错名 → satisfies 编译错。两处同文件相邻，改类型时同屏维护清单。
export const CLIENT_MESSAGE_TYPES = [
  // ── artifact 域 ──
  'artifact.ticket',
  // ── aggregation 域 ──
  'aggregation.deleteRoute', 'aggregation.getRouteView', 'aggregation.saveRoute',
  // ── backgroundTask 域 ──
  'backgroundTask.kill', 'backgroundTask.list', 'backgroundTask.output',
  'backgroundTask.outputUnwatch', 'backgroundTask.outputWatch',
  // ── btw 域 ──
  'btw.create', 'btw.remove',
  // ── canvas 域 ──
  'canvas.get', 'canvas.list', 'canvas.mutate',
  'artifact.list', 'comment.list', 'comment.execute', 'comment.injectDeliveryReceipt',
  // ── config 域 ──
  'config.applyImportProviders', 'config.archives', 'config.checkEnvVars', 'config.deleteAgent',
  'config.deleteProvider', 'config.deleteSkill', 'config.detectSources', 'config.discoverModels',
  'config.getAutoRenameEnabled', 'config.getBareSetupScript', 'config.getCodemodeEnabled',
  'config.getDefaultBaseBranch', 'config.getGlobalSkills', 'config.getNetworkProxy',
  'config.getNetworkProxyStats', 'config.getProjectSkills', 'config.getProviders',
  'config.getQuotaCallRefresh', 'config.getRenameMaxLength',
  'config.getRenameMode', 'config.getRenameModel', 'config.getRenamePrompt', 'config.getRetryConfig',
  'config.getRetryRules', 'config.getSetupScript', 'config.getSmartContextConfig', 'config.getSystemPrompt',
  'config.getModelTiers', 'config.getTerminalConfig', 'config.getTimeout', 'config.getWorktreeRootDir', 'config.hasOAuth',
  'config.listBuiltinProviders', 'config.listQuotaPresets', 'config.oauthCancel', 'config.oauthLogin',
  'config.oauthLogout', 'config.previewImportProviders', 'config.providerInstances.create',
  'config.providerInstances.delete', 'config.providerInstances.setEnabled', 'config.providerInstances.update',
  'config.refreshProviderCatalogs',
  'config.removeProviderByKind', 'config.resetNetworkProxyStats', 'config.revealProviderApiKey',
  'config.scanAgents', 'config.scanSessionSkills', 'config.scanSkills', 'config.sessions', 'config.setAgent',
  'config.setAgentDirs', 'config.setAutoRenameEnabled', 'config.setBareSetupScript', 'config.setCodemodeEnabled',
  'config.setDefaultBaseBranch', 'config.setDefaultModel', 'config.setExtensionDirs', 'config.setModelTiers',
  'config.setNetworkProxy',
  'config.setProvider', 'config.setQuotaCallRefresh', 'config.setRenameMaxLength', 'config.setRenameMode', 'config.setRenameModel',
  'config.setRenamePrompt', 'config.setRetryConfig', 'config.setRetryRules', 'config.setScopedModels',
  'config.setSetupScript', 'config.setSkill', 'config.setSkillDirs',
  'config.setSmartContextAutoCompactThresholdRatio', 'config.setSmartContextCompactModel',
  'config.setSmartContextEnabled', 'config.setSmartContextExcludedModels', 'config.setSmartContextThresholds',
  'config.setSystemPrompt', 'config.setTerminalConfig', 'config.setTimeout', 'config.setToolPermissions',
  'config.setUiLocale', 'config.setWorktreeRootDir', 'config.testNetworkProxy', 'config.toggleProviderEnabled',
  // ── delivery 域 ──
  'delivery.cancel', 'delivery.drain', 'delivery.edit', 'delivery.peek', 'delivery.resync', 'delivery.submit',
  // ── extension 域 ──
  'extension.cancelInstall', 'extension.finishInstall', 'extension.getPendingRequests', 'extension.install',
  'extension.installDir', 'extension.installGit', 'extension.list', 'extension.recommended',
  'extension.setAutoUpgrade', 'extension.toggle', 'extension.ui_response', 'extension.uninstall',
  'extension.upgrade',
  // ── file 域 ──
  'file.listDir', 'file.read', 'file.readBinary', 'file.readBinaryIfChanged', 'file.search', 'file.search.cwd',
  'file.tree', 'file.tree.expand', 'file.write.create', 'file.write.delete', 'file.write.rename',
  // ── git 域 ──
  'git.checkout', 'git.checkoutCwd', 'git.commit', 'git.createBranch', 'git.diff', 'git.stage', 'git.status',
  'git.unstage',
  // ── mcp 域 ──
  'mcp.add', 'mcp.list', 'mcp.remove', 'mcp.setEnabled', 'mcp.test', 'mcp.testCancel', 'mcp.update',
  // ── message 域 ──
  'message.abort', 'message.abortBash', 'message.bash', 'message.send',
  // ── model 域 ──
  'model.list', 'model.switch',
  // ── plugin 域 ──
  'plugin.approvePermissions', 'plugin.cancelInstall', 'plugin.catalog', 'plugin.config.get',
  'plugin.config.set', 'plugin.confirmInstall', 'plugin.denyPermissions', 'plugin.executeCommand',
  'plugin.install', 'plugin.invoke', 'plugin.list', 'plugin.listAvailable', 'plugin.listVersions',
  'plugin.mountPoints.sync', 'plugin.prepareInstall', 'plugin.revokePermissions', 'plugin.toggle',
  'plugin.ui.clearMount', 'plugin.ui.snapshot', 'plugin.uiEvent', 'plugin.uiResponse', 'plugin.uninstall',
  // ── preset 域 ──
  'preset.create', 'preset.delete', 'preset.export', 'preset.getDefault', 'preset.getUsage', 'preset.import',
  'preset.list', 'preset.recordUsage', 'preset.setDefault', 'preset.update',
  // ── project 域 ──
  'project.createProject', 'project.load', 'project.removeProject', 'project.renameProject',
  'project.setActiveProject',
  // ── quota 域 ──
  'quota.configure', 'quota.fetch', 'quota.getCached', 'quota.refresh',
  // ── runtime 域 ──
  'runtime.readiness', 'runtime.restart', 'runtime.remoteAccess',
  // ── session 域 ──
  'session.abortHandoff', 'session.abortPlan', 'session.archive', 'session.clearModelTiers', 'session.compactBackground', 'session.create',
  'session.delete', 'session.deleteByCwd', 'session.editAndResend', 'session.fetchCurrentSystemPrompt', 'session.forceQuit',
  'session.fork', 'session.getCommands',
  'session.getContext', 'session.getGenStats', 'session.getMessageCount', 'session.getModelTiers',
  'session.getPlanState',
  'session.getState', 'session.getSubagentEngineConfig', 'session.getSubagentHistory',
  'session.setModelTiers',
  'session.getSubagentStreamState', 'session.getSubagents', 'session.getTraceEntries', 'session.getWorkflowDag',
  'session.getWorkflowRunEvents', 'session.getWorkflows', 'session.handoff', 'session.history', 'session.import',
  'session.importCandidates',
  'session.workflowNextEvents', 'session.workflowNextList',
  'session.list',
  'session.logDump',
  'session.migrateImage',
  'notice.append',
  'session.purgeArchive',
  'session.purgeArchiveBatch',
  'session.rename',
  'body.subscribe',
  'session.removeAttachment',
  'session.restore',
  'session.revokeMessage',
  'session.setProject',
  'session.setSubagentDefaultEngine',
  'session.setSubagentEngineDefaultModel', 'session.setThinkingLevel', 'session.subagentAction',
  'session.subscribe', 'session.switch', 'session.unarchive', 'session.unsubscribe', 'session.workflowAction',
  'session.writeImage',
  // ── subagent 域 ──
  'subagent.setModel',
  // ── terminal 域 ──
  'terminal.attach', 'terminal.kill', 'terminal.list', 'terminal.resize', 'terminal.spawn', 'terminal.write',
  // ── tool 域 ──
  'tool.always_allow', 'tool.approve', 'tool.deny',
  // ── tts 域 ──
  'tts.configure', 'tts.getCapabilities', 'tts.getConfig', 'tts.speak',
  // ── usage 域 ──
  'usage.getAnalysis', 'usage.clearLedger',
  // ── workspace 域 ──
  'workspace.defaultSessionDir', 'workspace.detect', 'workspace.listRecent', 'workspace.record',
  'workspace.setPinned',
  // ── worktree 域 ──
  'worktree.create', 'worktree.list', 'worktree.listBranches',
  // ── (无前缀) 域 ──
  'auth', 'ping',
  // ── client 域 ──
  'client.ack',
] as const satisfies readonly ClientMessageType[]

/** 清单完备性编译期断言：Exclude 非 never（清单漏成员）时违反 T extends never 约束，编译错误信息列出成员名。 */
type AssertClientTypesNever<T extends never> = T
// export 使断言类型被消费（noUnusedLocals 不报 unused）；断言效力不变
export type _AssertClientTypesComplete = AssertClientTypesNever<Exclude<ClientMessageType, (typeof CLIENT_MESSAGE_TYPES)[number]>>


// ── Payload 类型定义 ────────────────────────────────────────────

/**
 * runtime 目标快照（connection-datasync-ssot §6.1）：连接目标的单一权威形态。
 *
 * 生产方 = Electron main 侧 supervisor（每次 spawn 更新并递增 seq）；消费方 = renderer
 * 连接控制器（启动与重连前经 GET_RUNTIME_TARGET_SNAPSHOT IPC 拉取，广播推送同形态载荷）。
 * 四字段并置消解「端口 / token / 实例」三路零散读取的目标判定歧义：
 * - seq：supervisor 进程内 spawn 计数，每次 spawn +1。唯一职责 = 过期快照防护——
 *   期望快照建立后仅接受更高 seq（同 seq 幂等、更低 seq 丢弃），防旧代快照把连接
 *   目标拉回旧实例（§6.3 裁决表）。seq 单调性以 supervisor 进程生命周期为界。
 * - runtimeId：spawn 时签发的实例标识（randomBytes 8 字节 hex，与 token 同点签发）。
 *   本职 = 「连的是谁」的核对锚（auth 应答回传值与此比对，不一致 fail-fast）；
 *   不用 token 兼任（凭据可热轮换，凭据变化 ≠ 进程变化）也不用端口兼任（重启常
 *   落回原端口，漏判重启）。
 * - port / token：runtime WS 端口与 auth 凭据（token 热轮换时快照随更新）。
 */
export interface RuntimeTargetSnapshot {
  /** 目标代数：supervisor 进程内 spawn 计数，每次 spawn +1（过期快照防护，见上注）。 */
  seq: number
  /** 实例标识：spawn 时签发的 randomBytes(8) hex。 */
  runtimeId: string
  /** runtime WS 监听端口。 */
  port: number
  /** runtime WS auth token。 */
  token: string
  // ── 远程互连扩展（desktop-remote-connect 设计，M1；形状 SSOT = ./remote-link）──
  // 三字段全部可选：本机目标（现状路径）恒缺省，存量 supervisor 产出与消费方零改动
  // 向后兼容；远程代理目标由 main RuntimeLink 在快照上补齐，renderer 据此判读差异面。

  /** 连接模式：local = 本机 spawn（现状，缺省等同）；remote-proxy = main 经远程 WS 透转。 */
  mode?: 'local' | 'remote-proxy'
  /** 远程主机信息（remote-proxy 态由 auth ack 握手学得；local 恒缺省）。 */
  hostInfo?: RuntimeHostInfo
  /** 远程连接状态（remote-proxy 态随 RuntimeLink 相位更新；local 恒缺省）。 */
  linkStatus?: RemoteLinkStatus
}

/**
 * project 写命令统一回执（connection-datasync-ssot §6.6）：runtime 唯一写入口的
 * 四命令（project.createProject / renameProject / removeProject / setActiveProject）
 * 共用形态——执行成功后的完整新状态整表回执（小表免增量 diff）+ revision 新值。
 *
 * revision 与状态并列（不并入 ProjectStoreState 类型）：revision 是文件写入代数
 * 水位，由命令执行 +1；load 回执（project.loaded）为 ProjectLoadReply（状态整表
 * + 当前 revision，命令首发 revision 的唯一来源）。
 * 回执同时供 §6.4 命令×同步交错判据（在途 load 回执按 revision 判旧丢弃）。
 * 失败不走本形态：统一 error envelope（renderer 保持命令前状态 + toast）。
 */
export interface ProjectCommandReply {
  /** 执行成功后的完整项目状态（整表）。 */
  state: ProjectStoreState
  /** 执行后的 revision 新值（命令执行成功恒 +1）。 */
  revision: number
}

/**
 * project.load 回执（connection-datasync-ssot §6.6）：完整项目状态整表（纯读，
 * 不改变 revision）+ 文件当前 revision 水位。存量文件无 revision 字段按 0 读。
 * revision 必填不并入 ProjectStoreState（那是磁盘/内存纯状态形态，见 shared/project.ts）：
 * 消费方（renderer project store）以本回执学得首发命令携带的期望 revision。
 */
export interface ProjectLoadReply extends ProjectStoreState {
  /** 文件当前 revision（存量无该字段的文件按 0 读）。 */
  revision: number
}

/** quota fetch/getCached/refresh 三 reply 的共享 payload（A2-4）：
 *  data=null 失败态时携带 reason（getCached 为内存中最近一次失败原因，
 *  UI 失败态 + 「查看上次成功数据」入口用，Phase B 渲染）。 */
export interface QuotaFetchResultPayload {
  data: import('./quota-types').NormalizedQuotaRow | null
  lastFetchAt: number | null
  reason?: import('./quota-types').QuotaFetchFailureReason
}

/** config.retryRules 的 reply/broadcast 形状（subagent-observability §3.3.12）：
 *  builtinRules = 编译期基线 ⊕ 远程覆盖合并后的内置层（settings 预设展示源，source 字段
 *  区分 builtin/remote）；customRules = 用户盘上态（settings 编辑 round-trip 对象）。
 *  verdict 词表与执行语义见 shared/retry-rules.ts。 */
export interface RetryRulesView {
  builtinRules: RetryableErrorRule[]
  customRules: RetryableErrorRule[]
}

/** 档位写请求的 tiers 元素（与读回 ModelTier 同形；thinkingLevel 缺省 = 派发时最高可用档）。 */
export type ModelTierInput = ModelTier

/** 档位表读回 view（session.modelTiers / config.modelTiers 的 reply/broadcast 同形载荷）：
 *  status/source/tiers/path 直接映射 extension-protocol 三态读 ModelTierTableRead；
 *  source 由会话覆盖文件存在性派生（不持久化）；empty 态 path = 会话覆盖文件期望路径
 *  （两份都不存在时唯一可操作落点）；error 仅 invalid 时存在（损坏原因，随 path 一起
 *  进「档位表损坏」错误态文案）。 */
export interface ModelTiersView {
  status: 'ok' | 'empty' | 'invalid'
  source: 'session' | 'global' | 'none'
  tiers: ModelTier[]
  path: string
  error?: string
}

/** config.setProvider 除 providerId 外的透传字段，与 IConfigService.setProvider 参数对齐。
 *  models 元素字段与 runtime ConfigModelDefinition 对齐（含 api/baseUrl/enabled 透传位，
 *  W2/W4 model 级配置不丢字段）。
 *
 *  写入语义（design catalog-provider-field-authority §3.5 D1「setProvider 契约变化」，
 *  协议形状不变、向后兼容，行为变化在 runtime 侧）：
 *  - catalog provider：忽略 `type`（协议是模型级属性，provider 级 api 无用户语义）；
 *    `baseUrl` 非空 = 设置网关（覆盖该 provider 全部模型端点）、显式空串带键 = 清除网关
 *    回退内置、未带键（undefined）= 不变（既有 merge 协议不动）。
 *  - custom 与模型级字段：空串 `name`/`baseUrl`/`apiKey`/`api` 按 pi schema 语义转译——
 *    `apiKey` 空串 = 清除（删键），其余 = 未指定（不写键）；pi 对空串的 minLength:1 校验
 *    会拒绝整个 models.json，故空串不得落盘。
 */
export interface SetProviderData {
  name?: string
  type?: string
  apiKey?: string
  /**
   * 认证方式（I6，wave-quick-setup-c）：ProviderQuickSetup.onSave 按所选认证方式填充，
   * runtime 写入 models.json 该 provider 条目旁。兼容旧数据：未设置时按 apiKey 格式推断
   * （$开头→env_var，非空→api_key）。
   */
  authMethod?: 'api_key' | 'oauth' | 'env_var' | 'ambient'
  /**
   * taiji 远程清单来源标记（remote-config 域 1，与 BuiltinProviderTemplate.remoteSource
   * 同值）：QuickSetup 从 taiji 清单模板创建时回传，runtime 写 extras remoteSource
   * （该 provider 参与远程模型更新的唯一判据；缺省 = 普通 custom，不参与自动更新）。
   */
  remoteSource?: string
  baseUrl?: string
  /** 自定义请求头（provider 级，与 ProviderInfo.headers 对齐）。 */
  headers?: Record<string, string>
  /** 是否把 apiKey 写入 Authorization header（与 ProviderInfo.authHeader 对齐）。 */
  authHeader?: boolean
  models?: Array<string | {
    id: string
    name?: string
    api?: string
    baseUrl?: string
    reasoning?: boolean
    input?: Array<'text' | 'image'>
    contextWindow?: number
    maxTokens?: number
    thinkingLevelMap?: Record<string, string | null>
    /** model 级自定义请求头（B-4b 白名单，pi ModelDefinitionSchema 内字段）。 */
    headers?: Record<string, string>
    /**
     * model 级计费（B-4b 白名单，pi ModelDefinitionSchema 内字段）。pi schema 要求
     * input/output/cacheRead/cacheWrite 四字段必填 number，runtime setProvider 校验后落盘。
     * tiers 可选透传（请求级分档定价，最高匹配阈值整单生效）。
     */
    cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; tiers?: Array<{ inputTokensAbove: number; input: number; output: number; cacheRead: number; cacheWrite: number }> }
    /** model 级启停（W2）。省略时默认 true，与 PiModelDefinition 同构。 */
    enabled?: boolean
  }>
  enabled?: boolean
}

/** 系统提示词配置（FR-6）。文件：<dataDir>/system-prompt.json。
 *  - replace: 替换 pi 核心系统提示词（走 --system-prompt CLI，**每次进程启动都生效**，含 restore/resume——D1 活定义依据；[HISTORICAL] 早期注释写"仅新建会话生效"与实装不符）
 *  - append:  追加注入（走 before_agent_start hook，每轮读配置热生效）
 *  - capability: taiji capability 固定注入段开关（schema v2 新增，D6）
 *  version: schema 版本号（SR1） */
export interface SystemPromptConfig {
  version: number
  replace: { enabled: boolean; prompt: string }
  append: { enabled: boolean; prompt: string }
  /**
   * 可选 = v1 存量 json 无此字段的常态形态。语义权威在扩展侧解析（消费方是
   * system-prompt 扩展的 before_agent_start hook，直接读原始 json）：缺字段/
   * 形态不对/文件损坏 → 按 enabled true 生效，仅显式布尔 false 关闭——与
   * replace/append 的「缺省 false」方向相反（capability 是 taiji 内置告知，
   * 默认开是设计裁决）。renderer 读侧对 undefined 同样兜底 true。
   */
  capability?: { enabled: boolean }
}

/** 终端配置（Phase 6 settings）。文件：<dataDir>/terminal.json。
 *  - shell: 默认 shell 路径（如 /bin/zsh）；空串则 fallback $SHELL → /bin/bash（win: powershell）
 *  - shellArgs: 传给 shell 的额外参数
 *  - fontSize/fontFamily: xterm 渲染偏好（纯前端，但合并进同一文件便于一次读写）
 *  - scrollback: xterm scrollback 行数上限
 *  - cursorStyle: 光标样式
 *  - bell: 是否响铃
 *  version: schema 版本号
 *  仅对新 spawn 的 PTY 生效（已启动的 PTY 不动态切换 shell）。 */
export interface TerminalConfig {
  version: number
  shell: string
  shellArgs: string[]
  fontSize: number
  fontFamily: string
  scrollback: number
  cursorStyle: 'block' | 'underline' | 'bar'
  bell: boolean
}

/**
 * 终端实例清单条目（`terminal.list` 对账 reply 的元素，terminal-multi-instance 设计 §3.3）。
 * runtime 侧 = 被查询会话在实例注册表（ptyMap 派生视图）上的存活全集。
 * - `terminalId`：实例编号 `term:<会话id>:<序号>`——序号会话内单调递增、单次 runtime 生命周期内永不复用；
 * - `alive`：存活态（清单来自注册表派生，当前恒 true；保留字段供 renderer 建档时置 ptyAlive 镜像）。
 */
export interface TerminalInstanceSummary {
  terminalId: string
  alive: boolean
}

/**
 * 终端实例路由错误码（terminal-multi-instance 设计 §3.3「网络消息」末条）。
 * 三码语义**互斥**：只有 `unknown_terminal_id` 是「注册成员资格的否定回执」，是 renderer 关闭沿
 * 三路径回收的**唯一**判据（平行检查只按 code 分档）——同码会把「仍在注册表内、进程仍活」的实例
 * 误判为幽灵并回收（条目消失、输出此后无人接收而进程继续跑）：
 * - `unknown_terminal_id`：对不存在实例的操作（write/resize/kill/attach 及 spawn 指定形态）——
 *   即「该 terminalId 不在 runtime 注册表」的否定回执，renderer 据此执行关闭沿三路径清理；
 * - `terminal_id_session_mismatch`：terminalId 的会话段与请求 sessionId 不一致（交叉校验拒绝）——
 *   走普通错误通道，**不触发回收**（实例仍活）；
 * - `terminal_id_required`：编号缺失（既有实例操作帧 write/resize/kill/attach）**或编号类型非法**
 *   （非字符串——数字 / null / 布尔 / 对象，含 `terminal.spawn` 指定形态）的**畸形帧拒绝**（设计 §3.3
 *   「缺 terminalId 即拒」防御 + 类型维度 fail-fast，由 runtime handler 发出）——不静默归一为「新建」、
 *   不是注册成员资格裁决，走普通错误通道，**不触发回收**。
 * 命名口径：仓库惯例 snake_case（对齐既有 `terminal_failed` / `record_not_found`）；设计文档已按
 * 实现回写为 snake_case（impl-plan §5 偏差表 D1），实现不得改写为 camelCase。
 */
export type TerminalRoutingErrorCode =
  | 'unknown_terminal_id'
  | 'terminal_id_session_mismatch'
  | 'terminal_id_required'

/**
 * 终端错误码联合（TerminalService 抛出 + handler 路由拒绝码）。
 * 其中 `terminal_id_required` 由协议入口 TerminalMessageHandler 在畸形帧拒绝时发出
 *（非 TerminalService 抛出）；其余由 TerminalService 以扁平错误抛出。
 * `resize_failed` / `kill_failed` / `not_found` 为存量保留码：**当前无抛出点**（保留 union 供消费侧
 * 穷尽，勿据以设计错误处理分支——实装语义以 `services/ports/terminal-service.ts` 头注为准）。
 */
export type TerminalErrorCode =
  | 'spawn_failed'     // pty.spawn 失败（shell 不存在/无执行权限）
  | 'not_found'        // 操作的 sessionId 无对应 PTY（存量保留、当前无抛出点；实例路由否定回执改用 unknown_terminal_id）
  | 'resize_failed'    // 存量保留、当前无抛出点（pty.resize best-effort：失败仅记 console、下次 fit 重试；见 services/ports/terminal-service.ts）
  | 'kill_failed'      // 存量保留、当前无抛出点（pty.kill 失败靠 onExit 幂等清理；见 services/ports/terminal-service.ts）
  | TerminalRoutingErrorCode
/** handler 对未知错误归一的兜底字面量（非 TerminalService 主动抛出，单列让 renderer switch 可穷尽） */
export type TerminalUnknownErrorCode = 'terminal_failed'
/** envelope code 字段的完整联合（业务码 + 兜底） */
export type TerminalEnvelopeCode = TerminalErrorCode | TerminalUnknownErrorCode

/**
 * folder 维度批量删除结果（session.deleteByCwd 的 reply payload）。
 * 用 `type =` 而非 `interface` —— 与 GitStatusResult 同理：interface 无隐式索引签名，
 * mock 用 `Record<string, unknown>` 接收 reply payload 时会报 TS2345（见 git.ts 注释）。
 */
export type BatchDeleteResult = {
  cwd: string
  deleted: string[]
  /**
   * failed 条目的 `code` 是封闭枚举（机器可读错误码，renderer 据此查 i18n 词条而非插值
   * runtime 原文——原文语言随 runtime 编译期定，en 用户不可读）。新码在此登记 + 同 commit
   * 补 renderer 映射（useSidebarSessionActions DELETE_FAILED_I18N_KEYS）与双语词条：
   *   - 'delete_generating'：会话正在生成中，删除被拒绝（runtime session-lifecycle delete
   *     生成中拒绝门，session-lifecycle-delete-gate.test.ts）
   */
  failed: Array<{ sessionId: string; error: string; code?: string }>
}

/**
 * rename-session 触发模式（设计 rename-session-three-modes §3.3 D1）。与 extension 侧
 * extensions/universal/rename-session/src/pure.ts 的 RenameMode 值域同构——跨包不 import，
 * 本处是协议层声明，供 runtime settings 通路（config.get/setRenameMode）与 renderer
 * 模式 Select 共用；默认 first-stop（三处默认值真相：pure.ts DEFAULT_RENAME_CONFIG /
 * package.json startupConfig.content / runtime rename-session-config.ts 镜像）。
 */
export type RenameMode = 'first-prompt' | 'first-stop' | 'agent-tool'

/**
 * rename-session 标题提示词风格（设计 rename-prompt-config）。与 extension 侧
 * extensions/universal/rename-session/src/pure.ts 的 RenameStyle 值域同构——跨包不 import，
 * 本处是协议层声明，供 runtime settings 通路（config.get/setRenamePrompt）与 renderer
 * RenameSessionPage 消费。三处默认值真相同批收敛（extension pure.ts DEFAULT /
 * runtime rename-session-config.ts 镜像 / 本协议类型）。
 *
 * custom = 用户自定义自由文本（customInstruction 字段承载，空串回落内置 slug 默认）；
 * 其余枚举值 = extension 内置词表（随 extension 版本升级自动跟随）。
 */
export type RenameStyle = 'slug' | 'sentence' | 'emoji' | 'topic' | 'custom'

/**
 * config.renamePrompt 的 reply 形状（具名 interface：mutation-reply-contract 清单检查的
 * 单行提取器取不到多行内联形状，多字段 reply 按既有惯例用具名声明承载字段断言）。
 */
export interface RenamePromptReply {
  style: RenameStyle
  /** 自定义指令自由文本（仅 style=custom 时被 extension 消费；空串 = 内置默认）。 */
  instruction: string
  /** 配置文件 JSON 损坏已回退默认（文件不存在 = 从未配置，非损坏）。 */
  corrupted: boolean
}

// ── plugin headerAction 帧载荷（plugin-header-action-modal-points AP-1）──

/**
 * headerAction 运行时更新帧载荷（AP-1；'plugin:headerActionUpdate'）。必带 sessionId
 * ——渲染端按 (sessionId, headerActionId) 写对应会话分区；badge ≤4 字符的截断由
 * 渲染端承担，帧面存原文（全文进 tooltip）。
 */
export interface HeaderActionUpdatePayload {
  pluginId: string
  headerActionId: string
  sessionId: string
  badge?: string
  tooltip?: string
  disabled?: boolean
  /** true = 入口整体不渲染（与 disabled 灰置正交）；缺省 false */
  hidden?: boolean
}

/**
 * 插件 views.update 载荷可选 meta（composer-tray-protocol D7）：角标/状态/进度动态
 * 信息，字段形状与扩展通道 WidgetMeta 同形但全字段可选（Partial）——插件托盘按钮
 * 的标题/图标取清单声明（D7：静态信息权威位 = contributes.views，两处来源会漂移），
 * title 仅作透传兼容（扩展通道语义），旧插件不传 meta = 按钮无角标无状态色。
 */
export type PluginViewMeta = Partial<WidgetMeta>

/**
 * 插件视图载荷基座（'plugin:viewUpdate' 广播与 'plugin:uiSnapshot' 快照条目共用——
 * 同构由类型引用构造性保证，快照回放与实时帧两路同函数）。
 *
 * 归属作用域 scope（provider-plugin-access U2，分区键由 sessionId 泛化）：wire 上
 * sessionId 与 mountId 二选一，runtime views-api 校验「恰好一个」——都缺或都给 →
 * INVALID_VIEW_SCOPE。guiTree 用 unknown[] 保持 shared 依赖最小化，消费端
 * isGuiComponent 收窄。
 */
export interface PluginViewPayloadBase {
  viewId: string
  pluginId: string
  guiTree: unknown[]
  updatedAt: number
  /**
   * 全量替换代际：同一 (scope, viewId) 下单调标记，清除后从 1 重新起算（runtime
   * 快照存储分配）。消费端**不做代际比较门控**——帧到达即整体替换旧树（不做增量
   * merge）：WS 有序传输 + 快照回放与实时帧同函数写入已保证时序，「清除后重起算」
   * 与代际比较门控冲突（重起的 generation=1 会被旧门控丢弃）。generation 的承重
   * 语义是「全量替换证据字段」；推送丢失由按 scope 定向拉快照收敛（ADR-0097
   * 拉为主、推补充），快照条目携带同一 generation。
   */
  generation: number
  /** 会话域归属：分区键 session:<sessionId>。与 mountId 互斥（恰好其一） */
  sessionId?: string
  /** 全局域归属（Provider 页等无会话挂载位）：分区键 global:<mountId>:<pluginId>。
   *  pluginId 取自 RPC 身份（fork 与 pluginId 一对一），不接受载荷自报 */
  mountId?: string
  /**
   * 容器位位置族章（composer-tray-protocol D1，开放字符串——已知族词表 SSOT =
   * core CONTENT_SLOT_PLACEMENTS）：会话域按插件清单声明的 placement 盖印（D6 存储
   * 资格制——未命中声明的会话域推树在 runtime 被拒，章必随声明而来）；全局域
   * mountId 分支维持现状不盖印。消费端（托盘 widget 区）按 placement === 托盘族
   * 过滤；快照链随批携带（广播与快照载荷同构，补收回写不丢章）。
   */
  placement?: string
  /** 角标/状态/进度动态信息（D7），形状见 PluginViewMeta；缺省 = 无角标无状态色 */
  meta?: PluginViewMeta
}

/**
 * 视图快照条目（'plugin:uiSnapshot'.views 元素）：与 'plugin:viewUpdate' 广播载荷同构
 * （经 PluginViewPayloadBase 引用构造性保证）。
 */
export type ViewSnapshotItem = PluginViewPayloadBase

/**
 * 插件 UI 快照（'plugin:uiSnapshot'，plugin.ui.snapshot 的 reply）：runtime 持有的每
 * (scope, id) 最新 headerAction 状态与视图树全集（或按过滤参数的子集）。快照条目
 * 与实时推送帧同构——渲染端喂同一 store 写入口，快照回放与实时帧两路同函数。
 */
export interface PluginUiSnapshotPayload {
  headerActions: HeaderActionUpdatePayload[]
  views: ViewSnapshotItem[]
}

/**
 * plugin:event 载荷（provider-plugin-access D9）：插件 → renderer 的业务事件上报
 * （插件侧经宿主 RPC notify `plugin.event` 转发广播）。首个消费方 = 凭据状态上报
 * （D5：插件是凭据有效性的权威，宿主只做展示映射）。channel 为插件自命字符串，
 * 上限 256 字节（PLUGIN_EVENT_CHANNEL_MAX_BYTES，超限 INVALID_ARGS 结构化拒绝）；
 * payload 形状由插件自定（unknown 透传，宿主不解释），字节上限 128KB
 * （PLUGIN_EVENT_PAYLOAD_MAX_BYTES，宿主 plugin.event RPC 入口序列化实测，超限
 * PLUGIN_EVENT_PAYLOAD_TOO_LARGE 结构化拒绝——全局广播通路不经 session push
 * 双档检查，入口拒绝即 C-comm-14 防线）。
 */
export interface PluginEventPayload {
  pluginId: string
  channel: string
  payload: unknown
}

/**
 * plugin.invoke reply 载荷（provider-plugin-access D9）：renderer → 插件业务方法调用
 * 的返回值信封（复用 commands-executor 执行链：pending 登记 / 超时取值 / 并发检查，
 * 路由键 = pluginId:method）。result 为插件方法返回值的 JSON 形态（unknown 透传）；
 * 请求级失败走统一 error envelope，不占用本信封。
 */
export interface PluginInvokeReply {
  result: unknown
}

/**
 * Provider 插件家族元数据（provider-plugin-access D1）：清单承载、Provider 页家族卡
 * 渲染。凭据来源两值：oauth = 浏览器授权流程；ide-extract = 本机 IDE 登录态提取。
 */
export interface PluginProviderFamilyMeta {
  /** 家族 id（如 wool-workbuddy；与该插件 manifest namespace 同值） */
  id: string
  /** 家族显示名（如 WorkBuddy） */
  displayName: string
  /** 厂商名（如 腾讯） */
  vendor: string
  credentialSource: 'oauth' | 'ide-extract'
  /** 上游可用模型数量（清单声明值，随清单热更新） */
  modelCount: number
}

/**
 * 插件清单条目（provider-plugin-access U5，v2-plugins.json 单条形状）：清单是「可安装
 * 插件列表」——发现与一键安装通道，不是白名单、不承担安全审核。
 */
export interface PluginCatalogEntry {
  /** 插件 npm 包名（安装 spec 基准；scoped 形态原样保留） */
  packageName: string
  pluginId: string
  displayName: string
  description?: string
  /** taiji 插件包版本。缺省 = 免钉版形态：安装时解析 npm latest、扩展配对跟随 wool-manifest（清单零维护） */
  pluginVersion?: string
  /** pi 扩展包版本。钉版形态与 pluginVersion 成对；免钉版/单产物条目省略（免钉版扩展版本由 wool-manifest 决定） */
  piExtensionVersion?: string
  /** Provider 家族元数据（Provider 页家族卡数据源；非 provider 插件省略） */
  family?: PluginProviderFamilyMeta
  /** manifest 能力声明摘要（安装确认卡知情展示，D3） */
  capabilities?: string[]
  /** manifest 读取路径声明（家目录相对路径；安装确认卡知情展示，D3） */
  readPaths?: string[]
  /**
   * 命名空间（provider-plugin-access D4）：仅本地已装条目回退（S15② available=false
   * 时合并已装插件构造条目）携带——renderer 条目识别的第二数据源（清单不可达时按
   * namespace 前缀识别插件条目，S15「已装 provider 的管理不受影响」）。清单条目
   * 不带（家族归属已由 family.id 承载）。
   */
  namespace?: string
}

/**
 * plugin.listAvailable reply（清单 service 组装的可安装视图）：条目附本地安装状态
 * 比对结果（比对基准 = 插件目录内 package.json 的 version，唯一事实）。
 *
 * available/stale/reason（provider-plugin-access S15①②，R-2 裁决 2026-10-24）：
 * 清单拉取元数据随 reply 本体下发，UI 两态呈现的数据源——
 * - available=false = 无缓存且拉取失败：plugins 为本地已装条目回退，UI 整页报错
 *   （与「缓存清单为空」区分呈现，不再是同形空态）；
 * - stale=true = 有缓存兜底但本次非「确认新鲜」路径（网络失败 / guard 拒绝）：
 *   UI 显示「清单可能不是最新」提示条；
 * - reason = 未刷新原因（network / invalid / throttled），排障可见。
 */
export interface PluginListAvailableReply {
  plugins: Array<
    PluginCatalogEntry & {
      /** 本地已安装同 pluginId 插件 */
      installed: boolean
      /** 已安装版本（包内 package.json version；未安装省略） */
      installedVersion?: string
      /** 清单版本 > 已装版本（「更新插件」动作的数据源，S26） */
      updateAvailable?: boolean
    }
  >
  /** 清单可用（有缓存或本次拉取成功）；false = 无缓存且拉取失败（S15② 报错态判据） */
  available?: boolean
  /** 缓存兜底生效且本次非确认新鲜（S15①「清单可能不是最新」提示判据） */
  stale?: boolean
  /** 未刷新原因（remote-config fail-safe 链产出；排障可见，UI 不消费） */
  reason?: string
}

/**
 * plugin.catalog reply（清单原始目录条目，含家族元数据）。available/stale/reason
 * 语义与 PluginListAvailableReply 对齐（同一清单拉取链产出）。
 */
export interface PluginCatalogReply {
  entries: PluginCatalogEntry[]
  /** 清单可用（有缓存或本次拉取成功）；false = 无缓存且拉取失败（S15② 报错态判据） */
  available?: boolean
  /** 缓存兜底生效且本次非确认新鲜（S15①「清单可能不是最新」提示判据） */
  stale?: boolean
  /** 未刷新原因（remote-config fail-safe 链产出；排障可见，UI 不消费） */
  reason?: string
}

/**
 * plugin.prepareInstall reply（provider-plugin-access U4/U6）：两段式安装第一段的
 * 确认卡知情面——暂存解压物 manifest 声明的全量透传（展示物 = 提交阶段校验物，同源），
 * 宿主全量展示后由用户确认（D3 知情第一层，S27）。结构对齐 runtime
 * PluginService.PluginInstallPreview 与 core SettingsTransport.PluginInstallPreview。
 */
export interface PluginPrepareInstallReply {
  /** 安全化目录名（@scope/pkg → scope__pkg），= 安装后 registry pluginId 与 installed.json key */
  pluginId: string
  packageName: string
  version: string
  capabilities: string[]
  readPaths: string[]
  permissions: string[]
  /** manifest 声明的命名空间（未声明时省略——非 provider 插件常态） */
  namespace?: string
}

/** plugin.confirmInstall reply：两段式安装第二段提交结果（失败携带文案，UI 可见不静默）。 */
export interface PluginConfirmInstallReply {
  success: boolean
  error?: string
}

/**
 * plugin.listVersions reply：npm registry 上该插件包的全部已发布版本（安装前版本
 * 下拉数据源）。versions 降序（新在前）；latest = dist-tags latest（下拉默认值）。
 */
export interface PluginListVersionsReply {
  /** 全部已发布版本，semver 降序（新版本在前） */
  versions: string[]
  /** dist-tags latest（下拉框默认选项「最新」对应的版本） */
  latest: string
}


// ── ClientMessage discriminated union ───────────────────────────

/** 每个 type 对应的 payload 类型映射 */
/**
 * session.workflowAction 的动作词表（B5/G5-3 扩展）：abort / resume 是旧域（workflow2）
 * 两动词（B6 删旧时收敛移除）；stop / discard / setModel 是 next 域 ops 三动词（值域与
 * shared WORKFLOW_RUN_ACTIONS 对齐，runtime control 薄转发 /workflows <verb> <runId>）。
 * 扩展与消费分离：G5-3 定义协议面与 runtime control，G5-4 renderer store 消费。
 */
export type WorkflowActionVerb = 'abort' | 'resume' | 'stop' | 'discard' | 'setModel'

export interface ClientMessageMap {
  'ping': Record<string, never>
  // auth：WS 传输层握手凭据（S1-W1）。token = Electron 主进程 spawn runtime 时生成的
  // 随机 32B hex（renderer 经 get-runtime-target-snapshot 快照并置读取 RuntimeTargetSnapshot.token / CLI 经 <dataDir>/runtime-token 文件获取）。
  'auth': { token: string }
  // presetId：session 创建时锁定的 pi 启动预设 id（设计文档 §4.1）。runtime 写入 .preset.json sidecar，
  // restoreSession 据此重建 pi args。可选——省略时 runtime 用默认预设。透传链路见 wave3。
  // modelOverride / thinkingOverride：Landing Model/Thinking Chip 的覆盖值（设计文档 §5.2）。
  // 优先级：Landing Chip override > preset.modelOverride/thinkingLevel > 全局默认。
  //   - modelOverride：模型 ID 字符串（如 'anthropic/claude-sonnet-4'），覆盖 preset.modelOverride
  //   - thinkingOverride：ThinkingLevel 值（= PI_THINKING_LEVELS 全集 7 值，含 'max'），覆盖 preset.thinkingLevel
  // 两者均可选——省略时按 preset 字段或全局默认回退。
  // landing 新建恒传 renderer resolveLaunchConfig 解析终值（D5 契约快照化，非 chip
  // 显式覆盖值）；fork/handoff/agent-managed create 走可选覆盖 + preset/默认 fallback 链。
  'session.create': {
    cwd?: string
    label?: string
    presetId?: string
    /** 归属 project id（D14 语义修正）：创建时归属当前 activeProject；空 = 默认项目兜底。 */
    projectId?: string
    modelOverride?: string
    thinkingOverride?: ThinkingLevel
    /**
     * clientUuid（create 幂等化，发现 B）：客户端幂等 id（同一次「新建任务」的网络重试
     * 复用同一 uuid）。runtime 按其去重——同 uuid 的 create 重复到达（backstop 超时/WS
     * 断连后客户端放弃重试，而 runtime 侧 spawn 正常完成）时返回已建 session，不重复
     * spawn/建号（登记范围 = session-lifecycle create-idempotency：in-flight 共用同一
     * Promise + 成功记录短保留 TTL 后回收）。省略 = 每次 create 独立创建（旧行为，向后兼容）。
     * 与 message.send 的 clientUuid 是互不相干的幂等键空间（本键无 u-<uuid> 形态约定）。
     */
    clientUuid?: string
  }
  'session.delete': { sessionId: string }
  // session.deleteByCwd：批量删除指定 cwd（folder）下所有 session（folder 维度清理）。
  'session.deleteByCwd': { cwd: string }
  'config.sessions': Record<string, never>
  // session.list（W4b 通用查询，设计 §3.3.1）：过滤参数只存在于本纯查询消息——
  // config.sessions 是广播+查询双用消息（广播侧 28 处零参调用），不能承载过滤参数。
  // - surface：展示归属过滤（'sidebar' 侧栏口径 / 'btw' 抽屉线口径；缺省不过滤）。
  // - mainSessionId：btw 线归属主会话过滤（只对 surface='btw' 条目有意义；缺省不过滤）。
  // 无参 = 全量（与 config.sessions 查询侧同形，供抽屉/调试用）。调用侧按口径显式传参
  // （搜索显式传 {surface:'sidebar'}，不依赖无参默认语义）。
  'session.list': { surface?: SessionSurface; mainSessionId?: string }
  'session.switch': { sessionId: string }
  'session.restore': { sessionId: string }
  'session.forceQuit': { sessionId: string }
  // session.revokeMessage（消息撤回设计 D2）：targetId = 消息 id 原样（不钉形态）。
  // [消息域重构] 消息 id 两个互斥空间——live 乐观气泡（= runtime messageId）与 history
  // 基线 / 重开后的 pi entryId（8 位 hex）；形态分派定位是编排侧职责（locateTarget），
  // 契约层统一为 string。例外：U8 外来条目保留原 id 可为裸 uuid 形态——撤回分派对 uuid
  // 形态目标走裸标记通道收编（见 revoke-orchestrator locateTarget）。
  // @deprecated（v13.1 E 档 V-12）：agent 侧入口 = message_manage 工具；本帧 renderer 专用。
  'session.revokeMessage': { sessionId: string; targetId: string }
  // session.editAndResend（edit-resend 设计）：targetId = 被编辑 user 消息 id 原样（live 态
  // runtime messageId / 基线与重开态 pi entryId，形态分派定位 = 撤回同款 locateTarget）。
  // content = 编辑后文本（segmentsToPrompt 产物，与 delivery.submit 同一文本构造）；
  // messageId = 新消息 id（[消息域重构] 由 runtime 签发——与 delivery.submit 同义，wire
  // 字段名 clientUuid 已收口为 messageId）。
  // segments 缺省不带键；images 不在 payload（P-07-5 wave-1 死契约面清理：全仓零生产者，
  // 唯一调用方恒传 undefined——删除而非保留死参数）。
  'session.editAndResend': {
    sessionId: string
    targetId: string
    content: string
    messageId: string
    segments?: Segment[]
  }
  // ^ @deprecated（v13.1 E 档 V-12）：agent 侧入口 = message_manage 工具；本帧 renderer 专用。
  // session.history 参数（D4 中期分页协议，u6-paging-protocol）：
  // - 不带 cursor：最近窗口（u4b 双预算现状）——「打开/切入 session」与 hydrate 通路。
  // - 带 cursor：游标翻页——cursor = turn 边界锚点 entryId（renderer 当前窗口最早消息的
  //   piEntryId），返回该锚点之前的最近 limitTurns turns（仍受 maxBytes 字节预算、单 turn
  //   原子性、首 turn 豁免语义，同 u4b）；活跃/离线两路径共用同一参数语义。
  // - cursor 指向的消息已不存在（被清理 / 超出预算扫描域）→ 返回空页 + truncated=false
  //   （翻页到头语义，不报错）。
  // limitTurns/maxBytes 缺省回落 HISTORY_BUDGET.RECENT_TURNS / HISTORY_BUDGET.MAX_BYTES。
  // [chat-log T-c] reason：重同步触发路径（可选，缺省 'unspecified'）——runtime 写进
  // 「重同步诊断记录」日志（api.md「配置」节），core 消费方不读 reply 侧变化。
  'session.history': { sessionId: string; cursor?: string; limitTurns?: number; maxBytes?: number; reason?: ResyncReason }
  'session.getCommands': { sessionId: string }
  'session.getContext': { sessionId: string }
  // 派发模型档位域（session 覆盖表三 RPC，model-tiers）：reply 复用 session.modelTiers 载荷
  //（payload 带 sessionId + view）。set 的 tiers 整表覆盖（校验失败零写入零广播）。
  'session.getModelTiers': { sessionId: string }
  'session.setModelTiers': { sessionId: string; tiers: ModelTierInput[] }
  // clear = 删会话覆盖文件恢复继承；无覆盖时幂等返回当前 view。
  'session.clearModelTiers': { sessionId: string }
  // session.getMessageCount（悬停详情卡消息计数，通道 2）：reply 同名 { sessionId, count }。
  // 文件不存在（pi 延迟写入窗口）= count 0（非错误）；读文件失败走 error envelope。
  'session.getMessageCount': { sessionId: string }
  // session.getState（权威拉取与冷读，W2）：按 sessionId 拉运行时状态。reply 同名
  // { sessionId, modelId?, thinkingLevel? }；活/冷会话同一入口（I6），读状态不启动进程。
  'session.getState': { sessionId: string }
  // session.getGenStats（D4）：生成指标恢复路径。
  // reply = session.stats_update payload 同形（无任何数据时 speed/cacheRatio 全 null + model 缺省）。
  'session.getGenStats': { sessionId: string }
  'session.getTraceEntries': { sessionId: string }
  'session.fetchCurrentSystemPrompt': { sessionId: string }
  // session.compactBackground：customInstructions 原样透传扩展侧（runtime 侧 percent 编码
  // 进内部命令 args，扩展侧解码——编码是传输细节不出 wire 契约）。
  'session.compactBackground': { sessionId: string; customInstructions?: string }
  'session.rename': { sessionId: string; name: string }
  // session.setProject：手动归类（SessionItem「归入项目」菜单）。
  // runtime 写 `<sessionFile>.project.json` sidecar + 刷新列表广播。projectId 空 = 归回默认项目。
  'session.setProject': { sessionId: string; projectId: string }
  // fork：从 srcSessionId 截断到 fromPiEntryId（pi JSONL entry id，前端 Message.piEntryId），
  // includeFrom=true 保留到该 entry（含），false 保留到该 entry 前（不含）。
  // runtime 按 fromPiEntryId 在源 session JSONL 树回溯截断，写新 JSONL，switch_session 加载。
  // fromPiEntryId 缺失（RPC 路径读取的 session 无 piEntryId）时，用 fromMessageTimestamp +
  // fromMessageRole fallback 读 JSONL 按 timestamp 匹配 entryId（HISTORICAL: 2026-07-16）。
  //
  // ⚠️ timestamp fallback 精度风险（W21）：
  // 调用方应优先传 fromPiEntryId 确保精确匹配。一旦走 fromMessageTimestamp fallback，
  // 当 timestamp + role 在容差内仍匹配失败时（session-service.resolveEntryIdByTimestamp），
  // runtime 只 console.warn 后 fallback 取 msgEntries[last]——用户以为 fork 到消息 A，
  // 实际可能 fork 到完全不相关的最近一条。前端在能取到 piEntryId 时务必走 RPC 之外的路径
  // （如 session.history 返回的 message 已填充 piEntryId）以保证 fork 点语义正确。
  'session.fork': {
    srcSessionId: string
    /** pi JSONL entry id（精确匹配，优先使用）。缺失时走 timestamp fallback（见上方风险注释）。 */
    fromPiEntryId?: string
    /** timestamp fallback 匹配键（Unix ms）。匹配失败会静默 fallback 到最近一条 message（非用户期望 fork 点）。 */
    fromMessageTimestamp?: number
    /** timestamp fallback 辅助收窄键（与 timestamp 配对，缩小匹配范围）。失败同样 fallback 到最近一条。 */
    fromMessageRole?: string
    includeFrom?: boolean
    label?: string
    /** Staging Mode（ADR-0056）：composer 暂存的模型覆盖（"provider/modelId" 格式）。
     *  存在时优先于源 session preset 的 modelOverride；不存在时继承源 preset。 */
    modelOverride?: string
    /** Staging Mode：composer 暂存的思考等级覆盖（合法值见 PI_THINKING_LEVELS，shared 权威词表）。 */
    thinkingOverride?: ThinkingLevel
  }
  // handoff：在源 session 触发 fast-handoff（agent-driven 模式）——runtime HandoffService 让源 session
  // 跑 handoff turn（内置 HANDOFF_PROMPT_TEMPLATE）生成文档 → 从 agent_end 提取 text → 新建 session
  // 由 runtime 注入 doc 触发新 turn。与 fork 的区别：fork 从某点分叉继承历史；handoff 不继承历史，
  // 只注入文档（"打包交接到新线程"）。reply sanitize 后拼到 handoff prompt 末尾告知 agent 下一 session 关注点。
  // 完成经独立通道 session.handoffComplete 广播，reply 是 message.status ack（前端不读 payload）。
  // Staging Mode（ADR-0056）：modelOverride/thinkingOverride 来自 composer 暂存态的模型选择，
  // 用于新 session 创建（源 session turn 仍用源 session 自身模型，不受 override 影响）。
  'session.handoff': {
    sessionId: string
    reply?: string
    modelOverride?: string
    thinkingOverride?: ThinkingLevel
  }
  // abortHandoff：中断进行中的 handoff（runtime client.abort + 清 listener/timer/inflight）。
  // onTurnEnd 检测 aborted 标记跳过新建/注入。无进行中 handoff 时 no-op。
  'session.abortHandoff': { sessionId: string }
  // subagent 列表/对话流读取（runtime 直读主 session JSONL + subagent JSONL，不依赖扩展）
  'session.getSubagents': { sessionId: string }
  'session.getSubagentHistory': { sessionId: string; subagentId: string }
  // session.getSubagentStreamState（B2 subagent-stream-chunk §4.1）：subagentId 定位目标
  // subagent 实例；reply 与 request 同名（payload 消费型，形状见 ServerMessageMapBase）。
  'session.getSubagentStreamState': { sessionId: string; subagentId: string }
  // plan 模式（plan 模式重设计 D1-⑥/D5）：getPlanState 状态首次拉取，reply 复用 session.planState
  // 广播 payload（同 session.getSubagents → session.subagents 复用形态）；abortPlan 为 PlanModeBar
  // 退出命令（确认 Popover 后），
  // reply ack——退出结果经派生视图链 session.planState 广播推回，失败走 error envelope（E9）。
  'session.getPlanState': { sessionId: string }
  'session.abortPlan': { sessionId: string }
  // [U7] 子代理引擎配置读写（payload：set 带 engineId；get 无参）
  'session.getSubagentEngineConfig': Record<string, never>
  'session.setSubagentDefaultEngine': { engineId: string }
  // engine-provider-unification D5：per-engine 默认模型写入（runtime 写 config.json engineDefaults
  // 键，写入前校验 modelRef ∈ 该引擎模型清单；engineId/modelRef 回显见 mutation reply）。
  'session.setSubagentEngineDefaultModel': { engineId: string; modelRef: string }
  // workflow 列表读取（不依赖扩展）：getWorkflows 走 runtime 每会话
  // 内存派生视图（[W1 读路径换源]，主 session JSONL 全文重读已退役，oversize 兼容
  // 路径除外——见下方 reply 段注释）
  'session.getWorkflows': { sessionId: string }
  // workflow 生命周期操作（tray-panel-interact §3.3 D4：abort 与 resume 同款 slash command
  // 转发通道，命令轮无模型调用）。resume 仅对 interrupted 形态（terminal 由扩展侧资格校验拒绝）。
  // B5/G5-3 动词扩展：flag（TAIJI_WORKFLOW_ENGINE=next）下新增 stop / discard / setModel 三动词
  //（runtime control 薄转发 /workflows <verb> <runId> 到该会话 pi；abort/resume 旧动词走旧路径不动）。
  // model：setModel 必填的模型选择（G5-4 冻结契约窄口传 ModelSelection；runtime control
  // 序列化为 canonical ref 'provider/modelId[:thinkingLevel]' 注入 /workflows model 命令——
  // 词形展开 / canonical / 目录凭据校验归扩展侧 resolveModel 单源，runtime 不解析，
  // 不可解析由扩展 notify 显式上报）。
  // 旧域两动词对应旧 wire 形态（B6 删旧时收敛 union）；动作词表完整形状见 WorkflowActionVerb。
  'session.workflowAction': { sessionId: string; action: WorkflowActionVerb; runId: string; model?: ModelSelection }
  // workflow 可视化两条拉取 RPC（workflow-visualization 设计 §3.1-4/§3.1-5）：
  // sessionId 定位 session 的 run log 目录（workflow/runs/，子代理流所在）+ 对齐 workflowAction
  // 的双参数先例；runId 为 run 级标识（wf- 前缀）。
  'session.getWorkflowRunEvents': { sessionId: string; runId: string }
  'session.getWorkflowDag': { sessionId: string; runId: string }
  // workflow 域重做（next）两条拉取 RPC（B5/G5-3）：request/reply 同名 payload 消费型
  //（session.list / session.import 先例）；reply 形状见 ServerMessageMapBase 的
  // WorkflowNextListReply / WorkflowNextEventsReply 与 'workflowNext:event' 增量帧。
  'session.workflowNextList': { sessionId: string }
  'session.workflowNextEvents': { sessionId: string; runId: string }
  // session.workflowAction：subagent 生命周期/定向消息操作（cancel/message/start，对称 workflowAction
  // 的扩展 slash command 转发）。runtime 经 client.prompt("/subagents <action> ...") 调扩展（不经 LLM）。
  // 字段按 action 取用：cancel 用 subagentId，message 用 subagentId+text，start 用 slug+task
  // （composer 四符号设计 §3.3.4——@ 定向消息直达 subagent，不走主 agent prompt 通道）。
  // text/task 的换行由 runtime encodeDirectiveText 编码为字面 \n、反斜杠编码为 \\（命令保持单行），
  // extension 侧 decodeNewlineEscapes 互逆还原（设计 §3.3.3 / 探针 P3）。
  'session.subagentAction': { sessionId: string; action: 'cancel' | 'message' | 'start'; subagentId?: string; text?: string; slug?: string; task?: string }
  // wave:runtime-patch ipc-converge-a3 W2：业务持久化写 WS 请求 payload（从 main IPC 原样搬，零字段变更）。
  // writeImage：base64 解码后写 attachments（sessionId 空降级 tmpdir，persisted 反映落地位置）。
  // migrateImage：landing 落 tmpdir 的图，session 创建后 move 到 attachments（fromPath 白名单守门）。
  // [消息域重构] session.writeSegments 载荷已删除（RPC 整体退役）：segments.json sidecar
  // 由 runtime 受理时直写（segments 随 delivery.submit 载荷上网）。
  'session.writeImage': { sessionId: string; base64: string; mimeType: string; name: string }
  'session.migrateImage': { fromPath: string; sessionId: string; fileName: string }
  // session.removeAttachment（mobile 债务 W2）：删 attachments 文件。只收 fileName（writeImage
  // 生成形态 = <uuid>-<name>.<ext>）不收 path——runtime 按 getAttachmentsDir(sessionId) 推导落点。
  'session.removeAttachment': { sessionId: string; fileName: string }
  // session.subscribe（runtime-message-bus wave:runtime-wiring 补登记，对应 IF6 契约）：
  // renderer 切换/创建 session 时调用，触发 bus.subscribe 注册订阅 + 拉 ring snapshot。
  // fromSeq 可选：重连场景带 lastSeenSeq，bus 返回 seq > fromSeq 的增量
  // （若 ring 内已淘汰 fromSeq 之前的消息则返回全量 snapshot + reply 标记 gap=true）。
  // reply 'session.subscribe' { snapshot: ServerMessage[]; lastSeq: number; gap?: boolean }。
  // [chat-log T-c] reason：同 session.history（重连 / runtime 重启 / seq 回拉的路径标注）。
  // includeSnapshot（E7 轻量订阅）：false = 轻量订阅——仅订阅状态/生命周期帧（reply 只带
  // stateSnapshot/lastSeq），不拉消息快照与 entries；缺省 true = 完整快照订阅（向后兼容，
  // 既有客户端零改动）。
  'session.subscribe': { sessionId: string; fromOrdinal?: number; fromSeq?: number; reason?: ResyncReason; includeSnapshot?: boolean }
  // session.unsubscribe（runtime-message-bus wave:runtime-wiring 补登记，对应 IF7 契约）：
  // renderer 切走 session 时调用（可选），触发 bus.unsubscribe 减少不活跃 session 的 live push 开销。
  // 不调也安全——ws 断开时 ConnectionManager.onClose → bus.unsubscribeAll 兜底。
  // reply 'session.unsubscribe' undefined（ack 型，ReplyPayloadMap 已定 void）。
  'session.unsubscribe': { sessionId: string }
  // client.ack（chat-log 方案 A，docs/chat-log/api.md「命令」节）：消费方每应用一批记录 /
  // 提示后回水位（fire-and-forget，无 reply）。watermark = 已应用记录的 bus seq 水位；
  // runtime transport 出站层据此判定消费方滞后并合并同块 delta（perf-batch / conflation-ack
  // 枝消费；log-core 段仅登记契约，core 侧发送点随 T-b 落地）。
  'client.ack': { sessionId: string; watermark: number }
  // session.importCandidates / session.import（docs/design/import-session.md（已删除，git 可追溯）§3.3 D5）：
  // 导入 pi 会话两步流：importCandidates 拉候选列表（对话框/搜索/切目录），import 执行导入。
  'session.importCandidates': ImportCandidatesRequest
  'session.import': ImportRequest
  // session.logDump（chat-log-filelog 验收 / 诊断 RPC）：只读导出文件侧确认段。
  // sinceOrdinal 为排他下界；省略时导出全部确认。
  'session.logDump': { sessionId: string; sinceOrdinal?: number }
  // body.subscribe（chat-log 方案 A，docs/chat-log/api.md「命令」节）：按需拉取某块正文
  // （思考链点开）。key = 所属 assistant 的 live key，contentIndex = 块在 pi content array
  // 中的索引。reply 为 from:0 全量体；closed=true 表示块已闭合（后续无 delta，权威体以
  // block_end 记录为准）。
  'body.subscribe': { sessionId: string; key: string; contentIndex: number }
  // notice.append（chat-log 方案 A，docs/chat-log/api.md「命令」节）：客户端发起的对话流提示行
  // （mobile 壳 appendActionNotice 六类动作通知）→ runtime 产 notice 记录并发布（分配 seq、
  // 入日志），替代 store 直插 system 行；现状「断线重连保留、重开消失」语义保持（同 runtime
  // 生命周期内可得）。只允许 mobile-action 一种 kind——taiji 自产提示由 runtime 自己产，
  // 不经本 RPC。
  'notice.append': { sessionId: string; kind: 'mobile-action'; text: string; details?: Record<string, unknown> }
  // session 归档域三 RPC 请求（session-archive 设计 D5；payload 形状 SSOT = ./archive）。
  'session.archive': SessionArchiveRequest
  'session.unarchive': SessionUnarchiveRequest
  'session.purgeArchive': SessionPurgeArchiveRequest
  // session.purgeArchiveBatch：批量彻底删除（单次扫描定位 + 有限并发 + 广播合并；请求形状 SSOT = ./archive）。
  'session.purgeArchiveBatch': SessionPurgeArchiveBatchRequest
  // config.archives：归档列表拉取（无参数——列表 = 归档目录扫描全量派生，D9 不变量 3）。
  'config.archives': Record<string, never>
  // message.send：images 是 Cmd+V 富呈现通路的图片数据（base64，不含 data: 前缀）。
  // runtime 适配层（rpc-client）补 type:'image' 组装成 pi 的 ImageContent。
  // 不带 type 字段（type 是 pi 私有，runtime 适配层负责补）。
  // clientUuid（session-occupancy-send-closure D2/D5）：客户端生成的幂等 id（内核条目 id /
  // 出站裸标记身份源，投递所有权内核 D2）——[u5a 注记] 前身「拒绝时经 send.rejected 广播原样
  // 带回供 renderer 消歧」的消费路径已退役（内核排队取代拒绝），字段保留为投递身份透传。
  // [HISTORICAL] subagent 可选字段已删除（composer 四符号设计 D2）：曾经的 marker 半成品通道
  // （base64 隐藏注释前缀拼进主 agent prompt，extension 侧零消费方，且经主 agent 转发违背
  // 「直达 subagent」目标）——定向消息改走 session.subagentAction(message/start)。
  'message.send': { sessionId: string; content: string; images?: Array<{ data: string; mimeType: string }>; clientUuid?: string }
  'message.abort': { sessionId: string }
  // [MF-1-8 退役] message.steer / message.follow_up payload 条目已删除：runtime transport
  // 路由 + dispatcher 转发路径同 commit 删除（u5a 退役条件兑现），消费方经 delivery.submit
  // 统一提交（lane 由内核判定；追加语义 = intent 字段）。
  // message.bash：composer 直接执行 bash 命令（不经 LLM turn）。command 原样透传 pi bash RPC，
  // excludeFromContext 控制是否进 LLM 上下文（pi bash excludeFromContext 参数，透传不转换）。
  'message.bash': { sessionId: string; command: string; excludeFromContext?: boolean }
  // message.abortBash：取消进行中的 bash 执行（调 pi abort_bash）。
  'message.abortBash': { sessionId: string }
  // ── delivery 域（投递所有权内核 D1/D5，u-contracts 契约先行；行为实现归 u1/u2/u3a）──
  // delivery.submit：renderer 统一提交入口（D1——renderer 不做 lane 路由，乐观气泡后一律
  // submit，lane 判定单一实现归 runtime 内核）。[消息域重构] 消息身份由 runtime 签发：
  // 请求载荷不再携带 clientUuid（旧可选兼容字段已删），回执返回 runtime 生成的 messageId。
  // images 可选（形态对齐 message.send，D9④ TextPayload.images 协议范围）。reply 携带初始
  // lane 与条目态（D5）；同步失败走 error envelope（内核 FIFO 无界，正常路径无拒绝态）。
  // segments 可选（ADR-0043 快照）：富消息提交时随 payload 上网，runtime 受理时按
  // messageId 直写 segments.json sidecar——cancel/drain reply 回草稿时原样返回（提交侧
  // 不传 = 纯文本恢复，不携带）。
  'delivery.submit': {
    sessionId: string
    content: string
    images?: Array<{ data: string; mimeType: string }>
    segments?: Segment[]
    /** 投递意图（B1 裁决：timing 是用户意图，lane 是内核派生；缺省 = 内核缺省 = steer 语义）。
     *  词表与 @zhushanwen/session-delivery DeliveryIntent 逐字对齐（两包互不依赖的协议对齐义务，
     *  赋值兼容检查在 runtime 装配处）。'after-run' = followUp（本轮停处延展，结束后另起一轮）。 */
    intent?: 'interrupt-at-turn-boundary' | 'after-run'
  }
  // delivery.cancel：单条撤销（V9/V10）。queued 态立即移除；投递中（在底层通道槽位）走
  // 队列级收回-重投路径（D3 复用对账回收）；已 delivered 或收回失败 = 不可撤（§3.4，
  // 条目由对账器下轮兜底）。reply 携带全文 + segments 快照（D7/ADR-0043）——segments 源 =
  // 提交时随 delivery.submit 上网的快照（runtime 持有），renderer 刷新后从 session.delivery
  // 帧恢复的条目本地无原始 segments，chips 回草稿依赖 reply。
  'delivery.cancel': { sessionId: string; messageId: string }
  // delivery.drain：forceQuit 全量回收（D10——abort 不清队列，仅 forceQuit drain），V11。
  // reply 返回全部条目文本（发送序）供草稿恢复，含 segments 快照（D7/ADR-0043；快照源同上）。
  'delivery.drain': { sessionId: string }
  // delivery.resync：断连/刷新重连后 renderer 重报本地未确认条目（D5），messageId 幂等
  // 去重（[消息域重构] 语义收缩 = 返回当前 pending 投影，对账/判重退役）。reply.deduped =
  // 仍 pending 的条目 id（调用方据此对账本地残留）；存留条目的权威状态经 session.delivery
  // 全量快照帧恢复（last-value 单源，reply 不重复携带，防双源分叉）。
  'delivery.resync': { sessionId: string; messageIds: string[] }
  // delivery.peek（chat-flow-consistency D6）：✎ 编辑预填的只读取回通道——返回条目全文 +
  // segments 快照（队列行 preview 是截断文本，禁止当全文消费）。found=false = 条目已不在
  // 内核活跃集（已投递 / 已撤销 / runtime 重启），前端提示后放弃本次编辑（锚定随之解除）。
  'delivery.peek': { sessionId: string; messageId: string }
  // delivery.edit（chat-flow-consistency D6）：发送侧原位替换——语义 = 替换指定条目内容且
  // 排队位置保持不变（条目 id 不变）；收回-全部-保序重投是 runtime 编排内部细节，上层不可
  // 依赖。content/segments 形态与 delivery.submit 一致（segments 快照随替换更新，后续撤销
  // 回草稿取新快照）。
  'delivery.edit': { sessionId: string; messageId: string; content: string; segments?: Segment[] }
  'config.getProviders': Record<string, never>
  // 进入 Settings Provider 页时触发远程模型目录刷新（无参：刷新列表内全部 catalog provider）
  'config.refreshProviderCatalogs': Record<string, never>
  // quota presets 合并视图拉取（基线 ⊕ 远程 quota-fetchers.json presets；remote-config 域 2）
  'config.listQuotaPresets': Record<string, never>
  'config.setProvider': { providerId: ProviderId } & SetProviderData
  'config.deleteProvider': { providerId: ProviderId }
  // wave4：provider 启用切换（wave3 RPC 链路在 wave4 补全）。enabled=false 时 runtime 移除白名单 pattern，
  // 若 default 承载该 provider 会重选并广播 config.defaults（见 settings-message-handler）。
  'config.toggleProviderEnabled': { providerId: ProviderId; enabled: boolean }
  // wave4：按体系移除 provider。kind 来自 ProviderInfo.kind（wave2 聚合层标注），catalog 清凭据/custom 删条目。
  'config.removeProviderByKind': { providerId: ProviderId; kind: 'catalog' | 'custom' }
  // provider-instances 设计（api.md 读写面）：实例 CRUD 专用 RPC。create/update 凭据形态
  // 只收明文与 $ENV 模板（`!` 前缀 runtime 拒绝，R12）；instanceOf 必须是编译期快照内置 id。
  // 载荷字段只有 name / apiKey（create 另带 instanceOf）：端点 baseUrl 与请求头属 provider
  // 定义层，不在实例面——携带即被 runtime 以 instance_field_invalid 拒绝，故类型不声明。
  'config.providerInstances.create': {
    instanceOf: ProviderId
    apiKey?: string
    name?: string
  }
  'config.providerInstances.update': {
    providerId: ProviderId
    name?: string
    apiKey?: string
  }
  'config.providerInstances.delete': { providerId: ProviderId }
  'config.providerInstances.setEnabled': { providerId: ProviderId; enabled: boolean }
  'config.setToolPermissions': { permissions: Record<string, string> }
  // 模型发现 / 测试连接共享入口（design catalog-provider-field-authority §3.5 D4）。
  // discover 模式：拉 GET /v1/models（baseUrl 必填），只对 custom provider 有意义；
  // test 模式：按模型协议分组发真实最小请求（providerId 必填，baseUrl/apiKey 忽略，
  // 凭据经 runtime 唯一的 provider 凭据解析通道取）；test + modelId = 单模型测试
  // （per-model 行内入口，只测该模型一行，不做代表模型分组）。
  'config.discoverModels': {
    baseUrl: string
    apiKey?: string
    providerType?: string
    providerId?: string
    /** 缺省 'discover'，向后兼容旧调用方（runtime CLI 等）。 */
    mode?: 'test' | 'discover'
    /** test 模式的单模型测试目标（省略 = 按协议分组选代表模型，旧行为）。 */
    modelId?: string
  }
  // W3 默认模型持久化：前端设置全局默认模型，runtime 调 configService.setDefaultModel 写 settings.json。
  'config.setDefaultModel': { provider: ProviderId; modelId: string }
  'config.scanSkills': { sources: string[] }
  // W2（cw-2026-07-21-scan-project-agents-skills）：按 session cwd 拉 project skill（.agents/skills + .taiji/skills）。
  // 与 config.scanSkills 区分：scanSkills 扫 sources 数组候选加入 discovery；scanSessionSkills 扫某 cwd 已生效目录。
  'config.scanSessionSkills': { cwd: string }
  // W4（cw-2026-07-21-fix-ask-user-ime）：landing 全局 skill 走 skillRegistry globalCache（经 RPC），
  // 不走 settingsStore.skills（FR-5：landing 全局 skill 与配置态扫描解耦）。
  'config.getGlobalSkills': Record<string, never>
  // W4：按 cwd 拉项目 skill（skillRegistry projectCache，首次扫描 + watcher，命中缓存零开销）。
  // 与 config.scanSessionSkills 区分：scanSessionSkills 直接调 configService.loadSkills(cwd)（无缓存无 watcher），
  // getProjectSkills 走 skillRegistry（带缓存 + 文件监听，W1 单例）。
  'config.getProjectSkills': { cwd: string }
  'config.setSkill': { skill: SkillInfo }
  'config.deleteSkill': { skillId: string }
  'config.scanAgents': { sources: string[] }
  'config.setAgent': { agent: AgentInfo }
  'config.deleteAgent': { agentId: string }
  /**
   * 目录级管道写入（ADR-0021 §5）：dirs 为有序 SkillDirConfig[]（含 scope），靠前覆盖靠后。写 discovery.json。
   * v2：写入侧带 scope，消费端（skill-dirs.ts）直接读 scope 决定 project/global 归属，不再推断（方案 §2.5 路径 A）。
   */
  'config.setSkillDirs': { dirs: SkillDirConfig[] }
  'config.setAgentDirs': { dirs: SkillDirConfig[] }
  'config.setExtensionDirs': { dirs: SkillDirConfig[] }
  'config.getSystemPrompt': Record<string, never>
  'config.setSystemPrompt': { config: SystemPromptConfig }
  'model.list': Record<string, never>
  'model.switch': { sessionId: string; provider: ProviderId; modelId: string }
  // subagent.setModel 请求（subagent-model-switch §7.1 wire 契约，U1 消费）：
  // subagentId = chat 域 subagent 实例目标（chat 应答两型）；runId = workflow run 级全切目标
  // （聚合应答三组件）。两键互斥按目标二选一；provider/modelId 平铺照 model.switch 形态。
  'subagent.setModel': { subagentId?: string; runId?: string; provider: ProviderId; modelId: string; thinkingLevel?: string }
  'session.setThinkingLevel': { sessionId: string; level: string }
  // [退役待删 R2-D] 三条目已死（无发送方无 handler，见 ClientMessageType 段退役注释），
  // payload 形状仅为协议登记完整性保留，勿据此实现消费方。
  'tool.approve': { sessionId: string; toolCallId?: string }
  'tool.deny': { sessionId: string; toolCallId?: string; reason?: string }
  'tool.always_allow': { sessionId: string; toolName?: string }
  'extension.ui_response': { sessionId: string; requestId: string; method: string; result: boolean | string | null }
  'extension.toggle': { name: string; enabled: boolean }
  'extension.list': Record<string, never>
  'extension.install': { source: string }
  'extension.uninstall': { name: string }
  'extension.installDir': { path: string }
  'extension.installGit': { url: string }
  'extension.finishInstall': { tempDir: string; selected: string[] }
  'extension.cancelInstall': { tempDir: string }
  'extension.recommended': Record<string, never>
  'extension.upgrade': { name: string }
  'extension.setAutoUpgrade': { name: string; autoUpgrade: boolean }
  'extension.getPendingRequests': { sessionId: string }
  'plugin.list': Record<string, never>
  'plugin.toggle': { pluginId: string; enabled: boolean; trustLevel?: 'trusted' | 'sandbox' }
  'plugin.install': { packageSpec: string }
  'plugin.uninstall': { pluginId: string }
  'plugin.approvePermissions': { pluginId: string; permissions: string[] }
  'plugin.revokePermissions': { pluginId: string }
  'plugin.denyPermissions': { pluginId: string }
  'plugin.executeCommand': { pluginId: string; commandId: string; args?: Record<string, unknown> }
  // plugin.invoke 请求（provider-plugin-access D9）：method 为插件业务方法名（路由键
  // pluginId:method，复用 commands-executor 链——pending 登记 / 超时取值 / 并发检查）；
  // params 形状由插件方法自定。reply 同名（PluginInvokeReply 信封）。
  'plugin.invoke': { pluginId: string; method: string; params?: Record<string, unknown> }
  // plugin.uiEvent 值回传（provider-plugin-access D8）：pluginId = 渲染该树帧携带的
  // 插件 id（渲染事实，非载荷自报——宿主据此路由到发起该视图的插件）；value 宿主只做
  // 形状校验（标量，深度 ≤ 2），业务校验归插件。
  'plugin.uiEvent': { pluginId: string; viewId: string; componentId: string; event: string; value: unknown }
  'plugin.config.get': { pluginId: string; key?: string }
  'plugin.config.set': { pluginId: string; key: string; value: unknown }
  'plugin.uiResponse': { requestId: string; result: unknown }
  'plugin.mountPoints.sync': { mountPoints: string[] }
  // plugin.ui.snapshot：拉取插件 UI 快照（headerAction 状态 + 视图树）。无过滤 = 全部
  //（connected 边沿全量恢复）；过滤 = 单分区补拉（ViewHost 挂载缺失自举）。过滤参数
  // 为 scope 联合（provider-plugin-access U2 分区键泛化）：会话域 { sessionId }、
  // 全局域 { mountId, pluginId }（二选一形态，runtime 校验「恰好一个」），viewId 可与
  // 两者组合做单视图补拉。
  'plugin.ui.snapshot': { sessionId?: string; mountId?: string; pluginId?: string; viewId?: string }
  // plugin.ui.clearMount：清挂载位全局域快照分区（家族切换防陈旧，U2 裁决 ①）。只给
  // mountId（清全部插件维度）——清单插件维度场景走 clearForPlugin 生命周期链。
  'plugin.ui.clearMount': { mountId: string }
  // 插件清单域（provider-plugin-access U5）：无参只读，reply 同名。
  'plugin.listAvailable': Record<string, never>
  'plugin.catalog': Record<string, never>
  // 两段式安装（provider-plugin-access U4/U6）：packageSpec = npm 包名（scoped 形态原样
  // 保留）；pluginId = prepare 回包知情面的 pluginId（安全化目录名，两段间路由键）。
  'plugin.prepareInstall': { packageSpec: string }
  'plugin.confirmInstall': { pluginId: string }
  'plugin.cancelInstall': { pluginId: string }
  // plugin.listVersions：版本下拉数据源（packageName = npm 包名，scoped 形态原样）。
  'plugin.listVersions': { packageName: string }
  /** file.listDir：单层目录列举（远程目录浏览器数据源）。绝对路径或 `~/...`；相对/空路径拒绝
   *  （invalid_path）；与 session 无关（跨会话，任意主机路径列举）。 */
  'file.listDir': { path: string }
  /** file.readBinary：二进制字节读（F18）。归属校验需 sessionId（会话 cwd 树 ∪ 存储树域）；
   *  相对路径按 session cwd resolve，`~` 展开；超 FILE_READ_BINARY_MAX_BYTES → too_large。 */
  'file.readBinary': { path: string; sessionId: string }
  /** file.readBinaryIfChanged：哈希短路读（F19）。sha256 = 64 位小写 hex（内容未变 →
   *  unchanged:true 无字节返回；非法哈希 → invalid_hash）。 */
  'file.readBinaryIfChanged': { path: string; sessionId: string; sha256: string }
  // artifact.ticket：产物端点票据签发请求（sessionId 过 isPiSessionId + 会话存在校验）
  'artifact.ticket': { sessionId: string }
  // ifNoneMatch（realtime-file-refresh E5）：上次回执的 etag，读层新鲜度判据（VS Code
  // FILE_NOT_MODIFIED_SINCE 同款）——失效重拉 / 补偿刷新把「未变文件」从 ≤1MB 读降为一次 stat。
  'file.read': { path: string; sessionId?: string; ifNoneMatch?: string }
  'file.tree': { sessionId: string }
  'file.tree.expand': { sessionId: string; path: string }
  /** file.search：composer $ 文件候选，全量递归当前 cwd（受 ignore 过滤 + 深度上限 8 + DoS 上限 5000）*/
  'file.search': { sessionId: string; showIgnored?: boolean }
  /** file.search.cwd：landing 态 composer $ 文件候选，按 cwd 全量递归，与 file.search 同约束——ignore 过滤 + 深度上限 8 + DoS 上限 5000 */
  'file.search.cwd': { cwd: string }
  'git.diff': { sessionId: string; path: string }
  'file.write.create': { sessionId: string; path: string; content: string }
  'file.write.rename': { sessionId: string; oldPath: string; newPath: string }
  'file.write.delete': { sessionId: string; path: string }
  'git.status': { sessionId: string }
  'git.stage': { sessionId: string; filePaths?: string[] }
  'git.unstage': { sessionId: string; filePaths?: string[] }
  'git.commit': { sessionId: string; message?: string }
  'git.checkout': { sessionId: string; name: string }
  'git.checkoutCwd': { cwd: string; name: string }
  'git.createBranch': { sessionId: string; name: string }
  'workspace.listRecent': Record<string, never>
  'workspace.record': { cwd: string }
  /** workspace.setPinned：pin/unpin 最近工作区条目（pinned 条目免 LRU 淘汰、弹层置顶分组展示）。
   *  上限 5 条由 runtime 拦截（超限 no-op 降级返回当前列表）；reply 复用 workspace.recentList。 */
  'workspace.setPinned': { cwd: string; pinned: boolean }
  /** workspace.defaultSessionDir：取默认会话目录（<dataDir>/defaultSession/，启动时已确保存在；
   *  handler 内幂等 ensureDir 自愈），reply 附 dir（ensure 失败 = 空串，前端隐藏入口）。 */
  'workspace.defaultSessionDir': Record<string, never>
  // project.load：project 列表读取（D14，2026-08-04 迁 runtime projects.json，
  // 对齐 recent-workspaces.json 模式）。写通道 = 下方 project 命令四件套（§6.6），
  // legacy 整表写端点已拆除。
  'project.load': Record<string, never>
  // project 写命令四件套（connection-datasync-ssot §6.6）：请求携带期望 revision（最近一次
  // 读到的文件写入代数），runtime 校验「命令 revision === 当前 revision」才执行、执行后 +1，
  // 不匹配拒绝（过时窗口保护——多窗口/重拉在途窗口的并发写防护）。回执见 ReplyPayloadMap
  // project 命令段（ProjectCommandReply：完整新状态 + revision 新值）。
  'project.createProject': { name: string; revision: number }
  'project.renameProject': { projectId: string; name: string; revision: number }
  'project.removeProject': { projectId: string; revision: number }
  'project.setActiveProject': { projectId: string; revision: number }
  /** workspace.detect：检测 cwd 所在 git 仓库模式（bare-workspace / plain-repo / not-repo）。
   *  返回三态 { mode, wsRoot, barePath, repoRoot, defaultBranch }。 */
  'workspace.detect': { cwd: string }
  /** worktree.listBranches：列出 cwd 所在仓库的本地和远程分支。 */
  'worktree.listBranches': { cwd: string }
  /** worktree.list：列出 cwd 所在 workspace 的所有 worktree。 */
  'worktree.list': { cwd: string }
  /** worktree.create：在 bare repo + worktree 结构中创建隔离的工作目录。
   *  branch 必填；baseBranch 省略时 runtime 取 config.defaultBaseBranch（其缺省为哨兵
   *  WORKTREE_AUTO_BASE_BRANCH 'auto'），值域四形态见字段注释。
   *  locationMode 控制 worktree 创建位置：'workspace'（workspace 根，bare 模式默认）、
   *  'repo-dir'（.bare 同级 repo 子目录）、'dedicated-dir'（用户指定的专用目录）。
   *  workspaceHint 用于显式指定 workspace 根（检测 .bare 的起点 cwd），省略则用 process.cwd()。 */
  'worktree.create': {
    branch: string
    /**
     * 基础分支，四形态（与 runtime ports/worktree-service.ts WorktreeCreateParams.baseBranch 对齐）：
     * 'current'（继承当前分支）/ WORKTREE_AUTO_BASE_BRANCH 'auto'（按仓库远端实况动态推导，
     * 字段省略时的 config 缺省）/ '<remote>/<branch>'（先验证远端已配置，幽灵 ref 拒绝采信）/
     * 任意本地分支名（runtime 验证存在性）。
     */
    baseBranch?: string
    /** worktree 创建位置模式。省略时 bare 模式默认 'workspace'。 */
    locationMode?: 'workspace' | 'repo-dir' | 'dedicated-dir'
    workspaceHint?: string
  }
  // terminal.*：drawer 集成终端的 PTY 控制（Phase 2 runtime service）。
  // 多实例（terminal-multi-instance 设计 §3.3）：全部对既有实例操作的帧带 `terminalId`
  //（实例编号 `term:<会话id>:<序号>`）；缺编号属畸形请求、由 runtime 拒绝（唯一豁免 = spawn 新建形态）。
  // spawn 是 lazy 的（首次打开 terminal tab 才调），cwd 省略则用 session.cwd。
  // write 的 data 是原始字节字符串（含 ANSI/控制字符），不带换行则 shell 不提交（联动 2 填命令）。
  // spawn 双形态：不带 terminalId = 新建（编号由 runtime 分配，经 terminal.ack 回传）；
  // 带 terminalId = 指定形态（实例存活则幂等 no-op；不存在则 unknown_terminal_id）。
  'terminal.spawn': { sessionId: string; terminalId?: string; cwd?: string; cols: number; rows: number }
  'terminal.write': { sessionId: string; terminalId: string; data: string }
  'terminal.resize': { sessionId: string; terminalId: string; cols: number; rows: number }
  'terminal.kill': { sessionId: string; terminalId: string }
  'terminal.attach': { sessionId: string; terminalId: string }
  // terminal.list：查询帧（按会话返回实例清单含存活态），reply 'terminal.ack' 携 TerminalInstanceSummary[]。
  // 触发点：⌘R 界面刷新 / 会话激活 / runtime 世代变更重连；对账范围 = 本次查询所属会话（他会话条目不参与）。
  'terminal.list': { sessionId: string }
  'config.getTerminalConfig': Record<string, never>
  'config.setTerminalConfig': { config: TerminalConfig }
  // 调用计数刷新阈值：读无参；写只传 config 段（越界 runtime 拒写不落盘）。
  'config.getQuotaCallRefresh': Record<string, never>
  'config.setQuotaCallRefresh': { config: QuotaCallRefreshConfig }
  'config.getRetryConfig': Record<string, never>
  'config.setRetryConfig': { config: LlmRetryConfig }
  // 重试规则域（subagent-observability §3.3.12）：读 = 合并视图（内置层 + 用户自定义层）；
  // 写 = 仅 customRules 段（内置预设本体走 remote-config 热更新，不经 settings 写）。
  'config.getRetryRules': Record<string, never>
  'config.setRetryRules': { customRules: RetryableErrorRule[] }
  // 派发模型档位域（全局默认表两 RPC，model-tiers）：reply/broadcast 复用 config.modelTiers。
  'config.getModelTiers': Record<string, never>
  'config.setModelTiers': { tiers: ModelTierInput[] }
  // 网络代理（llm-network-proxy 设计 §5 U1）：test 带完整配置（测的是表单草稿，未保存也可探测）；
  // getStats 的 range = 统计时间范围档（24h/7d 读侧过滤，all = 截断保尾窗口内累计）。
  'config.getNetworkProxy': Record<string, never>
  'config.setNetworkProxy': { config: NetworkProxyConfig }
  'config.testNetworkProxy': { config: NetworkProxyConfig }
  'config.getNetworkProxyStats': { range: NetworkProxyStatsRange }
  'config.resetNetworkProxyStats': Record<string, never>
  // Coding Plan 额度查询
  'quota.fetch': { providerId: string }
  'quota.getCached': { providerId: string }
  /**
   * quota.configure：Coding Plan 额度查询配置。payload 形状 SSOT = QuotaConfigurePayload
   * （quota-types.ts，coding-plan-quota-config-ux §7.1——四处共用单一类型，加字段零改动）。
   * workspace（D1-1）：资源维度 fetcher（opencode）的 workspace 地址——完整 URL 或裸 wrk_ id
   * 均可（runtime 归一化存储）；空字符串 = 清除（恢复未配置态，查询报 not_configured）。
   */
  'quota.configure': QuotaConfigurePayload
  /** 强制刷新额度（绕过 throttle，Settings 测试查询用）。 */
  'quota.refresh': { providerId: string }
  /** usage.getAnalysis：拉取深度分析统计（入账 + 聚合，带筛选参数）。 */
  'usage.getAnalysis': import('./usage-ledger').UsageAnalysisFilter
  /** usage.clearLedger：清除用量账本（已删会话的统计永久消失，存活会话重新累计）。 */
  'usage.clearLedger': Record<string, never>
  /** config.setWorktreeRootDir：设置 worktree 专用目录配置（前端写入）。 */
  'config.setWorktreeRootDir': { dir: string }
  /** config.getWorktreeRootDir：读取 worktree 专用目录配置（前端读取）。 */
  'config.getWorktreeRootDir': Record<string, never>
  /** config.setSetupScript：设置 worktree 初始化脚本配置（前端写入）。 */
  'config.setSetupScript': { script: string }
  /** config.getSetupScript：读取 worktree 初始化脚本配置（前端读取）。 */
  'config.getSetupScript': Record<string, never>
  /** config.setBareSetupScript：设置 bare-workspace 初始化脚本配置（前端写入）。 */
  'config.setBareSetupScript': { script: string }
  /** config.getBareSetupScript：读取 bare-workspace 初始化脚本配置（前端读取）。 */
  'config.getBareSetupScript': Record<string, never>
  /** config.setTimeout：设置 worktree 创建超时时间（秒，前端写入）。 */
  'config.setTimeout': { timeout: number }
  /** config.getTimeout：读取 worktree 创建超时时间配置（前端读取）。 */
  'config.getTimeout': Record<string, never>
  /** config.setDefaultBaseBranch：设置默认基分支（前端写入）。 */
  'config.setDefaultBaseBranch': { baseBranch: string }
  /** config.getDefaultBaseBranch：读取默认基分支配置（前端读取）。 */
  'config.getDefaultBaseBranch': Record<string, never>
  /** config.setAutoRenameEnabled：设置 session 自动重命名开关（前端写入）。 */
  'config.setAutoRenameEnabled': { enabled: boolean }
  /** config.getAutoRenameEnabled：读取 session 自动重命名开关配置（前端读取）。 */
  'config.getAutoRenameEnabled': Record<string, never>
  /** config.setRenameModel：设置自动重命名标题生成模型（"provider/modelId"，空串 = 未设置）。 */
  'config.setRenameModel': { model: string }
  /** config.getRenameModel：读取自动重命名标题生成模型（前端读取）。 */
  'config.getRenameModel': Record<string, never>
  /** config.setRenameMode：设置自动重命名触发模式（非法值由 runtime 侧归一为默认 first-stop）。 */
  'config.setRenameMode': { mode: RenameMode }
  /** config.getRenameMode：读取自动重命名触发模式（前端读取）。 */
  'config.getRenameMode': Record<string, never>
  /** config.setRenamePrompt：设置自动重命名标题提示词（style + 自定义指令合并写入，runtime 单次原子 RMW 两字段）。 */
  'config.setRenamePrompt': { style: RenameStyle; instruction: string }
  /** config.getRenamePrompt：读取自动重命名标题提示词配置（前端读取；corrupted = 配置文件 JSON 损坏已回退默认）。 */
  'config.getRenamePrompt': Record<string, never>
  /** config.setRenameMaxLength：设置标题最大长度（正整数，非法值由 runtime 侧归一为默认 50）。 */
  'config.setRenameMaxLength': { maxLength: number }
  /** config.getRenameMaxLength：读取标题最大长度（前端读取）。 */
  'config.getRenameMaxLength': Record<string, never>
  /** config.getSmartContextConfig：读取智能上下文压缩配置（前端读取）。 */
  'config.getSmartContextConfig': Record<string, never>
  /** config.setSmartContextEnabled：设置智能上下文压缩开关（前端写入）。 */
  'config.setSmartContextEnabled': { enabled: boolean }
  /** config.setSmartContextCompactModel：设置压缩模型（"provider/modelId" 复合串，空串 = 跟随当前会话模型）。 */
  'config.setSmartContextCompactModel': { model: string }
  /** config.setSmartContextThresholds：设置 3 档提醒阈值（token 绝对数，runtime 侧 clamp 升序 3 档）。 */
  'config.setSmartContextThresholds': { thresholds: number[] }
  /** config.setSmartContextExcludedModels：设置排除模型列表（每条完整 provider/modelId，runtime 侧过滤去重）。 */
  'config.setSmartContextExcludedModels': { models: string[] }
  /** config.setSmartContextAutoCompactThresholdRatio：设置后台压缩触发线（0-1 窗口占比，runtime 侧钳制）。 */
  'config.setSmartContextAutoCompactThresholdRatio': { ratio: number }
  /** config.getCodemodeEnabled：读取 codemode 开关（无参数）。 */
  'config.getCodemodeEnabled': Record<string, never>
  /** config.setCodemodeEnabled：设置 codemode 开关目标态（写入语义归 runtime 侧字段域）。 */
  'config.setCodemodeEnabled': CodemodeSetEnabledRequest
  /**
   * config.setUiLocale：上报 renderer UI 语言（跨进程 locale 通道，u-locale-channel）。
   * runtime 原子写 `<dataDir>/ui-preferences.json`（{ v:1, locale, updatedAt }），extension 侧读取热生效。
   */
  'config.setUiLocale': { locale: UiLocale }
  // pi 启动预设域（设计文档 pi-launch-presets.md）。
  // preset.list：列出全部预设（内置 + 自定义）；preset.getDefault：读全局默认预设 id；
  // preset.setDefault：设全局默认预设（写入 pi-presets.json）。均按需 RPC，无 server-push 广播。
  'preset.list': Record<string, never>
  'preset.getDefault': Record<string, never>
  'preset.setDefault': { presetId: string }
  // preset CRUD（本 slice 新增）：preset.create 创建自定义预设；preset.update 更新预设（含内置预设用户编辑）；
  // preset.delete 删除自定义预设（内置不可删，runtime PresetGuardError 拦截）。
  'preset.create': { preset: PiLaunchPreset }
  'preset.update': { preset: PiLaunchPreset }
  'preset.delete': { presetId: string }
  // FR-14：预设使用统计（session 创建时 runtime 调 recordUsage，前端调 getUsage 拉排序数据）
  'preset.recordUsage': { presetId: string }
  'preset.getUsage': Record<string, never>
  // FR-13：预设导入/导出（前端传 JSON 字符串，runtime 解析/生成）。
  // json 是 `JSON.stringify(PresetExportPayload)` 的结果——只含 presets/defaultPresetId/version
  // 三字段，故意排除 usage（runtime 本地状态，不随预设分享）。
  // 见 pi-preset.ts 的 PresetExportPayload 类型。
  'preset.export': Record<string, never>
  'preset.import': { json: string }
  /** config.detectSources：检测本机其他 agent 的 skill/agent 配置目录（无参数，只读检测）。 */
  'config.detectSources': Record<string, never>
  /** config.listBuiltinProviders：列出内置 provider 模板（wave 2，无参只读，import generated JSON）。 */
  'config.listBuiltinProviders': Record<string, never>
  /**
   * config.previewImportProviders：Step1 预览从其他 agent 源导入的 provider 列表（脱敏，apiKey 不进前端）。
   * source 是迁移源（pi/zcode/codex/claude）。
   */
  'config.previewImportProviders': { source: ProviderSource }
  /**
   * config.applyImportProviders：Step2 应用导入（写 models.json）。
   * importId 来自 Step1 preview 的 reply；selectedIds 是用户勾选的 provider id 列表。
   */
  'config.applyImportProviders': { importId: string; selectedIds: string[] }
  /** config.oauthLogin：启动 OAuth flow（device/callback，按 provider 的 oauthConfig）。reply config.oauthLoginReply。 */
  'config.oauthLogin': { providerId: string }
  /** config.checkEnvVars：批量检测环境变量是否已设置。reply config.envVarsChecked。 */
  'config.checkEnvVars': { names: string[] }
  /** config.oauthCancel：中止进行中的 OAuth flow（停轮询/关 server/清 state）。reply config.oauthCancelReply。 */
  'config.oauthCancel': { providerId: string }
  /** config.hasOAuth：查询 auth.json 是否已有该 provider 的 oauth 凭据（只返回布尔）。reply config.hasOAuthReply。 */
  'config.hasOAuth': { providerId: string }
  /** config.oauthLogout：移除 auth.json 中该 provider 的凭证（退出登录，幂等）。reply config.oauthLogoutReply。 */
  'config.oauthLogout': { providerId: string }
  /** config.revealProviderApiKey：回显已存 API Key（眼睛按钮；只限 api_key 形态，OAuth token 不走本通道）。明文 carve-out 登记见 ADR-0144。reply config.providerApiKeyRevealed。 */
  'config.revealProviderApiKey': { providerId: string }
  // ── scoped model ──
  'config.setScopedModels': { models: string[] }
  // ── aggregation（模型路由页，provider-aggregation F2 契约前移）：payload 形状 SSOT 在 ./aggregation ──
  'aggregation.getRouteView': Record<string, never>
  'aggregation.saveRoute': { route: AggregationRoute }
  'aggregation.deleteRoute': { routeId: string }
  // ── backgroundTask 域（docs/architecture/background-task-sidebar-view.md §3.3 D3，u-proto）──
  // list：拉取该 session 后台任务全量（runtime 直读 registry 的派生视图；目录/文件不存在 → 空数组）。
  // 首次调用同时把 session 加入 runtime watched 集合（D8③）——订阅语义由 list 隐含，协议范围无
  // subscribe/unsubscribe 消息（D3 不采用项）；watched 退订挂 session 销毁汇聚点（runtime 侧职责）。
  'backgroundTask.list': { sessionId: string }
  // output：读任务输出尾部（字节窗口，从文件末尾读；maxBytes 省略时 runtime 用默认 32KB 上界，
  // 对齐 bash_output 的 tail 语义，D7；超出 1MB 的请求值被 runtime clamp 到 1MB——D6 #1/BG-4）。
  'backgroundTask.output': { sessionId: string; taskId: string; maxBytes?: number }
  // kill：终止任务（D6 分支矩阵；reason 回执语义见 BackgroundTaskKillReason）。
  'backgroundTask.kill': { sessionId: string; taskId: string }
  // outputWatch / outputUnwatch（realtime-file-refresh E12）：输出文件观测的需求驱动订阅——
  // runtime 按 (sessionId, taskId) refCount（首个订阅挂 fs.watch，归零 / 任务终态 / session
  // 删除关闭；无订阅者零观测零帧）。条目不存在或已终态 → reply watching=false（幂等，不报错）。
  'backgroundTask.outputWatch': { sessionId: string; taskId: string }
  'backgroundTask.outputUnwatch': { sessionId: string; taskId: string }
  // ── btw.*（btw-question D6 控制帧，M2-a；W4b 线枚举帧退役后剩 create/remove 两帧）──
  // ack 必回：两帧在 ReplyPayloadMap 全登记（create payload 消费型、remove ack 型）；
  // 失败走统一 error envelope（错误契约 D10）。线枚举（原 btw.list { mainSid }）已随
  // W4b 退役——btw 线进通用列表（session.list { surface:'btw', mainSessionId }，
  // 设计 §3.3.1 / §5-W4b），drawer 线列表与 badge 通道均改走通用查询。
  /** btw.create：在主会话 mainSid 名下创建一条 btw 线（runtime BtwService fork 主会话当前进度）。 */
  'btw.create': { mainSid: string }
  /** btw.remove：关线销毁（单线级联——线进程 + 派生资源；主删级联走 session.delete，不走本帧）。
   *  W4a 键统一：入参 vid → sessionId（线 pi 真实会话 id，注册表成员查询判存在）。 */
  'btw.remove': { sessionId: string }
  // ── tts.*（ai-voice-tts 设计 §7.1，M0 四 RPC）──
  /** tts.getConfig：设置页首屏拉脱敏配置派生视图（每家只回 hasApiKey/providerKeyAvailable 两敏感布尔，永不回 Key 本体）。 */
  'tts.getConfig': Record<string, never>
  /**
   * tts.configure：整对象透传（quota.configure 先例）。providerId = 本次写入的目标家
   *（§7.1 表只列 config/apiKeys 两字段；providerId 按 §5.2「选中 = 默认朗读服务商 + 每家
   * 独立记忆」语义补全——无它 runtime 无法定位落盘条目，选中即同步写 activeProvider）。
   * apiKeys 缺席 = 不动；字符串 = 写入；null = 清除；'from-provider' = 供应商 Key 联动带入（D4）。
   */
  'tts.configure': {
    providerId: TtsProviderId
    config: TtsConfig
    apiKeys?: Partial<Record<TtsProviderId, TtsApiKeyInput>>
  }
  /** tts.speak：sessionId 供日志归因（缓存键不含 sessionId，D5）；settings 测试调用不带 sessionId。 */
  'tts.speak': { sessionId?: string; text: string }
  /** tts.getCapabilities：设置页表单数据源（TtsFormModel 内嵌该家 TtsCapabilities，形状见 tts-types）。 */
  'tts.getCapabilities': Record<string, never>
  // ── mcp.*（pi-mcp-management 设计 §5 U2，M0 七 RPC）请求 payload：形状 SSOT 在 ./mcp，此处仅登记
  // type→payload 映射（u-foundation 补齐项——ClientMessageType 与 ReplyPayloadMap 已登记，
  // 本 map 缺登记会使 core 域函数 command() 的 payload 类型约束无法解析）。list 无参数。
  'mcp.list': Record<string, never>
  'mcp.add': McpAddRequest
  'mcp.update': McpUpdateRequest
  'mcp.setEnabled': McpSetEnabledRequest
  'mcp.remove': McpRemoveRequest
  'mcp.test': McpTestRequest
  'mcp.testCancel': McpTestCancelRequest
  // ── canvas.*（problem-solve-canvas U1 契约）请求 payload：形状 SSOT 在
  // @zhushanwen/extension-protocol canvas 模块（action params 两通道同构——WS RPC 与
  // marker；sessionId 是通道级字段，与 canvas.mutate 的 actor/sessionId 同模式）。
  // 画布按归属会话隔离（session-store-layout-inversion D4）：WS list 按归属过滤
  // （payload.sessionId 必填）、get/mutate 归属校验（非 owner → forbidden 结构化拒绝）；
  // mutate payload sessionId 必填（归属写面——create 落 owner，transform 校验归属；
  // 缺失 handler 拒绝）。marker 通道（agent 面）的 sessionId 由 dispatch 上下文注入
  // （发起 pi 进程的会话），不进行 payload——list 的共享 params 为无参子代理。
  'canvas.list': { sessionId: string }
  'canvas.get': { canvasId: string; sessionId: string }
  'canvas.mutate': { actor: CanvasActor; sessionId: string } & CanvasMutateRequest
  // artifact.* / comment.* 请求 payload
  'artifact.list': { sessionId: string }
  'comment.list': { sessionId: string; key?: ArtifactKey }
  'comment.execute': { sessionId: string; command: CommentCommand }
  'comment.injectDeliveryReceipt': { sessionId: string; receipt: DeliveryReceipt }
  // runtime.readiness：无参只读查询（Record<string, never>；
  // startup-readiness-and-current-state 设计 §7.1，u-m0 M0 契约期）。reply 同名，
  // 载荷形状 SSOT 在 ./readiness（ReadinessSnapshot）。
  'runtime.readiness': Record<string, never>
  // runtime.restart：无参（desktop-remote-connect M1 远程受控重启 RPC，登记位置见
  // ClientMessageType 条目注释）。reply 'runtime.restart.ack'（ack 型，ReplyPayloadMap 登记）。
  'runtime.restart': Record<string, never>
  // runtime.remoteAccess：开关免重启示换绑（desktop-remote-connect M2，登记位置见
  // ClientMessageType 条目注释）。enabled = 目标开态（true 重绑 0.0.0.0 / false 重绑
  // 127.0.0.1 并踢非回环）；开关权威态仍在 remote-access.json（main 先写文件后发帧）。
  'runtime.remoteAccess': { enabled: boolean }
}

// ClientMessage 由 ClientMessageMap 直接派生：每个 type 字面量映射到
// { type: K; id?: string; payload: ClientMessageMap[K] }。此前是一份 ~70 行手写
// discriminated union，与 ClientMessageMap 逐条重复——加新 type 要改两处且易漂移。
// 映射派生后 ClientMessageMap 成为唯一真值源；消费侧的 Extract<ClientMessage, { type: 'X' }>
// 收窄与 switch narrowing 行为完全一致。
export type ClientMessage = {
  [K in keyof ClientMessageMap]: { type: K; id?: string; payload: ClientMessageMap[K] }
}[keyof ClientMessageMap]

// ── Runtime → Client message types ──────────────────────────────

/**
 * config.defaults 广播的来源标签（仅 broadcast 携带，reply 不带）。
 * 收紧为联合类型：新增来源时编译器强制在此登记，避免 runtime 散落未约束的字面量。
 */
export type DefaultModelSource =
  | 'provider-updated' // setProvider 后 fallback 修正了默认模型
  | 'provider-deleted' // deleteProvider 后 fallback 修正了默认模型
  | 'default-set'      // config.setDefaultModel 主动设置
  | 'model-switch'     // model.switch 时持久化全局默认模型

/**
 * WorktreeService 抛出的业务错误码（runtime ↔ renderer 契约 SSOT）。
 *
 * runtime WorktreeService.create 抛 `Object.assign(new Error(msg), { code, detail })` 扁平错误，
 * WorktreeMessageHandler.sendWorktreeError 把 code 透传到 error envelope 的 code 字段。
 * renderer CreateWorktreeModal / useConnection 按 code 分流：
 * - WORKTREE_EXISTS → modal 转 exists 态（detail 是已存在 cwd 字符串）
 * - SETUP_FAILED / GIT_FAILED / INVALID_BRANCH / NOT_BARE_REPO → modal 转 error 态（detail 是 {exitCode,stderr} 或无）
 * - 兜底字面量 'worktree_failed'（handler 对未知错误归一，不在 WorktreeService 主动抛出）
 *
 * 新增错误码必须在此登记，编译器强制两端同步（防止 runtime 改码 renderer switch 静默失效）。
 */
export type WorktreeErrorCode =
  | 'NOT_GIT_REPO'      // cwd 不在 git 仓库内（git rev-parse 失败）
  | 'NOT_BARE_REPO'     // 当前 cwd 非 .bare workspace（WorkspaceDetector 未命中）
  | 'WORKTREE_EXISTS'   // 目标 worktree 目录已存在（detail: string = 已存在 cwd）
  | 'SETUP_FAILED'      // .bare/custom-hooks/setup-worktree.sh 失败（detail: {exitCode, stderr}）
  | 'GIT_FAILED'        // git worktree add 失败（detail: {exitCode, stderr}）
  | 'INVALID_BRANCH'    // 分支名非法（INVALID_BRANCH_REGEX 拦截，含路径遍历防护）
/** handler 对未知错误归一的兜底字面量（非 WorktreeService 主动抛出，单列让 renderer switch 可穷尽） */
export type WorktreeUnknownErrorCode = 'worktree_failed'
/** envelope code 字段的完整联合（业务码 + 兜底） */
export type WorktreeEnvelopeCode = WorktreeErrorCode | WorktreeUnknownErrorCode

/**
 * worktree 默认基线哨兵 'auto'（runtime ↔ renderer 契约 SSOT，C-comm-22：shared 是前后端
 * 唯一类型源，禁某一端私自重定义或手抄字面量）。
 *
 * 出现点：renderer Settings 默认基分支字段的缺省值（经 config.setDefaultBaseBranch 写入
 * config.json.defaultBaseBranch）；worktree.create.baseBranch 的值域成员（字段省略时 runtime
 * 以 config 值补位，其缺省即本哨兵）。runtime 读到后不作为字面 ref，而是按仓库远端实况
 * 动态推导基线（DefaultBaseResolver；实现侧以 AUTO_BASE_BRANCH 名 re-export 本常量）。
 */
export const WORKTREE_AUTO_BASE_BRANCH = 'auto'

/**
 * hook 否决类 RPC 失败的分类码（msg-pipeline-debloat D4-2，runtime ↔ renderer 契约 SSOT）。
 *
 * 产生点：session-message-handler 的 message.send / message.bash / delivery.submit 三
 * handler 对 BeforeSend hook 否决（blocked 失败）统一落的 error envelope code——否决时
 * dispatcher 已广播 message.error 错误气泡（用户可见呈现已编排）。
 *
 * 消费点：core useChat 的 send / sendBash / delivery toast 抑制判别——envelope 携带本码 =
 * 抑制全局错误 toast（同款判别框架；未登记/未知 code 保守回退为 toast 兜底，错误可见性
 * 优先）。
 *
 * 值常量 MESSAGE_BLOCKED_CODE 供 runtime 落码点与 core 判别点统一引用，
 * 禁止跨包手抄字面量（手抄码名漂移时 tsc 不拦，静默退化为保守 toast 路径）。
 */
export type MessageBlockedCode = 'message_blocked'
/** MessageBlockedCode 的值形态（runtime 落码点 / core 判别点统一引用） */
export const MESSAGE_BLOCKED_CODE: MessageBlockedCode = 'message_blocked'

export type ServerMessageType =
  | 'session.created' | 'session.deleted' | 'session.deletedByCwd' | 'config.sessions' | 'session.history' | 'session.switched'
  // session.summary / session.removed（E 程序「会话摘要投影 + 增量通道」G2，方案 B）：
  // 按会话增量 upsert / remove（last-value、幂等）。**不经 message-bus**（无 seq、
  // 无 ring、无 stateSnapshot 回放——design F11 删除裁定：重连收敛只靠 config.sessions
  // 拉取快照；runtime 侧 TOPIC_TABLE 注释同源，机器检查 scripts/check-summary-channel.mjs）。
  // 帧经 broker 全局通道广播（与 config.sessions 同通路），payload 顶层 sessionId
  // 供 route-inbound sid 路由 + 跨会话消费面（core 分发骨架为 Phase 2 branch-client）。
  | 'session.summary' | 'session.removed'
  | 'session.compacting' | 'session.compacted' | 'session.compactBackground' | 'session.renamed' | 'session.forkNotice' | 'session.skillNotice' | 'session.handoffStarted' | 'session.handoffComplete' | 'session.handoffAborted' | 'session.setProject'
  // session.occupancy（session-occupancy-send-closure P3）：占用四维快照（turn/compacting/
  // bash/handingOff）广播（state topic，
  // last-value 语义——重连/切回 session 自动恢复，不依赖广播时序），renderer sessionPhase 唯一数据源。
  | 'session.occupancy'
  // session.delivery（投递所有权内核 D5）：队列状态全量快照帧（state topic，last-value 语义，
  // 与 session.occupancy 同模式——重连/切回 session 自动恢复，不依赖广播时序）。
  // 数据源 = 内核 entries() 派生视图（D9②，D5③ 修剪规则）。QueueBubble 单一数据源（D7）。
  | 'session.delivery'
  // [消息域重构退役] session.deliveryHandled 已删除：命令短路终局 = prompt 响应
  // （delivery.submit 回执 isCommand + pi 回合事件正常入流），前端不再登记/收尾命令条目。
  // session.revokeMessage（消息撤回设计 D2/D8）：revokeMessage RPC 的 reply type（与 request
  // 同名——delivery.* / session.subscribe 同款 payload 消费型同名模式）。
  // @deprecated（v13.1 E 档 V-12）：agent 入口归 message_manage，renderer 专用。
  | 'session.revokeMessage'
  // session.editAndResend（edit-resend 设计）：editAndResend RPC 的 reply type（与 request
  // 同名，payload 消费型同名模式同 revokeMessage 先例）。
  // @deprecated（v13.1 E 档 V-12）：agent 入口归 message_manage，renderer 专用。
  | 'session.editAndResend'
  | 'project.loaded'
  // project 写命令四件套的 reply type（connection-datasync-ssot §6.6，与 request 同名——
  // preset.create / session.revokeMessage 同款 payload 消费型同名模式）：payload =
  // ProjectCommandReply（完整新状态 + revision 新值），失败走统一 error envelope。
  | 'project.createProject' | 'project.renameProject' | 'project.removeProject' | 'project.setActiveProject'
  // project.changed（connection-datasync-ssot §6.6）：project 写命令执行成功后的全局
  // 失效信号广播（runtime 唯一写入口的变更通知）。只作失效信号不带数据——各窗口收到后
  // 触发 project 域重新拉取（拉为主、推补充，ADR-0097）；payload 为空负载（不带任何
  // 数据，含 revision——交错判据走命令回执携带的 revision，不经本信号）。
  | 'project.changed'
  | 'session.subagents' | 'session.subagentHistory'
  // session.getSubagentStreamState（B2 subagent-stream-chunk §4.1）：运行中 subagent 流状态
  // 拉取 RPC 的 reply type（与 request 同名——session.subscribe / delivery.* 同款 payload
  // 消费型同名模式；payload 见 ServerMessageMapBase 对应条目）。
  | 'session.getSubagentStreamState'
  // plan 模式状态派生视图广播（plan 模式重设计 D1）：stateSnapshot 'plan' typeKey 的 live 载体帧
  //（last-value 语义——重连/切回经 stateSnapshot 回放自动恢复）；冷启动/切换首次拉取走
  // session.getPlanState RPC，reply 复用本 payload。
  | 'session.planState'
  // [U7] 子代理引擎配置（Settings 引擎选择器；形状 = @zhushanwen/extension-protocol SubagentEngineConfigView 扩展 + engineModels/engineDefaults 两键（engine-provider-unification D5），契约 SSOT 在彼处）
  | 'session.subagentEngineConfig' | 'session.subagentDefaultEngineSet'
  // engine-provider-unification D5：setSubagentEngineDefaultModel 的 reply type（与 request
  // 同名配对模式，setSubagentDefaultEngine → subagentDefaultEngineSet 先例）。
  | 'session.subagentEngineDefaultModelSet'
  // E 方案（subagent-realtime-channel §4.3）：runtime SubagentTee 产出的 subagent entry 增量帧
  | 'session.subagentEntriesAppended'
  // DC-8（subagent-control-delivery-residue）：raw mirror seq 空洞降级的一次性广播信号
  //（runtime SubagentMirrorHub markDegraded 时发布；payload 见 ServerMessageMapBase 对应条目）
  | 'session.subagentStreamDegraded'
  | 'session.workflows'
  // workflow 可视化拉取 RPC 的 reply type（与 request 异名，跟随 getWorkflows →
  // session.workflows 先例；payload 形状见 ServerMessageMapBase 对应条目）。
  | 'session.workflowRunEvents' | 'session.workflowDag'
  | 'session.workflowUpdate' | 'session.workflowActionDone' | 'session.subagentActionDone'
  // workflow 域重做（next）：两条拉取 RPC 的同名 reply（payload 消费型，B5/G5-3）+ 事件
  // 增量推送帧（TOPIC_TABLE 登记为 stream，runtime message-bus；ingestion =
  // services/workflow-next/event-ingestion.ts）。帧 { sessionId, runId, seq, event }——
  // 消费端按 seq 单调幂等去重，丢帧按 seq 缺口拉全量重放补齐（redesign §3.1）。
  | 'session.workflowNextList' | 'session.workflowNextEvents'
  | 'workflowNext:event'
  // session-trace（design D4）：getTraceEntries 的 reply（全量条目清单）+ 增量路径推送（since 增量 entries）。
  | 'session.traceEntries' | 'session.traceEntryAppended'
  // session-trace（design §3.1 失败路径）：现取当前 system prompt 的 reply（当前值非历史）。
  | 'session.currentSystemPrompt'
  // subagent.stream_chunk（B2 subagent-stream-chunk §4.1）：增量内容推送，transient 语义与
  // subagent.stream_delta 同族（不分配 seq、不入 ring、不写快照，直传订阅者，断连即丢；
  // topic 登记在 runtime message-bus TOPIC_TABLE）。
  | 'subagent.stream_delta' | 'subagent.stream_chunk' | 'subagent.directive'
  // subagent.modelSet：subagent.setModel 的 reply type（subagent-model-switch §7.1；
  // payload = SubagentSetModelReply 应答三形态判别联合，见具名类型段）。
  | 'subagent.modelSet'
  | 'message.message_start' | 'message.text_delta' | 'message.thinking_delta'
  // [chat-log perf-batch] text_delta / thinking_delta 的 payload 在 perf-batch 枝起追加三个
  // 可选字段（由 event-interpreter 的块簿记推导，见 BlockTextTracker.accumulate）：
  //   key   = 所属 assistant 的 live key（块归属锚；缺省 = message_start 未到）
  //   from  = 该 delta 在块内的绝对偏移（偏移幂等门控的锚；F-2026-11-30-1）
  //   bytes = 该 delta 落座后块的累计 UTF-8 字节数（thinking-liveness：delta_batch 的
  //           progress.bytes 累计口径来源，与 from 同源同拍）
  // 三字段 additive：旧消费方忽略即退化为原行为。`message.delta_batch` 的 Delta 是同族形态。
  | 'message.thinking_start' | 'message.thinking_end'
  | 'message.tool_call_start' | 'message.tool_call_end'
  // chat-log 文件即日志新帧（docs/chat-log-filelog/api.md「协议帧」表）：
  // - block_end：块闭合全量体（pi text_end/thinking_end 时点）
  // - notice：taiji 自产提示行记录化（skill/fork/compacting/停止截断/崩溃恢复/mobile-action 等）
  // - turn_complete：回合级终态记录（取代 core hasNaturalTurnEnd 本地态）
  // - delta_batch：每 event-loop 拍批（transient 提示帧；perf-batch 枝实装）
  | 'message.block_end' | 'message.notice' | 'message.turn_complete'
  | 'message.delta_batch' | 'message.entry_appended'
  | 'message.bashStart' | 'message.bashResult' | 'message.bashAborted'
  | 'message.complete' | 'message.error' | 'message.status'
  | 'context.update'
  // composer-gen-stats（D4）：生成指标帧——双发送点同形：
  // ① turn-usage 采样后扩展广播（对该模型全部已知 session 逐 sid 发帧）；② session.getGenStats
  // RPC 的 reply（恢复路径）。payload 形状 SSOT = gen-stats.ts；无值一律 null（null=无数据，
  // 0=真实测量值），与 context.update 的无值编码纪律同源。
  | 'session.stats_update'
  | 'config.providers' | 'config.providerUpdated' | 'config.discoveredModels' | 'config.defaults'
  | 'config.toolPermissionsSaved'
  | 'config.providerCatalogsRefreshed'
  | 'config.quotaPresets'
  | 'config.scopedModels'
  // aggregation.* reply/广播帧（provider-aggregation F2 契约前移）：routeView = getRouteView
  // 的 reply 兼保存/删除后的视图失效广播（last-value 全量下发，U9 接线）；routeSaved /
  // routeDeleted = 对应 request 的 payload 消费型 reply。
  | 'aggregation.routeView' | 'aggregation.routeSaved' | 'aggregation.routeDeleted'
  | 'config.scannedSkills' | 'config.skillUpdated' | 'config.skillDeleted'
  | 'config.sessionSkills'
  | 'config.globalSkills' | 'config.projectSkills'
  | 'config.scannedAgents' | 'config.agentUpdated' | 'config.agentDeleted'
  | 'config.skills' | 'config.agents'
  | 'config.skillDirs' | 'config.agentDirs' | 'config.extensionDirs'
  | 'config.skillCacheInvalidated'
  | 'config.systemPrompt'
  // config.uiLocaleSet：config.setUiLocale 的 ack 型 reply（u-locale-channel，payload 空）。
  | 'config.uiLocaleSet'
  | 'model.list' | 'model.switched'
  // [退役 R3-b33] model:capabilityDrift 条目已删除：U6 接通的上报通道 renderer 零消费方
  //（data-source-registry.md #20）。对账漂移发现仍由 runtime 记日志，不再占协议帧。
  | 'session.thinkingLevelSet'
  | 'session.state_changed'
  // wave:runtime-wiring：session.subscribe 的 RPC reply type（payload 消费型，含 snapshot/lastSeq/gap）。
  // 与 ClientMessageType 的 'session.subscribe'（request）同名——request/reply 同名是本项目惯用模式
  //（见 session.compact→session.compacted 等多数用不同名，但 session.subscribe 因其「订阅」语义
  // request 与 reply 同名更直观：renderer register<{snapshot,lastSeq,gap}> 按 id resolve）。
  // session.unsubscribe 的 reply 走 message.status（ack 型，见 ReplyPayloadMap :1192 注释），不在此登记。
  | 'session.subscribe' | 'session.snapshot'
  // auth.result：auth 握手的结果回复（S1-W1，ConnectionManager 传输层生产，见 ClientMessageMap 'auth'）。
  | 'auth.result'
  // runtime.restart.ack：runtime.restart RPC 的受理回执（desktop-remote-connect M1，
  // connection-manager 传输层生产）。ack 只表示「server 已受理重启请求」，不表示重启
  // 完成——重启完成经重连后的 auth 握手 + hostInfo.runtimeId 变化感知（remote-link.ts
  // REMOTE_RESTART_ACK_FRAME_TYPE 注释同源）。
  | 'runtime.restart.ack'
  // runtime.remoteAccess.ack：runtime.remoteAccess RPC 的换绑结果回执（desktop-remote-connect
  // M2，connection-manager 传输层生产）。ok=true 时 bound = 换绑后的实际绑定面；ok=false 时
  // bound = 失败当时的实际绑定面（in-flight/回滚后为原绑定面，非法载荷为当前实际面）；
  // detail 携人类可读原因（main 侧凭它的机器标记分派回写：含 in-flight / reverted-to
  // 标记恢复点击前开关值，无标记回查 /health 后按事实或最严态落盘并上抛，面板跟事实走）。
  | 'runtime.remoteAccess.ack'
  | 'pong' | 'error'
  // extension.dialog：对话框族帧（pi1-disposition-chat-flow D6——按 kind 分发的 WS 消息族之一；
  // 取代原 extension.ui_request，pi 词汇止点于 event-adapter，帧判别字段 dialogKind 为 taiji 自有词表）
  | 'extension.dialog' | 'extension.error'
  | 'extension.discovered' | 'extension.installCancelled'
  | 'extension.recommended'
  | 'extension.pendingRequests'
  | 'message.tool_call_update' | 'config.extensions'
  // w21 data-source-governance：message_end 重构 entry 的实时 feed 载体帧（见 ServerMessageMapBase 条目注释）
  | 'message.message_end'
  | 'session.commands'
  // 派发模型档位域（model-tiers）：会话覆盖表读写广播（payload 带 sessionId，runtime 走
  // IMessageBus.publish——带 sid 帧禁 broker.broadcast 哨兵；stream topic 不登 TOPIC_TABLE，
  // 连接期 RPC 拉取收敛，ADR-0097）。reply/broadcast 同形 { sessionId, view }。
  | 'session.modelTiers'
  // session.getMessageCount（悬停详情卡消息计数，通道 2）：同名 reply（sendCommand 按 id resolve）。
  | 'session.getMessageCount'
  // session.getState（权威拉取与冷读，W2）：同名 reply（payload 消费型，sendCommand 按 id resolve）。
  | 'session.getState'
  // session.list（W4b 通用查询，设计 §3.3.1）：同名 reply（payload 消费型，sendCommand 按 id
  // resolve）。与 config.sessions 同形（{ groups: SessionGroup[] }，无 archiveCount——
  // 角标是广播侧语义，查询侧不承载），复用消费侧 applySnapshot({groups}) 整表替换路径。
  | 'session.list'
  // session.importCandidates / session.import（docs/design/import-session.md（已删除，git 可追溯）§3.3 D5）：reply 与 request
  // 同名（session.subscribe 模式，sendCommand 按 id resolve），payload 见 ServerMessageMapBase。
  | 'session.importCandidates' | 'session.import'
  // session.logDump（chat-log 方案 A 验收 / 诊断）：reply 与 request 同名（payload 消费型同名模式）。
  | 'session.logDump'
  // body.subscribe reply（chat-log 方案 A）：request/reply 同名，payload 消费型。
  | 'body.subscribe'
  // notice.append（chat-log 方案 A，docs/chat-log/api.md「命令」节）：reply 与 request 不同名
  // （request = 发起记录，reply = 记录身份三件套 {seq, epoch, key}）。
  | 'notice.append'
  // session 归档域 reply（与 request 同名，payload 消费型——session.getSubagentStreamState 同模式）
  | 'session.archive' | 'session.unarchive' | 'session.purgeArchive' | 'session.purgeArchiveBatch' | 'config.archives'
  // config.archivesMeta（E 程序 OQ-2 采纳裁定）：归档角标小帧（≈40B，全局通道，payload
  // 无 sessionId）。承载整表广播退役后桌面归档视图「压缩中」标注的即时性——runtime 在
  // 归档压缩开始/结束边沿发布（archive-service）；不经 message-bus（同 session.summary
  // 族的 F11 裁定）。
  | 'config.archivesMeta'
  | 'session.exited'
  // D7（u8-pi-respawn）：pi 崩溃自动恢复结果推送（payload 见
  // ServerMessageMapBase 两行注释）。
  | 'session.restored' | 'session.restoreFailed'
  | 'app.info'
  | 'config.plugins' | 'plugin:crashed' | 'plugin:notification'
  | 'plugin:statusChange' | 'plugin:permissionRequest'
  | 'plugin:messageDecoration' | 'plugin:config'
  | 'plugin:uiRequest'
  // plugin:permissionRequestResolved：权限审批终局下行（runtime PluginActivator
  // resolvePermissionApproval 命中挂起审批时生产——用户在任一连接端批准/拒绝后广播，
  // 其余端据此撤回同一审批的弹窗）。approved=false 含显式拒绝与挂起期清理唤醒（终局
  // 语义统一为「弹窗撤回」）；广播幂等（pending 命中即删，同一 requestId 至多一次）；
  // 迟到审批对已删 pending miss noop 不产生本帧（该请求终局已由 expired 覆盖）。
  | 'plugin:permissionRequestResolved'
  | 'plugin:viewUpdate'
  // plugin:event（provider-plugin-access D9）：插件 → renderer 的业务事件上报（插件经
  // 宿主 RPC notify `plugin.event` 转发广播，载荷契约见 PluginEventPayload）。首个消费
  // 方 = 凭据状态上报（D5——拉取给已知事实，本帧只作增量提示，推送丢失由下一次
  // 展开拉取收敛，不建推送补偿）。
  | 'plugin:event'
  // plugin.invoke（provider-plugin-access D9）：plugin.invoke RPC 的 reply（与 request
  // 同名——canvas.mutate 同款 payload 消费型），载荷 = PluginInvokeReply 信封。
  | 'plugin.invoke'
  // 插件清单域 reply（provider-plugin-access U5）：与 request 同名（payload 消费型）。
  | 'plugin.listAvailable' | 'plugin.catalog'
  // 两段式安装 reply（provider-plugin-access U4/U6）：prepare/confirm 与 request 同名
  //（payload 消费型——确认卡知情面 / 提交结果）；cancel ack 型走 pong，不占下行帧。
  | 'plugin.prepareInstall' | 'plugin.confirmInstall'
  // plugin.listVersions reply（与 request 同名，payload 消费型——版本下拉数据源）。
  | 'plugin.listVersions'
  // plugin:headerActionUpdate：headerAction 可变字段（badge/tooltip/disabled）下行帧
  //（AP-1）。必带 sessionId——渲染端按 (sessionId, headerActionId) 写对应会话分区；
  // 经 broker 全局广播直发（同上不入 ring）。
  | 'plugin:headerActionUpdate'
  // plugin:uiSnapshot：plugin.ui.snapshot 拉取 RPC 的 reply（renderer connected 边沿 /
  // ViewHost 分区缺失补拉时拉取插件 UI 快照，ADR-0097「拉为主、推补充」——transient
  // 推送帧的丢失收敛通道）。
  | 'plugin:uiSnapshot'
  // plugin:commandRegistered：插件命令注册下行广播（runtime registerCommandRpcHandlers
  // 每条登记后 broadcastRegistered 生产，全局通道无 sessionId）。载荷 = CommandRegistration
  // 全形（含 handlerId/workerId/registeredAt 簿记字段）；renderer 侧 MessageBusBridge
  // 归一为 plugin-command-registered 事件时剥除簿记字段（登记转发，暂无消费方）。
  | 'plugin:commandRegistered'
  | 'extension:widget' | 'extension:widgetGui' | 'extension:notify'
  | 'extension:setEditorText'
  | 'extension:requestsInvalidated'
  | 'message.branchSummary'
  | 'message.auto_retry_start' | 'message.auto_retry_end'
  | 'message.stream_error'
  | 'message.stream_warn'
  | 'send.rejected'
  // delivery.* 四 RPC 的 reply 帧（投递所有权内核 D5，u-contracts）：与 request 同名
  //（backgroundTask 域 / session.subscribe 同款 payload 消费型同名模式，ADR-0046 配对）。
  | 'delivery.submit' | 'delivery.cancel' | 'delivery.drain' | 'delivery.resync'
  // delivery.peek / delivery.edit 的 reply 帧（chat-flow-consistency D6）：与 request 同名。
  | 'delivery.peek' | 'delivery.edit'
  | 'message.file_changes'
  | 'message.changeSetInvalidated'
  | 'message.customStart'
  | 'file.read:result'
  | 'file.listDir:result'
  | 'file.readBinary:result'
  | 'file.readBinaryIfChanged:result'
  | 'artifact.ticket:result'
  | 'file.tree:result' | 'file.tree.expand:result' | 'file.search:result' | 'file.search.cwd:result'
  | 'git.diff:result'
  | 'file.write.create:result' | 'file.write.rename:result' | 'file.write.delete:result'
  // wave:runtime-patch ipc-converge-a3 W2：业务持久化写 reply（:result 后缀复用 file.write.create:result 约定）
  | 'session.writeImage:result' | 'session.migrateImage:result'
  | 'session.removeAttachment:result'
  | 'git.status:result'
  | 'workspace.recentList'
  | 'workspace.defaultSessionDir:result'
  | 'workspace.detected'
  | 'worktree.created'
  | 'terminal.data' | 'terminal.exit' | 'terminal.alive' | 'terminal.ack' | 'terminal.writeFailed'
  | 'config.terminalConfig'
  // 调用计数刷新阈值（quota-call-refresh §G4）：reply + broadcast + sendInitialState 三用
  // （terminal 范式，renderer monitor 计数热读）。
  | 'config.quotaCallRefresh'
  | 'config.retryConfig'
  // 重试规则域（subagent-observability §3.3.12）：配置 reply/broadcast 多窗口同步（retry 范式）。
  | 'config.retryRules'
  // 派发模型档位域（model-tiers）：全局默认表读写广播（无 sid 全局帧，ctx.broadcast；
  // stream 默认不入 TOPIC_TABLE）。reply/broadcast 同形 { view }。
  | 'config.modelTiers'
  // 网络代理（llm-network-proxy 设计 §5 U1）：配置 reply/broadcast + 统计聚合 reply +
  // 测试连接回执（一次性探测不广播，request/reply 键对形态同 quota.fetch:result 先例）。
  | 'config.networkProxy' | 'config.networkProxyStats' | 'config.networkProxyTest'
  | 'quota.fetch:result' | 'quota.getCached:result' | 'quota.configure:result' | 'quota.refresh:result'
  | 'usage.getAnalysis:result'
  | 'usage.clearLedger:result'
  | 'worktree.branches'
  | 'worktree.list:result'
  | 'config.worktreeRootDir'
  | 'config.setupScript'
  | 'config.bareSetupScript'
  | 'config.worktreeTimeout'
  | 'config.defaultBaseBranch'
  | 'config.autoRenameEnabled'
  | 'config.renameModel'
  | 'config.renameMode'
  | 'config.renamePrompt'
  | 'config.renameMaxLength'
  | 'config.smartContextConfig'
  | 'config.smartContextEnabled'
  | 'config.smartContextCompactModel'
  | 'config.smartContextThresholds'
  | 'config.smartContextExcludedModels'
  | 'config.smartContextAutoCompactThresholdRatio'
  // codemode 开关命令对 reply（codemode 设计 D1/A1）：get 回激活态 + 损坏错误态；set 回两态信封
  //（成功终态 / 损坏拒入含 error + corruption）。
  | 'config.codemodeEnabled' | 'config.codemodeSetEnabled'
  | 'preset.list' | 'preset.getDefault' | 'preset.setDefault'
  | 'preset.create' | 'preset.update' | 'preset.delete'
  | 'preset.recordUsage' | 'preset.getUsage'
  | 'preset.export' | 'preset.import'
  | 'config.sourcesDetected'
  // wave 2：listBuiltinProviders reply（内置 provider 模板数组）。
  | 'config.builtinProviders'
  // 迁移 W2：Provider 导入 reply（preview 脱敏 / apply 结果含 imported/skipped/failed 三态）。
  | 'config.providersPreviewed' | 'config.providersImported'
  // OAuth Login 事件（路径 B，slice design I4）：payload 必带 providerId（前端按 providerId 路由，支持并发多 provider）。
  // token 永不出现在事件 payload（脱敏红线）。
  | 'auth.deviceCode' | 'auth.authUrl' | 'auth.success' | 'auth.error'
  // OAuth Login RPC reply（config.oauthLogin/oauthCancel 的回复，消费型）。
  | 'config.oauthLoginReply' | 'config.oauthCancelReply'
  // OAuth 凭据查询 reply（MF-1）。
  | 'config.hasOAuthReply'
  // OAuth 退出登录 reply（B-1 场景 C：ok 布尔 + 错误原因）。
  | 'config.oauthLogoutReply'
  // 2026-10-18：provider 已存 API Key 回显 reply（available=false = 无可回显凭据；source 标注凭据源）。
  | 'config.providerApiKeyRevealed'
  // 环境变量检测 reply（I3）。
  | 'config.envVarsChecked'
  // backgroundTask 域（docs/architecture/background-task-sidebar-view.md §3.3 D3，u-proto）：3 个 RPC 回执
  // + session 级变更广播。backgroundTask:updated 用冒号 camelCase（Server→Client 推送命名规则，
  // 对齐 extension:widgetGui），payload 单对象必带 sessionId（架构规则 7），
  // 经 IMessageBus.publish(sessionId, msg) session 级定向推。
  | 'backgroundTask.tasks' | 'backgroundTask.outputResult' | 'backgroundTask.killResult'
  | 'backgroundTask.outputWatchResult' | 'backgroundTask.outputUnwatchResult'
  | 'backgroundTask:updated'
  // backgroundTask:outputChanged（realtime-file-refresh E13）：被订阅任务的输出日志文件本
  // IO 轮次有写入的提示帧（Server→Client 冒号 camelCase 同族；payload 单对象 {sessionId, taskId}
  // 不带输出内容——拉为主 ADR-0097，允许丢失）。只在 ≥1 订阅者时发布（无订阅者零帧）。未入
  // TOPIC_TABLE → topicOf fallback 'stream'（入 ring 占 seq，幂等提示帧重放无害）。exit 边沿
  // 仍以 backgroundTask:updated 为准（updated 到达也 re-tail，保证退出后最终输出）。
  | 'backgroundTask:outputChanged'
  // file:changed（realtime-file-refresh 设计实体 E1）：session cwd 内容失效提示帧（Server→Client
  // 冒号 camelCase 同族；payload 单对象必带 sessionId，经 IMessageBus.publish(sessionId, msg)
  // 定向推）。只带 type / path 不带内容（ADR-0097 推 = 性能提示，允许丢失）；type 沿用 fs.watch
  // 词汇但仅作提示不作语义（darwin 文件内容修改也报 rename），消费方一律按 path 裁决。
  // all:true = 本轮路径数超上限折叠为全量失效提示（changes 为空数组，不省略）。未入 TOPIC_TABLE →
  // topicOf fallback 'stream'（入 ring 占 seq、断连可回放，幂等提示帧重放无害）。
  | 'file:changed'
  // readiness 域（startup-readiness-and-current-state 设计 §7.1/D1，u-m0 M0 契约期定形，
  // 实装随 M2）：readiness = 拉取 RPC reply（与 ClientMessageType 的 'runtime.readiness'
  // request 同名——payload 消费型同名模式），同时是初始推送 readiness 段的帧型
  //（sendInitialState 批内 additive 下发、首连一次到达，旧客户端不消费无影响）；
  // readinessChanged = 能力翻转边沿广播（仅翻转发，不承载连续进度——D11），载荷为翻转后
  // 全量快照（消费端整体覆盖，与「拉取为持续态唯一真相」的三段式对齐）；sessionsRecoveryProgress =
  // sessions 恢复进度节流通知（500ms 级时间节流，仅 sessions 恢复期发送，D11）。三帧均
  // 无 sessionId 走 broker 纯全局通道（mcp:testResult 先例）。载荷形状
  // SSOT 在 ./readiness；登记清单共四消息（含 Client 侧拉取 RPC），见 §3.4 M0。
  | 'runtime.readiness' | 'runtime.readinessChanged' | 'runtime.sessionsRecoveryProgress'
  // btw.*（btw-question D6；W4b 线枚举帧退役后剩 2 帧）：2 个控制帧的 RPC reply（同名
  // request/reply——session.subscribe / session.import 同款模式），纯 RPC reply（走 reply
  // 通道不经 publish，不入 TOPIC_TABLE——session.subscribe 同族）。原 btw.list 兼作线列表
  // 状态广播载体（state topic，typeKey 'btw'）的双通道已随 W4b 收缩：btw 线进通用列表
  // （session.list { surface:'btw', mainSessionId }，设计 §3.3.1 / §5-W4b），create /
  // remove 成功后不再 publish 线列表（renderer 侧拉取收敛）。
  | 'btw.create' | 'btw.remove'
  // tts.*（ai-voice-tts 设计 §7.1）：四 RPC 的 reply（:result 后缀复用 quota.fetch:result 约定；
  // payload 消费型，形状见 ServerMessageMapBase tts 条目）。
  | 'tts.getConfig:result' | 'tts.configure:result' | 'tts.speak:result' | 'tts.getCapabilities:result'
  // mcp.*（pi-mcp-management 设计）：七 RPC 的 reply（:result 后缀复用 quota.fetch:result /
  // tts.getConfig:result 约定）。payload 直引 ./mcp 具名类型——清单/写入走 RPC reply 承载
  //（§3.1 打开时拉取一次 + D8 快照语义），连接测试终态另有广播帧 mcp:testResult（下一组）。
  | 'mcp.list:result' | 'mcp.add:result' | 'mcp.update:result' | 'mcp.setEnabled:result' | 'mcp.remove:result' | 'mcp.test:result' | 'mcp.testCancel:result'
  // mcp:testResult（pi-mcp-management 设计，u5b 打回接线）：probe 终态回填的 server→client
  // 广播帧（`mcp.test` 异步任务句柄的完成侧，D8① pi 实测类徽标数据源；冒号形态对齐
  // backgroundTask:updated 全局帧先例，payload 无 sessionId 走 broker 纯全局通道）。
  | 'mcp:testResult'
  // canvas.updated（problem-solve-canvas 设计 §3.1(1) D4，U1 契约）：画布变更失效提示
  // 广播。payload 带 sessionId = 画布归属会话（session-store-layout-inversion D4 隔离：
  // 广播仍走 broker 全局通道——broker 豁免清单 GLOBAL_BROADCAST_SESSION_ID_EXEMPT 登记帧，
  // sessionId 仅作归属信息，消费方按会话过滤；非归属会话的订阅忽略本帧）。广播只是
  // 失效提示：归属会话的 renderer 收到后重新 canvas.get 拉取收敛（拉为主 ADR-0097）。
  // evType = 结构化领域事件类型（词表 SSOT = extension-protocol CANVAS_EVENT_TYPES；
  // CanvasCreated 驱动归属会话前台创建后自动唤起，其余类型仅失效提示）。
  | 'canvas.updated'
  // canvas.* 三 RPC 的 reply（与 request 同名——session.subscribe 同名模式）。
  | 'canvas.list' | 'canvas.get' | 'canvas.mutate'
  // artifact / comment 域帧：artifact.updated 失效提示（ADR-0097 拉为主）；artifact.present 独立
  // 展示请求（best-effort 幂等无 requestId）；其余为同名 RPC reply。
  | 'artifact.updated' | 'artifact.present'
  | 'artifact.list' | 'comment.list' | 'comment.execute' | 'comment.injectDeliveryReceipt'
  | 'comment.updated'

/** skill 缓存失效广播的作用域：global=全局 skill 变动，project=某项目 cwd 的 skill 变动。 */
export type SkillCacheScope = 'global' | 'project'

// ── session-trace payload 辅助类型（design D4，trace-runtime 单元）──
// 字段镜像 core domain/session-trace 的 TraceSessionHeader / TraceSessionEndMeta——shared 不依赖
// core（依赖方向 core → shared），结构兼容即协议兼容；消费端（renderer）直接收窄为 core 类型。

/** session.traceEntries 的 header（JSONL 首行 type=session 的完整 entry）。parentSession 两形态
 *  （源 session 已落盘时为文件路径、未落盘时为源 sessionId fallback）原样透传。 */
export interface SessionTraceHeaderPayload {
  version?: number
  id?: string
  timestamp?: string
  cwd?: string
  parentSession?: string
  forkEntryId?: string
  [key: string]: unknown
}

/** 损坏 JSONL 行占位（文件直读路径；行号 1-based，raw 为原文）。 */
export interface SessionTraceMalformedLine {
  lineNumber: number
  raw: string
}

/** sidecar `.jsonl.meta.json` 的 session_end 终态（ADR 0042；不进 JSONL）。 */
export interface SessionTraceSessionEndPayload {
  outcome: 'done' | 'error' | 'stopped'
  reason?: string
  timestamp?: string
}

/** config.skillCacheInvalidated 消息的 payload。scope='project' 时 cwd 携带变更的项目根；
 *  setSkillDirs 改全局配置触发的 project 广播 cwd 仍缺省（影响所有 cwd，非单个 cwd 变更）。 */
export interface SkillCacheInvalidatedPayload {
  scope: SkillCacheScope
  /** scope='project' 时携带变更的项目根；setSkillDirs 全局配置变更场景缺省（影响所有 cwd）。 */
  cwd?: string
  /**
   * partial=true：scope='global' 的降级补发形态——setSkillDirs 后 rebuildGlobal/通知链
   * 失败，失效信号由失败分支补发（globalCache 可能仍是旧值，重新拉取结果以 runtime 当前缓存
   * 为准）。可选字段，正常失效广播缺省；当前消费方只读 scope，字段向后兼容。
   */
  partial?: boolean
}

// ── backgroundTask 域 payload 辅助类型（docs/architecture/background-task-sidebar-view.md §3.3 D3/D9，u-proto）──
// 本域 type-only 直引 @zhushanwen/extension-protocol（PlanLifecycleState 直引先例；shared 对
// 该包的依赖已登记在 packages/shared/package.json 与 check-shared-module-admission.mjs 的
// ALLOWED_WORKSPACE_DEPS——本文件只引类型，值级 import/re-export 在 message.ts）；
// 本域仍走值形状镜像惯例（SubagentEngineConfigView / SessionTraceHeaderPayload
// 同先例：契约 SSOT 在彼处，shared 侧放结构镜像，结构兼容即协议兼容）。任务条目逐字段镜像
// extension-protocol background-task.ts 的 BackgroundTaskRegistryEntry（D9 数据契约零新造——
// 字段名/枚举/可选性禁止单侧改名）；镜像 ⇔ 契约的逐字段全等由 core transport api domain
//（packages/core/src/transport/api/domains/background-task.ts）的 BackgroundTaskMirrorEqualsContract
// 编译期检查，漂移即 tsc 红。

/** 任务状态机（镜像 extension-protocol BackgroundTaskState）：running → killing（intent 瞬态）→
 *  exited；orphaned 由 runtime 收殓侧写入。 */
export type BackgroundTaskState = 'running' | 'killing' | 'exited' | 'orphaned'

/** 终态 reason 枚举（仅 exited 语义；orphaned 保持缺省。镜像 extension-protocol BackgroundTaskEndReason）。 */
export type BackgroundTaskEndReason = 'natural' | 'timeout' | 'killed' | 'process-exit'

/** registry.json 持久化条目的 WS 协议镜像（逐字段同构 extension-protocol BackgroundTaskRegistryEntry，
 *  契约 SSOT 在彼处，D9 禁止另造 DTO）。 */
export interface BackgroundTaskRegistryEntry {
  /** 任务 id（registry 表内唯一键；`bt-` 前缀）。 */
  taskId: string
  /** 任务进程 pid（判活/补杀目标）。 */
  pid: number
  /** 原始命令全文。 */
  command: string
  /** stdout/stderr 重定向输出文件路径。 */
  outputFile: string
  /** 任务登记时刻（epoch 毫秒）。 */
  startedAt: number
  /** 状态机（见 BackgroundTaskState）。 */
  state: BackgroundTaskState
  /** 属主 pi 进程 pid（孤儿判定依据）。 */
  ownerPiPid: number
  /** 发起 session（registry 目录归属）。 */
  sessionId: string
  /** 进程退出码（被 signal 终止时为 null；条目未终态时字段缺省）。 */
  exitCode?: number | null
  /** 终态成因（仅 exited 语义；orphaned 保持缺省）。 */
  reason?: BackgroundTaskEndReason
  /** 终态时刻（epoch 毫秒）。 */
  endedAt?: number
  /** 存活时长 = endedAt - startedAt（毫秒）。 */
  durationMs?: number
  /** exit 边沿组装的输出尾部摘要。 */
  tailSummary?: string
  /** 任务进程 start time（epoch 秒；防 pid 复用误判，缺省走 startedAt 降级校验）。 */
  pidStartTime?: number
}

/**
 * backgroundTask.kill 回执的 reason 枚举（D6 kill 分支矩阵的操作结果语义；注意与
 * BackgroundTaskEndReason 分工——后者是 registry 条目的持久化终态成因，本枚举是 kill
 * 操作回执的结果）。
 */
export type BackgroundTaskKillReason =
  | 'killed'                 // 分支①：发令成功（killing 预写 + killProcessTree；终态由 extension 侧退出事件边沿写）
  | 'already-exited'         // 分支③：任务已退出，无副作用
  | 'identity-unverifiable'  // 分支④：进程身份无法验证，拒绝终止（宁不杀勿误杀，可重试）
  | 'registry-write-failed'  // 分支⑤：锁内 registry 写失败，操作未生效（可重试）

/**
 * session.skillNotice 的事件种类（composer-multi-skill-injection §3.3 D6/D8，u5 呈现面据此
 * 区分文案——两种降级 reason 的文案必须可区分，见设计场景 2b②）：
 * - budget_exceeded：预检估算 > 0.8 × contextWindow，整条降级为标记模式（D6）
 * - context_window_unavailable：get_session_stats 失败/无效，fail-safe 降级为标记模式（D6）
 * - skill_missing：name 在 get_commands 无映射（已卸载/未装），标记原样透传（D8）
 * - skill_read_failed：SKILL.md 读取失败（权限/损坏/映射缺 sourceInfo.path），标记原样透传（D8）
 * - marker_malformed：`<taiji-skill/>` 标记被 BeforeSend hook 改写破坏至不可解析，残缺部分透传（D8/D9）
 * - mapping_unavailable：get_commands RPC 整体失败，全部标记透传（映射服务不可用，降级块
 *   依赖映射提供的 location 无从构建，故不走降级路径；契约要求「至少可区分」四类，此为第五类）
 */
export type SkillNoticeReason =
  | 'budget_exceeded'
  | 'context_window_unavailable'
  | 'skill_missing'
  | 'skill_read_failed'
  | 'marker_malformed'
  | 'mapping_unavailable'

// ── btw.*（btw-question D6）payload 辅助类型 ──────────────────────────────

/**
 * btw 线创建时的 fork 快照状态（D3 源状态三分支 → btw.create reply 的创建期 pill 数据源）。
 * 仅线创建时一次性携带（快照元信息不持久化，跨重启重开不回填 pill——D3 口径）。
 */
export type BtwForkState =
  | 'full'       // 分支①：源已落盘 → 全树 fork（含分支）
  | 'truncated'  // 分支③：源含进行中 turn → entry 级截断快照（pill 注明半截）
  | 'none'       // 分支②：源不存在/为空 → 回落无 fork 新建 spawn（pill「无快照」，不静默）

/**
 * btw 线列表条目类型已随 W4b 退役：线枚举消息 btw.list（reply + state 广播双通道）整体
 * 收缩——btw 线进通用列表（session.list { surface:'btw', mainSessionId } 返回
 * SessionGroup[]，条目 = SessionSummary，设计 §3.3.1 / §5-W4b）。原 BtwThreadInfo 的
 * 「只带线 sessionId」最小形态由 SessionSummary 覆盖（id = 线 pi 真实会话 id，W4a 键
 * 统一）；forkState 仍是创建期一次性元信息（btw.create reply 携带，不进任何列表——
 * 进列表会在跨重启重开时回填 pill，违背 D3 口径）。
 */


/**
 * # ServerMessageMap —— Runtime → Client payload 类型映射
 *
 * 与 ClientMessageMap 对称：每个 ServerMessageType 对应的 payload 类型。
 * 消费侧（renderer events.onGlobalType / events.on）handler 内 payload 自动收窄，
 * 不再需要 `as ProviderInfo[]` 等断言。
 *
 * 收录原则：
 * - **已消费 + 已契约化**的类型 → 精确 payload（domain 订阅 + sendInitialState 推送的 7 条）。
 * - **未消费 / 协议待定**的类型 → `Record<string, unknown>`（占位，待对应 wave 实装时收紧：
 *   message.* 进 W05-W07，plugin:* / extension:* widget 等属后续 wave）。
 *
 * 收紧某条目时，runtime 构造点会同步得契约校验（若 payload 字段对不上，tsc 报错——这是 D5 的预期收益）。
 */
// ── Mutation reply 具名类型（C-pi-14 / ADR-0065）──────────────────
//
// mutation 类 RPC（改状态值且 renderer 有 store 副本）的 reply 统一提取具名
// `XxxMutationReply` interface，生效值/回显字段**类型必需、不 optional**（编译期强制）。
// 乐观/回执两分支裁决标准与新 mutation 接入检查单见 docs/adr/decisions.md（ADR-0065 条目）；
// 清单检查（新增 mutation 不入 MUTATION_RPC_REGISTRY 即测试红）在
// packages/runtime/src/__tests__/wiring-bundle.test.ts。
//
// 分支一（后端可变换请求值——pi 钳制/pattern 换模，reply 生效值是显示态唯一合法来源）：

/** model.switch 的 reply（model.switched）：provider/modelId 是 pi 实际生效模型（runtime
 *  set→get_state 读回拆解；pattern 引擎静默换模时 ≠ 请求值）。消费侧禁乐观写请求值。 */
export interface ModelSwitchMutationReply {
  sessionId: string
  provider: string
  modelId: string
}

// ── subagent.setModel 的应答三形态（subagent-model-switch §7.1，u-foundation 定形）──
//
// 同一命令按目标分流两域应答：subagentId（chat 域）→ 应答两型判别联合（kind 字段）；
// runId（workflow run 级全切）→ 聚合应答三组件（无 kind——按请求参数分流判别，
// 或以 members/failures/summary 字段在场判别）。前端消费范式照 model.switch 回执
// 修型（U6）：以应答值写显示态，禁乐观写请求值（§7.1「禁乐观写」）。
//
// effectiveModel 结构 = 引擎协议 ModelRef（packages/subagent-engine-sdk contract-types，
// SSOT；shared 不依赖 SDK，此处内联结构等价形状——两处漂移由 U1 接线测试对账）。

/** chat 域已生效型：引擎命令成功且回读到手——生效模型 ref + 生效 thinking 档位（§6.4）。
 *  有活进程的切换走此型。 */
export interface SubagentSetModelEffectiveReply {
  kind: 'effective'
  effectiveModel: { provider: string; modelId: string }
  effectiveThinkingLevel: string
}

/** chat 域已记账型：无活进程（含竞态窗口内退出、引擎不支持热切转记账）——已记录、
 *  下次执行生效。**不携带档位值**（无回读源，档位将由下次解析按现役候选链对新模型
 *  推导，预告值必然是猜测，§7.1）。 */
export interface SubagentSetModelRecordedReply {
  kind: 'recorded'
  /** 提示性文案（「已记录，下次执行生效」/ 引擎不支持热切的提示等，§5.2）。 */
  note: string
}

/** chat 域应答两型判别联合。 */
export type SubagentChatSetModelReply = SubagentSetModelEffectiveReply | SubagentSetModelRecordedReply

/** 聚合应答成员态条目（三态语义权威 = 设计 §7.4；形状 SSOT = subagent-core
 *  RunSwitchMemberState，结构等价的映射）。生效值字段仅 switched 成员携带。 */
export interface SubagentSetModelMemberState {
  runId: string
  state: 'switched' | 'not-active' | 'not-applicable'
  effectiveModel?: { provider: string; modelId: string }
  effectiveThinkingLevel?: string
}

/** 聚合应答失败名单 reason 的已知字面词表（shared 侧登记，值 = SDK
 *  SET_MODEL_ERROR_CODES 三型；shared 不依赖 SDK，逐值登记后由对账测试锚定——锚 =
 *  packages/runtime/src/infra/subagent-model-gateway.test.ts「core ↔ shared setModel
 *  对账」段，SDK 词表扩位时同批跟随）。 */
export const SUBAGENT_SET_MODEL_FAILURE_REASON_CODES = [
  'engine_model_not_in_snapshot',
  'engine_credential_missing',
  'engine_state_readback_failed',
] as const

/** 失败名单 reason 的已知字面子集（封闭，仅供对账锚与封闭子集消费方引用）。 */
export type SubagentSetModelKnownFailureReason = (typeof SUBAGENT_SET_MODEL_FAILURE_REASON_CODES)[number]

/** 聚合应答失败名单条目（转发失败成员；reason **开放值域** = 已知三型 ∪ 词表外透传码
 *  （engine_crashed 等 engine_* 面原样上报——core 聚合实装 failureReasonOf 刻意透传，
 *  消费方对未知码按原文兜底显示），`(string & {})` 放行透传码同时保留三型自动补全）。
 *  **三处类型同步义务**：本类型 reason ∪ subagent-core RunSwitchMemberFailure.reason ∪
 *  聚合实装 failureReasonOf 返回类型，值域口径改动三处同批（对账锚同上）。成员标识与
 *  成员态数组同维（同一已受理成员 runId，两数组是同一成员集合的互斥划分，§7.1）。 */
export interface SubagentSetModelMemberFailure {
  runId: string
  reason: SubagentSetModelKnownFailureReason | (string & {})
}

/**
 * 「错误应答 = 记账已写」分型词表（subagent-model-switch §7.2 处置表行 3/7 的显示面
 * 契约，D3 缺陷七）：宿主编排以这两码回错误应答前已写覆盖记账（快照型——模型本身
 * 有效，下一轮 spawn 现取目录即可用；回读失败型——命令已送达，意图已表达），前端
 * 据此亮「用户覆盖中」badge（覆盖意图已受理的事实依据）。词表外错误码一律不得亮
 * badge：`engine_credential_missing`（切换整体未生效，不写）与全部校验型/通道型
 * 失败（生效状态未知或未写）。机制权威 = subagent-core model-switch.ts catch 分支
 * 处置表（core 侧登记载体 = ACCOUNTED_SET_MODEL_ERROR_CODES 导出常量）；本词表扩位
 * 须与该表同批（词表登记注释同款纪律），**对账测试锚** =
 * packages/runtime/src/infra/subagent-model-gateway.test.ts 的
 * 「core ↔ shared setModel 对账」（词表值级等值断言——core 扩码本词表漏跟即红）。
 */
export const SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES = [
  'engine_model_not_in_snapshot',
  'engine_state_readback_failed',
] as const

export type SubagentSetModelAccountedErrorCode = (typeof SUBAGENT_SET_MODEL_ACCOUNTED_ERROR_CODES)[number]

/** run 级全切聚合应答——三组件固定结构（§7.1 定形）：恒保留三组件，退化仅指无生效值
 *  可报（全员非 switched 时成员条目无档位字段），失败名单无失败成员时为空名单、不省略
 *  组件。前端按成员分项呈现，不合并退化为标量消息。 */
export interface SubagentSetModelAggregateReply {
  members: SubagentSetModelMemberState[]
  failures: SubagentSetModelMemberFailure[]
  summary: string
}

/** subagent.setModel 的 reply 总形（chat 两型 ∪ run 级聚合）。 */
export type SubagentSetModelReply = SubagentChatSetModelReply | SubagentSetModelAggregateReply

/** session.setThinkingLevel 的 reply（session.thinkingLevelSet）：level 是 pi 实际生效档
 *  （pi 钳制不支持的档位时 ≠ 请求值，如 mimo 族 max→high）。消费侧禁乐观写请求值。 */
export interface ThinkingLevelMutationReply {
  sessionId: string
  level: string
}

// 分支二（后端原样存储——runtime 自有数据，reply 回显落盘态；允许乐观写 + reply 权威覆盖 + 失败回滚）：

/** preset.create / preset.update 的 reply：回显保存后的预设（原样存储，请求值即生效值；
 *  内置预设保护字段的规范化差异由消费方 preset.list 重新拉取兜底——ADR-0065 已知近似）。 */
export interface PresetMutationReply {
  preset: PiLaunchPreset
}

/** session.setSubagentDefaultEngine 的 reply：写 config.json 后的确认回显。 */
export interface SubagentDefaultEngineMutationReply {
  engineId: string
}

/** 引擎可选模型清单条目——单源 = @zhushanwen/extension-protocol subagent-engine 契约范围
 *  （顶部 type-only 直引 + 此处 re-export，shared 协议出口对下游形态不变，双声明漂移以
 *  单源收敛结构性消除）。值形状镜像 = zcode-subagent-cli preparer listZcodeModels 返回形态。
 *  engine-provider-unification D5：settings per-engine 模型清单与写入校验共用该形态。 */
export type { SubagentEngineModelInfo }

/** session.setSubagentEngineDefaultModel 的 reply：写 config.json engineDefaults 后的确认回显
 *  （分支二原样存储，engineId/modelRef 回显必需——setSubagentDefaultEngine reply 同款）。 */
export interface SubagentEngineDefaultModelMutationReply {
  engineId: string
  modelRef: string
}

/** session.rename 的 reply：回显请求名（原样存储）。本类型同时是广播帧形状（broadcastSessionList）。 */
export interface SessionRenameMutationReply {
  sessionId: string
  name: string
}

/** session.setProject 的 reply：回显归入的 projectId（原样存储）。同 session.renamed 模式。 */
export interface SessionSetProjectMutationReply {
  sessionId: string
  projectId: string
}

// ── 消息撤回具名 DTO（message revoke，设计 §3.3 D2/D7/D8——D8 错误规格表为 SSOT）──────

/**
 * `__taiji_nav__` internal command 名（消息撤回设计 D1 信令通道）：runtime 编排经
 * sendSystemCommand 直连 `client.prompt('/__taiji_nav__ <entryId>')` 触发 pi
 * navigateTree；注册方 = extensions/taiji/host-internals（mandatory infrastructure，不可禁）。
 * `__` 前缀经 internal-command-filter 过滤，不出现在用户 slash 浮层；command 不进模型、
 * 无 turn（P2 前提），故不走用户消息链路（不经 hook / 不经内核）。
 */
export const TAIJI_NAV_COMMAND = '__taiji_nav__'

/**
 * `__taiji_nav__` 可选 label 参数的「编辑重发」取值（edit-resend 设计表 3 N1）：runtime
 * 编辑重发编排经 `/${TAIJI_NAV_COMMAND} <entryId> ${TAIJI_NAV_LABEL_EDITED}` 触发 pi
 * navigateTree，LabelEntry 以本值落盘——文件审计能区分「用户撤回」（taiji:revoked）与
 * 「用户编辑后重发」（本值）。闭集另一成员 'taiji:revoked' = 撤回调用点缺省值（单参形态
 * 字节不变），由 host-internals handler 同构字面量维护（host 包不能 import @taiji/shared，
 * 双侧同步纪律同 TAIJI_NAV_COMMAND）；闭集校验与生产消费方登记（GROUPS）随 edit-label
 * 枝交付（Q1）。
 */
export const TAIJI_NAV_LABEL_EDITED = 'taiji:edited'

/**
 * session.revokeMessage 的错误码闭集（消息撤回设计 §3.3 D8 错误规格表——字面量与
 * 触发条件逐字对齐；改码须先改设计表再同步此处，renderer 呈现按码分流）。
 */
export type RevokeMessageErrorCode =
  // isStreaming / isCompacting / settling / isBashRunning / revoking 进行中（D2 ① 检查全维）
  | 'busy'
  // targetId 定位失败（messageId / piEntryId 双通道均 miss，或 entryId 空间目标不在文件——基线 stale）
  | 'no-mapping'
  // __taiji_nav__ 命令探测耗尽（host-internals 为 mandatory infrastructure 不可禁，正常不触达）
  | 'extension-missing'
  // reply 后 get_entries 校验不过（含 navigateTree throw 形态与 get_entries RPC 自身失败）
  | 'nav-failed'
  // pi 已被空闲回收且编排 ensureActive 拉活失败（终态码，区别于命令真缺失的 extension-missing）
  | 'pi-reclaimed'
  // session 有在跑 workflow run（D2 ① 扩展检查——撤回不得静默终止后台任务）
  | 'workflow-running'

/**
 * session.revokeMessage 的 reply（消息撤回设计 D2 ⑦/D7/D8）。
 *
 * 成功形态：revoked:true + content——transcript entry 原文 raw 不剥投递裸标记（标记是
 * renderer 切条锚点，runtime 剥掉则 renderer 无锚；剥标记与整批切条还原在 renderer 侧
 * D7 两层规则，见 shared/revoke-restore），供 renderer 草稿回填；幂等重试（目标已被
 * 前序撤回带走，D2 ⑤ 二次判定命中）同样回成功形态，重试安全。
 * 错误形态：revoked:false + error 六码闭集（见 RevokeMessageErrorCode）。六码不走统一
 * error envelope——它们是设计内领域回执（renderer 按码驱动置灰 / toast / 刷新建议，
 * D8 呈现列），不是传输错误；判别字段 revoked。
 */
export type SessionRevokeMessageReply =
  | { sessionId: string; revoked: true; content: string }
  | { sessionId: string; revoked: false; error: RevokeMessageErrorCode }

/**
 * session.editAndResend 的 reply（edit-resend 设计 / docs/edit-resend/api.md）。
 *
 * 成功形态：edited:true + submit——树已回退并复核通过，编辑后文本已被投递内核受理；
 * submit 与 delivery.submit 的 reply 同构（DeliverySubmitReply：messageId / state / lane /
 * 可选 isCommand），内核出站在 hold 释放边沿发生（revoking hold 挂起），reply 不等送达。
 * 错误形态：edited:false + error 失败码闭集（P-04-01 wave-1 修复新增第七码 'content-blocked'
 * ——编辑稿载荷形态守卫：trim 后以 `/` 开头的命令形态文本（images 形态攻击面已随 P-07-5
 * wave-1 链路删除，守卫只判命令形态）；发生在进 revoking hold 之前，零树操作零投递。
 * 其余六码复用 RevokeMessageErrorCode——busy / no-mapping / extension-missing / nav-failed /
 * pi-reclaimed / workflow-running：busy / no-mapping / workflow-running 发生在受理之前
 * （零受理零树操作）；c2 重排后 extension-missing / pi-reclaimed / nav-failed 发生在受理
 * 之后——已受理条目由编排 finally 撤销（撤销未兑现时升级 nav-failed 不确定族，R1-02）。
 * reason（P-05-04 wave-1 修复新增，可选）= runtime
 * 侧失败原因短句（编排失败点自述），前端失败 toast 的原因段数据源；缺席时前端按码回退
 * 默认短句。领域回执不走统一 error envelope（撤回同款判据）；
 * BeforeSend hook 否决与内核未接线走 error envelope（message_blocked / delivery_unsupported，
 * 与 delivery.submit 同码），由 core 消费侧按 envelope 码分流。
 */
export type SessionEditAndResendReply =
  | { sessionId: string; edited: true; submit: DeliverySubmitReply }
  | { sessionId: string; edited: false; error: RevokeMessageErrorCode | 'content-blocked'; reason?: string }

/**
 * session.getWorkflowDag 的错误码闭集（workflow-visualization 设计 §3.1-5 全枚举，
 * 字面量逐字对齐；改码须先改设计再同步此处与 workflow-viz-protocol.test.ts 锚定集）。
 * 值语义：
 * - legacy_format_unsupported：预留给 wf2- 形态 id 但仅存旧 `.record.jsonl` 的合成形态
 *   （真实旧 run id 不匹配 wf2 id 词表，runtime 读侧路由 record_not_found；工具 / 命令
 *   侧则先经 isWorkflowRunId 词表判 invalid_params；静态指引无重试）；
 * - no_script_source：运行日志首帧无冻结 scriptSource（解析器写前冻结缺失）；
 * - record_not_found：运行日志文件不存在或已被清理（点击列表中这类 run 打开 overlay
 *   即触发，非边角）；
 * - path_rejected：路径白名单拒绝（防御性返回）。
 */
export type WorkflowDagErrorCode =
  | 'legacy_format_unsupported'
  | 'no_script_source'
  | 'record_not_found'
  | 'path_rejected'

/**
 * session.getWorkflowDag 的 reply（workflow-visualization 设计 §3.1-5）。
 *
 * 成功形态：{ sessionId, runId, dag }——DAG JSON（WorkflowDag，runtime 按 runId 内存缓存、
 * 仅缓存成功结果）。
 * 错误形态：{ sessionId, runId, code, message }——四码闭集（见 WorkflowDagErrorCode）。错误臂
 * 不走统一 error envelope——它们是设计内领域回执（renderer 按码分流降级形态：
 * legacy_format_unsupported / no_script_source / record_not_found 静态指引、无重试
 * 按钮），判别字段 code。RPC 通道错误（service 抛错走 server 中央 catch）另走
 * error envelope；两通道在 renderer 侧经同一错误适配函数归一为「DAG 不可得 + 原因码」。
 * 两臂恒带 sessionId——C-comm-05 会话隔离（runtime→前端消息必须带 sessionId，
 * 对齐同族先例 session.workflows / workflowActionDone）。
 */
export type WorkflowDagReply =
  | { sessionId: string; runId: string; dag: WorkflowDag }
  | { sessionId: string; runId: string; code: WorkflowDagErrorCode; message: string }

/**
 * session.getWorkflowRunEvents 的错误码闭集（workflow-visualization 设计 §3.1-2
 * 降级路径「事件流 RPC 失败错误二分」的结构化半边）：legacy_format_unsupported →
 * 预留给 wf2- 形态 id 但仅存旧 `.record.jsonl` 的合成形态（真实旧 run id 路由
 * record_not_found——runtime 读侧；工具/命令侧先经 id 词表判 invalid_params）静态指引；
 * record_not_found → 静态指引
 * 「该 run 无事件流记录（已清理）」；暂时性失败走 RPC 通道错误 error
 * envelope → 子页错误 + 重试按钮——两形态在 renderer 侧归一。
 */
export type WorkflowRunEventsErrorCode = 'record_not_found' | 'legacy_format_unsupported'

/**
 * session.getWorkflowRunEvents 的 reply（workflow-visualization 设计 §3.1-4 D4）。
 *
 * 成功形态：{ sessionId, runId, events }——单 run 事件流原文行（大字段截断形态见
 * WorkflowRunEventEntry：五字段 2KB 截断 + truncatedFields 逐行标注）。oversize
 * （[RT-4#8] 同款降级标志，与 session.workflows 形态一致）：子代理文件超
 * READ_PRECHECK_MAX_BYTES（32MB，D5 预检族）时 runtime 不全文读取（worker-log 行数
 * 无上界 + workflowUpdate 信号 force 重新拉取放大读侧），events 恒空数组 + oversize=true
 * ——「不可用」与「无数据」显式分形，renderer 面板按标志显示降级提示。
 * 错误形态：{ sessionId, runId, code, message }——code 闭集见 WorkflowRunEventsErrorCode。
 * 两臂恒带 sessionId——C-comm-05 会话隔离（runtime→前端消息必须带 sessionId，
 * 对齐同族先例 session.workflows / workflowActionDone）。
 */
export type WorkflowRunEventsReply =
  | { sessionId: string; runId: string; events: WorkflowRunEventEntry[]; oversize?: boolean }
  | { sessionId: string; runId: string; code: WorkflowRunEventsErrorCode; message: string }

/**
 * session.workflowNextList 的 reply（workflow 域重做 next，B5/G5-3）。
 *
 * 恒成功单臂（空会话 = 空列表，无结构化错误形态——列表查询不因单 run 损坏失败，
 * 损坏 run 由 runtime 投影侧 warn 跳过，fail-visible 归 runtime 日志）。runs 为该会话
 * 全部 next 域 run 的派生视图（WorkflowRunView，含 resumable / ops / ownerAlive 派生，
 * 形状单源 shared/workflow-next）。恒带 sessionId——C-comm-05 会话隔离。
 */
export interface WorkflowNextListReply { // oe-exempt:20261222:framework:跨层 wire 契约类型（单实现常态）
  sessionId: string
  runs: WorkflowRunView[]
}

/**
 * session.workflowNextEvents 的 reply（workflow 域重做 next，B5/G5-3）。
 *
 * 成功臂：单 run 事件流原样回（冷读 run log 全文事件，无截断——D10/I9；消费方 = 缺口
 * 补齐「拉全量重放」通道与详情面板）。错误臂：code 闭集取 WorkflowOpErrorCode 子集
 * （invalid_params = runId 非法形态（含 wf2- 旧格式，白名单 isWorkflowRunId 拒入）/
 * not_found = run log 不在场 / corrupt_run_log = 事件流完整性校验失败）；暂时性 fs
 * 失败走 RPC 通道 error envelope（throw → 重试形态，同族先例 WorkflowRunEventsReply）。
 * 两臂恒带 sessionId——C-comm-05 会话隔离。
 */
export type WorkflowNextEventsReply =
  | { sessionId: string; runId: string; events: WorkflowEvent[] }
  | { sessionId: string; runId: string; error: WorkflowOpErrorPayload }

// ── delivery 域具名 DTO（投递所有权内核 D5/D7，u-contracts 契约先行）────────────

/**
 * session.delivery 帧条目（D5；[消息域重构] 字段名收口 clientUuid → messageId）。
 *
 * - messageId = 内核条目 id（runtime 签发的领域消息 id，出站标记身份源；resync 对账锚）。
 * - preview 为文本预览（runtime 侧可能截断），**禁止当全文消费**——草稿恢复一律用
 *   delivery.cancel / delivery.drain reply 的全文 + segments 快照（D7/ADR-0043）。
 * - state 四态（无 'cancelled'——D5③ 规定 cancelled 不出现在本帧；delivered 有展示窗口，
 *   仅最近 deliveredWindow 条完整条目出现）。
 * - state/lane 字面量与 @zhushanwen/session-delivery 内核状态机类型（DeliveryEntryState
 *   D9① / DeliveryLane D1）逐字面对齐。两包互不依赖（session-delivery 是零依赖包，
 *   shared 亦不反向依赖），对齐义务由 runtime 适配层赋值兼容检查（session.occupancy
 *   帧与 event-interpreter 同款先例）——改动任一侧必须同步另一侧，错位在 u3a 装配处
 *   编译期红。
 * - intent 可选（B1 裁决透传）：timing 徽标读意图，lane 是内核派生不冒充 timing（§10.12
 *   「timing 是意图 state 是状态」）。词表与 delivery.submit intent 逐字一致；缺失
 *   （旧 runtime 帧）= 消费方回退「—」占位，禁止回退读 lane。内核提交时定型
 *   （msg.intent ?? config.intent，与 DeliveryStoreRecord.intent 同解析）。
 */export interface DeliveryFrameEntry {
  messageId: string
  preview: string
  state: 'queued' | 'delivering' | 'delivered' | 'failed'
  lane: 'direct' | 'steer' | 'queued'
  /** 投递意图（B1 透传）：'interrupt-at-turn-boundary' = steer（下一轮边界注入）/'after-run' = followUp（本轮停处延展，结束后另起一轮）。 */
  intent?: 'interrupt-at-turn-boundary' | 'after-run'
}

/** delivery.submit 的 reply（D5；[消息域重构] messageId = runtime 签发领域 id）：初始 lane 与条目态（同帧条目字段语义，见 DeliveryFrameEntry）。 */
export interface DeliverySubmitReply {
  messageId: string
  state: DeliveryFrameEntry['state']
  lane: DeliveryFrameEntry['lane']
  /**
   * 命令标志（pi1-disposition-chat-flow U1⑨ / D14③ G3 闸③；[消息域重构] 终局语义重定义）：
   * 内核命令识别结果（D2①——文本以 `/` 开头且剥前导 `/` 后与 get_commands 清单 extension
   * 命令逐字精确命中）随受理回执返回。true = 识别为命令（命令短路不建 outbox 不写 marker，
   * 终局 = prompt 响应——pi 回合事件正常入流，前端不再登记/收尾命令条目）；
   * false/缺省 = 普通消息（旧 runtime 不发该字段，链路行为与升级前一致）。
   */
  isCommand?: boolean
}

/** delivery.cancel 的 reply：cancelled=false = 不可撤（已 delivered 或收回失败，§3.4——条目由对账器下轮兜底，前端提示「已投递不可撤」）。 */
export interface DeliveryCancelReply {
  messageId: string
  cancelled: boolean
  /** 撤销成功时携带完整文本与 segments 快照（D7/ADR-0043），供文本回输入框草稿（V9）。 */
  content?: string
  /** 撤销成功时携带原始 segments 快照（提交时随 delivery.submit 上网、runtime 受理时直写 sidecar 后按 messageId 持有；rebuild 等无提交快照的条目不带）。 */
  segments?: Segment[]
  /** cancelled=false 时的人类可读原因。 */
  reason?: string
}

/** delivery.drain 的 reply 条目（D7/ADR-0043）：全文 + segments 快照，草稿恢复最小单元。 */
export interface DeliveryDrainReplyEntry {
  messageId: string
  content: string
  /** 提交时随 delivery.submit 上网的原始 segments 快照（无提交快照的条目不带）。 */
  segments?: Segment[]
}

/** delivery.drain 的 reply（D10/V11）：全部被回收条目（发送序），forceQuit 后文本回草稿。 */
export interface DeliveryDrainReply {
  sessionId: string
  entries: DeliveryDrainReplyEntry[]
}

/** delivery.resync 的 reply（D5）：deduped = 仍 pending 的条目 id（调用方对账本地残留）；存留条目权威状态经 session.delivery 快照帧恢复（last-value 单源）。 */
export interface DeliveryResyncReply {
  sessionId: string
  deduped: string[]
}

/**
 * delivery.peek 的 reply（chat-flow-consistency D6）：✎ 编辑预填取回通道。
 * found=true 时 content = 条目全文（出站标记已在 runtime 出站层剥离，与 cancel reply 同口径）、
 * segments = 提交时上网的快照（无快照的条目不带）；found=false = 条目已不在内核活跃集
 * （已投递 / 已撤销 / runtime 重启），前端提示后放弃本次编辑。
 */
export interface DeliveryPeekReply {
  messageId: string
  found: boolean
  /** 条目全文（found=true 恒携带；runtime 契约承诺非空文本）。 */
  content?: string
  /** 提交时随 delivery.submit 上网的原始 segments 快照（无提交快照的条目不带）。 */
  segments?: Segment[]
}

/**
 * delivery.edit 的 reply（chat-flow-consistency D6 + design-queue-delivery Q3 回执四值词表）。
 * edited=true = 原位替换完成（条目 id 与排队位置不变，内容已按新文本保序重投/留守待投）。
 * edited=false 四值 reason（前端处置同构：修改内容按普通新消息发出不丢，仅 toast 分型）：
 * - 'delivered'：条目已进 transcript（真投递完成）。
 * - 'unconfirmed'：投递状态未确认（注入悬空窗口 / 收回失败 / runtime 无权威证据）——用户
 *   裁决采纳的第四值，回执如实化（既未编辑成功也未确定送达）。
 * - 'cancelled'：条目已被撤销终结（含并发撤销他径兑现）。
 * - 'not-found'：runtime 无此条目（重启 / drain / id 不曾存在）。
 * - 'busy'：条目文本已交接底层通道（出站 prompt RPC 往返窗，C07-6）——替换会与在途
 *   文本双投，显式忙拒；出站完成后重试即可。
 * - 'persist-failed'：编辑的耐久覆盖写盘失败（C01-3/C07-11，D8 先持久后受理）——内核
 *   条目未被替换、磁盘仍旧文，回执显式失败；写盘恢复后重试即落盘。
 */
export interface DeliveryEditReply {
  messageId: string
  edited: boolean
  reason?: 'delivered' | 'unconfirmed' | 'cancelled' | 'not-found' | 'busy' | 'persist-failed'
}

/**
 * 计划产物文档元数据（plan 模式重设计 D1）。
 * 与 @zhushanwen/extension-protocol core/types 的 PlanDocMeta 同形（值形状镜像惯例）——
 * PlanLifecycleState 已 type-only 直引 extension-protocol（D2 裁决：plan 状态机处
 * 同形惯例不适用），同形状漂移由双端契约测试检查。
 */
export interface PlanDocMeta {
  /** 文件名（drawer 文档 tab 标题，不含目录） */
  fileName: string
  /** 文件绝对路径（前端 file.read RPC 带 sessionId 读取） */
  absPath: string
  /** 来源技能名（挂载 --skills 时产出该文档的技能；模板流程产出时为空串） */
  sourceSkill: string
  /** 修订版本，从 1 起，每次修订重新登记 +1（前端凭 version 变化重新拉取 file.read） */
  version: number
}

/**
 * plan 模式状态视图——session JSONL 内最后一条 plan-state entry 的派生视图（D1）。
 *
 * 生命周期状态 `state`（plan 状态机显式化 D1/D2）：类型**直接引用 extension-protocol 的
 * `PlanLifecycleState`**（零依赖纯模块 type-only 引入，零运行时面；「本地同形」惯例在此不适用，
 * 直接引用消除镜像漂移面）。归一点（runtime plan-state-extractor / 扩展 reconstructPlanState）
 * 恒携带 `state`：新 entry 直读，旧 entry（reviewState 字段族，磁盘数据真实跨版本）由归一点
 * 完成映射（awaiting→reviewing / revising→revising / 无→planning|idle 按 isActive）——映射
 * 只存在于 entry 读取侧，本契约不携带旧字段（plan-mode-audit-remediation 批次 3 条目 1：
 * renderer 混装格兜底映射随 deprecated 双字段删除；映射实现单源 = extension-protocol
 * legacy-entries，D-B4-1 下沉，契约断言范围 = 其包内 legacy-entries.test.ts）。
 *
 * resumeHint（D2）：降级态等待原因——仅 E3 重挂时落 'resubmit'，清除点三处
 * （resetPlanState / 进入重置组 / submit-review 转移落盘）；不变量：只描述当前降级
 * 等待的原因，不跨轮残留。仅 state 降级等待态有语义。
 *
 * selfReview **不进本帧**（D9③：消费方 = 审批请求帧 + E3 扩展内读 + entry 比较基线，
 * 到此为止）；planState 帧有界前提不扩展。
 * 四个必填字段是 entry schema v1 原有字段；optional 字段逐字段判存在降级显示
 * （skills 缺 → 前端按未挂载技能降级，不常驻展示；docs 缺 → 产物区显示
 * planFilePath 单文件）。optional 性是兼容契约，禁改必填（契约测试断言检查）。
 */
export interface PlanStateView {
  isActive: boolean
  planFilePath: string | null
  requirement: string | null
  templateName: string | null
  /** 挂载技能名清单（/plan <需求> --skills a,b 解析结果） */
  skills?: string[]
  /** 产物文档清单（产物 tab 由 docs.length 驱动，与 isActive 解耦——退出/执行后仍可回看） */
  docs?: PlanDocMeta[]
  /**
   * plan 生命周期状态（D1 八值）——归一产物恒携带（旧 entry 映射 / 新 entry 直读，见头注释）；
   * 缺失/垃圾值 = 旧 runtime 混装格降级，读侧落 idle。阶段指示（①②③）由 derivePhase/推导
   * 承载，不落盘（ext-simplify-06 D6 延续）。
   */
  state?: PlanLifecycleState
  /**
   * 降级态等待原因（D2 resumeHint）：'resubmit' = 会话重启（E3）后 agent 尚未重新提交审批。
   * 不跨轮残留（清除点三处，见头注释）。
   */
  resumeHint?: 'resubmit'
}

/**
 * provider-instances.json 降级态的定位信息（config.providers 帧的 instancesCorruption）。
 * 数据源 = runtime ProviderInstancesStore 的同步查询，与同一时刻的降级告警同一次判定。
 * 原因只含定位信息（条目下标 + 字段名 + 判定，或 OS 错误码），不含条目值——文件含明文
 * api key，这段文本会进设置页 DOM。
 */
export interface ProviderInstancesCorruption {
  /** 实例文件完整路径（设置页展示并可复制）。 */
  path: string
  /** corrupt = 读到了内容但不是合法实例文件；unreadable = 路读不了（非常规文件 / 读报错）。 */
  kind: 'corrupt' | 'unreadable'
  /** 原因陈述。 */
  reason: string
  /** 恢复指引（用户可执行的动作）。 */
  recovery: string
}

// ── chat-log 方案 A：快照在飞块 / 拍批 delta 类型（docs/chat-log/api.md「命令」节）──
// InflightBlock = W 时刻在飞块的全量体；块所属消息的 message_start 记录 seq ≤ W 或随子代理到达。
export interface InflightBlock {
  /** 块所属消息的 live key（runtime 分配） */
  key: string
  contentIndex: number
  type: 'text' | 'thinking'
  text: string
  /**
   * 块开始时刻（毫秒 epoch）；来源 = thinking_start 帧的出站盖章 timestamp（tracker 不从
   * delta / batch 帧回退起点，delta 先到建槽时留缺省）。
   * 为什么是这条：快照是切回会话的唯一时间事实来源，时间由 runtime 在帧出站时盖章一次，
   * core 重建只搬运不重新盖章；缺省 = 未观测到起点或旧 runtime 快照（显式表达「未知」，
   * 不是 0——缺值由显示层省略，不伪造不归零）。
   */
  startTime?: number
  /**
   * 块结束时刻（毫秒 epoch）；来源 = block_end（interpreter 合成）帧的出站盖章 timestamp。
   * 缺省 = 块尚未闭合（进行中）或旧 runtime 快照；缺值不判进行中由「有 start 无 end」
   * 判定自然承载，重建路径禁止补当前时刻。
   */
  endTime?: number
}
/** 运行中工具输出尾窗（有界，沿 STREAM_OUTPUT_CAP_BYTES；闭合后以 message_end{toolResult} 为准）。
 *
 * [chat-log perf-batch / F-2026-11-30-4] `hostKey` = 所属 assistant 的 live key。存在的理由：
 * 快照 fold 的 entry 体里没有「运行中工具」这一形态（工具调用来自 `tool_call_start` 记录而
 * 非 entry），W 时刻在飞工具行只能由 inflight.tools 携带——而携带它就需要知道挂到哪条
 * assistant 消息上，否则切快照后该行从投影里消失（`tool_call_end` 到达才自愈）。
 */
export interface InflightTool {
  key: string
  toolCallId: string
  outputTail: string
  hostKey?: string
  /**
   * 工具开始时刻（毫秒 epoch）；来源 = tool_call_start 帧的出站盖章 timestamp。
   * 快照只携带运行中工具（结束的工具已从在飞层移除），故无 endTime 字段——
   * 结束事实由 tool_call_end 的 entry 持久化承载。缺省 = 旧 runtime 快照（未知，不伪造）。
   */
  startTime?: number
}
/** 活跃路径版本；instance 区分 runtime 进程换代，n 区分同进程内的路径变更。 */
export interface PathVersion {
  instance: string
  n: number
}

/** 文件行确认；ordinal 从 0 起，entry 省略表示超阈值行只登记身份。 */
export interface ConfirmedEntry {
  ordinal: number
  entryId: string
  key?: string
  entry?: PiEntry
  type?: string
}

/** taiji 自产提示记录；afterOrdinal 固定挂载到该序号之后。 */
export interface NoticeRecord {
  key: string
  kind: string
  text?: string
  variant?: string
  details?: Record<string, unknown>
  afterOrdinal: number
}

/** 变更集提示记录；按 hostKey 幂等。 */
export interface FileChangeRecord {
  key: string
  status: ChangeSetStatus
  messageId?: string
  fileChanges?: FileChange[]
  isFullSet?: boolean
  afterOrdinal?: number
}

/** session.history / session.subscribe reply 的 inflight 结构（blocks + tools 两族）。 */
export interface InflightSnapshot {
  /** 新 runtime 恒发送；缺省仅为旧 runtime 兼容，由 blocks/tools 推导 known-present/known-empty。 */
  state?: 'known-empty' | 'known-present' | 'unknown'
  /** 已见 message_start 的消息（含零块占位）；新 runtime 恒发送。 */
  openMessages?: Array<{
    key: string
    role: string
    /**
     * 消息开始时刻（毫秒 epoch）；来源 = message_start 帧的出站盖章 timestamp。
     * 为什么是这条：在飞消息起点决定 turn 耗时与行尾时钟，切回后这两项不跳变的前提是
     * 快照把同一事实搬过去（runtime 盖章一次，core 只搬运）；缺省 = 旧 runtime 快照，
     * 消费侧按「无起点」省略显示，不回退当前时刻。
     */
    timestamp?: number
  }>
  blocks: InflightBlock[]
  tools: InflightTool[]
}

/**
 * 重同步触发路径（chat-log T-c；请求体可选字段，runtime 写进「重同步诊断记录」日志）。
 *
 * 存在的理由：诊断日志原先只有 callsite（session.history / session.subscribe），同一 callsite
 * 覆盖多条触发路径（切回 / 切入 / 重连 / runtime 重启 / 翻页 / 撤回后刷新），下一次重复事故的
 * 归因仍需人猜触发器。请求方在最靠近事实的点标注路径，runtime 原样落日志（值域外归一
 * 'unspecified'，不猜、不拒）。
 *
 * 值域是闭集：core 侧调用点各传一个成员，runtime 侧 isResyncReason 判非成员即归一。
 * 'unspecified' = 调用点未标注（存量调用方 / 无触发路径信息的内部回拉）。
 */
export const RESYNC_REASONS = [
  'switch-back',
  'switch-in',
  'reconnect',
  'runtime-restart',
  'load-more',
  'revoke',
  'unspecified',
] as const
export type ResyncReason = (typeof RESYNC_REASONS)[number]

/** 值域判别（runtime 侧归一入口；词表外值按 'unspecified' 处理，不透传不拒帧）。 */
export function isResyncReason(value: unknown): value is ResyncReason {
  return typeof value === 'string' && (RESYNC_REASONS as readonly string[]).includes(value)
}
/** delta_batch 内的单块增量（偏移门控：block.len === from 才追加，否则丢弃等权威体）。 */
export interface Delta {
  key: string
  contentIndex: number
  type: 'text' | 'thinking'
  from: number
  text: string
}
/** delta_batch 内的进度提示（思考链进度 chip；只更新 chip 不触碰正文）。
 *  `chars` / `bytes` 是**块内累计值**（thinking-liveness：chars = 块内绝对字符数 = 末条 delta 的 from + 长度，bytes = 块的累计 UTF-8 字节数），
 *  不是本批增量——chip 语义是「已想了多少字」，且 progress-only 批按字数阈值跨拍合并后单批增量无意义。
 *  缺省回退：旧帧 / 无 tracker 的 delta 不带 bytes 锚点时，`bytes` 只能回退为该批文本字节数（批增量）——
 *  带 bytes 锚点的新 runtime 帧（含扣留合并放行路径）恒为累计口径。 */
export interface Progress {
  key: string
  contentIndex: number
  bytes: number
  chars: number
}

/** chat-log 快照 notice 字节预算裁剪诊断；dropped* 只描述本次快照省略量。 */
export interface ChatLogNoticeDiagnostics {
  droppedCount: number
  droppedBytes: number
  budgetBytes: number
}

export interface ServerMessageMapBase {
  // ── sendInitialState 推送 / domain 订阅（精确）──
  // corrupted = models.json 损坏降级态（原位文件已隔离为 .corrupt-* 副本，providers 为
  // 空骨架）——UI 据此提示「配置已隔离可找回」而非「无任何 provider」（M4/RT-3#4）。
  // instancesCorrupted = provider-instances.json 降级态（provider-instances 设计 R6）：
  // 内容损坏（非法 JSON / schema 不符）或不可读（路径上是非常规文件、权限不足等读错误）。
  // 两者语义分界（合幷会迫使一处语义说谎，故独立字段不共用）：corrupted = models.json
  // 已隔离为 .corrupt-* 副本、提示可找回；instancesCorrupted = 实例文件含明文凭据，
  // 原位保留（不清空不 rename 不隔离）、提示原位修复；不可读时内置 provider 行照常下发，
  // 只是实例行缺席（docs/provider-instances/api.md）。
  // instancesCorruption = 降级态的定位信息（文件路径 + 原因 + 恢复指引），只在
  // instancesCorrupted 置位时出现——设置页提示据此告诉用户改哪个文件、哪里不对、怎么恢复；
  // 缺席 = 正常态（旧 runtime 不下发时设置页回落不带定位的通用文案）。
  'config.providers': {
    providers: ProviderInfo[]
    scopedModels?: string[]
    corrupted?: boolean
    instancesCorrupted?: boolean
    instancesCorruption?: ProviderInstancesCorruption
  }
  // refreshed = 远程目录协商完成的 provider（304/404 也算完成）；failed 携带原因。
  // corrupt（RT-7#8）= 读到的损坏缓存源（'own' 自刷缓存 / 'pi' pi models-store，损坏
  // fail-safe 回退空 entries 后单独回传，不折叠进「从未见过」）；persistFailed = 本次
  // 刷新结果落盘失败（内存有效，下次进入页面重刷）。
  'config.providerCatalogsRefreshed': {
    refreshed: string[]
    failed: Array<{ providerId: string; reason: string }>
    corrupt?: Array<'own' | 'pi'>
    persistFailed?: boolean
  }
  // quota presets 合并视图（runtime 基线 ⊕ 远程；前端缓存 + 聊天面板/设置页消费）
  'config.quotaPresets': { presets: QuotaPreset[] }
  'config.skills': { skills: SkillInfo[] }
  /**
   * skill 缓存失效信号（landing useGlobalSkills/useProjectSkills 失效缓存重新拉取）。
   * 与 config.skills 区分：config.skills 推全量列表给 settingsStore；本 type 推失效信号给 landing composable。
   * scope='global' 时 cwd 缺省（所有 panel 刷全局）；scope='project' 时 cwd 携带变更的项目根（前端按 cwd 路由）。
   * setSkillDirs 改全局配置触发的 project 广播 cwd 仍缺省（影响所有 cwd，非单个 cwd 变更）。
   */
  'config.skillCacheInvalidated': SkillCacheInvalidatedPayload
  'config.agents': { agents: AgentInfo[] }
  /** discovery.json 加载路径广播（ADR-0021 §1，目录级管道配置） */
  'config.skillDirs': { dirs: SkillDirConfig[] }
  'config.agentDirs': { dirs: SkillDirConfig[] }
  'config.extensionDirs': { dirs: SkillDirConfig[] }
  'config.defaults': {
    defaultModel: string
    /** 默认模型变更来源，仅 broadcast 携带（reply 不带）。reply/broadcast 共用此类型，故 source 为 optional。 */
    source?: DefaultModelSource
  }
  /** config.setScopedModels 的 reply（去重保序后的白名单；scoped-model design §4.1 A9）。 */
  'config.scopedModels': { scopedModels: string[] }
  // ── aggregation（模型路由页，provider-aggregation F2 契约前移）：payload 形状 SSOT 在 ./aggregation ──
  /** aggregation.getRouteView 的 reply 兼保存/删除后的视图失效广播（join 视图全量下发）。 */
  'aggregation.routeView': AggregationRouteView
  /** aggregation.saveRoute 的 reply（保存后路由 + 悬空端点标记——允许保留 + 标记提示回执）。 */
  'aggregation.routeSaved': AggregationRouteSaved
  /** aggregation.deleteRoute 的 reply（删除完成 + scopedModels 精确清理后全量）。 */
  'aggregation.routeDeleted': AggregationRouteDeleted
  'config.extensions': { extensions: ExtensionInfo[]; upgradeResult?: ExtensionUpgradeResult }
  /** extension.recommended reply：推荐扩展列表（含已安装状态） */
  'extension.recommended': { recommended: Array<RecommendedExtension & { installed: boolean }> }
  'config.plugins': { plugins: PluginInfo[] }
  // plugin:config：plugin.config.get / plugin.config.set 的 reply（plugin-message-handler.ts:56/61
  // reply { pluginId, config }）。config 是该插件全量配置对象（get 不带 key 时）或单 key 子树。
  // 用Record<string, unknown> 保持 shared 依赖最小化（与 extension:widgetGui.gui:unknown 同先例）。
  'plugin:config': { pluginId: string; config: Record<string, unknown> }
  // plugin:viewUpdate：plugin views.update 下行广播（plugin-rpc-setup.ts handleViewUpdate 生产）。
  // 载荷 = PluginViewPayloadBase（scope 二选一 + generation 全量替换代际，契约注释见该类型）。
  'plugin:viewUpdate': PluginViewPayloadBase
  // plugin:event（provider-plugin-access D9）：插件业务事件上报广播，载荷契约见 PluginEventPayload。
  'plugin:event': PluginEventPayload
  // plugin.invoke RPC 的 reply（与 request 同名，payload 消费型——信封见 PluginInvokeReply）。
  'plugin.invoke': PluginInvokeReply
  // 插件清单域 reply（provider-plugin-access U5，与 request 同名）。
  'plugin.listAvailable': PluginListAvailableReply
  'plugin.catalog': PluginCatalogReply
  // 两段式安装 reply（provider-plugin-access U4/U6，与 request 同名——payload 消费型）。
  'plugin.prepareInstall': PluginPrepareInstallReply
  'plugin.confirmInstall': PluginConfirmInstallReply
  // plugin.listVersions reply（与 request 同名——版本下拉数据源）。
  'plugin.listVersions': PluginListVersionsReply
  // plugin:headerActionUpdate：headerAction 可变字段下行帧（AP-1；必带 sessionId，
  // 渲染端按 (sessionId, headerActionId) 写会话分区）。payload 契约见 HeaderActionUpdatePayload。
  'plugin:headerActionUpdate': HeaderActionUpdatePayload
  // plugin:uiSnapshot：plugin.ui.snapshot 的 reply（runtime PluginUiSnapshotStore 读出）。
  // 条目与两类实时推送帧同构，渲染端喂 HeaderActionStore / ViewHostStore 同一写入口。
  'plugin:uiSnapshot': PluginUiSnapshotPayload
  // plugin:uiRequest：plugin dialog 交互请求下行（runtime UiRequestQueue 广播回调生产，
  // payload 注入当前活跃 sessionId 后经 bus.publish 定向发布，无活跃 session 时回退全局广播）。
  // requestId 必带（前端 message-bus-bridge.parseUiRequest 缺失即丢弃整条）；method/title 等
  // dialog 字段（select/confirm/input 及各自扩展字段）由 plugin 侧透传，用索引签名保持形状开放
  //（消费端 parseUiRequest 对 method 超界兜底 'input'，未知字段原样保留），与 runtime
  // UiBroadcastFn 的Record<string, unknown> 同形。
  'plugin:uiRequest': { requestId: string; sessionId?: string } & Record<string, unknown>
  // plugin:permissionRequest：插件激活权限审批请求下行（runtime PluginActivator
  // gateOnPermissionApproval 生产，broadcastOrBroker 全连接广播）。pluginId /
  // permissions / requestId 必带，requestId 与 resolved 广播同源（前端按它
  // 精确撤窗）。sessionId 可选（remote-use-mobile-v2 §6.18）：归属语义 =「触发上下文
  // 可归属时的来源会话；缺失 = 进程级请求，不归属」。V-6 gate 结论：runtime 激活
  // 触发链不携带会话上下文（全部激活触发点恒 onStartupFinished 形态），现行恒缺省，
  // 消费方按无归属一等分支（全局呈现）处理；未来激活链携带会话上下文时组装点填值，
  // 类型零改动。
  'plugin:permissionRequest': { pluginId: string; permissions: string[]; requestId: string; sessionId?: string } & Record<string, unknown>
  // plugin:permissionRequestResolved：权限审批终局下行（runtime PluginActivator
  // resolvePermissionApproval 生产）。pluginId 必带；requestId 与本次审批
  // plugin:permissionRequest 广播同源（每次审批新生成）——前端按 requestId 精确撤回
  // 对应弹窗，同 pluginId 陈旧 resolved 广播不误撤后到的新弹窗；payload 缺 requestId
  // （旧版广播）时前端回退按 pluginId 匹配。approved=true 批准 / false 拒绝（含挂起期
  // 清理唤醒）——撤窗语义两值一致，approved 供消费端审计/展示，不参与匹配。
  'plugin:permissionRequestResolved': { pluginId: string; requestId: string; approved: boolean } & Record<string, unknown>
  // plugin:commandRegistered：插件命令注册下行广播（plugin-rpc-setup.ts
  // registerCommandRpcHandlers 的 broadcastRegistered 生产）。载荷 = CommandRegistration
  // 全形（commands-api.ts 同形状）：pluginId/commandId/handlerId/workerId/registeredAt
  // 必带，title/category/keybinding/when/timeoutMs 随注册声明可选；renderer 侧 bridge
  // 窄化剥除 handlerId/workerId/registeredAt 簿记字段（见 message-bus-bridge
  // parseCommandRegistered）。
  'plugin:commandRegistered': {
    pluginId: string
    commandId: string
    handlerId: string
    workerId: string
    title?: string
    category?: string
    keybinding?: string
    when?: string
    timeoutMs?: number
    registeredAt: number
  }
  'model.list': { models: ModelInfo[] }
  // config.sessions：reply + broadcast 双用帧。archiveCount（session-archive 设计 D5 协议
  // 变更点）= 归档目录条目数（侧栏归档入口角标数据源），reply 与广播帧均携带；可选字段
  //（旧 runtime / mock 缺省 = 无归档数据，消费方按 0 隐藏角标）。
  'config.sessions': { groups: SessionGroup[]; archiveCount?: number }
  // session.summary（E 程序方案 B）：按会话增量 upsert（last-value、幂等；无 seq、无 ring、
  // 无 stateSnapshot 回放——design F11 删除裁定，重连收敛只靠 config.sessions 拉取快照）。
  // payload.sessionId 顶层在场（路由规则 #7 + 跨会话消费面分流）；session 为完整
  // SessionSummary（非字段级 delta——单帧 ~1KB，delta 无收益）。archiveCount?：仅归档
  // 域边沿携带（unarchive upsert，桌面角标消费，F14 等价保证）；非归档边沿恒缺省。
  // **字段封闭性约束**：summary 若未来引入无界载荷（如内嵌摘要文本），必须先登记
  // outbound-frame-registry LARGE_FIELD_REGISTRY（广播通道 × 连接数放大面）。
  'session.summary': { sessionId: string; session: SessionSummary; archiveCount?: number }
  // session.removed（同上族）：按会话移除（删除 / 归档 / purge / deleteByCwd 出列表）。
  // reason 封闭枚举；archiveCount? 仅 archived/purged 边沿携带（桌面归档角标同源）。
  'session.removed': { sessionId: string; reason: 'deleted' | 'deleteByCwd' | 'archived' | 'purged'; archiveCount?: number }
  // config.archivesMeta（OQ-2）：归档角标小帧（全局通道）。archiveCount 与 config.sessions
  // 帧同源同语义（listArchiveEntries 过滤 .restoring 后长度）；压缩开始/结束边沿发布，
  // 桌面归档视图消费（Phase 2 branch-client 接线）。
  'config.archivesMeta': { archiveCount: number }
  /** config.systemPrompt：reply + broadcast + 初始推送三用。corrupted=true 表示磁盘配置损坏已回退默认（SR5）。 */
  'config.systemPrompt': { config: SystemPromptConfig; corrupted?: boolean }
  // config.uiLocaleSet：config.setUiLocale 的 ack 型 reply（无读回字段——写盘失败走错误信封）。
  'config.uiLocaleSet': Record<string, never>

  // ── 协议级 reply / push（精确）──
  'pong': Record<string, never>
  // auth.result：WS auth 握手结果（S1-W1）。ok=false 时 reason 描述拒绝原因
  // （bad_token / no_token_configured），客户端据此提示。握手失败连接随后被 close 1008。
  // runtimeId（connection-datasync-ssot §6.1）：ok=true 时回传 runtime 进程实例标识
  // （supervisor spawn 时经 env 注入，auth 应答是 runtime → 客户端方向唯一回传点），
  // 供连接控制器与目标快照核对「连的是谁」；env 未注入（裸跑形态）时为 null——
  // 运行时侧容忍缺失，fail-closed 只对 token。旧客户端只读 ok 不受影响（P-1）。
  // hostInfo（desktop-remote-connect M1，形状 SSOT = ./remote-link RuntimeHostInfo）：
  // ok=true 时回传 server 主机信息（连接确认页/已连接 chip 数据源 + 版本协商 server 侧
  // 回答，protocolVersion 供客户端与 REMOTE_PROTOCOL_VERSION 比对）。可选——runtimeId
  // 是 RuntimeHostInfo 必填字段，裸跑形态（env 未注入）无实例标识即不回传完整 hostInfo；
  // 存量客户端只读 ok/runtimeId 不受影响（P-1）。
  'auth.result': { ok: boolean; reason?: string; runtimeId?: string | null; hostInfo?: RuntimeHostInfo }
  // runtime.restart.ack：runtime.restart RPC 受理回执（desktop-remote-connect M1，
  // connection-manager 传输层生产）。空载荷——ack 只表示受理，不表示重启完成（完成
  // 感知 = 重连后 auth 握手的 hostInfo.runtimeId 变化）。
  'runtime.restart.ack': Record<string, never>
  // runtime.remoteAccess.ack：换绑结果回执（desktop-remote-connect M2，形状见
  // ServerMessageType 条目注释）。ok=true 时 bound = 换绑后的实际绑定面；ok=false 时
  // bound = 失败当时的实际绑定面（in-flight/回滚后为原绑定面，非法载荷为当前实际面）。
  'runtime.remoteAccess.ack': { ok: boolean; bound: 'lan' | 'loopback'; detail?: string }
  'error': { code: string; message: string; sessionId?: string; details?: Record<string, unknown> }
  // 流式异步推送失败（server-push 通道，区别于请求级 error envelope；见错误契约文档）
  'message.error': { sessionId: string; message: string }
  // message.stream_error：流式真错误（pi 异常 / 流终止）。前端收到后 finalizeSession 收尾。
  // content 为人类可读原因（前端 chat-message-effects 读 readString(payload,'content')）。
  'message.stream_error': { sessionId: string; content: string; kind?: string }
  // message.stream_warn：pi 静默卡死 WARN（120s 无活动，提示性，不中断流）。
  // 与 stream_error 物理隔离——前端仅追加提示文案，不调 finalizeSession，session 保持 streaming 态。
  // B1（PR#86 review）：原先 WARN 复用 stream_error{kind:'silent'}，前端无条件收尾破坏「不中断」设计。
  'message.stream_warn': { sessionId: string; content: string }
  // send.rejected：runtime 预检拦截（busy 时发送），防御性反馈通道（D-006）。
  // 语义：操作拒绝，区别于 message.error（流终止）。不进对话流，不翻流式态。
  // [HISTORICAL] 「useChat 收到后回滚 pendingSend + toast」「renderer 按 reason 分型兜底入队」
  // 的消费路径已全部退役（u3b：内核排队取代拒绝）——renderer 零 handler。
  // [u5a 退役裁决] 条目仍存续：**唯一生产方 = runtime `bash-dispatcher.ts` reserveBashSlot**
  // （bash 运行中/压缩中执行 bash 的预检拒绝；bash 通道属设计 §1.3 Out of Scope，本次不动），
  // 用户消息路径的 busy 预检已随 u2 退役（排队取代拒绝）。协议条目与生产方同批删除。
  // reason（session-occupancy-send-closure D2）：'busy' = runtime 预检（generating/bash 忙，存量）；
  // 'compacting' | 'processing' = pi 侧拒绝经 runtime 转译（用户消息路径已退役，保留字段语义）。
  // clientUuid：客户端幂等 id 原样带回（message.send 透传），消歧发送来源。
  'send.rejected': { sessionId: string; reason: 'busy' | 'compacting' | 'processing'; message: string; clientUuid?: string }
  // session.exited：pi 进程异常退出（区别于 message.error 的「单次消息失败」）。
  // 前端 routeInbound 收到后标记 session 为 dead 态 + 插入 error 消息 + toast。
  // reason: 人类可读的错误原因（含 stderr 尾部截断），供诊断面板展开显示。
  // code: pi 进程退出码（null 表示进程被信号杀死无退出码）。
  'session.exited': { sessionId: string; code: number | null; reason: string }
  // session.restored / session.restoreFailed（D7，u8-pi-respawn）：
  // pi 非主动退出后的自动恢复结果推送（恢复编排点 = ProcessManager onSessionExit 链 →
  // pi-respawn.ts 编排；5s 延迟 + 连续 2 次失败熔断）。两者只在「非主动退出触发的自动
  // 恢复」链路产生——用户手动强制退出（forceQuitSession，不经 onSessionExit）与惰性
  // 恢复（ensureActive）都不推。
  // session.restored：自动恢复成功。前端在对话流插入恢复提示条（T4 文案：在途回合未保留、
  // 后台任务/子代理已终止不自动恢复、可继续发消息），并恢复 session dead 态标记。
  'session.restored': { sessionId: string; attempts: number }
  // session.restoreFailed：一次自动恢复尝试失败。willRetry=false（连续失败达熔断阈值）
  // 时前端把提示条切换为失败态（「引擎恢复失败，点此重试或新建会话」+ 手动重试按钮）；
  // willRetry=true 仅落 runtime 日志（前端不渲染中间失败，避免闪烁）。
  // reason: 人类可读失败原因（含 cwd 死路径附着的 MissingSessionCwdError 场景，P-restore-skip 分支二）。
  'session.restoreFailed': { sessionId: string; attempts: number; willRetry: boolean; reason: string }
  // 扩展 UI 推送通道（EventAdapter 翻译 pi setWidget，runtime 固定形状生产）
  'extension:widget': { sessionId: string; widgetKey: string; lines: string[] }
  // 结构化 widget（GuiComponent 经 NUL marker 编码透传，event-adapter 检测 marker 解码）
  'extension:widgetGui': { sessionId: string; widgetKey: string; gui: unknown }
  // extension notify（pi fire-and-forget 通知，前端渲染为 toast）
  'extension:notify': { sessionId: string; message: string; level: 'info' | 'warn' | 'error' }
  // 挂起 UI 请求失效广播（P2-2 失效链）：abort turn / 退出 plan / 回收等非 respond 路径
  // 摘除 runtime pending 缓存时推给 renderer——renderer 按帧移除本屏对应请求（审批条/
  // 表单），消除「僵尸 ready 审批条点击静默无效」的残留窗口
  'extension:requestsInvalidated': { sessionId: string; requestIds: string[]; reason: string }
  // extension.dialog：交互对话框请求（dialogKind ∈ select/confirm/input/editor 四变体 + 富交互标志）。
  // pi1-disposition-chat-flow D6：pi 词汇止点于 event-adapter——帧判别字段 dialogKind 是 taiji
  // 自有词表（值域与 pi method 同形、权威在 taiji 侧，复用 ExtensionInteractMethod 类型承载），
  // 富交互路由（form/planReview/scheduleCreate 标志）与 title 均随帧透传，title 仅纯展示。
  // dialogKind='select' + 富交互标志时的扩展字段：
  // ask-user（askUser/askUserQuestions/allowCancel）；askUserQuestions 用 unknown[] 保持 shared 包
  // 依赖最小化（与 extension:widgetGui 的 gui:unknown 先例一致），前端用类型检查收窄为 AskUserQuestion[]。
  // schedule-create（scheduleCreate/scheduleDraft，runtime event-adapter 第 4 marker 分支翻译
  // SCHEDULE_CREATE_MARKER select，U5）；scheduleDraft 用 unknown 保持 shared 依赖最小化，
  // 前端用 extension-protocol 的 isScheduleDraft 检查收窄。
  'extension.dialog': {
    sessionId: string
    requestId: string
    dialogKind: ExtensionInteractMethod
    title?: string
    message?: string
    options?: string[]
    default?: string
    level?: 'info' | 'warn' | 'error'
    prefill?: string
    // ask-user 富交互扩展（仅 dialogKind='select' + askUser=true 时存在）
    askUser?: boolean
    askUserQuestions?: unknown[]
    allowCancel?: boolean
    // schedule 创建确认富交互扩展（仅 dialogKind='select' + scheduleCreate=true 时存在）
    scheduleCreate?: boolean
    scheduleDraft?: unknown  // ScheduleDraft（@zhushanwen/extension-protocol），前端检查收窄
    // planReview 审批扩展（仅 dialogKind='select' + planReview=true 时存在；plan 模式重设计 D5：
    // PLAN_REVIEW_MARKER select 通道，前端 C4 分流给 PlanReviewBar 不落 CompanionBand）。
    // 审批条文档清单由 usePlanState 派生视图链（session.planState）承载，本帧不携带 docs。
    planReview?: boolean
    // permission 审批等待扩展（仅 dialogKind='select' 且 title 首行 = [pi-permission] Approval
    // required 时存在；chat-flow-consistency U9/S4——runtime event-adapter 的
    // isPermissionApprovalSelect 落键）。前端 extension-ui store 以本键计入侧栏 waiting 态
    // （工具审批挂起可见，补齐未水合会话的等待可见性缺口）。
    permission?: true
    // 统一提问表单扩展（仅 dialogKind='select' + form=true 时存在；ui-presentation-protocol D1：
    // UI_FORM_MARKER select 通道，前端 C4 分流给 FormOverlay 渲染类型化问题集）。
    // formQuestions 用 unknown[] 保持 shared 依赖最小化（与 askUserQuestions 同款先例），
    // 前端消费时用 extension-protocol 的 isFormQuestion 检查收窄为 FormQuestion[]。
    form?: true
    formQuestions?: unknown[]
  }
  // session 通道推送（runtime session-service / index.ts 生产，W04 收紧）
  // compacting：compaction_start → interpreter 广播（唯一发送点 event-interpreter.handleCompactionStart），
  // status/reason 以 runtime 实发为准（R1 type-safety S4 补登记）：reason 透传 pi compaction_start 的
  // PiCompactionReason，驱动前端 compacting 浮层文案区分手动/自动。
  'session.compacting': { sessionId: string; status: 'compacting'; reason: 'manual' | 'threshold' | 'overflow' }
  'session.compacted': { sessionId: string; status: 'compacted'; error?: string }
  // session.compactBackground：手动压缩触发受理 ack（触发即回执——压缩本体后台执行，
  // 完成事实经 smart-context 落盘信号链 + 完成通知到达，不经本帧）。同名 reply（payload
  // 消费型同名模式）；启动失败走 error envelope code 'compact_start_failed'。
  'session.compactBackground': { sessionId: string }
  // session.occupancy（session-occupancy-send-closure D3/P3；chat-flow-consistency D1 扩
  // handingOff 第四维）：占用结构快照，state topic（message-bus 分配 seq + 写 last-value 快照、
  // 不入 ring——重连/切回 session 经 stateSnapshot 回放自动恢复）。turn 四相位值域 SSOT =
  // SessionTurnPhase（./session-occupancy）：dispatching = prompt 已发、message_start 未到；
  // generating = turn-start..turn-end；settling = turn-end..agent-settled（pi post-run 收尾期）。
  // 维度独立（compacting/bash 与 turn 各阶段可并存：settling+compacting 是 overflow 收尾常态，
  // threshold 模式 turn 内自动压缩则 generating+compacting）。session.compacting/compacted 事件
  // 保留（浮层 reason 文案源），isCompacting 改由本消息派生。
  // handingOff（chat-flow-consistency §6「交接在途状态归属」裁决）：handoff（会话交接）编排
  // 在途两态布尔，与 compacting/bash 同型正交——handingOff 与 turn=generating 可并存（交接
  // turn 在跑，两维互不替代）。置位/复位 = U1 落地的 handingOff-start/end 转移行 +
  // handoff-service 编排接线（本帧契约根先行，帧值由 runtime 展开构造点随 U1 补齐）。
  // 可选性 = 跨波落地的过渡形态：U1 落地前 runtime 不发本字段，消费方按未置位（false）处理。
  // U1 已落地（runtime 广播恒带四维：event-interpreter 广播点与 announceSessionOccupancy 均展开
  // handingOff，runtime SessionOccupancy 必填）——收紧为必填 + IDLE_SESSION_PHASE 补 handingOff:false
  // 待下次协议触碰顺带（收紧前消费方按 undefined ≡ false 处理仍正确）。
  'session.occupancy': { sessionId: string; turn: SessionTurnPhase; compacting: boolean; bash: boolean; handingOff?: boolean }
  // session.delivery（投递所有权内核 D5/D9②）：条目状态全量快照（展示派生视图），state topic
  // last-value 语义（message-bus 不入 ring，重连/切回经 stateSnapshot 回放自动恢复）。
  // 数据源 = 内核 entries() 派生视图：活跃条目（queued/in-flight/failed）全量 + delivered
  // 仅最近 deliveredWindow 条完整条目；cancelled 不进入本帧（D5③）——稳态帧体积有界。
  // QueueBubble 的单一数据源（D7）。
  'session.delivery': { sessionId: string; entries: DeliveryFrameEntry[] }
  // [消息域重构退役] session.deliveryHandled 载荷已删除（事件整体退役）：命令短路终局 =
  // prompt 响应（pi 回合事件正常入流），前端不再登记/收尾命令条目。
  // session.revokeMessage（消息撤回设计 D2/D8）：revokeMessage RPC 的 reply（与 request 同名，
  // payload 消费型）。形状见 SessionRevokeMessageReply——成功 = revoked:true + 消息原文
  //（草稿回填，D7）；错误 = revoked:false + error 六码闭集（D8 错误规格表 SSOT）。
  'session.revokeMessage': SessionRevokeMessageReply
  // session.editAndResend（edit-resend 设计）：editAndResend RPC 的 reply（与 request 同名，
  // payload 消费型）。形状见 SessionEditAndResendReply——成功 = edited:true + submit（与
  // delivery.submit reply 同构的受理回执，内核出站在 hold 释放边沿发生）；错误 =
  // edited:false + error 六码闭集（复用 RevokeMessageErrorCode，全部发生在投递之前）。
  'session.editAndResend': SessionEditAndResendReply
  // ── delivery 域四 RPC reply（投递所有权内核 D5，u-contracts；与 ClientMessageMap request 同名配对）──
  'delivery.submit': DeliverySubmitReply
  'delivery.cancel': DeliveryCancelReply
  'delivery.drain': DeliveryDrainReply
  'delivery.resync': DeliveryResyncReply
  // delivery.peek / delivery.edit（chat-flow-consistency D6 队列区原位编辑）：reply 同名配对。
  'delivery.peek': DeliveryPeekReply
  'delivery.edit': DeliveryEditReply
  // session.subscribe（wave:runtime-wiring）：session.subscribe RPC 的 reply payload（IF6 契约）。
  // snapshot：订阅时刻 bus ring 内当前事件序列（元素为带 seq 的 ServerMessage），renderer 据此 reconcile。
  // stateSnapshot：全部 state topic 的 last-value 数组拷贝——快照来源清单不在此枚举，以
  //   packages/runtime/src/services/message-bus/message-bus.ts 的 STATE_TYPE_KEY_MAP（静态
  //   typeKey）与 STATE_TYPE_KEY_PAYLOAD_DERIVED（载荷派生 typeKey）为权威；新增 state topic
  //   登记进表即自动进快照，无需同步本注释。
  //   让 renderer subscribe 后一次性把 commands/context/subagents 的
  //   当前状态灌入对应 store（dispatch 到 events 通道 → routeInbound 兜底分支 applyRecords），
  //   替代 selectSession/submitFirstMessage 内的主动拉取 RPC 兜底。stateSnapshot 与 snapshot 独立：
  //   snapshot 受 subscribe RPC 的 fromSeq 增量过滤影响，stateSnapshot 是 last-value 语义不受影响。
  // lastSeq：当前 per-session seq 计数器值，renderer 记为 lastSeenSeq 做 gap 检测基线。
  // gap：fromSeq 早于 ring 最旧 seq（旧消息已被 FIFO 淘汰）时 true，renderer 需全量重新拉取而非增量 backfill。
  // ── 文件即日志（docs/chat-log-filelog/api.md「命令」节）──
  // entries：序号 > fromOrdinal 的活跃路径 entry（直接读文件，不经 ring）；
  // snapshot 保留 ring 内非对话生命周期帧。
  // watermark/inflight：订阅时点的文件尾序号 / 在飞块（消费方据此建立折叠基线）。
  // notices / fileChanges：提示记录与变更集记录段，与 session.history reply 同字段同语义。
  'session.subscribe': {
    snapshot: ServerMessage[]
    stateSnapshot: ServerMessage[]
    lastSeq: number
    gap?: boolean
    entries?: ConfirmedEntry[]
    watermark?: number
    pathVersion?: PathVersion
    leafEntryId?: string | null
    windowStartOrdinal?: number
    // 整张快照段（与 session.history reply 同构）：消费方在 ordinal 订阅路径以
    // session.snapshot 整体替换——gap / runtime 重启 / 路径变更的校正单点。
    messages?: Message[]
    truncated?: boolean
    loadedTurns?: number
    totalTurnsEstimate?: number
    // [chat-flow-v2 M3] 与 session.history reply 同字段同语义（模型切换行基线）。
    lastModel?: { provider: string; modelId: string }
    inflight?: InflightSnapshot
    pending?: Message[]
    notices?: NoticeRecord[]
    noticeDiagnostics?: ChatLogNoticeDiagnostics
    fileChanges?: FileChangeRecord[]
  }
  // session.commands：pi 扩展命令列表（fetchAndBroadcastCommands 广播）
  // sourceInfo 透传自 pi get_commands 的 RpcSlashCommand（SKILL.md / extension 文件路径等），可选（旧消费方向后兼容）
  'session.commands': { sessionId: string; commands: Array<{ name: string; description?: string; source: string; sourceInfo?: CommandSourceInfo }> }
  // session.modelTiers（model-tiers）：会话生效档位表读回（三态 view，reply/broadcast 同形；
  // runtime 广播走 IMessageBus.publish，seq 由 bus 分配）。单行形状 view 字段首置——
  // mutation effectiveFields 抽取正则以 「{ 或行首」锚定字段名（ADR-0065 机器检查形态约束）。
  'session.modelTiers': { view: ModelTiersView; sessionId: string }
  // session.getMessageCount reply（悬停详情卡消息计数，通道 2）：count = 用户+助手消息条数
  //（runtime 流式计数 session JSONL，口径与 core 对话流 reducer 一致——toolResult/system/
  // custom 消息与 compaction/usage 等非对话 entry 不计入）；文件缺失（pi 延迟写入窗口）= 0。
  'session.getMessageCount': { sessionId: string; count: number }
  // session.getState reply（权威拉取与冷读，W2，设计 §3.2）：modelId / thinkingLevel 两维。
  // 冷会话 usage / commands 恒为显式未知（不伪造、不用列表种子兜底，§3.2 过渡形态声明）。
  // modelId = 'provider/modelId' 复合串（与 session.state_changed / session.thinkingLevelSet 的同一字段同口径）。
  // thinkingLevel 用 string 而非 ThinkingLevel 联合：冷读值来自会话 JSONL 的
  // thinking_level_change entry（pi 写入的自由串），与 session.state_changed /
  // session.thinkingLevelSet 的同一字段同口径（那两处亦为 string）——收窄联合会让冷读
  // 的合法 pi 值在类型层变成非法，逼出无谓的丢弃分支。字段缺省 = 该维尚未就绪
  // （显式未知，禁编码为 0/空串）。
  // 无 updatedAt（§3.4.1：代码无「快照应用时刻」事实源，加即假语义）。
  'session.getState': { sessionId: string; modelId?: string; thinkingLevel?: string }
  // session.list reply（W4b 通用查询，设计 §3.3.1）：与 config.sessions 同形
  // （{ groups: SessionGroup[] }），目的是与广播侧保持同一 owner 派生口径。当前消费方
  // 为搜索（显式 {surface:'sidebar'}）、抽屉（{surface:'btw', mainSessionId}）与抑制类
  // 成员判别（renderer btw-line-membership 拉取缓存），均扁平化消费、不经
  // applySnapshot；侧栏仍走 config.sessions（§10.2 不切）。btw 线条目与主会话条目同形
  // （id = 线 pi 真实会话 id，W4a 键统一后唯一键；surface='btw'；label = btw-<序号>
  // 可区分形态，§3.4.3）。
  // 无 archiveCount（角标 = 广播侧 config.sessions 的归档视图语义，查询侧不承载）。
  'session.list': { groups: SessionGroup[] }
  // session.importCandidates / session.import reply（docs/design/import-session.md（已删除，git 可追溯）§3.3 D5）：
  // 与 ClientMessageMap 同名 request 一一对应；失败走 error envelope（code 见 ImportErrorCode）。
  'session.importCandidates': ImportCandidatesReply
  'session.import': ImportReply
  // session 归档域三 RPC reply（与 request 同名，payload 消费型）：unarchive 返回恢复后的
  // SessionSummary（前端原项目组顶部高亮置顶）；purgeArchive 在 keep-all 保守分支触发时
  // 携带 keptSubagentsDir（失败显式上报，D5 步骤 7）。领域错误走统一 error envelope
  //（code 见 ./archive ARCHIVE_ERROR_CODES 六值词表）。
  'session.archive': SessionArchiveReply
  'session.unarchive': SessionUnarchiveReply
  'session.purgeArchive': SessionPurgeArchiveReply
  // session.purgeArchiveBatch：批量彻底删除 reply——per-entry 结果逐条承载（失败不中断整批），
  // archiveCount 为整批收尾后的单次扫描计数（替代逐条 removed 帧的逐次重扫角标口径）。
  'session.purgeArchiveBatch': SessionPurgeArchiveBatchReply
  'config.archives': ConfigArchivesReply
  // session.subagents：当前 session 派生的 subagent 列表。
  // [W1 读路径换源] 数据源 = runtime 每会话内存派生视图（pi entry 游标 + 子代理事件文件运行日志 tail
  //   双增量源喂入，主 session JSONL 不再全文重读——v2 注册/终态条目稀疏化后 entry 通道只承载
  //   锚点与终态，运行态细粒度来自运行日志）。信号形态与字段不动（W3 领地）。
  // oversize（RT-4#8）：W1 起仅旧格式惰性兼容读路径可产生（v1 全量快照 entry 时代的 32MB 预检
  //   降级保留在兼容层；v2 条目时代主 session 不再被运行态撑大，该形态对新会话结构性消失）。
  //   true 让「列表不可用」与「无 subagent」显式分形，面板据此显示降级提示；缺省 false
  //   （mock / 旧 runtime / 广播帧不带，消费方按 false 处理）。协议先例 = traceEntries 的
  //   source='oversize'。
  // found（待裁决项 4）：RPC reply 专用会话存在性标志——false = 主会话文件不在册（pi 首条
  //   消息前延迟落盘窗口 / 扫描竞态），「读不到会话」与「会话存在但列表为空」显式分形，
  //   消费方（store）拿 false 保留既有分区不覆盖、true 的空列表是真实空（直接覆盖）；缺省
  //   true（广播帧不带 = 权威数据帧 / mock / 旧 runtime）。
  // batchInProgress（U1-lite D10）：additive「批进行中」标志——true = 本载荷可能是部分数据
  //   （查询落在投影批加载 / entry 拉取轮在途的 await 间隙）。呈现半边（骨架屏消费——对
  //   无旧数据的会话显示骨架屏、不把部分数据当全量照显）归后续波次（u-m2/SC9）接线，
  //   本字段当前仅机制半边；缺省 false（mock / 旧 runtime 不带，消费方按 false 处理）。
  //   广播帧（批末快照）与 RPC reply 均携带。
  'session.subagents': { sessionId: string; subagents: Subagent[]; oversize?: boolean; found?: boolean; batchInProgress?: boolean }
  // session.planState：plan 模式状态派生视图（runtime 读 session JSONL 最后一条 plan-state entry
  // 派生，冷热两路径共用同一份派生代码）。live 路径 = 派生视图链 stateSnapshot('plan') 广播；
  // 冷读路径 = session.getPlanState RPC reply 复用本 payload。docs 缺省 = 旧 schema entry（D4 降级）。
  'session.planState': { sessionId: string; planState: PlanStateView }
  // session.subagentHistory：subagent 对话流消息（runtime 直读 subagent JSONL，复用 convertPiHistory）。
  // truncated：u4b（D5①）巨型 subagent JSONL（高发源）超预检阈值后逆序窗口降级标志
  //（optional——mock / 旧 runtime 不带此键，消费方按 false 处理）。
  'session.subagentHistory': { sessionId: string; subagentId: string; messages: import('./message').Message[]; truncated?: boolean }
  // [U7] getSubagentEngineConfig 的 reply（engines = extension engines.json 动态清单；基础形状 =
  // @zhushanwen/extension-protocol SubagentEngineConfigView）。engine-provider-unification D5 扩展：
  // engineModels（per-engine 可选模型清单，值形状 = SubagentEngineModelInfo[]）与 engineDefaults
  //（per-engine 默认模型偏好，值 = 模型全 ref）。两键 optional——旧 runtime / mock / 广播帧不带时
  // 消费方按空表与「无偏好」处理（oversize?/found? 同款缺省惯例）；契约 SSOT 仍在 extension-protocol
  // view，runtime 侧跟随扩展属下游单元连带。
  'session.subagentEngineConfig': {
    engines: string[]
    defaultEngine: string
    engineModels?: Record<string, SubagentEngineModelInfo[]>
    engineDefaults?: Record<string, string>
  }
  // [U7] setSubagentDefaultEngine 的 reply（写 config.json 后确认；新 session 生效）。
  // [C-pi-14/ADR-0065] mutation reply（分支二原样存储）：engineId 回显必需。
  'session.subagentDefaultEngineSet': SubagentDefaultEngineMutationReply
  // engine-provider-unification D5：setSubagentEngineDefaultModel 的 reply（写 config.json
  // engineDefaults 键后确认回显）。
  'session.subagentEngineDefaultModelSet': SubagentEngineDefaultModelMutationReply
  // session.subagentEntriesAppended（E 方案，subagent-realtime-channel §4.3/§6）：runtime
  // SubagentTee 翻译层产出的 subagent entry 增量帧——子进程 stdout 事件经 event-adapter 独立实例
  // 翻译 + entry 化（与主对话流 message.message_end / tool_call_* 帧的 entry 形态同构，
  // 但路由到虚拟分区）。sessionId 是主 session id（bus 路由键 + 帧归属），subagentId 是
  // 子代理 id（虚拟分区第三段，subagentVirtualId(sessionId, subagentId)）。entries 元素：
  // message/自定义 entry（PiEntry，前端喂 applyEntry）与 toolCall overlay 形态
  // （PiToolCallEntryForm，前端挂 running toolCall，同 message.tool_call_start 载体）。
  // 帧间可能交错 stream_delta（中间态），reducer 按 entry 幂等去重（entry 帧是终态权威）。
  // [quota-call-refresh §G2] `model`（additive 可选）：孙进程自报的生效模型 canonical
  // 词形 "provider/id"，由引擎侧每子代理 stamp 经 raw-mirror 帧 `m` → runtime mirror →
  // tee 透传。缺席 = 旧形态帧（stamp 未播种 / 非 pi 引擎），消费方按「无自归因数据」跳过
  // 计数（少计方向安全，10 分钟定时兜底）。归属语义 = 孙进程自身生效模型而非主 agent 当前
  // 模型（裁决③：用户切主 agent 模型后孙进程在跑模型不变）。
  'session.subagentEntriesAppended': {
    sessionId: string
    subagentId: string
    entries: Array<import('./pi-entry').PiEntry | import('./pi-entry').PiToolCallEntryForm>
    model?: string
  }
  // session.subagentStreamDegraded（DC-8，subagent-control-delivery-residue）：raw mirror
  // seq 空洞 → runtime 停止 live 发布时的一次性广播信号（非 last-value 快照，幂等消费）。
  // sessionId 是主 session id（bus 路由键 + 帧归属），subagentId 即 subagent 实例键（tee 帧口径）。
  // 消费端（useSubagentTabData 恒订阅 handler）应用到与 session.getSubagentStreamState 拉取
  // 响应同一 per-(virtualId, subagentId) 降级位——拉取响应的 degraded 字段仍是该位权威来源
  //（推送只是「drawer 已打开且无后续 chunk」场景的即时性补强，缺席丢失由接入拉取兜底）。
  'session.subagentStreamDegraded': { sessionId: string; subagentId: string }
  // session.workflows：当前 session 派生的 workflow 列表。
  // [W1 读路径换源] 数据源 = runtime 每会话内存派生视图（pi entry 游标 + run log（workflow/runs/
  //   目录）tail 双增量源喂入）——主 session JSONL 全文重读退役；条目源自 workflow-子代理 v2
  //   注册/终态两条小条目（W17 前旧指针 / W17~W1 v1 快照为兼容读层）。信号形态不动（W3 领地）。
  // oversize（RT-4#8）：与 session.subagents 同款降级标志——W1 起仅旧格式惰性兼容读路径可产生
  //   （32MB 预检保留在兼容层），恒空数组语义不变。
  // found（待裁决项 4）：与 session.subagents 同款会话存在性标志（RPC reply 专用，缺省 true）。
  // batchInProgress（U1-lite D10）：与 session.subagents 同款 additive 批进行中标志（缺省 false）。
  'session.workflows': { sessionId: string; workflows: WorkflowRunRecord[]; oversize?: boolean; found?: boolean; batchInProgress?: boolean }
  // session.workflowUpdate：workflow 状态变化增量信号（三字段信号形态，发起/结束时刻）。
  // 前端收到后调 loadWorkflows RPC 拉取完整列表。与 session.workflows（RPC reply 全量列表）区分。
  // [W1 驱动源换派生视图] 信号形态、三字段载荷与消费时序不动（W3 领地纪律——换驱动源不换协议）；
  //   产出侧从「entry 失效重新拉取比对」改为「内存派生视图变更」（entry 游标 + 运行日志 tail 双源喂入的
  //   派生视图单点合并，运行日志事件胜出仲裁）——renderer 零适配。
  'session.workflowUpdate': { sessionId: string; update: { runId: string; status: string; reason?: string } }
  // ── session-trace（design D4 数据通路 A1，trace-runtime 单元）──
  // session.traceEntries：session.getTraceEntries 的 reply。source 区分数据通路：
  //   rpc = 活跃 session（pi get_entries 权威解析 + 文件首行补 header）；
  //   file = 非活跃/降级（JSONL 直读 + sidecar 合并）；
  //   empty = session 未落盘（pi 延迟写入窗口，规则 6——空态标记，前端显示「尚未落盘」）；
  //   oversize = 文件超 runtime 读取预检阈值（D5④，u4c）——entries 恒空、
  //     oversizeMessage 提供降级文案（体积 + 源文件绝对路径），不与 empty 混淆。
  // header 是 JSONL 首行 type=session 的完整 entry（字段镜像 core TraceSessionHeader——
  // shared 不依赖 core，结构兼容即协议兼容；parentSession 两形态（源文件路径/源 sessionId
  // fallback）原样透传，溯源解析归消费端）。entries 是 pi entry JSON 逐条（消费端按 core
  // TraceSessionEntry 收窄）；malformed 两路径均产出（文件解析提取坏行行号与原文——RPC 路径
  // pi get_entries 静默跳坏行，由 runtime 补文件解析占位，G1 损坏行不静默丢失）。
  'session.traceEntries': {
    sessionId: string
    source: 'rpc' | 'file' | 'empty' | 'oversize'
    /** session JSONL 绝对路径（reveal 按钮数据源——MALFORMED 行「打开所在目录」经 Electron
     *  shell.showItemInFolder 定位；empty 未落盘/路径未知时缺省）。 */
    filePath?: string | null
    header?: SessionTraceHeaderPayload
    entries: unknown[]
    malformed: SessionTraceMalformedLine[]
    sessionEnd?: SessionTraceSessionEndPayload
    /** 当前叶子 entry id（RPC 路径；增量推送 since 基准）。文件路径无 leaf 概念，缺省。 */
    leafId?: string | null
    /** D5④ oversize 降级文案（source='oversize' 时提供：「Trace 过大无法渲染（XX MB），源文件：<绝对路径>」）。 */
    oversizeMessage?: string
  }
  // session.traceEntryAppended：增量推送（event-interpreter 触发事件 → get_entries(since=lastLeafId)
  // 拉取后的 delta entries；lifecycle RPC 成功后 runtime 主动补充拉取同走此通道）。entries 为空时
  // 不推送（触发事件到达但无新 entry）。消费端按 entry.id 去重追加。
  'session.traceEntryAppended': {
    sessionId: string
    entries: unknown[]
    leafId: string | null
  }
  // session.currentSystemPrompt：session.fetchCurrentSystemPrompt 的 reply。当前时刻
  // 的 system prompt 全文（常驻扩展现取，非留痕历史——留痕归 taiji:system-prompt entry）。
  // fetchedAt 是扩展取值时刻（ISO），charCount 与 fullText 一致。
  'session.currentSystemPrompt': {
    sessionId: string
    fullText: string
    charCount: number
    fetchedAt: string
  }
  // session.workflowActionDone：workflow 操作完成确认（session.workflowAction RPC reply）。
  // action 词表随 request 扩展（WorkflowActionVerb，B5/G5-3）——回显动作，消费方按词分流。
  'session.workflowActionDone': { sessionId: string; action: WorkflowActionVerb; runId: string }
  // session.workflowRunEvents：session.getWorkflowRunEvents 的 reply（workflow-visualization
  // 设计 §3.1-4 D4 事件流拉模式）。成功/结构化错误两形态见 WorkflowRunEventsReply——
  // 大字段截断与 truncatedFields 标注的行形态 = WorkflowRunEventEntry（shared/workflow.ts）；
  // 截断载荷仅供展示（D12 防误用边界：恢复/重放/对账读侧不经本通道）。
  'session.workflowRunEvents': WorkflowRunEventsReply
  // session.workflowDag：session.getWorkflowDag 的 reply（workflow-visualization 设计
  // §3.1-5 DAG 透出通道）。成功/结构化错误两形态见 WorkflowDagReply——错误码四枚举
  // 闭集 = WorkflowDagErrorCode（parse_failed 可重试——runtime 仅缓存成功结果）。
  'session.workflowDag': WorkflowDagReply
  // workflow 域重做（next）两条拉取 RPC 的同名 reply（B5/G5-3）。list 恒成功（空会话 =
  // 空列表，结构对称旧域 session.workflows 的全量快照语义）；events 双臂：成功臂原样回
  // run log 事件流（无截断——D10/I9），错误臂闭集错误码（invalid_params / not_found /
  // corrupt_run_log，词表单源 WorkflowOpErrorCode），与统一 error envelope 分离
  //（结构化领域回执先例 = WorkflowRunEventsReply）。
  'session.workflowNextList': WorkflowNextListReply
  'session.workflowNextEvents': WorkflowNextEventsReply
  // workflowNext:event：next 域 run 事件增量推送帧（session 级 push 型，bus.publish 定向
  // 通道；TOPIC_TABLE 登记 stream）。seq = 事件信封 seq（per-run 从 1 严格 +1）——消费端
  // 按 (sessionId, runId) 持水位、seq 单调幂等去重；缺口（seq > 已知+1）→ 拉
  // session.workflowNextEvents 全量重放补齐。event 为 7 类事件 wire 形状（shared
  // workflow-next WorkflowEvent，无格式版本 v）。
  'workflowNext:event': { sessionId: string; runId: string; seq: number; event: WorkflowEvent }
  // session.subagentActionDone：subagent 操作完成确认（session.subagentAction RPC reply）。
  // 字段按 action 回显目标标识：cancel/message 回 subagentId，start 回 slug（text/task 不回显——
  // ack 型 payload，回显长文本无消费方）。
  'session.subagentActionDone': { sessionId: string; action: 'cancel' | 'message' | 'start'; subagentId?: string; slug?: string }
  // subagent.stream_delta：running subagent 的逐字 streaming（路径 A-1）。
  // pi 扩展层合并 text_delta 后经 ctx.ui.setWidget("subagent-stream-<subagentId>", lines) 转发，
  // runtime EventAdapter 捕获后转为此 WS 帧。lines 是累积全文（split('\n')），undefined = 终态清除。
  // B2 起 R 路径（chunk 化，§4.2）不再经此通道发内容，仅收尾清除帧经此发送；清除帧 additive
  // 携带 msgSeq（= 被清除消息的序号，供消费端封口水位，§4.1），内容帧不再出现。
  'subagent.stream_delta': { sessionId: string; subagentId: string; lines: string[] | undefined; msgSeq?: number }
  // subagent.stream_chunk（B2 subagent-stream-chunk §4.1）：running subagent 的增量内容推送，
  // 唯一的内容推送通道。transient 主题（与 subagent.stream_delta 同族：不分配 seq、不入 ring、
  // 不写快照，直传订阅者，断连即丢，无回放；topic 登记在 runtime message-bus TOPIC_TABLE）。
  // delta 是真增量片段（非累积全文），消费端按 (subagentId, msgSeq, deltaSeq) 双序号拼合：
  // - msgSeq = 每个子代理独立的 assistant 消息序号（表达消息边界，现协议靠全量覆盖隐式表达）；
  //   产生端从 1 开始（首条 assistant 消息 = 1，message_start 递进），消费端状态机初始 0；
  // - deltaSeq = per-message 从 0 递增。
  // 失步（deltaSeq 跳号）与接入（晚订阅/刷新）恢复走 session.getSubagentStreamState 拉取；
  // 定稿仍由 subagent.stream_delta 的清除消息（lines: undefined）+ entry 权威链收敛。
  'subagent.stream_chunk': { sessionId: string; subagentId: string; msgSeq: number; deltaSeq: number; delta: string }
  // session.getSubagentStreamState：session.getSubagentStreamState RPC 的 reply（与 request
  // 同名——session.subscribe 模式）。运行中 subagent 流状态的只读快照（SubagentTee 既有内存
  // 状态的派生视图，不新增保留状态）：
  // - found=false = 该子代理当前无进行中流（未开始或已定稿）；此时 msgSeq/lastDeltaSeq
  //   无流式语义（值 0），lines 为空数组——常态可达（drawer 关闭窗口内流已定稿）；
  // - found=true 时 lines = 当前消息累积全文（textAccumulated 的 split('\n') 形态，与旧
  //   stream_delta payload 的 lines 同形，消费端复用现有全量替换入口）；msgSeq = 该全文
  //   所属的消息序号；lastDeltaSeq = 这份全文包含到第几条 delta（水位：记录已处理到哪的
  //   位置标记，消费端用作去重判据）；
  // - degraded（M3 relay-spawn-transport D6，additive）：raw mirror seq 空洞/镜像丢弃 →
  //   true（live 发布已停止），消费端显式提示 reload 查看完整历史；非降级形态不带本字段。
  // 失败走统一 error envelope（本 RPC 是同步内存读，设计内「无进行中流」= found:false
  // 合法回执，不是错误；无独立错误码词表）。
  'session.getSubagentStreamState': { found: boolean; msgSeq: number; lastDeltaSeq: number; lines: string[]; degraded?: boolean }
  // subagent.directive：用户定向消息的 live 广播（@ subagent chip 发送 → extension 留痕
  // custom_message entry → pi message_end{role:'custom'} → 本广播，设计 §3.3.3a live 链路）。
  // 带 sessionId（架构约定 #7 session 隔离）；renderer（U2b）聊天流据此插定向气泡
  // （「→ @slug：text」特殊样式，非 user/assistant 气泡）。reload 链路（mapSessionEntries
  // 对该 customType 覆写 display:true）产出同字段的 custom system message，字段解析 SSOT =
  // shared.parseSubagentDirective（live ≡ reload，关键规则 9）。
  'subagent.directive': { sessionId: string; subagentId: string; slug: string; direction: 'user'; text: string }
  // subagent.modelSet：subagent.setModel 的 reply（subagent-model-switch §7.1）——
  // chat 域应答两型（kind 判别）∪ run 级聚合三组件；形状见 SubagentSetModelReply 族。
  'subagent.modelSet': SubagentSetModelReply
  // app.info：runtime 启动时推送应用 + pi 版本号（全局通道，无 sessionId）。
  'app.info': { appVersion: string; piVersion: string }
  // context.update：上下文用量（index.ts onContextUpdate 推；cacheHit/modelId 无来源，D9 保留 UI 占位）。
  // usage 三字段 optional：字段缺失 = 无值（pi tokens=null，compact 后无新 turn / 新 session 未跑 turn；
  // pi 源码锚点见 context-consistency-design「系统是什么」§1：extensions/types.ts:289 + rpc-mode.ts:591）。
  // [HISTORICAL] D1 协议收敛（context-consistency Phase 1）：无值以「字段缺失」表达，禁止 ?? 0 编码
  // （0 物理上不可能是真值——任何模型 contextWindow > 0）；仅含 sessionId 的帧 = 无值占位帧。
  'context.update': { sessionId: string; usagePercent?: number; inputTokens?: number; contextLimit?: number }
  // session.stats_update：Composer 生成指标（token 速度 + 缓存命中率；current 为会话私有样本
  // ——本会话最近一次请求，同模型多 session 各自独立；day/d7/d30 为该模型跨会话全局聚合，
  // 同模型多 session 聚合值相同是预期行为）。形状 SSOT = GenStatsFrame
  // （gen-stats.ts，设计 §3.4 唯一权威）。无值编码纪律 [HISTORICAL] 与 context.update 同源：
  // null = 无数据，0 = 真实测量值，禁止 ?? 0 编码（0 物理上可能是真值，null/0 必须可区分）。
  'session.stats_update': GenStatsFrame
  // [chat-log filelog] message.compactionSummary / message.modelSwitch 已退役（docs/
  // chat-log-filelog/api.md「协议帧」表「退役（对话投影职责）」行）：压缩与模型切换行统一由
  // pi 落盘的 compaction / model_change entry 经尾读确认喂 applyEntry 承载，与重放同一路径。
  // session.state_changed：session 级状态变更（model.switch 成功后推送，含新 modelId + 当前
  // thinkingLevel）。前端据 modelId/thinkingLevel 同步 Composer 工具条。thinkingLevel optional
  // （未设置时省略）。
  // [HISTORICAL] D1 协议收敛（context-consistency Phase 1）：usage 三字段已从本帧删除——
  // usage 只经 context.update 一条帧贯穿（广播 / stateSnapshot / getContext reply 同形），
  // 消除「同一数据两条帧、快照缺失时 ?? 0 发 0 基线帧」的协议债。ContextCapacityPopover
  // 的用量刷新改订 context.update（Phase 2 useContextUsage composable 全量重构）。
  'session.state_changed': {
    sessionId: string
    modelId: string
    thinkingLevel?: string
  }
  // session.thinkingLevelSet：pi thinking_level_changed → event-adapter 广播 + setThinkingLevel RPC
  // reply（settings-message-handler）双发送点，payload 形状一致（R1 type-safety S4 补登记——
  // 此前 map 未登记条目落Record<string, unknown> 占位，消费侧被迫 as）。补 state_changed 的
  // 时序缺口：switchModel 的 state_changed 在 set_model RPC resolve 后立即广播，而
  // thinking_level_changed 事件可能晚到，本帧独立更新 thinkingLevel。
  // [C-pi-14/ADR-0065] mutation reply（分支一后端可变换）：level = pi 生效档，必需不 optional。
  'session.thinkingLevelSet': ThinkingLevelMutationReply
  // FileChanges 通道（ADR-0024 D5 重构：git 作为唯一真值源）。baseline diff 机制——
  // message_start 采集 git status 快照，write/edit/bash 结束后 diff vs baseline 推 accumulating，
  // agent_end 推 ready。isFullSet 恒 true（每次 diff 都是全量结果，前端全集替换不增量合并）。
  // partially-reviewed/resolved/superseded 审查态由前端驱动，不经 runtime 推送。
  'message.file_changes': {
    sessionId: string
    /** [chat-log filelog / dmg-r1-2] 记录键（= 宿主消息 live key，与 messageId 同值）：
     *  filelog 折叠按该键 upsert 变更集记录；快照子代理段同键（tail-reader 读
     *  key ?? messageId）。缺省 = 旧 runtime 帧形态（消费者回退 messageId）。 */
    key?: string
    messageId: string
    fileChanges: FileChange[]
    changeSetStatus: ChangeSetStatus
    isFullSet: boolean
  }
  // changeSet 失效广播（ADR-0024 D5 重构）：git.commit 成功后工作区 diff 已重置，
  // 旧的 changeSet 卡片成为过期数据。runtime 广播此帧通知前端把该 session 的 changeSet 推 superseded。
  'message.changeSetInvalidated': {
    sessionId: string
    /** 失效原因：'committed'（git commit 后工作区重置） */
    reason: 'committed'
  }
  // git.status:result：git.status 请求的同步 reply（Wave 1a git domain 经 pending.resolve 消费）。
  // git.stage/unstage/commit 的 ack 复用既有 'message.status'（payload {sessionId, status}），非新增。
  'git.status:result': GitStatusResult
  /** file.tree:result：文件树首加载 reply，顶层+一级子 FileNode[] */
  'file.tree:result': { sessionId: string; tree: FileNode[] }
  /** file.tree.expand:result：展开目录 reply，单层子 FileNode[] */
  'file.tree.expand:result': { sessionId: string; children: FileNode[] }
  /** file.search:result：composer $ 文件候选 reply，全量递归 FileNode[]（受 ignore + 深度 8 + DoS 上限 5000）*/
  'file.search:result': { sessionId: string; files: FileNode[] }
  /** file.search.cwd:result：composer $ 文件候选（landing cwd 路）reply，全量递归 FileNode[]（受 ignore + 深度 8 + DoS 上限 5000）。
   *  truncated：DoS 上限 5000 截止触发（还有未收集条目时 true）——前端据此提示「结果已截断」
   *  （adversarial-review-fixes §3.4 D7：截断事实必须来自 runtime）。 */
  'file.search.cwd:result': { files: FileNode[]; truncated: boolean }
  /** git.diff:result：文件 diff reply（patch + binary 标志） */
  'git.diff:result': { sessionId: string; patch: string; binary: boolean }
  /** file.write.*.result：文件操作骨架 reply（D-018 实现延后，AC-14.4 结构化「待实现」） */
  'file.write.create:result': { sessionId: string; path: string; implemented: false }
  'file.write.rename:result': { sessionId: string; newPath: string; implemented: false }
  'file.write.delete:result': { sessionId: string; path: string; implemented: false }
  // wave:runtime-patch ipc-converge-a3 W2：业务持久化写 reply payload（与原 main IPC 返回值零字段变更）
  /** session.writeImage:result：落地结果。persisted=true 落 attachments（已持久化）；false 落 tmpdir（landing 降级，需迁移） */
  'session.writeImage:result': { path: string; fileName: string; displayName: string; id: string; persisted: boolean }
  /** session.migrateImage:result：迁移后新路径（调用方据此更新 segment.path） */
  'session.migrateImage:result': { path: string }
  /** [消息域重构退役] session.writeSegments:result 已随 RPC 整体删除：segments.json sidecar 由 runtime 受理时直写，前端不再消费淘汰回执。 */  /**
   * degraded=true：本次 reply 是降级形态（入参 cwd 无效等校验失败），子代理仍为当前
   * 已记录列表（RPC 契约要求 pending Promise 必然 resolve）。可选字段，正常路径缺省。
   */
  'workspace.recentList': { records: RecentWorkspaceRecord[]; degraded?: boolean }
  /** workspace.defaultSessionDir 的 reply：默认会话目录绝对路径；空串 = runtime ensureDir 失败
   *  （前端隐藏「默认会话」入口，不返回不可用路径防 create 落错目录）。 */
  'workspace.defaultSessionDir:result': { dir: string }
  /** workspace.detected：workspace.detect 的三态 reply。 */
  'workspace.detected': {
    mode: 'bare-workspace' | 'plain-repo' | 'not-repo'
    wsRoot: string
    barePath: string
    repoRoot: string
    defaultBranch: string
    /**
     * 推导默认 base ref（如 'github/main'）：按仓库远端实况动态推导（checkout.defaultRemote →
     * origin → 单一远端 → 清单首个；无远端用本地 main）。repo 两态附带，
     * 解析失败缺省——前端建 worktree 的默认基线直接用它，不自拼 origin/*。
     */
    defaultBaseRef?: string
  }
  /** worktree.created：worktree.create 的成功 reply（新 worktree 的 cwd 与分支名）。
   *  usedBaseRef：实际用作创建基线的 ref（RT-8#8）。请求的 baseBranch 校验失败时
   *  runtime 会 fallback 到本地 main——可选字段存在即「实际 ref ≠ 请求 ref」，前端可提示。 */
  'worktree.created': { cwd: string; branch: string; usedBaseRef?: string }
  // terminal.data：PTY 输出流（高频广播，按 sessionId + terminalId 路由到对应实例的 scrollback buffer）。
  'terminal.data': { sessionId: string; terminalId: string; data: string }
  // terminal.exit：PTY 进程退出（exitCode 来自 node-pty onExit）。实例销毁后从注册表（ptyMap）移除。
  'terminal.exit': { sessionId: string; terminalId: string; exitCode: number }
  // terminal.alive：PTY 就绪信号（spawn 成功后发，renderer flush 写队列——联动 2 异步写时序）。
  'terminal.alive': { sessionId: string; terminalId: string }
  // terminal.writeFailed：PTY 写入失败（进程已退出/管道关闭，RT-8#10）。低频错误信号
  //（每 PTY 生命周期至多一次，防击键流刷屏），renderer 收到后按实例 toast 提示输入可能丢失。
  'terminal.writeFailed': { sessionId: string; terminalId: string; message: string }
  // terminal.ack：terminal.* RPC 的通用 ack reply（前端按 msg.id 匹配请求，故**不加** terminalId 路由字段，
  // 设计 §3.3）。按请求分形态：spawn 回包携分配/复用的 terminalId（renderer 以 ack 为唯一编号来源建档）；
  // list 回包携被查询会话的实例清单；write/resize/kill/attach 回包为空 payload。
  'terminal.ack': { terminalId?: string; instances?: TerminalInstanceSummary[] }
  // config.terminalConfig：reply + broadcast + sendInitialState 三用（复刻 config.systemPrompt 范式）。
  'config.terminalConfig': { config: TerminalConfig; corrupted?: boolean }
  // config.quotaCallRefresh：reply + broadcast + sendInitialState 三用（复刻 config.terminalConfig 范式）。
  // threshold = 每 N 次 provider 调用触发一次额度查询；corrupted 仅在读取时文件损坏/越界为 true
  //（此时 config 为缺省值，renderer monitor 计数热读该阈值）。
  'config.quotaCallRefresh': { config: QuotaCallRefreshConfig; corrupted?: boolean }
  // config.retryConfig：reply + broadcast 多窗口同步（同 terminal 范式）；configured 区分「显式配置」与「未配置（显示默认）」。
  'config.retryConfig': { config: LlmRetryConfig; configured: boolean }
  // config.retryRules：reply + broadcast 同形（retry 范式）；形状 RetryRulesView（§3.3.12）。
  'config.retryRules': RetryRulesView
  // config.modelTiers（model-tiers）：全局默认档位表读回（reply/broadcast 同形；无 sid 全局帧）。
  'config.modelTiers': { view: ModelTiersView }
  // config.networkProxy：reply + broadcast 同形（set 成功后广播多窗口同步，llm-network-proxy 设计 §5 U1）。
  'config.networkProxy': { config: NetworkProxyConfig }
  // config.networkProxyStats：stats 读聚合 reply；truncatedNote = 「累计」档基于截断保尾窗口的标注文案。
  'config.networkProxyStats': { stats: NetworkProxyStats[]; truncatedNote?: string }
  // config.networkProxyTest：测试连接两段探测结果（config.testNetworkProxy 的回执键，不广播）。
  'config.networkProxyTest': NetworkProxyTestResult
  // Coding Plan 额度查询（payload 见 QuotaFetchResultPayload）。
  'quota.fetch:result': QuotaFetchResultPayload
  'quota.getCached:result': QuotaFetchResultPayload
  'quota.configure:result': { ok: boolean; error?: string }
  'quota.refresh:result': QuotaFetchResultPayload
  'usage.getAnalysis:result': import('./usage-ledger').UsageAnalysisResult
  'usage.clearLedger:result': { clearedAt: number }
  /** worktree.branches：worktree.listBranches 的 reply（本地/远程分支列表 + 默认分支名 + 推导默认 base ref）。 */
  'worktree.branches': { local: string[]; remote: string[]; defaultBranch: string; defaultBaseRef?: string }
  /** worktree.list:result：worktree.list 的 reply（worktree 条目列表）。 */
  'worktree.list:result': { items: Array<{ path: string; branch: string; HEAD: boolean; bare: boolean }> }
  /** config.worktreeRootDir：config.getWorktreeRootDir 的 reply。 */
  'config.worktreeRootDir': { dir: string }
  /** config.setupScript：config.getSetupScript 的 reply。 */
  'config.setupScript': { script: string }
  /** config.bareSetupScript：config.getBareSetupScript 的 reply。 */
  'config.bareSetupScript': { script: string }
  /** config.worktreeTimeout：config.getTimeout 的 reply。 */
  'config.worktreeTimeout': { timeout: number }
  /** config.defaultBaseBranch：config.getDefaultBaseBranch 的 reply。 */
  'config.defaultBaseBranch': { baseBranch: string }
  /** config.autoRenameEnabled：config.getAutoRenameEnabled 的 reply。 */
  'config.autoRenameEnabled': { enabled: boolean }
  /** config.renameModel：config.getRenameModel / config.setRenameModel 的 reply（"provider/modelId"，空串 = 未设置）。 */
  'config.renameModel': { model: string }
  /** config.renameMode：config.getRenameMode / config.setRenameMode 的 reply（归一后生效值，默认 first-stop）。 */
  'config.renameMode': { mode: RenameMode }
  /** config.renamePrompt：config.getRenamePrompt / config.setRenamePrompt 的 reply（归一后生效值；instruction 为自定义自由文本，仅 style=custom 时生效）。 */
  'config.renamePrompt': RenamePromptReply
  /** config.renameMaxLength：config.getRenameMaxLength / config.setRenameMaxLength 的 reply（归一后生效值，默认 50）。 */
  'config.renameMaxLength': { maxLength: number }
  /** config.smartContextConfig：config.getSmartContextConfig 的 reply（compactModel 为 "provider/modelId" 复合串，空串 = 未设置；thresholds 为 token 绝对数；ratio 为 0-1 窗口占比）。 */
  'config.smartContextConfig': {
    enabled: boolean
    compactModel: string
    reminderThresholds: number[]
    excludedModels: string[]
    autoCompactThresholdRatio: number
  }
  /** config.smartContextEnabled：config.setSmartContextEnabled 的 reply。 */
  'config.smartContextEnabled': { enabled: boolean }
  /** config.smartContextCompactModel：config.setSmartContextCompactModel 的 reply（"provider/modelId"，空串 = 跟随当前会话模型）。 */
  'config.smartContextCompactModel': { model: string }
  /** config.smartContextThresholds：config.setSmartContextThresholds 的 reply（clamp 后的 token 绝对数，升序 3 档）。 */
  'config.smartContextThresholds': { thresholds: number[] }
  /** config.smartContextExcludedModels：config.setSmartContextExcludedModels 的 reply（过滤去重后）。 */
  'config.smartContextExcludedModels': { models: string[] }
  /** config.smartContextAutoCompactThresholdRatio：config.setSmartContextAutoCompactThresholdRatio 的 reply（钳制后生效值，非有限数归默认 0.9）。 */
  'config.smartContextAutoCompactThresholdRatio': { ratio: number }
  /** config.codemodeEnabled：config.getCodemodeEnabled 的 reply（corruption 非空 = settings.json 损坏错误态，此时 enabled 恒 false）。 */
  'config.codemodeEnabled': CodemodeEnabledResult
  /** config.codemodeSetEnabled：config.setCodemodeEnabled 的 reply（两态信封：写后落盘终态 / 损坏拒入）。 */
  'config.codemodeSetEnabled': CodemodeSetEnabledResult

  // ── preset 域 reply（设计文档 pi-launch-presets.md，runtime PresetMessageHandler reply）──
  // 仅登记 payload 消费型 reply（domain 读 reply 字段）。
  // ack 型（setDefault/delete/recordUsage）刻意不登记——runtime 回 {} 空对象，
  // 留作Record<string, unknown> 占位（与 ServerMessageMapBase 收录原则一致：「未消费/协议待定」走占位）。
  // preset.list：preset.list 的 reply（payload 消费型，domain 读 presets 列表）。
  'preset.list': { presets: PiLaunchPreset[] }
  // preset.getDefault：preset.getDefault 的 reply。presetId 始终是 string——
  // runtime getDefaultPresetId() 在未配置时兜底返回 'builtin:full'（设计文档 §5.3）。
  'preset.getDefault': { presetId: string }
  // preset.create：preset.create 的 reply（回显创建后的预设，含 runtime 规范化结果）。
  // [C-pi-14/ADR-0065] mutation reply（分支二原样存储）：preset 回显必需。
  'preset.create': PresetMutationReply
  // preset.update：preset.update 的 reply（回显更新后的预设）。[C-pi-14/ADR-0065] 同上。
  'preset.update': PresetMutationReply
  // preset.getUsage：preset.getUsage 的 reply（FR-14）。key=presetId, value=PresetUsageEntry。
  'preset.getUsage': { usage: Record<string, PresetUsageEntry> }
  // preset.export：preset.export 的 reply（FR-13）。json 是 `JSON.stringify(PresetExportPayload)`
  //   的结果——只含 presets/defaultPresetId/version 三字段，排除 usage。
  //   见 pi-preset.ts 的 PresetExportPayload 类型。
  'preset.export': { json: string }
  // preset.import：preset.import 的 reply（FR-13）。count = 成功导入的预设数量。
  'preset.import': { count: number }

  // ── RPC reply（W1 方案C 补全：精确 payload，对齐 runtime handler 的 reply 调用字面量）──
  // session.created：session.create / session.fork 的成功 reply。
  // session 是 SessionSummary（session-message-handler.ts:36/56 reply { session }）。
  'session.created': { session: SessionSummary }
  // session.deleted：session.delete reply（session-message-handler.ts:72 reply { sessionId: delSid }）。
  'session.deleted': { sessionId: string }
  // session.deletedByCwd：session.deleteByCwd reply（session-message-handler.ts reply BatchDeleteResult，
  // 含 deleted/failed 聚合列表，前端据此 toast 部分失败）。
  'session.deletedByCwd': BatchDeleteResult
  // project.loaded：project.load reply（project 列表全量，D14 迁 runtime projects.json；
  // connection-datasync-ssot §6.6 起附带 revision 水位——命令首发 revision 的来源）。
  'project.loaded': ProjectLoadReply
  // project 写命令四件套 reply（与 request 同名，connection-datasync-ssot §6.6）：
  // payload = ProjectCommandReply（完整新状态 + revision 新值）。
  'project.createProject': ProjectCommandReply
  'project.renameProject': ProjectCommandReply
  'project.removeProject': ProjectCommandReply
  'project.setActiveProject': ProjectCommandReply
  // project.changed：写命令执行成功后的失效信号广播（connection-datasync-ssot §6.6）。
  // 空负载失效信号（§6.6 字面「失效信号不带数据」）：不带状态数据也不带 revision——
  // 交错判据走命令回执的 revision，消费方收到后触发 project 域重拉。
  'project.changed': Record<string, never>
  // session.renamed：session.rename reply（session-message-handler.ts:162 reply { sessionId, name }）。
  // [C-pi-14/ADR-0065] mutation reply（分支二原样存储）：wire 回显请求名 + broadcastSessionList
  // 全量广播兜底；ReplyPayloadMap 登记为 ack 型（豁免理由见 ADR-0065 豁免清单）。
  'session.renamed': SessionRenameMutationReply
  // session.setProject：session.setProject reply（确认即可；归属更新经 config.sessions 全量广播）。
  // [C-pi-14/ADR-0065] mutation reply（分支二原样存储）：同 session.renamed 模式。
  'session.setProject': SessionSetProjectMutationReply
  // session.forkNotice：session.fork 成功后的广播（FR-12 修订 PR2），通知 srcSession 所在 panel
  // 在对话流插一条 ForkNotice 反馈行。广播时机：fork RPC 成功创建 newSession 之后。
  // branchName/preview optional——纯后台 fork 传 branchName，fork-ask 传 preview（提问预览）。
  'session.forkNotice': {
    srcSessionId: string
    newSessionId: string
    branchName?: string
    preview?: string
  }
  // session.skillNotice：composer 多 skill 注入的发送前处理结果提示广播（composer-multi-skill-injection
  // D6/D8，范式对齐 session.forkNotice 的 session 级 push）。时机：prompt 受理成功之后由发布方
  // 按注入器产出的 notices 逐条发布——消息已真正入队，提示描述的注入形态才成立；prompt 失败
  // 路径不发（message.error 已覆盖）。现役发布点共三处，共享 publishSkillNotices
  // （skill-notice-publisher.ts）：投递内核 deliverOne（session-delivery-registry.ts）与
  // subagentAction 的 message/start 两分支（session-records.ts）。renderer（u5）据此呈现
  // toast + 消息内联提示。
  // clientUuid：由 publishSkillNotices 从发送文本中的 `<!--taiji:msg:<uuid>-->` 标记提取
  // （MSG_ID_TAG_RE 全文正则）；deliverOne 通路的标记文本命中提取，subagentAction 定向文本
  // 无该标记，字段缺省（类型如实标注可选，u5 消费时按可空处理）。
  // skills：受影响 skill 名列表（去重，保持首次出现顺序）；marker_malformed 的残缺片段无法
  // 可靠提取 name 时可为空数组。
  'session.skillNotice': {
    sessionId: string
    clientUuid?: string
    reason: SkillNoticeReason
    skills: string[]
  }
  // session.handoffStarted：handoff 开始时广播到源 session 对话流（B1 修复）。
  // 时机：runHandoff 发送 handoff prompt 给源 session pi 之前。
  // 前端据此在对话流中显示「正在生成 handoff 文档...」提示，让用户知道 handoff 已启动。
  'session.handoffStarted': { sessionId: string }
  // session.handoffComplete：fast-handoff 完成后的广播（FR-fast-handoff，agent-driven 模式）。
  // 时机：源 session 的 pi 跑完 handoff turn（HANDOFF_PROMPT_TEMPLATE）→ runtime 从 agent_end 提取
  // 文档文本 → 新建空白 session → 用 wrapWithXmlTag(doc) + reply 注入新 session 触发新 turn 之后。
  // agent-driven 模式下 doc 由 runtime 直接发给新 session pi（wave1 已实现），不再经广播回传前端——
  // 广播 payload 通知前端刷新列表 + 跳转新 session（selectSession 内部自带 hydrate + 订阅 +
  // 命令/上下文兜底拉取，前端不再手动 ensureStreamSubscription/send）；源 session handingOff
  // 复位不经本帧——裁决表行后由 session.occupancy 帧第四维承担（handoff-service cleanupInflight
  // 统一复位点广播 'handingOff-end'，useHandoffEffect 自述「不再写任何状态」）。
  // sourceLabel：交接来源 session 名称（可选，前端用于构造 handoff badge segment）。
  'session.handoffComplete': { srcSessionId: string; newSessionId: string; sourceLabel?: string }
  // session.handoffAborted：fast-handoff 中断后的广播（agent-driven 模式 wave2）。
  // 时机：用户取消进行中的 handoff（或 abort 兜底）→ runtime 调 handoffService.abortHandoff
  // （内部 client.abort + 清 inflight）→ 广播此帧。当前前端零消费（裁决表行：旧订阅的唯一副作用
  // handingOffSessions Set 复位已随平行存储退役移除）——广播本体保留为语义记录。
  // srcSessionId：被中断的源 session id（与 handoffComplete 的 srcSessionId 同义，统一字段名）。
  'session.handoffAborted': { srcSessionId: string }
  // session.history：session.history 的成功 reply（显式历史拉取 RPC；wave:perf-w20 后 switch
  // reply 已拆分到 session.switched，不再复用本类型）。session optional 保留向后兼容。
  // truncated/loadedTurns/totalTurnsEstimate：历史加载双预算窗口契约（D4）——
  // truncated=true 表示窗口外仍有历史；loadedTurns=本次返回的完整 turn 数；
  // totalTurnsEstimate=session 的 turn 总数估计（读到头为精确值，窗口截断时为下界）。
  // [u6] legacy historyTruncated 字段已退役（偏差表 D7 登记项完成：与 truncated 同值并存的双轨收尾）。
  'session.history': {
    sessionId: string
    session?: SessionSummary
    messages: Message[]
    // [chat-flow-v2 M3] 窗口前最近一条 model_change 的生效模型（模型切换行 reducer 基线；
    // 缺省 = 窗口前无切换记录或窗口不含 model_change——reducer 首条只写基线不出行语义不变）。
    lastModel?: { provider: string; modelId: string }
    truncated: boolean
    loadedTurns: number
    totalTurnsEstimate: number
    // ── 文件即日志（docs/chat-log-filelog/api.md「命令」节）──
    // watermark：文件尾序号；pathVersion 区分 runtime 换代与活跃路径变更。
    watermark?: number
    pathVersion?: PathVersion
    leafEntryId?: string | null
    windowStartOrdinal?: number
    // inflight：W 时刻在飞块全量体 + 运行中工具输出尾窗（runtime 已 ⊕ 进 messages，本字段
    // 供消费方辨识在飞块 / 工具尾窗门控）。
    inflight?: InflightSnapshot
    pending?: Message[]
    // notices：提示记录段（按 afterOrdinal 升序）。notice 不产 entry，快照整体替换会抹掉
    // 投影里的提示行——消费方在替换后按序应用（core applySnapshot 复用 notice-子代理单源
    // 投影）。缺省 / 空数组 = 无提示记录。
    notices?: NoticeRecord[]
    // noticeDiagnostics：notice 段按累计字节预算裁剪的显式诊断（缺省 = 未裁剪）。
    noticeDiagnostics?: ChatLogNoticeDiagnostics
    // fileChanges：变更集记录段（按 afterOrdinal 升序）。变更集卡是该记录的派生态
    // （按 messageId/hostKey 挂载），快照整体替换会抹掉挂载——消费方在替换后按序应用
    // （core applySnapshot 复用 file_changes effect 单点）。缺省 / 空数组 = 无。
    fileChanges?: FileChangeRecord[]
    // prepend：true = messages 是 cursor 之前的一页（前缀段，不进序号空间；watermark/pathVersion 不变）。
    prepend?: boolean
  }
  'session.snapshot': ServerMessageMapBase['session.history']
  // session.logDump（诊断 RPC，docs/chat-log-filelog/api.md「命令」节）：只读导出尾读器
  // 状态（游标字节偏移、确认序列、待确认消息、键别名表），供「确认序列 ≡ 文件行」对照；
  // 正文原样（调用方负责脱敏）。超阈值行遵守 ConfirmedEntry 契约，省略 entry。
  'session.logDump': {
    sessionId: string
    watermark: number
    pathVersion?: PathVersion
    leafEntryId?: string | null
    cursor?: number
    confirms?: ConfirmedEntry[]
    pending?: Message[]
    aliases?: Array<{ entryId: string; key: string }>
    notices?: NoticeRecord[]
    fileChanges?: FileChangeRecord[]
  }
  // body.subscribe reply：按需拉取的块正文（from 恒 0 = 全量体；closed = 块已闭合）。
  'body.subscribe': { sessionId: string; key: string; contentIndex: number; type: 'text' | 'thinking'; from: 0; text: string; closed: boolean }
  // notice.append（docs/chat-log-filelog/api.md「命令」节）：reply 与 request 不同名
  // （request 是「发起记录」、reply 是「记录身份三件套」，供调用方按 key 幂等收敛本地行）。
  'notice.append': { sessionId: string; key: string; afterOrdinal?: number }
  // session.switched：session.switch 的成功 reply（wave:perf-w20 R-11 瘦身——switch reply 不再
  // 无条件全量 getHistory 塞 messages，被驱逐 session 切回走显式 session.history RPC（全量），
  // LRU 内切回本就零请求）。renderer switchSession 返回 void 不读 payload，历史消费路径是
  // selectSession 内显式 chat.getHistory。与 session.history 类型拆分（历史 reply 形状不动）。
  'session.switched': {
    sessionId: string
    session: SessionSummary
  }
  // [u6] session.fullHistory / session.getFullHistory 已退役（D4 中期：
  // 「加载更早」改走 session.history 游标翻页，全量通路删除——游标翻页完全替代）。
  // model.switched：model.switch reply（settings-message-handler.ts:324-339 reply { sessionId, provider, modelId }，U6 后回传 pi 生效值拆解）。
  // [C-pi-14/ADR-0065] mutation reply（分支一后端可变换）：provider/modelId = pi 生效值，必需不 optional。
  'model.switched': ModelSwitchMutationReply
  // message.status：send/abort/steer/follow_up + git stage/unstage/commit/checkout/createBranch 的 ack reply。
  // status 是动作结果字面量（sent/rejected/steered/queued/aborted/staged/unstaged/committed/switched/branch_created），
  // CL10 决策不收窄死字面量，统一 string（ack 型 domain register<void> 不读 status 值）。
  // 见 session-message-handler.ts:175/180/186/198/211 + git-message-handler.ts:65/74/87/96/105。
  // error（message.bash 回执专用）：执行失败原因短文案，随 BashDispatchReceipt 携带（其余 ack 不带）。
  // headHash（git.commit 成功回执专用）：commit 后 HEAD 短 hash 7 位——产生处（runtime git 域）
  // 直传（C-data-03，renderer 不持 .git 内部文件推断链）；读取失败不带，前端 toast 降级无 hash 文案。
  'message.status': { sessionId?: string; status: string; error?: string; headHash?: string }
  // extension.discovered：installDir/installGit 的成功 reply（extension-message-handler.ts:162/176 reply { tempDir, candidates }）。
  // candidates 是发现的扩展候选列表（runtime ExtensionInfo[]，与 extension.ts ExtensionDiscoveredPayload 同构）。
  'extension.discovered': { tempDir: string; candidates: ExtensionInfo[] }
  // extension.installCancelled：cancelInstall reply（extension-message-handler.ts:205 reply {}）。
  'extension.installCancelled': Record<string, never>
  // extension.pendingRequests：getPendingRequests reply（extension-message-handler.ts:249 reply { sessionId, requests }）。
  // requests 元素是 runtime PendingUIRequest（runtime 专有类型，未下沉 shared），
  // 用 unknown[] 保持 shared 依赖最小化（与 extension.ui_request 的 askUserQuestions:unknown[] 先例一致）。
  'extension.pendingRequests': { sessionId: string; requests: unknown[] }
  // file.listDir:result：单层目录列举 reply（remote-host-parity F4）。path = 归一后绝对路径
  // （~ 已展开，浏览器导航续传用）；entries 无任何文件内容字段（只有名字/类型/大小）。
  'file.listDir:result': DirListResult
  // file.readBinary:result：二进制字节读 reply（remote-host-parity F18）。sha256 对原始字节
  // 计算（口径见 file-binary.ts 头注）；base64 受 FILE_READ_BINARY_MAX_BYTES 上限约束。
  'file.readBinary:result': FileReadBinaryResult
  // file.readBinaryIfChanged:result：哈希短路读 reply（F19）。unchanged:true 时无字节字段。
  'file.readBinaryIfChanged:result': FileReadBinaryIfChangedResult
  // artifact.ticket:result：产物端点票据签发回执（remote-host-parity F9）。ticket 为高熵
  // base64url（≥128 bit，路径段安全字符）；expiresAt 为绝对过期时刻（epoch ms，客户端据此自判剩余窗）。
  'artifact.ticket:result': { ticket: string; expiresAt: number }
  // file.read:result：file.read reply（file-message-handler.ts:86 reply { content, truncated, path }，runtime 不发 sessionId）。
  // sessionId optional 对齐前端 file.ts:47 register（无 sessionId）+ rpc-type-pairing.test U1（带 sessionId 样本）。
  // etag / notModified（realtime-file-refresh E5）：etag = `${mtimeMs}-${size}`（双判据，fact-check I-08）；
  // notModified=true 时 content 为空串、etag 等于请求值——旧 runtime（无 etag 字段）混合版本期两字段缺省，
  // 消费方按 undefined 处理（字段缺失 = 无值纪律）。
  'file.read:result': { sessionId?: string; content: string; truncated: boolean; path: string; etag?: string; notModified?: boolean }
  // config.scannedSkills：scanSkills reply（settings-message-handler.ts:69 reply { skills, success: true }）。
  // skills 是扫描发现结果，形状为 ScannedSkillInfo（含 sourceType/alreadyImported），非已加载的 SkillInfo。
  'config.scannedSkills': { skills: ScannedSkillInfo[]; success: boolean }
  // W2：scanSessionSkills reply（settings-message-handler.ts reply { skills }，不广播，按需 RPC）。
  // skills 是已加载的 SkillInfo（loadSkills(cwd) 扫描结果），非 ScannedSkillInfo。
  'config.sessionSkills': { skills: SkillInfo[] }
  // W4：getGlobalSkills reply（settings-message-handler reply skillRegistry.getGlobalSkills()，不广播，按需 RPC）。
  'config.globalSkills': { skills: SkillInfo[] }
  // W4：getProjectSkills reply（settings-message-handler reply skillRegistry.getProjectSkills(cwd)，不广播，按需 RPC）。
  'config.projectSkills': { skills: SkillInfo[] }
  // config.scannedAgents：scanAgents reply（settings-message-handler.ts:99 reply { agents, success: true }）。
  // agents 是扫描发现结果，形状为 ScannedAgentInfo（含 sourceType/alreadyImported），非已加载的 AgentInfo。
  'config.scannedAgents': { agents: ScannedAgentInfo[]; success: boolean }
  // config.sourcesDetected：detectSources reply（settings-message-handler.ts reply { sources }）。
  // sources 是本机其他 agent（Claude/Codex/Pi/ZCode）skill/agent 目录的检测结果（只读，不读文件内容）。
  'config.sourcesDetected': { sources: SourceDetectResult[] }
  // config.builtinProviders：listBuiltinProviders reply（wave 2，内置 provider 模板数组）。
  'config.builtinProviders': { providers: BuiltinProviderTemplate[] }
  // config.providersPreviewed：previewImportProviders reply（W2 迁移）。
  // 成功 { importId, preview }（preview 脱敏，只含 apiKeyExtracted 布尔，无 apiKey 值）；
  // 失败 { error: { code, message } }（如 SOURCE_NOT_INSTALLED）。
  // importId 供 applyImportProviders 第二步使用。前端按有无 error 字段判断成败。
  'config.providersPreviewed':
    | { importId: string; preview: ProviderImportPreview }
    | { error: { code: string; message: string } }
  // config.providersImported：applyImportProviders reply（W2 迁移）。
  // 成功 { result }（含 imported/skipped/failed 三态条目 + failedCount）；
  // 失败 { error: { code, message } }（如 PREVIEW_EXPIRED）。前端按有无 error 字段判断成败。
  'config.providersImported':
    | { result: ProviderImportResult }
    | { error: { code: string; message: string } }
  // ── OAuth Login 事件（路径 B，slice design I4）──
  /** device flow 中间态：user_code 大字号展示 + verification_uri 打开浏览器 + 轮询倒计时。 */
  'auth.deviceCode': { providerId: string; userCode: string; verificationUri: string; verificationUriComplete?: string; expiresIn?: number; interval?: number }
  /** callback flow 中间态：授权 URL（前端打开浏览器）+ 固定端口提示。 */
  'auth.authUrl': { providerId: string; url: string; callbackPort?: number }
  /** 授权成功：token 已写 auth.json。 */
  'auth.success': { providerId: string; oauthName?: string }
  /** 授权失败（expired_token / access_denied / 端口占用 / 超时 / exchange 失败）。 */
  'auth.error': { providerId: string; message: string }
  /** config.oauthLogin reply（成功/失败布尔 + 错误原因）。 */
  'config.oauthLoginReply': { started: boolean; error?: string }
  /** config.oauthCancel reply（幂等：无进行中 flow 返回 cancelled:false 不报错）。 */
  'config.oauthCancelReply': { cancelled: boolean }
  /** config.hasOAuth reply：auth.json 是否已有该 provider 的 oauth 凭据（布尔，无 token）。 */
  'config.hasOAuthReply': { hasOAuth: boolean }
  /** config.oauthLogout reply（成功/失败布尔 + 错误原因；token 永不出现在协议中）。 */
  'config.oauthLogoutReply': { ok: boolean; error?: string }
  /** config.revealProviderApiKey reply：已存 API Key 明文（available=false = 无凭据；OAuth token 不走本通道）。登记见 ADR-0144。source 'instances' = provider-instances.json 第三源（provider-instances 设计）。 */
  'config.providerApiKeyRevealed': { available: boolean; apiKey?: string; source?: 'auth.json' | 'instances' | 'models.json' }
  /** config.checkEnvVars reply：只含布尔（安全红线：env 值不进前端）。 */
  'config.envVarsChecked': { results: Record<string, boolean> }
  // config.discoveredModels：discoverModels reply（settings-message-handler.ts:178/180）。
  // 成功 { models, success: true }；失败 { models: [], success: false, error }（D10 降级响应，非 error envelope）。
  // models 元素形状对齐前端 config.ts:49 DiscoveredModelsResult（id + 可选 name/contextWindow）。
  'config.discoveredModels': {
    models: Array<{ id: string; name?: string; contextWindow?: number }>
    success: boolean
    error?: string
    // test 模式填（按协议分组的真实连接测试结果）；discover 模式不填；
    // optional 向后兼容——旧消费方不读该字段，行为不变。
    // 行形状 SSOT = ConnectionTestResultRow（下方导出，4 处手写重复收编）。
    results?: ConnectionTestResultRow[]
  }
  // config.providerUpdated：provider 域四个 mutation 的 reply，发送点在 provider-message-handler.ts
  // （setProvider/deleteProvider/toggleProviderEnabled/removeProviderByKind）。
  // providerId 必需：四个发送点均携带；它同时是 setProvider mutation 契约 echo-value 的回显字段
  // （mutation-reply-contract.test.ts MUTATION_RPC_REGISTRY 登记，必需不 optional）。
  // deleted 仅删除族（deleteProvider/removeProviderByKind）携带。
  // quotaAutoEnabled：setProvider 新建分支自动开启 coding-plan 额度显示成功（quota-auto-enable.ts，
  // 「新增即默认同意」）——前端据此 toast（与导入路径 quotaAutoEnabled 同语义：写成功才报）。
  'config.providerUpdated': { providerId: string; deleted?: boolean; quotaAutoEnabled?: boolean }
  // config.toolPermissionsSaved：setToolPermissions reply（tool-permissions-message-handler）。
  // 工具权限是 app 级配置（appConfig 的 toolPermissions 键），与 provider 无关——不再借用
  // config.providerUpdated 通道（该通道的 providerId 已升级为必需回显字段）。
  'config.toolPermissionsSaved': { saved: boolean }
  // config.skillUpdated：setSkill reply（settings-message-handler.ts:86 reply { skill, success: true }）。
  'config.skillUpdated': { skill: SkillInfo; success: boolean }
  // config.skillDeleted：deleteSkill reply（settings-message-handler.ts:93 reply { skillId, success: true }）。
  'config.skillDeleted': { skillId: string; success: boolean }
  // config.agentUpdated：setAgent reply（settings-message-handler.ts:115 reply { agent, success: true }）。
  'config.agentUpdated': { agent: AgentInfo; success: boolean }
  // config.agentDeleted：deleteAgent reply（settings-message-handler.ts:122 reply { agentId, success: true }）。
  'config.agentDeleted': { agentId: string; success: boolean }

  // ── 消息流控制（W11+ 审查补充类型）──
  'message.auto_retry_start': { sessionId: string; attempt: number; maxAttempts?: number; delayMs?: number; errorMessage?: string }
  'message.auto_retry_end': { sessionId: string; success: boolean; attempt: number; finalError?: string }
  // [u5a 退役] message.queue_update 条目已删除（R1-A5）：UI 消费随 u3b/u5a 退役后帧零消费方
  //（core registry / store / mock 消费路径均已删），队列深度展示归 session.delivery 快照帧（D7
  // QueueBubble 单一数据源）。runtime 生产路径（event-adapter queue_update 翻译）同批删除。
  // message.bashStart：bash 执行开始广播（与 message.bashResult 对称的实时反馈）。
  // excludeFromContext 透传自请求（前端据此渲染「不进上下文」标记）。
  'message.bashStart': {
    sessionId: string
    command: string
    excludeFromContext: boolean
    timestamp: number
  }
  // message.bashResult：bash 执行结束广播（含 output/exitCode/cancelled 等终态字段）。
  // exitCode 用 number|null：pi 返回 number|undefined，runtime 广播时统一 `?? null` 防 JSON 丢值。
  // cancelled=true 是真实 abort 结果（pi bash-executor abort 返回 cancelled 而非 throw，
  // 与 pi recordBashResult 落盘同位同值）。
  'message.bashResult': {
    sessionId: string
    command: string
    output: string
    exitCode: number | null
    cancelled: boolean
    truncated: boolean
    excludeFromContext: boolean
    timestamp: number
    /** pi truncated 时的完整输出文件路径（前端按需读取全文） */
    fullOutputPath?: string
  }
  // message.bashAborted：abortBash 兜底终态（msg-pipeline-debloat D4-3 独立帧化，原哨兵形态
  // bashResult{command:''} 退役）。abort_bash 无论 pi 是否确认都广播——前端只清 executingBash
  // 执行态（UI 中止态），无 pi 文件对应物不产 entry；真实 abort 结果仍经 message.bashResult
  // {cancelled:true} 照常发布（sendBash await 返回路径），与本帧职责正交。
  'message.bashAborted': {
    sessionId: string
    timestamp: number
  }
  // pi CustomMessage 注入（扩展经 pi.sendMessage 向对话流注入结构化通知，如 subagent-bg-notify）。
  // event-adapter 把 pi message_start{role:'custom', customType, content, details} 翻译为此帧。
  // 前端 customStart effect 建 role:'system' 消息（保留 customType/details），按 customType 渲染。
  'message.customStart': {
    sessionId: string
    customType: string
    content?: string
    details?: Record<string, unknown>
    display?: boolean
  }
  // message.message_start（提示帧，docs/chat-log-filelog/api.md「协议帧」表）：
  // 在飞占位提示帧。messageId = 旧字段名（interpreter currentMessageId，兼容期保留）；
  // key = runtime 分配的 live key a-<uuid>。顶层传输 seq 由总线出站层携带（仅供 ack/合并）。
  // ── timestamp 出站盖章约定（本表 message.* 各帧同口径，不逐条重复）──
  // pi 事件不带时间（实装锚点 node_modules/@earendil-works/pi-ai/dist/types.d.ts:625-653——thinking_start/delta/end 等子事件无 timestamp 字段），runtime 帧出站时刻是最接近发生时刻的事实；每帧族单点（send 词表盖章
  // + delta_batch 合并器 buildBatchFrame 共两处，帧出站前统一写 payload.timestamp），live 链所有消费者
  // （filelog / legacy 两分区、多窗口）读同一值，不再各自 Date.now()；快照在飞层起止
  // （InflightBlock.startTime/endTime、openMessages[].timestamp）同源于此。
  // 为什么可选：字段加于快照时间链路（F1），旧 runtime 帧无此字段，消费方按缺值省略；
  // 新 runtime 恒盖章。重建 / 快照路径的消费方禁止把缺省回退为当前时刻（live 缺戳兼容回退
  // 是唯一例外，见各消费点）。例外登记：tool_call_end 帧戳 = hook / file_changes 链后出站
  // 时刻（非事件到达时刻），终值以 toolResult 确认为准。
  'message.message_start': { sessionId: string; messageId?: string; key?: string; timestamp?: number }
  // ── W21 entry 形态实时 feed（data-source-governance P3.3）──
  // message.message_end：pi message_end 事件重构的 message entry（user/assistant/toolResult/custom
  // 的持久化触发点，agent-session.ts:545-561），实时路径与文件重放（get_entries）喂同一个
  // core reducer（applyEntry）的权威载体。entry.id 恒缺省（pi 在 emit 之后才 appendMessage
  // 分配 uuidv7，事件上拿不到）——reducer 按 `e<N>` 确定性派生，W22 对账靠 get_entries。
  // messageId（chat-flow-consistency §6「D3 定位升级」裁决；消费方 = U3 定稿重建定位 +
  // textFinalized 标记）：message_end(assistant) 帧的翻译层锚点 = interpreter currentMessageId
  // （runtime a-uuid，message_start 时设置，与 tool_call_start 帧 entry.messageId 同一空间），
  // 使定稿重建升级为「id 锚定优先、位置兜底」，错挂形态类整体消除。可选性：仅 assistant
  // 消息帧携带（翻译层同步附加）；user/toolResult/custom 帧不带。文件重放路径（get_entries）
  // 无此字段——翻译层产物不入 PiMessageEntry（保持其 pi SessionEntry 结构镜像定位），
  // 锚点挂在帧顶层。
  'message.message_end': { sessionId: string; entry?: PiMessageEntry; messageId?: string; key?: string; piEntryId?: string; ordinal?: number; entryId?: string }
  /** 文件行确认；对话事实不占总线 seq、不进 ring。 */
  'message.entry_appended': { sessionId: string; ordinal: number; entryId: string; key?: string; entry?: PiEntry; type?: string }
  // message.block_end：块闭合全量体（pi text_end / thinking_end 时点）；消费方置
  // textFinalized=true（展示派生）。timestamp = 出站盖章（见 message_start 处约定），
  // 是 filelog 路径思考块 endTime 的来源（interpreter 合成帧，thinking_end 帧 core 丢弃）。
  'message.block_end': { sessionId: string; key: string; contentIndex: number; type: 'text' | 'thinking'; text: string; timestamp?: number }
  // message.notice：taiji 自产提示记录（提示记录，docs/chat-log-filelog/api.md「协议帧」表）：
  // key 幂等；afterOrdinal = 挂载位置（锚定消息尚未确认时 = 当前水位，挂到持久层尾部）；
  // 同 runtime 生命周期内切回 / 重连可得，runtime 重启后消失（一次性通知语义）。
  'message.notice': {
    sessionId: string
    afterOrdinal?: number
    key: string
    kind: 'pi-respawn' | 'stream-warn' | 'stream-error' | 'turn-stopped' | 'turn-truncated' | 'skill' | 'fork' | 'compacting-reason' | 'mobile-action'
    text?: string
    variant?: 'restored'
    details?: Record<string, unknown>
  }
  // message.turn_complete：回合级终态记录（取代 core hasNaturalTurnEnd 本地态）：回合级
  // isGenerating 收尾与「迟到 aborted 不追加提示」由记录顺序派生；willRetry=true 为 attempt
  // 级终态（不收尾、不出提示行）。按 turnKey 幂等。
  'message.turn_complete': { sessionId: string; key: string; reason: 'stop' | 'aborted' | 'error'; stopReason?: string; willRetry?: boolean }
  // message.delta_batch：每 event-loop 拍批（transient 提示帧；perf-batch 枝实装）：
  // deltas 走偏移门控（block.len === from 才追加），progress 只更新进度 chip。
  // 顶层传输 seq 由总线出站层携带（仅供 client.ack 与出站合并，core 对话规则不读）。
  // timestamp = 合并帧出站盖章（见 message_start 处约定；拍尾 flush 时刻，非首条 delta 时刻）。
  'message.delta_batch': { sessionId: string; deltas?: Delta[]; progress?: Progress[]; timestamp?: number }
  // message.tool_call_start：tool_execution_start 重构的 toolCall entry 形态（替换直译平铺
  // payload——overlay 挂 running toolCall 从 entry 读取）。contentIndex/messageId 由
  // event-interpreter 从缓存补齐（产出顺序锚点 + 挂载目标）；key = toolCallId，hostKey =
  // 所属 assistant 的 live key。提示帧：顶层传输 seq 由总线出站层携带（仅供 ack/合并）。
  // timestamp = 出站盖章（见 message_start 处约定；快照运行中工具 startTime 同源）。
  'message.tool_call_start': { sessionId: string; entry: PiToolCallEntryForm; key?: string; hostKey?: string; timestamp?: number }
  // message.tool_call_end：tool_execution_end 重构的 toolResult message entry 形态。
  // entry.message.content 是 plugin hook 改写后的工具产出（string 或 content block 数组，
  // 与 pi 持久化 toolResult entry 同构）；isError/details 透传。前端 registry 喂
  // applyEntry（toolResult 窗口局部配对回填）+ overlay 收尾。
  // key = toolCallId（幂等 upsert 键）；hostKey = 所属 assistant 的 live key。
  // timestamp = 出站盖章（见 message_start 处约定）。
  'message.tool_call_end': { sessionId: string; entry: PiMessageEntry; key?: string; hostKey?: string; timestamp?: number }
  // message.thinking_start / message.thinking_end：pi message_update 子事件直译帧（此前
  // 无 payload 契约、走 ServerMessageMap 的子代理占位——加 timestamp 字段前先立契约）。
  // wire 双生产形态：event-adapter 直译带 contentIndex（pi thinking_start 自带）；mock 传输
  // 带 thinkingId（legacy registry 的块 id 幂等键，可选）。生产 filelog 路径 core 消费
  // thinking_start 登记建块起点（thinkingStartStamps，取用序 = 登记戳 → 建块帧戳），
  // thinking_end 不单独建块（思考起止以 thinking_delta 建块 + block_end 闭合为准）；
  // 契约登记的是 legacy 分区消费的真实 wire 形态。timestamp = 出站盖章（同约定）。
  'message.thinking_start': { sessionId: string; thinkingId?: string; contentIndex?: number; timestamp?: number }
  'message.thinking_end': { sessionId: string; timestamp?: number }
  // message.text_delta：pi message_update text_delta 子事件直译帧（与 thinking_delta 同形，
  // 生产恒折算进 delta_batch）。wire 生产形态 = event-adapter 直译
  // { sessionId, delta, contentIndex? } + interpreter 块簿记追加 key / from / bytes
  //（[chat-log perf-batch] 三字段，见 ServerMessageType 词表处登记）；messageId 是 legacy
  // 对接键（mock 帧 / 旧帧，toPendingDelta 与 fileLogHintKey 按 key ?? messageId 取）。
  'message.text_delta': { sessionId: string; delta: string; contentIndex?: number; key?: string; from?: number; bytes?: number; messageId?: string; timestamp?: number }
  // message.thinking_delta：pi message_update thinking_delta 子事件直译帧（同一族此前只给
  // thinking_start / thinking_end 立了契约，本帧此前无条目、走 ServerMessageMap 的子代理
  // 占位——runtime 词表盖章与 core 消费早已在 wire 上存在，契约补齐后 tsc 才能拦「加字
  // 段前漏登记」）。wire 生产形态：event-adapter 直译 { sessionId, delta, contentIndex? }
  //，interpreter 块簿记追加 key（live key，块归属锚）、from（块内绝对偏移，偏移幂等门
  // 控锚，F-2026-11-30-1）与 bytes（该 delta 落座后块的累计 UTF-8 字节数，delta_batch 的
  // progress.bytes 累计口径来源）。
  // timestamp 出站盖章：为什么要有——pi 事件不带时间（锚点同 message_start 总注：node_modules/@earendil-works/pi-ai/dist/types.d.ts:625-653），帧出站时刻是最接近发生时刻的事实
  //（盖章约定同 message_start 处总注释，帧族单点写 payload.timestamp，消费方读同一值
  // 不再各自 Date.now()）；为什么要可选——旧 runtime 无盖章，消费方按缺值省略，新 runtime
  // 恒盖章（event-interpreter TIMESTAMPED_FRAME_TYPES 词表含本帧）。本逐条帧非生产 wire
  // 形态：生产恒折算进 delta_batch（delta-batch-bus isCoalescedDelta），本帧 timestamp 在
  // 折算时丢弃；下述消费点仅在绕过合并的传输 / 测试路径可达。消费点：filelog 分区
  // handleHintTextDelta（新建思考块起点取用序 = thinking_start 登记戳 → 本帧 timestamp →
  // 兼容回退接收时刻，回退仅 live 层；快照/重建路径禁伪造）；legacy 分区 registry 同帧
  // 走 readNumber(payload, 'timestamp')。delta_batch 合并帧另带同义 timestamp（拍尾 flush
  // 时刻），见该帧条目。
  'message.thinking_delta': { sessionId: string; delta: string; contentIndex?: number; key?: string; from?: number; bytes?: number; messageId?: string; timestamp?: number }

  // ── backgroundTask 域（docs/architecture/background-task-sidebar-view.md §3.3 D3，u-proto）──
  // 后台命令侧边栏：3 个 RPC 回执 + 1 个 session 级变更广播；全部必带 sessionId（架构规则 7）。
  // tasks 元素是 shared 协议镜像 BackgroundTaskRegistryEntry（逐字段同构 extension-protocol 同名
  // 契约，D9；等价性由 core transport api domain（packages/core/src/transport/api/domains/
  // background-task.ts）的 BackgroundTaskMirrorEqualsContract 编译期检查）。
  // backgroundTask.list 的 reply（registry 全量派生视图；目录/文件不存在 → 空数组）。
  // corrupted=true = registry 解析失败被 .corrupt 隔离的「损坏空表」（S7 错误条依据，
  // 区分于真空表；缺省/false = 正常拍，仿 config.systemPrompt 同名字段先例）。
  'backgroundTask.tasks': { sessionId: string; tasks: BackgroundTaskRegistryEntry[]; corrupted?: boolean }
  // backgroundTask.output 的 reply。text = 输出尾部窗口内容（lost 时为空串）；truncated = 超出
  // 窗口上界截断；lost = 输出文件不可用（已清理/丢失，§3.1 失败路径「输出不可用」分支）。
  'backgroundTask.outputResult': { sessionId: string; taskId: string; text: string; truncated: boolean; lost: boolean }
  // backgroundTask.kill 的 reply（D6 分支矩阵回执；reason 语义见 BackgroundTaskKillReason）。
  'backgroundTask.killResult': { sessionId: string; taskId: string; killed: boolean; reason: BackgroundTaskKillReason }
  // backgroundTask.outputWatch / outputUnwatch 的 reply：watching = 本次调用后的观测态
  // （false = 无订阅 / 条目不存在 / 已终态 / 输出文件不可挂载）。
  'backgroundTask.outputWatchResult': { sessionId: string; taskId: string; watching: boolean }
  'backgroundTask.outputUnwatchResult': { sessionId: string; taskId: string; watching: boolean }
  // backgroundTask:outputChanged：被订阅任务输出文件写入的 session 级提示帧（realtime-file-refresh
  // E13）。只带 sessionId + taskId，不带内容；与 backgroundTask:updated 并列（exit 边沿以后者为准）。
  'backgroundTask:outputChanged': { sessionId: string; taskId: string }
  // backgroundTask:updated：registry 变更的 session 级广播（Server→Client 冒号 camelCase，
  // 命名规则同族；经 IMessageBus.publish(sessionId, msg) 定向推）。
  // 广播只做增量刷新、不做唯一真相——renderer 切换/激活 session 后仍须主动 list 拉取
  //（架构约定「runtime broadcast 时序竞争」C6：拉取兜底是唯一真相入口）。
  // corrupted 语义与 backgroundTask.tasks 同源（损坏空表标记，S7）；缺省/false = 正常拍。
  'backgroundTask:updated': { sessionId: string; tasks: BackgroundTaskRegistryEntry[]; corrupted?: boolean }
  // file:changed：session cwd 内容失效提示（realtime-file-refresh E1；形状 = FileChangedPayload）。
  // changes 为空且 all=true 表示路径集超 FILE_CHANGED_PATH_LIMIT 折叠；消费方对全部可见面重拉。
  'file:changed': FileChangedPayload

  // ── readiness 域（startup-readiness-and-current-state 设计 §7.1/D1，u-m0 M0 契约期）──
  // readiness：拉取 RPC reply + 初始推送 readiness 段共用帧型（sendInitialState 批内
  // additive 下发；三通道同源——广播加速显示、拉取为持续态唯一真相）。字段语义见
  // ReadinessSnapshot（./readiness）。
  'runtime.readiness': ReadinessSnapshot
  // readinessChanged：能力翻转边沿广播（仅翻转发），载荷 = 翻转后全量快照（消费端
  // 整体覆盖，无增量合并状态）。连续进度不走本帧——sessions 恢复进度走下方节流通知。
  'runtime.readinessChanged': ReadinessSnapshot
  // sessionsRecoveryProgress：sessions 恢复进度节流通知（500ms 级，D11；reason 迁移
  // 无能力翻转边沿可借，状态行刷新走本通知；仅 sessions 恢复期发送）。
  'runtime.sessionsRecoveryProgress': SessionsRecoveryProgressPayload

  // ── btw.*（btw-question D6 控制帧 reply；W4b 后线枚举帧与其状态广播已退役）──
  /** btw.create reply：新建线的 sessionId（pi 真实 id）+ 归属主会话 + fork 快照状态（创建期 pill 数据源）。 */
  'btw.create': { sessionId: string; mainSid: string; forkState: BtwForkState }
  /** btw.remove reply：ack 回显被关线 sessionId（ReplyPayloadMap 登记 void，消费侧不读 payload）。 */
  'btw.remove': { sessionId: string }

  // ── tts.*（ai-voice-tts 设计 §7.1，四 RPC reply，payload 消费型）──
  /** tts.getConfig:result：脱敏配置派生视图（SanitizedTtsConfig 敏感信息只含两布尔，永不回 Key 本体）。 */
  'tts.getConfig:result': { config: SanitizedTtsConfig }
  /**
   * tts.configure:result：ok=false 时 error 带因（写路校验失败用通用码 invalid_payload 的
   * 语义经 error 字段承载，§7.1——配置错误由设置页就地呈现）；成功时 config 回脱敏派生视图。
   */
  'tts.configure:result': { config?: SanitizedTtsConfig; ok: boolean; error?: string }
  /**
   * tts.speak:result：只回 filePath（D9 决死 mimeType 恒 'audio/wav'、fromCache/chars/chunks
   * 无 renderer 消费方——三字段不进协议范围，收敛依据见 §7.1）。
   */
  'tts.speak:result': { filePath: string }
  /** tts.getCapabilities:result：三家表单派生视图（数据权威在 runtime driver，renderer 不 import 数据表）。 */
  'tts.getCapabilities:result': { forms: Record<TtsProviderId, TtsFormModel> }
  // ── mcp.*（pi-mcp-management 设计，七 RPC reply，payload 直引 ./mcp 具名类型）──
  // 清单/写入走 RPC reply 承载（§3.1 打开时拉取一次 + D8 快照语义），帧仅作 reply 承载，
  // 形状 SSOT 在 ./mcp（mcp.list:result 清单 + 损坏错误态两态；add/update/setEnabled/remove
  // 共用 McpMutationResult 两态信封——写后落盘终态条目 / 拒入信封 error+corruption；test 回
  // 异步任务句柄，testCancel 回取消结果）。
  'mcp.list:result': McpListResult
  'mcp.add:result': McpMutationResult
  'mcp.update:result': McpMutationResult
  'mcp.setEnabled:result': McpMutationResult
  'mcp.remove:result': McpMutationResult
  'mcp.test:result': McpTestHandle
  'mcp.testCancel:result': McpTestCancelResult
  /** mcp:testResult 广播：probe 终态回填（D8① 徽标 + testId/name 回显，形状 SSOT 在 ./mcp）。 */
  'mcp:testResult': McpTestResultEvent

  // ── canvas 域（problem-solve-canvas U1 契约；payload 形状 SSOT 直引
  // @zhushanwen/extension-protocol canvas 模块）──
  // canvas.list reply：画布清单（托盘列表数据源；元素含阶段徽标派生输入）。
  'canvas.list': CanvasListReply
  // canvas.get reply：单画布全量只读视图（renderer 不直读磁盘，ADR-0097 拉为主）。
  'canvas.get': CanvasState
  // canvas.mutate reply：两态信封——成功回事件回执（eventId/evType/summary，与
  // canvas.updated 广播同源同值）/ 失败回结构化错误（code + recover 恢复指引）。
  // 不回全量状态：全量经广播失效后 canvas.get 拉取收敛（无乐观回显——事实驱动⑨）。
  'canvas.mutate': CanvasMutateReply
  // canvas.updated 广播：payload 带 sessionId = 画布归属会话（runtime 侧为豁免清单
  // GLOBAL_BROADCAST_SESSION_ID_EXEMPT 登记的全局广播——任意连接可见、不入 ring；
  // renderer 侧经 ROUTE_TABLE crossSession 声明进跨会话通道，消费方 use-canvas-sync
  // 模块级单订阅按归属过滤）；收到后重新拉取。
  'canvas.updated': { canvasId: string; sessionId: string; evType: CanvasEventType; eventId: string; summary: string }
  // ── artifact / comment 域 ──
  'artifact.updated': ArtifactInvalidation
  'artifact.present': { key: ArtifactKey; sessionId: string }
  'comment.updated': { sessionId: string }
  'artifact.list': {
    artifacts: ArtifactRef[]
    diagnostics: Array<{
      providerId: string
      reconcileError?: { code: string; message: string; recover: string }
    }>
  }
  'comment.list': {
    // 孤儿差集由 renderer 消费侧按缓存的 artifact.list 清单派生（runtime 不再全树扫描）
    threads: CommentThread[]
    views: Record<string, ThreadView>
    error?: { code: string; recover: string }
  }
  'comment.execute': CommentCommandResult
  'comment.injectDeliveryReceipt': { ok: true } | { ok: false; error: { code: string; recover: string } }
}

/**
 * plugin 系下行帧类型全集（`plugin:` 冒号前缀成员的运行时可迭代投影）。
 *
 * 收敛动机：runtime 广播字面量散落各生产点（broadcastFn / broadcastOrBroker 的
 * `(type: string, ...)` 形态，编译期不拦），renderer 侧 MessageBusBridge 的
 * PLUGIN_HANDLERS 漏登记 = 帧落「未知类型」error 路径（plugin:commandRegistered
 * 曾漏，2026-10 裁决补登记 + 机器对账）。对账防线 =
 * packages/core/src/extension-host/__tests__/plugin-downlink-contract.test.ts：
 * 断言本清单每个类型被 PLUGIN_HANDLERS 登记（或在测试内登记的专用消费方豁免清单内）。
 *
 * 新增 plugin: 下行帧的三步义务：
 *   ① ServerMessageType 加 union 成员 + ② ServerMessageMapBase 加 payload 契约
 *   （均本文件，satisfies 锚定 ① 漏 = 编译报错）；③ 本清单加同名字符串
 *   （③ 漏由对账测试的编译期差集断言 + 运行时对账拦截）。
 * 已知残余缺口：只在生产点写新字面量、①②③ 全漏的形态无机器拦截（生产点签名
 * 是 string；全量收敛生产点为具名常量改动面大，2026-10 裁决不做）。
 */
export const PLUGIN_DOWNLINK_TYPES = [
  'plugin:crashed',
  'plugin:notification',
  'plugin:statusChange',
  'plugin:permissionRequest',
  'plugin:messageDecoration',
  'plugin:config',
  'plugin:uiRequest',
  'plugin:permissionRequestResolved',
  'plugin:viewUpdate',
  'plugin:event',
  'plugin:headerActionUpdate',
  'plugin:uiSnapshot',
  'plugin:commandRegistered',
] as const satisfies readonly ServerMessageType[]

export type PluginDownlinkType = (typeof PLUGIN_DOWNLINK_TYPES)[number]

/**
 * Runtime → Client payload 类型映射（与 ClientMessageMap 对称）。
 *
 * 精确条目见 ServerMessageMapBase（已消费 + 已契约化的 type）；其余未消费 / 协议待定的
 * type 走 `Record<string, unknown>` 占位，待对应 wave 实装时收紧：
 * message.* 进 W05-W07，plugin:* / extension:* widget 等属后续 wave。
 *
 * 收紧某条目时，runtime 构造点会同步得契约校验（若 payload 字段对不上，tsc 报错——D5 的预期收益）。
 */
export type ServerMessageMap = ServerMessageMapBase & {
  [K in Exclude<ServerMessageType, keyof ServerMessageMapBase>]: Record<string, unknown>
}

/**
 * Runtime → Client 消息。泛型化后 payload 按 type 收窄（见 ServerMessageMap）。
 *
 * 构造侧（runtime server.ts 的 send/reply/broadcast）仍可传 `ServerMessage`（默认 T=ServerMessageType，
 * payload 为联合）——存储/传输层不感知具体 type。消费侧 onGlobalType<T>/on<T> 收窄后才解构 payload。
 */
export interface ServerMessage<T extends ServerMessageType = ServerMessageType> {
  type: T
  /** RPC reply 关联 ID（renderer 在 ClientMessage 生成 UUID，runtime reply 原样回填）。
   *  与 seq 互斥（见 D7）：同一条消息要么是 RPC reply（带 id）要么是 server-push live（带 seq），
   *  runtime routeInbound 先判 id 再判 seq。 */
  id?: string
  /** server-push live 事件的单调序号（per-session，bus.publish 分配，DM3/D5）。
   *  与 id 互斥（见 D7）：subscribe 后 renderer 用 lastSeenSeq 做 gap 检测与 reconcile backfill。
   *  类型层不强制 id/seq union（避免破坏现有构造侧默认泛型赋值），互斥由 runtime 保证。 */
  seq?: number
  payload: ServerMessageMap[T]
}

/**
 * ServerMessage 的分发联合形态（消费侧收窄用，R1 type-safety S5）。
 *
 * ServerMessage<T> 接口的 payload 是 `ServerMessageMap[T]` 泛型查询——T 未绑定时（默认全联合）
 * payload 为全 payload 联合，`switch (msg.type)` 无法收窄，消费侧被迫 `msg.payload as {...}`，
 * 契约缺字段时 as 静默放行（S4 的 thinkingLevelSet 曾因此不可见）。本类型把每个 type 展开为
 * 独立成员，TS 判别联合自动收窄 payload，ServerMessageMap 登记缺口直接变编译错误。
 *
 * 与 ServerMessage 的关系：同一 wire 形状的两种 TS 表达（值域相同），ServerMessageUnion 的
 * 任一成员可赋给 ServerMessage（窄→宽）。构造侧（runtime server.ts send/reply/broadcast）继续
 * 用 ServerMessage；消费入口（订阅 handler 签名）用本类型。二者收敛为单一表达是后续 wave。
 */
export type ServerMessageUnion = {
  [K in ServerMessageType]: {
    type: K
    id?: string
    seq?: number
    payload: ServerMessageMap[K]
  }
}[ServerMessageType]

/**
 * message.bash 投递回执（bash 投递可靠性契约）——「命令是否已执行」的权威判定载体。
 *
 * 消费方（useChat.sendBash）据 status 决定是否恢复 `!command` 草稿，不依赖推送帧是否到达：
 * 帧（bashStart/bashResult）是可丢弃的呈现信号，帧丢失不得导致「未执行」误判（误判会触发
 * 草稿恢复 → 用户重发 → 命令双执行）。回执不可达（断连 / 超时收不到 reply）时消费方按
 * 「可能已执行」保守处置。
 */
export interface BashDispatchReceipt {
  /**
   * started = 命令已开跑未收尾（如 bash 等待超时置孤儿，仍在执行，结果经 bashResult 广播 /
   *   重开 session 可见）；
   * settled = 命令已执行并收尾（成功或失败终态已广播）；
   * rejected = 命令未执行（busy 预检拒绝 / 空命令不变式 / restore 失败 / 消息未送达 runtime）。
   */
  status: 'started' | 'settled' | 'rejected'
  /** 执行失败原因短文案（toast 用；成功或未执行时缺省——未执行的用户反馈由各自广播承担） */
  error?: string
}

/**
 * # ReplyPayloadMap —— RPC request → reply payload 一级映射（方案C 精简版）。
 *
 * key = RPC 型 ClientMessageType（runtime 有成功 reply 的请求）。
 * value：
 * - **payload 消费型**：引用 `ServerMessageMap[<reply type>]`，domain 读取 reply 字段；
 * - **ack 型**：`void`，domain `register<void>` 不读 reply payload（状态变更由独立订阅通道推回）。
 *
 * 不含 fire-and-forget 型（extension.ui_response 无成功 reply）、不含订阅/通知型（ping 等）。
 * command<K>()（renderer api/request.ts）用此 map 推导返回类型：`Promise<ReplyPayloadMap[K]>`。
 *
 * [C-pi-14/ADR-0065] mutation 类 RPC（改状态值且 renderer 有 store 副本，覆盖域 = session
 * 配置状态 / model / preset / config / mcp 五域）的映射约定：分支一（后端可变换请求值——pi 钳制/pattern
 * 换模）必须 payload 消费型引用携带生效值字段的 `XxxMutationReply` 具名类型，禁 void；
 * 分支二（后端原样存储）reply 携带回显字段，确需 ack 型的须在 ADR-0065 豁免清单登记理由。
 * 新增 mutation 必须同步登记 runtime 契约测试 MUTATION_RPC_REGISTRY（不入清单即测试红）。
 */
export interface ReplyPayloadMap {
  // ── payload 消费型（value 引用 ServerMessageMap[<reply type>]）──
  'config.discoverModels': ServerMessageMap['config.discoveredModels']
  'config.getProviders': ServerMessageMap['config.providers']
  'config.refreshProviderCatalogs': ServerMessageMap['config.providerCatalogsRefreshed']
  'config.scanAgents': ServerMessageMap['config.scannedAgents']
  'config.scanSkills': ServerMessageMap['config.scannedSkills']
  'config.detectSources': ServerMessageMap['config.sourcesDetected']
  'config.listBuiltinProviders': ServerMessageMap['config.builtinProviders']
  // W2 迁移：provider 导入两步流 reply（payload 消费型，前端读 importId/preview/result/error）。
  'config.previewImportProviders': ServerMessageMap['config.providersPreviewed']
  'config.applyImportProviders': ServerMessageMap['config.providersImported']
  // OAuth Login（路径 B）：reply 消费型（started/cancelled 布尔）。
  'config.oauthLogin': ServerMessageMap['config.oauthLoginReply']
  'config.oauthCancel': ServerMessageMap['config.oauthCancelReply']
  'config.hasOAuth': ServerMessageMap['config.hasOAuthReply']
  'config.oauthLogout': ServerMessageMap['config.oauthLogoutReply']
  'config.revealProviderApiKey': ServerMessageMap['config.providerApiKeyRevealed']
  'config.checkEnvVars': ServerMessageMap['config.envVarsChecked']
  'config.scanSessionSkills': ServerMessageMap['config.sessionSkills']
  'config.getGlobalSkills': ServerMessageMap['config.globalSkills']
  'config.getProjectSkills': ServerMessageMap['config.projectSkills']
  // 系统提示词配置（W2，FR-4/FR-5）：get/setSystemPrompt reply config.systemPrompt
  //   形状 `{ config, corrupted? }`。
  'config.getSystemPrompt': ServerMessageMap['config.systemPrompt']
  'config.setSystemPrompt': ServerMessageMap['config.systemPrompt']
  'extension.getPendingRequests': ServerMessageMap['extension.pendingRequests']
  'extension.installDir': ServerMessageMap['extension.discovered']
  'extension.installGit': ServerMessageMap['extension.discovered']
  'extension.recommended': ServerMessageMap['extension.recommended']
  'file.listDir': ServerMessageMap['file.listDir:result']
  'file.readBinary': ServerMessageMap['file.readBinary:result']
  'file.readBinaryIfChanged': ServerMessageMap['file.readBinaryIfChanged:result']
  'artifact.ticket': ServerMessageMap['artifact.ticket:result']
  'file.read': ServerMessageMap['file.read:result']
  'file.search': ServerMessageMap['file.search:result']
  'file.search.cwd': ServerMessageMap['file.search.cwd:result']
  'file.tree': ServerMessageMap['file.tree:result']
  // file.write.*（D-018 实现延后，runtime 回 implemented:false 骨架 reply；reply type 见 :result）
  'file.write.create': ServerMessageMap['file.write.create:result']
  'file.write.rename': ServerMessageMap['file.write.rename:result']
  'file.write.delete': ServerMessageMap['file.write.delete:result']
  // wave:runtime-patch ipc-converge-a3 W2：业务持久化写 request→reply 映射（payload 消费型，domain 读 reply 字段）
  'session.writeImage': ServerMessageMap['session.writeImage:result']
  'session.migrateImage': ServerMessageMap['session.migrateImage:result']
  'session.removeAttachment': ServerMessageMap['session.removeAttachment:result']
  'file.tree.expand': ServerMessageMap['file.tree.expand:result']
  'git.diff': ServerMessageMap['git.diff:result']
  'git.status': ServerMessageMap['git.status:result']
  // model.list：runtime reply 'model.list' { models }（settings-message-handler.ts:128）。
  //   当前 renderer 当订阅型消费（onGlobalType），但协议层是 RPC 型，此处登记保证 SSOT 完整。
  'model.list': ServerMessageMap['model.list']
  'session.create': ServerMessageMap['session.created']
  'session.fork': ServerMessageMap['session.created']
  'session.restore': ServerMessageMap['session.created']
  'session.getCommands': ServerMessageMap['session.commands']
  'session.getContext': ServerMessageMap['context.update']
  // session.getMessageCount：同名 reply（payload 消费型，悬停详情卡消息计数通道 2）。
  'session.getMessageCount': ServerMessageMap['session.getMessageCount']
  // session.getState：同名 reply（payload 消费型——活/冷会话同一入口的权威拉取通道）。
  'session.getState': ServerMessageMap['session.getState']
  // session.list（W4b 通用查询，设计 §3.3.1）：同名 reply（payload 消费型）。与
  // config.sessions 查询侧同形但不过滤广播语义——surface/mainSessionId 两过滤参数
  // 只存在于 request 侧，reply 恒为分组结构。
  'session.list': ServerMessageMap['session.list']
  // session.getGenStats：reply = session.stats_update payload 同形（payload 消费型；
  // D4 恢复路径，runtime 侧 modelId 解析降级链权威）。
  'session.getGenStats': ServerMessageMap['session.stats_update']
  'session.getTraceEntries': ServerMessageMap['session.traceEntries']
  'session.fetchCurrentSystemPrompt': ServerMessageMap['session.currentSystemPrompt']
  'session.getSubagentHistory': ServerMessageMap['session.subagentHistory']
  // session.getSubagentStreamState：payload 消费型（同名 reply——session.subscribe 模式）。
  // renderer 读 found/msgSeq/lastDeltaSeq/lines 做水位去重与全量替换（B2 subagent-stream-chunk §4.3）。
  'session.getSubagentStreamState': ServerMessageMap['session.getSubagentStreamState']
  'session.getSubagentEngineConfig': ServerMessageMap['session.subagentEngineConfig']
  'session.setSubagentDefaultEngine': ServerMessageMap['session.subagentDefaultEngineSet']
  // engine-provider-unification D5：per-engine 默认模型写入的 reply（mutation 分支二回显，
  // 运行时契约测试 MUTATION_RPC_REGISTRY 登记义务在 handler 单元承接）。
  'session.setSubagentEngineDefaultModel': ServerMessageMap['session.subagentEngineDefaultModelSet']
  'session.getSubagents': ServerMessageMap['session.subagents']
  // plan 模式（D1-⑥ 冷启动首次拉取）：reply 复用 session.planState 广播 payload（同 getSubagents 先例）
  'session.getPlanState': ServerMessageMap['session.planState']
  'session.getWorkflows': ServerMessageMap['session.workflows']
  // workflow 可视化拉取 RPC（workflow-visualization 设计 §3.1-4/§3.1-5）：payload 消费型，
  // 成功/结构化错误判别 union（见 WorkflowRunEventsReply / WorkflowDagReply 注释）。
  'session.getWorkflowRunEvents': ServerMessageMap['session.workflowRunEvents']
  'session.getWorkflowDag': ServerMessageMap['session.workflowDag']
  // workflow 域重做（next）两条拉取 RPC（B5/G5-3）：reply 与 request 同名（payload 消费型）。
  'session.workflowNextList': ServerMessageMap['session.workflowNextList']
  'session.workflowNextEvents': ServerMessageMap['session.workflowNextEvents']
  'session.history': ServerMessageMap['session.history']
  // session.revokeMessage（消息撤回设计 D2/D3）：payload 消费型——renderer 读 revoked/content
  //（成功 → 重新拉取 session.history + 草稿回填，reply 即成功信号）与 error 六码（按 D8 呈现列分流）。
  'session.revokeMessage': ServerMessageMap['session.revokeMessage']
  // session.editAndResend（edit-resend 设计）：payload 消费型——core 读 edited/submit
  //（成功 → 受理记账：appendUser + inflight + pendingSend）与 error 六码（失败收敛：重拉
  // history + 编辑稿回填，完整收敛表随 failure-paths 枝）。
  'session.editAndResend': ServerMessageMap['session.editAndResend']
  'config.sessions': ServerMessageMap['config.sessions']
  // session.importCandidates / session.import（docs/design/import-session.md（已删除，git 可追溯）§3.3 D5）：reply 与 request 同名
  'session.importCandidates': ServerMessageMap['session.importCandidates']
  'session.import': ServerMessageMap['session.import']
  // session 归档域（session-archive 设计 D5）：三 RPC reply 同名（payload 消费型）+
  // config.archives 归档列表拉取。领域错误走统一 error envelope（ARCHIVE_ERROR_CODES）。
  'session.archive': ServerMessageMap['session.archive']
  'session.unarchive': ServerMessageMap['session.unarchive']
  'session.purgeArchive': ServerMessageMap['session.purgeArchive']
  'session.purgeArchiveBatch': ServerMessageMap['session.purgeArchiveBatch']
  'config.archives': ServerMessageMap['config.archives']
  // plugin.* RPC reply 映射（plugin-message-handler.ts 全部发 reply）：
  //  - plugin.list / toggle / uninstall / install → reply 'config.plugins' { plugins }（前端读 plugins 列表刷新 UI）
  //  - 权限命令（approvePermissions / revokePermissions / denyPermissions）→ reply 'pong' {}
  //    （ack 型，前端不读 payload）；插件列表刷新经 config.plugins 广播——approve 触发
  //    activate（status discovered→active 真实变化）时由 plugin-service 广播；deny/revoke
  //    不改 PluginInfo 任何字段，不广播
  //  - plugin.executeCommand → reply 'pong' {}（fire-and-forget ack，前端不读 payload）
  //  - plugin.config.get / set → reply 'plugin:config' { pluginId, config }（前端读 config 应用到设置面板）
  'plugin.list': ServerMessageMap['config.plugins']
  'plugin.toggle': ServerMessageMap['config.plugins']
  'plugin.uninstall': ServerMessageMap['config.plugins']
  'plugin.install': ServerMessageMap['config.plugins']
  'plugin.approvePermissions': ServerMessageMap['pong']
  'plugin.revokePermissions': ServerMessageMap['pong']
  'plugin.denyPermissions': ServerMessageMap['pong']
  'plugin.executeCommand': ServerMessageMap['pong']
  // plugin.invoke（provider-plugin-access D9）：reply 与 request 同名，PluginInvokeReply
  // 信封（result = 插件方法返回值）；请求级失败走统一 error envelope。
  'plugin.invoke': ServerMessageMap['plugin.invoke']
  // plugin.uiEvent（provider-plugin-access D8）：值回传 fire-and-forget，reply pong ack
  // （前端不读 payload）；未送达（WS 未 OPEN）由 command() 立即 reject，不留悬挂窗口。
  'plugin.uiEvent': ServerMessageMap['pong']
  // 插件清单域（provider-plugin-access U5）：无参只读，reply 与 request 同名。
  'plugin.listAvailable': ServerMessageMap['plugin.listAvailable']
  'plugin.catalog': ServerMessageMap['plugin.catalog']
  // 两段式安装（provider-plugin-access U4/U6）：prepare/confirm 同名 reply（payload
  // 消费型——确认卡知情面 / 提交结果）；cancel ack 型走 pong。
  'plugin.prepareInstall': ServerMessageMap['plugin.prepareInstall']
  'plugin.confirmInstall': ServerMessageMap['plugin.confirmInstall']
  'plugin.cancelInstall': ServerMessageMap['pong']
  'plugin.listVersions': ServerMessageMap['plugin.listVersions']
  'plugin.config.get': ServerMessageMap['plugin:config']
  'plugin.config.set': ServerMessageMap['plugin:config']
  'plugin.mountPoints.sync': ServerMessageMap['pong']
  'plugin.ui.snapshot': ServerMessageMap['plugin:uiSnapshot']
  // plugin.ui.clearMount：清挂载位全局域快照分区（家族切换防陈旧）——ack 型走 pong。
  'plugin.ui.clearMount': ServerMessageMap['pong']
  'workspace.listRecent': ServerMessageMap['workspace.recentList']
  'workspace.record': ServerMessageMap['workspace.recentList']
  'workspace.setPinned': ServerMessageMap['workspace.recentList']
  'workspace.defaultSessionDir': ServerMessageMap['workspace.defaultSessionDir:result']
  'project.load': ServerMessageMap['project.loaded']
  // project 写命令四件套（connection-datasync-ssot §6.6）：回执 = 执行成功后的完整新状态
  // + revision 新值（payload 消费型，改状态命令回生效值口径，C-pi-13）；失败走统一
  // error envelope（renderer 保持命令前状态），不设独立失败回执形态。
  'project.createProject': ServerMessageMap['project.createProject']
  'project.renameProject': ServerMessageMap['project.renameProject']
  'project.removeProject': ServerMessageMap['project.removeProject']
  'project.setActiveProject': ServerMessageMap['project.setActiveProject']
  'workspace.detect': ServerMessageMap['workspace.detected']
  'worktree.create': ServerMessageMap['worktree.created']
  'config.getTerminalConfig': ServerMessageMap['config.terminalConfig']
  'config.setTerminalConfig': ServerMessageMap['config.terminalConfig']
  'config.getQuotaCallRefresh': ServerMessageMap['config.quotaCallRefresh']
  'config.setQuotaCallRefresh': ServerMessageMap['config.quotaCallRefresh']
  'config.getRetryConfig': ServerMessageMap['config.retryConfig']
  'config.setRetryConfig': ServerMessageMap['config.retryConfig']
  // 重试规则域（subagent-observability §3.3.12）：get/set reply 走 config.retryRules（set 后
  // 读回终态——写侧对 customRules 的确定性变换后生效值 = 合并持久段重算结果，消费侧以服务端
  // 终态校准）。
  'config.getRetryRules': ServerMessageMap['config.retryRules']
  'config.setRetryRules': ServerMessageMap['config.retryRules']
  // 派发模型档位域（model-tiers）：get/set/clear reply 走各自域广播键（set 成功后读回终态
  // ——写侧校验规范化后的盘上表即生效值；clear 读回回落后的生效表；消费侧以服务端终态校准）。
  'session.getModelTiers': ServerMessageMap['session.modelTiers']
  'session.setModelTiers': ServerMessageMap['session.modelTiers']
  'session.clearModelTiers': ServerMessageMap['session.modelTiers']
  'config.getModelTiers': ServerMessageMap['config.modelTiers']
  'config.setModelTiers': ServerMessageMap['config.modelTiers']
  // 网络代理（llm-network-proxy 设计 §5 U1）：get/set reply 走 config.networkProxy（set 后端不
  // 变换请求值，生效值 = 原样落盘配置，C-pi-14 payload 消费型）；test reply 为两段探测结果
  // （一次性探测不广播，内联具名类型——message.bash: BashDispatchReceipt 先例）；getStats/reset
  // reply 走 config.networkProxyStats（reset 回清零后的统计，消费侧直接刷新视图）。
  'config.getNetworkProxy': ServerMessageMap['config.networkProxy']
  'config.setNetworkProxy': ServerMessageMap['config.networkProxy']
  'config.testNetworkProxy': NetworkProxyTestResult
  'config.getNetworkProxyStats': ServerMessageMap['config.networkProxyStats']
  'config.resetNetworkProxyStats': ServerMessageMap['config.networkProxyStats']
  'quota.fetch': ServerMessageMap['quota.fetch:result']
  'quota.getCached': ServerMessageMap['quota.getCached:result']
  'quota.configure': ServerMessageMap['quota.configure:result']
  'quota.refresh': ServerMessageMap['quota.refresh:result']
  'usage.getAnalysis': ServerMessageMap['usage.getAnalysis:result']
  'usage.clearLedger': ServerMessageMap['usage.clearLedger:result']
  'worktree.listBranches': ServerMessageMap['worktree.branches']
  'worktree.list': ServerMessageMap['worktree.list:result']
  'config.setWorktreeRootDir': ServerMessageMap['config.worktreeRootDir']
  'config.getWorktreeRootDir': ServerMessageMap['config.worktreeRootDir']
  'config.setSetupScript': ServerMessageMap['config.setupScript']
  'config.getSetupScript': ServerMessageMap['config.setupScript']
  'config.setBareSetupScript': ServerMessageMap['config.bareSetupScript']
  'config.getBareSetupScript': ServerMessageMap['config.bareSetupScript']
  'config.setTimeout': ServerMessageMap['config.worktreeTimeout']
  'config.getTimeout': ServerMessageMap['config.worktreeTimeout']
  'config.setDefaultBaseBranch': ServerMessageMap['config.defaultBaseBranch']
  'config.getDefaultBaseBranch': ServerMessageMap['config.defaultBaseBranch']
  'config.setAutoRenameEnabled': ServerMessageMap['config.autoRenameEnabled']
  'config.getAutoRenameEnabled': ServerMessageMap['config.autoRenameEnabled']
  'config.setRenameModel': ServerMessageMap['config.renameModel']
  'config.getRenameModel': ServerMessageMap['config.renameModel']
  'config.setRenameMode': ServerMessageMap['config.renameMode']
  'config.getRenameMode': ServerMessageMap['config.renameMode']
  'config.setRenamePrompt': ServerMessageMap['config.renamePrompt']
  'config.getRenamePrompt': ServerMessageMap['config.renamePrompt']
  'config.setRenameMaxLength': ServerMessageMap['config.renameMaxLength']
  'config.getRenameMaxLength': ServerMessageMap['config.renameMaxLength']
  'config.getSmartContextConfig': ServerMessageMap['config.smartContextConfig']
  'config.setSmartContextEnabled': ServerMessageMap['config.smartContextEnabled']
  'config.setSmartContextCompactModel': ServerMessageMap['config.smartContextCompactModel']
  'config.setSmartContextThresholds': ServerMessageMap['config.smartContextThresholds']
  'config.setSmartContextExcludedModels': ServerMessageMap['config.smartContextExcludedModels']
  'config.setSmartContextAutoCompactThresholdRatio': ServerMessageMap['config.smartContextAutoCompactThresholdRatio']
  // codemode 开关命令对（codemode 设计 D1/A1）
  'config.getCodemodeEnabled': ServerMessageMap['config.codemodeEnabled']
  'config.setCodemodeEnabled': ServerMessageMap['config.codemodeSetEnabled']
  // mcp 域七命令（pi-mcp-management 设计）：reply 经 :result 帧承载（ServerMessageMapBase 登记，
  // payload 直引 ./mcp 具名类型——清单变更无 server→client 广播帧，§3.1 打开时拉取一次 + D8 快照
  // 语义；唯一广播 = 连接测试终态 mcp:testResult，probe 完成侧推送帧）。
  'mcp.list': ServerMessageMap['mcp.list:result']
  'mcp.add': ServerMessageMap['mcp.add:result']
  'mcp.update': ServerMessageMap['mcp.update:result']
  'mcp.setEnabled': ServerMessageMap['mcp.setEnabled:result']
  'mcp.remove': ServerMessageMap['mcp.remove:result']
  'mcp.test': ServerMessageMap['mcp.test:result']
  'mcp.testCancel': ServerMessageMap['mcp.testCancel:result']
  // u-locale-channel：ack 型（无读回 RPC，成功只回 config.uiLocaleSet；写盘失败走错误信封）。
  'config.setUiLocale': void
  // preset 域（设计文档 pi-launch-presets.md）：runtime PresetMessageHandler reply。
  // 全部引用 ServerMessageMapBase 中登记的精确 payload 形状（W-SH-1 收紧，SSOT）。
  //  - preset.list / getDefault / getUsage / export / import
  //    → payload 消费型（domain 读 reply 字段）
  //  - preset.setDefault / delete / recordUsage
  //    → ack 型（domain register<void>，默认预设变更无独立广播通道）
  'preset.list': ServerMessageMap['preset.list']
  'preset.getDefault': ServerMessageMap['preset.getDefault']
  'preset.setDefault': void
  // preset CRUD：create/update 返回 { preset }（payload 消费型），delete ack 型。
  'preset.create': ServerMessageMap['preset.create']
  'preset.update': ServerMessageMap['preset.update']
  'preset.delete': void
  // FR-14/FR-13 reply（payload 消费型 vs ack 型）
  'preset.recordUsage': void
  'preset.getUsage': ServerMessageMap['preset.getUsage']
  'preset.export': ServerMessageMap['preset.export']
  'preset.import': ServerMessageMap['preset.import']

  // ── ack 型（value = void，domain register<void> 不读 reply payload）──
  'config.deleteAgent': void      // reply config.agentDeleted
  'config.deleteProvider': void   // reply config.providerUpdated
  'config.listQuotaPresets': ServerMessageMap['config.quotaPresets']
  'config.deleteSkill': void      // reply config.skillDeleted
  'config.setAgent': void         // reply config.agentUpdated
  'config.setAgentDirs': void     // reply config.agentDirs
  'config.setDefaultModel': void  // reply config.defaults
  'config.setExtensionDirs': void // reply config.extensionDirs
  'config.setProvider': ServerMessageMap['config.providerUpdated']  // payload 消费型（quotaAutoEnabled 供 toast）
  'config.toggleProviderEnabled': void  // wave4：reply config.providerUpdated（同 setProvider 模式）
  'config.removeProviderByKind': void   // wave4：reply config.providerUpdated（同 deleteProvider 模式）
  // 四条 reply 均为 payload 消费型（provider-message-handler 实际回 config.providerUpdated 帧，
  // 与 setProvider 同型）——create 的 providerId = runtime 三源占用判定生成的实际 id，
  // UI 必须用返回 id 呈现结果（禁止用入参 base id 充当结果）；delete 另带 deleted:true。
  'config.providerInstances.create': ServerMessageMap['config.providerUpdated']
  'config.providerInstances.update': ServerMessageMap['config.providerUpdated']
  'config.providerInstances.delete': ServerMessageMap['config.providerUpdated']
  'config.providerInstances.setEnabled': ServerMessageMap['config.providerUpdated']
  'config.setSkill': void         // reply config.skillUpdated
  'config.setSkillDirs': void     // reply config.skillDirs
  'config.setToolPermissions': void // reply config.toolPermissionsSaved { saved }（tool-permissions-message-handler）
  'extension.cancelInstall': void // reply extension.installCancelled
  'extension.finishInstall': void // reply config.extensions
  'extension.install': void       // reply config.extensions
  'extension.list': void          // reply config.extensions
  'extension.setAutoUpgrade': void // reply config.extensions
  'extension.toggle': { extensions: ExtensionInfo[] }  // reply config.extensions（前端消费 reply 刷新 store；RPC reply 命中 pending 不走 dispatchGlobal）
  'extension.uninstall': void     // reply config.extensions
  'extension.upgrade': { extensions: ExtensionInfo[]; upgradeResult?: ExtensionUpgradeResult }  // reply config.extensions（upgradeResult = upgradeExtension 返回值，upgraded=false = 已是最新未安装）
  'git.checkout': void            // reply message.status
  'git.checkoutCwd': void        // reply message.status
  // git.commit 回执 payload 消费型（git 写操作中唯一携带回执值）：headHash = commit 后 HEAD
  // 短 hash 7 位（产生处直传）；domain 消费透传给 UI 组装 toast，不再读 .git 内部文件推断。
  'git.commit': { sessionId: string; status: string; headHash?: string } // reply message.status
  'git.createBranch': void        // reply message.status
  'git.stage': void               // reply message.status
  'git.unstage': void             // reply message.status
  'message.abort': void           // reply message.status
  // message.bash / message.abortBash：reply message.status。
  // bash 实际输出经 message.bashStart/bashResult 广播通道推回（不走 reply）；reply 回执只携带
  // 执行状态（BashDispatchReceipt）——它是「命令是否已执行」的权威判定，消费方据它决定是否
  // 恢复 !command 草稿，不再依赖推送帧是否到达（帧丢失不再致误判双执行）。
  'message.bash': BashDispatchReceipt // reply message.status（status/error 字段按本契约）
  'message.abortBash': void        // reply message.status
  'message.send': void            // reply message.status
  'model.switch': ServerMessageMap['model.switched'] // reply model.switched（回执修型 U6：transport 层在
            // model.switch case 消费 switchModel 返回的生效值（session-service 读回 get_state 生效模型）
            // 拆解回填 provider/modelId，对齐 C-pi-13 改状态 RPC 一律回生效值）
  // subagent.setModel：reply subagent.modelSet（payload 消费型——chat 两型按 kind 判别，
  // run 级聚合三组件；应答值写显示态禁乐观写，§7.1。已登记 mutation 检查清单
  // mutation-reply-contract.test.ts 的 MUTATION_RPC_REGISTRY（分支一 effective-value，
  // 生效值断言锚 effective 分支）——subagent 域新增 mutation 须同批登记，漏登记即红）。
  'subagent.setModel': ServerMessageMap['subagent.modelSet']
  // session.compactBackground：触发受理 ack——动作型 RPC（触发后台压缩，无配置状态改值、
  // 无生效值/回显字段），在 MUTATION_RPC_REGISTRY 登记范围之外（ADR-0065 谓词只框定配置
  // 状态 mutation；动作型非候选，无需豁免登记）。payload 不读（reply 只确认指令已受理送达，
  // 同名帧 payload 见 ServerMessageMap）；失败走 error envelope 'compact_start_failed'
  //（投递前命令在册校验失败 / pi 拉活失败 / 传输级失败——renderer toast compactStartFailed 消费）。
  'session.compactBackground': void
  'session.delete': void          // reply session.deleted
  'session.deleteByCwd': BatchDeleteResult // reply session.deletedByCwd（前端读 deleted/failed 列表）
  // session.handoff：触发后 runtime HandoffService 异步让源 session 跑 handoff turn 生成文档，
  // 完成经 session.handoffComplete 独立广播通道推回。reply message.status ack（前端不读 payload，等广播跳转新 session）。
  'session.handoff': void         // reply message.status
  // session.abortHandoff：取消进行中 handoff，reply message.status ack（与 message.abort 同模式）。
  'session.abortHandoff': void    // reply message.status
  // session.forceQuit：强杀 pi 进程并走 stopped 收敛（终态经 session.exited 广播推回），reply message.status ack。
  'session.forceQuit': void       // reply message.status
  // session.abortPlan：PlanModeBar 退出（确认 Popover 后）→ runtime 转发 '/plan abort'（E10 挂起 select 联动在 extension 侧），
  // reply message.status ack——退出后的状态变化经派生视图链 session.planState 广播推回（isActive=false），
  // 前端 register<void> 不读 reply payload（session.forceQuit 同构形态）。失败走 error envelope（E9）。
  'session.abortPlan': void       // reply message.status
  // session.subscribe（runtime-message-bus wave:protocol-seq）：订阅某 session 的 live 事件流。
  // payload 消费型——renderer 读 snapshot 做 reconcile（订阅时刻 bus ring 内当前事件序列，
  // 元素为带 seq 的 ServerMessage），记 lastSeq 作为后续 gap 检测基线；gap=true 标记本次
  // snapshot 因 ring 容量溢出存在缺口（renderer 需全量重新拉取而非增量 backfill）。
  // stateSnapshot（wave:remove-bandaids）：全部 state topic 的 last-value 数组拷贝——快照来源
  // 清单以 packages/runtime/src/services/message-bus/message-bus.ts 的 STATE_TYPE_KEY_MAP /
  // STATE_TYPE_KEY_PAYLOAD_DERIVED 为权威，让 renderer subscribe 后一次性把
  // commands/context/subagents 的当前状态灌入对应 store，替代主动拉取兜底。
  'session.subscribe': ServerMessageMap['session.subscribe']
  // session.logDump（chat-log 方案 A 验收 / 诊断 RPC）：reply 同名（payload 消费型同名模式）。
  'session.logDump': ServerMessageMap['session.logDump']
  // body.subscribe（chat-log 方案 A）：reply 同名（payload 消费型——读 from:0 全量体）。
  'body.subscribe': ServerMessageMap['body.subscribe']
  // notice.append（chat-log 方案 A，docs/chat-log/api.md「命令」节）：reply 与 request 不同名
  // （payload 消费型——renderer 读 seq / epoch / key 把本地直插行收敛到记录 key 幂等）。
  'notice.append': ServerMessageMap['notice.append']
  // session.unsubscribe（runtime-message-bus wave:protocol-seq）：取消订阅，ack 型。
  // 与 session.handoff/session.abortHandoff/message.abort 同模式，renderer register<void>
  // 不读 reply payload，取消订阅的副作用由后续 live 事件停发体现。
  'session.unsubscribe': void     // reply message.status
  'session.rename': void          // reply session.renamed
  'session.setProject': void      // reply session.setProject
  // session.setThinkingLevel：reply 生效值（回执修型 U6，pi-boundary-reliability D3）——runtime
  // settings-message-handler 已在回传 set→get_state→effective（pi 钳制档位时 ≠ 请求值），
  // 消费方（useModel）以回执 level 写显示态，禁止乐观写请求值（改状态 RPC 一律回生效值）。
  // [C-pi-13] 约束登记 docs/constraints.json C-pi-13：改状态命令 reply 禁 void、须回 pi 生效值，
  // 新增/修改本区段改状态命令时同口径执行（权威源 ADR-0064）。
  'session.setThinkingLevel': ServerMessageMap['session.thinkingLevelSet']
  'session.subagentAction': void  // reply session.subagentActionDone
  'session.switch': ServerMessageMap['session.switched'] // reply session.switched（R-11 瘦身：无 messages；前端 register<void> 不读 payload）
  'session.workflowAction': void  // reply session.workflowActionDone
  // ── scoped model 域──
  'config.setScopedModels': ServerMessageMap['config.scopedModels']  // reply config.scopedModels（去重保序后结果）
  // ── aggregation 域（模型路由页，provider-aggregation F2 契约前移）：reply 异名配对（payload 消费型）──
  'aggregation.getRouteView': ServerMessageMap['aggregation.routeView']
  'aggregation.saveRoute': ServerMessageMap['aggregation.routeSaved']
  'aggregation.deleteRoute': ServerMessageMap['aggregation.routeDeleted']
  // ── backgroundTask 域（docs/architecture/background-task-sidebar-view.md §3.3 D3，u-proto）──
  // 三个 RPC 全部 payload 消费型（renderer 读回执字段）；backgroundTask:updated 是 session 级
  // 广播（非 RPC reply），不走本映射——消费侧经 events 通道订阅。
  'backgroundTask.list': ServerMessageMap['backgroundTask.tasks']
  'backgroundTask.output': ServerMessageMap['backgroundTask.outputResult']
  'backgroundTask.kill': ServerMessageMap['backgroundTask.killResult']
  'backgroundTask.outputWatch': ServerMessageMap['backgroundTask.outputWatchResult']
  'backgroundTask.outputUnwatch': ServerMessageMap['backgroundTask.outputUnwatchResult']
  // ── delivery 域（投递所有权内核 D5，u-contracts 契约先行；行为实现归 u1/u2/u3a）──
  // 四 RPC 全部 payload 消费型，reply 与 request 同名（backgroundTask 域同款模式）。
  // 同步失败走 error envelope（内核 FIFO 无界接受，正常路径无拒绝 reply 态——D5）。
  'delivery.submit': ServerMessageMap['delivery.submit']
  'delivery.cancel': ServerMessageMap['delivery.cancel']
  'delivery.drain': ServerMessageMap['delivery.drain']
  'delivery.resync': ServerMessageMap['delivery.resync']
  // delivery.peek / delivery.edit（chat-flow-consistency D6）：reply 同名（payload 消费型）。
  'delivery.peek': ServerMessageMap['delivery.peek']
  'delivery.edit': ServerMessageMap['delivery.edit']
  // runtime.readiness（startup-readiness-and-current-state 设计 §7.1，u-m0 M0 契约期）：
  // 只读查询 reply（payload 消费型；与 request 同名——backgroundTask.list 同款模式）。
  'runtime.readiness': ServerMessageMap['runtime.readiness']
  // runtime.restart（desktop-remote-connect M1）：ack 型（reply 'runtime.restart.ack'
  // 空载荷，消费方只等受理回执到达、不读 payload；重启完成经重连 auth 握手的
  // hostInfo.runtimeId 变化感知）。失败走统一 error envelope。
  'runtime.restart': void
  // runtime.remoteAccess（desktop-remote-connect M2）：ack 型（reply
  // 'runtime.remoteAccess.ack' 携换绑结果，main 消费方读 ok/bound/detail——每个 ok=false
  // 分支按 detail 的机器标记分派回写（非法载荷/回滚/不可知各有处置），面板跟事实走）。
  'runtime.remoteAccess': ServerMessageMap['runtime.remoteAccess.ack']

  // terminal.* 都是 ack 型，统一 reply 'terminal.ack'（前端 command() 按 id 匹配 resolve；
  // spawn 回包携 terminalId、list 回包携 instances，见 ServerMessageMap['terminal.ack']）
  'terminal.attach': ServerMessageMap['terminal.ack']
  'terminal.kill': ServerMessageMap['terminal.ack']
  'terminal.list': ServerMessageMap['terminal.ack']
  'terminal.resize': ServerMessageMap['terminal.ack']
  'terminal.spawn': ServerMessageMap['terminal.ack']
  'terminal.write': ServerMessageMap['terminal.ack']

  // ── btw.*（btw-question D6 控制帧，M2-a；W4b 线枚举帧退役后剩两帧）：ack 必回，两帧全部登记 ──
  'btw.create': ServerMessageMap['btw.create'] // payload 消费型：sessionId + mainSid + forkState
  'btw.remove': void                           // ack 型：关线完成即 resolve（wire reply btw.remove 回显 sessionId）

  // ── tts.*（ai-voice-tts 设计 §7.1，M0 四 RPC，全 payload 消费型）──
  'tts.getConfig': ServerMessageMap['tts.getConfig:result']
  'tts.configure': ServerMessageMap['tts.configure:result']
  'tts.speak': ServerMessageMap['tts.speak:result']
  'tts.getCapabilities': ServerMessageMap['tts.getCapabilities:result']

  // ── canvas.*（problem-solve-canvas U1 契约）：三 RPC reply 与 request 同名
  //（payload 消费型——session.subscribe 同款模式）。
  'canvas.list': ServerMessageMap['canvas.list']
  'canvas.get': ServerMessageMap['canvas.get']
  'canvas.mutate': ServerMessageMap['canvas.mutate']
  'artifact.list': ServerMessageMap['artifact.list']
  'comment.list': ServerMessageMap['comment.list']
  'comment.execute': ServerMessageMap['comment.execute']
  'comment.injectDeliveryReceipt': ServerMessageMap['comment.injectDeliveryReceipt']
}

/**
 * # 错误契约（D10/P0-B）
 *
 * 「告诉客户端操作失败」有三种语义通道，**不可混用**：
 *
 * 1. **请求级失败 → 统一 `error` envelope**（install / uninstall / toggle / file.read /
 *    steer / followUp 等同步请求的失败回复）。客户端只需一处 catch：
 *    `{ type:'error', id, payload:{ code, message, sessionId?, details? } }`。
 *    扩展信息（hint / path 等）进 `details`，不再为每种失败造独立 *Error 子类型。
 *
 * 2. **流式异步推送失败 → `message.error`**（message-dispatcher 在 streaming 过程中广播，
 *    非「请求回复」而是「server-push 通道」）。payload: `{ sessionId, message }`。
 *
 * 3. **部分成功的降级响应 → 内联 `success:false`**
 *    （config.discoveredModels 成功/失败共用同 type 用 `success` 字段区分）。**不是错误**，
 *    是带错误信息的成功响应——保留各自 type，不并入 error envelope。
 *
 * 此前 6 种碎片化形状（extension.installError / file.read:error / ...）已统一：
 * `extension.installError` 和 `file.read:error` type 已删除（客户端 0 消费者时合并）。
 *
 * 领域 DTO（ExtensionInfo / GitStatusResult / PluginInfo …）已下沉到
 * extension.ts / git.ts / plugin.ts，本文件顶部 import 引用，ServerMessageMapBase 照常引用。
 */

/**
 * session 级 view-ready 快照 DTO（W13 data-source-governance P2.1，D7 原则）。
 *
 * 单 session 的 owner 权威派生视图：runtime 侧 state 话题（state_changed/commands/context/
 * subagents-类，W12 起）publish 以 owner 数据源为基准（ReplicatedState 实例快照，或事件
 * 帧派生视图），本 DTO 是这些 payload 的
 * renderer 渲染字段并集——renderer 收到后直接渲染，零 merge/normalize/推导。core
 * createSessionStore.applySnapshot 以此为单 session 快照入参（session store 唯一写入口）。
 *
 * 合并语义 = D1b 整字段覆盖：字段值非 undefined 即覆盖现值，含显式空值（owner 声明空即空）；
 * undefined = 快照未涉及该字段，保留现值。W15 起按来源分流（SessionDataSource）：磁盘扫描
 * 来源快照（source='scan'）的占位空值在 core 合并侧被检查、不覆盖已知真值——该检查的
 * **状态字段部分（modelId / tokenCount）已随三状态字段删除同批删除**（当前合并函数只写
 * label / status，无状态字段可检；owner 来源显式空值仍正常覆盖，两条空值语义并存不混用）。
 *
 * 字段 → runtime 来源对照（当前实况；W12 后 publish payload）：
 * - label：session.renamed（pi 改名）/ config.sessions（整表 SessionSummary.label）
 * - status：SessionStatus 六态（session.exited → dead 等）
 *
 * 仅以上两字段由本 DTO 承载并落 `SessionSummary`。`modelId` / `thinkingLevel` /
 * `tokenCount` / `pendingMessageCount` / `commands` 五字段**自 W1 起无生产写入口、亦无读取方**（状态归
 * live-state 状态层，设计 §1.3 根因一 / §3.4.2；pendingMessageCount 的真实载体是 runtime
 * queue_update 帧）——类型里保留仅为历史兼容，**新代码不得写入**（是否从类型层裁剪这五个
 * 字段留待后续协议收缩项裁决；未决前不得写入）。
 *
 * [HISTORICAL] usagePercent/inputTokens/contextLimit 三字段已删（D1 协议收敛，context-consistency
 * Phase 1，2026-08）：state_changed 帧不再携带 usage，context 用量经 context.update 帧直达各自
 * 消费方。session store 注释明证本三字段从不落盘、全库无生产写方——「类型存在、来源已删」的
 * 协议债一并清除（详见 context-consistency-design §3.3 D1）。
 */
export interface SessionViewSnapshot {
  /** session 标签（侧栏列表项 / panel 标题）。 */
  label?: string
  /** 进程三态 + 终态（侧栏状态点 / dead 置灰）。 */
  status?: SessionStatus
  /** 当前模型复合串 "provider/modelId"（Composer 工具条）。 */
  modelId?: string
  /** 思考等级（PI_THINKING_LEVELS 全集 7 值枚举串）。undefined = 未设置，快照省略不覆盖。 */
  thinkingLevel?: string
  /** 队列深度（steering + followUp 条数和）。 */
  pendingMessageCount?: number
  /** slash 命令清单（Composer 补全数据源）。 */
  commands?: ServerMessageMap['session.commands']['commands']
  /** 累计 token 数（无生产写入口：SessionSummary.tokenCount 已随三状态字段删除，W15 占位值检查同批删——仅历史兼容保留，新代码不得写入）。 */
  tokenCount?: number
  /**
   * 快照数据来源（W15 分流标记）：'scan' = 磁盘扫描来源快照；缺省 = owner（runtime 实例
   * 广播 / 乐观更新，D1b 整字段覆盖含显式空值）。其「扫描占位空值不覆盖已知真值」检查的
   * 状态字段部分已随三状态字段删除同批删除（core mergeViewSnapshot 当前只写 label/status）。
   */
  source?: SessionDataSource
}
