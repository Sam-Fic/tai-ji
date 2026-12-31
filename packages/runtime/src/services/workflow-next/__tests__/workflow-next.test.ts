import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AssertMutuallyAssignable } from '@zhushanwen/subagent-engine-sdk'
import {
  type WorkflowEvent as ProtocolWorkflowEvent,
  type WorkflowEventEnvelope as ProtocolWorkflowEventEnvelope,
  type WorkflowEventType as ProtocolWorkflowEventType,
} from '@zhushanwen/extension-protocol/workflow-contract'
import {
  type WorkflowEventEnvelope as CoreWorkflowEventEnvelope,
  type WorkflowRunEvent as CoreWorkflowRunEvent,
} from '@zhushanwen/subagent-core/workflow'
import {
  type WorkflowEvent as SharedWorkflowEvent,
  type WorkflowEventEnvelope as SharedWorkflowEventEnvelope,
  type WorkflowEventType as SharedWorkflowEventType,
} from '@taiji/shared/workflow-next'

import { CLIENT_MESSAGE_TYPES, type ClientMessage, type ServerMessage } from '@taiji/shared'
import type { ModelSelection, WorkflowRunView } from '@taiji/shared/workflow-next'
import type { WorkflowRun } from '@zhushanwen/subagent-core/workflow'
import { workflowRunLogPath, workflowRunSpillDir, type WorkflowRunEvent } from '@zhushanwen/subagent-core/workflow'
import type { SubagentLogReport } from '@zhushanwen/extension-protocol'
import type { WebSocket as WsType } from 'ws'
import * as sessionApi from '@taiji/core/transport/api/domains/session'
import { session as mockSessionApi } from '@taiji/core/transport/mock'

import { logger } from '../../../infra/logger.js'
import type { WorkflowNextActionReplyIo } from '../../ports/workflow-next-action-reply-io.js'
import { SessionMessageHandler, type SessionHandlerContext } from '../../../transport/session-message-handler.js'
import { setLogReportSink, routeLogReport } from '../../session/log-report-router.js'
import type { WorkflowModelAvailabilitySnapshot } from '../../session/session-model-guards.js'
import {
  WorkflowNextControl,
  WORKFLOW_NEXT_CONTROL_ACTIONS,
  type WorkflowNextControlDeps,
} from '../control.js'
import { setWorkflowNextServices, routeWorkflowNextReport, WORKFLOW_NEXT_LOG_DOMAIN } from '../event-ingestion.js'
import { WorkflowNextProjection, type WorkflowNextProjectionIo } from '../run-projection.js'
import { WorkflowNextQueries } from '../run-queries.js'
import {
  InMemoryRunLogStore,
  LEGACY_WF2_RUN_ID,
  RUN_ID_A,
  RUN_ID_B,
  runCreated,
  runInterrupted,
  runSettled,
  standardLog,
  stepStarted,
} from './helpers/in-memory-run-store.js'

const SESSION = 'sess-1'

/** 回执 IO 端口桩：默认档 mock 型测试不触达真实 fs（真 fs 实装覆盖在 workflow-next.real.test.ts）。 */
const stubReplyIo: WorkflowNextActionReplyIo = {
  ensureRepliesDir: () => {},
  readReplyText: () => {
    throw Object.assign(new Error('ENOENT: stub reply io'), { code: 'ENOENT' })
  },
  unlinkReply: () => {
    throw Object.assign(new Error('ENOENT: stub reply io'), { code: 'ENOENT' })
  },
}

/** 控制面构造 helper：回执 IO 端口注入桩（本文件不触达真实 fs）。 */
function makeControl(deps: Omit<WorkflowNextControlDeps, 'replyIo'>): WorkflowNextControl {
  return new WorkflowNextControl({ ...deps, replyIo: stubReplyIo })
}

afterEach(() => {
  setWorkflowNextServices(null)
  setLogReportSink(null)
  vi.restoreAllMocks()
})

// ======================================================================
// ← src/services/workflow-next/__tests__/control.test.ts（词表段）
// ======================================================================

describe('词表', () => {
  it('next 控制动词闭集 = stop / discard / resume / setModel', () => {
    expect(WORKFLOW_NEXT_CONTROL_ACTIONS).toEqual(['stop', 'discard', 'resume', 'setModel'])
  })
})


// ======================================================================
// ← src/services/workflow-next/__tests__/event-ingestion.test.ts
// ======================================================================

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
    control: makeControl({ getClient: () => ({ getCommands: async () => [{ name: 'workflows' }], prompt: () => Promise.resolve('ok') }) }),
    publish: (_sessionId: string, message: ServerMessage) => harness.published.push(message),
  })
  return harness
}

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

// ======================================================================
// ← src/services/workflow-next/__tests__/run-projection.test.ts
// ======================================================================

/** 单 run 读取辅助（走 listViews 拉取通道，顺带触发磁盘 size 水位收敛）。 */
function viewOf(projection: WorkflowNextProjection, sessionId: string, runId: string): WorkflowRunView | undefined {
  return projection.listViews(sessionId).find((v) => v.runId === runId)
}

