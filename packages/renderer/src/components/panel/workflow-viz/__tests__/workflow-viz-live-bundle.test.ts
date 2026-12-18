/**
 * workflow-viz live 域合并产物（overlay 重构退役迁移，F19/B16）：WorkflowLivePanel /
 * AgentStreamDrawer / panel-tabs 随两层 tab 重构退役（生产文件删除——tab 模型迁 core
 * workspace，实况面板拆 run/ 组件族，抽屉改 AgentPane 右栏），本文件重写为退役后现态：
 *
 *  - RunTraceTable（panel/ 存活组件，直挂）：D9 trace 行为族——interrupted 停止着色、
 *    表头唯一旋转指示两层形态（活态在/终局无）、cancelled 中性档、partially_succeeded
 *    非失败形态、retrying 首败重试窗口派生、空值回归（— 槽）、行点击守卫 toast；
 *  - RunEventStream（panel/ 存活组件，store 预置直挂）：事件行渲染 + ✂ truncatedFields
 *    截断协议展示面 + 错误二分（record_not_found 静态指引 / 通道错误重试闭环）；
 *  - AgentTabContent（panel/ 存活组件，右栏 AgentPane 复用）：meta 条 agent-meta（原
 *    wf-viz-agent-meta 随抽屉退役改名迁移——E 组件族登记锚）、memberRecordId 未达等待
 *    态零拉取 + recordId 就绪 watch 自愈、快照拉取失败错误态 + 重试；
 *  - workflowStore 事件流缓存（D11 生命周期 / LRU / clearSession / clearWorkflows /
 *    triggerWorkflowReload）：纯 store 断言，原样保留（零退役组件引用）。
 *
 * 退役承载对账（迁移后覆盖归位，不在本文件）：
 *  - L2 tab 模型（openLiveTab/closeLiveTab 回退规则）→ packages/core/src/domain/overlay/
 *    __tests__/workspace.test.ts（closeTab 左邻→右邻→固定列表单点）；
 *  - 实例页编排（活跃 run 登记/释放/切 run 重置/DAG 骨架）→ overlay/run/__tests__（36 例，
 *    workflow-instance-page / -seam / workflow-dag-pane / instance-header 等）；
 *  - 右栏开合/收起保留 tab 集 → run/__tests__/agent-pane.test.ts；
 *  - Gantt nowMs 注入与 tick 门控（明细可见 ∧ 时间线 ∧ running）→ run/__tests__/
 *    run-detail-container.test.ts（fake timers）；
 *  - 抽屉模态表面注册（agent-stream-drawer 遮蔽族）→ 随抽屉退役（AgentPane 无注册）；
 *  - header 去重（pill/elapsed/args 壳单点）→ instance-header.test.ts（run/ 页头）。
 *
 * mock 注册（存活组件同构族）：session domain / '@/api' / vue-i18n / MessageStream.vue /
 * useSubagentTabData / useToast——节间复位纪律保持（beforeEach clearAllMocks + 复位，
 * 跨节无泄漏）。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=subagent TAIJI_SKIP_REAL_PI=1 npx vitest run src/components/panel/workflow-viz/__tests__/workflow-viz-live-bundle.test.ts（本文件登记在 domain-map.json subagent 域，默认档被排除）
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { h, ref } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import RunTraceTable from '../panel/RunTraceTable.vue'
import RunEventStream from '../panel/RunEventStream.vue'
import AgentTabContent from '../panel/AgentTabContent.vue'
import { useWorkflowStore } from '@/stores/workflow'
import type { WorkflowAgentCall, WorkflowRunRecord } from '@taiji/shared'

vi.mock('@taiji/core/transport/api/domains/session', () => ({
  getWorkflows: vi.fn(),
  getWorkflowRunEvents: vi.fn(),
}))

vi.mock('@/api', async (importActual) => {
  const actual = await importActual<typeof import('@/api')>()
  const session = await import('@taiji/core/transport/api/domains/session')
  return { ...actual, session }
})

import * as sessionApi from '@taiji/core/transport/api/domains/session'
const mockGetRunEvents = vi.mocked(sessionApi.getWorkflowRunEvents)

vi.mock('vue-i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-i18n')>()
  return {
    ...actual,
    useI18n: () => ({
      t: (key: string, named?: Record<string, unknown>) => {
        if (!named) return key
        const params = Object.entries(named)
          .map(([k, v]) => `${k}=${String(v)}`)
          .join(',')
        return `${key}(${params})`
      },
      locale: { value: 'zh-CN' },
    }),
  }
})

// ── mock：agent tab 对话流渲染树（MessageStream stub + 编排接线 spy）──────────
const loadSubagentDataMock = vi.fn().mockResolvedValue(undefined)
const loadErrorRef = ref<string | null>(null)
const stopSubagentStreamMock = vi.fn()

vi.mock('@/composables/panel/useSubagentTabData', () => ({
  useSubagentTabData: () => ({
    loadError: loadErrorRef,
    loadSubagentData: loadSubagentDataMock,
    stopSubagentStream: stopSubagentStreamMock,
    recordEngine: vi.fn(() => 'pi'),
  }),
}))

vi.mock('@/components/panel/MessageStream.vue', () => ({
  default: {
    name: 'MessageStreamStub',
    props: ['sessionId', 'mainSessionId'],
    setup(props: { sessionId: string; mainSessionId?: string }) {
      return () =>
        h(
          'div',
          { 'data-testid': 'message-stream-stub', 'data-main-sid': props.mainSessionId ?? '' },
          props.sessionId,
        )
    },
  },
}))

// ── mock：useToast（RunTraceTable 行点击守卫 info toast 断言边界——3070a15f7 把
// 「pending / 无 sessionId 行点击静默 no-op」改为守卫处 toast 反馈；真实 useToast
// 落模块级单例列表 + setTimeout，无法按 key 断言，spy 掉）──────────────────────

const { toastInfoMock } = vi.hoisted(() => ({ toastInfoMock: vi.fn() }))
vi.mock('@/composables/useToast', () => ({
  useToast: () => ({ info: toastInfoMock }),
}))

// ── 测试数据 ──────────────────────────────────────────────────────────────────

const SID = 's-panel'
const RUN_ID = 'wf-panel-1'

function makeCall(overrides: Partial<WorkflowAgentCall> & { id: number }): WorkflowAgentCall {
  return {
    agent: `worker-${overrides.id}`,
    phase: 'alpha',
    status: 'done',
    startedAt: '2026-10-02T02:00:00Z',
    durationMs: 1200,
    inputTokens: 100,
    outputTokens: 200,
    sessionId: `acs-${overrides.id}`,
    memberRecordId: `rec-${overrides.id}`,
    ...overrides,
  }
}

function makeRun(overrides: Partial<WorkflowRunRecord> = {}): WorkflowRunRecord {
  return {
    runId: RUN_ID,
    scriptName: 'panel-flow',
    status: 'done',
    reason: 'completed',
    outcome: 'done',
    startedAt: '2026-10-02T02:00:00Z',
    completedAt: '2026-10-02T02:00:30Z',
    argsSummary: '{"task":"demo"}',
    stateFilePath: '/tmp/record.jsonl',
    agentCalls: [
      makeCall({ id: 0, status: 'done' }),
      makeCall({ id: 1, status: 'failed', error: 'boom' }),
      makeCall({ id: 2, status: 'running', attempts: 2, phase: 'beta' }),
      makeCall({ id: 3, status: 'pending', sessionId: undefined }),
    ],
    ...overrides,
  }
}

function makeRunEventsReply(): {
  runId: string
  events: Array<Record<string, unknown> & { type: string; ts: number }>
} {
  return {
    runId: RUN_ID,
    events: [
      { type: 'run-created', runId: RUN_ID, workflowName: 'panel-flow', argsSummary: '{"task":"demo"}', seq: 1, ts: 1000 },
      { type: 'phase-started', phase: 'alpha', seq: 2, ts: 1010 },
      {
        type: 'agent-started',
        taskIndex: 0,
        agentName: 'worker-0',
        attempt: 1,
        phase: 'alpha',
        input: '{"prompt":"..."}',
        truncatedFields: ['input'],
        seq: 3,
        ts: 1020,
      },
      { type: 'phase-settled', phase: 'alpha', seq: 4, ts: 1100 },
      { type: 'phase-started', phase: 'beta', seq: 5, ts: 1110 },
      {
        type: 'worker-log',
        entry: { level: 'warn', message: '诊断行截断前缀…' },
        truncatedFields: ['entryMessage'],
        seq: 6, ts: 1150,
      },
      { type: 'run-settled', outcome: 'done', reason: 'completed', artifactsDir: '/tmp/x', seq: 7, ts: 1200 },
    ],
  }
}

async function mountTraceTable(
  run: WorkflowRunRecord = makeRun(),
): Promise<ReturnType<typeof mount<typeof RunTraceTable>>> {
  const wrapper = mount(RunTraceTable, {
    props: { calls: run.agentCalls, runStatus: run.status, ...(run.outcome !== undefined ? { runOutcome: run.outcome } : {}) },
  })
  await flushPromises()
  return wrapper
}

/** RunEventStream 直挂（store 预置形态：容器页触发拉取后，本表只做缓存分区读） */
async function mountEventStream(): Promise<ReturnType<typeof mount<typeof RunEventStream>>> {
  const store = useWorkflowStore()
  store.setActiveWorkflowRun(SID, RUN_ID)
  await store.loadWorkflowRunEvents(SID, RUN_ID)
  const wrapper = mount(RunEventStream, { props: { sessionId: SID, runId: RUN_ID } })
  await flushPromises()
  return wrapper
}

