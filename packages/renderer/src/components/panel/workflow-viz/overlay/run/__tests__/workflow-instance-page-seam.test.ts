/**
 * WorkflowInstancePage × 真实 seam-D 集成单测（overlay v2 重构，任务 E）：容器消费
 * 真实控制器 workflow-viz-overlay.ts 的 per-run DAG 缓存（runDagStateOf/loadRunDag
 * 不 mock）——缓存未命中加载态、ready 写回透传、channel 错误归一、runId null 不发起。
 * RPC 仍 mock（@/api），子组件仍 stub——mock 型（零真实 fs/进程/网络）。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=subagent TAIJI_SKIP_REAL_PI=1 npx vitest run src/run/__tests__/workflow-instance-page-seam.test.ts（本文件登记在 domain-map.json subagent 域，默认档被排除）
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import WorkflowInstancePage from '../WorkflowInstancePage.vue'
import { openRunTab, resetWorkspace } from '@taiji/core/domain/overlay'
import type { VizSkeleton } from '../../../canvas2/derive-runtime-canvas'
import { makeRun, SID, RUN_ID } from './fixtures'

const mockGetWorkflows = vi.hoisted(() => vi.fn())
const mockGetRunEvents = vi.hoisted(() => vi.fn())
const mockGetWorkflowDag = vi.hoisted(() => vi.fn())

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

vi.mock('@/api', () => ({
  session: { getWorkflows: mockGetWorkflows, getWorkflowRunEvents: mockGetRunEvents, getWorkflowDag: mockGetWorkflowDag },
}))

vi.mock('../InstanceHeader.vue', () => ({
  default: defineComponent({
    name: 'InstanceHeaderStub',
    props: { run: { type: Object, default: null }, sessionId: { type: String, required: true }, runId: { type: String, required: true }, detailOn: { type: Boolean, default: false } },
    setup: () => () => h('div', { 'data-testid': 'stub-header' }),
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
    setup(props) {
      return () =>
        h('div', {
          'data-testid': 'stub-dag',
          'data-loading': String(props.loading),
          'data-skeleton': props.skeleton === null ? 'none' : 'ready',
          'data-error': props.dagError === null ? 'none' : String((props.dagError as { code: string }).code),
        })
    },
  }),
}))
vi.mock('../RunDetailContainer.vue', () => ({
  default: defineComponent({
    name: 'RunDetailContainerStub',
    props: { sessionId: { type: String, required: true }, run: { type: Object, required: true }, activeTab: { type: String, required: true }, active: { type: Boolean, default: false } },
    setup: () => () => h('div', { 'data-testid': 'stub-detail' }),
  }),
}))
vi.mock('../AgentPane.vue', () => ({
  default: defineComponent({
    name: 'AgentPaneStub',
    props: { sessionId: { type: String, required: true }, runId: { type: String, default: null }, run: { type: Object, default: null } },
    setup: () => () => h('div', { 'data-testid': 'stub-agent-pane' }),
  }),
}))

const SKELETON: VizSkeleton = { callSites: [], phases: ['alpha'], declaredPhases: ['alpha'], parsed: true }

async function mountPage(runId: string | null = RUN_ID): Promise<VueWrapper> {
  mockGetWorkflows.mockResolvedValue({ workflows: [makeRun()] })
  const { useWorkflowStore } = await import('@/stores/workflow')
  const store = useWorkflowStore()
  await store.loadWorkflows(SID)
  const wrapper = mount(WorkflowInstancePage, { props: { sessionId: SID, runId } })
  await flushPromises()
  await flushPromises() // 拒绝路径多一拍微任务（loadDag catch → 缓存写回）
  return wrapper
}

const dag = (wrapper: VueWrapper) => wrapper.find('[data-testid="stub-dag"]')

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  // 真实控制器缓存以 workspace 归属会话为清空锚（sessionId 变化 → 缓存清空）——
  // 先归空会话再换入目标 sid，保证锚必触发，条目不跨用例残留
  resetWorkspace('')
  resetWorkspace(SID)
  openRunTab(RUN_ID)
  mockGetWorkflowDag.mockResolvedValue({ sessionId: SID, runId: RUN_ID, dag: { phases: [] }, skeleton: SKELETON })
})

describe('WorkflowInstancePage × 真实 seam-D（per-run DAG 缓存）', () => {
  it('挂载触发 loadRunDag：缓存未命中呈加载态，ready 写回后骨架透传画布', async () => {
    expect(mockGetWorkflowDag).not.toHaveBeenCalled()
    const wrapper = await mountPage()
    expect(mockGetWorkflowDag).toHaveBeenCalledWith(SID, RUN_ID)
    expect(dag(wrapper).attributes('data-skeleton')).toBe('ready')
    expect(dag(wrapper).attributes('data-loading')).toBe('false')
    expect(dag(wrapper).attributes('data-error')).toBe('none')
    wrapper.unmount()
  })

  it('channel 错误归一：RPC reject → dagError code=channel 呈错误横幅', async () => {
    mockGetWorkflowDag.mockRejectedValue(new Error('transport down'))
    const wrapper = await mountPage()
    expect(dag(wrapper).attributes('data-error')).toBe('channel')
    expect(dag(wrapper).attributes('data-skeleton')).toBe('none')
    wrapper.unmount()
  })

  it('runId null：不发起 DAG RPC，DAG 落加载态', async () => {
    const wrapper = await mountPage(null)
    expect(mockGetWorkflowDag).not.toHaveBeenCalled()
    expect(dag(wrapper).attributes('data-loading')).toBe('true')
    wrapper.unmount()
  })
})
