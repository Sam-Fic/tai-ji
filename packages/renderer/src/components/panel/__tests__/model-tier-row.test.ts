/**
 * ModelTierRow 渲染测试（model-tiers F9/F15/E23，wave-2；B-3b / C-9 补充）。
 *
 * 锁四条用户可见行为（观察者形态 · DOM 断言）：
 * 1. F15「模型不可用」派生展示：tier.model 查目录不中 → 名字位 = 「模型不可用」（danger 色）
 *    + 配置值加注；命中 → 模型名 + 复合串。
 * 2. 行结构：档位名 / 行内模型按钮 / 行内思考按钮 / 删除钮的 testid 锚点与缺省档占位
 *    （thinkingLevel 缺省 = 「默认最高档」）。
 * 3. B-3b 不可用判定：providerId + id 精确匹配，无跨 provider 裸 id 回退
 *    （ghost/gpt-5 不因其他 provider 有 gpt-5 而显示可用）。
 * 4. C-9 换模型档位三分支（fix-r2B N3 后）：原档缺省 → patch 不带 thinkingLevel（保持缺省，
 *    跟随新模型最高档）；原档显式且新模型支持 → 按**新模型** map 重算 runtime value 写入
 *    （carried = UI key 语义，跨 map 不漂移）；原档显式且新模型不支持（含跨体系不可映射）→
 *    patch 钳制写入新模型最高档 runtime value。
 *
 * mock 策略：@taiji/core getSettingsStore 打桩（providers + models 目录反查面），
 * useModelPickerData / ModelPickerPanel 真实使用（候选构建链与生产同源）。i18n 用全局实例
 * （zh-CN 默认，文案断言按 zh key 值）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ref } from 'vue'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import ModelPickerPanel from '../ModelPickerPanel.vue'

const settingsStoreState = {
  models: ref([]) as unknown as { value: Array<{ id: string; name: string; providerId: string; providerName?: string; thinkingLevelMap?: Record<string, string | null> }> },
  providers: ref([]) as unknown as { value: Array<{ id: string; name?: string; models: Array<{ id: string; thinkingLevelMap?: Record<string, string | null>; supportedLevels?: string[] }> }> },
  defaultModel: ref(''),
}

vi.mock('@taiji/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core')>()
  return {
    ...actual,
    getSettingsStore: () => settingsStoreState,
  }
})

const ModelTierRow = (await import('@/components/panel/ModelTierRow.vue')).default

/** 预置双 provider 目录（m1 带旧体系 map，providers/models 两侧同源；m2 为新模型，各分支测试覆写）。 */
function seedTwoProviders(): void {
  settingsStoreState.models.value = [
    { id: 'm1', name: 'Model One', providerId: 'prov-a', providerName: 'Provider A', thinkingLevelMap: { off: 'off', medium: 'medium', max: 'xhigh' } },
    { id: 'm2', name: 'Model Two', providerId: 'prov-b', providerName: 'Provider B' },
  ]
  settingsStoreState.providers.value = [
    { id: 'prov-a', name: 'Provider A', models: [{ id: 'm1', thinkingLevelMap: { off: 'off', medium: 'medium', max: 'xhigh' } }] },
    { id: 'prov-b', name: 'Provider B', models: [{ id: 'm2' }] },
  ]
}

/** 打开行内模型弹层并点选 prov-b/m2（嵌套 Popover portal 到 body，与思考钮同驱动方式）。 */
async function pickSecondModel(wrapper: { find: (sel: string) => { trigger: (e: string) => Promise<void> } }, tierId: string): Promise<void> {
  await wrapper.find(`[data-testid="tier-model-btn-${tierId}"]`).trigger('click')
  const item = document.body.querySelector(`[data-testid="tier-model-item-${tierId}-m2"]`) as HTMLButtonElement | null
  expect(item, 'model picker item prov-b/m2 should render in portal').not.toBeNull()
  item!.click()
  await Promise.resolve()
}

