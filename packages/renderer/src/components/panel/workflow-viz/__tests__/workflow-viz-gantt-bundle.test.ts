/**
 * workflow-viz gantt/run-name 纯逻辑域测试（[cleanup-legacy] 自 workflow-viz-pure-bundle
 * 收窄——blueprint-match/blueprint-attribution 与 dag 布局/画布/图例段随旧蓝图渲染面退役，
 * 仅保留 gantt-segments / run-name / gantt-view 三纯逻辑域）。全零 vi.mock。
 *
 * canvas2 节（test-growth 文件数并簇）：deriveRuntimeCanvas（B12 双层画布派生）/
 * deriveCanvasEdges（连线拓扑派生）/ edge-geometry（连线几何路由）三个零 mock 纯逻辑域
 * 并入本宿主，helper 内嵌各自 describe（顶层零新增标识符）。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=subagent TAIJI_SKIP_REAL_PI=1 npx vitest run src/components/panel/workflow-viz/__tests__/workflow-viz-gantt-bundle.test.ts
 */
import { afterEach, describe, it, expect, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  deriveWorkflowGanttSegments,
  deriveCallView,
  deriveNodeStatus,
} from '../gantt-segments'
import { normalizeWorkflowScriptName } from '../run-name'
import WorkflowVizGantt from '../gantt/WorkflowVizGantt.vue'
import WorkflowVizCanvas from '../canvas2/WorkflowVizCanvas.vue'
import { buildGanttRows, computeGanttDomain, toPercent } from '../gantt/gantt-view'
import {
  deriveRuntimeCanvas,
  isVizSkeleton,
  type CanvasCard,
  type CanvasColumn,
  type CanvasCycle,
  type CanvasRunView,
  type RuntimeCanvas,
  type VizSkeleton,
} from '../canvas2/derive-runtime-canvas'
import { CONVERGED_EXIT_LABEL, UNATTRIBUTED_SPAN_THRESHOLD, deriveCanvasEdges, nodeKey } from '../canvas2/derive-canvas-edges'
import {
  BACK_CHANNEL_BASE_GAP,
  BACK_CHANNEL_STEP,
  BUS_TRUNK_INSET,
  SKIP_CORRIDOR_BASE,
  SKIP_CORRIDOR_STEP,
  SKIP_LANE_MIN_CLEARANCE,
  SKIP_LANE_TOP_GAP,
  SKIP_LANE_TOP_MIN,
  backChannelLabel,
  laneReservedBottom,
  routeEdges,
  type GeoEdge,
  type GeoNode,
} from '../canvas2/edge-geometry'
import type { WorkflowAgentCall, WorkflowGanttSegments, WorkflowRunEventEntry } from '@taiji/shared'

// ═══════════ 来源节：gantt-segments ═══════════

