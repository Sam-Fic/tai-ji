/**
 * useQuotaConfigure 单测合并产物（cookie 自动续期手动入口 + 用户维度参数归一化链）。
 *
 * 机械合并产物（同目录合并；源文件见各节横幅「← 原路径」）。重名顶层标识符（P/provider）
 * 因外层 describe 作用域隔离；vi.mock 块在产物文件顶——唯一 mock 目标 '@/lib/ipc'，
 * 两源文件同目标（params 节的原工厂是其子集，统一用 ipcRefresh.refreshQuotaCookie 单例）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/composables/use-quota-configure-bundle.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { ref } from 'vue'
import type { Ref } from 'vue'
import type { NormalizedQuotaRow, ProviderId, ProviderInfo, QuotaConfigurePayload, QuotaPreset } from '@taiji/shared'
import { QUOTA_PRESETS } from '@taiji/shared'
import { provideSettingsTransport, getSettingsStore } from '@taiji/core'
import { useQuotaStore } from '@/stores/quota'
import type { QuotaConfigureModule, QuotaSnapshot } from '@taiji/core'
import { makeSettingsTransportStub } from '../helpers/settings-transport-stub'

const ipcRefresh = vi.hoisted(() => ({
  refreshQuotaCookie: vi.fn<(payload: { fetcherId: string; providerId: string }) => Promise<{ ok: boolean; cookie?: string; error?: string }>>(),
}))

const transportConfigureQuota = vi.hoisted(() => vi.fn())

// testQuery 的 refreshQuota（transport stub）单例引用：S-1 门禁用例需在用例内覆盖行为
const transportRefreshQuota = vi.hoisted(() => vi.fn())

vi.mock('@/lib/ipc', () => ({
  refreshQuotaCookie: ipcRefresh.refreshQuotaCookie,
}))

import { useQuotaConfigure } from '@/composables/features/settings/useQuotaConfigure'

// ======================================================================
// ← src/__tests__/composables/use-quota-configure-cookie-refresh.test.ts
// ======================================================================

describe('use-quota-configure-cookie-refresh', () => {
/**
 * useQuotaConfigure cookie 自动续期手动入口测试（quota cookie 刷新 U3）。
 *
 * 覆盖 module 契约新增面（view.cookieRefresh + refreshCookie 动作）：
 * - available 矩阵：cookie 形态且 fetcher 在 QUOTA_REFRESH_TARGETS 在册且类型未变；
 *   api-key 类 / 不在册（opendesign）/ 类型草稿已切换（归属失效）均不渲染入口
 * - 成功流转：running 中间态 → ok 且带导出串 → 经 transport.configureQuota
 *   （quota.configure 保存链）落盘 → 重跑 testQuery（transport.refreshQuota）
 * - 失败流转：ok:false / 保存失败 → result='fail' + error 透传；草稿与既有测试结果
 *   不动；error 缺省走 i18n 兜底（注入 t 的 T: 前缀形态）
 * - 入口不可用时动作 no-op（不发 IPC）
 *
 * mock 策略：SettingsTransport seam 经 makeSettingsTransportStub 注入（与
 * settings-domain-bundle 同范式，零 vi.mock 模块图替换）；唯一 vi.mock =
 * '@/lib/ipc'（refreshQuotaCookie 为 renderer→main 的 Electron IPC 封装，测试无 preload）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/composables/use-quota-configure-cookie-refresh.test.ts
 */

const P = (fetcher: string): QuotaPreset | undefined => QUOTA_PRESETS.find((p) => p.fetcher === fetcher)

function provider(overrides: Partial<Omit<ProviderInfo, 'id'>> & { id?: string } = {}): ProviderInfo {
  const { id = 'p1', ...rest } = overrides
  return {
    name: 'Test Provider',
    apiKeySet: true,
    status: 'connected',
    enabled: true,
    models: [],
    ...rest,
    id: id as ProviderId,
  } as ProviderInfo
}

/** module 装配（对齐 QuotaConfigureInputs；t 注入 fake 渲染 T:key 形态）。 */
function mountModule(
  providerInit: ProviderInfo,
  preset: QuotaPreset | undefined,
): { module: QuotaConfigureModule; provider: Ref<ProviderInfo | null> } {
  const providerRef = ref<ProviderInfo | null>(providerInit)
  const t = vi.fn<(key: string, params?: Record<string, unknown>) => string>((key) => `T:${key}`)
  const module = useQuotaConfigure({
    t,
    provider: providerRef,
    preset: ref(preset),
    providerOauthPresent: ref(false),
    providerApiKeyDraft: ref(''),
  })
  return { module, provider: providerRef }
}

