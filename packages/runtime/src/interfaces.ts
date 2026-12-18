/**
 * Dependency Injection interfaces for the Service layer.
 *
 * These interfaces decouple the Transport layer (server.ts) from
 * concrete implementations, enabling independent testing and
 * future swaps of business logic modules.
 */
import type {
  ServerMessage,
  ServerMessageMap,
  SessionSummary,
  SessionGroup,
  SessionSurface,
  Message,
  ProviderInfo,
  BuiltinProviderTemplate,
  ModelInfo,
  SkillInfo,
  AgentInfo,
  ScannedSkillInfo,
  ScannedAgentInfo,
  SourceDetectResult,
  ProviderSource,
  ProviderImportPreview,
  ProviderImportResult,
  PluginInfo,
  GitStatusResult,
  FileNode,
  DirListResult,
  FileReadBinaryIfChangedResult,
  FileReadBinaryResult,
  SubagentRecord,
  SubagentSetModelReply,
  WorkflowRunRecord,
  PlanStateView,
  SystemPromptConfig,
  TerminalConfig,
  QuotaCallRefreshConfig,
  BatchDeleteResult,
  SegmentsMetadataEntry,
  SkillDirConfig,
  ProviderId,
  LlmRetryConfig,
  RenameMode,
  RenameStyle,
  CodemodeEnabledResult,
  CodemodeSetEnabledResult,
  SendPromptReason,
  NetworkProxyConfig,
  NetworkProxyStats,
  NetworkProxyStatsRange,
  NetworkProxyTestResult,
  NetworkProxyValidationResult,
  AggregationRoute,
  ProviderInstancesCorruption,
} from '@taiji/shared'
import type { SubagentEngineConfigView } from '@zhushanwen/extension-protocol'
import type { SaveAppConfigResult } from './services/app-config-store.js'
import type { AggregationRoutesReadResult } from './services/provider-config-helper.js'
import type { DirScopes } from './services/skill-dir-config.js'
import type { SessionTraceSnapshot } from './services/session/trace-sync.js'
import type { Credential } from './services/auth/auth-storage.js'
import type { IPiEngine, PiEventListener } from './services/ports/pi-engine.js'
import type { IManagedSessionView } from './services/session/types.js'
import type { DeliverySubmitResult } from './services/session/session-delivery-registry.js'
import type { OversizeAwareResult } from './services/session/session-records.js'
import type { CatalogRefreshResult } from './services/provider-catalog-refresh.js'

/**
 * pi 引擎 / 进程池 port 的权威定义在 services/ports/pi-engine.ts（D24 收尾）。
 *
 * 历史上 IRpcClient（engine 的重复定义）与 IProcessManager 都在本文件，
 * 现已迁移到 ports/。此处仅 re-export，保留 interfaces.ts 作为「跨服务 facade
 * 契约」入口的同时，避免下游大量 import 改动一次性断裂。新代码请直接从
 * services/ports/pi-engine.js 导入。
 *
 * @deprecated 从 services/ports/pi-engine.js 导入 IPiEngine / IProcessManager。
 */
export type { IPiEngine, IProcessManager } from './services/ports/pi-engine.js'

// ── IMessageBroker ────────────────────────────────────────────────

/**
 * Transport-layer message broker.
 *
 * Uses `unknown` for the WebSocket parameter to avoid coupling
 * the Service layer to the `ws` module.
 *
 * wave:perf-w09（02 文档 D1-2 / ADR-0055 7d）：`broadcast` 退化为**纯全局通道**——
 * 只服务 payload 无 sessionId 的全局消息（config.*、app.info、plugin:crashed、
 * session.forkNotice、session.handoffComplete/handoffAborted 等，见 02 文档 D5-1 排除清单）。
 * session 级 push 型消息（payload 带 sessionId）一律走 `IMessageBus.publish`
 * （services/message-bus，seq/ring/snapshot + 只推订阅该 sid 的连接），双写已收尾。
 */
export interface IMessageBroker {
  send(ws: unknown, msg: ServerMessage): void
  /** 纯全局通道：盲推所有连接。session 级消息禁止走此方法（见接口注释）。 */
  broadcast(msg: ServerMessage): void
  /** D10/P0-B: 第 5 参数从 sessionId(string) 改为 details(ErrorDetails)，sessionId 进 details.sessionId。 */
  sendError(ws: unknown, code: string, message: string, id?: string, details?: { sessionId?: string; [key: string]: unknown }): void
}

// ── IEventAdapter ─────────────────────────────────────────────────

/** Translates pi RPC events into WS protocol ServerMessages. */
export interface IEventAdapter {
  attach(client: { onEvent: (listener: PiEventListener) => (() => void) }): void
  detach(): void
}

// ── ISessionService ───────────────────────────────────────────────

/** Session create 选项（SessionService.create / SessionLifecycle.create 共用）。 */
export interface SessionCreateOptions {
  /** Launch preset id（设计文档 §4.1），绑定到新 session 并解析为 pi 启动参数。 */
  presetId?: string
  /**
   * Landing Model Chip 传入值，覆盖 preset.modelOverride。
   * 优先级（设计文档 §5.2）：Landing Chip > preset.modelOverride > 全局默认。
   */
  modelOverride?: string
  /**
   * Landing Thinking Chip 传入值，覆盖 preset.thinkingLevel。
   * 优先级（设计文档 §5.2）：Landing Chip > preset.thinkingLevel > 全局默认。
   */
  thinkingOverride?: string
  /** 归属 project id（D14 语义修正 2026-08-04）：创建时归属当前 activeProject；空 = 默认项目兜底。 */
  projectId?: string
  /**
   * create 幂等键（发现 B，session.create RPC 透传）：同 uuid 重复到达（网络重试）→
   * 返回已建 session，不重复 spawn/建号（session-lifecycle create-idempotency 登记表）。
   * 缺省 = 逐次独立创建（旧行为）。与 message.send 的 clientUuid 是互不相干的幂等键空间。
   */
  clientUuid?: string
  /** 发起来源：'user' | 'agent'。agent-managed session 标记（session-manager create 链路传入）。 */
  spawnSource?: 'user' | 'agent'
  /** 父 agent session id（spawnSource='agent' 时传入，session-manager list 按此过滤子 session）。 */
  parentAgentSessionId?: string
  /**
   * label 是否为语义性命名（需持久化到 pi session_info 且防 auto-rename 覆盖）。
   * true：handoff 承接名 / agent-managed 显式命名。false（默认）：前端派生 prompt
   * 预览名 display-only（2026-08-24 A' 修正，见 session-lifecycle persistExplicitLabel）。
   */
  persistLabel?: boolean
}

/** Session lifecycle: creation, deletion, messaging, history. */
export interface ISessionService {
  create(cwd?: string, label?: string, options?: SessionCreateOptions): Promise<SessionSummary>
  delete(sessionId: string): Promise<void>
  deleteByCwd(cwd: string): Promise<BatchDeleteResult>
  renameSession(sessionId: string, newName: string): Promise<void>
  /** 手动归类（D14 语义修正 2026-08-04）：写 session 归属 project sidecar（空 = 归回默认项目）。 */
  setProject(sessionId: string, projectId: string): Promise<void>
  /**
   * 发送 GUI / plugin 的 user message（message.send / delivery.submit 两条 RPC 共用的
   * 受理组合点：入口 touch + BeforeSend hook + 内核提交）。
   *
   * 区分：agent 的 send_to_session 跨会话文本**不走本方法**——它由
   * SessionManagerHandler.handleSend 直接提交 SessionDeliveryRegistry 的 custom payload
   * （custom_message + details 来源标注），经 registry 的 port 出站；勿按「所有消息都走
   * sessionService.sendMessage」的旧描述改造该通路（card-09-2 设计 V9）。
   *
   * images 透传给 pi prompt（message.send 的 images 字段，shared 形状 {data;base64;mimeType}）。
   * 类型组装（补 pi 私有 type:'image'）在 infra 层 RpcClient 内完成，本接口只暴露 shared 形状。
   * undefined 时不传 images，走原路径。
   *
   * clientUuid（session-occupancy-send-closure D2）：客户端幂等 id 透传给 dispatcher，
   * 拒绝广播（预检与 pi 转译两路）原样带回；正常路径不消费。
   *
   * requireCommand（plugin-header-action-modal-points D6/u5a）：插件写路径前置原子校验的
   * 命令名（可选；既有调用方不传 = 行为不变）。dispatcher 在受理段 hook 之后直连
   * client.getCommands() 校验（不走 getCommands 的 markDirty 查询语义），未命中短重试
   * （P9 定案 500ms × 6）后仍失败即拒发，回执 reason:'command-missing'——命令串永不漏进
   * 模型（E14 结构性防线）。
   *
   * receipt：内核受理回执（delivery.submit reply 消费；hook 否决或装配缺失时缺席）。
   *
   * reason 回执词表（AP-4）：受理段实际产出 'command-missing' | 'hook-blocked'（投递
   * 内核「排队取代拒绝」后拒绝路径已退役）；词表单点 = shared SendPromptReason（D4-6
   * 收敛，busy/compacting/bash 退役值已删——收窄裁决见 shared 定义处），跨包 import
   * 消费；既有布尔消费方按字段兼容不受影响。
   */
  sendMessage(
    sessionId: string,
    content: string,
    images?: Array<{ data: string; mimeType: string }>,
    clientUuid?: string,
    requireCommand?: string,
    /** 投递意图（B1：'after-run' = followUp 延展；缺省 = 内核缺省 steer 语义） */
    intent?: 'interrupt-at-turn-boundary' | 'after-run',
  ): Promise<{
    blocked: boolean
    rejected?: boolean
    receipt?: DeliverySubmitResult
    reason?: SendPromptReason
  }>

