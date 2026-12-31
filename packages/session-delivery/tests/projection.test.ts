/** trellis-case:case-a-deliv-01 */
import { describe, expect, it } from 'vitest'
import {
  attemptedFacts,
  deferralFacts,
  deliveredFacts,
  factsFromDeliveryEntry,
  factsFromDeliveryRecord,
  factsFromOutboxMessage,
  failedFacts,
  initialDeliveryFacts,
  projectDeliveryState,
  resendFacts,
  retryAcceptedFacts,
  type DeliveryEntry,
  type DeliveryStoreRecord,
  type OutboxMessage,
} from '../src/index.js'

function entry(over: Partial<DeliveryEntry> = {}): DeliveryEntry {
  return {
    id: 'm-1',
    state: 'pending',
    lane: 'direct',
    intent: 'interrupt-at-turn-boundary',
    payload: { kind: 'text', content: 'hi' },
    createdAt: 1,
    updatedAt: 2,
    ...over,
  }
}

function outbox(over: Partial<OutboxMessage> = {}): OutboxMessage {
  return {
    messageId: 'm-1',
    content: 'hi',
    intent: 'steer',
    createdAt: 1,
    attempted: false,
    ...over,
  }
}

function record(over: Partial<DeliveryStoreRecord> = {}): DeliveryStoreRecord {
  return {
    id: 'm-1',
    lane: 'direct',
    payload: { kind: 'text', content: 'hi' },
    intent: 'after-run',
    recordedAt: 1,
    ...over,
  }
}

