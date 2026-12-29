// 偏好持久化 + 设置屏单测（remote-use-mobile-v2 §6.17/§6.11 验收条款 4：偏好经
// PlatformPort.storage 读写 + 刷新保持；tokenCreatedAt 不显示；连接信息客户端派生）。
//
// storage 注入内存实现（PlatformPort.storage 端口注入形态，无真实 localStorage 依赖；
// 真实 localStorage 桥接语义在 mobile-shell.spec TC-4 已锁）。「刷新保持」的等价形态 =
// 同一 storage 上重新 load（刷新后的进程重新经 loadMobilePrefs 读盘）。
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick, ref } from 'vue'
import { providePlatform, __resetPlatformForTesting } from '@taiji/core'
import type { KVStorage, ConnectionState } from '@taiji/core'
import type { UpdateStatusSnapshot } from '@taiji/shared'
import SettingsScreen from '../../screens/SettingsScreen.vue'
import { i18n } from '../../i18n'
import {
  applyMobilePrefs,
  connectedSince,
  DEFAULT_MOBILE_PREFS,
  loadMobilePrefs,
  MOBILE_PREFS_STORAGE_KEY,
  networkKindFromHost,
  saveMobilePrefs,
} from '../../shell/app-runtime'
import { disarmUpgradeInFlight, upgradeInFlight } from '../../shell/upgrade-reconnect'

/** 内存 KVStorage（PlatformPort.storage 注入替身；真实桥接语义归 TC-4） */
function memoryStorage(): KVStorage & { map: Map<string, string> } {
  const map = new Map<string, string>()
  return {
    map,
    async get(key: string) {
      return map.get(key) ?? null
    },
    async set(key: string, value: string) {
      map.set(key, value)
    },
    async remove(key: string) {
      map.delete(key)
    },
  }
}

describe('偏好读写（PlatformPort.storage 端口，§6.17）', () => {
  let storage: ReturnType<typeof memoryStorage>

  beforeEach(() => {
    __resetPlatformForTesting()
    storage = memoryStorage()
    providePlatform({
      kind: 'mobile',
      storage,
      webSocket: { create: () => {
        throw new Error('not used in prefs tests')
      } },
    })
  })

  afterEach(() => {
    __resetPlatformForTesting()
    document.documentElement.removeAttribute('data-theme')
    document.documentElement.removeAttribute('data-font-size')
  })

  it('默认偏好（无存储值）：theme=dark / fontSize=medium', async () => {
    expect(await loadMobilePrefs()).toEqual(DEFAULT_MOBILE_PREFS)
  })

  it('写 → 读回一致；存储键落 taiji.mobile.prefs 单 JSON 键', async () => {
    const merged = await saveMobilePrefs({ theme: 'light' })
    expect(merged).toEqual({ theme: 'light', fontSize: 'medium' })
    // 刷新保持：重新 load（= 刷新后进程读盘）读回已存值
    expect(await loadMobilePrefs()).toEqual({ theme: 'light', fontSize: 'medium' })
    const raw = storage.map.get(MOBILE_PREFS_STORAGE_KEY)
    expect(raw).not.toBeNull()
    expect(JSON.parse(raw!)).toEqual({ theme: 'light', fontSize: 'medium' })
  })

  it('合并写：只传 patch 字段，另一字段保持既有值', async () => {
    await saveMobilePrefs({ theme: 'light' })
    const merged = await saveMobilePrefs({ fontSize: 'large' })
    expect(merged).toEqual({ theme: 'light', fontSize: 'large' })
    expect(await loadMobilePrefs()).toEqual({ theme: 'light', fontSize: 'large' })
  })

  it('坏 JSON / 形状不对 → 静默回默认（错误处理契约：辅助功能读写失败不炸壳）', async () => {
    storage.map.set(MOBILE_PREFS_STORAGE_KEY, '{not-json')
    expect(await loadMobilePrefs()).toEqual(DEFAULT_MOBILE_PREFS)
    storage.map.set(MOBILE_PREFS_STORAGE_KEY, JSON.stringify({ theme: 'blue', fontSize: 'huge' }))
    expect(await loadMobilePrefs()).toEqual(DEFAULT_MOBILE_PREFS)
  })
})

describe('偏好应用（data-theme / data-font-size 槽位）', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-theme')
    document.documentElement.removeAttribute('data-font-size')
  })

  it('applyMobilePrefs 写根节点双槽位（tokens.css 槽位机制消费点）', () => {
    applyMobilePrefs({ theme: 'light', fontSize: 'large' })
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(document.documentElement.dataset.fontSize).toBe('large')
  })
})

