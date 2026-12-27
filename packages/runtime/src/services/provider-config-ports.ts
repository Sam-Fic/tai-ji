/**
 * provider 配置域的 ports 类型（ConfigService / helper 的注入能力面）。
 * 从 provider-config-helper.ts 抽出控 max-lines；消费方经原文件 re-export 取用，
 * import 路径不变。
 */
import type { AuthStorage } from './auth/auth-storage.js'
import type { TaijiProviderStore } from './provider-extras-store.js'
import type { ProviderExtrasReader } from './migration/provider-extras-migration.js'

/** auth.json 存储能力（ConfigService 注入，与 ConfigService 构造函数 authStorage 同构）。
 * 不含 'set'——写入唯一经 credentialWriter（A1-4 收尾，AuthService.saveCredential）。
 * export：remote-provider-sync 的 deps 面复用同一形状（防漂移）。
 */
export type AuthStorageAccessors = Pick<AuthStorage, 'remove' | 'hasOAuth' | 'hasOAuthSync' | 'hasCredentialSync' | 'listCredentialIds'>

/**
 * providers.json 存储能力（ConfigService 注入，A1-5 写侧切换）。
 * getExtrasSync：modelStates 清理的写入检查先读（避免无谓写盘/空条目）。
 * cleanScopedModelsResidue：scoped-model——删除链清顶层 scopedModels 中该 provider 条目。
 */
export type ProviderExtrasAccessors = Pick<TaijiProviderStore, 'modify' | 'getExtrasSync' | 'cleanScopedModelsResidue'>

/**
 * providers.json 删除链清理能力（deleteProvider / removeProviderByKind 消费）。
 * M5-05「清残留」不变式扩展到 extras：delete 清 per-provider extras 条目
 * （quota/modelStates/authMethod 不残留，同 id 重建不静默继承旧配置）；
 * cleanScopedModelsResidue（scoped-model）清顶层 scopedModels 的 `providerId/` 前缀条目。
 */
export type ProviderExtrasDeleter = Pick<TaijiProviderStore, 'delete' | 'cleanScopedModelsResidue'>

/**
 * ConfigService 构造器注入的 providers.json 全量能力（五类能力组合，能力分域语义见
 * 各自类型注释）：写（modify）/ 读（getExtrasSync+readAllSync 双读回退）/ 删除链清理
 * （delete + cleanScopedModelsResidue）/ scopedModels 顶层读写 / routes 域读写
 * （provider-aggregation U9——与 scopedModels 同为顶层域，能力对称扩展）。
 */
export type ProviderExtrasServiceDeps = ProviderExtrasAccessors & ProviderExtrasDeleter & ProviderExtrasReader
  & Pick<TaijiProviderStore, 'getScopedModelsSync' | 'modifyScopedModels'>
  & Pick<TaijiProviderStore, 'getAggregationRoutesWithDiagnosticsSync' | 'modifyAggregationRoutes'>

/**
 * quota 副产物清理回调（D12/改动 5，生产形态 = QuotaService.clearProviderState 绑定）。
 * 清除内容：`secrets/<pid>-{cookie,apikey}.txt` 明文 + 内存 lastFailure/lastFetchTime
 * + 额度缓存条目。经 ConfigService.setQuotaStateCleaner 后置回填——ConfigService 不反依赖
 * QuotaService（后者构造依赖前者）；删除链在 extras 条目确认清除后才调用（排序约束见
 * cleanDeleteTail）。
 */
export type QuotaStateCleaner = (providerId: string) => Promise<void>

/** setProvider 的入参形状（原 ConfigService.setProvider 内联类型提取，逐字一致）。 */
export type SetProviderInput = {
  name?: string
  type?: string
  apiKey?: string
  authMethod?: 'api_key' | 'oauth' | 'env_var' | 'ambient'
  /** taiji 远程清单来源标记（remote-config 域 1；QuickSetup 从 taiji 模板创建时回传）。 */
  remoteSource?: string
  baseUrl?: string
  /** provider 级自定义请求头（B-4a，pi ProviderConfigSchema 内字段）。 */
  headers?: Record<string, string>
  /** 是否把 apiKey 写入 Authorization header（B-4a，pi ProviderConfigSchema 内字段）。 */
  authHeader?: boolean
  models?: Array<string | { id: string; name?: string; api?: string; baseUrl?: string; reasoning?: boolean; maxTokens?: number; contextWindow?: number; input?: Array<'text' | 'image'>; thinkingLevelMap?: Record<string, string | null>; enabled?: boolean; cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; tiers?: Array<{ inputTokensAbove: number; input: number; output: number; cacheRead: number; cacheWrite: number }> }; headers?: Record<string, string>; compat?: Record<string, unknown>; /** 锁定标记：显式布尔落盘；undefined = 保留 base 既有值 */ userLocked?: boolean; /** 直拉来源标记：显式布尔落盘；undefined = 保留 base 既有值 */ discoveredFromCatalog?: boolean }>
  enabled?: boolean
}
