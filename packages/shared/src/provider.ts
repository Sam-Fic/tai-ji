/**
 * Provider 机器标识品牌类型（design provider-arch-hardening §3.3 D2 / Phase 2）。
 *
 * 编译期拦截 id（小写机器标识如 `xiaomi-token-plan-cn`）与显示名（`name`，如 "Xiaomi Token Plan CN"）
 * 的混淆——两者同为 string，靠人工约定区分，曾导致 ModelSelectPopover 把 name 当 id 传给 pi
 * 致 "Model not found"（commit cd41254ba 局部修一处）。品牌类型编译期擦除，运行时行为零变化。
 *
 * 反序列化边界（settings.json `defaultProvider` / auth.json key / builtin-providers.json `id`）
 * 从磁盘读出是裸 string，用 `as ProviderId` 提升（design D5，先不加运行时 guard，P5 审查清单）。
 */
import type { QuotaCredentialSource } from './quota-types'

declare const __providerIdBrand: unique symbol
export type ProviderId = string & { readonly [__providerIdBrand]: true }

/**
 * Model 机器标识。暂不品牌化（混淆面低，保持 string）。
 */
export type ModelId = string

/**
 * 内置 provider 模板中的 model 摘要（DM3/IF2，wave 1 builtin-providers.json schema）。
 * 与 BuiltinProviderTemplate.models 元素结构严格对齐，前端/runtime/renderer 共用。
 *
 * 11 字段契约（design §4.2 / 附录 A.4，wave 2 扩展）：id/name/api/baseUrl/reasoning/input/
 * cost/contextWindow/maxTokens/thinkingLevelMap/compat。生成脚本（gen-builtin-providers.mjs）
 * 恒输出 11 键；thinkingLevelMap/compat 在 pi-ai model 无定义时置 null（不省略）。
 */
export interface BuiltinModelSummary {
  id: string
  name: string
  /**
   * 模型级协议（pi model.api）。optional：overlay 归一化不再用空串捏造缺省
   * （design catalog-provider-field-authority §3.3 D7），缺失 = 该模型无显式协议，
   * 由消费方按 pi 语义回落；快照条目恒有值，消费方须容忍缺省（旧消费方行为不变）。
   */
  api?: string
  baseUrl?: string
  reasoning: boolean
  input: string[]
  cost?: {
    input?: number
    output?: number
    cacheRead?: number
    cacheWrite?: number
    /** 请求级分档定价（OpenAI 长上下文等），最高匹配阈值整单生效。 */
    tiers?: Array<{
      inputTokensAbove: number
      input: number
      output: number
      cacheRead: number
      cacheWrite: number
    }>
  } | null
  contextWindow: number
  maxTokens?: number | null
  /** pi 思考档位映射：key 存在且 value≠null = 可用，value=null = 不支持。 */
  thinkingLevelMap?: Record<string, string | null> | null
  /** OpenAI 兼容协议覆写（forceAdaptiveThinking / supportsStrictMode 等）。 */
  compat?: Record<string, unknown> | null
  /**
   * 官网目录直拉发现标记（模板发现通道，D8）：仅展示层——条目未进执行配置（models.json），
   * 候选过滤（selectModelCandidates）据此排除，设置页据此显「官网新模型」徽章 + 单条添加
   * 入口。快照/overlay 条目恒缺省。
   */
  discoveredFromCatalog?: boolean
}

/**
 * 内置 provider 模板（DM3/IF2，wave 1 builtin-providers.json schema）。
 * 由 config.listBuiltinProviders RPC 暴露给前端（wave 2）。
 * 可选字段（api/baseUrl/apiKeyName/oauthName/logoUrl）按 JSON 实际出现情况标注 optional。
 */
