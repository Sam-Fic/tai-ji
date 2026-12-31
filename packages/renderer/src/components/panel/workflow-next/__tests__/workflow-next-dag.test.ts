import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { __clearSessionCleanupRegistryForTest } from '@taiji/core/foundation/use-session-scoped-state'
import { WorkflowRunView, WorkflowStaticDag, WorkflowStepView, WorkflowDagNode } from '@taiji/shared/workflow-next'
import { ProviderInfo } from '@taiji/shared'
import { effectiveRunModel, formatModelWithThinking, formatThinkingText, modelRefText, thinkingDisplayOf } from '../workflow-model-display'
import { DAG_NODE_H, DAG_NODE_W, computeFitTransform, instanceZoneHeight, layoutDag, ZOOM_MIN } from '../dag/layout'
import { layoutEdges } from '../dag/layout-edges'
import { topologicalColumnOrder } from '../dag/layout-topology'
import { obstacleBox, samplePathD, segHitsBox, type DagPoint } from '../dag/geometry'
import { assignSkipLanes } from '../dag/layout-skip-lanes'
import { CLUSTER_PAD_BOTTOM, type DagLayoutCluster, type DagLayoutNode } from '../dag/layout-types'
import type { BusEdgeFamily, DagEdgeShape, EdgeLedger } from '../dag/layout-topology'
import WorkflowNextDag from '../WorkflowNextDag.vue'
import WorkflowNextRunDetail from '../WorkflowNextRunDetail.vue'
import { useWorkflowNextStore } from '@/stores/workflow-next'
import { makeRunView } from './workflow-next-fixtures'
import { buildBusSegments } from '../dag/layout-shapes'
import { parseWorkflowDag } from '../../../../../../subagent-core/src/workflow/dag/workflow-dag-parser.ts'
import { deriveDisplayDag, matchInstancesToNodes } from '../dag/instance-model'

/**
 * WorkflowNextDag（D-1 画布）与 RunDetail 段控组件测试：mock 型逻辑（纯 props 进 /
 * emit 出 / 用户可见 DOM 断言），零真进程零真 IO。
 */

const api = vi.hoisted(() => {
  const session = {
    workflowNextList: vi.fn(),
    workflowAction: vi.fn(),
  }
  const config = {
    listProviders: vi.fn(),
  }
  return { session, config }
})

vi.mock('@/api', () => ({ session: api.session, config: api.config }))

// [G1 融合] RunDetail 现挂 WorkflowStepConversationPane（半屏对话流）——其 MessageStream
// 子图的模块级依赖（useChatViewDeps → api.chat）在纯 DAG/段控断言里用不到，stub 掉；
// 选中 agent 实例时 pane 打开仅断言段控/高亮面，流内容归 workflow-next-panes.test.ts。
vi.mock('@/components/panel/MessageStream.vue', () => ({
  default: { name: 'MessageStream', template: '<div data-testid="message-stream-stub" />' },
}))

const SID = 'sess-dag'
let pinia: Pinia

function step(stepIndex: number, overrides: Partial<WorkflowStepView> = {}): WorkflowStepView {
  return {
    stepIndex,
    kind: 'agent',
    attempt: 1,
    name: `step-${stepIndex}`,
    inputHash: `h-${stepIndex}`,
    status: 'done',
    startedAt: 1000 + stepIndex * 10,
    settledAt: 1010 + stepIndex * 10,
    model: { provider: 'acme', modelId: 'm1' },
    ...overrides,
  }
}

/** effect → Promise.all([charlie, delta]) → merger 的 fork-join 蓝图（与解析器产物同形）。 */
function forkJoinDag(): WorkflowStaticDag {
  return {
    nodes: [
      { id: 'agent-L1-C1', kind: 'agent', templateName: 'start', matchPattern: '^start$', phase: '准备', line: 1, col: 1, label: 'start', phaseCertainty: 'single', possiblePhases: ['准备'] },
      { id: 'agent-L3-C9', kind: 'agent', templateName: 'charlie', matchPattern: '^charlie$', phase: '跑', line: 3, col: 9, label: 'charlie', phaseCertainty: 'single', possiblePhases: ['跑'] },
      { id: 'agent-L4-C9', kind: 'agent', templateName: 'delta', matchPattern: '^delta$', phase: '跑', line: 4, col: 9, label: 'delta', phaseCertainty: 'single', possiblePhases: ['跑'] },
      { id: 'effect-L6-C1', kind: 'effect', templateName: 'git.exec', matchPattern: '^git\\.exec$', phase: '收尾', line: 6, col: 1, label: 'git.exec', phaseCertainty: 'single', possiblePhases: ['收尾'] },
    ],
    edges: [
      { id: 'edge-0', from: 'agent-L1-C1', to: 'agent-L3-C9', kind: 'sequence' },
      { id: 'edge-1', from: 'agent-L1-C1', to: 'agent-L4-C9', kind: 'sequence' },
      { id: 'edge-2', from: 'agent-L3-C9', to: 'effect-L6-C1', kind: 'dataflow' },
      { id: 'edge-3', from: 'agent-L4-C9', to: 'effect-L6-C1', kind: 'dataflow' },
    ],
    phases: [
      { name: '准备', order: 0 },
      { name: '跑', order: 1 },
      { name: '收尾', order: 2 },
    ],
    parallelGroups: [['agent-L3-C9', 'agent-L4-C9']],
  }
}

/** 挂接实例：dispatchChain 精确命中各静态节点（帧坐标 = 节点坐标）。 */
function forkJoinSteps(): WorkflowStepView[] {
  return [
    step(0, { name: 'start', phase: '准备', dispatchChain: [{ line: 1, column: 1 }] }),
    step(1, { name: 'charlie', phase: '跑', dispatchChain: [{ line: 3, column: 9 }, { line: 12, column: 3 }] }),
    step(2, { name: 'delta', phase: '跑', dispatchChain: [{ line: 4, column: 9 }, { line: 12, column: 3 }] }),
    step(3, { kind: 'effect', name: 'git.exec', phase: '收尾', durationMs: 420, dispatchChain: [{ line: 6, column: 1 }] }),
  ]
}

/** 实例小卡存在性断言（按下标集合——metrics 重复块消重收敛）。 */
function expectInstanceCards(wrapper: VueWrapper, indexes: number[]): void {
  for (const index of indexes) {
    expect(testEl(wrapper, `wf-dag-instance-${index}`).exists()).toBe(true)
  }
}

function testEl(wrapper: VueWrapper, testid: string): ReturnType<VueWrapper['find']> {
  return wrapper.find(`[data-testid="${testid}"]`)
}

async function seed(sid: string, runs: WorkflowRunView[]): Promise<void> {
  api.session.workflowNextList.mockResolvedValueOnce({ runs })
  await useWorkflowNextStore().refresh(sid)
}

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  vi.clearAllMocks()
  api.session.workflowNextList.mockResolvedValue({ runs: [] })
  api.session.workflowAction.mockResolvedValue(undefined)
  api.config.listProviders.mockResolvedValue({ providers: [], scopedModels: undefined })
})

afterEach(() => {
  vi.unstubAllGlobals()
  __clearSessionCleanupRegistryForTest()
})