describe('gantt-segments', () => {
// ── u0 真实样本读取（采集器 = packages/subagent-core rebuild-sample-fixture.test.ts）──

function readSample(name: string): WorkflowRunEventEntry[] {
  // vitest（vite-node）提供 CJS interop 的 __dirname（相对本测试文件解析，不依赖 cwd）
  const text = readFileSync(resolve(__dirname, 'fixtures', name), 'utf-8')
  return text
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as WorkflowRunEventEntry)
}

const rebuildSample = readSample('rebuild-generation.record.jsonl')
const resumeSample = readSample('resume-generation.record.jsonl')

// rebuild 样本关键事件 ts（来自实采子代理，断言写死期望值对账）
const RB = {
  alphaBand1Start: 1790879967259, // seq 2 phase-started alpha
  ti0Start: 1790879967260, // seq 3
  ti0Settled: 1790879967261, // seq 4
  alphaBand1End: 1790879967261, // seq 5 phase-settled alpha
  ti1Gen1Start: 1790879967261, // seq 6 —— 崩溃代际（第一代际）
  alphaReplayStart: 1790879967474, // seq 7 —— rebuild 重落 phase-started（无 run 级转移事件夹其间）
  ti1Gen2Start: 1790879967475, // seq 8 —— 隐式边界（新代际）
  ti1Gen2Settled: 1790879967476, // seq 9
  betaStart: 1790879967476, // seq 10 phase-started beta
  ti2Start: 1790879967476, // seq 11 attempt 1
  ti2Retry: 1790879968477, // seq 12 backoffMs 1001
  ti2Settled: 1790879968478, // seq 13 attempt 2
  betaEnd: 1790879968478, // seq 14 phase-settled beta
}

const RS = {
  alphaBand1Start: 1790879968647,
  ti0Start: 1790879968648,
  alphaBand1End: 1790879968648,
  ti1Gen1Start: 1790879968648,
  interruptedTs: 1790879968658, // seq 7 run-interrupted（显式边界）
  alphaReplayStart: 1790879968676, // seq 9 resume 后新落 phase-started
  ti1Gen2Start: 1790879968677,
  alphaBand2End: 1790879968677,
}

// ── 手工 fixture 工厂（内联事件事件；字段形态跟随 shared WorkflowRunEventEntry）──────

let seqCounter = 0
function resetSeq(): void {
  seqCounter = 0
}
function frame<T extends object>(type: string, extra: T): WorkflowRunEventEntry {
  seqCounter += 1
  return { type, seq: seqCounter, ts: 0, ...extra } as WorkflowRunEventEntry
}

describe('gantt-segments：call 级 attempt 分段（规则①，rebuild 真实样本）', () => {
  const { attemptSegments } = deriveWorkflowGanttSegments(rebuildSample)

  it('隐式代际边界生效：taskIndex 1 两代际段并存且不相连', () => {
    const ti1 = attemptSegments.filter((s) => s.taskIndex === 1)
    expect(ti1).toHaveLength(2)
    expect(ti1[0].generation).toBe(1)
    expect(ti1[1].generation).toBe(2)
    // 两代际段不相连（崩溃空隙可见：gen1 终点 < gen2 起点）
    expect(ti1[0].endTs).toBeLessThan(ti1[1].startTs)
  })

  it('旧代际段终点 = 该代际最后一个自有 agent-* 事件 ts；重落 phase-started 行不参与锚定', () => {
    const gen1 = attemptSegments.find((s) => s.taskIndex === 1 && s.generation === 1)
    expect(gen1).toBeDefined()
    // 该代际（seq 6 started）之后唯一的事件是 seq 7 重落 phase-started（非 agent-* 事件）——
    // 段终点锚 started.ts 自身，不得锚到重落 phase-started.ts（7474）或新代际事件
    expect(gen1?.startTs).toBe(RB.ti1Gen1Start)
    expect(gen1?.endTs).toBe(RB.ti1Gen1Start)
    expect(gen1?.endTs).not.toBe(RB.alphaReplayStart)
    // 崩溃形态未收束段 state 恒 'running'（停止着色归消费方，D9）
    expect(gen1?.state).toBe('running')
  })

  it('新段起点 = 隐式边界 agent-started.ts，终局段终点 = settled.ts', () => {
    const gen2 = attemptSegments.find((s) => s.taskIndex === 1 && s.generation === 2)
    expect(gen2?.startTs).toBe(RB.ti1Gen2Start)
    expect(gen2?.endTs).toBe(RB.ti1Gen2Settled)
    expect(gen2?.state).toBe('done')
    expect(gen2?.attempt).toBe(1)
  })

  it('attempt 反推公式：attempt 1 失败终点 = retrying.ts − backoffMs、attempt 2 起点 = retrying.ts', () => {
    const ti2 = attemptSegments.filter((s) => s.taskIndex === 2)
    expect(ti2).toHaveLength(2)
    // 首段起点 = agent-started.ts
    expect(ti2[0].startTs).toBe(RB.ti2Start)
    // attempt 1 失败终点 = retrying.ts − backoffMs（1790879968477 − 1001）
    expect(ti2[0].endTs).toBe(RB.ti2Retry - 1001)
    expect(ti2[0].state).toBe('failed') // 失败 attempt 红段
    // attempt 2 起点 = retrying.ts（退避空档为相邻段间隙，数据层不表达——两段不相连）
    expect(ti2[1].startTs).toBe(RB.ti2Retry)
    expect(ti2[1].endTs).toBe(RB.ti2Settled)
    expect(ti2[1].state).toBe('done')
    expect(ti2[1].attempt).toBe(2)
  })

  it('无重试 call 的单段形态：起点 = started.ts、终点 = settled.ts', () => {
    const ti0 = attemptSegments.filter((s) => s.taskIndex === 0)
    expect(ti0).toHaveLength(1)
    expect(ti0[0]).toMatchObject({
      taskIndex: 0,
      generation: 1,
      attempt: 1,
      startTs: RB.ti0Start,
      endTs: RB.ti0Settled,
      state: 'done',
    })
  })

  it('输出按 taskIndex → generation 升序（数值序确定性排序，消费方无需再排）', () => {
    const keys = attemptSegments.map((s) => [s.taskIndex, s.generation, s.attempt] as const)
    const sorted = [...keys].sort((a, b) =>
      a[0] !== b[0] ? a[0] - b[0] : a[1] !== b[1] ? a[1] - b[1] : a[2] - b[2],
    )
    expect(keys).toEqual(sorted)
  })
})

describe('gantt-segments：call 级 attempt 分段（规则①，resume 真实样本——显式中断边界）', () => {
  const { attemptSegments } = deriveWorkflowGanttSegments(resumeSample)

  it('中断前在途 call 旧代际段终点 = run-interrupted.ts，重派新段起点 = 本代际首事件 started.ts', () => {
    const ti1 = attemptSegments.filter((s) => s.taskIndex === 1)
    expect(ti1).toHaveLength(2)
    expect(ti1[0].startTs).toBe(RS.ti1Gen1Start)
    expect(ti1[0].endTs).toBe(RS.interruptedTs) // 显式边界锚 run-interrupted 事件
    expect(ti1[0].state).toBe('running')
    expect(ti1[1].startTs).toBe(RS.ti1Gen2Start)
    expect(ti1[1].endTs).toBe(RS.ti1Gen2Start) // settled 同 ts
    expect(ti1[1].state).toBe('done')
    // 两段间中断空隙可见不相连
    expect(ti1[0].endTs).toBeLessThan(ti1[1].startTs)
  })
})

describe('gantt-segments：call 级 attempt 分段（手工 fixture——断言清单剩余项）', () => {
  it('retrying 变体：崩溃旧代际末事件为 agent-retrying 事件时段终点 = retrying.ts', () => {
    resetSeq()
    const events: WorkflowRunEventEntry[] = [
      frame('run-created', { runId: 'wf-t', workflowName: 't', argsSummary: '{}', ts: 1000 }),
      frame('phase-started', { phase: 'p', ts: 1010 }),
      frame('agent-started', { taskIndex: 0, agentName: 'a', attempt: 1, phase: 'p', ts: 1020 }),
      frame('agent-retrying', { taskIndex: 0, attempt: 1, backoffMs: 300, reason: 'boom', ts: 1050 }),
      // worker 在退避中崩溃 → rebuild 重派（隐式边界，无 run 级转移事件）
      frame('agent-started', { taskIndex: 0, agentName: 'a', attempt: 1, phase: 'p', ts: 2000 }),
      frame('agent-settled', { taskIndex: 0, attempt: 1, outcome: 'done', durationMs: 5, ts: 2010 }),
      frame('phase-settled', { phase: 'p', ts: 2010 }),
      frame('run-settled', { outcome: 'done', reason: 'completed', artifactsDir: '/tmp/x', ts: 2020 }),
    ]
    const { attemptSegments } = deriveWorkflowGanttSegments(events)
    expect(attemptSegments).toHaveLength(2)
    // 旧代际：窗口（started → 下一 started）内无 run 转移事件 → 锚最后自有 agent-* 事件 = retrying.ts
    expect(attemptSegments[0]).toMatchObject({ generation: 1, startTs: 1020, endTs: 1050, state: 'running' })
    expect(attemptSegments[1]).toMatchObject({ generation: 2, startTs: 2000, endTs: 2010, state: 'done' })
  })

  it('aborted 终局 run：在途 call 未收束段终点 = run-settled.ts', () => {
    resetSeq()
    const events: WorkflowRunEventEntry[] = [
      frame('run-created', { runId: 'wf-t', workflowName: 't', argsSummary: '{}', ts: 1000 }),
      frame('phase-started', { phase: 'p', ts: 1010 }),
      frame('agent-started', { taskIndex: 0, agentName: 'a', attempt: 1, phase: 'p', ts: 1020 }),
      // abort 终局：closeOutInFlightCalls 只写内存不落事件 → 无 settled 事件
      frame('run-settled', { outcome: 'cancelled', reason: 'aborted', artifactsDir: '/tmp/x', ts: 1100 }),
    ]
    const { attemptSegments } = deriveWorkflowGanttSegments(events)
    expect(attemptSegments).toHaveLength(1)
    expect(attemptSegments[0]).toMatchObject({ startTs: 1020, endTs: 1100, state: 'running' })
  })

  it('started 事件缺行 → 该 call 降级零分段、不判损坏（其余 call 正常分段）', () => {
    resetSeq()
    const events: WorkflowRunEventEntry[] = [
      frame('run-created', { runId: 'wf-t', workflowName: 't', argsSummary: '{}', ts: 1000 }),
      frame('agent-retrying', { taskIndex: 7, attempt: 1, backoffMs: 100, reason: 'x', ts: 1020 }),
      frame('agent-settled', { taskIndex: 7, attempt: 2, outcome: 'failed', durationMs: 5, ts: 1200 }),
      frame('agent-started', { taskIndex: 8, agentName: 'b', attempt: 1, phase: 'p', ts: 1025 }),
      frame('agent-settled', { taskIndex: 8, attempt: 1, outcome: 'done', durationMs: 5, ts: 1030 }),
    ]
    const { attemptSegments } = deriveWorkflowGanttSegments(events)
    // taskIndex 7 无 started 事件 → 零产出；taskIndex 8 正常
    expect(attemptSegments.filter((s) => s.taskIndex === 7)).toHaveLength(0)
    expect(attemptSegments.filter((s) => s.taskIndex === 8)).toHaveLength(1)
  })

  it('多轮重试反推公式：各 attempt 段按 retrying_N 链式反推、终局段收束', () => {
    resetSeq()
    const events: WorkflowRunEventEntry[] = [
      frame('agent-started', { taskIndex: 0, agentName: 'a', attempt: 1, phase: 'p', ts: 1000 }),
      frame('agent-retrying', { taskIndex: 0, attempt: 1, backoffMs: 500, reason: 'r1', ts: 2000 }),
      frame('agent-retrying', { taskIndex: 0, attempt: 2, backoffMs: 800, reason: 'r2', ts: 4000 }),
      frame('agent-settled', { taskIndex: 0, attempt: 3, outcome: 'done', durationMs: 10, ts: 6000 }),
    ]
    const { attemptSegments } = deriveWorkflowGanttSegments(events)
    expect(attemptSegments).toHaveLength(3)
    expect(attemptSegments[0]).toEqual({
      taskIndex: 0, generation: 1, attempt: 1, startTs: 1000, endTs: 1500, state: 'failed',
    })
    expect(attemptSegments[1]).toEqual({
      taskIndex: 0, generation: 1, attempt: 2, startTs: 2000, endTs: 3200, state: 'failed',
    })
    expect(attemptSegments[2]).toEqual({
      taskIndex: 0, generation: 1, attempt: 3, startTs: 4000, endTs: 6000, state: 'done',
    })
  })

  it('中断发生在退避等待中：attempt N+1 无执行事实 → 未收束代际恒单段锚 run-interrupted.ts', () => {
    resetSeq()
    const events: WorkflowRunEventEntry[] = [
      frame('agent-started', { taskIndex: 0, agentName: 'a', attempt: 1, phase: 'p', ts: 1000 }),
      frame('agent-retrying', { taskIndex: 0, attempt: 1, backoffMs: 500, reason: 'r', ts: 1500 }),
      frame('run-interrupted', { errorCode: 'user', reason: 'stop', ts: 1800 }), // 退避中被中断
    ]
    const { attemptSegments } = deriveWorkflowGanttSegments(events)
    // 不开「attempt 2 起点 = retrying.ts」的悬空段——单段 [started, interrupted]
    expect(attemptSegments).toHaveLength(1)
    expect(attemptSegments[0]).toEqual({
      taskIndex: 0, generation: 1, attempt: 1, startTs: 1000, endTs: 1800, state: 'running',
    })
  })

  it('墙钟倒挂防御：反推终点早于段起点时钳到段起点（不产出逆序段）', () => {
    resetSeq()
    const events: WorkflowRunEventEntry[] = [
      frame('agent-started', { taskIndex: 0, agentName: 'a', attempt: 1, phase: 'p', ts: 1000 }),
      frame('agent-retrying', { taskIndex: 0, attempt: 1, backoffMs: 9999, reason: 'r', ts: 1100 }),
      frame('agent-settled', { taskIndex: 0, attempt: 2, outcome: 'done', durationMs: 1, ts: 1200 }),
    ]
    const { attemptSegments } = deriveWorkflowGanttSegments(events)
    expect(attemptSegments[0].endTs).toBe(1000) // max(1100-9999, 1000)
    expect(attemptSegments[0].endTs).toBeGreaterThanOrEqual(attemptSegments[0].startTs)
  })

  it('settled outcome 映射：cancelled → cancelled', () => {
    resetSeq()
    const events: WorkflowRunEventEntry[] = [
      frame('agent-started', { taskIndex: 0, agentName: 'a', attempt: 1, phase: 'p', ts: 1000 }),
      frame('agent-settled', { taskIndex: 0, attempt: 1, outcome: 'cancelled', durationMs: 1, ts: 1100 }),
    ]
    const { attemptSegments } = deriveWorkflowGanttSegments(events)
    expect(attemptSegments[0].state).toBe('cancelled')
  })

  it('空事件流 → 全空容器（合法输出非错误）', () => {
    const segments = deriveWorkflowGanttSegments([])
    expect(segments).toEqual({ attemptSegments: [], phaseBands: [], phaseCards: [] })
  })
})

describe('gantt-segments：phase 级色带（规则②，rebuild/resume 真实样本）', () => {
  it('rebuild 样本：alpha 两段独立、重落段内有新代际执行（非空段）；beta 单段', () => {
    const { phaseBands, phaseCards } = deriveWorkflowGanttSegments(rebuildSample)
    const alpha = phaseBands.filter((b) => b.phase === 'alpha')
    expect(alpha).toHaveLength(2)
    expect(alpha[0]).toMatchObject({
      startTs: RB.alphaBand1Start, endTs: RB.alphaBand1End, emptyReplay: false, state: 'settled',
    })
    // 重落段：终点 = 本段之后第一个 phase 级转移事件（beta phase-started），非空（新代际事件 seq 8/9 在区间内）
    expect(alpha[1]).toMatchObject({
      startTs: RB.alphaReplayStart, endTs: RB.betaStart, emptyReplay: false, state: 'settled',
    })
    const beta = phaseBands.filter((b) => b.phase === 'beta')
    expect(beta).toHaveLength(1)
    expect(beta[0]).toMatchObject({ startTs: RB.betaStart, endTs: RB.betaEnd, emptyReplay: false, state: 'settled' })

    const alphaCard = phaseCards.find((c) => c.phase === 'alpha')
    // 聚合区间 = 非空段首尾：起点 = 首轮 started（259）、终点 = 末轮收束（alpha 段 2 终点 = beta started 7476）
    expect(alphaCard).toMatchObject({ startTs: RB.alphaBand1Start, endTs: RB.betaStart, turnCount: 2, state: 'settled', scriptOnly: false })
  })

  it('resume 样本：alpha 两段（旧段收束 + resume 后新落段），头卡聚合区间不逆序、轮次 = 2', () => {
    const { phaseBands, phaseCards } = deriveWorkflowGanttSegments(resumeSample)
    const alpha = phaseBands.filter((b) => b.phase === 'alpha')
    expect(alpha).toHaveLength(2)
    expect(alpha[0]).toMatchObject({ startTs: RS.alphaBand1Start, endTs: RS.alphaBand1End, state: 'settled' })
    expect(alpha[1]).toMatchObject({ startTs: RS.alphaReplayStart, endTs: RS.alphaBand2End, state: 'settled' })

    const card = phaseCards.find((c) => c.phase === 'alpha')
    expect(card).toMatchObject({
      startTs: RS.alphaBand1Start,
      endTs: RS.alphaBand2End,
      turnCount: 2,
      state: 'settled',
      scriptOnly: false,
    })
    expect(card!.startTs).toBeLessThanOrEqual(card!.endTs) // 聚合区间起止不逆序（S7）
  })
})

describe('gantt-segments：phase 级色带（手工 fixture——空段判据/纯脚本/转移事件终点）', () => {
  it('重放空段：phase 历史有 agent 事件 ∧ 本段区间零 agent 事件 → emptyReplay、不计轮次', () => {
    resetSeq()
    const events: WorkflowRunEventEntry[] = [
      frame('run-created', { runId: 'wf-t', workflowName: 't', argsSummary: '{}', ts: 1000 }),
      // 第一轮：真实执行（有 agent 事件）
      frame('phase-started', { phase: 'review', ts: 1010 }),
      frame('agent-started', { taskIndex: 0, agentName: 'rev', attempt: 1, phase: 'review', ts: 1020 }),
      frame('agent-settled', { taskIndex: 0, attempt: 1, outcome: 'done', durationMs: 5, ts: 1030 }),
      frame('phase-settled', { phase: 'review', ts: 1030 }),
      // 重放轮：worker 重跑途经已完成 phase，重落 phase-started 但 call 经 replay 回话零新事件
      frame('phase-started', { phase: 'review', ts: 2000 }),
      frame('phase-started', { phase: 'next', ts: 2100 }),
      frame('phase-settled', { phase: 'next', ts: 2110 }),
      frame('run-settled', { outcome: 'done', reason: 'completed', artifactsDir: '/tmp/x', ts: 2120 }),
    ]
    const { phaseBands, phaseCards } = deriveWorkflowGanttSegments(events)
    const review = phaseBands.filter((b) => b.phase === 'review')
    expect(review).toHaveLength(2)
    expect(review[0]).toMatchObject({ emptyReplay: false, state: 'settled' })
    // 重放段终点 = 本段之后第一个 phase 级转移事件（next phase-started ts 2100）
    expect(review[1]).toMatchObject({ startTs: 2000, endTs: 2100, emptyReplay: true, state: 'settled' })

    const card = phaseCards.find((c) => c.phase === 'review')
    expect(card).toMatchObject({ startTs: 1010, endTs: 1030, turnCount: 1, state: 'settled' }) // 轮次不含重放空段、聚合区间不含
  })

  it('纯脚本 phase（全历史零 agent 事件）：多轮段全绘制、emptyReplay 恒 false、轮次 = 段数', () => {
    resetSeq()
    const events: WorkflowRunEventEntry[] = [
      frame('run-created', { runId: 'wf-t', workflowName: 't', argsSummary: '{}', ts: 1000 }),
      frame('phase-started', { phase: 'gate', ts: 1010 }),
      frame('phase-settled', { phase: 'gate', ts: 1050 }),
      frame('phase-started', { phase: 'gate', ts: 2000 }),
      frame('phase-settled', { phase: 'gate', ts: 2050 }),
      frame('run-settled', { outcome: 'done', reason: 'completed', artifactsDir: '/tmp/x', ts: 2060 }),
    ]
    const { phaseBands, phaseCards } = deriveWorkflowGanttSegments(events)
    expect(phaseBands).toHaveLength(2)
    expect(phaseBands[0]).toMatchObject({ startTs: 1010, endTs: 1050, emptyReplay: false, state: 'settled' })
    expect(phaseBands[1]).toMatchObject({ startTs: 2000, endTs: 2050, emptyReplay: false, state: 'settled' })
    expect(phaseCards).toHaveLength(1)
    expect(phaseCards[0]).toMatchObject({ phase: 'gate', startTs: 1010, endTs: 2050, turnCount: 2, state: 'settled', scriptOnly: true })
  })

  it('运行中无锚段：无 settled 且无转移事件 → state running、终点 = 最后已知事件、区间判定含末事件 agent 事件', () => {
    resetSeq()
    const events: WorkflowRunEventEntry[] = [
      frame('run-created', { runId: 'wf-t', workflowName: 't', argsSummary: '{}', ts: 1000 }),
      frame('phase-started', { phase: 'run', ts: 1010 }),
      frame('agent-started', { taskIndex: 0, agentName: 'w', attempt: 1, phase: 'run', ts: 1020 }), // 恰为事件流末事件
    ]
    const { phaseBands, phaseCards } = deriveWorkflowGanttSegments(events)
    expect(phaseBands).toHaveLength(1)
    expect(phaseBands[0]).toMatchObject({ phase: 'run', startTs: 1010, endTs: 1020, emptyReplay: false, state: 'running' })
    expect(phaseCards[0]).toMatchObject({ turnCount: 1, state: 'running', scriptOnly: false })
  })

  it('中断+resume 形态：本轮无 settled 的段终点 = run-interrupted.ts，不越过中断事件采重放轮 settled', () => {
    resetSeq()
    const events: WorkflowRunEventEntry[] = [
      frame('run-created', { runId: 'wf-t', workflowName: 't', argsSummary: '{}', ts: 1000 }),
      frame('phase-started', { phase: 'fix', ts: 1010 }),
      frame('agent-started', { taskIndex: 0, agentName: 'a', attempt: 1, phase: 'fix', ts: 1015 }),
      // agent 在途时中断——本轮 phase 无 settled 事件（resume 样本不含的形态）
      frame('run-interrupted', { errorCode: 'user', reason: 'stop', ts: 1100 }),
      frame('run-resumed', { reason: 'resume plan', host: 'h', ts: 1200 }),
      frame('phase-started', { phase: 'fix', ts: 1210 }),
      frame('agent-started', { taskIndex: 0, agentName: 'a', attempt: 1, phase: 'fix', ts: 1215 }),
      frame('agent-settled', { taskIndex: 0, attempt: 1, outcome: 'done', durationMs: 5, ts: 1300 }),
      frame('phase-settled', { phase: 'fix', ts: 1310 }),
      frame('run-settled', { outcome: 'done', reason: 'completed', artifactsDir: '/tmp/x', ts: 1320 }),
    ]
    const { phaseBands, phaseCards } = deriveWorkflowGanttSegments(events)
    const fix = phaseBands.filter((b) => b.phase === 'fix')
    expect(fix).toHaveLength(2)
    // 段 1 终点 = run-interrupted.ts（同名 settled 搜索以转移事件为上界），非空（agent 事件 1015 在区间内）
    expect(fix[0]).toMatchObject({ startTs: 1010, endTs: 1100, emptyReplay: false, state: 'settled' })
    // 段 2 正常收束于本轮 settled
    expect(fix[1]).toMatchObject({ startTs: 1210, endTs: 1310, emptyReplay: false, state: 'settled' })
    // 两段不重叠——中断空隙可见（越界采重放轮 settled 会得 [1010,1310] 与段 2 完全重叠）
    expect(fix[0].endTs).toBeLessThan(fix[1].startTs)
    expect(phaseCards.find((c) => c.phase === 'fix')).toMatchObject({ turnCount: 2, state: 'settled' })
  })

  it('缺 seq 旧格式行：区间判定降级 ts 半开区间（起点事件自身不计入本段区间）', () => {
    // 手工构造无 seq 的事件（W1 前旧格式）——ts 相邻事件用半开区间归属
    const events: WorkflowRunEventEntry[] = [
      { type: 'phase-started', phase: 'p', ts: 1000 },
      { type: 'agent-started', taskIndex: 0, agentName: 'a', attempt: 1, phase: 'p', ts: 1000 }, // 与 started 同 ts
      { type: 'phase-settled', phase: 'p', ts: 1100 },
    ]
    const { phaseBands } = deriveWorkflowGanttSegments(events)
    expect(phaseBands[0].emptyReplay).toBe(false) // agent 事件 ts ∈ [1000, 1100) → 非空
  })

  it('混合形态（区间中部缺 seq、边界事件有 seq）：整体降级 ts 半开区间，中部事件不丢', () => {
    // 只查边界事件会把中部缺 seq 的旧格式 agent 事件留在 seq 模式下——eventInInterval
    // 对无 seq 事件恒 false → 本段误判重放空段（隐藏、不计轮次）
    const events: WorkflowRunEventEntry[] = [
      { type: 'phase-started', phase: 'p', ts: 1000, seq: 1 },
      { type: 'agent-started', taskIndex: 0, agentName: 'a', attempt: 1, phase: 'p', ts: 1020 }, // 中部缺 seq
      { type: 'phase-settled', phase: 'p', ts: 1100, seq: 3 },
    ]
    const { phaseBands } = deriveWorkflowGanttSegments(events)
    expect(phaseBands[0].emptyReplay).toBe(false) // ts 模式下 1020 ∈ [1000, 1100) → 非空
  })
})

// ── §3.3-D9：渲染层状态派生（trace 表与 DAG 共用）────────────────────────────

describe('gantt-segments：D9 call 级派生（deriveCallView）', () => {
  it('retrying = attempts 有值（fold 仅由 agent-retrying 事件写入）且派生视图 running；首败重试窗口（attempts=1）覆盖；无 attempts running 不判 retrying；终局态优先', () => {
    expect(deriveCallView({ status: 'running', attempts: 2 }, 'running').status).toBe('retrying')
    // 首败重试窗口（S2 构造场景：mock 首败后成，retrying 事件已落 settled 未落）——attempts 峰值 = 1
    expect(deriveCallView({ status: 'running', attempts: 1 }, 'running').status).toBe('retrying')
    expect(deriveCallView({ status: 'running' }, 'running').status).toBe('running') // 缺省 = 无 retrying 事件
    expect(deriveCallView({ status: 'done', attempts: 3 }, 'running').status).toBe('done')
    expect(deriveCallView({ status: 'failed', attempts: 3 }, 'done').status).toBe('failed')
  })

  it('stoppedInFlight = run 已停止 ∧ call 在途（派生视图 running）；pending 不属在途', () => {
    expect(deriveCallView({ status: 'running' }, 'interrupted').stoppedInFlight).toBe(true)
    expect(deriveCallView({ status: 'running', attempts: 2 }, 'interrupted').stoppedInFlight).toBe(true)
    expect(deriveCallView({ status: 'running' }, 'done').stoppedInFlight).toBe(true) // terminal 终局同判据
    expect(deriveCallView({ status: 'running' }, 'running').stoppedInFlight).toBe(false)
    expect(deriveCallView({ status: 'pending' }, 'done').stoppedInFlight).toBe(false)
    expect(deriveCallView({ status: 'done' }, 'done').stoppedInFlight).toBe(false)
  })

  it('cancelled 直投（§3.3.8 run 终局收尾在途成员——「未交付且非失败」中性档，不冒充 failed/pending）', () => {
    expect(deriveCallView({ status: 'cancelled' }, 'done').status).toBe('cancelled')
    expect(deriveCallView({ status: 'cancelled' }, 'done').stoppedInFlight).toBe(false) // 终局已收束，非在途
  })
})

describe('gantt-segments：D9 节点级派生（deriveNodeStatus）', () => {
  it('skipped 仅 run 终局后零实例；运行中/中断零实例 = pending（防循环重入误判震荡）', () => {
    expect(deriveNodeStatus({ runStatus: 'done', calls: [] })).toBe('skipped')
    expect(deriveNodeStatus({ runStatus: 'running', calls: [] })).toBe('pending')
    expect(deriveNodeStatus({ runStatus: 'interrupted', calls: [] })).toBe('pending')
  })

  it('有实例聚合优先级：retrying > running > failed > cancelled > done > pending', () => {
    const mk = (status: 'pending' | 'running' | 'done' | 'failed' | 'cancelled', attempts?: number) => ({ status, attempts })
    expect(deriveNodeStatus({ runStatus: 'running', calls: [mk('done'), mk('running', 2)] })).toBe('retrying')
    expect(deriveNodeStatus({ runStatus: 'running', calls: [mk('done'), mk('running')] })).toBe('running')
    expect(deriveNodeStatus({ runStatus: 'done', calls: [mk('done'), mk('failed')] })).toBe('failed')
    // cancelled（§3.3.8）：先于 done（含取消实例按中性取消档，不冒充全成功）；
    // failed 仍优先于 cancelled（含失败实例显示失败）。
    expect(deriveNodeStatus({ runStatus: 'done', calls: [mk('done'), mk('cancelled')] })).toBe('cancelled')
    expect(deriveNodeStatus({ runStatus: 'done', calls: [mk('cancelled'), mk('cancelled')] })).toBe('cancelled')
    expect(deriveNodeStatus({ runStatus: 'done', calls: [mk('failed'), mk('cancelled')] })).toBe('failed')
    expect(deriveNodeStatus({ runStatus: 'done', calls: [mk('done'), mk('done')] })).toBe('done')
    expect(deriveNodeStatus({ runStatus: 'running', calls: [mk('pending'), mk('pending')] })).toBe('pending')
  })

  it('停止叠加：终局 run 中在途实例 → 节点 running 态保留（停止着色由消费方按 stoppedInFlight 叠加）', () => {
    // deriveNodeStatus 输出运行语义态；「不显示蓝脉冲」的停止着色是消费方按 D9 stoppedInFlight
    // 叠加的展示决策——本断言锁定数据层不吞 running 态（消费方可判 stoppedInFlight）
    const node = deriveNodeStatus({ runStatus: 'done', calls: [{ status: 'running' }] })
    expect(node).toBe('running')
    expect(deriveCallView({ status: 'running' }, 'done').stoppedInFlight).toBe(true)
  })
})
})


