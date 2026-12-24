/**
 * workflow-next pane 组件族测试（B5 G5-4 组件 + B6 G6-2b 接 workspace 壳后的 pane 形态）。
 *
 * 覆盖（渲染 + 交互，'@/api' 门面 mock；文案断言走 zh-CN locale）：
 * - 列表 pane（WorkflowNextRunList）：四态（loading / error+重试 / empty / 行）与行点击
 *   → core overlay workspace openRunTab（run 锚单一事实源 = workspace L2 run tab）
 * - 详情 pane（WorkflowNextRunDetail）：视图字段渲染 + 返回 → switchL2 回固定列表 tab +
 *   操作条 ops → 按钮集 DOM 断言（interrupted → resume/discard/setModel；running 本进程 →
 *   stop/discard/setModel；terminal → 无操作钮；ownerAlive unknown → 显式标注且无操作钮）
 * - 操作交互：resume 派发走 workflowAction 冻结动词 + 成功后重取；失败 inline 留痕；
 *   setModel 选择器（listProviders 惰性拉 + 选中派发 ModelSelection）
 * - per-session 隔离：列表/详情分区互不串（同 pinia 单例）
 *
 * 壳相关断言（open=false 零 DOM / 标题 / 关闭钮 / L2 run tab 标题与关闭）归
 * workflow-viz overlay bundle 测试（workspace 壳承载 panes，本文件只挂 pane 本体）。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=subagent npx vitest run src/components/panel/workflow-next/__tests__/workflow-next-panes.test.ts（本文件登记在 domain-map.json subagent 域，默认档被排除）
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
import WorkflowNextActionBar from '../WorkflowNextActionBar.vue'
import { makeRunView, OPS_OWNER_UNKNOWN, OPS_RUNNING } from './workflow-next-fixtures'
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
        status: 'connected',
        enabled: true,
        models: [
          { id: 'm1', name: 'M1', enabled: true },
          { id: 'm2', name: 'M2', enabled: true },
        ],
      },
    ],
    scopedModels: undefined as string[] | undefined,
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

  it('view.result：脚本原始返回值不解包 {ok} 信封（{ok:true,value,extra} 原样保留 extra）；字符串直显不解析 HTML；resultSpill 完整路径', async () => {
    await seed(SID, [
      makeRunView({
        runId: 'run-res-str',
        result: '纯文本结果 <b>不应成标签</b>',
        resultSpill: { ref: 'big.txt', sha256: 'abc' },
      }),
      makeRunView({
        runId: 'run-res-env',
        result: { ok: true, value: { verdict: 'pass' }, extra: { detail: 'keep-extra' } },
      }),
      makeRunView({
        runId: 'run-res-err',
        result: { ok: false, error: { code: 'failed', message: '执行失败原因' }, extra: 42 },
      }),
    ])

    const strWrapper = await mountDetail('run-res-str')
    const strResult = testEl(strWrapper, 'wf-next-detail-result')
    expect(strResult.text()).toContain('纯文本结果 <b>不应成标签</b>')
    expect(strResult.find('b').exists()).toBe(false)
    expect(testEl(strWrapper, 'wf-next-detail-spill').text()).toContain('结果已无损外置')
    expect(testEl(strWrapper, 'wf-next-detail-spill').text()).toContain('/tmp/wf-test/artifacts/big.txt')

    const envWrapper = await mountDetail('run-res-env')
    const envText = testEl(envWrapper, 'wf-next-detail-result').text()
    expect(envText).toContain('"verdict": "pass"')
    expect(envText).toContain('"extra"')
    expect(envText).toContain('"detail": "keep-extra"')
    expect(envText).toContain('"ok": true')

    const errWrapper = await mountDetail('run-res-err')
    const errText = testEl(errWrapper, 'wf-next-detail-result').text()
    expect(errText).toContain('执行失败原因')
    expect(errText).toContain('"error"')
    expect(errText).toContain('"extra": 42')
  })

  it('view.error 真实展示在 wf-next-detail-error；interruptedReason 仅 interrupted 状态显示', async () => {
    await seed(SID, [
      makeRunView({ runId: 'run-err', status: 'failed', error: '真实 run 失败原文 BOOM_RUN' }),
      makeRunView({ runId: 'run-int', status: 'interrupted', interruptedReason: 'user_stop' }),
      makeRunView({ runId: 'run-run', status: 'running', interruptedReason: 'user_stop' }),
    ])

    const errWrapper = await mountDetail('run-err')
    expect(testEl(errWrapper, 'wf-next-detail-error').text()).toContain('BOOM_RUN')
    expect(testEl(errWrapper, 'wf-next-interrupted-reason').exists()).toBe(false)

    const intWrapper = await mountDetail('run-int')
    expect(testEl(intWrapper, 'wf-next-interrupted-reason').text()).toContain('用户停止')

    const runWrapper = await mountDetail('run-run')
    expect(testEl(runWrapper, 'wf-next-interrupted-reason').exists()).toBe(false)
  })

  it('失败步骤无内联 result 但有 spill → 显示外置 spill 绝对路径；已有 step.result 信封时不重复显示', async () => {
    const view = makeRunView({
      runId: 'run-step-spill',
      status: 'failed',
      artifactsDir: '/tmp/wf-test/artifacts',
      steps: [
        {
          stepIndex: 0, kind: 'agent', attempt: 1, name: 'step-zero', inputHash: 'h0',
          status: 'failed', startedAt: 1, settledAt: 2,
          model: { provider: 'acme', modelId: 'm1' },
          spill: { ref: 'step-0-out.json', sha256: 'abc' },
        },
        {
          stepIndex: 1, kind: 'agent', attempt: 1, name: 'step-one', inputHash: 'h1',
          status: 'failed', startedAt: 3, settledAt: 4,
          model: { provider: 'acme', modelId: 'm1' },
          spill: { ref: 'step-1-out.json', sha256: 'def' },
          result: { ok: false, error: { code: 'step_failed', message: '内联错误优先' } },
        },
      ],
    })
    await seed(SID, [view])
    const wrapper = await mountDetail('run-step-spill')

    const spill0 = testEl(wrapper, 'wf-next-step-spill-0')
    expect(spill0.exists()).toBe(true)
    expect(spill0.text()).toContain('结果已无损外置')
    expect(spill0.text()).toContain('/tmp/wf-test/artifacts/step-0-out.json')
    expect(testEl(wrapper, 'wf-next-step-error-0').exists()).toBe(false)

    expect(testEl(wrapper, 'wf-next-step-error-1').text()).toContain('内联错误优先')
    expect(testEl(wrapper, 'wf-next-step-spill-1').exists()).toBe(false)
  })

  it('view 缺失且 loadError 非空 → 显示错误与重试钮而非无限 loading；点重试成功加载出详情', async () => {
    api.session.workflowNextList.mockRejectedValueOnce(new Error('detail rpc down'))
    await useWorkflowNextStore().refresh(SID)
    const view = makeRunView({ runId: 'run-recover', status: 'interrupted', workflowName: 'recover-flow' })

    const wrapper = await mountDetail('run-recover')
    expect(testEl(wrapper, 'wf-next-detail-loading').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-detail-load-error').text()).toContain('detail rpc down')

    api.session.workflowNextList.mockResolvedValueOnce(makeReply([view]))
    await testEl(wrapper, 'wf-next-detail-retry').trigger('click')
    await flushPromises()

    expect(testEl(wrapper, 'wf-next-detail-load-error').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-detail-name').text()).toBe('recover-flow')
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

  it('running run：本进程 ownerIsSelf（默认 OPS_RUNNING）有 stop / discard / setModel 无 resume；跨进程 owner_alive ops 覆写无 setModel', async () => {
    await seed(SID, [makeRunView({ runId: 'run-r1', status: 'running' })])
    const wrapper = await mountDetail('run-r1')

    expect(testEl(wrapper, 'wf-next-op-stop').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-discard').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-setModel').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-resume').exists()).toBe(false)

    const foreignOps = {
      ...OPS_RUNNING,
      stop: { allowed: false, code: 'run_already_running' as const, reason: 'owner_alive' as const },
      discard: { allowed: false, code: 'run_already_running' as const, reason: 'owner_alive' as const },
      setModel: { allowed: false, code: 'run_already_running' as const, reason: 'owner_alive' as const },
    }
    await seed(SID, [makeRunView({ runId: 'run-r2', status: 'running', ops: foreignOps })])
    const foreignWrapper = await mountDetail('run-r2')
    expect(testEl(foreignWrapper, 'wf-next-op-setModel').exists()).toBe(false)
    expect(testEl(foreignWrapper, 'wf-next-op-stop').exists()).toBe(false)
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
          status: 'connected',
          enabled: true,
          models: [
            { id: 'm1', name: 'M1' },
            { id: 'm-disabled', name: 'MOff', enabled: false },
            { id: 'm2', name: 'M2' },
          ],
        },
      ],
      scopedModels: undefined,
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

describe('WorkflowNextActionBar 隔离、并发 guard 与候选过滤（第二轮修复）', () => {
  function mountBar(run: WorkflowRunView): VueWrapper {
    return mount(WorkflowNextActionBar, {
      props: { sessionId: SID, run },
      global: { plugins: [pinia] },
    })
  }

  it('setProps 切换 run 不残留 A 的 actionError 与在途 pendingOp（迟到的 A settle 也不污染 B）', async () => {
    const runA = makeRunView({ runId: 'wf-00000000-0000-4000-8000-000000000101', status: 'interrupted' })
    const runB = makeRunView({ runId: 'wf-00000000-0000-4000-8000-000000000102', status: 'interrupted' })
    api.session.workflowAction.mockRejectedValueOnce(new Error('lock_held'))
    const wrapper = mountBar(runA)

    await testEl(wrapper, 'wf-next-op-discard').trigger('click')
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-op-error').text()).toContain('lock_held')

    await wrapper.setProps({ run: runB })
    expect(testEl(wrapper, 'wf-next-op-error').exists()).toBe(false)

    // 在途 pendingOp 也随切 run 清空，切到 B 后按钮立即可点
    let resolveA!: () => void
    api.session.workflowAction.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveA = resolve }),
    )
    await testEl(wrapper, 'wf-next-op-discard').trigger('click')
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-op-resume').attributes('disabled')).toBeDefined()

    await wrapper.setProps({ run: runA })
    expect(testEl(wrapper, 'wf-next-op-resume').attributes('disabled')).toBeUndefined()

    resolveA()
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-op-error').exists()).toBe(false)
    wrapper.unmount()
  })

  it('setModel 在途时 Select 禁用且再次选模型不发起第二次 setModel', async () => {
    const run = makeRunView({ runId: 'run-i1', status: 'interrupted' })
    const wrapper = mountBar(run)

    await testEl(wrapper, 'wf-next-op-setModel').trigger('click')
    await flushPromises()

    let resolveAction!: () => void
    api.session.workflowAction.mockImplementationOnce(
      () => new Promise<void>((resolve) => { resolveAction = resolve }),
    )
    wrapper.findComponent(Select).vm.$emit('update:modelValue', '0')
    await flushPromises()
    expect(api.session.workflowAction).toHaveBeenCalledTimes(1)
    expect(testEl(wrapper, 'wf-next-setmodel-trigger').exists()).toBe(true)
    expect(wrapper.findComponent(Select).props('disabled')).toBe(true)

    // 在途再次选中（组件内 guard 拦截）：不发起第二次 setModel
    wrapper.findComponent(Select).vm.$emit('update:modelValue', '1')
    await flushPromises()
    expect(api.session.workflowAction).toHaveBeenCalledTimes(1)

    resolveAction()
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-setmodel-trigger').exists()).toBe(false)
    wrapper.unmount()
  })

  it('setModel 选项过滤 provider.enabled=false 与 scopedModels 白名单外模型（含带档位后缀条目归一）', async () => {
    api.config.listProviders.mockResolvedValueOnce({
      providers: [
        {
          id: 'p-on',
          name: 'On',
          apiKeySet: true,
          status: 'connected',
          enabled: true,
          models: [
            { id: 'm1', name: 'M1', enabled: true },
            { id: 'm2', name: 'M2', enabled: false },
            { id: 'm3', name: 'M3', enabled: true },
          ],
        },
        {
          id: 'p-off',
          name: 'Off',
          apiKeySet: true,
          status: 'connected',
          enabled: false,
          models: [{ id: 'm9', name: 'M9', enabled: true }],
        },
      ],
      scopedModels: ['p-on/m1:high', 'p-on/m2', 'p-off/m9'],
    })
    const run = makeRunView({ runId: 'run-i1', status: 'interrupted' })
    const wrapper = mountBar(run)

    await testEl(wrapper, 'wf-next-op-setModel').trigger('click')
    await flushPromises()
    // 仅 p-on/m1 存活 → 下标 0 命中 m1，下标 1 不存在（不派发）
    wrapper.findComponent(Select).vm.$emit('update:modelValue', '1')
    await flushPromises()
    expect(api.session.workflowAction).not.toHaveBeenCalled()

    wrapper.findComponent(Select).vm.$emit('update:modelValue', '0')
    await flushPromises()
    expect(api.session.workflowAction).toHaveBeenCalledTimes(1)
    expect(api.session.workflowAction).toHaveBeenCalledWith(SID, 'setModel', run.runId, {
      provider: 'p-on',
      modelId: 'm1',
    })
    wrapper.unmount()
  })
})
