/**
 * RunModelControls mock 型单测（overlay v2 实例页第二行，spec-v2 §4.7/§4.8，G7/G8）。
 *
 * 组件定位 = 触发器/弹层呈现（显示态派生与切换编排全部在 useRunModelThinking——其纯派生
 * 函数族与 selectModel·selectThinking 编排已由 workflow-viz-overlay-derivation.test.ts 覆盖）。
 * 本文件 mock 编排层驱动组件，只测呈现契约与回调转发：
 * - 模型触发器四态：label + chevron / 「用户覆盖中」badge / switching（spinner + disabled，
 *   per-run 单飞锁投影）/ label 未就绪 placeholder；终局 run（done）两触发器 disabled +
 *   title 注明（interrupted 非终局可切）；
 * - 模型弹层：ModelPickerPanel 全 props 复用（选中双匹配 = selectedBare + providerId、
 *   defaultModel、hasCandidates、hoverSelect 显式 false——run 级跨成员聚合 RPC 是 click
 *   选择）+ 点击行上抛 { id, providerId } 载荷；
 * - 思考触发器/弹层：档位文案（getDisplayLabel；on/off 体系 high 显示「开」）、无事实
 *   placeholder、档位列表（supportedLevels 归一集）+ 当前行对勾 + 生效时机脚注、点击档位
 *   上抛 option。
 *
 * mock 策略：run-model-thinking 编排返回值 = vi.hoisted 可变状态（每用例重置）；popover
 * 壳透传（Content 常显——弹层开合互斥属编排层，不在此测）；vue-i18n key 直通；@lucide/vue
 * 渲染为 data-icon span（spinner/brain/对勾精确定位）。零真实 fs/进程/网络。
 *
 * 运行：cd packages/renderer && npx vitest run src/components/panel/workflow-viz/overlay/model/__tests__/run-model-controls.test.ts
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { computed, defineComponent, h } from 'vue'
import RunModelControls from '../RunModelControls.vue'
import ModelPickerPanel, { type ModelPickerGroup } from '@/components/panel/ModelPickerPanel.vue'
import type { ThinkingLevelOption } from '@/components/panel/thinking-levels'
import { THINKING_LEVELS } from '@/components/panel/thinking-levels'
import type { ProviderId } from '@taiji/shared'

// ── mock：编排层（组件唯一数据面——hoisted 可变状态，每用例 reset 重置）────────────

const orch = vi.hoisted(() => {
  return {
    modelDisplay: { label: undefined as string | undefined, overridden: false },
    thinking: {
      value: undefined as string | undefined,
      key: undefined as string | undefined,
      options: [] as Array<{ level: string; label: string; labelKey: string; en: string; available: boolean }>,
    },
    levelMap: undefined as Record<string, string | null> | undefined,
    modelSwitching: false,
    thinkingSwitching: false,
    terminal: false,
    modelOpen: false,
    thinkingOpen: false,
    hasAnyModel: true,
    pickerGroups: [] as ModelPickerGroup[],
    defaultModel: undefined as string | undefined,
    selectModel: vi.fn(),
    selectThinking: vi.fn(),
  }
})

function resetOrch(): void {
  orch.modelDisplay = { label: 'prov-a/model-x', overridden: false }
  orch.thinking = { value: 'high', key: 'high', options: defaultThinkingOptions() }
  orch.levelMap = { low: 'low', medium: 'medium', high: 'xhigh' }
  orch.modelSwitching = false
  orch.thinkingSwitching = false
  orch.terminal = false
  orch.modelOpen = false
  orch.thinkingOpen = false
  orch.hasAnyModel = true
  orch.pickerGroups = defaultPickerGroups()
  orch.defaultModel = undefined
  orch.selectModel = vi.fn()
  orch.selectThinking = vi.fn()
}

function defaultThinkingOptions(): ThinkingLevelOption[] {
  return THINKING_LEVELS.filter((o) => ['off', 'medium', 'high'].includes(o.level)).map((o) => ({ ...o }))
}

function defaultPickerGroups(): ModelPickerGroup[] {
  return [
    {
      provider: 'Provider A',
      providerId: 'prov-a' as ProviderId,
      models: [{ id: 'model-x', name: 'Model X' }, { id: 'model-z' }],
    },
    {
      provider: 'Provider B',
      providerId: 'prov-b' as ProviderId,
      models: [{ id: 'model-b', name: 'Model B' }],
    },
  ]
}

vi.mock('../run-model-thinking', () => ({
  useRunModelThinking: () => ({
    modelDisplay: computed(() => orch.modelDisplay),
    thinking: computed(() => orch.thinking),
    levelMap: computed(() => orch.levelMap),
    modelSwitching: computed(() => orch.modelSwitching),
    thinkingSwitching: computed(() => orch.thinkingSwitching),
    terminal: computed(() => orch.terminal),
    modelOpen: computed({
      get: () => orch.modelOpen,
      set: (v: boolean) => {
        orch.modelOpen = v
      },
    }),
    thinkingOpen: computed({
      get: () => orch.thinkingOpen,
      set: (v: boolean) => {
        orch.thinkingOpen = v
      },
    }),
    hasAnyModel: computed(() => orch.hasAnyModel),
    pickerGroups: computed(() => orch.pickerGroups),
    defaultModel: computed(() => orch.defaultModel),
    selectModel: orch.selectModel,
    selectThinking: orch.selectThinking,
  }),
}))

// ── mock：i18n（key 直通形态断言，instance-header 同款）──────────────────────────

vi.mock('vue-i18n', async (importOriginal) => {
  const actual = await importOriginal<typeof import('vue-i18n')>()
  return { ...actual, useI18n: () => ({ t: (key: string) => key }) }
})

// 图标不 mock：@lucide/vue 真实渲染（svg class lucide-<name-kebab>，tray-widget 先例）；
// 整模块不可 mock——渲染链经 @taiji/ui ui-slim（Turn→UserBubble→slash-icons）拉入全部图标
// 导出，逐个枚举必漏。

// ── mock：popover 壳（Trigger 透传 attrs、Content 常显——开合互斥属编排层）─────────

vi.mock('@/components/ui/popover', () => ({
  Popover: defineComponent({
    name: 'PopoverStub',
    setup: (_, { slots }) => () => h('div', slots.default?.()),
  }),
  PopoverTrigger: defineComponent({
    name: 'PopoverTriggerStub',
    inheritAttrs: false,
    setup: (_, { attrs, slots }) => () => h('button', attrs, slots.default?.()),
  }),
  PopoverContent: defineComponent({
    name: 'PopoverContentStub',
    inheritAttrs: false,
    setup: (_, { attrs, slots }) => () => h('div', attrs, slots.default?.()),
  }),
}))

beforeEach(() => {
  resetOrch()
})

function mountControls() {
  return mount(RunModelControls, { props: { runId: 'wf-1', sessionId: 'sid-1' } })
}

describe('模型触发器四态（spec §4.7）', () => {
  it('正常态：label 渲染 + 可点 + title=切换文案；无 badge / 无 spinner', () => {
    const wrapper = mountControls()
    const trigger = wrapper.find('[data-testid="model-trigger"]')
    expect(trigger.exists()).toBe(true)
    expect(trigger.attributes('disabled')).toBeUndefined()
    expect(trigger.attributes('title')).toBe('panel.modelSelect.switchModel')
    expect(trigger.text()).toContain('prov-a/model-x')
    expect(trigger.find('svg.lucide-loader-circle').exists()).toBe(false)
    expect(wrapper.find('[data-testid="model-trigger-badge"]').exists()).toBe(false)
  })

  it('覆盖态：「用户覆盖中」badge 呈现（覆盖意图已受理）', () => {
    orch.modelDisplay = { label: 'prov-a/model-x', overridden: true }
    const wrapper = mountControls()
    const badge = wrapper.find('[data-testid="model-trigger-badge"]')
    expect(badge.exists()).toBe(true)
    expect(badge.text()).toBe('panel.sideDrawer.subagentOverrideBadge')
  })

  it('label 未就绪：placeholder 文案 + 面板选中态清空（selectedBare=\'\' / providerId undefined）', () => {
    orch.modelDisplay = { label: undefined, overridden: false }
    const wrapper = mountControls()
    const trigger = wrapper.find('[data-testid="model-trigger"]')
    expect(trigger.text()).toContain('panel.modelSelect.placeholder')

    const panel = wrapper.findComponent(ModelPickerPanel)
    expect(panel.props('modelValue')).toBe('')
    expect(panel.props('modelValueProviderId')).toBeUndefined()
  })

  it('switching 态：spinner 替代 label（per-run 单飞锁）+ 触发器 disabled', () => {
    orch.modelSwitching = true
    const wrapper = mountControls()
    const trigger = wrapper.find('[data-testid="model-trigger"]')
    expect(trigger.attributes('disabled')).toBeDefined()
    expect(trigger.find('svg.lucide-loader-circle').exists()).toBe(true)
    expect(trigger.find('span.font-mono').exists()).toBe(false)
  })

  it('终局 run（done）：两触发器 disabled + title 注明终局（interrupted 非终局不落此态）', () => {
    orch.terminal = true
    const wrapper = mountControls()
    const modelTrigger = wrapper.find('[data-testid="model-trigger"]')
    expect(modelTrigger.attributes('disabled')).toBeDefined()
    expect(modelTrigger.attributes('title')).toBe('panel.workflowViz.modelTerminalTitle')
    const thinkingTrigger = wrapper.find('[data-testid="thinking-trigger"]')
    expect(thinkingTrigger.attributes('disabled')).toBeDefined()
    expect(thinkingTrigger.attributes('title')).toBe('panel.workflowViz.thinkingTerminalTitle')
  })
})

describe('模型弹层：ModelPickerPanel 全 props 复用 + click 选择转发', () => {
  it('props 复用契约：groups/选中双匹配/defaultModel/hasCandidates 直传；hoverSelect 显式 false（run 级 click 选择）', () => {
    orch.defaultModel = 'prov-b/model-b'
    const wrapper = mountControls()
    const panel = wrapper.findComponent(ModelPickerPanel)
    expect(panel.props('groups')).toEqual(defaultPickerGroups())
    expect(panel.props('modelValue')).toBe('model-x')
    expect(panel.props('modelValueProviderId')).toBe('prov-a')
    expect(panel.props('defaultModel')).toBe('prov-b/model-b')
    expect(panel.props('hasCandidates')).toBe(true)
    expect(panel.props('hoverSelect')).toBe(false)
  })

  it('点击面板模型行：selectModel 收到 { id, providerId } 载荷（provider 归属随组上行）', async () => {
    const wrapper = mountControls()
    await wrapper.find('[data-testid="model-picker-item-model-b"]').trigger('click')
    expect(orch.selectModel).toHaveBeenCalledTimes(1)
    expect(orch.selectModel).toHaveBeenCalledWith({ id: 'model-b', providerId: 'prov-b' })
  })

  it('hasAnyModel=false：hasCandidates 透传 false（面板自行呈现无候选空态）', () => {
    orch.hasAnyModel = false
    const wrapper = mountControls()
    expect(wrapper.findComponent(ModelPickerPanel).props('hasCandidates')).toBe(false)
  })
})

describe('思考触发器（spec §4.8）', () => {
  it('有档位事实：档位文案走 getDisplayLabel（普通体系 = labelKey 翻译）', () => {
    orch.thinking = { value: 'high', key: 'medium', options: defaultThinkingOptions() }
    const wrapper = mountControls()
    const mediumKey = THINKING_LEVELS.find((o) => o.level === 'medium')!.labelKey
    expect(wrapper.find('[data-testid="thinking-trigger"]').text()).toContain(mediumKey)
  })

  it('on/off 体系：key=high 显示「开」（composable.thinkingLevel.on）', () => {
    orch.levelMap = { high: 'xhigh', off: 'off' }
    const wrapper = mountControls()
    expect(wrapper.find('[data-testid="thinking-trigger"]').text()).toContain('composable.thinkingLevel.on')
  })

  it('无档位事实：placeholder 文案（UI 跟随事实，不虚构档位）', () => {
    orch.thinking = { value: undefined, key: undefined, options: defaultThinkingOptions() }
    const wrapper = mountControls()
    expect(wrapper.find('[data-testid="thinking-trigger"]').text()).toContain('panel.thinkingLevel.placeholder')
  })

  it('switching 态：spinner 替代 brain 图标 + 触发器 disabled', () => {
    orch.thinkingSwitching = true
    const wrapper = mountControls()
    const trigger = wrapper.find('[data-testid="thinking-trigger"]')
    expect(trigger.attributes('disabled')).toBeDefined()
    expect(trigger.find('svg.lucide-loader-circle').exists()).toBe(true)
    expect(trigger.find('svg.lucide-brain').exists()).toBe(false)
  })

  it('非 switching：brain 图标在场（--reasoning 色）', () => {
    const wrapper = mountControls()
    expect(wrapper.find('[data-testid="thinking-trigger"] svg.lucide-brain').exists()).toBe(true)
  })
})

describe('思考弹层：档位列表 + 选中对勾 + 生效时机脚注', () => {
  it('档位列表按 options 渲染；当前档行对勾可见（opacity-100）、他行隐藏（opacity-0）', () => {
    const wrapper = mountControls()
    const popover = wrapper.find('[data-testid="thinking-popover"]')
    const rows = popover.findAll('button')
    expect(rows.length).toBe(3)
    expect(popover.text()).toContain('composable.thinkingLevel.off')
    expect(popover.text()).toContain('composable.thinkingLevel.high')

    const checkOf = (row: ReturnType<typeof wrapper.find>) => row.find('svg.lucide-check')
    expect(checkOf(rows[2]).classes()).toContain('opacity-100') // key='high' → 第 3 行（off/medium/high 序）
    expect(checkOf(rows[0]).classes()).toContain('opacity-0')
    expect(checkOf(rows[1]).classes()).toContain('opacity-0')
  })

  it('点击档位行：selectThinking 收到该 option（click 选择，同档去重在编排层）', async () => {
    const wrapper = mountControls()
    const rows = wrapper.find('[data-testid="thinking-popover"]').findAll('button')
    await rows[0].trigger('click')
    expect(orch.selectThinking).toHaveBeenCalledTimes(1)
    const arg = orch.selectThinking.mock.calls[0][0] as ThinkingLevelOption
    expect(arg.level).toBe('off')
  })

  it('生效时机脚注呈现：run 级只进 override，不向在跑成员转发（spec §4.8 必须写明）', () => {
    const wrapper = mountControls()
    const note = wrapper.find('[data-testid="thinking-next-dispatch-note"]')
    expect(note.exists()).toBe(true)
    expect(note.text()).toBe('panel.workflowViz.thinkingNextDispatchNote')
  })
})
