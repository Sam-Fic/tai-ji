/**
 * 「基线 ⊕ 远程覆盖」fetcher 配置合并视图（扩展侧；api.md 入参帧 fetcher 字段的解析源）。
 *
 * - 基线：runtime `baseline-fetchers.json` 的包内副本（assets/，构建脚本对拍两份字节
 *   防漂移——副本原因：pi 子树禁 import runtime 源码树外的运行时模块与裸根
 *   @taiji/shared（C-ext-31 准入门禁），扩展侧无法直接消费 runtime 编译期 import；
 *   JSON 依赖 resolveJsonModule，extensions tsconfig 未开启，故走 fs 读 + 双形态探测
 *   （bash-tool resolveFgWrapScriptPath 先例））。
 * - 远程：`<dataDir>/remote-config/quota-fetchers.json`（路径公式单源
 * provider-store-paths）。**生产写方 = runtime remote-config 拉取器，磁盘形态 =
 * 缓存信封** `{version, checkedAt, source?, etags?, data}`（写侧 SSOT =
 * runtime remote-config-fetch persistCache，data 段经 isQuotaFetchersRemoteConfig
 * guard 后落盘）——本模块检测信封段（checkedAt 数字 + data 在场）取 `data` 段为
 * 覆盖表；裸表形态 `{version, fetchers}` 仅为探针 fixture 兼容保留（无 runtime
 * 在场的直写形态），信封检测优先于裸表字段。
 * - 信封/裸表损坏（data 段或 fetchers 段非对象、version 不符）→ 覆盖视为缺席，
 *   回退纯基线（与 runtime 读缓存的 fail-safe 链尾一致，不静默产假数据）；元素级
 *   形状由 CLI 侧引擎 guard 拒绝（畸形条目进帧后首查 parse 失败退出，fail-visible）。
 * - preset 视图（B-route：fetcher 未配置时的 preset 自动匹配数据源）：基线
 *   QUOTA_PRESETS ⊕ 远程 presets 整体替换——与 runtime listQuotaPresets 同序语义
 *   （远程 presets 段在场即整体替换基线，缺席/损坏回退基线；元素经 isQuotaPreset
 *   逐条 guard，畸形元素随整段拒用，与 runtime 整体拒用回退基线同语义）。
 */

import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { isQuotaPreset, QUOTA_PRESETS, type QuotaPreset } from '@taiji/shared/quota-presets'
import { getRemoteConfigCachePath } from '@zhushanwen/extension-protocol/provider-store-paths'
import { getLogger } from '@zhushanwen/pi-extension-logger'

const logger = getLogger('provider-aggregation')

/**
 * 基线 + 远程覆盖的合并视图（fetcherId → 声明式配置；读不到 = 空 map，入口回执报错）。
 */
export type FetcherConfigView = ReadonlyMap<string, Record<string, unknown>>

/** 单条覆盖配置的窄面（值必须是对象才入表，非对象条目丢弃）。 */
type FetcherEntryTable = Record<string, Record<string, unknown>>

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 对象值逐条收窄（非对象条目丢弃——与信封元素级 fail-visible 分工：此处丢弃的是
 * 「结构段」损坏形态，条目级形状归 CLI 引擎 guard）。 */
function plainEntries(table: unknown): FetcherEntryTable {
  const out: FetcherEntryTable = {}
  if (isPlainObject(table)) {
    for (const [id, config] of Object.entries(table)) {
      if (isPlainObject(config)) out[id] = config
    }
  }
  return out
}

/**
 * 远程覆盖文件 → 覆盖表（纯函数，单测覆盖两形态与损坏分支）。
 * 返回 null = 覆盖缺席（调用方回退纯基线）；空对象 = 信封/裸表合法但无覆盖条目。
 */
export function overlayFetchersOf(file: unknown): FetcherEntryTable | null {
  if (!isPlainObject(file)) return null
  // 信封检测（生产形态）：checkedAt 数字 + data 段在场 → 取 data 段，顶层字段不再消费
  if (typeof file['checkedAt'] === 'number' && 'data' in file) {
    const data = file['data']
    if (!isPlainObject(data) || data['version'] !== 1) return null
    if (data['fetchers'] === undefined) return {}
    if (!isPlainObject(data['fetchers'])) return null
    return plainEntries(data['fetchers'])
  }
  // 裸表形态（探针 fixture 兼容；生产磁盘不会出现——写方恒为信封）
  if (file['version'] !== 1) return null
  if (file['fetchers'] === undefined) return {}
  if (!isPlainObject(file['fetchers'])) return null
  return plainEntries(file['fetchers'])
}

