import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import type { LatestReleaseInfo, UpdateErrorSnapshot, UpdateProgressFrame, UpdateStatusSnapshot } from '@taiji/shared'
import { markdownStubModule, renderMarkdownMock } from '../helpers/app-update-markdown-stub'
import { createMemoryAppUpdateIpc } from '../helpers/update-ipc-mock'
import type { MemoryAppUpdateIpc } from '../helpers/update-ipc-mock'
import type { AppUpdateControllerInternal } from '@/composables/features/settings/useAppUpdate'
import type { AppUpdateWsChannel, UpdateRouteState } from '@/composables/features/settings/use-app-update-ws'

const routeState = vi.hoisted(() => ({ remoteActive: false, upstreamReady: true }) as UpdateRouteState)

const settingsApi = vi.hoisted(() => {
  const holder: {
    progressCb: ((p: { stage: string; percent: number }) => void) | null
  } = { progressCb: null }
  return {
    holder,
    getProxyConfig: vi.fn(async () => ({ mode: 'system', httpProxy: '', httpsProxy: '' })),
    setProxyConfig: vi.fn(async () => {}),
    testProxy: vi.fn(async () => ({ success: true })),
    getUpdateSettings: vi.fn(async () => ({ preDownload: false, autoUpdate: false })),
    setUpdateSettings: vi.fn(async () => {}),
    getDataDir: vi.fn(async () => '~/.taiji-dev'),
    openUpdateManualDir: vi.fn(async () => ({ success: true })),
    onUpdateProgress: vi.fn((cb: (p: { stage: string; percent: number }) => void) => {
      holder.progressCb = cb
      return () => {
        holder.progressCb = null
      }
    }),
  }
})

const toastMock = vi.hoisted(() => ({ info: vi.fn(), error: vi.fn(), warning: vi.fn() }))

const coreUpdateApi = vi.hoisted(() => {
  const state = { getStatusCalls: 0, currentVersion: '2.3.4' }
  const makeSnapshot = (phase: UpdateStatusSnapshot['phase'], currentVersion: string, extra: Record<string, unknown> = {}): UpdateStatusSnapshot =>
    ({ phase, currentVersion, latestRelease: null, preloadedVersion: null, rateLimited: false, error: null, ...extra } as UpdateStatusSnapshot)
  return {
    state,
    makeSnapshot,
    getStatus: vi.fn(async () => {
      state.getStatusCalls++
      return makeSnapshot('idle', state.currentVersion)
    }),
    check: vi.fn(async () => makeSnapshot('idle', state.currentVersion)),
    download: vi.fn(async () => ({ accepted: true, version: 'x' })),
    install: vi.fn(async () => ({ accepted: true, version: 'x' })),
    onProgress: vi.fn(() => () => {}),
    onError: vi.fn(() => () => {}),
    onReceipt: vi.fn(() => () => {}),
  }
})

vi.mock('@taiji/ui/features/chat/markdown', () => markdownStubModule())

vi.mock('@/api/domains/settings', () => settingsApi)

vi.mock('@/composables/useToast', () => ({ useToast: () => toastMock }))

vi.mock('@/lib/ipc', () => ({
  getCompatibleRestartCapability: vi.fn(async () => ({ keepsPiAlive: true })),
  openExternal: vi.fn(async () => {}),
}))

vi.mock('@taiji/core/transport/api/domains/update', () => coreUpdateApi)

interface FakeWs extends AppUpdateWsChannel { // oe-exempt:20261228:test:测试假件形状契约，单实现常态
  counts: { getStatus: number; check: number; download: number; install: number }
  fireProgress(frame: UpdateProgressFrame): void
  fireError(snapshot: UpdateErrorSnapshot): void
  setSnapshot(snapshot: UpdateStatusSnapshot): void
  reset(): void
}

