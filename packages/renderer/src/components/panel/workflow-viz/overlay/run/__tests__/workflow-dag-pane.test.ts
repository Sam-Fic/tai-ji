/**
 * WorkflowDagPane mock 型单测（overlay v2 重构，任务 E）：骨架加载 / 错误五码 / 画布
 * 三态 + 未归属实例行事件委托。画布本体以 stub 替换（真实画布归 canvas2 既有单测域）。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=subagent TAIJI_SKIP_REAL_PI=1 npx vitest run src/run/__tests__/workflow-dag-pane.test.ts（本文件登记在 domain-map.json subagent 域，默认档被排除）
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import WorkflowDagPane from '../WorkflowDagPane.vue'
import type { VizSkeleton } from '../../../canvas2/derive-runtime-canvas'
import type { WorkflowAgentCall } from '@taiji/shared'
import { makeRun } from './fixtures'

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

vi.mock('@/api', () => ({ session: { getWorkflows: vi.fn(), getWorkflowRunEvents: vi.fn(), getWorkflowDag: vi.fn() } }))

/** 画布 stub：渲染未归属行（无 sessionId 成员，画布同款 testid/step-index 契约锚）+ 归属点击。 */
vi.mock('../../../canvas2/WorkflowVizCanvas.vue', () => ({
  default: defineComponent({
    name: 'WorkflowVizCanvasStub',
    props: {
      run: { type: Object, required: true },
      skeleton: { type: Object, default: null },
    },
    emits: ['openAgent'],
    setup(props, { emit }) {
      return () => {
        const calls = (props.run as { agentCalls: WorkflowAgentCall[] }).agentCalls
        return h('div', { 'data-testid': 'stub-canvas' }, [
          ...calls
            .filter((c) => !c.sessionId)
            .map((c) =>
              h(
                'div',
                {
                  'data-testid': 'wfvz-unattributed-item',
                  'data-step-index': String(c.id),
                },
                c.agent,
              ),
            ),
          h(
            'button',
            { 'data-testid': 'stub-attributed', onClick: () => emit('openAgent', calls[0]) },
            'attributed',
          ),
        ])
      }
    },
  }),
}))

const SKELETON: VizSkeleton = {
  callSites: [],
  phases: [],
  declaredPhases: [],
  parsed: true,
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('WorkflowDagPane', () => {
  it('loading：骨架在途呈加载态', () => {
    const wrapper = mount(WorkflowDagPane, {
      props: { run: null, skeleton: null, dagError: null, loading: true },
    })
    expect(wrapper.find('[data-testid="workflow-dag-loading"]').exists()).toBe(true)
  })

  it('错误五码：领域回执码呈归一文案 + 原码（t→key 断言）', () => {
    const wrapper = mount(WorkflowDagPane, {
      props: {
        run: null,
        skeleton: null,
        dagError: { code: 'record_not_found', message: 'missing' },
        loading: false,
      },
    })
    expect(wrapper.find('[data-testid="workflow-dag-fallback"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="workflow-dag-error"]').text()).toContain('panel.workflowViz.dagErrorRecordNotFound')
    expect(wrapper.find('[data-testid="workflow-dag-error-code"]').text()).toBe('record_not_found')
  })

  it('channel 错误与 legacy 五码各自落位', () => {
    const channel = mount(WorkflowDagPane, {
      props: { run: null, skeleton: null, dagError: { code: 'channel', message: 'down' }, loading: false },
    })
    expect(channel.find('[data-testid="workflow-dag-error"]').text()).toContain('panel.workflowViz.dagErrorChannel')

    const legacy = mount(WorkflowDagPane, {
      props: { run: null, skeleton: null, dagError: { code: 'legacy_format_unsupported', message: 'old' }, loading: false },
    })
    expect(legacy.find('[data-testid="workflow-dag-error"]').text()).toContain('panel.workflowViz.dagErrorLegacyFormat')
  })

  it('骨架就绪：画布挂载并接收 run/skeleton', () => {
    const run = makeRun()
    const wrapper = mount(WorkflowDagPane, {
      props: { run, skeleton: SKELETON, dagError: null, loading: false },
    })
    expect(wrapper.find('[data-testid="workflow-dag-pane"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="stub-canvas"]').exists()).toBe(true)
  })

  it('未归属实例行点击（事件委托）→ 上抛对应 call；非行点击不上抛', async () => {
    const unattributed = makeRun({
      agentCalls: [
        { id: 2, agent: 'ghost-a', status: 'done', memberSubagentId: 'rec-2' },
        { id: 5, agent: 'ghost-b', status: 'done', memberSubagentId: 'rec-5' },
      ],
    })
    const wrapper = mount(WorkflowDagPane, {
      props: { run: unattributed, skeleton: SKELETON, dagError: null, loading: false },
    })
    await wrapper.find('[data-testid="wfvz-unattributed-item"][data-step-index="5"]').trigger('click')
    const emitted = wrapper.emitted('openAgent')
    expect(emitted).toHaveLength(1)
    expect((emitted![0][0] as WorkflowAgentCall).id).toBe(5)

    await wrapper.find('[data-testid="workflow-dag-pane"]').trigger('click')
    expect(wrapper.emitted('openAgent')).toHaveLength(1)
  })

  it('归属实例行（画布上抛）透传 openAgent', async () => {
    const run = makeRun()
    const wrapper = mount(WorkflowDagPane, {
      props: { run, skeleton: SKELETON, dagError: null, loading: false },
    })
    await wrapper.find('[data-testid="stub-attributed"]').trigger('click')
    expect(wrapper.emitted('openAgent')).toHaveLength(1)
    expect((wrapper.emitted('openAgent')![0][0] as WorkflowAgentCall).id).toBe(0)
  })
})