async function mountAgentTab(call: WorkflowAgentCall): Promise<ReturnType<typeof mount<typeof AgentTabContent>>> {
  const wrapper = mount(AgentTabContent, { props: { sessionId: SID, call, runStatus: 'running' } })
  await flushPromises()
  return wrapper
}

// ═══════════ RunTraceTable（D9 trace 行为族；panel/ 存活组件直挂） ═══════════

describe('RunTraceTable · D9 状态派生与停止着色', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    loadSubagentDataMock.mockClear()
    loadErrorRef.value = null
  })

  it('interrupted 暂停态：在途 trace 行叠加中性停止色且不旋转（D9 停止着色 + 静态图标）', async () => {
    // call #2 = 无重试记录的纯 running（attempts 缺省）——stoppedInFlight 与 retrying 派生无关的正交验证
    const wrapper = await mountTraceTable(makeRun({
      status: 'interrupted',
      reason: undefined,
      completedAt: undefined,
      agentCalls: [makeCall({ id: 2, status: 'running', attempts: undefined, phase: 'beta' })],
    }))
    // call #2 running → stoppedInFlight：状态文字 span 叠 text-neutral-mid；行内不再有 svg spinner
    //（[perf:animation] 2026-11 收敛为静态状态点 + 表头唯一旋转指示）
    const status2 = wrapper.find('[data-testid="wf-viz-trace-status-2"]')
    expect(status2.attributes('data-status')).toBe('running')
    const label = status2.find('span.font-mono')
    expect(label.classes()).toContain('text-neutral-mid')
    expect(status2.find('svg').exists()).toBe(false)
    expect(status2.find('span.rounded-full').exists()).toBe(true)
    // [perf:animation] 分支审查 data-governance S5：run 已终局（interrupted）→ 成员行虽投影 running，
    // 但表头唯一旋转指示不得出现（否则在已停止的 run 上永转——「无终点等待态」同族）
    expect(wrapper.find('[data-testid="wf-viz-trace-live-indicator"]').exists()).toBe(false)
  })

  // [perf:animation] 分支审查 data-governance S5：表头唯一活动指示是收敛后唯一表达「run 仍在跑」的
  // 运行时信号（每行 spinner 已退役）——活态存在时必须存在且挂 animate-spin + 合成层提升
  it('run 进行中 + 成员行 running：表头唯一旋转指示存在（外层提层 + 内层 animate-spin 两层），行内无 svg', async () => {
    const wrapper = await mountTraceTable(makeRun({
      status: 'running',
      completedAt: undefined,
      agentCalls: [makeCall({ id: 2, status: 'running', attempts: undefined })],
    }))
    const indicator = wrapper.find('[data-testid="wf-viz-trace-live-indicator"]')
    expect(indicator.exists()).toBe(true)
    // 两层形态：提层（translateZ(0)）在外层 testid 元素，animate-spin 在内层子元素——
    // 同元素时 keyframes 隐式 from = translateZ(0)，旋转不动（探针实测，守卫脚本已拦）
    expect(indicator.classes()).toContain('[transform:translateZ(0)]')
    expect(indicator.classes()).not.toContain('animate-spin')
    const spinner = indicator.element.firstElementChild
    expect(spinner, '内层旋转元素应存在').toBeTruthy()
    expect(spinner!.className).toContain('animate-spin')
    expect(spinner!.className).not.toContain('translateZ(0)')
    expect(indicator.element.tagName).toBe('SPAN') // HTML 环，非 svg（SVG transform 不被 Chromium 合成）
    expect(indicator.find('svg').exists()).toBe(false)
    expect(wrapper.find('[data-testid="wf-viz-trace-status-2"] svg').exists()).toBe(false)
  })

  it('run 终局且成员行全部终态：表头无旋转指示', async () => {
    const wrapper = await mountTraceTable(makeRun({
      agentCalls: [makeCall({ id: 1, status: 'done' }), makeCall({ id: 3, status: 'failed' })],
    }))
    expect(wrapper.find('[data-testid="wf-viz-trace-live-indicator"]').exists()).toBe(false)
  })

  it('cancelled 行（§3.3.8 run 终局收尾在途成员）：trace 表渲染中性档状态词，不再折进 failed', async () => {
    const wrapper = await mountTraceTable(makeRun({
      agentCalls: [makeCall({ id: 4, status: 'cancelled' })],
    }))
    const status4 = wrapper.find('[data-testid="wf-viz-trace-status-4"]')
    expect(status4.attributes('data-status')).toBe('cancelled')
    expect(status4.text()).toContain('panel.workflowViz.statusCancelled')
    // 状态点着色 = 中性灰（与 pending 同灰系，非失败红）
    const dot = status4.find('span.rounded-full')
    expect(dot.classes()).toContain('bg-neutral-dim')
  })

  it('partially_succeeded run：在途行渲染中性停止色、不抛错（run 级聚合 outcome 不是 call 级失败形态；成员行无 settled 帧投影保持 running 可达此输入）', async () => {
    // run 终局部分成功 + 成员行在途（closeOutInFlightCalls 只写内存不落帧 → 投影保持 running）
    const wrapper = await mountTraceTable(makeRun({
      outcome: 'partially_succeeded',
      reason: 'partially_succeeded',
      agentCalls: [makeCall({ id: 2, status: 'running', attempts: undefined, phase: 'beta' })],
    }))
    // trace 表整体可渲染（修复前 rows computed 对 partially_succeeded 抛错）
    expect(wrapper.find('[data-testid="wf-viz-trace-table"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="wf-viz-trace-row-2"]').exists()).toBe(true)
    const status2 = wrapper.find('[data-testid="wf-viz-trace-status-2"]')
    expect(status2.attributes('data-status')).toBe('running')
    const label = status2.find('span.font-mono')
    expect(label.classes()).toContain('text-neutral-mid')
    expect(label.classes()).not.toContain('text-danger')
  })
})

