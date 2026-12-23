/**
 * hasRunningSubagentIds / hasRunningWorkflowSlugs 与 workflow-next 投影 frontierReleased 联动单测
 * （纯内存，零 fs/定时器）：
 * - 精确 subagentId 判据 = isSubagentRunning（running 且无 stopReason），不看 slug/agent/stepIndex；
 * - slug 兜底只在投影筛过未截断短名时启用，绝不匹配 agent 类型名；
 * - 投影 frontierReleased 优先按 step.subagentId 判在跑。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Subagent } from '@taiji/shared'
import type { WorkflowRun } from '@zhushanwen/subagent-core/workflow'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import type { IProcessManager } from '../../ports/pi-engine.js'
import type { ISessionStore } from '../../ports/session.js'
import { SessionRecords, type RecordEntriesCache, type SessionRecordsDeps } from '../session-records.js'
import { setLogReportSink } from '../log-report-router.js'
import { WorkflowNextProjection } from '../../workflow-next/run-projection.js'
import {
  InMemoryRunLogStore,
  RUN_ID_A,
  runCreated,
  runInterrupted,
  stepSettled,
  stepStarted,
} from '../../workflow-next/__tests__/helpers/in-memory-run-store.js'

const SESSION = 'sess-member-1'

afterEach(() => {
  setLogReportSink(null)
  vi.restoreAllMocks()
})

function makeRecords(): { records: SessionRecords; put: (sub: Subagent) => void } {
  const deps: SessionRecordsDeps = {
    pm: { getClient: vi.fn(() => undefined) } as unknown as IProcessManager,
    sessionStore: { scanSessions: vi.fn(() => []) } as unknown as ISessionStore,
    hasSession: () => true,
    getMessageBus: () => ({ publish: vi.fn() } as unknown as IMessageBus),
  }
  const records = new SessionRecords(deps)
  const ensureCache = (records as unknown as { ensureRecordEntriesCache(sid: string): RecordEntriesCache }).ensureRecordEntriesCache.bind(records)
  const cache = ensureCache(SESSION)
  return {
    records,
    put: (sub) => { cache.subagents.set(sub.subagentId, sub) },
  }
}

function memberSubagent(overrides: Partial<Subagent>): Subagent {
  return {
    subagentId: 'sub-1',
    sessionFile: null,
    agent: 'general-purpose',
    slug: 'step-5',
    task: 'do step 5',
    status: 'running',
    origin: 'workflow',
    parentRunId: RUN_ID_A,
    stepIndex: 0,
    ...overrides,
  }
}

/** 构造 0..4 已落定、step 5 在跑后 interrupted 的 run 事件流（step 5 name = 'step-5'）。 */
function frontierAtStep5Events(): ReturnType<typeof runCreated>[] {
  const events: Array<ReturnType<typeof runCreated>> = [runCreated(1, RUN_ID_A, SESSION)]
  let seq = 2
  for (let i = 0; i <= 4; i++) {
    events.push(stepStarted(seq++, i, 1000 + seq))
    events.push(stepSettled(seq++, i, 1000 + seq))
  }
  events.push(stepStarted(seq++, 5, 1050))
  events.push(runInterrupted(seq, 1060))
  return events
}

function makeProjection(store: InMemoryRunLogStore, records: SessionRecords): WorkflowNextProjection {
  const projection = new WorkflowNextProjection({
    io: store,
    hasRunningSubagentIds: (sid, ids) => records.hasRunningSubagentIds(sid, ids),
    hasRunningWorkflowSlugs: (sid, runId, slugs) => records.hasRunningWorkflowSlugs(sid, runId, slugs),
  })
  return projection
}

function patchFrontierStepSubagentId(projection: WorkflowNextProjection, subagentId: string | undefined): void {
  const sessions = (projection as unknown as { sessions: Map<string, Map<string, { run: WorkflowRun }>> }).sessions
  const state = sessions.get(SESSION)?.get(RUN_ID_A)
  if (!state) throw new Error('run not cached')
  const step = state.run.steps[5]
  if (!step) throw new Error('frontier step missing')
  if (subagentId === undefined) delete step.subagentId
  else step.subagentId = subagentId
}

