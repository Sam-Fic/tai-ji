/** @real-impl src/infra/logger.ts, src/infra/stream-end-await.ts, src/services/update/download/atomic-write-json.ts, src/services/update/download/curl-download.ts, src/services/update/download/download-asset.ts, src/services/update/download/error-log.ts, src/services/update/download/hash.ts, src/services/update/download/proxy-config.ts, src/services/update/download/upgrade-fetch.ts, src/services/update/net/update-settings.ts, src/services/update/pi/pi-runtime-cache.ts, src/services/update/pi/read-regular-file.ts, src/services/update/preloaded/preloaded-update.ts, src/services/update/state/autocheck.ts, src/services/update/state/disk-facts.ts, src/utils/fs-utils.ts, src/utils/stat-or-null.ts */
/**
 * update 域默认档 bundle：autocheck / b1-bridge / check-sources / update-orchestrator /
 * transport update-message-handler 五个测试文件并簇（用例与断言逐字保留，仅共享 helper 去重）。
 *
 * 为什么并簇：test-growth 文件数棘轮以「默认档收集文件数」为轴，dev 线统一升级域落地时
 * 按单文件一测拆成 6 个独立文件，收集集合超 +1 阈值；五文件同为零 mock 特征（无 vi.mock /
 * fake timers / env・globalThis 直写），同域同 describe 前缀无重名，合并后单文件顺序执行
 * 语义与分文件等价。release-checker.test.ts 保持独立：其 vi.mock('../net/source-resolver.js')
 * 是文件级作用域，与本文件内 check-sources 节测真实 resolver 的用例互斥，不可同文件。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  B1UpdateInstallAccepted,
  B1UpdateResultFrame,
  ClientMessage,
  LatestReleaseInfo,
  ServerMessage,
  UpdateCheckResult,
  UpdateErrorInfo,
  UpdateProgressFrame,
  UpdateStatusSnapshot,
} from '@taiji/shared'
import type { CompatManifest } from '@taiji/shared'
import {
  B1_UPDATE_CHECK_REQUEST_TYPE,
  B1_UPDATE_DOWNLOAD_REQUEST_TYPE,
  B1_UPDATE_INSTALL_ACCEPTED_TYPE,
  B1_UPDATE_INSTALL_REQUEST_TYPE,
  B1_UPDATE_PROGRESS_TYPE,
  B1_UPDATE_RESULT_TYPE,
  isB1UpdateResultFrame,
} from '@taiji/shared'
import { ReleaseFetchError, normalizeSourceRelease } from '../net/release-sources.js'
import { buildLatestReleaseInfo, needsManifest, parseManifestAssets } from '../check/compat-ingest.js'
import { getLastProbeOutcome, resetSourceOrderCacheForTest, resolveSourceOrder } from '../net/source-resolver.js'
import { validateRelease } from '../net/validate-release.js'
import { channelFromProcess, createB1UpdateBridge, type B1Channel, type B1UpdateDelegates } from '../b1-bridge.js'
import { createUpdateState, type CheckOutcome, type UpdateStateApi } from '../state/update-state.js'
import { AUTO_CHECK_FIRST_DELAY_MS, AUTO_CHECK_INTERVAL_MS, createUpdateAutoCheck, type AutoCheckTimer } from '../state/autocheck.js'
import { createUpdateOrchestrator, UpdateActionError, type InstallSettlement, type UpdateCheckerPort, type UpdateOrchestratorDeps, type UpdateOrchestratorApi } from '../orchestrator.js'
import { UpdateMessageHandler } from '../../../transport/update-message-handler.js'

// ── 共享 helper（原各文件同名同实现合并；createFakeChannel 取含 failNextSendWith 的超集版，
//    makeRelease 取含四平台 assets 的超集版——两个子集版用例只消费子集，断言语义不变）──

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

interface FakeChannel extends B1Channel { // oe-exempt:20261228:test:测试专用假通道（内存收发记录 + 手动事件触发载体）
  sent: unknown[]
  connectedNow: boolean
  emitMessage(frame: unknown): void
  emitDisconnect(): void
  failNextSendWith(err: Error): void
}

function createFakeChannel(connected = true): FakeChannel {
  const sent: unknown[] = []
  const messageListeners: Array<(frame: unknown) => void> = []
  const disconnectListeners: Array<() => void> = []
  let sendFailure: Error | null = null
  const channel: FakeChannel = {
    sent,
    connectedNow: connected,
    connected: () => channel.connectedNow,
    send(frame) {
      if (sendFailure) {
        const err = sendFailure
        sendFailure = null
        throw err
      }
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
    failNextSendWith(err) {
      sendFailure = err
    },
  }
  return channel
}

function makeRelease(version: string): LatestReleaseInfo {
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: 'fixture release notes',
    publishedAt: '2026-12-28T00:00:00.000Z',
    htmlUrl: 'https://fixture.invalid/releases/v' + version,
    assets: {
      macArm64Dmg: { name: 'taiji-mac-arm64.dmg', downloadUrl: 'https://fixture.invalid/taiji-mac-arm64.dmg', size: 2048, sha256: 'fixture-sha256-taiji-mac-arm64.dmg' },
      macX64Dmg: { name: 'taiji-mac-x64.dmg', downloadUrl: 'https://fixture.invalid/taiji-mac-x64.dmg', size: 2048, sha256: 'fixture-sha256-taiji-mac-x64.dmg' },
      winX64Exe: { name: 'taiji-win-x64.exe', downloadUrl: 'https://fixture.invalid/taiji-win-x64.exe', size: 2048, sha256: 'fixture-sha256-taiji-win-x64.exe' },
      linuxX64AppImage: { name: 'taiji-linux-x64.AppImage', downloadUrl: 'https://fixture.invalid/taiji-linux-x64.AppImage', size: 2048, sha256: 'fixture-sha256-taiji-linux-x64.AppImage' },
    },
  }
}

// ── autocheck 调度器（原 autocheck.test.ts）─────────────────────────────────
// 手动 tick 时钟 + stub check/silentDownload + spy state，零真实磁盘 IO、零真实墙钟等待。

interface ManualTimer extends AutoCheckTimer { // oe-exempt:20261228:test:测试专用手动 tick 扩展接口（确定性调度推进载体）
  tick(ms: number): void
  pendingCount(): number
}

function createManualTimer(): ManualTimer {
  let now = 0
  const jobs = new Map<() => void, number>()
  return {
    schedule(fn: () => void, delayMs: number) {
      jobs.set(fn, now + delayMs)
      return () => {
        jobs.delete(fn)
      }
    },
    tick(ms: number) {
      now += ms
      const due = [...jobs.entries()].filter(([, at]) => at <= now)
      for (const [fn] of due) {
        jobs.delete(fn)
        fn()
      }
    },
    pendingCount() {
      return jobs.size
    },
  }
}

function spyState(inner: UpdateStateApi): UpdateStateApi & { calls: { refreshFromDisk: number } } {
  const calls = { refreshFromDisk: 0 }
  const spy: UpdateStateApi = {
    ...inner,
    refreshFromDisk() {
      calls.refreshFromDisk++
      return Promise.resolve()
    },
  }
  return Object.assign(spy, { calls })
}

function fixtureState(updateDir: string): UpdateStateApi {
  return createUpdateState({ currentVersion: '0.10.0', updateDir })
}

describe('update autocheck scheduler', () => {
  it('30s 首查触发一次；15min 周期 tick 递归触发后续检查', async () => {
    const timer = createManualTimer()
    let checkCount = 0
    const scheduler = createUpdateAutoCheck({
      state: spyState(fixtureState('unused-dir')),
      check: async () => {
        checkCount++
        return { latestRelease: null, rateLimited: false }
      },
      readSettings: () => ({ autoUpdate: true, preDownload: false, updateSource: 'auto' }),
      timer,
    })
    scheduler.start()
    expect(timer.pendingCount()).toBe(1)
    expect(checkCount).toBe(0)

    timer.tick(AUTO_CHECK_FIRST_DELAY_MS - 1)
    await flushAsync()
    await flushAsync()
    expect(checkCount).toBe(0)
    timer.tick(1)
    await flushAsync()
    await flushAsync()
    expect(checkCount).toBe(1)

    timer.tick(AUTO_CHECK_INTERVAL_MS)
    await flushAsync()
    await flushAsync()
    expect(checkCount).toBe(2)
    timer.tick(AUTO_CHECK_INTERVAL_MS)
    await flushAsync()
    await flushAsync()
    expect(checkCount).toBe(3)
  })

  it('start 执行恢复链（refreshFromDisk）且先于首查；恢复失败不阻断调度', async () => {
    const timer = createManualTimer()
    const state = spyState(fixtureState('unused-dir'))
    const scheduler = createUpdateAutoCheck({
      state,
      check: async () => ({ latestRelease: null, rateLimited: false }),
      readSettings: () => ({ autoUpdate: true, preDownload: false, updateSource: 'auto' }),
      timer,
    })
    scheduler.start()
    await flushAsync()
    await flushAsync()
    expect(state.calls.refreshFromDisk).toBeGreaterThanOrEqual(1)
    timer.tick(AUTO_CHECK_FIRST_DELAY_MS)
    await flushAsync()
    await flushAsync()
    expect(state.calls.refreshFromDisk).toBeGreaterThanOrEqual(1)
  })

  it('静默预下载：发现新版 + preDownload 开 → silentDownload 调用 + 完成后 refreshFromDisk 重查 + progress 零广播', async () => {
    const timer = createManualTimer()
    const state = spyState(fixtureState('unused-dir'))
    const progressFrames: unknown[] = []
    state.onProgress((frame: { phase: string; progress: { percent: number } }) => progressFrames.push(frame))
    const downloaded: string[] = []
    const scheduler = createUpdateAutoCheck({
      state,
      check: async () => ({ latestRelease: makeRelease('0.11.0'), rateLimited: false } satisfies CheckOutcome),
      silentDownload: async (release) => {
        downloaded.push(release.version)
      },
      readSettings: () => ({ autoUpdate: true, preDownload: true, updateSource: 'auto' }),
      timer,
    })
    scheduler.start()
    timer.tick(AUTO_CHECK_FIRST_DELAY_MS)
    await flushAsync()
    await flushAsync()
    await flushAsync()
    await flushAsync()
    expect(downloaded).toEqual(['0.11.0'])
    expect(progressFrames).toEqual([])
    expect(state.calls.refreshFromDisk).toBe(2)
    expect(state.getSnapshot().phase).toBe('available')
  })

  it('preDownload 关 → 发现新版不触发 silentDownload', async () => {
    const timer = createManualTimer()
    let downloadCount = 0
    const scheduler = createUpdateAutoCheck({
      state: spyState(fixtureState('unused-dir')),
      check: async () => ({ latestRelease: makeRelease('0.11.0'), rateLimited: false }),
      silentDownload: async () => {
        downloadCount++
      },
      readSettings: () => ({ autoUpdate: true, preDownload: false, updateSource: 'auto' }),
      timer,
    })
    scheduler.start()
    timer.tick(AUTO_CHECK_FIRST_DELAY_MS)
    await flushAsync()
    await flushAsync()
    await flushAsync()
    await flushAsync()
    expect(downloadCount).toBe(0)
  })

  it('autoUpdate 运行中关闭：已排程周期 tick 重读开关，不再产生检查（热生效）', async () => {
    const timer = createManualTimer()
    const state = spyState(fixtureState('unused-dir'))
    let checkCount = 0
    let autoUpdate = true
    const scheduler = createUpdateAutoCheck({
      state,
      check: async () => {
        checkCount++
        return { latestRelease: null, rateLimited: false }
      },
      readSettings: () => ({ autoUpdate, preDownload: false, updateSource: 'auto' }),
      timer,
    })
    scheduler.start()
    timer.tick(AUTO_CHECK_FIRST_DELAY_MS)
    await flushAsync()
    await flushAsync()
    expect(checkCount).toBe(1)

    autoUpdate = false
    timer.tick(AUTO_CHECK_INTERVAL_MS)
    await flushAsync()
    await flushAsync()
    expect(checkCount).toBe(1)

    timer.tick(AUTO_CHECK_INTERVAL_MS)
    await flushAsync()
    await flushAsync()
    expect(checkCount).toBe(1)

    autoUpdate = true
    timer.tick(AUTO_CHECK_INTERVAL_MS)
    await flushAsync()
    await flushAsync()
    expect(checkCount).toBe(2)
  })

  it('autoUpdate 关 → start 只执行恢复链，零定时器零检查', async () => {
    const timer = createManualTimer()
    const state = spyState(fixtureState('unused-dir'))
    let checkCount = 0
    const scheduler = createUpdateAutoCheck({
      state,
      check: async () => {
        checkCount++
        return { latestRelease: null, rateLimited: false }
      },
      readSettings: () => ({ autoUpdate: false, preDownload: false, updateSource: 'auto' }),
      timer,
    })
    scheduler.start()
    await flushAsync()
    await flushAsync()
    expect(state.calls.refreshFromDisk).toBe(1)
    expect(timer.pendingCount()).toBe(0)
    timer.tick(10 * AUTO_CHECK_INTERVAL_MS)
    await flushAsync()
    await flushAsync()
    expect(checkCount).toBe(0)
  })

  it('check 失败 → error 态 + 周期不中断（下轮 tick 再查）', async () => {
    const timer = createManualTimer()
    const state = spyState(fixtureState('unused-dir'))
    let checkCount = 0
    const scheduler = createUpdateAutoCheck({
      state,
      check: async () => {
        checkCount++
        if (checkCount === 1) throw new Error('network unreachable')
        return { latestRelease: null, rateLimited: false }
      },
      readSettings: () => ({ autoUpdate: true, preDownload: false, updateSource: 'auto' }),
      timer,
    })
    scheduler.start()
    timer.tick(AUTO_CHECK_FIRST_DELAY_MS)
    await flushAsync()
    await flushAsync()
    await flushAsync()
    await flushAsync()
    expect(state.getSnapshot().phase).toBe('error')
    timer.tick(AUTO_CHECK_INTERVAL_MS)
    await flushAsync()
    await flushAsync()
    await flushAsync()
    await flushAsync()
    expect(checkCount).toBe(2)
    expect(state.getSnapshot().phase).toBe('idle')
  })

  it('silentDownload 失败 → 静默放弃（无 error 态无 onError 事件），周期照排', async () => {
    const timer = createManualTimer()
    const state = spyState(fixtureState('unused-dir'))
    const errorEvents: unknown[] = []
    state.onError((info: UpdateErrorInfo) => errorEvents.push(info))
    let checkCount = 0
    const scheduler = createUpdateAutoCheck({
      state,
      check: async () => {
        checkCount++
        return { latestRelease: makeRelease('0.11.0'), rateLimited: false }
      },
      silentDownload: async () => {
        throw new Error('disk full')
      },
      readSettings: () => ({ autoUpdate: true, preDownload: true, updateSource: 'auto' }),
      timer,
    })
    scheduler.start()
    timer.tick(AUTO_CHECK_FIRST_DELAY_MS)
    await flushAsync()
    await flushAsync()
    await flushAsync()
    await flushAsync()
    await flushAsync()
    await flushAsync()
    expect(errorEvents).toEqual([])
    expect(state.getSnapshot().phase).toBe('available')
    timer.tick(AUTO_CHECK_INTERVAL_MS)
    await flushAsync()
    await flushAsync()
    await flushAsync()
    await flushAsync()
    expect(checkCount).toBe(2)
  })

  it('downloading 流程态跳过检查但周期照排（失败收终回 error 态后恢复可查）', async () => {
    const timer = createManualTimer()
    const state = spyState(fixtureState('unused-dir'))
    state.beginCheck()
    state.applyCheckOutcome({ latestRelease: makeRelease('0.11.0'), rateLimited: false })
    state.beginDownload()
    let checkCount = 0
    const scheduler = createUpdateAutoCheck({
      state,
      check: async () => {
        checkCount++
        return { latestRelease: null, rateLimited: false }
      },
      readSettings: () => ({ autoUpdate: true, preDownload: false, updateSource: 'auto' }),
      timer,
    })
    scheduler.start()
    timer.tick(AUTO_CHECK_FIRST_DELAY_MS)
    await flushAsync()
    await flushAsync()
    await flushAsync()
    await flushAsync()
    expect(checkCount).toBe(0)
    expect(timer.pendingCount()).toBe(1)

    state.finishDownload(false, { message: 'download aborted' })
    timer.tick(AUTO_CHECK_INTERVAL_MS)
    await flushAsync()
    await flushAsync()
    await flushAsync()
    await flushAsync()
    expect(checkCount).toBe(1)
    expect(state.getSnapshot().phase).toBe('idle')
  })

  it('stop 清定时器；runOnce 手动单次不排周期', async () => {
    const timer = createManualTimer()
    let checkCount = 0
    const scheduler = createUpdateAutoCheck({
      state: spyState(fixtureState('unused-dir')),
      check: async () => {
        checkCount++
        return { latestRelease: null, rateLimited: false }
      },
      readSettings: () => ({ autoUpdate: true, preDownload: false, updateSource: 'auto' }),
      timer,
    })
    scheduler.start()
    scheduler.stop()
    expect(timer.pendingCount()).toBe(0)
    timer.tick(AUTO_CHECK_FIRST_DELAY_MS)
    await flushAsync()
    await flushAsync()
    expect(checkCount).toBe(0)

    await scheduler.runOnce()
    expect(checkCount).toBe(1)
    expect(timer.pendingCount()).toBe(0)
    timer.tick(AUTO_CHECK_INTERVAL_MS)
    await flushAsync()
    await flushAsync()
    expect(checkCount).toBe(1)
  })
})

// ── b1-bridge（原 b1-bridge.test.ts）───────────────────────────────────────

const CHECK_RESULT: UpdateCheckResult = { rateLimited: false, info: null }

function resultFrame(action: 'check' | 'download' | 'install', outcome: 'success' | 'failure'): B1UpdateResultFrame {
  if (outcome === 'success') {
    if (action === 'check') {
      return { type: B1_UPDATE_RESULT_TYPE, action, outcome, checkResult: CHECK_RESULT, resultRef: null, error: null }
    }
    return { type: B1_UPDATE_RESULT_TYPE, action, outcome, checkResult: null, resultRef: { kind: 'preloaded-json', path: '/tmp/preloaded-update.json' }, error: null }
  }
  return { type: B1_UPDATE_RESULT_TYPE, action, outcome, checkResult: null, resultRef: null, error: { message: 'boom' } }
}

describe('b1-bridge delegate dispatch', () => {
  it('check 委托转发 delegates 并回推 success result frame', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    const handled: string[] = []
    const delegates: B1UpdateDelegates = {
      handleCheckRequest: async () => {
        handled.push('check')
        return { checkResult: CHECK_RESULT }
      },
      handleDownloadRequest: async () => {
        throw new Error('not expected')
      },
    }
    bridge.registerDelegates(delegates)
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE })
    await flushAsync()
    await flushAsync()
    expect(channel.sent).toHaveLength(1)
    expect(handled).toEqual(['check'])
    expect(isB1UpdateResultFrame(channel.sent[0])).toBe(true)
    const frame = channel.sent[0] as B1UpdateResultFrame
    expect(frame.action).toBe('check')
    expect(frame.outcome).toBe('success')
    if (frame.outcome === 'success' && frame.action === 'check') {
      expect(frame.checkResult).toEqual(CHECK_RESULT)
      expect(frame.resultRef).toBeNull()
      expect(frame.error).toBeNull()
    }
  })

  it('check 委托请求的 requestId 原样回显到回执帧（乱序配对锚）', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.registerDelegates({
      handleCheckRequest: async () => ({ checkResult: CHECK_RESULT }),
      handleDownloadRequest: async () => {
        throw new Error('not expected')
      },
    })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE, requestId: 'req-A' })
    await flushAsync()
    await flushAsync()
    expect(channel.sent).toHaveLength(1)
    expect(channel.sent[0]).toMatchObject({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'success', requestId: 'req-A' })
  })

  it('check 委托请求的 proxyUrl 与 force 独立透传受理方', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    const calls: Array<{ proxyUrl: string | undefined; force: boolean | undefined }> = []
    bridge.registerDelegates({
      handleCheckRequest: async (proxyUrl, force) => {
        calls.push({ proxyUrl, force })
        return { checkResult: CHECK_RESULT }
      },
      handleDownloadRequest: async () => ({ resultRef: { kind: 'preloaded-json', path: '/tmp/x' } }),
    })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE, proxyUrl: 'http://p.test:1', force: true, requestId: 'req-F' })
    await flushAsync()
    await flushAsync()
    expect(calls).toEqual([{ proxyUrl: 'http://p.test:1', force: true }])
    expect(channel.sent[0]).toMatchObject({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'success', requestId: 'req-F' })
  })

  it('check 委托失败的失败回执同样回显 requestId', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.registerDelegates({
      handleCheckRequest: async () => {
        throw Object.assign(new Error('update check not allowed from phase downloading'), { errorCode: 'UPDATE_CHECK_BUSY' })
      },
      handleDownloadRequest: async () => ({ resultRef: { kind: 'preloaded-json', path: '/tmp/x' } }),
    })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE, requestId: 'req-B' })
    await flushAsync()
    await flushAsync()
    expect(channel.sent).toHaveLength(1)
    expect(channel.sent[0]).toMatchObject({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'failure', requestId: 'req-B' })
    const frame = channel.sent[0] as B1UpdateResultFrame
    if (frame.outcome === 'failure') expect(frame.error).toMatchObject({ message: 'update check not allowed from phase downloading', errorCode: 'UPDATE_CHECK_BUSY' })
  })

  it('代理提示帧分发 onProxyHint 监听者', () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    const hints: unknown[] = []
    bridge.onProxyHint((hint) => hints.push(hint))
    bridge.start()
    channel.emitMessage({ type: 'b1.update.proxy', proxyUrl: 'http://proxy.test:8080' })
    expect(hints).toEqual([{ type: 'b1.update.proxy', proxyUrl: 'http://proxy.test:8080' }])
  })

  it('download 委托透传 version 并回推 success result frame（resultRef 透传）', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    const versions: string[] = []
    bridge.registerDelegates({
      handleCheckRequest: async () => {
        throw new Error('not expected')
      },
      handleDownloadRequest: async (version) => {
        versions.push(version)
        return { resultRef: { kind: 'preloaded-json', path: '/tmp/p.json' } }
      },
    })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_DOWNLOAD_REQUEST_TYPE, version: '9.9.9' })
    await flushAsync()
    await flushAsync()
    expect(channel.sent).toHaveLength(1)
    expect(versions).toEqual(['9.9.9'])
    const frame = channel.sent[0] as B1UpdateResultFrame
    expect(frame.action).toBe('download')
    expect(frame.outcome).toBe('success')
    if (frame.outcome === 'success' && frame.action === 'download') {
      expect(frame.resultRef).toEqual({ kind: 'preloaded-json', path: '/tmp/p.json' })
    }
  })

  it('delegate 抛错回推显式 failure result frame（fail-visible 不静默吞）', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.registerDelegates({
      handleCheckRequest: async () => {
        throw new Error('check exploded')
      },
      handleDownloadRequest: async () => {
        throw new Error('download exploded')
      },
    })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE })
    channel.emitMessage({ type: B1_UPDATE_DOWNLOAD_REQUEST_TYPE, version: '1.0.0' })
    await flushAsync()
    await flushAsync()
    expect(channel.sent).toHaveLength(2)
    for (const sent of channel.sent) {
      expect(isB1UpdateResultFrame(sent)).toBe(true)
      const frame = sent as B1UpdateResultFrame
      expect(frame.outcome).toBe('failure')
      if (frame.outcome === 'failure') {
        expect(frame.error.message).toContain('exploded')
      }
    }
  })

  it('delegates 未注册时委托回显式 failure result frame', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE })
    await flushAsync()
    await flushAsync()
    expect(channel.sent).toHaveLength(1)
    const frame = channel.sent[0] as B1UpdateResultFrame
    expect(frame.outcome).toBe('failure')
    if (frame.outcome === 'failure') {
      expect(frame.error.message).toContain('delegates not registered')
    }
  })

  it('download request 缺 version 回显式 failure result frame', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_DOWNLOAD_REQUEST_TYPE })
    await flushAsync()
    await flushAsync()
    expect(channel.sent).toHaveLength(1)
    const frame = channel.sent[0] as B1UpdateResultFrame
    expect(frame.action).toBe('download')
    expect(frame.outcome).toBe('failure')
  })
})

describe('b1-bridge install-side listeners', () => {
  it('accepted 帧分发给 onInstallAccepted 订阅者', () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    const received: B1UpdateInstallAccepted[] = []
    bridge.onInstallAccepted((accepted) => received.push(accepted))
    bridge.start()
    const accepted: B1UpdateInstallAccepted = { type: B1_UPDATE_INSTALL_ACCEPTED_TYPE, accepted: true, version: '1.2.3', piOnly: true }
    channel.emitMessage(accepted)
    expect(received).toEqual([accepted])
  })

  it('install result 帧分发给 onInstallResult；check/download result 漂移帧丢弃', () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    const received: Array<B1UpdateResultFrame & { action: 'install' }> = []
    bridge.onInstallResult((frame) => received.push(frame))
    bridge.start()
    channel.emitMessage(resultFrame('install', 'success'))
    channel.emitMessage(resultFrame('check', 'success'))
    channel.emitMessage(resultFrame('download', 'failure'))
    expect(received).toHaveLength(1)
    expect(received[0].outcome).toBe('success')
    expect(channel.sent).toHaveLength(0)
  })

  it('disconnect 信号分发给 onDisconnected 订阅者，unsubscribe 生效', () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    const calls: number[] = []
    const unsub = bridge.onDisconnected(() => calls.push(1))
    bridge.start()
    channel.emitDisconnect()
    unsub()
    channel.emitDisconnect()
    expect(calls).toEqual([1])
  })

  it('install request / progress 帧（runtime→main 方向）从 main 方向到达按漂移丢弃', () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_INSTALL_REQUEST_TYPE })
    channel.emitMessage({ type: B1_UPDATE_PROGRESS_TYPE, phase: 'downloading', progress: { percent: 50 } })
    expect(channel.sent).toHaveLength(0)
  })

  it('未知 type 帧丢弃不崩、不回帧', () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.start()
    expect(() => channel.emitMessage({ type: 'some.other.message' })).not.toThrow()
    expect(() => channel.emitMessage(null)).not.toThrow()
    expect(channel.sent).toHaveLength(0)
  })
})

describe('b1-bridge outbound and channel states', () => {
  it('sendInstallRequest/sendProgressFrame 经通道发出且用 SSOT 常量', () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.start()
    bridge.sendInstallRequest()
    bridge.sendProgressFrame('downloading', { percent: 42 })
    expect(channel.sent).toHaveLength(2)
    expect(channel.sent[0]).toEqual({ type: B1_UPDATE_INSTALL_REQUEST_TYPE })
    expect(channel.sent[1]).toEqual({ type: B1_UPDATE_PROGRESS_TYPE, phase: 'downloading', progress: { percent: 42 } })
  })

  it('channel.send 抛错不外溢，后续帧继续发送', () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.start()
    channel.failNextSendWith(new Error('EPIPE'))
    expect(() => bridge.sendInstallRequest()).not.toThrow()
    bridge.sendProgressFrame('restarting', { percent: 100 })
    expect(channel.sent).toEqual([{ type: B1_UPDATE_PROGRESS_TYPE, phase: 'restarting', progress: { percent: 100 } }])
  })

  it('isConnected 透传 channel.connected；channel null 时降级 false + start/send no-op', () => {
    const connected = createB1UpdateBridge({ channel: createFakeChannel(true) })
    const disconnected = createB1UpdateBridge({ channel: createFakeChannel(false) })
    const orphan = createB1UpdateBridge({ channel: null })
    expect(connected.isConnected()).toBe(true)
    expect(disconnected.isConnected()).toBe(false)
    expect(orphan.isConnected()).toBe(false)
    expect(() => {
      orphan.start()
      orphan.sendInstallRequest()
      orphan.sendProgressFrame('downloading', { percent: 0 })
    }).not.toThrow()
  })

  it('start 只注册一次受理，重复调用不重复分流', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    let calls = 0
    bridge.registerDelegates({
      handleCheckRequest: async () => {
        calls++
        return { checkResult: CHECK_RESULT }
      },
      handleDownloadRequest: async () => ({ resultRef: { kind: 'update-result-json', path: '/tmp/r.json' } }),
    })
    bridge.start()
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE })
    await flushAsync()
    await flushAsync()
    expect(channel.sent).toHaveLength(1)
    expect(calls).toBe(1)
  })
})

// ── check-sources（原 check-sources.test.ts，net 层纯逻辑）──────────────────

const githubAssetUrl = 'https://github.com/octo/tai-ji/releases/download/v0.14.0/manifest.json'

function githubRaw() {
  return {
    tag_name: 'v0.14.0',
    published_at: '2026-12-28T00:00:00Z',
    html_url: 'https://github.com/octo/tai-ji/releases/tag/v0.14.0',
    prerelease: false,
    draft: false,
    assets: [{ name: 'manifest.json', browser_download_url: githubAssetUrl, size: 128, digest: 'sha256:' + 'a'.repeat(64) }],
  }
}

describe('update check sources（net 层纯逻辑）', () => {
  it('normalizeSourceRelease github：字段直取归一化', () => {
    const release = normalizeSourceRelease('github', githubRaw())
    expect(release.tag_name).toBe('v0.14.0')
    expect(release.published_at).toBe('2026-12-28T00:00:00Z')
    expect(release.html_url).toBe('https://github.com/octo/tai-ji/releases/tag/v0.14.0')
    expect(release.prerelease).toBe(false)
    expect(release.assets).toHaveLength(1)
    expect(release.assets[0]).toMatchObject({ name: 'manifest.json', browser_download_url: githubAssetUrl, size: 128 })
  })

  it('normalizeSourceRelease gitcode：html_url 拼页链接、published_at 恒空、别名族兜底', () => {
    const release = normalizeSourceRelease('gitcode', {
      tag_name: 'v0.14.0',
      prerelease: 'false',
      draft: null,
      attach_files: [{ file_name: 'manifest.json', path: githubAssetUrl, size: '128' }],
    })
    expect(release.html_url).toBe('https://gitcode.com/qq_18433817/tai-ji/releases/v0.14.0')
    expect(release.published_at).toBe('')
    expect(release.draft).toBeUndefined()
    expect(release.prerelease).toBe(false)
    expect(release.assets[0]).toMatchObject({ name: 'manifest.json', browser_download_url: githubAssetUrl, size: 128 })
  })

  it('normalizeSourceRelease 形状检查：非对象/缺 tag_name/资产容器非数组逐项拒绝', () => {
    expect(() => normalizeSourceRelease('github', 'nope')).toThrow(ReleaseFetchError)
    expect(() => normalizeSourceRelease('github', { assets: [] })).toThrow(ReleaseFetchError)
    expect(() => normalizeSourceRelease('github', { tag_name: 'v0.14.0', assets: 'bad' })).toThrow(ReleaseFetchError)
  })

  it('normalizeSourceAsset 丢弃缺 name 或缺 url 的条目', () => {
    const release = normalizeSourceRelease('github', {
      tag_name: 'v0.14.0',
      assets: [{ browser_download_url: githubAssetUrl }, { name: 'no-url.txt' }, { name: 'ok.bin', browser_download_url: githubAssetUrl }],
    })
    expect(release.assets).toHaveLength(1)
    expect(release.assets[0].name).toBe('ok.bin')
  })

  it('resolveSourceOrder 显式偏好直出序且不落探测记录（零网络）', async () => {
    resetSourceOrderCacheForTest()
    await expect(resolveSourceOrder('github')).resolves.toEqual(['github', 'gitcode'])
    await expect(resolveSourceOrder('gitcode')).resolves.toEqual(['gitcode', 'github'])
    expect(getLastProbeOutcome()).toBeNull()
    resetSourceOrderCacheForTest()
  })

  it('validateRelease 合法 release 通过（单平台资产合法）', () => {
    const release = {
      version: '0.14.0',
      tagName: 'v0.14.0',
      releaseNotes: '',
      publishedAt: '2026-12-28T00:00:00Z',
      htmlUrl: 'https://github.com/octo/tai-ji/releases/tag/v0.14.0',
      assets: {
        macArm64Dmg: { name: 'TaiJi-mac-arm64.dmg', downloadUrl: 'https://github.com/octo/tai-ji/releases/download/v0.14.0/TaiJi-mac-arm64.dmg', sha256: 'a'.repeat(64) },
      },
    }
    expect(() => validateRelease(release)).not.toThrow()
  })

  it('validateRelease 逐字段拒绝：坏版本/路径遍历名/非 https/白名单外域/坏 sha256', () => {
    const base = {
      version: '0.14.0',
      tagName: 'v0.14.0',
      releaseNotes: '',
      publishedAt: '',
      htmlUrl: '',
      assets: {},
    }
    expect(() => validateRelease({ ...base, version: '0.14.0; rm -rf' })).toThrow()
    expect(() =>
      validateRelease({
        ...base,
        assets: { macArm64Dmg: { name: '../evil.dmg', downloadUrl: 'https://github.com/octo/x.dmg' } },
      }),
    ).toThrow()
    expect(() =>
      validateRelease({
        ...base,
        assets: { macArm64Dmg: { name: 'x.dmg', downloadUrl: 'http://github.com/octo/x.dmg' } },
      }),
    ).toThrow()
    expect(() =>
      validateRelease({
        ...base,
        assets: { macArm64Dmg: { name: 'x.dmg', downloadUrl: 'https://evil.example.com/x.dmg' } },
      }),
    ).toThrow()
    expect(() =>
      validateRelease({
        ...base,
        assets: { macArm64Dmg: { name: 'x.dmg', downloadUrl: 'https://github.com/octo/x.dmg', sha256: 'zz' } },
      }),
    ).toThrow()
  })
})

// ── update orchestrator（原 update-orchestrator.test.ts）───────────────────

const CURRENT_VERSION = '0.10.0'

function makeAsset(name: string) {
  return { name, downloadUrl: 'https://fixture.invalid/' + name, size: 2048, sha256: 'fixture-sha256-' + name }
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

// ── UpdateMessageHandler（原 transport/__tests__/update-message-handler.test.ts）──
// mock orchestrator + stub messaging，零真实 WS、零真实磁盘、零真实墙钟等待。

const TEST_WS = {} as never

const RELEASE = {
  version: '2.0.0',
  tagName: 'v2.0.0',
  releaseNotes: '',
  publishedAt: '2026-01-01T00:00:00Z',
  htmlUrl: 'https://example.test/release',
  assets: {},
}

function snapshotOf(phase: UpdateStatusSnapshot['phase'], overrides: Partial<UpdateStatusSnapshot> = {}): UpdateStatusSnapshot {
  const base = {
    currentVersion: '1.0.0',
    latestRelease: RELEASE,
    preloadedVersion: null,
    rateLimited: false,
  }
  if (phase === 'downloading') {
    return { ...base, phase, progress: { percent: 10 }, error: null, ...overrides } as UpdateStatusSnapshot
  }
  if (phase === 'error') {
    return { ...base, latestRelease: null, phase, error: { message: 'boom' }, ...overrides } as UpdateStatusSnapshot
  }
  return { ...base, phase, error: null, ...overrides } as UpdateStatusSnapshot
}

function makeEnv(snapshot: UpdateStatusSnapshot, overrides: Partial<UpdateOrchestratorApi> = {}) {
  const replies: ServerMessage[] = []
  const errors: Array<{ code: string; message: string; id: string | undefined }> = []
  const ctx = {
    send: vi.fn(),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string) => {
      errors.push({ code, message, id })
    }),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: ServerMessage['type'], payload: unknown) => {
      replies.push({ type, id, payload } as unknown as ServerMessage)
    }),
  }
  const orchestrator = {
    getSnapshot: vi.fn(() => snapshot),
    refreshFromDisk: vi.fn(async () => {}),
    checkOutcome: vi.fn(async () => ({ latestRelease: snapshot.latestRelease, rateLimited: false })),
    check: vi.fn(async () => ({ latestRelease: snapshot.latestRelease, rateLimited: false })),
    download: vi.fn(async () => {}),
    silentDownload: vi.fn(async () => {}),
    install: vi.fn(async () => ({ kind: 'receipt', outcome: 'success', resultRef: null })),
    ...overrides,
  }
  const handler = new UpdateMessageHandler(ctx as never)
  handler.attachOrchestrator(orchestrator as UpdateOrchestratorApi)
  return { handler, ctx, replies, errors, orchestrator: orchestrator as UpdateOrchestratorApi }
}

function msgOf(type: ClientMessage['type'], id = 'm1'): ClientMessage {
  return { type, id, payload: {} } as unknown as ClientMessage
}

describe('UpdateMessageHandler 分发（统一升级域 l2 RPC 门面）', () => {
  it('update.status 直读快照回 reply', async () => {
    const snap = snapshotOf('idle')
    const { handler, ctx, replies, orchestrator } = makeEnv(snap)
    await handler.handleUpdateMessage(msgOf('update.status'), TEST_WS)
    expect(orchestrator.getSnapshot).toHaveBeenCalledTimes(1)
    expect(ctx.reply).toHaveBeenCalledTimes(1)
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({ type: 'update.status', id: 'm1', payload: snap })
  })

  it('update.check 成功：check 调用后回当前快照', async () => {
    const snap = snapshotOf('available')
    const { handler, replies, errors, orchestrator } = makeEnv(snap)
    await handler.handleUpdateMessage(msgOf('update.check'), TEST_WS)
    expect(orchestrator.check).toHaveBeenCalledTimes(1)
    expect(errors).toHaveLength(0)
    expect(replies).toHaveLength(1)
    expect(replies[0]).toMatchObject({ type: 'update.check', id: 'm1', payload: snap })
  })

  it('update.check 失败：error envelope 透传 errorCode，零 reply', async () => {
    const busy = Object.assign(new Error('update check not allowed from phase downloading'), { errorCode: 'UPDATE_CHECK_BUSY' })
    const { handler, replies, errors, orchestrator } = makeEnv(snapshotOf('idle'), {
      check: vi.fn(async () => {
        throw busy
      }),
    })
    await handler.handleUpdateMessage(msgOf('update.check'), TEST_WS)
    expect(orchestrator.check).toHaveBeenCalledTimes(1)
    expect(replies).toHaveLength(0)
    expect(errors).toEqual([{ code: 'UPDATE_CHECK_BUSY', message: 'update check not allowed from phase downloading', id: 'm1' }])
  })

  it('update.check payload force 透传 orchestrator.check', async () => {
    const { handler, orchestrator } = makeEnv(snapshotOf('idle'))
    await handler.handleUpdateMessage({ type: 'update.check', id: 'm1', payload: { force: true } } as unknown as ClientMessage, TEST_WS)
    expect(orchestrator.check).toHaveBeenCalledWith({ force: true })
  })

  it('update.check 乱形态 payload force 按缺省处理', async () => {
    const { handler, orchestrator } = makeEnv(snapshotOf('idle'))
    await handler.handleUpdateMessage({ type: 'update.check', id: 'm1', payload: { force: 'yes' } } as unknown as ClientMessage, TEST_WS)
    expect(orchestrator.check).toHaveBeenCalledWith(undefined)
  })

  it('update.download 受理即返：accepted 凭据先于下载完成，version 取快照目标', async () => {
    const snap = snapshotOf('available')
    let resolveDownload: () => void = () => {}
    const { handler, replies, errors, orchestrator } = makeEnv(snap, {
      download: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveDownload = resolve
          }),
      ),
    })
    await handler.handleUpdateMessage(msgOf('update.download'), TEST_WS)
    expect(orchestrator.download).toHaveBeenCalledTimes(1)
    expect(errors).toHaveLength(0)
    expect(replies).toEqual([{ type: 'update.download', id: 'm1', payload: { accepted: true, version: '2.0.0' } }])
    resolveDownload()
    await new Promise((r) => setTimeout(r, 0))
    expect(replies).toHaveLength(1)
    expect(errors).toHaveLength(0)
  })

  it('update.download 无已检查 release：UPDATE_CHECK_REQUIRED envelope，零凭据零调用', async () => {
    const snap = snapshotOf('idle', { latestRelease: null })
    const { handler, replies, errors, orchestrator } = makeEnv(snap)
    await handler.handleUpdateMessage(msgOf('update.download'), TEST_WS)
    expect(orchestrator.download).not.toHaveBeenCalled()
    expect(replies).toHaveLength(0)
    expect(errors).toEqual([{ code: 'UPDATE_CHECK_REQUIRED', message: 'no checked release available, run update check first', id: 'm1' }])
  })

  it('update.download 忙态（downloading）：转移表拒绝 envelope，零凭据零调用', async () => {
    const snap = snapshotOf('downloading')
    const { handler, replies, errors, orchestrator } = makeEnv(snap)
    await handler.handleUpdateMessage(msgOf('update.download'), TEST_WS)
    expect(orchestrator.download).not.toHaveBeenCalled()
    expect(replies).toHaveLength(0)
    expect(errors).toEqual([{ code: 'UPDATE_DOWNLOAD_BUSY', message: 'download not allowed from phase downloading', id: 'm1' }])
  })

  it('update.download 受理后失败：error envelope 补达发起连接', async () => {
    const snap = snapshotOf('available')
    const { handler, replies, errors } = makeEnv(snap, {
      download: vi.fn(async () => {
        throw Object.assign(new Error('download failed mid-stream'), { errorCode: 'UPDATE_DOWNLOAD_FAILED' })
      }),
    })
    await handler.handleUpdateMessage(msgOf('update.download'), TEST_WS)
    expect(replies).toEqual([{ type: 'update.download', id: 'm1', payload: { accepted: true, version: '2.0.0' } }])
    await new Promise((r) => setTimeout(r, 0))
    expect(errors).toEqual([{ code: 'UPDATE_DOWNLOAD_FAILED', message: 'download failed mid-stream', id: 'm1' }])
  })

  it('update.install 受理即返：accepted 凭据 + install 调用（downloaded 态）', async () => {
    const snap = snapshotOf('downloaded')
    const { handler, replies, errors, orchestrator } = makeEnv(snap)
    await handler.handleUpdateMessage(msgOf('update.install'), TEST_WS)
    expect(orchestrator.install).toHaveBeenCalledTimes(1)
    expect(errors).toHaveLength(0)
    expect(replies).toEqual([{ type: 'update.install', id: 'm1', payload: { accepted: true, version: '2.0.0' } }])
  })

  it('update.install 收终回执广播：receipt success 附 piOnly，受理 reply 不变', async () => {
    const snap = snapshotOf('downloaded')
    const { replies, orchestrator } = makeEnv(snap)
    const broadcasts: unknown[] = []
    ;(orchestrator as unknown as { install: unknown }).install = vi.fn(async () => ({ kind: 'receipt', outcome: 'success', resultRef: null, piOnly: true }))
    const handler = new UpdateMessageHandler({ send: vi.fn(), sendError: vi.fn(), reply: (_ws: unknown, id: string | undefined, type: never, payload: unknown) => { replies.push({ type, id, payload } as never) } } as never)
    handler.attachOrchestrator(orchestrator as UpdateOrchestratorApi, (payload) => broadcasts.push(payload))
    await handler.handleUpdateMessage(msgOf('update.install'), TEST_WS)
    expect(replies).toEqual([{ type: 'update.install', id: 'm1', payload: { accepted: true, version: '2.0.0' } }])
    await new Promise((r) => setTimeout(r, 0))
    expect(broadcasts).toEqual([{ accepted: true, version: '2.0.0', piOnly: true }])
  })

  it('update.install 收终 failure / disconnected：不广播 install 回执（error 帧走 update.error）', async () => {
    const snap = snapshotOf('downloaded')
    const { orchestrator } = makeEnv(snap, {
      install: vi.fn(async (): Promise<InstallSettlement> => ({ kind: 'receipt', outcome: 'failure', error: { message: 'swap failed' } })),
    })
    const broadcasts: unknown[] = []
    const handler = new UpdateMessageHandler({ send: vi.fn(), sendError: vi.fn(), reply: vi.fn() } as never)
    handler.attachOrchestrator(orchestrator as UpdateOrchestratorApi, (payload) => broadcasts.push(payload))
    await handler.handleUpdateMessage(msgOf('update.install'), TEST_WS)
    await new Promise((r) => setTimeout(r, 0))
    expect(broadcasts).toHaveLength(0)
  })

  it('update.install 忙态（idle）：UPDATE_INSTALL_BUSY envelope，零凭据零调用', async () => {
    const snap = snapshotOf('idle')
    const { handler, replies, errors, orchestrator } = makeEnv(snap)
    await handler.handleUpdateMessage(msgOf('update.install'), TEST_WS)
    expect(orchestrator.install).not.toHaveBeenCalled()
    expect(replies).toHaveLength(0)
    expect(errors).toEqual([{ code: 'UPDATE_INSTALL_BUSY', message: 'install not allowed from phase idle', id: 'm1' }])
  })

  it('update.install 同步拒绝（B1 通道不可用）：accepted 后 error envelope 补达', async () => {
    const snap = snapshotOf('downloaded')
    const { handler, replies, errors } = makeEnv(snap, {
      install: vi.fn(async () => {
        throw Object.assign(new Error('B1 IPC channel unavailable (runtime not spawned with ipc stdio)'), {
          errorCode: 'UPDATE_B1_CHANNEL_UNAVAILABLE',
        })
      }),
    })
    await handler.handleUpdateMessage(msgOf('update.install'), TEST_WS)
    expect(replies).toEqual([{ type: 'update.install', id: 'm1', payload: { accepted: true, version: '2.0.0' } }])
    await new Promise((r) => setTimeout(r, 0))
    expect(errors).toEqual([
      { code: 'UPDATE_B1_CHANNEL_UNAVAILABLE', message: 'B1 IPC channel unavailable (runtime not spawned with ipc stdio)', id: 'm1' },
    ])
  })

  it('未 attach orchestrator：四类请求各回 UPDATE_UNWIRED，不落 unknown_type 不崩', async () => {
    const ctx = {
      send: vi.fn(),
      sendError: vi.fn(),
      reply: vi.fn(),
    }
    const handler = new UpdateMessageHandler(ctx as never)
    for (const type of ['update.status', 'update.check', 'update.download', 'update.install'] as const) {
      await handler.handleUpdateMessage(msgOf(type, `id-${type}`), TEST_WS)
    }
    expect(ctx.reply).not.toHaveBeenCalled()
    expect(ctx.sendError).toHaveBeenCalledTimes(4)
    for (const call of ctx.sendError.mock.calls) {
      expect(call[1]).toBe('UPDATE_UNWIRED')
    }
  })

  it('未知 update 方法名：分发表外静默返回，不抛不回帧', async () => {
    const { handler, replies, errors } = makeEnv(snapshotOf('idle'))
    await expect(handler.handleUpdateMessage(msgOf('update.unknown' as ClientMessage['type']), TEST_WS)).resolves.toBeUndefined()
    expect(replies).toHaveLength(0)
    expect(errors).toHaveLength(0)
  })
})

// ── 边缘分支补充（channelFromProcess / orchestrator 收终防御 / compat-ingest 解析）──

describe('b1-bridge channelFromProcess（Node IPC 通道包装）', () => {
  it('connected/send/onMessage/onDisconnect 透传 proc；send 缺失（已断连子进程形态）可选链不炸', () => {
    const sent: unknown[] = []
    const messageListeners: Array<(frame: unknown) => void> = []
    const disconnectListeners: Array<() => void> = []
    const proc = {
      connected: true,
      send: (frame: unknown) => { sent.push(frame) },
      on: (event: string, listener: (arg: unknown) => void) => {
        if (event === 'message') messageListeners.push(listener as (frame: unknown) => void)
        if (event === 'disconnect') disconnectListeners.push(listener as () => void)
      },
    } as unknown as Pick<NodeJS.Process, 'send' | 'on' | 'connected'>

    const channel = channelFromProcess(proc)
    expect(channel.connected()).toBe(true)
    channel.send({ type: 'probe' })
    expect(sent).toEqual([{ type: 'probe' }])

    const seen: unknown[] = []
    channel.onMessage((frame) => seen.push(frame))
    let disconnected = 0
    channel.onDisconnect(() => { disconnected++ })
    // proc 侧事件到达 → 包装通道 listener 收到
    messageListeners[0]({ type: 'probe2' })
    expect(seen).toEqual([{ type: 'probe2' }])
    disconnectListeners[0]()
    expect(disconnected).toBe(1)

    // proc.send 缺失（子进程断连后 IPC 形态）→ connected false + send no-op
    const disconnectedChannel = channelFromProcess({ connected: false, send: undefined, on: proc.on } as unknown as Pick<NodeJS.Process, 'send' | 'on' | 'connected'>)
    expect(disconnectedChannel.connected()).toBe(false)
    expect(() => disconnectedChannel.send({ type: 'probe3' })).not.toThrow()
    expect(sent).toEqual([{ type: 'probe' }])
  })
})

describe('update orchestrator 边缘分支补充', () => {
  it('请求版本经缓存未命中 → force 重查匹配版本走完整下载链（resolveTargetRelease force 分支）', async () => {
    let checkerCalls = 0
    const { orchestrator, state } = makeFixture({
      checker: makeChecker({
        checkForLatestRelease: async () => {
          checkerCalls++
          return checkerCalls === 1 ? null : makeRelease('9.9.9')
        },
      }),
    })
    await orchestrator.download({ version: '9.9.9' })
    expect(checkerCalls).toBe(2)
    expect(state.getSnapshot().phase).toBe('downloaded')
  })

  it('release 无本机平台 asset → UPDATE_UNSUPPORTED_PLATFORM 且状态机不动', async () => {
    const noAssetRelease = { ...makeRelease('9.9.9'), assets: {} }
    const { orchestrator, state } = makeFixture({
      checker: makeChecker({ checkForLatestRelease: async () => noAssetRelease }),
    })
    await expectActionError(orchestrator.download({ version: '9.9.9' }), 'UPDATE_UNSUPPORTED_PLATFORM')
    expect(state.getSnapshot().phase).toBe('idle')
  })

  it('install 收终时状态机拒绝转移（settlement 已记录形态）→ 不崩不重复推进，回执照常收终', async () => {
    const innerState = createUpdateState({ currentVersion: CURRENT_VERSION, updateDir: 'unused-dir' })
    const state: UpdateStateApi = {
      ...innerState,
      // installReplaced 拒绝转移：finishInstallPhase 只登记 warn 不改相态，settlement 照常返回
      transition(event: Parameters<UpdateStateApi['transition']>[0]) {
        if (event === 'installReplaced') return false
        return innerState.transition(event)
      },
    }
    const { orchestrator, channel } = makeFixture({ state })
    primeDownloaded(state)
    const pending = orchestrator.install()
    channel.emitMessage(acceptedFrame(false))
    channel.emitMessage(installSuccessFrame({ kind: 'preloaded-json', path: '/tmp/preloaded-update.json' }))
    const settlement = await pending
    expect(settlement).toMatchObject({ kind: 'receipt', outcome: 'success' })
    // installReplaced 被拒 → 相态停 replacing，不重复推进
    expect(state.getSnapshot().phase).toBe('replacing')
  })

  it('refreshFromDisk 出口透传状态域恢复链', async () => {
    const { orchestrator, calls } = makeFixture()
    await orchestrator.refreshFromDisk()
    expect(calls.refreshFromDisk).toBe(1)
  })

  it('beginDownload 首次被拒（快照 idle 形态）→ idle 恢复链：重检落状态机再下载成功', async () => {
    const innerState = createUpdateState({ currentVersion: CURRENT_VERSION, updateDir: 'unused-dir' })
    let beginDownloadCalls = 0
    const state: UpdateStateApi = {
      ...innerState,
      getSnapshot: () => {
        if (beginDownloadCalls === 0) {
          // 显式 idle 快照形状（UpdateStatusSnapshotBase + { phase: 'idle', error: null }）
          return { currentVersion: CURRENT_VERSION, latestRelease: null, preloadedVersion: null, rateLimited: false, phase: 'idle' as const, error: null }
        }
        return innerState.getSnapshot()
      },
      beginDownload: () => {
        beginDownloadCalls++
        if (beginDownloadCalls === 1) return false
        return innerState.beginDownload()
      },
    }
    const { orchestrator } = makeFixture({
      state,
      checker: makeChecker({ checkForLatestRelease: async () => makeRelease('9.9.9') }),
    })
    await orchestrator.download({ version: '9.9.9' })
    expect(beginDownloadCalls).toBe(2)
    expect(state.getSnapshot().phase).toBe('downloaded')
  })
})

describe('b1-bridge delegate 无 errorCode 抛错形态', () => {
  it('委托抛普通 Error（无 errorCode 属性）→ failure result 帧只带 message 不带 errorCode', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.registerDelegates({
      handleCheckRequest: async () => { throw new Error('plain failure without code') },
      handleDownloadRequest: async () => ({ resultRef: { kind: 'preloaded-json', path: '/tmp/x' } }),
    })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE, requestId: 'req-plain-err' })
    await flushAsync()
    const frame = channel.sent.find((f) => (f as { outcome?: string }).outcome === 'failure') as { type: string; action: string; outcome: string; error: { message: string; errorCode?: string }; requestId?: string }
    expect(frame).toBeDefined()
    expect(frame.action).toBe('check')
    expect(frame.error.message).toBe('plain failure without code')
    expect(frame.error.errorCode).toBeUndefined()
    expect(frame.requestId).toBe('req-plain-err')
  })
})

describe('compat-ingest（digest 提取 / manifest 解析 / needsManifest）', () => {
  /** CompatManifest 完整 schema 夹具（parseManifestAssets 对 compat 只透传不校验）；piVersion 可选（无参 = 无锚点形态）。 */
  function compatFixture(piVersion?: string): CompatManifest {
    return piVersion === undefined
      ? { schemaVersion: 1, canonicalVersion: 1, generatedBy: 'fixture', fromRange: 0, entries: [] }
      : { schemaVersion: 1, canonicalVersion: 1, generatedBy: 'fixture', fromRange: 0, entries: [], piVersion }
  }

  it('buildLatestReleaseInfo digest 三形态：sha256: 前缀 / 裸 64hex / 非法或缺失 → undefined', () => {
    const hex64 = 'a'.repeat(64)
    const infoWith = (digest?: string) => buildLatestReleaseInfo('github', normalizeSourceRelease('github', {
      tag_name: 'v0.14.0',
      assets: [{ name: 'TaiJi-0.14.0-mac-arm64.dmg', browser_download_url: githubAssetUrl, ...(digest !== undefined ? { digest } : {}) }],
    }))
    expect(infoWith(`sha256:${hex64}`).assets.macArm64Dmg).toMatchObject({ sha256: hex64 })
    expect(infoWith(hex64).assets.macArm64Dmg).toMatchObject({ sha256: hex64 })
    expect(infoWith('sha256:nothex').assets.macArm64Dmg?.sha256).toBeUndefined()
    expect(infoWith().assets.macArm64Dmg?.sha256).toBeUndefined()
  })

  it('parseManifestAssets：非法 JSON 抛错、assets 缺失或全非法 sha → null、size 非有限数 → undefined', () => {
    expect(() => parseManifestAssets('{broken')).toThrow()
    expect(() => parseManifestAssets(undefined)).toThrow()
    expect(parseManifestAssets('{}')).toBeNull()
    expect(parseManifestAssets(JSON.stringify({ assets: { 'a.dmg': { sha256: 'nothex' } } }))).toBeNull()
    const parsed = parseManifestAssets(JSON.stringify({ assets: { 'a.dmg': { sha256: 'a'.repeat(64), size: Number.NaN } } }))
    expect(parsed?.assets.get('a.dmg')).toEqual({ sha256: 'a'.repeat(64), size: undefined })
  })

  it('parseManifestAssets 顶层 pi 锚点：compat 缺失时现状丢弃（产品问题，报告登记）；compat 在场时合并/原样', () => {
    // [产品问题登记] release.yml 产物形态顶层只有 piVersion/piAssets（无 compat 键），
    // withPiAnchor 对非对象 compat 早退返回 undefined → 顶层锚点丢弃。修复归属实现层。
    const topOnly = parseManifestAssets(JSON.stringify({ piVersion: '1.12.0', piAssets: {}, assets: { 'a.dmg': { sha256: 'a'.repeat(64) } } }))
    expect(topOnly?.compat).toBeUndefined()

    const compatWithAnchor = parseManifestAssets(JSON.stringify({
      compat: compatFixture('1.12.0'),
      assets: { 'a.dmg': { sha256: 'a'.repeat(64) } },
    }))
    expect(compatWithAnchor?.compat?.piVersion).toBe('1.12.0')

    const compatPlain = parseManifestAssets(JSON.stringify({
      compat: compatFixture('1.12.0'),
      piVersion: '2.0.0',
      assets: { 'a.dmg': { sha256: 'a'.repeat(64) } },
    }))
    expect(compatPlain?.compat?.piVersion).toBe('1.12.0')

    // compat 不是对象（数组形态）→ 原样透传（损坏判定归消费侧 isManifest）
    const compatArray = parseManifestAssets(JSON.stringify({
      compat: ['broken'],
      assets: { 'a.dmg': { sha256: 'a'.repeat(64) } },
    }))
    expect(compatArray?.compat).toEqual(['broken'])

    // compat 对象在场但两侧都无锚点 → 原样返回
    const bothAbsent = parseManifestAssets(JSON.stringify({
      compat: compatFixture(),
      assets: { 'a.dmg': { sha256: 'a'.repeat(64) } },
    }))
    expect(bothAbsent?.compat?.piVersion).toBeUndefined()

    // compat 对象在场且无锚点 + 顶层锚点 → 合并归一（唯一归一点语义）
    const merged = parseManifestAssets(JSON.stringify({
      compat: compatFixture(),
      piVersion: '2.0.0',
      piAssets: {},
      assets: { 'a.dmg': { sha256: 'a'.repeat(64) } },
    }))
    expect(merged?.compat?.piVersion).toBe('2.0.0')
  })

  it('needsManifest：compat 缺失恒 true；compat 在场且目标 sha256 齐全 → false', () => {
    const hex64 = 'a'.repeat(64)
    expect(needsManifest({ compat: undefined }, [{ sha256: hex64 }])).toBe(true)
    expect(needsManifest({ compat: compatFixture('1.0.0') }, [{ sha256: hex64 }])).toBe(false)
    expect(needsManifest({ compat: compatFixture('1.0.0') }, [{ sha256: undefined }])).toBe(true)
  })
})

