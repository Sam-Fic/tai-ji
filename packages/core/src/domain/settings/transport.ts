/**
 * SettingsTransport —— settings 域 → transport 接入面（IF1）。
 *
 * core 域内只依赖本接口，不感知 WS/transport 实现。renderer 壳（W4）provide 时
 * 构造适配实现转发 @/api/domains；P1 transport 迁移完成后仅换实现为 core/transport
 * 直连，域内代码不动。
 *
 * [C3] settings 域 transport 访问按通道分工收敛：本 seam 只承载 runtime WS 通道——settings 页
 * （components/settings）与 settings composables（composables/features/settings）的 WS 读写 /
 * 订阅一律经本接口访问，禁止深 import `@taiji/core/transport/**` 直连。Electron main 进程通道
 * （@/api/domains/settings 的 proxy / update / dialog / 数据目录路径 / 系统声音面）不经本 seam，
 * 消费方继续直连 @/api/domains/settings（现存 6 处为登记豁免，通道分工以该文件头注为准）——
 * 不是「全部进 seam」的一刀切。原先散落 6 处 WS 深 import（retry / smart-context / auto-rename /
 * worktree / usage / subagent-engine）与 QuickSetup 的 WS 直连全部收编为本接口方法；QuickSetup
 * 保存与编辑体保存合流到同一 `setProvider`（quotaAutoEnabled reply 透传语义不变）。
 *
 * 两个 adapter 证明 seam 真实：real adapter（renderer settings-transport-adapter，
 * 转发 @/api/WS 命令）+ mock adapter（@/api 三元的 mock 层，core/transport/mock）。
 *
 * 注入机制（C-W1-2）：仿 platform/port.ts 模块级单例模式——provideSettingsTransport
 * 注入、getSettingsTransport 注入前调用 fail-fast 抛错（防隐式 undefined）。
 *
 * 接口分组反映真实消费项（读 / 写 / 订阅 on*），签名与 api/domains 各域导出函数一一对齐
 * （mock 兼容硬约束：门面三元要求两侧同构）。唯二有意改名处：
 * - setProvider 保持早期 `id: string` 签名（core 消费方已按此调用，不churn）；
 * - 通用动词域（extension / preset / quota）加域前缀（toggleExtension 等），避免 80+ 方法的
 *   平铺接口出现 install/list/create 之类无归属裸名。
 */
import type {
  QuotaPreset,
  ProviderInfo,
  ModelInfo,
  SkillInfo,
  AgentInfo,
  ExtensionInfo,
  ExtensionUpgradeResult,
  SkillDirConfig,
  SystemPromptConfig,
  TerminalConfig,
  QuotaCallRefreshConfig,
  SetProviderData,
  ConnectionTestResultRow,
  CodemodeEnabledResult,
  CodemodeSetEnabledResult,
  LlmRetryConfig,
  RetryableErrorRule,
  ModelTierInput,
  NetworkProxyConfig,
  NetworkProxyStatsRange,
  NetworkProxyTestResult,
  BuiltinProviderTemplate,
  ScannedSkillInfo,
  ScannedAgentInfo,
  SourceDetectResult,
  ProviderSource,
  ProviderImportPreview,
  ProviderImportResult,
  SkillCacheInvalidatedPayload,
  ServerMessage,
  ServerMessageMap,
  ProviderId,
  RenameMode,
  RenameStyle,
  UsageAnalysisFilter,
  UsageAnalysisResult,
  PiLaunchPreset,
  NormalizedQuotaRow,
  QuotaConfigurePayload,
  QuotaFetchFailureReason,
  ExtensionDiscoveredPayload,
  RecommendedExtension,
  PluginEventPayload,
  PluginListAvailableReply,
  PluginInfo,
  ProviderInstancesCorruption,
} from '@taiji/shared'

/**
 * discoverModels 的请求载荷（与 api/domains/config.ts 的 discoverModels 签名 + shared 协议
 * `config.discoverModels` 字段对齐）。
 */
export interface DiscoverModelsRequest {
  /**
   * 请求端点。协议形状必填（shared/protocol.ts）：discover 模式必填；
   * test 模式由 runtime 忽略（端点回落链归 runtime），传 '' 占位。
   */
  baseUrl: string
  apiKey?: string
  providerType?: string
  providerId?: string
  /**
   * 模式分流（缺省 'discover'，向后兼容——runtime CLI 等旧调用方零改动）：
   * 'test' 只需 providerId（代表模型选择归 runtime，前端零推导，对齐 view-ready 原则）。
   */
  mode?: 'test' | 'discover'
  /** test 模式的单模型测试目标（2026-10-21 per-model 行内入口）；省略 = provider 级分组测试。 */
  modelId?: string
}