describe('连接信息客户端派生（§6.11）', () => {
  it('网络形态判定：Tailscale 网段（100.64/10）→ tailscale，网段外与域名 → lan', () => {
    expect(networkKindFromHost('100.100.1.2')).toBe('tailscale')
    expect(networkKindFromHost('100.64.0.1')).toBe('tailscale')
    expect(networkKindFromHost('100.127.255.254')).toBe('tailscale')
    expect(networkKindFromHost('100.63.0.1')).toBe('lan')
    expect(networkKindFromHost('100.128.0.1')).toBe('lan')
    expect(networkKindFromHost('192.168.1.5')).toBe('lan')
    expect(networkKindFromHost('mydevice.tailnet.ts.net')).toBe('lan')
  })
})

describe('SettingsScreen（使用者视角 DOM 断言）', () => {
  let storage: ReturnType<typeof memoryStorage>

  function mountScreen() {
    return mount(SettingsScreen, { global: { plugins: [i18n] } })
  }

  beforeEach(() => {
    __resetPlatformForTesting()
    storage = memoryStorage()
    providePlatform({
      kind: 'mobile',
      storage,
      webSocket: { create: () => {
        throw new Error('not used in prefs tests')
      } },
    })
  })

  afterEach(async () => {
    __resetPlatformForTesting()
    document.documentElement.removeAttribute('data-theme')
    document.documentElement.removeAttribute('data-font-size')
  })

  it('首屏冒烟：外观段（主题/字号段控）+ 连接信息段（主机/网络/时长）结构元素在场', async () => {
    const wrapper = mountScreen()
    await flushPromises()
    await nextTick()
    expect(wrapper.find('[data-testid="settings-screen"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="settings-appearance"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="settings-theme"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="settings-font-size"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="settings-connection"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="settings-host"]').text()).toBe(location.host)
    expect(wrapper.find('[data-testid="settings-network"]').text()).not.toBe('')
    expect(wrapper.find('[data-testid="settings-connected-duration"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('tokenCreatedAt 不显示（无事实源字段不渲染——§6.11 裁决的防回归锚）', async () => {
    const wrapper = mountScreen()
    await flushPromises()
    await nextTick()
    expect(wrapper.text()).not.toContain('tokenCreatedAt')
    expect(wrapper.text()).not.toContain('Token 创建')
    expect(wrapper.text()).not.toContain('Token created')
    wrapper.unmount()
  })

  it('切浅色主题：根节点 data-theme 即时生效 + storage 落盘', async () => {
    const wrapper = mountScreen()
    await flushPromises()
    await nextTick()
    await wrapper.find('[data-testid="segmented-option-light"]').trigger('click')
    await nextTick()
    await nextTick()
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(JSON.parse(storage.map.get(MOBILE_PREFS_STORAGE_KEY)!)).toMatchObject({ theme: 'light' })
    wrapper.unmount()
  })

  it('刷新保持：已存 light 偏好下重新挂载（= 刷新后进程），选中态与槽位恢复 light', async () => {
    storage.map.set(MOBILE_PREFS_STORAGE_KEY, JSON.stringify({ theme: 'light', fontSize: 'large' }))
    const wrapper = mountScreen()
    await flushPromises()
    await nextTick()
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(document.documentElement.dataset.fontSize).toBe('large')
    expect(wrapper.find('[data-testid="segmented-option-light"]').classes()).toContain('bg-bg-elevated')
    expect(wrapper.find('[data-testid="segmented-option-large"]').classes()).toContain('bg-bg-elevated')
    wrapper.unmount()
  })

  it('已连接时长：connectedSince 派生分钟数呈现（壳内记录的连接建立时刻）', async () => {
    connectedSince.value = Date.now() - 5 * 60_000
    const wrapper = mountScreen()
    await flushPromises()
    await nextTick()
    expect(wrapper.find('[data-testid="settings-connected-duration"]').text()).toContain('5')
    wrapper.unmount()
  })
})

type UpdateProgressHandler = (frame: { phase: string; progress: { percent: number } }) => void

const { mockGetState, mockUpdateApi, progressSink } = vi.hoisted(() => {
  const sink = { handler: null as null | UpdateProgressHandler }
  const api = {
    getStatus: vi.fn(),
    check: vi.fn(),
    download: vi.fn(),
    install: vi.fn(),
    onProgress: vi.fn((handler: UpdateProgressHandler) => {
      sink.handler = handler
      return () => {}
    }),
    onError: vi.fn(() => () => {}),
    onReceipt: vi.fn(() => () => {}),
  }
  return { mockGetState: vi.fn(), mockUpdateApi: api, progressSink: sink }
})

vi.mock('@taiji/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core')>()
  return {
    ...actual,
    getState: mockGetState,
    update: mockUpdateApi,
  }
})

