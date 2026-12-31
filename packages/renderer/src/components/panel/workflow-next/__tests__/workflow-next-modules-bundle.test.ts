/**
 * workflow-next 组件支撑纯函数模块 bundle：workflow-dag-layout / workflow-model-display
 * 两个测试文件并簇（用例与断言逐字保留，按来源分节）。
 *
 * 为什么并簇：test-growth 文件数棘轮以「默认档收集文件数」为轴；两文件同目录、同为
 * 零 mock 默认档（vmThreads 池 realm 规则无跨池问题）、同属 subagent 域切片，合并后
 * 单文件顺序执行语义与分文件等价（2026-12 棘轮恢复动作，先例 =
 * packages/runtime update 域 update-domain-bundle.test.ts）。
 *
 * 运行：cd packages/renderer && npx vitest run src/components/panel/workflow-next/__tests__/workflow-next-modules-bundle.test.ts
 */
import { describe, it, expect } from 'vitest'
import type { WorkflowStepView } from '@taiji/shared/workflow-next'
import {
  DAG_GAP_X,
  DAG_GAP_Y,
  DAG_NODE_HEIGHT,
  DAG_NODE_WIDTH,
  DAG_PAD,
  deriveWorkflowDagLayout,
} from '../workflow-dag-layout'

// ======== 来源：workflow-dag-layout.test.ts ========
// 波次切分（时间区间重叠判并发）、垂直堆叠与居中、相邻波全连边、边界时刻开新波、
// running 步缺省 settledAt、空/单步与坐标确定性。

function makeStep(overrides: Partial<WorkflowStepView> & { stepIndex: number }): WorkflowStepView {
  return {
    kind: 'agent',
    attempt: 1,
    name: `step-${overrides.stepIndex}`,
    inputHash: `h-${overrides.stepIndex}`,
    status: 'done',
    startedAt: 0,
    settledAt: 1000,
    model: { provider: 'acme', modelId: 'm1' },
    ...overrides,
  }
}