describe('WorkflowNextProjection：live ≡ 冷读重放（同一 fold 双路径等价）', () => {
  it('逐帧增量应用的 listViews ≡ 新实例首次冷读的 listViews（同事件流逐字段相等）', () => {
    const events = standardLog(RUN_ID_A, SESSION)
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, events)

    const live = new WorkflowNextProjection({ io: store })
    for (const event of events) expect(live.applyEvent(SESSION, RUN_ID_A, event)).toBe(true)
    const cold = new WorkflowNextProjection({ io: store })

    expect(live.listViews(SESSION)).toEqual(cold.listViews(SESSION))
    expect(live.listViews(SESSION)).toHaveLength(1)
    const view = viewOf(live, SESSION, RUN_ID_A) as WorkflowRunView
    expect(view.status).toBe('completed')
    expect(view.terminal).toBe(true)
    expect(view.usageTotal).toEqual({ input: 10, output: 5 })
    expect(view.workflowName).toBe(RUN_ID_A)
    expect('scriptSource' in view.spec).toBe(false)
    expect(view.artifactsDir).toBe(workflowRunSpillDir(SESSION))
    expect(view.runLogPath).toBe(workflowRunLogPath(SESSION, RUN_ID_A))
  })

  it('事件帧入口对无内存态的 run 冷读补齐（首帧即经磁盘事件流）', () => {
    const events = standardLog(RUN_ID_A, SESSION)
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, events)
    const projection = new WorkflowNextProjection({ io: store })

    expect(projection.applyEvent(SESSION, RUN_ID_A, events[0]!)).toBe(true)
    expect(store.readCalls).toBe(1)
    expect(viewOf(projection, SESSION, RUN_ID_A)?.seq).toBe(4)
  })
})

describe('WorkflowNextProjection：丢帧按 seq 缺口补读（构造性实现）', () => {
  it('seq 跳号（已知+2）触发该 run 冷读重放；冷读未覆盖帧 seq 返回 false 并保留重放态', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 2))
    const projection = new WorkflowNextProjection({ io: store })
    vi.spyOn(logger, 'warn').mockImplementation(() => {})

    expect(projection.applyEvent(SESSION, RUN_ID_A, stepStarted(2, 0, 1010))).toBe(true)
    expect(projection.listViews(SESSION)[0]?.seq).toBe(2)

    const readsBefore = store.readCalls
    // 磁盘仍 seq 1-2，冷读后磁盘水位 2 < 帧 seq 4 → 未覆盖返回 false
    expect(projection.applyEvent(SESSION, RUN_ID_A, runSettled(4, 1030))).toBe(false)
    expect(store.readCalls).toBe(readsBefore + 1)
    expect(projection.listViews(SESSION)[0]?.seq).toBe(2)

    // 磁盘追平（seq=4 落盘可见）后，同 seq 帧再次到达 → 冷读收敛并返回 true
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    expect(projection.applyEvent(SESSION, RUN_ID_A, runSettled(4, 1030))).toBe(true)
    const view = viewOf(projection, SESSION, RUN_ID_A)
    expect(view?.seq).toBe(4)
    expect(view?.status).toBe('completed')
    expect(view?.steps[0]?.status).toBe('done')
  })

  it('迟到/重复帧（seq ≤ 已知）幂等覆盖返回 true，不重复应用不触发补读', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 1))
    const projection = new WorkflowNextProjection({ io: store })
    const events = standardLog(RUN_ID_A, SESSION)
    projection.applyEvent(SESSION, RUN_ID_A, events[0]!)
    projection.applyEvent(SESSION, RUN_ID_A, events[1]!)

    const readsBefore = store.readCalls
    expect(projection.applyEvent(SESSION, RUN_ID_A, events[1]!)).toBe(true)
    expect(store.readCalls).toBe(readsBefore)
    expect(projection.listViews(SESSION)[0]?.steps).toHaveLength(1)
  })

  it('冷读后仍缺帧 warn 留痕（logger.warn，不再裸 console）', () => {
    const store = new InMemoryRunLogStore()
    const projection = new WorkflowNextProjection({ io: store })
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 2))
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    projection.applyEvent(SESSION, RUN_ID_A, runSettled(4, 1030))
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('ahead of replayed log'))).toBe(true)
  })
})

