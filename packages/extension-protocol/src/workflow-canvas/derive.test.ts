// workflow-canvas 纯派生单测（共享包内直测中立输入路径——renderer 既有单测经适配层
// 覆盖时间窗/坐标兜底，本文件覆盖 journal 折叠产物的强归属键路径：phaseOccurrenceIndex
// 直配、callerPhases 开跑前归列、同列同名塌缩消除、I10 callSiteId 挂卡与未归属分组）。
//
// branch.test.ts 已并入本文件（test-growth files 门并簇，2026-12）：branch region 视图
// （声明拓扑 + I10 绑定证据合成）与 branch 声明拓扑边（fork/join 替换线性段）两个
// describe 原样搬入，test 名与断言零变化；其 forkSkeleton/canvasOf 布景函数随迁。
import { describe, expect, it } from 'vitest'

import { deriveWorkflowCanvas } from './derive.js'
import { CONVERGED_EXIT_LABEL, deriveCanvasEdges, nodeKey } from './edges.js'
import type { WorkflowCanvasBranchRegionInput, WorkflowCanvasDerivationInput, WorkflowCanvasStepInput } from './types.js'

function step(over: Partial<WorkflowCanvasStepInput> & { stepIndex: number }): WorkflowCanvasStepInput {
  return { stepName: `step-${over.stepIndex}`, status: 'done', ...over }
}

/** 两轮 Review/Aggregate/Fix 骨架：failFast 转发点（callerPhases）+ aggregate 同名双点。 */
function skeleton(): NonNullable<WorkflowCanvasDerivationInput['skeleton']> {
  return {
    parsed: true,
    phases: ['Review', 'Aggregate', 'Fix'],
    declaredPhases: [],
    branchRegions: [],
    callSites: [
      { callSiteId: 1, nameExpr: 'call', matchKind: 'wildcard', helperOf: 'failFast', phase: null, callerPhases: ['Review', 'Fix'], loopNest: 0 },
      { callSiteId: 2, nameExpr: '"aggregate"', matchKind: 'literal', literalValue: 'aggregate', phase: 'Aggregate', callerPhases: [], loopNest: 2 },
      { callSiteId: 3, nameExpr: '"aggregate"', matchKind: 'literal', literalValue: 'aggregate', phase: 'Aggregate', callerPhases: [], loopNest: 2 },
      { callSiteId: 4, nameExpr: '"commit-env-fix-b" + b + "-r" + r', matchKind: 'pattern', phase: 'Fix', callerPhases: [], loopNest: 2 },
    ],
  }
}

// ── branch 声明派生布景（原 branch.test.ts）──────────────

/** 两个字面量调用点 + 一条声明（Promise.all 两臂 + join）的最小骨架。 */
function forkSkeleton(): NonNullable<WorkflowCanvasDerivationInput['skeleton']> {
  return {
    parsed: true,
    phases: ['Review', 'Fix'],
    declaredPhases: [],
    callSites: [
      { callSiteId: 1, nameExpr: '"entry"', matchKind: 'literal', literalValue: 'entry', phase: 'Review', callerPhases: [], loopNest: 0 },
      { callSiteId: 2, nameExpr: '"arm-one"', matchKind: 'literal', literalValue: 'arm-one', phase: 'Review', callerPhases: [], loopNest: 0 },
      { callSiteId: 3, nameExpr: '"arm-two"', matchKind: 'literal', literalValue: 'arm-two', phase: 'Review', callerPhases: [], loopNest: 0 },
      { callSiteId: 4, nameExpr: '"join-site"', matchKind: 'literal', literalValue: 'join-site', phase: 'Fix', callerPhases: [], loopNest: 0 },
    ],
    branchRegions: [
      {
        branchId: 'branch-1',
        label: '并发汇聚声明',
        phase: 'Review',
        loopNest: 0,
        entrySiteId: 1,
        joinSiteId: 4,
        arms: [
          { armId: 'arm-1', armSeq: 1, callSiteIds: [2] },
          { armId: 'arm-2', armSeq: 2, callSiteIds: [3] },
        ],
      },
    ],
  }
}