const coreState = ref<ConnectionState>('connected')
mockGetState.mockImplementation(() => coreState)

const LATEST_RELEASE = {
  version: '9.9.9',
  tagName: 'v9.9.9',
  releaseNotes: '',
  publishedAt: '2026-01-01T00:00:00.000Z',
  htmlUrl: 'https://example.invalid/release',
  assets: {},
}

function makeSnapshot(
  phase: UpdateStatusSnapshot['phase'],
  { percent, errorMessageText, ...rest }: Partial<Record<string, unknown>> = {},
): UpdateStatusSnapshot {
  const base: Record<string, unknown> = {
    currentVersion: '1.2.3',
    latestRelease: null,
    preloadedVersion: null,
    rateLimited: false,
    error: null,
    ...rest,
  }
  if (phase === 'downloading') {
    base.phase = 'downloading'
    base.progress = { percent: (percent as number) ?? 0 }
    return base as unknown as UpdateStatusSnapshot
  }
  if (phase === 'error') {
    base.phase = 'error'
    base.error = { message: (errorMessageText as string) ?? 'boom' }
    return base as unknown as UpdateStatusSnapshot
  }
  base.phase = phase
  return base as unknown as UpdateStatusSnapshot
}

describe('SettingsScreen 升级段（core api WS 域零 IPC）', () => {
  let storage: ReturnType<typeof memoryStorage>

  function mountScreen() {
    return mount(SettingsScreen, { global: { plugins: [i18n] } })
  }

  beforeEach(() => {
    __resetPlatformForTesting()
    storage = memoryStorage()
    providePlatform({
      kind: 'mobile',
      storage,
      webSocket: { create: () => {
        throw new Error('not used in update tests')
      } },
    })
    progressSink.handler = null
    mockUpdateApi.getStatus.mockReset()
    mockUpdateApi.check.mockReset()
    mockUpdateApi.download.mockReset()
    mockUpdateApi.install.mockReset()
    mockUpdateApi.getStatus.mockResolvedValue(makeSnapshot('idle'))
    mockUpdateApi.onError.mockReturnValue(() => {})
  })

  afterEach(() => {
    disarmUpgradeInFlight()
    __resetPlatformForTesting()
  })

  it('挂载拉 status：downloading 快照渲染进度百分比（页面重载后进度仍可见）', async () => {
    mockUpdateApi.getStatus.mockResolvedValue(makeSnapshot('downloading', { percent: 40 }))
    const wrapper = mountScreen()
    await flushPromises()
    expect(wrapper.find('[data-testid="settings-update"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="settings-update-progress"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="settings-update-progress"]').attributes('aria-valuenow')).toBe('40')
    expect(wrapper.find('[data-testid="settings-update-status"]').text()).not.toBe('')
    wrapper.unmount()
  })

  it('downloaded 快照直接呈现「点击重启」态（重载后安装入口在场）', async () => {
    mockUpdateApi.getStatus.mockResolvedValue(makeSnapshot('downloaded', { preloadedVersion: '9.9.9' }))
    const wrapper = mountScreen()
    await flushPromises()
    expect(wrapper.find('[data-testid="settings-update-install"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="settings-update-download"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('preloaded 分流：idle 阶段预载包在场直接呈现安装态', async () => {
    mockUpdateApi.getStatus.mockResolvedValue(makeSnapshot('idle', { preloadedVersion: '9.9.9' }))
    const wrapper = mountScreen()
    await flushPromises()
    expect(wrapper.find('[data-testid="settings-update-install"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('preloaded 不抢 available 态：已检查出新版时呈现下载入口而非安装', async () => {
    mockUpdateApi.getStatus.mockResolvedValue(
      makeSnapshot('available', { preloadedVersion: '9.8.0', latestRelease: LATEST_RELEASE }),
    )
    const wrapper = mountScreen()
    await flushPromises()
    expect(wrapper.find('[data-testid="settings-update-download"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="settings-update-install"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('版本行展示当前版本与远端最新版本', async () => {
    mockUpdateApi.getStatus.mockResolvedValue(makeSnapshot('available', { latestRelease: LATEST_RELEASE }))
    const wrapper = mountScreen()
    await flushPromises()
    expect(wrapper.find('[data-testid="settings-update-version"]').text()).toContain('1.2.3')
    expect(wrapper.find('[data-testid="settings-update-version"]').text()).toContain('9.9.9')
    wrapper.unmount()
  })

  it('getStatus 拉取失败：不支持态显式呈现且无任何动作按钮（不留假入口）', async () => {
    mockUpdateApi.getStatus.mockRejectedValue(new Error('unwired'))
    const wrapper = mountScreen()
    await flushPromises()
    expect(wrapper.find('[data-testid="settings-update-unsupported"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="settings-update-unsupported-text"]').text()).not.toBe('')
    expect(wrapper.find('[data-testid="settings-update-check"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="settings-update-download"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="settings-update-install"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('下载走确认框：确认后 download 受理并切入进度态；取消不开流', async () => {
    mockUpdateApi.getStatus.mockResolvedValue(makeSnapshot('available', { latestRelease: LATEST_RELEASE }))
    mockUpdateApi.download.mockResolvedValue({ accepted: true, version: '9.9.9' })
    const wrapper = mountScreen()
    await flushPromises()
    await wrapper.find('[data-testid="settings-update-download"]').trigger('click')
    expect(wrapper.find('[data-testid="settings-update-confirm"]').exists()).toBe(true)
    await wrapper.find('[data-testid="settings-update-confirm-cancel"]').trigger('click')
    expect(mockUpdateApi.download).not.toHaveBeenCalled()
    await wrapper.find('[data-testid="settings-update-download"]').trigger('click')
    await wrapper.find('[data-testid="settings-update-confirm-accept"]').trigger('click')
    await flushPromises()
    expect(mockUpdateApi.download).toHaveBeenCalledTimes(1)
    expect(wrapper.find('[data-testid="settings-update-progress"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('进度广播推进：percent 递增可见，终帧 percent 100 自动切「点击重启」态', async () => {
    mockUpdateApi.getStatus.mockResolvedValue(makeSnapshot('downloading', { percent: 10 }))
    const wrapper = mountScreen()
    await flushPromises()
    expect(progressSink.handler).not.toBeNull()
    progressSink.handler!({ phase: 'downloading', progress: { percent: 60 } })
    await nextTick()
    expect(wrapper.find('[data-testid="settings-update-progress"]').attributes('aria-valuenow')).toBe('60')
    progressSink.handler!({ phase: 'downloading', progress: { percent: 100 } })
    await nextTick()
    expect(wrapper.find('[data-testid="settings-update-install"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="settings-update-progress"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('安装走确认框：确认后 install 受理且升级改位置位；离开设置页不清位（循环继续直到 connected）', async () => {
    mockUpdateApi.getStatus.mockResolvedValue(makeSnapshot('downloaded', { preloadedVersion: '9.9.9' }))
    mockUpdateApi.install.mockResolvedValue({ accepted: true, version: '9.9.9' })
    const wrapper = mountScreen()
    await flushPromises()
    await wrapper.find('[data-testid="settings-update-install"]').trigger('click')
    expect(wrapper.find('[data-testid="settings-update-confirm"]').exists()).toBe(true)
    await wrapper.find('[data-testid="settings-update-confirm-accept"]').trigger('click')
    await flushPromises()
    expect(mockUpdateApi.install).toHaveBeenCalledTimes(1)
    expect(upgradeInFlight.value).toBe(true)
    wrapper.unmount()
    expect(upgradeInFlight.value).toBe(true)
  })

  it('error 快照呈现错误文案与重试入口', async () => {
    mockUpdateApi.getStatus.mockResolvedValue(makeSnapshot('error', { errorMessageText: 'download failed' }))
    const wrapper = mountScreen()
    await flushPromises()
    expect(wrapper.find('[data-testid="settings-update-error"]').text()).toContain('download failed')
    expect(wrapper.find('[data-testid="settings-update-check"]').exists()).toBe(true)
    wrapper.unmount()
  })

  it('升级重连成功（connected 到达）自动拉 status 确认新版本', async () => {
    mockUpdateApi.getStatus.mockResolvedValue(makeSnapshot('downloaded', { preloadedVersion: '9.9.9' }))
    mockUpdateApi.install.mockResolvedValue({ accepted: true, version: '9.9.9' })
    const wrapper = mountScreen()
    await flushPromises()
    await wrapper.find('[data-testid="settings-update-install"]').trigger('click')
    await wrapper.find('[data-testid="settings-update-confirm-accept"]').trigger('click')
    await flushPromises()
    expect(mockUpdateApi.getStatus).toHaveBeenCalledTimes(1)
    coreState.value = 'failed'
    await nextTick()
    coreState.value = 'connected'
    await flushPromises()
    expect(mockUpdateApi.getStatus).toHaveBeenCalledTimes(2)
    wrapper.unmount()
  })
})
