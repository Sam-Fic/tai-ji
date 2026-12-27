/** trellis-case:case-a-deliv-02 */
import { describe, expect, it } from 'vitest'
import {
  factsFromDeliveryEntry,
  factsFromOutboxMessage,
  projectDeliveryState,
  type DeliveryEntry,
  type OutboxMessage,
} from '@zhushanwen/session-delivery'
import { frameStateOfEntry } from '../session-delivery-topic.js'

function outbox(over: Partial<OutboxMessage> = {}): OutboxMessage {
  return {
    messageId: 'm-1',
    content: 'hello',
    intent: 'steer',
    createdAt: 10,
    attempted: false,
    ...over,
  }
}

// outbox 记录 → 旧投影入口的 DeliveryEntry 形状（两态 + attempted/lastError，与 registry 装配同口径）
function entryOf(m: OutboxMessage): DeliveryEntry {
  return {
    id: m.messageId,
    state: 'pending',
    lane: 'direct',
    intent: 'interrupt-at-turn-boundary',
    payload: { kind: 'text', content: m.content },
    createdAt: m.createdAt,
    updatedAt: m.createdAt,
    attempted: m.attempted,
    ...(m.lastError !== undefined ? { lastError: m.lastError } : {}),
  }
}

describe('case-a-deliv-02: 新投影 ≡ 旧 frameStateOfEntry（旧体未改）', () => {
  it('outbox 四态逐值对拍', () => {
    const fixtures: OutboxMessage[] = [
      outbox({ attempted: false }),
      outbox({ attempted: true }),
      outbox({ attempted: true, lastError: 'rejected-by-pi' }),
      outbox({ attempted: false, lastError: 'persist-failed?' }),
    ]
    for (const m of fixtures) {
      expect(projectDeliveryState(factsFromOutboxMessage(m))).toBe(frameStateOfEntry(entryOf(m)))
    }
    expect(fixtures.map((m) => projectDeliveryState(factsFromOutboxMessage(m)))).toEqual([
      'queued',
      'delivering',
      'failed',
      'failed',
    ])
  })

  it('内核 delivered 条目对拍：旧投影 delivered', () => {
    const delivered: DeliveryEntry = {
      id: 'm-2',
      state: 'delivered',
      lane: 'direct',
      intent: 'interrupt-at-turn-boundary',
      payload: { kind: 'text', content: 'x' },
      createdAt: 1,
      updatedAt: 2,
      attempted: true,
    }
    expect(frameStateOfEntry(delivered)).toBe('delivered')
    expect(projectDeliveryState(factsFromDeliveryEntry(delivered))).toBe('delivered')
  })

  it('旧 frameStateOfEntry 语义锚定（字面表，防两侧同改自比自）', () => {
    expect(frameStateOfEntry(entryOf(outbox({ attempted: false, lastError: 'x' })))).toBe('failed')
    expect(frameStateOfEntry(entryOf(outbox({ attempted: true })))).toBe('delivering')
    expect(frameStateOfEntry(entryOf(outbox({ attempted: false })))).toBe('queued')
  })
})
