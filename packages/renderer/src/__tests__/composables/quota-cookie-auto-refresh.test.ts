/**
 * useQuotaQuery unauthorized 自动续期测试（quota cookie 刷新 U3）。
 *
 * 覆盖 hover 路径的自动触发链：
 * - unauthorized 且刷新目标在册 → 调 lib/ipc refreshQuotaCookie；成功（ok 且带导出串）
 *   后经 transport.configureQuota（quota.configure 保存链）落盘，再 force 重查一次
 *   refreshQuota 并以新结果写 store
 * - 10 分钟冷却（模块级，触发即记账：失败也占用冷却窗）+ 在途去重
 * - 续期失败 / ok 但无导出串 / 保存失败 → 静默（不重查、store 保留 unauthorized 展示）
 * - 非 unauthorized（network）/ 刷新目标不在册（opendesign、api-key 类）不触发
 * - 手动 fetcher 缺席时按 preset 自动匹配解析刷新目标（两级判定单源在 shared
 *   resolveQuotaFetcherId）
 *
 * mock 策略：vi.mock quota RPC 域（getCached / fetchQuota / refreshQuota）与 '@/lib/ipc'
 * （refreshQuotaCookie）；configureQuota 经 provideSettingsTransport(makeSettingsTransportStub)
 * 注入桩（保存链走真实 transport seam）；settings store 为 core 惰性单例，直接
 * setProviders / setQuotaPresets 灌数（不依赖 transport）。
 *
 * 冷却注册表是 useQuotaQuery 模块级状态，跨用例持久——各用例使用互不相同的
 * providerId，避免上一用例的冷却窗挡住下一用例（去重行为本身在用例内断言）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/composables/quota-cookie-auto-refresh.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { ref } from 'vue'
import type { NormalizedQuotaRow, ProviderId, ProviderInfo } from '@taiji/shared'
import { QUOTA_PRESETS } from '@taiji/shared'
import { getSettingsStore, provideSettingsTransport } from '@taiji/core'
import type { QuotaResult } from '@taiji/core/transport/api/domains/quota'
import { makeSettingsTransportStub } from '../helpers/settings-transport-stub'

const quotaApi = vi.hoisted(() => ({
  getCached: vi.fn<(providerId: string) => Promise<QuotaResult>>(),
  fetchQuota: vi.fn<(providerId: string) => Promise<QuotaResult>>(),
  refreshQuota: vi.fn<(providerId: string) => Promise<QuotaResult>>(),
}))

const ipcRefresh = vi.hoisted(() => ({
  refreshQuotaCookie: vi.fn<(payload: { fetcherId: string; providerId: string }) => Promise<{ ok: boolean; cookie?: string; error?: string }>>(),
}))

const transportConfigureQuota = vi.hoisted(() => vi.fn())

vi.mock('@taiji/core/transport/api/domains/quota', () => ({
  getCached: quotaApi.getCached,
  fetchQuota: quotaApi.fetchQuota,
  refreshQuota: quotaApi.refreshQuota,
}))

vi.mock('@/lib/ipc', () => ({
  refreshQuotaCookie: ipcRefresh.refreshQuotaCookie,
}))

vi.mock('@/i18n', () => ({
  setLocale: vi.fn(),
  // quotaFailReasonText 经 i18n.global.t 映射 reason 文案（mock 返回 key 本身）
  default: { global: { t: (key: string) => key } },
}))

import { useQuotaQuery } from '@/composables/features/model/useQuotaQuery'
import { createCookieRefreshController } from '@/composables/features/settings/useQuotaConfigureCookieRefresh'
import { useQuotaStore } from '@/stores/quota'

/** 成功额度行 fixture（重查后写入 store 的数据）。 */
const OK_ROW: NormalizedQuotaRow = {
  label: 'MiMo Coding Plan',
  wins: [
    { pct: 10, used: 100, limit: 1000, unit: 'requests', resetSec: 3600 },
    { pct: null, resetSec: null },
    { pct: null, resetSec: null },
  ],
}

/** 无缓存快照（getCached 默认返回）。 */
const EMPTY_CACHED: QuotaResult = { data: null, lastFetchAt: null }

/** unauthorized 失败快照（自动触发判据）。 */
const UNAUTHORIZED: QuotaResult = { data: null, lastFetchAt: null, reason: 'unauthorized' }

function providerInfo(overrides: Partial<Omit<ProviderInfo, 'id'>> & { id?: string } = {}): ProviderInfo {
  const { id = 'mimo-p', ...rest } = overrides
  return {
    name: 'Xiaomi MiMo',
    apiKeySet: true,
    status: 'connected',
    models: [],
    ...rest,
    id: id as ProviderId,
  } as ProviderInfo
}