describe('RunTraceTable · 行集与守卫（使用者黑盒）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    loadSubagentDataMock.mockClear()
    loadErrorRef.value = null
  })

  it('实例行渲染：D9 派生 retrying 态可见（attempts 有值 running → retrying，首败重试窗口覆盖，非仅事后）', async () => {
    const wrapper = await mountTraceTable()
    // trace 表 4 行
    expect(wrapper.findAll('[data-testid^="wf-viz-trace-row-"]')).toHaveLength(4)
    // call #2：running + attempts=2 → retrying 派生态（重试窗口内可见，非仅事后）
    const status2 = wrapper.find('[data-testid="wf-viz-trace-status-2"]')
    expect(status2.attributes('data-status')).toBe('retrying')
    expect(status2.text()).toContain('panel.workflowViz.statusRetrying')
    // call #1 failed：错误摘要列可见
    expect(wrapper.find('[data-testid="wf-viz-trace-row-1"]').text()).toContain('boom')
    // token 单列总量（100+200=300）
    expect(wrapper.find('[data-testid="wf-viz-trace-row-0"]').text()).toContain('300')
  })

  it('trace 表空值回归（D5 盘点锚）：语义空列统一 —（phase/duration/tokens/error），无空串或 undefined 泄漏', async () => {
    // pending call：phase 缺省 + 无 duration/tokens/error（startedAt 有值显示时间）——
    // 5 处 — 空值槽中本行可呈现的 4 处逐一锁定（startedAt 缺省形态由 formatTime 分支
    // 覆盖，attempt/状态/agent/# 恒有值无空形态）
    const wrapper = await mountTraceTable(makeRun({
      agentCalls: [makeCall({
        id: 9,
        status: 'pending',
        sessionId: undefined,
        phase: undefined,
        durationMs: undefined,
        inputTokens: undefined,
        outputTokens: undefined,
        error: undefined,
      })],
    }))
    const row = wrapper.find('[data-testid="wf-viz-trace-row-9"]')
    expect(row.text()).toContain('—')
    expect(row.text()).not.toContain('undefined')
    const cells = row.findAll('span')
    const dashCells = cells.filter((c) => c.text() === '—')
    expect(dashCells.length).toBe(4)
  })

  it('trace 行点击 → openAgent 事件上抛（agent 详情归宿 = 右栏容器族，表只上抛不内嵌对话流）', async () => {
    const wrapper = await mountTraceTable()
    await wrapper.find('[data-testid="wf-viz-trace-row-0"]').trigger('click')
    await flushPromises()
    const emitted = wrapper.emitted('openAgent')
    expect(emitted).toHaveLength(1)
    expect((emitted?.[0]?.[0] as WorkflowAgentCall).id).toBe(0)
  })

  it('pending 行点击 → toast 常态提示且不上抛 openAgent（3070a15f7 静默 no-op 改守卫反馈）', async () => {
    const wrapper = await mountTraceTable()
    await wrapper.find('[data-testid="wf-viz-trace-row-3"]').trigger('click')
    await flushPromises()
    expect(toastInfoMock).toHaveBeenCalledTimes(1)
    expect(toastInfoMock).toHaveBeenCalledWith('panel.workflowViz.agentCallPendingHint')
    expect(wrapper.emitted('openAgent')).toBeUndefined()
  })

  it('无 sessionId 行点击 → toast 反馈且不上抛（成员复用行存量形态：done 但无关联对话）', async () => {
    const wrapper = await mountTraceTable(makeRun({
      agentCalls: [makeCall({ id: 5, status: 'done', sessionId: undefined, memberRecordId: undefined })],
    }))
    await wrapper.find('[data-testid="wf-viz-trace-row-5"]').trigger('click')
    await flushPromises()
    expect(toastInfoMock).toHaveBeenCalledTimes(1)
    expect(toastInfoMock).toHaveBeenCalledWith('panel.workflowViz.agentCallNoSessionHint')
    expect(wrapper.emitted('openAgent')).toBeUndefined()
  })
})

