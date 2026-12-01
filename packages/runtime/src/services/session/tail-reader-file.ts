import { closeSync, openSync, readFileSync, readSync } from 'node:fs'
import { HISTORY_BUDGET, type ConfirmedEntry } from '@taiji/shared'

export const TAIL_READ_INLINE_MAX_BYTES = 262144
const RECENT_LINE_LIMIT = 64
const LOG_IDENTITY_READ_BYTES = 4096
const NEWLINE_BYTE = 0x0a
const LOG_IDENTITY_BUFFER = Buffer.alloc(LOG_IDENTITY_READ_BYTES)
let TAIL_READ_BUFFER: Buffer | undefined
const TAIL_LINE_FIELD_RE = /"(type|id|role|parentId)"\s*:\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g

export interface TailFileEntry { // oe-exempt:20261201:framework:文件行解析内部结构，单实现常态
  ordinal: number
  entryId: string
  type?: string
  parentId?: string | null
  bytes: number
  oversize: boolean
  entry?: Record<string, unknown>
}

/** 尾读行：超阈值时 entry 缺省，role/bytes 供弱匹配，绝不保存正文副本。 */
export interface TailLine extends ConfirmedEntry { // oe-exempt:20261201:framework:尾读行内部结构，单实现常态
  role?: string
  parentId?: string | null
  bytes: number
  oversize: boolean
  malformed?: boolean
  confirmed?: boolean
  digest?: string
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function rememberRecentLine(lines: TailLine[], line: TailLine): void {
  lines.push(line)
  if (lines.length > RECENT_LINE_LIMIT) lines.splice(0, lines.length - RECENT_LINE_LIMIT)
}

function jsonStringFields(line: string): { type?: string; id?: string; role?: string; parentId?: string } {
  const fields: { type?: string; id?: string; role?: string; parentId?: string } = {}
  TAIL_LINE_FIELD_RE.lastIndex = 0
  for (let match = TAIL_LINE_FIELD_RE.exec(line); match !== null; match = TAIL_LINE_FIELD_RE.exec(line)) {
    fields[match[1] as keyof typeof fields] = match[2]!
    if (fields.type !== undefined && fields.id !== undefined && fields.role !== undefined) break
  }
  return fields
}

/** 先按原始行字节判阈值；超阈值只提取 type/id/role/parentId，不调用 JSON.parse。 */
export function scanTailLine(line: string, ordinal: number): TailLine {
  const bytes = Buffer.byteLength(line, 'utf8')
  if (bytes > TAIL_READ_INLINE_MAX_BYTES) {
    const fields = jsonStringFields(line)
    return {
      ordinal,
      entryId: fields.id ?? '',
      type: fields.type,
      role: fields.role,
      parentId: fields.parentId,
      bytes,
      oversize: true,
    }
  }
  try {
    const parsed: unknown = JSON.parse(line)
    if (!isRecord(parsed)) return { ordinal, entryId: '', bytes, oversize: false, malformed: true }
    const message = isRecord(parsed['message']) ? parsed['message'] : undefined
    return {
      ordinal,
      entryId: typeof parsed['id'] === 'string' ? parsed['id'] : '',
      type: typeof parsed['type'] === 'string' ? parsed['type'] : undefined,
      role: typeof message?.['role'] === 'string' ? message['role'] : undefined,
      parentId: typeof parsed['parentId'] === 'string' || parsed['parentId'] === null ? parsed['parentId'] : undefined,
      entry: parsed as unknown as NonNullable<ConfirmedEntry['entry']>,
      bytes,
      oversize: false,
    }
  } catch {
    return { ordinal, entryId: '', bytes, oversize: false, malformed: true }
  }
}

export interface TailFileInitialization { // oe-exempt:20261202:framework:首次文件初始化契约，单实现常态
  cursor: number
  tailOrdinal: number
  tailEntryId?: string
  lastLineEntryId?: string
  logIdentity?: string
  /** 首次全量扫描同步建立 entryId → 物理行号映射，供 cursor 前缀页标注。 */
  ordinalByEntryId: Map<string, number>
  ordinalMapComplete: boolean
}

export function initializeTailFile(
  filePath: string,
  hasPending: boolean,
  recentLines: TailLine[],
): TailFileInitialization {
  const buffer = readFileSync(filePath)
  const completeEnd = buffer.lastIndexOf(NEWLINE_BYTE) + 1
  const lines = buffer.subarray(0, completeEnd).toString('utf8').split('\n')
  if (lines.at(-1) === '') lines.pop()
  let tailEntryId: string | undefined
  let lastLineEntryId: string | undefined
  let logIdentity: string | undefined
  const ordinalByEntryId = new Map<string, number>()
  if (!hasPending) {
    for (let ordinal = 0; ordinal < lines.length; ordinal += 1) {
      const raw = lines[ordinal]!
      if (raw.trim() === '') continue
      const line = scanTailLine(raw, ordinal)
      if (line.malformed === true) continue
      rememberRecentLine(recentLines, line)
      if (line.type === 'session') {
        if (typeof line.entry?.['id'] === 'string') logIdentity = line.entry['id']
        continue
      }
      if (line.entryId !== '') {
        tailEntryId = line.entryId
        lastLineEntryId = line.entryId
        ordinalByEntryId.set(line.entryId, ordinal)
      }
    }
  }
  return {
    cursor: hasPending ? 0 : completeEnd,
    tailOrdinal: hasPending ? -1 : lines.length - 1,
    ...(tailEntryId !== undefined ? { tailEntryId } : {}),
    ...(lastLineEntryId !== undefined ? { lastLineEntryId } : {}),
    ...(logIdentity !== undefined ? { logIdentity } : {}),
    ordinalByEntryId,
    ordinalMapComplete: !hasPending,
  }
}

/** 只读首行 header 的 session.id；用于识别整文件改写，不读取正文。 */
export function readTailFileIdentityInfo(filePath: string | undefined): { id?: string; bytesRead: number } {
  if (filePath === undefined) return { bytesRead: 0 }
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const buffer = LOG_IDENTITY_BUFFER
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0)
    const headerText = buffer.toString('utf8', 0, bytesRead)
    if (bytesRead === buffer.length && !headerText.includes('\n')) {
      console.warn(`[tail-reader] identity header may be truncated path=${filePath}`)
    }
    const firstLine = headerText.split('\n')[0] ?? ''
    try {
      const parsed: unknown = JSON.parse(firstLine)
      return {
        bytesRead,
        ...(isRecord(parsed) && parsed['type'] === 'session' && typeof parsed['id'] === 'string' ? { id: parsed['id'] } : {}),
      }
    } catch {
      return { bytesRead }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[tail-reader] identity read failed path=${filePath}:`, error)
    }
    return { bytesRead: 0 }
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function readTailFileIdentity(filePath: string | undefined): string | undefined {
  return readTailFileIdentityInfo(filePath).id
}

export function readTailChunk(filePath: string, cursor: number, length: number): { bytesRead: number; chunk: Buffer } {
  if (TAIL_READ_BUFFER === undefined || TAIL_READ_BUFFER.length < length) TAIL_READ_BUFFER = Buffer.allocUnsafe(length)
  const buffer = TAIL_READ_BUFFER
  const fd = openSync(filePath, 'r')
  try {
    const bytesRead = readSync(fd, buffer, 0, length, cursor)
    return { bytesRead, chunk: buffer.subarray(0, bytesRead) }
  } finally {
    closeSync(fd)
  }
}

export function stableDigest(value: unknown): string {
  return JSON.stringify(value)
}

export function readTailFileEntries(
  filePath: string | undefined,
  cursor: number,
  includeOversizeBodies = false,
): TailFileEntry[] {
  if (filePath === undefined) return []
  let text: string
  try {
    const buffer = readFileSync(filePath)
    text = buffer.subarray(0, cursor).toString('utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[tail-reader] snapshot read failed path=${filePath}:`, error)
    }
    return []
  }
  const entries: TailFileEntry[] = []
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    if (line.trim() === '') continue
    const scanned = scanTailLine(line, index)
    if (scanned.malformed === true || scanned.type === 'session') continue
    let entry = scanned.entry as unknown as Record<string, unknown> | undefined
    if (scanned.oversize && includeOversizeBodies) {
      try {
        const parsed: unknown = JSON.parse(line)
        if (isRecord(parsed)) entry = parsed
      } catch {
        entry = undefined
      }
    }
    entries.push({
      ordinal: index,
      entryId: scanned.entryId,
      type: scanned.type,
      parentId: scanned.parentId,
      bytes: scanned.bytes,
      oversize: scanned.oversize,
      ...(entry !== undefined ? { entry } : {}),
    })
  }
  return entries
}