/** discoverModels 的响应载荷（config.discoveredModels reply 形状）。 */
export interface DiscoverModelsResponse {
  success: boolean
  error?: string
  models?: Array<{ id: string; name?: string; contextWindow?: number }>
  /**
   * test 模式填：按协议分组的真实连接测试结果（每协议一条：代表模型 + 成败 + 失败原因）。
   * 旧 runtime 不下发该字段时保持 undefined——消费方降级为整体反馈行（无逐协议行）。
   * 行形状 SSOT = shared ConnectionTestResultRow。
   */
  results?: ConnectionTestResultRow[]
}

/** 远程模型目录刷新回包（refreshProviderCatalogs；failed 非空 = 目录可能过期）。 */
export interface ProviderCatalogsRefreshResult {
  refreshed: string[]
  failed: Array<{ providerId: string; reason: string }>
  /** RT-7#8：读到的损坏缓存源（'own' 自刷缓存 / 'pi' pi models-store），空数组 = 无损坏。 */
  corrupt?: Array<'own' | 'pi'>
  /** RT-7#8：刷新结果落盘失败（内存有效，下次进入页面重刷）。 */
  persistFailed?: boolean
}

/** 单 provider 手动模型列表刷新回包（与 protocol ServerMessageMap['config.refreshProviderModels'] 同源）。 */
export type ProviderModelRefreshResult = ServerMessage<'config.refreshProviderModels'>['payload']

/** OAuth 事件 payload（token 永不出现在 payload，脱敏红线）。 */
export type AuthDeviceCodePayload = ServerMessage<'auth.deviceCode'>['payload']
export type AuthAuthUrlPayload = ServerMessage<'auth.authUrl'>['payload']
export type AuthSuccessPayload = ServerMessage<'auth.success'>['payload']
export type AuthErrorPayload = ServerMessage<'auth.error'>['payload']

/** 额度查询快照（quota.getCached / quota.refresh 统一返回形状）。 */
export interface QuotaSnapshot {
  data: NormalizedQuotaRow | null
  lastFetchAt: number | null
  /**
   * 最近一次查询失败原因（A2-4，runtime reason 透传）：data=null 失败态出现；
   * getCached 在上次查询失败时携带（失败态渲染 + 「查看上次成功数据」归 Phase B）。
   */
  reason?: QuotaFetchFailureReason
}

/**
 * text-input 值回传载荷（provider-plugin-access D8）：连接口形状对齐
 * `plugin.uiEvent` 帧（viewId 定位挂载视图，componentId 定位输入项）。
 */
export interface PluginUiEventPayload {
  pluginId: string
  viewId: string
  componentId: string
  event: string
  value: unknown
}

/**
 * 安装确认卡知情面（S27；结构对齐 runtime IPluginService.PluginInstallPreview）：
 * prepare 阶段返回暂存解压物的 manifest 声明，宿主全量展示后由用户确认。
 */
export interface PluginInstallPreview {
  pluginId: string
  packageName: string
  version: string
  capabilities: string[]
  readPaths: string[]
  permissions: string[]
  namespace?: string
}

/** confirm 提交结果（失败携带错误码 / 文案，UI 可见不静默）。 */
export interface PluginInstallResult {
  success: boolean
  error?: string
}

/**
 * settings 域所需的最小 transport facade。
 * - 订阅函数（on*）返回取消函数（与现有 @/api on* 签名一致）。
 * - 请求函数与现有 api/domains 各域签名对齐（mock 兼容硬约束）。
 *
 * 分组 = 读（请求-响应）/ 写（动作-ack）/ 订阅（on*，返回取消函数）。
 */
export interface SettingsTransport {
  // ══════════════════════ 读（请求-响应）══════════════════════

