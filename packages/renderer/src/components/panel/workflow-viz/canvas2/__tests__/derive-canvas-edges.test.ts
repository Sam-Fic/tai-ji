// deriveCanvasEdges 定向单测（canvas2 连线拓扑派生——SVG 连线几何层的数据侧）。
// 覆盖：泳道内链式前向边（同列/相邻列/跨 ≥2 列空列夹层）/ 汇流总线收编（任一端 ≥2
// 实例）/ 同调用点跨列弱化虚线 / 两端全待触发结构边 / 非末轮回边与末轮收敛（含单卡
// 泳道自环退化）/ 未归属占比阈值 / 派生文本契约（零 * 零 L:col）。
import { describe, expect, it } from 'vitest'

import { deriveRuntimeCanvas, type CanvasCard, type CanvasColumn, type CanvasCycle, type CanvasRunView, type RuntimeCanvas, type VizSkeleton } from '../derive-runtime-canvas'
import { CONVERGED_EXIT_LABEL, UNATTRIBUTED_SPAN_THRESHOLD, deriveCanvasEdges, nodeKey } from '../derive-canvas-edges'
import { backChannelLabel, laneReservedBottom } from '../edge-geometry'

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
