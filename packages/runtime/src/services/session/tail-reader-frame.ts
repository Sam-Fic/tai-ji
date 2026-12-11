import { randomUUID } from 'node:crypto'
import type { ServerMessage } from '@taiji/shared'
import { isRecord, stableDigest, TAIL_READ_INLINE_MAX_BYTES, type TailLine } from './tail-reader-file.js'

const FOUR_ROLES = new Set(['user', 'assistant', 'toolResult', 'system'])

const WEAK_MATCH_MIN_RATIO = 0.5
const WEAK_MATCH_MAX_RATIO = 2
const JSON_NULL_BYTES = 4
const JSON_CONTAINER_BYTES = 2
const JSON_KEY_SEPARATOR_BYTES = 3
const JSON_COMMA_BYTES = 1
const TAIL_READ_DIGEST_MARGIN_BYTES = 4096

/** [prune C7-6] 本文件内部角色词表，不对外导出。 */
type PendingRole = 'user' | 'assistant' | 'toolResult' | 'system' | 'custom'

export interface PendingConfirm { // oe-exempt:20261201:framework:尾读器内部待确认项，单实现常态
  key: string
  role: PendingRole
  digest: string
  /** digest 的短哈希（FNV-1a）：快照缓存键与诊断签名用，避免长正文 digest 进键串。 */
  digestKey?: string
  bytes: number
  frame: ServerMessage
  forwarded: boolean
}

/** FNV-1a 32 位质数（算法标准常数）；hex 基数 = 十六进制串输出。 */
const FNV_1A_PRIME = 0x01000193
const HEX_RADIX = 16

/** FNV-1a 32 位短哈希（十六进制串）：仅作缓存键/签名，不作身份判定。 */
export function shortDigest(value: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, FNV_1A_PRIME)
  }
  return (hash >>> 0).toString(HEX_RADIX)
}

export function messageRole(entry: Record<string, unknown>): PendingRole | undefined {
  if (entry['type'] === 'custom_message') return 'custom'
  if (entry['type'] !== 'message') return undefined
  const message = entry['message']
  if (!isRecord(message)) return undefined
  const role = message['role']
  if (role === 'custom' || typeof message['customType'] === 'string') return 'custom'
  return typeof role === 'string' && FOUR_ROLES.has(role) ? role as PendingRole : undefined
}

export function tailLineRole(line: TailLine): PendingRole | undefined {
  if (!line.oversize) return messageRole((line.entry ?? {}) as unknown as Record<string, unknown>)
  if (line.type === 'custom_message') return 'custom'
  return typeof line.role === 'string' && FOUR_ROLES.has(line.role) ? line.role as PendingRole : undefined
}

export function digestOf(entry: Record<string, unknown>, role: PendingRole): string {
  if (role === 'custom') {
    const message = isRecord(entry['message']) ? entry['message'] : undefined
    const source = message?.['role'] === 'custom' ? message : entry
    return stableDigest({ customType: source['customType'], content: source['content'] })
  }
  return stableDigest(entry['message'])
}

function estimateJsonBytes(value: unknown): number {
  if (value === null) return JSON_NULL_BYTES
  if (typeof value === 'string') return Buffer.byteLength(value, 'utf8') + JSON_CONTAINER_BYTES
  if (typeof value === 'number' || typeof value === 'boolean') return String(value).length
  if (Array.isArray(value)) {
    let bytes = JSON_CONTAINER_BYTES
    for (const item of value) bytes += estimateJsonBytes(item) + JSON_COMMA_BYTES
    return bytes
  }
  if (isRecord(value)) {
    let bytes = JSON_CONTAINER_BYTES
    for (const [key, item] of Object.entries(value)) bytes += Buffer.byteLength(key, 'utf8') + JSON_KEY_SEPARATOR_BYTES + estimateJsonBytes(item) + JSON_COMMA_BYTES
    return bytes
  }
  return 0
}

export function frameRoleAndDigest(frame: ServerMessage): { role: PendingRole; digest: string; bytes: number } | undefined {
  const payload: Record<string, unknown> | undefined = isRecord(frame.payload) ? frame.payload : undefined
  const entry = payload?.['entry']
  if (!isRecord(entry)) return undefined
  const role = messageRole(entry)
  if (role === undefined) return undefined
  const digest = digestOf(entry, role)
  const bytes = Buffer.byteLength(digest, 'utf8')
  if (bytes > TAIL_READ_INLINE_MAX_BYTES) return { role, digest: '', bytes }
  if (bytes >= TAIL_READ_INLINE_MAX_BYTES - TAIL_READ_DIGEST_MARGIN_BYTES
    && estimateJsonBytes(entry) > TAIL_READ_INLINE_MAX_BYTES) return { role, digest: '', bytes }
  return { role, digest, bytes }
}

/** [prune C7-6] 仅 lineMatchesPending 内部使用的行摘要缓存，不对外导出。 */
function tailLineDigest(line: TailLine): string {
  if (line.digest !== undefined) return line.digest
  const role = tailLineRole(line)
  if (role === undefined || line.entry === undefined) return ''
  line.digest = digestOf(line.entry as unknown as Record<string, unknown>, role)
  return line.digest
}

export function lineMatchesPending(line: TailLine, pending: PendingConfirm): boolean {
  if (line.oversize) {
    return line.role === pending.role && line.bytes >= pending.bytes * WEAK_MATCH_MIN_RATIO && line.bytes <= pending.bytes * WEAK_MATCH_MAX_RATIO
  }
  if (pending.digest === '') return false
  if (pending.role === 'custom') {
    return line.entry?.type === 'custom_message' && tailLineDigest(line) === pending.digest
  }
  const entry = line.entry
  if (!isRecord(entry) || entry['type'] !== 'message') return false
  const message = entry['message']
  return isRecord(message) && message['role'] === pending.role && tailLineDigest(line) === pending.digest
}

export function frameKey(frame: ServerMessage, role: PendingRole | undefined): string {
  const payload: Record<string, unknown> = isRecord(frame.payload) ? frame.payload : {}
  const key = payload['key'] ?? payload['messageId']
  if (typeof key === 'string' && key !== '') return key
  return role === 'assistant' ? '' : `m-${randomUUID()}`
}

/** 兼容字段剥除：旧 runtime 帧可能残留顶层 seq / epoch（传输簿记），确认帧不读它们。 */
export function withoutLegacyFields(payload: Record<string, unknown>): Record<string, unknown> {
  const next = { ...payload }
  delete next['seq']
  delete next['epoch']
  return next
}