// ═══════════ 来源节：run-name ═══════════

describe('run-name', () => {
describe('normalizeWorkflowScriptName（三形态互通）', () => {
  it('bare 名保持原样（record.scriptName 存 basename 的基准形态）', () => {
    expect(normalizeWorkflowScriptName('flow-a')).toBe('flow-a')
  })

  it('绝对/相对路径 → basename（正反斜杠均归一）', () => {
    expect(normalizeWorkflowScriptName('/Users/agent/workflows/flow-a.js')).toBe('flow-a')
    expect(normalizeWorkflowScriptName('./workflows/flow-a.js')).toBe('flow-a')
    expect(normalizeWorkflowScriptName('C:\\workflows\\flow-a.js')).toBe('flow-a')
  })

  it('脚本扩展名四族剥除：.js / .mjs / .cjs / .ts（bare 与带扩展名互通）', () => {
    for (const ext of ['.js', '.mjs', '.cjs', '.ts']) {
      expect(normalizeWorkflowScriptName(`flow-a${ext}`)).toBe('flow-a')
    }
  })

  it('非脚本扩展名不剥（.md / .json 等保持完整 basename）', () => {
    expect(normalizeWorkflowScriptName('/docs/flow-a.md')).toBe('flow-a.md')
    expect(normalizeWorkflowScriptName('flow-a.json')).toBe('flow-a.json')
  })

  it('名字自身含点号仅剥末段脚本扩展名', () => {
    expect(normalizeWorkflowScriptName('my.flow-a.js')).toBe('my.flow-a')
  })

  it('空串与裸扩展名不炸（入口侧空值检查在前，此处仅形态确定）', () => {
    expect(normalizeWorkflowScriptName('')).toBe('')
    expect(normalizeWorkflowScriptName('.js')).toBe('')
  })
})
})

// ═══════════ 来源节：workflow-viz-gantt ═══════════

