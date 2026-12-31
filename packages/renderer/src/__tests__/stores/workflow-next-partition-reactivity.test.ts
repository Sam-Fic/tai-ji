/**
 * workflow-next store 分区响应式失效锚（读路径 peekFor 的补全）。
 *
 * 读路径走 peekFor（只读、不建分区、不持分区依赖），所以「分区尚不存在时求值过」的
 * computed 只依赖 partitionEpoch——首拉经 updateFor 新建分区并写入 reactive 容器时，
 * 若不 bump 失效锚，该 computed 永不重算（缓存空 partition 结果直到某次 cleanup）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick, watchEffect } from 'vue'
import { __clearSessionCleanupRegistryForTest } from '@taiji/core/foundation/use-session-scoped-state'
import { makeRunView } from '@/components/panel/workflow-next/__tests__/workflow-next-fixtures'
import { useWorkflowNextStore } from '@/stores/workflow-next'
import type { WorkflowStepView } from '@taiji/shared/workflow-next'
import type { ProviderInfo } from '@taiji/shared'
import {
  DAG_GAP_X,
  DAG_GAP_Y,
  DAG_NODE_HEIGHT,
  DAG_NODE_WIDTH,
  DAG_PAD,
  deriveWorkflowDagLayout,
} from '@/components/panel/workflow-next/workflow-dag-layout'
import {
  effectiveRunModel,
  formatModelWithThinking,
  formatThinkingText,
  modelRefText,
  thinkingDisplayOf,
} from '@/components/panel/workflow-next/workflow-model-display'

const api = vi.hoisted(() => ({
  session: {
    workflowNextList: vi.fn(),
    workflowAction: vi.fn(),
  },
}))

vi.mock('@/api', async (importActual) => {
  const actual = await importActual<typeof import('@/api')>()
  return {
    ...actual,
    session: { ...actual.session, ...api.session },
  }
})

describe('workflow-next store：分区新建边沿触发失效（peekFor 读路径）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  afterEach(() => {
    __clearSessionCleanupRegistryForTest()
  })

  it('分区不存在时求值过的 computed，首拉建分区写入后重算（effect 通知）', async () => {
    const view = makeRunView({ runId: 'run-a', status: 'interrupted' })
    api.session.workflowNextList.mockResolvedValue({ runs: [view] })
    const store = useWorkflowNextStore()

    const runs = store.runsOf('s1')
    const loaded = store.isLoadedOf('s1')
    const snapshots: Array<[number, boolean]> = []
    const stop = watchEffect(() => {
      snapshots.push([runs.value.length, loaded.value])
    })
    expect(runs.value).toEqual([])
    expect(loaded.value).toBe(false)
    expect(snapshots.length).toBeGreaterThan(0)

    await store.refresh('s1')
    await nextTick()

    expect(runs.value).toEqual([view])
    expect(loaded.value).toBe(true)
    // 重算发生了（effect 被重新调度）；中间态（loading 置位）允许各一次 flush
    expect(snapshots.length).toBeGreaterThan(1)
    expect(snapshots.at(-1)).toEqual([1, true])
    stop()
  })

  it('分区存在后求值过的 computed 随写路径更新（依赖 reactive 分区）', async () => {
    const first = makeRunView({ runId: 'run-a', seq: 1 })
    const second = makeRunView({ runId: 'run-a', seq: 2, status: 'completed' })
    api.session.workflowNextList.mockResolvedValueOnce({ runs: [first] })
    const store = useWorkflowNextStore()
    await store.refresh('s1')

    const runs = store.runsOf('s1')
    expect(runs.value).toEqual([first])

    api.session.workflowNextList.mockResolvedValueOnce({ runs: [second] })
    await store.refresh('s1')
    await nextTick()
    expect(runs.value).toEqual([second])
  })
})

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