describe('WorkflowNextDag：静态骨架 × 实例挂接渲染', () => {
  function mountDag(steps: WorkflowStepView[] = forkJoinSteps(), dag: WorkflowStaticDag = forkJoinDag()): VueWrapper {
    return mount(WorkflowNextDag, {
      props: { dag, steps, runStatus: 'completed' },
    })
  }

  it('渲染 phase 分区列（从左到右 x 递增）与静态调用点节点；实例精确挂接为小卡', () => {
    const wrapper = mountDag()
    const clusters = wrapper.findAll('[data-testid^="wf-next-dag-cluster-"]').filter((c) => c.attributes('data-testid')?.includes('title') === false)
    expect(clusters.length).toBeGreaterThanOrEqual(3)
    // 节点卡：4 个静态节点（含 effect 节点）
    expect(wrapper.find('[data-testid="wf-next-dag-node-agent-L1-C1"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="wf-next-dag-node-effect-L6-C1"]').exists()).toBe(true)
    // 实例小卡按 dispatchChain 挂接（charlie/delta 帧命中）
    expectInstanceCards(wrapper, [0, 1, 2, 3])
    // 汇流总线 ×N 徽章（分叉与汇合各一条总线）
    expect(wrapper.findAll('[data-testid^="wf-next-dag-bus-badge-"]').length).toBe(2)
    wrapper.unmount()
  })

  it('实例小卡不显示模型名；已完成 <1s 显示 `<1s`；attempt > 1 显示角标', () => {
    const steps = [
      step(0, { name: 'fast', phase: '跑', durationMs: 420, dispatchChain: [{ line: 1, column: 1 }] }),
      step(1, { name: 'slow', phase: '跑', durationMs: 12_340, attempt: 2, dispatchChain: [{ line: 2, column: 1 }] }),
      step(2, { name: 'running', phase: '跑', status: 'running', dispatchChain: [{ line: 3, column: 1 }] }),
    ]
    const dag: WorkflowStaticDag = {
      nodes: [
        { id: 'agent-L1-C1', kind: 'agent', templateName: 'fast', matchPattern: '^fast$', phase: '跑', line: 1, col: 1, label: 'fast', phaseCertainty: 'single', possiblePhases: ['跑'] },
        { id: 'agent-L2-C1', kind: 'agent', templateName: 'slow', matchPattern: '^slow$', phase: '跑', line: 2, col: 1, label: 'slow', phaseCertainty: 'single', possiblePhases: ['跑'] },
        { id: 'agent-L3-C1', kind: 'agent', templateName: 'running', matchPattern: '^running$', phase: '跑', line: 3, col: 1, label: 'running', phaseCertainty: 'single', possiblePhases: ['跑'] },
      ],
      edges: [],
      phases: [{ name: '跑', order: 0 }],
      parallelGroups: [],
    }
    const wrapper = mountDag(steps, dag)
    const dagRoot = testEl(wrapper, 'wf-next-dag')
    expect(dagRoot.text()).not.toContain('m1')
    expect(dagRoot.text()).not.toContain('acme/')
    expect(dagRoot.text()).toContain('<1s')
    expect(dagRoot.text()).toContain('12s')
    expect(dagRoot.text()).toContain('a2')
    wrapper.unmount()
  })

  it('dispatchChain 未命中节点坐标 → rt- 派生节点如实呈现（永不丢弃实例）', () => {
    const steps = [step(0, { name: 'drift', dispatchChain: [{ line: 99, column: 7 }] })]
    const wrapper = mountDag(steps)
    expect(wrapper.find('[data-testid="wf-next-dag-node-rt-L99-C7"]').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-dag-instance-0').exists()).toBe(true)
    wrapper.unmount()
  })

  it('老 run 无 dispatchChain：phase 等值 + 名称正则 legacy 匹配仍挂接静态节点', () => {
    const steps = [
      step(0, { name: 'start', phase: '准备' }),
      step(1, { name: 'charlie', phase: '跑' }),
    ]
    const wrapper = mountDag(steps)
    expect(testEl(wrapper, 'wf-dag-instance-0').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-dag-instance-1').exists()).toBe(true)
    wrapper.unmount()
  })

  it('点击实例小卡上抛 select(step)；再点由父层 toggle；点空白上抛 null；effect 实例同样可点', async () => {
    const wrapper = mountDag()
    await testEl(wrapper, 'wf-dag-instance-1').trigger('pointerdown')
    await testEl(wrapper, 'wf-dag-instance-1').trigger('pointerup')
    expect(wrapper.emitted('select')).toHaveLength(1)
    expect(wrapper.emitted('select')?.[0]?.[0]).toMatchObject({ stepIndex: 1 })

    // effect 实例可选中（不是点不动的死卡）
    await testEl(wrapper, 'wf-dag-instance-3').trigger('pointerdown')
    await testEl(wrapper, 'wf-dag-instance-3').trigger('pointerup')
    expect(wrapper.emitted('select')?.[1]?.[0]).toMatchObject({ stepIndex: 3, kind: 'effect' })

    // 空白画布点击 → 取消选中
    await testEl(wrapper, 'wf-next-dag-svg').trigger('pointerdown', { clientX: 1, clientY: 1 })
    await testEl(wrapper, 'wf-next-dag-svg').trigger('pointerup')
    expect(wrapper.emitted('select')?.[2]?.[0]).toBeNull()
    wrapper.unmount()
  })

  it('selectedKey 指向实例 → 节点 data-selected + 上下游闭包边 data-highlighted（含总线族全部段）', () => {
    const wrapper = mount(WorkflowNextDag, {
      props: { dag: forkJoinDag(), steps: forkJoinSteps(), runStatus: 'completed', selectedKey: '1:1' },
    })
    // charlie 的闭包传递到扇入/扇出对端：分叉族（start→charlie+delta 1→2 总线）与
    // 汇合族（charlie+delta→effect 2→1 总线）全部段高亮——不只是主 path：目标支段、
    // 两侧竖总线、源支段全部随族边变色（选中 delta 时 delta 支段也必须变）
    expect(testEl(wrapper, 'wf-next-dag-edge-edge-0').attributes('data-highlighted')).toBe('true')
    expect(testEl(wrapper, 'wf-next-dag-edge-edge-2').attributes('data-highlighted')).toBe('true')
    const targetSegs = wrapper.findAll('[data-testid^="wf-next-dag-bus-target-"]')
    const neutralSegs = wrapper.findAll('[data-testid^="wf-next-dag-bus-neutral-"]')
    expect(targetSegs.length).toBeGreaterThanOrEqual(3)
    expect(neutralSegs.length).toBeGreaterThanOrEqual(4)
    for (const el of [...targetSegs, ...neutralSegs]) {
      expect(el.attributes('data-highlighted')).toBe('true')
    }
    // 闭包高亮覆盖：≥ 2 主边 + 全部总线支段
    expect(wrapper.findAll('[data-highlighted="true"]').length).toBeGreaterThanOrEqual(7)
    expect(wrapper.find('[data-testid="wf-next-dag-node-agent-L3-C9"]').attributes('data-selected')).toBe('true')
    wrapper.unmount()
  })

  it('汇流总线渲染拆分：目标支段单独组带 marker-end 箭头 + data-to-target；主干与中性段不带箭头', () => {
    const wrapper = mount(WorkflowNextDag, {
      props: { dag: forkJoinDag(), steps: forkJoinSteps(), runStatus: 'completed' },
    })
    const targetSegs = wrapper.findAll('[data-testid^="wf-next-dag-bus-target-"]')
    const neutralSegs = wrapper.findAll('[data-testid^="wf-next-dag-bus-neutral-"]')
    // 两个总线族共 3 条目标支段（1→2 族 2 条 + 2→1 族 1 条）
    expect(targetSegs).toHaveLength(3)
    for (const el of targetSegs) {
      expect(el.attributes('marker-end')).toBe('url(#wf-dag-arrow)')
      expect(el.attributes('data-to-target')).toBe('true')
    }
    expect(neutralSegs.length).toBeGreaterThanOrEqual(4)
    for (const el of neutralSegs) {
      expect(el.attributes('marker-end')).toBeUndefined()
    }
    // bus 主 path（主干横段）不带箭头——终点落在目标侧竖总线非卡片端口
    for (const id of ['edge-edge-0', 'edge-edge-2']) {
      const main = testEl(wrapper, `wf-next-dag-${id}`)
      expect(main.attributes('marker-end')).toBeUndefined()
    }
    // 旧 stub testid 退役（stubs 字段已删）
    expect(wrapper.find('[data-testid^="wf-next-dag-edge-stub-"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('无选中时总线段与主边均不高亮（高亮随选中闭包，不是常驻）', () => {
    const wrapper = mount(WorkflowNextDag, {
      props: { dag: forkJoinDag(), steps: forkJoinSteps(), runStatus: 'completed', selectedKey: null },
    })
    expect(wrapper.findAll('[data-highlighted="true"]')).toHaveLength(0)
    wrapper.unmount()
  })

  it('零实例 + run 终局 → 节点 data-state=skipped 淡化；运行中 → pending', () => {
    const wrapper = mountDag([])
    // data-state 挂在节点卡片内层 g（主体淡化 skipped）
    expect(wrapper.find('[data-testid="wf-next-dag-node-agent-L1-C1"] g[data-state]').attributes('data-state')).toBe('skipped')
    const running = mount(WorkflowNextDag, { props: { dag: forkJoinDag(), steps: [], runStatus: 'running' } })
    expect(running.find('[data-testid="wf-next-dag-node-agent-L1-C1"] g[data-state]').attributes('data-state')).toBe('pending')
    running.unmount()
    wrapper.unmount()
  })

  it('零调用点蓝图显示空态摘要（不渲染分区）', () => {
    const wrapper = mount(WorkflowNextDag, {
      props: { dag: { nodes: [], edges: [], phases: [], parallelGroups: [] }, steps: [], runStatus: 'completed' },
    })
    expect(testEl(wrapper, 'wf-next-dag-empty').exists()).toBe(true)
    expect(wrapper.findAll('[data-testid^="wf-next-dag-cluster-"]').length).toBe(0)
    wrapper.unmount()
  })
})

describe('WorkflowNextDag：初始 fit 序列（过渡态小尺寸 → RO 稳定尺寸重 fit）', () => {
  /** 受控 RO stub：记录回调，测试手动触发（模拟挂载过渡态 → 布局稳定）。 */
  let roCallback: ResizeObserverCallback | undefined
  class ManualResizeObserver {
    constructor(cb: ResizeObserverCallback) {
      roCallback = cb
    }
    observe(): void {}
    disconnect(): void {
      roCallback = undefined
    }
    unobserve(): void {}
  }

  /** svg getBoundingClientRect stub（jsdom 无布局，按序列返回受控尺寸）。 */
  function stubSvgRect(width: number, height: number): void {
    vi.spyOn(SVGElement.prototype, 'getBoundingClientRect').mockReturnValue({
      width,
      height,
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: width,
      bottom: height,
      toJSON: () => ({}),
    } as DOMRect)
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('挂载过渡态量到窄视口（fit-width 缩到 40%）后，RO 上报稳定尺寸时 fit 态自动重 fit 恢复可读缩放（≥75%）', async () => {
    vi.stubGlobal('ResizeObserver', ManualResizeObserver)
    stubSvgRect(300, 150) // 过渡态：overlay rect 未推送，svg 保持固有尺寸窄视口

    const wrapper = mount(WorkflowNextDag, {
      props: { dag: forkJoinDag(), steps: forkJoinSteps(), runStatus: 'completed' },
    })
    await flushPromises()
    // 过渡态 fit-width：内容宽 652 → (300-40)/652 ≈ 0.40（真机缺陷形态：过渡态小 rect 被写进缩放）
    const zoomText = () => testEl(wrapper, 'wf-next-dag-zoom-value').text()
    expect(Number.parseInt(zoomText(), 10)).toBeLessThanOrEqual(45)

    // 布局稳定：RO 上报真实尺寸（fit 态自动重 fit）→ (1200-40)/652 ≈ 1.8 → k 封顶 1 → 100%
    stubSvgRect(1200, 520)
    roCallback?.([], {} as ResizeObserver)
    await flushPromises()
    expect(Number.parseInt(zoomText(), 10)).toBeGreaterThanOrEqual(75)
    wrapper.unmount()
  })

  it('free 态（用户接管）下 RO 回调不重 fit；「适应窗口」恢复 fit 并居中', async () => {
    vi.stubGlobal('ResizeObserver', ManualResizeObserver)
    stubSvgRect(1200, 520)
    const wrapper = mount(WorkflowNextDag, {
      props: { dag: forkJoinDag(), steps: forkJoinSteps(), runStatus: 'completed' },
    })
    await flushPromises()
    expect(Number.parseInt(testEl(wrapper, 'wf-next-dag-zoom-value').text(), 10)).toBeGreaterThanOrEqual(75)

    // 用户滚轮接管 → free
    await testEl(wrapper, 'wf-next-dag-svg').trigger('wheel', { deltaY: -240, clientX: 100, clientY: 100 })
    expect(testEl(wrapper, 'wf-next-dag-back-to-fit').exists()).toBe(true)
    stubSvgRect(1200, 300)
    roCallback?.([], {} as ResizeObserver)
    await flushPromises()
    // free 态不被覆盖（接管后自动 fit 停用）
    expect(testEl(wrapper, 'wf-next-dag-back-to-fit').exists()).toBe(true)

    // 「适应窗口」→ 回 fit + 居中（zoom 回到按当前尺寸的 fit 值 ≥75%）
    await testEl(wrapper, 'wf-next-dag-fit').trigger('click')
    stubSvgRect(1200, 520)
    expect(Number.parseInt(testEl(wrapper, 'wf-next-dag-zoom-value').text(), 10)).toBeGreaterThanOrEqual(75)
    wrapper.unmount()
  })
})

describe('WorkflowNextRunDetail：段控与默认视图（无蓝图 run 隐藏段控）', () => {
  async function mountDetail(runId: string): Promise<VueWrapper> {
    const wrapper = mount(WorkflowNextRunDetail, {
      props: { sessionId: SID, runId },
      global: { plugins: [pinia] },
    })
    await flushPromises()
    return wrapper
  }

  it('有静态蓝图 → 默认 DAG、段控可见；手动切列表后同 run 刷新不覆盖，切 run 重置默认', async () => {
    const dag = forkJoinDag()
    const run1 = makeRunView({ runId: 'run-dag-1', dag, steps: forkJoinSteps() })
    const run2 = makeRunView({ runId: 'run-dag-2', dag, steps: forkJoinSteps() })
    await seed(SID, [run1, run2])

    const wrapper = await mountDetail('run-dag-1')
    expect(testEl(wrapper, 'wf-next-dag').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-detail-view-dag').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-step-0').exists()).toBe(false)

    // 点击实例 → selectedKey 高亮（toggle 语义）
    await testEl(wrapper, 'wf-dag-instance-1').trigger('pointerdown')
    await testEl(wrapper, 'wf-dag-instance-1').trigger('pointerup')
    expect(testEl(wrapper, 'wf-next-dag-node-agent-L3-C9').attributes('data-selected')).toBe('true')
    await testEl(wrapper, 'wf-dag-instance-1').trigger('pointerdown')
    await testEl(wrapper, 'wf-dag-instance-1').trigger('pointerup')
    expect(testEl(wrapper, 'wf-next-dag-node-agent-L3-C9').attributes('data-selected')).toBeUndefined()

    // 手动切列表
    await testEl(wrapper, 'wf-next-detail-view-list').trigger('click')
    expect(testEl(wrapper, 'wf-next-dag').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-step-0').exists()).toBe(true)

    // 同 run 重新拉取 → 保留用户选择
    await seed(SID, [makeRunView({ runId: 'run-dag-1', dag, steps: forkJoinSteps() }), run2])
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-dag').exists()).toBe(false)

    // 切 run → 重置默认 DAG
    await wrapper.setProps({ runId: 'run-dag-2' })
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-dag').exists()).toBe(true)
    wrapper.unmount()
  })

  it('无静态蓝图（view.dag 缺席）→ 段控整体隐藏、恒列表、无伪可点 DAG 项', async () => {
    const legacy = makeRunView({ runId: 'run-legacy', steps: [step(0), step(1, { startedAt: 1005, settledAt: 1020 })] })
    await seed(SID, [legacy])
    const wrapper = await mountDetail('run-legacy')
    expect(testEl(wrapper, 'wf-next-dag').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-step-0').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-detail-view-mode').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-detail-view-dag').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-detail-view-list').exists()).toBe(false)
    wrapper.unmount()
  })

  it('解析成功但零调用点蓝图（纯门禁）→ 无 DAG 拓扑，段控隐藏回落列表', async () => {
    const emptyDag = makeRunView({
      runId: 'run-gate',
      dag: { nodes: [], edges: [], phases: [], parallelGroups: [] },
      steps: [step(0, { kind: 'effect', name: 'gate.check' })],
    })
    await seed(SID, [emptyDag])
    const wrapper = await mountDetail('run-gate')
    expect(testEl(wrapper, 'wf-next-dag').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-detail-view-mode').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-step-0').exists()).toBe(true)
    wrapper.unmount()
  })
})

describe('WorkflowNextDag · P2-4/P3 视口与副本交互一致性', () => {
  it('工具条 +/- 手动缩放切 free（不被 RO 冲掉）；「适应窗口」回 fit 恢复自动适配', async () => {
    let roCallback: ResizeObserverCallback | undefined
    class ManualResizeObserver {
      constructor(cb: ResizeObserverCallback) { roCallback = cb }
      observe(): void {}
      disconnect(): void {}
      unobserve(): void {}
    }
    vi.stubGlobal('ResizeObserver', ManualResizeObserver)
    const stubRect = (width: number, height: number): void => {
      vi.spyOn(SVGElement.prototype, 'getBoundingClientRect').mockReturnValue({
        width, height, x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, toJSON: () => ({}),
      } as DOMRect)
    }
    stubRect(1200, 520)
    const wrapper = mount(WorkflowNextDag, { props: { dag: forkJoinDag(), steps: forkJoinSteps(), runStatus: 'completed' } })
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-dag-back-to-fit').exists()).toBe(false)

    await testEl(wrapper, 'wf-next-dag-zoom-in').trigger('click')
    expect(testEl(wrapper, 'wf-next-dag-back-to-fit').exists()).toBe(true)
    const zoomAfterIn = testEl(wrapper, 'wf-next-dag-zoom-value').text()
    stubRect(800, 400)
    roCallback?.([], {} as ResizeObserver)
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-dag-zoom-value').text()).toBe(zoomAfterIn)

    await testEl(wrapper, 'wf-next-dag-zoom-out').trigger('click')
    expect(testEl(wrapper, 'wf-next-dag-back-to-fit').exists()).toBe(true)

    await testEl(wrapper, 'wf-next-dag-fit').trigger('click')
    expect(testEl(wrapper, 'wf-next-dag-back-to-fit').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-dag-hint').exists()).toBe(true)
    wrapper.unmount()
    vi.restoreAllMocks()
  })

  it('缺省 default 阶段列标题显示 i18n「默认阶段」而非裸内部常量 default', () => {
    const dag: WorkflowStaticDag = {
      nodes: [
        { id: 'agent-L1-C1', kind: 'agent', templateName: 'a', matchPattern: '^a$', phase: 'default', line: 1, col: 1, label: 'a', phaseCertainty: 'unphase', possiblePhases: [] },
        { id: 'agent-L2-C1', kind: 'agent', templateName: 'b', matchPattern: '^b$', phase: 'default', line: 2, col: 1, label: 'b', phaseCertainty: 'unphase', possiblePhases: [] },
      ],
      edges: [{ id: 'edge-0', from: 'agent-L1-C1', to: 'agent-L2-C1', kind: 'sequence' }],
      phases: [],
      parallelGroups: [],
    }
    const wrapper = mount(WorkflowNextDag, { props: { dag, steps: [], runStatus: 'completed' } })
    const title = testEl(wrapper, 'wf-next-dag-cluster-title-default')
    expect(title.exists()).toBe(true)
    expect(title.text()).toContain('默认阶段')
    expect(title.find('title').text()).toBe('默认阶段')
    wrapper.unmount()
  })

  it('P3-3 复制节点点击第二个 phase 副本选中该副本实例而非第一副本实例', async () => {
    const node: WorkflowStaticDag['nodes'][number] = {
      id: 'agent-L2-C10', kind: 'agent', templateName: 'w', matchPattern: '^w$', phase: 'default',
      line: 2, col: 10, label: 'w', phaseCertainty: 'multi', possiblePhases: ['P1', 'P2'],
    }
    const dag: WorkflowStaticDag = {
      nodes: [node], edges: [], phases: [{ name: 'P1', order: 0 }, { name: 'P2', order: 1 }], parallelGroups: [],
    }
    const steps: WorkflowStepView[] = [
      step(0, { name: 'in-p1', phase: 'P1', dispatchChain: [{ line: 2, column: 10 }] }),
      step(1, { name: 'in-p2', phase: 'P2', dispatchChain: [{ line: 2, column: 10 }] }),
    ]
    const wrapper = mount(WorkflowNextDag, { props: { dag, steps, runStatus: 'completed' } })
    const replicas = wrapper.findAll('[data-wf-dag-node="agent-L2-C10"]')
    expect(replicas).toHaveLength(2)
    const second = replicas.find((r) => r.attributes('data-wf-dag-phase') === 'P2')
    expect(second?.exists()).toBe(true)
    expect(second?.attributes('data-wf-dag-key')).toBe('agent-L2-C10@P2')
    // 第二副本内只有实例 1 小卡，实例 0 在第一副本内
    expect(second?.find('[data-testid="wf-dag-instance-1"]').exists()).toBe(true)
    expect(second?.find('[data-testid="wf-dag-instance-0"]').exists()).toBe(false)

    await second!.trigger('pointerdown', { clientX: 10, clientY: 10 })
    await second!.trigger('pointerup', { clientX: 10, clientY: 10 })
    const events = wrapper.emitted('select')
    expect(events).toHaveLength(1)
    expect(events?.[0]?.[0]).toMatchObject({ stepIndex: 1, phase: 'P2', name: 'in-p2' })
    wrapper.unmount()
  })

  it('RunDetail 切 run（同一脚本 node id 集相同）后 DAG 视口重置为 fit', async () => {
    const dag = forkJoinDag()
    const run1 = makeRunView({ runId: 'run-vp-1', dag, steps: forkJoinSteps() })
    const run2 = makeRunView({ runId: 'run-vp-2', dag, steps: forkJoinSteps() })
    await seed(SID, [run1, run2])
    const wrapper = mount(WorkflowNextRunDetail, {
      props: { sessionId: SID, runId: 'run-vp-1' },
      global: { plugins: [pinia] },
    })
    await flushPromises()
    await testEl(wrapper, 'wf-next-dag-svg').trigger('wheel', { deltaY: -240, clientX: 100, clientY: 100 })
    expect(testEl(wrapper, 'wf-next-dag-back-to-fit').exists()).toBe(true)

    await wrapper.setProps({ runId: 'run-vp-2' })
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-dag').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-dag-back-to-fit').exists()).toBe(false)
    wrapper.unmount()
  })
})

/**
 * 汇流总线连通线段集硬不变量（dag-bus-geometry）：从 layoutDag + layoutEdges 的真实
 * 产物收集总线族全部渲染线段（主干 + 两侧竖总线 + 所有支段），按 0.5px 容差合并
 * 端点建无向图，断言：
 * a. 每个源节点右端口沿段图 BFS 可达每个目标节点左端口（连通性）；
 * b. 图中不存在度数 = 1 的非端口悬空端点（度为 1 的顶点必为某源右端口或目标左端口）；
 * c. 目标支段全部落在带箭头的 targetBranches 组（toTarget 语义）。
 */

function staticNode(id: string, phase: string, label = id): WorkflowStaticDag['nodes'][number] {
  return {
    id,
    kind: 'agent',
    templateName: label,
    matchPattern: `^${label}$`,
    phase,
    line: 1,
    col: 1,
    label,
    phaseCertainty: 'single',
    possiblePhases: [phase],
  }
}

function edge(id: string, from: string, to: string, kind: 'sequence' | 'dataflow'): WorkflowStaticDag['edges'][number] {
  return { id, from, to, kind }
}

/** 1→3 扇出蓝图：seed(phase A) → Promise.all[x1,x2,x3](phase B)。 */
function fanOut3(): WorkflowStaticDag {
  const x = [staticNode('agent-L3-C9', 'B', 'x1'), staticNode('agent-L4-C9', 'B', 'x2'), staticNode('agent-L5-C9', 'B', 'x3')]
  return {
    nodes: [staticNode('agent-L1-C1', 'A', 'seed'), ...x],
    edges: [edge('e0', 'agent-L1-C1', 'agent-L3-C9', 'sequence'), edge('e1', 'agent-L1-C1', 'agent-L4-C9', 'sequence'), edge('e2', 'agent-L1-C1', 'agent-L5-C9', 'sequence')],
    phases: [
      { name: 'A', order: 0 },
      { name: 'B', order: 1 },
    ],
    parallelGroups: [['agent-L3-C9', 'agent-L4-C9', 'agent-L5-C9']],
  }
}

/** 3→1 汇合蓝图：Promise.all[x1,x2,x3](phase A) → merger(phase B)。 */
function fanIn3(): WorkflowStaticDag {
  const x = [staticNode('agent-L1-C1', 'A', 'x1'), staticNode('agent-L2-C1', 'A', 'x2'), staticNode('agent-L3-C1', 'A', 'x3')]
  return {
    nodes: [...x, staticNode('agent-L5-C1', 'B', 'merger')],
    edges: [edge('e0', 'agent-L1-C1', 'agent-L5-C1', 'dataflow'), edge('e1', 'agent-L2-C1', 'agent-L5-C1', 'dataflow'), edge('e2', 'agent-L3-C1', 'agent-L5-C1', 'dataflow')],
    phases: [
      { name: 'A', order: 0 },
      { name: 'B', order: 1 },
    ],
    parallelGroups: [['agent-L1-C1', 'agent-L2-C1', 'agent-L3-C1']],
  }
}

/** 多列 1→N→1：seed(A) → [m1,m2](B) → merger(C)，两族总线跨三列。 */
function fanOutInChain(): WorkflowStaticDag {
  return {
    nodes: [
      staticNode('agent-L1-C1', 'A', 'seed'),
      staticNode('agent-L3-C9', 'B', 'm1'),
      staticNode('agent-L4-C9', 'B', 'm2'),
      staticNode('agent-L6-C1', 'C', 'merger'),
    ],
    edges: [
      edge('e0', 'agent-L1-C1', 'agent-L3-C9', 'sequence'),
      edge('e1', 'agent-L1-C1', 'agent-L4-C9', 'sequence'),
      edge('e2', 'agent-L3-C9', 'agent-L6-C1', 'dataflow'),
      edge('e3', 'agent-L4-C9', 'agent-L6-C1', 'dataflow'),
    ],
    phases: [
      { name: 'A', order: 0 },
      { name: 'B', order: 1 },
      { name: 'C', order: 2 },
    ],
    parallelGroups: [['agent-L3-C9', 'agent-L4-C9']],
  }
}

/** 段图端点合并的容差（px，与 COINCIDE_EPS 同档）。 */
const MERGE_EPS = 0.5
/** 端口档（主体高中点，layout.PORT_OFFSET_MID）。 */
const PORT_OFFSET_MID = 22
/** 端点键的量化倍率（0.5px 容差 → 每 1px 两格）。 */
const KEY_SCALE = 2

/** 段图顶点（含端口标记）。 */
type GraphVertex = {
  p: DagPoint
  /** 顶点角色：source-port（源右端口）/ target-port（目标左端口）/ inner。 */
  role: 'source-port' | 'target-port' | 'inner'
  adj: Set<GraphVertex>
}

function vertexKey(p: DagPoint): string {
  return `${Math.round(p.x * KEY_SCALE)}:${Math.round(p.y * KEY_SCALE)}`
}

/** 线段集合 → 合并端点的无向图（0.5px 容差：key 量化 0.5px）。 */
function buildGraph(segments: DagPoint[][]): Map<string, GraphVertex> {
  const vertices = new Map<string, GraphVertex>()
  const vertexOf = (p: DagPoint, role: GraphVertex['role']): GraphVertex => {
    const key = vertexKey(p)
    let v = vertices.get(key)
    if (v === undefined) {
      v = { p, role, adj: new Set() }
      vertices.set(key, v)
    }
    if (role !== 'inner') v.role = role
    return v
  }
  for (const seg of segments) {
    for (let i = 0; i + 1 < seg.length; i++) {
      const a = vertexOf(seg[i], 'inner')
      const b = vertexOf(seg[i + 1], 'inner')
      a.adj.add(b)
      b.adj.add(a)
    }
  }
  return vertices
}

/** 两点是否重合（端口匹配用 0.5px 容差）。 */
function samePoint(a: DagPoint, b: DagPoint): boolean {
  return Math.abs(a.x - b.x) <= MERGE_EPS && Math.abs(a.y - b.y) <= MERGE_EPS
}

/** 断言一个 DAG 的总线族连通性与无悬空端点。 */
function assertBusConnectivity(dag: WorkflowStaticDag): void {
  const layout = layoutDag(dag)
  const edges = layoutEdges(dag, layout)
  const busEdges = edges.filter((le) => le.shape === 'bus')
  expect(busEdges.length, '应有汇流总线族').toBeGreaterThan(0)

  /** 某节点的右端口（源侧）/ 左端口（目标侧）坐标（端口档 = 主体高中点 22）。 */
  const nodePort = (id: string, side: 'source' | 'target'): DagPoint => {
    const ln = layout.nodes.find((n) => n.node.id === id)
    expect(ln, `节点 ${id} 应在布局中`).toBeDefined()
    return { x: side === 'source' ? ln!.x + DAG_NODE_W : ln!.x, y: ln!.y + PORT_OFFSET_MID }
  }
  const isSomePort = (p: DagPoint): boolean =>
    dag.nodes.some((n) => samePoint(nodePort(n.id, 'source'), p) || samePoint(nodePort(n.id, 'target'), p))

  for (const le of busEdges) {
    const segs = le.busSegments
    expect(segs, 'bus 形态必须携带连通线段集').toBeDefined()

    // c. toTarget 语义：目标支段全部落在 targetBranches 组（渲染带 marker-end 的那组），
    //    每条终点 = 某目标节点左端口、起点在目标侧竖总线上；源支段端点为源右端口
    expect(segs!.targetBranches.length, '每目标一条带箭头支段').toBeGreaterThan(0)
    expect(segs!.sourceBranches.length, '每源一条源支段').toBeGreaterThan(0)
    for (const br of segs!.targetBranches) {
      expect(br.length).toBeGreaterThanOrEqual(2) // 支段至少两端点
      const start = br[0]
      const end = br[br.length - 1]
      expect(isSomePort(end), `目标支段终点 ${JSON.stringify(end)} 应为某节点左/右端口`).toBe(true)
      expect(
        dag.nodes.some((n) => samePoint(nodePort(n.id, 'target'), end)),
        `目标支段终点 ${JSON.stringify(end)} 应为目标左端口`,
      ).toBe(true)
      expect(start.x, '目标支段起点在目标竖总线上').toBe(segs!.targetBranches[0][0].x)
    }
    for (const br of segs!.sourceBranches) {
      const start = br[0]
      expect(
        dag.nodes.some((n) => samePoint(nodePort(n.id, 'source'), start)),
        `源支段起点 ${JSON.stringify(start)} 应为源右端口`,
      ).toBe(true)
    }

    const segments = [segs!.sourceBar, segs!.targetBar, segs!.trunk, ...segs!.sourceBranches, ...segs!.targetBranches].filter((s) => s.length >= 2)
    expect(segments.length, '线段集非空').toBeGreaterThan(0)

    // 端口顶点集合（来自支段端点——不依赖并行组启发）
    const sourcePortPoints = segs!.sourceBranches.map((b) => b[0])
    const targetPortPoints = segs!.targetBranches.map((b) => b[b.length - 1])

    // 竖总线覆盖范围断言：所有源/目标支段 y 与 junctionY 都落在两侧竖总线上（含折点）
    const barYs = (bar: DagPoint[]): number[] => bar.map((p) => p.y)
    for (const y of [...sourcePortPoints.map((p) => p.y), segs!.junctionY]) {
      expect(barYs(segs!.sourceBar)).toContain(y)
    }
    for (const y of [...targetPortPoints.map((p) => p.y), segs!.junctionY]) {
      expect(barYs(segs!.targetBar)).toContain(y)
    }
    // junctionY 落在两侧竖总线范围内
    const minY = Math.min(...barYs(segs!.sourceBar), ...barYs(segs!.targetBar))
    const maxY = Math.max(...barYs(segs!.sourceBar), ...barYs(segs!.targetBar))
    expect(segs!.junctionY).toBeGreaterThanOrEqual(minY)
    expect(segs!.junctionY).toBeLessThanOrEqual(maxY)

    const graph = buildGraph(segments)
    // 角色标记：段端点若与端口重合则标端口
    for (const p of [...sourcePortPoints, ...targetPortPoints]) {
      const v = graph.get(vertexKey(p))
      if (v !== undefined) v.role = sourcePortPoints.some((s) => samePoint(s, p)) ? 'source-port' : 'target-port'
    }

    // a. 连通性：每源右端口 → 每目标左端口
    for (const sp of sourcePortPoints) {
      const sv = graph.get(vertexKey(sp))
      expect(sv, `源端口 ${JSON.stringify(sp)} 应落在段图上`).toBeDefined()
      const reached = bfsReachable(sv!)
      for (const tp of targetPortPoints) {
        const tv = graph.get(vertexKey(tp))
        expect(tv, `目标端口 ${JSON.stringify(tp)} 应落在段图上`).toBeDefined()
        expect(reached.has(vertexKey(tp)), `源 ${JSON.stringify(sp)} 应可达目标 ${JSON.stringify(tp)}`).toBe(true)
      }
    }

    // b. 无度数 1 的非端口悬空端点
    for (const v of graph.values()) {
      if (v.adj.size === 1) {
        const isPort =
          sourcePortPoints.some((p) => samePoint(p, v.p)) || targetPortPoints.some((p) => samePoint(p, v.p))
        expect(isPort, `度数 1 的悬空端点 ${JSON.stringify(v.p)}（角色 ${v.role}）必须是端口`).toBe(true)
      }
    }
  }
}

function bfsReachable(start: GraphVertex): Set<string> {
  const seen = new Set<string>([vertexKey(start.p)])
  const queue = [start]
  while (queue.length > 0) {
    const cur = queue.shift() as GraphVertex
    for (const next of cur.adj) {
      const key = vertexKey(next.p)
      if (!seen.has(key)) {
        seen.add(key)
        queue.push(next)
      }
    }
  }
  return seen
}

describe('汇流总线连通线段集（硬不变量）', () => {
  it('1→3 扇出：源端口到全部目标端口连通；无非端口悬空端点；目标支段全带箭头组', () => {
    assertBusConnectivity(fanOut3())
  })

  it('3→1 汇合：三源端口到目标端口连通；无非端口悬空端点', () => {
    assertBusConnectivity(fanIn3())
  })

  it('多列 1→N→1：两族总线分别连通且无悬空端点', () => {
    assertBusConnectivity(fanOutInChain())
  })
})


/**
 * P2-8 补强几何不变量（P1-3 / P1-4 / P1-5 回归网）：
 * 1. busSegments 每一段（sourceBar/targetBar/trunk/sourceBranches/targetBranches）逐段轴对齐、
 *    无零长段、不落入任何卡片障碍盒（端口贴边按 segHitsBox 开区间语义不算穿，零豁免）；
 * 2. 吸收完整性：bus 承载边的 (edge.id + absorbedEdgeIds) 全部 from/to 节点都有对应源/目标
 *    支段覆盖（源支段起点 = 源右端口，目标支段终点 = 目标左端口、起点在目标侧竖总线 x），
 *    支段数 = 唯一源/目标数（不漏源支段也不塞无关节点支段）；le.points ≡ busSegments.trunk；
 * 3. 全图边守恒：每条静态边在 输出主边 ∪ absorbedEdgeIds ∪ mergedEdgeIds 中恰好出现一次
 *   （不多不少——抓 laneKey 碰撞丢边/吞源）；非 bus 主边同样正交不穿卡。
 */
function assertBusGeometryInvariants(dag: WorkflowStaticDag): void {
  const layout = layoutDag(dag)
  const les = layoutEdges(dag, layout)
  const portY = (ln: { y: number }): number => ln.y + PORT_OFFSET_MID
  const lnOf = (id: string): (typeof layout.nodes)[number] => {
    const ln = layout.nodes.find((n) => n.node.id === id)
    expect(ln, `节点 ${id} 应在布局中`).toBeDefined()
    return ln!
  }

  // 3. 全图边守恒（每条静态边恰好被一份输出几何承载）
  const allCovered = les.flatMap((le) => [le.edge.id, ...(le.absorbedEdgeIds ?? []), ...(le.mergedEdgeIds ?? [])])
  expect(allCovered.length, '边不应重复被吸收/重复输出').toBe(new Set(allCovered).size)
  expect(new Set(allCovered).size, '每条静态边都应有几何承载（不丢边）').toBe(dag.edges.length)
  for (const id of allCovered) expect(dag.edges.some((e) => e.id === id), `覆盖边 id ${id} 属于 DAG`).toBe(true)

  for (const le of les) {
    if (le.shape !== 'bus') {
      // 非 bus 边：折点轴对齐无零长，曲线采样不落入非端点卡体
      for (let i = 1; i < le.points.length; i++) {
        const a = le.points[i - 1]
        const b = le.points[i]
        expect(a.x === b.x || a.y === b.y, `非 bus 边 ${le.edge.id} 段正交`).toBe(true)
        expect(a.x === b.x && a.y === b.y, `非 bus 边 ${le.edge.id} 无零长段`).toBe(false)
      }
      for (const p of samplePathD(le.d)) {
        for (const ln of layout.nodes) {
          if (ln.node.id === le.edge.from || ln.node.id === le.edge.to) continue
          expect(segHitsBox(p, p, obstacleBox(ln, DAG_NODE_W)), `非 bus 边 ${le.edge.id} 采样不穿 ${ln.key}`).toBe(false)
        }
      }
      continue
    }

    const segs = le.busSegments
    expect(segs, 'bus 形态必带 busSegments').toBeDefined()
    const s = segs!
    // le.d 主 path 与 busSegments.trunk 同源同折点（不画两套不一致的线）
    expect(le.points).toEqual(s.trunk)

    const polys: DagPoint[][] = [s.sourceBar, s.targetBar, s.trunk, ...s.sourceBranches, ...s.targetBranches]
    for (const poly of polys) {
      for (let i = 1; i < poly.length; i++) {
        const a = poly[i - 1]
        const b = poly[i]
        expect(a.x === b.x || a.y === b.y, `总线段必须轴对齐 (${a.x},${a.y})->(${b.x},${b.y})`).toBe(true)
        expect(a.x === b.x && a.y === b.y, '总线段不应有零长段').toBe(false)
        for (const ln of layout.nodes) {
          expect(segHitsBox(a, b, obstacleBox(ln, DAG_NODE_W)), `总线段 (${a.x},${a.y})->(${b.x},${b.y}) 穿卡 ${ln.key}`).toBe(false)
        }
      }
    }
    for (const p of samplePathD(le.d)) {
      for (const ln of layout.nodes) {
        expect(segHitsBox(p, p, obstacleBox(ln, DAG_NODE_W)), `trunk 圆角 path 采样点不穿卡 ${ln.key}`).toBe(false)
      }
    }

    // 2. 吸收完整性：family 全部静态边的 from/to 与支段端口一一对应
    const famIds = new Set([le.edge.id, ...(le.absorbedEdgeIds ?? [])])
    const famEdges = dag.edges.filter((e) => famIds.has(e.id))
    expect(famEdges.length).toBe(le.busCount)
    const fromIds = [...new Set(famEdges.map((e) => e.from))].sort()
    const toIds = [...new Set(famEdges.map((e) => e.to))].sort()
    expect(s.sourceBranches).toHaveLength(fromIds.length)
    expect(s.targetBranches).toHaveLength(toIds.length)
    const branchSourceKeys = s.sourceBranches.map((br) => `${br[0].x}:${br[0].y}`).sort()
    const expectedSourceKeys = fromIds.map((id) => {
      const ln = lnOf(id)
      return `${ln.x + DAG_NODE_W}:${portY(ln)}`
    }).sort()
    expect(branchSourceKeys).toEqual(expectedSourceKeys)

    const branchTargetKeys = s.targetBranches.map((br) => `${br[br.length - 1].x}:${br[br.length - 1].y}`).sort()
    const expectedTargetKeys = toIds.map((id) => {
      const ln = lnOf(id)
      return `${ln.x}:${portY(ln)}`
    }).sort()
    expect(branchTargetKeys).toEqual(expectedTargetKeys)
    // 目标支段起点在目标侧竖总线 x，且方向右向进入左端口（不反向穿卡）
    const targetBarX = s.targetBar[0].x
    for (const br of s.targetBranches) {
      expect(br[0].x).toBe(targetBarX)
      expect(br[br.length - 1].x).toBeGreaterThan(br[0].x)
    }
  }
}

describe('P2-8 补强：busSegments 全段正交零穿卡 + 吸收完整性 + 边守恒', () => {
  it('原有三组连通蓝图同时通过全段几何与吸收完整性断言', () => {
    for (const dag of [fanOut3(), fanIn3(), fanOutInChain()]) assertBusGeometryInvariants(dag)
  })

  it('P1-3/P1-5 H1 出超容与 T1 入超容共享 H1→T1：U1/U2/U3 入边不消失、不被错画成 H1 发出', () => {
    const nodes = [
      staticNode('H1', 'A'), staticNode('U1', 'A'), staticNode('U2', 'A'), staticNode('U3', 'A'),
      staticNode('T1', 'B'), staticNode('T2', 'B'), staticNode('T3', 'B'), staticNode('T4', 'B'),
    ]
    const edges = [
      edge('eHT1', 'H1', 'T1', 'dataflow'),
      edge('eHT2', 'H1', 'T2', 'dataflow'),
      edge('eHT3', 'H1', 'T3', 'dataflow'),
      edge('eHT4', 'H1', 'T4', 'dataflow'),
      edge('eUT1a', 'U1', 'T1', 'dataflow'),
      edge('eUT1b', 'U2', 'T1', 'dataflow'),
      edge('eUT1c', 'U3', 'T1', 'dataflow'),
    ]
    const dag: WorkflowStaticDag = {
      nodes, edges, phases: [{ name: 'A', order: 0 }, { name: 'B', order: 1 }], parallelGroups: [],
    }
    assertBusGeometryInvariants(dag)
    const layout = layoutDag(dag)
    const les = layoutEdges(dag, layout)
    for (const u of ['U1', 'U2', 'U3']) {
      const eid = u === 'U1' ? 'eUT1a' : u === 'U2' ? 'eUT1b' : 'eUT1c'
      const carrier = les.find((le) => le.edge.id === eid || (le.absorbedEdgeIds ?? []).includes(eid))
      expect(carrier, `${u}→T1 必须有承载几何`).toBeDefined()
      const uLn = layout.nodes.find((n) => n.node.id === u)!
      const uRightPort = { x: uLn.x + DAG_NODE_W, y: uLn.y + PORT_OFFSET_MID }
      if (carrier!.shape === 'bus') {
        // 在总线族里可见 ⇒ 族源支段必须含 U_i 源端口支段，而非只有 H1 源支段
        expect(carrier!.busSegments!.sourceBranches.some((br) => samePoint(br[0], uRightPort))).toBe(true)
      } else {
        expect(carrier!.edge.from).toBe(u)
      }
    }
  })

  it('P1-3 hub 同时多入多出：分方向建族无自穿（hub 不同时出现在同族 sourceIds 和 targetIds）', () => {
    const nodes = [
      staticNode('a1', 'A'), staticNode('a2', 'A'), staticNode('a3', 'A'), staticNode('a4', 'A'),
      staticNode('m', 'B'),
      staticNode('c1', 'C'), staticNode('c2', 'C'), staticNode('c3', 'C'), staticNode('c4', 'C'),
    ]
    const edges = [
      ...['a1', 'a2', 'a3', 'a4'].map((id, i) => edge(`in${i}`, id, 'm', 'dataflow')),
      ...['c1', 'c2', 'c3', 'c4'].map((id, i) => edge(`out${i}`, 'm', id, 'dataflow')),
    ]
    const dag: WorkflowStaticDag = {
      nodes, edges,
      phases: [{ name: 'A', order: 0 }, { name: 'B', order: 1 }, { name: 'C', order: 2 }],
      parallelGroups: [],
    }
    assertBusGeometryInvariants(dag)
    const les = layoutEdges(dag, layoutDag(dag))
    const buses = les.filter((le) => le.shape === 'bus')
    expect(buses.length).toBeGreaterThanOrEqual(2)
    const layout = layoutDag(dag)
    for (const le of buses) {
      // 通过支段端口所在节点判定 sourceIds / targetIds 节点集不重叠（hub 不双向同族）
      const srcNodeIds = new Set(le.busSegments!.sourceBranches.map((br) =>
        layout.nodes.find((n) => n.x + DAG_NODE_W === br[0].x && n.y + PORT_OFFSET_MID === br[0].y)?.node.id))
      const tgtNodeIds = new Set(le.busSegments!.targetBranches.map((br) =>
        layout.nodes.find((n) => n.x === br[br.length - 1].x && n.y + PORT_OFFSET_MID === br[br.length - 1].y)?.node.id))
      expect(srcNodeIds.size).toBeGreaterThan(0)
      expect(tgtNodeIds.size).toBeGreaterThan(0)
      for (const sid of srcNodeIds) expect(tgtNodeIds.has(sid)).toBe(false)
    }
  })

  it('P2-7 buildBusSegments trunk：空/单值/重复/乱序 trunkLanes 与极端 junctionY 下恒正交、单调、起止精确', () => {
    const cases: Array<{ lanes: number[]; jy: number }> = [
      { lanes: [], jy: 150 },
      { lanes: [45], jy: 150 },
      { lanes: [31, 80], jy: 150 },
      { lanes: [31, 31], jy: 150 },
      { lanes: [80, 31], jy: 150 },
      { lanes: [80, 31, 55, 31], jy: -200 },
      { lanes: [120, 300], jy: 9999 },
    ]
    for (const c of cases) {
      const bs = buildBusSegments([{ x: 20, y: 100 }], [{ x: 600, y: 200 }], 60, 560, c.jy, c.lanes)
      const t = bs.trunk
      expect(t[0]).toEqual({ x: 60, y: c.jy })
      expect(t[t.length - 1]).toEqual({ x: 560, y: c.jy })
      for (let i = 1; i < t.length; i++) {
        const a = t[i - 1]
        const b = t[i]
        expect(a.x === b.x || a.y === b.y, `lanes=${c.lanes} 段正交`).toBe(true)
        expect(a.x === b.x && a.y === b.y, '无零长段').toBe(false)
        expect(b.x, `lanes=${c.lanes} x 单调不减`).toBeGreaterThanOrEqual(a.x)
      }
    }
  })
})

describe('P2-8 真实 parser 产物喂 renderer 布局对拍（防手写 fixture 与 parser 漂移自证循环）', () => {
  it('fork-join Promise.all 3 phase 真实 parser 蓝图：汇流总线与分叉汇聚全段几何不变量', () => {
    const script = `/* @pi-meta
name: parity-fork
phases: [P1, P2, P3]
*/
phase("P1")
const seed = await agent({ name: "seed", prompt: "1" })
phase("P2")
const [x, y] = await Promise.all([
  agent({ name: "x", prompt: seed }),
  agent({ name: "y", prompt: seed }),
])
phase("P3")
const post = await agent({ name: "post", prompt: x.value + y.value })
return [post]
`
    const r = parseWorkflowDag(script)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.dag.nodes).toHaveLength(4)
    assertBusGeometryInvariants(r.dag)
    const les = layoutEdges(r.dag, layoutDag(r.dag))
    expect(les.filter((le) => le.shape === 'bus').length).toBeGreaterThan(0)
  })

  it('同列 dataflow 扇出 4 条真实 parser 蓝图：细道溢出零穿卡、全部静态边有几何承载', () => {
    const script = `phase("P")
const root = await agent({ name: "root", prompt: "1" })
const b = await agent({ name: "b", prompt: root })
const c = await agent({ name: "c", prompt: root })
const d = await agent({ name: "d", prompt: root })
const e = await agent({ name: "e", prompt: root })
`
    const r = parseWorkflowDag(script)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    assertBusGeometryInvariants(r.dag)
    const les = layoutEdges(r.dag, layoutDag(r.dag))
    expect(les.length).toBe(r.dag.edges.length)
  })
})