describe('WorkflowNextProjection：P1-1 拉为主磁盘 size 水位收敛', () => {
  it('已缓存 seq=1 running run，磁盘追加 run.settled seq=2 但未收到推送 → 再次 listViews 返回 completed / seq=2', () => {
    const store = new InMemoryRunLogStore()
    const seq1 = runCreated(1, RUN_ID_A, SESSION)
    store.seed(SESSION, RUN_ID_A, [seq1])
    const projection = new WorkflowNextProjection({ io: store })

    expect(projection.applyEvent(SESSION, RUN_ID_A, seq1)).toBe(true)
    const first = projection.listViews(SESSION)
    expect(first).toHaveLength(1)
    expect(first[0]?.seq).toBe(1)
    expect(first[0]?.status).toBe('running')

    // 磁盘前进（推送完全丢失）：追加 seq=2 run.settled，未调 applyEvent
    store.seed(SESSION, RUN_ID_A, [seq1, runSettled(2, 1050)])
    const second = projection.listViews(SESSION)
    expect(second).toHaveLength(1)
    expect(second[0]?.seq).toBe(2)
    expect(second[0]?.status).toBe('completed')
    expect(second[0]?.terminal).toBe(true)

    // 磁盘未再变化：稳态重复拉取不重复冷读（幂等收敛后命中缓存）
    const readsAfterSync = store.readCalls
    expect(projection.listViews(SESSION)[0]?.seq).toBe(2)
    expect(store.readCalls).toBe(readsAfterSync)
  })

  it('正常增量 applyEvent 后未同步 logSize：下一次 listViews 多冷读一次对齐磁盘字节水位（幂等）', () => {
    const store = new InMemoryRunLogStore()
    const seq1 = runCreated(1, RUN_ID_A, SESSION)
    const seq2 = stepStarted(2, 0, 1010)
    store.seed(SESSION, RUN_ID_A, [seq1])
    const projection = new WorkflowNextProjection({ io: store })
    projection.applyEvent(SESSION, RUN_ID_A, seq1)
    projection.listViews(SESSION)

    store.seed(SESSION, RUN_ID_A, [seq1, seq2])
    expect(projection.applyEvent(SESSION, RUN_ID_A, seq2)).toBe(true)
    expect(store.readCalls).toBe(1)
    // listViews 检测 size 不一致冷读一次收敛到磁盘事实 seq=2
    expect(projection.listViews(SESSION)[0]?.seq).toBe(2)
    expect(store.readCalls).toBe(2)
    projection.listViews(SESSION)
    expect(store.readCalls).toBe(2)
  })

  it('首次 listViews 后磁盘新出现的 run（推送完全丢失）在下一次 listViews 冷读补入；单 run 损坏跳过不拖垮整表', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const projection = new WorkflowNextProjection({ io: store })
    expect(projection.listViews(SESSION).map((r) => r.runId)).toEqual([RUN_ID_A])

    // 推送丢失模拟：直接往磁盘替身写新 run，不发任何 applyEvent
    store.seed(SESSION, RUN_ID_B, [...standardLog(RUN_ID_B, SESSION).slice(0, 1)]) // running run B
    expect(projection.listViews(SESSION).map((r) => r.runId)).toEqual([RUN_ID_A, RUN_ID_B])

    // 损坏 run：readEvents 抛非 missing 错误 → warn 跳过，健康 run 仍在
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const corruptId = 'wf-3d5efb23-be53-4a71-8a8d-8c4b6f7e9c13'
    const baseList = store.listRunIds.bind(store)
    const failingIo = {
      listRunIds: (sessionId: string) => [...baseList(sessionId), corruptId],
      statSize: (sessionId: string, runId: string) => store.statSize(sessionId, runId) ?? 1,
      readEvents: (sessionId: string, runId: string) => {
        if (runId === corruptId) throw new Error('EIO disk read error')
        return store.readEvents(sessionId, runId)
      },
    }
    const proj2 = new WorkflowNextProjection({ io: failingIo })
    proj2.listViews(SESSION) // 首次即遇损坏 run 也不抛
    expect(proj2.listViews(SESSION).map((r) => r.runId)).toEqual([RUN_ID_A, RUN_ID_B])
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('cold read failed'))).toBe(true)
  })

  it('非活跃会话：listViews 的 ops 四项 allowed 全 false（其余字段保留），转活跃恢复', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, [...standardLog(RUN_ID_A, SESSION).slice(0, 2), runInterrupted(3, 1015)])
    let active = false
    const projection = new WorkflowNextProjection({
      io: store,
      ownerLiveness: () => 'dead',
      isSessionActive: () => active,
    })
    const offList = projection.listViews(SESSION)[0]!
    expect(offList.ops.stop.allowed).toBe(false)
    expect(offList.ops.discard.allowed).toBe(false)
    expect(offList.ops.resume.allowed).toBe(false)
    expect(offList.ops.setModel.allowed).toBe(false)
    expect(offList.status).toBe('interrupted')
    expect(offList.runId).toBe(RUN_ID_A)

    active = true
    const onList = projection.listViews(SESSION)[0]!
    expect(onList.ops.resume.allowed).toBe(true)
    expect(onList.ops.setModel.allowed).toBe(true)
  })

})


describe('WorkflowNextProjection：runId 白名单（裁决④ wf2- 旧格式拒入）', () => {
  it('applyEvent 对 wf2- 旧格式 id 拒入（返回 false、零状态、零读盘）', () => {
    const store = new InMemoryRunLogStore()
    const projection = new WorkflowNextProjection({ io: store })
    const events = standardLog(LEGACY_WF2_RUN_ID, SESSION)
    expect(projection.applyEvent(SESSION, LEGACY_WF2_RUN_ID, events[0]!)).toBe(false)
    expect(store.readCalls).toBe(0)
    expect(projection.listViews(SESSION)).toEqual([])
  })

  it('listViews 过滤 runs 目录：wf2- 条目不入投影，合法 run 正常读取', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const rawList = store.listRunIds.bind(store)
    const mixedIo = {
      listRunIds: (sessionId: string) => [LEGACY_WF2_RUN_ID, ...rawList(sessionId)],
      statSize: (sessionId: string, runId: string) => store.statSize(sessionId, runId),
      readEvents: (sessionId: string, runId: string) => store.readEvents(sessionId, runId),
    }
    const projection = new WorkflowNextProjection({ io: mixedIo })
    const runs = projection.listViews(SESSION)
    expect(runs).toHaveLength(1)
    expect(runs[0]?.runId).toBe(RUN_ID_A)
  })
})

describe('WorkflowNextProjection：P2-4 ownerIsSelf 归属判定', () => {
  it('running + ownerLiveness=alive：仅 getSessionPid 与 run.owner.pid 一致才放行 stop/discard/setModel，否则全拒 owner_alive', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 2)) // owner.pid = 4242

    // 未注入 getSessionPid：fail-closed 非本进程
    const noPid = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'alive' })
    const v0 = noPid.listViews(SESSION)[0]!
    expect(v0.ops.stop.allowed).toBe(false)
    expect(v0.ops.stop).toMatchObject({ code: 'run_already_running', reason: 'owner_alive' })
    expect(v0.ops.discard.allowed).toBe(false)
    expect(v0.ops.setModel.allowed).toBe(false)

    // pid 不匹配（跨进程活 owner）：不放行
    const foreignProj = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'alive', getSessionPid: () => 9999 })
    const vForeign = foreignProj.listViews(SESSION)[0]!
    expect(vForeign.ops.stop.allowed).toBe(false)
    expect(vForeign.ops.discard.allowed).toBe(false)
    expect(vForeign.ops.setModel.allowed).toBe(false)
    expect(vForeign.ops.resume.allowed).toBe(false)

    // pid 匹配：本目标会话 pi 进程持有 → 放行 stop/discard/setModel，resume 仍拒
    const selfProj = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'alive', getSessionPid: () => 4242 })
    const vSelf = selfProj.listViews(SESSION)[0]!
    expect(vSelf.ops.stop.allowed).toBe(true)
    expect(vSelf.ops.discard.allowed).toBe(true)
    expect(vSelf.ops.setModel.allowed).toBe(true)
    expect(vSelf.ops.resume.allowed).toBe(false)

    // getSessionPid 抛错 → fail-closed false
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const errProj = new WorkflowNextProjection({
      io: store,
      ownerLiveness: () => 'alive',
      getSessionPid: () => { throw new Error('process lookup failed') },
    })
    expect(errProj.listViews(SESSION)[0]!.ops.stop.allowed).toBe(false)
  })

  it('ownerLiveness=dead 时不需 ownerIsSelf（按接管规则放行）；非活跃会话仍全拒', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, [...standardLog(RUN_ID_A, SESSION).slice(0, 2), runInterrupted(3, 1015)])
    const dead = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'dead', getSessionPid: () => undefined })
    expect(dead.listViews(SESSION)[0]!.ops.resume.allowed).toBe(true)
    const off = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'dead', isSessionActive: () => false })
    expect(off.listViews(SESSION)[0]!.ops.resume.allowed).toBe(false)
  })
})