function branchCanvasOf(overrides?: Partial<WorkflowCanvasDerivationInput>): WorkflowCanvasDerivationInput {
  return {
    skeleton: forkSkeleton(),
    // Review + Fix 两个 occurrence：join 卡（phase Fix）在泳道内可解析（join 边的画布前提）
    phaseOccurrences: [
      { phase: 'Review', occurrenceIndex: 0, startedSeq: 1, startedAtMs: 0 },
      { phase: 'Fix', occurrenceIndex: 1, startedSeq: 2, startedAtMs: 10 },
    ],
    steps: [],
    ...overrides,
  }
}

describe('deriveWorkflowCanvas（E31 共享纯派生）', () => {
  it('开跑前：callerPhases 转发点在每个调用方 phase 列各一张待触发卡（零实例不消失）', () => {
    const canvas = deriveWorkflowCanvas({ skeleton: skeleton(), phaseOccurrences: [], steps: [] })
    expect(canvas.cycles).toHaveLength(1)
    const cols = canvas.cycles[0]?.columns ?? []
    expect(cols.map((c) => c.phase)).toEqual(['Review', 'Aggregate', 'Fix'])
    const reviewTitles = cols.find((c) => c.phase === 'Review')?.cards.map((c) => c.title) ?? []
    const fixTitles = cols.find((c) => c.phase === 'Fix')?.cards.map((c) => c.title) ?? []
    expect(reviewTitles).toContain('failFast · 转发')
    expect(fixTitles).toContain('failFast · 转发')
    for (const card of cols.flatMap((c) => c.cards)) {
      expect(card.pending).toBe(true)
      expect(card.instances).toHaveLength(0)
    }
  })

  it('运行期：phaseOccurrenceIndex 强归属 + callSiteId 挂卡；转发卡在非本列保持待触发不复制实例', () => {
    const input: WorkflowCanvasDerivationInput = {
      skeleton: skeleton(),
      phaseOccurrences: [
        { phase: 'Review', occurrenceIndex: 0, startedSeq: 2, startedAtMs: 0 },
        { phase: 'Aggregate', occurrenceIndex: 1, startedSeq: 4, startedAtMs: 10 },
        { phase: 'Fix', occurrenceIndex: 2, startedSeq: 8, startedAtMs: 20 },
        { phase: 'Review', occurrenceIndex: 3, startedSeq: 12, startedAtMs: 30 },
        { phase: 'Aggregate', occurrenceIndex: 4, startedSeq: 14, startedAtMs: 40 },
      ],
      steps: [
        step({ stepIndex: 0, stepName: 'fl-haw', phase: 'Review', phaseOccurrenceIndex: 0, callSiteId: 1, tokens: 10 }),
        step({ stepIndex: 1, stepName: 'aggregate', phase: 'Aggregate', phaseOccurrenceIndex: 1, callSiteId: 2, tokens: 5 }),
        step({ stepIndex: 2, stepName: 'aggregate', phase: 'Aggregate', phaseOccurrenceIndex: 1, callSiteId: 3, tokens: 5 }),
        step({ stepIndex: 3, stepName: 'commit-env-fix-b1-r1', phase: 'Fix', phaseOccurrenceIndex: 2, callSiteId: 4, tokens: 7 }),
        step({ stepIndex: 4, stepName: 'fl-haw', phase: 'Review', phaseOccurrenceIndex: 3, callSiteId: 1, tokens: 9 }),
        step({ stepIndex: 5, stepName: 'aggregate', phase: 'Aggregate', phaseOccurrenceIndex: 4, callSiteId: 2, tokens: 3 }),
      ],
      totalTokens: 39,
    }
    const canvas = deriveWorkflowCanvas(input)
    expect(canvas.cycles).toHaveLength(2)
    expect(canvas.cycles[0]?.columns.map((c) => c.phase)).toEqual(['Review', 'Aggregate', 'Fix'])
    expect(canvas.cycles[1]?.columns.map((c) => c.phase)).toEqual(['Review', 'Aggregate'])
    // cycle1 Review：转发卡挂实例 0；cycle2 Review：同一 callSiteId 卡挂实例 4（不复制不窜列）
    const c1r = canvas.cycles[0]?.columns[0]?.cards ?? []
    expect(c1r.find((c) => c.site.callSiteId === 1)?.instances.map((i) => i.stepIndex)).toEqual([0])
    const c2r = canvas.cycles[1]?.columns[0]?.cards ?? []
    expect(c2r.find((c) => c.site.callSiteId === 1)?.instances.map((i) => i.stepIndex)).toEqual([4])
    // Fix 列的转发卡（callerPhases 含 Fix）零实例保持待触发
    expect(canvas.cycles[0]?.columns[2]?.cards.find((c) => c.site.callSiteId === 1)?.pending).toBe(true)
    // 同列同名塌缩消除：aggregate 双点同名，第二张追加 callSiteId
    const aggTitles = canvas.cycles[0]?.columns[1]?.cards.map((c) => c.title) ?? []
    expect(aggTitles).toEqual(['aggregate', 'aggregate #3'])
    // token 三级
    expect(canvas.cycles[0]?.tokens).toBe(27)
    expect(canvas.cycles[1]?.tokens).toBe(12)
    expect(canvas.totalTokens).toBe(39)
    expect(canvas.unattributed).toHaveLength(0)
    expect(canvas.instanceCount).toBe(6)
  })

  it('未归属：callSiteId 缺省或不在本列静态点集合 → 显式分组（跨 phase 执行不静默消失）', () => {
    const input: WorkflowCanvasDerivationInput = {
      skeleton: skeleton(),
      phaseOccurrences: [{ phase: 'Review', occurrenceIndex: 0, startedSeq: 2, startedAtMs: 0 }],
      steps: [
        step({ stepIndex: 0, stepName: 'fl-haw', phase: 'Review', phaseOccurrenceIndex: 0, callSiteId: 1 }),
        step({ stepIndex: 1, stepName: 'ghost', phase: 'Review', phaseOccurrenceIndex: 0 }), // 无绑定
        step({ stepIndex: 2, stepName: 'stray', phase: 'Review', phaseOccurrenceIndex: 0, callSiteId: 99 }), // 非本列静态点
      ],
    }
    const canvas = deriveWorkflowCanvas(input)
    expect(canvas.unattributed.map((i) => i.stepIndex)).toEqual([1, 2])
  })

  it('纯运行态退化：骨架缺席按 phase 行出聚合卡（零伪造静态点）；不可解析透出原因', () => {
    const canvas = deriveWorkflowCanvas({
      skeleton: null,
      phaseOccurrences: [
        { phase: 'solo', occurrenceIndex: 0, startedSeq: 1, startedAtMs: 0 },
        { phase: 'solo', occurrenceIndex: 1, startedSeq: 5, startedAtMs: 100 },
      ],
      steps: [step({ stepIndex: 0, phase: 'solo', phaseOccurrenceIndex: 0 })],
    })
    expect(canvas.skeletonParsed).toBe(false)
    expect(canvas.cycles).toHaveLength(2)
    expect(canvas.cycles[0]?.columns[0]?.cards[0]?.title).toBe('solo')
    expect(canvas.cycles[0]?.columns[0]?.cards[0]?.instances.map((i) => i.stepIndex)).toEqual([0])
    const broken = deriveWorkflowCanvas({
      skeleton: { ...skeleton(), parsed: false, parseError: 'Unexpected token' },
      phaseOccurrences: [{ phase: 'Review', occurrenceIndex: 0, startedSeq: 2, startedAtMs: 0 }],
      steps: [step({ stepIndex: 0, phase: 'Review' })],
    })
    expect(broken.skeletonError).toBe('Unexpected token')
  })

  it('时间窗兜底：无 phaseOccurrenceIndex 时按 startedAtMs 落窗；再退 phase 名首配', () => {
    const input: WorkflowCanvasDerivationInput = {
      skeleton: null,
      phaseOccurrences: [
        { phase: 'A', occurrenceIndex: 0, startedSeq: 1, startedAtMs: 0 },
        { phase: 'B', occurrenceIndex: 1, startedSeq: 2, startedAtMs: 100 },
      ],
      steps: [
        step({ stepIndex: 0, startedAtMs: 50 }),
        step({ stepIndex: 1, startedAtMs: 150 }),
        step({ stepIndex: 2, phase: 'A' }), // 无时间戳 → phase 名首配
      ],
    }
    const canvas = deriveWorkflowCanvas(input)
    expect(canvas.cycles[0]?.columns[0]?.cards[0]?.instances.map((i) => i.stepIndex)).toEqual([0, 2])
    expect(canvas.cycles[0]?.columns[1]?.cards[0]?.instances.map((i) => i.stepIndex)).toEqual([1])
  })

  it('扇出组：同卡时间重叠连续段；可读化产物零 * 零 L:col', () => {
    const input: WorkflowCanvasDerivationInput = {
      skeleton: skeleton(),
      phaseOccurrences: [{ phase: 'Fix', occurrenceIndex: 0, startedSeq: 2, startedAtMs: 0 }],
      steps: [
        step({ stepIndex: 0, stepName: 'commit-env-fix-b1-r1', phase: 'Fix', phaseOccurrenceIndex: 0, callSiteId: 4, startedAtMs: 0, settledAtMs: 100, tokens: 4 }),
        step({ stepIndex: 1, stepName: 'commit-env-fix-b2-r1', phase: 'Fix', phaseOccurrenceIndex: 0, callSiteId: 4, startedAtMs: 10, settledAtMs: 120, tokens: 6 }),
        step({ stepIndex: 2, stepName: 'commit-env-fix-b3-r1', phase: 'Fix', phaseOccurrenceIndex: 0, callSiteId: 4, startedAtMs: 500, settledAtMs: 600, tokens: 2 }),
      ],
    }
    const canvas = deriveWorkflowCanvas(input)
    const card = canvas.cycles[0]?.columns[0]?.cards.find((c) => c.site.callSiteId === 4)
    expect(card?.title).toBe('commit-env-fix-b{b}-r{r}')
    expect(card?.fanoutGroups).toHaveLength(1)
    expect(card?.fanoutGroups[0]?.concurrency).toBe(2)
    expect(card?.fanoutGroups[0]?.totalTokens).toBe(10)
    const allText = JSON.stringify(canvas)
    expect(allText).not.toContain('*')
    expect(allText).not.toMatch(/L\d+:\d+/)
  })
})