// ═══════════ RunEventStream（事件流子页行为；store 预置直挂） ═══════════

describe('RunEventStream · 事件行渲染与截断协议', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockGetRunEvents.mockResolvedValue(makeRunEventsReply())
    loadSubagentDataMock.mockClear()
    loadErrorRef.value = null
  })

  it('事件行渲染 + ✂ truncatedFields 标注（D4 截断协议展示面，含 worker-log entryMessage 行）', async () => {
    const wrapper = await mountEventStream()
    const list = wrapper.find('[data-testid="wf-viz-events-list"]')
    // 事件行 testid = wf-viz-event-<type>；前缀选择器排除 ✂ 标注徽标（wf-viz-event-truncated）
    const rows = list.findAll('[data-testid^="wf-viz-event-"]').filter(
      (r) => r.attributes('data-testid') !== 'wf-viz-event-truncated',
    )
    expect(rows.length).toBe(7)
    // worker-log 行渲染：截断后的 message 走 summary 行（不进 detail 区）
    const workerLogRow = list.find('[data-testid="wf-viz-event-worker-log"]')
    expect(workerLogRow.exists()).toBe(true)
    expect(workerLogRow.text()).toContain('诊断行截断前缀…')
    // 截断标注行：agent-started 的 input + worker-log 的 entryMessage
    const truncated = list.findAll('[data-testid="wf-viz-event-truncated"]')
    expect(truncated).toHaveLength(2)
    expect(truncated[0].text()).toContain('input')
    expect(truncated[1].text()).toContain('entryMessage')
    // i18n mock 下 title = key(named) 形态——断言 key 引用 + named 参数双到位
    expect(truncated[0].attributes('title')).toBe('panel.workflowViz.truncatedHint(fields=input)')
    expect(truncated[1].attributes('title')).toBe('panel.workflowViz.truncatedHint(fields=entryMessage)')
  })
})

