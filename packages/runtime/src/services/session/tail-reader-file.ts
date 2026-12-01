import { readFileSync } from 'node:fs'
import { HISTORY_BUDGET, type ConfirmedEntry } from '@taiji/shared'

const RECENT_LINE_LIMIT = 64

export interface TailFileEntry { // oe-exempt:20261201:framework:文件行解析内部结构，单实现常态
  ordinal: number
  entry: Record<string, unknown>
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function rememberRecentLine(lines: ConfirmedEntry[], line: ConfirmedEntry): void {
  lines.push(line)
  if (lines.length > RECENT_LINE_LIMIT) lines.splice(0, lines.length - RECENT_LINE_LIMIT)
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
      entries.push({ ordinal: index, entry: parsed })
    }
  }
  return entries
}

export function selectActiveEntries(entries: readonly TailFileEntry[]): TailFileEntry[] {
  if (entries.length === 0) return []
  const byId = new Map<string, TailFileEntry>()
  for (const item of entries) {
    if (typeof item.entry['id'] === 'string') byId.set(item.entry['id'], item)
  }
  const active = new Set<string>()
  let current: TailFileEntry | undefined = entries.at(-1)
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
    const lineBytes = Buffer.byteLength(stableDigest(item.entry), 'utf8')
    if (turns >= limitTurns || (turns > 0 && bytes + lineBytes > maxBytes)) break
    if (isUser) turns += 1
    bytes += lineBytes
    start = index
  }
  return entries.slice(start)
}
