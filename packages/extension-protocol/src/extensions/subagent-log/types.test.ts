import { describe, it, expect } from 'vitest'
import { SUBAGENT_LOG_MARKER } from './marker'
import {
  LOG_REPORT_ACK,
  isLogReportAck,
  isSubagentLogReport,
  type SubagentRunLogEvent,
  type SubagentLogReport,
} from './types'
import { SESSION_MANAGER_MARKER } from '../session-manager/marker'
import { ASK_USER_MARKER } from '../ask-user/marker'

/**
 * marker 精确值 + NUL 前缀 + 形状检查：运行日志推送通道（event-push-channel）的
 * SSOT 契约——pi 侧壳层 reporter 与 runtime event-adapter 两侧都按此序列化/识别
 * 通道帧（值漂移 = 通道静默失联，此层测试在漂移时早炸）。
 */
describe('subagent-log marker 精确值', () => {
  it('SUBAGENT_LOG_MARKER 精确值为 \\x00TAIJI_SUBAGENT_LOG', () => {
    expect(SUBAGENT_LOG_MARKER).toBe('\x00TAIJI_SUBAGENT_LOG')
  })

  it('SUBAGENT_LOG_MARKER 以 NUL 字符开头', () => {
    expect(SUBAGENT_LOG_MARKER.charCodeAt(0)).toBe(0)
  })

  it('SUBAGENT_LOG_MARKER 不与其他 select 通道 marker 冲突', () => {
    expect(SUBAGENT_LOG_MARKER).not.toBe(SESSION_MANAGER_MARKER)
    expect(SUBAGENT_LOG_MARKER).not.toBe(ASK_USER_MARKER)
  })
})

describe('isSubagentLogReport 形状检查', () => {
  const event: SubagentRunLogEvent = { type: 'run_started', ts: 1_000 }
  const valid: SubagentLogReport = {
    domain: 'run',
    fileKey: 'run-1',
    events: [event],
    emittedAt: 2_000,
  }

  it('合法帧（run 域，sessionId 缺席）放行', () => {
    expect(isSubagentLogReport(valid)).toBe(true)
  })

  it('合法帧（子代理域 + sessionId 在场 + 空 events）放行', () => {
    expect(
      isSubagentLogReport({
        domain: 'record',
        fileKey: 'sa-1',
        events: [],
        sessionId: 's-1',
        emittedAt: 2_000,
      }),
    ).toBe(true)
  })

  it('无 seq 事件放行（W1 前存量行兼容——不参与缺口判定）', () => {
    expect(isSubagentLogReport(valid)).toBe(true)
  })

  it('domain 落两域词表外拒绝', () => {
    expect(isSubagentLogReport({ ...valid, domain: 'other' })).toBe(false)
    expect(isSubagentLogReport({ ...valid, domain: undefined })).toBe(false)
  })

  it('fileKey 缺失 / 空串拒绝', () => {
    expect(isSubagentLogReport({ ...valid, fileKey: '' })).toBe(false)
    const { fileKey: _omit, ...noFileKey } = valid
    expect(isSubagentLogReport(noFileKey)).toBe(false)
  })

  it('events 缺失 / 非数组拒绝', () => {
    expect(isSubagentLogReport({ ...valid, events: undefined })).toBe(false)
    expect(isSubagentLogReport({ ...valid, events: {} })).toBe(false)
  })

  it('events 内事件信封非法拒绝（逐条过检查）', () => {
    expect(isSubagentLogReport({ ...valid, events: [{ type: '', ts: 1 }] })).toBe(false)
    expect(isSubagentLogReport({ ...valid, events: [{ type: 'x' }] })).toBe(false)
    expect(isSubagentLogReport({ ...valid, events: [{ type: 'x', ts: '1' }] })).toBe(false)
    expect(isSubagentLogReport({ ...valid, events: ['x'] })).toBe(false)
  })

  it('seq 非正安全整数拒绝；正整数放行', () => {
    expect(isSubagentLogReport({ ...valid, events: [{ type: 'x', ts: 1, seq: 0 }] })).toBe(false)
    expect(isSubagentLogReport({ ...valid, events: [{ type: 'x', ts: 1, seq: -1 }] })).toBe(false)
    expect(isSubagentLogReport({ ...valid, events: [{ type: 'x', ts: 1, seq: 1.5 }] })).toBe(false)
    expect(isSubagentLogReport({ ...valid, events: [{ type: 'x', ts: 1, seq: '1' }] })).toBe(false)
    expect(
      isSubagentLogReport({ ...valid, events: [{ type: 'x', ts: 1, seq: 3 }] }),
    ).toBe(true)
  })

  it('emittedAt 缺失 / 非数字拒绝', () => {
    expect(isSubagentLogReport({ ...valid, emittedAt: undefined })).toBe(false)
    expect(isSubagentLogReport({ ...valid, emittedAt: '1000' })).toBe(false)
  })

  it('sessionId 非字符串拒绝；非对象输入拒绝', () => {
    expect(isSubagentLogReport({ ...valid, sessionId: 7 })).toBe(false)
    expect(isSubagentLogReport(null)).toBe(false)
    expect(isSubagentLogReport('frame')).toBe(false)
    expect(isSubagentLogReport([valid])).toBe(false)
  })
})

describe('LOG_REPORT_ACK 确认回包', () => {
  it('精确值 = {"ack":true}（runtime fold 应用后 resolve，漂移即全部上报误判失败）', () => {
    expect(LOG_REPORT_ACK).toBe('{"ack":true}')
  })

  it('isLogReportAck 精确匹配，其余值拒绝（写侧非本字符串即未确认）', () => {
    expect(isLogReportAck('{"ack":true}')).toBe(true)
    expect(isLogReportAck(undefined)).toBe(false)
    expect(isLogReportAck(null)).toBe(false)
    expect(isLogReportAck('{"ack":false}')).toBe(false)
    expect(isLogReportAck('')).toBe(false)
  })
})