function makeFakeWs(): FakeWs {
  let snapshot: UpdateStatusSnapshot = coreUpdateApi.makeSnapshot('idle', coreUpdateApi.state.currentVersion)
  let progressCb: ((frame: UpdateProgressFrame) => void) | null = null
  let errorCb: ((s: UpdateErrorSnapshot) => void) | null = null
  const counts = { getStatus: 0, check: 0, download: 0, install: 0 }
  return {
    counts,
    async getStatus() {
      counts.getStatus++
      return await Promise.resolve(snapshot)
    },
    async check() {
      counts.check++
      return await Promise.resolve(snapshot)
    },
    async download() {
      counts.download++
      return { accepted: true, version: '0.9.0' }
    },
    async install() {
      counts.install++
      return { accepted: true, version: '0.9.0' }
    },
    onProgress(cb) {
      progressCb = cb
      return () => {
        progressCb = null
      }
    },
    onError(cb) {
      errorCb = cb
      return () => {
        errorCb = null
      }
    },
    onReceipt() {
      return () => {}
    },
    fireProgress(frame) {
      progressCb?.(frame)
    },
    fireError(s) {
      errorCb?.(s)
    },
    setSnapshot(s) {
      snapshot = s
    },
    reset() {
      counts.getStatus = 0
      counts.check = 0
      counts.download = 0
      counts.install = 0
      snapshot = coreUpdateApi.makeSnapshot('idle', coreUpdateApi.state.currentVersion)
    },
  }
}

interface PageHarness { // oe-exempt:20261228:test:测试harness装配契约，单实现常态
  ipc: MemoryAppUpdateIpc
  ws: FakeWs
  controller: AppUpdateControllerInternal
}

let harness: PageHarness | null = null
let wrapper: VueWrapper | null = null

vi.mock('@/composables/features/settings/useAppUpdate', async () => {
  const actual = await vi.importActual<
    typeof import('@/composables/features/settings/useAppUpdate')
  >('@/composables/features/settings/useAppUpdate')
  if (!harness) {
    const ipc = createMemoryAppUpdateIpc()
    const ws = makeFakeWs()
    const controller = actual.createAppUpdateController({ ipc, ws, route: () => ({ ...routeState }) })
    harness = { ipc, ws, controller }
  }
  return {
    ...actual,
    useAppUpdate: () => {
      const h = harness!
      h.controller.subscribeProgress()
      return {
        state: h.controller.state,
        checkForUpdate: h.controller.checkForUpdate,
        performDownload: h.controller.performDownload,
        performInstall: h.controller.performInstall,
        openFallbackUrl: h.controller.openFallbackUrl,
        initAutoCheck: h.controller.initAutoCheck,
        checkClientForUpdate: h.controller.checkClientForUpdate,
        performClientDownload: h.controller.performClientDownload,
        performClientInstall: h.controller.performClientInstall,
      }
    },
  }
})

function resetHarness(): void {
  const h = harness!
  Object.assign(h.controller.state, {
    state: 'idle',
    latestRelease: null,
    errorMessage: '',
    errorSuggestion: '',
    percent: 0,
    releaseNotesHtml: '',
  })
  h.ipc.checkForUpdate.mockReset()
  h.ipc.checkForUpdate.mockResolvedValue({ info: null, rateLimited: false })
  h.ipc.updateDownload.mockReset()
  h.ipc.updateDownload.mockResolvedValue({ downloaded: true })
  h.ipc.updateInstall.mockReset()
  h.ipc.updateInstall.mockResolvedValue({ triggerRestart: true })
  h.ipc.openExternal.mockReset()
  h.ipc.openExternal.mockResolvedValue(undefined)
  h.ipc.getPreloaded.mockReset()
  h.ipc.getPreloaded.mockResolvedValue(null)
  h.ipc.getPendingUpdate.mockReset()
  h.ipc.getPendingUpdate.mockResolvedValue(null)
  h.ipc.getLaunchResult.mockReset()
  h.ipc.getLaunchResult.mockResolvedValue(null)
  h.ipc.getUpdateSettings.mockReset()
  h.ipc.getUpdateSettings.mockResolvedValue({ preDownload: false, autoUpdate: false })
  h.ws.reset()
  routeState.remoteActive = false
  routeState.upstreamReady = true
  coreUpdateApi.state.getStatusCalls = 0
  coreUpdateApi.state.currentVersion = '2.3.4'
  settingsApi.getProxyConfig.mockReset()
  settingsApi.getProxyConfig.mockResolvedValue({ mode: 'system', httpProxy: '', httpsProxy: '' })
  settingsApi.setProxyConfig.mockReset()
  settingsApi.setProxyConfig.mockResolvedValue(undefined)
  settingsApi.testProxy.mockReset()
  settingsApi.testProxy.mockResolvedValue({ success: true })
  settingsApi.getUpdateSettings.mockReset()
  settingsApi.getUpdateSettings.mockResolvedValue({ preDownload: false, autoUpdate: false })
  settingsApi.setUpdateSettings.mockReset()
  settingsApi.setUpdateSettings.mockResolvedValue(undefined)
  settingsApi.getDataDir.mockReset()
  settingsApi.getDataDir.mockResolvedValue('~/.taiji-dev')
  settingsApi.openUpdateManualDir.mockReset()
  settingsApi.openUpdateManualDir.mockResolvedValue({ success: true })
  toastMock.info.mockReset()
  toastMock.error.mockReset()
  toastMock.warning.mockReset()
  renderMarkdownMock.mockReset()
  renderMarkdownMock.mockResolvedValue('<p>notes</p>')
}