describe('deriveWorkflowDagLayout 波次与边', () => {
  it('顺序链：n 步 n 列 n-1 边，列 x 递增、单节点各波 y 相同', () => {
    const layout = deriveWorkflowDagLayout([
      makeStep({ stepIndex: 0, startedAt: 0, settledAt: 1000 }),
      makeStep({ stepIndex: 1, startedAt: 1000, settledAt: 2000 }),
      makeStep({ stepIndex: 2, startedAt: 2000, settledAt: 3000 }),
    ])
    expect(layout.nodes.map((n) => n.col)).toEqual([0, 1, 2])
    expect(layout.nodes.map((n) => n.row)).toEqual([0, 0, 0])
    expect(layout.nodes.map((n) => n.x)).toEqual([
      DAG_PAD,
      DAG_PAD + (DAG_NODE_WIDTH + DAG_GAP_X),
      DAG_PAD + 2 * (DAG_NODE_WIDTH + DAG_GAP_X),
    ])
    expect(layout.nodes.every((n) => n.y === DAG_PAD)).toBe(true)
    expect(layout.edges).toHaveLength(2)
    expect(layout.edges.map((e) => e.key)).toEqual(['0:1->1:1', '1:1->2:1'])
    expect(layout.width).toBe(DAG_PAD * 2 + 3 * DAG_NODE_WIDTH + 2 * DAG_GAP_X)
    expect(layout.height).toBe(DAG_PAD * 2 + DAG_NODE_HEIGHT)
  })

  it('并发并行 fan-in / fan-out：同波垂直堆叠，单节点波相对最高波垂直居中，相邻波全连', () => {
    const layout = deriveWorkflowDagLayout([
      makeStep({ stepIndex: 0, startedAt: 0, settledAt: 1000 }),
      makeStep({ stepIndex: 1, startedAt: 500, settledAt: 1500 }),
      makeStep({ stepIndex: 2, startedAt: 2000, settledAt: 3000 }),
      makeStep({ stepIndex: 3, startedAt: 3500, settledAt: 4500 }),
      makeStep({ stepIndex: 4, startedAt: 3600, settledAt: 4600 }),
    ])
    // 波次结构 [2, 1, 2]
    expect(layout.nodes.map((n) => n.col)).toEqual([0, 0, 1, 2, 2])
    const wave0 = layout.nodes.filter((n) => n.col === 0)
    expect(wave0[0].x).toBe(wave0[1].x)
    expect(wave0[1].y - wave0[0].y).toBe(DAG_NODE_HEIGHT + DAG_GAP_Y)
    const wave1 = layout.nodes.find((n) => n.col === 1)!
    const tallestContent = 2 * DAG_NODE_HEIGHT + DAG_GAP_Y
    expect(wave1.y).toBe(DAG_PAD + (tallestContent - DAG_NODE_HEIGHT) / 2)
    // 相邻波全连：2×1 + 1×2 = 4 条
    expect(layout.edges).toHaveLength(4)
    expect(layout.edges.map((e) => e.key)).toEqual([
      '0:1->2:1',
      '1:1->2:1',
      '2:1->3:1',
      '2:1->4:1',
    ])
    expect(layout.width).toBe(DAG_PAD * 2 + 3 * DAG_NODE_WIDTH + 2 * DAG_GAP_X)
    expect(layout.height).toBe(DAG_PAD * 2 + tallestContent)
  })

  it('时间边界：startedAt === 上一波 maxEnd 不算重叠 → 开新波', () => {
    const layout = deriveWorkflowDagLayout([
      makeStep({ stepIndex: 0, startedAt: 1000, settledAt: 2000 }),
      makeStep({ stepIndex: 1, startedAt: 2000, settledAt: 3000 }),
    ])
    expect(layout.nodes.map((n) => n.col)).toEqual([0, 1])
    expect(layout.edges).toHaveLength(1)
  })

  it('running 步（settledAt 缺省）：结束时刻视为未落定，后续步并入同一波', () => {
    const layout = deriveWorkflowDagLayout([
      makeStep({ stepIndex: 0, status: 'running', startedAt: 0, settledAt: undefined }),
      makeStep({ stepIndex: 1, startedAt: 50, settledAt: 100 }),
    ])
    expect(layout.nodes.map((n) => n.col)).toEqual([0, 0])
    expect(layout.nodes.map((n) => n.row)).toEqual([0, 1])
    expect(layout.edges).toHaveLength(0)
    expect(layout.height).toBe(DAG_PAD * 2 + 2 * DAG_NODE_HEIGHT + DAG_GAP_Y)
  })

  it('空数组 → 空布局（零尺寸）；单步 → 单节点零边', () => {
    expect(deriveWorkflowDagLayout([])).toEqual({ nodes: [], edges: [], width: 0, height: 0 })

    const single = deriveWorkflowDagLayout([makeStep({ stepIndex: 4, startedAt: 10, settledAt: 20 })])
    expect(single.nodes).toHaveLength(1)
    expect(single.edges).toHaveLength(0)
    expect(single.nodes[0]).toMatchObject({
      key: '4:1',
      x: DAG_PAD,
      y: DAG_PAD,
      width: DAG_NODE_WIDTH,
      height: DAG_NODE_HEIGHT,
      col: 0,
      row: 0,
    })
    expect(single.width).toBe(DAG_PAD * 2 + DAG_NODE_WIDTH)
    expect(single.height).toBe(DAG_PAD * 2 + DAG_NODE_HEIGHT)
  })

  it('输入顺序无关（按 stepIndex 排序）且坐标/尺寸确定性；attempt 变化 key 变化', () => {
    const s0 = makeStep({ stepIndex: 0, startedAt: 0, settledAt: 100 })
    const s1 = makeStep({ stepIndex: 1, startedAt: 100, settledAt: 200, attempt: 2 })
    const ordered = deriveWorkflowDagLayout([s0, s1])
    const reversed = deriveWorkflowDagLayout([s1, s0])
    expect(reversed).toEqual(ordered)
    expect(ordered.nodes.map((n) => n.key)).toEqual(['0:1', '1:2'])
    expect(ordered.edges[0].key).toBe('0:1->1:2')
  })

  it('边几何：贝塞尔 path 从源右中到目标左中，带箭头三角形 path', () => {
    const layout = deriveWorkflowDagLayout([
      makeStep({ stepIndex: 0, startedAt: 0, settledAt: 100 }),
      makeStep({ stepIndex: 1, startedAt: 100, settledAt: 200 }),
    ])
    const edge = layout.edges[0]
    const from = layout.nodes[0]
    const to = layout.nodes[1]
    const x1 = from.x + DAG_NODE_WIDTH
    const y1 = from.y + DAG_NODE_HEIGHT / 2
    const x2 = to.x
    const y2 = to.y + DAG_NODE_HEIGHT / 2
    expect(edge.path.startsWith(`M ${x1} ${y1} C `)).toBe(true)
    expect(edge.path.endsWith(`${x2} ${y2}`)).toBe(true)
    expect(edge.arrowPath).toContain(`M ${x2} ${y2}`)
    expect(edge.arrowPath.endsWith('Z')).toBe(true)
  })
})

