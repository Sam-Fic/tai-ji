import { describe, expect, it } from 'vitest'
import { assertContractPayload, assertDetails, CompatContractViolation } from './assert'
import { CONTRACTS } from './index'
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
    expect(new Set(Object.values(CONTRACTS).filter((contract) => 'isCompleteNotify' in contract && contract.isCompleteNotify).map((contract) => contract.customType))).toEqual(new Set(['subagent-bg-notify', 'workflow-result', 'managed-session-notify']))
  })
})
