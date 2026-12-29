import { describe, expect, it } from 'vitest'
import type { B1UpdateInstallAccepted, B1UpdateResultFrame, LatestReleaseInfo, UpdateErrorInfo, UpdateProgressFrame } from '@taiji/shared'
import { B1_UPDATE_CHECK_REQUEST_TYPE, B1_UPDATE_DOWNLOAD_REQUEST_TYPE, B1_UPDATE_INSTALL_ACCEPTED_TYPE, B1_UPDATE_INSTALL_REQUEST_TYPE, B1_UPDATE_PROGRESS_TYPE, B1_UPDATE_RESULT_TYPE, isB1UpdateResultFrame } from '@taiji/shared'
import { createB1UpdateBridge, type B1Channel } from '../b1-bridge.js'
import { createUpdateState, type UpdateStateApi } from '../state/update-state.js'
import { createUpdateOrchestrator, UpdateActionError, type InstallSettlement, type UpdateCheckerPort, type UpdateOrchestratorDeps } from '../orchestrator.js'

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

const CURRENT_VERSION = '0.10.0'

interface FakeChannel extends B1Channel { // oe-exempt:20261228:test:测试专用假通道（内存收发记录 + 手动事件触发载体）
  sent: unknown[]
  connectedNow: boolean
  emitMessage(frame: unknown): void
  emitDisconnect(): void
}

function createFakeChannel(connected = true): FakeChannel {
  const sent: unknown[] = []
  const messageListeners: Array<(frame: unknown) => void> = []
  const disconnectListeners: Array<() => void> = []
  const channel: FakeChannel = {
    sent,
    connectedNow: connected,
    connected: () => channel.connectedNow,
    send(frame) {
      sent.push(frame)
    },
    onMessage(listener) {
      messageListeners.push(listener)
    },
    onDisconnect(listener) {
      disconnectListeners.push(listener)
    },
    emitMessage(frame) {
      for (const listener of [...messageListeners]) listener(frame)
    },
    emitDisconnect() {
      channel.connectedNow = false
      for (const listener of [...disconnectListeners]) listener()
    },
  }
  return channel
}

function makeAsset(name: string) {
  return { name, downloadUrl: 'https://fixture.invalid/' + name, size: 2048, sha256: 'fixture-sha256-' + name }
}

function makeRelease(version: string): LatestReleaseInfo {
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: 'fixture release notes',
    publishedAt: '2026-12-28T00:00:00.000Z',
    htmlUrl: 'https://fixture.invalid/releases/v' + version,
    assets: {
      macArm64Dmg: makeAsset('taiji-mac-arm64.dmg'),
      macX64Dmg: makeAsset('taiji-mac-x64.dmg'),
      winX64Exe: makeAsset('taiji-win-x64.exe'),
      linuxX64AppImage: makeAsset('taiji-linux-x64.AppImage'),
    },
  }
}

function primeDownloaded(state: UpdateStateApi): void {
  expect(state.beginCheck()).toBe(true)
  state.applyCheckOutcome({ latestRelease: makeRelease('9.9.9'), rateLimited: false })
  expect(state.beginDownload()).toBe(true)
  state.finishDownload(true)
  expect(state.getSnapshot().phase).toBe('downloaded')
}

function makeChecker(overrides?: Partial<UpdateCheckerPort>): UpdateCheckerPort {
  return {
    checkForLatestRelease: async () => null,
    getRateLimitedUntil: () => 0,
    ...overrides,
  }
}

function makeFixture(overrides?: Partial<UpdateOrchestratorDeps>) {
  const channel = createFakeChannel()
  const bridge = createB1UpdateBridge({ channel })
  const innerState = createUpdateState({ currentVersion: CURRENT_VERSION, updateDir: 'unused-dir' })
  const calls = { downloadFile: 0, writePreloaded: 0, ensurePi: 0, readPreloaded: 0, refreshFromDisk: 0, readDiskResult: 0 }
  const state: UpdateStateApi = {
    ...innerState,
    refreshFromDisk() {
      calls.refreshFromDisk++
      return innerState.refreshFromDisk()
    },
  }
  const deps: UpdateOrchestratorDeps = {
    currentVersion: CURRENT_VERSION,
    state,
    bridge,
    checker: makeChecker(),
    downloadFile: async (release) => {
      calls.downloadFile++
      return `/tmp/fixture/${release.version}-asset.dmg`
    },
    readPreloadedFile: async () => {
      calls.readPreloaded++
      return null
    },
    writePreloadedFile: () => {
      calls.writePreloaded++
    },
    ensurePi: async () => {
      calls.ensurePi++
    },
    piInstalled: () => false,
    readDiskResult: () => {
      calls.readDiskResult++
      return { kind: 'absent' } as const
    },
    ...overrides,
  }
  const orchestrator = createUpdateOrchestrator(deps)
  bridge.start()
  return { orchestrator, channel, state, calls, bridge }
}