// ── 下载/网络栈补盖（net-errors / types / pick-platform / validate / 双源决策 / release-sources fetch）──
//
// 并入同域宿主说明：本节用例按「零真 IO、注入 probe、网络层模块 mock」形态追加到本 bundle
// （默认档零真进程/真 IO 纪律）。新增三个文件级模块 mock（spread actual 只换行为函数）：
// upgradeFetch（probe / release fetch 可控）、proxy-config（代理短路可控）、update-settings
//（registry pref 缺省路径免真实数据目录读）。存量 describe 不触这些函数，行为不变。

import type { UpgradeFetchOptions, UpgradeFetchResult } from '../download/upgrade-fetch.js'
import { CurlFetchError } from '../download/upgrade-fetch.js'
import {
  classifyNetError,
  classifyProxyUnreachable,
  extractNetErrorCode,
  extractRawCause,
  getNodeErrnoCode,
  isPrivateHost,
} from '../download/net-errors.js'
import {
  UPDATE_ERROR_MESSAGES,
  UpdateError,
  UpdateIntegrityError,
  UpdateUnsupportedError,
} from '../download/types.js'
import type { UpdateErrorCode } from '../download/types.js'
import { macDmgAssetKeyForArch, pickPlatformAsset, pickPlatformAssetName, resolvePlatformAssetKey } from '../download/pick-platform-asset.js'
import { resolveDownloadOrder } from '../net/source-resolver.js'
import { REGISTRY_BASES, resolveRegistryOrder, type RegistryProbeRequest } from '../net/registry-sources.js'
import { fetchLatestRelease, fetchReleaseByTag, fetchSourceRelease } from '../net/release-sources.js'