describe('WorkflowNextProjection：视图派生与 P1-10 resumable 三事实', () => {
  it('interrupted run：owner 已清（ownerAlive=false），resumable=true、ops.resume 放行', () => {
    const store = new InMemoryRunLogStore()
    const events = [...standardLog(RUN_ID_A, SESSION).slice(0, 2), runInterrupted(3, 1015)]
    store.seed(SESSION, RUN_ID_A, events)

    const projection = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'dead' })
    const view = viewOf(projection, SESSION, RUN_ID_A)
    expect(view?.status).toBe('interrupted')
    expect(view?.ownerAlive).toBe(false)
    expect(view?.resumable).toEqual({ resumable: true })
    expect(view?.ops.resume.allowed).toBe(true)
    expect(view?.ops.setModel.allowed).toBe(true)
  })

  it('running run：ownerAlive 探针三态透传（dead 可接管 / unknown fail-closed / alive 本进程可 stop）', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 2))

    const dead = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'dead' })
    const deadView = viewOf(dead, SESSION, RUN_ID_A)
    expect(deadView?.ownerAlive).toBe(false)
    expect(deadView?.resumable).toEqual({ resumable: true })

    const unknown = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'unknown' })
    const unknownView = viewOf(unknown, SESSION, RUN_ID_A)
    expect(unknownView?.ownerAlive).toBe('unknown')
    expect(unknownView?.ops.resume.allowed).toBe(false)
    expect(unknownView?.ops.resume.reason).toBe('owner_unknown')

    const alive = new WorkflowNextProjection({ io: store, ownerLiveness: () => 'alive', getSessionPid: () => 4242 })
    const aliveView = viewOf(alive, SESSION, RUN_ID_A)
    expect(aliveView?.ownerAlive).toBe(true)
    expect(aliveView?.ops.stop.allowed).toBe(true)
    expect(aliveView?.ops.discard.allowed).toBe(true)
    expect(aliveView?.ops.setModel.allowed).toBe(true)
    expect(aliveView?.ops.resume.allowed).toBe(false)
  })


  it('frontierReleased：无 subagentId 短 name 走精确 slug 兜底；活跃拦截 / 已停放行 / 异常 fail-closed', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, [runCreated(1, RUN_ID_A, SESSION), stepStarted(2, 0, 1010), runInterrupted(3, 1015)])
    const seenSlugs: string[][] = []
    const seenIds: string[][] = []

    const activeProj = new WorkflowNextProjection({
      io: store,
      hasRunningSubagentIds: (_sid, ids) => { seenIds.push([...ids]); return false },
      hasRunningWorkflowSlugs: (_sid, _runId, slugs) => { seenSlugs.push([...slugs]); return true },
    })
    const v1 = viewOf(activeProj, SESSION, RUN_ID_A)!
    expect(seenSlugs).toEqual([['step-0']])
    expect(seenIds).toEqual([])
    expect(v1.resumable).toEqual({ resumable: false, code: 'run_already_running', reason: 'frontier_active' })
    expect(v1.ops.resume.allowed).toBe(false)

    // 正常可续跑的 interrupted run：子代理已停不误禁
    const stoppedProj = new WorkflowNextProjection({ io: store, hasRunningWorkflowSlugs: () => false })
    expect(viewOf(stoppedProj, SESSION, RUN_ID_A)!.resumable).toEqual({ resumable: true })

    // 查询抛错 → fail-closed 按未释放
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const errProj = new WorkflowNextProjection({
      io: store,
      hasRunningWorkflowSlugs: () => { throw new Error('records store unavailable') },
    })
    expect(viewOf(errProj, SESSION, RUN_ID_A)!.resumable).toEqual({ resumable: false, code: 'run_already_running', reason: 'frontier_active' })
  })

  it('frontierReleased：绑定 subagentId 的 frontier step 走 hasRunningSubagentIds（slug >35 字也正确判在跑），不走 slug 兜底', () => {
    const store = new InMemoryRunLogStore()
    const longName = 'x'.repeat(48) // slug 截断 35 字后无法与 name 精确相等
    store.seed(SESSION, RUN_ID_A, [runCreated(1, RUN_ID_A, SESSION), stepStarted(2, 0, 1010), runInterrupted(3, 1015)])

    const projection = new WorkflowNextProjection({
      io: store,
      hasRunningSubagentIds: (_sid, ids) => ids.includes('sub-bound-9'),
      hasRunningWorkflowSlugs: () => { throw new Error('slug fallback must not run when all agent frontier steps have subagentId') },
    })
    projection.listViews(SESSION)
    const sessions = (projection as unknown as { sessions: Map<string, Map<string, { run: WorkflowRun }>> }).sessions
    const step = sessions.get(SESSION)!.get(RUN_ID_A)!.run.steps[0]!
    step.name = longName
    step.subagentId = 'sub-bound-9'

    const v = viewOf(projection, SESSION, RUN_ID_A)!
    expect(v.steps[0]?.subagentId).toBe('sub-bound-9')
    expect(v.resumable).toEqual({ resumable: false, code: 'run_already_running', reason: 'frontier_active' })

    // 绑定 subagentId 不在跑 → 放行（即便别的同名 slug 成员在跑也不走 slug 兜底误锁）
    const releasedProj = new WorkflowNextProjection({
      io: store,
      hasRunningSubagentIds: () => false,
      hasRunningWorkflowSlugs: () => true,
    })
    releasedProj.listViews(SESSION)
    const s2 = (releasedProj as unknown as { sessions: Map<string, Map<string, { run: WorkflowRun }>> }).sessions.get(SESSION)!.get(RUN_ID_A)!.run.steps[0]!
    s2.subagentId = 'sub-bound-9'
    expect(viewOf(releasedProj, SESSION, RUN_ID_A)!.resumable).toEqual({ resumable: true })
  })

  it('modelAvailable：frontier 模型目录/凭据不可用或查询异常 → model_unavailable；候选优先 run.modelOverride', () => {
    const store = new InMemoryRunLogStore()
    const overrideModel: ModelSelection = { provider: 'p2', modelId: 'm2' }
    const overrideEv: WorkflowRunEvent = { type: 'model.overridden', seq: 3, ts: 1012, model: overrideModel }
    store.seed(SESSION, RUN_ID_A, [runCreated(1, RUN_ID_A, SESSION), stepStarted(2, 0, 1010, { provider: 'p1', modelId: 'm1' }), overrideEv, runInterrupted(4, 1015)])

    const seen: ModelSelection[] = []
    const okProj = new WorkflowNextProjection({
      io: store,
      isModelAvailable: (m) => { seen.push(m); return true },
    })
    expect(viewOf(okProj, SESSION, RUN_ID_A)!.resumable).toEqual({ resumable: true })
    expect(seen).toEqual([overrideModel]) // run.modelOverride 优先于 step.model

    const noModelProj = new WorkflowNextProjection({ io: store, isModelAvailable: () => false })
    const v = viewOf(noModelProj, SESSION, RUN_ID_A)!
    expect(v.resumable).toEqual({ resumable: false, code: 'model_unavailable' })
    expect(v.ops.resume.allowed).toBe(false)

    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const errProj = new WorkflowNextProjection({ io: store, isModelAvailable: () => { throw new Error('registry io failed') } })
    expect(viewOf(errProj, SESSION, RUN_ID_A)!.resumable).toEqual({ resumable: false, code: 'model_unavailable' })
  })

  it('增量应用抛不变量错：返回 false、内存态作废、logger.warn 留痕；下次 listViews 从磁盘冷读恢复', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const projection = new WorkflowNextProjection({ io: store })
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})

    expect(projection.applyEvent(SESSION, RUN_ID_A, runCreated(1, RUN_ID_A, SESSION))).toBe(true) // 冷读 seq=4
    expect(projection.applyEvent(SESSION, RUN_ID_A, runCreated(5, RUN_ID_A, SESSION))).toBe(false) // 终态后 run.created 表外
    expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('apply failed'))).toBe(true)

    // 下次 listViews 从磁盘冷读恢复
    expect(projection.listViews(SESSION)[0]?.seq).toBe(4)
  })
})