export interface BuiltinProviderTemplate {
  id: string
  name: string
  /**
   * 构建期 artifact：gen-builtin-providers.mjs 为对齐 provider 级单值 schema 捏造
   * （取 models[0].api 冒充 provider 协议）。禁止新代码消费——展示用 runtime 派生值
   * （ProviderInfo.api，design §3.3 D5）。
   */
  api?: string
  /**
   * 构建期 artifact：gen-builtin-providers.mjs 的 `provider.baseUrl ?? ''`（pi 无此字段时为空串）。
   * 禁止新代码消费——展示用 runtime 派生值（ProviderInfo.baseUrl，design §3.3 D5）。
   */
  baseUrl?: string
  authMode: 'api_key' | 'oauth' | 'both' | 'ambient'
  envVars: string[]
  oauthSupported: boolean
  apiKeyName?: string
  oauthName?: string
  modelCount: number
  models: BuiltinModelSummary[]
  logoUrl?: string
  /** OAuth flow 配置（prebuild 从 pi-ai dist/auth/oauth/*.js 提取，仅 oauthSupported provider 有值）。 */
  oauthConfig?: BuiltinOAuthConfig
  /**
   * taiji 远程清单来源标记（remote-config 域 1）：值 = 清单条目 id。pi catalog 快照条目
   * 无此字段。前端 QuickSetup 据此走「落盘 baseUrl/api/models」分支（非 catalog——模型
   * 必须进 models.json），runtime 据此写 extras remoteSource 标记（远程模型更新的唯一判据）。
   */
  remoteSource?: string
}

/**
 * OAuth 流程配置（slice design I7/C1）。
 * openrouter 为公开 PKCE flow：无 clientId（noClientId=true）+ 动态端口（callbackPort 缺省）。
 */
export interface BuiltinOAuthConfig {
  clientId: string
  noClientId?: boolean
  flow: 'device' | 'callback' | 'both'
  endpoints: {
    authorize?: string
    token?: string
    deviceCode?: string
    verify?: string
  }
  scopes: string[]
  callbackPort?: number
}

export type ProviderStatus = 'connected' | 'not_configured' | 'error'

/**
 * Provider 体系来源（DM1，wave1）。聚合层（listProviders）标注，renderer 据此收窄操作。
 *
 * - 'catalog'：定义来自 pi 二进制内置 catalog，凭据在 auth.json，models.json 可有 override
 * - 'custom'：定义全在 models.json（含 apiKey）
 * - 'aggregation'：模型路由聚合条目（provider-aggregation D4 ①）——单一固定 id 聚合
 *   provider（保留 id，见 shared aggregation.ts AGGREGATION_PROVIDER_ID）承载全部模型路由，
 *   models 数组每项 = 一条路由条目；无凭据无 baseUrl（路由端点出站走其 provider 的既有
 *   通道，AX4），模型链消费方（model.list / scopedModels / 默认模型）照常消费，非模型
 *   消费方（ProviderPage 渠道列表 / NetworkPage 服务商行）按 kind 排除渲染——显式清单见
 *   设计 D4 ① (a)(b)。
 * - 'instance'：内置 provider 实例（provider-instances 设计）——同一内置 provider 的
 *   多凭据/多额度池副本，定义与凭据存 taiji 自有 provider-instances.json（零 pi 文件
 *   写入）；instanceOf 指向编译期快照内置 id；生命周期与 base 全独立（G7）。
 */
export type ProviderKind = 'catalog' | 'custom' | 'aggregation' | 'instance'

