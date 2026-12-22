/**
 * WorkflowInstancePage mock 型单测（overlay v2 重构，任务 E）：容器编排——活跃 run
 * 生命周期（setActiveWorkflowRun/loadWorkflowRunEvents/releaseActiveWorkflowRun，切 run
 * 释放/卸载释放）、DAG 骨架消费（seam-D mock：runDagStateOf → props）、elapsed tick
 * status 门控、明细开关写 core workspace、实例钻取守卫三档（pending / 双缺失 /
 * memberSubagentId 未建立 → toast；可达 → core openAgentTab）。子组件与两条并行接缝
 * （seam-D 控制器、seam-M RunModelControls）全部 stub。零真实 fs/进程/网络。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=subagent TAIJI_SKIP_REAL_PI=1 npx vitest run src/run/__tests__/workflow-instance-page.test.ts（本文件登记在 domain-map.json subagent 域，默认档被排除）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import WorkflowInstancePage from '../WorkflowInstancePage.vue'
import { getWorkspaceState, resetWorkspace } from '@taiji/core/domain/overlay'
import { subagentVirtualId, type WorkflowAgentCall } from '@taiji/shared'
import { useWorkflowStore } from '@/stores/workflow'
import { makeCall, makeRun, SID, RUN_ID } from './fixtures'

// vi.mock 工厂被提升——工厂内引用的可观测面一律经 vi.hoisted 先行初始化。
const mockGetWorkflows = vi.hoisted(() => vi.fn())
const mockGetRunEvents = vi.hoisted(() => vi.fn())
const mockLoadRunDag = vi.hoisted(() => vi.fn())
const mockRunDagStateOf = vi.hoisted(() => vi.fn())
const toastInfo = vi.hoisted(() => vi.fn())

vi.mock('vue-i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-i18n')>()
  return {
    ...actual,
    useI18n: () => ({
      t: (key: string, named?: Record<string, unknown>) => {
        if (!named) return key
        const params = Object.entries(named).map(([k, v]) => `${k}=${String(v)}`).join(',')
        return `${key}(${params})`
      },
    }),
  }
})

vi.mock('@/api', () => ({ session: { getWorkflows: mockGetWorkflows, getWorkflowRunEvents: mockGetRunEvents } }))
vi.mock('@/composables/useToast', () => ({ useToast: () => ({ info: toastInfo, error: vi.fn() }) }))

// seam-D：DAG 骨架缓存控制器（缓存本体在 workflow-viz-overlay.ts，任务 D）——mock 断言容器触发与消费。
vi.mock('../../workflow-viz-overlay', () => ({
  loadRunDag: (...args: unknown[]) => mockLoadRunDag(...args),
  runDagStateOf: (...args: unknown[]) => mockRunDagStateOf(...args),
}))

// seam-M：并行任务 M 的 RunModelControls（未落盘——stub 断言挂载位透传）。
vi.mock('../../model/RunModelControls.vue', () => ({
  default: defineComponent({
    name: 'RunModelControlsStub',
    props: { runId: { type: String, required: true }, sessionId: { type: String, required: true } },
    setup: (props) => () => h('div', { 'data-stub-run-id': props.runId }, 'model-stub'),
  }),
}))

// 子组件 stub：外露收参（data-* 属性）；定义在工厂内（vi.mock 提升），经同路径 import 取回引用。
vi.mock('../InstanceHeader.vue', () => ({
  default: defineComponent({
    name: 'InstanceHeaderStub',
    props: {
      run: { type: Object, default: null },
      sessionId: { type: String, required: true },
      runId: { type: String, required: true },
      nowMs: { type: Number, default: undefined },
      detailOn: { type: Boolean, default: false },
      modelControls: { type: Object, default: undefined },
    },
    emits: ['toggleDetail'],
    setup(props) {
      return () =>
        h(
          'div',
          {
            'data-testid': 'stub-header',
            'data-detail-on': String(props.detailOn),
            'data-now': props.nowMs === undefined ? 'none' : String(props.nowMs),
          },
          [h('button', { 'data-testid': 'stub-header-toggle' })],
        )
    },
  }),
}))
vi.mock('../WorkflowDagPane.vue', () => ({
  default: defineComponent({
    name: 'WorkflowDagPaneStub',
    props: {
      run: { type: Object, default: null },
      skeleton: { type: Object, default: null },
      dagError: { type: Object, default: null },
      loading: { type: Boolean, default: false },
    },
    emits: ['openAgent'],
    setup(props) {
      return () =>
        h(
          'div',
          {
            'data-testid': 'stub-dag',
            'data-loading': String(props.loading),
            'data-skeleton': props.skeleton === null ? 'none' : 'ready',
            'data-error': props.dagError === null ? 'none' : String((props.dagError as { code: string }).code),
          },
          [h('button', { 'data-testid': 'stub-dag-open' })],
        )
    },
  }),
}))
vi.mock('../RunDetailContainer.vue', () => ({
  default: defineComponent({
    name: 'RunDetailContainerStub',
    props: {
      sessionId: { type: String, required: true },
      run: { type: Object, required: true },
      activeTab: { type: String, required: true },
      active: { type: Boolean, default: false },
    },
    emits: ['setTab', 'openAgent'],
    setup(props) {
      return () =>
        h(
          'div',
          { 'data-testid': 'stub-detail', 'data-active-tab': props.activeTab, 'data-active': String(props.active) },
          [h('button', { 'data-testid': 'stub-detail-row' })],
        )
    },
  }),
}))
vi.mock('../AgentPane.vue', () => ({
  default: defineComponent({
    name: 'AgentPaneStub',
    props: {
      sessionId: { type: String, required: true },
      runId: { type: String, default: null },
      run: { type: Object, default: null },
    },
    setup: () => () => h('div', { 'data-testid': 'stub-agent-pane' }),
  }),
}))

import HeaderStub from '../InstanceHeader.vue'
import DagStub from '../WorkflowDagPane.vue'
import DetailStub from '../RunDetailContainer.vue'

interface MountOpts { // oe-exempt:20261217:test:挂载参数聚合视图，单一 mount 工厂消费
  runId?: string | null
  runOverrides?: Parameters<typeof makeRun>[0]
}

/** 预置 store 分区（mock getWorkflows → loadWorkflows）后挂载实例页。 */
async function mountPage(opts: MountOpts = {}): Promise<{ wrapper: VueWrapper; store: ReturnType<typeof useWorkflowStore> }> {
  const store = useWorkflowStore()
  mockGetWorkflows.mockResolvedValue({ workflows: [makeRun({ runId: RUN_ID, ...opts.runOverrides })] })
  await store.loadWorkflows(SID)
  const wrapper = mount(WorkflowInstancePage, {
    props: { sessionId: SID, runId: opts.runId === undefined ? RUN_ID : opts.runId },
  })
  await flushPromises()
  return { wrapper, store }
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  resetWorkspace('')
  mockRunDagStateOf.mockReturnValue({ status: 'ready', skeleton: null, error: null })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('WorkflowInstancePage', () => {
  it('挂载即接管活跃 run：setActiveWorkflowRun + loadWorkflowRunEvents + loadRunDag（seam-D）', async () => {
    const { store } = await mountPage()
    const setActive = vi.spyOn(store, 'setActiveWorkflowRun')
    const loadEvents = vi.spyOn(store, 'loadWorkflowRunEvents')
    mockGetWorkflows.mockResolvedValue({ workflows: [makeRun({ runId: RUN_ID })] })
    await store.loadWorkflows(SID)
    const wrapper = mount(WorkflowInstancePage, { props: { sessionId: SID, runId: RUN_ID } })
    await flushPromises()
    expect(setActive).toHaveBeenCalledWith(SID, RUN_ID)
    expect(loadEvents).toHaveBeenCalledWith(SID, RUN_ID)
    expect(mockLoadRunDag).toHaveBeenCalledWith(SID, RUN_ID)
    wrapper.unmount()
  })

  it('DAG 骨架缓存态按 props 传入（seam-D 消费，容器不持缓存副本）', async () => {
    mockRunDagStateOf.mockReturnValue({
      status: 'error',
      skeleton: { callSites: [], phases: [], declaredPhases: [], parsed: true },
      error: { code: 'record_not_found', message: 'x' },
    })
    const { wrapper } = await mountPage()
    const dag = wrapper.find('[data-testid="stub-dag"]')
    expect(dag.attributes('data-loading')).toBe('false')
    expect(dag.attributes('data-skeleton')).toBe('ready')
    expect(dag.attributes('data-error')).toBe('record_not_found')
    expect(mockRunDagStateOf).toHaveBeenCalledWith(SID, RUN_ID)
    wrapper.unmount()
  })

  it('切 run：先释放旧活跃 run 再登记新 run；卸载释放尾锚', async () => {
    const { wrapper, store } = await mountPage()
    const release = vi.spyOn(store, 'releaseActiveWorkflowRun')
    const setActive = vi.spyOn(store, 'setActiveWorkflowRun')
    mockGetWorkflows.mockResolvedValue({ workflows: [makeRun({ runId: 'wf-2' })] })
    await store.loadWorkflows(SID)
    await wrapper.setProps({ runId: 'wf-2' })
    await flushPromises()
    expect(release).toHaveBeenCalledWith(SID, RUN_ID)
    expect(setActive).toHaveBeenCalledWith(SID, 'wf-2')

    wrapper.unmount()
    expect(release).toHaveBeenCalledWith(SID, 'wf-2')
  })

  it('elapsed tick 门控：running 活跃（nowMs 随 tick 前进），终局停走', async () => {
    vi.useFakeTimers()
    const { wrapper, store } = await mountPage({ runOverrides: { status: 'running' } })
    const header = () => wrapper.find('[data-testid="stub-header"]').attributes('data-now')
    const t0 = header()
    expect(t0).not.toBe('none')
    vi.advanceTimersByTime(1000)
    await nextTick()
    expect(header()).not.toBe(t0)

    // 终局：store 分区换 done 记录 → tick 停走（advance 不再推进 nowMs）
    mockGetWorkflows.mockResolvedValue({ workflows: [makeRun({ runId: RUN_ID, status: 'done', outcome: 'done' })] })
    await store.loadWorkflows(SID)
    await nextTick()
    const frozen = header()
    vi.advanceTimersByTime(5000)
    await nextTick()
    expect(header()).toBe(frozen)
    wrapper.unmount()
  })

  it('明细开关：Header 上抛 toggleDetail → core workspace detailMode 翻转并回传 detailOn', async () => {
    const { wrapper } = await mountPage()
    expect(getWorkspaceState().detailMode).toBe('dag')
    expect(wrapper.find('[data-testid="stub-detail"]').attributes('data-active')).toBe('false')
    wrapper.findComponent(HeaderStub).vm.$emit('toggleDetail')
    await flushPromises()
    expect(getWorkspaceState().detailMode).toBe('detail')
    expect(wrapper.find('[data-testid="stub-header"]').attributes('data-detail-on')).toBe('true')
    const detail = wrapper.find('[data-testid="stub-detail"]')
    expect(detail.attributes('data-active')).toBe('true')
    expect(detail.attributes('data-active-tab')).toBe('trace')
    wrapper.unmount()
  })

  it('钻取守卫三档：pending / 双缺失 / memberSubagentId 未建立 toast；可达开 core tab', async () => {
    const calls = [
      makeCall({ id: 0, status: 'pending', sessionId: undefined, memberSubagentId: undefined }),
      makeCall({ id: 1, status: 'done', sessionId: undefined, memberSubagentId: undefined }),
      makeCall({ id: 2, status: 'done', sessionId: 'acs-2', memberSubagentId: undefined }),
      makeCall({ id: 3, status: 'done', sessionId: undefined, memberSubagentId: 'rec-3' }),
    ]
    const { wrapper } = await mountPage({ runOverrides: { agentCalls: calls } })
    const dag = wrapper.findComponent(DagStub)
    const emitCall = (call: WorkflowAgentCall) => dag.vm.$emit('openAgent', call)

    emitCall(calls[0])
    expect(toastInfo).toHaveBeenCalledWith('panel.workflowViz.agentCallPendingHint')

    emitCall(calls[1])
    expect(toastInfo).toHaveBeenCalledWith('panel.workflowViz.agentCallNoSessionHint')

    emitCall(calls[2])
    expect(toastInfo).toHaveBeenCalledWith('panel.workflowViz.agentTabWaiting')

    toastInfo.mockClear()
    emitCall(calls[3])
    expect(toastInfo).not.toHaveBeenCalled()
    const entry = getWorkspaceState().agentByRun[RUN_ID]
    expect(entry.open).toBe(true)
    expect(entry.tabs).toEqual([subagentVirtualId(SID, 'rec-3')])
    wrapper.unmount()
  })

  it('明细 trace 行联动：Detail 上抛 openAgent 走同一钻取单点', async () => {
    const call = makeCall({ id: 3, status: 'done', sessionId: undefined, memberSubagentId: 'rec-3' })
    const { wrapper } = await mountPage({ runOverrides: { agentCalls: [call] } })
    wrapper.findComponent(DetailStub).vm.$emit('openAgent', call)
    await flushPromises()
    expect(getWorkspaceState().agentByRun[RUN_ID].tabs).toEqual([subagentVirtualId(SID, 'rec-3')])
    wrapper.unmount()
  })

  it('runId null：不触发活跃 run 编排与骨架加载，页壳仍渲染（DAG 落加载态）', async () => {
    const { wrapper } = await mountPage({ runId: null })
    expect(mockLoadRunDag).not.toHaveBeenCalled()
    expect(mockGetRunEvents).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="stub-header"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="stub-dag"]').attributes('data-loading')).toBe('true')
    expect(wrapper.find('[data-testid="stub-detail"]').exists()).toBe(false)
    wrapper.unmount()
  })
})