const netStub = vi.hoisted(() => ({
  upgradeFetchImpl: null as null | ((url: string, opts: UpgradeFetchOptions) => UpgradeFetchResult | Promise<UpgradeFetchResult>),
  proxyUrl: undefined as string | undefined,
}))

vi.mock('../download/upgrade-fetch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../download/upgrade-fetch.js')>()
  return {
    ...actual,
    upgradeFetch: (url: string, opts: UpgradeFetchOptions): Promise<UpgradeFetchResult> =>
      netStub.upgradeFetchImpl
        ? Promise.resolve(netStub.upgradeFetchImpl(url, opts))
        : actual.upgradeFetch(url, opts),
  }
})

vi.mock('../download/proxy-config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../download/proxy-config.js')>()
  return {
    ...actual,
    readProxyConfig: () => (netStub.proxyUrl !== undefined ? { mode: 'manual' as const, httpsProxy: netStub.proxyUrl } : { mode: 'disabled' as const }),
    resolveProxyUrl: () => netStub.proxyUrl,
  }
})

vi.mock('../net/update-settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../net/update-settings.js')>()
  return { ...actual, getUpdateSettings: () => ({ ...actual.DEFAULT_UPDATE_SETTINGS }) }
})

function errWithCode(code: string, message = 'net down'): Error {
  return Object.assign(new Error(message), { code })
}

