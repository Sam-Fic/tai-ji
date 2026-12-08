/**
 * 守望注册表装配单源（design.md 对比二选定：帧只带 fetcherId，守望按 id 查注册表）。
 *
 * 扩展 arm 与守望 CLI 都经本模块拿注册表：读盘上与 runtime 同一份 overlay 文件（路径
 * 公式单源 provider-store-paths），过能力层同一个域 guard isQuotaFetchersRemoteConfig，
 * 调能力层同一个纯函数 buildQuotaFetcherRegistry——「runtime 与守望对同一个 fetcher id
 * 行为一致」由「同一文件 + 同一 guard + 同一纯函数」结构性保证（G4 / G9），两端没有
 * 各自的合并逻辑。
 *
 * overlay 畸形（文件缺失 / 不是常规文件 / 不是合法 JSON / 信封或数据段形状不合法）
 * 一律视同覆盖缺席：回退纯基线注册表并告警（api.md「守望 CLI 启动序列」读 overlay 行；
 * 告警出口由调用方注入——扩展进程走 logger，CLI 走 stderr/watch.log）。读出内容同源
 * 派生 overlay 指纹（card-01-2 / card-05-3 / card-08-1）：arm 写进入参帧
 * overlayFingerprint，CLI 读后比对（不一致仅告警一行，执行仍按启动时刻）——消除
 * 「arm 与 CLI 各读一次盘可劈叉」的回执与执行失配窗口。基线只读包内存量
 * （@taiji/quota-fetchers 编译期 import），本模块零基线副本；手写 fetcher（opendesign）
 * 常驻注册表，overlay 声明式条目盖不过它（能力层裁决，包内实现）。
 *
 * 零 pi / runtime 依赖：本模块被 CLI 入口（esbuild 单文件产物）与扩展生产码共同
 * import；fs 只在读侧适配器（纯核心 overlaySectionOf 不碰 fs）。
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import {
  buildQuotaFetcherRegistry,
  isQuotaFetchersRemoteConfig,
  type QuotaFetcherRegistry,
  type QuotaFetchersRemoteConfig,
} from '@taiji/quota-fetchers'
import { getRemoteConfigCachePath } from '@zhushanwen/extension-protocol/provider-store-paths'

import { FRAME_OVERLAY_FINGERPRINT_CHARS } from './protocol.ts'
import { probeReadableFile } from './fs-read-guard.ts'

/** overlay 告警出口（扩展进程注入 logger.warn，CLI 注入 stderr 写；warn sink 既有通道）。 */
export type RegistryWarnSink = (message: string) => void

/** overlay 降级分因词表（registry 读点与 presets 读点共用同一文案单源——card-05-4 的
 * 「同一故障单行告警」以文案相等为去重前提）。 */
export type OverlayDegradeKind = 'absent' | 'irregular' | 'unreadable' | 'invalid-json' | 'shape'

/**
 * overlay 降级分因告警文案（单源；缺失/特殊文件/权限与其他读失败/解析失败/形状不合法
 * 各自一句诊断 + 一句恢复动作）。registry 与 presets 两个读点对同一故障产出同一行——
 * arm 调用链的去重 sink 按整串去重后只落一行。
 */
export function overlayDegradeWarnMessage(kind: OverlayDegradeKind, detail?: string): string {
  switch (kind) {
    case 'absent':
      return 'quota-fetchers remote overlay file absent — baseline-only registry (created by the runtime quota refresh; no action needed)'
    case 'irregular':
      return `quota-fetchers remote overlay is not a regular file (${detail}) — move it aside to restore — baseline-only registry`
    case 'unreadable':
      return `quota-fetchers remote overlay read failed (${detail}) — check read permissions on the file — baseline-only registry`
    case 'invalid-json':
      return 'quota-fetchers remote overlay is not valid JSON — baseline-only registry (wait for the next runtime refresh to rewrite it)'
    case 'shape':
      return 'quota-fetchers remote overlay shape rejected — baseline-only registry (wait for the next runtime refresh to rewrite it)'
  }
}