/**
 * D-1 拓扑列式布局单测（mock 型纯函数）：C1 从左到右拓扑列、C2 列内执行序、
 * D-C 并行组汇流总线、虚节点行、底部回边总线 / 同列 U 形回边、以及「边不穿卡」
 * 几何断言（曲线采样点不落入非端点卡片矩形——判定与被判定对象同源 geometry.ts）。
 */

function node(id: string, phase: string, label = id): WorkflowDagNode {
  return {
    id,
    kind: id.startsWith('e-') ? 'effect' : 'agent',
    templateName: label,
    matchPattern: `^${label}$`,
    phase,
    line: 1,
    col: 1,
    label,
    phaseCertainty: 'single',
    possiblePhases: [phase],
  }
}

/** effect → Promise.all([agent X, agent Y]) → agent 汇合 的经典 fork-join 蓝图。 */
function layoutForkJoinDag(): WorkflowStaticDag {
  const nodes = [
    node('agent-L1-C1', '准备', 'start'),
    node('agent-L3-C9', '跑', 'charlie'),
    node('agent-L4-C9', '跑', 'delta'),
    node('agent-L6-C1', '收尾', 'merger'),
  ]
  return {
    nodes,
    edges: [
      { id: 'edge-0', from: 'agent-L1-C1', to: 'agent-L3-C9', kind: 'sequence' },
      { id: 'edge-1', from: 'agent-L1-C1', to: 'agent-L4-C9', kind: 'sequence' },
      { id: 'edge-2', from: 'agent-L3-C9', to: 'agent-L6-C1', kind: 'dataflow' },
      { id: 'edge-3', from: 'agent-L4-C9', to: 'agent-L6-C1', kind: 'dataflow' },
    ],
    phases: [
      { name: '准备', order: 0 },
      { name: '跑', order: 1 },
      { name: '收尾', order: 2 },
    ],
    parallelGroups: [['agent-L3-C9', 'agent-L4-C9']],
  }
}

