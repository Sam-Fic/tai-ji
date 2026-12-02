import { readTailChunk, scanTailLine, type TailLine } from './tail-reader-file.js'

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
  const rawLines: string[] = []
  const lineStarts: number[] = []
  {
    let lineStart = 0
    for (let index = 0; index <= lastNewline; index += 1) {
      if (read.chunk[index] !== NEWLINE_BYTE) continue
      rawLines.push(complete.toString('utf8', lineStart, index)) // PRUNE2-A3-1-BYTE-SPLIT
      lineStarts.push(lineStart)
      lineStart = index + 1
    }
  }
  const lines: TailLine[] = []
  const skippedMalformed: TailLine[] = []
  let nextCursor = cursor
  let nextOrdinal = tailOrdinal
  let oversize = false
  for (let index = 0; index < rawLines.length; index += 1) {
    const raw = rawLines[index]!
    const lineStart = cursor + lineStarts[index]!
    // 行的字节长度取自缓冲偏移差（不是解码串的回编码长度——非法字节经 U+FFFD 会算重）。
    const lineBytes = index + 1 < lineStarts.length
      ? lineStarts[index + 1]! - lineStarts[index]! - 1
      : lastNewline - lineStarts[index]!
    nextCursor = lineStart + lineBytes + 1
    const line = scanTailLine(raw, nextOrdinal + 1)
    if (line.malformed === true) {
      if (options?.malformedAction === 'skip') {
        // 坏行占一个物理序号位后越过（序号 = 物理行位置，dump/entriesSince 与之对拍）；
        // 不产确认帧，恢复后推快照让消费方从文件重建。
        skippedMalformed.push(line)
        nextOrdinal = line.ordinal
        continue
      }
      return {
        lines,
        cursor: lineStart,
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