export interface ProviderInfo {
  id: ProviderId
  name: string
  /**
   * 协议（design catalog-provider-field-authority §3.3 D5 派生语义，runtime 聚合层下发、
   * 前端零推导）：catalog = 按合并模型集派生——全模型同 api → 该值；混合协议 / 全空 → undefined
   * （前端展示「按模型分发」）。custom = provider 级定义值。
   */
  api?: string
  /**
   * 请求端点（同 D5）：catalog = 用户网关优先（override 非空 baseUrl 原值下发）；无网关时按
   * 合并模型集派生——全模型同值且非空 → 该值；混合 / 全空缺省 → undefined（前端分别展示
   * 「内置端点（按模型分发）」「内置目录未提供」）。custom = provider 级定义值。
   */
  baseUrl?: string
  apiKeySet: boolean
  /**
   * 认证方式（展示用，design §6.5）。由内置模板/导入/编辑流程标注。
   * 注意与 BuiltinProviderTemplate.authMode 语义区分：authMethod 描述「当前凭据形态」
   * （env_var = 已用 $ENV 引用），authMode 描述「provider 支持的认证能力全集」。
   */
  authMethod?: 'api_key' | 'oauth' | 'env_var' | 'ambient'
  headers?: Record<string, string>
  authHeader?: boolean
  status: ProviderStatus
  models: Array<{
    id: string
    name?: string
    api?: string
    baseUrl?: string
    reasoning?: boolean
    input?: Array<'text' | 'image'>
    contextWindow?: number
    maxTokens?: number
    thinkingLevelMap?: Record<string, string | null>
    cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
    compat?: Record<string, unknown>
    /**
     * model 级自定义请求头（读侧透传，与 SetProviderData.models[].headers 写路径对称，
     * pi ModelDefinitionSchema 内字段）。runtime listProviders 聚合处从 models.json 条目
     * 透传；无此字段的模型缺省（向后兼容）。
     */
    headers?: Record<string, string>
    /** model 级启停（W2）。省略时默认 true，供 aggregateModels 过滤判断。 */
    enabled?: boolean
    /**
     * 用户锁定标记（官网目录直拉域，D8 锁定语义）：true = 该条目对一切系统自动写
     * （官网直拉覆盖 / 域 5 精修修正 / 快照发版收录退位）豁免——用户手动编辑永远自由，
     * 锁定的对抗方是系统自动写。缺键/false = 未锁定（跟随权威源维护）。写链「显式布尔
     * 才写」约定见 runtime applyModelBaseFields；落盘形态 = models.json 条目级字段
     * （pi schema 无 additionalProperties 约束，未知键合法透传）。
     */
    userLocked?: boolean
    /**
     * 条目来源标注（B-2 聚合层配合，design §3.6）：catalog provider 的混合模型列表区分
     * builtin catalog 副本条目与 models.json override 条目（同 id 被 override 覆盖的也标
     * 'override'——它已被用户定义覆盖）。custom provider 的模型全部是用户定义，不标（省略）。
     * optional 向后兼容（旧消费方无此字段行为不变）。
     */
    source?: 'builtin' | 'override'
    /**
     * 支持的思考档位（U5 能力注册表 view-ready 字段）：runtime 用 pi-ai 同源
     * getSupportedThinkingLevels 离线算好下发（reasoning 缺失/false → ['off']，
     * 与 pi 两级门控逐字节一致），renderer 零推导——档位 UI 直接消费，禁止前端
     * 再从 thinkingLevelMap 自算（影子推断是事故 B 根因之一）。缺省 = 未标注
     * （标注链路失败/版本错配时的过渡态），消费方经 normalizeSupportedLevels
     * 归一到默认五档——与 pi 两级门控可能不一致（reasoning:false 模型），仅作
     * 过渡兜底，正常链路不应命中。
     */
    supportedLevels?: string[]
    /**
     * 官网目录直拉发现标记（模板发现通道，D8，展示层用不进 models.json）：设置页据此
     * 显「官网新模型」徽章 + 单条添加入口；候选过滤（selectModelCandidates）据此排除
     * （条目未落盘，pi 执行侧不可选）。快照/override 条目恒缺省。
     */
    discoveredFromCatalog?: boolean
    /**
     * 已持久化的官网端点直拉新模型标记（设置页徽章展示用，如「官网新模型」）。
     * 与 discoveredFromCatalog 严格区分：本字段只作展示标识，不进候选排除与
     * isModelInRegistry 执行校验排除——此类条目已落盘可执行。
     */
    catalogFetched?: boolean
  }>
  enabled?: boolean
  /**
   * 该 provider 行最近一次成功拉取模型目录（官网 /models 直拉）的时间戳（epoch ms）。
   * 仅拉取成功且落盘后更新（即使无新增模型）；拉取失败或节流跳过不更新；从未成功拉取则缺省。
   * 数据源 = <dataDir>/provider-catalog-discovery-state.json 的 providers[row.id].checkedAt。
   */
  modelCatalogRefreshedAt?: number
  /**
   * K8 常驻定义行（provider-instance-identity F2）：taijiExtra 渠道未配置时的目录占位行。
   * 该行不是用户资产——启停开关与移除按钮不适用（renderer 据此隐藏两个无效动作：开关会被
   * 未配置门控拉回、移除无可清凭据），已接入计数也不把它算接入（F1 判据走 enabled）。
   * 只在未配置定义行上为 true；填入凭据后同一行无缝转正（字段消失）。
   */
  builtinDefinitionRow?: boolean
  /** 体系来源，聚合层（listProviders）标注。renderer 据此收窄操作（移除文案/编辑限制）。见 DM2。 */
  kind?: ProviderKind
  /** catalog provider 是否有 models.json override 条目；custom 恒 undefined。renderer 据此判断「移除」会清掉什么。见 DM2。 */
  hasOverride?: boolean
  /**
   * 实例所属 base（kind='instance' 专属）：指向编译期快照内置 id（pi catalog ∪ taijiExtra，
   * 快照成员判定 F4）。前端实例行标识与按 base 分组消费本字段；非实例行恒 undefined。
   */
  instanceOf?: ProviderId
  /** Coding Plan 额度查询配置（可选；未配置 = 不查额度）。 */
  quota?: {
    /**
     * 使用的 fetcher id（手动指定，匹配 QuotaPreset.fetcher / ProviderQuotaFetcher.id）。
     * 未设置时由 QuotaService 自动按 baseUrl/name 匹配 QUOTA_PRESETS。
     */
    fetcher?: string
    /** 是否启用额度查询。 */
    enabled: boolean
    /**
     * cookie 类 provider 的 cookie 是否已写入 runtime（布尔态，明文不入前端）。
     * api-key 类复用 ProviderInfo.apiKeySet，无需此字段。
     */
    cookieSet?: boolean
    /**
     * api-key 类 provider 是否有 Coding Plan 专属 API Key（明文存 secrets 目录，不写 models.json）。
     * 未设置/false = 复用 ProviderInfo.apiKey（provider 的 API Key）。
     */
    apiKeySet?: boolean
    /**
     * 凭证来源（D3，coding-plan-quota-config-ux §6.4）。未设置 = 按 resolveQuotaCredentialSource
     * 推断（兼容历史数据：apiKeySet=true → exclusive，否则 provider）。
     */
    credentialSource?: QuotaCredentialSource
    /**
     * 用户维度隔离参数（2026-10 泛化，原 workspace 单字段）：键 = QuotaPreset.params 声明
     * 的 param key（如 opencode/opendesign 的 workspaceUrl 规范 URL，非凭证可明文回显）。
     * 未配置 = 查询返回 not_configured（D1-3，timeout-audit-hygiene-batch）。
     */
    params?: Record<string, string>
    /**
     * @deprecated 旧版单 workspace 字段（2026-10 泛化前持久化）。读侧映射为
     * params.workspaceUrl 兼容（见 quota-service resolveParamsValue）；写侧不再产出。
     */
    workspace?: string
  }
}

