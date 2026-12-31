import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { CompatManifest, LatestReleaseInfo } from '@taiji/shared'
import {
  B1_UPDATE_CHECK_REQUEST_TYPE,
  B1_UPDATE_DOWNLOAD_REQUEST_TYPE,
  B1_UPDATE_INSTALL_ACCEPTED_TYPE,
  B1_UPDATE_INSTALL_REQUEST_TYPE,
  B1_UPDATE_PROGRESS_TYPE,
  B1_UPDATE_PROXY_HINT_TYPE,
  B1_UPDATE_RESULT_TYPE,
  PI_VERSION,
} from '@taiji/shared'
import { app } from 'electron'

const handlers = new Map<string, (...args: unknown[]) => unknown>()

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, fn: (...args: unknown[]) => unknown) => {
      handlers.set(channel, fn)
    },
  },
  app: {
    getVersion: vi.fn(() => '0.8.14'),
    quit: vi.fn(),
  },
  shell: {
    openPath: vi.fn(async () => ''),
  },
}))

const preloadedMocks = vi.hoisted(() => ({
  readPreloadedUpdateRaw: vi.fn<(v: string) => Promise<{ release: LatestReleaseInfo; filePath: string } | null>>(),
  writePreloadedUpdate: vi.fn(),
  clearPreloadedUpdate: vi.fn(),
}))
vi.mock('../update/preloaded-update.js', () => ({
  readPreloadedUpdateRaw: preloadedMocks.readPreloadedUpdateRaw,
  writePreloadedUpdate: preloadedMocks.writePreloadedUpdate,
  readPreloadedUpdate: vi.fn(),
  clearPreloadedUpdate: preloadedMocks.clearPreloadedUpdate,
}))

const piMocks = vi.hoisted(() => ({
  ensurePiInstalled: vi.fn<(dataDir: string | undefined, version: string, onProgress?: (downloaded: number, total?: number) => void) => Promise<unknown>>(),
  hasInstalledPi: vi.fn<(dataDir: string | undefined, version: string) => boolean>(),
  resolveInstalledPiVersion: vi.fn<(dataDir: string | undefined, target?: string) => string>(),
}))
vi.mock('../update/pi-guidance.js', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  ensurePiInstalled: piMocks.ensurePiInstalled,
}))
vi.mock('../update/pi-runtime-cache.js', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  hasInstalledPi: piMocks.hasInstalledPi,
  resolveInstalledPiVersion: piMocks.resolveInstalledPiVersion,
}))

const proxyMocks = vi.hoisted(() => ({
  readProxyConfig: vi.fn<() => unknown>(),
  resolveProxyUrl: vi.fn<(config: unknown) => string | undefined>(),
}))
vi.mock('../update/proxy-config.js', async (importOriginal) => ({
  ...(await importOriginal() as Record<string, unknown>),
  readProxyConfig: proxyMocks.readProxyConfig,
  resolveProxyUrl: proxyMocks.resolveProxyUrl,
}))

import { registerUpdateHandlers } from '../gateway/update-handlers.js'
import {
  acceptB1RuntimeFrame,
  clearB1RuntimeChannel,
  dispatchB1Frame,
  notifyB1RuntimeReady,
  onB1Frame,
  sendB1FrameToRuntime,
  setB1RuntimeChannel,
} from '../update/b1-ipc.js'
import type { IUpdateOrchestrator } from '../update/orchestrator.js'
import { getUpdateResultFile } from '../update/constants.js'

const sendSpy = vi.fn()
const mockMainWindow = {
  isDestroyed: vi.fn(() => false),
  webContents: { send: sendSpy },
}

type FakeChild = {
  sent: unknown[]
  exitCode: number | null
  signalCode: string | null
  connected: boolean
  send: (frame: unknown) => boolean
}

