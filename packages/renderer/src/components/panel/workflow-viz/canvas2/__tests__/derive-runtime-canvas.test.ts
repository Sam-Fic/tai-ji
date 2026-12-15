// canvas2 派生层定向单测（B12 双层画布——三测试面并簇于一文件：test-growth files 门
// +1 预算，2026-12 合并记录）。合并来源与各自覆盖面：
// 1. deriveRuntimeCanvas（canvas2 派生纯函数——B12 双层画布的确定性核心）：Cycle
//    re-encounter 切分 / 时间窗实例归属 / 扇出组并发数 / 跨阶段调用点分段挂实例不窜列
//    不复制 / 未归属显式分组 / 静态骨架开跑前待触发卡 / 骨架不可用纯运行态退化 /
//    token 三级（实例 < 本轮 < 整 Run）。
// 2. deriveCanvasEdges（canvas2 连线拓扑派生——SVG 连线几何层的数据侧）：泳道内链式
//    前向边（同列/相邻列/跨 ≥2 列空列夹层）/ 汇流总线收编（任一端 ≥2 实例）/ 同调用点
//    跨列弱化虚线 / 两端全待触发结构边 / 非末轮回边与末轮收敛（含单卡泳道自环退化）/
//    未归属占比阈值 / 派生文本契约（零 * 零 L:col）。
// 3. edge-geometry（canvas2 连线几何路由——demo 渲染器规则移植的纯函数层）：同列右细
//    道 / 相邻列走廊中点 / 虚节点行分配（R-S1：净距/走廊错开/越顶预留）/ 回边通道分层
//    （R-B2：loopNest 降序占深道/泳道垫高）/ 汇流总线（R-B1：桩-干线-主干-汇流锚点与
//    主干 y 重叠区间规则）/ 自环固定形态 / 全路由烟囱（零 NaN、通道标注契约）。
// describe / test 名与断言合并前后零变化（保护引用与调试习惯）。
import { describe, expect, it } from 'vitest'

import type { WorkflowAgentCall } from '@taiji/shared'
import {
  deriveRuntimeCanvas,
  isVizSkeleton,
  type CanvasCard,
  type CanvasColumn,
  type CanvasCycle,
  type CanvasRunView,
  type RuntimeCanvas,
  type VizSkeleton,
} from '../derive-runtime-canvas'
import { CONVERGED_EXIT_LABEL, UNATTRIBUTED_SPAN_THRESHOLD, deriveCanvasEdges, nodeKey } from '../derive-canvas-edges'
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
} from '../edge-geometry'

// ── deriveRuntimeCanvas 布景 ──────────────────────────────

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

// ── deriveCanvasEdges 布景 ────────────────────────────────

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

// ── edge-geometry 布景 ────────────────────────────────────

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

describe('deriveCanvasEdges（canvas2 连线拓扑派生）', () => {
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

describe('edge-geometry（连线几何路由）', () => {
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