describe('layoutDag · D-1 拓扑列式布局', () => {
  it('从左到右拓扑列：phase 列按 x 严格递增，节点落在所属分区内，列间隙为正', () => {
    const layout = layoutDag(layoutForkJoinDag())
    expect(layout.clusters.map((c) => c.phase)).toEqual(['准备', '跑', '收尾'])
    for (let i = 1; i < layout.clusters.length; i++) {
      expect(layout.clusters[i].x).toBeGreaterThan(layout.clusters[i - 1].x + layout.clusters[i - 1].width)
    }
    for (const ln of layout.nodes) {
      const cluster = layout.clusters.find((c) => c.phase === ln.node.phase)
      expect(cluster).toBeDefined()
      expect(ln.x).toBeGreaterThanOrEqual(cluster?.x ?? 0)
      expect(ln.x + DAG_NODE_W).toBeLessThanOrEqual((cluster?.x ?? 0) + (cluster?.width ?? 0))
    }
  })

  it('同列并行成员纵排不重叠（紧凑：调用点节点一行，实例撑高卡区）', () => {
    const layout = layoutDag(layoutForkJoinDag())
    const runners = layout.nodes.filter((ln) => ln.node.phase === '跑')
    expect(runners).toHaveLength(2)
    const [first, second] = runners.sort((a, b) => a.y - b.y)
    expect(first.y + DAG_NODE_H + first.zoneH).toBeLessThan(second.y)
  })

  it('实例卡区高度表生效：挂 2 实例的节点 zoneH = 间隙 + 2×(卡高+卡距) − 卡距', () => {
    const layout = layoutDag(layoutForkJoinDag(), new Map([['agent-L6-C1', instanceZoneHeight(2)]]))
    const merger = layout.nodes.find((ln) => ln.node.id === 'agent-L6-C1')
    expect(merger?.zoneH).toBe(instanceZoneHeight(2))
    expect(instanceZoneHeight(0)).toBeGreaterThan(0) // 0 实例占位卡也有高度
  })

  it('零节点蓝图：空分区 + 最小占位尺寸（渲染层空画布口径）', () => {
    const layout = layoutDag({ nodes: [], edges: [], phases: [], parallelGroups: [] })
    expect(layout.clusters).toHaveLength(0)
    expect(layout.nodes).toHaveLength(0)
    expect(layout.width).toBeGreaterThan(0)
    expect(layout.height).toBeGreaterThan(0)
  })
})

