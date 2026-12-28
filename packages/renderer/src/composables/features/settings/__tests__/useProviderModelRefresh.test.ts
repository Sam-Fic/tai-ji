/**
 * useProviderModelRefresh composable 单测：成功新增/已最新 notice、失败 error 保留不吞、in-flight 防重。
 * 经 provideSettingsTransport(makeSettingsTransportStub) seam 注入 transport 桩（[C3] 合规，不 vi.mock 门面）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent } from 'vue'
import { provideSettingsTransport } from '@taiji/core'
import type { ProviderModelRefreshReply as ProviderModelRefreshResult } from '@taiji/shared'
import { makeSettingsTransportStub } from '@/__tests__/helpers/settings-transport-stub'
import i18n from '@/i18n'
import { useProviderModelRefresh, type useProviderModelRefresh as UseFn } from '../useProviderModelRefresh'
import { useToast } from '@/composables/useToast'

type RefreshApi = ReturnType<typeof UseFn>

const wrappers: Array<VueWrapper<unknown>> = []
function setupComposable(overrides: Parameters<typeof makeSettingsTransportStub>[0]): RefreshApi {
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

beforeEach(() => {
  i18n.global.locale.value = 'zh-CN'
  useToast().toasts.value = []
})

afterEach(() => {
  while (wrappers.length > 0) wrappers.pop()?.unmount()
})

describe('useProviderModelRefresh', () => {
  it('成功且有新增 → 展示「新增 N 个模型」notice，调用 transport 传 providerId', async () => {
    const refreshProviderModels = vi.fn(async (providerId: string): Promise<ProviderModelRefreshResult> => ({
      providerId, success: true, modelCount: 9, addedCount: 2, addedIds: ['a', 'b'], lastRefreshAt: 123,
    }))
    const api = setupComposable({ refreshProviderModels })
    await api.refreshProviderModels('deepseek-2')
    expect(refreshProviderModels).toHaveBeenCalledWith('deepseek-2')
    expect(api.modelRefreshStates.value['deepseek-2']).toEqual({ loading: false, notice: '新增 2 个模型' })
  })

  it('成功无新增 → 展示「已是最新」notice；失败 success:false → error 且 toast 提示', async () => {
    const latestApi = setupComposable({
      refreshProviderModels: vi.fn(async (providerId: string) => ({
        providerId, success: true, modelCount: 4, addedCount: 0, addedIds: [],
      })),
    })
    await latestApi.refreshProviderModels('deepseek')
    expect(latestApi.modelRefreshStates.value.deepseek).toEqual({ loading: false, notice: '已是最新' })

    const failApi = setupComposable({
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
    let resolveFn: ((v: ProviderModelRefreshResult) => void) | undefined
    const pending = new Promise<ProviderModelRefreshResult>(r => { resolveFn = r })
    const refreshProviderModels = vi.fn(() => pending)
    const api = setupComposable({ refreshProviderModels })
    const first = api.refreshProviderModels('deepseek')
    expect(api.modelRefreshStates.value.deepseek.loading).toBe(true)
    await api.refreshProviderModels('deepseek')
    expect(refreshProviderModels).toHaveBeenCalledTimes(1)
    resolveFn?.({ providerId: 'deepseek', success: true, modelCount: 3, addedCount: 0, addedIds: [] })
    await first
    expect(api.modelRefreshStates.value.deepseek.loading).toBe(false)
  })
})
