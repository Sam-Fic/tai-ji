/**
 * 读前文件类型守卫（card-05-2 / card-05-1 共享助手）：同步读盘前先 stat 目标，非常规
 * 文件（FIFO / socket / 目录 / 设备）干净失败——绝不进入可能永久阻塞（FIFO/socket 的
 * open 无超时）或无界读入内存（/dev/zero 类设备读不到 EOF）的 open/read。
 *
 * 五个读点复用本探测：overlay（扩展 arm 与守望 CLI 共用 watch-registry.readOverlaySection
 * ——CLI 是 esbuild 单文件产物，本模块随 import 内联，无需 CLI 侧另接）、凭据文件
 * （arm 装配面 readSecretFile）、providers.json（provider-quota-config 两读函数）、
 * models.json（fetcher-resolve.readProviderInfoTable）。
 *
 * 用 statSync（跟随符号链接）不用 lstat：open() 读的是链接目标，守卫判的就是 open 将
 * 命中的对象——链接到常规文件放行（基线行为保留），链接到 FIFO/设备拒绝（card-05-1
 * 探针「FIFO 经符号链接」同形态）。ENOENT = 缺席（各读点既有缺失语义不变）；其余
 * stat 异常按 failed 原样携带（调用方按各自降级语义收口：注册表回退基线、quota/models
 * 窄面按无配置、凭据链按不可用）。
 */

import { statSync, type Stats } from 'node:fs'

/** 读前探测结论（absent = 缺席；irregular = 非常规文件；failed = stat 异常非缺席）。 */
export type ReadableFileProbe =
  | { kind: 'absent' }
  | { kind: 'regular' }
  | { kind: 'irregular'; description: string }
  | { kind: 'failed'; error: unknown }

/** 非常规文件的具体形态词（warn/回执里的原因位；不读内容、只读元数据）。 */
function irregularKindDescription(stats: Stats): string {
  if (stats.isDirectory()) return 'directory'
  if (stats.isFIFO()) return 'FIFO'
  if (stats.isSocket()) return 'socket'
  if (stats.isCharacterDevice()) return 'character device'
  if (stats.isBlockDevice()) return 'block device'
  return 'non-regular file'
}

/** 读前探测（lstat 语义见文件头）：缺席/常规/非常规/stat 异常四态，零 open。 */
export function probeReadableFile(path: string): ReadableFileProbe {
  let stats: Stats
  try {
    stats = statSync(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { kind: 'absent' }
    return { kind: 'failed', error: err }
  }
  if (!stats.isFile()) return { kind: 'irregular', description: irregularKindDescription(stats) }
  return { kind: 'regular' }
}

/** 探测结论 → 告警/回执里的原因位文本（调用方拼各自的主语前缀）。 */
export function readableProbeFailureText(probe: Extract<ReadableFileProbe, { kind: 'irregular' | 'failed' }>): string {
  return probe.kind === 'irregular'
    ? `not a regular file (${probe.description})`
    : `probe failed (${probe.error instanceof Error ? probe.error.message : String(probe.error)})`
}