describe('RunEventStream · 错误二分', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockGetRunEvents.mockResolvedValue(makeRunEventsReply())
    loadSubagentDataMock.mockClear()
    loadErrorRef.value = null
  })

  it('record_not_found → 静态指引无重试按钮', async () => {
    mockGetRunEvents.mockResolvedValue({ runId: RUN_ID, code: 'record_not_found', message: '无记录' })
    const wrapper = await mountEventStream()
    const err = wrapper.find('[data-testid="wf-viz-events-error"]')
    expect(err.text()).toContain('panel.workflowViz.eventsNotFound')
    expect(err.find('[data-testid="wf-viz-events-retry"]').exists()).toBe(false) // 静态指引无重试
  })

  it('通道错误 → 错误 + 重试按钮；点重试 force 重新拉取', async () => {
    mockGetRunEvents.mockRejectedValueOnce(new Error('transport down'))
    const wrapper = await mountEventStream()
    const err = wrapper.find('[data-testid="wf-viz-events-error"]')
    expect(err.text()).toContain('transport down')
    const retryBtn = err.find('[data-testid="wf-viz-events-retry"]')
    expect(retryBtn.exists()).toBe(true)
    mockGetRunEvents.mockResolvedValue(makeRunEventsReply())
    await retryBtn.trigger('click')
    await flushPromises()
    expect(mockGetRunEvents).toHaveBeenCalledTimes(2)
    // 重新拉取成功后错误态消失、事件列表出现（恢复路径闭环）
    expect(wrapper.find('[data-testid="wf-viz-events-list"]').exists()).toBe(true)
  })
})

// ═══════════ AgentTabContent（右栏复用组件；meta 条 agent-meta 登记锚） ═══════════

describe('AgentTabContent · meta 条（agent-meta）与等待/错误态', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    loadSubagentDataMock.mockClear()
    loadErrorRef.value = null
  })

  it('meta 条 agent-meta 渲染 agent 名 + 对话流挂载 subagent 三段式 vid（原 wf-viz-agent-meta 随抽屉退役改名迁移——登记锚）', async () => {
    const call = makeCall({ id: 0 })
    const wrapper = await mountAgentTab(call)
    // meta 条 testid = agent-meta（E 组件族登记锚，原抽屉族 wf-viz-agent-meta 已退役）
    const meta = wrapper.find('[data-testid="agent-meta"]')
    expect(meta.exists()).toBe(true)
    expect(meta.text()).toContain('worker-0')
    // 对话流：MessageStream stub 挂 subagent 三段式 vid；mainSessionId = 发起 session（D11⑤）
    const stream = wrapper.find('[data-testid="message-stream-stub"]')
    expect(stream.exists()).toBe(true)
    expect(stream.text()).toBe('subagent:s-panel:rec-0')
    expect(stream.attributes('data-main-sid')).toBe(SID)
    // 快照编排接线（useSubagentTabData.loadSubagentData 复用，零新拉取链）
    expect(loadSubagentDataMock).toHaveBeenCalledWith('subagent:s-panel:rec-0')
  })

  it('cancelled call：meta 条渲染中性档状态词（不再折进 failed）', async () => {
    const call = makeCall({ id: 4, status: 'cancelled' })
    const wrapper = await mountAgentTab(call)
    const statusSpan = wrapper.find('[data-testid="agent-meta"] span[data-status="cancelled"]')
    expect(statusSpan.exists()).toBe(true)
    expect(statusSpan.text()).toContain('panel.workflowViz.statusCancelled')
  })

  it('memberRecordId 未达 → 等待态零拉取；recordId 就绪 → watch(virtualId) 加载自愈（§3.1-2 刷新链现行形态）', async () => {
    const pendingCall = makeCall({ id: 0, memberRecordId: undefined })
    const wrapper = await mountAgentTab(pendingCall)
    // memberRecordId 未达（run 推送窗口）：等待态，零对话可看，快照编排不发起
    expect(wrapper.find('[data-testid="wf-viz-agent-waiting"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="message-stream-stub"]').exists()).toBe(false)
    expect(loadSubagentDataMock).not.toHaveBeenCalled()
    loadSubagentDataMock.mockClear()
    // run 投影更新（recordId 就绪）→ watch(virtualId) 触发加载自愈
    wrapper.setProps({ call: makeCall({ id: 0 }) })
    await flushPromises()
    expect(wrapper.find('[data-testid="wf-viz-agent-waiting"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="message-stream-stub"]').exists()).toBe(true)
    expect(loadSubagentDataMock).toHaveBeenCalledWith('subagent:s-panel:rec-0')
  })

  it('快照拉取失败：错误态 + 重试按钮；点重试重调快照编排（§3.1-2 同一错误态语言）', async () => {
    const wrapper = await mountAgentTab(makeCall({ id: 0 }))
    loadErrorRef.value = 'rpc down'
    await flushPromises()
    const err = wrapper.find('[data-testid="wf-viz-agent-error"]')
    expect(err.exists()).toBe(true)
    expect(err.text()).toContain('rpc down')
    const retryBtn = err.find('[data-testid="wf-viz-agent-retry"]')
    expect(retryBtn.exists()).toBe(true)
    loadSubagentDataMock.mockClear()
    await retryBtn.trigger('click')
    expect(loadSubagentDataMock).toHaveBeenCalledWith('subagent:s-panel:rec-0')
    loadErrorRef.value = null
    await flushPromises()
    expect(wrapper.find('[data-testid="wf-viz-agent-error"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="message-stream-stub"]').exists()).toBe(true)
  })
})

