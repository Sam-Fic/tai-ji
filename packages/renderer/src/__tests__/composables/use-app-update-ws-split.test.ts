import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { effectScope } from 'vue'
import type { EffectScope } from 'vue'
import type {
  LatestReleaseInfo,
  UpdateActionReceipt,
  UpdateErrorSnapshot,
  UpdateProgressFrame,
  UpdateStatusSnapshot,
} from '@taiji/shared'
import { markdownStubModule, renderMarkdownMock } from '../helpers/app-update-markdown-stub'
import { createMemoryAppUpdateIpc, type MemoryAppUpdateIpc } from '../helpers/update-ipc-mock'
import {
  createAppUpdateController,
  type AppUpdateControllerInternal,
} from '@/composables/features/settings/useAppUpdate'
import type { AppUpdateWsChannel, UpdateRouteState } from '@/composables/features/settings/use-app-update-ws'
import { REMOTE_NOT_READY_ERROR } from '@/composables/features/settings/use-app-update-ws'

vi.mock('@taiji/ui/features/chat/markdown', () => markdownStubModule())

beforeEach(() => {
  renderMarkdownMock.mockResolvedValue('<p>notes</p>')
})

interface FakeWs extends AppUpdateWsChannel { // oe-exempt:20261228:test:测试假件形状契约，单实现常态
  getStatusCount: number
  checkCount: number
  checkForces: Array<boolean | undefined>
  downloadCount: number
  installCount: number
  fireProgress(frame: UpdateProgressFrame): void
  fireError(snapshot: UpdateErrorSnapshot): void
  fireReceipt(receipt: UpdateActionReceipt): void
}

function makeRelease(version: string): LatestReleaseInfo {
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: `notes for ${version}`,
    publishedAt: '2026-07-01T00:00:00Z',
    htmlUrl: 'https://example.com/release',
    assets: {},
  }
}

function idleSnapshot(latestRelease: LatestReleaseInfo | null): UpdateStatusSnapshot {
  return { phase: 'idle', currentVersion: '1.0.0', latestRelease, preloadedVersion: null, rateLimited: false, error: null }
}

function availableSnapshot(latestRelease: LatestReleaseInfo): UpdateStatusSnapshot {
  return { phase: 'available', currentVersion: '1.0.0', latestRelease, preloadedVersion: null, rateLimited: false, error: null }
}

function errorSnapshot(message: string, errorCode?: string): UpdateErrorSnapshot {
  return {
    phase: 'error',
    currentVersion: '1.0.0',
    latestRelease: null,
    preloadedVersion: null,
    rateLimited: false,
    error: { message, errorCode },
  }
}

function downloadedSnapshot(latestRelease: LatestReleaseInfo): UpdateStatusSnapshot {
  return {
    phase: 'downloaded',
    currentVersion: '1.0.0',
    latestRelease,
    preloadedVersion: latestRelease.version,
    rateLimited: false,
    error: null,
  }
}

function createFakeWs(snapshot: UpdateStatusSnapshot): FakeWs {
  let progressCb: ((frame: UpdateProgressFrame) => void) | null = null
  let errorCb: ((snapshot: UpdateErrorSnapshot) => void) | null = null
  let receiptCb: ((receipt: UpdateActionReceipt) => void) | null = null
  let nextSnapshot = snapshot
  const ws: FakeWs = {
    getStatusCount: 0,
    checkCount: 0,
    checkForces: [],
    downloadCount: 0,
    installCount: 0,
    getStatus: async () => {
      ws.getStatusCount++
      return nextSnapshot
    },
    check: async (force?: boolean) => {
      ws.checkCount++
      ws.checkForces.push(force)
      return nextSnapshot
    },
    download: async (): Promise<UpdateActionReceipt> => {
      ws.downloadCount++
      return { accepted: true, version: '0.9.0' }
    },
    install: async (): Promise<UpdateActionReceipt> => {
      ws.installCount++
      return { accepted: true, version: '0.9.0' }
    },
    onProgress: (cb) => {
      progressCb = cb
      return () => {
        progressCb = null
      }
    },
    onError: (cb) => {
      errorCb = cb
      return () => {
        errorCb = null
      }
    },
    onReceipt: (cb) => {
      receiptCb = cb
      return () => {
        receiptCb = null
      }
    },
    fireProgress: (frame) => progressCb?.(frame),
    fireError: (snap) => errorCb?.(snap),
    fireReceipt: (receipt) => receiptCb?.(receipt),
  }
  return ws
}

