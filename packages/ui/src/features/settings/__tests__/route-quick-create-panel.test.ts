/**
 * RouteQuickCreatePanel 组件挂载测试（RX-02：非字符串 name 的读侧防御）。
 *
 * 背景：F-G2-1 修复只在标签原语归一（非字符串 name → 标签回落 id），读侧仍把畸形 name
 * 原样透传进 ProviderInfo.name。不走标签、直接读原始 name 的两个消费点——搜索筛词
 * provider.name.toLowerCase() 与头像首字符取值——修复前一条坏条目在列时输入任意筛词即
 * TypeError（渲染报错）。防御采用 String() 归一：筛词仍匹配原始 name/id（语义不变），
 * 仅防崩。
 *
 * 覆盖验收：
 * ① 畸形 name 行正常渲染：不抛、行名 = 标签 = id（标签原语单点回落）；
 * ② 输入任意筛词不抛，坏行按 id 可搜到（非字符串 name 不参与筛词，id 匹配语义保留）；
 * ③ 对照组：正常 name 行按 name 可搜到（归一不改变既有筛词语义）；
 * ④ 全不命中 → 筛选空态正常渲染。
 *
 * 运行：cd packages/ui && TAIJI_TEST_DOMAIN=settings npx vitest run
 *   src/features/settings/__tests__/route-quick-create-panel.test.ts（登记在 domain-map.json
 *   settings 域，默认档被排除）
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mount, flushPromises, enableAutoUnmount } from '@vue/test-utils'
import type { ProviderInfo } from '@taiji/shared'
import RouteQuickCreatePanel from '../provider/RouteQuickCreatePanel.vue'

enableAutoUnmount(afterEach)

/** 非字符串 name（读侧畸形透传形态：custom 条目 config.name 为对象 / catalog override name 为数字）。 */
const EVIL_NAME = { evil: 1 } as unknown as string

function providerOf(id: string, name: string, models: { id: string; name: string }[]): ProviderInfo {
  return {
    id: id as ProviderInfo['id'],
    name,
    apiKeySet: true,
    status: 'connected',
    enabled: true,
    models,
    kind: 'custom',
  }
}

const PROVIDERS: ProviderInfo[] = [
  { ...providerOf('evil-provider', EVIL_NAME, [{ id: 'evil-model', name: 'Evil Model' }]) },
  providerOf('good-provider', 'Good Provider', [{ id: 'good-model', name: 'Good Model' }]),
]

function mountPanel(providers: ProviderInfo[] = PROVIDERS) {
  return mount(RouteQuickCreatePanel, { props: { providers } })
}

/** 可见渠道行的 id 清单（data-provider-id 在渠道分组容器上）。 */
function visibleProviderIds(wrapper: ReturnType<typeof mountPanel>): string[] {
  return wrapper.findAll('[data-testid="route-quick-provider-list"] [data-provider-id]')
    .map(row => row.attributes('data-provider-id') ?? '')
}

describe('RouteQuickCreatePanel：非字符串 name 防御（RX-02 / F-G2-1 同构漏口）', () => {
  it('畸形 name 行正常渲染：不抛、行名 = 标签 = id（标签原语回落）、头像取值不抛', () => {
    const wrapper = mountPanel()
    const ids = visibleProviderIds(wrapper)
    expect(ids).toContain('evil-provider')
    expect(ids).toContain('good-provider')
    // 行名经标签单点（非字符串 name → 标签 = id）；若归一缺失，String() 前的原始对象
    // 会渲染出 '[object Object]' 或头像取值抛 TypeError 致整列表渲染失败
    const rowText = wrapper.find('[data-provider-id="evil-provider"]').text()
    expect(rowText).toContain('evil-provider')
    expect(rowText).not.toContain('[object')
  })

  it('输入筛词不抛；坏行按 id 可搜到（id 匹配语义保留）；对照行按 name 可搜到', async () => {
    const wrapper = mountPanel()
    const filterInput = wrapper.find('[data-testid="route-quick-filter"]')

    // 修复前：任何非空筛词对坏行执行 provider.name.toLowerCase() → TypeError
    await filterInput.setValue('evil-provider')
    await flushPromises()
    expect(visibleProviderIds(wrapper)).toEqual(['evil-provider'])

    // 对照：正常 name 行按 name 可搜到（String() 归一不改变既有筛词语义）
    await filterInput.setValue('good prov')
    await flushPromises()
    expect(visibleProviderIds(wrapper)).toEqual(['good-provider'])
  })

  it('筛词按模型名命中坏行同样不抛；全不命中 → 筛选空态正常渲染', async () => {
    const wrapper = mountPanel()
    const filterInput = wrapper.find('[data-testid="route-quick-filter"]')

    await filterInput.setValue('evil-model')
    await flushPromises()
    expect(visibleProviderIds(wrapper)).toEqual(['evil-provider'])

    await filterInput.setValue('zzz-no-match')
    await flushPromises()
    expect(wrapper.find('[data-testid="route-quick-filter-empty"]').exists()).toBe(true)
    expect(visibleProviderIds(wrapper)).toEqual([])
  })

  it('模型级 name 非字符串（RX2-03 同形漏口）：筛词不抛，坏行按 id 与 String 化 name 可搜到', async () => {
    // 模型级 name 与 provider 级 name 走同一条读侧透传链（models.json models[].name 原样透传），
    // 同一条 filter 表达式内 (m.name ?? '').toLowerCase() 对 number 直调字符串方法 → TypeError。
    // 修复 = 与 provider.name 同款 String() 归一（同一表达式内一种归一形态）。
    const wrapper = mountPanel([
      providerOf('m-evil-provider', 'M Evil Provider', [{ id: 'm-evil-model', name: 123 as unknown as string }]),
      providerOf('m-good-provider', 'M Good Provider', [{ id: 'm-good-model', name: 'M Good Model' }]),
    ])
    const filterInput = wrapper.find('[data-testid="route-quick-filter"]')

    // 筛词命中好行前会先对坏行模型执行谓词：修复前此处即抛
    await filterInput.setValue('m-good-model')
    await flushPromises()
    expect(visibleProviderIds(wrapper)).toEqual(['m-good-provider'])

    // 坏行按模型 id 可搜到（id 匹配语义保留）
    await filterInput.setValue('m-evil-model')
    await flushPromises()
    expect(visibleProviderIds(wrapper)).toEqual(['m-evil-provider'])

    // 非字符串 name 以 String() 形态参与筛词（number → '123' 可命中；与 provider 级同语义）
    await filterInput.setValue('123')
    await flushPromises()
    expect(visibleProviderIds(wrapper)).toEqual(['m-evil-provider'])
  })
})