// ══════════ workflowStore 事件流缓存（D11 生命周期；纯 store 断言原样保留） ══════════

// （session 域 mock / @/api 门面回指 mock / mockGetRunEvents 声明与主体逐字同构，已去重共享）

const STORE_SID = 's-main'
const RUN_A = 'wf-run-a'
const RUN_B = 'wf-run-b'

/** 事件流 reply 样本（骨架两行形态；截断标注语义归上方 RunEventStream 节） */
function storeEventsReply(runId: string): { runId: string; events: Array<{ type: string; ts: number }> } {
  return {
    runId,
    events: [
      { type: 'run-created', ts: 1000 },
      { type: 'run-settled', ts: 2000 },
    ],
  }
}

describe('workflowStore 事件流缓存：拉取与缓存复用', () => {
  // 节内默认值（覆盖主体的七行 events 形态为本节两行形态）
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockGetRunEvents.mockResolvedValue(storeEventsReply(RUN_A))
  })

  it('成功拉取写入 runId 分区（ready + events），缓存条目携带归属 session', async () => {
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    const entry = store.runEventsOf(RUN_A)
    expect(entry?.status).toBe('ready')
    expect(entry?.sessionId).toBe(STORE_SID)
    expect(entry?.events).toHaveLength(2)
    expect(mockGetRunEvents).toHaveBeenCalledWith(STORE_SID, RUN_A)
  })

  it('ready 缓存复用：非 force 重复调用不重发 RPC（D11② 重开秒显）', async () => {
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    expect(mockGetRunEvents).toHaveBeenCalledTimes(1)
  })

  it('force 覆盖 ready 缓存重新拉取（workflowUpdate 信号 / 重试按钮语义）', async () => {
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, RUN_A, { force: true })
    expect(mockGetRunEvents).toHaveBeenCalledTimes(2)
  })

  it('loading 在途合并：在途期间的重复调用不另起 RPC', async () => {
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    let resolveRpc!: (v: unknown) => void
    mockGetRunEvents.mockReturnValueOnce(new Promise((resolve) => (resolveRpc = resolve)))
    const first = store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    const second = store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    expect(mockGetRunEvents).toHaveBeenCalledTimes(1)
    resolveRpc(storeEventsReply(RUN_A))
    await Promise.all([first, second])
    expect(store.runEventsOf(RUN_A)?.status).toBe('ready')
  })

  it('force 调用在途窗口内到达：并入在途拉取不另起 RPC（去重由 runEventsInflight 承载，缓存条目三态不兼任）', async () => {
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    let resolveRpc!: (v: unknown) => void
    mockGetRunEvents.mockReturnValueOnce(new Promise((resolve) => (resolveRpc = resolve)))
    const first = store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    // 信号触发的 force 重新拉取在首次拉取在途窗口到达——同 runId 仅首次发起，复用者共享 promise
    const forced = store.loadWorkflowRunEvents(STORE_SID, RUN_A, { force: true })
    expect(mockGetRunEvents).toHaveBeenCalledTimes(1)
    resolveRpc(storeEventsReply(RUN_A))
    await Promise.all([first, forced])
    expect(store.runEventsOf(RUN_A)?.status).toBe('ready')
  })

  it('空 sid / runId 检查：不发起 RPC 不写分区', async () => {
    const store = useWorkflowStore()
    await store.loadWorkflowRunEvents('', RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, '')
    expect(mockGetRunEvents).not.toHaveBeenCalled()
    expect(store.runEventsOf(RUN_A)).toBeUndefined()
  })
})

describe('workflowStore 事件流缓存：错误二分数据形态', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockGetRunEvents.mockResolvedValue(storeEventsReply(RUN_A))
  })

  it('record_not_found 结构化回执 → status error + errorCode（静态指引数据源）', async () => {
    mockGetRunEvents.mockResolvedValue({ runId: RUN_A, code: 'record_not_found', message: '无记录' })
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    expect(store.runEventsOf(RUN_A)).toMatchObject({ status: 'error', errorCode: 'record_not_found' })
  })

  it('RPC 通道错误（reject）→ status error + errorMessage（重试按钮数据源）', async () => {
    mockGetRunEvents.mockRejectedValue(new Error('transport down'))
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    expect(store.runEventsOf(RUN_A)).toMatchObject({ status: 'error', errorMessage: 'transport down' })
    expect(store.runEventsOf(RUN_A)?.errorCode).toBeUndefined()
  })

  it('oversize 降级（成功臂 + oversize 标志）→ status ready + events 恒空 + oversize=true（「不可用 ≠ 无数据」分形透传）', async () => {
    mockGetRunEvents.mockResolvedValue({ runId: RUN_A, events: [], oversize: true })
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    expect(store.runEventsOf(RUN_A)).toMatchObject({ status: 'ready', events: [], oversize: true })
  })

  it('error 态非 force 不自动重新拉取（重试 = 用户显式 force）', async () => {
    mockGetRunEvents.mockResolvedValue({ runId: RUN_A, code: 'record_not_found', message: '无记录' })
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    expect(mockGetRunEvents).toHaveBeenCalledTimes(1)
  })
})