const mockRow: NormalizedQuotaRow = {
  label: 'MiMo Coding Plan',
  wins: [
    { pct: 24, used: 1204, limit: 5000, unit: 'requests', resetSec: 9005 },
    { pct: null, resetSec: null },
    { pct: null, resetSec: null },
  ],
}

describe('useQuotaConfigure cookie 自动续期手动入口', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    // presets 合并视图灌编译期基线（与 settings-domain-bundle 同口径）
    getSettingsStore().setQuotaPresets([...QUOTA_PRESETS])
    vi.clearAllMocks()
    ipcRefresh.refreshQuotaCookie.mockResolvedValue({ ok: true, cookie: 'sid=refreshed' })
    transportConfigureQuota.mockResolvedValue({ ok: true })
    transportRefreshQuota.mockResolvedValue({ data: mockRow, lastFetchAt: 456 })
    provideSettingsTransport(makeSettingsTransportStub({
      getCachedQuota: vi.fn(async (): Promise<QuotaSnapshot> => ({ data: null, lastFetchAt: null })),
      refreshQuota: transportRefreshQuota,
      configureQuota: transportConfigureQuota,
    }))
  })

  // ── available 矩阵（入口渲染判据）─────────────────────────────────────

  it('mimo（cookie 形态 + 在册 + 类型未变）→ available=true', async () => {
    const { module } = mountModule(
      provider({ quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }),
      P('mimo'),
    )
    await flushPromises()
    expect(module.view.value.cookieRefresh.available).toBe(true)
  })

  it('api-key 类（kimi-coding）与不在册 cookie 类（opendesign）→ available=false', async () => {
    const kimi = mountModule(provider({ quota: { enabled: true, fetcher: 'kimi-coding' } }), P('kimi-coding'))
    await flushPromises()
    expect(kimi.module.view.value.cookieRefresh.available).toBe(false)

    const od = mountModule(
      provider({ quota: { enabled: true, fetcher: 'opendesign', cookieSet: true } }),
      P('opendesign'),
    )
    await flushPromises()
    expect(od.module.view.value.cookieRefresh.available).toBe(false)
  })

  it('类型草稿切换未保存（归属失效）→ available=false；从未保存类型（选好草稿）→ true', async () => {
    // 磁盘 fetcher=mimo，用户切到 opencode-go 未保存 → 刷新写回的 cookie 归属不明
    const switched = mountModule(
      provider({ quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }),
      P('mimo'),
    )
    switched.module.selectType('opencode-go')
    await flushPromises()
    expect(switched.module.view.value.cookieRefresh.available).toBe(false)

    // 从未保存过 quota（savedFetcher undefined）：选好 mimo 类型即可先续期登录
    const fresh = mountModule(provider({ quota: undefined }), P('mimo'))
    fresh.module.selectType('mimo')
    await flushPromises()
    expect(fresh.module.view.value.cookieRefresh.available).toBe(true)
  })

  // ── 状态流转 ──────────────────────────────────────────────────────────

  it('成功流转：running 中间态 → ok 且带导出串 → 经 configure 落盘 → 重跑 testQuery → 成功态跨重查保留（succeededAt 记时刻）', async () => {
    let releaseIpc: ((v: { ok: boolean; cookie?: string }) => void) | undefined
    ipcRefresh.refreshQuotaCookie.mockImplementation(
      () => new Promise((resolve) => {
        releaseIpc = resolve
      }),
    )
    const before = Date.now()
    const { module } = mountModule(
      provider({ quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }),
      P('mimo'),
    )
    await flushPromises()

    const pending = module.refreshCookie()
    await flushPromises()
    expect(module.view.value.cookieRefresh.running).toBe(true)
    expect(ipcRefresh.refreshQuotaCookie).toHaveBeenCalledWith({ fetcherId: 'mimo', providerId: 'p1' })

    releaseIpc?.({ ok: true, cookie: 'sid=refreshed' })
    await pending
    await flushPromises()

    expect(module.view.value.cookieRefresh.running).toBe(false)
    // 导出串经 quota.configure 保存链落盘（enabled 透传当前值，其余键缺省不动）
    expect(transportConfigureQuota).toHaveBeenCalledWith({
      providerId: 'p1',
      enabled: true,
      cookie: 'sid=refreshed',
    })
    // 成功态跨重查保留：重查成败由测试结果区独立呈现（两事实并列），succeededAt 落在
    // [触发前, 现在] 区间（不悬挂也不闪没——「续期成功但查询失败」不再与「续期失败」混淆）
    expect(module.view.value.cookieRefresh.result).toBe('ok')
    const at = module.view.value.cookieRefresh.succeededAt
    expect(at).not.toBeNull()
    expect(at!).toBeGreaterThanOrEqual(before)
    expect(at!).toBeLessThanOrEqual(Date.now())
    expect(module.test.value.status).toBe('success')
    expect(module.test.value.row).toEqual(mockRow)
  })

  it('续期结果不跨 provider 残留：providerRef 切换 → result/succeededAt/error 复位', async () => {
    const { module, provider: providerRef } = mountModule(
      provider({ id: 'p1', quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }),
      P('mimo'),
    )
    await flushPromises()
    await module.refreshCookie()
    await flushPromises()
    expect(module.view.value.cookieRefresh.result).toBe('ok')

    // 切到另一个 provider（编辑体就地切换形态）：上一家的续期结果不得带到下一家
    providerRef.value = provider({ id: 'p2', quota: { enabled: true, fetcher: 'mimo', cookieSet: true } })
    await flushPromises()
    expect(module.view.value.cookieRefresh.result).toBeNull()
    expect(module.view.value.cookieRefresh.succeededAt).toBeNull()
    expect(module.view.value.cookieRefresh.error).toBe('')
  })

  it('同 provider 对象身份替换（runtime 广播形态，id 不变）→ 不误清成功态', async () => {
    const { module, provider: providerRef } = mountModule(
      provider({ id: 'p1', quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }),
      P('mimo'),
    )
    await flushPromises()
    await module.refreshCookie()
    await flushPromises()
    expect(module.view.value.cookieRefresh.result).toBe('ok')

    // runtime 每次 provider 广播都替换数组元素对象（同 id，如 configure 保存回执）——
    // 成功态生命周期跨同 id 广播保留
    providerRef.value = provider({ id: 'p1', quota: { enabled: true, fetcher: 'mimo', cookieSet: true } })
    await flushPromises()
    expect(module.view.value.cookieRefresh.result).toBe('ok')
    expect(module.view.value.cookieRefresh.succeededAt).not.toBeNull()
  })

  it('在途刷新期间切 provider：迟到的成功不写新 provider 显示态、不在新 provider 上重查', async () => {
    let releaseIpc: ((v: { ok: boolean; cookie?: string }) => void) | undefined
    ipcRefresh.refreshQuotaCookie.mockImplementation(
      () => new Promise((resolve) => {
        releaseIpc = resolve
      }),
    )
    const { module, provider: providerRef } = mountModule(
      provider({ id: 'p1', quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }),
      P('mimo'),
    )
    await flushPromises()
    const pending = module.refreshCookie()
    await flushPromises()

    // 在途（running）期间编辑体切到 p2 → 旧链完成后显示态不落新家（落盘仍按 p1 正确执行）
    providerRef.value = provider({ id: 'p2', quota: { enabled: true, fetcher: 'mimo', cookieSet: true } })
    await flushPromises()
    releaseIpc?.({ ok: true, cookie: 'sid=refreshed' })
    await pending
    await flushPromises()

    expect(transportConfigureQuota).toHaveBeenCalledWith({
      providerId: 'p1',
      enabled: true,
      cookie: 'sid=refreshed',
    })
    expect(module.view.value.cookieRefresh.result).toBeNull()
    expect(module.view.value.cookieRefresh.succeededAt).toBeNull()
    expect(module.view.value.cookieRefresh.running).toBe(false)
  })

  it('失败流转：ok:false → result=fail + error 透传；草稿与测试结果不动、不落盘不重查', async () => {
    ipcRefresh.refreshQuotaCookie.mockResolvedValue({ ok: false, error: 'login timeout' })
    const { module } = mountModule(
      provider({ quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }),
      P('mimo'),
    )
    await flushPromises()
    module.draft.value.cookie = 'userPastedCookie=1'

    await module.refreshCookie()
    await flushPromises()

    expect(module.view.value.cookieRefresh.result).toBe('fail')
    expect(module.view.value.cookieRefresh.error).toBe('login timeout')
    // 失败不清空现有表单（用户已填输入保留），不触发保存与重查
    expect(module.draft.value.cookie).toBe('userPastedCookie=1')
    expect(transportConfigureQuota).not.toHaveBeenCalled()
    expect(module.test.value.status).toBe('idle')
  })

  it('保存失败（configure ok:false）→ result=fail + error 透传；不重跑 testQuery', async () => {
    transportConfigureQuota.mockResolvedValue({ ok: false, error: 'persist failed' })
    const { module } = mountModule(
      provider({ quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }),
      P('mimo'),
    )
    await flushPromises()

    await module.refreshCookie()
    await flushPromises()

    expect(module.view.value.cookieRefresh.result).toBe('fail')
    expect(module.view.value.cookieRefresh.error).toBe('persist failed')
    // 保存失败 = cookie 未生效，不重跑测试查询
    expect(module.test.value.status).toBe('idle')
  })

  // ── S-1：testQuery 三写点的迟到写门禁（与 useQuotaQuery D4-1 同谓词）──────────
  // 驱动入口 = refreshCookie（onRefreshed → testQuery）；「窗口内动作」在 refreshQuota
  // 桩 resolve 前执行（时序确定）。正向对照 = 上方「成功流转」用例（同链在册 enabled 写入）。

  it('S-1：续期后 testQuery 窗口内删 provider → quotaStore 不写（无僵尸缓存条目）', async () => {
    const settings = getSettingsStore()
    settings.setProviders([provider({ quota: { enabled: true, fetcher: 'mimo', cookieSet: true } })])
    transportRefreshQuota.mockImplementation(async () => {
      settings.setProviders([])
      return { data: mockRow, lastFetchAt: 456 }
    })
    const { module } = mountModule(
      provider({ quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }),
      P('mimo'),
    )
    await flushPromises()
    await module.refreshCookie()
    await flushPromises()
    // 续期链本身成功（configure 收到导出串），但 testQuery 写点被门禁挡下
    expect(transportConfigureQuota).toHaveBeenCalled()
    expect(useQuotaStore().getEntry('p1')).toBeUndefined()
  })

  it('S-1：窗口内关额度 → quotaStore 不写', async () => {
    const settings = getSettingsStore()
    const p = provider({ quota: { enabled: true, fetcher: 'mimo', cookieSet: true } })
    settings.setProviders([p])
    transportRefreshQuota.mockImplementation(async () => {
      settings.setProviders([{ ...p, quota: { enabled: false, fetcher: 'mimo' } }])
      return { data: mockRow, lastFetchAt: 456 }
    })
    const { module } = mountModule(p, P('mimo'))
    await flushPromises()
    await module.refreshCookie()
    await flushPromises()
    expect(useQuotaStore().getEntry('p1')).toBeUndefined()
  })

  it('S-1：reject 支 + 窗口内删 provider → setError 不写（无僵尸 error 条目）', async () => {
    const settings = getSettingsStore()
    settings.setProviders([provider({ quota: { enabled: true, fetcher: 'mimo', cookieSet: true } })])
    transportRefreshQuota.mockImplementation(async () => {
      settings.setProviders([])
      throw new Error('net down')
    })
    const { module } = mountModule(
      provider({ quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }),
      P('mimo'),
    )
    await flushPromises()
    await module.refreshCookie()
    await flushPromises()
    expect(useQuotaStore().getEntry('p1')).toBeUndefined()
  })

  it('失败无 error 时走 i18n 兜底文案', async () => {
    ipcRefresh.refreshQuotaCookie.mockResolvedValue({ ok: false })
    const { module } = mountModule(
      provider({ quota: { enabled: true, fetcher: 'mimo', cookieSet: true } }),
      P('mimo'),
    )
    await flushPromises()

    await module.refreshCookie()
    await flushPromises()

    expect(module.view.value.cookieRefresh.error).toBe('T:settings.providerEdit.quotaCookieAutoRefreshFail')
  })

  it('入口不可用（不在册 fetcher）→ 动作 no-op，不发 IPC', async () => {
    const { module } = mountModule(
      provider({ quota: { enabled: true, fetcher: 'opendesign', cookieSet: true } }),
      P('opendesign'),
    )
    await flushPromises()

    await module.refreshCookie()
    expect(ipcRefresh.refreshQuotaCookie).not.toHaveBeenCalled()
    expect(module.view.value.cookieRefresh.result).toBeNull()
  })
})
})