describe('layoutEdges · fork-join 汇流总线与形态', () => {
  it('组外→组内多对多边族收编为汇流总线：分叉 1→2 收 N→1 总线，汇合 2→1 收 1→N 总线', () => {
    const dag = layoutForkJoinDag()
    const layout = layoutDag(dag)
    const edges = layoutEdges(dag, layout)
    // 分叉：start → charlie/delta 两条边收编为一条总线（1→N）；汇合同理（N→1）
    const busEdges = edges.filter((le) => le.shape === 'bus')
    expect(busEdges).toHaveLength(2)
    const busEdgeIds = new Set(busEdges.flatMap((le) => [le.edge.id, ...(le.absorbedEdgeIds ?? [])]))
    expect(busEdgeIds).toEqual(new Set(['edge-0', 'edge-1', 'edge-2', 'edge-3']))
    // ×N 徽章：每条总线承载 2 条静态边
    for (const bus of busEdges) expect(bus.busCount).toBe(2)
    // 连通线段集：1→2 分叉总线 = 1 根源支段 + 2 根目标支段 + 两侧竖总线 + 主干
    const outBus = busEdges.find((le) => le.edge.id === 'edge-0')
    const segs = outBus?.busSegments
    expect(segs).toBeDefined()
    expect(segs?.sourceBranches).toHaveLength(1)
    expect(segs?.targetBranches).toHaveLength(2)
    // 竖总线覆盖各自支段 y 范围且含 junction 折点（多点共线，每支段接入处有显式折点）
    const sourceYs = segs!.sourceBranches.map((b) => b[0].y)
    const targetYs = segs!.targetBranches.map((b) => b[0].y)
    const barYs = (bar: Array<{ y: number }>): number[] => bar.map((p) => p.y)
    for (const y of [...sourceYs, segs!.junctionY]) expect(barYs(segs!.sourceBar)).toContain(y)
    for (const y of [...targetYs, segs!.junctionY]) expect(barYs(segs!.targetBar)).toContain(y)
  })

  it('全形态边几何都不穿卡：折点（含圆角采样）不落入任何非端点节点障碍盒', () => {
    const dag = layoutForkJoinDag()
    const layout = layoutDag(dag)
    const edges = layoutEdges(dag, layout)
    const boxes = layout.nodes.map((ln) => ({
      id: ln.node.id,
      box: obstacleBox(ln, DAG_NODE_W),
    }))
    expect(edges.length).toBeGreaterThan(0)
    for (const le of edges) {
      const samples = samplePathD(le.d)
      expect(samples.length).toBeGreaterThanOrEqual(2)
      for (const p of samples) {
        for (const { id, box } of boxes) {
          // 端点节点允许贴边/落点
          if (id === le.edge.from || id === le.edge.to) continue
          const hits = segHitsBox(p, p, box)
          expect(hits, `edge ${le.edge.id} (${le.shape}) sample (${p.x},${p.y}) inside ${id}`).toBe(false)
        }
      }
    }
  })

  it('端点分离：出边从右缘出发、入边落在左缘（不再全部叠同一中点箭头）', () => {
    const dag = layoutForkJoinDag()
    const layout = layoutDag(dag)
    const edges = layoutEdges(dag, layout)
    for (const le of edges) {
      if (le.shape === 'bus') {
        expect(le.fromPort.side).toBe('right')
        expect(le.toPort.side).toBe('left')
        continue
      }
      expect(le.fromPort.side).toBe('right')
      expect(le.toPort.side).toBe('left')
    }
  })

  it('逆序同列边改判 back-u（同列向上形态不存在的结构性保证；跨列矛盾不适用）', () => {
    const dag: WorkflowStaticDag = {
      nodes: [
        node('agent-L1-C1', '跑', 'first'),
        node('agent-L2-C1', '跑', 'second'),
      ],
      edges: [{ id: 'edge-0', from: 'agent-L1-C1', to: 'agent-L2-C1', kind: 'sequence' }],
      phases: [{ name: '跑', order: 0 }],
      parallelGroups: [],
    }
    // 实例事实序与同列静态边方向矛盾：first 实例 stepIndex 5 > second 的 1
    const layout = layoutDag(dag, new Map(), new Map([
      ['agent-L1-C1', 5],
      ['agent-L2-C1', 1],
    ]))
    expect([...layout.ledger.invertedEdgeIds]).toEqual(['edge-0'])
    const edges = layoutEdges(dag, layout)
    expect(edges.find((e) => e.edge.id === 'edge-0')?.shape).toBe('back-u')
  })
})