/** overlay 读结论：覆盖段（null = 覆盖缺席）+ 同一次读出内容的指纹（null = 无可比基准
 * ——文件缺席/非常规/读失败形态，分因告警已各自落行，帧不带指纹字段）。 */
export interface OverlayReadOutcome {
  section: QuotaFetchersRemoteConfig | null
  fingerprint: string | null
}

/** overlay 内容指纹（sha256 前 16 位小写 hex；读出文本的 utf8 编码上派生——JSON 文件
 * 恒为合法 UTF-8，与字节哈希同值）。 */
function overlayFingerprintOf(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, FRAME_OVERLAY_FINGERPRINT_CHARS)
}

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
 * 读 overlay 文件 → 覆盖段 + 内容指纹（fs 适配；单读点：覆盖段与指纹来自同一次读出
 * 的内容，CLI 的比对基准与注册表依据同源）。各失败形态各记一行分因告警（缺失 / 特殊
 * 文件 / 权限 / 其他读失败 / 不是合法 JSON / 形状不合法，各附恢复动作）后按覆盖缺席
 * 处理——文件缺失也是显式告警（api.md 存储节：守望对 overlay 缺席写一行告警，不用
 * 纯基线装作没事）。读前文件类型守卫（card-05-2，助手 fs-read-guard）：FIFO/socket/
 * 目录/设备干净失败回基线，不进可能永久阻塞或无界读内存的 open/read。
 * card-05-1 / card-05-4 / card-08-1。
 */
export function readOverlaySectionWithFingerprint(dataDir: string, warn: RegistryWarnSink): OverlayReadOutcome {
  const path = getRemoteConfigCachePath(dataDir, 'quota-fetchers')
  const probe = probeReadableFile(path)
  if (probe.kind === 'absent') {
    warn(overlayDegradeWarnMessage('absent'))
    return { section: null, fingerprint: null }
  }
  if (probe.kind === 'irregular') {
    warn(overlayDegradeWarnMessage('irregular', probe.description))
    return { section: null, fingerprint: null }
  }
  if (probe.kind === 'failed') {
    warn(overlayDegradeWarnMessage('unreadable', overlayReadFailureDetail(probe.error)))
    return { section: null, fingerprint: null }
  }
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    warn(overlayDegradeWarnMessage('unreadable', overlayReadFailureDetail(err)))
    return { section: null, fingerprint: null }
  }
  const fingerprint = overlayFingerprintOf(raw)
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    warn(overlayDegradeWarnMessage('invalid-json'))
    return { section: null, fingerprint }
  }
  const section = overlaySectionOf(parsed)
  if (section === null) {
    warn(overlayDegradeWarnMessage('shape'))
  }
  return { section, fingerprint }
}

/** 读 overlay 文件 → 覆盖段（无指纹消费方的薄包装）。 */
export function readOverlaySection(dataDir: string, warn: RegistryWarnSink): QuotaFetchersRemoteConfig | null {
  return readOverlaySectionWithFingerprint(dataDir, warn).section
}

/** stat/read 异常的原因位（card-05-4：权限失败带 errno，其余带原始 message——文案
 * 模板在 overlayDegradeWarnMessage）。 */
function overlayReadFailureDetail(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'EACCES' || code === 'EPERM' ? code : err instanceof Error ? err.message : String(err)
}

/**
 * 守望注册表装配：纯基线 ⊕ 手写 ⊕ 盘上 overlay（畸形回退纯基线并告警）。id 集合供
 * fetcher 解析与「可守望的 provider」清单使用，条目供 auth 声明与查询执行使用。
 */
export function buildWatchRegistry(dataDir: string, warn: RegistryWarnSink): QuotaFetcherRegistry {
  return buildQuotaFetcherRegistry(readOverlaySection(dataDir, warn))
}