describe('workflow-viz-gantt', () => {
const T0 = 1_700_000_000_000

function segments(partial: Partial<WorkflowGanttSegments> = {}): WorkflowGanttSegments {
  return {
    attemptSegments: [],
    phaseBands: [],
    phaseCards: [],
    ...partial,
  }
}

describe('buildGanttRows 行分组（白盒）', () => {
  it('按 taskIndex 分组、行内按 generation/attempt 升序、行按 taskIndex 升序', () => {
    const rows = buildGanttRows([
      { taskIndex: 2, generation: 1, attempt: 1, startTs: T0, endTs: T0 + 100, state: 'failed' },
      { taskIndex: 1, generation: 1, attempt: 1, startTs: T0, endTs: T0 + 50, state: 'done' },
      { taskIndex: 2, generation: 1, attempt: 2, startTs: T0 + 160, endTs: T0 + 200, state: 'done' },
    ])
    expect(rows.map((r) => r.taskIndex)).toEqual([1, 2])
    expect(rows[1].segments.map((s) => s.attempt)).toEqual([1, 2])
  })

  it('同代际相邻段间隙 → 退避琥珀段（宽 = backoffMs）', () => {
    const rows = buildGanttRows([
      { taskIndex: 0, generation: 1, attempt: 1, startTs: T0, endTs: T0 + 100, state: 'failed' },
      // attempt 2 起点 = retrying.ts：退避间隙 = T0+100 → T0+150（backoff 50ms）
      { taskIndex: 0, generation: 1, attempt: 2, startTs: T0 + 150, endTs: T0 + 300, state: 'done' },
    ])
    expect(rows[0].backoffGaps).toEqual([{ generation: 1, startTs: T0 + 100, endTs: T0 + 150 }])
  })

  it('跨代际间隙是中断/崩溃空隙：不产退避段（段不相连、空隙可见）', () => {
    const rows = buildGanttRows([
      { taskIndex: 0, generation: 1, attempt: 1, startTs: T0, endTs: T0 + 100, state: 'failed' },
      { taskIndex: 0, generation: 2, attempt: 1, startTs: T0 + 5_000, endTs: T0 + 6_000, state: 'done' },
    ])
    expect(rows[0].backoffGaps).toEqual([])
  })
})

describe('computeGanttDomain 时间域（白盒）', () => {
  it('全部段起止并集 + 2% 边距；游标参与域（运行中游标可超最后事件）', () => {
    const d = computeGanttDomain({
      attemptSegments: [
        { taskIndex: 0, generation: 1, attempt: 1, startTs: T0, endTs: T0 + 1_000, state: 'done' },
      ],
      phaseBands: [{ phase: 'p', startTs: T0 - 200, endTs: T0 + 800, emptyReplay: false, state: 'settled' }],
    }, T0 + 2_000)
    expect(d).not.toBeNull()
    expect(d!.startTs).toBeLessThan(T0 - 200)
    expect(d!.endTs).toBeGreaterThan(T0 + 2_000)
  })

  it('分段全空且无游标 → null（调用方出空态）', () => {
    expect(computeGanttDomain({ attemptSegments: [], phaseBands: [] })).toBeNull()
  })

  it('toPercent：域内线性映射、越界钳制', () => {
    const d = { startTs: 0, endTs: 100 }
    expect(toPercent(50, d)).toBe(50)
    expect(toPercent(-10, d)).toBe(0)
    expect(toPercent(110, d)).toBe(100)
  })
})

// ── 组件黑盒 ──

function mountGantt(segs: WorkflowGanttSegments, props: Record<string, unknown> = {}) {
  return mount(WorkflowVizGantt, { props: { segments: segs, ...props } })
}

describe('WorkflowVizGantt 组件（黑盒 DOM）', () => {
  it('call 横条按 attempt 分段渲染（行 + 段 + 段状态用户可见）', () => {
    const wrapper = mountGantt(segments({
      attemptSegments: [
        { taskIndex: 0, generation: 1, attempt: 1, startTs: T0, endTs: T0 + 100, state: 'failed' },
        { taskIndex: 0, generation: 1, attempt: 2, startTs: T0 + 150, endTs: T0 + 300, state: 'done' },
      ],
    }))
    expect(wrapper.find('[data-testid="wfvz-gantt-row-0"]').exists()).toBe(true)
    const segs = wrapper.findAll('[data-testid="wfvz-gantt-seg"]')
    expect(segs).toHaveLength(2)
    expect(segs[0].attributes('data-attempt')).toBe('1')
    expect(segs[0].attributes('data-state')).toBe('failed')
    expect(segs[1].attributes('data-state')).toBe('done')
    // 段 title 用户可见（attempt 词 + 状态词）
    expect(segs[1].attributes('title')).toContain('第 2 次尝试')
  })

  it('退避琥珀段渲染（同代际相邻 attempt 间隙）', () => {
    const wrapper = mountGantt(segments({
      attemptSegments: [
        { taskIndex: 0, generation: 1, attempt: 1, startTs: T0, endTs: T0 + 100, state: 'failed' },
        { taskIndex: 0, generation: 1, attempt: 2, startTs: T0 + 150, endTs: T0 + 300, state: 'done' },
      ],
    }))
    const backoff = wrapper.find('[data-testid="wfvz-gantt-backoff"]')
    expect(backoff.exists()).toBe(true)
    expect(backoff.attributes('data-generation')).toBe('1')
    expect(backoff.attributes('title')).toContain('退避重试等待')
  })

  it('跨代际中断空隙不产退避段（空隙保留可见）', () => {
    const wrapper = mountGantt(segments({
      attemptSegments: [
        { taskIndex: 0, generation: 1, attempt: 1, startTs: T0, endTs: T0 + 100, state: 'failed' },
        { taskIndex: 0, generation: 2, attempt: 1, startTs: T0 + 5_000, endTs: T0 + 6_000, state: 'done' },
      ],
    }))
    expect(wrapper.find('[data-testid="wfvz-gantt-backoff"]').exists()).toBe(false)
  })

  it('phase 色带渲染；重放空段（emptyReplay）不绘制', () => {
    const wrapper = mountGantt(segments({
      phaseBands: [
        { phase: 'real', startTs: T0, endTs: T0 + 500, emptyReplay: false, state: 'settled' },
        { phase: 'ghost', startTs: T0 + 600, endTs: T0 + 700, emptyReplay: true, state: 'settled' },
      ],
    }))
    expect(wrapper.find('[data-testid="wfvz-gantt-band-real"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="wfvz-gantt-band-ghost"]').exists()).toBe(false)
  })

  it('纯脚本 phase 色带带斜纹标注（scriptOnly → data-script-only）', () => {
    const wrapper = mountGantt(segments({
      phaseBands: [{ phase: 'gate', startTs: T0, endTs: T0 + 500, emptyReplay: false, state: 'settled' }],
      phaseCards: [{ phase: 'gate', startTs: T0, endTs: T0 + 500, turnCount: 1, state: 'settled', scriptOnly: true }],
    }))
    const band = wrapper.find('[data-testid="wfvz-gantt-band-gate"]')
    expect(band.attributes('data-script-only')).toBe('true')
  })

  it('运行中游标随 nowMs 推进（nowMs 参与时间域）', () => {
    const wrapper = mountGantt(segments({
      attemptSegments: [
        { taskIndex: 0, generation: 1, attempt: 1, startTs: T0, endTs: T0 + 1_000, state: 'running' },
      ],
    }), { runStatus: 'running', nowMs: T0 + 2_000 })
    const cursor = wrapper.find('[data-testid="wfvz-gantt-cursor"]')
    expect(cursor.exists()).toBe(true)
    expect(cursor.attributes('data-frozen')).toBeUndefined()
    // 运行中段带全局 keyframes 脉冲类（style.css wfvz-gantt-pulse）；未停止（无 data-stopped）
    const seg = wrapper.find('[data-testid="wfvz-gantt-seg"]')
    expect(seg.classes().join(' ')).toContain('wfvz-gantt-pulse')
    expect(seg.attributes('data-stopped')).toBeUndefined()
  })

  it('run 停止（interrupted）：游标冻结于最后事件 ts（data-frozen）', () => {
    const wrapper = mountGantt(segments({
      attemptSegments: [
        { taskIndex: 0, generation: 1, attempt: 1, startTs: T0, endTs: T0 + 1_000, state: 'running' },
      ],
    }), { runStatus: 'interrupted', nowMs: T0 + 999_999 })
    const cursor = wrapper.find('[data-testid="wfvz-gantt-cursor"]')
    expect(cursor.attributes('data-frozen')).toBe('true')
    // 冻结位置 = 最后事件 ts（T0+1000），与注入的 nowMs 无关——停走语义。
    // 域 = [T0, T0+1000] 外扩 2%：pct(T0+1000) = 1020/1040 ≈ 98.08
    expect(parseFloat((cursor.element as HTMLElement).style.left)).toBeCloseTo(98.08, 0)
  })

  it('run 停止（done+failed 终局）：未收束段不脉冲、着色失败色系（D9 停止着色）', () => {
    const wrapper = mountGantt(segments({
      attemptSegments: [
        { taskIndex: 0, generation: 1, attempt: 1, startTs: T0, endTs: T0 + 1_000, state: 'running' },
      ],
    }), { runStatus: 'done', runOutcome: 'failed' })
    const seg = wrapper.find('[data-testid="wfvz-gantt-seg"]')
    expect(seg.attributes('data-stopped')).toBe('true')
    // 失败色系着色（bg-danger）且不脉冲（无 wfvz-gantt-pulse 动画类）
    expect(seg.classes().join(' ')).toContain('bg-danger')
    expect(seg.classes().join(' ')).not.toContain('wfvz-gantt-pulse')
  })

  it('run 停止（done+cancelled 终局）：未收束段着色中性暗（tray-tone 同语义同色）', () => {
    const wrapper = mountGantt(segments({
      attemptSegments: [
        { taskIndex: 0, generation: 1, attempt: 1, startTs: T0, endTs: T0 + 1_000, state: 'running' },
      ],
    }), { runStatus: 'done', runOutcome: 'cancelled' })
    const seg = wrapper.find('[data-testid="wfvz-gantt-seg"]')
    expect(seg.classes().join(' ')).toContain('bg-neutral-dim')
    expect(seg.attributes('data-stopped')).toBe('true')
  })

  it('callLabels 提供时行标签显示 agent 名（用户可见），缺省显示 #taskIndex', () => {
    const segs = segments({
      attemptSegments: [
        { taskIndex: 3, generation: 1, attempt: 1, startTs: T0, endTs: T0 + 100, state: 'done' },
      ],
    })
    const withLabels = mountGantt(segs, { callLabels: { 3: 'reviewer-sec' } })
    expect(withLabels.find('[data-testid="wfvz-gantt-row-3"]').text()).toContain('reviewer-sec')
    const withoutLabels = mountGantt(segs)
    expect(withoutLabels.find('[data-testid="wfvz-gantt-row-3"]').text()).toContain('#3')
  })

  it('分段全空：空态文案（无时间线数据）', () => {
    const wrapper = mountGantt(segments())
    expect(wrapper.find('[data-testid="wfvz-gantt-empty"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="wfvz-gantt-empty"]').text()).toContain('暂无时间线数据')
  })

  it('时间轴刻度渲染（用户可见相对时长标签）', () => {
    const wrapper = mountGantt(segments({
      attemptSegments: [
        { taskIndex: 0, generation: 1, attempt: 1, startTs: T0, endTs: T0 + 60_000, state: 'done' },
      ],
    }))
    expect(wrapper.find('[data-testid="wfvz-gantt-axis"]').exists()).toBe(true)
    expect(wrapper.findAll('[data-testid="wfvz-gantt-tick"]').length).toBeGreaterThan(0)
  })
})
})

// ═══════════ 来源节：canvas2/derive-runtime-canvas（test-growth 文件数并簇） ═══════════