describe('deriveCanvasEdges（共享拓扑派生）', () => {
  it('链式前向边 + 回边通道 + 收敛标注；nodeKey 三元组键', () => {
    const input: WorkflowCanvasDerivationInput = {
      skeleton: skeleton(),
      phaseOccurrences: [
        { phase: 'Review', occurrenceIndex: 0, startedSeq: 2, startedAtMs: 0 },
        { phase: 'Aggregate', occurrenceIndex: 1, startedSeq: 4, startedAtMs: 10 },
        { phase: 'Review', occurrenceIndex: 2, startedSeq: 6, startedAtMs: 20 },
      ],
      steps: [
        step({ stepIndex: 0, stepName: 'fl-haw', phase: 'Review', phaseOccurrenceIndex: 0, callSiteId: 1 }),
        step({ stepIndex: 1, stepName: 'aggregate', phase: 'Aggregate', phaseOccurrenceIndex: 1, callSiteId: 2 }),
        step({ stepIndex: 2, stepName: 'fl-haw', phase: 'Review', phaseOccurrenceIndex: 2, callSiteId: 1 }),
      ],
    }
    const canvas = deriveWorkflowCanvas(input)
    const derivation = deriveCanvasEdges(canvas)
    expect(nodeKey(1, 0, 1)).toBe('1:0:1')
    const back = derivation.edges.find((e) => e.kind === 'back')
    expect(back).toBeDefined()
    expect(back?.lane).toBe(1)
    expect(derivation.convergedCycleIndex).toBe(2)
    expect(derivation.backLanesByCycle[1]).toBe(1)
    expect(CONVERGED_EXIT_LABEL).toBe('收敛退出')
    expect(derivation.unattributedRatio).toBe(0)
  })
})

