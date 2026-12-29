/**
 * 存储读路径的非常规文件前置（单一实现）。
 *
 * 为什么要先 lstat 再 read：对 FIFO / 设备文件直接 `readFileSync` 会同步阻塞到有写者
 * 为止（内核语义），启动链上任何一个读点被换成 FIFO 都能让整个进程挂死而不报错
 * （P6 攻击实测：pid 文件 / update-result / pi-setup-pending / 安装回执 / installer
 * status 五个读点全部命中）。判定必须在 open 之前完成——open 之后已经挂住了。
 *
 * 语义：非常规文件 / 不可读 = 「依据缺失」，返回 undefined 并由调用方走各自的
 * fail-safe 分支（当全新启动、当无安装回执、当无待办标记），不抛错、不猜值。
 * 日志用固定前缀：形态异常是值得留痕的运维事实（不是常态噪音）。
 */
import { lstatSync, readFileSync, type Stats } from 'node:fs'

const LOG_PREFIX = '[storage] COMPAT_UNEXPECTED_FILE_KIND'

export interface RegularReadOptions { // oe-exempt:20261203:framework:存储读路径契约，单一实现为当前 lstat 前置读
  /** 日志里的读点标识（pid-file / update-result / pi-setup-pending / pi-install-receipt / installer-status）。 */
  label: string
  /** 非常规文件时的处置记录（缺省写 stderr）；测试注入用。 */
  onUnexpected?: (detail: { label: string; path: string; kind: 'fifo' | 'directory' | 'other' }) => void
}

function kindOf(stats: Stats): 'fifo' | 'directory' | 'other' {
  if (stats.isFIFO()) return 'fifo'
  if (stats.isDirectory()) return 'directory'
  return 'other'
}

/**
 * 读一个「本该是常规文件」的路径；非常规文件 / 读失败返回 undefined。
 *
 * 返回 undefined 的三类情形都由调用方按 fail-safe 分支处理，本助手不区分为抛错——
 * 启动链上没有「因为读不了而停住」这个选项。
 */
export function readRegularFileText(file: string, options: RegularReadOptions): string | undefined {
  let stats: Stats
  try {
    stats = lstatSync(file)
  } catch {
    return undefined
  }
  if (!stats.isFile()) {
    const kind = kindOf(stats)
    const detail = { label: options.label, path: file, kind }
    if (options.onUnexpected) options.onUnexpected(detail)
    else {
      try {
        process.stderr.write(`${LOG_PREFIX} label=${detail.label} path=${detail.path} kind=${detail.kind}\n`)
      } catch {
        void 0
      }
    }
    return undefined
  }
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

export type RegularFileProbe = 'missing' | 'regular' | 'unexpected'

/**
 * open 前的常规文件形态探测（升级域磁盘 JSON 读入口共用）：missing = 路径不存在；
 * regular = 常规文件可走同步读；unexpected = FIFO / 设备 / 目录等非常规 inode（同步
 * readFileSync 会挂死事件循环，调用方必须走各自 fail-safe 分支）。形态异常经 stderr
 * 留痕（对齐 readRegularFileText 的固定前缀）。
 */
export function probeRegularFile(file: string, label: string): RegularFileProbe {
  let stats: Stats
  try {
    stats = lstatSync(file)
  } catch {
    return 'missing'
  }
  if (stats.isFile()) return 'regular'
  try {
    process.stderr.write(`${LOG_PREFIX} label=${label} path=${file} kind=${kindOf(stats)}\n`)
  } catch {
    void 0
  }
  return 'unexpected'
}