describe('deriveRuntimeCanvas（B12 双层画布派生）', () => {
  function call(over: Partial<WorkflowAgentCall> & { id: number }): WorkflowAgentCall {
    return {
      agent: `member-${over.id}`,
      status: 'done',
      startedAt: '2026-12-12T00:00:00.000Z',
      inputTokens: 10,
      outputTokens: 5,
      ...over,
    }
  }

  /** 两轮 Review/Aggregate/Fix 形态的骨架（agent 点全部 loopNest>0 phase=null）。 */
  function cycleSkeleton(): VizSkeleton {
    return {
      callSites: [
        { callSiteId: 1, kind: 'phase', line: 2, column: 1, nameExpr: '"Review"', phase: null, loopNest: 1, dynamicName: false },
        { callSiteId: 2, kind: 'agent', line: 5, column: 3, nameExpr: '"reviewer-r" + r', phase: null, loopNest: 1, dynamicName: true },
        { callSiteId: 3, kind: 'agent', line: 9, column: 3, nameExpr: '"aggregator-r" + r', phase: null, loopNest: 1, dynamicName: true },
        { callSiteId: 4, kind: 'agent', line: 13, column: 5, nameExpr: 'opts', phase: null, loopNest: 1, dynamicName: true },
      ],
      phases: ['Review', 'Aggregate', 'Fix'],
      declaredPhases: ['Review', 'Aggregate', 'Fix'],
      parsed: true,
    }
  }

  function cycleRunView(): CanvasRunView {
    const base = Date.parse('2026-12-12T00:00:00.000Z')
    const iso = (offset: number) => new Date(base + offset).toISOString()
    return {
      status: 'done',
      usedTokens: 120,
      outcome: 'done',
      phases: [
        { phase: 'Review', startedAt: base },
        { phase: 'Aggregate', startedAt: base + 100 },
        { phase: 'Fix', startedAt: base + 200 },
        { phase: 'Review', startedAt: base + 300 },
        { phase: 'Aggregate', startedAt: base + 400 },
      ],
      agentCalls: [
        call({ id: 0, phase: 'Review', startedAt: iso(10), completedAt: iso(90), callSite: { line: 5, column: 3 } }),
        call({ id: 1, phase: 'Aggregate', startedAt: iso(110), completedAt: iso(190), callSite: { line: 9, column: 3 } }),
        call({ id: 2, phase: 'Fix', startedAt: iso(210), completedAt: iso(290), callSite: { line: 13, column: 5 } }),
        call({ id: 3, phase: 'Review', startedAt: iso(310), completedAt: iso(390), callSite: { line: 5, column: 3 } }),
        call({ id: 4, phase: 'Aggregate', startedAt: iso(410), completedAt: iso(490), callSite: { line: 9, column: 3 } }),
      ],
    }
  }

  it('Cycle re-encounter 切分：R/A/F/R/A → 2 泳道 5 列；列实例按时间窗不窜列', () => {
    const canvas = deriveRuntimeCanvas(cycleRunView(), cycleSkeleton())
    expect(canvas.cycles).toHaveLength(2)
    expect(canvas.cycles[0]?.columns.map((c) => c.phase)).toEqual(['Review', 'Aggregate', 'Fix'])
    expect(canvas.cycles[1]?.columns.map((c) => c.phase)).toEqual(['Review', 'Aggregate'])
    // 列 1（cycle1 Review）只挂实例 0；cycle2 Review 只挂实例 3
    expect(canvas.cycles[0]?.columns[0]?.cards.flatMap((c) => c.instances.map((i) => i.stepIndex))).toEqual([0])
    expect(canvas.cycles[1]?.columns[0]?.cards.flatMap((c) => c.instances.map((i) => i.stepIndex))).toEqual([3])
    // Fix 列只在 cycle 1 出现（无 cycle2 Fix 列——末轮无后续 phase.entered）
    expect(canvas.cycles[1]?.columns.some((c) => c.phase === 'Fix')).toBe(false)
  })

  it('跨阶段调用点：同坐标卡在两列各一张、实例不复制', () => {
    const canvas = deriveRuntimeCanvas(cycleRunView(), cycleSkeleton())
    const site5 = [canvas.cycles[0], canvas.cycles[1]]
      .flatMap((c) => c?.columns ?? [])
      .map((col) => col.cards.filter((card) => card.site.callSiteId === 2))
    expect(site5.flat()).toHaveLength(2)
    const bound = site5.flat().flatMap((card) => card.instances.map((i) => i.stepIndex))
    expect(bound).toEqual([0, 3])
    expect(new Set(bound).size).toBe(bound.length)
  })

  it('列内序 = 实例 stepIndex 升序；未归属实例显式分组', () => {
    const view = cycleRunView()
    // 同列多实例（并行两步）+ 一条无坐标实例（未归属）
    const base = Date.parse('2026-12-12T00:00:00.000Z')
    view.phases = [{ phase: 'Review', startedAt: base }]
    view.agentCalls = [
      call({ id: 1, startedAt: new Date(base + 10).toISOString(), callSite: { line: 5, column: 3 } }),
      call({ id: 0, startedAt: new Date(base + 5).toISOString(), callSite: { line: 5, column: 3 } }),
      call({ id: 2, startedAt: new Date(base + 20).toISOString() }),
    ]
    const canvas = deriveRuntimeCanvas(view, cycleSkeleton())
    const card = canvas.cycles[0]?.columns[0]?.cards.find((c) => c.site.callSiteId === 2)
    expect(card?.instances.map((i) => i.stepIndex)).toEqual([0, 1])
    expect(canvas.unattributed.map((i) => i.stepIndex)).toEqual([2])
  })

  it('扇出组：同卡时间重叠连续段 → 并发数与组 token；错峰不成组', () => {
    const view = cycleRunView()
    const base = Date.parse('2026-12-12T00:00:00.000Z')
    view.phases = [{ phase: 'Review', startedAt: base }]
    view.agentCalls = [
      call({ id: 0, startedAt: new Date(base).toISOString(), completedAt: new Date(base + 100).toISOString(), callSite: { line: 5, column: 3 } }),
      call({ id: 1, startedAt: new Date(base + 10).toISOString(), completedAt: new Date(base + 120).toISOString(), callSite: { line: 5, column: 3 } }),
      call({ id: 2, startedAt: new Date(base + 500).toISOString(), completedAt: new Date(base + 600).toISOString(), callSite: { line: 5, column: 3 } }),
    ]
    const canvas = deriveRuntimeCanvas(view, cycleSkeleton())
    const card = canvas.cycles[0]?.columns[0]?.cards.find((c) => c.site.callSiteId === 2)
    expect(card?.fanoutGroups).toHaveLength(1)
    expect(card?.fanoutGroups[0]?.concurrency).toBe(2)
    expect(card?.fanoutGroups[0]?.totalTokens).toBe(30)
  })

  it('开跑前（零 occurrence）：declaredPhases 列 + 待触发卡（可读名；零 L:col）', () => {
    const view: CanvasRunView = { status: 'running', agentCalls: [], usedTokens: 0 }
    const canvas = deriveRuntimeCanvas(view, cycleSkeleton())
    expect(canvas.cycles).toHaveLength(1)
    expect(canvas.cycles[0]?.columns.map((c) => c.phase)).toEqual(['Review', 'Aggregate', 'Fix'])
    const reviewCards = canvas.cycles[0]?.columns[0]?.cards ?? []
    expect(reviewCards).toHaveLength(0) // 骨架点全 phase=null（跨阶段）——零实例不渲染
    // 待触发形态由静态 phase 段专属点承载：换固定 phase 骨架验证（loopNest>0 不再影响归属）
    const fixed: VizSkeleton = {
      ...cycleSkeleton(),
      callSites: [
        { callSiteId: 1, kind: 'agent', line: 111, column: 45, nameExpr: 'c', phase: 'prep', loopNest: 2, dynamicName: true },
      ],
      phases: ['prep'],
      declaredPhases: ['prep'],
    }
    const canvas2 = deriveRuntimeCanvas(view, fixed)
    const card = canvas2.cycles[0]?.columns[0]?.cards[0]
    expect(card?.pending).toBe(true)
    expect(card?.title).toBe('c')
    expect(card?.site.loopNest).toBe(2)
    expect(JSON.stringify(canvas2)).not.toMatch(/L\d+:\d+/)
  })

  it('卡名可读化降级：helper 转发 / 字面量 / 模板串 / 拼接链 / 复杂表达式，全卡零 * 零 L:col', () => {
    const view: CanvasRunView = { status: 'running', agentCalls: [], usedTokens: 0 }
    const skeleton: VizSkeleton = {
      callSites: [
        { callSiteId: 1, kind: 'agent', line: 3, column: 3, nameExpr: '"aggregate"', phase: 'Aggregate', loopNest: 2, dynamicName: false },
        { callSiteId: 2, kind: 'agent', line: 6, column: 5, nameExpr: 'call', phase: 'Aggregate', loopNest: 0, dynamicName: true, helperOf: 'failFastAgent' },
        { callSiteId: 3, kind: 'agent', line: 9, column: 3, nameExpr: '`' + '${slug}-task-${index}' + '`', phase: 'Build', loopNest: 0, dynamicName: true },
        { callSiteId: 4, kind: 'agent', line: 12, column: 3, nameExpr: '"commit-env-fix-b" + batchIndex + "-r" + round', phase: 'Fix', loopNest: 2, dynamicName: true },
        { callSiteId: 5, kind: 'agent', line: 15, column: 3, nameExpr: 'a.b ? x(y) : z', phase: 'Fix', loopNest: 2, dynamicName: true },
      ],
      phases: ['Aggregate', 'Build', 'Fix'],
      declaredPhases: ['Aggregate', 'Build', 'Fix'],
      parsed: true,
    }
    const canvas = deriveRuntimeCanvas(view, skeleton)
    const titles = canvas.cycles[0]?.columns.flatMap((col) => col.cards.map((card) => card.title)) ?? []
    expect(titles).toContain('aggregate')
    expect(titles).toContain('failFastAgent · 转发')
    expect(titles).toContain('{slug}-task-{index}')
    expect(titles).toContain('commit-env-fix-b{batchIndex}-r{round}')
    expect(titles).toContain('调用点 #5')
    const allText = JSON.stringify(canvas)
    expect(allText).not.toContain('*')
    expect(allText).not.toMatch(/L\d+:\d+/)
  })

  it('运行期列：phase 段专属点不再被 loopNest 过滤（RFL 形态开跑前 Aggregate/Fix 列非空）', () => {
    const view: CanvasRunView = { status: 'running', agentCalls: [], usedTokens: 0 }
    const skeleton: VizSkeleton = {
      callSites: [
        { callSiteId: 1, kind: 'agent', line: 5, column: 3, nameExpr: '"reviewer" + r', phase: null, loopNest: 0, dynamicName: true, helperOf: 'failFastAgent' },
        { callSiteId: 2, kind: 'agent', line: 9, column: 3, nameExpr: '"aggregate"', phase: 'Aggregate', loopNest: 2, dynamicName: false },
        { callSiteId: 3, kind: 'agent', line: 13, column: 5, nameExpr: '"commit-env-fix-b" + batchIndex', phase: 'Fix', loopNest: 2, dynamicName: true },
      ],
      phases: ['Review', 'Aggregate', 'Fix'],
      declaredPhases: [],
      parsed: true,
    }
    const canvas = deriveRuntimeCanvas(view, skeleton)
    const cols = canvas.cycles[0]?.columns ?? []
    expect(cols.find((c) => c.phase === 'Review')?.cards).toHaveLength(0) // 跨阶段点零执行不渲染
    expect(cols.find((c) => c.phase === 'Aggregate')?.cards.map((c) => c.title)).toEqual(['aggregate'])
    expect(cols.find((c) => c.phase === 'Fix')?.cards.map((c) => c.title)).toEqual(['commit-env-fix-b{batchIndex}'])
  })

  it('骨架不可用：parsed:false → 纯运行态退化列 + parseError 透出（零伪造静态点）', () => {
    const view = cycleRunView()
    const broken: VizSkeleton = { ...cycleSkeleton(), parsed: false, parseError: 'Unexpected token (3:7)' }
    const canvas = deriveRuntimeCanvas(view, broken)
    expect(canvas.skeletonParsed).toBe(false)
    expect(canvas.skeletonError).toBe('Unexpected token (3:7)')
    expect(canvas.cycles[0]?.columns[0]?.cards[0]?.site.callSiteId).toBe(-1)
    expect(canvas.cycles[0]?.columns[0]?.cards[0]?.instances.map((i) => i.stepIndex)).toEqual([0])
    expect(canvas.unattributed).toHaveLength(0)
  })

  it('token 三级：实例 < 本轮最大 < 整 Run', () => {
    const canvas = deriveRuntimeCanvas(cycleRunView(), cycleSkeleton())
    const maxInstance = Math.max(
      ...canvas.cycles.flatMap((c) => c.columns.flatMap((col) => col.cards.flatMap((card) => card.instances.map((i) => (i.call.inputTokens ?? 0) + (i.call.outputTokens ?? 0))))),
    )
    const maxCycle = Math.max(...canvas.cycles.map((c) => c.tokens))
    expect(maxInstance).toBe(15)
    expect(maxCycle).toBeGreaterThan(maxInstance)
    expect(canvas.totalTokens).toBe(120)
    expect(canvas.totalTokens).toBeGreaterThan(maxCycle)
  })

  it('isVizSkeleton：形状守卫拒斥脏数据（禁 as 的窄化入口）', () => {
    expect(isVizSkeleton({ parsed: true, callSites: [], phases: [], declaredPhases: [] })).toBe(true)
    expect(isVizSkeleton({ parsed: 'yes', callSites: [], phases: [], declaredPhases: [] })).toBe(false)
    expect(isVizSkeleton(null)).toBe(false)
    expect(isVizSkeleton({ parsed: true, callSites: [{ kind: 'other' }], phases: [], declaredPhases: [] })).toBe(false)
  })

  it('branch 声明 region：wire branchRegions 适配为 region 视图（taken 按绑定实例）', () => {
    const skeleton: VizSkeleton = {
      ...cycleSkeleton(),
      branchRegions: [
        {
          branchId: 'branch-1',
          label: '并发汇聚声明',
          phase: null,
          loopNest: 0,
          entrySiteId: 2,
          joinSiteId: 3,
          arms: [
            { armId: 'arm-1', armSeq: 1, callSiteIds: [2] },
            { armId: 'arm-2', armSeq: 2, callSiteIds: [4] },
          ],
        },
      ],
    }
    const canvas = deriveRuntimeCanvas(cycleRunView(), skeleton)
    expect(canvas.branchRegions).toHaveLength(1)
    const view = canvas.branchRegions[0]!
    expect(view.label).toBe('并发汇聚声明')
    expect(view.linearBody).toBe(false)
    // 实例 0/3 绑坐标 line5col3 = callSiteId 2（arm-1 已走，两轮）；
    // 实例 2 绑 line13col5 = callSiteId 4（arm-2 已走一轮）——两侧都有运行证据
    expect(view.arms[0]).toMatchObject({ armId: 'arm-1', taken: true, takenCycles: [1, 2], instanceCount: 2 })
    expect(view.arms[1]).toMatchObject({ armId: 'arm-2', taken: true, takenCycles: [1], instanceCount: 1 })
  })

  it('branch 声明 region：旧 wire 无 branchRegions 字段仍派生（零声明空数组）', () => {
    const canvas = deriveRuntimeCanvas(cycleRunView(), cycleSkeleton())
    expect(canvas.branchRegions).toEqual([])
  })

  it('branch 声明 region：坏形态丢弃不伪造（branchId/label 空串、arms 非数组）', () => {
    const skeleton: VizSkeleton = {
      ...cycleSkeleton(),
      branchRegions: [
        { branchId: '', label: 'x', phase: null, loopNest: 0, arms: [] },
        { branchId: 'b2', label: '', phase: null, loopNest: 0, arms: [] },
        { branchId: 'b3', label: 'L', phase: null, loopNest: 0, arms: undefined as unknown as [] },
        { branchId: 'b4', label: '合法', phase: null, loopNest: 0, arms: [{ armId: 'body', armSeq: 1, callSiteIds: [2] }] },
      ],
    }
    const canvas = deriveRuntimeCanvas(cycleRunView(), skeleton)
    expect(canvas.branchRegions.map((r) => r.branchId)).toEqual(['b4'])
    expect(canvas.branchRegions[0]?.linearBody).toBe(true)
  })

  it('branch 声明 region：骨架不可解析时不产 region 视图（零否决权）', () => {
    const skeleton: VizSkeleton = {
      ...cycleSkeleton(),
      parsed: false,
      parseError: 'boom',
      branchRegions: [
        { branchId: 'branch-1', label: 'L', phase: null, loopNest: 0, arms: [{ armId: 'body', armSeq: 1, callSiteIds: [2] }] },
      ],
    }
    const canvas = deriveRuntimeCanvas(cycleRunView(), skeleton)
    expect(canvas.branchRegions).toEqual([])
    expect(canvas.skeletonParsed).toBe(false)
  })
})

// ═══════════ 来源节：canvas2/derive-canvas-edges（test-growth 文件数并簇） ═══════════

