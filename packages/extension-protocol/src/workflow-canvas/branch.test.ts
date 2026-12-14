// workflow-canvas branch 声明派生单测（E32 方案 iii：region 视图 + 声明拓扑边替换——
// 候选/已走线型语义、fork/join 边形态、body 臂加标签、零声明输入线性回退、边数有界）。
import { describe, expect, it } from 'vitest'

import { deriveWorkflowCanvas } from './derive.js'
import { deriveCanvasEdges } from './edges.js'
import type { WorkflowCanvasBranchRegionInput, WorkflowCanvasDerivationInput, WorkflowCanvasStepInput } from './types.js'

function step(over: Partial<WorkflowCanvasStepInput> & { stepIndex: number }): WorkflowCanvasStepInput {
  return { stepName: `step-${over.stepIndex}`, status: 'done', ...over }
}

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

const REGION_INPUT = forkSkeleton().branchRegions as readonly WorkflowCanvasBranchRegionInput[]

function canvasOf(overrides?: Partial<WorkflowCanvasDerivationInput>): WorkflowCanvasDerivationInput {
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

describe('branch region 视图（声明拓扑 + I10 绑定证据合成）', () => {
  it('开跑前（零实例）：arms 全候选（taken:false / takenCycles 空），linearBody 判定正确', () => {
    const canvas = deriveWorkflowCanvas(canvasOf())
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
      canvasOf({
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
      canvasOf({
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
    const canvas = deriveWorkflowCanvas(canvasOf({ skeleton: { ...skeleton, branchRegions: [] } }))
    expect(canvas.branchRegions).toEqual([])
  })

  it('骨架不可解析 → branchRegions 空（零否决权）', () => {
    const skeleton = forkSkeleton()
    const canvas = deriveWorkflowCanvas(canvasOf({ skeleton: { ...skeleton, parsed: false } }))
    expect(canvas.branchRegions).toEqual([])
  })
})

describe('branch 声明拓扑边（声明分叉/汇聚替换线性段）', () => {
  it('开跑前：声明 fork/join 候选边替换线性段（灰色候选 = dashed true），臂端口上/下交替', () => {
    const canvas = deriveWorkflowCanvas(canvasOf())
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
      canvasOf({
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
    const canvas = deriveWorkflowCanvas(canvasOf({ skeleton: bodySkeleton }))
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
    const canvas = deriveWorkflowCanvas(canvasOf({ skeleton: bypassSkeleton }))
    const derivation = deriveCanvasEdges(canvas)
    const bypassEdges = derivation.edges.filter((e) => e.declaration?.armId === 'bypass')
    expect(bypassEdges).toHaveLength(1)
    expect(bypassEdges[0]?.declaration).toMatchObject({ role: 'fork', taken: false })
    expect(bypassEdges[0]?.from).toBe('1:0:1')
    expect(bypassEdges[0]?.to).toBe('1:1:4')
  })

  it('零声明输入回退既有线性结果（与 region 缺省字段旧形态逐边一致）', () => {
    const bareCanvas = deriveWorkflowCanvas(canvasOf({ skeleton: { ...forkSkeleton(), branchRegions: [] } }))
    // 派生产物即 CanvasEdgeInput 结构；branchRegions 缺省（undefined）与空数组逐边一致
    const withEmptyField = deriveCanvasEdges({ ...bareCanvas, branchRegions: [] })
    const withoutField = deriveCanvasEdges({ ...bareCanvas, branchRegions: undefined })
    expect(JSON.stringify(withEmptyField)).toEqual(JSON.stringify(withoutField))
  })

  it('边数有界：声明边 O(arms + 成员 + join)，不产平方边', () => {
    const arms = 8
    const skeleton = forkSkeleton()
    const wideSkeleton = {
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
        { callSiteId: arms + 2, nameExpr: '"join-site"', matchKind: 'literal' as const, literalValue: 'join-site', phase: 'Fix', callerPhases: [], loopNest: 0 },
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
    const canvas = deriveWorkflowCanvas(canvasOf({ skeleton: wideSkeleton }))
    const derivation = deriveCanvasEdges(canvas)
    // 8 臂 × (fork + join) = 16 声明边 + 无线性残留前向边 ≤ 3×arms
    const declaredCount = derivation.edges.filter((e) => e.declaration !== undefined).length
    expect(declaredCount).toBe(2 * arms)
    expect(derivation.edges.length).toBeLessThanOrEqual(3 * arms + 2)
  })
})