  // ── provider / 模型 / 目录 ──
  /**
   * providers 快照 + scoped models 白名单（reply 未携带 scopedModels 时为 undefined，消费方检查不覆盖）。
   * instancesCorruption = 实例文件降级态的定位信息，只在 instancesCorrupted 置位时携带。
   */
  listProviders(): Promise<{
    providers: ProviderInfo[]
    scopedModels?: string[]
    instancesCorrupted?: boolean
    instancesCorruption?: ProviderInstancesCorruption
  }>
  /** 聚合模型列表主动拉取（对齐 listProviders，连接后兜底防订阅时序竞态） */
  listModels(): Promise<ModelInfo[]>
  /** 内置 provider 模板（QuickSetup 模板选择器数据源） */
  listBuiltinProviders(): Promise<BuiltinProviderTemplate[]>
  /** 检测本机已安装的源 agent（只读；不读文件内容、不提取凭据） */
  detectSources(): Promise<SourceDetectResult[]>
  /** 进入 Settings Provider 页触发远程模型目录刷新（fail-safe；failed 非空 → 目录可能过期） */
  refreshProviderCatalogs(): Promise<ProviderCatalogsRefreshResult>
  /** 手动强制刷新单个 provider（行 id，含实例 id）的模型列表；成功更新 checkedAt 并广播，失败返回 error 保留旧数据。 */
  refreshProviderModels(providerId: string): Promise<ProviderModelRefreshResult>
  /** quota presets 合并视图拉取（基线 ⊕ 远程；连接建立即拉缓存，聊天面板 hover 依赖） */
  listQuotaPresets(): Promise<QuotaPreset[]>
  /** 按 sources 扫描 skill（加入 discovery） */
  scanSkills(sources: string[]): Promise<ScannedSkillInfo[]>
  /** 按 sources 扫描 agent */
  scanAgents(sources: string[]): Promise<ScannedAgentInfo[]>
  /** 全局 skill（skillRegistry globalCache，landing slash 命令源） */
  getGlobalSkills(): Promise<SkillInfo[]>
  /** 按 cwd 拉项目 skill（skillRegistry projectCache，带缓存 + watcher） */
  getProjectSkills(cwd: string): Promise<SkillInfo[]>
  /**
   * 预览从源 agent 导入的 provider（脱敏；错误以 envelope 返回，不 reject）。
   */
  previewImportProviders(
    source: ProviderSource,
  ): Promise<{ importId: string; preview: ProviderImportPreview } | { error: { code: string; message: string } }>
  /** 远程模型发现 + 连接测试（mode 分流，见 DiscoverModelsRequest） */
  discoverModels(req: DiscoverModelsRequest): Promise<DiscoverModelsResponse>
  /** query auth.json 是否已有该 provider 的 OAuth 凭据（只返回布尔——token 永不出协议） */
  hasOAuth(providerId: string): Promise<boolean>
  /** 批量检测环境变量是否已设置（只返回布尔不返回值——env 值可能含凭证） */
  checkEnvVars(names: string[]): Promise<Record<string, boolean>>
  /**
   * 回显 provider 已存 API Key（编辑体眼睛按钮按需拉取，2026-10-18）。只对 api_key
   * 形态生效（OAuth token 永不出协议）；available=false = 无可回显凭据。
   */
  revealProviderApiKey(providerId: string): Promise<ServerMessageMap['config.providerApiKeyRevealed']>

  // ── system 设置项（system prompt / 终端 / LLM 重试）──
  /** 读取系统提示词配置（corrupted=true：磁盘损坏已回退默认） */
  getSystemPrompt(): Promise<{ config: SystemPromptConfig; corrupted: boolean }>
  /** 读取终端配置（corrupted 语义同 getSystemPrompt） */
  getTerminalConfig(): Promise<{ config: TerminalConfig; corrupted: boolean }>
  /** 读取调用计数刷新阈值（corrupted=true：磁盘文件损坏/越界已回落缺省 50） */
  getQuotaCallRefresh(): Promise<{ config: QuotaCallRefreshConfig; corrupted: boolean }>
  /** 读取 LLM 重试配置（configured=false：无显式 retry 配置，config 为合并 pi 默认后的值） */
  getRetryConfig(): Promise<{ config: LlmRetryConfig; configured: boolean }>
  /** 读取重试规则合并视图（内置层基线⊕远程 + 用户自定义层，subagent-observability §3.3.12） */
  getRetryRules(): Promise<ServerMessageMap['config.retryRules']>
  /** 读取全局默认档位表（model-tiers 三态 view；损坏态带 path + error，不回落） */
  getModelTiers(): Promise<ServerMessageMap['config.modelTiers']>
  /** 读取网络代理配置（llm-network-proxy §5 U1 协议，reply = config.networkProxy 同形） */
  getNetworkProxyConfig(): Promise<ServerMessageMap['config.networkProxy']>
  /** 请求统计读聚合（range 时间范围过滤；truncatedNote = 「累计」档截断窗口标注，缺省无截断语义） */
  getNetworkProxyStats(range: NetworkProxyStatsRange): Promise<ServerMessageMap['config.networkProxyStats']>