describe('workflowStore 事件流缓存：D11① 在途丢弃检查', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockGetRunEvents.mockResolvedValue(storeEventsReply(RUN_A))
  })

  it('settle 时活跃锚已切走（切换 run）→ 结果丢弃、loading 占位撤除（防幻影 loading）', async () => {
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    let resolveRpc!: (v: unknown) => void
    mockGetRunEvents.mockReturnValueOnce(new Promise((resolve) => (resolveRpc = resolve)))
    const pending = store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    // overlay 切换到 run B
    store.setActiveWorkflowRun(STORE_SID, RUN_B)
    resolveRpc(storeEventsReply(RUN_A))
    await pending
    // 丢弃 = loading 占位一并撤除——残留 loading 会被后续调用的在途合并误判为在途而
    // no-op（重开该 run 永远加载中的幻影 loading）
    expect(store.runEventsOf(RUN_A)).toBeUndefined()
    // 丢弃后重开（活跃锚切回）可正常重新拉取写入
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    expect(store.runEventsOf(RUN_A)?.status).toBe('ready')
    expect(mockGetRunEvents).toHaveBeenCalledTimes(2)
  })

  it('settle 时活跃锚已清（overlay 关闭）→ 结果丢弃不写缓存', async () => {
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    let rejectRpc!: (e: Error) => void
    mockGetRunEvents.mockReturnValueOnce(new Promise((_, reject) => (rejectRpc = reject)))
    const pending = store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    store.releaseActiveWorkflowRun(STORE_SID, RUN_A)
    rejectRpc(new Error('late failure'))
    await pending
    expect(store.runEventsOf(RUN_A)).toBeUndefined() // 丢弃 = 条目不出现（loading 占位撤除）
  })
})

describe('workflowStore 事件流缓存：D11② LRU 与关闭不清', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockGetRunEvents.mockResolvedValue(storeEventsReply(RUN_A))
  })

  it('overlay 关闭（活跃锚清）后缓存保留——重开秒显', async () => {
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    store.releaseActiveWorkflowRun(STORE_SID, RUN_A)
    expect(store.runEventsOf(RUN_A)?.status).toBe('ready')
  })

  it('releaseActiveWorkflowRun 条件释放：锚已切走时不误清新 run 的锚', async () => {
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    store.setActiveWorkflowRun(STORE_SID, RUN_B) // 切换（新面板登记）
    store.releaseActiveWorkflowRun(STORE_SID, RUN_A) // 旧面板晚到的卸载清理
    // 锚未被误清：后续 loadWorkflowRunEvents 丢弃检查仍以 RUN_B 为活跃
    let resolveRpc!: (v: unknown) => void
    mockGetRunEvents.mockReturnValueOnce(new Promise((resolve) => (resolveRpc = resolve)))
    const pending = store.loadWorkflowRunEvents(STORE_SID, RUN_B)
    resolveRpc(storeEventsReply(RUN_B))
    await pending
    expect(store.runEventsOf(RUN_B)?.status).toBe('ready') // 锚在 → 结果未被丢弃
  })

  it('LRU 上界 5：写入第 6 个 run 驱逐最旧非活跃者', async () => {
    const store = useWorkflowStore()
    // 模拟真实打开路径：逐个切换活跃 run 后拉取（非活跃 run 的拉取结果被 D11① 丢弃，
    // 不入缓存——LRU 填充只发生在「曾打开」的 run 上）
    const runIds = ['wf-1', 'wf-2', 'wf-3', 'wf-4', 'wf-5', 'wf-6']
    for (const runId of runIds) {
      mockGetRunEvents.mockResolvedValue(storeEventsReply(runId))
      store.setActiveWorkflowRun(STORE_SID, runId)
      await store.loadWorkflowRunEvents(STORE_SID, runId)
    }
    // 6 个 run 全 ready → 超界，最旧（wf-1）被驱逐
    expect(store.runEventsOf('wf-1')).toBeUndefined()
    expect(store.runEventsOf('wf-2')?.status).toBe('ready')
    expect(store.runEventsOf('wf-6')?.status).toBe('ready')
  })

  it('LRU 驱逐豁免活跃 run（正在显示的 run 不被驱逐）', async () => {
    const store = useWorkflowStore()
    // 填满 5 个（逐个切换活跃锚）
    for (const runId of ['wf-1', 'wf-2', 'wf-3', 'wf-4', 'wf-5']) {
      mockGetRunEvents.mockResolvedValue(storeEventsReply(runId))
      store.setActiveWorkflowRun(STORE_SID, runId)
      await store.loadWorkflowRunEvents(STORE_SID, runId)
    }
    // 活跃锚切回最早写入的 wf-1，再写入 wf-6 → 驱逐跳过 wf-1、淘汰次旧 wf-2
    store.setActiveWorkflowRun(STORE_SID, 'wf-1')
    mockGetRunEvents.mockResolvedValue(storeEventsReply('wf-6'))
    await store.loadWorkflowRunEvents(STORE_SID, 'wf-6')
    expect(store.runEventsOf('wf-1')?.status).toBe('ready')
    expect(store.runEventsOf('wf-2')).toBeUndefined()
  })
})