function makeFakeChild(): FakeChild {
  return {
    sent: [],
    exitCode: null,
    signalCode: null,
    connected: true,
    send(frame: unknown) {
      this.sent.push(frame)
      return true
    },
  }
}

const FIXTURE: LatestReleaseInfo = {
  version: '0.9.0',
  tagName: 'v0.9.0',
  releaseNotes: '## changes',
  publishedAt: '2025-12-01T00:00:00Z',
  htmlUrl: 'https://github.com/zhushanwen321/tai-ji/releases/tag/v0.9.0',
  assets: {
    macArm64Dmg: {
      name: 'TaiJi-mac-arm64.dmg',
      downloadUrl: 'https://github.com/zhushanwen321/tai-ji/releases/download/v0.9.0/TaiJi-mac-arm64.dmg',
      size: 1000,
      sha256: 'a'.repeat(64),
    },
  },
}

const COMPAT: CompatManifest = {
  schemaVersion: 1,
  canonicalVersion: 1,
  generatedBy: 'scripts/compat/judge.mjs',
  fromRange: 12,
  entries: [{
    fromVersion: '0.9.0',
    decision: 'compatible',
    reasons: [],
    fastPath: true,
    faces: [],
    reportHash: 'c'.repeat(64),
    chain: [],
  }],
}

function register(extra: Record<string, unknown> = {}): FakeChild {
  handlers.clear()
  const child = makeFakeChild()
  setB1RuntimeChannel(child as never)
  registerUpdateHandlers({
    getMainWindow: () => mockMainWindow as never,
    ...extra,
  } as never)
  return child
}

function framesOfType(child: FakeChild, type: string): Array<Record<string, unknown>> {
  return child.sent.filter((frame) => (frame as { type?: string }).type === type) as Array<Record<string, unknown>>
}


beforeEach(() => {
  handlers.clear()
  vi.clearAllMocks()
  sendSpy.mockClear()
  vi.mocked(app.getVersion).mockReturnValue('0.8.14')
  preloadedMocks.readPreloadedUpdateRaw.mockReset()
  preloadedMocks.readPreloadedUpdateRaw.mockResolvedValue(null)
  piMocks.hasInstalledPi.mockReset()
  piMocks.hasInstalledPi.mockReturnValue(true)
  piMocks.ensurePiInstalled.mockReset()
  piMocks.ensurePiInstalled.mockResolvedValue({})
  piMocks.resolveInstalledPiVersion.mockReset()
  piMocks.resolveInstalledPiVersion.mockReturnValue(PI_VERSION)
  proxyMocks.readProxyConfig.mockReset()
  proxyMocks.readProxyConfig.mockReturnValue({ mode: 'disabled' })
  proxyMocks.resolveProxyUrl.mockReset()
  proxyMocks.resolveProxyUrl.mockReturnValue(undefined)
})

afterEach(() => {
  clearB1RuntimeChannel()
  vi.restoreAllMocks()
})