describe('computeFitTransform · 视口 fit（下限 0.35）', () => {
  it('大图缩进视口并居中；下限 ZOOM_MIN ≥ 0.35；内容小于视口不放大（k 封顶 1）', () => {
    const fit = computeFitTransform(800, 600, 4000, 3000)
    expect(fit.k).toBeGreaterThanOrEqual(ZOOM_MIN)
    expect(ZOOM_MIN).toBeGreaterThanOrEqual(0.35)
    // k 被 ZOOM_MIN 托底时内容仍溢出视口：居中偏移为负（从内容中部开始呈现），恒等中心公式
    expect(fit.tx).toBe((800 - 4000 * fit.k) / 2)
    expect(fit.ty).toBe((600 - 3000 * fit.k) / 2)

    const small = computeFitTransform(800, 600, 200, 100)
    expect(small.k).toBe(1)

    // jsdom 无布局环境（0 尺寸）：退化 k=1 平移 0，不破坏渲染
    expect(computeFitTransform(0, 0, 100, 100)).toEqual({ k: 1, tx: 0, ty: 0 })
  })
})


function stepView(stepIndex: number, overrides: Partial<WorkflowStepView> = {}): WorkflowStepView {
  return {
    stepIndex,
    kind: 'agent',
    attempt: 1,
    name: `step-${stepIndex}`,
    inputHash: `h-${stepIndex}`,
    status: 'done',
    startedAt: 1000 + stepIndex,
    model: { provider: 'p', modelId: 'm' },
    ...overrides,
  }
}

/** 断言每组坐标轴对齐、无零长连续段、不穿任何卡体障碍盒（开区间语义下端口贴边不算穿）。 */
function expectPointsClean(points: Array<{ x: number; y: number }>, layout: ReturnType<typeof layoutDag>): void {
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1]
    const b = points[i]
    expect(a.x === b.x || a.y === b.y, `段必须正交 (${a.x},${a.y})->(${b.x},${b.y})`).toBe(true)
    expect(a.x === b.x && a.y === b.y, `不应有零长段 (${a.x},${a.y})`).toBe(false)
  }
  for (let i = 1; i < points.length; i++) {
    for (const ln of layout.nodes) {
      expect(segHitsBox(points[i - 1], points[i], obstacleBox(ln, DAG_NODE_W)), `段穿卡 ${ln.key}`).toBe(false)
    }
  }
}

describe('instance-model · P2-3 实例永不丢弃不变量与 P2-5 legacy 空模板跳过', () => {
  it('multi 节点含 phase=undefined 实例：所有挂接实例在 instancesByNode 中恰出现一次（零丢失零重复）', () => {
    const node: WorkflowDagNode = {
      id: 'agent-L2-C10', kind: 'agent', templateName: 'w', matchPattern: '^w$', phase: 'default',
      line: 2, col: 10, phaseCertainty: 'multi', possiblePhases: ['P1', 'P2'],
    }
    const dag: WorkflowStaticDag = {
      nodes: [node], edges: [], phases: [{ name: 'P1', order: 0 }, { name: 'P2', order: 1 }], parallelGroups: [],
    }
    const steps = [
      stepView(0, { phase: 'P1', dispatchChain: [{ line: 2, column: 10 }] }),
      stepView(1, { phase: undefined, dispatchChain: [{ line: 2, column: 10 }] }),
      stepView(2, { phase: 'P2', dispatchChain: [{ line: 2, column: 10 }] }),
    ]
    const match = matchInstancesToNodes(dag, steps)
    const display = deriveDisplayDag(dag, match)
    const shown = [...display.instancesByNode.values()].flat()
    expect(shown).toHaveLength(3)
    expect(new Set(shown.map((s) => s.stepIndex)).size).toBe(3)
    expect(shown.map((s) => s.stepIndex).sort()).toEqual([0, 1, 2])
  })

  it('runtime 派生节点混合 undefined 与已知 phase：无副本丢失、无重复计数（穷举多组 phase 组合）', () => {
    const combos: Array<Array<string | undefined>> = [
      [undefined], ['A'], [undefined, 'A'], ['A', undefined, 'A'], ['A', 'B', undefined], [undefined, undefined],
    ]
    for (const phases of combos) {
      const steps = phases.map((ph, i) => stepView(i, {
        phase: ph, dispatchChain: [{ line: 50, column: 7 }],
      }))
      const dag: WorkflowStaticDag = { nodes: [], edges: [], phases: [], parallelGroups: [] }
      const match = matchInstancesToNodes(dag, steps)
      const display = deriveDisplayDag(dag, match)
      const shown = [...display.instancesByNode.values()].flat()
      expect(shown.length, `phases=${JSON.stringify(phases)} 总数守恒`).toBe(steps.length)
      expect(new Set(shown.map((s) => s.stepIndex)).size).toBe(steps.length)
    }
  })

  it('single 节点实例 phase 偏离静态 phase 时同样不丢实例', () => {
    const dag: WorkflowStaticDag = {
      nodes: [node('agent-L1-C1', 'P1', 'x')], edges: [], phases: [{ name: 'P1', order: 0 }], parallelGroups: [],
    }
    const steps = [stepView(0, { phase: 'Other', dispatchChain: [{ line: 1, column: 1 }] })]
    const match = matchInstancesToNodes(dag, steps)
    const display = deriveDisplayDag(dag, match)
    expect([...display.instancesByNode.values()].flat()).toHaveLength(1)
  })

  it('matchPattern 空串节点在 legacy 匹配中跳过（不匹配一切），非空模板正常命中', () => {
    const emptyNode: WorkflowDagNode = { ...node('agent-L1-C1', 'P', 'any'), matchPattern: '', templateName: '*' }
    const realNode: WorkflowDagNode = node('agent-L2-C1', 'P', 'real')
    const dag = { nodes: [emptyNode, realNode] }
    const m = matchInstancesToNodes(dag, [stepView(0, { name: 'real', phase: 'P' }), stepView(1, { name: 'unrelated', phase: 'P' })])
    expect(m.byNode.get(realNode.id)?.map((s) => s.stepIndex)).toEqual([0])
    expect(m.byNode.get(emptyNode.id)).toBeUndefined()
  })
})

describe('P2-5 helper matchPattern → renderer legacy 匹配全链路（无 dispatchChain 模拟 Bun 宿主）', () => {
  it('runReview("auth module") 内层固定 name="reviewer"：实例 legacy 落到 helper 调用点节点而非 rt-legacy-*', () => {
    const script = `phase("Review")
async function runReview(topic) {
  return await agent({ name: "reviewer", prompt: topic })
}
const a = await runReview("auth module")
return a
`
    const parsed = parseWorkflowDag(script)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const steps = [stepView(0, { name: 'reviewer', phase: 'Review' })]
    const match = matchInstancesToNodes(parsed.dag, steps)
    const helperNode = parsed.dag.nodes[0]
    expect(match.byNode.get(helperNode.id)?.map((s) => s.stepIndex)).toEqual([0])
    expect(match.derivedNodes).toHaveLength(0)
    expect(match.unmatched).toHaveLength(0)
  })

  it('helper 内层 name 带形参拼接且实参非字面量：变量段 matchPattern 命中运行时 step.name', () => {
    const script = `phase("Review")
async function runOne(topic) {
  return await agent({ name: "worker-" + topic, prompt: topic })
}
const t = $ARGS.topic
const a = await runOne(t)
return a
`
    const parsed = parseWorkflowDag(script)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const steps = [stepView(0, { name: 'worker-auth', phase: 'Review' })]
    const match = matchInstancesToNodes(parsed.dag, steps)
    expect(match.byNode.get(parsed.dag.nodes[0].id)?.map((s) => s.name)).toEqual(['worker-auth'])
    expect(match.derivedNodes).toHaveLength(0)
  })
})