describe('case-a-deliv-01: delivery 四态投影与 attempted 单调', () => {
  it('四态字面期望表逐值', () => {
    expect(projectDeliveryState({ present: true, delivered: true, attempted: true })).toBe('delivered')
    expect(projectDeliveryState({ present: true, delivered: false, attempted: true, lastError: 'boom' })).toBe('failed')
    expect(projectDeliveryState({ present: true, delivered: false, attempted: true })).toBe('delivering')
    expect(projectDeliveryState({ present: true, delivered: false, attempted: false })).toBe('queued')
    // delivered 优先于 lastError / attempted
    expect(projectDeliveryState({ present: true, delivered: true, attempted: false, lastError: 'x' })).toBe('delivered')
  })

  it('initialDeliveryFacts 为未提交起点（无终局、未尝试）', () => {
    const facts = initialDeliveryFacts()
    expect(facts).toEqual({ present: false, delivered: false, attempted: false })
    expect(projectDeliveryState(facts)).toBe('queued')
  })

  it('attempted 置 true 并清 lastError；带 lastError 时写入', () => {
    const queued = initialDeliveryFacts()
    const accepted = attemptedFacts(queued)
    expect(accepted.attempted).toBe(true)
    expect(accepted.lastError).toBeUndefined()
    expect(projectDeliveryState(accepted)).toBe('delivering')

    const withError = attemptedFacts({ present: true, delivered: false, attempted: false, lastError: 'old' }, 'new')
    expect(withError.attempted).toBe(true)
    expect(withError.lastError).toBe('new')
  })

  it('failedFacts 只写 lastError，attempted 不变', () => {
    const base = { present: true, delivered: false, attempted: false }
    const failed = failedFacts(base, 'rejected')
    expect(failed.attempted).toBe(false)
    expect(failed.lastError).toBe('rejected')
    expect(projectDeliveryState(failed)).toBe('failed')
  })

  it('deferral 恒等：attempted=true 经 deferral 不回 queued', () => {
    const delivering = { present: true, delivered: false, attempted: true }
    const deferred = deferralFacts(delivering)
    expect(deferred).toEqual(delivering)
    expect(projectDeliveryState(deferred)).toBe('delivering')
    const failed = { present: true, delivered: false, attempted: true, lastError: 'e' }
    expect(deferralFacts(failed)).toEqual(failed)
  })

  it('retry 清 lastError 不改 attempted', () => {
    const failed = { present: true, delivered: false, attempted: true, lastError: 'e' }
    const retried = retryAcceptedFacts(failed)
    expect(retried.attempted).toBe(true)
    expect(retried.lastError).toBeUndefined()
    expect(projectDeliveryState(retried)).toBe('delivering')

    const neverAttempted = { present: true, delivered: false, attempted: false, lastError: 'e' }
    const retried2 = retryAcceptedFacts(neverAttempted)
    expect(retried2.attempted).toBe(false)
    expect(retried2.lastError).toBeUndefined()
    expect(projectDeliveryState(retried2)).toBe('queued')
  })

  it('resend 不强制回 false：attempted=true 时投影不回 queued', () => {
    const delivering = { present: true, delivered: false, attempted: true }
    expect(resendFacts(delivering)).toEqual(delivering)
    expect(projectDeliveryState(resendFacts(delivering))).toBe('delivering')
  })

  it('deliveredFacts 落 delivered 并清 lastError', () => {
    const facts = deliveredFacts({ present: true, delivered: false, attempted: true, lastError: 'e' })
    expect(facts.delivered).toBe(true)
    expect(facts.lastError).toBeUndefined()
    expect(projectDeliveryState(facts)).toBe('delivered')
  })

  it('factsFromDeliveryEntry：内核条目字段 → facts', () => {
    expect(projectDeliveryState(factsFromDeliveryEntry(entry({ state: 'delivered' })))).toBe('delivered')
    expect(projectDeliveryState(factsFromDeliveryEntry(entry({ attempted: true })))).toBe('delivering')
    expect(projectDeliveryState(factsFromDeliveryEntry(entry({ attempted: true, lastError: 'x' })))).toBe('failed')
    expect(projectDeliveryState(factsFromDeliveryEntry(entry()))).toBe('queued')
  })

  it('factsFromOutboxMessage：outbox 记录 → facts → 四态', () => {
    expect(projectDeliveryState(factsFromOutboxMessage(outbox()))).toBe('queued')
    expect(projectDeliveryState(factsFromOutboxMessage(outbox({ attempted: true })))).toBe('delivering')
    expect(projectDeliveryState(factsFromOutboxMessage(outbox({ attempted: true, lastError: 'err' })))).toBe('failed')
    expect(projectDeliveryState(factsFromOutboxMessage(outbox({ lastError: 'err' })))).toBe('failed')
  })

  it('子代理 JSONL 记录 + terminal 事实 → 同投影；无终局不产 delivered', () => {
    // 终局集事实（调用方取 hasTerminal / loadTerminalIds）→ delivered
    expect(projectDeliveryState(factsFromDeliveryRecord(record(), { terminal: true }))).toBe('delivered')
    // 未终局 + 内存 attempted 事实 → delivering
    expect(projectDeliveryState(factsFromDeliveryRecord(record(), { terminal: false, attempted: true }))).toBe('delivering')
    // 未终局 + lastError → failed
    expect(projectDeliveryState(factsFromDeliveryRecord(record(), { terminal: false, lastError: 'e' }))).toBe('failed')
    // ack/settled 失败 = 无终局事实 → 不伪 delivered
    expect(projectDeliveryState(factsFromDeliveryRecord(record(), { terminal: false }))).toBe('queued')
  })

  it('重载 attempted=false → queued（子代理 JSONL 无持久 attempted）', () => {
    const reloaded = factsFromDeliveryRecord(record(), { terminal: false })
    expect(reloaded.attempted).toBe(false)
    expect(projectDeliveryState(reloaded)).toBe('queued')
  })

  it('attempted 单调演进链：queued → delivering → failed → deferral(failed) → delivering → delivered', () => {
    let facts = initialDeliveryFacts()
    expect(projectDeliveryState(facts)).toBe('queued')
    facts = attemptedFacts(facts)
    expect(projectDeliveryState(facts)).toBe('delivering')
    facts = failedFacts(facts, 'timeout-ish')
    expect(projectDeliveryState(facts)).toBe('failed')
    facts = deferralFacts(facts)
    expect(projectDeliveryState(facts)).toBe('failed')
    facts = retryAcceptedFacts(facts)
    expect(projectDeliveryState(facts)).toBe('delivering')
    expect(facts.attempted).toBe(true)
    facts = deliveredFacts(facts)
    expect(projectDeliveryState(facts)).toBe('delivered')
  })
})