describe('WorkflowNextProjection：分区生命周期', () => {
  it('多 run / 多会话分区互不串扰；dropSession 清分区后重拉走冷读', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    store.seed('sess-2', RUN_ID_B, standardLog(RUN_ID_B, 'sess-2'))
    const projection = new WorkflowNextProjection({ io: store })
    expect(projection.listViews(SESSION).map((r) => r.runId)).toEqual([RUN_ID_A])
    expect(projection.listViews('sess-2').map((r) => r.runId)).toEqual([RUN_ID_B])
    expect(store.readCalls).toBe(2)

    projection.dropSession(SESSION)
    projection.listViews(SESSION)
    expect(store.readCalls).toBe(3)
    expect(projection.listViews('sess-2').map((r) => r.runId)).toEqual([RUN_ID_B])
  })
})

describe('WorkflowNextProjection：幽灵 run 清理与空分区 peek', () => {
  it('已缓存 run 的 .jsonl 被删后下一次 listViews 移除（不留在返回列表）', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    store.seed(SESSION, RUN_ID_B, standardLog(RUN_ID_B, SESSION))
    const projection = new WorkflowNextProjection({ io: store })
    expect(projection.listViews(SESSION).map((r) => r.runId)).toEqual([RUN_ID_A, RUN_ID_B])

    store.deleteRun(SESSION, RUN_ID_B) // 直接删磁盘文件，无推送帧
    expect(projection.listViews(SESSION).map((r) => r.runId)).toEqual([RUN_ID_A])
  })

  it('模拟 listRunIds 抛错（枚举失败）：不清除任何内存项，保留旧视图防误删', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    store.seed(SESSION, RUN_ID_B, standardLog(RUN_ID_B, SESSION))
    let failList = false
    const io: WorkflowNextProjectionIo = {
      listRunIds: (sid) => {
        if (failList) throw new Error('EACCES runs dir')
        return store.listRunIds(sid)
      },
      statSize: (sid, rid) => store.statSize(sid, rid),
      readEvents: (sid, rid) => store.readEvents(sid, rid),
    }
    const projection = new WorkflowNextProjection({ io })
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    expect(projection.listViews(SESSION)).toHaveLength(2)

    failList = true
    store.deleteRun(SESSION, RUN_ID_B) // 即便此刻有文件消失，枚举失败也不误删内存项
    const views = projection.listViews(SESSION)
    expect(views.map((r) => r.runId)).toEqual([RUN_ID_A, RUN_ID_B])
    expect(views.every((v) => v.status === 'completed')).toBe(true)
  })

  it('无内存分区 + 磁盘零 run（或枚举失败）→ 返回 [] 且不创建内存分区；磁盘有 run 才建分区', () => {
    const store = new InMemoryRunLogStore()
    const projection = new WorkflowNextProjection({ io: store })
    expect(projection.listViews(SESSION)).toEqual([])
    const sessions = (projection as unknown as { sessions: Map<string, Map<string, unknown>> }).sessions
    expect(sessions.has(SESSION)).toBe(false)

    const failing = new WorkflowNextProjection({
      io: { listRunIds: () => { throw new Error('EIO') }, readEvents: (sid, rid) => store.readEvents(sid, rid) },
    })
    vi.spyOn(logger, 'warn').mockImplementation(() => {})
    expect(failing.listViews(SESSION)).toEqual([])
    expect((failing as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0)

    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    expect(projection.listViews(SESSION)).toHaveLength(1)
    expect(sessions.has(SESSION)).toBe(true)
  })
})

