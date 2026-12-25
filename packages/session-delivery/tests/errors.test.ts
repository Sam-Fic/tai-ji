/**
 * 内核错误类字段契约用例（消费方 instanceof 判别的结构化字段锚）。
 */
import { describe, expect, it } from 'vitest'
import { DeliveryAckPersistError, DeliveryPersistFailedError, DeliveryReclaimError } from '../src/errors.js'

describe('DeliveryReclaimError（用户主动回收）', () => {
  it('cancelled 形态：kind/entryId 结构化字段 + 历史文案形态', () => {
    const err = new DeliveryReclaimError('cancelled', 'entry-9')
    expect(err.name).toBe('DeliveryReclaimError')
    expect(err.kind).toBe('cancelled')
    expect(err.entryId).toBe('entry-9')
    expect(err.message).toBe('delivery cancelled: entry-9')
  })

  it('drained 词表保留自历史全量回收（内核收敛后不再产生）', () => {
    const err = new DeliveryReclaimError('drained')
    expect(err.kind).toBe('drained')
    expect(err.entryId).toBeUndefined()
    expect(err.message).toBe('delivery drained')
  })
})

describe('DeliveryAckPersistError（终局持久化失败分型）', () => {
  it('delivered 分支文案强调送达事实已成立 + cause 透出', () => {
    const cause = new Error('EACCES')
    const err = new DeliveryAckPersistError('e-1', 'delivered', cause)
    expect(err.name).toBe('DeliveryAckPersistError')
    expect(err.entryId).toBe('e-1')
    expect(err.state).toBe('delivered')
    expect(err.message).toContain('e-1')
    expect(err.message).toContain('redeliver')
    expect(err.cause).toBe(cause)
  })

  it('cancelled 分支文案强调持久撤销凭据未落', () => {
    const err = new DeliveryAckPersistError('e-2', 'cancelled')
    expect(err.state).toBe('cancelled')
    expect(err.message).toContain('e-2')
    expect(err.message).toContain('redeliver')
  })
})

describe('DeliveryPersistFailedError（受理前持久化失败分型）', () => {
  it('无承诺产生：entryId + cause 原文并入 message（回执给恢复动作）', () => {
    const err = new DeliveryPersistFailedError('e-3', new Error('disk full'))
    expect(err.name).toBe('DeliveryPersistFailedError')
    expect(err.entryId).toBe('e-3')
    expect(err.message).toContain('e-3')
    expect(err.message).toContain('disk full')
  })

  it('无 cause 时不追加原因段', () => {
    const err = new DeliveryPersistFailedError('e-4')
    expect(err.message).toBe('store.persist failed before accept (id=e-4)')
  })
})