// ======== 来源：workflow-model-display.test.ts ========
// run 级生效模型优先级、思考等级派生（显式值 / 目录最高可用档 / 目录未知回落）、
// 模型 + 思考文本拼接。重名标识符处置：无（与 dag-layout 节零交集）。

import type { ProviderInfo } from '@taiji/shared'
import {
  effectiveRunModel,
  formatModelWithThinking,
  formatThinkingText,
  modelRefText,
  thinkingDisplayOf,
} from '../workflow-model-display'
import { makeRunView } from './workflow-next-fixtures'

const t = (key: string): string => {
  const table: Record<string, string> = {
    'composable.thinkingLevel.off': '关',
    'composable.thinkingLevel.low': '低',
    'composable.thinkingLevel.high': '高',
    'panel.workflowNext.thinkingDefault': '默认',
  }
  return table[key] ?? key
}

type ProviderSpec = {
  id: string
  enabled?: boolean
  models: Array<{ id: string; supportedLevels?: string[] }>
}

function makeProviders(specs: ProviderSpec[]): ProviderInfo[] {
  return specs.map((spec) => ({
    id: spec.id as ProviderInfo['id'],
    name: spec.id,
    apiKeySet: true,
    status: 'connected',
    ...(spec.enabled === undefined ? {} : { enabled: spec.enabled }),
    models: spec.models,
  }))
}

const PROVIDERS = makeProviders([
  {
    id: 'acme',
    models: [
      { id: 'm-high', supportedLevels: ['off', 'low', 'high'] },
      { id: 'm-empty', supportedLevels: [] },
      { id: 'm-off', supportedLevels: ['off'] },
    ],
  },
  { id: 'disabled', enabled: false, models: [{ id: 'm1', supportedLevels: ['off', 'high'] }] },
])