describe('WorkflowNextProjection：consumedBytes 字节前缀水位与 listViews IO 收敛', () => {
  it('水位 = 已消费换行字节前缀：EOF 半行等长补全为完整行（总 size 不变）后必触发冷读，绝不漏刷', () => {
    const seq1 = runCreated(1, RUN_ID_A, SESSION)
    const seq2 = runSettled(2, 1050)
    const line1 = `${JSON.stringify(seq1)}\n`
    const line2 = `${JSON.stringify(seq2)}\n`
    const byteLen = (s: string) => Buffer.byteLength(s, 'utf8')
    // 初始 = 完整 line1 + 与 line2 完全等长的无换行残余尾（空格填充，不含 \n）
    let fileContent = line1 + ' '.repeat(byteLen(line2))
    let reads = 0
    const io: WorkflowNextProjectionIo = {
      listRunIds: () => [RUN_ID_A],
      statSize: () => byteLen(fileContent),
      readEvents: () => {
        reads += 1
        const lastNl = fileContent.lastIndexOf('\n')
        const prefix = lastNl >= 0 ? fileContent.slice(0, lastNl + 1) : ''
        const events = prefix.split('\n').filter(Boolean).map((l) => JSON.parse(l) as WorkflowRunEvent)
        return { events, consumedBytes: byteLen(prefix) }
      },
    }
    const projection = new WorkflowNextProjection({ io })
    expect(projection.listViews(SESSION)[0]?.seq).toBe(1)
    const sizeWithTail = byteLen(fileContent)

    // 残余尾被补全/重写为完整 line2：总 size 与之前一字不差（等长重写场景）
    fileContent = line1 + line2
    expect(byteLen(fileContent)).toBe(sizeWithTail)
    const readsBeforeComplete = reads
    const views = projection.listViews(SESSION)
    expect(views[0]?.seq).toBe(2)
    expect(views[0]?.status).toBe('completed')
    expect(reads).toBe(readsBeforeComplete + 1)

    // 收敛后磁盘 size == 新 consumedBytes → 稳态不再重复冷读
    projection.listViews(SESSION)
    expect(reads).toBe(readsBeforeComplete + 1)
  })

  it('statSize 返回 undefined（或缺省未实现）：水位无效保守冷读，状态仍正确', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    let reads = 0
    const io: WorkflowNextProjectionIo = {
      listRunIds: (sid) => store.listRunIds(sid),
      statSize: () => undefined,
      readEvents: (sid, rid) => { reads += 1; return store.readEvents(sid, rid) },
    }
    const projection = new WorkflowNextProjection({ io })
    expect(projection.listViews(SESSION)[0]?.seq).toBe(4)
    expect(projection.listViews(SESSION)[0]?.seq).toBe(4)
    expect(reads).toBe(2)
  })


  it('同 owner 多 run：ownerLiveness 同一轮 listViews 只探测一次，下一轮重新探测（死亡感知，无跨轮时间窗缓存）', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION).slice(0, 2))
    store.seed(SESSION, RUN_ID_B, standardLog(RUN_ID_B, SESSION).slice(0, 2)) // owner.pid 同为 4242
    let probes = 0
    const projection = new WorkflowNextProjection({
      io: store,
      ownerLiveness: () => { probes += 1; return 'alive' },
    })
    expect(projection.listViews(SESSION)).toHaveLength(2)
    expect(probes).toBe(1)
    projection.listViews(SESSION)
    expect(probes).toBe(2)
  })

  it('loadModelAvailabilitySnapshot 每轮 listViews 只加载一次并传给各 run 的 isModelAvailable', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, [runCreated(1, RUN_ID_A, SESSION), stepStarted(2, 0, 1010), runInterrupted(3, 1015)])
    store.seed(SESSION, RUN_ID_B, [runCreated(1, RUN_ID_B, SESSION), stepStarted(2, 0, 1010), runInterrupted(3, 1015)])
    const snapshot: WorkflowModelAvailabilitySnapshot = { providers: [], scopedModels: [], credentialIds: new Set() }
    let loads = 0
    const seenSnapshots: Array<WorkflowModelAvailabilitySnapshot | undefined> = []
    const projection = new WorkflowNextProjection({
      io: store,
      loadModelAvailabilitySnapshot: () => { loads += 1; return snapshot },
      isModelAvailable: (_m, s) => { seenSnapshots.push(s); return true },
    })
    expect(projection.listViews(SESSION)).toHaveLength(2)
    expect(loads).toBe(1)
    expect(seenSnapshots).toEqual([snapshot, snapshot])
  })
})