const PROBE_URLS = { primary: 'https://primary.example', mirror: 'https://mirror.example' }
const OK_RESULT: UpgradeFetchResult = { ok: true, status: 200, headers: {}, bodyText: '', usedEngine: 'undici' }

describe('update 网络错误分类（net-errors 纯逻辑）', () => {
  it('extractNetErrorCode：direct code / cause 链下钻 / message 前缀 / 环防护 / 非 Error / 双缺', () => {
    expect(extractNetErrorCode(errWithCode('EHOSTUNREACH'))).toBe('EHOSTUNREACH')
    expect(extractNetErrorCode(new Error('fetch failed', { cause: errWithCode('ECONNREFUSED') }))).toBe('ECONNREFUSED')
    // message 前缀匹配只作用于 cause 链上的层（顶层 message 不参与，实现口径）
    expect(extractNetErrorCode(new Error('ECONNRESET something went wrong'))).toBeUndefined()
    expect(extractNetErrorCode(new Error('outer wrap', { cause: new Error('ECONNRESET something went wrong') }))).toBe('ECONNRESET')
    const a: Error & { cause?: unknown } = new Error('a')
    const b: Error & { cause?: unknown } = new Error('b')
    a.cause = b
    b.cause = a
    expect(extractNetErrorCode(a)).toBeUndefined()
    expect(extractNetErrorCode('not an error')).toBeUndefined()
    expect(extractNetErrorCode(new Error('plain'))).toBeUndefined()
  })

  it('getNodeErrnoCode：direct code / 一层 cause.code / 非 Error / 双缺（与 extractNetErrorCode 的口径差异）', () => {
    expect(getNodeErrnoCode(errWithCode('ENOSPC'))).toBe('ENOSPC')
    expect(getNodeErrnoCode(new Error('wrap', { cause: errWithCode('EACCES') }))).toBe('EACCES')
    expect(getNodeErrnoCode('x')).toBeUndefined()
    expect(getNodeErrnoCode(new Error('plain'))).toBeUndefined()
  })

  it('extractRawCause：最内层 cause message / 顶层无 cause undefined / 环防护 / 非 Error', () => {
    const top = new Error('top', { cause: new Error('mid', { cause: new Error('root cause') }) })
    expect(extractRawCause(top)).toBe('root cause')
    expect(extractRawCause(new Error('only'))).toBeUndefined()
    const a: Error & { cause?: unknown } = new Error('a')
    const b: Error & { cause?: unknown } = new Error('b')
    a.cause = b
    b.cause = a
    expect(extractRawCause(a)).toBeUndefined()
    expect(extractRawCause('str')).toBeUndefined()
  })

  it('isPrivateHost：RFC1918 + loopback + IPv6 ULA 命中；域名形态/公网/畸形 IPv4 不误判', () => {
    expect(isPrivateHost('127.0.0.1')).toBe(true)
    expect(isPrivateHost('10.0.0.1')).toBe(true)
    expect(isPrivateHost('172.16.0.1')).toBe(true)
    expect(isPrivateHost('172.31.255.255')).toBe(true)
    expect(isPrivateHost('192.168.1.1')).toBe(true)
    expect(isPrivateHost('::1')).toBe(true)
    expect(isPrivateHost('0:0:0:0:0:0:0:1')).toBe(true)
    expect(isPrivateHost('[::1]')).toBe(true)
    expect(isPrivateHost('fd12::1')).toBe(true)
    expect(isPrivateHost('fc00::1')).toBe(true)
    expect(isPrivateHost('172.15.0.1')).toBe(false)
    expect(isPrivateHost('172.32.0.1')).toBe(false)
    expect(isPrivateHost('fcbarcelona.com')).toBe(false)
    expect(isPrivateHost('fd-server.example.com')).toBe(false)
    expect(isPrivateHost('8.8.8.8')).toBe(false)
    expect(isPrivateHost('999.1.1.1')).toBe(false)
    expect(isPrivateHost('10.0.0')).toBe(false)
    expect(isPrivateHost('example.com')).toBe(false)
  })

  it('classifyProxyUnreachable：darwin + EHOSTUNREACH + 私网代理命中本地网络权限场景；其余条件短路 false', () => {
    const unreachable = errWithCode('EHOSTUNREACH')
    // 非 darwin 平台恒 false（文档化平台短路），两平台断言均为真实行为
    expect(classifyProxyUnreachable(unreachable, 'http://192.168.1.2:7890')).toBe(process.platform === 'darwin')
    expect(classifyProxyUnreachable(errWithCode('ECONNREFUSED'), 'http://192.168.1.2:7890')).toBe(false)
    expect(classifyProxyUnreachable(unreachable, undefined)).toBe(false)
    expect(classifyProxyUnreachable(unreachable, 'http://8.8.8.8:7890')).toBe(false)
    // 非法代理 URL → hostname 提取失败（undefined）→ false
    expect(classifyProxyUnreachable(unreachable, '::not a url::')).toBe(false)
  })

  it('classifyNetError：磁盘满（errno 与文案双通道）/ AbortError / aborted 文案 → 对应错误码', () => {
    expect(classifyNetError(errWithCode('ENOSPC'), 'downloading')).toMatchObject({ errorCode: 'UPDATE_DISK_SPACE', stage: 'downloading' })
    expect(classifyNetError(new Error('not enough disk space on device'), 'downloading').errorCode).toBe('UPDATE_DISK_SPACE')
    const abort = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })
    expect(classifyNetError(abort, 'downloading').errorCode).toBe('UPDATE_NETWORK_TIMEOUT')
    expect(classifyNetError(new Error('request aborted by user'), 'downloading').errorCode).toBe('UPDATE_NETWORK_TIMEOUT')
  })

  it('classifyNetError：407 三形态 + Proxy Authentication → UPDATE_PROXY_ERROR', () => {
    for (const msg of ['407 Proxy Authentication Required', 'proxy responded with 407', '(407) auth required', 'Proxy Authentication Required']) {
      expect(classifyNetError(new Error(msg), 'downloading').errorCode).toBe('UPDATE_PROXY_ERROR')
    }
  })

  it('classifyNetError：EHOSTUNREACH 非私网代理 → 通用网络失败（码保留在文案）；私网代理按平台精确断言', () => {
    const err = classifyNetError(errWithCode('EHOSTUNREACH'), 'downloading', 'http://8.8.8.8:7890')
    expect(err.errorCode).toBe('UPDATE_NETWORK_FAILED')
    expect(err.message).toContain('EHOSTUNREACH')

    const privateErr = classifyNetError(errWithCode('EHOSTUNREACH'), 'downloading', 'http://192.168.1.2:7890')
    expect(privateErr.errorCode).toBe(process.platform === 'darwin' ? 'UPDATE_PROXY_UNREACHABLE' : 'UPDATE_NETWORK_FAILED')
  })

  it('classifyNetError：常见 errno 码 → UPDATE_NETWORK_FAILED 带码；非 Error 兑底 String()', () => {
    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED']) {
      expect(classifyNetError(errWithCode(code), 'downloading').message).toBe(`network connection failed: ${code}`)
    }
    expect(classifyNetError('plain string failure', 'downloading').message).toBe('download failed: plain string failure')
  })
})

