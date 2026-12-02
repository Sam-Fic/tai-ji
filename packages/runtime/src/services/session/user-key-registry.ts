import { createHash } from 'node:crypto'
import { stripDeliveryMarkers } from '@taiji/shared'

interface PendingUserKey { // oe-exempt:20261202:framework:模块内部数据形态，单实现常态
  digest: string
  clientUuid: string
}

function messageText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  let text = ''
  for (const part of content) {
    if (typeof part !== 'object' || part === null || Array.isArray(part)) continue
    const record = part as Record<string, unknown>
    if (record['type'] === 'text' && typeof record['text'] === 'string') text += record['text']
  }
  return text
}

function digestOf(content: unknown): string | undefined {
  const text = messageText(content)
  if (text === undefined) return undefined
  return createHash('sha256').update(stripDeliveryMarkers(text).trimEnd()).digest('hex')
}

/** Per-session FIFO of delivery clientUuid values keyed by marker-stripped content digest. */
export class UserKeyRegistry {
  private readonly queues = new Map<string, PendingUserKey[]>()

  register(sessionId: string, content: unknown, clientUuid: string | undefined): void {
    if (clientUuid === undefined || !clientUuid.startsWith('u-')) return
    const digest = digestOf(content)
    if (digest === undefined) return
    const queue = this.queues.get(sessionId) ?? []
    queue.push({ digest, clientUuid })
    this.queues.set(sessionId, queue)
  }

  take(sessionId: string, content: unknown): string | undefined {
    const digest = digestOf(content)
    if (digest === undefined) return undefined
    const queue = this.queues.get(sessionId)
    if (queue === undefined) return undefined
    const index = queue.findIndex((item) => item.digest === digest)
    if (index < 0) return undefined
    const [item] = queue.splice(index, 1)
    if (queue.length === 0) this.queues.delete(sessionId)
    return item?.clientUuid
  }

  remove(sessionId: string, clientUuid: string): void {
    const queue = this.queues.get(sessionId)
    if (queue === undefined) return
    const next = queue.filter((item) => item.clientUuid !== clientUuid)
    if (next.length === 0) this.queues.delete(sessionId)
    else this.queues.set(sessionId, next)
  }

  update(sessionId: string, clientUuid: string, content: unknown): void {
    this.remove(sessionId, clientUuid)
    this.register(sessionId, content, clientUuid)
  }

  clear(sessionId: string): void {
    this.queues.delete(sessionId)
  }
}

export const userKeyRegistry = new UserKeyRegistry()

export function attachLiveUserKey(
  sessionId: string,
  payload: { key?: string },
  content: unknown,
  keys: UserKeyRegistry,
): void {
  const key = keys.take(sessionId, content)
  if (key !== undefined) payload.key = key
}