describe('branch region 视图（声明拓扑 + I10 绑定证据合成）', () => {
  it('开跑前（零实例）：arms 全候选（taken:false / takenCycles 空），linearBody 判定正确', () => {
    const canvas = deriveWorkflowCanvas(branchCanvasOf())
    expect(canvas.branchRegions).toHaveLength(1)
    const view = canvas.branchRegions[0]!
    expect(view.label).toBe('并发汇聚声明')
    expect(view.linearBody).toBe(false)
    expect(view.arms.map((a) => [a.armId, a.armSeq, a.taken, a.takenCycles])).toEqual([
      ['arm-1', 1, false, []],
      ['arm-2', 2, false, []],
    ])
  })

  it('运行后：已绑定臂 taken:true + takenCycles 记录证据所在 cycle；未走臂保持候选', () => {
    const canvas = deriveWorkflowCanvas(
      branchCanvasOf({
        steps: [
          step({ stepIndex: 0, stepName: 'arm-one', phase: 'Review', phaseOccurrenceIndex: 0, callSiteId: 2, tokens: 3 }),
        ],
      }),
    )
    const view = canvas.branchRegions[0]!
    expect(view.arms.map((a) => [a.taken, a.takenCycles, a.instanceCount])).toEqual([
      [true, [1], 1],
      [false, [], 0],
    ])
  })

  it('多轮证据：同臂两轮实例聚合 takenCycles [1,2]；instanceCount 全 run 口径', () => {
    const canvas = deriveWorkflowCanvas(
      branchCanvasOf({
        phaseOccurrences: [
          { phase: 'Review', occurrenceIndex: 0, startedSeq: 1, startedAtMs: 0 },
          { phase: 'Fix', occurrenceIndex: 1, startedSeq: 2, startedAtMs: 10 },
          { phase: 'Review', occurrenceIndex: 2, startedSeq: 3, startedAtMs: 20 },
        ],
        steps: [
          step({ stepIndex: 0, stepName: 'arm-one', phase: 'Review', phaseOccurrenceIndex: 0, callSiteId: 2, tokens: 1 }),
          step({ stepIndex: 1, stepName: 'arm-one', phase: 'Review', phaseOccurrenceIndex: 2, callSiteId: 2, tokens: 1 }),
        ],
      }),
    )
    const view = canvas.branchRegions[0]!
    expect(view.arms[0]).toMatchObject({ taken: true, takenCycles: [1, 2], instanceCount: 2 })
  })

  it('零声明骨架 → branchRegions 空数组（线性回退零残留）', () => {
    const skeleton = forkSkeleton()
    const canvas = deriveWorkflowCanvas(branchCanvasOf({ skeleton: { ...skeleton, branchRegions: [] } }))
    expect(canvas.branchRegions).toEqual([])
  })

  it('骨架不可解析 → branchRegions 空（零否决权）', () => {
    const skeleton = forkSkeleton()
    const canvas = deriveWorkflowCanvas(branchCanvasOf({ skeleton: { ...skeleton, parsed: false } }))
    expect(canvas.branchRegions).toEqual([])
  })
})