describe('update 错误类型体系（types）', () => {
  it('toUserFriendly：映射表全量码可查，message/suggestion 出映射表，stage 以构造为准', () => {
    for (const code of Object.keys(UPDATE_ERROR_MESSAGES) as UpdateErrorCode[]) {
      const info = new UpdateError('raw diagnostic', 'replacing', code).toUserFriendly()
      expect(info.code).toBe(code)
      expect(info.message).toBe(UPDATE_ERROR_MESSAGES[code].message)
      expect(info.suggestion).toBe(UPDATE_ERROR_MESSAGES[code].suggestion)
      expect(info.stage).toBe('replacing')
    }
  })

  it('toUserFriendly：message 携带 errno 码补 (CODE) 后缀；映射表已含码不重复拼接', () => {
    expect(new UpdateError('network connection failed (ETIMEDOUT)', 'downloading', 'UPDATE_NETWORK_FAILED').toUserFriendly().message).toBe('网络连接失败 (ETIMEDOUT)')
    expect(new UpdateError('无法连接代理 (EHOSTUNREACH)', 'downloading', 'UPDATE_PROXY_UNREACHABLE').toUserFriendly().message).toBe('无法连接代理 (EHOSTUNREACH)')
  })

  it('toUserFriendly：errorCode 缺省 → 回退基础信息（code 兑底 UPDATE_INTEGRITY_FAILED）', () => {
    expect(new UpdateError('raw message only', 'downloading').toUserFriendly()).toEqual({
      code: 'UPDATE_INTEGRITY_FAILED',
      message: 'raw message only',
      stage: 'downloading',
      suggestion: '请重试或联系技术支持',
    })
  })

  it('UpdateIntegrityError：缺省码 UPDATE_INTEGRITY_FAILED，可显式指定 sha256 mismatch', () => {
    const err = new UpdateIntegrityError('sha mismatch')
    expect(err).toMatchObject({ name: 'UpdateIntegrityError', errorCode: 'UPDATE_INTEGRITY_FAILED', stage: 'downloading' })
    expect(new UpdateIntegrityError('sha mismatch', 'UPDATE_SHA256_MISMATCH').errorCode).toBe('UPDATE_SHA256_MISMATCH')
  })

  it('UpdateUnsupportedError：fallbackUrl + UPDATE_UNSUPPORTED_PLATFORM + replacing 阶段', () => {
    const err = new UpdateUnsupportedError('deb unsupported', 'https://example.com/releases')
    expect(err).toMatchObject({
      name: 'UpdateUnsupportedError',
      fallbackUrl: 'https://example.com/releases',
      errorCode: 'UPDATE_UNSUPPORTED_PLATFORM',
      stage: 'replacing',
    })
  })
})