// ======================================================================
// ← src/services/workflow-next/__tests__/run-queries.test.ts
// ======================================================================

function makeQueries(store: InMemoryRunLogStore): WorkflowNextQueries {
  const projection = new WorkflowNextProjection({ io: store })
  return new WorkflowNextQueries({ projection })
}

describe('session.workflowNextList：投影透传', () => {
  it('冷会话首拉自动冷读；多 run 按 createdAt 稳定序；恒带 sessionId', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_B, [...standardLog(RUN_ID_B, SESSION).slice(0, 2)])
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const reply = makeQueries(store).list(SESSION)
    expect(reply.sessionId).toBe(SESSION)
    expect(reply.runs.map((r) => r.runId)).toEqual([RUN_ID_A, RUN_ID_B]) // 同 ts → runId 稳定 tie-break
    expect(reply.runs[0]?.status).toBe('completed')
    expect(reply.runs[1]?.status).toBe('running')
  })

  it('恒成功单臂：单 run 损坏由投影跳过/保留旧态，list 本身不抛', () => {
    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, standardLog(RUN_ID_A, SESSION))
    const projection = new WorkflowNextProjection({
      io: {
        listRunIds: () => [RUN_ID_A, RUN_ID_B],
        readEvents: (sid, runId) => {
          if (runId === RUN_ID_B) throw new Error('corrupt run log')
          return store.readEvents(sid, runId)
        },
      },
    })
    const queries = new WorkflowNextQueries({ projection })
    const reply = queries.list(SESSION)
    expect(reply.runs.map((r) => r.runId)).toEqual([RUN_ID_A])
  })
})

describe('session.workflowNextList handler：sessionId 前置校验', () => {
  afterEach(() => {
    setWorkflowNextServices(null)
    vi.restoreAllMocks()
  })

  it('非法 sessionId（路径穿越/含分隔符冒号空格/空串/非字符串）→ invalid_params error envelope，不调 queries.list、不建投影分区', async () => {
    const store = new InMemoryRunLogStore()
    store.seed('../escape', RUN_ID_A, standardLog(RUN_ID_A, '../escape')) // 即便磁盘路径存在也不读
    const projection = new WorkflowNextProjection({ io: store })
    const queries = new WorkflowNextQueries({ projection })
    const listSpy = vi.spyOn(queries, 'list')

    const sendError = vi.fn()
    const reply = vi.fn()
    const ctx = {
      sendError,
      reply,
      workflowNext: { action: vi.fn(), list: queries.list.bind(queries) },
    } as unknown as SessionHandlerContext
    const handler = new SessionMessageHandler(ctx)
    const invalidIds: unknown[] = ['../escape', 'a/b', 'btw:abc', 'bad id', '', 'trail.', 42, null]
    for (const [i, badId] of invalidIds.entries()) {
      await handler.handleSessionMessage(
        { type: 'session.workflowNextList', id: `req-${i}`, payload: { sessionId: badId } } as unknown as ClientMessage,
        {} as WsType,
      )
    }

    expect(sendError).toHaveBeenCalledTimes(invalidIds.length)
    for (const call of sendError.mock.calls) {
      expect(call[1]).toBe('invalid_params')
    }
    expect(reply).not.toHaveBeenCalled()
    expect(listSpy).not.toHaveBeenCalled()
    expect((projection as unknown as { sessions: Map<string, unknown> }).sessions.size).toBe(0)
  })

  it('合法 sessionId 正常透传 queries.list 并回 session.workflowNextList', async () => {
    const sid = 'sess-valid-list'
    const store = new InMemoryRunLogStore()
    store.seed(sid, RUN_ID_A, standardLog(RUN_ID_A, sid))
    const projection = new WorkflowNextProjection({ io: store })
    const queries = new WorkflowNextQueries({ projection })
    const reply = vi.fn()
    const sendError = vi.fn()
    const handler = new SessionMessageHandler({
      sendError,
      reply,
      workflowNext: { action: vi.fn(), list: queries.list.bind(queries) },
    } as unknown as SessionHandlerContext)

    await handler.handleSessionMessage(
      { type: 'session.workflowNextList', id: 'req-ok', payload: { sessionId: sid } } as unknown as ClientMessage,
      {} as WsType,
    )
    expect(sendError).not.toHaveBeenCalled()
    expect(reply).toHaveBeenCalledTimes(1)
    expect(reply.mock.calls[0]?.[2]).toBe('session.workflowNextList')
  })
})

describe('共享协议面对齐（protocol / core api / core mock 三方一致）', () => {
  it('CLIENT_MESSAGE_TYPES 只登记 workflowNextList（已删的 workflowNextEvents 不在内）', () => {
    expect(CLIENT_MESSAGE_TYPES).toContain('session.workflowNextList')
    expect(CLIENT_MESSAGE_TYPES).not.toContain('session.workflowNextEvents')
  })

  it('core api 域与 mock 暴露 workflowNextList / workflowAction，不再暴露 workflowNextEvents', () => {
    expect(typeof sessionApi.workflowNextList).toBe('function')
    expect(typeof mockSessionApi.workflowNextList).toBe('function')
    expect(typeof mockSessionApi.workflowAction).toBe('function')
    expect('workflowNextEvents' in sessionApi).toBe(false)
    expect('workflowNextEvents' in mockSessionApi).toBe(false)
  })

  it('mock 契约：空列表（mock 无投影基建，不伪造 fixture）', async () => {
    await expect(mockSessionApi.workflowNextList(SESSION)).resolves.toEqual({ sessionId: SESSION, runs: [] })
  })

  it('mock workflowAction 接受扩展动词（stop / discard / setModel + model）', async () => {
    await expect(mockSessionApi.workflowAction(SESSION, 'stop', RUN_ID_A)).resolves.toBeUndefined()
    await expect(mockSessionApi.workflowAction(SESSION, 'setModel', RUN_ID_A, { provider: 'p1', modelId: 'm1' })).resolves.toBeUndefined()
  })
})

