import { readTailChunk, scanTailLine, type TailLine } from './tail-reader-file.js'

const NEWLINE_BYTE = 0x0a

export interface TailScanResult { // oe-exempt:20261202:framework:单拍文件扫描契约，单实现常态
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

export interface TailScanOptions { // oe-exempt:20261202:framework:坏行处置选项契约，单实现常态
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
  const rawLines = complete.toString('utf8').split('\n')
  rawLines.pop()
  const lines: TailLine[] = []
  const skippedMalformed: TailLine[] = []
  let nextCursor = cursor
  let nextOrdinal = tailOrdinal
  let oversize = false
  let malformed: TailLine | undefined
  for (const raw of rawLines) {
    const lineStart = nextCursor
    nextCursor += Buffer.byteLength(raw, 'utf8') + 1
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
