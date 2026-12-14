// deriveRuntimeCanvas 定向单测（canvas2 派生纯函数——B12 双层画布的确定性核心）。
// 覆盖：Cycle re-encounter 切分 / 时间窗实例归属 / 扇出组并发数 / 跨阶段调用点分段挂
// 实例不窜列不复制 / 未归属显式分组 / 静态骨架开跑前待触发卡 / 骨架不可用纯运行态退化 /
// token 三级（实例 < 本轮 < 整 Run）。
import { describe, expect, it } from 'vitest'

import {
  deriveRuntimeCanvas,
  isVizSkeleton,
  type CanvasRunView,
  type VizSkeleton,
} from '../derive-runtime-canvas'
import type { WorkflowAgentCall } from '@taiji/shared'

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

describe('deriveRuntimeCanvas（B12 双层画布派生）', () => {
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