  // ── system 设置项（worktree / 自动重命名 / 智能上下文，reply 为协议 envelope 原样）──
  getWorktreeRootDir(): Promise<ServerMessageMap['config.worktreeRootDir']>
  getSetupScript(): Promise<ServerMessageMap['config.setupScript']>
  getBareSetupScript(): Promise<ServerMessageMap['config.bareSetupScript']>
  getWorktreeTimeout(): Promise<ServerMessageMap['config.worktreeTimeout']>
  getDefaultBaseBranch(): Promise<ServerMessageMap['config.defaultBaseBranch']>
  getAutoRenameEnabled(): Promise<ServerMessageMap['config.autoRenameEnabled']>
  getRenameMode(): Promise<ServerMessageMap['config.renameMode']>
  getRenameModel(): Promise<ServerMessageMap['config.renameModel']>
  /** rename 标题提示词快照（corrupted = 配置文件 JSON 损坏已回退默认） */
  getRenamePrompt(): Promise<ServerMessageMap['config.renamePrompt']>
  /** 标题最大长度（归一后生效值，默认 50） */
  getRenameMaxLength(): Promise<ServerMessageMap['config.renameMaxLength']>
  /** 智能上下文压缩配置全量（compactModel 空串 = 未设置；thresholds 为 token 绝对数） */
  getSmartContextConfig(): Promise<ServerMessageMap['config.smartContextConfig']>
  /** codemode 开关（corruption 非空 = settings.json 损坏错误态；reply 为 shared codemode payload 原样） */
  getCodemodeEnabled(): Promise<CodemodeEnabledResult>

  // ── 用量 / 子代理引擎 ──
  /** 深度分析统计（账本口径：含已删会话/subagent/workflow/zcode；先惰性入账再聚合；含 statsRows） */
  getUsageAnalysis(filter: UsageAnalysisFilter): Promise<UsageAnalysisResult>
  /** 清除用量账本（不可撤销；调用方须先做用户确认） */
  clearUsageLedger(): Promise<{ clearedAt: number }>
  /** 子代理引擎清单 + 当前默认引擎 + per-engine 模型清单/默认模型偏好（D5 扩展，两键 optional） */
  getSubagentEngineConfig(): Promise<ServerMessageMap['session.subagentEngineConfig']>

  // ── coding-plan 额度 ──
  /** 读缓存不发起请求（无缓存返回 { data: null, lastFetchAt: null }） */
  getCachedQuota(providerId: string): Promise<QuotaSnapshot>
  /** 强制刷新额度（绕过 throttle，Settings 测试查询按钮专用；失败态不抛错） */
  refreshQuota(providerId: string): Promise<QuotaSnapshot>

  // ── pi 启动预设 ──
  /** 全部预设（内置 + 自定义） */
  listPresets(): Promise<PiLaunchPreset[]>
  /** 全局默认预设 id（缺省 'builtin:full'） */
  getDefaultPreset(): Promise<string>

  // ── 扩展 ──
  /** 推荐扩展列表（含已安装状态） */
  fetchRecommendedExtensions(): Promise<Array<RecommendedExtension & { installed: boolean }>>

  // ══════════════════════ 写（动作-ack）══════════════════════

