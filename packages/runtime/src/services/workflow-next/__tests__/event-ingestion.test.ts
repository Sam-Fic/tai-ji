/**
 * routeWorkflowNextReport 单测（B5/G5-3 ingestion）：domain 所有权判定（命中短路不落旧域、
 * 未命中放行）、逐事件消费（投影 applyEvent + 'workflowNext:event' 帧发布）、信封前置检查、
 * 装配缺席 fail-visible。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServerMessage } from '@taiji/shared'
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
  harness.projection.applyEvent = (sessionId: string, runId: string, event: Parameters<typeof originalApply>[2]) => {
    harness.applied.push({ sessionId, runId, seq: event.seq })
    originalApply(sessionId, runId, event)
  }
  setWorkflowNextServices({
    projection: harness.projection,
    queries: new WorkflowNextQueries({ projection: harness.projection, readEvents: (sessionId, runId) => store.readEvents(sessionId, runId) }),
    control: new WorkflowNextControl({ getClient: () => ({ prompt: () => Promise.resolve('ok') }) }),
    publish: (_sessionId: string, message: ServerMessage) => harness.published.push(message),
  })
  return harness
}

afterEach(() => {
  setWorkflowNextServices(null)
})

function report(domain: string, fileKey: string, events: unknown): Record<string, unknown> {
  return { domain, fileKey, events, sessionId: SESSION, emittedAt: 1234 }
}

describe('domain 所有权判定', () => {
  it('非 workflow-next 域（旧 run / record 域）返回 false——旧域帧照走原路', () => {
    expect(routeWorkflowNextReport(SESSION, report('run', RUN_ID_A, []))).toBe(false)
    expect(routeWorkflowNextReport(SESSION, report('record', 'sa-1', []))).toBe(false)
    expect(routeWorkflowNextReport(SESSION, undefined)).toBe(false)
    expect(routeWorkflowNextReport(SESSION, 'not-an-object')).toBe(false)
  })

  it('workflow-next 域返回 true（帧归新域，合法性与否都不落回旧域）', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const harness = assemble(store)
    const events = standardLog(RUN_ID_A, SESSION)
    expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, events))).toBe(true)
    expect(harness.applied.map((a) => a.seq)).toEqual(events.map((e) => e.seq))
    expect(harness.published).toHaveLength(events.length)
  })
})

describe('逐事件消费与帧发布', () => {
  it('每事件：投影 applyEvent + bus 帧 { sessionId, runId, seq, event }（type=workflowNext:event）', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const harness = assemble(store)
    const events = standardLog(RUN_ID_A, SESSION)
    routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, events))

    expect(harness.published.map((m) => m.type)).toEqual(events.map(() => 'workflowNext:event'))
    const first = harness.published[0]!
    expect(first.payload).toMatchObject({ sessionId: SESSION, runId: RUN_ID_A, seq: events[0]!.seq })
    // 帧发布与投影应用同序同水位（应用先于发布；applyEvent spy 已断言 applied 序列）
    expect(harness.applied[0]).toEqual({ sessionId: SESSION, runId: RUN_ID_A, seq: events[0]!.seq })
  })

  it('重复帧（seq ≤ 已知）仍发布（消费端 seq 单调幂等去重），投影不重复应用', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const harness = assemble(store)
    const events = standardLog(RUN_ID_A, SESSION)
    // 先正常消费全流
    routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, events))
    const appliedAfterFirstPass = harness.applied.length
    const publishedAfterFirstPass = harness.published.length
    // 重放同批次（重复帧形态）：帧照发（renderer 幂等），投影内部 seq 单调丢弃（状态不变）
    routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, events))
    expect(harness.published.length - publishedAfterFirstPass).toBe(events.length)
    expect(harness.projection.viewOf(SESSION, RUN_ID_A)?.seq).toBe(4)
    expect(harness.applied.length - appliedAfterFirstPass).toBe(events.length) // 入口仍逐帧调用，去重在投影内
  })

  it('非法 fileKey（wf2- 旧格式 / 非法形态）：整帧丢弃 + warn，零应用零发布', () => {
    const store = new InMemoryRunLogStore()
    const harness = assemble(store)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, LEGACY_WF2_RUN_ID, [runCreated(1, LEGACY_WF2_RUN_ID, SESSION)]))).toBe(true)
      expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, '../escape', []))).toBe(true)
      expect(harness.applied).toEqual([])
      expect(harness.published).toEqual([])
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('信封畸形事件跳过（warn），合法事件照常消费', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const harness = assemble(store)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const good = stepStarted(2, 0, 1010)
      expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, [
        { type: 'unknown.type', seq: 1, ts: 1 }, // 词表外 type
        { type: 'step.started', seq: 0, ts: 1 }, // seq 非正
        { type: 'step.started', seq: 'x', ts: 1 }, // seq 非数值
        good,
      ]))).toBe(true)
      expect(harness.applied).toHaveLength(1)
      expect(harness.published).toHaveLength(1)
    } finally {
      warnSpy.mockRestore()
    }
  })
})

describe('装配缺席（flag 关 / 未登记）', () => {
  it('命中域但未装配：整帧丢弃 + warn（fail-visible，不落旧域、不 crash）', () => {
    setWorkflowNextServices(null)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, []))).toBe(true)
      expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('not assembled'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('events 非数组：整帧丢弃 + warn', () => {
    const store = new InMemoryRunLogStore()
    const harness = assemble(store)
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(routeWorkflowNextReport(SESSION, report(WORKFLOW_NEXT_LOG_DOMAIN, RUN_ID_A, 'not-array'))).toBe(true)
      expect(harness.applied).toEqual([])
    } finally {
      warnSpy.mockRestore()
    }
  })
})