// ======================================================================
// ← src/__tests__/composables/use-quota-configure-params.test.ts
// ======================================================================

describe('use-quota-configure-params', () => {
/**
 * useQuotaConfigure 用户维度参数归一化链测试（2026-10 param 泛化）。
 *
 * 覆盖 buildConfigurePayload 的本地拦截与归一化分流（D13：非法输入当场拦下、不发 RPC）：
 * - 必填 param 空草稿 → quotaParamRequired 拦截，configureQuota 不被调
 * - param 归一化失败（opencode workspace 非法值）→ quotaParamInvalid 拦截
 * - 合法裸 wrk_ id → 归一化成规范额度页 URL 进 configureQuota payload.params
 * - cookie 粘贴伪影（无 k=v 对）→ quotaCookieFormatInvalid 拦截
 *
 * 归一化实现 SSOT 在 shared（normalizeQuotaParamValue，与 runtime fetcher 同一函数）；
 * 本文件锁 renderer 壳层的分流与拦截接线。mock 策略与
 * use-quota-configure-cookie-refresh.test.ts 同范式：transport stub 注入 +
 * '@/lib/ipc' 模块 mock（测试无 preload）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/composables/use-quota-configure-params.test.ts
 */

const P = (fetcher: string): QuotaPreset | undefined => QUOTA_PRESETS.find((p) => p.fetcher === fetcher)

function provider(overrides: Partial<Omit<ProviderInfo, 'id'>> & { id?: string } = {}): ProviderInfo {
  const { id = 'p1', ...rest } = overrides
  return {
    name: 'Test Provider',
    apiKeySet: true,
    status: 'connected',
    enabled: true,
    models: [],
    ...rest,
    id: id as ProviderId,
  } as ProviderInfo
}

/** opencode-go（cookie 形态 + 单必填 param workspaceUrl，normalize=opencode-workspace）。 */
function mountOpencode(): QuotaConfigureModule {
  const t = vi.fn<(key: string) => string>((key) => `T:${key}`)
  const module = useQuotaConfigure({
    t,
    provider: ref(provider({ quota: { enabled: true, fetcher: 'opencode-go', cookieSet: true } })),
    preset: ref(P('opencode-go')),
    providerOauthPresent: ref(false),
    providerApiKeyDraft: ref(''),
  })
  return module
}

const configureQuotaMock = vi.fn(async (_payload: QuotaConfigurePayload) => ({ ok: true }))

describe('useQuotaConfigure 用户维度参数归一化链（D13 本地拦截）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    getSettingsStore().setQuotaPresets([...QUOTA_PRESETS])
    vi.clearAllMocks()
    provideSettingsTransport(makeSettingsTransportStub({
      getCachedQuota: vi.fn(async (): Promise<QuotaSnapshot> => ({ data: null, lastFetchAt: null })),
      configureQuota: configureQuotaMock,
    }))
  })

  it('必填 param 空草稿 → quotaParamRequired 拦截，不发 configureQuota', async () => {
    const module = mountOpencode()
    await flushPromises()
    module.draft.value.params = { workspaceUrl: '   ' }

    await module.saveAndTest()
    await flushPromises()

    expect(module.view.value.configureError).toBe('T:settings.providerEdit.quotaParamRequired')
    expect(configureQuotaMock).not.toHaveBeenCalled()
  })

  it('param 归一化失败（非 URL 非 wrk_ id）→ quotaParamInvalid 拦截', async () => {
    const module = mountOpencode()
    await flushPromises()
    module.draft.value.params = { workspaceUrl: 'not a url' }

    await module.saveAndTest()
    await flushPromises()

    expect(module.view.value.configureError).toBe('T:settings.providerEdit.quotaParamInvalid')
    expect(configureQuotaMock).not.toHaveBeenCalled()
  })

  it('合法裸 wrk_ id → 归一化为规范额度页 URL 进 payload.params（类型未变 cookie 保留既存）', async () => {
    const module = mountOpencode()
    await flushPromises()
    module.draft.value.params = { workspaceUrl: 'wrk_abc123' }

    await module.saveAndTest()
    await flushPromises()

    expect(module.view.value.configureError).toBe('')
    expect(configureQuotaMock).toHaveBeenCalledTimes(1)
    const payload = configureQuotaMock.mock.calls[0]![0]
    expect(payload.params).toEqual({ workspaceUrl: 'https://opencode.ai/workspace/wrk_abc123/go' })
    // 磁盘已配 cookie（cookieSet）且类型未变：cookie undefined = 保留既存（§7.2 构造表）
    expect(payload.cookie).toBeUndefined()
  })

  it('cookie 粘贴伪影（无 k=v 对）→ quotaCookieFormatInvalid 拦截，不发 configureQuota', async () => {
    const module = mountOpencode()
    await flushPromises()
    module.draft.value.cookie = ' ; ; '
    module.draft.value.params = { workspaceUrl: 'wrk_abc123' }

    await module.saveAndTest()
    await flushPromises()

    expect(module.view.value.configureError).toBe('T:settings.providerEdit.quotaCookieFormatInvalid')
    expect(configureQuotaMock).not.toHaveBeenCalled()
  })
})
})
