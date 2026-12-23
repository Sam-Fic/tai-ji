/**
 * routeWorkflowNextReport 单测（P0-2 ACK/NACK 收敛）：domain 所有权（命中绝不落旧域 sink，
 * 未命中返回 false）、仅全部事件实际应用/幂等覆盖才返回 true（回 LOG_REPORT_ACK），丢弃 /
 * 未装配 / 畸形信封 / 投影未覆盖返回 false（回 NACK，不谎报送达）且未应用帧不发布增量。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServerMessage } from '@taiji/shared'
import type { SubagentLogReport } from '@zhushanwen/extension-protocol'

import { setLogReportSink, routeLogReport } from '../../session/log-report-router.js'
import { logger } from '../../../infra/logger.js'
import { WorkflowNextControl } from '../control.js'
import { WorkflowNextQueries } from '../run-queries.js'
import { setWorkflowNextServices, routeWorkflowNextReport, WORKFLOW_NEXT_LOG_DOMAIN } from '../event-ingestion.js'
import { WorkflowNextProjection } from '../run-projection.js'
import { InMemoryRunLogStore, RUN_ID_A, LEGACY_WF2_RUN_ID, runCreated, stepStarted, standardLog } from './helpers/in-memory-run-store.js'

const SESSION = 'sess-1'

interface Harness { // oe-exempt:20261222:test:测试夹具接口（单文件局部 mock 形状契约）
  applied: Array<{ sessionId: string; runId: string; seq: number }>
  published: ServerMessage[]
  projection: WorkflowNextProjection
}

function assemble(store: InMemoryRunLogStore): Harness {
  const harness: Harness = { applied: [], published: [], projection: new WorkflowNextProjection({ io: store }) }
  const originalApply = harness.projection.applyEvent.bind(harness.projection)
  harness.projection.applyEvent = (sessionId: string, runId: string, event) => {
    harness.applied.push({ sessionId, runId, seq: event.seq })
    return originalApply(sessionId, runId, event)
  }
  setWorkflowNextServices({
    projection: harness.projection,
    queries: new WorkflowNextQueries({ projection: harness.projection }),
    control: new WorkflowNextControl({ getClient: () => ({ getCommands: async () => [{ name: 'workflows' }], prompt: () => Promise.resolve('ok') }) }),
    publish: (_sessionId: string, message: ServerMessage) => harness.published.push(message),
  })
  return harness
}

afterEach(() => {
  setWorkflowNextServices(null)
  setLogReportSink(null)
  vi.restoreAllMocks()
})

function report(domain: string, fileKey: string, events: unknown): Record<string, unknown> {
  return { domain, fileKey, events, sessionId: SESSION, emittedAt: 1234 }
}

function asSubagentReport(r: Record<string, unknown>): SubagentLogReport {
  return r as unknown as SubagentLogReport
}

describe('domain 所有权判定与 ACK 语义', () => {
  it('非 workflow-next 域（旧 run / record 域）routeWorkflowNextReport 返回 false——router 照旧下沉 sink', () => {
    const sinkApply = vi.fn(() => true)
    setLogReportSink({ applyLogReport: sinkApply })
    expect(routeWorkflowNextReport(SESSION, report('run', RUN_ID_A, []))).toBe(false)
    expect(routeWorkflowNextReport(SESSION, report('record', 'sa-1', []))).toBe(false)
    expect(routeWorkflowNextReport(SESSION, undefined)).toBe(false)
    expect(routeWorkflowNextReport(SESSION, 'not-an-object')).toBe(false)

    const runReport = report('run', RUN_ID_A, [])
    expect(routeLogReport(SESSION, asSubagentReport(runReport))).toBe(true)
    expect(sinkApply).toHaveBeenCalledTimes(1)
  })

  it('workflow-next 域全部事件应用成功返回 true（回 ACK），帧与增量发布一一对应', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const harness = assemble(store)
    const sinkApply = vi.fn(() => true)
    setLogReportSink({ applyLogReport: sinkApply })
    const events = standardLog(RUN_ID_A, SESSION)
    expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, events))).toBe(true)
    expect(harness.applied.map((a) => a.seq)).toEqual(events.map((e) => e.seq))
    expect(harness.published).toHaveLength(events.length)
    // 路由层同样返回 true 且绝不落旧域 sink
    expect(routeLogReport(SESSION, asSubagentReport(report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, events)))).toBe(true)
    expect(sinkApply).not.toHaveBeenCalled()
  })

  it('workflow-next 域但本域丢弃（坏 runId / services 缺失 / events 非数组）返回 false 且不落入旧域 sink', () => {
    const sinkApply = vi.fn(() => true)
    setLogReportSink({ applyLogReport: sinkApply })
    vi.spyOn(logger, 'warn').mockImplementation(() => {})

    setWorkflowNextServices(null)
    expect(routeLogReport(SESSION, asSubagentReport(report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, [])))).toBe(false)

    const store = new InMemoryRunLogStore()
    const harness = assemble(store)
    expect(routeLogReport(SESSION, asSubagentReport(report(WORKFLOW_NEXT_LOG_DOMAIN, LEGACY_WF2_RUN_ID, [runCreated(1, LEGACY_WF2_RUN_ID, SESSION)])))).toBe(false)
    expect(routeLogReport(SESSION, asSubagentReport(report(WORKFLOW_NEXT_LOG_DOMAIN, '../escape', [])))).toBe(false)
    expect(routeLogReport(SESSION, asSubagentReport(report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, 'not-array')))).toBe(false)

    expect(harness.applied).toEqual([])
    expect(harness.published).toEqual([])
    expect(sinkApply).not.toHaveBeenCalled()
  })
})

describe('逐事件消费与增量帧发布', () => {
  it('每事件：投影 applyEvent + 轻量 bus 帧 { sessionId, runId, seq }（type=workflowNext:event，不带完整 event 体）', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const harness = assemble(store)
    const events = standardLog(RUN_ID_A, SESSION).map((e) =>
      e.type === 'run.created' ? { ...e, spec: { ...e.spec, scriptSource: 'x'.repeat(200_000) } } : e,
    )
    expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, events))).toBe(true)

    expect(harness.published.map((m) => m.type)).toEqual(events.map(() => 'workflowNext:event'))
    for (const [i, published] of harness.published.entries()) {
      expect(published.payload).toEqual({ sessionId: SESSION, runId: RUN_ID_A, seq: events[i]!.seq })
      expect('event' in published.payload).toBe(false)
    }
    expect(JSON.stringify(harness.published).length).toBeLessThan(10_000)
    expect(harness.applied[0]).toEqual({ sessionId: SESSION, runId: RUN_ID_A, seq: events[0]!.seq })
  })

  it('重复帧（seq ≤ 已知）属已覆盖幂等 → 返回 true 照发增量（消费端幂等），投影状态不变', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const harness = assemble(store)
    const events = standardLog(RUN_ID_A, SESSION)
    routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, events))
    const publishedAfterFirstPass = harness.published.length
    expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, events))).toBe(true)
    expect(harness.published.length - publishedAfterFirstPass).toBe(events.length)
    expect(harness.projection.listViews(SESSION)[0]?.seq).toBe(4)
  })

  it('空 events 数组（格式合法、runId 合法、已装配）：无待应用事件 → 返回 true', () => {
    const harness = assemble(new InMemoryRunLogStore())
    expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, []))).toBe(true)
    expect(harness.published).toEqual([])
  })

  it('部分事件信封畸形：畸形事件不应用不发布、整体返回 false（不回成功 ACK）；合法事件仍照常应用', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const harness = assemble(store)
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const good = stepStarted(2, 0, 1010)
    expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, [
      { type: 'unknown.type', seq: 1, ts: 1 }, // 词表外 type
      { type: 'step.started', seq: 0, ts: 1 }, // seq 非正
      { type: 'step.started', seq: 'x', ts: 1 }, // seq 非数值
      good,
    ]))).toBe(false)
    expect(harness.applied).toHaveLength(1)
    expect(harness.published).toHaveLength(1)
  })

  it('投影未覆盖（seq 缺口冷读后磁盘仍滞后）：applyEvent 返回 false → 帧返回 false 且不发布该帧增量', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 1)) // 磁盘仅 seq 1
    const harness = assemble(store)
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    // 推 seq=3（缺口 > 1+1，冷读磁盘仍 seq=1 未覆盖 seq=3）→ 未应用，不 ACK 不发增量帧
    expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, [stepStarted(3, 0, 1020)]))).toBe(false)
    expect(harness.published).toEqual([])
  })
})
