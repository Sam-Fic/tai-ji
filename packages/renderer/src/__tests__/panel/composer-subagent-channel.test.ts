// @vitest-environment happy-dom

/**
 * Composer subagent 通道（drawer-restyle G9/F20/F21 + F18/F19）：
 * - 不渲染任何指标/统计行（T015 裁决③：维持改造前现状）；屏蔽 btw / 托盘 / 插件入口（负向）；
 * - 模型触发器在 composer 内，真实 ModelSelectPopover + PopoverTriggerButton + ModelPickerPanel
 *   （不 mock 模型弹层，点击触发 → 模型列表面板在场），标签四分支 / 来源标注 / 覆盖 badge /
 *   切模型后模型名与徽标同步（既有 subagent.setModel 回执通道）；
 * - 空输入发送按钮禁用，非空发送经 subagentAction 通道派发。
 *
 * 运行：cd packages/renderer && TAIJI_TEST_DOMAIN=panel npx vitest run src/__tests__/panel/composer-subagent-channel.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { defineComponent, h, nextTick } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import {
  composerApiModule,
  composerChatModule,
  composerChildStubs,
  composerFlowModule,
  composerSessionStoreModule,
  makeComposerInputMock,
  resetComposerMountState,
} from '../helpers/composer-mount'
import { getSettingsStore } from '@taiji/core'
import type { ProviderId } from '@taiji/shared'
import { usePanelStore, ROOT_PANEL_ID } from '@/stores/panel'
import { useComposerDraftsStore } from '@/stores/composerDrafts'
import { useSubagentStore, subagentVirtualId } from '@/stores/subagent'
import { useWorkflowStore } from '@/stores/workflow'
import Composer from '@/components/panel/Composer.vue'
import { __testing as subagentModelTesting } from '@/composables/features/subagent/useSubagentModel'

const MAIN_SID = 'sub-main-1'
const SUB_ID = 'sa-1'
const SUB_ID_2 = 'sa-2'
const VID = subagentVirtualId(MAIN_SID, SUB_ID)
const VID_2 = subagentVirtualId(MAIN_SID, SUB_ID_2)

// ── subagent.setModel spy（既有 RPC 通道；测试按用例覆写回执）──
const setModelMock = vi.hoisted(() => vi.fn())
const subagentActionMock = vi.hoisted(() => vi.fn())

const trayFixture = vi.hoisted(() => ({ state: null as { bashRunning: number; sessionRunning: number } | null }))

vi.mock('@/components/panel/tray/useTrayCounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/panel/tray/useTrayCounts')>()
  const { computed, reactive: r } = await import('vue')
  const state = r({ bashRunning: 0, sessionRunning: 0 })
  trayFixture.state = state
  const empty = () => computed(() => [])
  return {
    ...actual,
    useTrayCounts: () => ({
      counts: computed(() => ({
        bash: { running: state.bashRunning, ended: 0, total: state.bashRunning },
        session: { running: state.sessionRunning, ended: 0, total: state.sessionRunning },
        canvas: { running: 0, ended: 0, total: 0 },
      })),
      lists: { bash: { running: empty(), ended: empty() }, session: { children: empty() }, canvas: { entries: empty() } },
      bashPartition: computed(() => ({ tasks: [], loaded: true, corrupted: false, fetchFailed: false })),
    }),
  }
})

vi.mock('@/composables/features/chat/useChat', () => composerChatModule())
vi.mock('@/composables/features/new-task/useNewTaskFlow', () => composerFlowModule())
vi.mock('@/api', () => ({
  ...composerApiModule(),
  session: {
    ...composerApiModule().session,
    subagentAction: (...args: unknown[]) => subagentActionMock(...args),
  },
  subagent: { setModel: (...args: unknown[]) => setModelMock(...args) },
}))
vi.mock('@/stores/session', () => composerSessionStoreModule())

vi.mock('@/components/panel/HistoryAnchor.vue', () => ({ default: { template: '<div />' } }))
vi.mock('@/components/panel/MessageStreamScroll.vue', () => ({ default: { template: '<div />' } }))

// ── 子组件 stub（ModelSelectPopover / ModelPickerPanel / Popover 原语保持真实）──
const { lastInputText, lastSetText, ComposerInputMock } = makeComposerInputMock()
const SIMPLE = defineComponent({ name: 'SimpleStub', template: '<div />' })
const { ModelSelectPopover: _realPopover, ...restChildStubs } = composerChildStubs
const stubs = {
  ComposerInput: ComposerInputMock,
  ...restChildStubs,
  AddMenuPopover: defineComponent({ name: 'AddMenuPopover', template: '<div data-testid="add-menu-stub" />' }),
  ComposerBtwButton: defineComponent({ name: 'ComposerBtwButton', template: '<div data-testid="btw-stub" />' }),
  ComposerTray: defineComponent({ name: 'ComposerTray', template: '<div data-testid="tray-stub" />' }),
  HeaderActionsHost: defineComponent({ name: 'HeaderActionsHost', template: '<div data-testid="header-actions-stub" />' }),
  ViewHost: defineComponent({ name: 'ViewHost', template: '<div data-testid="view-host-stub" />' }),
  ModelThinkingAggregate: SIMPLE,
}

const MODELS = [
  { id: 'glm-5.3', name: 'GLM 5.3', providerId: 'p' as ProviderId, providerName: 'P', enabled: true },
  { id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', providerId: 'p' as ProviderId, providerName: 'P', enabled: true },
]

let wrapper: ReturnType<typeof mount> | null = null

function baseRecord(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    subagentId: SUB_ID,
    sessionFile: '/sub/sa-1.jsonl',
    agent: 'general-purpose',
    slug: 'worker',
    task: 'do something',
    status: 'running',
    model: 'p/stamped',
    engine: undefined,
    chatCapable: true,
    elapsedSeconds: 12,
    ...over,
  }
}

function setRecord(over: Record<string, unknown> = {}): void {
  useSubagentStore().applyRecords(MAIN_SID, [baseRecord(over) as never])
}

function mountComposer(): ReturnType<typeof mount> {
  wrapper = mount(Composer, {
    props: { sessionId: VID, subagent: true, showBtw: false },
    global: { stubs },
  })
  return wrapper
}

beforeEach(() => {
  setActivePinia(createPinia())
  resetComposerMountState(lastInputText)
  setModelMock.mockReset()
  subagentModelTesting.resetSubagentModelDisplayForTests()
  subagentModelTesting.resetSubagentModelSwitchInFlightForTests()
  subagentActionMock.mockReset().mockResolvedValue(undefined)
  getSettingsStore().models.value = MODELS
  usePanelStore().loadSession(ROOT_PANEL_ID, MAIN_SID)
  vi.stubGlobal('ResizeObserver', class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
  setRecord()
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('Composer subagent 通道：结构与屏蔽（F20/F21）', () => {
  it('子代理 composer 无指标/统计行（T015③）；屏蔽 btw / 托盘 / 插件入口（负向）；保留 + 与发送位', async () => {
    const wrapperEl = mountComposer()
    await flushPromises()
    // 无统计行/指标组（旧 bar 形态锚点与主通道指标槽均不得出现）
    expect(wrapperEl.find('[data-testid="subagent-composer-stats"]').exists()).toBe(false)
    expect(wrapperEl.find('[data-testid="subagent-composer-stats-aggregate"]').exists()).toBe(false)
    expect(wrapperEl.find('[data-testid="subagent-composer-identity"]').exists()).toBe(false)
    expect(wrapperEl.find('[data-testid="subagent-composer-elapsed"]').exists()).toBe(false)
    expect(wrapperEl.find('[data-testid="drawer-subagent-readonly"]').exists()).toBe(false)
    expect(wrapperEl.find('[data-testid="composer-metrics-aggregate"]').exists()).toBe(false)
    // 指标槽位对 subagent 恒 absent（不占位）
    expect(wrapperEl.find('[data-testid="composer-bar"]').attributes('data-slot-metrics')).toBe('absent')
    expect(
      wrapperEl.find('[data-composer-cluster="right"]').element.children.length,
      '右簇仅模型触发器与发送位（指标槽不占位）',
    ).toBe(2)
    // 左簇只有 + 菜单；发送位保留；btw / 托盘 / 插件入口负向不渲染
    expect(wrapperEl.find('[data-testid="add-menu-stub"]').exists()).toBe(true)
    expect(wrapperEl.find('.stop-btn, [data-testid="composer-send-btn"]').exists()).toBe(true)
    expect(wrapperEl.find('[data-testid="btw-stub"]').exists()).toBe(false)
    expect(wrapperEl.find('[data-testid="tray-stub"]').exists()).toBe(false)
    expect(wrapperEl.find('[data-testid="header-actions-stub"]').exists()).toBe(false)
    expect(wrapperEl.find('[data-testid="view-host-stub"]').exists()).toBe(false)
  })

  it('空输入发送禁用；非空输入后可发送并经既有 subagentAction(message) 通道派发', async () => {
    setRecord({ status: 'idle' })
    const wrapperEl = mountComposer()
    await flushPromises()
    const sendBtn = wrapperEl.find('[data-testid="composer-send-btn"]')
    expect(sendBtn.attributes('disabled')).toBeDefined()

    wrapperEl.findComponent(ComposerInputMock).vm.$emit('input', '继续排查')
    await nextTick()
    expect(wrapperEl.find('[data-testid="composer-send-btn"]').attributes('disabled')).toBeUndefined()
    wrapperEl.findComponent(ComposerInputMock).vm.$emit('keydown', new KeyboardEvent('keydown', { key: 'Enter' }))
    await flushPromises()
    expect(subagentActionMock).toHaveBeenCalledWith(MAIN_SID, 'message', { subagentId: SUB_ID, text: '继续排查' })
  })
})

describe('Composer subagent 通道：真实模型触发器（G9/F20/F31）', () => {
  it('点击 subagent-model-trigger 打开真实 ModelSelectPopover（model-picker-panel 在场并列出模型）', async () => {
    const wrapperEl = mountComposer()
    await flushPromises()
    const trigger = wrapperEl.find('[data-testid="subagent-model-trigger"]')
    expect(trigger.exists()).toBe(true)
    expect(trigger.element.tagName).toBe('BUTTON')
    expect(trigger.text()).toContain('p/stamped')
    await trigger.trigger('click')
    await flushPromises()
    const panel = document.body.querySelector('[data-testid="model-picker-panel"]')
    expect(panel).not.toBeNull()
    expect(document.body.textContent ?? '').toContain('GLM 5.3 Flash')
  })

  it('分支④ 分叉态重载：标签显示最近生效值（不回退覆盖意图值）+「用户覆盖中」badge', async () => {
    setRecord({
      modelOverride: { model: 'p/user-intent', thinkingLevel: 'high' },
      recentEffectiveModel: { provider: 'p', modelId: 'recent-effective' },
    })
    const wrapperEl = mountComposer()
    await flushPromises()
    const trigger = wrapperEl.find('[data-testid="subagent-model-trigger"]')
    expect(trigger.text()).toContain('p/recent-effective')
    expect(trigger.text()).not.toContain('p/user-intent')
    expect(trigger.text()).not.toContain('p/stamped')
    expect(wrapperEl.find('[data-testid="subagent-override-badge"]').exists()).toBe(true)
  })

  it('派发期来源标注：modelSource 在场 → badge + title 在场；存量无字段不展示', async () => {
    setRecord({ modelSource: 'explicit' })
    let wrapperEl = mountComposer()
    await flushPromises()
    const badge = wrapperEl.find('[data-testid="subagent-model-source-badge"]')
    expect(badge.exists()).toBe(true)
    expect(badge.text()).toBe('派发指定')
    expect(badge.attributes('title')).toContain('显式指定')
    wrapperEl.unmount()

    setRecord()
    wrapperEl = mountComposer()
    await flushPromises()
    expect(wrapperEl.find('[data-testid="subagent-model-source-badge"]').exists()).toBe(false)
  })

  it('分支② 已记账态（仅覆盖状态在场，无生效值）→ 标签显示覆盖意图值 + badge', async () => {
    setRecord({ modelOverride: { model: 'p/user-intent' } })
    const wrapperEl = mountComposer()
    await flushPromises()
    expect(wrapperEl.find('[data-testid="subagent-model-trigger"]').text()).toContain('p/user-intent')
    expect(wrapperEl.find('[data-testid="subagent-override-badge"]').exists()).toBe(true)
  })

  it('切模型回执后模型名与徽标同步（既有 subagent.setModel 通道，禁乐观写）', async () => {
    setModelMock.mockResolvedValue({
      kind: 'effective',
      effectiveModel: { provider: 'p', modelId: 'glm-5.3-flash' },
    })
    const wrapperEl = mountComposer()
    await flushPromises()
    await wrapperEl.find('[data-testid="subagent-model-trigger"]').trigger('click')
    await flushPromises()
    const row = document.body.querySelector('[data-testid="model-picker-item-glm-5.3-flash"]')
    expect(row).not.toBeNull()
    ;(row as HTMLElement).click()
    await flushPromises()
    expect(setModelMock).toHaveBeenCalledWith(
      expect.objectContaining({ recordId: SUB_ID, modelId: 'glm-5.3-flash', provider: 'p' }),
    )
    const trigger = wrapperEl.find('[data-testid="subagent-model-trigger"]')
    expect(trigger.text()).toContain('p/glm-5.3-flash')
    expect(wrapperEl.find('[data-testid="subagent-override-badge"]').exists()).toBe(true)
  })

  it('agentcall 成员 record：有切换入口，标签显示成员 record 盖章值', async () => {
    usePanelStore().loadSession(ROOT_PANEL_ID, MAIN_SID)
    useSubagentStore().applyRecords(MAIN_SID, [baseRecord({ subagentId: 'sa-wf-1', model: 'p/member-stamped' }) as never])
    useWorkflowStore().recordsBySession = new Map(useWorkflowStore().recordsBySession).set(MAIN_SID, [
      {
        runId: 'wf-1',
        scriptName: 'flow',
        status: 'running',
        startedAt: '2026-10-06T00:00:00Z',
        agentCalls: [
          { id: 0, agent: 'worker', status: 'running', model: 'p/call-model', sessionId: 'sa-wf-1', memberRecordId: 'sa-wf-1' },
        ],
        stateFilePath: '',
      },
    ])
    wrapper = mount(Composer, {
      props: { sessionId: 'agentcall:sa-wf-1', subagent: true, showBtw: false },
      global: { stubs },
    })
    await flushPromises()
    const trigger = wrapper.find('[data-testid="subagent-model-trigger"]')
    expect(trigger.exists()).toBe(true)
    expect(trigger.text()).toContain('p/member-stamped')
  })

  it('agentcall 无 memberRecordId：无切换入口，model meta 槽纯显示 call.model', async () => {
    usePanelStore().loadSession(ROOT_PANEL_ID, MAIN_SID)
    useWorkflowStore().recordsBySession = new Map(useWorkflowStore().recordsBySession).set(MAIN_SID, [
      {
        runId: 'wf-1',
        scriptName: 'flow',
        status: 'running',
        startedAt: '2026-10-06T00:00:00Z',
        agentCalls: [{ id: 0, agent: 'worker', status: 'running', model: 'p/call-model', sessionId: 'sa-wf-1' }],
        stateFilePath: '',
      },
    ])
    wrapper = mount(Composer, {
      props: { sessionId: 'agentcall:sa-wf-1', subagent: true, showBtw: false },
      global: { stubs },
    })
    await flushPromises()
    expect(wrapper.find('[data-testid="subagent-model-trigger"]').exists()).toBe(false)
    expect(wrapper.text()).toContain('p/call-model')
  })
})

describe('Composer subagent 通道：按子代理身份隔离切换在途态（P1-1 / P3-13）', () => {
  it('A 的模型切换在途不锁 B：切到 B 后无 spinner、标签正常、模型弹层可打开', async () => {
    subagentModelTesting.resetSubagentModelDisplayForTests()
    useSubagentStore().applyRecords(MAIN_SID, [
      baseRecord({ subagentId: SUB_ID, model: 'p/m1' }) as never,
      baseRecord({ subagentId: SUB_ID_2, model: 'p/m2' }) as never,
    ])
    let resolveSwitch: (v: unknown) => void = () => {}
    setModelMock.mockImplementation(() => new Promise((resolve) => { resolveSwitch = resolve }))
    const wrapperEl = mountComposer()
    await flushPromises()

    await wrapperEl.find('[data-testid="subagent-model-trigger"]').trigger('click')
    await flushPromises()
    ;(document.body.querySelector('[data-testid="model-picker-item-glm-5.3-flash"]') as HTMLElement).click()
    await flushPromises()
    expect(setModelMock).toHaveBeenCalledTimes(1)
    expect(wrapperEl.find('[data-testid="subagent-composer-model-slot"] .animate-spin').exists()).toBe(true)

    await wrapperEl.setProps({ sessionId: VID_2 })
    await flushPromises()
    expect(wrapperEl.find('[data-testid="subagent-composer-model-slot"] .animate-spin').exists()).toBe(false)
    const triggerB = wrapperEl.find('[data-testid="subagent-model-trigger"]')
    expect(triggerB.text()).toContain('p/m2')
    await triggerB.trigger('click')
    await flushPromises()
    expect(document.body.querySelector('[data-testid="model-picker-panel"]')).not.toBeNull()

    resolveSwitch({ kind: 'recorded' })
    await flushPromises()
  })
})


/**
 * 强制重建宿主（`key` 随 sid 变化 → Composer 销毁重建，非生产形态）：草稿分区挂 Pinia
 * store（composerDrafts）后跨实例重建仍保真。仓内 <Composer> 挂载点（SubagentTab / Panel /
 * BtwPanel / Landing）均不传 `:key`，生产形态是同一实例切 props.sessionId（见下方「非 keyed
 * 复用宿主」describe，覆盖 R2-1 发送在途态按会话身份隔离）。
 */