describe('b1 消息族受理正反（acceptB1RuntimeFrame）', () => {
  function spyDispatch(): ReturnType<typeof vi.fn> {
    const spy = vi.fn()
    const off = onB1Frame(spy)
    return Object.assign(spy, { off })
  }

  it('install 请求帧 → accepted 且分发到受理器', () => {
    const spy = spyDispatch()
    expect(acceptB1RuntimeFrame({ type: B1_UPDATE_INSTALL_REQUEST_TYPE })).toBe('accepted')
    expect(spy).toHaveBeenCalledTimes(1)
    spy.off()
  })

  it('进度帧 → accepted 且分发', () => {
    const spy = spyDispatch()
    const frame = { type: B1_UPDATE_PROGRESS_TYPE, phase: 'downloading', progress: { percent: 10 } }
    expect(acceptB1RuntimeFrame(frame)).toBe('accepted')
    expect(spy).toHaveBeenCalledWith(frame)
    spy.off()
  })

  it('check/download 结果回帧 → accepted 且分发', () => {
    const spy = spyDispatch()
    const checkFrame = { type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'success', checkResult: { info: null, rateLimited: false }, resultRef: null, error: null }
    expect(acceptB1RuntimeFrame(checkFrame)).toBe('accepted')
    const downloadFrame = { type: B1_UPDATE_RESULT_TYPE, action: 'download', outcome: 'success', checkResult: null, resultRef: { kind: 'preloaded-json', path: '/tmp/preloaded-update.json' }, error: null }
    expect(acceptB1RuntimeFrame(downloadFrame)).toBe('accepted')
    expect(spy).toHaveBeenCalledTimes(2)
    spy.off()
  })

  it('install 结果帧自 runtime 到达 → direction-drift 不分发', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const spy = spyDispatch()
    const frame = { type: B1_UPDATE_RESULT_TYPE, action: 'install', outcome: 'success', checkResult: null, resultRef: { kind: 'update-result-json', path: '/tmp/update-result.json' }, error: null }
    expect(acceptB1RuntimeFrame(frame)).toBe('direction-drift')
    expect(spy).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('direction-drift'))
    spy.off()
  })

  it('check/download 请求帧自 runtime 到达 → direction-drift 不分发', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const spy = spyDispatch()
    expect(acceptB1RuntimeFrame({ type: B1_UPDATE_CHECK_REQUEST_TYPE })).toBe('direction-drift')
    expect(acceptB1RuntimeFrame({ type: B1_UPDATE_DOWNLOAD_REQUEST_TYPE, version: '1.0.0' })).toBe('direction-drift')
    expect(spy).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(2)
    spy.off()
  })

  it('旧代 child 迟到帧（sender 与当前通道不符）→ stale-generation 丢弃', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const spy = spyDispatch()
    const current = makeFakeChild()
    const stale = makeFakeChild()
    setB1RuntimeChannel(current as never)
    expect(acceptB1RuntimeFrame({ type: B1_UPDATE_PROGRESS_TYPE, phase: 'downloading', progress: { percent: 10 } }, stale as never)).toBe('stale-generation')
    expect(spy).not.toHaveBeenCalled()
    expect(acceptB1RuntimeFrame({ type: B1_UPDATE_PROGRESS_TYPE, phase: 'downloading', progress: { percent: 10 } }, current as never)).toBe('accepted')
    expect(spy).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('stale-generation'))
    spy.off()
  })

  it('代理提示：runtime ready 信令 → 已解析 proxyUrl 提示帧；直连 → 帧不携带 proxyUrl', () => {
    proxyMocks.readProxyConfig.mockReturnValue({ mode: 'manual', httpProxy: 'http://proxy.test:8080' })
    proxyMocks.resolveProxyUrl.mockReturnValue('http://proxy.test:8080')
    const child = register()
    expect(framesOfType(child, B1_UPDATE_PROXY_HINT_TYPE)).toHaveLength(0)
    notifyB1RuntimeReady()
    expect(framesOfType(child, B1_UPDATE_PROXY_HINT_TYPE)).toEqual([
      { type: B1_UPDATE_PROXY_HINT_TYPE, proxyUrl: 'http://proxy.test:8080' },
    ])
  })

  it('代理提示：通道不可用时不发送不报错（下次 ready 再推）', () => {
    proxyMocks.readProxyConfig.mockReturnValue({ mode: 'manual', httpProxy: 'http://proxy.test:8080' })
    proxyMocks.resolveProxyUrl.mockReturnValue('http://proxy.test:8080')
    const child = register()
    child.connected = false
    expect(() => notifyB1RuntimeReady()).not.toThrow()
    expect(child.sent).toHaveLength(0)
  })

  it('非 B1 帧 → ignored 不分发', () => {
    const spy = spyDispatch()
    expect(acceptB1RuntimeFrame({ type: 'something-else' })).toBe('ignored')
    expect(acceptB1RuntimeFrame(null)).toBe('ignored')
    expect(spy).not.toHaveBeenCalled()
    spy.off()
  })
})