describe('useAppUpdate 分流路由（local / remote / 未就绪）', () => {
  let ipc: MemoryAppUpdateIpc
  let ws: FakeWs
  let routeState: UpdateRouteState
  let controller: AppUpdateControllerInternal

  beforeEach(() => {
    ipc = createMemoryAppUpdateIpc()
    ipc.checkForUpdate.mockResolvedValue({ info: null, rateLimited: false })
    ipc.updateDownload.mockResolvedValue({ downloaded: true })
    ipc.updateInstall.mockResolvedValue({ triggerRestart: true })
    ipc.getPreloaded.mockResolvedValue(null)
    ipc.getPendingUpdate.mockResolvedValue(null)
    ipc.getLaunchResult.mockResolvedValue(null)
    ipc.getUpdateSettings.mockResolvedValue({ preDownload: false, autoUpdate: true })
    ws = createFakeWs(availableSnapshot(makeRelease('0.9.0')))
    routeState = { remoteActive: false, upstreamReady: true }
    controller = createAppUpdateController({ ipc, ws, route: () => routeState })
    controller.state.latestRelease = makeRelease('0.9.0')
    controller.state.state = 'available'
  })

  it('local 态：升级动作走 WS update 域，本机 IPC 面零调用', async () => {
    await controller.checkForUpdate(true, 'manual')
    expect(ws.checkCount).toBe(1)
    expect(ws.checkForces).toEqual([true])
    expect(ipc.checkForUpdate).not.toHaveBeenCalled()

    await controller.performDownload()
    expect(ws.downloadCount).toBe(1)
    expect(ipc.updateDownload).not.toHaveBeenCalled()

    await controller.performInstall()
    expect(ws.installCount).toBe(1)
    expect(ipc.updateInstall).not.toHaveBeenCalled()
  })

  it('remote 态：服务端（所连端）升级走 WS update 域，本机 IPC 面零调用', async () => {
    routeState = { remoteActive: true, upstreamReady: true }
    await controller.checkForUpdate(true, 'manual')
    expect(ws.checkCount).toBe(1)
    expect(ws.checkForces).toEqual([true])
    expect(ipc.checkForUpdate).not.toHaveBeenCalled()

    await controller.performDownload()
    expect(ws.downloadCount).toBe(1)
    expect(ipc.updateDownload).not.toHaveBeenCalled()

    await controller.performInstall()
    expect(ws.installCount).toBe(1)
    expect(ipc.updateInstall).not.toHaveBeenCalled()
  })

  it('remote 态：客户端（本机）升级走本机 update:* IPC 面，WS 域零调用', async () => {
    routeState = { remoteActive: true, upstreamReady: true }
    const checkResult = await controller.checkClientForUpdate(true)
    expect(checkResult).toEqual({ info: null, rateLimited: false })
    expect(ipc.checkForUpdate).toHaveBeenCalledWith({ force: true })
    expect(ws.checkCount).toBe(0)

    const downloadResult = await controller.performClientDownload('0.9.0')
    expect(downloadResult).toEqual({ downloaded: true })
    expect(ipc.updateDownload).toHaveBeenCalledWith('0.9.0')
    expect(ws.downloadCount).toBe(0)

    await controller.performClientInstall()
    expect(ipc.updateInstall).toHaveBeenCalledTimes(1)
    expect(ws.installCount).toBe(0)
  })

  it('未就绪：check 拒绝回落本机（fail-visible，两通道零调用）', async () => {
    routeState = { remoteActive: true, upstreamReady: false }
    await controller.checkForUpdate(true, 'manual')
    expect(controller.state.state).toBe('error')
    expect(ws.checkCount).toBe(0)
    expect(ipc.checkForUpdate).not.toHaveBeenCalled()
  })

  it('未就绪：download / install 拒绝回落本机（错误显式，两通道零调用）', async () => {
    routeState = { remoteActive: true, upstreamReady: false }
    await controller.performDownload()
    expect(controller.state.state).toBe('error')
    expect(controller.state.errorMessage).toBe(REMOTE_NOT_READY_ERROR)
    expect(ws.downloadCount).toBe(0)
    expect(ipc.updateDownload).not.toHaveBeenCalled()

    controller.state.state = 'available'
    controller.state.errorMessage = ''
    await controller.performInstall()
    expect(controller.state.state).toBe('error')
    expect(controller.state.errorMessage).toBe(REMOTE_NOT_READY_ERROR)
    expect(ws.installCount).toBe(0)
    expect(ipc.updateInstall).not.toHaveBeenCalled()
  })

  it('未就绪：客户端显式本机意图不属回落，照走 IPC 面', async () => {
    routeState = { remoteActive: true, upstreamReady: false }
    await controller.performClientInstall()
    expect(ipc.updateInstall).toHaveBeenCalledTimes(1)
    expect(ws.installCount).toBe(0)
    expect(controller.state.state).toBe('available')
  })
})

