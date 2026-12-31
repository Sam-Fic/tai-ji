/** trellis-case:case-a-artifact-02 */
import { describe, expect, it } from 'vitest'
import { pendingResponseOf, type CommentThread, type DeliveryRecord, type DeliveryRecordStatus } from '@zhushanwen/extension-protocol'
import { transitionDeliveryRecord } from '../adapters/design/delivery-record-machine.js'
import { designThreadMachine } from '../adapters/design/workflow.js'
import { DesignCommentAdapter } from '../adapters/design/adapter.js'

function rec(over: Partial<DeliveryRecord> = {}): DeliveryRecord {
  return { deliveryId: 'd-1', status: 'accepted', at: 100, ...over }
}

describe('case-a-artifact-02: DeliveryRecord 显式状态机逐键等价旧手写判定', () => {
  it('dispatched：仍 accepted，置 dispatched=true，不改 at', () => {
    const out = transitionDeliveryRecord(rec(), { type: 'dispatched' })
    expect(out).toEqual({ deliveryId: 'd-1', status: 'accepted', at: 100, dispatched: true })
    expect(out.at).toBe(100)
    expect(out.status).toBe('accepted')
  })

  it('receipt_delivered / rejected / cancelled：accepted → 终态，写 at，reason 按需写入', () => {
    const delivered = transitionDeliveryRecord(rec(), { type: 'receipt_delivered', at: 200 })
    expect(delivered).toEqual({ deliveryId: 'd-1', status: 'delivered', at: 200 })
    const rejected = transitionDeliveryRecord(rec(), { type: 'receipt_rejected', at: 201, reason: 'nope' })
    expect(rejected).toEqual({ deliveryId: 'd-1', status: 'rejected', at: 201, reason: 'nope' })
    const cancelled = transitionDeliveryRecord(rec(), { type: 'receipt_cancelled', at: 202, reason: 'user' })
    expect(cancelled).toEqual({ deliveryId: 'd-1', status: 'cancelled', at: 202, reason: 'user' })
  })

  it('同态终态回执幂等：返回原记录（不改 at）', () => {
    const delivered = rec({ status: 'delivered', at: 150, dispatched: true })
    const out = transitionDeliveryRecord(delivered, { type: 'receipt_delivered', at: 999 })
    expect(out).toBe(delivered)
  })

  it('不同终态回执 → delivery_conflict（文案与错误码不变）', () => {
    const delivered = rec({ status: 'delivered', at: 150 })
    let caught: unknown
    try {
      transitionDeliveryRecord(delivered, { type: 'receipt_rejected', at: 999 })
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toBe('delivery_conflict: delivered -> rejected')
    expect((caught as { code?: string }).code).toBe('delivery_conflict')
  })

  it('load_unconfirmed：accepted → rejected(reason=send_unconfirmed)，不改 at', () => {
    const out = transitionDeliveryRecord(rec({ at: 100 }), { type: 'load_unconfirmed' })
    expect(out).toEqual({ deliveryId: 'd-1', status: 'rejected', at: 100, reason: 'send_unconfirmed' })
    expect(out.at).toBe(100)
  })

  it('designThreadMachine 合法转移 6 条与非法转移抛错', () => {
    expect(designThreadMachine.transition('open', 'delivered').state).toBe('applying')
    expect(designThreadMachine.transition('applying', 'respond_adopted').state).toBe('needs_review')
    expect(designThreadMachine.transition('applying', 'respond_rejected').state).toBe('open')
    expect(designThreadMachine.transition('needs_review', 'accept').state).toBe('resolved')
    expect(designThreadMachine.transition('open', 'resolve').state).toBe('resolved')
    expect(designThreadMachine.transition('applying', 'resolve').state).toBe('resolved')
    expect(designThreadMachine.transition('needs_review', 'resolve').state).toBe('resolved')
    expect(designThreadMachine.transition('resolved', 'reopen').state).toBe('open')
    expect(designThreadMachine.transition('needs_review', 'reopen').state).toBe('open')
    expect(() => designThreadMachine.transition('resolved', 'accept')).toThrow()
    expect(() => designThreadMachine.transition('open', 'respond_adopted')).toThrow()
  })

  it('pendingResponseOf ≡ view().pendingResponse（四态逐一）', () => {
    const adapter = new DesignCommentAdapter()
    const states = ['open', 'applying', 'needs_review', 'resolved'] as const
    for (const state of states) {
      const thread: CommentThread = {
        sessionId: 'sid',
        providerId: 'file',
        artifactId: 'sid/a',
        threadId: 'th-1',
        anchor: { kind: 'block', blockId: 'b' },
        baseRevision: 'rev',
        body: 'x',
        author: 'user',
        state,
        replies: [],
        deliveries: [],
        activeDeliveryId: null,
        createdAt: 1,
      }
      expect(pendingResponseOf(thread)).toBe(state === 'applying')
      expect(adapter.view(thread).pendingResponse).toBe(pendingResponseOf(thread))
    }
  })

  it('DeliveryRecordStatus 词表保持四值', () => {
    const statuses: DeliveryRecordStatus[] = ['accepted', 'delivered', 'rejected', 'cancelled']
    expect(statuses).toHaveLength(4)
  })
})
