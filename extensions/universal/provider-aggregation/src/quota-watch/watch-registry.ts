/**
 * 守望注册表装配单源（design.md 对比二选定：帧只带 fetcherId，守望按 id 查注册表）。
 *
 * 扩展 arm 与守望 CLI 都经本模块拿注册表：读盘上与 runtime 同一份 overlay 文件（路径
 * 公式单源 provider-store-paths），过能力层同一个域 guard isQuotaFetchersRemoteConfig，
 * 调能力层同一个纯函数 buildQuotaFetcherRegistry——「runtime 与守望对同一个 fetcher id
 * 行为一致」由「同一文件 + 同一 guard + 同一纯函数」结构性保证（G4 / G9），两端没有
 * 各自的合并逻辑。
 *
 * overlay 三种畸形（文件缺失 / 不是合法 JSON / 信封或数据段形状不合法）一律视同覆盖
 * 缺席：回退纯基线注册表并告警（api.md「守望 CLI 启动序列」读 overlay 行；告警出口由
 * 调用方注入——扩展进程走 logger，CLI 走 stderr/watch.log）。基线只读包内存量
 * （@taiji/quota-fetchers 编译期 import），本模块零基线副本；手写 fetcher（opendesign）
 * 常驻注册表，overlay 声明式条目盖不过它（能力层裁决，包内实现）。
 *
 * 零 pi / runtime 依赖：本模块被 CLI 入口（esbuild 单文件产物）与扩展生产码共同
 * import；fs 只在读侧适配器（纯核心 overlaySectionOf 不碰 fs）。
 */

import { existsSync, readFileSync } from 'node:fs'

import {
  buildQuotaFetcherRegistry,
  isQuotaFetchersRemoteConfig,
  type QuotaFetcherRegistry,
  type QuotaFetchersRemoteConfig,
} from '@taiji/quota-fetchers'
import { getRemoteConfigCachePath } from '@zhushanwen/extension-protocol/provider-store-paths'

/** overlay 告警出口（扩展进程注入 logger.warn，CLI 注入 stderr 写；warn sink 既有通道）。 */
export type RegistryWarnSink = (message: string) => void

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * 盘上文件解析结果 → 经域 guard 的覆盖段（纯函数，单测覆盖两形态与三畸形）。
 * 返回 null = 覆盖缺席（调用方回退纯基线）：非对象、信封形状不合法、域 guard 拒绝
 * （fetchers 或 presets 段任一畸形即整体拒用——与 runtime 读缓存的 fail-safe 链尾
 * 一致，不部分采纳）。
 *
 * 信封判定与 runtime parseCacheFile 同判据（checkedAt 数字 + data 段在场）：文件带
 * 任一信封特征键（checkedAt / data）即按信封对待——畸形信封 = 覆盖缺席（runtime 同形
 * 「cache file unreadable, treating as absent」），不落裸表读法。裸表形态（探针
 * fixture 直写，无 runtime 信封在场）整体当作数据段。
 */
export function overlaySectionOf(parsed: unknown): QuotaFetchersRemoteConfig | null {
  if (!isPlainObject(parsed)) return null
  // 信封意图（生产写方 runtime persistCache）：见上——特征键在场即按信封校验
  if ('checkedAt' in parsed || 'data' in parsed) {
    if (typeof parsed['checkedAt'] !== 'number' || !isPlainObject(parsed['data'])) return null
    return isQuotaFetchersRemoteConfig(parsed['data']) ? parsed['data'] : null
  }
  // 裸表形态（探针 fixture 兼容；生产磁盘不会出现——写方恒为信封）
  return isQuotaFetchersRemoteConfig(parsed) ? parsed : null
}

/**
 * 读 overlay 文件 → 覆盖段（fs 适配）。三种畸形各自记一行告警后返回 null——文件缺失
 * 也是显式告警（api.md 存储节：守望对 overlay 缺席写一行告警，不用纯基线装作没事）。
 */
export function readOverlaySection(dataDir: string, warn: RegistryWarnSink): QuotaFetchersRemoteConfig | null {
  const path = getRemoteConfigCachePath(dataDir, 'quota-fetchers')
  if (!existsSync(path)) {
    warn('quota-fetchers remote overlay file absent — baseline-only registry')
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    warn('quota-fetchers remote overlay is not valid JSON — baseline-only registry')
    return null
  }
  const section = overlaySectionOf(parsed)
  if (section === null) {
    warn('quota-fetchers remote overlay shape rejected — baseline-only registry')
  }
  return section
}

/**
 * 守望注册表装配：纯基线 ⊕ 手写 ⊕ 盘上 overlay（畸形回退纯基线并告警）。id 集合供
 * fetcher 解析与「可守望的 provider」清单使用，条目供 auth 声明与查询执行使用。
 */
export function buildWatchRegistry(dataDir: string, warn: RegistryWarnSink): QuotaFetcherRegistry {
  return buildQuotaFetcherRegistry(readOverlaySection(dataDir, warn))
}