describe('branch 声明拓扑边（声明分叉/汇聚替换线性段）', () => {
  it('开跑前：声明 fork/join 候选边替换线性段（灰色候选 = dashed true），臂端口上/下交替', () => {
    const canvas = deriveWorkflowCanvas(branchCanvasOf())
    const derivation = deriveCanvasEdges(canvas)
    const declared = derivation.edges.filter((e) => e.declaration !== undefined)
    // 线性段（entry→arm1→arm2→join 相邻 3 条）被替换为 fork×2 + join×2
    expect(declared).toHaveLength(4)
    const forks = declared.filter((e) => e.declaration?.role === 'fork')
    const joins = declared.filter((e) => e.declaration?.role === 'join')
    expect(forks.map((e) => [e.fromPort, e.toPort])).toEqual([['upper', 'mid'], ['lower', 'mid']])
    expect(joins.map((e) => [e.fromPort, e.toPort])).toEqual([['mid', 'upper'], ['mid', 'lower']])
    expect(declared.every((e) => e.dashed && !e.structure && e.declaration?.taken === false)).toBe(true)
    // 声明边不落线性链残留：无 entry→arm1 直连线性边
    const linear = derivation.edges.filter((e) => e.declaration === undefined && e.kind === 'forward')
    expect(linear).toHaveLength(0)
  })

  it('运行后：已走臂声明边实线（dashed false / taken true），未走臂保持候选', () => {
    const canvas = deriveWorkflowCanvas(
      branchCanvasOf({
        steps: [step({ stepIndex: 0, stepName: 'arm-one', phase: 'Review', phaseOccurrenceIndex: 0, callSiteId: 2, tokens: 2 })],
      }),
    )
    const derivation = deriveCanvasEdges(canvas)
    const declared = derivation.edges.filter((e) => e.declaration !== undefined)
    const armOne = declared.filter((e) => e.declaration?.armId === 'arm-1')
    const armTwo = declared.filter((e) => e.declaration?.armId === 'arm-2')
    expect(armOne.every((e) => !e.dashed && e.declaration?.taken === true)).toBe(true)
    expect(armTwo.every((e) => e.dashed && e.declaration?.taken === false)).toBe(true)
    // join 边仅在已走臂上为实线
    const joins = declared.filter((e) => e.declaration?.role === 'join')
    expect(joins.find((e) => e.declaration?.armId === 'arm-1')?.dashed).toBe(false)
    expect(joins.find((e) => e.declaration?.armId === 'arm-2')?.dashed).toBe(true)
  })

  it('region 视图随 CanvasEdgeInput 传入（RegionView 输入形态直通）', () => {
    const derivation = deriveCanvasEdges({
      cycles: [
        {
          index: 1,
          columns: [
            { occurrenceIndex: 0, cards: [{ site: { callSiteId: 1, loopNest: 0 }, instances: [], pending: true }] },
          ],
        },
      ],
      unattributed: [],
      instanceCount: 0,
      branchRegions: [
        {
          branchId: 'branch-9',
          label: 'L',
          phase: null,
          loopNest: 0,
          linearBody: false,
          arms: [{ armId: 'bypass', armSeq: 2, callSiteIds: [], taken: false, takenCycles: [], instanceCount: 0 }],
        },
      ],
    })
    expect(derivation.edges.filter((e) => e.declaration !== undefined)).toHaveLength(0)
  })

  it('body 臂 region：只给原线性段加标签，不制造分叉也不移除线性边', () => {
    const skeleton = forkSkeleton()
    const bodySkeleton = {
      ...skeleton,
      branchRegions: [
        {
          branchId: 'branch-1',
          label: '线性段声明',
          phase: 'Review',
          loopNest: 0,
          entrySiteId: 1,
          joinSiteId: 4,
          arms: [{ armId: 'body', armSeq: 1, callSiteIds: [1, 2] }],
        } satisfies WorkflowCanvasBranchRegionInput,
      ],
    }
    const canvas = deriveWorkflowCanvas(branchCanvasOf({ skeleton: bodySkeleton }))
    expect(canvas.branchRegions[0]?.linearBody).toBe(true)
    const derivation = deriveCanvasEdges(canvas)
    const linear = derivation.edges.filter((e) => e.kind === 'forward')
    // 线性边数不变（不移除不新增）；区域内的线性段带 body 声明标签
    expect(linear.length).toBeGreaterThan(0)
    expect(linear.every((e) => e.declaration === undefined || e.declaration.armId === 'body')).toBe(true)
    expect(linear.some((e) => e.declaration?.role === 'arm' && e.declaration.regionLabel === '线性段声明')).toBe(true)
  })

  it('空 bypass 臂：入口→汇合点单条候选直连边（不造空卡）', () => {
    const skeleton = forkSkeleton()
    const bypassSkeleton = {
      ...skeleton,
      branchRegions: [
        {
          branchId: 'branch-1',
          label: '独占路径声明',
          phase: 'Review',
          loopNest: 0,
          entrySiteId: 1,
          joinSiteId: 4,
          arms: [
            { armId: 'then', armSeq: 1, callSiteIds: [2] },
            { armId: 'bypass', armSeq: 2, callSiteIds: [] },
          ],
        } satisfies WorkflowCanvasBranchRegionInput,
      ],
    }
    const canvas = deriveWorkflowCanvas(branchCanvasOf({ skeleton: bypassSkeleton }))
    const derivation = deriveCanvasEdges(canvas)
    const bypassEdges = derivation.edges.filter((e) => e.declaration?.armId === 'bypass')
    expect(bypassEdges).toHaveLength(1)
    expect(bypassEdges[0]?.declaration).toMatchObject({ role: 'fork', taken: false })
    expect(bypassEdges[0]?.from).toBe('1:0:1')
    expect(bypassEdges[0]?.to).toBe('1:1:4')
  })

  it('零声明输入回退既有线性结果（与 region 缺省字段旧形态逐边一致）', () => {
    const bareCanvas = deriveWorkflowCanvas(branchCanvasOf({ skeleton: { ...forkSkeleton(), branchRegions: [] } }))
    // 派生产物即 CanvasEdgeInput 结构；branchRegions 缺省（undefined）与空数组逐边一致
    const withEmptyField = deriveCanvasEdges({ ...bareCanvas, branchRegions: [] })
    const withoutField = deriveCanvasEdges({ ...bareCanvas, branchRegions: undefined })
    expect(JSON.stringify(withEmptyField)).toEqual(JSON.stringify(withoutField))
  })

  it('边数有界：声明边 O(arms + 成员 + join)，不产平方边', () => {
    const arms = 8
    const skeleton = forkSkeleton()
    const wideSkeleton: NonNullable<WorkflowCanvasDerivationInput['skeleton']> = {
      ...skeleton,
      callSites: [
        skeleton.callSites[0]!,
        ...Array.from({ length: arms }, (_, i) => ({
          callSiteId: i + 2,
          nameExpr: `"arm-${i}"`,
          matchKind: 'literal' as const,
          literalValue: `arm-${i}`,
          phase: 'Review',
          callerPhases: [] as string[],
          loopNest: 0,
        })),
        { callSiteId: arms + 2, nameExpr: '"join-site"', matchKind: 'literal', literalValue: 'join-site', phase: 'Fix', callerPhases: [], loopNest: 0 },
      ],
      branchRegions: [
        {
          branchId: 'branch-1',
          label: '宽臂声明',
          phase: 'Review',
          loopNest: 0,
          entrySiteId: 1,
          joinSiteId: arms + 2,
          arms: Array.from({ length: arms }, (_, i) => ({ armId: `arm-${i + 1}`, armSeq: i + 1, callSiteIds: [i + 2] })),
        } satisfies WorkflowCanvasBranchRegionInput,
      ],
    }
    const canvas = deriveWorkflowCanvas(branchCanvasOf({ skeleton: wideSkeleton }))
    const derivation = deriveCanvasEdges(canvas)
    // 8 臂 × (fork + join) = 16 声明边 + 无线性残留前向边 ≤ 3×arms
    const declaredCount = derivation.edges.filter((e) => e.declaration !== undefined).length
    expect(declaredCount).toBe(2 * arms)
    expect(derivation.edges.length).toBeLessThanOrEqual(3 * arms + 2)
  })
})