function installSuccessFrame(resultRef: { kind: 'preloaded-json' | 'update-result-json'; path: string }): B1UpdateResultFrame {
  return { type: B1_UPDATE_RESULT_TYPE, action: 'install', outcome: 'success', checkResult: null, resultRef: resultRef, error: null }
}

function installFailureFrame(error: UpdateErrorInfo): B1UpdateResultFrame {
  return { type: B1_UPDATE_RESULT_TYPE, action: 'install', outcome: 'failure', checkResult: null, resultRef: null, error }
}

function acceptedFrame(piOnly: boolean): B1UpdateInstallAccepted {
  return { type: B1_UPDATE_INSTALL_ACCEPTED_TYPE, accepted: true, version: '9.9.9', piOnly }
}

async function expectActionError(pending: Promise<unknown>, errorCode: string): Promise<Error> {
  try {
    await pending
  } catch (err) {
    expect(err).toBeInstanceOf(UpdateActionError)
    expect((err as UpdateActionError).errorCode).toBe(errorCode)
    return err as Error
  }
  throw new Error(`expected rejection with ${errorCode}`)
}

describe('update orchestrator check', () => {
  it('check 成功链 idle→checking→available 并返回 outcome', async () => {
    const { orchestrator, state } = makeFixture({ checker: makeChecker({ checkForLatestRelease: async () => makeRelease('9.9.9') }) })
    const outcome = await orchestrator.check()
    expect(outcome.latestRelease?.version).toBe('9.9.9')
    expect(outcome.rateLimited).toBe(false)
    expect(state.getSnapshot().phase).toBe('available')
    expect(state.getSnapshot().latestRelease?.version).toBe('9.9.9')
  })

  it('check 确认无新版回 idle；rateLimited 全源退避时透传', async () => {
    const { orchestrator, state } = makeFixture({ checker: makeChecker({ getRateLimitedUntil: () => Date.now() + 1000 }) })
    const outcome = await orchestrator.check()
    expect(outcome.latestRelease).toBeNull()
    expect(outcome.rateLimited).toBe(true)
    expect(state.getSnapshot().phase).toBe('idle')
    expect(state.getSnapshot().rateLimited).toBe(true)
  })

  it('check 失败 fail-visible：error 态 + 异常上抛', async () => {
    const { orchestrator, state } = makeFixture({
      checker: makeChecker({ checkForLatestRelease: async () => { throw new Error('network down') } }),
    })
    await expectActionError(orchestrator.check(), 'UPDATE_CHECK_FAILED')
    expect(state.getSnapshot().phase).toBe('error')
    expect(state.getSnapshot().error?.message).toContain('network down')
  })

  it('非可检态（replacing）check 拒绝且状态机不动', async () => {
    const { orchestrator, state } = makeFixture()
    primeDownloaded(state)
    expect(state.transition('installStart')).toBe(true)
    await expectActionError(orchestrator.check(), 'UPDATE_CHECK_BUSY')
    expect(state.getSnapshot().phase).toBe('replacing')
  })

  it('checkOutcome 纯检查不动状态机', async () => {
    const { orchestrator, state } = makeFixture({ checker: makeChecker({ checkForLatestRelease: async () => makeRelease('9.9.9') }) })
    const outcome = await orchestrator.checkOutcome()
    expect(outcome.latestRelease?.version).toBe('9.9.9')
    expect(state.getSnapshot().phase).toBe('idle')
  })
})

