// workflow-canvas 纯派生单测（共享包内直测中立输入路径——renderer 既有单测经适配层
// 覆盖时间窗/坐标兜底，本文件覆盖 journal 折叠产物的强归属键路径：phaseOccurrenceIndex
// 直配、callerPhases 开跑前归列、同列同名塌缩消除、I10 callSiteId 挂卡与未归属分组）。
import { describe, expect, it } from 'vitest'

import { deriveWorkflowCanvas } from './derive.js'
import { CONVERGED_EXIT_LABEL, deriveCanvasEdges, nodeKey } from './edges.js'
import type { WorkflowCanvasDerivationInput, WorkflowCanvasStepInput } from './types.js'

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
