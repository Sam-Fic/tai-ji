/**
 * 读前文件类型守卫（card-05-2 / card-05-1 共享助手；rr-17 两套探测实现收敛的单源）：
 * 同步读盘前先 stat 目标，非常规文件（FIFO / socket / 目录 / 设备）干净失败——绝不进入
 * 可能永久阻塞（FIFO/socket 的 open 无超时）或无界读入内存（/dev/zero 类设备读不到
 * EOF）的 open/read。
 *
 * 读点复用面：
 * - probeReadableFile（跟随符号链接）：overlay（watch-registry 唯一读点，扩展 arm 与
 *   守望 CLI 共用——CLI 是 esbuild 单文件产物，本模块随 import 内联）、凭据文件（arm
 *   装配面 readSecretFile）、providers.json（provider-quota-config 两读函数）、
 *   models.json（fetcher-resolve.readProviderInfoTable）、watch.log 尾读（arm 退出码 2
 *   成因标记检索）。跟随语义的理由：open() 读的是链接目标，守卫判的就是 open 将命中的
 *   对象——链接到常规文件放行（基线行为保留），链接到 FIFO/设备拒绝（card-05-1 探针
 *   「FIFO 经符号链接」同形态）。
 * - probeRegularFile（不跟随，lstat）：watch.json / result.json / arm.lock 的写侧身份
 *   探测（watch-store）——判的是路径条目本身（损坏留证、占位接管都不解析链接目标）。
 *
 * ENOENT = 缺席（各读点既有缺失语义不变）；其余 stat 异常按 failed 原样携带（调用方
 * 按各自降级语义收口：注册表回退基线、quota/models 窄面按无配置、凭据链按不可用）。
 */

import { lstatSync, statSync, type Stats } from 'node:fs'

/** 读前探测结论（absent = 缺席；regular/irregular 携带 stats 供形态词表取词；failed =
 * stat 异常非缺席）。 */
export type FileProbe =
  | { kind: 'absent' }
  | { kind: 'regular'; stats: Stats }
  | { kind: 'irregular'; stats: Stats }
  | { kind: 'failed'; error: unknown }

/** 非常规文件的具体形态词（warn/回执里的原因位；不读内容、只读元数据；rr-17 词表
 * 单源——watch-store 与本模块共用同一份，设备按 character/block 分写不再并写）。 */
export function irregularKindDescription(stats: Stats): string {
  if (stats.isDirectory()) return 'directory'
  if (stats.isFIFO()) return 'FIFO'
  if (stats.isSocket()) return 'socket'
  if (stats.isCharacterDevice()) return 'character device'
  if (stats.isBlockDevice()) return 'block device'
  return 'non-regular file'
}

/**
 * 读前探测单源（rr-17）：followSymlink = true 用 statSync（读点语义——open 将命中的
 * 对象），false 用 lstat（写侧身份语义——路径条目本身）。零 open，缺席/常规/非常规/
 * stat 异常四态。
 */
export function probeFile(path: string, followSymlink: boolean): FileProbe {
  let stats: Stats
  try {
    stats = followSymlink ? statSync(path) : lstatSync(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { kind: 'absent' }
    return { kind: 'failed', error: err }
  }
  return stats.isFile() ? { kind: 'regular', stats } : { kind: 'irregular', stats }
}

/** 读点探测（跟随符号链接；overlay / 凭据 / providers.json / models.json / watch.log
 * 尾读共用）。非常规形态以形态词携带（irregularKindDescription）。 */
export type ReadableFileProbe =
  | { kind: 'absent' }
  | { kind: 'regular' }
  | { kind: 'irregular'; description: string }
  | { kind: 'failed'; error: unknown }

export function probeReadableFile(path: string): ReadableFileProbe {
  const probe = probeFile(path, true)
  if (probe.kind === 'regular') return { kind: 'regular' }
  if (probe.kind === 'irregular') return { kind: 'irregular', description: irregularKindDescription(probe.stats) }
  return probe
}

/** 探测结论 → 告警/回执里的原因位文本（调用方拼各自的主语前缀）。 */
export function readableProbeFailureText(probe: Extract<ReadableFileProbe, { kind: 'irregular' | 'failed' }>): string {
  return probe.kind === 'irregular'
    ? `not a regular file (${probe.description})`
    : `probe failed (${probe.error instanceof Error ? probe.error.message : String(probe.error)})`
}
