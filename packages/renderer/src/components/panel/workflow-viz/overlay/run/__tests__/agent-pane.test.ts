/**
 * AgentPane mock 型单测（overlay v2 重构，任务 E）：tab 条（状态点/basename/独立关闭钮）、
 * tab 集/激活/收起走 core workspace 转移（真实 core 纯状态机，resetWorkspace 复位）、
 * 关闭回退左邻→右邻→收起、收起不清 tab 集、内容 v-if 卸载语义。AgentTabContent 以
 * stub 替换（对话流管线归既有单测域）。零真实 fs/进程/网络。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=subagent TAIJI_SKIP_REAL_PI=1 npx vitest run src/run/__tests__/agent-pane.test.ts（本文件登记在 domain-map.json subagent 域，默认档被排除）
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import AgentPane from '../AgentPane.vue'
import { openAgentTab, resetWorkspace, toggleAgentPanel } from '@taiji/core/domain/overlay'
import { subagentVirtualId } from '@taiji/shared'
import { makeCall, makeRun, SID, RUN_ID } from './fixtures'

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

/** AgentTabContent stub：外露收参（call/sessionId/runStatus），供 :key 重挂断言。 */
vi.mock('../../../panel/AgentTabContent.vue', () => ({
  default: defineComponent({
    name: 'AgentTabContentStub',
    props: {
      sessionId: { type: String, required: true },
      call: { type: Object, required: true },
      runStatus: { type: String, required: true },
    },
    setup: (props) => () =>
      h('div', { 'data-testid': 'stub-tab-content', 'data-call-id': String((props.call as { id: number }).id) }),
  }),
}))

const vid = (subagentId: string) => subagentVirtualId(SID, subagentId)

function mountPane(calls = [makeCall({ id: 0, memberSubagentId: 'rec-0', sessionId: undefined })]) {
  return mount(AgentPane, {
    props: { sessionId: SID, runId: RUN_ID, run: makeRun({ agentCalls: calls }) },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  resetWorkspace('')
})

describe('AgentPane', () => {
  it('未开过右栏：pane 挂载但收起态（width 0 类，无内容）', () => {
    const wrapper = mountPane()
    const pane = wrapper.find('[data-testid="agent-pane"]')
    expect(pane.exists()).toBe(true)
    expect(pane.classes()).not.toContain('is-open')
    expect(wrapper.find('[data-testid="agent-tabs"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="stub-tab-content"]').exists()).toBe(false)
  })

  it('打开 tab：tab 条呈现（状态点 + basename + 独立关闭钮），激活内容挂载', () => {
    openAgentTab(RUN_ID, vid('rec-0'))
    const wrapper = mountPane()
    // 开态断言 = 用户可见布局契约：固定宽列 clamp(400px,40%,640px)（推开 DAG）
    expect(wrapper.find('[data-testid="agent-pane"]').classes()).toContain('w-[clamp(400px,40%,640px)]')
    const tabs = wrapper.find('[data-testid="agent-tabs"]')
    expect(tabs.exists()).toBe(true)
    expect(tabs.attributes('role')).toBe('tablist')
    const tab = wrapper.find(`[data-testid="agent-tab-${vid('rec-0')}"]`)
    expect(tab.exists()).toBe(true)
    expect(tab.attributes('aria-selected')).toBe('true')
    expect(tab.text()).toContain('worker-0')
    expect(wrapper.find(`[data-testid="agent-tab-close-${vid('rec-0')}"]`).exists()).toBe(true)
    const content = wrapper.find('[data-testid="stub-tab-content"]')
    expect(content.exists()).toBe(true)
    expect(content.attributes('data-call-id')).toBe('0')
  })

  it('tab 标题 = agent 引用 basename（路径短名）', () => {
    openAgentTab(RUN_ID, vid('rec-0'))
    const wrapper = mountPane([makeCall({ id: 0, memberSubagentId: 'rec-0', sessionId: undefined, agent: '/team/agents/reviewer-7.md' })])
    expect(wrapper.find(`[data-testid="agent-tab-${vid('rec-0')}"]`).text()).toContain('reviewer-7')
  })

  it('tab 点击切激活（core openAgentTab 幂等——已存在仅激活）', async () => {
    openAgentTab(RUN_ID, vid('rec-0'))
    openAgentTab(RUN_ID, vid('rec-1'))
    const wrapper = mountPane([
      makeCall({ id: 0, memberSubagentId: 'rec-0', sessionId: undefined }),
      makeCall({ id: 1, memberSubagentId: 'rec-1', sessionId: `acs-1` }),
    ])
    await wrapper.find(`[data-testid="agent-tab-${vid('rec-0')}"]`).trigger('click')
    expect(wrapper.find(`[data-testid="agent-tab-${vid('rec-0')}"]`).attributes('aria-selected')).toBe('true')
    expect(wrapper.find('[data-testid="stub-tab-content"]').attributes('data-call-id')).toBe('0')
  })

  it('关闭激活 tab 左邻回退；关闭最后一张收起（core 回退规则单点）', async () => {
    openAgentTab(RUN_ID, vid('rec-0'))
    openAgentTab(RUN_ID, vid('rec-1'))
    const calls = [
      makeCall({ id: 0, memberSubagentId: 'rec-0', sessionId: undefined }),
      makeCall({ id: 1, memberSubagentId: 'rec-1', sessionId: `acs-1` }),
    ]
    const wrapper = mountPane(calls)
    await wrapper.find(`[data-testid="agent-tab-close-${vid('rec-1')}"]`).trigger('click')
    expect(wrapper.find(`[data-testid="agent-tab-${vid('rec-0')}"]`).attributes('aria-selected')).toBe('true')

    await wrapper.find(`[data-testid="agent-tab-close-${vid('rec-0')}"]`).trigger('click')
    expect(wrapper.find('[data-testid="agent-tabs"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="agent-pane"]').classes()).not.toContain('is-open')
  })

  it('收起不清 tab 集（toggleAgentPanel——tab 集与激活保留，重开恢复）', async () => {
    openAgentTab(RUN_ID, vid('rec-0'))
    const wrapper = mountPane()
    expect(wrapper.find('[data-testid="agent-tabs"]').exists()).toBe(true)

    await wrapper.find('[data-testid="agent-pane-collapse"]').trigger('click')
    expect(wrapper.find('[data-testid="agent-pane"]').classes()).toContain('w-0')
    expect(wrapper.find('[data-testid="stub-tab-content"]').exists()).toBe(false)

    toggleAgentPanel(RUN_ID)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('[data-testid="agent-pane"]').classes()).toContain('w-[clamp(400px,40%,640px)]')
    expect(wrapper.find(`[data-testid="agent-tab-${vid('rec-0')}"]`).exists()).toBe(true)
  })

  it('run null：整栏不渲染', () => {
    const wrapper = mount(AgentPane, { props: { sessionId: SID, runId: RUN_ID, run: null } })
    expect(wrapper.find('[data-testid="agent-pane"]').exists()).toBe(false)
  })
})
