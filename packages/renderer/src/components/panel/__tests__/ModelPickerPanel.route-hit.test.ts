// @vitest-environment happy-dom

/**
 * ModelPickerPanel 路由行「此刻命中端点」呈现测试（provider-aggregation M3 命中端点展示，
 * 终态同步 F1-31 落地锁定）：行尾路由徽标三态——命中（routeHitNow）/ 无命中（routeNoHitNow）/
 * 数据未到位（routeBadge 原样）。数据求值半边在 model-picker-data（#94 缓存 + evaluateRouteAt），
 * 本文件只锁定呈现映射（模板三元），不 mock @/api（本组件不感知数据来源）。
 *
 * 文案口径（dmg-r1-1）：routeHitNow 是**条件命中**口径（时间窗 × 额度），不含 burnt 软避让——
 * pi 侧选择层重排的状态在 pi session 的 virtual-model-state、renderer 无通道可见，burn 存活期
 * 徽标可能与实际路由端点不一致。故本文件的 i18n mock 与断言随双语文案同步为「条件命中 →」。
 */
import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import ModelPickerPanel from '../ModelPickerPanel.vue'

const i18n = createI18n({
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
    global: { plugins: [i18n] },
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
