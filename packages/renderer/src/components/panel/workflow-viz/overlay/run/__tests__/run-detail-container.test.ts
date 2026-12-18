/**
 * RunDetailContainer mock 型单测（overlay v2 重构，任务 E）：二级段切换/计数标签、
 * 复用组件接线（trace/events/gantt stub 收参断言）、时间线游标 tick 门控
 * （明细可见 ∧ 时间线段 ∧ running）。三个复用子组件以 stub 替换（其自身语义归
 * 既有单测域）。零真实 fs/进程/网络。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=subagent TAIJI_SKIP_REAL_PI=1 npx vitest run src/run/__tests__/run-detail-container.test.ts（本文件登记在 domain-map.json subagent 域，默认档被排除）
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import RunDetailContainer from '../RunDetailContainer.vue'
import { useWorkflowStore } from '@/stores/workflow'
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

const mockGetWorkflows = vi.hoisted(() => vi.fn())
const mockGetRunEvents = vi.hoisted(() => vi.fn())
vi.mock('@/api', () => ({ session: { getWorkflows: mockGetWorkflows, getWorkflowRunEvents: mockGetRunEvents } }))

/** 子组件 stub：以 data 属性外露收参（nowMs 断言游标注入）；定义在工厂内（vi.mock 提升）。 */
vi.mock('../../../panel/RunTraceTable.vue', () => ({
  default: defineComponent({
    name: 'RunTraceTableStub',
    props: { calls: { type: Array, required: true } },
    emits: ['openAgent'],
    setup: (props) => () => h('div', { 'data-testid': 'stub-trace', 'data-calls': String((props.calls as unknown[]).length) }),
  }),
}))
vi.mock('../../../panel/RunEventStream.vue', () => ({
  default: defineComponent({
    name: 'RunEventStreamStub',
    props: { sessionId: { type: String, required: true }, runId: { type: String, required: true } },
    setup: (props) => () => h('div', { 'data-testid': 'stub-events', 'data-run-id': props.runId }),
  }),
}))
vi.mock('../../../gantt/WorkflowVizGantt.vue', () => ({
  default: defineComponent({
    name: 'WorkflowVizGanttStub',
    props: {
      segments: { type: Object, required: true },
      runStatus: { type: String, default: undefined },
      runOutcome: { type: String, default: undefined },
      nowMs: { type: Number, default: undefined },
      callLabels: { type: Object, default: () => ({}) },
    },
    setup: (props) => () =>
      h('div', { 'data-testid': 'stub-gantt', 'data-now': props.nowMs === undefined ? 'none' : String(props.nowMs) }),
  }),
}))

import TraceStub from '../../../panel/RunTraceTable.vue'

const SID = 'sid-detail-1'
const RUN_ID = 'wf-detail-1'
const EVENT_TS = 1_000

/** 事件流回执（3 行，agent-started 一行供 callLabels 派生）。 */
function eventsReply() {
  return {
    runId: RUN_ID,
    events: [
      { type: 'run-created', runId: RUN_ID, workflowName: 'panel-flow', seq: 1, ts: EVENT_TS },
      { type: 'agent-started', taskIndex: 0, agentName: 'worker-0', attempt: 1, seq: 2, ts: EVENT_TS + 10 },
      { type: 'run-settled', outcome: 'done', seq: 3, ts: EVENT_TS + 20 },
    ],
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  mockGetWorkflows.mockResolvedValue({ sessionId: SID, records: [] })
  mockGetRunEvents.mockResolvedValue(eventsReply())
})

afterEach(() => {
  vi.useRealTimers()
})

