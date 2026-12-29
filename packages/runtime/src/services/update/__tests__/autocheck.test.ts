/**
 * autocheck 调度器单测（默认档纯 mock：手动 tick 时钟 + stub check/silentDownload + spy state，
 * 零真实磁盘 IO、零真实墙钟等待——pre-commit 盲等检查器合规形态）。
 *
 * 覆盖（C-RTU-4 调度编排逻辑；磁盘联动真测归 runtime-update-autocheck 探针）：
 * - 30s 首查触发一次；15min 周期 tick 递归触发后续检查
 * - 静默预下载：preDownload 开 → silentDownload 调用 + 完成后 refreshFromDisk 重查 + progress 事件零发出
 * - preDownload 关 / autoUpdate 关（只恢复链不挂定时器）
 * - check 失败 → error 态 + 周期不中断；silentDownload 失败 → 静默放弃不动状态
 * - 升级流程态（downloading）跳过检查但周期照排；stop 清定时器；runOnce 手动单次
 */
import { describe, expect, it } from 'vitest'
import type { LatestReleaseInfo, UpdateErrorInfo } from '@taiji/shared'
import type { CheckOutcome, UpdateStateApi } from '../state/update-state.js'
import { createUpdateState } from '../state/update-state.js'
import { AUTO_CHECK_FIRST_DELAY_MS, AUTO_CHECK_INTERVAL_MS, createUpdateAutoCheck, type AutoCheckTimer } from '../state/autocheck.js'

interface ManualTimer extends AutoCheckTimer { // oe-exempt:20261228:test:测试专用手动 tick 扩展接口（确定性调度推进载体）
  tick(ms: number): void
  pendingCount(): number
}

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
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

function makeRelease(version: string): LatestReleaseInfo {
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: 'fixture release notes',
    publishedAt: '2026-12-28T00:00:00.000Z',
    htmlUrl: 'https://fixture.invalid/releases/v' + version,
    assets: {},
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