describe('deriveCanvasEdges（canvas2 连线拓扑派生）', () => {
  /** 构造静态卡（pending 待触发 / 实例数可调）。 */
  function card(callSiteId: number, instances = 0, loopNest = 0): CanvasCard {
    return {
      site: {
        callSiteId,
        kind: 'agent',
        line: callSiteId * 10,
        column: 3,
        nameExpr: `"agent-${callSiteId}"`,
        phase: null,
        loopNest,
        dynamicName: false,
      },
      title: `agent-${callSiteId}`,
      instances: Array.from({ length: instances }, (_, i) => ({
        step: { stepIndex: callSiteId * 10 + i, stepName: `m-${i}`, status: 'done' as const },
        call: { id: callSiteId * 10 + i, agent: `m-${i}`, status: 'done' as const },
        stepIndex: callSiteId * 10 + i,
        cycle: 1,
      })),
      fanoutGroups: [],
      pending: instances === 0,
    }
  }

  function column(occurrenceIndex: number, phase: string, cards: CanvasCard[], cycle = 1): CanvasColumn {
    return { phase, occurrenceIndex, cycle, cards, tokens: 0 }
  }

  function cycleOf(index: number, columns: CanvasColumn[]): CanvasCycle {
    return { index, columns, tokens: 0 }
  }

  function canvasOf(cycles: CanvasCycle[], unattributed = 0, instanceCount?: number): RuntimeCanvas {
    const bound = cycles.flatMap((c) => c.columns.flatMap((col) => col.cards.flatMap((card) => card.instances)))
    return {
      skeletonParsed: true,
      cycles,
      unattributed: Array.from({ length: unattributed }, (_, i) => ({
        step: { stepIndex: 9000 + i, stepName: `dyn-${i}`, status: 'done' as const },
        call: { id: 9000 + i, agent: `dyn-${i}`, status: 'done' as const },
        stepIndex: 9000 + i,
        cycle: 1,
      })),
      staticPhases: [],
      branchRegions: [],
      totalTokens: 0,
      instanceCount: instanceCount ?? bound.length + unattributed,
    }
  }

  it('泳道内链式前向边：同列 span=0、相邻列 span=1、顺序 = 列 occurrence × 卡源码序', () => {
    const canvas = canvasOf([
      cycleOf(1, [
        column(0, 'Review', [card(1, 1), card(2, 1)]),
        column(1, 'Aggregate', [card(3, 1)]),
      ]),
    ])
    const { edges } = deriveCanvasEdges(canvas)
    expect(edges.map((e) => `${e.kind}:${e.spanCols}`)).toEqual(['forward:0', 'forward:1'])
    expect(edges[0]?.from).toBe(nodeKey(1, 0, 1))
    expect(edges[0]?.to).toBe(nodeKey(1, 0, 2))
    expect(edges[1]?.from).toBe(nodeKey(1, 0, 2))
    expect(edges[1]?.to).toBe(nodeKey(1, 1, 3))
    expect(edges.every((e) => e.dashed === false && e.structure === false)).toBe(true)
  })

  it('跨 ≥2 列（空列夹层）：中间列零卡 → span=2（虚节点行判定）+ hasSkipLanes', () => {
    const canvas = canvasOf([
      cycleOf(1, [
        column(0, 'Review', [card(1)]),
        column(1, 'Audit', []), // 空列（声明但零调用点/零实例）
        column(2, 'Report', [card(2)]),
      ]),
    ])
    const derivation = deriveCanvasEdges(canvas)
    expect(derivation.edges).toHaveLength(1)
    expect(derivation.edges[0]?.spanCols).toBe(2)
    expect(derivation.hasSkipLanes).toBe(true)
  })

  it('汇流总线收编：任一端挂 ≥2 实例 → kind=bus（跨列）；同列不收编', () => {
    const canvas = canvasOf([
      cycleOf(1, [
        column(0, 'Review', [card(1, 2)]), // 源端 2 实例（循环同点双执行）
        column(1, 'Aggregate', [card(2)]),
        column(2, 'Fix', [card(3, 2), card(4)]), // 同列相邻不收编
      ]),
    ])
    const { edges } = deriveCanvasEdges(canvas)
    expect(edges.map((e) => e.kind)).toEqual(['bus', 'bus', 'forward'])
    expect(edges.filter((e) => e.kind === 'bus').every((e) => e.spanCols >= 1)).toBe(true)
  })

  it('同调用点跨列链位 → 弱化虚线（case 45）；退化聚合卡 callSiteId=-1 不误判', () => {
    const helper = card(9)
    const canvas = canvasOf([
      cycleOf(1, [
        column(0, 'Review', [card(1), helper]),
        column(1, 'Fix', [card(2), card(9)]), // 同点 9 在两列各一卡
      ]),
    ])
    const { edges } = deriveCanvasEdges(canvas)
    const helperEdges = edges.filter((e) => e.from.endsWith(':9') || e.to.endsWith(':9'))
    expect(helperEdges.some((e) => e.dashed)).toBe(false) // 链位 1→9、9→2、2→9'——9 与 9' 不相邻
    // 相邻同点形态：单卡列 A(9) → 单卡列 B(9)
    const degenerate = canvasOf([
      cycleOf(1, [column(0, 'Review', [card(9)]), column(1, 'Fix', [card(9)])]),
    ])
    const dashedEdge = deriveCanvasEdges(degenerate).edges[0]
    expect(dashedEdge?.dashed).toBe(true)
    // 退化聚合卡（callSiteId=-1）相邻不误判 dashed
    const aggregated: CanvasCard = { ...card(-1), site: { ...card(-1).site, callSiteId: -1 } }
    const degraded = canvasOf([
      cycleOf(1, [column(0, 'Review', [aggregated]), column(1, 'Fix', [{ ...aggregated }])]),
    ])
    expect(deriveCanvasEdges(degraded).edges[0]?.dashed).toBe(false)
  })

  it('两端全待触发 → 结构边（case 57 muted 静态顺序）；任一端有实例 → 普通边', () => {
    const prerun = canvasOf([
      cycleOf(1, [column(0, 'prep', [card(1)]), column(1, 'report', [card(2)])]),
    ])
    const edges = deriveCanvasEdges(prerun).edges
    expect(edges).toHaveLength(1)
    expect(edges[0]?.structure).toBe(true)
    const runtime = canvasOf([
      cycleOf(1, [column(0, 'prep', [card(1, 1)]), column(1, 'report', [card(2)])]),
    ])
    expect(deriveCanvasEdges(runtime).edges[0]?.structure).toBe(false)
  })

  it('回边：非末轮泳道「末卡→首卡」；末轮不画（收敛标注）；单卡泳道退化为自环', () => {
    const canvas = canvasOf([
      cycleOf(1, [column(0, 'Review', [card(1)]), column(1, 'Fix', [card(2)])]),
      cycleOf(2, [column(3, 'Review', [card(1)]), column(4, 'Fix', [card(2)])]),
    ])
    const derivation = deriveCanvasEdges(canvas)
    const back = derivation.edges.find((e) => e.kind === 'back')
    expect(back?.lane).toBe(1)
    expect(back?.from).toBe(nodeKey(1, 1, 2))
    expect(back?.to).toBe(nodeKey(1, 0, 1))
    expect(derivation.backLanesByCycle).toEqual({ 1: 1 })
    expect(derivation.convergedCycleIndex).toBe(2)
    // 单卡泳道回环 → 自环
    const self = canvasOf([
      cycleOf(1, [column(0, 'loop', [card(1)])]),
      cycleOf(2, [column(1, 'loop', [card(1)])]),
    ])
    const selfDerivation = deriveCanvasEdges(self)
    expect(selfDerivation.edges.find((e) => e.kind === 'self')).toBeDefined()
    expect(selfDerivation.edges.some((e) => e.kind === 'back')).toBe(false)
    // 单泳道：无回边、无收敛标注、零边（单卡最小图）
    const single = canvasOf([cycleOf(1, [column(0, 'solo', [card(1)])])])
    const singleDerivation = deriveCanvasEdges(single)
    expect(singleDerivation.edges).toHaveLength(0)
    expect(singleDerivation.convergedCycleIndex).toBeNull()
  })

  it('未归属占比：> 50% 阈值判定；分母含绑定实例', () => {
    const canvas = canvasOf([cycleOf(1, [column(0, 'solo', [card(1, 1)])])], 2)
    expect(deriveCanvasEdges(canvas).unattributedRatio).toBeCloseTo(2 / 3)
    expect(deriveCanvasEdges(canvas).unattributedRatio > UNATTRIBUTED_SPAN_THRESHOLD).toBe(true)
    expect(deriveCanvasEdges(canvasOf([cycleOf(1, [column(0, 'solo', [card(1, 3)])])], 1)).unattributedRatio).toBeCloseTo(0.25)
    expect(deriveCanvasEdges(canvasOf([cycleOf(1, [column(0, 'solo', [])])])).unattributedRatio).toBe(0)
  })

  it('派生文本契约：通道标注/收敛标注零 * 零 L:col；泳道垫高换算', () => {
    expect(backChannelLabel(1)).toBe('回边通道 · Cycle 1')
    expect(CONVERGED_EXIT_LABEL).toBe('收敛退出')
    for (const text of [backChannelLabel(2), CONVERGED_EXIT_LABEL]) {
      expect(text.includes('*')).toBe(false)
      expect(/L\d+:\d+/.test(text)).toBe(false)
    }
    expect(laneReservedBottom(0)).toBe(0)
    expect(laneReservedBottom(1)).toBeGreaterThan(laneReservedBottom(0))
    expect(laneReservedBottom(2)).toBeGreaterThan(laneReservedBottom(1))
  })

  it('端到端衔接：deriveRuntimeCanvas 真实派生产物 → 两轮 R/A/F 泳道连线（回边 + 总线 + 收敛）', () => {
    const skeleton: VizSkeleton = {
      callSites: [
        { callSiteId: 1, kind: 'agent', line: 5, column: 3, nameExpr: '"reviewer"', phase: 'Review', loopNest: 1, dynamicName: false },
        { callSiteId: 2, kind: 'agent', line: 9, column: 3, nameExpr: '"aggregator"', phase: 'Aggregate', loopNest: 1, dynamicName: false },
        { callSiteId: 3, kind: 'agent', line: 13, column: 5, nameExpr: '"fixer"', phase: 'Fix', loopNest: 1, dynamicName: false },
      ],
      phases: ['Review', 'Aggregate', 'Fix'],
      declaredPhases: ['Review', 'Aggregate', 'Fix'],
      parsed: true,
    }
    const base = Date.parse('2026-12-12T00:00:00.000Z')
    const view: CanvasRunView = {
      status: 'done',
      usedTokens: 30,
      phases: [
        { phase: 'Review', startedAt: base },
        { phase: 'Aggregate', startedAt: base + 100 },
        { phase: 'Fix', startedAt: base + 200 },
        { phase: 'Review', startedAt: base + 300 },
        { phase: 'Aggregate', startedAt: base + 400 },
      ],
      agentCalls: [
        { id: 0, agent: 'reviewer-1', status: 'done', startedAt: new Date(base + 10).toISOString(), callSite: { line: 5, column: 3 } },
        { id: 1, agent: 'aggregator-1', status: 'done', startedAt: new Date(base + 110).toISOString(), callSite: { line: 9, column: 3 } },
        { id: 2, agent: 'aggregator-2', status: 'done', startedAt: new Date(base + 115).toISOString(), callSite: { line: 9, column: 3 } },
        { id: 3, agent: 'fixer-1', status: 'done', startedAt: new Date(base + 210).toISOString(), callSite: { line: 13, column: 5 } },
        { id: 4, agent: 'reviewer-2', status: 'done', startedAt: new Date(base + 310).toISOString(), callSite: { line: 5, column: 3 } },
        { id: 5, agent: 'aggregator-3', status: 'done', startedAt: new Date(base + 410).toISOString(), callSite: { line: 9, column: 3 } },
      ],
    }
    const derivation = deriveCanvasEdges(deriveRuntimeCanvas(view, skeleton))
    // cycle1 链：reviewer→aggregator(2 实例 → bus)→fixer（bus）；回边 fixer→reviewer
    const cycle1 = derivation.edges.filter((e) => e.lane === 1)
    expect(cycle1.map((e) => e.kind)).toEqual(['bus', 'bus', 'back'])
    expect(cycle1[2]?.from).toBe(nodeKey(1, 2, 3))
    expect(cycle1[2]?.to).toBe(nodeKey(1, 0, 1))
    // cycle2 链：reviewer→aggregator（末轮无回边）
    const cycle2 = derivation.edges.filter((e) => e.lane === 2)
    expect(cycle2.map((e) => e.kind)).toEqual(['forward'])
    expect(derivation.convergedCycleIndex).toBe(2)
    expect(derivation.hasSkipLanes).toBe(false)
  })
})

// ═══════════ 来源节：canvas2/edge-geometry（test-growth 文件数并簇） ═══════════

