/**
 * WorkflowNextOverlay 组件族测试（B5 G5-4）。
 *
 * 覆盖（渲染 + 交互，'@/api' 门面 mock；文案断言走 zh-CN locale）：
 * - 壳：open 关闭态零 DOM；标题 / 关闭钮 aria-label（i18n）
 * - 列表四态：行渲染（状态 pill 文案 / 步骤数 / 耗时）/ empty / error+重试
 * - ops → 按钮集 DOM 断言（核心契约）：interrupted → resume/discard/setModel 有、stop 无；
 *   running → stop/discard/setModel 有、resume 无；terminal → 无操作钮；
 *   ownerAlive unknown → 显式标注（且全 disallowed 无操作钮）
 * - 交互：行点击进详情（openedRun 锚）、返回回列表、resume 派发走 workflowAction 冻结动词、
 *   失败 inline 留痕、setModel 选择器（listProviders 惰性拉 + 选中派发 ModelSelection）
 * - per-session 锚隔离：openedRun 属其它 session 时浮层仍显示列表
 *
 * 三视角：构建者白盒（store 喂入 → 按钮集由 view.ops 决定）/ 使用者黑盒（行点击、
 * 重试、派发交互 + 可见文案断言）/ 观察者形态（data-testid 锚点断言）。
 *
 * 运行：cd packages/renderer && npx vitest run src/components/panel/workflow-next/__tests__/workflow-next-overlay.test.ts
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import {
  __clearSessionCleanupRegistryForTest,
  triggerSessionCleanups,
} from '@taiji/core/foundation/use-session-scoped-state'
import type { WorkflowRunView } from '@taiji/shared/workflow-next'
import { Select } from '@/components/ui/select'
import WorkflowNextOverlay from '../WorkflowNextOverlay.vue'
import { makeRunView, OPS_OWNER_UNKNOWN } from './workflow-next-fixtures'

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

function makeReply(runs: WorkflowRunView[]): { runs: WorkflowRunView[] } {
  return { runs }
}

async function mountOverlay(open = true): Promise<VueWrapper> {
  const wrapper = mount(WorkflowNextOverlay, {
    props: { open, sessionId: SID },
    global: { plugins: [createPinia()] },
  })
  await flushPromises()
  return wrapper
}

function testEl(wrapper: VueWrapper, testid: string): ReturnType<VueWrapper['find']> {
  return wrapper.find(`[data-testid="${testid}"]`)
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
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

describe('workflow-next overlay：壳与列表', () => {
  it('open=false 不渲染任何 DOM（v-if 全量挂卸）', async () => {
    const wrapper = await mountOverlay(false)
    expect(testEl(wrapper, 'wf-next-overlay').exists()).toBe(false)
  })

  it('打开即补拉一次；标题与关闭钮为 i18n 文案', async () => {
    api.session.workflowNextList.mockResolvedValue(makeReply([makeRunView()]))
    const wrapper = await mountOverlay()
    expect(api.session.workflowNextList).toHaveBeenCalledWith(SID)
    expect(testEl(wrapper, 'wf-next-overlay-title').text()).toBe('工作流（新版）')
    expect(testEl(wrapper, 'wf-next-overlay-close').attributes('aria-label')).toBe('关闭')
    expect(testEl(wrapper, 'wf-next-overlay-panel').attributes('aria-label')).toBe('工作流（新版）')
  })

  it('列表行渲染视图字段：名称 / 状态 pill 文案 / 步骤数 / runId', async () => {
    const view = makeRunView({ runId: 'run-i1', status: 'interrupted', workflowName: 'review-fix-loop' })
    api.session.workflowNextList.mockResolvedValue(makeReply([view]))
    const wrapper = await mountOverlay()

    const row = testEl(wrapper, 'wf-next-row-run-i1')
    expect(row.exists()).toBe(true)
    expect(row.text()).toContain('review-fix-loop')
    expect(testEl(wrapper, 'wf-next-row-status').text()).toBe('已中断')
    expect(row.text()).toContain('1 步')
    expect(row.text()).toContain('run-i1')
  })

  it('空态：已加载且分区空 → listEmpty 文案（empty ≠ 未加载）', async () => {
    api.session.workflowNextList.mockResolvedValue(makeReply([]))
    const wrapper = await mountOverlay()
    expect(testEl(wrapper, 'wf-next-list-empty').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-list-empty').text()).toContain('暂无工作流运行')
    expect(testEl(wrapper, 'wf-next-list-loading').exists()).toBe(false)
  })

  it('错误态 + 显式重试：拉取失败显示 loadError，点重试重新拉取', async () => {
    api.session.workflowNextList.mockRejectedValueOnce(new Error('rpc down'))
    const wrapper = await mountOverlay()
    expect(testEl(wrapper, 'wf-next-list-error').text()).toContain('工作流列表加载失败')
    expect(testEl(wrapper, 'wf-next-list-error').text()).toContain('rpc down')

    api.session.workflowNextList.mockResolvedValue(makeReply([]))
    await testEl(wrapper, 'wf-next-list-retry').trigger('click')
    await flushPromises()
    expect(api.session.workflowNextList).toHaveBeenCalledTimes(2)
    expect(testEl(wrapper, 'wf-next-list-empty').exists()).toBe(true)
  })

  it('行点击进详情（openedRun 锚）；返回回列表', async () => {
    const view = makeRunView({ runId: 'run-i1', status: 'interrupted' })
    api.session.workflowNextList.mockResolvedValue(makeReply([view]))
    const wrapper = await mountOverlay()
    expect(testEl(wrapper, 'wf-next-detail').exists()).toBe(false)

    await testEl(wrapper, 'wf-next-row-run-i1').trigger('click')
    expect(testEl(wrapper, 'wf-next-detail').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-detail-name').text()).toBe('review-fix-loop')
    expect(testEl(wrapper, 'wf-next-detail-status').text()).toBe('已中断')
    expect(testEl(wrapper, 'wf-next-interrupted-reason').text()).toContain('用户停止')

    await testEl(wrapper, 'wf-next-detail-back').trigger('click')
    expect(testEl(wrapper, 'wf-next-detail').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-list-rows').exists()).toBe(true)
  })

  it('详情显示步骤行与视图事实（model override / elapsed）', async () => {
    const view = makeRunView({
      runId: 'run-i1',
      status: 'interrupted',
      modelOverride: { provider: 'acme', modelId: 'm9', thinkingLevel: 'high' },
    })
    api.session.workflowNextList.mockResolvedValue(makeReply([view]))
    const wrapper = await mountOverlay()
    await testEl(wrapper, 'wf-next-row-run-i1').trigger('click')

    expect(testEl(wrapper, 'wf-next-step-0').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-step-0').text()).toContain('reviewer')
    expect(testEl(wrapper, 'wf-next-model-override').text()).toContain('acme/m9 (high)')
    expect(testEl(wrapper, 'wf-next-owner-alive').text()).toContain('已退出')
  })

  it('ownerAlive unknown：详情事实行显示「未知」标注', async () => {
    const view = makeRunView({
      runId: 'run-u1',
      status: 'running',
      ownerAlive: 'unknown',
      ops: OPS_OWNER_UNKNOWN,
    })
    api.session.workflowNextList.mockResolvedValue(makeReply([view]))
    const wrapper = await mountOverlay()
    await testEl(wrapper, 'wf-next-row-run-u1').trigger('click')

    expect(testEl(wrapper, 'wf-next-owner-alive').text()).toContain('未知')
    expect(testEl(wrapper, 'wf-next-owner-unknown').text()).toContain('owner 活性未知')
  })

  it('会话删除 cleanup 后浮层分区清空（不残留已删会话数据）', async () => {
    api.session.workflowNextList.mockResolvedValue(makeReply([makeRunView({ runId: 'run-i1' })]))
    const wrapper = await mountOverlay()
    expect(testEl(wrapper, 'wf-next-row-run-i1').exists()).toBe(true)

    triggerSessionCleanups(SID)
    await flushPromises()
    expect(testEl(wrapper, 'wf-next-row-run-i1').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-list-empty').exists()).toBe(false)
  })
})

describe('workflow-next overlay：按钮集由 view.ops 决定（DOM 断言）', () => {
  it('interrupted run → resume / discard / setModel 三钮，无 stop 钮', async () => {
    api.session.workflowNextList.mockResolvedValue(
      makeReply([makeRunView({ runId: 'run-i1', status: 'interrupted' })]),
    )
    const wrapper = await mountOverlay()
    await testEl(wrapper, 'wf-next-row-run-i1').trigger('click')

    expect(testEl(wrapper, 'wf-next-op-resume').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-discard').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-setModel').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-stop').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-resume').text()).toBe('续跑')
    expect(testEl(wrapper, 'wf-next-op-discard').text()).toBe('废弃')
  })

  it('running run → stop / discard / setModel（按 allowed），无 resume 钮', async () => {
    api.session.workflowNextList.mockResolvedValue(
      makeReply([makeRunView({ runId: 'run-r1', status: 'running' })]),
    )
    const wrapper = await mountOverlay()
    await testEl(wrapper, 'wf-next-row-run-r1').trigger('click')

    expect(testEl(wrapper, 'wf-next-op-stop').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-discard').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-setModel').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-resume').exists()).toBe(false)
  })

  it('terminal run → 无操作钮（全 disallowed）', async () => {
    api.session.workflowNextList.mockResolvedValue(
      makeReply([makeRunView({ runId: 'run-t1', status: 'completed' })]),
    )
    const wrapper = await mountOverlay()
    await testEl(wrapper, 'wf-next-row-run-t1').trigger('click')

    expect(testEl(wrapper, 'wf-next-op-stop').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-discard').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-resume').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-setModel').exists()).toBe(false)
  })

  it('ownerAlive unknown run（全 disallowed）→ 无操作钮 + unknown 显式标注', async () => {
    api.session.workflowNextList.mockResolvedValue(
      makeReply([makeRunView({ runId: 'run-u1', status: 'running', ownerAlive: 'unknown', ops: OPS_OWNER_UNKNOWN })]),
    )
    const wrapper = await mountOverlay()
    await testEl(wrapper, 'wf-next-row-run-u1').trigger('click')

    expect(testEl(wrapper, 'wf-next-owner-unknown').exists()).toBe(true)
    expect(testEl(wrapper, 'wf-next-op-stop').exists()).toBe(false)
    expect(testEl(wrapper, 'wf-next-op-discard').exists()).toBe(false)
  })
})

describe('workflow-next overlay：操作交互', () => {
  beforeEach(() => {
    api.session.workflowNextList.mockResolvedValue(
      makeReply([makeRunView({ runId: 'run-i1', status: 'interrupted' })]),
    )
  })

  async function openDetail(): Promise<VueWrapper> {
    const wrapper = await mountOverlay()
    await testEl(wrapper, 'wf-next-row-run-i1').trigger('click')
    return wrapper
  }

  it('点 resume → workflowAction 冻结动词透传 + 成功后重取', async () => {
    const wrapper = await openDetail()
    await testEl(wrapper, 'wf-next-op-resume').trigger('click')
    await flushPromises()
    expect(api.session.workflowAction).toHaveBeenCalledWith(SID, 'resume', 'run-i1', undefined)
    // 成功路径重取（初次拉取 + runAction 后重取）
    expect(api.session.workflowNextList).toHaveBeenCalledTimes(2)
    expect(testEl(wrapper, 'wf-next-op-error').exists()).toBe(false)
  })

  it('派发失败 → inline 错误留痕（不出 toast 不翻状态）', async () => {
    api.session.workflowAction.mockRejectedValueOnce(new Error('lock_held'))
    const wrapper = await openDetail()
    await testEl(wrapper, 'wf-next-op-discard').trigger('click')
    await flushPromises()

    const errorEl = testEl(wrapper, 'wf-next-op-error')
    expect(errorEl.exists()).toBe(true)
    expect(errorEl.text()).toContain('操作失败')
    expect(errorEl.text()).toContain('lock_held')
  })

  it('setModel：点开惰性拉 listProviders；选中项派发 ModelSelection', async () => {
    const wrapper = await openDetail()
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

  it('openedRun 锚属其它 session 时浮层仍显示自己的列表（跨 session 不串；同 pinia 单例）', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const wrapper = await mount(WorkflowNextOverlay, {
      props: { open: true, sessionId: SID },
      global: { plugins: [pinia] },
    })
    await flushPromises()
    await testEl(wrapper, 'wf-next-row-run-i1').trigger('click')
    expect(testEl(wrapper, 'wf-next-detail').exists()).toBe(true)
    wrapper.unmount()

    // 同一 store：锚仍指向 sess-1 的 run；sess-2 浮层按自己的分区渲染（空列表，不进 sess-1 详情）
    api.session.workflowNextList.mockImplementation((sid: string) =>
      Promise.resolve(makeReply(sid === SID ? [makeRunView({ runId: 'run-i1', status: 'interrupted' })] : [])),
    )
    const other = await mount(WorkflowNextOverlay, {
      props: { open: true, sessionId: 'sess-2' },
      global: { plugins: [pinia] },
    })
    await flushPromises()
    expect(testEl(other, 'wf-next-detail').exists()).toBe(false)
    expect(testEl(other, 'wf-next-list-empty').exists()).toBe(true)
    other.unmount()
  })
})