describe('RunDetailContainer', () => {
  it('trace 段：RunTraceTable 收全部 calls，tab 呈实例计数标签', async () => {
    const run = makeRun({ runId: RUN_ID })
    const wrapper = mount(RunDetailContainer, {
      props: { sessionId: SID, run, activeTab: 'trace', active: true },
    })
    await flushPromises()
    const trace = wrapper.find('[data-testid="stub-trace"]')
    expect(trace.exists()).toBe(true)
    expect(trace.attributes('data-calls')).toBe(String(run.agentCalls.length))
    const traceTab = wrapper.find('[data-testid="run-detail-tab-trace"]')
    expect(traceTab.attributes('aria-selected')).toBe('true')
    expect(traceTab.text()).toContain(`panel.workflowViz.instanceCount(n=${run.agentCalls.length})`)
  })

  it('events 段：RunEventStream 收 sessionId/runId，tab 呈事件行数计数', async () => {
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(SID, RUN_ID) // 在途丢弃判据 = 活跃锚（容器契约同序：setActive → loadEvents）
    await store.loadWorkflowRunEvents(SID, RUN_ID)
    const wrapper = mount(RunDetailContainer, {
      props: { sessionId: SID, run: makeRun({ runId: RUN_ID }), activeTab: 'events', active: true },
    })
    await flushPromises()
    const events = wrapper.find('[data-testid="stub-events"]')
    expect(events.exists()).toBe(true)
    expect(events.attributes('data-run-id')).toBe(RUN_ID)
    expect(wrapper.find('[data-testid="run-detail-tab-events"]').text()).toContain('panel.workflowViz.eventsCount(n=3)')
  })

  it('段切换上抛 setTab（tab testid 后缀 = 段字面）', async () => {
    const wrapper = mount(RunDetailContainer, {
      props: { sessionId: SID, run: makeRun({ runId: RUN_ID }), activeTab: 'trace', active: true },
    })
    await wrapper.find('[data-testid="run-detail-tab-events"]').trigger('click')
    expect(wrapper.emitted('setTab')).toEqual([['events']])
    await wrapper.find('[data-testid="run-detail-tab-timeline"]').trigger('click')
    expect(wrapper.emitted('setTab')).toEqual([['events'], ['timeline']])
  })

  it('trace 行点击透传 openAgent（右栏联动入口）', async () => {
    const wrapper = mount(RunDetailContainer, {
      props: { sessionId: SID, run: makeRun({ runId: RUN_ID }), activeTab: 'trace', active: true },
    })
    await flushPromises()
    wrapper.findComponent(TraceStub).vm.$emit('openAgent', makeRun().agentCalls[0])
    expect(wrapper.emitted('openAgent')).toHaveLength(1)
  })

  it('时间线游标 tick：时间线可见 ∧ running 时活跃（nowMs 注入并随 tick 前进）', async () => {
    vi.useFakeTimers()
    const run = makeRun({ runId: RUN_ID, status: 'running' })
    const wrapper = mount(RunDetailContainer, {
      props: { sessionId: SID, run, activeTab: 'timeline', active: true },
    })
    await vi.advanceTimersByTimeAsync(0)
    const gantt = wrapper.find('[data-testid="stub-gantt"]')
    expect(gantt.exists()).toBe(true)
    const t0 = gantt.attributes('data-now')
    expect(t0).not.toBe('none')
    vi.advanceTimersByTime(1000)
    await nextTick()
    expect(wrapper.find('[data-testid="stub-gantt"]').attributes('data-now')).not.toBe(t0)
  })

  it('tick 门控：run 停止（非 running）即停走；明细不可见（active=false）不活跃', async () => {
    vi.useFakeTimers()
    const run = makeRun({ runId: RUN_ID, status: 'running' })
    const wrapper = mount(RunDetailContainer, {
      props: { sessionId: SID, run, activeTab: 'timeline', active: true },
    })
    await vi.advanceTimersByTimeAsync(0)
    const now = () => wrapper.find('[data-testid="stub-gantt"]').attributes('data-now')
    const t0 = now()

    await wrapper.setProps({ run: makeRun({ runId: RUN_ID, status: 'done', outcome: 'done' }) })
    vi.advanceTimersByTime(5000)
    await nextTick()
    expect(now()).toBe(t0)

    const hidden = mount(RunDetailContainer, {
      props: { sessionId: SID, run: makeRun({ runId: RUN_ID, status: 'running' }), activeTab: 'timeline', active: false },
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(hidden.find('[data-testid="stub-gantt"]').attributes('data-now')).toBe('none')
    vi.advanceTimersByTime(5000)
    await nextTick()
    expect(hidden.find('[data-testid="stub-gantt"]').attributes('data-now')).toBe('none')
    hidden.unmount()
  })
})
