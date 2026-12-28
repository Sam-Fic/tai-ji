/**
 * Provider 手动模型刷新行功能单测并簇（时间格式化纯函数 + useProviderModelRefresh composable + ProviderRowCard 行头刷新组）。
 * composable 经 provideSettingsTransport seam 注入 transport 桩（不 vi.mock 门面）；行组件轻量挂载（无重组件子树）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent } from 'vue'
import { provideSettingsTransport } from '@taiji/core'
import type { ProviderId, ProviderInfo, ProviderModelRefreshReply } from '@taiji/shared'
import i18n from '@/i18n'
import { makeSettingsTransportStub } from '@/__tests__/helpers/settings-transport-stub'
import { useToast } from '@/composables/useToast'
import { useProviderModelRefresh } from '@/composables/features/settings/useProviderModelRefresh'
import ProviderRowCard from '../ProviderRowCard.vue'
import { formatModelCatalogRefreshedAt, formatModelRefreshFullTime } from '../model-refresh-time'

const wrappers: Array<VueWrapper<unknown>> = []

beforeEach(() => {
  i18n.global.locale.value = 'zh-CN'
  useToast().toasts.value = []
})

afterEach(() => {
  while (wrappers.length > 0) wrappers.pop()?.unmount()
  vi.useRealTimers()
})

const labels: Record<string, string> = {
  'settings.provider.lastRefreshNever': '从未刷新',
  'settings.provider.lastRefreshJustNow': '刚刚',
  'settings.provider.lastRefreshMinutesAgo': '{n} 分钟前',
  'settings.provider.lastRefreshToday': '今天 {time}',
  'settings.provider.lastRefreshYesterday': '昨天 {time}',
}
const formatLabel = (key: string, named?: Record<string, string | number>): string => {
  const raw = labels[key] ?? key
  return raw.replace(/\{(\w+)\}/g, (_, k: string) => String(named?.[k] ?? ''))
}

// 本地时区构造（避免 UTC 字符串跨时区断言漂移）
const baseNow = new Date(2026, 11, 20, 15, 30, 45).getTime()

describe('formatModelCatalogRefreshedAt', () => {
  it('从未刷新（undefined）→ 从未刷新文案', () => {
    expect(formatModelCatalogRefreshedAt(undefined, baseNow, formatLabel)).toBe('从未刷新')
  })

  it('<45s 刚刚；45s~1h N 分钟前（下限 1 分钟）', () => {
    expect(formatModelCatalogRefreshedAt(baseNow - 20_000, baseNow, formatLabel)).toBe('刚刚')
    expect(formatModelCatalogRefreshedAt(baseNow - 50_000, baseNow, formatLabel)).toBe('1 分钟前')
    expect(formatModelCatalogRefreshedAt(baseNow - 12 * 60_000, baseNow, formatLabel)).toBe('12 分钟前')
  })

  it('当天超过 1h 显示「今天 HH:mm」，昨天显示「昨天 HH:mm」，更早显示 MM-DD HH:mm', () => {
    const todayMorning = new Date(2026, 11, 20, 8, 5, 0).getTime()
    expect(formatModelCatalogRefreshedAt(todayMorning, baseNow, formatLabel)).toBe('今天 08:05')

    const yesterday = new Date(2026, 11, 19, 22, 9, 0).getTime()
    expect(formatModelCatalogRefreshedAt(yesterday, baseNow, formatLabel)).toBe('昨天 22:09')

    const older = new Date(2026, 11, 3, 9, 8, 0).getTime()
    expect(formatModelCatalogRefreshedAt(older, baseNow, formatLabel)).toBe('12-03 09:08')
  })

  it('formatModelRefreshFullTime 输出精确到秒的完整时间', () => {
    expect(formatModelRefreshFullTime(baseNow)).toBe('2026-12-20 15:30:45')
  })
})

type RefreshApi = ReturnType<typeof useProviderModelRefresh>

function setupRefreshComposable(overrides: Parameters<typeof makeSettingsTransportStub>[0]): RefreshApi {
  provideSettingsTransport(makeSettingsTransportStub(overrides))
  let api: RefreshApi | undefined
  const w = mount(defineComponent({
    setup() {
      api = useProviderModelRefresh()
      return () => null
    },
  }), { global: { plugins: [i18n] } })
  wrappers.push(w)
  if (!api) throw new Error('useProviderModelRefresh did not initialize in setup')
  return api
}

describe('useProviderModelRefresh', () => {
  it('成功且有新增 → 展示「新增 N 个模型」notice，调用 transport 传 providerId', async () => {
    const refreshProviderModels = vi.fn(async (providerId: string): Promise<ProviderModelRefreshReply> => ({
      providerId, success: true, modelCount: 9, addedCount: 2, addedIds: ['a', 'b'], lastRefreshAt: 123,
    }))
    const api = setupRefreshComposable({ refreshProviderModels })
    await api.refreshProviderModels('deepseek-2')
    expect(refreshProviderModels).toHaveBeenCalledWith('deepseek-2')
    expect(api.modelRefreshStates.value['deepseek-2']).toEqual({ loading: false, notice: '新增 2 个模型' })
  })

  it('成功无新增 → 展示「已是最新」notice；失败 success:false → error 且 toast 提示', async () => {
    const latestApi = setupRefreshComposable({
      refreshProviderModels: vi.fn(async (providerId: string) => ({
        providerId, success: true, modelCount: 4, addedCount: 0, addedIds: [],
      })),
    })
    await latestApi.refreshProviderModels('deepseek')
    expect(latestApi.modelRefreshStates.value.deepseek).toEqual({ loading: false, notice: '已是最新' })

    const failApi = setupRefreshComposable({
      refreshProviderModels: vi.fn(async (providerId: string) => ({
        providerId, success: false, modelCount: 4, addedCount: 0, addedIds: [], error: 'HTTP 401：API Key 无效',
      })),
    })
    await failApi.refreshProviderModels('deepseek')
    const st = failApi.modelRefreshStates.value.deepseek
    expect(st.loading).toBe(false)
    expect(st.error).toContain('HTTP 401')
    expect(st.notice).toBeUndefined()
    expect(useToast().toasts.value.some(t => t.type === 'error' && t.message.includes('401'))).toBe(true)
  })

  it('in-flight 未返回前重复触发被拦截：transport 只调用一次', async () => {
    let resolveFn: ((v: ProviderModelRefreshReply) => void) | undefined
    const pending = new Promise<ProviderModelRefreshReply>(r => { resolveFn = r })
    const refreshProviderModels = vi.fn(() => pending)
    const api = setupRefreshComposable({ refreshProviderModels })
    const first = api.refreshProviderModels('deepseek')
    expect(api.modelRefreshStates.value.deepseek.loading).toBe(true)
    await api.refreshProviderModels('deepseek')
    expect(refreshProviderModels).toHaveBeenCalledTimes(1)
    resolveFn?.({ providerId: 'deepseek', success: true, modelCount: 3, addedCount: 0, addedIds: [] })
    await first
    expect(api.modelRefreshStates.value.deepseek.loading).toBe(false)
  })
})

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