async function mountUpdatePage(opts?: { wsSnapshot?: UpdateStatusSnapshot }): Promise<VueWrapper> {
  resetHarness()
  if (opts?.wsSnapshot !== undefined) harness!.ws.setSnapshot(opts.wsSnapshot)
  const { default: UpdatePage } = await import('@/components/settings/update/UpdatePage.vue')
  wrapper = mount(UpdatePage)
  await flushPromises()
  return wrapper
}

function makeRelease(version: string): LatestReleaseInfo {
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: `notes ${version}`,
    publishedAt: '2026-07-01T00:00:00Z',
    htmlUrl: 'https://example.com/release',
    assets: {},
    compat: {
      schemaVersion: 1,
      canonicalVersion: 1,
      generatedBy: 'test',
      fromRange: 1,
      entries: [
        {
          fromVersion: '0.0.0-test',
          decision: 'compatible' as const,
          reasons: [],
          fastPath: true,
          faces: [],
          reportHash: 'a'.repeat(64),
          chain: [],
        },
      ],
    },
  }
}

function downloadingSnapshot(percent: number): UpdateStatusSnapshot {
  return coreUpdateApi.makeSnapshot('downloading', coreUpdateApi.state.currentVersion, {
    latestRelease: makeRelease('0.9.0'),
    progress: { percent, bytes: 1024 },
  })
}

beforeAll(async () => {
  await import('@/components/settings/update/UpdatePage.vue')
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  document.body.innerHTML = ''
})

