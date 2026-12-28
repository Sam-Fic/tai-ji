/**
 * ProviderRowCard 方案 B 行头紧凑刷新组渲染单测（轻量挂载，无重组件子树）。
 * 断言：时间文案与 tooltip、按钮 click 上抛且不触发展开、loading disabled/spin、
 * error/notice 反馈条展示且失败不改写最后刷新时间、新建态不渲染。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import type { ProviderId, ProviderInfo } from '@taiji/shared'
import i18n from '@/i18n'
import ProviderRowCard from '../ProviderRowCard.vue'

function makeProvider(overrides: Partial<ProviderInfo> = {}): ProviderInfo {
  return {
    id: 'deepseek-2' as ProviderId,
    name: 'DeepSeek-2',
    kind: 'instance',
    instanceOf: 'deepseek' as ProviderId,
    apiKeySet: true,
    status: 'connected',
    enabled: true,
    models: [{ id: 'm1' }, { id: 'm2' }],
    ...overrides,
  }
}

const wrappers: Array<VueWrapper<unknown>> = []
function mountRow(props: Record<string, unknown> = {}): VueWrapper<unknown> {
  const w = mount(ProviderRowCard, {
    props: {
      provider: makeProvider(),
      isNew: false,
      expanded: false,
      dirty: false,
      isDefault: false,
      toggling: false,
      oauthSupported: false,
      ...props,
    },
    global: {
      plugins: [i18n],
      stubs: {
        ProviderEditBody: { template: '<div />' },
        Switch: { template: '<div />' },
        ModelSelectPopover: { template: '<div />' },
      },
    },
  }) as VueWrapper<unknown>
  wrappers.push(w)
  return w
}

afterEach(() => {
  while (wrappers.length > 0) wrappers.pop()?.unmount()
  vi.useRealTimers()
})

describe('ProviderRowCard 模型刷新紧凑组', () => {
  it('从未刷新显示「从未刷新」，点击刷新按钮上抛 refresh-models 且不触发名称展开 toggle', async () => {
    const w = mountRow()
    expect(w.get('[data-testid="provider-models-refreshed-at"]').text()).toBe('从未刷新')
    const btn = w.get('[data-testid="provider-refresh-models-btn"]')
    expect(btn.attributes('disabled')).toBeUndefined()
    await btn.trigger('click')
    expect(w.emitted('refresh-models')).toEqual([[makeProvider().id]])
    expect(w.emitted('toggle')).toBeUndefined()
  })

  it('modelCatalogRefreshedAt 格式化相对时间并在 tooltip 带精确时间；loading 时按钮禁用且图标旋转', () => {
    vi.useFakeTimers()
    const ts = new Date(2026, 11, 20, 10, 0, 0).getTime()
    vi.setSystemTime(ts + 10 * 60_000)
    const w = mountRow({
      provider: makeProvider({ modelCatalogRefreshedAt: ts }),
      modelRefresh: { loading: true },
    })
    const timeEl = w.get('[data-testid="provider-models-refreshed-at"]')
    expect(timeEl.text()).toBe('10 分钟前')
    expect(timeEl.attributes('title')).toContain('2026-12-20 10:00:00')
    const btn = w.get('[data-testid="provider-refresh-models-btn"]')
    expect(btn.attributes('disabled')).toBeDefined()
    expect(btn.find('svg.animate-spin').exists()).toBe(true)
  })

  it('失败反馈条展示 error 且保留原最后刷新时间文案；成功 notice 用 notice 态呈现', () => {
    const ts = new Date(2026, 11, 20, 9, 0, 0).getTime()
    vi.useFakeTimers()
    vi.setSystemTime(ts + 15 * 60_000)
    const w = mountRow({
      provider: makeProvider({ modelCatalogRefreshedAt: ts }),
      modelRefresh: { loading: false, error: 'HTTP 401：API Key 无效' },
    })
    const fb = w.get('[data-testid="provider-models-refresh-feedback"]')
    expect(fb.attributes('data-state')).toBe('error')
    expect(fb.text()).toContain('HTTP 401')
    expect(w.get('[data-testid="provider-models-refreshed-at"]').text()).toBe('15 分钟前')

    const w2 = mountRow({ modelRefresh: { loading: false, notice: '新增 2 个模型' } })
    expect(w2.get('[data-testid="provider-models-refresh-feedback"]').attributes('data-state')).toBe('notice')
  })

  it('isNew 新建合成行不渲染刷新按钮与最后刷新时间', () => {
    const w = mountRow({ isNew: true })
    expect(w.find('[data-testid="provider-refresh-models-btn"]').exists()).toBe(false)
    expect(w.find('[data-testid="provider-models-refreshed-at"]').exists()).toBe(false)
  })
})