  // ── provider / 模型 / 目录 ──
  /**
   * 保存 provider（QuickSetup 保存与编辑体保存的唯一入口）。返回 quotaAutoEnabled
   * （新建分支自动开启 coding-plan 额度显示写成功），供调用方 toast。
   */
  setProvider(id: string, data: SetProviderData): Promise<{ quotaAutoEnabled?: boolean }>
  /** 设置 scoped models 白名单（provider/modelId 复合串数组，序=显示序；[]=清除），返回规范化结果 */
  setScopedModels(models: string[]): Promise<string[]>
  /** 设默认模型（状态经 onDefaults 广播推回，调用方无需本地乐观更新） */
  setDefaultModel(provider: ProviderId, modelId: string): Promise<void>
  /** provider 启用切换（wave4 C1：写 enabledModels 白名单） */
  toggleProviderEnabled(providerId: ProviderId, enabled: boolean): Promise<void>
  /** 按体系移除 provider（catalog 清凭据 / custom 删条目） */
  removeProviderByKind(providerId: ProviderId, kind: 'catalog' | 'custom'): Promise<void>
  // ── provider-instances 设计（api.md 读写面）：实例 CRUD 四 RPC（与 catalog/custom 写策略正交）。 ──
  /**
   * 创建实例。无 id 入参——id 判定与生成在 runtime 侧（三源占用判定：未占用沿用 base id、
   * 已占用生成 `${baseId}-<n>` 递增序号），返回值 providerId = 实际生成的 id，调用方必须
   * 用返回 id 呈现结果与后续动作（禁用入参 base id 充当结果）。拒绝（oauth-only / 保留字 /
   * `!` 凭据 / 非快照 base）以 error envelope reject，reason 可直接展示。
   */
  createProviderInstance(input: {
    instanceOf: ProviderId
    apiKey?: string
    name?: string
  }): Promise<{ providerId: string }>
  /** 更新实例字段（id/instanceOf 不可变）；目标不存在 / 凭据形态非法 reject；reply 回显 providerId */
  updateProviderInstance(
    providerId: ProviderId,
    patch: { name?: string; apiKey?: string },
  ): Promise<{ providerId: string }>
  /** 删除实例（runtime 删除链单点编排）；列表更新经 config.providers 广播推回；reply 回显 providerId */
  deleteProviderInstance(providerId: ProviderId): Promise<{ providerId: string }>
  /** 实例启停（R1：写 enabled 字段，注册层过滤；不删定义与凭据）；reply 回显 providerId */
  setProviderInstanceEnabled(providerId: ProviderId, enabled: boolean): Promise<{ providerId: string }>
  /** 覆盖 skill 加载路径配置（v2 scope 穿越，靠前覆盖靠后） */
  setSkillDirs(dirs: SkillDirConfig[]): Promise<void>
  setAgentDirs(dirs: SkillDirConfig[]): Promise<void>
  setExtensionDirs(dirs: SkillDirConfig[]): Promise<void>
  /** 应用选中的 provider 导入（错误以 envelope 返回，不 reject） */
  applyImportProviders(
    importId: string,
    selectedIds: string[],
  ): Promise<{ result: ProviderImportResult } | { error: { code: string; message: string } }>

  // ── system 设置项（system prompt / 终端 / LLM 重试）──
  /** 保存系统提示词配置（replace + append；失败 reject） */
  setSystemPrompt(config: SystemPromptConfig): Promise<{ config: SystemPromptConfig; corrupted: boolean }>
  /** 保存终端配置（失败 reject） */
  setTerminalConfig(config: TerminalConfig): Promise<{ config: TerminalConfig; corrupted: boolean }>
  /** 保存调用计数刷新阈值（threshold 非正整数或越界 reject） */
  setQuotaCallRefresh(config: QuotaCallRefreshConfig): Promise<{ config: QuotaCallRefreshConfig; corrupted: boolean }>
  /** 保存 LLM 重试配置（整体保存；越界 reject） */
  setRetryConfig(config: LlmRetryConfig): Promise<{ config: LlmRetryConfig; configured: boolean }>
  /** 保存重试规则用户自定义层（校验失败 reject；reply = 服务端读回终态） */
  setRetryRules(customRules: RetryableErrorRule[]): Promise<ServerMessageMap['config.retryRules']>
  /** 整表覆盖写全局默认档位表（校验失败 reject；reply = 服务端读回终态） */
  setModelTiers(tiers: ModelTierInput[]): Promise<ServerMessageMap['config.modelTiers']>
  /** 全量保存网络代理配置（单页单保存语义：一次整页草稿写 ext-config；校验失败 reject） */
  setNetworkProxyConfig(config: NetworkProxyConfig): Promise<ServerMessageMap['config.networkProxy']>
  /** 测试连接（runtime 两段探测：代理可达性 + 经代理出站；归因文案与耗时由 runtime 产出） */
  testNetworkProxy(config: NetworkProxyConfig): Promise<NetworkProxyTestResult>
  /** 重置请求统计（runtime 追加 reset 水位标记；reply = 清零后统计，消费侧直接刷新视图） */
  resetNetworkProxyStats(): Promise<ServerMessageMap['config.networkProxyStats']>

