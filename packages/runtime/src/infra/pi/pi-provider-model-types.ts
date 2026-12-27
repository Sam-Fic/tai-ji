/**
 * pi models.json / settings.json 的 schema 类型（对齐 pi 的模型与 provider 配置形态）。
 * 从 pi-provider-store.ts 抽出控 max-lines；消费方经原 barrel re-export 取用，import
 * 路径不变。
 */

// ── 类型定义（对齐 pi models.json / settings.json 的 schema）────

export interface PiModelDefinition { // oe-exempt:20261202:framework:pi models.json schema 对齐类型（对齐外部 pi 形态的 SSOT，消费方经 barrel re-export）
  id: string
  name?: string
  api?: string
  baseUrl?: string
  reasoning?: boolean
  /** model 级启停（W1）。省略时默认 true，向上兼容存量数据。 */
  enabled?: boolean
  input?: Array<'text' | 'image'>
  contextWindow?: number
  maxTokens?: number
  headers?: Record<string, string>
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
  compat?: Record<string, unknown>
  thinkingLevelMap?: Record<string, string | null>
  /**
   * 锁定标记（官网目录直拉域覆盖豁免判据，寄生字段）：true = 系统自动写（直拉覆盖 /
   * 快照收录退位 / 精修下发）对本条目一律跳过，用户手动编辑不受限。缺键 = 未锁定。
   * 实装依据（pi 1.8.0 model-config.js）：models.json 全部 schema 无 additionalProperties
   * 约束，未知键合法透传，pi 运行时只读——字段不丢不被拒载。
   */
  userLocked?: boolean
  /** 直拉来源持久标记（仅 models.json 写侧来源判别用；已落盘条目可执行，不经 ProviderInfo 展示排除）。 */
  discoveredFromCatalog?: boolean
}

export interface PiProviderConfig { // oe-exempt:20261202:framework:pi models.json schema 对齐类型（对齐外部 pi 形态的 SSOT，消费方经 barrel re-export）
  name?: string
  baseUrl?: string
  apiKey?: string
  api?: string
  /** 认证方式（寄生字段，仅存量数据兼容读）。A1 后权威存 config/providers.json（TaijiProviderStore）。 */
  authMethod?: 'api_key' | 'oauth' | 'env_var' | 'ambient'
  /** provider 级启停（W1）。省略时默认 true，向上兼容存量数据。 */
  enabled?: boolean
  headers?: Record<string, string>
  authHeader?: boolean
  models?: PiModelDefinition[]
  modelOverrides?: Record<string, Record<string, unknown>>
  /**
   * Coding Plan 额度查询配置（寄生字段，仅存量数据兼容读）。
   * A1 后权威存 config/providers.json（TaijiProviderStore），models.json 不再写入；
   * 此字段仅供迁移（stripParasiticFields）与迁移失败窗口的双读回退读取。
   */
  quota?: {
    /** 用户手动指定的 fetcher id（省略时 QuotaService 自动按 baseUrl/name 匹配）。 */
    fetcher?: string
    /** 是否启用额度查询。 */
    enabled: boolean
    /** cookie 类 provider 的 cookie 是否已写入 secrets（布尔态，明文不入 models.json）。 */
    cookieSet?: boolean
    /**
     * api-key 类 provider 是否有 Coding Plan 专属 API Key（明文存 secrets，不写 models.json）。
     * 未设置/false = 复用 provider.apiKey。
     */
    apiKeySet?: boolean
  }
}

export interface PiModelsConfig { // oe-exempt:20261202:framework:pi models.json schema 对齐类型（对齐外部 pi 形态的 SSOT，消费方经 barrel re-export）
  providers: Record<string, PiProviderConfig>
}

// services 层消费方别名（pi 词汇边界：PiXxx 类型只许 infra/pi 内部命名，消费方
// 经别名取只读快照视图——readModels/getProviderConfig 返回值的引用形态）
export type ProviderConfigView = PiProviderConfig
export type ModelsConfigView = PiModelsConfig