describe('update orchestrator download', () => {
  it('显式 version 缓存命中：迁移→下载→preloaded 登记→downloaded', async () => {
    const release = makeRelease('9.9.9')
    const checkCalls: Array<boolean | undefined> = []
    const { orchestrator, state, calls } = makeFixture({
      checker: makeChecker({ checkForLatestRelease: async (_v, opts) => { checkCalls.push(opts?.force); return release } }),
    })
    await orchestrator.download({ version: '9.9.9' })
    expect(checkCalls).toEqual([undefined])
    expect(calls.downloadFile).toBe(1)
    expect(calls.writePreloaded).toBe(1)
    expect(calls.ensurePi).toBe(1)
    expect(state.getSnapshot().phase).toBe('downloaded')
  })

  it('显式 version 与最新版不一致判 stale，状态机不动', async () => {
    const { orchestrator, state, calls } = makeFixture({
      checker: makeChecker({ checkForLatestRelease: async (_v, opts) => (opts?.force ? makeRelease('9.9.9') : null) }),
    })
    await expectActionError(orchestrator.download({ version: '8.8.8' }), 'UPDATE_STALE_RELEASE')
    expect(calls.downloadFile).toBe(0)
    expect(state.getSnapshot().phase).toBe('idle')
  })

  it('无 version 且快照无已检版本判 UPDATE_CHECK_REQUIRED，状态机不动', async () => {
    const { orchestrator, state, calls } = makeFixture()
    await expectActionError(orchestrator.download(), 'UPDATE_CHECK_REQUIRED')
    expect(calls.downloadFile).toBe(0)
    expect(state.getSnapshot().phase).toBe('idle')
  })

  it('version 格式非法拒绝', async () => {
    const { orchestrator } = makeFixture()
    await expectActionError(orchestrator.download({ version: 'not-a-version' }), 'UPDATE_INVALID_VERSION')
  })

  it('下载链进度经状态机推进并同源广播，reportToMain 时推 B1 进度帧', async () => {
    const release = makeRelease('9.9.9')
    const frames: UpdateProgressFrame[] = []
    const { orchestrator, state, channel } = makeFixture({
      checker: makeChecker({ checkForLatestRelease: async () => release }),
      downloadFile: async (_release, onAppPercent) => {
        onAppPercent(50)
        return '/tmp/fixture/9.9.9-asset.dmg'
      },
    })
    state.onProgress((frame) => frames.push(frame))
    await orchestrator.check()
    await orchestrator.download({ reportToMain: true })
    expect(state.getSnapshot().phase).toBe('downloaded')
    expect(frames).toEqual([
      { phase: 'downloading', progress: { percent: 0 } },
      { phase: 'downloading', progress: { percent: 50 } },
    ])
    const progressFrames = channel.sent.filter((frame) => (frame as { type?: string }).type === B1_UPDATE_PROGRESS_TYPE)
    expect(progressFrames).toEqual([
      { type: B1_UPDATE_PROGRESS_TYPE, phase: 'downloading', progress: { percent: 0 } },
      { type: B1_UPDATE_PROGRESS_TYPE, phase: 'downloading', progress: { percent: 50 } },
    ])
  })

  it('downloadFile 失败 fail-visible：error 态 + 异常上抛', async () => {
    const { orchestrator, state, calls } = makeFixture({
      checker: makeChecker({ checkForLatestRelease: async () => makeRelease('9.9.9') }),
      downloadFile: async (_release, onAppPercent) => {
        calls.downloadFile++
        onAppPercent(10)
        throw new UpdateActionError('UPDATE_NETWORK_FAILED', 'download interrupted')
      },
    })
    await orchestrator.check()
    await expectActionError(orchestrator.download(), 'UPDATE_NETWORK_FAILED')
    expect(state.getSnapshot().phase).toBe('error')
    expect(state.getSnapshot().error?.message).toContain('download interrupted')
    expect(calls.writePreloaded).toBe(0)
  })

  it('快路径：preloaded 在场跳过下载与进度，经下载事件链落 downloaded', async () => {
    const release = makeRelease('9.9.9')
    const frames: UpdateProgressFrame[] = []
    const { orchestrator, state, calls } = makeFixture({
      checker: makeChecker({ checkForLatestRelease: async () => release }),
      readPreloadedFile: async () => '/tmp/fixture/existing.dmg',
    })
    state.onProgress((frame) => frames.push(frame))
    await orchestrator.check()
    expect(state.getSnapshot().phase).toBe('available')
    await orchestrator.download()
    expect(calls.downloadFile).toBe(0)
    expect(calls.writePreloaded).toBe(0)
    expect(frames).toHaveLength(0)
    expect(state.getSnapshot().phase).toBe('downloaded')
  })

  it('重复下载拒绝（downloaded 态 downloadStart 非法）', async () => {
    const release = makeRelease('9.9.9')
    const { orchestrator, state } = makeFixture({
      checker: makeChecker({ checkForLatestRelease: async () => release }),
    })
    await orchestrator.download({ version: '9.9.9' })
    expect(state.getSnapshot().phase).toBe('downloaded')
    await expectActionError(orchestrator.download({ version: '9.9.9' }), 'UPDATE_DOWNLOAD_BUSY')
  })

  it('reportToMain 缺省不推 B1 进度帧', async () => {
    const { orchestrator, channel } = makeFixture({
      checker: makeChecker({ checkForLatestRelease: async () => makeRelease('9.9.9') }),
    })
    await orchestrator.check()
    await orchestrator.download()
    expect(channel.sent.filter((frame) => (frame as { type?: string }).type === B1_UPDATE_PROGRESS_TYPE)).toHaveLength(0)
  })
})