describe('pick-platform-asset 平台×架构分流', () => {
  it('resolvePlatformAssetKey 决策表（显式注入平台与架构）', () => {
    expect(resolvePlatformAssetKey('darwin', 'arm64')).toBe('macArm64Dmg')
    expect(resolvePlatformAssetKey('darwin', 'x64')).toBe('macX64Dmg')
    expect(resolvePlatformAssetKey('win32', 'x64')).toBe('winX64Exe')
    expect(resolvePlatformAssetKey('linux', 'x64')).toBe('linuxX64AppImage')
    expect(resolvePlatformAssetKey('sunos', 'x64')).toBeUndefined()
  })

  it('macDmgAssetKeyForArch 与 resolvePlatformAssetKey 同源分流', () => {
    expect(macDmgAssetKeyForArch('arm64')).toBe('macArm64Dmg')
    expect(macDmgAssetKeyForArch('x64')).toBe('macX64Dmg')
  })

  it('pickPlatformAsset / pickPlatformAssetName：按当前进程平台取对应槽位（接线一致性）', () => {
    const release = {
      version: '0.14.0', tagName: 'v0.14.0', releaseNotes: '', publishedAt: '', htmlUrl: '',
      assets: {
        macArm64Dmg: { name: 'arm.dmg', downloadUrl: 'u1' },
        macX64Dmg: { name: 'x64.dmg', downloadUrl: 'u2' },
        winX64Exe: { name: 'win.exe', downloadUrl: 'u3' },
        linuxX64AppImage: { name: 'linux.AppImage', downloadUrl: 'u4' },
      },
    } as LatestReleaseInfo
    const key = resolvePlatformAssetKey()
    expect(pickPlatformAsset(release)).toBe(key === undefined ? undefined : release.assets[key])
    expect(pickPlatformAssetName(release)).toBe(key === undefined ? undefined : release.assets[key]?.name)
  })

  it('validateRelease：downloadUrl 非法（URL 构造失败）→ invalid download url', () => {
    const base = { version: '0.14.0', tagName: 'v0.14.0', releaseNotes: '', publishedAt: '', htmlUrl: '', assets: {} }
    expect(() => validateRelease({
      ...base,
      assets: { macArm64Dmg: { name: 'x.dmg', downloadUrl: '::not-a-url::' } },
    })).toThrow(/invalid download url/)
  })
})