describe('ModelTierRow（F9/F15 行编辑器）', () => {
  beforeEach(() => {
    settingsStoreState.models.value = [
      { id: 'm1', name: 'Model One', providerId: 'prov-a' },
    ]
    settingsStoreState.providers.value = [
      { id: 'prov-a', models: [{ id: 'm1', thinkingLevelMap: undefined }] },
    ]
  })

  it('目录命中：模型按钮显模型名 + 复合串；思考钮显缺省占位；锚点齐全', () => {
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'prov-a/m1' } },
    })
    // 档位名 / 模型名（用户可见 DOM 断言）
    expect(wrapper.find('[data-testid="model-tier-row"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="tier-model-btn-fast"]').text()).toContain('Model One')
    expect(wrapper.find('[data-testid="tier-model-btn-fast"]').text()).toContain('prov-a/m1')
    expect(wrapper.text()).not.toContain('模型不可用')
    // 缺省档占位（thinkingLevel 缺省 = 派发时最高可用档）
    expect(wrapper.find('[data-testid="tier-level-btn-fast"]').text()).toContain('默认最高档')
    expect(wrapper.find('[data-testid="tier-del-fast"]').exists()).toBe(true)
  })

  it('目录外（F15/E23）：名字位 = 模型不可用（danger）+ 配置值加注', () => {
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'ghost', model: 'prov-gone/mx' } },
    })
    const modelBtn = wrapper.find('[data-testid="tier-model-btn-ghost"]')
    expect(modelBtn.text()).toContain('模型不可用')
    expect(modelBtn.text()).toContain('prov-gone/mx')
    expect(modelBtn.find('.text-danger').exists()).toBe(true)
    // 思考侧反查不中（provider 不在目录）→ 归一默认五档，缺省占位仍成立
    expect(wrapper.find('[data-testid="tier-level-btn-ghost"]').text()).toContain('默认最高档')
  })

  it('删除与行编辑上抛：del 点击 emit remove；行 update 事件透传 patch', async () => {
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'prov-a/m1' } },
      attachTo: document.body,
    })
    await wrapper.find('[data-testid="tier-del-fast"]').trigger('click')
    expect(wrapper.emitted('remove')).toHaveLength(1)
    // 行内思考选择上抛（ThinkingLevelList select → resolveThinkingValue 映射 → update patch）：
    // 列表在嵌套 Popover 内（portal 到 body，关闭时不渲染）→ 先点开思考钮再点 off 行
    await wrapper.find('[data-testid="tier-level-btn-fast"]').trigger('click')
    const offRow = document.body.querySelector('[data-testid="thinking-level-row-off"]') as HTMLButtonElement | null
    expect(offRow).not.toBeNull()
    offRow!.click()
    await Promise.resolve()
    expect(wrapper.emitted('update')?.[0]).toEqual([{ thinkingLevel: 'off' }])
    wrapper.unmount()
  })
})

describe('模型不可用判定（B-3b：无跨 provider 裸 id 回退）', () => {
  it('provider 段不在目录（ghost/gpt-5）：即使其他 provider 有同名裸 id，仍显模型不可用 + 配置值', () => {
    settingsStoreState.models.value = [
      { id: 'gpt-5', name: 'GPT-5', providerId: 'openai' },
    ]
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'ghost/gpt-5' } },
    })
    const modelBtn = wrapper.find('[data-testid="tier-model-btn-fast"]')
    expect(modelBtn.text()).toContain('模型不可用')
    expect(modelBtn.text()).toContain('ghost/gpt-5')
    // 不回退：裸 id 命中其他 provider 的行名不出现（目录里只有 openai/gpt-5）
    expect(modelBtn.text()).not.toContain('GPT-5')
    expect(modelBtn.find('.text-danger').exists()).toBe(true)
  })
})