  /**
   * 清除 session 终态 sidecar（persistSessionOutcome 的对称操作）：新回合受理成功后调用，
   * 使跨回合新终态不被上一回合的第一终态优先检查拦截（dmg-r1-1 跨回合终态放行）。
   * 受理点两处（GUI 与 agent 两条生产通路同一写入口）：
   * message-dispatcher.runAcceptance（GUI 通路，经 IDispatcherSessionOps 同名方法）与
   * session-manager-handler.handleSend（agent send_to_session 通路，经本接口）。
   */
  clearSessionOutcome(sessionId: string): void

  // [HISTORICAL] sendSubagentMessage 已删除（composer 四符号设计 D2，marker 半成品通道废弃）：
  // 定向消息改走 subagentAction(message/start) 直达 subagent。
  // source：session_manager abort 工具通路的分型传参（唯一非缺省调用点 =
  // session-manager-handler abort 分支——agent 发起的 abort 不是用户操作，终态写
  // 区分性文案；缺省 undefined = 用户语义不变）。
  abort(sessionId: string, source?: 'agent'): Promise<void>
  /** 强制退出卡死 session（sidebar 右键入口，杀 pi 进程 + stopped 收敛）。 */
  forceQuit(sessionId: string): Promise<void>
  /**
   * 直接执行 bash 命令（pi bash RPC，不经 LLM turn）。
   *
   * 返回 bash 投递回执（执行状态的权威判定，dmg-r1-2）：
   * status='started' = 已开跑未收尾（超时置孤儿仍在执行）/'settled' = 已执行并收尾
   * （成功或失败终态已广播，失败原因在 error）/'rejected' = 未执行（busy 预检 / 空命令 /
   * restore 失败）。transport 层把它翻译进 message.status reply，消费方据此决定是否恢复
   * `!command` 草稿（不依赖推送帧是否到达）。
   * excludeFromContext 透传给 pi bash RPC（控制是否进 LLM 上下文）。
   */
  sendBash(sessionId: string, command: string, excludeFromContext?: boolean): Promise<{ status: 'started' | 'settled' | 'rejected'; error?: string }>
  /**
   * 取消进行中的 bash 执行（pi abort_bash）。
   *
   * 返回 sent = abort_bash RPC 是否发出且 pi 确认（P6 断言④回执真实化）：
   * 检查短路（无 bash 在跑且无孤儿标记）或发送失败均为 false，调用方不得据此回 aborted。
   */
  abortBash(sessionId: string): Promise<{ sent: boolean }>
  switchModel(sessionId: string, provider: string, modelId: string): Promise<string>
  /**
   * 手动触发后台压缩（C2 /compact 后台化）：经内部命令 `/__taiji_compact__` 送达
   * smart-context 扩展的后台管理器（互斥/门控在扩展侧判定），fire-and-forget 不等待
   * 压缩全程——本方法只承载「指令已送达 pi」的受理语义，压缩完成事实经落盘信号链
   * （分界行）与完成通知到达。customInstructions percent 编码后拼进命令 args（扩展侧
   * 解码，编码为传输细节）。
   *
   * 失败语义：session 无活跃 pi 进程时抛（调用方 error envelope）；命令投递后的扩展侧
   * 结果（启动成功/进行中幂等/门控拒绝）不经本方法返回——分别经 renderer 受理提示、
   * smart-context 通知通道到达。
   */
  compactBackground(sessionId: string, customInstructions?: string): Promise<void>
  /**
   * 拉取 session 历史（缓存增量三分支重建 + 双预算窗口，crash-resilience §3.3 D4）。
   * truncated=true 表示窗口外仍有历史；loadedTurns=本次返回的完整 turn 数；
   * totalTurnsEstimate=turn 总数估计（全量重建路径精确，窗口截断路径为下界）。
   * [u6] query 可选（crash-resilience §3.3 D4 中期分页协议）：cursor=turn 边界锚点
   * entryId（返回锚点之前的最近窗口，活跃/离线两路径共用语义）；limitTurns/maxBytes
   * 覆盖默认预算（缺省回落 HISTORY_BUDGET）。cursor 未命中返回空页 + truncated=false
   * （翻页到头，不报错）。
   */
  getHistory(sessionId: string, query?: { cursor?: string; limitTurns?: number; maxBytes?: number }): Promise<{ messages: Message[]; truncated: boolean; loadedTurns: number; totalTurnsEstimate: number }>
  /**
   * 获取 session 派生的 subagent 列表（从主 session JSONL 的 subagent toolCall/toolResult 提取）。
   * 纯磁盘读取，不依赖 pi 进程活跃。文件不存在或无 subagent 调用时返回空数组。
   * [RT-4#8] 返回结构化结果：oversize=true（文件 >32MB 预检阈值）时 records 恒空——
   * 「列表不可用」与「无 subagent」显式分形（reply 透传 oversize 供面板降级提示）。
   */
  getSubagents(sessionId: string): Promise<OversizeAwareResult<SubagentRecord>>
  /**
   * 获取 subagent 的对话流历史（直读 subagent JSONL，复用 convertPiHistory 转换）。
   * subagentId 对应 SubagentRecord.subagentId，从 getSubagents 结果中查找 sessionFile 路径。
   * 文件超 READ_PRECHECK_MAX_BYTES 预检（crash-resilience §3.3 D5①）时返回最近
   * 预算窗口 + truncated 标记（不拒绝）。
   */
  getSubagentHistory(sessionId: string, subagentId: string): Promise<{ messages: Message[]; truncated: boolean }>
  /**
   * 运行中 subagent 流状态只读快照（B2 subagent-stream-chunk §4.1，session.getSubagentStreamState
   * RPC 后端）。found=false = 该 record 当前无进行中流（未开始 / 已定稿 / 无在管 tee），
   * 此时 msgSeq/lastDeltaSeq 恒 0、lines 恒空数组——协议合法回执，非错误（无独立错误码
   * 词表）。同步内存读（SubagentTee 三元组单次读出，构造性一致无锁）。
   */
  getSubagentStreamState(sessionId: string, recordId: string): ServerMessageMap['session.getSubagentStreamState']
  /**
   * [U7] 子代理引擎配置视图（engines.json 动态引擎列表 + config.json defaultEngine 合成）。
   * 纯磁盘读取，不依赖 pi 进程活跃；engines.json 缺失/损坏时 engines 兜底 ['pi']。
   */
  getSubagentEngineConfig(): Promise<SubagentEngineConfigView>
  /**
   * [U7] 设置全局默认子代理引擎（读改写 config.json defaultEngine，保留其他字段，
   * tmp+rename 原子写）。engineId 不在 engines.json 清单内时 throw（防写坏配置）。
   * 生效时机：新 session（extension 在 session_start 读 config——与模型配置同节奏）。
   */
  setSubagentDefaultEngine(engineId: string): Promise<void>
  /**
   * engine-provider-unification D5：设置 per-engine 默认模型偏好（读改写 config.json
   * engineDefaults 键，与 setSubagentDefaultEngine 同锁原子写）。modelRef 不在该引擎
   * 模型清单内时 throw（防写坏配置）。生效时机：下次派发（派发时点直读，活跃 session
   * 保存即生效——设计 D6）。
   */
  setSubagentEngineDefaultModel(engineId: string, modelRef: string): Promise<void>
  /**
   * 获取 session 派生的 workflow 列表（从主 session JSONL 的 workflow-state-link 提取）。
   * 纯磁盘读取，不依赖 pi 进程活跃。文件不存在或无 workflow 调用时返回空数组。
   * [RT-4#8] 返回结构化结果：语义同 getSubagents（oversize=true 时列表不可用）。
   */
  getWorkflows(sessionId: string): Promise<OversizeAwareResult<WorkflowRunRecord>>
  /**
   * 获取 session 的 plan 模式状态派生视图（plan 模式重设计 D1⑥ 冷路径，session.getPlanState
   * RPC 后端）。纯磁盘读取（主 session JSONL 最后一条 plan-state entry → scanPlanStateEntries
   * 派生，与 live 路径同一份派生代码），不依赖 pi 进程活跃；「从未进过 plan」形态归一
   * 「未激活」缺省 View（reply 契约 planState 无 null 域）。
   */
  getPlanState(sessionId: string): Promise<PlanStateView>
  /**
   * 获取 workflow 内 agent call 的对话流历史。
   * agentCallSessionId 是 trace[].sessionId（pi session ID），按 sessionId 全局查找 JSONL。
   */
  getAgentCallHistory(sessionId: string, agentCallSessionId: string): Promise<{ messages: Message[]; truncated: boolean }>
  /**
   * 解析 agent call 对话流 JSONL 绝对路径（与 getAgentCallHistory 共用 record 查找路径
   * ——subagentId → record.sessionFile，见 session-records.ts）。
   * 找不到返回空串（展示型功能，不 throw）。
   */
  getAgentCallFilePath(sessionId: string, agentCallSessionId: string): Promise<string>
  /** 触发 workflow 生命周期操作（abort / resume，经扩展 slash command，不经 LLM） */
  workflowAction(sessionId: string, action: 'abort' | 'resume', runId: string): Promise<void>
  /**
   * 拉取 session trace journal 快照（session-trace design D4 数据通路 A1）。
   *
   * 路由：活跃 session 走 pi get_entries RPC（权威解析）+ 文件首行补 header；非活跃/
   * RPC 失败降级走 JSONL+sidecar 文件直读（core parse-jsonl 容错）；未落盘返回
   * source='empty' 空态标记。同时建立增量路径 since 基线（活跃路径）。供 renderer
   * Trace 视图打开时全量拉取（session.getTraceEntries → reply session.traceEntries）。
   */
  getTraceEntries(sessionId: string): Promise<SessionTraceSnapshot>
  /**
   * 现取当前 system prompt（session-trace design §3.1 失败路径 / D2）：经常驻扩展
   * /__taiji_get_system_prompt__ 命令写 taiji:current-system-prompt custom entry，单次
   * get_entries(since) 拉取后提取返回。仅活跃 session 可用（非活跃无 pi 进程）。
   * @throws code=session_not_active / session_busy / fetch_current_prompt_failed
   */
  fetchCurrentSystemPrompt(sessionId: string): Promise<ServerMessageMap['session.currentSystemPrompt']>
  /**
   * 增量路径补充拉取（session-trace A33）：触发事件（message_end/compaction_end/agent_settled/
   * entry_appended）或 lifecycle RPC（set_model/set_thinking_level）成功后调用。
   * get_entries(since=上次 leafId) 拉 delta → 广播 session.traceEntryAppended（含
   * sessionId）；无基线（trace 未打开过）/无活跃 client 时 no-op。fire-and-forget 安全。
   */
  syncTraceEntries(sessionId: string, trigger: string): void
  /**
   * subagent 生命周期/定向消息操作（经扩展 /subagents 命令，不经 LLM；对称 workflowAction）。
   * 字段按 action 取用：cancel 用 subagentId，message 用 subagentId+text，start 用 slug+task。
   * text/task 的换行经 encodeDirectiveText 编码为字面 \n（extension 侧 decodeNewlineEscapes 互逆还原）。
   */
  subagentAction(sessionId: string, action: 'cancel' | 'message' | 'start', params: { subagentId?: string; text?: string; slug?: string; task?: string }): Promise<void>
  /**
   * 退出 plan 模式（PlanModeBar 确认 Popover 后；D5/E9/E10）：ensureActive 自动恢复 +
   * client.prompt('/plan abort') 直发 + 挂起审批失效回调上抛。编排语义见
   * SessionService.abortPlan；失效链消费（runtime pending 摘除 + 失效帧广播）经
   * setOnPlanAborted 注入，单一出口在 transport 层。
   */
  abortPlan(sessionId: string): Promise<void>
  /** 查询 session 的扩展命令（pi getCommands）。纯查询无副作用，用于 renderer 主动拉取。 */
  getCommands(sessionId: string): Promise<Array<{ name: string; description?: string; source: string }>>
  /**
   * 拉取 session 上下文用量（pi getSessionStats → contextUsage）。
   * contextUsage.tokens=null（compaction 后未跑新 turn）或 session 未激活时返回 null。
   * usagePercent 可选（无值 = 字段缺省，[RT-4#7] 无值纪律：pi percent=null 不折 0）。
   * 用于 renderer 切 session 后主动拉取（修复 broadcast 与订阅时序竞争）。
   */
  fetchContext(sessionId: string): Promise<{ inputTokens: number; contextLimit: number; usagePercent?: number } | null>
  /** 活跃 session id 列表（含公共 session）。供 SkillRegistry 计算 skill 变更广播的 affectedSessionIds。 */
  getActiveSessionIds(): string[]
  /** 取 session 的 cwd（未激活/不存在返回 undefined）。供 SkillRegistry 按项目 skill 变更定位受影响 session。 */
  getSessionCwd(sessionId: string): string | undefined
  restoreSession(sessionId: string): Promise<SessionSummary>
  /**
   * Fork session：从 srcSessionId 截断到 fromPiEntryId，创建新 session（独立 pi 进程）。
   * runtime 读源 JSONL 按树回溯截断，写新文件后 switch_session 加载。源 session 不受影响。
   */
  forkSession(
    srcSessionId: string,
    fromPiEntryId: string | undefined,
    includeFrom: boolean,
    label?: string,
    opts?: {
      fromMessageTimestamp?: number
      fromMessageRole?: string
      /** Staging Mode（ADR-0056）：composer 暂存的模型覆盖，优先于源 preset.modelOverride。 */
      modelOverride?: string
      /** Staging Mode（ADR-0056）：composer 暂存的思考等级覆盖，优先于源 preset.thinkingLevel。 */
      thinkingOverride?: string
    },
  ): Promise<SessionSummary>
  hasActiveSession(sessionId: string): boolean
  /** 会话在场判定（[prune A1-3]）：lifecycle 在册 ∨ 磁盘扫描可发现；未知 / 已销毁 id = false。 */
  sessionExists?(sessionId: string): boolean
  getSummary(sessionId: string): SessionSummary | undefined
  /**
   * 取活跃 session 的运行时状态视图（occupancy 四维 / lastActiveAt 等可写字段；
   * 未激活/不存在返回 undefined）。isGenerating 等忙闲判定从 occupancy 派生
   * （chat-flow-consistency D1 派生布尔已删，读口 = types.ts isGeneratingTurn）。
   * sd-u5 起 delivery 装配经此读 isIdle 判定标志；字段可写语义见 IManagedSessionView 注释。
   */
  getSession(sessionId: string): IManagedSessionView | undefined
  /**
   * W10：取最近 inputTokens——usage 实例快照派生（唯一数据源 = get_session_stats，旧缓存直写已删）。
   * [RT-4#7] 无快照返回 null（对齐 context.update 无值占位帧语义：字段缺失 = 无值，0 仅表真值）。
   */
  getInputTokens(sessionId: string): number | null
  /**
   * 处理 context.update（pi agent_end/turn_end 推 inputTokens + totalTokens）。session 级状态单一 owner：
   * W12 起事件只做 usage 实例失效（markDirty + 防抖重新拉取 get_session_stats），发布归
   * 快照应用后的挂钩（payload 全字段来自实例快照；W18 起 resolver 窗口重算链已删）。
   * index.ts onContextUpdate 仅调本方法。W10：事件参数不再直写 session 缓存
   * （totalTokens 与 inputTokens 同值，tokenCount 由 usage 实例快照派生）。
   */
  applyContextUpdate(sessionId: string, inputTokens: number, totalTokens?: number): void
  /**
   * W18（data-source-governance P3.1）：自描述 record entry（subagent-record /
   * workflow-record）失效信号唯一入口（interpreter 经组合根注入；entry_appended 主信号
   * + subagent/workflow 事件兜底信号汇于此）。只做失效（防抖调度），事件 payload 不进
   * 数据缓存——数据写路径唯一 = journal 派生视图重算（applyEntryBatch 双源单点合并，
   * session-records 同口径）。
   */
  invalidateRecordEntries(sessionId: string, customType: string): void
  /**
   * [reload-closeout D2]：送达水位对账入口（agent_settled 路径；interpreter 经组合根注入）。
   * 重跑 fetch→merge→publish 管线，发布门 = 已发布快照水位——检查/发布门处（hasSession
   * 瞬态 false / bus 未注入）曾丢的帧下轮触发必补发，稳态零帧。
   */
  reconcileRecordEntries(sessionId: string): void
  /**
   * W10：取 session 当前 usagePercent——usage 实例快照派生（pi 权威 percent 派生视图）。
   * [RT-4#7] 无快照返回 null（语义对齐 getInputTokens：无值 ≠ 0%）。
   */
  getUsagePercent(sessionId: string): number | null
  /** Get the underlying RpcClient for direct command sending (e.g., extension responses). */
  getRpcClient(sessionId: string): IPiEngine | undefined