  // ── system 设置项（worktree / 自动重命名 / 智能上下文）──
  setWorktreeRootDir(dir: string): Promise<ServerMessageMap['config.worktreeRootDir']>
  setSetupScript(script: string): Promise<ServerMessageMap['config.setupScript']>
  setBareSetupScript(script: string): Promise<ServerMessageMap['config.bareSetupScript']>
  /** worktree 创建超时（秒） */
  setWorktreeTimeout(timeout: number): Promise<ServerMessageMap['config.worktreeTimeout']>
  setDefaultBaseBranch(baseBranch: string): Promise<ServerMessageMap['config.defaultBaseBranch']>
  setAutoRenameEnabled(enabled: boolean): Promise<ServerMessageMap['config.autoRenameEnabled']>
  /** rename 触发模式（非法值由 runtime 侧归一为默认 first-stop） */
  setRenameMode(mode: RenameMode): Promise<ServerMessageMap['config.renameMode']>
  /** rename 标题生成模型（"provider/modelId"，空串 = 清除回未设置） */
  setRenameModel(model: string): Promise<ServerMessageMap['config.renameModel']>
  /** rename 标题提示词（style + 自定义指令合并写入，reply 归一生效值） */
  setRenamePrompt(style: RenameStyle, instruction: string): Promise<ServerMessageMap['config.renamePrompt']>
  /** 标题最大长度（正整数，非法值由 runtime 归一默认 50） */
  setRenameMaxLength(maxLength: number): Promise<ServerMessageMap['config.renameMaxLength']>
  setSmartContextEnabled(enabled: boolean): Promise<ServerMessageMap['config.smartContextEnabled']>
  /** 压缩模型（"provider/modelId"，空串 = 跟随当前会话模型） */
  setSmartContextCompactModel(model: string): Promise<ServerMessageMap['config.smartContextCompactModel']>
  /** 3 档提醒阈值（token 绝对数，runtime 侧 clamp 升序 3 档） */
  setSmartContextThresholds(thresholds: number[]): Promise<ServerMessageMap['config.smartContextThresholds']>
  /** 排除模型列表（每条完整 provider/modelId，runtime 侧过滤去重） */
  setSmartContextExcludedModels(models: string[]): Promise<ServerMessageMap['config.smartContextExcludedModels']>
  /** 后台压缩触发线（0-1 窗口占比，runtime 侧钳制；reply 回钳制后生效值） */
  setSmartContextAutoCompactThresholdRatio(ratio: number): Promise<ServerMessageMap['config.smartContextAutoCompactThresholdRatio']>
  /** codemode 开关（ok:false = settings.json 损坏拒入，error + corruption 同源错误态；两态信封不 reject） */
  setCodemodeEnabled(enabled: boolean): Promise<CodemodeSetEnabledResult>

  // ── 子代理引擎 ──
  /** 设置全局默认子代理引擎（写 config.json，新 session 生效） */
  setSubagentDefaultEngine(engineId: string): Promise<{ engineId: string }>
  /**
   * 设置 per-engine 默认模型偏好（engine-provider-unification D5：写 config.json
   * engineDefaults 键，runtime 写入前校验 modelRef ∈ 该引擎模型清单；reply = engineId/modelRef 回显）。
   */
  setSubagentEngineDefaultModel(
    engineId: string,
    modelRef: string,
  ): Promise<ServerMessageMap['session.subagentEngineDefaultModelSet']>

  // ── OAuth ──
  /** 启动 OAuth flow（device/callback；started=false + error = 启动失败） */
  oauthLogin(providerId: string): Promise<{ started: boolean; error?: string }>
  /** 中止进行中的 OAuth flow（幂等） */
  oauthCancel(providerId: string): Promise<{ cancelled: boolean }>
  /** 退出登录：移除 auth.json 凭证（幂等；ok=false + error = 移除失败，error 由 runtime 透传） */
  oauthLogout(providerId: string): Promise<{ ok: boolean; error?: string }>

  // ── coding-plan 额度 ──
  /** 额度配置（整对象透传 payload；各可选键缺省 = 不变，enabled=false 不删缓存） */
  configureQuota(payload: QuotaConfigurePayload): Promise<{ ok: boolean; error?: string }>

  // ── pi 启动预设 ──
  /** 设全局默认预设（id 必须存在，否则抛错） */
  setDefaultPreset(presetId: string): Promise<void>
  /** 创建自定义预设（reply 为 runtime 补全后的权威态） */
  createPreset(preset: PiLaunchPreset): Promise<PiLaunchPreset>
  /** 更新预设（内置预设 name/id/builtin 不可改，runtime guard 拦截） */
  updatePreset(preset: PiLaunchPreset): Promise<PiLaunchPreset>
  /** 删除自定义预设（内置不可删） */
  removePreset(presetId: string): Promise<void>