describe('换模型档位三分支（C-9：undefined 保持 / 显式保留 / 钳制写入）', () => {
  it('① 原档缺省（undefined）：换模型 patch 只带 model，不写死钳制值（继续跟随新模型最高档）', async () => {
    seedTwoProviders()
    settingsStoreState.providers.value[1]!.models[0]!.supportedLevels = ['off', 'low', 'medium']
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'prov-a/m1' } },
    })
    await pickSecondModel(wrapper, 'fast')
    const patch = wrapper.emitted('update')?.[0]?.[0] as { model?: string; thinkingLevel?: string } | undefined
    expect(patch).toEqual({ model: 'prov-b/m2' })
    expect(Object.keys(patch!)).not.toContain('thinkingLevel')
    wrapper.unmount()
  })

  it('② 原档显式且新模型支持：按新模型 map 重算 runtime value 写入（carried = UI key 语义）', async () => {
    seedTwoProviders()
    settingsStoreState.providers.value[1]!.models[0]!.supportedLevels = ['off', 'low', 'medium', 'high']
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'prov-a/m1', thinkingLevel: 'medium' } },
    })
    await pickSecondModel(wrapper, 'fast')
    // m2 无 map（all-levels）→ 重算结果 = key 自身 'medium'
    expect(wrapper.emitted('update')?.[0]).toEqual([{ model: 'prov-b/m2', thinkingLevel: 'medium' }])
    wrapper.unmount()
  })

  it('② 跨 map 重算（sonnet minimal → inkling）：旧 runtime 反查 UI key 后按新模型 map 取值，不保留旧值', async () => {
    seedTwoProviders()
    // 旧模型 = sonnet 形态：minimal → 'low'；新模型 = inkling 形态：minimal → 'minimal'
    // （map 双侧同源覆写：providers 是换模型重算源，models 目录是旧 runtime 反查源）
    const sonnetMap = { off: 'off', minimal: 'low', medium: 'medium', max: 'max' }
    settingsStoreState.providers.value[0]!.models[0]!.thinkingLevelMap = sonnetMap
    settingsStoreState.models.value[0]!.thinkingLevelMap = sonnetMap
    const inklingMap = { off: 'off', minimal: 'minimal', medium: 'medium', high: 'high' }
    settingsStoreState.providers.value[1]!.models[0]!.thinkingLevelMap = inklingMap
    settingsStoreState.providers.value[1]!.models[0]!.supportedLevels = ['off', 'minimal', 'medium', 'high']
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'prov-a/m1', thinkingLevel: 'low' } },
    })
    await pickSecondModel(wrapper, 'fast')
    // 用户原选「极简」：旧 runtime 'low' 反查 UI key 'minimal' ∈ 新模型可用集 → 按新 map
    // 重算为 'minimal'；若保留旧值 'low' 则 UI 反查漂移成「低」（N3 缺陷形态）
    expect(wrapper.emitted('update')?.[0]).toEqual([{ model: 'prov-b/m2', thinkingLevel: 'minimal' }])
    wrapper.unmount()
  })

  it('③ 原档显式且新模型不支持：钳制写入新模型最高档 runtime value', async () => {
    seedTwoProviders()
    settingsStoreState.providers.value[1]!.models[0]!.supportedLevels = ['off', 'low', 'medium']
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'prov-a/m1', thinkingLevel: 'xhigh' } },
    })
    await pickSecondModel(wrapper, 'fast')
    // 旧 map max→xhigh 反查 UI key 'max'，新模型可用集不含 → 钳到最高档 medium（m2 无 map，value = key）
    expect(wrapper.emitted('update')?.[0]).toEqual([{ model: 'prov-b/m2', thinkingLevel: 'medium' }])
    wrapper.unmount()
  })

  it('③ 跨体系不可映射（旧 runtime value 无法反查 UI key）：归钳制，不保留原值', async () => {
    seedTwoProviders()
    settingsStoreState.providers.value[1]!.models[0]!.supportedLevels = ['off', 'low', 'medium', 'high']
    const wrapper = mount(ModelTierRow, {
      props: { tier: { id: 'fast', model: 'prov-a/m1', thinkingLevel: 'deep-think' } },
    })
    await pickSecondModel(wrapper, 'fast')
    expect(wrapper.emitted('update')?.[0]).toEqual([{ model: 'prov-b/m2', thinkingLevel: 'high' }])
    wrapper.unmount()
  })
})

// ═════════ 来源节：ModelPickerPanel.route-hit（provider-aggregation M3 呈现面并入）═════════
// 路由行「此刻命中端点」呈现测试（provider-aggregation M3 命中端点展示，终态同步
// F1-31 落地锁定）+ 同名分组全渲染（provider-instance-identity K6/K7）。本组件只锁
// 呈现映射（模板三元），不 mock @/api（组件不感知数据来源）；数据求值半边在
// model-picker-data.route-hit-projection.test.ts。本文件级 '@taiji/core' partial mock
// 对本节无影响（ModelPickerPanel 不触 getSettingsStore，groups 走 props）。

// 文案口径（dmg-r1-1）：routeHitNow 是**条件命中**口径（时间窗 × 额度），不含 burnt
// 软避让——pi 侧选择层重排的状态在 pi session 的 virtual-model-state、renderer 无通道
// 可见，burn 存活期徽标可能与实际路由端点不一致。故 i18n mock 与断言随双语文案同步为
// 「条件命中 →」。
const pickerI18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  messages: {
    'zh-CN': {
      panel: {
        modelSelect: {
          searchPlaceholder: '搜索模型…',
          noMatch: '无匹配模型',
          noModel: '无模型',
          defaultTag: '默认',
          routeGroupTitle: '模型路由',
          routeBadge: '路由',
          routeHitNow: '条件命中 → {name}',
          routeNoHitNow: '路由 · 此刻无命中',
        },
      },
    },
  },
})

function mountPanel(groups: unknown): ReturnType<typeof mount> {
  return mount(ModelPickerPanel, {
    props: { groups } as never,
    global: { plugins: [pickerI18n] },
  })
}

function routeBadgeText(wrapper: ReturnType<typeof mount>): string {
  return wrapper.find('[data-testid="model-picker-route-badge"]').text()
}