/**
 * provider-instances.json 单条实例（provider-instances 设计，schema 权威 =
 * docs/provider-instances/api.md 存储节）。字段注释写「为什么是这条」。
 *
 * 端点不在实例面：baseUrl / headers / authHeader 不属于实例（端点与请求头属 provider 定义层，
 * 同一 provider 的多实例共享同一端点）。存量文件里的这三个键由读侧剥除、下次重写时不再
 * 输出，故本类型不声明它们——实例不携带端点覆盖由类型收口。
 */
export interface ProviderInstance {
  /**
   * 全链身份键（上游 F1）。首实例可 = base id（D-3：占用判定未占才沿用）；后缀形态 =
   * 强制递增序号 `${baseId}-<n>`（不允许自定义后缀）；保留字 aggregation 拒绝；
   * 持久化契约只增不改名（quota fetcher id「只增不改名」同型——改名即断链：defaultModel、
 *   enabledModels pattern、extras、zcode 镜像全部失配）。
   */
  id: string
  /**
   * 必填，= 编译期快照内置 id（pi catalog ∪ taijiExtra）。只允许指向快照 id、不允许指向
   * 另一实例 id——杜绝链式实例化，删除语义与模型源路由才可单跳判定（模型源 = instanceOf
   * 的 base 定义，G8）。
   */
  instanceOf: ProviderId
  /** 展示名；缺省 = base 模板名 + 实例后缀（读侧派生）；仅展示，不参与身份判定。 */
  name?: string
  /**
   * 实例凭据唯一落点（G3/D-2）：明文字面量；$ENV 模板原样透传（pi 侧展开）；`!` 前缀
   * 创建即拒（R12——不向 pi 注入 shell 执行通道）。不落 pi auth.json。
   */
  apiKey?: string
  /**
   * 可选 override 预留位：一期添加流不产生、读侧宽容支持（存在即整表覆盖该实例模型集）；
   * 条目为模型选择（id / enabled），必填字段按 base 当前定义折叠。裁剪 UI 不做。
   * 字段保留只为前向兼容（只增不改演进）。
   */
  models?: Array<Record<string, unknown>>
  /**
   * 官网 /models 直拉新增的「非 base 快照」完整模型定义集（实例自有增量数据）。
   * 与 models（选择覆盖位，仅按 base 定义折叠 id）语义分离：本字段条目自带完整定义
   * （api / baseUrl / contextWindow / input 等），由 pi 实例注册桥并入 config.models
   * （含 refreshModels 钩子返回值）与 runtime 实例可见集/默认裁定合并集（同 id 时 base
   * 条目优先，本字段只追加新 id），不剥除模型级 baseUrl。删除实例随文件条目一并清除。
   */
  discoveredModels?: DiscoveredModelDefinition[]
  /**
   * 缺省 true；false = 注册层过滤不注册进 pi，定义与凭据保留（R1）。停用对新会话即刻生效。
   */
  enabled?: boolean
}

