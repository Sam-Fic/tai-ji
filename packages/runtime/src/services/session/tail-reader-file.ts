import { closeSync, openSync, readFileSync, readSync } from 'node:fs'
import { HISTORY_BUDGET, type ConfirmedEntry } from '@taiji/shared'

export const TAIL_READ_INLINE_MAX_BYTES = 262144
const RECENT_LINE_LIMIT = 64
const LOG_IDENTITY_READ_BYTES = 4096

export interface TailFileEntry { // oe-exempt:20261201:framework:文件行解析内部结构，单实现常态
  ordinal: number
  entry: Record<string, unknown>
  bytes: number
}

/** 尾读行：超阈值时 entry 缺省，role/bytes 供弱匹配，绝不保存正文副本。 */
export interface TailLine extends ConfirmedEntry { // oe-exempt:20261201:framework:尾读行内部结构，单实现常态
  role?: string
  parentId?: string
  bytes: number
  oversize: boolean
  malformed?: boolean
  confirmed?: boolean
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function rememberRecentLine(lines: TailLine[], line: TailLine): void {
  lines.push(line)
  if (lines.length > RECENT_LINE_LIMIT) lines.splice(0, lines.length - RECENT_LINE_LIMIT)
}

function jsonStringField(line: string, field: string): string | undefined {
  const match = new RegExp(`"${field}"\\s*:\\s*"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"`).exec(line)
  return match?.[1]
}

/** 先按原始行字节判阈值；超阈值只提取 type/id/role，不调用 JSON.parse。 */
export function scanTailLine(line: string, ordinal: number): TailLine {
  const bytes = Buffer.byteLength(line, 'utf8')
  const type = jsonStringField(line, 'type')
  const entryId = jsonStringField(line, 'id') ?? ''
  const role = jsonStringField(line, 'role')
  const parentId = jsonStringField(line, 'parentId')
  if (bytes > TAIL_READ_INLINE_MAX_BYTES) {
    return { ordinal, entryId, type, role, parentId, bytes, oversize: true }
  }
  try {
    const parsed: unknown = JSON.parse(line)
    if (!isRecord(parsed)) return { ordinal, entryId, type, role, bytes, oversize: false, malformed: true }
    const message = isRecord(parsed['message']) ? parsed['message'] : undefined
    return {
      ordinal,
      entryId: typeof parsed['id'] === 'string' ? parsed['id'] : entryId,
      type: typeof parsed['type'] === 'string' ? parsed['type'] : type,
      role: typeof message?.['role'] === 'string' ? message['role'] : role,
      parentId: typeof parsed['parentId'] === 'string' ? parsed['parentId'] : parentId,
      entry: parsed as unknown as NonNullable<ConfirmedEntry['entry']>,
      bytes,
      oversize: false,
    }
  } catch {
    return { ordinal, entryId, type, role, bytes, oversize: false, malformed: true }
  }
}

/** 只读首行 header 的 session.id；用于识别整文件改写，不读取正文。 */
export function readTailFileIdentity(filePath: string | undefined): string | undefined {
  if (filePath === undefined) return undefined
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const buffer = Buffer.alloc(LOG_IDENTITY_READ_BYTES)
    const bytesRead = readSync(fd, buffer, 0, buffer.length, 0)
    const firstLine = buffer.subarray(0, bytesRead).toString('utf8').split('\n')[0] ?? ''
    try {
      const parsed: unknown = JSON.parse(firstLine)
      return isRecord(parsed) && parsed['type'] === 'session' && typeof parsed['id'] === 'string'
        ? parsed['id']
        : undefined
    } catch {
      return undefined
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(`[tail-reader] identity read failed path=${filePath}:`, error)
    }
    return undefined
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function stableDigest(value: unknown): string {
  return JSON.stringify(value)
}

export function readTailFileEntries(filePath: string | undefined, cursor: number): TailFileEntry[] {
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
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    if (isRecord(parsed) && parsed['type'] !== 'session') {
      entries.push({ ordinal: index, entry: parsed, bytes: Buffer.byteLength(line, 'utf8') })
    }
  }
  return entries
}

export function selectActiveEntries(entries: readonly TailFileEntry[]): TailFileEntry[] {
  return selectActiveEntriesFromLeaf(entries, entries.at(-1)?.entry['id'])
}

export function selectActiveEntriesFromLeaf(entries: readonly TailFileEntry[], leafEntryId: unknown): TailFileEntry[] {
  if (entries.length === 0 || leafEntryId === null) return []
  const byId = new Map<string, TailFileEntry>()
  for (const item of entries) {
    if (typeof item.entry['id'] === 'string') byId.set(item.entry['id'], item)
  }
  const active = new Set<string>()
  let current = typeof leafEntryId === 'string' ? byId.get(leafEntryId) : entries.at(-1)
  while (current !== undefined) {
    const id = current.entry['id']
    if (typeof id !== 'string' || active.has(id)) break
    active.add(id)
    const parentId = current.entry['parentId']
    current = typeof parentId === 'string' ? byId.get(parentId) : undefined
  }
  return entries.filter((item) => typeof item.entry['id'] !== 'string' || active.has(item.entry['id']))
}

export function countUserTurns(entries: readonly TailFileEntry[]): number {
  return entries.filter((item) => item.entry['type'] === 'message'
    && isRecord(item.entry['message'])
    && item.entry['message']['role'] === 'user').length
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
    const isUser = item.entry['type'] === 'message'
      && isRecord(item.entry['message'])
      && item.entry['message']['role'] === 'user'
    const lineBytes = item.bytes
    if (turns >= limitTurns || (turns > 0 && bytes + lineBytes > maxBytes)) break
    if (isUser) turns += 1
    bytes += lineBytes
    start = index
  }
  return entries.slice(start)
}