describe('WS 广播进入 9 态状态机', () => {
  let ipc: MemoryAppUpdateIpc
  let ws: FakeWs
  let controller: AppUpdateControllerInternal
  let scope: EffectScope

  beforeEach(() => {
    ipc = createMemoryAppUpdateIpc()
    ipc.checkForUpdate.mockResolvedValue({ info: null, rateLimited: false })
    ws = createFakeWs(idleSnapshot(null))
    controller = createAppUpdateController({
      ipc,
      ws,
      route: () => ({ remoteActive: false, upstreamReady: true }),
    })
    scope = effectScope()
    scope.run(() => {
      controller.subscribeProgress()
    })
  })

  afterEach(() => {
    scope.stop()
  })

  it('progress 广播逐阶段进入状态机，终值 100 切 downloaded', () => {
    ws.fireProgress({ phase: 'downloading', progress: { percent: 42 } })
    expect(controller.state.state).toBe('downloading')
    expect(controller.state.percent).toBe(42)

    ws.fireProgress({ phase: 'downloading', progress: { percent: 100 } })
    expect(controller.state.state).toBe('downloaded')

    ws.fireProgress({ phase: 'replacing', progress: { percent: 100 } })
    expect(controller.state.state).toBe('replacing')

    ws.fireProgress({ phase: 'restarting', progress: { percent: 100 } })
    expect(controller.state.state).toBe('restarting')
  })

  it('error 广播进入状态机（unsupported 码 / 普通错误文案）', () => {
    ws.fireError(errorSnapshot('当前平台不支持自动升级', 'UPDATE_UNSUPPORTED_PLATFORM'))
    expect(controller.state.state).toBe('unsupported')

    ws.fireError(errorSnapshot('下载校验失败'))
    expect(controller.state.state).toBe('error')
    expect(controller.state.errorMessage).toBe('下载校验失败')
  })

  it('WS 模式下本机 IPC 推送不误投状态机', () => {
    ipc.fireProgress({ stage: 'downloading', percent: 77 })
    expect(controller.state.state).toBe('idle')
    expect(controller.state.percent).toBe(0)

    ipc.fireError({ stage: 'downloading', message: '本机错误不入所连端状态机' })
    expect(controller.state.state).toBe('idle')
    expect(controller.state.errorMessage).toBe('')
  })
})

