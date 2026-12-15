/**
 * 会话列表行谓词单源单测（E 程序 T6 轻量形态）：deriveSessionListStatus 双分支 +
 * isSessionListRunning 三段 + hasPendingUiAsk + isWorkflowRecordRunning 判据。
 * mock 型纯函数测试，无 IO 无进程。
 */
import { describe, expect, it } from 'vitest'
import {
  deriveSessionListStatus,
  hasPendingUiAsk,
  hasSessionBackgroundWork,
  isSessionListRunning,
  isSubagentRecordRunning,
  isWorkflowRecordRunning,
  sessionSummaryEquals,
} from '../session-list-predicates'
import type { SessionSummary } from '../session'

describe('deriveSessionListStatus（registry/scanner 双路径同源合成）', () => {
  it('turn=dispatching/generating → active（生成中优先于一切）', () => {
    expect(deriveSessionListStatus('dispatching')).toBe('active')
    expect(deriveSessionListStatus('generating', 'done')).toBe('active')
    expect(deriveSessionListStatus('generating', undefined, true)).toBe('active')
  })

  it('settling/idle/undefined 非生成中 → outcome 如实透出', () => {
    expect(deriveSessionListStatus('settling', 'done')).toBe('done')
    expect(deriveSessionListStatus('idle', 'error')).toBe('error')
    expect(deriveSessionListStatus(undefined, 'stopped')).toBe('stopped')
  })

  it('outcome 缺席（无 session_end entry）→ idle 兜底', () => {
    expect(deriveSessionListStatus('idle')).toBe('idle')
    expect(deriveSessionListStatus(undefined)).toBe('idle')
  })

  it('M2 dead 分支：非生成中且 exited=true → dead（pi 退出未 restore）', () => {
    expect(deriveSessionListStatus('idle', undefined, true)).toBe('dead')
    expect(deriveSessionListStatus(undefined, 'stopped', true)).toBe('dead')
    // restore 后 exited 清除 → 回正常投影
    expect(deriveSessionListStatus('idle', 'stopped', false)).toBe('stopped')
  })
})

describe('isSessionListRunning（列表行三段谓词）', () => {
  it('active 即运行中', () => {
    expect(isSessionListRunning({ status: 'active' })).toBe(true)
  })

  it('非 active 但后台 subagent/workflow 计数 > 0 即运行中', () => {
    expect(isSessionListRunning({ status: 'idle', runningSubagents: 2 })).toBe(true)
    expect(isSessionListRunning({ status: 'done', runningWorkflows: 1 })).toBe(true)
  })

  it('终态 + 零计数 = 非运行中；字段缺省按 0', () => {
    expect(isSessionListRunning({ status: 'done' })).toBe(false)
    expect(isSessionListRunning({ status: 'stopped', runningSubagents: 0, runningWorkflows: 0 })).toBe(false)
    expect(isSessionListRunning({ status: 'dead' })).toBe(false)
  })
})

describe('hasPendingUiAsk / isWorkflowRecordRunning / isSubagentRecordRunning', () => {
  it('pendingUiRequests > 0 即待回答；缺省/0 非待回答', () => {
    expect(hasPendingUiAsk({ pendingUiRequests: 1 })).toBe(true)
    expect(hasPendingUiAsk({ pendingUiRequests: 0 })).toBe(false)
    expect(hasPendingUiAsk({})).toBe(false)
  })

  it('hasSessionBackgroundWork（E13 计数半段单源）：计数 >0 即真、缺省按 0、active 不参与（working 态不得压过 pending 空窗）', () => {
    expect(hasSessionBackgroundWork({ runningSubagents: 1 })).toBe(true)
    expect(hasSessionBackgroundWork({ runningWorkflows: 2 })).toBe(true)
    expect(hasSessionBackgroundWork({})).toBe(false)
    expect(hasSessionBackgroundWork({ runningSubagents: 0, runningWorkflows: 0 })).toBe(false)
    // active 不在计数半段：isSessionListRunning(active) 真由 status 段贡献，本谓词恒按计数
    expect(hasSessionBackgroundWork({ runningSubagents: 0, runningWorkflows: 0 })).toBe(false)
  })

  it('isSessionListRunning = active ∨ hasSessionBackgroundWork（三段谓词的分解组合一致性）', () => {
    const s = { status: 'done', runningSubagents: 0, runningWorkflows: 0 } as const
    expect(isSessionListRunning(s)).toBe(hasSessionBackgroundWork(s))
    expect(isSessionListRunning({ ...s, status: 'active' })).toBe(true)
    expect(isSessionListRunning({ ...s, runningSubagents: 1 })).toBe(true)
  })

  it('workflow running 判据：running 计入，interrupted/done 不计', () => {
    expect(isWorkflowRecordRunning({ status: 'running' })).toBe(true)
    expect(isWorkflowRecordRunning({ status: 'interrupted' })).toBe(false)
    expect(isWorkflowRecordRunning({ status: 'done' })).toBe(false)
  })

  it('subagent 运行判据单源（re-export extension-protocol isRunningProjection）：running 且无 stopReason', () => {
    expect(isSubagentRecordRunning({ status: 'running', stopReason: undefined })).toBe(true)
    expect(isSubagentRecordRunning({ status: 'running', stopReason: 'turnEnd' })).toBe(false)
    expect(isSubagentRecordRunning({ status: 'idle' })).toBe(false)
  })
})

/** 最小合法 SessionSummary（可选字段按用例需要增减；sessionSummaryEquals 只做浅比较）。 */
function summary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return { id: 's1', label: '会话', cwd: '/tmp', status: 'idle', lastActiveAt: 1, ...overrides }
}

describe('sessionSummaryEquals（摘要通道投影 diff 单源；runtime publisher 与 core store 行为锁）', () => {
  it('同形同值（不同引用）→ true', () => {
    expect(sessionSummaryEquals(summary(), summary())).toBe(true)
    expect(sessionSummaryEquals(summary({ gitBranch: 'main', projectId: 'p1' }), summary({ gitBranch: 'main', projectId: 'p1' }))).toBe(true)
  })

  it('任一字段值不同 → false（逐键浅比较，首个差异短路）', () => {
    expect(sessionSummaryEquals(summary(), summary({ label: '改名' }))).toBe(false)
    expect(sessionSummaryEquals(summary(), summary({ lastActiveAt: 2 }))).toBe(false)
    expect(sessionSummaryEquals(summary({ status: 'idle' }), summary({ status: 'active' }))).toBe(false)
  })

  it('字段集封闭取并集：单侧多键即不等', () => {
    expect(sessionSummaryEquals(summary(), summary({ projectId: 'p1' }))).toBe(false)
    expect(sessionSummaryEquals(summary({ projectId: 'p1' }), summary())).toBe(false)
  })

  it('undefined 与缺省键等价（序列化后同形）', () => {
    expect(sessionSummaryEquals(summary({ projectId: undefined }), summary())).toBe(true)
    expect(sessionSummaryEquals(summary(), summary({ projectId: undefined }))).toBe(true)
  })

  it('双空对象 → true；同一引用 → true', () => {
    expect(sessionSummaryEquals({} as SessionSummary, {} as SessionSummary)).toBe(true)
    const same = summary()
    expect(sessionSummaryEquals(same, same)).toBe(true)
  })
})