describe('update orchestrator silentDownload', () => {
  it('静默预下载写 preloaded 且零状态迁移零进度事件', async () => {
    const release = makeRelease('9.9.9')
    const frames: UpdateProgressFrame[] = []
    const { orchestrator, state, calls, channel } = makeFixture({
      checker: makeChecker({ checkForLatestRelease: async () => release }),
    })
    state.onProgress((frame) => frames.push(frame))
    await orchestrator.silentDownload(release)
    expect(calls.downloadFile).toBe(1)
    expect(calls.writePreloaded).toBe(1)
    expect(frames).toHaveLength(0)
    expect(channel.sent).toHaveLength(0)
    expect(state.getSnapshot().phase).toBe('idle')
  })

  it('静默路径 preloaded 已在则跳过下载', async () => {
    const { orchestrator, calls } = makeFixture({ readPreloadedFile: async () => '/tmp/fixture/existing.dmg' })
    await orchestrator.silentDownload(makeRelease('9.9.9'))
    expect(calls.downloadFile).toBe(0)
    expect(calls.writePreloaded).toBe(0)
  })

  it('并发双流（silentDownload ∥ download）同版本只执行一次 downloadAsset（恰好一条）', async () => {
    const { orchestrator, calls } = makeFixture({ checker: makeChecker({ checkForLatestRelease: async () => makeRelease('9.9.9') }) })
    await Promise.all([
      orchestrator.silentDownload(makeRelease('9.9.9')),
      orchestrator.download({ version: '9.9.9' }),
    ])
    expect(calls.downloadFile).toBe(1)
    expect(calls.writePreloaded).toBe(1)
    expect(orchestrator.getSnapshot().phase).toBe('downloaded')
  })

  it('并发双流后到者共享同一在途下载（不产生第二份下载）', async () => {
    const releaseGate: { release: (() => void) | null } = { release: null }
    let downloadCount = 0
    const { orchestrator } = makeFixture({
      checker: makeChecker({ checkForLatestRelease: async () => makeRelease('9.9.9') }),
      downloadFile: (release) => new Promise<string>((resolve) => {
        downloadCount++
        releaseGate.release = () => resolve(`/tmp/fixture/${release.version}-asset.dmg`)
      }),
    })
    const progress: number[] = []
    const silent = orchestrator.silentDownload(makeRelease('9.9.9'))
    const explicit = orchestrator.download({ version: '9.9.9' })
    await flushAsync()
    await flushAsync()
    releaseGate.release?.()
    await Promise.all([silent, explicit])
    expect(downloadCount).toBe(1)
  })
})