const KeyedComposerHost = defineComponent({
  name: 'KeyedComposerHost',
  props: { sid: { type: String, required: true } },
  setup(props) {
    return () => h(Composer, { key: props.sid, sessionId: props.sid, showBtw: false, subagent: true })
  },
})

describe('Composer 强制重建（key 随 sid 变化，非生产形态）：草稿与在途切换态保真（R1-2 / R1-3）', () => {
  it('A 输入草稿 → 切 B → 切回 A：重挂后草稿仍恢复（R1-2）', async () => {
    lastSetText.value = null
    const host = mount(KeyedComposerHost, { props: { sid: VID }, global: { stubs } })
    await flushPromises()
    host.findComponent(ComposerInputMock).vm.$emit('input', 'draft-in-A')
    await nextTick()

    await host.setProps({ sid: VID_2 })
    await flushPromises()
    await host.setProps({ sid: VID })
    await flushPromises()

    expect(lastSetText.value).toBe('draft-in-A')
    host.unmount()
  })

  it('A 模型切换在途 → 切 B → 切回 A：仍显示切换中且不得重复派发 setModel（R1-3）', async () => {
    useSubagentStore().applyRecords(MAIN_SID, [
      baseRecord({ subagentId: SUB_ID, model: 'p/m1' }) as never,
      baseRecord({ subagentId: SUB_ID_2, model: 'p/m2' }) as never,
    ])
    let resolveSwitch: (v: unknown) => void = () => {}
    setModelMock.mockImplementation(() => new Promise((resolve) => { resolveSwitch = resolve }))
    const host = mount(KeyedComposerHost, { props: { sid: VID }, global: { stubs } })
    await flushPromises()
    await host.find('[data-testid="subagent-model-trigger"]').trigger('click')
    await flushPromises()
    ;(document.body.querySelector('[data-testid="model-picker-item-glm-5.3-flash"]') as HTMLElement).click()
    await flushPromises()
    expect(setModelMock).toHaveBeenCalledTimes(1)

    await host.setProps({ sid: VID_2 })
    await flushPromises()
    await host.setProps({ sid: VID })
    await flushPromises()

    const trigger = host.find('[data-testid="subagent-model-trigger"]')
    expect(trigger.find('.animate-spin').exists()).toBe(true)
    await trigger.trigger('click')
    await flushPromises()
    const row = document.body.querySelector('[data-testid="model-picker-item-glm-5.3-flash"]') as HTMLElement | null
    if (row) {
      row.click()
      await flushPromises()
    }
    expect(setModelMock).toHaveBeenCalledTimes(1)
    resolveSwitch({ kind: 'recorded' })
    await flushPromises()
    host.unmount()
  })
})

