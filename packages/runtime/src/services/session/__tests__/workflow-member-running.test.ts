/**
 * hasRunningWorkflowMember 与 workflow-next 投影 frontierReleased 联动单测（纯内存，零 fs/定时器）：
 * - 判据 = parentRunId + 成员名（slug / agent）+ isSubagentRunning（running 且无 stopReason）；
 * - 记录 stepIndex 只在首次创建写入，跨 step revive 后仍为旧 stepIndex——按 name 匹配才能
 *   拦住「记录 stepIndex=0 在跑成员实际位于 step 5 frontier」的 resume ops。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Subagent } from '@taiji/shared'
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

describe('SessionRecords.hasRunningWorkflowMember', () => {
  it('按 parentRunId + (slug 或 agent = name) + isSubagentRunning 判定，不看 stepIndex', () => {
    const { records, put } = makeRecords()
    expect(records.hasRunningWorkflowMember(SESSION, RUN_ID_A, 'step-5')).toBe(false)

    // 记录 stepIndex=0，但当前 revive 在 step 5 frontier（成员名 step-5）
    put(memberSubagent({ slug: 'step-5', stepIndex: 0 }))
    expect(records.hasRunningWorkflowMember(SESSION, RUN_ID_A, 'step-5')).toBe(true)
    expect(records.hasRunningWorkflowMember(SESSION, RUN_ID_A, 'step-0')).toBe(false)
    expect(records.hasRunningWorkflowMember(SESSION, 'wf-other', 'step-5')).toBe(false)

    // agent 名匹配同样命中
    put(memberSubagent({ subagentId: 'sub-2', slug: 'other-label', agent: 'reviewer', stepIndex: 2 }))
    expect(records.hasRunningWorkflowMember(SESSION, RUN_ID_A, 'reviewer')).toBe(true)

    // 已停（idle / 带 stopReason 的 running）不算在跑
    put(memberSubagent({ status: 'idle' }))
    expect(records.hasRunningWorkflowMember(SESSION, RUN_ID_A, 'step-5')).toBe(false)
    put(memberSubagent({ status: 'running', stopReason: 'interrupted' }))
    expect(records.hasRunningWorkflowMember(SESSION, RUN_ID_A, 'step-5')).toBe(false)

    // 无缓存分区的会话返回 false 不抛
    expect(records.hasRunningWorkflowMember('sess-no-cache', RUN_ID_A, 'step-5')).toBe(false)
  })

  it('P1-3：记录 stepIndex:0 的在跑成员能拦住 step 5 frontier 的 resume ops；成员落定后恢复可续', () => {
    const { records, put } = makeRecords()
    put(memberSubagent({ stepIndex: 0, slug: 'step-5', status: 'running' }))

    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, frontierAtStep5Events())
    const projection = new WorkflowNextProjection({
      io: store,
      frontierMemberActive: (sid, runId, name) => records.hasRunningWorkflowMember(sid, runId, name),
    })

    const blocked = projection.listViews(SESSION)[0]!
    expect(blocked.steps.find((s) => s.stepIndex === 5)?.name).toBe('step-5')
    expect(blocked.steps.find((s) => s.stepIndex === 5)?.status).toBe('interrupted')
    expect(blocked.resumable).toEqual({ resumable: false, code: 'run_already_running', reason: 'frontier_active' })
    expect(blocked.ops.resume.allowed).toBe(false)
    expect(blocked.ops.resume.reason).toBe('frontier_active')

    // 成员回合结束（status=idle）→ frontier 释放 → resume 放行
    put(memberSubagent({ stepIndex: 0, slug: 'step-5', status: 'idle' }))
    const released = projection.listViews(SESSION)[0]!
    expect(released.resumable).toEqual({ resumable: true })
    expect(released.ops.resume.allowed).toBe(true)
  })
})