describe('update orchestrator install three-way settlement', () => {
  it('无 B1 通道 fail-visible 拒绝且状态机不动', async () => {
    const { orchestrator, state, channel } = makeFixture()
    channel.connectedNow = false
    await expectActionError(orchestrator.install(), 'UPDATE_B1_CHANNEL_UNAVAILABLE')
    expect(state.getSnapshot().phase).toBe('idle')
    expect(channel.sent).toHaveLength(0)
  })

  it('installStart 非法态拒绝：idle 无产物直接拒，replacing 在场重复拒', async () => {
    const { orchestrator, state } = makeFixture()
    await expectActionError(orchestrator.install(), 'UPDATE_INSTALL_BUSY')
    expect(state.getSnapshot().phase).toBe('idle')
    primeDownloaded(state)
    expect(state.transition('installStart')).toBe(true)
    await expectActionError(orchestrator.install(), 'UPDATE_INSTALL_BUSY')
    expect(state.getSnapshot().phase).toBe('replacing')
  })

  it('三态①回执 success：accepted(pi-only) 先行只确认受理，result 到达收终 idle', async () => {
    const { orchestrator, channel, state } = makeFixture()
    primeDownloaded(state)
    const pending: Promise<InstallSettlement> = orchestrator.install()
    await flushAsync()
    expect(channel.sent).toEqual([{ type: B1_UPDATE_INSTALL_REQUEST_TYPE }])
    expect(state.getSnapshot().phase).toBe('replacing')
    channel.emitMessage(acceptedFrame(true))
    await flushAsync()
    expect(state.getSnapshot().phase).toBe('replacing')
    const resultRef = { kind: 'preloaded-json' as const, path: '/tmp/fixture/preloaded-update.json' }
    channel.emitMessage(installSuccessFrame(resultRef))
    expect(await pending).toEqual({ kind: 'receipt', outcome: 'success', resultRef, piOnly: true })
    expect(state.getSnapshot().phase).toBe('idle')
    expect(channel.connectedNow).toBe(true)
  })

  it('三态①回执 success 非 pi-only：installReplaced → restarting + restarting 进度帧（全量安装支）', async () => {
    const progress: Array<{ phase: string; progress: { percent: number } }> = []
    const { orchestrator, channel, state } = makeFixture()
    state.onProgress((frame) => progress.push(frame))
    primeDownloaded(state)
    const pending = orchestrator.install()
    await flushAsync()
    channel.emitMessage(acceptedFrame(false))
    channel.emitMessage(installSuccessFrame({ kind: 'update-result-json', path: '/tmp/fixture/update-result.json' }))
    expect(await pending).toEqual({ kind: 'receipt', outcome: 'success', resultRef: { kind: 'update-result-json', path: '/tmp/fixture/update-result.json' } })
    expect(state.getSnapshot().phase).toBe('restarting')
    expect(progress.map((frame) => frame.phase)).toEqual(['replacing', 'restarting'])
  })

  it('install 受理即推 replacing 进度帧（WS 双端可见）', async () => {
    const progress: Array<{ phase: string; progress: { percent: number } }> = []
    const { orchestrator, channel, state } = makeFixture()
    state.onProgress((frame) => progress.push(frame))
    primeDownloaded(state)
    const pending = orchestrator.install()
    await flushAsync()
    expect(state.getSnapshot().phase).toBe('replacing')
    expect(progress).toEqual([{ phase: 'replacing', progress: { percent: 0 } }])
    channel.emitDisconnect()
    await pending
  })

  it('三态①回执 failure：error 态 + settlement 透传错误', async () => {
    const { orchestrator, channel, state } = makeFixture()
    primeDownloaded(state)
    const pending = orchestrator.install()
    await flushAsync()
    channel.emitMessage(installFailureFrame({ message: 'swap script failed', errorCode: 'UPDATE_PERMISSION_DENIED' }))
    const settlement = await pending
    expect(settlement).toEqual({ kind: 'receipt', outcome: 'failure', error: { message: 'swap script failed', errorCode: 'UPDATE_PERMISSION_DENIED' } })
    expect(state.getSnapshot().phase).toBe('error')
    expect(state.getSnapshot().error?.errorCode).toBe('UPDATE_PERMISSION_DENIED')
  })

  it('三态②断连信号（磁盘无 failed 记录）：restarting 收终', async () => {
    const { orchestrator, channel, state, calls } = makeFixture()
    primeDownloaded(state)
    const pending = orchestrator.install()
    await flushAsync()
    channel.emitDisconnect()
    expect(await pending).toEqual({ kind: 'disconnected', outcome: 'restarting', error: null })
    expect(state.getSnapshot().phase).toBe('restarting')
    expect(calls.readDiskResult).toBe(1)
    expect(channel.connectedNow).toBe(false)
  })

  it('三态②断连信号（磁盘 failed 终态）：failed 收终且错误带磁盘原因', async () => {
    const { orchestrator, channel, state } = makeFixture({
      readDiskResult: () => ({ kind: 'ok', value: { status: 'failed', version: '9.9.9', error: 'EACCES', at: '2026-12-28T00:00:00.000Z' } }),
    })
    primeDownloaded(state)
    const pending = orchestrator.install()
    await flushAsync()
    channel.emitDisconnect()
    const settlement = await pending
    expect(settlement.kind).toBe('disconnected')
    if (settlement.kind === 'disconnected' && settlement.outcome === 'failed') {
      expect(settlement.error.message).toContain('EACCES')
      expect(settlement.error.errorCode).toBe('EACCES')
    } else {
      throw new Error('expected disconnected failed settlement')
    }
    expect(state.getSnapshot().phase).toBe('error')
    expect(state.getSnapshot().error?.message).toContain('9.9.9')
  })

  it('三态③磁盘终态经状态机 error 事件收终（等待期间 refresh 链触发）', async () => {
    const { orchestrator, state } = makeFixture()
    primeDownloaded(state)
    const pending = orchestrator.install()
    await flushAsync()
    expect(state.getSnapshot().phase).toBe('replacing')
    expect(state.transition('installFailed')).toBe(true)
    state.setError({ message: 'update-result.json is unreadable (bad json)', errorCode: 'UPDATE_DISK_FACT_CORRUPT' })
    const settlement = await pending
    expect(settlement).toEqual({ kind: 'disk', error: { message: 'update-result.json is unreadable (bad json)', errorCode: 'UPDATE_DISK_FACT_CORRUPT' } })
    expect(state.getSnapshot().phase).toBe('error')
  })

  it('settle 幂等：回执先收终（restarting）后断连不再改写状态', async () => {
    const { orchestrator, channel, state } = makeFixture()
    primeDownloaded(state)
    const pending = orchestrator.install()
    await flushAsync()
    channel.emitMessage(installSuccessFrame({ kind: 'update-result-json', path: '/tmp/fixture/update-result.json' }))
    const settlement = await pending
    expect(settlement.kind).toBe('receipt')
    expect(state.getSnapshot().phase).toBe('restarting')
    channel.emitDisconnect()
    await flushAsync()
    expect(state.getSnapshot().phase).toBe('restarting')
  })
})