describe('P2-6 无 phase() 脚本默认列布局与 P1-4 同列右细道溢出', () => {
  it('无 phase 脚本 parser → layoutDag → layoutEdges：全部节点与边落同一默认列、坐标有限非 NaN', () => {
    const script = `const pre = await agent({ name: "pre", prompt: "1" })
const [a1, a2] = await Promise.all([
  agent({ name: "a1", prompt: pre }),
  agent({ name: "a2", prompt: pre }),
])
const post = await agent({ name: "post", prompt: "end" })
return [a1, a2, post]
`
    const parsed = parseWorkflowDag(script)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.dag.edges.length).toBeGreaterThan(0)
    const layout = layoutDag(parsed.dag)
    expect(layout.clusters.map((c) => c.phase)).toEqual(['default'])
    expect(layout.nodes).toHaveLength(4)
    for (const ln of layout.nodes) {
      expect(Number.isFinite(ln.x) && Number.isFinite(ln.y)).toBe(true)
      expect(ln.node.phase).toBe('default')
    }
    const edges = layoutEdges(parsed.dag, layout)
    expect(edges.length).toBeGreaterThan(0)
    for (const le of edges) {
      for (const p of le.points) expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true)
      expectPointsClean(le.points, layout)
    }
  })

  it('同列 dataflow 扇出 4 条触发细道溢出：保持 forward-same 右端口进出、正交零穿卡、端点精确', () => {
    const script = `phase("P")
const root = await agent({ name: "root", prompt: "1" })
const b = await agent({ name: "b", prompt: root })
const c = await agent({ name: "c", prompt: root })
const d = await agent({ name: "d", prompt: root })
const e = await agent({ name: "e", prompt: root })
`
    const parsed = parseWorkflowDag(script)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    const layout = layoutDag(parsed.dag)
    const edges = layoutEdges(parsed.dag, layout)
    // 每条静态边要么自身输出、要么被总线吸收承载——绝不允许静默消失
    const coveredIds = edges.flatMap((le) => [le.edge.id, ...(le.absorbedEdgeIds ?? [])])
    expect(new Set(coveredIds)).toEqual(new Set(parsed.dag.edges.map((ed) => ed.id)))
    for (const le of edges) {
      expect(le.shape).toBe('forward-same')
      expect(le.busSegments).toBeUndefined()
      expect(le.fromPort.side).toBe('right')
      expect(le.toPort.side).toBe('right')
      const fromLn = layout.nodes.find((n) => n.node.id === le.edge.from)
      const toLn = layout.nodes.find((n) => n.node.id === le.edge.to)
      expect(le.points[0]).toEqual({ x: fromLn!.x + DAG_NODE_W, y: fromLn!.y + le.fromPort.offset })
      expect(le.points[le.points.length - 1]).toEqual({ x: toLn!.x + DAG_NODE_W, y: toLn!.y + le.toPort.offset })
      expectPointsClean(le.points, layout)
      // 主 path 采样点也不落入非端点卡体
      for (const p of samplePathD(le.d)) {
        for (const ln of layout.nodes) {
          if (ln.node.id === le.edge.from || ln.node.id === le.edge.to) continue
          expect(segHitsBox(p, p, obstacleBox(ln, DAG_NODE_W))).toBe(false)
        }
      }
    }
  })
})

describe('topologicalColumnOrder · C1 破环与拓扑列序', () => {
  /** 两 phase 互指成环的最小静态蓝图（甲→乙与乙→甲各一条边）。 */
  function cycleDag(): WorkflowStaticDag {
    return {
      nodes: [
        { id: 'agent-L1-C1', kind: 'agent', templateName: 'ping', matchPattern: '^ping$', phase: '甲', line: 1, col: 1, label: 'ping', phaseCertainty: 'single', possiblePhases: ['甲'] },
        { id: 'agent-L2-C1', kind: 'agent', templateName: 'pong', matchPattern: '^pong$', phase: '乙', line: 2, col: 1, label: 'pong', phaseCertainty: 'single', possiblePhases: ['乙'] },
      ],
      edges: [
        { id: 'edge-ab', from: 'agent-L1-C1', to: 'agent-L2-C1', kind: 'sequence' },
        { id: 'edge-ba', from: 'agent-L2-C1', to: 'agent-L1-C1', kind: 'dataflow' },
      ],
      phases: [
        { name: '甲', order: 0 },
        { name: '乙', order: 1 },
      ],
      parallelGroups: [],
    }
  }

  it('含环静态蓝图：phase 级环被最小破环（brokenEdgeIds 恰断一条边），columnOrder 覆盖全部 phase 且被断边之外零回向列序违规', () => {
    const dag = cycleDag()
    const { columnOrder, brokenEdgeIds } = topologicalColumnOrder(dag)
    // 二元环的最小反馈弧集 = 恰一条支撑边（被破边改判回边走底部总线，不入列序）
    expect(brokenEdgeIds.size).toBe(1)
    for (const id of brokenEdgeIds) {
      expect(['edge-ab', 'edge-ba']).toContain(id)
    }
    // 列序覆盖全部 phase（无重复无遗漏）
    expect([...columnOrder].sort()).toEqual(['乙', '甲'])
    expect(new Set(columnOrder).size).toBe(columnOrder.length)
    // 被破边之外的全部静态边满足列序方向（目标列严格在源列之后——零回向违规）
    const colOf = new Map(columnOrder.map((p, i) => [p, i] as const))
    const nodePhaseOf = new Map(dag.nodes.map((n) => [n.id, n.phase] as const))
    for (const e of dag.edges) {
      if (brokenEdgeIds.has(e.id)) continue
      expect(colOf.get(nodePhaseOf.get(e.to)!)!).toBeGreaterThan(colOf.get(nodePhaseOf.get(e.from)!)!)
    }
  })

  it('无环拓扑序：零破环边，列序覆盖全部分区且满足全部静态边方向', () => {
    const dag = forkJoinDag()
    const { columnOrder, brokenEdgeIds } = topologicalColumnOrder(dag)
    expect(brokenEdgeIds.size).toBe(0)
    expect([...columnOrder].sort()).toEqual(['准备', '收尾', '跑'])
    expect(new Set(columnOrder).size).toBe(columnOrder.length)
    const colOf = new Map(columnOrder.map((p, i) => [p, i] as const))
    const nodePhaseOf = new Map(dag.nodes.map((n) => [n.id, n.phase] as const))
    for (const e of dag.edges) {
      expect(colOf.get(nodePhaseOf.get(e.to)!)!).toBeGreaterThan(colOf.get(nodePhaseOf.get(e.from)!)!)
    }
  })
})

/**
 * workflow-model-display 纯函数段（并入本文件）：run 级生效模型优先级、思考等级派生
 * （显式值 / 目录最高可用档 / 目录未知回落）、模型 + 思考文本拼接。
 *
 * 运行：cd packages/renderer && npx vitest run src/components/panel/workflow-next/__tests__/workflow-next-dag.test.ts
 */

// ── layout-skip-lanes · C3-② 虚节点行分配（纯函数段，直接驱动 assignSkipLanes 全套入参）──

/** 虚行测试节点桩（h 恒 DAG_NODE_H；skip-lane 只消费 y/h/zoneH 几何，不读展示字段）。 */
function laneNode(id: string, phase: string, y: number, zoneH = 0): DagLayoutNode {
  return {
    node: { id, kind: 'agent', templateName: id, matchPattern: `^${id}$`, phase, line: 1, col: 1, label: id, phaseCertainty: 'single', possiblePhases: [phase] },
    key: id,
    x: 0,
    y,
    h: DAG_NODE_H,
    zoneH,
  }
}

/** 虚行测试分区桩（skip-lane 只消费 y/height；其余字段按静态占位）。 */
function laneCluster(phase: string, height: number): DagLayoutCluster {
  return {
    phase,
    x: 0,
    y: 0,
    width: 280,
    height,
    scriptOnly: false,
    order: 1,
    nodeCount: 0,
    badgeBandRows: 0,
    badgeBandBaseY: 0,
    titleText: phase,
  }
}

/**
 * 虚行环境：节点按 (列, y) 摆放 + 每列分区高 → assignSkipLanes 全套入参。
 * 分区高 = 输入值（assignSkipLanes 列底扩虚行时就地改写，断言读终值）；
 * 边端点必须出现在 nodeSpecs（colOfNode 可解析）——不可解析端点走防御分支的用例例外。
 */
function skipLaneHarness(
  nodeSpecs: Array<{ id: string; col: number; y: number; zoneH?: number }>,
  clusterHeights: number[],
  edges: WorkflowStaticDag['edges'] = [],
): {
  dag: WorkflowStaticDag
  colOfNode: Map<string, number>
  colNodes: Map<number, DagLayoutNode[]>
  clusters: DagLayoutCluster[]
} {
  const colOfNode = new Map<string, number>()
  const colNodes = new Map<number, DagLayoutNode[]>()
  const clusters = clusterHeights.map((height, i) => laneCluster(`p${i}`, height))
  for (const spec of nodeSpecs) {
    colOfNode.set(spec.id, spec.col)
    const list = colNodes.get(spec.col) ?? []
    list.push(laneNode(spec.id, clusters[spec.col].phase, spec.y, spec.zoneH))
    colNodes.set(spec.col, list)
  }
  return { dag: { nodes: [], edges, phases: [], parallelGroups: [] }, colOfNode, colNodes, clusters }
}

/** 全部给定边标 forward-skip、其余空白的 ledger（bus 族用例走空白 ledger）。 */
function forwardSkipLedger(skipIds: string[] = []): EdgeLedger {
  const shapeOf = new Map<string, DagEdgeShape>()
  for (const id of skipIds) shapeOf.set(id, 'forward-skip')
  return { shapeOf, brokenEdgeIds: new Set(), invertedEdgeIds: new Set() }
}

