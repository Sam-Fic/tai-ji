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
        ModelSelectPopover: { template: '<div><slot name="trigger" /></div>' },
        PopoverTrigger: { template: '<div><slot /></div>' },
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

describe('ProviderRowCard 方案 A 单行极简直观契约', () => {
  it('去 7px 状态点；默认词为「默认」短文字；默认 API Key 不显示认证注记；收起不渲染删除钮、展开底部渲染', () => {
    const w = mountRow({
      isDefault: true,
      provider: makeProvider({ kind: 'custom', apiKeySet: true, authMethod: 'api_key', enabled: false }),
    })
    expect(w.html()).not.toContain('size-[7px]')
    expect(w.get('[data-testid="provider-default-pill"]').text()).toBe('默认')
    expect(w.find('[data-testid="provider-auth-badge"]').exists()).toBe(false)
    expect(w.find('[data-testid="provider-delete-btn"]').exists()).toBe(false)

    const wExp = mountRow({ expanded: true, provider: makeProvider({ kind: 'custom' }) })
    const del = wExp.get('[data-testid="provider-delete-btn"]')
    expect(del.attributes('title')).toBe('删除供应商')
  })

  it('OAuth 显示无底色「OAuth」短文字，未配置 Key 显示 warn「缺密钥」', () => {
    const wO = mountRow({ provider: makeProvider({ authMethod: 'oauth', apiKeySet: false }) })
    const bO = wO.get('[data-testid="provider-auth-badge"]')
    expect(bO.text()).toBe('OAuth')
    expect(bO.classes()).not.toContain('rounded-full')

    const wK = mountRow({ provider: makeProvider({ authMethod: 'api_key', apiKeySet: false }) })
    expect(wK.get('[data-testid="provider-auth-badge"]').text()).toBe('缺密钥')
  })

  it('成功 notice 内联在行头 meta 组（无行底第二行），失败在下方单行且「重试」再次发出 refresh-models', async () => {
    const wN = mountRow({ modelRefresh: { notice: '新增 2 个模型' } })
    const notice = wN.get('[data-testid="provider-models-refresh-feedback"]')
    expect(notice.attributes('data-state')).toBe('notice')
    // notice 位于含最后刷新时间的同一行容器内（不另起行底反馈条）
    expect(notice.element.parentElement?.querySelector('[data-testid="provider-models-refreshed-at"]')).not.toBeNull()

    const wE = mountRow({ modelRefresh: { error: 'HTTP 401：API Key 无效' } })
    const err = wE.get('[data-testid="provider-models-refresh-feedback"]')
    expect(err.attributes('data-state')).toBe('error')
    await wE.get('[data-testid="provider-models-refresh-retry"]').trigger('click')
    expect(wE.emitted('refresh-models')).toEqual([[makeProvider().id]])
  })
})