/**
 * 实例增量直拉模型的落盘完整定义（写侧保证 id/name/api/baseUrl/contextWindow/input/reasoning
 * 非缺省——pi 注册期无需回 base 定义折叠即可独立成模）。
 */
export type DiscoveredModelDefinition = {
  id: string
  name: string
  api: string
  baseUrl: string
  contextWindow: number
  reasoning: boolean
  input: Array<'text' | 'image'>
  maxTokens?: number
  thinkingLevelMap?: Record<string, string | null>
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
  compat?: Record<string, unknown>
  userLocked?: boolean
  /** 落盘来源标记（存储层退位/合并语义用；投影到 ProviderInfo.models 时转 catalogFetched） */
  discoveredFromCatalog?: boolean
}

/** provider-instances.json 文件结构（version 恒写 1、读侧不解读：演进由「只增不改 + 缺省值兼容读」承载，不建版本分叉迁移器）。 */
export interface ProviderInstancesFile {
  version: 1
  /** 数组：实例与 base 平级（G7），顺序即设置页呈现序（不引入排序字段）。 */
  instances: ProviderInstance[]
}

export interface ModelInfo {
  id: ModelId
  name: string
  providerId: ProviderId
  providerName: string
  api?: string
  reasoning?: boolean
  contextWindow?: number
  maxTokens?: number
  thinkingLevelMap?: Record<string, string | null>
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
  enabled?: boolean
  /**
   * 模型路由标记（provider-aggregation F2 契约前移）：true = 该条目是模型路由（聚合
   * provider 下的路由条目，id 段 = 路由 id，复合串 <聚合providerId>/<routeId>）。runtime
   * 目录注入时标注（D4 ①）；undefined = 物理模型（向后兼容，既有构造点零改动）。选择器
   * 分组与徽标（U6）、路由相关 UI 判别统一消费本字段——禁止消费方按 providerId 字面值
   * 自行推断（保留 id 判别单点在 shared aggregation.ts isAggregationModelRef）。
   */
  aggregation?: boolean
}

/**
 * pi 凭据缺失错误文本词表（U3/AX5 出站错误结构化映射的判定依据）。pi 实装两形态
 * （node_modules 实装版 1.0.0 亲读）：
 * - 形态一「No API key」前缀三变体：setModel checkAuth `No API key for ${provider}/${id}`
 *   （agent-session.js:1912）；pi-ai 出站请求构造 `No API key for provider: ${provider}` 与
 *   `No API key provided for provider "${provider}"`（pi-ai dist api/*.js）——共同前缀
 *   PI_CREDENTIAL_MISSING_PREFIX。
 * - 形态二「虚拟模型路由 resolveModel 凭据拦截」（model-runtime.js:745-749，agg-error-presentation
 *   剧本真机逐字捕获；探针 PS-98）：`Virtual model <聚合p>/<路由id> routed to <端点p>/<端点id>,
 *   which has no credentials.`——前缀非 No API key，按 PI_VIRTUAL_ROUTE_NO_CREDENTIALS_PATTERN
 *   整体形态判定，端点标识取 routed to 与 which has no credentials 之间的复合串。
 * pi 版本升级后文本变更即映射失守——两形态与虚拟模型注册时序已登记 pi-semantics 探针
 * （PS-75 形态一 / PS-98 形态二 / PS-99 registerVirtualModel 幂等替换 + pending flush
 * 先于 --model 解析；PI_MODEL_NOT_FOUND_PREFIX 同族见 PS-41），受 C-proc-08 版本门禁
 * 在 pi 升级时强制重验（探针 = pi-semantics-virtual-route.test.ts）。
 *
 * 驻留 @taiji/shared（C-comm-01 分层修复）：纯常量 + 纯字符串处理，凭据文案与 provider
 * 语义同域——runtime 切换链分型（session-model-control）与 infra 出站呈现映射
 * （event-adapter）共用同一词表，infra 不得反向 value import services 层。
 */
