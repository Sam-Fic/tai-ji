/**
 * workflow-next pane 组件族测试（B5 G5-4 组件 + B6 G6-2b 接 workspace 壳后的 pane 形态）。
 *
 * 覆盖（渲染 + 交互，'@/api' 门面 mock；文案断言走 zh-CN locale）：
 * - 列表 pane（WorkflowNextRunList）：四态（loading / error+重试 / empty / 行）与行点击
 *   → core overlay workspace openRunTab（run 锚单一事实源 = workspace L2 run tab）
 * - 详情 pane（WorkflowNextRunDetail）：视图字段渲染 + 返回 → switchL2 回固定列表 tab +
 *   操作条 ops → 按钮集 DOM 断言（interrupted → resume/discard/setModel；running →
 *   stop/discard；terminal → 无操作钮；ownerAlive unknown → 显式标注且无操作钮）
 * - 操作交互：resume 派发走 workflowAction 冻结动词 + 成功后重取；失败 inline 留痕；
 *   setModel 选择器（listProviders 惰性拉 + 选中派发 ModelSelection）
 * - per-session 隔离：列表/详情分区互不串（同 pinia 单例）
 *
 * 壳相关断言（open=false 零 DOM / 标题 / 关闭钮 / L2 run tab 标题与关闭）归
 * workflow-viz overlay bundle 测试（workspace 壳承载 panes，本文件只挂 pane 本体）。
 *
 * 运行：cd packages/renderer && npx vitest run src/components/panel/workflow-next/__tests__/workflow-next-panes.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import {
  __clearSessionCleanupRegistryForTest,
  triggerSessionCleanups,
} from '@taiji/core/foundation/use-session-scoped-state'
import {
  activeRunIdOf,
  getWorkspaceState,
  openRunTab,
  resetWorkspace,
  WORKFLOW_LIST_TAB_KEY,
} from '@taiji/core/domain/overlay'
import type { WorkflowRunView } from '@taiji/shared/workflow-next'
import { Select } from '@/components/ui/select'
import WorkflowNextRunList from '../WorkflowNextRunList.vue'
import WorkflowNextRunDetail from '../WorkflowNextRunDetail.vue'
import { makeRunView, OPS_OWNER_UNKNOWN } from './workflow-next-fixtures'
import { useWorkflowNextStore } from '@/stores/workflow-next'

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

const SID = 'sess-1'
let pinia: Pinia

function makeReply(runs: WorkflowRunView[]): { runs: WorkflowRunView[] } {
  return { runs }
}

function testEl(wrapper: VueWrapper, testid: string): ReturnType<VueWrapper['find']> {
  return wrapper.find(`[data-testid="${testid}"]`)
}

/** 拉取分区数据（直接走 store.refresh，不经壳的挂载刷新点）。 */
async function seed(sid: string, runs: WorkflowRunView[]): Promise<void> {
  api.session.workflowNextList.mockResolvedValueOnce(makeReply(runs))
  await useWorkflowNextStore().refresh(sid)
}

async function mountList(): Promise<VueWrapper> {
  const wrapper = mount(WorkflowNextRunList, {
    props: { sessionId: SID },
    global: { plugins: [pinia] },
  })
  await flushPromises()
  return wrapper
}

async function mountDetail(runId: string): Promise<VueWrapper> {
  const wrapper = mount(WorkflowNextRunDetail, {
    props: { sessionId: SID, runId },
    global: { plugins: [pinia] },
  })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  pinia = createPinia()
  setActivePinia(pinia)
  resetWorkspace('')
  vi.clearAllMocks()
  api.session.workflowNextList.mockResolvedValue(makeReply([]))
  api.session.workflowAction.mockResolvedValue(undefined)
  api.config.listProviders.mockResolvedValue({
    providers: [
      {
        id: 'acme',
        name: 'Acme',
        apiKeySet: true,
        status: 'ok',
        models: [
          { id: 'm1', name: 'M1', providerId: 'acme', providerName: 'Acme' },
          { id: 'm2', providerId: 'acme', providerName: 'Acme' },
        ],
      },
    ],
  })
})

afterEach(() => {
  __clearSessionCleanupRegistryForTest()
})