/**
 * 非 keyed 复用宿主（与 SubagentTab 同形：同一 Composer 实例只切 props.sessionId）——
 * 发送在途态按会话身份分区（R2-1）：A 的发送在途不锁 B，A 的失败回滚写 A 的草稿分区。
 */
describe('Composer 非 keyed 复用：发送在途态按会话身份隔离（R2-1）', () => {
  function mountComposerWithRecords(records: Record<string, unknown>[]): ReturnType<typeof mount> {
    usePanelStore().loadSession(ROOT_PANEL_ID, MAIN_SID)
    useSubagentStore().applyRecords(MAIN_SID, records.map((r) => r as never))
    wrapper = mount(Composer, {
      props: { sessionId: VID, subagent: true, showBtw: false },
      global: { stubs },
    })
    return wrapper
  }

  it('A 发送在途 → 切 B（B 空闲）：B 输入区不 disabled、无 spinner、发送位不被占用', async () => {
    subagentActionMock.mockImplementation(() => new Promise(() => {}))
    const wrapperEl = mountComposerWithRecords([
      baseRecord({ subagentId: SUB_ID, status: 'running' }),
      baseRecord({ subagentId: SUB_ID_2, status: 'idle' }),
    ])
    await flushPromises()
    wrapperEl.findComponent(ComposerInputMock).vm.$emit('input', 'msg-from-A')
    await nextTick()
    wrapperEl.findComponent(ComposerInputMock).vm.$emit('keydown', new KeyboardEvent('keydown', { key: 'Enter' }))
    await flushPromises()
    expect(subagentActionMock).toHaveBeenCalledTimes(1)

    await wrapperEl.setProps({ sessionId: VID_2 })
    await flushPromises()
    expect(wrapperEl.find('[data-testid="composer-input"]').attributes('disabled')).toBeUndefined()
    expect(wrapperEl.find('.animate-loader-spin').exists()).toBe(false)
    expect(wrapperEl.find('[data-testid="composer-send-btn"]').exists()).toBe(true)

    // sendBusy 不拦截 B：B 输入后仍可派发（A 的在途态不共享）
    wrapperEl.findComponent(ComposerInputMock).vm.$emit('input', 'msg-from-B')
    await nextTick()
    wrapperEl.findComponent(ComposerInputMock).vm.$emit('keydown', new KeyboardEvent('keydown', { key: 'Enter' }))
    await flushPromises()
    expect(subagentActionMock).toHaveBeenCalledTimes(2)
    expect(subagentActionMock).toHaveBeenLastCalledWith(MAIN_SID, 'message', { subagentId: SUB_ID_2, text: 'msg-from-B' })
  })

  it('A 发送失败落定在 B：不把 A 的草稿写进 B 输入区，切回 A 由草稿分区恢复', async () => {
    let rejectSend: (e: Error) => void = () => {}
    subagentActionMock.mockImplementation(() => new Promise((_res, rej) => { rejectSend = rej }))
    const wrapperEl = mountComposerWithRecords([
      baseRecord({ subagentId: SUB_ID, status: 'running' }),
      baseRecord({ subagentId: SUB_ID_2, status: 'idle' }),
    ])
    await flushPromises()
    wrapperEl.findComponent(ComposerInputMock).vm.$emit('input', 'msg-from-A')
    await nextTick()
    wrapperEl.findComponent(ComposerInputMock).vm.$emit('keydown', new KeyboardEvent('keydown', { key: 'Enter' }))
    await flushPromises()
    expect(subagentActionMock).toHaveBeenCalledTimes(1)

    await wrapperEl.setProps({ sessionId: VID_2 })
    await flushPromises()
    lastSetText.value = null
    rejectSend(new Error('rpc failed'))
    await flushPromises()
    // 失败回滚不得触碰当前会话（B）的输入区
    expect(lastSetText.value).toBeNull()
    // 发起会话（A）的草稿分区写入失败消息（由草稿分区恢复，不依赖输入区）
    expect(useComposerDraftsStore().getDraft(VID)).toEqual([{ type: 'text', text: 'msg-from-A' }])
    // 发起会话（A）的草稿分区保留失败消息，切回 A 时恢复
    await wrapperEl.setProps({ sessionId: VID })
    await flushPromises()
    expect(lastSetText.value).toBe('msg-from-A')
  })

  it('A 发送挂起期间切走再切回：A 的 spinner/disabled 按身份保持（回执落定前不误解锁）', async () => {
    let resolveSend: () => void = () => {}
    subagentActionMock.mockImplementation(() => new Promise<void>((resolve) => { resolveSend = resolve }))
    const wrapperEl = mountComposerWithRecords([baseRecord({ subagentId: SUB_ID, status: 'idle' })])
    await flushPromises()
    wrapperEl.findComponent(ComposerInputMock).vm.$emit('input', 'msg-from-A')
    await nextTick()
    wrapperEl.findComponent(ComposerInputMock).vm.$emit('keydown', new KeyboardEvent('keydown', { key: 'Enter' }))
    await flushPromises()

    await wrapperEl.setProps({ sessionId: VID_2 })
    await flushPromises()
    await wrapperEl.setProps({ sessionId: VID })
    await flushPromises()
    expect(wrapperEl.find('.animate-loader-spin').exists()).toBe(true)

    resolveSend()
    await flushPromises()
    expect(wrapperEl.find('.animate-loader-spin').exists()).toBe(false)
  })
})

describe('composerDrafts store：清空草稿后同会话仍可保存（R2-1 失败回滚写分区的前置）', () => {
  it('deleteDraft（发送清草稿）后 saveDraft / getDraft 仍生效', () => {
    const drafts = useComposerDraftsStore()
    drafts.saveDraft(VID, [{ type: 'text', text: 'before-send' }])
    expect(drafts.getDraft(VID)).toEqual([{ type: 'text', text: 'before-send' }])
    drafts.deleteDraft(VID)
    expect(drafts.getDraft(VID)).toEqual([])
    drafts.saveDraft(VID, [{ type: 'text', text: 'after-send' }])
    expect(drafts.getDraft(VID)).toEqual([{ type: 'text', text: 'after-send' }])
  })
})