  /**
   * 系统信令入口公开委托（MessageDispatcher.sendSystemCommand 同一实现；旁路契约
   * 见该方法的分流 D1 文档——不经 hook / 不经内核，fail-closed 探测）。
   * 消费方 = revoke-orchestrator（deps 注入形态）。
   */
  sendSystemCommand(sessionId: string, commandLine: string, requireCommand?: string): Promise<{
    kind: 'sent' | 'extension-missing' | 'pi-reclaimed' | 'error'
    message?: string
  }>

  /**
   * Ensure a session is active (has a running pi process). If not, auto-restore it.
   * @returns The active pi engine handle
   * @throws if restore fails or session not found
   */
  ensureActive(sessionId: string): Promise<IPiEngine>

  /**
   * session.list 通用查询（W4b，设计 §3.3.1）：按 surface / mainSessionId 过滤的派生分组
   * 列表（btw 线进通用列表的读取入口；过滤维度只存在于本查询——config.sessions 是无参
   * 全量查询 + 全量广播双用消息）。实现在 SessionService（session-list-query.ts），
   * 纯内存派生，不依赖 pi 进程活跃。
   *
   * 可选成员形态：transport 消费方（session-message-handler ctx 交集）按 optional 登记，
   * 缺省仅出现在测试最小 mock 中，case 内判空走 session_list_unsupported 防御分支
   * ——与 ctx 侧 getPlanState 同一套登记惯例。
   */
  listSessions?(query: { surface?: SessionSurface; mainSessionId?: string }): SessionGroup[]

