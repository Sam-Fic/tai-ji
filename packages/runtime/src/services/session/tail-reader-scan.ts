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
}

/** 单拍只负责 stat 之后的增量读取与完整行扫描；不发送帧、不装配快照。 */
export function scanTailFileChunk(
  filePath: string,
  cursor: number,
  tailOrdinal: number,
  size: number,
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
  let nextCursor = cursor
  let nextOrdinal = tailOrdinal
  let oversize = false
  for (const raw of rawLines) {
    const lineStart = nextCursor
    nextCursor += Buffer.byteLength(raw, 'utf8') + 1
    const line = scanTailLine(raw, nextOrdinal + 1)
    if (line.malformed === true) {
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
  }
}