export function selectActiveEntries(entries: readonly TailFileEntry[]): TailFileEntry[] {
  return selectActiveEntriesFromLeaf(entries, entries.at(-1)?.entryId)
}

export function selectActiveEntriesFromLeaf(entries: readonly TailFileEntry[], leafEntryId: unknown): TailFileEntry[] {
  if (entries.length === 0 || leafEntryId === null) return []
  const byId = new Map<string, TailFileEntry>()
  for (const item of entries) {
    if (item.entryId !== '') byId.set(item.entryId, item)
  }
  const active = new Set<string>()
  let current = typeof leafEntryId === 'string' ? byId.get(leafEntryId) : entries.at(-1)
  while (current !== undefined) {
    const id = current.entryId
    if (id === '' || active.has(id)) break
    active.add(id)
    current = typeof current.parentId === 'string' ? byId.get(current.parentId) : undefined
  }
  return entries.filter((item) => item.entryId === '' || active.has(item.entryId))
}

export function countUserTurns(entries: readonly TailFileEntry[]): number {
  return entries.filter((item) => item.entry?.type === 'message'
    && isRecord(item.entry.message)
    && item.entry.message['role'] === 'user').length
}

export function selectWindowEntries(
  entries: readonly TailFileEntry[],
  query?: { limitTurns?: number; maxBytes?: number },
): TailFileEntry[] {
  const limitTurns = query?.limitTurns ?? HISTORY_BUDGET.RECENT_TURNS
  const maxBytes = query?.maxBytes ?? HISTORY_BUDGET.MAX_BYTES
  let turns = 0
  let bytes = 0
  let start = entries.length
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const item = entries[index]!
    const isUser = item.entry?.type === 'message'
      && isRecord(item.entry.message)
      && item.entry.message['role'] === 'user'
    const lineBytes = item.bytes
    if (turns >= limitTurns || (turns > 0 && bytes + lineBytes > maxBytes)) break
    if (isUser) turns += 1
    bytes += lineBytes
    start = index
  }
  return entries.slice(start)
}