  listPersistedSessions(): SessionGroup[]
  destroyAll(): Promise<void>

  /** 注册 onBeforeSendMessage hook，由 PluginService 调用（可阻止发送或改写内容） */
  setSendMessageHook(hook: (sessionId: string, content: string) => Promise<{ blocked: boolean; reason?: string; modifiedContent?: string } | null>): void
  /** S3-W2：注册 session 创建回调（PluginService 绑插件 session 事件注册表投递） */
  setOnSessionCreated(handler: (summary: SessionSummary) => void): void
  /**
   * S3-W2：注册 session 销毁回调（触发点 removeSessionEntry，全部删除路径汇聚处：
   * 主动删 / 进程退出 / restore 清场）。D6a：追加式注册（回调列表），多方共存互不覆盖
   *（PluginService didDestroy 投递 + server 的挂起 UI 请求汇聚清理），单 handler 异常被隔离。
   */
  setOnSessionDestroyed(handler: (summary: SessionSummary) => void): void
  /**
   * [plugin-header-action-modal-points AP-4/u5a] 注册 session 激活回调（relay ③ 注册侧）：
   * transport 层 session.switch 成功（含自动 restore 分支）经 notifySessionActivated 触发，
   * PluginService 转发到激活订阅注册表定向投递 didActivate。**追加式回调列表**（D6a 同款，
   * 显式禁 setOnSessionCreated 式单槽——单槽二次注册会覆盖，丢投递）。
   */
  onSessionActivated(handler: (summary: SessionSummary) => void): void
  /**
   * [plugin-header-action-modal-points AP-4/u5a] session 激活通知（relay ②，唯一触发点 =
   * session-message-handler 的 switch 成功分支）。回调逐个隔离异常（notifySessionCreated
   * 同款），不阻断 switch 主流程。
   */
  notifySessionActivated(summary: SessionSummary): void

  /** 注册 plan 退出失效回调（abortPlan prompt 成功后上抛；server.ts setServices 注册，失效链消费单一出口在 transport 层） */
  setOnPlanAborted(handler: (sessionId: string) => void): void
  /** Set thinking level for a session's pi subprocess. Returns pi-effective level (P3: pi clamps unsupported levels). */
  setThinkingLevel(sessionId: string, level: string): Promise<string>
  // [MF-1-8 退役] steerMessage / followUpMessage 已删除：renderer/core 消费方经
  // delivery.submit 统一提交（u3b），协议侧 message.steer / message.follow_up 条目随
  // runtime transport 路由 + dispatcher 转发路径删除同批退役（u5a 退役条件兑现）。

  // ── wave:runtime-patch ipc-converge-a3 W2：业务持久化写（从 main IPC 迁 WS，安全校验原样搬 TC3）──
  /** 写入粘贴截图（base64→attachments/tmpdir）。安全校验：mimeType image/* + 20MB 上限 + name sanitize */
  writeImage(sessionId: string, base64: string, mimeType: string, name: string): Promise<{ path: string; fileName: string; displayName: string; id: string; persisted: boolean }>
  /** 迁移 tmpdir 图片到 attachments 持久化目录。安全校验：fromPath 白名单（tmpdir/attachments） */
  migrateImage(fromPath: string, sessionId: string, fileName: string): Promise<{ path: string }>
  /** 追加/覆盖 segments.json sidecar（atomic 写，同 clientUuid 覆盖） */
  writeSegmentsMetadata(sessionId: string, entry: SegmentsMetadataEntry): Promise<{ evicted: number }>
  /** 删除 attachments 附件文件（mobile 债务 W2）。fileName 结构校验 + sidecar 引用裁决在 attachment-store；removed=false 是裁决不抛错，抛错仅校验失败/trash 失败 */
  removeAttachment(sessionId: string, fileName: string): Promise<{ removed: boolean; reason?: 'referenced' | 'not_found' | 'unverifiable' }>
  /**
   * M3：标记源 session 已交接给新 session（内存写 handedOffTo + 磁盘写 handoff_marker）。
   * HandoffService 消费（绑具体类）。仅 active session 生效；非 active 源 session 按
   * no-op 处理（见具体类 docstring）。S2 自内部协议迁入（迁移非新增，设计 D2①）。
   */
  markHandedOff(srcSessionId: string, newSessionId: string): void
}

// ── IConfigService ────────────────────────────────────────────────