export const PI_CREDENTIAL_MISSING_PREFIX = 'No API key'

/** 形态二判定：routed to 与 which has no credentials 尾锚之间的复合串为端点标识（捕获组）。 */
export const PI_VIRTUAL_ROUTE_NO_CREDENTIALS_PATTERN = /routed to (.+), which has no credentials\.?$/

/**
 * 出站错误结构化映射（U3/AX5 runtime 半边）：pi 凭据缺失文本 → 含端点名与恢复指引的
 * 呈现文案。命中返回结构化文案；非命中返回 undefined（调用方原样透传）。
 *
 * 范围裁断（设计检查点范围澄清，2026-11-06 D9）：映射仅覆盖真实会发生的错误形态——
 * 凭据缺失（No API key 词表 + 虚拟路由 routed to 形态）结构化映射；厂商失败错误
 * （HTTP 401/429/5xx 文本）无统一形态，不建映射词表（防永不触发的死分支），原文经
 * 既有 stream_error 通道透传呈现。resume-发消息路径不存在本类错误（扩展禁用/删除后
 * 重开会话按 UD9 回落物理模型正常出话），不为它准备分支。
 */
export function formatCredentialMissingPresentation(raw: string): string | undefined {
  // 形态二：虚拟模型路由 resolveModel 凭据拦截（不以 No API key 开头，先行判定）。
  if (!raw.startsWith(PI_CREDENTIAL_MISSING_PREFIX)) {
    const routed = PI_VIRTUAL_ROUTE_NO_CREDENTIALS_PATTERN.exec(raw)
    return routed === null ? undefined : credentialMissingPresentation(routed[1] ?? raw)
  }
  // 形态一端点标识提取：变体形态依次尝试——`No API key for <p>/<m>`、`No API key for provider: <p>`、
  // `No API key provided for provider "<p>"`；全不匹配时退化为原文尾部（端点名不可解析也
  // 不丢呈现——指引仍完整）。
  const refMatch = /^No API key for ([^\s:]+\/[^\s:]+)$/.exec(raw)
  const providerColonMatch = /^No API key for provider: (.+)$/.exec(raw)
  const providerQuotedMatch = /^No API key provided for provider "(.+)"$/.exec(raw)
  const target = refMatch?.[1] ?? providerColonMatch?.[1] ?? providerQuotedMatch?.[1] ?? raw
  return credentialMissingPresentation(target)
}

/** 凭据缺失结构化呈现的公共尾段（端点名 + 失败原因 + 恢复指引，两形态同构产出）。 */
function credentialMissingPresentation(target: string): string {
  return `模型调用失败：${target} 的凭据缺失或已失效，请到设置页 Provider 分区更新该渠道的 API Key`
}

/**
 * 回合失败错误的用户呈现（单点组合）：命中凭据缺失词表 → 结构化映射；未命中原样透传。
 *
 * 消费点（同一组合此前在 runtime event-adapter 两出口内联——live 链的 message.complete
 * errorMessage 与 stream_error content；本函数收编后重放链 core apply-entry-convert 复用
 * 同一实现，live 与重放对同一失败条目产出逐字相同的错误文本）。
 */
export function formatTurnErrorPresentation(raw: string): string {
  return formatCredentialMissingPresentation(raw) ?? raw
}

export interface SkillInfo {
  id: string
  name: string
  description: string
  /**
   * 目录级管道模型下恒为 true（目录在 = 启用，ADR-0021 §5）。
   * 前端不再渲染文件级开关；保留字段仅为兼容历史消费方，后续废弃。
   */
  enabled: boolean
  source: string
  triggers: string[]
  argumentHint?: string
  // UI 扩展字段（由后端下发或前端补充）
  sourcePath?: string
  sourceIcon?: string
  fileSize?: string
  tools?: string[]
  content?: string
  tag?: string
  /**
   * 生效标注（ADR-0021 §5）：同名多来源合并后，优先级最高（数组靠前）的那条标 true。
   * UI badge 链第一个标「生效」。
   */
  effective?: boolean
  /**
   * 同名多来源 badge 链（ADR-0021 §5）：每个来源一项，按优先级排序（强制 > 可选；可选内按 skillDirs 数组顺序）。
   * 单来源条目可省略；前端据此渲染多源覆盖可视化。
   */
  sources?: Array<{ source: string; sourcePath: string }>
}