describe('SessionRecords.hasRunningSubagentIds / hasRunningWorkflowSlugs', () => {
  it('hasRunningSubagentIds：按 subagentId 精确判 isSubagentRunning，不看 slug / agent / stepIndex', () => {
    const { records, put } = makeRecords()
    expect(records.hasRunningSubagentIds(SESSION, ['sub-5'])).toBe(false)

    // 记录 slug 截断且与 step.name 不同、stepIndex=0 旧值，只要 subagentId 命中且在跑即 true
    put(memberSubagent({ subagentId: 'sub-5', slug: 'step-5-a-very-long-description-label-trunc', stepIndex: 0 }))
    expect(records.hasRunningSubagentIds(SESSION, ['other-id', 'sub-5'])).toBe(true)
    expect(records.hasRunningSubagentIds(SESSION, ['sub-1'])).toBe(false)

    // 已停（idle / 带 stopReason 的 running）不算在跑
    put(memberSubagent({ subagentId: 'sub-5', status: 'idle' }))
    expect(records.hasRunningSubagentIds(SESSION, ['sub-5'])).toBe(false)
    put(memberSubagent({ subagentId: 'sub-5', status: 'running', stopReason: 'interrupted' }))
    expect(records.hasRunningSubagentIds(SESSION, ['sub-5'])).toBe(false)

    // 无缓存分区的会话返回 false 不抛
    expect(records.hasRunningSubagentIds('sess-no-cache', ['sub-5'])).toBe(false)
  })

  it('hasRunningWorkflowSlugs：只匹配 parentRunId + 精确 slug，不匹配 agent 类型名；空列表恒 false', () => {
    const { records, put } = makeRecords()
    put(memberSubagent({ subagentId: 'sub-2', slug: 'reviewer-label', agent: 'reviewer', stepIndex: 2 }))

    expect(records.hasRunningWorkflowSlugs(SESSION, RUN_ID_A, [])).toBe(false)
    expect(records.hasRunningWorkflowSlugs(SESSION, RUN_ID_A, ['reviewer'])).toBe(false)
    expect(records.hasRunningWorkflowSlugs(SESSION, RUN_ID_A, ['reviewer-label'])).toBe(true)
    expect(records.hasRunningWorkflowSlugs(SESSION, 'wf-other', ['reviewer-label'])).toBe(false)
    expect(records.hasRunningWorkflowSlugs('sess-no-cache', RUN_ID_A, ['reviewer-label'])).toBe(false)
  })
})

describe('WorkflowNextProjection frontierReleased 按 subagentId 精确判定联动', () => {
  it('step.subagentId 在跑即拦截 resume（哪怕 slug 截断/与 step.name 不一致）；落定后放行', () => {
    const { records, put } = makeRecords()
    put(memberSubagent({ subagentId: 'sub-5', slug: 'truncated-other-slug-label', status: 'running' }))

    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, frontierAtStep5Events())
    const projection = makeProjection(store, records)
    projection.listViews(SESSION) // 首次冷读入缓存
    patchFrontierStepSubagentId(projection, 'sub-5')

    const blocked = projection.listViews(SESSION)[0]!
    expect(blocked.steps.find((s) => s.stepIndex === 5)?.status).toBe('interrupted')
    expect(blocked.resumable).toEqual({ resumable: false, code: 'run_already_running', reason: 'frontier_active' })
    expect(blocked.ops.resume.allowed).toBe(false)

    put(memberSubagent({ subagentId: 'sub-5', slug: 'truncated-other-slug-label', status: 'idle' }))
    expect(projection.listViews(SESSION)[0]!.resumable).toEqual({ resumable: true })
  })

  it('无绑定 subagentId 时短 slug 兜底精确比 slug（不匹配 agent 类型名）；长 slug >35 字不误锁同名类型成员', () => {
    const { records, put } = makeRecords()
    put(memberSubagent({ subagentId: 'sub-2', slug: 'reviewer-label', agent: 'reviewer', status: 'running' }))

    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, frontierAtStep5Events())
    const projection = makeProjection(store, records)
    projection.listViews(SESSION)
    patchFrontierStepSubagentId(projection, undefined)
    const sessions = (projection as unknown as { sessions: Map<string, Map<string, { run: WorkflowRun }>> }).sessions

    // 成员 agent 类型名 = 'reviewer' 但 slug = 'reviewer-label'：step.name='reviewer' 不再因 agent 类型名相等误锁
    sessions.get(SESSION)!.get(RUN_ID_A)!.run.steps[5]!.name = 'reviewer'
    expect(projection.listViews(SESSION)[0]!.resumable).toEqual({ resumable: true })

    // 成员的 slug 恰好等于 'reviewer'：精确 slug 兜底命中（短 name 且未绑 subagentId）
    put(memberSubagent({ subagentId: 'sub-2', slug: 'reviewer', agent: 'reviewer', status: 'running' }))
    expect(projection.listViews(SESSION)[0]!.resumable).toMatchObject({ code: 'run_already_running', reason: 'frontier_active' })

    // 长 name > 35 字（slug 会被截断）且 subagentId 缺失：即便存在同前缀 slug / agent 类型名成员也不据此误锁，交引擎预检
    const longName = 'a-very-long-workflow-agent-description-that-exceeds-35-chars'
    put(memberSubagent({ subagentId: 'sub-3', slug: longName.slice(0, 35), agent: longName, status: 'running' }))
    sessions.get(SESSION)!.get(RUN_ID_A)!.run.steps[5]!.name = longName
    delete sessions.get(SESSION)!.get(RUN_ID_A)!.run.steps[5]!.subagentId
    expect(projection.listViews(SESSION)[0]!.resumable).toEqual({ resumable: true })
  })
})