describe('edge-geometry（连线几何路由）', () => {
  /** 构造几何节点（x/y/w/h + 成员行中心；headY = y + 15）。 */
  function node(key: string, x: number, y: number, w = 200, h = 60, memberRows?: number[]): GeoNode {
    return { key, x, y, w, h, headY: y + 15, memberRows: memberRows ?? [y + 15], loopNest: 0, pending: false }
  }

  function edge(partial: Partial<GeoEdge> & { id: string; from: string; to: string }): GeoEdge {
    return {
      kind: 'forward',
      spanCols: 1,
      lane: 1,
      dashed: false,
      structure: false,
      loopNest: 0,
      ...partial,
    }
  }

  /** path data 的指令序列（M/H/V 拆词；trim 掉指令间空格残留）。 */
  function commands(d: string): string[] {
    return (d.match(/[MHV][^MHV]*/g) ?? []).map((s) => s.trim())
  }

  it('同列右细道：源下四分位出 → 右车道（base + 6×laneIndex）→ 目标头行中心入（目标右缘）', () => {
    const a = node('a', 100, 200, 200, 80)
    const b = node('b', 100, 320, 200, 60)
    const result = routeEdges({ a, b }, [edge({ id: 'e0', from: 'a', to: 'b', spanCols: 0 })], {})
    expect(result.routed).toHaveLength(1)
    const d = result.routed[0]?.d ?? ''
    // M 起点在源右缘、y 为下四分位（200 + max(33, 60) = 260）
    expect(d.startsWith('M300,260')).toBe(true)
    // 车道 x = 右缘 + 10；终点回到目标右缘、y = 目标头行中心
    expect(d).toContain(`H${300 + 10}`)
    expect(d.endsWith(`H300`)).toBe(true)
    expect(d).toContain('V335')
  })

  it('相邻列走廊：竖线 x = 两卡间距中点，目标左缘入（case 34）', () => {
    const a = node('a', 100, 100)
    const b = node('b', 400, 100)
    const result = routeEdges({ a, b }, [edge({ id: 'e0', from: 'a', to: 'b' })], {})
    const d = result.routed[0]?.d ?? ''
    // sx = 300, tx = 400, via = 中点 350（区间 [312, 388] 内）
    expect(d).toBe('M300,115 H350 V115 H400')
  })

  it('走廊 clamp：间距过窄（< 2×12）时 via 回退裸中点，不产生倒置区间', () => {
    const a = node('a', 100, 100)
    const b = node('b', 330, 100) // gutter = 30
    const result = routeEdges({ a, b }, [edge({ id: 'e0', from: 'a', to: 'b' })], {})
    const d = result.routed[0]?.d ?? ''
    expect(d).toBe('M300,115 H315 V115 H330')
  })

  it('虚节点行（R-S1）：候选 = 横跨区间最高顶 − 16；净距不足逐级上移；同源列走廊错开', () => {
    const a1 = node('a1', 100, 100)
    const b1 = node('b1', 700, 100)
    const a2 = node('a2', 100, 300)
    const b2 = node('b2', 700, 300)
    const edges = [
      edge({ id: 's1', from: 'a1', to: 'b1', spanCols: 2 }),
      edge({ id: 's2', from: 'a2', to: 'b2', spanCols: 2 }),
    ]
    const result = routeEdges({ a1, b1, a2, b2 }, edges, {})
    expect(result.routed).toHaveLength(2)
    // 两条边横跨区间同为 [100,900] → 候选同为 84；第二条净距 < 10 → 上移至 74
    const d1 = result.routed[0]?.d ?? ''
    const d2 = result.routed[1]?.d ?? ''
    expect(d1).toContain(`V${100 - SKIP_LANE_TOP_GAP}`)
    expect(d2).toContain(`V${100 - SKIP_LANE_TOP_GAP - SKIP_LANE_MIN_CLEARANCE}`)
    // 路径形态：源端口出 → 走廊 xIn → 虚行 → 走廊 xOut → 目标端口 → 目标左缘
    expect(commands(d1)).toEqual([`M300,115`, `H${300 + SKIP_CORRIDOR_BASE}`, `V${100 - SKIP_LANE_TOP_GAP}`, `H${700 - SKIP_CORRIDOR_BASE}`, 'V115', 'H700'])
    // 同源列两条跨列边：走廊 x 按 +STEP 错开
    const closeEdges = [
      edge({ id: 'c1', from: 'a1', to: 'b1', spanCols: 2 }),
      edge({ id: 'c2', from: 'a2', to: 'b1', spanCols: 2 }),
    ]
    const closeResult = routeEdges({ a1, b1, a2, b2 }, closeEdges, {})
    const c2 = commands(closeResult.routed.find((r) => r.edge.id === 'c2')?.d ?? '')
    expect(c2[1]).toBe(`H${300 + SKIP_CORRIDOR_BASE + SKIP_CORRIDOR_STEP}`)
  })

  it('同源列密集交叉：候选净距不足 → 上移 10（demo R-S1），越顶出 padTop 兜底信号', () => {
    const a1 = node('a1', 100, 100)
    const a2 = node('a2', 100, 104) // 同列紧邻
    const b = node('b', 700, 100)
    const edges = [
      edge({ id: 's1', from: 'a1', to: 'b', spanCols: 2 }),
      edge({ id: 's2', from: 'a2', to: 'b', spanCols: 2 }),
    ]
    const result = routeEdges({ a1, a2, b }, edges, {})
    const ys = result.routed.map((r) => commands(r.d).find((c) => c.startsWith('V')) ?? '')
    // 第一条候选 84；第二条候选 88（84 与 88 净距 4 < 10 → 上移至 74）
    expect(ys[0]).toBe('V84')
    expect(ys[1]).toBe(`V${84 - SKIP_LANE_MIN_CLEARANCE}`)
    expect(result.padTop).toBe(0)
    // 越顶形态：节点贴 wrapper 顶（y=20 → 候选 4 < TOP_MIN 12）→ padTop = 8
    const top1 = node('t1', 100, 20)
    const top2 = node('t2', 700, 20)
    const topResult = routeEdges({ t1: top1, t2: top2 }, [edge({ id: 's', from: 't1', to: 't2', spanCols: 2 })], {})
    expect(topResult.padTop).toBe(SKIP_LANE_TOP_MIN - (20 - SKIP_LANE_TOP_GAP))
  })

  it('回边通道（R-B2）：通道 y = 泳道内容底 + 30；loopNest 降序占深道；垫高 = 基距 + 步距×(n−1) + 标注位', () => {
    const a = node('a', 100, 100, 200, 60) // 底 160
    const b = node('b', 400, 100, 200, 60)
    const c = node('c', 700, 100, 200, 60)
    const edges = [
      edge({ id: 'f1', from: 'a', to: 'b' }),
      edge({ id: 'f2', from: 'b', to: 'c' }),
      edge({ id: 'inner', kind: 'back', lane: 1, loopNest: 1, from: 'b', to: 'a' }),
      edge({ id: 'outer', kind: 'back', lane: 1, loopNest: 2, from: 'c', to: 'a' }),
    ]
    const result = routeEdges({ a, b, c }, edges, { 1: 160 })
    const backs = result.routed.filter((r) => r.edge.kind === 'back')
    expect(backs).toHaveLength(2)
    // 内层（loopNest 1）浅道：160 + 30；外层（loopNest 2）深道：160 + 30 + 24（case 47）
    const inner = backs.find((r) => r.edge.id === 'inner')
    const outer = backs.find((r) => r.edge.id === 'outer')
    expect(inner?.channel?.y).toBe(160 + BACK_CHANNEL_BASE_GAP)
    expect(outer?.channel?.y).toBe(160 + BACK_CHANNEL_BASE_GAP + BACK_CHANNEL_STEP)
    expect(result.lanePadBottom[1]).toBe(laneReservedBottom(2))
    // 通道标注文本契约
    expect(inner?.channel?.label).toBe(backChannelLabel(1))
    // 回边路径：底边中点出 → 通道 y → 目标底边中点入
    expect(commands(outer?.d ?? '')).toEqual(['M800,160', `V${160 + BACK_CHANNEL_BASE_GAP + BACK_CHANNEL_STEP}`, 'H200', 'V160'])
  })

  it('汇流总线（R-B1）：源 N 桩 → 源侧干线 → 主干 → 目标侧干线 → M 桩；汇流锚点 = 目标数 + 1；间隙紧张压缩干线偏移', () => {
    const a = node('a', 100, 100, 200, 90, [125, 147, 169]) // 3 成员行
    const b = node('b', 600, 100, 200, 60, [115, 137]) // 2 成员行
    const result = routeEdges({ a, b }, [edge({ id: 'bus1', from: 'a', to: 'b', kind: 'bus' })], {})
    expect(result.routed).toHaveLength(1)
    const r = result.routed[0]
    // 宽间隙（gutter 300 ≥ 2×22）→ 干线 = demo 常量 22：xIn = 322, xOut = 578
    expect(r?.d).toContain('H322')
    expect(r?.d).toContain('M322,125 V169') // 源侧干线
    expect(r?.d).toContain('M578,115 V137') // 目标侧干线
    expect(r?.d).toContain('M578,115 H600') // 目标成员短桩
    // 主干 y：源区间 [125,169] 与目标区间 [115,137] 重叠 [125,137] → 中点 131
    expect(r?.d).toContain('M322,131 H578')
    // 汇流锚点：源侧 1 + 目标侧 1
    expect(r?.junctions).toEqual([
      { x: 100 + 200 + BUS_TRUNK_INSET, y: 147 },
      { x: 600 - BUS_TRUNK_INSET, y: 131 },
    ])
    // 窄间隙（gutter 30）：干线偏移压缩（≥5，gutter×0.35 = 11）
    const c = node('c', 330, 100, 200, 60, [115])
    const narrow = routeEdges({ a, c }, [edge({ id: 'bus2', from: 'a', to: 'c', kind: 'bus' })], {})
    expect(narrow.routed[0]?.d).toContain('H311')
  })

  it('自环固定形态（case 39）：右缘头行带出 → 绕卡顶 → 顶边（右边 − 52）入', () => {
    const a = node('a', 100, 100)
    const result = routeEdges({ a }, [edge({ id: 'self1', from: 'a', to: 'a', kind: 'self', spanCols: 0 })], {})
    expect(commands(result.routed[0]?.d ?? '')).toEqual(['M300,115', 'H316', 'V76', 'H248', 'V100'])
  })

  it('全路由烟囱：缺节点边安全剔除；全部 d 串零 NaN 且以 M 开头', () => {
    const a = node('a', 100, 100)
    const b = node('b', 400, 100)
    const edges = [
      edge({ id: 'ok', from: 'a', to: 'b' }),
      edge({ id: 'ghost', from: 'a', to: 'missing', spanCols: 3 }),
      edge({ id: 'skip-ok', from: 'a', to: 'b', spanCols: 2 }),
    ]
    const result = routeEdges({ a, b }, edges, {})
    expect(result.routed.map((r) => r.edge.id).sort()).toEqual(['ok', 'skip-ok'])
    for (const r of result.routed) {
      expect(r.d.startsWith('M')).toBe(true)
      expect(r.d).not.toContain('NaN')
    }
  })

  it('声明边（fork）：同列路径消费 upper/lower 端口 + 产出标签锚点', () => {
    const entry = node('entry', 100, 200, 200, 80)
    const arm1 = node('arm1', 100, 340, 200, 60)
    const arm2 = node('arm2', 100, 460, 200, 60)
    const fork1 = edge({ id: 'f1', from: 'entry', to: 'arm1', spanCols: 0, fromPort: 'upper', toPort: 'mid', declaration: { branchId: 'branch-1', regionLabel: '并发声明', armId: 'arm-1', role: 'fork', taken: false } })
    const fork2 = edge({ id: 'f2', from: 'entry', to: 'arm2', spanCols: 0, fromPort: 'lower', toPort: 'mid', declaration: { branchId: 'branch-1', regionLabel: '并发声明', armId: 'arm-2', role: 'fork', taken: true } })
    const result = routeEdges({ entry, arm1, arm2 }, [fork1, fork2], {})
    expect(result.routed).toHaveLength(2)
    const [r1, r2] = result.routed as [typeof result.routed[number], typeof result.routed[number]]
    // fork1 从 upper 端口出（钳到头行带 min(headY, y+17) = y+15），fork2 从 lower 出（y+0.75h）
    const start = (d: string): number => Number(/M(\d+),(\d+)/.exec(d)?.[2])
    expect(start(r1.d)).toBe(Math.min(entry.y + 15, entry.y + 11 + 6))
    expect(start(r2.d)).toBe(entry.y + Math.round(entry.h * 0.75))
    // 标签锚点 = 两端点中点（端点 y 按端口函数取值；确定性、零测量）
    expect(r1.labelAnchor?.y).toBe(Math.round((Math.min(entry.y + 15, entry.y + 17) + arm1.y + 15) / 2))
    expect(r2.labelAnchor?.x).toBe(Math.round((entry.x + entry.w + arm2.x) / 2))
  })

  it('声明边（join）：跨列走廊消费 toPort，非声明边无标签锚点', () => {
    const src = node('src', 100, 200, 200, 60)
    const join = node('join', 420, 200, 200, 60)
    const joinEdge = edge({ id: 'j1', from: 'src', to: 'join', spanCols: 1, fromPort: 'mid', toPort: 'lower', declaration: { branchId: 'branch-1', regionLabel: '并发声明', armId: 'arm-1', role: 'join', taken: true } })
    const plain = edge({ id: 'p1', from: 'src', to: 'join', spanCols: 1 })
    const result = routeEdges({ src, join }, [joinEdge, plain], {})
    expect(result.routed).toHaveLength(2)
    const [rj, rp] = result.routed as [typeof result.routed[number], typeof result.routed[number]]
    // join 边落 lower 端口（y + 0.75h）：走廊路径的 V 段 = 目标端口 y
    const endY = (d: string): number => Number(/V(\d+)/.exec(d)?.[1])
    expect(endY(rj.d)).toBe(join.y + 45)
    expect(rp.labelAnchor).toBeUndefined()
  })
})

// ═══════════ 来源节：canvas2 组件（WorkflowVizCanvas / WorkflowVizEdges，黑盒 DOM） ═══════════

/** happy-dom 无布局：连线层按 getBoundingClientRect / scrollWidth 测量，零盒会让 SVG 恒不渲染。
 *  桩 = 每个元素一个非零盒（按测量序递增，列/卡自然错位），滚动尺寸非零。 */