/** Provider / Skill / Agent CRUD and tool permissions. */
export interface IConfigService {
  listProviders(): ProviderInfo[]
  /** 远程模型目录按需刷新（settings-provider 页进入时触发，fail-safe）。 */
  refreshProviderCatalogs(): Promise<CatalogRefreshResult>
  /**
   * taiji 远程配置拉取 + 两域同步（remote-config 域 1 provider 清单 + 域 2 quota-fetchers；
   * 进设置页与启动延迟触发，checkedAt 4h 节流在 fetch 层内建）。
   * 返回实际发生模型合并写盘的 provider 列表（空 = 失败/无变化/无同步对象）。
   */
  refreshRemoteProviders(): Promise<{ updatedProviders: string[] }>
  /** 列出内置 provider 模板（wave 2，import generated JSON，无参只读）。 */
  listBuiltinProviders(): BuiltinProviderTemplate[]
  /**
   * 环境变量检测（I3，wave-env-check）：检查 runtime process.env 中指定变量是否已设置。
   * 安全红线：只返回布尔不返回值（env 值可能含凭证，不能泄露到前端）。names 去重。
   */
  checkEnvVars(names: string[]): Record<string, boolean>
  getDefaultModel(): { provider: ProviderId; modelId: string } | null
  setDefaultModel(provider: string, modelId: string): void
  /**
   * 新建 / 更新 provider（通用写通道：凭据落 auth.json / models.json）。
   * providerId 已被 provider 实例占用时拒绝（code instance_id_occupied，零文件变更）：
   * 通用通道按 id 写同 id 条目会遮蔽实例凭据（显示 ≠ 生效），实例字段改走
   * updateProviderInstance。
   */
  setProvider(providerId: string, data: {
    name?: string
    type?: string
    apiKey?: string
    authMethod?: 'api_key' | 'oauth' | 'env_var' | 'ambient'
    baseUrl?: string
    models?: Array<string | { id: string; name?: string; contextWindow?: number; input?: Array<'text' | 'image'>; thinkingLevelMap?: Record<string, string | null> }>
    enabled?: boolean
  }): Promise<{ newDefault?: { provider: ProviderId; modelId: string }; quotaAutoEnabled?: boolean }>
  /**
   * 切换 provider 启用状态（wave3 IF2）——写 enabledModels 白名单。
   *
   * enabled=true: 若 enabledModels 非空加 `<id>/*`；空时 no-op（CL1）。
   * enabled=false: 移除所有 `<id>/*`/`<id>/<model>` pattern；边界3 空时 delete 字段（CL2）；
   *   边界2 若 defaultModel 承载该 provider 重选并返回 newDefault。
   *
   * @returns 触发 defaultModel 重选时含 newDefault；否则空对象。
   */
  toggleProviderEnabled(providerId: string, enabled: boolean): { newDefault?: { provider: ProviderId; modelId: string } }
  /**
   * 按体系移除 provider（wave4 IF3）——catalog 清凭据/override/残留（不删 pi catalog 定义），
   * custom 删 models.json 条目 + 清残留。renderer 传 ProviderInfo.kind（CL1）。
   *
   * @returns custom 分支透传 configStore.removeProvider 的 newDefault（default 承载被删 provider 时重选）；
   *          catalog 分支透传 removeProvider 的 newDefault（override 承载 default 时重选 default + mutate settings.json）。
   */
  removeProviderByKind(providerId: string, kind: 'catalog' | 'custom'): Promise<{ removed: boolean; newDefault?: { provider: ProviderId; modelId: string } }>
  deleteProvider(providerId: string): Promise<{ removed: boolean; newDefault?: { provider: ProviderId; modelId: string } }>
  /**
   * 创建 provider 实例（provider-instances 设计；config.providerInstances.create）。
   * id 由 runtime 三源占用判定自动生成（无 id 入参），返回实际 id；结构化拒绝
   * （ok:false）零文件变更，handler 经 sendError 透传原因。
   */
  createProviderInstance(input: {
    instanceOf: ProviderId
    apiKey?: string
    name?: string
    baseUrl?: string
    headers?: Record<string, string>
    authHeader?: boolean
  }): Promise<{ ok: true; id: string } | { ok: false; code: string; reason: string }>
  /** 更新实例字段（name/baseUrl/apiKey/headers/authHeader；id/instanceOf 不可变）。 */
  updateProviderInstance(providerId: string, patch: {
    name?: string
    baseUrl?: string
    apiKey?: string
    headers?: Record<string, string>
    authHeader?: boolean
  }): Promise<{ ok: true; id: string } | { ok: false; code: string; reason: string }>
  /** 删除实例（删除链 8 步单点编排；newDefault = default 承载被删实例时显式重选）。 */
  deleteProviderInstance(providerId: string): Promise<{ removed: boolean; newDefault?: { provider: ProviderId; modelId: string } }>
  /**
   * 启停实例（R1：写 enabled 字段，注册层过滤，不删定义与凭据）。停用的是 default 承载
   * 实例且重选出新默认时带 newDefault（handler 据此广播 config.defaults，不读盘）。
   */
  setProviderInstanceEnabled(providerId: string, enabled: boolean): Promise<
    | ({ ok: true; id: string } & { newDefault?: { provider: ProviderId; modelId: string } })
    | { ok: false; code: string; reason: string }
  >
  /**
   * provider-instances.json 是否处于降级态（R6 fail-visible：损坏或不可读，原位保留不清空
   * 不隔离）。随 config.providers RPC 下发 UI（字段名 instancesCorrupted，与 corrupted 语义
   * 分界见协议帧注释）。
   */
  isInstancesStoreCorrupted(): boolean
  /**
   * 实例文件降级态的定位信息（config.providers 帧 instancesCorruption：文件路径 + 原因 +
   * 恢复指引，设置页损坏提示的数据源）。正常态 = null。可选成员：只读替身未实现时帧里
   * 只有 instancesCorrupted 布尔标记，设置页回落不带定位的通用文案。
   */
  instancesStoreCorruption?(): ProviderInstancesCorruption | null
  getProvider(providerId: string): { apiKey?: string; name?: string; type?: string; baseUrl?: string; models?: unknown[]; enabled?: boolean } | undefined
  /**
   * models.json 是否处于损坏降级态（M4/RT-3#4）：原位文件已隔离、providers 读回空骨架。
   * 随 config.providers RPC 下发 UI（字段名 corrupted）。
   */
  isModelsStoreCorrupted(): boolean
  /**
   * 写入工具权限（config.json.toolPermissions）。config.json 损坏降级态下拒绝空骨架覆写，
   * 返回 {ok:false, code:'app_config_corrupted', error}（M4/RT-7#1）——RPC 层须透传 sendError。
   */
  updateToolPermissions(permissions: Record<string, string>): SaveAppConfigResult
  // ── Skill/Agent 加载路径（ADR-0021 §1 discovery.json v2 SSOT）──
  /** 覆盖 skill 路径（SkillDirConfig[] 带 scope，按 scope 分发写 projectPaths/globalPaths）。写 discovery.json + 派生视图 settings.json。 */
  setSkillDirs(dirs: SkillDirConfig[]): void
  /** 读取 skill 合并路径（project ∪ global 去重，项目在前）。 */
  getSkillDirs(): string[]
  /** 读取 skill 的 v2 分 scope 结构（projectPaths / globalPaths）。 */
  getSkillPathScopes(): DirScopes
  /** 覆盖 agent 路径（SkillDirConfig[] 带 scope）。写 discovery.json。 */
  setAgentDirs(dirs: SkillDirConfig[]): void
  /** 读取 agent 合并路径（project ∪ global 去重，项目在前）。 */
  getAgentDirs(): string[]
  /** 读取 agent 的 v2 分 scope 结构（projectPaths / globalPaths）。 */
  getAgentPathScopes(): DirScopes
  /** 覆盖 extension 路径（SkillDirConfig[] 带 scope）。写 discovery.json。 */
  setExtensionDirs(dirs: SkillDirConfig[]): void
  /** 读取 extension 合并路径（project ∪ global 去重，项目在前）。 */
  getExtensionDirs(): string[]
  /** 读取 extension 的 v2 分 scope 结构（projectPaths / globalPaths）。 */
  getExtensionPathScopes(): DirScopes
  /** 一次性迁移：settings.json.skills → discovery.json（首启用，幂等）。 */
  migrateSettingsSkillsToDiscovery(): void
  loadSkills(projectRoot: string): SkillInfo[]
  saveSkills(projectRoot: string, skills: SkillInfo[]): void
  /**
   * @deprecated ADR-0021 §5：config.setSkill RPC 的兼容期服务端实现（core config.setSkill
   * 发送方仍在）。实做 = 按 skill.sourcePath 把目录并入 discovery.json skillPaths（非 no-op）。
   * 目录级模型的正规入口 = setSkillDirs。
   */
  upsertSkill(skill: SkillInfo): void
  /**
   * @deprecated ADR-0021 §5：config.deleteSkill RPC 的兼容期服务端实现（core config.deleteSkill
   * 发送方仍在）。实做 = 从 discovery.json skillPaths 移除 skill 所在目录（非 no-op）。
   * 目录级模型的正规入口 = setSkillDirs。
   */
  deleteSkill(skillId: string): void
  loadAgents(projectRoot: string): AgentInfo[]
  saveAgents(projectRoot: string, agents: AgentInfo[]): void
  /**
   * @deprecated ADR-0021 §5：config.setAgent RPC 的兼容期服务端实现（core config.setAgent
   * 发送方仍在）。实做 = 写 .md agent 文件（非 no-op）。目录级模型的正规入口 = setAgentDirs。
   */
  upsertAgent(agent: AgentInfo): void
  /**
   * @deprecated ADR-0021 §5：config.deleteAgent RPC 的兼容期服务端实现（core config.deleteAgent
   * 发送方仍在）。实做 = 删 .md agent 文件（非 no-op）。目录级模型的正规入口 = setAgentDirs。
   */
  deleteAgent(agentId: string): void
  scanSkills(sources: string[], existingIds: Set<string>): ScannedSkillInfo[]
  scanAgents(sources: string[], existingIds: Set<string>): ScannedAgentInfo[]
  /**
   * 检测本机其他 agent（Claude/Codex/Pi/ZCode）的 skill/agent 配置目录（W1 迁移功能）。
   * 只读检测，不读文件内容；返回每个源的安装状态 + 资源计数。
   */
  detectSources(): SourceDetectResult[]
  /**
   * W2 迁移：预览从其他 agent 源导入的 provider 列表（脱敏，不含 apiKey 值）。
   *
   * 安全红线（DM1）：返回的 ProviderImportPreview 只含 apiKeyExtracted 布尔，**不含 apiKey 明文**。
   * 完整配置（含 apiKey 明文）暂存在 runtime 内存缓存（5min TTL），由 applyImportProviders 消费。
   *
   * @param source 迁移源（pi/zcode/codex/claude）。
   * @returns 成功 { importId, preview }；源未安装 { error: { code: 'SOURCE_NOT_INSTALLED', message } }。
   *          importId 供 applyImportProviders 第二步使用。
   */
  previewImportProviders(source: ProviderSource): { importId: string; preview: ProviderImportPreview } | { error: { code: string; message: string } }
  /**
   * W2 迁移：应用导入（写入 models.json）。从缓存取完整配置 → 剥离 _ 元数据 → 逐个 upsertProvider。
   *
   * apply 成功后立即删缓存（一次性，防 importId 复用）。apply 时再次查冲突（preview 后 models.json 可能被改），
   * 同名 provider 标 skipped（不覆写）。
   *
   * coding-plan 额度显示自动开启（导入即默认同意）：本次真实落盘（imported）且命中 api-key 类
   * QuotaPreset、凭证为明文的条目，写 providers.json extras quota { enabled: true, fetcher }
   * ——浮层 coding-plan 区即刻显示；用户可在设置里关闭。cookie 类（mimo/opencode-go）与
   * env/command 占位凭证不自动开启（查询条件不齐备），需手动配置。
   *
   * @param importId previewImportProviders 返回的 importId。
   * @param selectedIds 用户勾选导入的 provider id 列表（对应源里的 provider 名）。
   * @returns 成功 { result }；缓存过期/不存在 { error: { code: 'PREVIEW_EXPIRED', message } }。
   */
  applyImportProviders(importId: string, selectedIds: string[]): Promise<{ result: ProviderImportResult } | { error: { code: string; message: string } }>
  /** pi agent 配置目录（settings.json/agents/skills 所在地）。 */
  getPiAgentDir(): string
  /** taiji 配置根目录（~/.taiji/，plugins/session-data 所在地）。 */
  getConfigDir(): string
  // ── System prompt config（FR-6/FR-7，ADR-0044）──
  /** 读取 system-prompt.json。损坏时 corrupted=true 且返回默认配置。 */
  getSystemPromptConfig(): { config: SystemPromptConfig; corrupted: boolean }
  /** 写入 system-prompt.json。replace.prompt 超长（>SYSTEM_PROMPT_MAX_LENGTH）返回 ok:false + error，不写盘。 */
  setSystemPromptConfig(config: SystemPromptConfig): { ok: boolean; error?: string }
  /** 返回当前生效的替换提示词（replace.enabled && prompt 非空白时），否则 undefined。rpc-client spawn 时透传。 */
  getReplaceSystemPrompt(): string | undefined
  // ── Terminal config（Phase 6 settings）──
  /** 读取 terminal.json。损坏时 corrupted=true 且返回默认配置。 */
  getTerminalConfig(): { config: TerminalConfig; corrupted: boolean }
  /** 写入 terminal.json。校验失败返回 ok:false + error，不写盘。 */
  setTerminalConfig(config: TerminalConfig): { ok: boolean; error?: string }
  // ── 调用计数刷新阈值（quota-call-refresh §G4 settings）──
  /** 读取 quota-call-refresh.json。损坏/越界时 corrupted=true 且返回缺省阈值。 */
  getQuotaCallRefreshConfig(): { config: QuotaCallRefreshConfig; corrupted: boolean }
  /** 写入 quota-call-refresh.json。threshold 非正整数或越界返回 ok:false + error，不写盘。 */
  setQuotaCallRefreshConfig(config: QuotaCallRefreshConfig): { ok: boolean; error?: string }
  // ── LLM retry config（llm-retry-settings 设计，经 ILlmRetrySettings port）──
  /** 读 pi settings.json retry 域：缺省键合并为 pi 默认值 + configured 标记（D7）。 */
  getRetryConfig(): { config: LlmRetryConfig; configured: boolean }
  /** 写 retry 域：D8 全量校验失败返回 ok:false + error 不落盘；成功 D3 嵌套键级 merge。 */
  setRetryConfig(config: LlmRetryConfig): { ok: boolean; error?: string }
  // ── Codemode 开关（codemode 设计 D1/A1，经 ICodemodeSettings port）──
  /** 读 codemode 开关激活态：settings.json 损坏时错误态经 corruption 返回（enabled 恒 false）。 */
  getCodemodeEnabled(): CodemodeEnabledResult
  /** 写 codemode 开关（defaultTools 增量条目）：损坏拒入 ok:false 信封（含路径与隔离副本提示）。 */
  setCodemodeEnabled(enabled: boolean): CodemodeSetEnabledResult
  // ── Worktree config（git-cwt-anywhere）──
  /** 读取 worktree 根目录（config.json.worktreeRootDir），默认 '~/worktrees'。 */
  getWorktreeRootDir(): string
  /** 写入 worktree 根目录到 config.json.worktreeRootDir。config.json 损坏降级态返回 {ok:false}（不写盘）。 */
  setWorktreeRootDir(dir: string): SaveAppConfigResult
  /** 读取 setup 脚本路径（config.json.setupScript），默认 'custom-hooks/setup-worktree.sh'。 */
  getSetupScript(): string
  /** 写入 setup 脚本路径到 config.json.setupScript。config.json 损坏降级态返回 {ok:false}（不写盘）。 */
  setSetupScript(script: string): SaveAppConfigResult
  /** 读取 bare-workspace 初始化脚本路径（config.json.bareSetupScript），默认 'custom-hooks/setup-worktree.sh'。 */
  getBareSetupScript(): string
  /** 写入 bare-workspace 初始化脚本路径到 config.json.bareSetupScript。config.json 损坏降级态返回 {ok:false}（不写盘）。 */
  setBareSetupScript(script: string): SaveAppConfigResult
  /** 读取默认基分支（config.json.defaultBaseBranch），默认 'auto'（按仓库远端实况动态推导）。 */
  getDefaultBaseBranch(): string
  /** 写入默认基分支到 config.json.defaultBaseBranch。config.json 损坏降级态返回 {ok:false}（不写盘）。 */
  setDefaultBaseBranch(baseBranch: string): SaveAppConfigResult
  /** 读取是否启用 session 自动重命名（标志文件存在=开），默认 false。 */
  getAutoRenameEnabled(): boolean
  /** 设置 session 自动重命名开关（true 创建标志文件 / false 删除）。 */
  setAutoRenameEnabled(enabled: boolean): void
  /** 读取 rename 标题生成模型（"provider/modelId"，未设置 = 空串；读 extension 配置文件）。 */
  getRenameModel(): string
  /** 设置 rename 标题生成模型（读改写 extension 配置文件的 model 字段，保留其他字段）。 */
  setRenameModel(model: string): void
  /** 读取 rename 触发模式（first-prompt/first-stop/agent-tool；读 extension 配置文件，缺失/非法回默认 first-stop）。 */
  getRenameMode(): RenameMode
  /** 设置 rename 触发模式（读改写 extension 配置文件的 mode 字段，非法值归一默认，保留其他字段）。 */
  setRenameMode(mode: RenameMode): void
  /** 读取 rename 标题提示词快照（style + 自定义指令 + corrupted；extension 配置文件，字段非法回退默认）。 */
  getRenamePrompt(): import('./services/rename-session-config.js').RenamePromptSnapshot
  /** 设置 rename 标题提示词（合并覆盖 style + customInstruction 两字段，单次原子 RMW；非法值归一，返回生效值）。 */
  setRenamePrompt(style: RenameStyle, instruction: string): import('./services/rename-session-config.js').RenamePromptSnapshot
  /** 读取标题最大长度（extension 配置文件 maxTitleLength，缺失/非法回默认 50）。 */
  getRenameMaxLength(): number
  /** 设置标题最大长度（读改写 maxTitleLength 字段；非法值归一默认 50）。 */
  setRenameMaxLength(maxLength: number): void
  /** 读取智能上下文压缩配置快照（extension 配置文件，字段非法回退默认值）。 */
  getSmartContextConfig(): import('./services/smart-context-config.js').SmartContextConfigSnapshot
  /** 设置智能上下文压缩开关（读改写 extension 配置文件的 enabled 字段，保留其他字段）。 */
  setSmartContextEnabled(enabled: boolean): void
  /** 设置压缩模型（读改写 compactModel 字段；空串 = 跟随当前会话模型）。 */
  setSmartContextCompactModel(model: string): void
  /** 设置 3 档提醒阈值（token 绝对数；clamp 升序 3 档，空回退默认）。 */
  setSmartContextThresholds(thresholds: number[]): void
  /** 设置排除模型列表（过滤无 "/" 条目去重后写入 excludedModels 字段）。 */
  setSmartContextExcludedModels(models: string[]): void
  /** 设置后台压缩触发线（读改写 extension 配置文件的 autoCompactThresholdRatio 字段，钳制 [0,1]）。 */
  setSmartContextAutoCompactThresholdRatio(ratio: number): void
  // ── LLM 网络代理配置（llm-network-proxy 设计 §5 U3）──
  /** 读取网络代理配置快照（ext-config 文件，缺失/坏 JSON/字段非法回默认值）。 */
  getNetworkProxyConfig(): NetworkProxyConfig
  /** 写入网络代理配置：校验失败返回错误清单不落盘；成功持锁 RMW 覆盖四字段（文件 0600）。 */
  setNetworkProxyConfig(config: NetworkProxyConfig): NetworkProxyValidationResult
  /** 测试连接两段探测（TCP 连代理 + 规则非空时经代理探规则首条主机名 443），失败段可归因。 */
  testNetworkProxyConnection(config: NetworkProxyConfig): Promise<NetworkProxyTestResult>
  /** 读取请求统计（24h/7d 时间过滤 / all 截断保尾窗口累计；截断发生时附 truncatedNote）。 */
  getNetworkProxyStats(range: NetworkProxyStatsRange): { stats: NetworkProxyStats[]; truncatedNote?: string }
  /** 追加重置水位行（读侧只累计最后一个水位之后的行，效果 = 统计清零）。 */
  resetNetworkProxyStats(): void
  // ── Scoped Models（scoped-model 设计文档 §3.3 D2）──
  /** 读取 scoped models 白名单（providers.json 顶层 scopedModels 字段）。空数组 = 未启用。 */
  getScopedModels(): string[]
  /** RMW scoped models 白名单（锁内重读 → fn(current) → 原子写回，config.setScopedModels RPC 写入口）。 */
  modifyScopedModels(fn: (current: string[]) => string[]): Promise<string[]>
  // ── Aggregation routes（模型路由域，provider-aggregation U9——与 Scoped Models 同为
  //    providers.json 顶层域，暴露形态对称；读带隔离呈报供路由页「配置已隔离」提示）──
  /**
   * 读取 routes 域 + scopedModels + 全部读取侧标记（U1 读取入口的转发：悬空端点 /
   * 失效引用 / 隔离呈报一次带出，join 视图编排输入）。形状 SSOT = AggregationRoutesReadResult。
   */
  readAggregationRoutes(): AggregationRoutesReadResult
  /** RMW routes 域（锁内重读 → fn(current) → 原子写回，aggregation.saveRoute/deleteRoute 写入口）。 */
  modifyAggregationRoutes(fn: (current: AggregationRoute[]) => AggregationRoute[]): Promise<AggregationRoute[]>
}