export type ScanSourceType = 'pi' | 'claude' | 'agents' | 'custom'

/**
 * discovery.json schema v2（ADR-0021 §1）—— skill/agent/extension 加载路径的唯一真相源。
 * 位于 `<piAgentDir>/discovery.json`（<dataDir>/agent/discovery.json）。
 *
 * v2 嵌套结构：每个 kind 拆 projectPaths（项目级，跟随 cwd，可含相对路径如 .agents/skills）
 * 与 globalPaths（全局级，限绝对路径如 ~/.pi/agent/skills）。
 * 合并语义：resolveLoadPaths(cfg, kind) = dedupe([...cfg[kind].projectPaths, ...cfg[kind].globalPaths])，
 * 项目在前 = 项目优先级 > 全局（靠前覆盖靠后，§1.1 层 3）。
 *
 * 强制目录不进此文件（桥接层硬编码注入）。
 *
 * extension：用户勾选的外部 extension 扫描目录（P1 pi 原生 + P2 taiji + 自定义），
 * 复刻 pi 的 collectAutoExtensionEntries 扫描。npm 安装的 extension 不进此文件（走 settings.json packages[]）。
 *
 * 从 v1 迁移见 migrateDiscoveryV1ToV2（discovery-migrate.ts）。
 */
export interface DiscoveryConfig {
  // eslint-disable-next-line no-magic-numbers -- schema 版本字面量（存量，无法提取常量）
  version: 2
  skill: { projectPaths: string[]; globalPaths: string[] }
  agent: { projectPaths: string[]; globalPaths: string[] }
  extension: { projectPaths: string[]; globalPaths: string[] }
}

/**
 * discovery.json schema v1（旧扁平结构，保留供迁移用）。
 * skillDirs / agentDirs / extensionDirs 是有序扁平数组，靠前覆盖靠后。
 * 读取 v1 时经 migrateDiscoveryV1ToV2 按路径特征归类（相对→project / 绝对→global）后升级为 v2。
 * 不再有新代码直接构造 v1；保留类型仅为 deserialize 兼容旧文件。
 */
export interface DiscoveryConfigV1 {
  version: 1
  skillDirs: string[]
  agentDirs: string[]
  extensionDirs: string[]
}

/**
 * UI 加载路径配置项（层 A）。
 * path: 目录路径（~/.pi/agent/skills 等）。
 * enabled: 是否进 discovery.json 数组（目录在 = 加载，ADR-0021 §5）。
 * scope: 路径归属（v2）——'project' 写入 cfg[kind].projectPaths，'global' 写入 cfg[kind].globalPaths。
 *   由生产端（UI/settings-message-handler）显式标注，消费端（skill-dirs.ts）直接读 scope 决定加载归属，
 *   不再按 isAbsolute 推断（方案 §2.5 路径 A 配套）。必填，强制所有生产端显式标注。
 * 排序由数组顺序承载（可拖排序），故 UI 侧是有序 SkillDirConfig[]。
 */
export interface SkillDirConfig {
  path: string
  enabled: boolean
  scope: 'project' | 'global'
}

export interface ScannedSkillInfo {
  id: string
  name: string
  description: string
  sourceType: ScanSourceType
  sourcePath: string
  triggers: string[]
  argumentHint?: string
  content: string
  fileSize?: string
  tools?: string[]
  alreadyImported: boolean
}

export interface ScannedAgentInfo {
  id: string
  name: string
  description: string
  sourceType: ScanSourceType
  sourcePath: string
  content: string
  icon?: string
  tools?: string[]
  alreadyImported: boolean
}

export interface AgentInfo {
  id: string
  name: string
  description: string
  enabled: boolean
  modelStrategy: string
  icon?: string
  // UI 扩展字段（由后端下发或前端补充）
  source?: string
  sourceType?: string
  iconBg?: string
  type?: string
  tools?: string[]
  modelBind?: string
  modelTags?: { power?: string; efficient?: string; fast?: string }
  overrideParams?: boolean
  params?: { depth: number; width: number; tokens: number; rounds: number }
  content?: string
  /** 生效标注（ADR-0021 §5），语义同 SkillInfo.effective。 */
  effective?: boolean
  /** 同名多来源 badge 链（ADR-0021 §5），语义同 SkillInfo.sources。 */
  sources?: Array<{ source: string; sourcePath: string }>
}