/**
 * 纯合并核心：基线全部 + 覆盖同 id 整体（与 runtime getQuotaFetcherConfigs 同序语义：
 * 基线在前、覆盖 set 覆盖同 id）。
 */
export function mergeFetcherConfigView(
  baseline: FetcherEntryTable,
  overlayFile: unknown,
): FetcherConfigView {
  const merged = new Map<string, Record<string, unknown>>(Object.entries(baseline))
  const overlay = overlayFetchersOf(overlayFile)
  if (overlay !== null) {
    for (const [id, config] of Object.entries(overlay)) merged.set(id, config)
  }
  return merged
}

/** 基线 fetcher 配置文件路径（双形态探测：bundle 形态 staged 包根 assets/ 优先，
 * 源码形态包根 assets/ 回退——两形态目录互斥，existsSync 判别即可定位）。 */
function resolveBaselinePath(): string {
  const bundleForm = fileURLToPath(new URL('./assets/quota-fetchers-baseline.json', import.meta.url))
  if (existsSync(bundleForm)) return bundleForm
  return fileURLToPath(new URL('../../assets/quota-fetchers-baseline.json', import.meta.url))
}

/** 组装合并视图（fs 适配：读基线副本 + 远程覆盖文件，解析交给纯核心）。 */
export function buildFetcherConfigView(dataDir: string): FetcherConfigView {
  let baseline: FetcherEntryTable = {}
  try {
    const parsed: unknown = JSON.parse(readFileSync(resolveBaselinePath(), 'utf8'))
    baseline = plainEntries(isPlainObject(parsed) ? parsed['fetchers'] : undefined)
  } catch (err) {
    logger.warn(`quota-fetchers baseline read failed (${err instanceof Error ? err.message : String(err)})`)
  }
  let overlayFile: unknown = null
  const overlayPath = getRemoteConfigCachePath(dataDir, 'quota-fetchers')
  if (existsSync(overlayPath)) {
    try {
      overlayFile = JSON.parse(readFileSync(overlayPath, 'utf8'))
    } catch {
      logger.warn('quota-fetchers remote overlay is not valid JSON — baseline-only view')
    }
  }
  return mergeFetcherConfigView(baseline, overlayFile)
}

// ── preset 视图（B-route：fetcher 未配置时的 preset 自动匹配数据源） ──────────

/**
 * 远程覆盖文件 → preset 表（纯函数，单测覆盖）：presets 段在场即整体替换基线
 * （与 runtime listQuotaPresets 同序语义）；元素逐条 isQuotaPreset guard——畸形元素
 * 随整段拒用（返回 null = 回退基线，与 runtime 整体拒用同语义）；段缺席 = null。
 */
export function overlayPresetsOf(file: unknown): readonly QuotaPreset[] | null {
  if (!isPlainObject(file)) return null
  let section: unknown
  if (typeof file['checkedAt'] === 'number' && 'data' in file) {
    const data = file['data']
    if (!isPlainObject(data) || data['version'] !== 1) return null
    section = data['presets']
  } else {
    if (file['version'] !== 1) return null
    section = file['presets']
  }
  if (section === undefined) return null
  if (!Array.isArray(section)) return null
  if (!section.every(isQuotaPreset)) return null
  return section as readonly QuotaPreset[]
}

/**
 * preset 匹配权威（fs 适配）：基线 QUOTA_PRESETS ⊕ 远程 presets 整体替换。
 * 与 runtime listQuotaPresets 同源同语义——匹配链不另立数据源。
 */
export function buildQuotaPresetView(dataDir: string): readonly QuotaPreset[] {
  const overlayPath = getRemoteConfigCachePath(dataDir, 'quota-fetchers')
  if (existsSync(overlayPath)) {
    try {
      const overlayPresets = overlayPresetsOf(JSON.parse(readFileSync(overlayPath, 'utf8')))
      if (overlayPresets !== null) return overlayPresets
    } catch {
      logger.warn('quota-fetchers remote overlay is not valid JSON — baseline presets')
    }
  }
  return QUOTA_PRESETS
}
