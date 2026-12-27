/** trellis-case:case-a-deliv-02 */
import { describe, expect, it } from 'vitest'
import {
  factsFromDeliveryEntry,
  factsFromOutboxMessage,
  projectDeliveryState,
  type DeliveryEntry,
  type DeliveryHandleV2,
  type OutboxMessage,
} from '@zhushanwen/session-delivery'
import { SessionDeliveryTopic } from '../session-delivery-topic.js'
import type { IMessageBus } from '../../services/message-bus/message-bus.js'
import type { SessionDeliveryRegistry } from '../../services/session/session-delivery-registry.js'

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

describe('case-a-deliv-02 / case-r6-parity-01: 四态投影冻结字面表（旧自判投影函数 R6-1 已删）', () => {
  it('outbox 四态冻结字面表逐值', () => {
    const fixtures: OutboxMessage[] = [
      outbox({ attempted: false }),
      outbox({ attempted: true }),
      outbox({ attempted: true, lastError: 'rejected-by-pi' }),
      outbox({ attempted: false, lastError: 'persist-failed?' }),
    ]
    expect(fixtures.map((m) => projectDeliveryState(factsFromOutboxMessage(m)))).toEqual([
      'queued',
      'delivering',
      'failed',
      'failed',
    ])
  })

  it('内核 delivered 条目：delivered 优先于 attempted', () => {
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
    expect(projectDeliveryState(factsFromDeliveryEntry(delivered))).toBe('delivered')
  })

  it('四态字面锚定（防两侧同改自比自）', () => {
    expect(projectDeliveryState(factsFromDeliveryEntry(entryOf(outbox({ attempted: false, lastError: 'x' }))))).toBe('failed')
    expect(projectDeliveryState(factsFromDeliveryEntry(entryOf(outbox({ attempted: true }))))).toBe('delivering')
    expect(projectDeliveryState(factsFromDeliveryEntry(entryOf(outbox({ attempted: false }))))).toBe('queued')
  })

  it('toFrameEntry（SessionDeliveryTopic 帧装配）state ≡ 共享投影（冻结字面表）', () => {
    const entries: DeliveryEntry[] = [
      entryOf(outbox({ attempted: false })),
      entryOf(outbox({ attempted: true })),
      entryOf(outbox({ attempted: true, lastError: 'boom' })),
      {
        id: 'm-delivered',
        state: 'delivered',
        lane: 'direct',
        intent: 'interrupt-at-turn-boundary',
        payload: { kind: 'text', content: 'done' },
        createdAt: 1,
        updatedAt: 2,
        attempted: true,
      },
    ]
    const frames: Array<{ payload: { entries: Array<{ messageId: string; state: string }> } }> = []
    const bus = {
      publish: (_sid: string, frame: { payload: { entries: Array<{ messageId: string; state: string }> } }) => {
        frames.push(frame)
      },
    } as unknown as IMessageBus
    const handle = {
      onChange: () => () => {},
      projection: () => ({ entries }),
    } as unknown as DeliveryHandleV2
    const registry = {
      getDelivery: () => handle,
      deliveryProjection: () => ({ entries }),
      onRuntimeCreated: () => () => {},
    } as unknown as SessionDeliveryRegistry
    const topic = new SessionDeliveryTopic({
      getRegistry: () => registry,
      getBus: () => bus,
      nextPushId: () => 'p-1',
    })
    topic.sync('s1')
    expect(frames).toHaveLength(1)
    const states = frames[0]!.payload.entries.map((e) => e.state)
    expect(states).toEqual(entries.map((e) => projectDeliveryState(factsFromDeliveryEntry(e))))
    expect(states).toEqual(['queued', 'delivering', 'failed', 'delivered'])
  })
})