describe('assignSkipLanes · C3-② 虚节点行分配（skip-lane 纯函数段）', () => {
  it('空行带中点：中间列「分区顶—障碍盒」间隙 ≥ 最小带高即成带，横行 y = 首带中点', () => {
    const env = skipLaneHarness(
      [
        { id: 'src', col: 0, y: 0 },
        { id: 'mid', col: 1, y: 100 },
        { id: 'dst', col: 2, y: 0 },
      ],
      [200, 400, 200],
      [{ id: 'e-skip', from: 'src', to: 'dst', kind: 'sequence' }],
    )
    const skipLanes = assignSkipLanes(env.dag, env.colOfNode, env.colNodes, env.clusters, forwardSkipLedger(['e-skip']), [])
    // col1 首带 = [0+4, 100−4] → 中点 50（margin 各侧净距；尾段带 [148, 388] 未被消费）
    expect(skipLanes.get('e-skip')).toEqual([50])
  })

  it('无空行带 → 列底扩虚行：y = 内容底 + GAP，第二申请从抬升后的簇底续接（GAP 自动错开），列高同步增长', () => {
    const env = skipLaneHarness(
      [
        { id: 'src', col: 0, y: 0 },
        { id: 'm1', col: 1, y: 0 },
        { id: 'm2', col: 1, y: 52 },
        { id: 'dst', col: 2, y: 0 },
      ],
      [200, 96 + CLUSTER_PAD_BOTTOM, 200],
      [
        { id: 'e-a', from: 'src', to: 'dst', kind: 'sequence' },
        { id: 'e-b', from: 'src', to: 'dst', kind: 'sequence' },
      ],
    )
    const skipLanes = assignSkipLanes(env.dag, env.colOfNode, env.colNodes, env.clusters, forwardSkipLedger(['e-a', 'e-b']), [])
    // col1 盒 [0,44] / [52,96]：带隙 0、尾段 −4，全部 < 最小带高 → 无带
    expect(skipLanes.get('e-a')).toEqual([96 + 12])
    expect(skipLanes.get('e-b')).toEqual([96 + 24]) // 第一条扩行抬簇底到 120，第二条从 max(108, 96)+12 续接
    expect(env.clusters[1].height).toBe(132)
  })

  it('同列双申请分带错开：首带中点被占后次申请落第二带（决胜链走到底按 laneId 字典序）', () => {
    const env = skipLaneHarness(
      [
        { id: 'src', col: 0, y: 0 },
        { id: 'mid', col: 1, y: 100 },
        { id: 'dst', col: 2, y: 0 },
      ],
      [200, 400, 200],
      [
        { id: 'e-b', from: 'src', to: 'dst', kind: 'sequence' },
        { id: 'e-a', from: 'src', to: 'dst', kind: 'sequence' },
      ],
    )
    const skipLanes = assignSkipLanes(env.dag, env.colOfNode, env.colNodes, env.clusters, forwardSkipLedger(['e-a', 'e-b']), [])
    // 收集序 [e-b, e-a] → 决胜链走到 laneId 字典序的「>」出口（返 1 换序）；
    // e-a 先占首带中点 50；e-b 距 0 < LANE_STEP → 落尾段带 [148,388] 中点 268
    expect(skipLanes.get('e-a')).toEqual([50])
    expect(skipLanes.get('e-b')).toEqual([268])
  })

  it('排序决胜·源列：源列小的申请先占带，后者同列带被占 → 列底扩虚行', () => {
    const env = skipLaneHarness(
      [
        { id: 'a', col: 0, y: 0 },
        { id: 'b', col: 1, y: 100 },
        { id: 'c', col: 3, y: 0 },
      ],
      [200, 200, 200, 200],
      [
        { id: 'e-long', from: 'a', to: 'c', kind: 'sequence' },
        { id: 'e-short', from: 'b', to: 'c', kind: 'sequence' },
      ],
    )
    const skipLanes = assignSkipLanes(env.dag, env.colOfNode, env.colNodes, env.clusters, forwardSkipLedger(['e-long', 'e-short']), [])
    // e-long (col0→col3) 中间列 [1,2]：col1 首带中点 50 / col2 空列带 [4,188] 中点 96
    // e-short (col1→col3) 中间列 [2]：中点 96 已被占 → 全带不 fit → 列底扩行 = 188+12 = 200
    expect(skipLanes.get('e-long')).toEqual([50, 96])
    expect(skipLanes.get('e-short')).toEqual([200])
  })

  it('排序决胜·源行：同源列按列内 y 序（rowOf），源行小者先占带', () => {
    const env = skipLaneHarness(
      [
        { id: 'a1', col: 0, y: 0 },
        { id: 'a2', col: 0, y: 100 },
        { id: 'mid', col: 1, y: 100 },
        { id: 'c', col: 2, y: 0 },
      ],
      [200, 150, 200],
      [
        { id: 'e-top', from: 'a1', to: 'c', kind: 'sequence' },
        { id: 'e-low', from: 'a2', to: 'c', kind: 'sequence' },
      ],
    )
    const skipLanes = assignSkipLanes(env.dag, env.colOfNode, env.colNodes, env.clusters, forwardSkipLedger(['e-top', 'e-low']), [])
    // rowOf 按 y 升序：a1=0 < a2=1 → e-top 先占首带中点 50
    // e-low 同带占用 → 尾段无带（簇高 150 → 簇底 138 < 盒底 144+4）→ 列底扩行 = max(138, 144)+12 = 156
    expect(skipLanes.get('e-top')).toEqual([50])
    expect(skipLanes.get('e-low')).toEqual([156])
  })

  it('排序决胜·目标列：源列/源行全同则目标列小者先占带；远边逐中间列各取车道', () => {
    const env = skipLaneHarness(
      [
        { id: 'a', col: 0, y: 0 },
        { id: 'mid', col: 1, y: 100 },
        { id: 'c2', col: 2, y: 0 },
        { id: 'c3', col: 3, y: 0 },
      ],
      [200, 150, 200, 200],
      [
        { id: 'e-near', from: 'a', to: 'c2', kind: 'sequence' },
        { id: 'e-far', from: 'a', to: 'c3', kind: 'sequence' },
      ],
    )
    const skipLanes = assignSkipLanes(env.dag, env.colOfNode, env.colNodes, env.clusters, forwardSkipLedger(['e-near', 'e-far']), [])
    // 目标列决胜：e-near (ta=2) 先占 col1 首带 50；e-far (ta=3) col1 撞占用 → 扩行 156，
    // col2 首带 [4,−4] 负间隙不成带、尾段带 [48,188] 中点 118
    expect(skipLanes.get('e-near')).toEqual([50])
    expect(skipLanes.get('e-far')).toEqual([156, 118])
  })

  it('防御：非 forward-skip 形态、不可解析端点、零中间列均不生成申请', () => {
    const env = skipLaneHarness(
      [
        { id: 'src', col: 0, y: 0 },
        { id: 'mid', col: 1, y: 100 },
        { id: 'dst', col: 2, y: 0 },
      ],
      [200, 400, 200],
      [
        { id: 'e-fwd', from: 'src', to: 'mid', kind: 'sequence' }, // 相邻列错标 forward-skip → cols=[]
        { id: 'e-ghost', from: 'ghost', to: 'dst', kind: 'sequence' }, // from 不可解析
        { id: 'e-same', from: 'mid', to: 'mid', kind: 'dataflow' }, // fc==tc → cols=[]
      ],
    )
    const skipLanes = assignSkipLanes(env.dag, env.colOfNode, env.colNodes, env.clusters, forwardSkipLedger(['e-fwd', 'e-ghost', 'e-same']), [])
    expect(skipLanes.size).toBe(0)
  })

  it('bus 族申请：laneId = bus:首边 id，源列取族内 min / 目标列取族内 max', () => {
    const env = skipLaneHarness(
      [
        { id: 's-hi', col: 1, y: 0 },
        { id: 's-lo', col: 0, y: 0 },
        { id: 't-lo', col: 1, y: 100 },
        { id: 't-hi', col: 2, y: 0 },
      ],
      [200, 400, 200],
    )
    const family: BusEdgeFamily = { edgeIds: ['b1', 'b2'], sourceIds: ['s-hi', 's-lo'], targetIds: ['t-lo', 't-hi'] }
    const skipLanes = assignSkipLanes(env.dag, env.colOfNode, env.colNodes, env.clusters, forwardSkipLedger(), [family])
    // fc = min(1,0) = 0、tc = max(1,2) = 2 → 中间列 [1]；col1 盒 [0,44]/[100,144]：
    // 顶隙 −8 不成带，盒间带 [48,96] 中点 72
    expect(skipLanes.get('bus:b1')).toEqual([72])
  })

  it('bus 族成员跨多列：两端各取极值列，中间列逐列出 y（列升序）', () => {
    const env = skipLaneHarness(
      [
        { id: 's1', col: 0, y: 0 },
        { id: 's2', col: 2, y: 0 },
        { id: 't1', col: 1, y: 100 },
        { id: 't2', col: 3, y: 60 },
      ],
      [200, 400, 300, 200],
    )
    const family: BusEdgeFamily = { edgeIds: ['b-multi'], sourceIds: ['s1', 's2'], targetIds: ['t1', 't2'] }
    const skipLanes = assignSkipLanes(env.dag, env.colOfNode, env.colNodes, env.clusters, forwardSkipLedger(), [family])
    // fc=0、tc=3 → 中间列 [1,2]；col1 = t-lo 盒 [100,144] 首带 [4,96] 中点 50；
    // col2 = s2 盒 [0,44] 顶隙不成带，尾段带 [48,288] 中点 168
    expect(skipLanes.get('bus:b-multi')).toEqual([50, 168])
  })

  it('防御：bus 族跨度 < 2 列或端点全不可解析 → 不生成申请', () => {
    const env = skipLaneHarness(
      [
        { id: 's', col: 0, y: 0 },
        { id: 't', col: 1, y: 0 },
        { id: 'far', col: 2, y: 0 },
      ],
      [200, 200, 200],
    )
    const adjacent: BusEdgeFamily = { edgeIds: ['b-adj'], sourceIds: ['s'], targetIds: ['t'] }
    const ghost: BusEdgeFamily = { edgeIds: ['b-ghost'], sourceIds: ['ghost-a'], targetIds: ['ghost-b'] }
    const skipLanes = assignSkipLanes(env.dag, env.colOfNode, env.colNodes, env.clusters, forwardSkipLedger(), [adjacent, ghost])
    expect(skipLanes.size).toBe(0)
  })

  it('bus 族 fromId（sourceIds[0]）不在列索引：排序键兜底 0，申请照常生成', () => {
    const env = skipLaneHarness(
      [
        { id: 's2', col: 0, y: 0 },
        { id: 'mid', col: 1, y: 100 },
        { id: 't2', col: 2, y: 0 },
        { id: 't3', col: 3, y: 0 },
      ],
      [200, 400, 200, 200],
    )
    const ghostFamily: BusEdgeFamily = { edgeIds: ['b-zz'], sourceIds: ['ghost', 's2'], targetIds: ['ghost-t', 't2'] }
    const normalFamily: BusEdgeFamily = { edgeIds: ['b2'], sourceIds: ['s2'], targetIds: ['t3'] }
    const skipLanes = assignSkipLanes(env.dag, env.colOfNode, env.colNodes, env.clusters, forwardSkipLedger(), [ghostFamily, normalFamily])
    // 双申请触发排序比较器：ghost 申请键 fromId/toId 均不可解析 → 三处 ?? 0 兜底为 (0,0,0)
    // < (0,0,3) → 先处理；fc = min(ghost 被滤, 0) = 0、tc = max(ghost-t 被滤, 2) = 2 → 中间列 [1] 首带中点 50
    // normal (col0→col3) 中间列 [1,2]：col1 首带被占 → 尾段带 [148,388] 中点 268；
    // col2 = t2 盒 [0,44] 顶隙不成带 → 尾段带 [48,188] 中点 118
    expect(skipLanes.get('bus:b-zz')).toEqual([50])
    expect(skipLanes.get('bus:b2')).toEqual([268, 118])
  })

  it('零边零族：空 skipLanes 表', () => {
    const env = skipLaneHarness([{ id: 'n', col: 0, y: 0 }], [200])
    const skipLanes = assignSkipLanes(env.dag, env.colOfNode, env.colNodes, env.clusters, forwardSkipLedger(), [])
    expect(skipLanes.size).toBe(0)
  })

  it('layoutDag 集成：跨 2 列 sequence 边产出 skipLanes，横段 y 不穿中间列障碍盒', () => {
    const dag = forkJoinDag()
    dag.edges.push({ id: 'edge-skip', from: 'agent-L1-C1', to: 'effect-L6-C1', kind: 'sequence' })
    const layout = layoutDag(dag)
    // 准备(col0) → 收尾(col2)：跑(col1) 为中间列；真实分类器判 forward-skip
    expect(layout.ledger.shapeOf.get('edge-skip')).toBe('forward-skip')
    const ys = layout.skipLanes.get('edge-skip')
    expect(ys).toHaveLength(1)
    // 「横段不穿障碍盒」构造性成立：y 不落任何跑列节点障碍盒 [y, y+h+zoneH] 内
    const midBoxes = layout.nodes
      .filter((ln) => ln.node.phase === '跑')
      .map((ln) => ({ y0: ln.y, y1: ln.y + ln.h + ln.zoneH }))
    expect(midBoxes.length).toBeGreaterThan(0)
    const y = ys![0]
    for (const box of midBoxes) {
      expect(y < box.y0 || y > box.y1).toBe(true)
    }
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