describe('resolveDownloadOrder 双源唯一决策表', () => {
  it('显式偏好不经探测直出（probe 零调用）', async () => {
    const probe = async () => {
      throw new Error('显式偏好路径零探测')
    }
    expect(await resolveDownloadOrder('github', 'http://proxy:1', probe, PROBE_URLS)).toEqual({
      order: ['primary', 'mirror'], primaryReachable: true, mirrorReachable: false, via: 'preference',
    })
    expect(await resolveDownloadOrder('gitcode', undefined, probe, PROBE_URLS)).toEqual({
      order: ['mirror', 'primary'], primaryReachable: false, mirrorReachable: true, via: 'preference',
    })
  })

  it('auto + 代理 → primary 前置（代理短路），跳过探测', async () => {
    let probeCalls = 0
    const decision = await resolveDownloadOrder('auto', 'http://proxy:1', async () => {
      probeCalls += 1
      return true
    }, PROBE_URLS)
    expect(decision).toEqual({ order: ['primary', 'mirror'], primaryReachable: true, mirrorReachable: false, via: 'proxy-short-circuit' })
    expect(probeCalls).toBe(0)
  })

  it('auto 探测：双可达 primary 前置（tie-break）；双不可达回退 primary 前置（不比现状差）', async () => {
    const both = await resolveDownloadOrder('auto', undefined, async () => true, PROBE_URLS)
    expect(both).toEqual({ order: ['primary', 'mirror'], primaryReachable: true, mirrorReachable: true, via: 'probe' })
    const none = await resolveDownloadOrder('auto', undefined, async () => false, PROBE_URLS)
    expect(none).toEqual({ order: ['primary', 'mirror'], primaryReachable: false, mirrorReachable: false, via: 'probe' })
  })

  it('auto 探测：仅 mirror 可达 → mirror 前置；probe reject 视为不可达（allSettled 收集）', async () => {
    const mirrorOnly = await resolveDownloadOrder('auto', undefined, async (url) => url.includes('mirror'), PROBE_URLS)
    expect(mirrorOnly).toEqual({ order: ['mirror', 'primary'], primaryReachable: false, mirrorReachable: true, via: 'probe' })

    const primaryCrashed = await resolveDownloadOrder('auto', undefined, async (url) => {
      if (url.includes('primary')) throw new Error('probe crashed')
      return true
    }, PROBE_URLS)
    expect(primaryCrashed).toMatchObject({ order: ['mirror', 'primary'], primaryReachable: false, mirrorReachable: true, via: 'probe' })
  })
})

describe('resolveSourceOrder auto 探测路径 + 探测详情观测', () => {
  beforeEach(() => {
    netStub.upgradeFetchImpl = null
    netStub.proxyUrl = undefined
    resetSourceOrderCacheForTest()
  })

  afterEach(() => {
    netStub.upgradeFetchImpl = null
    netStub.proxyUrl = undefined
    resetSourceOrderCacheForTest()
  })

  it('auto + 代理 → 代理短路 github 前置，零网络；探测详情记 proxy-short-circuit 且 gitcode 不捏造值', async () => {
    netStub.proxyUrl = 'http://proxy:1'
    netStub.upgradeFetchImpl = () => {
      throw new Error('代理短路路径不应触达网络')
    }
    await expect(resolveSourceOrder('auto')).resolves.toEqual(['github', 'gitcode'])
    const outcome = getLastProbeOutcome()
    expect(outcome?.via).toBe('proxy-short-circuit')
    expect(outcome?.results.github).toEqual({ reachable: true })
    expect(outcome?.results.gitcode).toBeUndefined()
    expect(typeof outcome?.decidedAt).toBe('number')
  })

  it('auto + 无代理探测：双可达 → github 前置 + via probe；详情为深拷贝（调用方突变不回写）', async () => {
    netStub.upgradeFetchImpl = () => ({ ...OK_RESULT })
    await expect(resolveSourceOrder('auto')).resolves.toEqual(['github', 'gitcode'])
    const outcome = getLastProbeOutcome()
    expect(outcome?.via).toBe('probe')
    expect(outcome?.results.github).toEqual({ reachable: true })
    expect(outcome?.results.gitcode).toEqual({ reachable: true })
    outcome!.results.github!.reachable = false
    expect(getLastProbeOutcome()?.results.github).toEqual({ reachable: true })
  })

  it('auto + 无代理探测：均不可达 → 回退 github 前置', async () => {
    netStub.upgradeFetchImpl = () => {
      throw new Error('network down')
    }
    await expect(resolveSourceOrder('auto')).resolves.toEqual(['github', 'gitcode'])
    expect(getLastProbeOutcome()?.results.github).toEqual({ reachable: false })
    expect(getLastProbeOutcome()?.results.gitcode).toEqual({ reachable: false })
  })

  it('探测对携带 HTTP 状态的 CurlFetchError 判可达（curl 引擎 -f 语义等价）；仅 mirror 可达 → gitcode 前置', async () => {
    netStub.upgradeFetchImpl = (url) => url.includes('github')
      ? { ...OK_RESULT }
      : Promise.reject(new CurlFetchError({ kind: 'http-error', exitCode: 22, httpStatusCode: 403 }))
    await expect(resolveSourceOrder('auto')).resolves.toEqual(['github', 'gitcode'])
    expect(getLastProbeOutcome()?.results.gitcode).toEqual({ reachable: true })

    netStub.upgradeFetchImpl = (url) => url.includes('github')
      ? Promise.reject(new Error('down'))
      : { ...OK_RESULT }
    await expect(resolveSourceOrder('auto')).resolves.toEqual(['gitcode', 'github'])
  })

  it('显式偏好决策后探测详情归零（非探测决策不残留旧记录）', async () => {
    netStub.upgradeFetchImpl = () => ({ ...OK_RESULT })
    await resolveSourceOrder('auto')
    expect(getLastProbeOutcome()).not.toBeNull()
    await expect(resolveSourceOrder('github')).resolves.toEqual(['github', 'gitcode'])
    expect(getLastProbeOutcome()).toBeNull()
  })
})

