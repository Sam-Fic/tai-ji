/**
 * 「基线 ⊕ 远程覆盖」fetcher 配置合并视图（扩展侧；api.md 入参帧 fetcher 字段的解析源）。
 *
 * - 基线：runtime `baseline-fetchers.json` 的包内副本（assets/，构建脚本对拍两份字节
 *   防漂移——副本原因：pi 子树禁 import runtime 源码树外的运行时模块与裸根
 *   @taiji/shared（C-ext-31 准入门禁），扩展侧无法直接消费 runtime 编译期 import；
 *   JSON 依赖 resolveJsonModule，extensions tsconfig 未开启，故走 fs 读 + 双形态探测
 *   （bash-tool resolveFgWrapScriptPath 先例））。
 * - 远程：`<dataDir>/remote-config/quota-fetchers.json`（runtime remote-config-fetch
 *   的落盘缓存 envelope；路径公式单源 provider-store-paths）。runtime 是唯一写方，
 *   本模块只读。envelope 轻校验（version=1 + fetchers 对象）：损坏/缺失按 absent 处理
 *   （回退纯基线——fail-open，与 runtime 读缓存的「远程 → 上次缓存 → 基线」链尾一致）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { getRemoteConfigCachePath } from '@zhushanwen/extension-protocol/provider-store-paths'
import { getLogger } from '@zhushanwen/pi-extension-logger'

const logger = getLogger('provider-aggregation')

/**
 * 基线 fetcher 配置文件路径（双形态探测：bundle 形态 staged 包根 assets/ 优先，
 * 源码形态包根 assets/ 回退——两形态目录互斥，existsSync 判别即可定位）。
 */
function resolveBaselinePath(): string {
  const bundleForm = fileURLToPath(new URL('./assets/quota-fetchers-baseline.json', import.meta.url))
  if (existsSync(bundleForm)) return bundleForm
  return fileURLToPath(new URL('../../assets/quota-fetchers-baseline.json', import.meta.url))
}

/** 基线 + 远程覆盖的合并视图（fetcherId → 声明式配置；读不到 = 空 map，入口回执报错）。 */
export type FetcherConfigView = ReadonlyMap<string, Record<string, unknown>>

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** envelope 轻校验：version=1 且 fetchers 段是对象（元素形状由 CLI 侧引擎 guard 拒绝——
 * 畸形条目进帧后 CLI 首查即 parse 失败退出，fail-visible 不静默产假数据）。 */
function readRemoteFetchers(dataDir: string): Record<string, Record<string, unknown>> | null {
  const path = getRemoteConfigCachePath(dataDir, 'quota-fetchers')
  if (!existsSync(path)) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    logger.warn('quota-fetchers remote overlay is not valid JSON — baseline-only view')
    return null
  }
  if (!isPlainObject(parsed) || parsed['version'] !== 1) {
    logger.warn('quota-fetchers remote overlay has unsupported version — baseline-only view')
    return null
  }
  const fetchers = parsed['fetchers']
  if (fetchers === undefined) return {}
  if (!isPlainObject(fetchers)) {
    logger.warn('quota-fetchers remote overlay fetchers section is malformed — baseline-only view')
    return null
  }
  const out: Record<string, Record<string, unknown>> = {}
  for (const [id, config] of Object.entries(fetchers)) {
    if (isPlainObject(config)) out[id] = config
  }
  return out
}

/** 组装合并视图（基线全部 + 远程同 id 整体覆盖；与 runtime getQuotaFetcherConfigs 同序语义）。 */
export function buildFetcherConfigView(dataDir: string): FetcherConfigView {
  const merged = new Map<string, Record<string, unknown>>()
  try {
    const baseline: unknown = JSON.parse(readFileSync(resolveBaselinePath(), 'utf8'))
    const baselineFetchers = isPlainObject(baseline) ? baseline['fetchers'] : undefined
    if (isPlainObject(baselineFetchers)) {
      for (const [id, config] of Object.entries(baselineFetchers)) {
        if (isPlainObject(config)) merged.set(id, config)
      }
    }
  } catch (err) {
    logger.warn(`quota-fetchers baseline read failed (${err instanceof Error ? err.message : String(err)})`)
  }
  const overlay = readRemoteFetchers(dataDir)
  if (overlay !== null) {
    for (const [id, config] of Object.entries(overlay)) merged.set(id, config)
  }
  return merged
}
