import { describe, expect, it } from 'vitest'
import {
  attemptedFacts,
  deferralFacts,
  deliveredFacts,
  failedFacts,
  factsFromDeliveryEntry,
  factsFromDeliveryRecord,
  factsFromOutboxMessage,
  initialDeliveryFacts,
  projectDeliveryState,
  resendFacts,
  retryAcceptedFacts,
} from '../../index.js'

describe('delivery-projection: projectDeliveryState 四态裁决', () => {
  it('delivered 优先于一切（终局事实最高）', () => {
    const facts = { ...initialDeliveryFacts(), delivered: true, attempted: true, lastError: 'stale' }
    expect(projectDeliveryState(facts)).toBe('delivered')
  })

  it('lastError 非空 → failed（首败可见面）', () => {
    const facts = { ...initialDeliveryFacts(), attempted: true, lastError: 'boom' }
    expect(projectDeliveryState(facts)).toBe('failed')
  })

  it('lastError 空串不算失败（判据是非空字符串）', () => {
    const facts = { ...initialDeliveryFacts(), attempted: true, lastError: '' }
    expect(projectDeliveryState(facts)).toBe('delivering')
  })

  it('attempted 且无失败 → delivering', () => {
    const facts = { ...initialDeliveryFacts(), attempted: true }
    expect(projectDeliveryState(facts)).toBe('delivering')
  })

  it('全空事实 → queued', () => {
    expect(projectDeliveryState(initialDeliveryFacts())).toBe('queued')
  })

  it('initialDeliveryFacts 三位全 false', () => {
    expect(initialDeliveryFacts()).toEqual({ present: false, delivered: false, attempted: false })
  })
})

describe('delivery-projection: 事件函数', () => {
  it('attemptedFacts：置 attempted 并清 lastError（无显式 lastError）', () => {
    const next = attemptedFacts({ ...initialDeliveryFacts(), lastError: 'old' })
    expect(next).toEqual({ present: false, delivered: false, attempted: true })
    expect('lastError' in next).toBe(false)
  })

  it('attemptedFacts：显式传 lastError 时覆盖写入', () => {
    const next = attemptedFacts(initialDeliveryFacts(), 'dispatch-error')
    expect(next.attempted).toBe(true)
    expect(next.lastError).toBe('dispatch-error')
  })

  it('attemptedFacts 不改 delivered', () => {
    const next = attemptedFacts({ present: true, delivered: true, attempted: false })
    expect(next.delivered).toBe(true)
    expect(next.attempted).toBe(true)
  })

  it('failedFacts：只写 lastError，attempted 保持原值', () => {
    const attempted = failedFacts({ ...initialDeliveryFacts(), attempted: true }, 'send-fail')
    expect(attempted).toEqual({ present: false, delivered: false, attempted: true, lastError: 'send-fail' })
    const fresh = failedFacts(initialDeliveryFacts(), 'send-fail')
    expect(fresh.attempted).toBe(false)
    expect(fresh.lastError).toBe('send-fail')
  })

  it('deferralFacts 恒等：不改任何事实', () => {
    const facts = { present: true, delivered: false, attempted: true, lastError: 'e' }
    expect(deferralFacts(facts)).toBe(facts)
  })

  it('resendFacts 恒等：不强制回 attempted=false（单调不回退）', () => {
    const facts = { present: true, delivered: false, attempted: true }
    expect(resendFacts(facts)).toBe(facts)
  })

  it('retryAcceptedFacts：清 lastError，attempted 不变', () => {
    const next = retryAcceptedFacts({ ...initialDeliveryFacts(), attempted: true, lastError: 'e' })
    expect(next).toEqual({ present: false, delivered: false, attempted: true })
    expect('lastError' in next).toBe(false)
  })

  it('retryAcceptedFacts 对无 lastError 的事实不新增键', () => {
    const next = retryAcceptedFacts(initialDeliveryFacts())
    expect(next).toEqual({ present: false, delivered: false, attempted: false })
  })

  it('deliveredFacts：置 delivered + attempted，清 lastError（幂等）', () => {
    const next = deliveredFacts({ ...initialDeliveryFacts(), attempted: true, lastError: 'e' })
    expect(next).toEqual({ present: false, delivered: true, attempted: true })
    expect(deliveredFacts(next)).toEqual(next)
  })
})

describe('delivery-projection: 适配器', () => {
  it('factsFromDeliveryEntry：state=delivered → delivered；attempted=true 取真', () => {
    const facts = factsFromDeliveryEntry({ state: 'delivered', attempted: true })
    expect(facts).toEqual({ present: true, delivered: true, attempted: true })
  })

  it('factsFromDeliveryEntry：非 delivered 态 + attempted 缺省 → 双 false', () => {
    const facts = factsFromDeliveryEntry({ state: 'queued' })
    expect(facts).toEqual({ present: true, delivered: false, attempted: false })
  })

  it('factsFromDeliveryEntry：lastError 非空才携带；空串不携带', () => {
    const withError = factsFromDeliveryEntry({ state: 'queued', attempted: true, lastError: 'x' })
    expect(withError.lastError).toBe('x')
    const emptyError = factsFromDeliveryEntry({ state: 'queued', lastError: '' })
    expect('lastError' in emptyError).toBe(false)
  })

  it('factsFromOutboxMessage：attempted 持久位 + lastError 可见面', () => {
    const attempted = factsFromOutboxMessage({ attempted: true, lastError: 'oom' })
    expect(attempted).toEqual({ present: true, delivered: false, attempted: true, lastError: 'oom' })
    const fresh = factsFromOutboxMessage({ attempted: false })
    expect(fresh).toEqual({ present: true, delivered: false, attempted: false })
  })

  it('factsFromOutboxMessage：outbox 记录恒非 delivered；lastError 空串不携带', () => {
    expect(factsFromOutboxMessage({ attempted: true }).delivered).toBe(false)
    expect('lastError' in factsFromOutboxMessage({ attempted: true, lastError: '' })).toBe(false)
  })

  it('factsFromDeliveryRecord：terminal=true → delivered；attempted 取调用方内存事实', () => {
    const facts = factsFromDeliveryRecord({ id: 'r1' }, { terminal: true, attempted: true })
    expect(facts).toEqual({ present: true, delivered: true, attempted: true })
  })

  it('factsFromDeliveryRecord：重载后无内存事实 → attempted=false', () => {
    const facts = factsFromDeliveryRecord({}, { terminal: false })
    expect(facts).toEqual({ present: true, delivered: false, attempted: false })
  })

  it('factsFromDeliveryRecord：lastError 非空才携带', () => {
    const withError = factsFromDeliveryRecord({}, { terminal: false, lastError: 'late-fail' })
    expect(withError.lastError).toBe('late-fail')
    expect('lastError' in factsFromDeliveryRecord({}, { terminal: false, lastError: '' })).toBe(false)
  })
})
