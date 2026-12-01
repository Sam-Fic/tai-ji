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

export type PendingRole = 'user' | 'assistant' | 'toolResult' | 'system' | 'custom'

export interface PendingConfirm { // oe-exempt:20261201:framework:尾读器内部待确认项，单实现常态
  key: string
  role: PendingRole
  digest: string
  bytes: number
  frame: ServerMessage
  forwarded: boolean
}

export function messageRole(entry: Record<string, unknown>): PendingRole | undefined {
  if (entry['type'] === 'custom_message') return 'custom'
  if (entry['type'] !== 'message') return undefined
  const message = entry['message']
  if (!isRecord(message)) return undefined
  const role = message['role']
  return typeof role === 'string' && FOUR_ROLES.has(role) ? role as PendingRole : undefined
}

export function tailLineRole(line: TailLine): PendingRole | undefined {
  if (!line.oversize) return messageRole((line.entry ?? {}) as unknown as Record<string, unknown>)
  if (line.type === 'custom_message') return 'custom'
  return typeof line.role === 'string' && FOUR_ROLES.has(line.role) ? line.role as PendingRole : undefined
}

export function digestOf(entry: Record<string, unknown>, role: PendingRole): string {
  if (role === 'custom') {
    return stableDigest({ customType: entry['customType'], content: entry['content'] })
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
  const digestTarget = role === 'custom'
    ? { customType: entry['customType'], content: entry['content'] }
    : entry['message']
  const bytes = estimateJsonBytes(digestTarget)
  if (estimateJsonBytes(entry) > TAIL_READ_INLINE_MAX_BYTES) return { role, digest: '', bytes }
  const digest = digestOf(entry, role)
  return { role, digest, bytes: Buffer.byteLength(digest, 'utf8') }
}

export function lineMatchesPending(line: TailLine, pending: PendingConfirm): boolean {
  if (line.oversize) {
    return line.role === pending.role && line.bytes >= pending.bytes * WEAK_MATCH_MIN_RATIO && line.bytes <= pending.bytes * WEAK_MATCH_MAX_RATIO
  }
  if (pending.digest === '') return false
  if (pending.role === 'custom') {
    return line.entry?.type === 'custom_message' && digestOf(line.entry as unknown as Record<string, unknown>, pending.role) === pending.digest
  }
  const entry = line.entry
  if (!isRecord(entry) || entry['type'] !== 'message') return false
  const message = entry['message']
  return isRecord(message) && message['role'] === pending.role && digestOf(entry, pending.role) === pending.digest
}

export function frameKey(frame: ServerMessage, role: PendingRole | undefined): string {
  const payload: Record<string, unknown> = isRecord(frame.payload) ? frame.payload : {}
  const key = payload['key'] ?? payload['messageId'] ?? payload['durableKey']
  if (typeof key === 'string' && key !== '') return key
  return role === 'assistant' ? '' : `m-${randomUUID()}`
}

export function withoutLegacyFields(payload: Record<string, unknown>): Record<string, unknown> {
  const next = { ...payload }
  delete next['seq']
  delete next['epoch']
  delete next['durableKey']
  return next
}