describe('ModelPickerPanel 路由行命中端点呈现（M3，F1-31）', () => {
  it('hitEndpoint 为端点名 → 行尾「条件命中 → 端点名」', () => {
    const wrapper = mountPanel([
      {
        provider: '模型路由',
        providerId: 'aggregation',
        aggregation: true,
        models: [{ id: 'work-route', name: '工作路由', hitEndpoint: '智谱 GLM' }],
      },
    ])
    expect(routeBadgeText(wrapper)).toBe('条件命中 → 智谱 GLM')
  })

  it('hitEndpoint 为 null（定义在但条件全不满足）→ 行尾「路由 · 此刻无命中」', () => {
    const wrapper = mountPanel([
      {
        provider: '模型路由',
        providerId: 'aggregation',
        aggregation: true,
        models: [{ id: 'night-route', name: '夜间路由', hitEndpoint: null }],
      },
    ])
    expect(routeBadgeText(wrapper)).toBe('路由 · 此刻无命中')
  })

  it('hitEndpoint 缺省（视图未到位/非路由行形态）→ 行尾「路由」原样', () => {
    const wrapper = mountPanel([
      {
        provider: '模型路由',
        providerId: 'aggregation',
        aggregation: true,
        models: [{ id: 'work-route', name: '工作路由' }],
      },
    ])
    expect(routeBadgeText(wrapper)).toBe('路由')
  })

  it('非聚合组行不渲染路由徽标', () => {
    const wrapper = mountPanel([
      {
        provider: '智谱',
        providerId: 'zhipu',
        models: [{ id: 'glm-5.3' }],
      },
    ])
    expect(wrapper.find('[data-testid="model-picker-route-badge"]').exists()).toBe(false)
  })
})

describe('同名分组全渲染（provider-instance-identity K6 分组 key + K7 testid）', () => {
  /** 同名消歧态（标签投影产出形态）：两组同名渠道各带自己的 id 后缀。 */
  const disambiguated = [
    {
      provider: 'Anthropic (anthropic)',
      providerId: 'anthropic',
      models: [{ id: 'claude-fable-5' }],
    },
    {
      provider: 'Anthropic (pinst-id-custom)',
      providerId: 'pinst-id-custom',
      models: [{ id: 'pinst-id-custom-model' }],
    },
  ]

  it('同名两组各自成组：标题按 data-provider-id 各恰 1 个、文本带 (id) 消歧、两组模型行都渲染', () => {
    const wrapper = mountPanel(disambiguated)
    const titles = wrapper.findAll('[data-testid="model-picker-group-title"]')
    expect(titles).toHaveLength(2)
    for (const [id, label] of [
      ['anthropic', 'Anthropic (anthropic)'],
      ['pinst-id-custom', 'Anthropic (pinst-id-custom)'],
    ] as const) {
      const perId = wrapper.findAll(
        `[data-testid="model-picker-group-title"][data-provider-id="${id}"]`,
      )
      expect(perId).toHaveLength(1)
      expect(perId[0].text()).toBe(label)
    }
    // key 不撞 → 两组模型行都渲染（同名 key 碰撞吞组的回归锁）
    expect(wrapper.find('[data-testid="model-picker-item-claude-fable-5"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="model-picker-item-pinst-id-custom-model"]').exists()).toBe(true)
  })

  it('标签未消歧的同名两组（provider 同串、providerId 不同）仍全渲染——分组 key 落 providerId 而非显示名', () => {
    const wrapper = mountPanel([
      { provider: 'Anthropic', providerId: 'anthropic', models: [{ id: 'm-a' }] },
      { provider: 'Anthropic', providerId: 'anthropic-2', models: [{ id: 'm-b' }] },
    ])
    expect(wrapper.findAll('[data-testid="model-picker-group-title"]')).toHaveLength(2)
    expect(wrapper.find('[data-testid="model-picker-item-m-a"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="model-picker-item-m-b"]').exists()).toBe(true)
  })

  it('无 providerId 的直挂组回落 provider 名作 key（|| 语义保留，ScheduleForm 形态不回归）', () => {
    const wrapper = mountPanel([
      { provider: 'faux', models: [{ id: 'faux-1' }] },
      { provider: '', models: [{ id: 'bare' }] },
    ])
    const titles = wrapper.findAll('[data-testid="model-picker-group-title"]')
    expect(titles).toHaveLength(1)
    expect(titles[0].text()).toBe('faux')
    // 直挂组无 providerId → data-provider-id 属性不渲染（K7 约定，真机选择器不误匹配）
    expect(titles[0].attributes('data-provider-id')).toBeUndefined()
    expect(wrapper.find('[data-testid="model-picker-item-bare"]').exists()).toBe(true)
  })
})