describe('UpdatePage 双版本双按钮（C-UI-1）', () => {
  it('首屏渲染双版本区：客户端 pill + 本机客户端标注 + 服务端 pill（WS currentVersion）+ 所连服务端标注 + 双检查按钮', async () => {
    const w = await mountUpdatePage()
    expect(w.find('[data-testid="current-version-pill"]').text()).toBe('v0.0.0-test')
    expect(w.text()).toContain('本机客户端')
    expect(w.find('[data-testid="server-version-pill"]').text()).toBe('v2.3.4')
    expect(w.text()).toContain('所连服务端')
    expect(w.find('[data-testid="client-update-check"]').exists()).toBe(true)
    expect(w.find('[data-testid="settings-update-check"]').exists()).toBe(true)
  })

  it('客户端检查走本机 IPC 面：force 透传 + WS 域零调用', async () => {
    const { ipc, ws } = harness!
    const w = await mountUpdatePage()
    await w.find('[data-testid="client-update-check"]').trigger('click')
    await flushPromises()
    expect(ipc.checkForUpdate).toHaveBeenCalledTimes(1)
    expect(ipc.checkForUpdate).toHaveBeenCalledWith({ force: true })
    expect(ws.counts.check).toBe(0)
  })

  it('客户端检查命中新版本 → available 渲染版本号，下载走 IPC 面（WS 域零调用）→ downloaded 呈现安装入口', async () => {
    const { ipc, ws } = harness!
    const w = await mountUpdatePage()
    ipc.checkForUpdate.mockResolvedValue({ info: makeRelease('1.2.3'), rateLimited: false })
    await w.find('[data-testid="client-update-check"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="client-update-version"]').text()).toContain('v1.2.3')
    await w.find('[data-testid="client-update-download"]').trigger('click')
    await flushPromises()
    expect(ipc.updateDownload).toHaveBeenCalledTimes(1)
    expect(ipc.updateDownload).toHaveBeenCalledWith('1.2.3')
    expect(ws.counts.download).toBe(0)
    expect(w.find('[data-testid="client-update-install"]').exists()).toBe(true)
  })

  it('客户端安装走 IPC 面：确认 Dialog → updateInstall + WS 域零调用 → 即将重启', async () => {
    const { ipc, ws } = harness!
    const w = await mountUpdatePage()
    ipc.checkForUpdate.mockResolvedValue({ info: makeRelease('1.2.3'), rateLimited: false })
    await w.find('[data-testid="client-update-check"]').trigger('click')
    await flushPromises()
    await w.find('[data-testid="client-update-download"]').trigger('click')
    await flushPromises()
    await w.find('[data-testid="client-update-install"]').trigger('click')
    await flushPromises()
    const confirm = document.body.querySelector('[data-testid="client-update-confirm-install"]')
    expect(confirm).not.toBeNull()
    ;(confirm as HTMLElement).click()
    await flushPromises()
    expect(ipc.updateInstall).toHaveBeenCalledTimes(1)
    expect(ws.counts.install).toBe(0)
    expect(w.find('[data-testid="client-update-restarting"]').exists()).toBe(true)
    expect(w.text()).toContain('即将重启')
    w.unmount()
    wrapper = null
  })

  it('服务端检查走 WS update 域：ws.check 一次 + IPC 面零调用', async () => {
    const { ipc, ws } = harness!
    const w = await mountUpdatePage()
    await w.find('[data-testid="settings-update-check"]').trigger('click')
    await flushPromises()
    expect(ws.counts.check).toBe(1)
    expect(ipc.checkForUpdate).not.toHaveBeenCalled()
  })

  it('服务端下载与安装走 WS update 域：available→download、downloaded→重启确认→install，IPC 面零调用', async () => {
    const { ipc, ws, controller } = harness!
    const w = await mountUpdatePage()
    Object.assign(controller.state, { state: 'available', latestRelease: makeRelease('0.9.0') })
    await nextTick()
    await w.find('[data-testid="settings-update-download"]').trigger('click')
    await flushPromises()
    expect(ws.counts.download).toBe(1)
    expect(ipc.updateDownload).not.toHaveBeenCalled()
    Object.assign(controller.state, { state: 'downloaded' })
    await nextTick()
    await w.find('[data-testid="settings-update-install"]').trigger('click')
    await flushPromises()
    const confirm = document.body.querySelector('[data-testid="settings-update-confirm-install"]')
    expect(confirm).not.toBeNull()
    ;(confirm as HTMLElement).click()
    await flushPromises()
    expect(ws.counts.install).toBe(1)
    expect(ipc.updateInstall).not.toHaveBeenCalled()
    w.unmount()
    wrapper = null
  })

  it('态混淆拒绝：remote 未就绪时服务端检查拒绝且不回落 IPC 面（fail-visible error 显形）', async () => {
    const { ipc, ws, controller } = harness!
    const w = await mountUpdatePage()
    routeState.remoteActive = true
    routeState.upstreamReady = false
    await w.find('[data-testid="settings-update-check"]').trigger('click')
    await flushPromises()
    expect(controller.state.state).toBe('error')
    expect(ws.counts.check).toBe(0)
    expect(ipc.checkForUpdate).not.toHaveBeenCalled()
    expect(w.find('[data-testid="settings-update-error"]').exists()).toBe(true)
    expect(w.text()).toContain('网络不可达，请检查连接或前往下载页')
  })

  it('态混淆拒绝：remote 未就绪时客户端检查显式本机意图照走 IPC 面，不打 WS 域', async () => {
    const { ipc, ws } = harness!
    const w = await mountUpdatePage()
    routeState.remoteActive = true
    routeState.upstreamReady = false
    await w.find('[data-testid="client-update-check"]').trigger('click')
    await flushPromises()
    expect(ipc.checkForUpdate).toHaveBeenCalledTimes(1)
    expect(ws.counts.check).toBe(0)
  })

  it('9 态适配：挂载即拉 status 快照 downloading 渲染进度（downloading 阶段含 percent）', async () => {
    const w = await mountUpdatePage({ wsSnapshot: downloadingSnapshot(42) })
    expect(w.text()).toContain('下载中 42%')
    expect(w.text()).not.toContain('下载中 0%')
  })

  it('9 态适配：页面重载（重新挂载）后 downloading 进度仍可见', async () => {
    const first = await mountUpdatePage({ wsSnapshot: downloadingSnapshot(42) })
    expect(first.text()).toContain('下载中 42%')
    first.unmount()
    wrapper = null
    document.body.innerHTML = ''
    const second = await mountUpdatePage({ wsSnapshot: downloadingSnapshot(42) })
    expect(second.text()).toContain('下载中 42%')
  })

  it('下载完成自动切重启入口：WS progress 广播 percent=100 → downloaded 重启按钮自动在场（无手动刷新）', async () => {
    const { ws } = harness!
    const w = await mountUpdatePage()
    expect(w.find('[data-testid="settings-update-install"]').exists()).toBe(false)
    ws.fireProgress({ phase: 'downloading', progress: { percent: 100 } })
    await nextTick()
    expect(w.find('[data-testid="settings-update-install"]').exists()).toBe(true)
  })

  it('客户端下载异步受理：IPC 进度推送推进百分比（66%）→ 完成切 downloaded', async () => {
    const { ipc } = harness!
    let settle: ((v: { downloaded: boolean }) => void) | null = null
    const w = await mountUpdatePage()
    ipc.checkForUpdate.mockResolvedValue({ info: makeRelease('1.2.3'), rateLimited: false })
    ipc.updateDownload.mockImplementation(
      () =>
        new Promise<{ downloaded: boolean }>((resolve) => {
          settle = resolve
        }),
    )
    await w.find('[data-testid="client-update-check"]').trigger('click')
    await flushPromises()
    await w.find('[data-testid="client-update-download"]').trigger('click')
    await nextTick()
    settingsApi.holder.progressCb?.({ stage: 'downloading', percent: 66 })
    await nextTick()
    expect(w.find('[data-testid="client-update-progress"]').text()).toContain('66%')
    ;(settle as unknown as ((v: { downloaded: boolean }) => void) | undefined)?.({ downloaded: true })
    await flushPromises()
    expect(w.find('[data-testid="client-update-install"]').exists()).toBe(true)
  })

  it('客户端检查无新版回 idle：检查按钮恢复在场', async () => {
    const w = await mountUpdatePage()
    await w.find('[data-testid="client-update-check"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="client-update-check"]').exists()).toBe(true)
    expect(w.find('[data-testid="client-update-version"]').exists()).toBe(false)
  })
})

describe('updatePage i18n 双侧键齐备', () => {
  it('zh-CN / en-US updatePage 段 key 集合一致且语义对应（clientLabel/serverLabel/serverVersionUnavailable）', async () => {
    const zh = (await import('@/i18n/locales/zh-CN/updatePage')).default
    const en = (await import('@/i18n/locales/en-US/updatePage')).default
    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()
    expect(zhKeys).toEqual(enKeys)
    expect(zhKeys).toEqual(['clientLabel', 'serverLabel', 'serverVersionUnavailable'])
    for (const key of zhKeys) {
      expect(String(zh[key as keyof typeof zh]).length).toBeGreaterThan(0)
      expect(String(en[key as keyof typeof en]).length).toBeGreaterThan(0)
    }
  })
})