/**
 * 装配：单例 store 灌 provider 与 presets 基线。makeQuery 用于同用例内第二个实例
 * （在途/冷却的跨实例去重正是被测行为；同一 provider 多个 useQuotaQuery 实例并存
 * 是生产形态——容量卡 useQuotaDisplay + 浮层 PlanQuotaItem）。
 */
function setup(provider: ProviderInfo) {
  const settings = getSettingsStore()
  settings.setProviders([provider])
  settings.setQuotaPresets([...QUOTA_PRESETS])
  const makeQuery = () => useQuotaQuery(ref(provider.id))
  return { q: makeQuery(), store: useQuotaStore(), makeQuery }
}

describe('useQuotaQuery unauthorized 自动续期', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    quotaApi.getCached.mockResolvedValue(EMPTY_CACHED)
    quotaApi.refreshQuota.mockResolvedValue(UNAUTHORIZED)
    ipcRefresh.refreshQuotaCookie.mockResolvedValue({ ok: true, cookie: 'sid=refreshed' })
    transportConfigureQuota.mockResolvedValue({ ok: true })
    provideSettingsTransport(makeSettingsTransportStub({
      configureQuota: transportConfigureQuota,
    }))
  })

  it('unauthorized + 在册 fetcher → 自动续期：导出串经 configure 落盘后 force 重查并以新数据写 store', async () => {
    quotaApi.fetchQuota
      .mockResolvedValueOnce(UNAUTHORIZED) // 首查失败
    quotaApi.refreshQuota.mockResolvedValueOnce({ data: OK_ROW, lastFetchAt: 123 }) // 续期后 force 重查成功
    const { q, store } = setup(providerInfo({ id: 'mimo-ok', quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }))

    await q.onHoverEnter()
    await flushPromises()

    expect(ipcRefresh.refreshQuotaCookie).toHaveBeenCalledTimes(1)
    expect(ipcRefresh.refreshQuotaCookie).toHaveBeenCalledWith({ fetcherId: 'mimo', providerId: 'mimo-ok' })
    // 保存链：导出串经 quota.configure 落盘（enabled 透传当前值，其余键缺省不动）
    expect(transportConfigureQuota).toHaveBeenCalledWith({
      providerId: 'mimo-ok',
      enabled: true,
      cookie: 'sid=refreshed',
    })
    // 重查走 force 通道（refreshQuota），非 force 的 fetchQuota 只发生首查一次
    expect(quotaApi.fetchQuota).toHaveBeenCalledTimes(1)
    expect(quotaApi.refreshQuota).toHaveBeenCalledTimes(1)
    expect(quotaApi.refreshQuota).toHaveBeenCalledWith('mimo-ok')
    expect(store.getEntry('mimo-ok')?.data).toEqual(OK_ROW)
    expect(q.error.value).toBeNull()
  })

  it('手动 fetcher 缺席时按 preset 自动匹配解析刷新目标', async () => {
    // name 命中 mimo preset（\bmimo\b），无手动 fetcher → 两级解析落到自动匹配
    quotaApi.fetchQuota.mockResolvedValueOnce(UNAUTHORIZED)
    quotaApi.refreshQuota.mockResolvedValueOnce({ data: OK_ROW, lastFetchAt: 123 })
    const { q } = setup(providerInfo({ id: 'auto-p', name: 'mimo proxy', quota: { enabled: true } }))

    await q.onHoverEnter()
    await flushPromises()

    expect(ipcRefresh.refreshQuotaCookie).toHaveBeenCalledWith({ fetcherId: 'mimo', providerId: 'auto-p' })
    expect(transportConfigureQuota).toHaveBeenCalledWith({ providerId: 'auto-p', enabled: true, cookie: 'sid=refreshed' })
    expect(q.data.value).toEqual(OK_ROW)
  })

  it('续期失败（ok:false）→ 静默：不落盘、不重查、store 保留 unauthorized 展示', async () => {
    ipcRefresh.refreshQuotaCookie.mockResolvedValue({ ok: false, error: 'login timeout' })
    quotaApi.fetchQuota.mockResolvedValue(UNAUTHORIZED)
    const { q, store } = setup(providerInfo({ id: 'mimo-fail', quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }))

    await q.onHoverEnter()
    await flushPromises()

    expect(ipcRefresh.refreshQuotaCookie).toHaveBeenCalledTimes(1)
    expect(transportConfigureQuota).not.toHaveBeenCalled()
    expect(quotaApi.fetchQuota).toHaveBeenCalledTimes(1)
    expect(quotaApi.refreshQuota).not.toHaveBeenCalled()
    expect(q.error.value).toBe('panel.context.quotaFailUnauthorized')
    expect(store.getEntry('mimo-fail')?.data).toBeNull()
  })

  it('ok 但未导出串（目标域无 cookie）→ 不落盘不重查', async () => {
    ipcRefresh.refreshQuotaCookie.mockResolvedValue({ ok: true })
    quotaApi.fetchQuota.mockResolvedValue(UNAUTHORIZED)
    const { q } = setup(providerInfo({ id: 'mimo-nowrite', quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }))

    await q.onHoverEnter()
    await flushPromises()

    expect(transportConfigureQuota).not.toHaveBeenCalled()
    expect(quotaApi.fetchQuota).toHaveBeenCalledTimes(1)
    expect(quotaApi.refreshQuota).not.toHaveBeenCalled()
    expect(q.error.value).toBe('panel.context.quotaFailUnauthorized')
  })

  it('导出串保存失败（configure ok:false）→ 静默：不重查、保留 unauthorized 展示', async () => {
    transportConfigureQuota.mockResolvedValue({ ok: false, error: 'persist failed' })
    quotaApi.fetchQuota.mockResolvedValue(UNAUTHORIZED)
    const { q } = setup(providerInfo({ id: 'mimo-savefail', quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }))

    await q.onHoverEnter()
    await flushPromises()

    expect(transportConfigureQuota).toHaveBeenCalledTimes(1)
    expect(quotaApi.refreshQuota).not.toHaveBeenCalled()
    expect(q.error.value).toBe('panel.context.quotaFailUnauthorized')
  })

  it('在途去重：续期 promise 未决期间重复 unauthorized 不重复发起', async () => {
    let releaseRefresh: ((v: { ok: boolean; error?: string }) => void) | undefined
    ipcRefresh.refreshQuotaCookie.mockImplementation(
      () => new Promise((resolve) => {
        releaseRefresh = resolve
      }),
    )
    quotaApi.fetchQuota.mockResolvedValue(UNAUTHORIZED)
    const { q, makeQuery } = setup(providerInfo({ id: 'mimo-inflight', quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }))

    await q.onHoverEnter()
    await flushPromises()
    expect(ipcRefresh.refreshQuotaCookie).toHaveBeenCalledTimes(1)

    // 首次续期仍在途 → 第二次 hover 的 unauthorized 不再发起
    const second = makeQuery()
    await second.onHoverEnter()
    await flushPromises()
    expect(ipcRefresh.refreshQuotaCookie).toHaveBeenCalledTimes(1)

    releaseRefresh?.({ ok: false, error: 'timeout' })
    await flushPromises()
  })

  it('非 unauthorized 失败（network）不触发续期', async () => {
    quotaApi.fetchQuota.mockResolvedValue({ data: null, lastFetchAt: null, reason: 'network' })
    const { q } = setup(providerInfo({ id: 'mimo-net', quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }))

    await q.onHoverEnter()
    await flushPromises()

    expect(ipcRefresh.refreshQuotaCookie).not.toHaveBeenCalled()
    expect(q.error.value).toBe('panel.context.quotaFailNetwork')
  })

  it('cookie 类但不在册（opendesign）与 api-key 类（zhipu）不触发', async () => {
    const opendesign = providerInfo({
      id: 'od-p',
      name: 'OpenDesign',
      quota: { enabled: true, fetcher: 'opendesign', cookieSet: true },
    })
    const { q: od } = setup(opendesign)
    await od.onHoverEnter()
    await flushPromises()
    expect(ipcRefresh.refreshQuotaCookie).not.toHaveBeenCalled()

    const zhipu = providerInfo({
      id: 'zhipu-p',
      name: 'Zhipu GLM',
      quota: { enabled: true, fetcher: 'zhipu' },
    })
    // 上一用例的 fetchQuota mock 残留（network）：本用例要的是 unauthorized——
    // api-key 类拿到 unauthorized 也不触发续期（非 cookie 形态拦截）
    quotaApi.fetchQuota.mockResolvedValue(UNAUTHORIZED)
    const { q: zp } = setup(zhipu)
    await zp.onHoverEnter()
    await flushPromises()
    expect(ipcRefresh.refreshQuotaCookie).not.toHaveBeenCalled()
    expect(zp.error.value).toBe('panel.context.quotaFailUnauthorized')
  })

  it('续期窗口内 provider 被删除 → 跳过保存链（现读事实源，D4-9 同族）', async () => {
    quotaApi.fetchQuota.mockResolvedValue(UNAUTHORIZED)
    // 隐藏窗口 SSO 探测期间用户删掉该 provider：写盘前现读为空 → 整体跳过
    // （configure 无从落盘；窗口前捕获的 enabled 是 stale 源，回写会复活设置侧形态）
    ipcRefresh.refreshQuotaCookie.mockImplementation(async () => {
      getSettingsStore().setProviders([])
      return { ok: true, cookie: 'sid=refreshed' }
    })
    const { q } = setup(providerInfo({ id: 'mimo-removed', quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }))

    await q.onHoverEnter()
    await flushPromises()

    expect(transportConfigureQuota).not.toHaveBeenCalled()
    expect(quotaApi.refreshQuota).not.toHaveBeenCalled()
  })

  it('续期 force 重查 reject + 窗口内关额度 → 迟到 error 写被门禁挡下（D4-1 reject 支）', async () => {
    quotaApi.fetchQuota.mockResolvedValue(UNAUTHORIZED)
    // 保存链返回前用户关掉额度开关（设置侧 enabled 现读为 false）
    transportConfigureQuota.mockImplementation(async () => {
      const settings = getSettingsStore()
      const p = settings.providers.value.find((x) => x.id === 'mimo-reject-late')
      settings.setProviders([{ ...p, quota: { ...p?.quota, enabled: false } } as ProviderInfo])
      return { ok: true }
    })
    quotaApi.refreshQuota.mockRejectedValue(new Error('net down'))
    const { q, store } = setup(providerInfo({ id: 'mimo-reject-late', quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }))

    await q.onHoverEnter()
    await flushPromises()

    // 判别式：无门禁时 reject 支会把 unauthorized 文案覆写成 'net down'（僵尸 error 条目）；
    // 有门禁则停留主链的 unauthorized 展示
    expect(store.getEntry('mimo-reject-late')?.error).toBe('panel.context.quotaFailUnauthorized')
  })
})

