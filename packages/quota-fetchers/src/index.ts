/**
 * Quota fetcher 能力层注册表（基线 ∪ overlay → id→实现，纯函数）。
 *
 * 「怎么查某个 provider 的额度」的能力单源：声明式引擎（declarative-engine）+ 基线
 * 配置（baseline-fetchers.json）+ 手写 fetcher（opendesign）+ 本注册表构建。消费方
 * （runtime 薄适配、守望 CLI）各自把 overlay 注入进来，本包零 runtime 依赖、不读盘、
 * 不联网——overlay 是入参。
 *
 * - 基线 = baseline-fetchers.json（随发版更新，恒可用兜底；包加载时 guard 校验一次，
 *   损坏 = 构建期错误随 CI 暴露）；
 * - overlay = 远程热更配置的已校验形状（runtime 经 loadRemoteConfig + isQuotaFetchersRemoteConfig
 *   读缓存后注入；同 fetcherId 整体覆盖基线）；
 * - 执行 = declarative-engine 按配置运行（fetchQuota(credential, kind, config) 契约不变）。
 *
 * 混合形态例外（引擎设计裁决）：opendesign 的窗口数组按 durationSeconds 值选取，超出
 * 声明式窗口原语的固定路径模型 → 该 fetcher 留内置 TS（HANDWRITTEN_FETCHERS），不为
 * 个案扩语言。手写实现恒胜：overlay 里与手写 fetcher 同 id 的声明式配置不生效（远程
 * 覆盖语义只对声明式 fetcher 成立——远程声明即便同 id 也无法表达该平台的窗口选取逻辑）。
 *
 * fetcher id 是持久化契约（providers.json extras.quota.fetcher 存用户盘上的 id 字符串）：
 * **只增不改名**。overlay 下线某 fetcher → 查注册表返回 null，消费方显式失败
 * （不静默回退旧缓存）。
 */
import type { QuotaPreset } from '@taiji/shared/quota-presets'
import { isQuotaPreset } from '@taiji/shared/quota-presets'
import type { ProviderQuotaFetcher } from '@taiji/shared/quota-types'
import { isDeclarativeFetcherConfig, runDeclarativeFetcher, type DeclarativeFetcherConfig } from './declarative-engine.js'
import { isPlainRecord, isRecord } from './types.js'
import { opendesignFetcher } from './opendesign.js'

// ── 包导出面（api.md「能力层包的导出清单」）：引擎入口 / 配置 guard / warn sink /
// 通用 guard 的再导出——消费方（runtime 薄适配、守望 CLI）只经包根 import。 ──
export { runDeclarativeFetcher, isDeclarativeFetcherConfig } from './declarative-engine.js'
export type { DeclarativeFetcherConfig, DeclarativeWindow, DeclarativeHeaderFrom } from './declarative-engine.js'
export type { HeaderFrom } from './header-froms.js'
export { setQuotaEngineWarnSink } from './types.js'
export type { QuotaEngineWarnSink } from './types.js'
export { isRecord, isOptionalField } from '@taiji/shared/record-guards'
export type { ProviderQuotaFetcher } from './types.js'

/** 基线 fetcher 配置（编译期 import，guard 校验一次；损坏 = 构建期错误随 CI 暴露）。 */
import baselineData from './baseline-fetchers.json'

/** 远程 quota-fetchers 域配置形状（presets 整体替换基线；fetchers 按 id 覆盖）。 */
export interface QuotaFetchersRemoteConfig { // oe-exempt:20261208:framework:taiji 远程配置域内形状（runtime 同名接口保形迁出）——接口先立单实现常态（本仓架构偏好）
  version: 1
  fetchers?: Record<string, DeclarativeFetcherConfig>
  presets?: QuotaPreset[]
}