describe('update orchestrator b1 delegate wiring', () => {
  it('main check 委托经编排执行并回推 checkResult', async () => {
    const { channel, state } = makeFixture({ checker: makeChecker({ checkForLatestRelease: async () => makeRelease('9.9.9') }) })
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE })
    await flushAsync()
    await flushAsync()
    expect(state.getSnapshot().phase).toBe('available')
    const frame = channel.sent.find((f) => isB1UpdateResultFrame(f)) as B1UpdateResultFrame | undefined
    expect(frame?.action).toBe('check')
    expect(frame?.outcome).toBe('success')
    if (frame?.outcome === 'success' && frame.action === 'check') {
      expect(frame.checkResult.info?.version).toBe('9.9.9')
    }
  })

  it('check 委托 force 透传到 checker（缓存绕过锚）', async () => {
    const checkCalls: Array<boolean | undefined> = []
    const { channel } = makeFixture({
      checker: makeChecker({
        checkForLatestRelease: async (_version, opts) => {
          checkCalls.push(opts?.force)
          return makeRelease('9.9.9')
        },
      }),
    })
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE, force: true })
    await flushAsync()
    await flushAsync()
    expect(checkCalls).toEqual([true])
  })

  it('main download 委托经编排执行并回推 preloaded resultRef', async () => {
    const { channel, state, calls } = makeFixture({ checker: makeChecker({ checkForLatestRelease: async () => makeRelease('9.9.9') }) })
    channel.emitMessage({ type: B1_UPDATE_DOWNLOAD_REQUEST_TYPE, version: '9.9.9' })
    await flushAsync()
    await flushAsync()
    expect(calls.downloadFile).toBe(1)
    expect(state.getSnapshot().phase).toBe('downloaded')
    const frame = channel.sent.find((f) => isB1UpdateResultFrame(f)) as B1UpdateResultFrame | undefined
    expect(frame?.action).toBe('download')
    expect(frame?.outcome).toBe('success')
    if (frame?.outcome === 'success' && frame.action === 'download') {
      expect(frame.resultRef?.kind).toBe('preloaded-json')
      expect(frame.resultRef?.path.endsWith('preloaded-update.json')).toBe(true)
    }
  })

  it('main download 委托失败回显式 failure frame 且状态机落 error', async () => {
    const { channel, state } = makeFixture({
      checker: makeChecker({ checkForLatestRelease: async () => makeRelease('9.9.9') }),
      downloadFile: async () => { throw new UpdateActionError('UPDATE_NETWORK_FAILED', 'mirror unreachable') },
    })
    channel.emitMessage({ type: B1_UPDATE_DOWNLOAD_REQUEST_TYPE, version: '9.9.9' })
    await flushAsync()
    await flushAsync()
    expect(state.getSnapshot().phase).toBe('error')
    const frame = channel.sent.find((f) => isB1UpdateResultFrame(f)) as B1UpdateResultFrame | undefined
    expect(frame?.outcome).toBe('failure')
    if (frame?.outcome === 'failure') {
      expect(frame.error.message).toContain('mirror unreachable')
      expect(frame.error.errorCode).toBe('UPDATE_NETWORK_FAILED')
    }
  })
})