// ── IExtensionService ──────────────────────────────────────────────

/** Extension lifecycle: discovery, enable/disable, install/uninstall, path resolution. */
export interface IExtensionService {
  scanExtensions(): Promise<import('@taiji/shared').ExtensionInfo[]>
  /** 模型路由扩展是否被禁用（U3/D9 禁用态分型与默认模型裁定的同步查询；实装见 ExtensionService.isRouteExtensionDisabled）。 */
  isRouteExtensionDisabled(): boolean
  /** 推荐扩展列表（含已安装状态，前端 Settings 快捷安装按钮数据源） */
  getRecommendedExtensions(): Promise<Array<{ name: string; description: string; installed: boolean }>>
  toggleExtension(name: string, enabled: boolean): Promise<void>
  /** 升级单个 user-installed 扩展到 npm latest 版本（已是最新则 upgraded=false）。 */
  upgradeExtension(name: string): Promise<{ upgraded: boolean; from: string; to: string }>
  /** 开关某扩展的启动期自动升级。 */
  setAutoUpgrade(name: string, autoUpgrade: boolean): Promise<void>
  /** 启用的 extension 路径列表（供 pi --extension 参数）。cwd 用于解析相对的 discovery extension 目录。 */
  getExtensionPaths(cwd?: string): Promise<string[]>
  /**
   * 供 PresetService 做 preset 二次筛选：返回原始发现结果（不过滤；npm 化 builtin
   * infrastructure 包随 discovery 一并返回）+ disabled 集合。
   */
  getDiscoveredAndDisabled(cwd?: string): Promise<{ discovered: import('./services/ports/installer.js').DiscoveredExtension[]; disabledSet: Set<string> }>
  installExtension(source: string): Promise<void>
  uninstallExtension(name: string): Promise<void>
  installLocalDirectory(sourcePath: string): Promise<{ tempDir: string; candidates: import('@taiji/shared').ExtensionInfo[] }>
  installGitRepository(url: string): Promise<{ tempDir: string; candidates: import('@taiji/shared').ExtensionInfo[] }>
  /** 逐包隔离复制选中扩展到 extensions/（tmp+rename 原子换代）；返回失败清单（空 = 全部成功，非空时成功包已落盘、失败包旧版本保留）。 */
  finishInstall(tempDir: string, selected: string[]): Promise<import('./services/extension-service.js').FinishInstallFailure[]>
  cancelInstall(tempDir: string): Promise<void>
}