describe('workflow-next 列表 pane：四态 + 行点击走 workspace 锚', () => {
  it('首拉在途 → loading 占位；拉取完成后渲染行字段（名称 / 状态 pill / 步骤数 / runId）', async () => {
    const view = makeRunView({ runId: 'run-i1', status: 'interrupted', workflowName: 'review-fix-loop' })
    let resolveList!: (reply: { runs: WorkflowRunView[] }) => void
    api.session.workflowNextList.mockImplementationOnce(
      () => new Promise((resolve) => (resolveList = resolve)),
    )
    const inFlight = useWorkflowNextStore().refresh(SID)
    const wrapper = await mountList()
    expect(testEl(wrapper, 'wf-next-list-loading').exists()).toBe(true)

    resolveList(makeReply([view]))
    await inFlight
    await flushPromises()
    const row = testEl(wrapper, 'wf-next-row-run-i1')
    expect(row.exists()).toBe(true)
    expect(row.text()).toContain('review-fix-loop')
    expect(testEl(wrapper, 'wf-next-row-status').text()).toBe('已中断')
    expect(row.text()).toContain('1 步')
    expect(row.text()).toContain('run-i1')
  })

  it('展示顺序：进行中（running）在前，组内按 createdAt 降序（新在前），非 running 同序在后', async () => {
    await seed(SID, [
      makeRunView({ runId: 'r-term', status: 'completed', createdAt: 4000 }),
      makeRunView({ runId: 'r-int', status: 'interrupted', createdAt: 3000 }),
      makeRunView({ runId: 'r-run-old', status: 'running', createdAt: 1000 }),
      makeRunView({ runId: 'r-run-new', status: 'running', createdAt: 2000 }),
      makeRunView({ runId: 'r-term2', status: 'failed', createdAt: 5000 }),
    ])
    const wrapper = await mountList()
    const rowsBox = testEl(wrapper, 'wf-next-list-rows')
    const order = rowsBox.findAll('[data-testid]')
      .filter((node) => node.attributes('data-status') !== undefined)
      .map((node) => node.attributes('data-testid'))
    expect(order).toEqual([
      'wf-next-row-r-run-new',
      'wf-next-row-r-run-old',
      'wf-next-row-r-term2',
      'wf-next-row-r-term',
      'wf-next-row-r-int',
    ])
  })

  it('空态：已加载且分区空 → listEmpty（empty ≠ 未加载）', async () => {
    await seed(SID, [])
    const wrapper = await mountList()
    expect(testEl(wrapper, 'wf-next-list-empty').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-list-empty').text()).toContain('暂无工作流运行')
    expect(testEl(wrapper, 'wf-next-list-loading').exists()).toBe(false)
  })

  it('错误态 + 显式重试：拉取失败显示 loadError，点重试重新拉取', async () => {
    api.session.workflowNextList.mockRejectedValueOnce(new Error('rpc down'))
    await useWorkflowNextStore().refresh(SID)
    const wrapper = await mountList()
    expect(testEl(wrapper, 'wf-next-list-error').text()).toContain('工作流列表加载失败')
    expect(testEl(wrapper, 'wf-next-list-error').text()).toContain('rpc down')

    api.session.workflowNextList.mockResolvedValue(makeReply([]))
    await testEl(wrapper, 'wf-next-list-retry').trigger('click')
    await flushPromises()
    expect(api.session.workflowNextList).toHaveBeenCalledTimes(2)
    expect(testEl(wrapper, 'wf-next-list-empty').exists()).toBe(true)
  })

  it('行点击 → core workspace openRunTab（L2 run tab 激活，activeRunIdOf 返回该 run）', async () => {
    await seed(SID, [makeRunView({ runId: 'run-i1' })])
    const wrapper = await mountList()

    await testEl(wrapper, 'wf-next-row-run-i1').trigger('click')
    expect(activeRunIdOf(getWorkspaceState())).toBe('run-i1')
    expect(getWorkspaceState().l2.workflow.tabs.some((t) => 'runId' in t && t.runId === 'run-i1')).toBe(true)
  })

  it('会话删除 cleanup 后分区清空（不残留已删会话数据）', async () => {
    await seed(SID, [makeRunView({ runId: 'run-i1' })])
    const wrapper = await mountList()
    expect(testEl(wrapper, 'wf-next-row-run-i1').exists()).toBe(true)

    triggerSessionCleanups(SID)
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-row-run-i1').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-list-empty').exists()).toBe(false)
  })
})

