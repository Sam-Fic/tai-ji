/**
 * Quota fetcher 注册表 runtime 薄适配（G2：能力层 = @taiji/quota-fetchers 包，本文件
 * 只做三件事——接日志出口、读远程缓存、调包的注册表构建；runtime 内不再留引擎实现）。
 *
 * 对 runtime 其余模块的出口与拆分前同名同签名（五个调用点与测试替身零改动）：
 * - getQuotaFetcher(id)：每次调用读一次远程配置缓存（loadRemoteConfig 纯缓存读、零网络），
 *   把结果作为 overlay 交给能力层的注册表构建纯函数，再按 id 取实现；
 * - listQuotaPresets()：presets 合并视图（远程 presets 整体替换 ?? 基线 QUOTA_PRESETS），
 *   runtime 匹配链与前端下发共用本函数（单一权威）；
 * - isQuotaFetchersRemoteConfig：远程配置域 guard（本体在能力层包，拉取触发点继续用它）。
 *
 * 能力层契约（packages/quota-fetchers/src/index.ts 头注）：fetcher id 是持久化契约
 * （providers.json extras.quota.fetcher）**只增不改名**；远程配置下线某 fetcher →
 * 查注册表返回 null，quota-service 显式失败（不静默回退旧缓存）；手写 fetcher 恒胜
 * （overlay 同 id 声明式配置不生效——引擎设计裁决的混合形态保留）。
 */
import type { QuotaPreset } from '@taiji/shared'
import { QUOTA_PRESETS } from '@taiji/shared'
import type { ProviderQuotaFetcher } from '@taiji/shared/quota-types'
import { logger } from '../../infra/logger.js'
import { buildQuotaFetcherRegistry, isQuotaFetchersRemoteConfig, setQuotaEngineWarnSink, type QuotaFetchersRemoteConfig } from '@taiji/quota-fetchers'
import { loadRemoteConfig } from '../remote-config/remote-config-fetch.js'

// 引擎内核 warn 出口接回 runtime logger（quota-watch 收编后内核改为注入式 sink，
// 缺省静默；runtime 进程在此装配，生产行为与拆分前 logger.warn 逐字一致）。
setQuotaEngineWarnSink((message, details) => logger.warn(message, details))

export { isQuotaFetchersRemoteConfig }
export type { QuotaFetchersRemoteConfig }

/** overlay 现读（纯缓存读侧，零网络）+ 能力层注册表构建（纯函数，overlay 入参注入）。 */
function currentRegistry(): ReturnType<typeof buildQuotaFetcherRegistry> {
  return buildQuotaFetcherRegistry(loadRemoteConfig('quota-fetchers', isQuotaFetchersRemoteConfig))
}

/** id → 可执行 fetcher（id 不存在 = null，quota-service 显式失败不静默）。 */
export function getQuotaFetcher(id: string): ProviderQuotaFetcher | null {
  return currentRegistry().get(id)
}

/**
 * presets 合并视图：远程 presets 整体替换 ?? 基线 QUOTA_PRESETS（shared 常量降级为基线
 * 数据源，不再是运行时权威）。runtime 匹配链与前端下发共用本函数（单一权威）。
 */
export function listQuotaPresets(): QuotaPreset[] {
  const remote = loadRemoteConfig('quota-fetchers', isQuotaFetchersRemoteConfig)
  return remote?.presets ?? QUOTA_PRESETS
}
