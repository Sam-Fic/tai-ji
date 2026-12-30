/**
 * findDeliveryEntry 谓词单测（[MF-1-4]）。
 *
 * 撤回「在途条目」判定谓词的单一数据点：UserBubble 三态路由（UI 展示）与
 * useChat.revokeMessage 双态路由（执行分派）共用——本测试锁定谓词行为契约（[消息域重构] 条目身份字段 = messageId），
 * 防两处消费方内联 find 漂移后 UI 展示与执行分派分叉。
 *
 * 运行：cd packages/core && npx vitest run src/domain/chat/__tests__/find-delivery-entry.test.ts
 */
import { describe, it, expect, beforeEach } from 'vitest'
import { textToSegments, type Message } from '@taiji/shared'
import { findDeliveryEntry, replaceDeliveryProjection, resetDeliveryProjectionForTest } from '../effects/user-delivery'
import { deliveryQueueEntries, excludeDeliveryQueueMessages } from '../queue-projection'
import type { DeliveryFrameEntry } from '../api-port'

function seed(sid: string, entries: Array<{ messageId: string; state: 'queued' | 'delivering' | 'delivered' | 'failed'; lane?: 'direct' | 'steer' | 'queued' }>): void {
  replaceDeliveryProjection(
    sid,
    entries.map((e) => ({ messageId: e.messageId, preview: 'p', state: e.state, lane: e.lane ?? 'steer' })),
  )
}

describe('findDeliveryEntry（[MF-1-4] 撤回在途判定谓词单点）', () => {
  beforeEach(() => {
    resetDeliveryProjectionForTest()
  })

  it('派生视图命中 → 返回条目对象（调用方按 state 细分，非布尔）', () => {
    seed('s1', [{ messageId: 'm-1', state: 'delivering', lane: 'direct' }])
    const entry = findDeliveryEntry('s1', 'm-1')
    expect(entry).toMatchObject({ messageId: 'm-1', state: 'delivering', lane: 'direct' })
  })

  it('派生视图无该 session / 无该条目 → undefined（revokeMessage 据此走已送达路径）', () => {
    seed('s1', [{ messageId: 'm-1', state: 'queued' }])
    expect(findDeliveryEntry('s2', 'm-1')).toBeUndefined()
    expect(findDeliveryEntry('s1', 'm-404')).toBeUndefined()
  })

  it('delivered 条目同样返回（谓词只负责查取；在途判定 = 调用方的 state !== delivered）', () => {
    seed('s1', [{ messageId: 'm-2', state: 'delivered' }])
    const entry = findDeliveryEntry('s1', 'm-2')
    expect(entry?.state).toBe('delivered')
  })
})

function entryOf(over: Partial<DeliveryFrameEntry> & { messageId: string }): DeliveryFrameEntry {
  return { preview: 'p', state: 'queued', lane: 'steer', ...over }
}

function userMsg(id: string): Message {
  return { id, role: 'user', content: textToSegments(`text-${id}`), timestamp: 1, status: 'complete' } as Message
}

describe('queue-projection：队列区 / 对话流互斥', () => {
  it('deliveryQueueEntries 只收非 direct 且未 delivered 的条目（帧序不变）', () => {
    const entries = [
      entryOf({ messageId: 'a', lane: 'steer', state: 'delivering' }),
      entryOf({ messageId: 'b', lane: 'direct', state: 'delivering' }),
      entryOf({ messageId: 'c', lane: 'queued', state: 'queued' }),
      entryOf({ messageId: 'd', lane: 'steer', state: 'delivered' }),
      entryOf({ messageId: 'e', lane: 'queued', state: 'failed' }),
    ]
    expect(deliveryQueueEntries(entries).map((e) => e.messageId)).toEqual(['a', 'c', 'e'])
  })

  it('命中队列谓词的 user 消息从对话流剔除；转 delivered 后重新可见', () => {
    const assistant: Message = { id: 'a1', role: 'assistant', content: 'reply', timestamp: 2, status: 'complete' } as Message
    const msgs = [userMsg('m1'), assistant, userMsg('m2')]
    const queued = [entryOf({ messageId: 'm1', lane: 'steer', state: 'delivering' })]

    expect(excludeDeliveryQueueMessages(msgs, queued).map((m) => m.id)).toEqual(['a1', 'm2'])
    expect(excludeDeliveryQueueMessages(msgs, [entryOf({ messageId: 'm1', state: 'delivered' })])).toBe(msgs)
  })

  it('direct lane / 无投影条目 / 无命中时原引用返回（不破坏 turn 缓存引用恒等）', () => {
    const msgs = [userMsg('m1')]
    expect(excludeDeliveryQueueMessages(msgs, undefined)).toBe(msgs)
    expect(excludeDeliveryQueueMessages(msgs, [])).toBe(msgs)
    expect(excludeDeliveryQueueMessages(msgs, [entryOf({ messageId: 'm1', lane: 'direct' })])).toBe(msgs)
    expect(excludeDeliveryQueueMessages([], [entryOf({ messageId: 'm1' })])).toHaveLength(0)
  })

  it('只按 user role 匹配，不误删同 id 的非 user 消息', () => {
    const msgs: Message[] = [{ id: 'm1', role: 'assistant', content: 'x', timestamp: 1, status: 'complete' } as Message]
    expect(excludeDeliveryQueueMessages(msgs, [entryOf({ messageId: 'm1' })])).toBe(msgs)
  })

  it('failed 态非 direct 条目仍在队列区（可重试），对话流同样互斥隐藏', () => {
    const msgs = [userMsg('m1')]
    const failed = [entryOf({ messageId: 'm1', lane: 'queued', state: 'failed' })]
    expect(deliveryQueueEntries(failed)).toHaveLength(1)
    expect(excludeDeliveryQueueMessages(msgs, failed)).toEqual([])
  })
})
