import { readTailChunk, scanOversizeLineChunk, scanTailLine, TAIL_READ_INLINE_MAX_BYTES, type TailLine } from './tail-reader-file.js'

const NEWLINE_BYTE = 0x0a

/** [prune C7-6] 单拍扫描结果契约，仅本文件与 tail-reader.ts（ReturnType 推导）使用，不对外导出。 */
interface TailScanResult {
  lines: TailLine[]
  cursor: number
  tailOrdinal: number
  bytesRead: number
  oversize: boolean
  readMs: number
  parseMs: number
  malformed?: TailLine
  /** 本拍跳过的坏行（bounded skip 模式下；游标已越过该行）。 */
  skippedMalformed?: TailLine[]
}

/** [prune C7-6] 坏行处置选项契约，仅本文件使用，不对外导出。 */
interface TailScanOptions {
  /**
   * 畸形完整行的处置（filelog F-03）：'hold' = 游标停在该行之前、本拍停止（半行/首次坏行，
   * 下一拍重试）；'skip' = 该行占一个序号位后越过继续扫（同一 offset 连续两拍坏行的有界跳过，
   * 防持久坏行永久卡死尾读）。半行（chunk 内无换行）两种模式都不消费。
   */
  malformedAction?: 'hold' | 'skip'
}

/** 单拍只负责 stat 之后的增量读取与完整行扫描；不发送帧、不装配快照。 */
export function scanTailFileChunk(
  filePath: string,
  cursor: number,
  tailOrdinal: number,
  size: number,
  options?: TailScanOptions,
): TailScanResult {
  const length = size - cursor
  const readStarted = performance.now()
  const read = readTailChunk(filePath, cursor, length)
  const readMs = performance.now() - readStarted
  const parseStarted = performance.now()
  const lastNewline = read.chunk.lastIndexOf(NEWLINE_BYTE)
  if (lastNewline < 0) {
    return {
      lines: [],
      cursor,
      tailOrdinal,
      bytesRead: read.bytesRead,
      oversize: false,
      readMs,
      parseMs: performance.now() - parseStarted,
    }
  }
  const complete = read.chunk.subarray(0, lastNewline + 1)
  // [prune A3-1] 字节空间切行：换行只在**字节**层定位（UTF-8 多字节序列不含 0x0A），每行
  // 单独解码。先整体解码再按字符串字节数回推游标会把非法 UTF-8 字节算重（U+FFFD 占 3 字节、
  // 原字节只占 1）→ 游标越过真实 EOF → 下一拍误判「文件被整体替换」执行整读重置，或把
  // pi 的下一条正常行从半截读起当成畸形行跳过（确认永久缺失）。
  // [PRUNE6-3-GUARD] 超阈值行零全文解码：行的字节长先由偏移差得出（A3-1 口径的真实字节
  // 长），超阈值行走 scanOversizeLineChunk 骨架快路径（只解码锚定窗）——512KB 行的全文
  // toString 在 GC 压力下实测数十毫秒，打穿事件拍 p99 < 2ms 预算（F-N1 实测定时）。
  const lines: TailLine[] = []
  const skippedMalformed: TailLine[] = []
  let nextCursor = cursor
  let nextOrdinal = tailOrdinal
  let oversize = false
  // 行定位走 Buffer.indexOf（原生 memchr）：512KB 拍的逐字节下标循环实测 ~1ms 起步、
  // GC 压力下放大到与全文解码同量级（F-N1 事件拍 p99 预算内不可控），原生扫描恒亚毫秒。
  let scanFrom = 0
  let newlineAt = read.chunk.indexOf(NEWLINE_BYTE)
  while (newlineAt >= 0 && newlineAt <= lastNewline) {
    const lineEnd = newlineAt
    const lineBytes = lineEnd - scanFrom // PRUNE2-A3-1-BYTE-SPLIT（偏移差 = 真实字节长）
    const line = lineBytes > TAIL_READ_INLINE_MAX_BYTES
      ? scanOversizeLineChunk(read.chunk, scanFrom, lineEnd, nextOrdinal + 1)
      : scanTailLine(complete.toString('utf8', scanFrom, lineEnd), nextOrdinal + 1)
    if (line.malformed === true) {
      if (options?.malformedAction === 'skip') {
        // 坏行占一个物理序号位后越过（序号 = 物理行位置，dump/entriesSince 与之对拍）；
        // 不产确认帧，恢复后推快照让消费方从文件重建。
        skippedMalformed.push(line)
        nextOrdinal = line.ordinal
        nextCursor = cursor + lineEnd + 1
        scanFrom = lineEnd + 1
        newlineAt = read.chunk.indexOf(NEWLINE_BYTE, scanFrom)
        continue
      }
      return {
        lines,
        cursor: cursor + scanFrom,
        tailOrdinal: nextOrdinal,
        bytesRead: read.bytesRead,
        oversize,
        readMs,
        parseMs: performance.now() - parseStarted,
        malformed: line,
      }
    }
    nextOrdinal = line.ordinal
    oversize ||= line.oversize
    lines.push(line)
    nextCursor = cursor + lineEnd + 1
    scanFrom = lineEnd + 1
    newlineAt = read.chunk.indexOf(NEWLINE_BYTE, scanFrom)
  }
  return {
    lines,
    cursor: nextCursor,
    tailOrdinal: nextOrdinal,
    bytesRead: read.bytesRead,
    oversize,
    readMs,
    parseMs: performance.now() - parseStarted,
    ...(skippedMalformed.length > 0 ? { skippedMalformed } : {}),
  }
}