// ── IModelService ─────────────────────────────────────────────────

/**
 * OAuth Login 编排服务（slice design I1/T5）。
 * 实现：services/auth/auth-service.ts（路径 B 自实现：device/callback flow 拿 token 写 auth.json）。
 */
export interface IAuthService {
  /**
   * 启动 OAuth login（异步执行）。无 oauthConfig / 已有进行中 flow → started:false + error。
   * onAuthenticated（可选）：flow 成功把凭据写入 auth.json（并广播 auth.success）后回调——
   * 凭据域变更的联动消费方（如 zcode provider 镜像同步）经此事件驱动重跑，禁止时间轮询
   * （事实驱动，ADR-0122）。
   */
  login(providerId: string, onAuthenticated?: () => void): { started: boolean; error?: string }
  /** 中止进行中 flow。幂等：无 flow 返回 cancelled:false。 */
  cancel(providerId: string): { cancelled: boolean }
  /** 读 auth.json：该 provider 是否有 oauth 凭据。 */
  hasOAuth(providerId: string): Promise<boolean>
  /** 退出登录（B-1 场景 C）：移除 auth.json 中该 provider 的凭证（有进行中 flow 先中止，幂等）。 */
  logout(providerId: string): Promise<void>
  /** 读 auth.json 凭证（A1-4 收尾读通道，Phase A2 QuotaService 凭证源）。直读不缓存。 */
  getCredential(providerId: string): Promise<Credential | undefined>
  /** 写 auth.json 凭证（A1-4 收尾写通道）：全 runtime 对 auth.json 写入的唯一入口。 */
  saveCredential(providerId: string, credential: Credential): Promise<void>
}

/** Model aggregation, API discovery, and model/thinking-level orchestration. */
export interface IModelService {
  aggregateModels(providers: ProviderInfo[]): ModelInfo[]
  /**
   * 双参版聚合：scopedModels 由调用方传入（单次读盘值复用，保证同一帧内
   * config.providers.scopedModels 与 model.list 一致）。design D2 否决改
   * aggregateModels 公开单参签名，故独立命名。
   */
  aggregateModelsWithScoped(providers: ProviderInfo[], scopedModels: string[]): ModelInfo[]
  discoverModelsFromApi(
    baseUrl: string,
    apiKey?: string,
    providerType?: string,
  ): Promise<Array<{ id: string; name: string; contextWindow?: number }>>

  /** Switch model with full side-effects: pi RPC + persist default + broadcast. */
  switchModel(sessionId: string, provider: string, modelId: string): Promise<string>

  /** Set thinking level for a session's pi subprocess. Returns pi-effective level (P3: pi clamps unsupported levels). */
  setThinkingLevel(sessionId: string, level: string): Promise<string>

  /** 给 ProviderInfo.models 逐模型标注 supportedLevels（U5 能力注册表服务侧，pi 同源计算，
   *  签名与 ModelService 逐字对齐——view-ready 字段，renderer 零推导）。 */
  attachSupportedLevels(providers: ProviderInfo[], piVersion?: string): ProviderInfo[]
  /** 在线对账（U6 D2②）：session 附着后调用，返回本次 drift 项（引擎不可用/RPC 失败降级返回 []）。 */
  reconcileModelCapabilities(sessionId: string): Promise<import('./services/model-capability.js').CapabilityDrift[]>
  /** 订阅对账 drift 事件（单订阅者语义，重复调用覆盖）。 */
  setCapabilityDriftSink(sink: (drifts: import('./services/model-capability.js').CapabilityDrift[]) => void): void
}

// ── SubagentModelSwitchGateway ────────────────────────────────────

/**
 * subagent / workflow run 执行模型切换的宿主消费端口（subagent-model-switch §7.1
 * 入口层；U1 定形，生产实装 = U2/U5 宿主编排的 runtime 侧适配器，经组合根注入）。
 *
 * 宿主 setModel 编排跑在 pi 进程 extension 内（subagent-core 封装层），runtime 经
 * 本端口触达；U1 以 mock 注入验收回执范式，真实链路联调挂 U2/U5 commit 门补跑。
 */
export interface SubagentModelSwitchGateway {
  /**
   * 执行模型切换：请求 → 宿主编排（校验 → 按活进程状态分流 → 写持久化意图）→
   * 应答三形态判别联合（chat 域两型 kind 字段判别 / run 级聚合三组件）。校验型失败
   * 以分型错误 reject（§5.2），由 transport handler 转错误信封。
   */
  setModel(params: {
    recordId?: string
    runId?: string
    provider: string
    modelId: string
    thinkingLevel?: string
  }): Promise<SubagentSetModelReply>
  /**
   * 目标 → 所属 session 解析（错误信封 sessionId 用，会话隔离红线：subagent.setModel
   * payload 无 sessionId 字段，错误应答必须补齐）。解析不到返回 undefined（信封缺省）。
   */
  resolveSessionId(target: { recordId?: string; runId?: string }): string | undefined
}

// ── IPluginService ────────────────────────────────────────────────

/** Plugin lifecycle: discovery, activation, deactivation, shutdown. */
export interface IPluginService {
  initialize(): Promise<void>
  /**
   * 已发现插件列表，按 WS 协议契约返回 PluginInfo[]（config.plugins）。
   *
   * 内部 PluginDescriptor（含 main/activationEvents/contributes 等私有字段）由
   * PluginRegistry.getDescriptor/getAllDescriptors 暴露给 service 内部协作；
   * 对 transport 仅暴露协议类型，避免内部类型外泄。
   */
  getDiscoveredPlugins(): PluginInfo[]
  togglePlugin(pluginId: string, enabled: boolean): Promise<PluginInfo[]>
  shutdown(): Promise<void>