export function isQuotaFetchersRemoteConfig(v: unknown): v is QuotaFetchersRemoteConfig {
  if (!isRecord(v) || v['version'] !== 1) return false
  if (v['fetchers'] !== undefined) {
    // fetchers 段须 plain object（card-04-1）：isRecord 对数组也放行——数组会以下标
    // "0"/"1" 为 id 把条目静默送进注册表（零告警），真实 CLI 用 fetcherId="0" 即可执行；
    // isPlainRecord 的判定已含「非 null 对象」（rr-17：前置 isRecord 判断是它的子集，去掉）
    if (!isPlainRecord(v['fetchers'])) return false
    if (!Object.values(v['fetchers']).every(isDeclarativeFetcherConfig)) return false
  }
  // presets 元素逐个校验形状（与 fetchers 段同强度）：畸形元素（如缺 match）若放行，
  // 会经 listQuotaPresets 下发前端/进入匹配链，matchQuotaPreset 对其解构即 TypeError
  // （额度 label computed / 自动开启判定渲染期抛错）。拒 = 整体拒用回退基线 QUOTA_PRESETS。
  if (v['presets'] !== undefined) {
    if (!Array.isArray(v['presets']) || !v['presets'].every(isQuotaPreset)) return false
  }
  return true
}

/** 基线配置表（模块加载时校验一次；条目畸形 = 仓库内基线文件错误，fail-fast 暴露）。 */
const BASELINE_FETCHERS: ReadonlyMap<string, DeclarativeFetcherConfig> = new Map(
  Object.entries(baselineData.fetchers as unknown as Record<string, DeclarativeFetcherConfig>).filter(([, v]) => {
    if (!isDeclarativeFetcherConfig(v)) {
      throw new Error(`[quota-fetchers] baseline-fetchers.json: malformed fetcher config (see console)`)
    }
    return true
  }),
)

/**
 * 手写 fetcher 注册表（声明式原语集覆盖不住的平台——引擎设计裁决的混合形态回退）。
 * 查序在手写优先：overlay 声明式配置即便同 id 也无法表达该平台的窗口选取逻辑，
 * 内置实现恒胜（overlay 覆盖语义只对声明式 fetcher 成立）。
 */
const HANDWRITTEN_FETCHERS: ReadonlyMap<string, ProviderQuotaFetcher> = new Map([
  [opendesignFetcher.id, opendesignFetcher],
])

/** 声明式 fetcher 的引擎封装（引擎忽略第二个参数 kind——配置自持凭证形态）。 */
function wrapDeclarative(id: string, config: DeclarativeFetcherConfig): ProviderQuotaFetcher {
  return {
    id,
    auth: config.auth,
    fetchQuota: (credential, _kind, fetcherConfig) => runDeclarativeFetcher(config, credential, fetcherConfig),
  }
}

/** 能力层注册表（只读视图）：id → 可执行 fetcher。 */
export interface QuotaFetcherRegistry { // oe-exempt:20261208:framework:能力层消费面契约（api.md 导出清单）——工厂闭包单实现为设计终态，消费方只持只读视图
  /** id → 可执行 fetcher（id 不存在 = null，消费方显式失败不静默）。 */
  get(id: string): ProviderQuotaFetcher | null
  has(id: string): boolean
  /** 全部在册 id（声明式基线 ⊕ overlay ∪ 手写）。 */
  ids(): readonly string[]
}

/**
 * 注册表构建纯函数：手写在先、基线补空、overlay 的声明式条目按 id 整体覆盖基线条目
 * （与手写同 id 的 overlay 条目不生效）。overlay 为 undefined/null 即纯基线 ⊕ 手写。
 * 不读盘、不联网——overlay 由调用方注入（runtime 读缓存 / 守望读盘上同一份文件）。
 */
export function buildQuotaFetcherRegistry(overlay?: QuotaFetchersRemoteConfig | null): QuotaFetcherRegistry {
  const table = new Map<string, ProviderQuotaFetcher>(HANDWRITTEN_FETCHERS)
  for (const [id, config] of BASELINE_FETCHERS) {
    if (!table.has(id)) table.set(id, wrapDeclarative(id, config))
  }
  if (overlay?.fetchers) {
    for (const [id, config] of Object.entries(overlay.fetchers)) {
      if (HANDWRITTEN_FETCHERS.has(id)) continue
      table.set(id, wrapDeclarative(id, config))
    }
  }
  return {
    get(id: string): ProviderQuotaFetcher | null {
      return table.get(id) ?? null
    },
    has(id: string): boolean {
      return table.has(id)
    },
    ids(): readonly string[] {
      return [...table.keys()]
    },
  }
}