  // ── 扩展 ──
  /** 切换扩展启用/禁用（reply 携带最新扩展列表快照） */
  toggleExtension(name: string, enabled: boolean): Promise<{ extensions: ExtensionInfo[] }>
  /** 切换某包的子开关（`npm:<pkg>#<featureId>` 键）；reply 携带最新扩展列表快照 */
  toggleExtensionFeature(name: string, featureId: string, enabled: boolean): Promise<{ extensions: ExtensionInfo[] }>
  /** npm 包名直装（单步） */
  installExtension(source: string): Promise<void>
  uninstallExtension(name: string): Promise<void>
  /** 本地目录安装（多步第一步：返回候选） */
  installExtensionDir(path: string): Promise<ExtensionDiscoveredPayload>
  /** Git URL 安装（多步第一步：返回候选） */
  installExtensionGitRepository(url: string): Promise<ExtensionDiscoveredPayload>
  /** 完成安装（多步第二步：选中候选落 extensions/） */
  finishExtensionInstall(tempDir: string, selected: string[]): Promise<void>
  /** 放弃安装（清理 tempDir） */
  cancelExtensionInstall(tempDir: string): Promise<void>
  /** 升级扩展（runtime npm 安装最新版）。返回升级结果——upgraded=false 表示远端
   *  已是最新、未执行安装，前端据此展示「已是最新」而非「已升级」。 */
  upgradeExtension(name: string): Promise<ExtensionUpgradeResult>
  setExtensionAutoUpgrade(name: string, enabled: boolean): Promise<void>

  // ── 插件 Provider 来源（provider-plugin-access U6：清单 / 业务方法 / 状态上报 / 输入回传）──
  /** 插件清单可安装视图（Provider 页家族卡数据源 + 本地安装状态 / 可更新标记） */
  listAvailablePlugins(): Promise<PluginListAvailableReply>
  /**
   * 已发现插件列表（plugin.list；S13 家族卡崩溃态判定源——PluginInfo.status 含
   * 'crashed'）。拉为主：进入 family 段拉取是权威态，崩溃广播（onPluginCrashed）
   * 只作增量提示。
   */
  listPlugins(): Promise<PluginInfo[]>
  /**
   * 启用/停用插件（plugin.toggle；reply 携带最新插件列表快照）。S13 重启动作 =
   * off 再 on（ADR-0122：不自动重激活，用户显式触发）。
   */
  togglePlugin(pluginId: string, enabled: boolean): Promise<PluginInfo[]>
  /** 订阅插件崩溃广播（plugin:crashed；S13 家族卡崩溃标记的增量提示，丢失由拉取收敛） */
  onPluginCrashed(h: (payload: { pluginId: string; workerId?: string; error?: string }) => void): () => void
  /** 调插件业务方法（plugin.invoke；reply.result 解包，请求级失败 reject） */
  invokePlugin(pluginId: string, method: string, params?: Record<string, unknown>): Promise<unknown>
  /** 订阅插件业务事件广播（plugin:event；凭据状态上报的增量提示通道，D5 拉为主推补充） */
  onPluginEvent(h: (payload: PluginEventPayload) => void): () => void
  /** text-input 值回传（plugin.uiEvent；fire-and-forget，插件侧始终持有最新值） */
  sendPluginUiEvent(payload: PluginUiEventPayload): Promise<void>
  /** 执行插件树 action-bar 命令（plugin.executeCommand；命令活在插件 fork，不在宿主命令表） */
  executePluginCommand(payload: { pluginId: string; commandId: string; args?: Record<string, unknown> }): Promise<void>
  /**
   * 两段式安装（S27 确认停点）：prepare 下载校验解压至暂存并返回知情面，confirm 提交落盘
   * 并激活，cancel 清理暂存（未确认不发生安装落盘）。
   *
   * optional 为宿主实现兼容差异的契约形态（wire 已完整实装：protocol.ts 三帧 +
   * runtime 两段式编排 + real adapter 无条件挂载；stub 缺省以覆盖降级路径用例），
   * 非「通道未实装」——消费方（Provider 页 resolvePluginInstallPort）以「方法存在
   * 与否」判定安装入口可用性并显式降级（channelUnavailable 文案），不崩溃。
   */
  preparePluginInstall?(packageSpec: string): Promise<PluginInstallPreview>
  confirmPluginInstall?(pluginId: string): Promise<PluginInstallResult>
  cancelPluginInstall?(pluginId: string): Promise<void>
  /**
   * 列出 npm registry 上该插件包的全部已发布版本（安装前版本下拉数据源；
   * versions 降序，latest = dist-tags latest）。optional 为 stub 兼容形态
   * （real adapter 无条件挂载），与安装三成员同款契约；缺失时消费方回退
   * 「直接安装最新版」（免版本选择步骤）。
   */
  listPluginVersions?(packageName: string): Promise<{ versions: string[]; latest: string }>
  /**
   * 清挂载位全局域快照分区（plugin.ui.clearMount，provider-plugin-access U2 悬置二选一
   * 裁决 = ①调用防陈旧）：Provider 页家族切换时调用，防旧家族树残留进快照恢复源。
   * optional 为 stub 兼容形态（real adapter 无条件挂载），与安装三成员同款契约。
   */
  clearPluginMountUi?(mountId: string): Promise<void>