describe('effectiveRunModel', () => {
  it('优先级：modelOverride > spec.initialModel > 最高 stepIndex 的 step.model', () => {
    const override = { provider: 'acme', modelId: 'override', thinkingLevel: 'high' }
    const initial = { provider: 'acme', modelId: 'initial' }
    const lastStepModel = { provider: 'acme', modelId: 'step-last' }
    const view = makeRunView({
      modelOverride: override,
      spec: { args: {}, workspace: '/tmp/w', initialModel: initial },
      steps: [
        {
          stepIndex: 0, kind: 'agent', attempt: 1, name: 'a', inputHash: 'h0',
          status: 'done', startedAt: 0, settledAt: 1, model: lastStepModel,
        },
      ],
    })
    expect(effectiveRunModel(view)).toEqual(override)
    expect(effectiveRunModel({ ...view, modelOverride: undefined })).toEqual(initial)
    expect(effectiveRunModel({ ...view, modelOverride: undefined, spec: { args: {}, workspace: '/tmp/w' } }))
      .toEqual(lastStepModel)
  })

  it('steps 取最高 stepIndex（不依赖数组末位）；无任何来源返回 undefined', () => {
    const view = makeRunView({
      modelOverride: undefined,
      spec: { args: {}, workspace: '/tmp/w' },
      steps: [
        {
          stepIndex: 7, kind: 'agent', attempt: 2, name: 'late', inputHash: 'h7',
          status: 'done', startedAt: 0, settledAt: 1, model: { provider: 'acme', modelId: 'm-late' },
        },
        {
          stepIndex: 2, kind: 'effect', attempt: 1, name: 'early', inputHash: 'h2',
          status: 'done', startedAt: 0, settledAt: 1, model: { provider: 'acme', modelId: 'm-early' },
        },
      ],
    })
    expect(effectiveRunModel(view)).toEqual({ provider: 'acme', modelId: 'm-late' })

    const empty = makeRunView({
      modelOverride: undefined,
      spec: { args: {}, workspace: '/tmp/w' },
      steps: [],
    })
    expect(effectiveRunModel(empty)).toBeUndefined()
  })
})

describe('modelRefText / thinkingDisplayOf', () => {
  it('modelRefText = provider/modelId', () => {
    expect(modelRefText({ provider: 'acme', modelId: 'm1' })).toBe('acme/m1')
  })

  it('显式 thinkingLevel 直读（即使目录有不同支持集）', () => {
    expect(thinkingDisplayOf({ provider: 'acme', modelId: 'm-high', thinkingLevel: 'low' }, PROVIDERS))
      .toBe('low')
  })

  it('缺省时按目录 supportedLevels 取最高可用档；空支持集按默认五档取 high', () => {
    expect(thinkingDisplayOf({ provider: 'acme', modelId: 'm-high' }, PROVIDERS)).toBe('high')
    expect(thinkingDisplayOf({ provider: 'acme', modelId: 'm-off' }, PROVIDERS)).toBe('off')
    expect(thinkingDisplayOf({ provider: 'acme', modelId: 'm-empty' }, PROVIDERS)).toBe('high')
  })

  it('目录未知（provider/model 不在、provider disabled、providers 空）→ undefined', () => {
    expect(thinkingDisplayOf({ provider: 'acme', modelId: 'missing' }, PROVIDERS)).toBeUndefined()
    expect(thinkingDisplayOf({ provider: 'disabled', modelId: 'm1' }, PROVIDERS)).toBeUndefined()
    expect(thinkingDisplayOf({ provider: 'acme', modelId: 'm-high' }, [])).toBeUndefined()
  })
})

describe('formatThinkingText / formatModelWithThinking', () => {
  it('合法档位翻译 label + (level)；非法值原样返回', () => {
    expect(formatThinkingText('high', t)).toBe('高 (high)')
    expect(formatThinkingText('off', t)).toBe('关 (off)')
    expect(formatThinkingText('custom-level', t)).toBe('custom-level')
  })

  it('模型 + 思考：显式值 / 目录派生最高档 / 目录未知回落「默认」（不留空）', () => {
    expect(formatModelWithThinking({ provider: 'acme', modelId: 'm1', thinkingLevel: 'high' }, [], t))
      .toBe('acme/m1 · 高 (high)')
    expect(formatModelWithThinking({ provider: 'acme', modelId: 'm-high' }, PROVIDERS, t))
      .toBe('acme/m-high · 高 (high)')
    expect(formatModelWithThinking({ provider: 'ghost', modelId: 'unknown' }, PROVIDERS, t))
      .toBe('ghost/unknown · 默认')
    expect(formatModelWithThinking({ provider: 'ghost', modelId: 'unknown' }, [], t))
      .toBe('ghost/unknown · 默认')
  })
})
