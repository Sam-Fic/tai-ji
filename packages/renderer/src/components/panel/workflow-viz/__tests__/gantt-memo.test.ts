/**
 * [W6] Workflow Gantt 分段派生记忆化单测（frontend-incremental-impl Stage 3，G4/T15 锚）。
 *
 * 被测：packages/renderer/src/components/panel/workflow-viz/gantt-segments.ts 的
 * createMemoizedGanttSegments —— 同 events 数组引用重复派生命中缓存返回同一结果对象
 * （引用恒等）；引用变化（事件流 diff 拉取替换数组）即重算且与直接派生逐字段等价。
 * 工厂闭包持 lastEvents/lastResult（调用方实例独占，非模块级可变量）。
 */
import { describe, expect, it } from 'vitest'
import { createMemoizedGanttSegments, deriveWorkflowGanttSegments } from '../gantt-segments'
import type { WorkflowRunEventEntry } from '@taiji/shared'

/** 最小事件流 fixture：phase 启动 + agent 派发/终局 + run 终局（分段派生的完备输入形态） */
function eventsFixture(): WorkflowRunEventEntry[] {
  return [
    { type: 'run-created', ts: 1000, runId: 'run-1', workflowName: 'wf', argsSummary: '-' },
    { type: 'phase-started', ts: 1010, phase: 'alpha' },
    { type: 'agent-started', ts: 1020, taskIndex: 0, agentName: 'reviewer-a', attempt: 1, phase: 'alpha' },
    { type: 'agent-settled', ts: 1100, taskIndex: 0, attempt: 1, outcome: 'done' },
    { type: 'phase-settled', ts: 1110, phase: 'alpha', outcome: 'done' },
    { type: 'run-settled', ts: 1120, outcome: 'done' },
  ] as unknown as WorkflowRunEventEntry[]
}

describe('createMemoizedGanttSegments — 同引用命中缓存（W6）', () => {
  it('相同 events 引用重复派生：命中缓存返回同一结果对象（引用全等）', () => {
    const memo = createMemoizedGanttSegments()
    const events = eventsFixture()

    const first = memo.derive(events)
    const second = memo.derive(events)
    const third = memo.derive(events)

    expect(second).toBe(first)
    expect(third).toBe(first)
    // 命中缓存时不再重算：结果与直接派生逐字段等价（首算正确性锚）
    expect(first).toEqual(deriveWorkflowGanttSegments(events))
  })

  it('数组引用变化（内容相同的重建数组）→ 重算：结果引用更新、内容逐字段等价', () => {
    const memo = createMemoizedGanttSegments()
    const events = eventsFixture()
    const first = memo.derive(events)
    const rebuilt = [...events] // 同内容新引用（store 拉取替换数组的生产形态）
    const second = memo.derive(rebuilt)

    expect(second).not.toBe(first)
    expect(second).toEqual(first)
    // 新引用再次派生命中新缓存
    expect(memo.derive(rebuilt)).toBe(second)
  })

  it('每实例独立缓存（工厂两次创建互不共享）——非模块级可变量的实例隔离', () => {
    const memoA = createMemoizedGanttSegments()
    const memoB = createMemoizedGanttSegments()
    const events = eventsFixture()

    const fromA = memoA.derive(events)
    const fromB = memoB.derive(events)
    expect(fromA).not.toBe(fromB)
    expect(fromA).toEqual(fromB)
    expect(memoA.derive(events)).toBe(fromA)
    expect(memoB.derive(events)).toBe(fromB)
  })

  it('空事件流输入：合法空容器输出，重复同引用命中缓存', () => {
    const memo = createMemoizedGanttSegments()
    const empty: WorkflowRunEventEntry[] = []
    const first = memo.derive(empty)
    expect(first.attemptSegments).toEqual([])
    expect(first.phaseBands).toEqual([])
    expect(first.phaseCards).toEqual([])
    expect(memo.derive(empty)).toBe(first)
  })
})