  // ══════════════════════ 订阅（on*，返回取消函数）══════════════════════

  // ── provider / 模型 / 目录 ──
  onProviders(h: (
    p: ProviderInfo[],
    scopedModels?: string[],
    instancesCorrupted?: boolean,
    instancesCorruption?: ProviderInstancesCorruption,
  ) => void): () => void
  /** 聚合模型列表（与 providers 同源，常驻订阅，model.onModels 对应） */
  onModels(h: (m: ModelInfo[]) => void): () => void
  onSkills(h: (s: SkillInfo[]) => void): () => void
  onAgents(h: (a: AgentInfo[]) => void): () => void
  onExtensions(h: (e: ExtensionInfo[]) => void): () => void
  onSkillDirs(h: (d: SkillDirConfig[]) => void): () => void
  onAgentDirs(h: (d: SkillDirConfig[]) => void): () => void
  onExtensionDirs(h: (d: SkillDirConfig[]) => void): () => void
  onDefaults(h: (m: string) => void): () => void
  /** 带 source 的 defaults 订阅（区分 runtime 自动修复默认模型与用户主动设置） */
  onDefaultsWithSource(h: (payload: { defaultModel: string; source?: string }) => void): () => void
  /** skill 缓存失效信号（scope='global' 全局重新拉取 / 'project' 按 cwd 路由） */
  onSkillCacheInvalidated(h: (payload: SkillCacheInvalidatedPayload) => void): () => void

  // ── system 设置项 ──
  onSystemPrompt(h: (cfg: SystemPromptConfig, corrupted: boolean) => void): () => void
  onTerminalConfig(h: (cfg: TerminalConfig, corrupted: boolean) => void): () => void
  /** 调用计数刷新阈值广播（多窗口同步，terminal 范式） */
  onQuotaCallRefresh(h: (cfg: QuotaCallRefreshConfig, corrupted: boolean) => void): () => void
  /** LLM 重试配置广播（多窗口同步） */
  onRetryConfig(h: (payload: { config: LlmRetryConfig; configured: boolean }) => void): () => void
  /** 重试规则视图广播（保存成功后推回，多窗口同步） */
  onRetryRules(h: (payload: ServerMessageMap['config.retryRules']) => void): () => void
  /** 全局档位表广播（config.setModelTiers 成功后推回，多窗口同步；无 sid 全局帧） */
  onModelTiers(h: (payload: ServerMessageMap['config.modelTiers']) => void): () => void
  /** 网络代理配置广播（保存成功后推回，多窗口同步） */
  onNetworkProxyConfig(h: (config: NetworkProxyConfig) => void): () => void

  // ── OAuth 事件 ──
  /** device flow 中间态（验证码 + 验证链接 + 倒计时） */
  onAuthDeviceCode(h: (payload: AuthDeviceCodePayload) => void): () => void
  /** callback flow 中间态（授权 URL + 本地回调端口） */
  onAuthAuthUrl(h: (payload: AuthAuthUrlPayload) => void): () => void
  /** 授权成功（token 已写 auth.json） */
  onAuthSuccess(h: (payload: AuthSuccessPayload) => void): () => void
  /** 授权失败 */
  onAuthError(h: (payload: AuthErrorPayload) => void): () => void
}

/**
 * SettingsTransport 注入点容器（可实例化 seam slot）。
 *
 * 生产用模块级 defaultSlot；测试需要「未注入态」时用 createSettingsTransportSlot()
 * 新建独立 slot 断言 fail-fast，不碰默认 slot（无 reset 后门，实例即隔离）。
 */
export interface SettingsTransportSlot {
  provide(transport: SettingsTransport): void
  /** 未注入时 fail-fast 抛错（防隐式 undefined）。 */
  get(): SettingsTransport
}

export function createSettingsTransportSlot(): SettingsTransportSlot {
  let current: SettingsTransport | null = null
  return {
    provide(transport: SettingsTransport): void {
      current = transport
    },
    get(): SettingsTransport {
      if (!current) {
        throw new Error(
          '[core/domain/settings] getSettingsTransport() called before provideSettingsTransport() — transport not injected',
        )
      }
      return current
    },
  }
}

const defaultSlot = createSettingsTransportSlot()

/** 壳 bootstrap / 测试注入 transport 适配实现（模块级单例）。 */
export function provideSettingsTransport(transport: SettingsTransport): void {
  defaultSlot.provide(transport)
}

/** 获取已注入的 transport。注入前调用 fail-fast 抛错（防隐式 undefined）。 */
export function getSettingsTransport(): SettingsTransport {
  return defaultSlot.get()
}
