import type { LatestReleaseInfo, UpdateSettings } from '@taiji/shared'
import { getUpdateSettings } from '../net/update-settings.js'
import type { CheckOutcome, UpdateStateApi } from './update-state.js'

export const AUTO_CHECK_FIRST_DELAY_MS = 30_000
export const AUTO_CHECK_INTERVAL_MS = 900_000

export interface AutoCheckTimer { // oe-exempt:20261228:framework:调度注入契约（生产 setTimeout 实现 + 测试手动 tick 变体，单实现常态）
  schedule(fn: () => void, delayMs: number): () => void
}

export function createTimeoutTimer(): AutoCheckTimer {
  return {
    schedule(fn: () => void, delayMs: number) {
      const handle = setTimeout(fn, delayMs)
      return () => clearTimeout(handle)
    },
  }
}

export interface UpdateAutoCheckDeps { // oe-exempt:20261228:framework:注入依赖契约（checker/silentDownload/timer 注入形态，可测性单实现常态）
  state: UpdateStateApi
  check: () => Promise<CheckOutcome>
  silentDownload?: (release: LatestReleaseInfo) => Promise<void>
  readSettings?: () => UpdateSettings
  timer?: AutoCheckTimer
}

export interface UpdateAutoCheckScheduler { // oe-exempt:20261228:framework:调度器出口契约（orchestrator/L2 装配消费，接口先立）
  start(): void
  stop(): void
  runOnce(): Promise<void>
}

export function createUpdateAutoCheck(deps: UpdateAutoCheckDeps): UpdateAutoCheckScheduler {
  const { state, check, silentDownload, readSettings = () => getUpdateSettings(), timer = createTimeoutTimer() } = deps

  let cancelPending: (() => void) | null = null
  let stopped = false

  function clearPendingTimer(): void {
    if (cancelPending) {
      cancelPending()
      cancelPending = null
    }
  }

  function scheduleNext(): void {
    if (stopped) return
    clearPendingTimer()
    cancelPending = timer.schedule(() => {
      cancelPending = null
      void runCycle()
    }, AUTO_CHECK_INTERVAL_MS)
  }

  async function runCycle(): Promise<void> {
    await runOnce({ reschedule: true })
  }

  async function runOnce(opts?: { reschedule?: boolean }): Promise<void> {
    // 每轮复查 autoUpdate 开关（与 preDownload 同款热生效形态）：运行中经
    // update:setSettings 关闭后，已排程的周期检查不再产生可观察副作用
    if (readSettings().autoUpdate !== false && state.canAutoCheck() && state.beginCheck()) {
      try {
        const outcome = await check()
        state.applyCheckOutcome(outcome)
        await maybeSilentDownload(outcome.latestRelease)
      } catch (err) {
        state.applyCheckFailure({
          message: err instanceof Error ? err.message : String(err),
          errorCode: 'UPDATE_CHECK_FAILED',
        })
      }
    }
    if (opts?.reschedule) scheduleNext()
  }

  async function maybeSilentDownload(release: LatestReleaseInfo | null): Promise<void> {
    if (!release || !silentDownload) return
    const settings = readSettings()
    if (settings.preDownload !== true) return
    try {
      await silentDownload(release)
      await state.refreshFromDisk()
    } catch (err) {
      // 静默路径失败不置错误态不广播（不干扰用户），下次检测重试
      console.warn('[update-autocheck] silent pre-download failed:', err)
    }
  }

  function start(): void {
    clearPendingTimer()
    stopped = false
    void state.refreshFromDisk()
    const settings = readSettings()
    if (settings.autoUpdate === false) return
    cancelPending = timer.schedule(() => {
      cancelPending = null
      void runCycle()
    }, AUTO_CHECK_FIRST_DELAY_MS)
  }

  function stop(): void {
    stopped = true
    clearPendingTimer()
  }

  return { start, stop, runOnce: () => runOnce({ reschedule: false }) }
}