function installLayoutStub(): () => void {
  let seq = 0
  const rectSpy = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const n = seq++
    const left = 40 + (n % 4) * 220
    const top = 40 + Math.floor(n / 4) * 260
    return { left, top, width: 180, height: 160, right: left + 180, bottom: top + 160, x: left, y: top, toJSON: () => ({}) } as DOMRect
  })
  const wSpy = vi.spyOn(Element.prototype, 'scrollWidth', 'get').mockReturnValue(1200)
  const hSpy = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(900)
  return () => { rectSpy.mockRestore(); wSpy.mockRestore(); hSpy.mockRestore() }
}

describe('WorkflowVizCanvas / WorkflowVizEdges 组件（黑盒 DOM；happy-dom 布局桩）', () => {
  const T0 = Date.parse('2026-12-12T00:00:00.000Z')
  const iso = (offset: number): string => new Date(T0 + offset).toISOString()
  function call(over: Partial<WorkflowAgentCall> & { id: number }): WorkflowAgentCall {
    return { agent: `member-${over.id}`, status: 'done', startedAt: iso(0), inputTokens: 10, outputTokens: 5, ...over }
  }
  /** Review → Aggregate(双实例) → Fix 两轮：前向边 + 汇流总线 + 回边通道 + 末轮收敛。 */
  const rafSkeleton: VizSkeleton = {
    callSites: [
      { callSiteId: 1, kind: 'agent', line: 5, column: 3, nameExpr: '"reviewer"', phase: 'Review', loopNest: 1, dynamicName: false },
      { callSiteId: 2, kind: 'agent', line: 9, column: 3, nameExpr: '"aggregator"', phase: 'Aggregate', loopNest: 1, dynamicName: false },
      { callSiteId: 3, kind: 'agent', line: 13, column: 5, nameExpr: '"fixer"', phase: 'Fix', loopNest: 1, dynamicName: false },
    ],
    phases: ['Review', 'Aggregate', 'Fix'],
    declaredPhases: ['Review', 'Aggregate', 'Fix'],
    parsed: true,
  }
  function rafRunView(over: WorkflowAgentCall[] = rafCalls()): CanvasRunView {
    return {
      status: 'done',
      usedTokens: 90,
      phases: [
        { phase: 'Review', startedAt: T0 },
        { phase: 'Aggregate', startedAt: T0 + 100 },
        { phase: 'Fix', startedAt: T0 + 200 },
        { phase: 'Review', startedAt: T0 + 300 },
        { phase: 'Aggregate', startedAt: T0 + 400 },
      ],
      agentCalls: over,
    }
  }
  function rafCalls(): WorkflowAgentCall[] {
    return [
      call({ id: 0, callSite: { line: 5, column: 3 } }),
      call({ id: 1, startedAt: iso(110), callSite: { line: 9, column: 3 } }),
      call({ id: 2, startedAt: iso(115), callSite: { line: 9, column: 3 } }),
      call({ id: 3, startedAt: iso(210), callSite: { line: 13, column: 5 } }),
      call({ id: 4, startedAt: iso(310), callSite: { line: 5, column: 3 } }),
      call({ id: 5, startedAt: iso(410), callSite: { line: 9, column: 3 } }),
    ]
  }

  let restoreLayout: (() => void) | undefined
  afterEach(() => {
    restoreLayout?.()
    restoreLayout = undefined
  })

  /** 挂载后落定微任务队列（连线层重测依赖布局的用例另用 vi.waitFor 等 SVG 出现）。 */
  async function settle(): Promise<void> {
    await flushPromises()
  }

  it('实例行：按卡挂载、状态 dot 同色语言、token 合计；点击上抛 openAgent（call 原样）', async () => {
    const wrapper = mount(WorkflowVizCanvas, {
      props: {
        run: rafRunView([
          call({ id: 0, status: 'failed', callSite: { line: 5, column: 3 } }),
          call({ id: 1, status: 'cancelled', startedAt: iso(110), callSite: { line: 9, column: 3 } }),
          call({ id: 2, status: 'running', startedAt: iso(115), callSite: { line: 9, column: 3 } }),
        ]),
        skeleton: rafSkeleton,
      },
    })
    await settle()
    const failed = wrapper.find('[data-testid="wfvz-instance-0"]')
    expect(failed.attributes('data-status')).toBe('failed')
    expect(failed.find('span[aria-hidden="true"]').classes()).toContain('bg-danger')
    expect(wrapper.find('[data-testid="wfvz-instance-1"] span[aria-hidden="true"]').classes()).toContain('bg-neutral-dim')
    expect(wrapper.find('[data-testid="wfvz-instance-2"] span[aria-hidden="true"]').classes()).toContain('bg-accent')
    expect(wrapper.find('[data-testid="wfvz-instance-0"] [data-testid="wfvz-instance-tokens"]').text()).toBe('15')
    await failed.trigger('click')
    const emittedOpen = wrapper.emitted('openAgent')
    expect(emittedOpen).toHaveLength(1)
    expect(emittedOpen?.[0]?.[0]).toMatchObject({ id: 0, status: 'failed' })
  })

  it('连线层：前向边 + 汇流总线 junction + 回边通道标注；末轮泳道收敛标注（用户可见文本零 * 零 L:col）', async () => {
    restoreLayout = installLayoutStub()
    const wrapper = mount(WorkflowVizCanvas, { props: { run: rafRunView(), skeleton: rafSkeleton } })
    await settle()
    const svg = wrapper.find('[data-testid="wfvz-edges"]')
    expect(svg.exists()).toBe(true)
    const kinds = wrapper.findAll('[data-testid="wfvz-edge"]').map((e) => e.attributes('data-kind'))
    expect(kinds).toContain('forward')
    expect(kinds).toContain('bus')
    expect(kinds).toContain('back')
    expect(wrapper.findAll('[data-testid="wfvz-bus-junction"]').length).toBeGreaterThan(0)
    const channelLabel = wrapper.find('[data-testid="wfvz-back-channel-label"]')
    expect(channelLabel.exists()).toBe(true)
    expect(channelLabel.text()).toBe(backChannelLabel(1))
    const converged = wrapper.find('[data-testid="wfvz-cycle-converged"]')
    expect(converged.text()).toBe(CONVERGED_EXIT_LABEL)
    for (const text of [channelLabel.text(), converged.text()]) {
      expect(text.includes('*')).toBe(false)
      expect(/L\d+:\d+/.test(text)).toBe(false)
    }
  })

  it('扇出组头：同卡时间重叠 ≥2 实例 → 并发数 + 组 token', async () => {
    const wrapper = mount(WorkflowVizCanvas, {
      props: {
        run: rafRunView([
          call({ id: 0, startedAt: iso(0), completedAt: iso(100), callSite: { line: 5, column: 3 } }),
          call({ id: 1, startedAt: iso(10), completedAt: iso(120), callSite: { line: 5, column: 3 } }),
        ]),
        skeleton: rafSkeleton,
      },
    })
    await settle()
    const group = wrapper.find('[data-testid="wfvz-fanout-group"]')
    expect(group.exists()).toBe(true)
    expect(group.attributes('data-concurrency')).toBe('2')
    expect(wrapper.find('[data-testid="wfvz-fanout-concurrency"]').text()).toContain('2')
  })

  it('开跑前：待触发卡可读名 + ↻ 标注；声明阶段零调用点列显空列兜底；无骨架无实例显画布空提示', async () => {
    const fixed: VizSkeleton = {
      callSites: [{ callSiteId: 1, kind: 'agent', line: 111, column: 45, nameExpr: '"prep-agent"', phase: 'prep', loopNest: 2, dynamicName: false }],
      phases: ['prep', 'report'],
      declaredPhases: ['prep', 'report'],
      parsed: true,
    }
    const wrapper = mount(WorkflowVizCanvas, { props: { run: { status: 'running', agentCalls: [], usedTokens: 0 }, skeleton: fixed } })
    await settle()
    const card = wrapper.find('[data-testid="wfvz-card-1"]')
    expect(card.attributes('data-pending')).toBe('true')
    expect(card.attributes('data-loop-nest')).toBe('2')
    expect(wrapper.find('[data-testid="wfvz-card-loop-marker"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="wfvz-card-pending-label"]').text().length).toBeGreaterThan(0)
    // report 列：声明但零调用点 → 空列兜底
    expect(wrapper.find('[data-testid="wfvz-column-report"] [data-testid="wfvz-column-empty"]').exists()).toBe(true)

    const empty = mount(WorkflowVizCanvas, { props: { run: { status: 'running', agentCalls: [], usedTokens: 0 }, skeleton: null } })
    await settle()
    expect(empty.find('[data-testid="wfvz-canvas-empty"]').exists()).toBe(true)
  })

  it('未归属实例显式分组：占比 ≤50% 右下角 / >50% 横跨底行；连线层画画布左锚虚线引导', async () => {
    const bound = call({ id: 0, callSite: { line: 5, column: 3 } })
    const boundAgain = call({ id: 2, startedAt: iso(110), callSite: { line: 9, column: 3 } })
    const unbound = call({ id: 1, startedAt: iso(10) })
    // 2 绑定 + 1 未归属 = 1/3 ≤ 50% → 右下角
    const corner = mount(WorkflowVizCanvas, { props: { run: rafRunView([bound, unbound, boundAgain]), skeleton: rafSkeleton } })
    await settle()
    expect(corner.find('[data-testid="wfvz-canvas-unattributed"]').attributes('data-span')).toBe('corner')
    expect(corner.findAll('[data-testid="wfvz-unattributed-item"]')).toHaveLength(1)
    expect(corner.find('[data-testid="wfvz-unattributed-item"] span[aria-hidden="true"]').classes()).toContain('bg-success')
    corner.unmount()

    // 1 绑定 + 2 未归属 = 2/3 > 50% → 横跨底行；连线层补画布左锚虚线引导（不连任何节点）
    restoreLayout = installLayoutStub()
    const full = mount(WorkflowVizCanvas, { props: { run: rafRunView([bound, unbound, call({ id: 3, startedAt: iso(20) })]), skeleton: rafSkeleton } })
    await vi.waitFor(() => { expect(full.find('[data-testid="wfvz-edges"]').exists()).toBe(true) })
    expect(full.find('[data-testid="wfvz-canvas-unattributed"]').attributes('data-span')).toBe('full')
    expect(full.find('[data-testid="wfvz-unattributed-lead"]').exists()).toBe(true)
    expect(full.find('[data-testid="wfvz-unattributed-anchor"]').exists()).toBe(true)
  })

  it('连线边线型：开跑前结构边 muted 实线（data-structure）；同调用点相邻列 → 弱化虚线候选边（dasharray + muted）', async () => {
    restoreLayout = installLayoutStub()
    // ① 开跑前：prep / report 两列各一张待触发卡 → 结构边（静态顺序）
    const prerun = mount(WorkflowVizCanvas, {
      props: {
        run: { status: 'running', agentCalls: [], usedTokens: 0 },
        skeleton: {
          callSites: [
            { callSiteId: 1, kind: 'agent', line: 5, column: 3, nameExpr: '"prep-agent"', phase: 'prep', loopNest: 0, dynamicName: false },
            { callSiteId: 2, kind: 'agent', line: 9, column: 3, nameExpr: '"report-agent"', phase: 'report', loopNest: 0, dynamicName: false },
          ],
          phases: ['prep', 'report'],
          declaredPhases: ['prep', 'report'],
          parsed: true,
        },
      },
    })
    await vi.waitFor(() => { expect(prerun.find('[data-testid="wfvz-edges"]').exists()).toBe(true) })
    const structureEdges = prerun.findAll('[data-testid="wfvz-edge"]')
    expect(structureEdges.length).toBeGreaterThan(0)
    expect(structureEdges.every((e) => e.attributes('data-structure') === 'true')).toBe(true)
    expect(structureEdges.every((e) => e.classes().includes('stroke-neutral-dim'))).toBe(true)
    prerun.unmount()

    // ② 同一跨阶段调用点在相邻两列各一张单实例卡 → dashed 候选边（muted 虚线）
    const helper: VizSkeleton = {
      callSites: [{ callSiteId: 7, kind: 'agent', line: 21, column: 3, nameExpr: '"helper"', phase: null, loopNest: 0, dynamicName: false }],
      phases: ['Review', 'Aggregate'],
      declaredPhases: ['Review', 'Aggregate'],
      parsed: true,
    }
    const dashed = mount(WorkflowVizCanvas, {
      props: {
        run: {
          status: 'running',
          usedTokens: 30,
          phases: [{ phase: 'Review', startedAt: T0 }, { phase: 'Aggregate', startedAt: T0 + 100 }],
          agentCalls: [
            call({ id: 0, callSite: { line: 21, column: 3 } }),
            call({ id: 1, startedAt: iso(110), callSite: { line: 21, column: 3 } }),
          ],
        },
        skeleton: helper,
      },
    })
    await vi.waitFor(() => { expect(dashed.findAll('[data-testid="wfvz-edge"]').length).toBeGreaterThan(0) })
    expect(dashed.findAll('[data-testid="wfvz-edge"]')).toHaveLength(1)
    const dashedEdge = dashed.find('[data-testid="wfvz-edge"]')
    expect(dashedEdge.attributes('stroke-dasharray')).toBe('5 4')
    expect(dashedEdge.classes()).toContain('stroke-neutral-mid')
    expect(dashedEdge.attributes('data-kind')).toBe('forward')
  })
})