// ======== 来源：use-quota-cookie-refresh-remote.test.ts（MS6/F30 远程禁用面——同一
// cookie 刷新控制器的远程分流面归并同文件；@/lib/remote-mode-handling seam mock 随迁）========
const remoteSeam = vi.hoisted(() => ({ remote: false }))
vi.mock('@/lib/remote-mode-handling', () => ({
  guardRemoteHandling: (kind: string, notify: (key: string) => void) => {
    if (!remoteSeam.remote) return false
    notify(`remoteMode.${kind}`)
    return true
  },
  remoteHandlingActive: () => remoteSeam.remote,
}))
describe('MS6（F30）：远程 quota cookie 刷新禁用（原 use-quota-cookie-refresh-remote）', () => {
/** 标准 inputs（cookie 形态 + fetcher 在册 + 类型未变更 → available true） */
function buildInputs() {
  return {
    t: (key: string, _params?: Record<string, unknown>) => key,
    providerId: () => 'prov-1',
    fetcherId: () => 'mimo',
    savedFetcher: () => 'mimo',
    isCookieAuth: () => true,
    saveCookie: vi.fn(async () => ({ ok: true })),
    onRefreshed: vi.fn(async () => {}),
  }
}

beforeEach(() => {
  remoteSeam.remote = false
  ipcRefresh.refreshQuotaCookie.mockReset()
  ipcRefresh.refreshQuotaCookie.mockResolvedValue({ ok: true, cookie: 'session=abc' })
})

afterEach(() => {
  remoteSeam.remote = false
})

describe('MS6（F30）：远程 quota cookie 刷新禁用', () => {
  it('远程模式：view.remoteDisabled true，refreshCookie 零 IPC（main 刷新器不启动）', async () => {
    remoteSeam.remote = true
    const inputs = buildInputs()
    const ctrl = createCookieRefreshController(inputs)
    expect(ctrl.view.value.remoteDisabled).toBe(true)
    // available 独立于远程禁用：入口仍渲染（提示要先解释为什么不可用）
    expect(ctrl.view.value.available).toBe(true)
    await ctrl.refreshCookie()
    expect(ipcRefresh.refreshQuotaCookie).not.toHaveBeenCalled()
    expect(inputs.saveCookie).not.toHaveBeenCalled()
  })

  it('本地模式：remoteDisabled false，refreshCookie 正常 IPC → 落盘 → 成功态（行为不变）', async () => {
    const inputs = buildInputs()
    const ctrl = createCookieRefreshController(inputs)
    expect(ctrl.view.value.remoteDisabled).toBe(false)
    await ctrl.refreshCookie()
    expect(ipcRefresh.refreshQuotaCookie).toHaveBeenCalledWith({ fetcherId: 'mimo', providerId: 'prov-1' })
    expect(inputs.saveCookie).toHaveBeenCalledWith('prov-1', 'session=abc')
    expect(inputs.onRefreshed).toHaveBeenCalledTimes(1)
    expect(ctrl.view.value.result).toBe('ok')
  })
})
})
