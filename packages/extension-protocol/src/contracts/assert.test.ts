import { describe, expect, it } from 'vitest'
import { assertContractPayload, assertDetails, CompatContractViolation } from './assert'
import {
  assertCrossSessionSendDetails,
  CrossSessionSendContract,
  SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
} from './session-manager-cross-send.js'
import { CONTRACTS } from './index'
import { COMPLETE_NOTIFY_CONTRACTS, COMPLETE_NOTIFY_CUSTOM_TYPES } from './complete-notify'
import { SYSTEM_NOTICES } from '../system-notices/registry'

const valid = { id: 'a', status: 'running', agent: 'x', startedAt: 1 }

describe('customType contract assertions', () => {
  it('returns the original value and reports instancePath on violation', () => {
    const schema = CONTRACTS['subagent-bg-notify'].producerSchema
    expect(assertDetails(schema, 'subagent-bg-notify', valid)).toBe(valid)
    expect(() => assertDetails(schema, 'subagent-bg-notify', { ...valid, status: 'paused' })).toThrowError(CompatContractViolation)
    try {
      assertDetails(schema, 'subagent-bg-notify', { ...valid, status: 'paused' })
    } catch (error) {
      expect(error).toMatchObject({ code: 'COMPAT_PRODUCER_SCHEMA_VIOLATION', customType: 'subagent-bg-notify' })
      expect((error as CompatContractViolation).errors.some((entry) => entry.path === '/status')).toBe(true)
    }
  })

  it('rejects unregistered payloads and validates data payloads', () => {
    expect(() => assertContractPayload({ customType: 'missing', details: {} })).toThrowError(expect.objectContaining({ code: 'COMPAT_NO_SCHEMA' }))
    expect(() => assertContractPayload({ customType: 'delivery-port-ack', data: { v: 2, id: 'a' } })).not.toThrow()
    expect(() => assertContractPayload({ customType: 'delivery-port-ack', data: { v: 2, id: '' } })).toThrowError(CompatContractViolation)
  })

  it('rejects prototype-chain keys (constructor/toString/...) as unregistered — bare lookup once bypassed COMPAT_NO_SCHEMA', () => {
    // 原型键命中原型函数对象（truthy）→ 未走未登记拒绝路径，随后炸 TypeError/按空载荷面放行。
    // Object.prototype 自有成员名全列断言（__proto__ 是访问器，一并覆盖）。
    const prototypeKeys = Object.getOwnPropertyNames(Object.prototype)
    expect(prototypeKeys.length).toBeGreaterThan(0)
    for (const key of prototypeKeys) {
      expect(() => assertContractPayload({ customType: key, details: {} })).toThrowError(expect.objectContaining({ code: 'COMPAT_NO_SCHEMA', customType: key }))
    }
    expect(() => assertContractPayload({ customType: '__proto__', details: {} })).toThrowError(expect.objectContaining({ code: 'COMPAT_NO_SCHEMA' }))
  })

  it('absent payload passes only via no-required schema or explicit allowAbsentPayload', () => {
    // producerSchema = Type.Object({})：required 为 undefined（typebox 数组语义下的空形态）→ 缺席载荷放行
    expect(() => assertContractPayload({ customType: 'pi-scheduler:dispatched' })).not.toThrow()
    // producerSchema 是 Type.Union：无 required 键（非 Object 形态）→ 同样走无 required 放行
    expect(() => assertContractPayload({ customType: 'subagent-bg-notify' })).not.toThrow()
    // producerSchema.required 是非空 string[]（字段名数组，['v','id']）→ 缺席载荷不得当作空 required 放行，必须走 schema 校验并抛错
    expect(() => assertContractPayload({ customType: 'delivery-port-ack' })).toThrowError(CompatContractViolation)
    // required 非空但显式登记 allowAbsentPayload → 缺席载荷放行
    expect(() => assertContractPayload({ customType: 'background-bash' })).not.toThrow()
    // allowAbsentPayload 登记不豁免载荷存在时的校验
    expect(() => assertContractPayload({ customType: 'background-bash', details: { taskId: '', command: 'x', durationMs: 1, endReason: 'natural', exitCode: 0 } })).toThrowError(CompatContractViolation)
  })

  it('keeps system notice types in the contract index', () => {
    for (const contract of Object.values(CONTRACTS)) expect(contract.id).toBe(contract.customType)
    for (const notice of SYSTEM_NOTICES) expect(Object.keys(CONTRACTS)).toContain(notice.customType)
    expect(new Set(Object.values(CONTRACTS).filter((contract) => 'isCompleteNotify' in contract && contract.isCompleteNotify).map((contract) => contract.customType))).toEqual(new Set(['subagent-bg-notify', 'subagent-group-notify', 'workflow-result', 'managed-session-notify', 'quota-watch:finished']))
  })

  it('complete-notify 轻量清单与 CONTRACTS 全索引派生双向 parity（isCompleteNotify 单源防漂移）', () => {
    // 谓词与 shared message.ts 既有派生（contracts/complete-notify.ts 沿用同形态）逐字一致：
    // Set 全等同时抓两个方向的漂移——① 新契约登记 isCompleteNotify=true 但未进
    // complete-notify 三模块清单（轻量清单少员，shared 冷载侧漏员）；② 清单含
    // 非完成通知契约（多员，误藏正常 custom_message）。
    const fullDerived = Object.values(CONTRACTS)
      .filter((contract) => 'isCompleteNotify' in contract && contract.isCompleteNotify === true)
      .map((contract) => contract.customType)
    expect(new Set(fullDerived)).toEqual(COMPLETE_NOTIFY_CUSTOM_TYPES)
  })
})

// ─── cross-session send 生产侧收口契约（assertCrossSessionSendDetails fail-closed + SSOT 值锁）───

function validDetails(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    kind: 'agent-cross-session-send',
    sourceSessionId: '01234567-89ab-cdef-0123-456789abcdef',
    sourceKind: 'agent',
    targetSessionId: 'fedcba98-7654-3210-fedc-ba9876543210',
    deliveryId: 'dlv-1',
    sentAt: '2026-12-10T00:00:00.000Z',
    ...overrides,
  }
}

describe('assertCrossSessionSendDetails（生产侧唯一收口）', () => {
  it('happy path：合法 details 原样返回（引用透传）', () => {
    const details = validDetails()
    expect(assertCrossSessionSendDetails(details)).toEqual(details)
  })

  it.each([
    ['schemaVersion 词表外', validDetails({ schemaVersion: 999 })],
    ['kind 字面违规', validDetails({ kind: 'other' })],
    ['sourceKind 字面违规', validDetails({ sourceKind: 'human' })],
    ['sourceSessionId 空', validDetails({ sourceSessionId: '' })],
    ['deliveryId 缺失', (({ deliveryId: _drop, ...rest }) => rest)(validDetails())],
    ['additionalProperties 违规', validDetails({ extra: true })],
    ['非对象载荷', 'not-an-object'],
  ])('畸形：%s → throw（fail-closed）', (_name, bad) => {
    expect(() => assertCrossSessionSendDetails(bad)).toThrow()
  })

  it('SSOT 值锁：customType 与契约注册表同源', () => {
    expect(SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE).toBe('session-manager:cross-session-send')
    expect(CrossSessionSendContract.customType).toBe(SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE)
    expect(CrossSessionSendContract.payload).toBe('details')
  })
})