describe('b1 委托转发与回执回帧', () => {
  it('check 委托：main 解析的 proxyUrl 随帧透传，success 回帧解析 checkResult', async () => {
    proxyMocks.readProxyConfig.mockReturnValue({ mode: 'manual', httpProxy: 'http://proxy.test:8080', httpsProxy: 'http://proxy.test:8080' })
    proxyMocks.resolveProxyUrl.mockReturnValue('http://proxy.test:8080')
    const child = register()
    const pending = handlers.get('update:check')!({}, {})
    const sentFrame = framesOfType(child, B1_UPDATE_CHECK_REQUEST_TYPE)[0]
    expect(sentFrame).toMatchObject({ type: B1_UPDATE_CHECK_REQUEST_TYPE, proxyUrl: 'http://proxy.test:8080' })
    expect(typeof sentFrame.requestId).toBe('string')
    acceptB1RuntimeFrame({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'success', checkResult: { info: FIXTURE, rateLimited: true }, resultRef: null, error: null, requestId: sentFrame.requestId })
    await expect(pending).resolves.toEqual({ info: FIXTURE, rateLimited: true })
  })

  it('check 委托：无代理配置 → 帧不携带 proxyUrl 字段', async () => {
    const child = register()
    const pending = handlers.get('update:check')!({}, {})
    const sentFrame = framesOfType(child, B1_UPDATE_CHECK_REQUEST_TYPE)[0]
    expect(sentFrame).toMatchObject({ type: B1_UPDATE_CHECK_REQUEST_TYPE })
    expect(sentFrame).not.toHaveProperty('proxyUrl')
    acceptB1RuntimeFrame({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'success', checkResult: { info: null, rateLimited: false }, resultRef: null, error: null, requestId: sentFrame.requestId })
    await expect(pending).resolves.toEqual({ info: null, rateLimited: false })
  })

  it('check 委托：renderer payload force 随帧透传；缺省不带 force 字段', async () => {
    const child = register()
    const forced = handlers.get('update:check')!({}, { force: true })
    const forcedFrame = framesOfType(child, B1_UPDATE_CHECK_REQUEST_TYPE)[0]
    expect(forcedFrame).toMatchObject({ type: B1_UPDATE_CHECK_REQUEST_TYPE, force: true })
    acceptB1RuntimeFrame({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'success', checkResult: { info: FIXTURE, rateLimited: false }, resultRef: null, error: null, requestId: forcedFrame.requestId })
    await expect(forced).resolves.toEqual({ info: FIXTURE, rateLimited: false })

    const plain = handlers.get('update:check')!({}, {})
    const plainFrame = framesOfType(child, B1_UPDATE_CHECK_REQUEST_TYPE)[1]
    expect(plainFrame).not.toHaveProperty('force')
    acceptB1RuntimeFrame({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'success', checkResult: { info: null, rateLimited: false }, resultRef: null, error: null, requestId: plainFrame.requestId })
    await expect(plain).resolves.toEqual({ info: null, rateLimited: false })
  })

  it('check 失败回帧 → fail-visible 拒绝（error 细节透出，不改写为假阴性）', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const child = register()
    const pending = handlers.get('update:check')!({}, {})
    const sentFrame = framesOfType(child, B1_UPDATE_CHECK_REQUEST_TYPE)[0]
    acceptB1RuntimeFrame({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'failure', checkResult: null, resultRef: null, error: { message: 'check exploded', errorCode: 'UPDATE_CHECK_FAILED' }, requestId: sentFrame.requestId })
    await expect(pending).rejects.toMatchObject({ message: 'check exploded', errorCode: 'UPDATE_CHECK_FAILED' })
    expect(errSpy).toHaveBeenCalled()
  })

  it('check 回执按 requestId 配对：并发乱序回执不错配', async () => {
    const child = register()
    const pendingA = handlers.get('update:check')!({}, {})
    const pendingB = handlers.get('update:check')!({}, {})
    const frames = framesOfType(child, B1_UPDATE_CHECK_REQUEST_TYPE)
    expect(frames).toHaveLength(2)
    acceptB1RuntimeFrame({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'failure', checkResult: null, resultRef: null, error: { message: 'busy', errorCode: 'UPDATE_CHECK_BUSY' }, requestId: frames[1].requestId })
    acceptB1RuntimeFrame({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'success', checkResult: { info: FIXTURE, rateLimited: false }, resultRef: null, error: null, requestId: frames[0].requestId })
    await expect(pendingA).resolves.toEqual({ info: FIXTURE, rateLimited: false })
    await expect(pendingB).rejects.toMatchObject({ message: 'busy' })
  })

  it('回执 requestId 无匹配 pending → warn 丢弃不错配', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    register()
    acceptB1RuntimeFrame({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'success', checkResult: { info: FIXTURE, rateLimited: false }, resultRef: null, error: null, requestId: 'stale-id' })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('without matching pending request'))
  })

  it('runtime 通道死亡 → pending 显式排空拒绝（renderer IPC 不悬挂）', async () => {
    register()
    const pending = handlers.get('update:check')!({}, {})
    const pendingDownload = handlers.get('update:download')!({}, { version: '0.9.0' })
    clearB1RuntimeChannel()
    await expect(pending).rejects.toMatchObject({ message: 'runtime update channel lost' })
    await expect(pendingDownload).rejects.toMatchObject({ message: 'runtime update channel lost' })
  })

  it('check 委托：B1 通道不可用 → 显式拒绝不静默（fail-fast）', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const child = register()
    child.connected = false
    await expect(handlers.get('update:check')!({}, {})).rejects.toMatchObject({ message: 'runtime B1 channel unavailable' })
    expect(child.sent).toHaveLength(0)
    expect(errSpy).toHaveBeenCalled()
  })

  it('download 委托：version + proxyUrl 随帧透传，success 回帧 → downloaded:true', async () => {
    proxyMocks.resolveProxyUrl.mockReturnValue('http://proxy.test:8080')
    const child = register()
    const pending = handlers.get('update:download')!({}, { version: '0.9.0' })
    const sentFrame = framesOfType(child, B1_UPDATE_DOWNLOAD_REQUEST_TYPE)[0]
    expect(sentFrame).toMatchObject({ type: B1_UPDATE_DOWNLOAD_REQUEST_TYPE, version: '0.9.0', proxyUrl: 'http://proxy.test:8080' })
    acceptB1RuntimeFrame({ type: B1_UPDATE_RESULT_TYPE, action: 'download', outcome: 'success', checkResult: null, resultRef: { kind: 'preloaded-json', path: '/tmp/preloaded-update.json' }, error: null, requestId: sentFrame.requestId })
    await expect(pending).resolves.toEqual({ downloaded: true })
  })

  it('download 失败回帧 → 可序列化拒绝（stage/message/errorCode 随错误回执透出）', async () => {
    const child = register()
    const pending = handlers.get('update:download')!({}, { version: '0.9.0' })
    const sentFrame = framesOfType(child, B1_UPDATE_DOWNLOAD_REQUEST_TYPE)[0]
    acceptB1RuntimeFrame({ type: B1_UPDATE_RESULT_TYPE, action: 'download', outcome: 'failure', checkResult: null, resultRef: null, error: { message: 'download exploded', errorCode: 'UPDATE_NETWORK_FAILED' }, requestId: sentFrame.requestId })
    await expect(pending).rejects.toMatchObject({
      stage: 'downloading',
      message: 'download exploded',
      errorCode: 'UPDATE_NETWORK_FAILED',
    })
    expect(sendSpy).toHaveBeenCalledWith('update:error', expect.objectContaining({
      stage: 'downloading',
      message: 'download exploded',
      errorCode: 'UPDATE_NETWORK_FAILED',
    }))
  })

  it('download 委托：B1 通道不可用 → 显式拒绝不静默', async () => {
    const child = register()
    child.connected = false
    await expect(handlers.get('update:download')!({}, { version: '0.9.0' })).rejects.toMatchObject({
      stage: 'downloading',
      message: 'runtime B1 channel unavailable',
    })
  })

  it('sendB1FrameToRuntime：活通道 true / 死通道 false（exitCode 或 disconnected）', () => {
    const child = register()
    expect(sendB1FrameToRuntime({ type: B1_UPDATE_INSTALL_ACCEPTED_TYPE })).toBe(true)
    child.exitCode = 1
    expect(sendB1FrameToRuntime({ type: B1_UPDATE_INSTALL_ACCEPTED_TYPE })).toBe(false)
    const child2 = makeFakeChild()
    setB1RuntimeChannel(child2 as never)
    child2.connected = false
    expect(sendB1FrameToRuntime({ type: B1_UPDATE_INSTALL_ACCEPTED_TYPE })).toBe(false)
  })
})