describe('workflowStore 事件流缓存：生命周期清理', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockGetRunEvents.mockResolvedValue(storeEventsReply(RUN_A))
  })

  async function seedTwoSessions(store: ReturnType<typeof useWorkflowStore>): Promise<void> {
    mockGetRunEvents.mockResolvedValue(storeEventsReply(RUN_A))
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    mockGetRunEvents.mockResolvedValue(storeEventsReply(RUN_B))
    store.setActiveWorkflowRun('s-other', RUN_B)
    await store.loadWorkflowRunEvents('s-other', RUN_B)
  }

  it('D11⑤ clearSession：清该 session 名下 run 缓存与活跃锚，其他 session 分区保留', async () => {
    const store = useWorkflowStore()
    await seedTwoSessions(store)
    store.setActiveWorkflowRun(STORE_SID, RUN_A) // 活跃锚回到 s-main 名下
    store.clearSession(STORE_SID)
    expect(store.runEventsOf(RUN_A)).toBeUndefined()
    expect(store.runEventsOf(RUN_B)?.status).toBe('ready') // 其他 session 保留
    expect(store.runEventsOf(RUN_B)?.sessionId).toBe('s-other')
  })

  it('clearSession 清活跃锚（归属该 session 时）', async () => {
    const store = useWorkflowStore()
    await seedTwoSessions(store)
    // 活跃锚指 RUN_B（s-other），清 s-main 不动锚；清 s-other 才动
    store.setActiveWorkflowRun('s-other', RUN_B)
    store.clearSession(STORE_SID)
    expect(store.runEventsOf(RUN_B)).toBeDefined()
    store.clearSession('s-other')
    expect(store.runEventsOf(RUN_B)).toBeUndefined()
  })

  it('clearSession 在途窗口释放去重簿记：后续同 runId 调用重新发起 RPC（不并入注定丢弃的在途拉取）', async () => {
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    let resolveRpc!: (v: unknown) => void
    mockGetRunEvents.mockReturnValueOnce(new Promise((resolve) => (resolveRpc = resolve)))
    const stale = store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    expect(mockGetRunEvents).toHaveBeenCalledTimes(1)

    // session 删除时首次拉取仍在途：分区 + 活跃锚 + 在途簿记一并释放
    store.clearSession(STORE_SID)
    // 重开该 run（分区重建后的重挂载形态）：新调用发起独立 RPC——若在途簿记未释放，
    // 会静默并入已删除分区的陈旧在途（结果无 loading 占位可显示的空窗）
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    const fresh = store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    expect(mockGetRunEvents).toHaveBeenCalledTimes(2)
    await fresh
    expect(store.runEventsOf(RUN_A)?.status).toBe('ready')

    // 陈旧在途 settle：活跃锚已重指本 run（非丢弃路径），写回同源数据无害
    resolveRpc(storeEventsReply(RUN_A))
    await stale
    expect(store.runEventsOf(RUN_A)?.status).toBe('ready')
  })

  it('clearWorkflows：事件流缓存 + LRU 序 + 活跃锚全清', async () => {
    const store = useWorkflowStore()
    await seedTwoSessions(store)
    store.clearWorkflows()
    expect(store.runEventsOf(RUN_A)).toBeUndefined()
    expect(store.runEventsOf(RUN_B)).toBeUndefined()
    // 清空后重新拉取可正常写入（无残留 LRU 序干扰）
    mockGetRunEvents.mockResolvedValue(storeEventsReply(RUN_A))
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    expect(store.runEventsOf(RUN_A)?.status).toBe('ready')
  })
})

describe('workflowStore：triggerWorkflowReload 活跃 run 事件流联动（§3.1-4 信号接线）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mockGetRunEvents.mockResolvedValue(storeEventsReply(RUN_A))
  })

  it('活跃 run 命中信号 session → force 重新拉取事件流', async () => {
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    expect(mockGetRunEvents).toHaveBeenCalledTimes(1)
    mockGetWorkflowsResolved()
    store.triggerWorkflowReload(STORE_SID)
    await vi.waitFor(() => expect(mockGetRunEvents).toHaveBeenCalledTimes(2), { interval: 1 })
    expect(mockGetRunEvents).toHaveBeenLastCalledWith(STORE_SID, RUN_A)
  })

  it('信号 session 与活跃 run 不归属 → 不触发事件流拉取', async () => {
    const store = useWorkflowStore()
    store.setActiveWorkflowRun(STORE_SID, RUN_A)
    await store.loadWorkflowRunEvents(STORE_SID, RUN_A)
    mockGetWorkflowsResolved()
    store.triggerWorkflowReload('s-other')
    // 等待微任务排空确认无新增调用
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mockGetRunEvents).toHaveBeenCalledTimes(1)
  })

  /** getWorkflows mock（triggerWorkflowReload 内 loadWorkflows 的伴随调用）默认 resolve 空列表 */
  function mockGetWorkflowsResolved(): void {
    vi.mocked(sessionApi.getWorkflows).mockResolvedValue({ workflows: [] })
  }
})
