import { randomUUID } from 'node:crypto'
import type { ConfirmedEntry, ServerMessage } from '@taiji/shared'
import { isRecord, stableDigest } from './tail-reader-file.js'

const FOUR_ROLES = new Set(['user', 'assistant', 'toolResult', 'system'])

export type PendingRole = 'user' | 'assistant' | 'toolResult' | 'system' | 'custom'

export interface PendingConfirm { // oe-exempt:20261201:framework:尾读器内部待确认项，单实现常态
  key: string
  role: PendingRole
  digest: string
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

export function digestOf(entry: Record<string, unknown>, role: PendingRole): string {
  if (role === 'custom') {
    return stableDigest({ customType: entry['customType'], content: entry['content'] })
  }
  return stableDigest(entry['message'])
}

export function confirmedLine(entry: Record<string, unknown>, ordinal: number): ConfirmedEntry {
  return {
    ordinal,
    entryId: typeof entry['id'] === 'string' ? entry['id'] : '',
    entry: entry as unknown as NonNullable<ConfirmedEntry['entry']>,
    type: typeof entry['type'] === 'string' ? entry['type'] : undefined,
  }
}

export function lineMatchesPending(line: ConfirmedEntry, pending: PendingConfirm): boolean {
  if (pending.role === 'custom') return line.entry?.type === 'custom_message'
  const entry = line.entry
  if (!isRecord(entry) || entry['type'] !== 'message') return false
  const message = entry['message']
  return isRecord(message) && message['role'] === pending.role && digestOf(entry, pending.role) === pending.digest
}

export function frameRoleAndDigest(frame: ServerMessage): { role: PendingRole; digest: string } | undefined {
  const payload: Record<string, unknown> | undefined = isRecord(frame.payload) ? frame.payload : undefined
  const entry = payload?.['entry']
  if (!isRecord(entry)) return undefined
  const role = messageRole(entry)
  return role === undefined ? undefined : { role, digest: digestOf(entry, role) }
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