describe('b1 install 受理与回执回帧', () => {
  it('install 请求帧受理 → 执行器入参（release/filePath/onProgress）+ 受理凭据帧 + success 结果帧', async () => {
    const installUpdate = vi.fn(async () => ({ triggerRestart: false }))
    preloadedMocks.readPreloadedUpdateRaw.mockResolvedValue({ release: FIXTURE, filePath: '/tmp/pre.zip' })
    const child = register({ updateOrchestrator: { installUpdate } as unknown as IUpdateOrchestrator })

    dispatchB1Frame({ type: B1_UPDATE_INSTALL_REQUEST_TYPE })
    await vi.waitFor(() => expect(framesOfType(child, B1_UPDATE_RESULT_TYPE)).toHaveLength(1), { interval: 1 })

    expect(installUpdate).toHaveBeenCalledTimes(1)
    expect(installUpdate).toHaveBeenCalledWith(FIXTURE, '/tmp/pre.zip', expect.any(Function))
    expect(framesOfType(child, B1_UPDATE_INSTALL_ACCEPTED_TYPE)).toEqual([
      { type: B1_UPDATE_INSTALL_ACCEPTED_TYPE, accepted: true, version: '0.9.0', piOnly: false },
    ])
    expect(framesOfType(child, B1_UPDATE_RESULT_TYPE)).toEqual([
      {
        type: B1_UPDATE_RESULT_TYPE,
        action: 'install',
        outcome: 'success',
        checkResult: null,
        resultRef: { kind: 'update-result-json', path: getUpdateResultFile() },
        error: null,
        piOnly: false,
      },
    ])
  })

  it('pi-only 分支 → triggerRestart false、piOnly 受理帧、不换装、不 quit', async () => {
    vi.mocked(app.getVersion).mockReturnValue('0.9.0')
    const installUpdate = vi.fn(async () => ({ triggerRestart: false }))
    const restartForConfigChange = vi.fn(async () => 1)
    const holderRestart = vi.fn(async () => {})
    preloadedMocks.readPreloadedUpdateRaw.mockResolvedValue({
      release: { ...FIXTURE, version: '0.9.0', compat: { ...COMPAT, piVersion: '9.9.9' } },
      filePath: '/tmp/pre.zip',
    })
    const child = register({
      updateOrchestrator: { installUpdate } as unknown as IUpdateOrchestrator,
      holder: { restart: holderRestart },
      runtime: { restartForConfigChange },
    })

    dispatchB1Frame({ type: B1_UPDATE_INSTALL_REQUEST_TYPE })
    await vi.waitFor(() => expect(framesOfType(child, B1_UPDATE_RESULT_TYPE)).toHaveLength(1), { interval: 1 })

    expect(installUpdate).not.toHaveBeenCalled()
    expect(app.quit).not.toHaveBeenCalled()
    expect(holderRestart).toHaveBeenCalledTimes(1)
    expect(restartForConfigChange).toHaveBeenCalledTimes(1)
    expect(framesOfType(child, B1_UPDATE_INSTALL_ACCEPTED_TYPE)).toEqual([
      { type: B1_UPDATE_INSTALL_ACCEPTED_TYPE, accepted: true, version: '0.9.0', piOnly: true },
    ])
    expect(framesOfType(child, B1_UPDATE_RESULT_TYPE)).toEqual([
      {
        type: B1_UPDATE_RESULT_TYPE,
        action: 'install',
        outcome: 'success',
        checkResult: null,
        resultRef: { kind: 'preloaded-json', path: '/tmp/pre.zip' },
        error: null,
        piOnly: true,
      },
    ])
  })

  it('install 失败 → fail-visible 失败结果帧（error.message 透出、无受理凭据帧）', async () => {
    const installUpdate = vi.fn(async () => ({ triggerRestart: false }))
    preloadedMocks.readPreloadedUpdateRaw.mockResolvedValue(null)
    const child = register({ updateOrchestrator: { installUpdate } as unknown as IUpdateOrchestrator })

    dispatchB1Frame({ type: B1_UPDATE_INSTALL_REQUEST_TYPE })
    await vi.waitFor(() => expect(framesOfType(child, B1_UPDATE_RESULT_TYPE)).toHaveLength(1), { interval: 1 })

    expect(installUpdate).not.toHaveBeenCalled()
    expect(framesOfType(child, B1_UPDATE_INSTALL_ACCEPTED_TYPE)).toHaveLength(0)
    expect(framesOfType(child, B1_UPDATE_RESULT_TYPE)).toEqual([
      {
        type: B1_UPDATE_RESULT_TYPE,
        action: 'install',
        outcome: 'failure',
        checkResult: null,
        resultRef: null,
        error: { message: 'No preloaded update available', suggestion: '请重试或联系技术支持' },
      },
    ])
    expect(sendSpy).toHaveBeenCalledWith('update:error', expect.objectContaining({
      message: 'No preloaded update available',
    }))
  })

  it('triggerRestart=true → scheduleQuit 经 setImmediate 调 app.quit', async () => {
    let quitCallback: (() => void) | undefined
    vi.spyOn(globalThis, 'setImmediate').mockImplementation(((callback: () => void) => {
      quitCallback = callback
      return 0 as unknown as NodeJS.Immediate
    }) as typeof setImmediate)
    const installUpdate = vi.fn(async () => ({ triggerRestart: true }))
    preloadedMocks.readPreloadedUpdateRaw.mockResolvedValue({ release: FIXTURE, filePath: '/tmp/pre.zip' })
    const child = register({ updateOrchestrator: { installUpdate } as unknown as IUpdateOrchestrator })

    dispatchB1Frame({ type: B1_UPDATE_INSTALL_REQUEST_TYPE })
    await vi.waitFor(() => expect(framesOfType(child, B1_UPDATE_RESULT_TYPE)).toHaveLength(1), { interval: 1 })

    expect(framesOfType(child, B1_UPDATE_INSTALL_ACCEPTED_TYPE)).toHaveLength(1)
    expect(quitCallback).toBeTypeOf('function')
    expect(app.quit).not.toHaveBeenCalled()
    quitCallback!()
    expect(app.quit).toHaveBeenCalledTimes(1)
  })

  it('进度帧受理 → update:progress 事件转发 renderer', () => {
    register()
    dispatchB1Frame({ type: B1_UPDATE_PROGRESS_TYPE, phase: 'downloading', progress: { percent: 42 } })
    expect(sendSpy).toHaveBeenCalledWith('update:progress', { stage: 'downloading', percent: 42 })
  })
})