  /** Uninstall a plugin: deactivate, remove files, rescan registry */
  uninstallPlugin(pluginId: string): Promise<PluginInfo[]>
  /** Approve specific permissions for a plugin */
  approvePermissions(pluginId: string, permissions: string[]): Promise<void>
  /** Revoke all permissions for a plugin */
  revokePermissions(pluginId: string): Promise<void>
  /** 拒绝插件本次权限申请（不回收已授权限；无 pending 时幂等 no-op） */
  denyPermissions(pluginId: string): Promise<void>
  /** Execute a command contributed by a plugin（S3-W1：返回插件 handler 的执行结果） */
  executeCommand(pluginId: string, commandId: string, args?: Record<string, unknown>): Promise<unknown>
  /**
   * 调用插件注册的业务方法（provider-plugin-access D9，plugin.invoke）：复用
   * commands-executor 执行链（pending 登记 / 超时取值 / 同 handlerId 并发拒绝），
   * 路由键 = `${pluginId}:${method}`。返回插件方法的返回值（unknown 透传）。
   */
  invokePlugin(pluginId: string, method: string, params?: Record<string, unknown>): Promise<unknown>
  /**
   * 投递输入组件值回传给渲染该树的插件（provider-plugin-access D8，plugin.uiEvent）：
   * 经 PLUGIN_UI_EVENT_NOTIFY 单向通知发往插件 Worker（fire-and-forget，插件侧始终
   * 持有最新值）。插件不存在时 warn 丢弃（渲染树已随插件下线，无投递对象）。
   */
  deliverPluginUiEvent(pluginId: string, viewId: string, componentId: string, event: string, value: unknown): Promise<void>
  /** 清单可安装视图（provider-plugin-access U5，plugin.listAvailable reply）。 */
  listAvailablePlugins(): Promise<import('@taiji/shared').PluginListAvailableReply>
  /** 清单原始目录条目（provider-plugin-access U5，plugin.catalog reply）。 */
  getPluginCatalog(): Promise<import('@taiji/shared').PluginCatalogReply>
  /** Get plugin config value(s) */
  getPluginConfig(pluginId: string, key?: string): Promise<unknown>
  /** Set a plugin config value */
  setPluginConfig(pluginId: string, key: string, value: unknown): Promise<void>
  /** 覆盖式写入挂载点集合（renderer 经 plugin.mountPoints.sync 上报，DM3 全量镜像） */
  syncMountPoints(mountPoints: string[]): void
  /** 读插件 UI 快照（plugin.ui.snapshot：headerAction 状态 + 视图树最新值，ADR-0097 拉为主） */
  getUiSnapshot(filter?: import('./services/plugin-service/plugin-ui-snapshot-store.js').UiSnapshotFilter): import('@taiji/shared').PluginUiSnapshotPayload
  /**
   * 清挂载位全局域快照分区（plugin.ui.clearMount：provider-plugin-access U2 悬置二选一
   * 裁决 = ①调用防陈旧——renderer 家族切换时调用，防旧家族树残留进快照恢复源）。
   */
  clearMountUiSnapshots(mountId: string): void
  // [B5 触发点收窄 2026-09-15] 原 clearSessionData(sessionId) 条目已删：实装 facade 零调用点
  // （真删除链经模块级 clearRemovedSessionData 分发，见 session-lifecycle.ts delete），
  // 且原签名 sync void 与实现 async 不符（陈旧契约，组 A 顺手修 low 项）。
  /** Handle UI response from frontend (confirm/select/input dialogs) */
  handleUiResponse(requestId: string, result: unknown): void

  /** Install a plugin from an npm package specifier */
  installPlugin(packageSpecifier: string): Promise<import('./services/ports/plugin-installer.js').InstallResult>
  /** 两段式安装第一段：下载校验解压至暂存，返回确认卡知情面（manifest 声明全量，S27）；失败抛带 code 领域错误（如 NAMESPACE_MISMATCH） */
  preparePluginInstall(packageSpecifier: string): Promise<import('./services/plugin-service/plugin-service.js').PluginInstallPreview>
  /** 两段式安装第二段（确认停点之后）：暂存换入 → 扫描 → 激活 → 安装登记；激活失败自动回滚（S18） */
  confirmPluginInstall(pluginId: string): Promise<import('./services/ports/plugin-installer.js').InstallResult>
  /** 两段式安装：用户取消（清暂存与 pending 登记，未确认不发生安装落盘） */
  cancelPluginInstall(pluginId: string): Promise<void>
  /** 列出 npm registry 上该插件包的全部已发布版本（安装前版本下拉数据源；versions 降序，latest = dist-tags latest） */
  listPluginVersions(packageName: string): Promise<{ versions: string[]; latest: string }>
  getToolSchemas?(): import('./services/plugin-service/plugin-types.js').ToolRegistration[]
  /**
   * pi 侧事件向插件钩子的投递（pi1-disposition-chat-flow D7②）：泛型 'onPiEvent' 键派发，
   * 载荷平铺形状（{ event, ...payload }）。
   */
  notifyPiEvent?(eventName: string, payload: Record<string, unknown>, sessionId: string): void
}

// ── IGitService ───────────────────────────────────────────────────

/**
 * Git 域 service port（与 ISessionService / IExtensionService 对称的 DI seam）。
 * GitMessageHandler 经此接口依赖 git 能力，不直接 import 具体的 GitService 类。
 * 方法签名与 GitService（services/git-service.ts）逐字对齐——行为保持不变。
 */
export interface IGitService {
  /**
   * 查 cwd 全量 git 状态。`onCwdResolved` = cwd 解析成功后的即时回调（handler 的 observeCwd
   * 挂点用，见 file-service 同名参数说明）：把本次已解析的 cwd 交回调用方，避免二次定位全扫。
   */
  getStatus(sessionId: string, onCwdResolved?: (cwd: string) => void): Promise<GitStatusResult>
  getFileDiff(sessionId: string, path: string): Promise<{ patch: string; binary: boolean }>
  stage(sessionId: string, filePaths?: string[]): Promise<void>
  unstage(sessionId: string, filePaths?: string[]): Promise<void>
  /**
   * 提交（git commit -m）。成功返回 commit 后 HEAD 短 hash（前 7 位，产生处直传，
   * 供 git.commit 回执携带）；rev-parse 读取失败返回 null（回执不带 headHash，
   * 前端 toast 降级无 hash 文案——commit 本身已成功，hash 读取失败不反转结果）。
   */
  commit(sessionId: string, message?: string): Promise<string | null>
  checkout(sessionId: string, name: string): Promise<void>
  checkoutByCwd(cwd: string, name: string): Promise<void>
  createBranch(sessionId: string, name: string): Promise<void>
  /**
   * 写操作成功后的状态缓存失效（perf W17）：handler 在 stage/unstage/commit/checkout/
   * createBranch（sessionId）与 checkoutCwd（cwd，session-less）成功后调用。
   */
  invalidateStatusCache(target: { sessionId?: string; cwd?: string }): void
}

// ── IFileService ──────────────────────────────────────────────────

/**
 * 文件树编排 service port（与 ISessionService / IExtensionService 对称的 DI seam）。
 * FileMessageHandler 经此接口依赖文件树能力，不直接 import 具体的 FileService 类。
 * 方法签名与 FileService（services/file-service.ts）逐字对齐——行为保持不变。
 */
export interface IFileService {
  /** `onCwdResolved` = cwd 解析成功后的即时回调（见 FileService.listTree 注释）。 */
  listTree(sessionId: string, onCwdResolved?: (cwd: string) => void): Promise<FileNode[]>
  expandDir(sessionId: string, path: string, onCwdResolved?: (cwd: string) => void): Promise<FileNode[]>
  searchFiles(sessionId: string, showIgnored?: boolean): Promise<FileNode[]>
  /** landing cwd 路核心（file.search.cwd）：全量递归给定 cwd；session 路经 searchFiles 薄包装复用。
   *  truncated = DoS 上限 5000 截止（D7，file.search.cwd:result 携带；file.search:result 不带）。 */
  searchFilesInCwd(cwd: string, showIgnored?: boolean): Promise<{ files: FileNode[]; truncated: boolean }>
  /** 单层目录列举（file.listDir，remote-host-parity F4）：session 无关任意主机路径，
   *  相对/空路径拒绝（invalid_path）；返回归一绝对路径 + entries（无文件内容）+ 截断标记。 */
  listDir(path: string): Promise<DirListResult>
  /** 二进制字节读（file.readBinary，remote-host-parity F18）：归属根 = session cwd 树 ∪
   *  该 session 存储树域（越界 out_of_scope）；超 FILE_READ_BINARY_MAX_BYTES → too_large。 */
  readBinary(sessionId: string, path: string): Promise<FileReadBinaryResult>
  /** 哈希短路读（file.readBinaryIfChanged，F19）：内容未变 → unchanged:true 无字节；
   *  非法哈希参数 → invalid_hash；错误码同 readBinary。 */
  readBinaryIfChanged(sessionId: string, path: string, sha256: string): Promise<FileReadBinaryIfChangedResult>
  readFile(
    sessionId: string,
    path: string,
    ifNoneMatch?: string,
    onCwdResolved?: (cwd: string) => void,
  ): Promise<{ content: string; truncated: boolean; etag?: string; notModified?: boolean }>
  readFileFromWhitelist(
    path: string,
    ifNoneMatch?: string,
  ): Promise<{ content: string; truncated: boolean; etag?: string; notModified?: boolean }>
  createFile(sessionId: string, path: string, content: string): Promise<never>
  renameFile(sessionId: string, oldPath: string, newPath: string): Promise<never>
  deleteFile(sessionId: string, path: string): Promise<never>
}