describe('恢复可见即拉 status（autocheck 调度退役）', () => {
  let ipc: MemoryAppUpdateIpc
  let ws: FakeWs
  let controller: AppUpdateControllerInternal
  let scope: EffectScope

  function setHidden(hidden: boolean): void {
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden)
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(hidden ? 'hidden' : 'visible')
  }

  beforeEach(() => {
    vi.useFakeTimers()
    ipc = createMemoryAppUpdateIpc()
    ipc.getPreloaded.mockResolvedValue(null)
    ipc.getPendingUpdate.mockResolvedValue(null)
    ipc.getLaunchResult.mockResolvedValue(null)
    ipc.getUpdateSettings.mockResolvedValue({ preDownload: false, autoUpdate: true })
    ws = createFakeWs(downloadedSnapshot(makeRelease('0.9.0')))
    controller = createAppUpdateController({
      ipc,
      ws,
      route: () => ({ remoteActive: false, upstreamReady: true }),
    })
    scope = effectScope()
    setHidden(false)
  })

  afterEach(() => {
    scope.stop()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('initAutoCheck 拉一次 status，恢复可见与 pageshow 各拉一次，零定时器', async () => {
    scope.run(() => {
      controller.initAutoCheck()
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(ws.getStatusCount).toBe(1)
    expect(controller.state.state).toBe('downloaded')
    expect(vi.getTimerCount()).toBe(0)

    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(ws.getStatusCount).toBe(2)

    window.dispatchEvent(new Event('pageshow'))
    await vi.advanceTimersByTimeAsync(0)
    expect(ws.getStatusCount).toBe(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('hidden 态 visibilitychange 不拉 status', async () => {
    scope.run(() => {
      controller.initAutoCheck()
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(ws.getStatusCount).toBe(1)

    setHidden(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await vi.advanceTimersByTimeAsync(0)
    expect(ws.getStatusCount).toBe(1)
  })

  it('单通道形态（无 ws）：initAutoCheck 恢复链照走，零定时器零 listener', async () => {
    const legacy = createAppUpdateController({ ipc })
    scope.run(() => {
      legacy.initAutoCheck()
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(ipc.getPreloaded).toHaveBeenCalledTimes(1)
    expect(ipc.getPendingUpdate).toHaveBeenCalledTimes(1)
    expect(ipc.getLaunchResult).toHaveBeenCalledTimes(1)
    expect(ipc.getUpdateSettings).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)

    const before = ipc.getPreloaded.mock.calls.length
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('pageshow'))
    await vi.advanceTimersByTimeAsync(0)
    expect(ipc.getPreloaded.mock.calls.length).toBe(before)
  })
})


describe('useAppUpdate WS install 收终回执收敛（piOnly）', () => {
  let ipc: MemoryAppUpdateIpc
  let ws: FakeWs
  let controller: AppUpdateControllerInternal
  let scope: EffectScope

  beforeEach(() => {
    ipc = createMemoryAppUpdateIpc()
    ws = createFakeWs(downloadedSnapshot(makeRelease('0.9.0')))
    scope = effectScope()
    scope.run(() => {
      controller = createAppUpdateController({ ipc, ws, route: () => ({ remoteActive: false, upstreamReady: true }) })
      controller.subscribeProgress()
    })
  })

  afterEach(() => {
    scope.stop()
  })

  it('piOnly=true 收终回执 → idle + 清 latestRelease（pi-only 支不卡 restarting）', () => {
    controller.state.state = 'restarting'
    ws.fireReceipt({ accepted: true, version: '0.9.0', piOnly: true })
    expect(controller.state.state).toBe('idle')
    expect(controller.state.latestRelease).toBeNull()
  })

  it('piOnly 缺省（全量安装支）收终回执 → restarting', () => {
    ws.fireReceipt({ accepted: true, version: '0.9.0' })
    expect(controller.state.state).toBe('restarting')
  })

  it('WS install 受理后保持 replacing（无过早 restarting，终态收敛归 onReceipt）', async () => {
    await controller.performInstall()
    expect(ws.installCount).toBe(1)
    expect(controller.state.state).toBe('replacing')
    ws.fireReceipt({ accepted: true, version: '0.9.0' })
    expect(controller.state.state).toBe('restarting')
  })

  it('WS install 受理后 piOnly=true 回执直接收敛 idle（不经过 restarting）', async () => {
    await controller.performInstall()
    expect(controller.state.state).toBe('replacing')
    ws.fireReceipt({ accepted: true, version: '0.9.0', piOnly: true })
    expect(controller.state.state).toBe('idle')
  })
})