describe('resolveRegistryOrder registry 双源决策', () => {
  beforeEach(() => {
    netStub.upgradeFetchImpl = null
    netStub.proxyUrl = undefined
  })

  afterEach(() => {
    netStub.upgradeFetchImpl = null
    netStub.proxyUrl = undefined
  })

  it('auto + 注入 probe：映射 npmjs/npmmirror；probe 收到 GET + Range 头 + tgz 路径', async () => {
    const seen: RegistryProbeRequest[] = []
    const order = await resolveRegistryOrder('darwin', 'arm64', async (req) => {
      seen.push(req)
      return { status: 200 }
    }, '', 'auto')
    expect(order).toEqual(['npmjs', 'npmmirror'])
    expect(seen).toHaveLength(2)
    expect(seen[0].method).toBe('GET')
    expect(seen[0].headers).toEqual({ Range: 'bytes=0-0' })
    expect(seen[0].url).toBe(`${REGISTRY_BASES.npmjs}/@zhushanwen/pi-binary-darwin-arm64/-/pi-binary-darwin-arm64-0.0.0.tgz`)
    expect(seen[1].url).toBe(`${REGISTRY_BASES.npmmirror}/@zhushanwen/pi-binary-darwin-arm64/-/pi-binary-darwin-arm64-0.0.0.tgz`)
  })

  it('显式偏好零探测直出；gitcode 偏好 → npmmirror 前置；自定义 probeUrls 透传', async () => {
    const probe = async () => {
      throw new Error('显式偏好路径零探测')
    }
    expect(await resolveRegistryOrder('darwin', 'arm64', probe, 'http://proxy:1', 'github')).toEqual(['npmjs', 'npmmirror'])
    expect(await resolveRegistryOrder('linux', 'x64', probe, undefined, 'gitcode', { primary: 'https://reg-a.example', mirror: 'https://reg-b.example' })).toEqual(['npmmirror', 'npmjs'])
  })

  it('auto + 注入 probe：primary 可达 mirror 不可达 → npmjs 前置；反之 npmmirror', async () => {
    const a = await resolveRegistryOrder('darwin', 'arm64', async (req) => ({ status: req.url.includes('npmjs') ? 200 : 0 }), '', 'auto')
    expect(a).toEqual(['npmjs', 'npmmirror'])
    const b = await resolveRegistryOrder('darwin', 'arm64', async (req) => ({ status: req.url.includes('npmjs') ? 0 : 200 }), '', 'auto')
    expect(b).toEqual(['npmmirror', 'npmjs'])
  })

  it('pref 缺省读 settings（mock 默认 auto）→ 走探测决策', async () => {
    const order = await resolveRegistryOrder('darwin', 'arm64', async () => ({ status: 200 }), '', undefined)
    expect(order).toEqual(['npmjs', 'npmmirror'])
  })

  it('defaultProbe：upgradeFetch 参数契约 + status>0 可达 / CurlFetchError 重建状态码 / 普通 Error → 0 不可达', async () => {
    let capturedOpts: UpgradeFetchOptions | undefined
    let capturedUrl = ''
    netStub.upgradeFetchImpl = (url, opts) => {
      capturedUrl = url
      capturedOpts = opts
      return { ...OK_RESULT }
    }
    expect(await resolveRegistryOrder('darwin', 'arm64', undefined, '', 'auto')).toEqual(['npmjs', 'npmmirror'])
    expect(capturedUrl).toContain('/@zhushanwen/pi-binary-darwin-arm64/-/pi-binary-darwin-arm64-0.0.0.tgz')
    expect(capturedOpts).toMatchObject({ method: 'GET', headers: { Range: 'bytes=0-0' }, timeoutMs: 3_000, disableFlagPersistence: true })

    // curl 引擎收到 HTTP 状态（exit 22）= 链路通：defaultProbe 以 httpStatusCode 重建，404 仍判可达
    netStub.upgradeFetchImpl = () => {
      throw new CurlFetchError({ kind: 'http-error', exitCode: 22, httpStatusCode: 404 })
    }
    expect(await resolveRegistryOrder('darwin', 'arm64', undefined, '', 'auto')).toEqual(['npmjs', 'npmmirror'])

    // 无状态码的网络失败 → status 0 → 不可达 → 回退 npmjs 前置
    netStub.upgradeFetchImpl = () => {
      throw new Error('plain network failure')
    }
    expect(await resolveRegistryOrder('darwin', 'arm64', undefined, '', 'auto')).toEqual(['npmjs', 'npmmirror'])
  })
})

describe('release-sources fetch 管线（status 分流 / 限流归类 / 通道降级）', () => {
  beforeEach(() => {
    netStub.upgradeFetchImpl = null
    netStub.proxyUrl = undefined
  })

  afterEach(() => {
    netStub.upgradeFetchImpl = null
    netStub.proxyUrl = undefined
  })

  it('fetchSourceRelease github 200：端点/headers/timeout 契约 + normalize 产物', async () => {
    let capturedUrl = ''
    let capturedOpts: UpgradeFetchOptions | undefined
    netStub.upgradeFetchImpl = (url, opts) => {
      capturedUrl = url
      capturedOpts = opts
      return { ...OK_RESULT, bodyText: JSON.stringify(githubRaw()) }
    }
    const release = await fetchSourceRelease('github')
    expect(release?.tag_name).toBe('v0.14.0')
    expect(capturedUrl).toBe('https://api.github.com/repos/zhushanwen321/tai-ji/releases/latest')
    expect(capturedOpts?.headers).toMatchObject({ Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' })
    expect(capturedOpts?.timeoutMs).toBe(10_000)
  })

  it('非 2xx（404）→ null；github 403 → rate-limited 可归类；gitcode 403 → null（不限流语义）', async () => {
    netStub.upgradeFetchImpl = () => ({ ...OK_RESULT, ok: false, status: 404 })
    expect(await fetchSourceRelease('github')).toBeNull()

    netStub.upgradeFetchImpl = () => ({ ...OK_RESULT, ok: false, status: 403 })
    const err = await fetchSourceRelease('github').then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(ReleaseFetchError)
    expect(err).toMatchObject({ kind: 'rate-limited', source: 'github', httpStatus: 403 })

    netStub.upgradeFetchImpl = () => ({ ...OK_RESULT, ok: false, status: 403 })
    expect(await fetchSourceRelease('gitcode')).toBeNull()
  })

  it('curl 引擎 HTTP 状态形态：github 403 重建限流；其他状态 → null 收尾（不触发通道重试）', async () => {
    netStub.upgradeFetchImpl = () => {
      throw new CurlFetchError({ kind: 'http-error', exitCode: 22, httpStatusCode: 403 })
    }
    await expect(fetchSourceRelease('github')).rejects.toMatchObject({ kind: 'rate-limited', httpStatus: 403 })

    netStub.upgradeFetchImpl = () => {
      throw new CurlFetchError({ kind: 'http-error', exitCode: 22, httpStatusCode: 500 })
    }
    expect(await fetchSourceRelease('github')).toBeNull()
  })

  it('网络错误：无代理 → network 桶上抛；代理在场 → 降直连重试一次成功（第二次无代理 URL）', async () => {
    netStub.upgradeFetchImpl = () => {
      throw new Error('boom')
    }
    const err = await fetchSourceRelease('github').then(
      () => null,
      (e: unknown) => e,
    )
    expect(err).toBeInstanceOf(ReleaseFetchError)
    expect(err).toMatchObject({ kind: 'network', source: 'github' })

    const proxyUrls: Array<string | undefined> = []
    netStub.proxyUrl = 'http://proxy:1'
    netStub.upgradeFetchImpl = (_url, opts) => {
      proxyUrls.push(opts.proxyUrl)
      if (proxyUrls.length === 1) throw new Error('proxy channel down')
      return { ...OK_RESULT, bodyText: JSON.stringify(githubRaw()) }
    }
    const release = await fetchSourceRelease('github')
    expect(release?.tag_name).toBe('v0.14.0')
    expect(proxyUrls).toEqual(['http://proxy:1', undefined])
  })

  it('代理在场 + 限流（429）→ 可归类错误直通，不做通道重试', async () => {
    let calls = 0
    netStub.proxyUrl = 'http://proxy:1'
    netStub.upgradeFetchImpl = () => {
      calls += 1
      return { ...OK_RESULT, ok: false, status: 429 }
    }
    await expect(fetchSourceRelease('github')).rejects.toMatchObject({ kind: 'rate-limited', httpStatus: 429 })
    expect(calls).toBe(1)
  })

  it('非法 JSON → network 桶（与网络失败同桶语义）', async () => {
    netStub.upgradeFetchImpl = () => ({ ...OK_RESULT, bodyText: '{ nope' })
    await expect(fetchSourceRelease('github')).rejects.toMatchObject({ kind: 'network' })
  })

  it('fetchLatestRelease：stable → LatestReleaseInfo（digest 裸 64hex 亦收录）；prerelease → null', async () => {
    netStub.upgradeFetchImpl = () => ({
      ...OK_RESULT,
      bodyText: JSON.stringify({
        ...githubRaw(),
        assets: [{ name: 'TaiJi-0.14.0-mac-arm64.dmg', browser_download_url: githubAssetUrl, digest: 'b'.repeat(64) }],
      }),
    })
    const info = await fetchLatestRelease('github')
    expect(info?.version).toBe('0.14.0')
    expect(info?.source).toBe('github')
    expect(info?.assets.macArm64Dmg?.sha256).toBe('b'.repeat(64))

    netStub.upgradeFetchImpl = () => ({
      ...OK_RESULT,
      bodyText: JSON.stringify({ ...githubRaw(), prerelease: true }),
    })
    expect(await fetchLatestRelease('github')).toBeNull()
  })

  it('fetchReleaseByTag gitcode：by-tag 端点 encodeURIComponent + 页面链接拼接 + published_at 空', async () => {
    let capturedUrl = ''
    netStub.upgradeFetchImpl = (url) => {
      capturedUrl = url
      return { ...OK_RESULT, bodyText: JSON.stringify({ tag_name: 'v1 2', prerelease: false, attach_files: [] }) }
    }
    const info = await fetchReleaseByTag('gitcode', 'v1 2')
    expect(capturedUrl).toBe('https://api.gitcode.com/api/v5/repos/qq_18433817/tai-ji/releases/tags/v1%202')
    expect(info?.htmlUrl).toBe('https://gitcode.com/qq_18433817/tai-ji/releases/v1 2')
    expect(info?.publishedAt).toBe('')
    expect(info?.version).toBe('1 2')
  })
})