// ======================================================================
// ← C1 Host Bridge 直发路径（bridge READY 直调，未 READY 回退旧链）
// ======================================================================

describe('workflow.control bridge 直发路径', () => {
  const RUN_OK = 'wf-11111111-1111-4111-8111-111111111111'

  function bridgedClient(): { getCommands: () => Promise<Array<{ name: string }>>; prompt: (text: string) => Promise<unknown> } {
    const prompt = vi.fn(() => Promise.resolve('handled'))
    return { getCommands: async () => [{ name: 'workflows' }], prompt: prompt as (text: string) => Promise<unknown> }
  }

  it('bridge READY → 直发 workflow.control 且不走 prompt / 回执文件', async () => {
    const callPiBridge = vi.fn(async () => ({ ok: true as const, value: { runs: [] } }))
    const client = bridgedClient()
    const control = makeControl({ getClient: () => client, callPiBridge })
    await expect(control.action(SESSION, 'stop', RUN_OK)).resolves.toEqual({ ok: true })
    expect(callPiBridge).toHaveBeenCalledWith(SESSION, 'workflow.control', { action: 'stop', runId: RUN_OK })
    expect(client.prompt).not.toHaveBeenCalled()
  })

  it('setModel 经 bridge 携带 provider/modelId 归一串', async () => {
    const callPiBridge = vi.fn(async () => ({ ok: true as const, value: null }))
    const control = makeControl({
      getClient: () => bridgedClient(),
      callPiBridge,
    })
    await expect(
      control.action(SESSION, 'setModel', RUN_OK, { provider: 'p1', modelId: 'm1', thinkingLevel: 'high' }),
    ).resolves.toEqual({ ok: true })
    expect(callPiBridge).toHaveBeenCalledWith(SESSION, 'workflow.control', {
      action: 'setModel',
      runId: RUN_OK,
      model: 'p1/m1',
      thinkingLevel: 'high',
    })
  })

  it('bridge 未 READY（{ok:false}）→ 回退旧 prompt+回执链（仅未发帧前）', async () => {
    const replyIo: WorkflowNextActionReplyIo = {
      ensureRepliesDir: vi.fn(),
      readReplyText: () => JSON.stringify({ ok: true }),
      unlinkReply: () => {},
    }
    const callPiBridge = vi.fn(async () => ({ ok: false as const }))
    const client = bridgedClient()
    const control = new WorkflowNextControl({ getClient: () => client, replyIo, callPiBridge, createRequestId: () => 'req-bridge-fallback-1234' })
    await expect(control.action(SESSION, 'stop', RUN_OK)).resolves.toEqual({ ok: true })
    expect(callPiBridge).toHaveBeenCalledTimes(1)
    expect(client.prompt).toHaveBeenCalledWith(`/workflows stop ${RUN_OK} --__req req-bridge-fallback-1234`)
  })

  it('bridge 已发帧后的明确失败原样上抛（不回退双发）', async () => {
    const callPiBridge = vi.fn(async () => {
      throw Object.assign(new Error('pi method not registered: workflow.control'), { code: 'method_unavailable' })
    })
    const client = bridgedClient()
    const control = makeControl({ getClient: () => client, callPiBridge })
    await expect(control.action(SESSION, 'stop', RUN_OK)).rejects.toMatchObject({ code: 'method_unavailable' })
    expect(client.prompt).not.toHaveBeenCalled()
  })
})

// workflow 事件契约闭包锁（runtime 消费面）。
//
// 为什么在 runtime 再锁一次：run-projection 同一文件同时从 `@taiji/shared/workflow-next`
// （契约转发桶）与 `@zhushanwen/subagent-core/workflow`（core barrel）取 workflow 类型——
// 两条路径必须解析到同一个判别联合；任一条路径的类型分叉（转发桶重写一份 / core barrel
// 另导一份）会让投影按一份形状读、按另一份写，运行时无信号。契约形状权威 =
// `@zhushanwen/extension-protocol/workflow-contract`，core 侧别名 + 转发桶均指向它。
//
// 断言必须被 const 锚点消费：type alias 结果为 never 时 tsc 不报错（engine-manifest.test.ts
// 与 core 侧 event-contract-closure.test.ts 同款形态）。

// ── 1. 两条消费路径互指派锁：core barrel ≡ 转发桶 ≡ 契约包 ──
type _CoreProtocolEvent = AssertMutuallyAssignable<CoreWorkflowRunEvent, ProtocolWorkflowEvent>;
type _SharedProtocolEvent = AssertMutuallyAssignable<SharedWorkflowEvent, ProtocolWorkflowEvent>;
type _CoreSharedEvent = AssertMutuallyAssignable<CoreWorkflowRunEvent, SharedWorkflowEvent>;
type _EnvelopePair = AssertMutuallyAssignable<CoreWorkflowEventEnvelope, ProtocolWorkflowEventEnvelope>;
type _SharedEnvelope = AssertMutuallyAssignable<SharedWorkflowEventEnvelope, ProtocolWorkflowEventEnvelope>;
type _EventTypePair = AssertMutuallyAssignable<SharedWorkflowEventType, ProtocolWorkflowEventType>;

const _contractLock: [
  _CoreProtocolEvent,
  _SharedProtocolEvent,
  _CoreSharedEvent,
  _EnvelopePair,
  _SharedEnvelope,
  _EventTypePair,
] = [true, true, true, true, true, true];

describe('workflow 事件契约闭包（runtime 两条消费路径）', () => {
  it('编译期互指派锁已消费（never 即编译失败）', () => {
    expect(_contractLock).toHaveLength(6);
  });
});
