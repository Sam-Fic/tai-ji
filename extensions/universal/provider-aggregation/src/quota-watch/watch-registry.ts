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
 * overlayFingerprint，CLI 读后比对，不一致按「帧不可执行」退出码 2 结束（rr-2——
 * 凭据按 arm 时刻解析、注册表按 CLI 时刻读取，两者不是同一版配置时凭据不得按未
 * 校验的配置发出）；指纹对归一化数据段计算（rr-2：信封 checkedAt 变化不再触发误报，
 * arm 与 CLI 同一函数同一基准），缺席/降级各形态写缺席哨兵值（rr2-3：帧恒带指纹
 * 字段、CLI 恒比对，双向状态转移都拦得住）。本读点是 overlay 的唯一读取点（rr-5
 * 单读改造）：
 * 注册表段与 presets 视图（fetcher-view.buildQuotaPresetView）都从一次读的产物派生，
 * fetchers 段畸形连坐 presets 一并回退基线，与 runtime 单处读点行为对齐（rr-12）。
 * 基线只读包内存量（@taiji/quota-fetchers 编译期 import），本模块零基线副本；手写
 * fetcher（opendesign）常驻注册表，overlay 声明式条目盖不过它（能力层裁决，包内实现）。
 *
 * 零 pi / runtime 依赖：本模块被 CLI 入口（esbuild 单文件产物）与扩展生产码共同
 * import；fs 只在读侧适配器（纯核心 overlaySectionOf 不碰 fs）。
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

import {
  isQuotaFetchersRemoteConfig,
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

/** overlay 读结论：覆盖段（null = 覆盖缺席或连坐拒用）+ 同一次读的指纹（恒为 16 位
 * hex——健康读 = 归一化数据段指纹，缺席/降级 = 缺席哨兵值，rr2-3：帧恒带指纹字段，
 * CLI 恒比对）+ 本次读的降级分因（null = 数据段健康在场；rr-5 的 no-fetcher 回执按
 * 它分流「overlay 文件坏了」还是「provider 没配置」）。 */
export interface OverlayReadOutcome {
  section: QuotaFetchersRemoteConfig | null
  fingerprint: string
  degrade: OverlayDegradeKind | null
}

/** 数据段归一化序列化（rr-2）：对象键递归排序后 canonical JSON——信封 checkedAt 与
 * 键序差异不再触发指纹误报，语义相同的数据段恒同指纹。 */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** overlay 数据段指纹（sha256 前 16 位小写 hex；对归一化数据段计算——rr-2，arm 与
 * CLI 经同一读点函数取得同一基准）。 */
function overlayFingerprintOf(section: unknown): string {
  return createHash('sha256').update(canonicalJson(section), 'utf8').digest('hex').slice(0, FRAME_OVERLAY_FINGERPRINT_CHARS)
}

/**
 * 覆盖缺席/降级的指纹哨兵（rr2-3）：对字面量 no-overlay 做与数据段同样的哈希——
 * 确定性 16 位小写 hex，形态与有效指纹同表（帧 guard 单表不改）。缺席、非常规、读
 * 失败、非法 JSON、形状被拒五种读结论同值：它们的注册表语义同为纯基线（哨兵相等 =
 * 两次读都按基线执行，一致）；与任何有效数据段指纹相同 = SHA-256 碰撞，概率可忽略。
 * rr2-3 之前 arm 对这些形态不写指纹字段、CLI 跳过比对，凭据按未经 arm 校验的配置
 * 外发；恒带指纹后两个方向的状态转移（arm 有效→CLI 坏 / arm 坏→CLI 有效）都落进
 * 同一道比对。
 */
const OVERLAY_ABSENT_SENTINEL_SOURCE = 'no-overlay'
const OVERLAY_ABSENT_FINGERPRINT = createHash('sha256').update(OVERLAY_ABSENT_SENTINEL_SOURCE, 'utf8').digest('hex').slice(0, FRAME_OVERLAY_FINGERPRINT_CHARS)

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
 * overlay 唯一读取点（rr-5 单读改造）：读一次盘，覆盖段与指纹来自同一次读出的内容，
 * CLI 的比对基准与注册表依据同源；presets 视图（fetcher-view.buildQuotaPresetView）
 * 同样从本函数返回的数据段派生，不再第二读。各失败形态各记一行分因告警（缺失 / 特殊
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
    return { section: null, fingerprint: OVERLAY_ABSENT_FINGERPRINT, degrade: 'absent' }
  }
  if (probe.kind === 'irregular') {
    warn(overlayDegradeWarnMessage('irregular', probe.description))
    return { section: null, fingerprint: OVERLAY_ABSENT_FINGERPRINT, degrade: 'irregular' }
  }
  if (probe.kind === 'failed') {
    warn(overlayDegradeWarnMessage('unreadable', overlayReadFailureDetail(probe.error)))
    return { section: null, fingerprint: OVERLAY_ABSENT_FINGERPRINT, degrade: 'unreadable' }
  }
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    warn(overlayDegradeWarnMessage('unreadable', overlayReadFailureDetail(err)))
    return { section: null, fingerprint: OVERLAY_ABSENT_FINGERPRINT, degrade: 'unreadable' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    warn(overlayDegradeWarnMessage('invalid-json'))
    return { section: null, fingerprint: OVERLAY_ABSENT_FINGERPRINT, degrade: 'invalid-json' }
  }
  const section = overlaySectionOf(parsed)
  if (section === null) {
    warn(overlayDegradeWarnMessage('shape'))
    return { section: null, fingerprint: OVERLAY_ABSENT_FINGERPRINT, degrade: 'shape' }
  }
  // 指纹派生纳入 overlay 故障路径（rr2-4）：数据段可带域 guard 不校验的未知键，深
  // 嵌套未知键让归一化序列化的递归栈溢出（RangeError）——不收口会让 arm 裸抛（契约
  // 是「返回回执，不抛」）、CLI 以 3 退出留裸栈。按形状分因降级：回基线 + 哨兵指纹，
  // arm 回「overlay 文件无法使用」回执，CLI 与 arm 的哨兵比对一致（同为基线执行）。
  let fingerprint: string
  try {
    fingerprint = overlayFingerprintOf(section)
  } catch {
    warn(overlayDegradeWarnMessage('shape'))
    return { section: null, fingerprint: OVERLAY_ABSENT_FINGERPRINT, degrade: 'shape' }
  }
  return { section, fingerprint, degrade: null }
}

/** stat/read 异常的原因位（card-05-4：权限失败带 errno，其余带原始 message——文案
 * 模板在 overlayDegradeWarnMessage）。 */
function overlayReadFailureDetail(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'EACCES' || code === 'EPERM' ? code : err instanceof Error ? err.message : String(err)
}
