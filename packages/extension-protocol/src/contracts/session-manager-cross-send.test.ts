// session-manager-cross-send 生产侧收口契约：assertCrossSessionSendDetails
// （畸形 fail-closed）+ SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE SSOT 值锁。
// 收口函数的直接消费方在 host-internals（send_to_session 桥）与 runtime 写侧，
// 本包内此前无直接加载面——契约锁在本包（schema 与断言同文件，消费方测试测的是
// 组合行为而非本函数分支）。
import { describe, expect, it } from 'vitest'

import {
  assertCrossSessionSendDetails,
  CrossSessionSendContract,
  SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
} from './session-manager-cross-send.js'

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