describe('workflow-next 详情 pane：视图事实 + 返回 + ops 按钮集', () => {
  it('详情渲染视图事实（名称 / 状态 / 中断原因 / model override / ownerAlive / 步骤行）', async () => {
    const view = makeRunView({
      runId: 'run-i1',
      status: 'interrupted',
      modelOverride: { provider: 'acme', modelId: 'm9', thinkingLevel: 'high' },
    })
    await seed(SID, [view])
    const wrapper = await mountDetail('run-i1')

    expect(testEl(wrapper, 'wf-next-detail').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-detail-name').text()).toBe('review-fix-loop')
    expect(testEl(wrapper, 'wf-next-detail-status').text()).toBe('已中断')
    expect(testEl(wrapper, 'wf-next-interrupted-reason').text()).toContain('用户停止')
    expect(testEl(wrapper, 'wf-next-model-override').text()).toContain('acme/m9 (high)')
    expect(testEl(wrapper, 'wf-next-owner-alive').text()).toContain('已退出')
    expect(testEl(wrapper, 'wf-next-step-0').text()).toContain('reviewer')
  })

  it('步骤状态文本与失败步骤错误信息（StepOutcomeEnvelope error）展示', async () => {
    const view = makeRunView({
      runId: 'run-steps',
      status: 'failed',
      steps: [
        {
          stepIndex: 0, kind: 'agent', attempt: 1, name: 'reviewer', inputHash: 'h0',
          status: 'done', startedAt: 1, settledAt: 2,
          model: { provider: 'acme', modelId: 'm1' },
        },
        {
          stepIndex: 1, kind: 'agent', attempt: 1, name: 'coder', inputHash: 'h1',
          status: 'failed', startedAt: 3, settledAt: 4,
          model: { provider: 'acme', modelId: 'm1' },
          result: { ok: false, error: { code: 'step_failed', message: '子代理异常退出' } },
        },
      ],
    })
    await seed(SID, [view])
    const wrapper = await mountDetail('run-steps')

    expect(testEl(wrapper, 'wf-next-step-status-0').text()).toBe('已完成')
    expect(testEl(wrapper, 'wf-next-step-status-1').text()).toBe('已失败')
    expect(testEl(wrapper, 'wf-next-step-error-1').text()).toContain('step_failed')
    expect(testEl(wrapper, 'wf-next-step-error-1').text()).toContain('子代理异常退出')
    expect(testEl(wrapper, 'wf-next-step-0').text()).not.toContain('子代理异常退出')
  })

  it('view.result：字符串直显且不解析 HTML；envelope 解包 value / error；resultSpill 展示完整路径', async () => {
    await seed(SID, [
      makeRunView({
        runId: 'run-res-str',
        artifactsDir: '/tmp/wf-test/run-res-str/artifacts',
        result: '纯文本结果 <b>不应成标签</b>',
        resultSpill: { ref: 'big.txt', sha256: 'abc' },
      }),
      makeRunView({
        runId: 'run-res-env',
        result: { ok: true, value: { verdict: 'pass' }, rawText: '{"verdict":"pass"}' },
      }),
      makeRunView({
        runId: 'run-res-err',
        result: { ok: false, error: { code: 'failed', message: '执行失败原因' } },
      }),
    ])

    const strWrapper = await mountDetail('run-res-str')
    const strResult = testEl(strWrapper, 'wf-next-detail-result')
    expect(strResult.text()).toContain('纯文本结果 <b>不应成标签</b>')
    expect(strResult.find('b').exists()).toBe(false)
    expect(testEl(strWrapper, 'wf-next-detail-spill').text()).toContain('结果已无损外置')
    expect(testEl(strWrapper, 'wf-next-detail-spill').text()).toContain('/tmp/wf-test/run-res-str/artifacts/big.txt')

    const envWrapper = await mountDetail('run-res-env')
    expect(testEl(envWrapper, 'wf-next-detail-result').text()).toContain('"verdict": "pass"')

    const errWrapper = await mountDetail('run-res-err')
    expect(testEl(errWrapper, 'wf-next-detail-result').text()).toContain('执行失败原因')
  })

  it('view 未拉到 → 加载态（不猜测状态）', async () => {
    const wrapper = await mountDetail('run-missing')
    expect(testEl(wrapper, 'wf-next-detail-loading').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-detail-name').exists()).toBe(false)
  })

  it('返回钮 → switchL2 回 workflow 固定列表 tab（run tab 保留，activeRunIdOf 归 null）', async () => {
    await seed(SID, [makeRunView({ runId: 'run-i1' })])
    // 先把 run tab 打开并激活
    openRunTab('run-i1')
    expect(activeRunIdOf(getWorkspaceState())).toBe('run-i1')

    const wrapper = await mountDetail('run-i1')
    await testEl(wrapper, 'wf-next-detail-back').trigger('click')

    expect(getWorkspaceState().l2.workflow.activeKey).toBe(WORKFLOW_LIST_TAB_KEY)
    expect(activeRunIdOf(getWorkspaceState())).toBeNull()
    // run tab 未被关闭（可再点回）
    expect(getWorkspaceState().l2.workflow.tabs.some((t) => 'runId' in t && t.runId === 'run-i1')).toBe(true)
  })

  it('interrupted run → resume / discard / setModel 三钮，无 stop 钮', async () => {
    await seed(SID, [makeRunView({ runId: 'run-i1', status: 'interrupted' })])
    const wrapper = await mountDetail('run-i1')

    expect(testEl(wrapper, 'wf-next-op-resume').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-discard').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-setModel').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-stop').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-resume').text()).toBe('续跑')
    expect(testEl(wrapper, 'wf-next-op-discard').text()).toBe('废弃')
  })

  it('running run → stop / discard（按 allowed），无 resume / setModel 钮', async () => {
    await seed(SID, [makeRunView({ runId: 'run-r1', status: 'running' })])
    const wrapper = await mountDetail('run-r1')

    expect(testEl(wrapper, 'wf-next-op-stop').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-discard').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-setModel').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-resume').exists()).toBe(false)
  })

  it('terminal run → 无操作钮（全 disallowed）', async () => {
    await seed(SID, [makeRunView({ runId: 'run-t1', status: 'completed' })])
    const wrapper = await mountDetail('run-t1')

    expect(testEl(wrapper, 'wf-next-op-stop').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-discard').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-resume').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-setModel').exists()).toBe(false)
  })

  it('ownerAlive unknown run（全 disallowed）→ 无操作钮 + unknown 显式标注', async () => {
    await seed(SID, [
      makeRunView({ runId: 'run-u1', status: 'running', ownerAlive: 'unknown', ops: OPS_OWNER_UNKNOWN }),
    ])
    const wrapper = await mountDetail('run-u1')

    expect(testEl(wrapper, 'wf-next-owner-alive').text()).toContain('未知')
    expect(testEl(wrapper, 'wf-next-owner-unknown').text()).toContain('owner 活性未知')
    expect(testEl(wrapper, 'wf-next-op-stop').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-discard').exists()).toBe(false)
  })
})

describe('workflow-next 详情 pane：操作交互', () => {
  beforeEach(async () => {
    const view = makeRunView({ runId: 'run-i1', status: 'interrupted' })
    api.session.workflowNextList.mockResolvedValue(makeReply([view]))
    await seed(SID, [view])
  })

  it('点 resume → workflowAction 冻结动词透传 + 成功后重取', async () => {
    const wrapper = await mountDetail('run-i1')
    api.session.workflowNextList.mockClear()
    await testEl(wrapper, 'wf-next-op-resume').trigger('click')
    await flushPromises()
    expect(api.session.workflowAction).toHaveBeenCalledWith(SID, 'resume', 'run-i1', undefined)
    // 成功路径重取
    expect(api.session.workflowNextList).toHaveBeenCalledTimes(1)
    expect(testEl(wrapper, 'wf-next-op-error').exists()).toBe(false)
  })

  it('派发失败 → inline 错误留痕（不出 toast 不翻状态）', async () => {
    const wrapper = await mountDetail('run-i1')
    api.session.workflowAction.mockRejectedValueOnce(new Error('lock_held'))
    await testEl(wrapper, 'wf-next-op-discard').trigger('click')
    await flushPromises()

    const errorEl = testEl(wrapper, 'wf-next-op-error')
    expect(errorEl.exists()).toBe(true)
    expect(errorEl.text()).toContain('操作失败')
    expect(errorEl.text()).toContain('lock_held')
  })

  it('setModel：点开惰性拉 listProviders；选中项派发 ModelSelection', async () => {
    const wrapper = await mountDetail('run-i1')
    await testEl(wrapper, 'wf-next-op-setModel').trigger('click')
    await flushPromises()
    expect(api.config.listProviders).toHaveBeenCalledTimes(1)
    // SelectRoot 是 renderless 根（不产 DOM）：可见面 = SelectTrigger；选项 DOM 在 portal 内，
    // 渲染细节归 @taiji/ui select 原语测试，本组件锚定「选中值 → 派发」的接线
    expect(testEl(wrapper, 'wf-next-setmodel-trigger').exists()).toBe(true)

    const select = wrapper.findComponent(Select)
    expect(select.exists()).toBe(true)
    select.vm.$emit('update:modelValue', '1')
    await flushPromises()
    expect(api.session.workflowAction).toHaveBeenCalledWith(SID, 'setModel', 'run-i1', {
      provider: 'acme',
      modelId: 'm2',
    })
    // 派发成功后选择器收起
    expect(testEl(wrapper, 'wf-next-setmodel-trigger').exists()).toBe(false)
  })

  it('setModel 选择器：enabled=false 模型不进选项；重开下拉再选同一 index 可再次派发', async () => {
    api.config.listProviders.mockResolvedValueOnce({
      providers: [
        {
          id: 'acme',
          name: 'Acme',
          apiKeySet: true,
          status: 'ok',
          models: [
            { id: 'm1', name: 'M1', providerId: 'acme', providerName: 'Acme' },
            { id: 'm-disabled', name: 'MOff', enabled: false, providerId: 'acme', providerName: 'Acme' },
            { id: 'm2', name: 'M2', providerId: 'acme', providerName: 'Acme' },
          ],
        },
      ],
    })
    const wrapper = await mountDetail('run-i1')

    await testEl(wrapper, 'wf-next-op-setModel').trigger('click')
    await flushPromises()
    wrapper.findComponent(Select).vm.$emit('update:modelValue', '1')
    await flushPromises()

    // m-disabled 被过滤后下标 1 映射到 m2（而非禁用的 m-disabled）
    expect(api.session.workflowAction).toHaveBeenCalledTimes(1)
    expect(api.session.workflowAction).toHaveBeenCalledWith(SID, 'setModel', 'run-i1', {
      provider: 'acme',
      modelId: 'm2',
    })
    expect(testEl(wrapper, 'wf-next-setmodel-trigger').exists()).toBe(false)

    // 重开下拉再选同一 index '1'：selectedModelIndex 已复位为空，watch 再次触发派发
    await testEl(wrapper, 'wf-next-op-setModel').trigger('click')
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-setmodel-trigger').exists()).toBe(true)
    wrapper.findComponent(Select).vm.$emit('update:modelValue', '1')
    await flushPromises()

    expect(api.session.workflowAction).toHaveBeenCalledTimes(2)
    expect(api.session.workflowAction).toHaveBeenLastCalledWith(SID, 'setModel', 'run-i1', {
      provider: 'acme',
      modelId: 'm2',
    })
    expect(api.config.listProviders).toHaveBeenCalledTimes(1)
  })
})

describe('workflow-next panes：per-session 分区隔离（同 pinia 单例）', () => {
  it('双 session 分区互不串：sess-2 的列表不显示 sess-1 的 run；详情按 (sid, runId) 定位', async () => {
    const sharedPinia = createPinia()
    setActivePinia(sharedPinia)
    const view = makeRunView({ runId: 'run-i1', status: 'interrupted' })
    api.session.workflowNextList.mockImplementation((sid: string) =>
      Promise.resolve(makeReply(sid === SID ? [view] : [])),
    )
    await Promise.all([
      useWorkflowNextStore().refresh(SID),
      useWorkflowNextStore().refresh('sess-2'),
    ])

    const listA = await mount(WorkflowNextRunList, {
      props: { sessionId: SID },
      global: { plugins: [sharedPinia] },
    })
    const listB = await mount(WorkflowNextRunList, {
      props: { sessionId: 'sess-2' },
      global: { plugins: [sharedPinia] },
    })
    await flushPromises()
    expect(testEl(listA, 'wf-next-row-run-i1').exists()).toBe(true)
    expect(testEl(listB, 'wf-next-list-empty').exists()).toBe(true)

    // sess-2 的详情 pane 读不到 sess-1 的 run 视图（分区键隔离）
    const detailB = await mount(WorkflowNextRunDetail, {
      props: { sessionId: 'sess-2', runId: 'run-i1' },
      global: { plugins: [sharedPinia] },
    })
    await flushPromises()
    expect(testEl(detailB, 'wf-next-detail-loading').exists()).toBe(true)
  })
})
