import {
  applyUpdatePhaseTransition,
  type LatestReleaseInfo,
  type UpdateErrorInfo,
  type UpdatePhase,
  type UpdateProgress,
  type UpdateStage,
  type UpdateStatusSnapshot,
  type UpdateStatusSnapshotBase,
  type UpdateTransitionEvent,
} from '@taiji/shared'
import { readPreloadedUpdateRaw } from '../preloaded/preloaded-update.js'
import { readPendingRelease, readUpdateResult } from './disk-facts.js'

export interface UpdateStateDeps { // oe-exempt:20261228:framework:注入依赖契约（dataDir 注入形态，可测性单实现常态）
  currentVersion: string
  updateDir?: string
}

export interface CheckOutcome { // oe-exempt:20261228:framework:check 域出口契约（RPC/autocheck/B1 三路复用，单实现常态）
  latestRelease: LatestReleaseInfo | null
  rateLimited: boolean
}

export type UpdateProgressListener = (frame: { phase: UpdateStage; progress: UpdateProgress }) => void

export type UpdateErrorListener = (error: UpdateErrorInfo) => void

const AUTO_CHECKABLE_PHASES: readonly UpdatePhase[] = ['idle', 'available', 'error']

const DISK_CORRUPT_ERROR_CODE = 'UPDATE_DISK_FACT_CORRUPT'
const DISK_CORRUPT_SUGGESTION = '请检查数据目录 update/ 下该文件的读取权限，删除损坏文件后重试检查更新'

// 磁盘事实 → 转移事件的合法通路表：refreshFromDisk 优先走显式转移表（表外转移 fail-fast
// 纪律），目标相位无通路事件时（磁盘恢复锚定「任意相位 → 磁盘终态」，事件词汇不覆盖）
// 落 adoptDiskPhase 的 force 通道——取舍：磁盘事实是恢复源（ADR-0122 ③），不应因事件词
// 汇缺口而丢弃磁盘终态；force 写入仅限本函数，活动保护（replacing/restarting/download
// ing/checking 在途不采磁盘）阻断它与编排链写路径的交叉。
const DISK_TARGET_EVENTS: Readonly<Record<UpdatePhase, readonly UpdateTransitionEvent[]>> = {
  idle: ['installDone', 'checkNotFound'],
  checking: [],
  available: ['checkFound'],
  downloading: [],
  downloaded: ['downloadDone'],
  replacing: ['installStart'],
  restarting: ['installReplaced'],
  error: ['installFailed', 'downloadFailed', 'checkFailed'],
}

export interface UpdateStateApi { // oe-exempt:20261228:framework:状态域出口契约（L2 门面/orchestrator/autocheck 三方消费，接口先立）
  getSnapshot(): UpdateStatusSnapshot
  refreshFromDisk(): Promise<void>
  canAutoCheck(): boolean
  transition(event: UpdateTransitionEvent): boolean
  beginCheck(): boolean
  applyCheckOutcome(outcome: CheckOutcome): void
  applyCheckFailure(errorInfo: UpdateErrorInfo): void
  beginDownload(): boolean
  reportProgress(phase: UpdateStage, progress: UpdateProgress): void
  finishDownload(ok: boolean, errorInfo?: UpdateErrorInfo): void
  setError(errorInfo: UpdateErrorInfo): void
  onProgress(listener: UpdateProgressListener): () => void
  onError(listener: UpdateErrorListener): () => void
}

export function createUpdateState(deps: UpdateStateDeps): UpdateStateApi {
  const { currentVersion, updateDir } = deps

  let phase: UpdatePhase = 'idle'
  let latestRelease: LatestReleaseInfo | null = null
  let rateLimited = false
  let preloadedVersion: string | null = null
  let error: UpdateErrorInfo | null = null
  let downloadProgress: UpdateProgress | null = null

  const progressListeners = new Set<UpdateProgressListener>()
  const errorListeners = new Set<UpdateErrorListener>()

  function emitProgress(frame: { phase: UpdateStage; progress: UpdateProgress }): void {
    for (const listener of [...progressListeners]) {
      try {
        listener(frame)
      } catch (err) {
        // 单 listener 异常不中断其余监听者与状态机主链
        console.warn('[update-state] progress listener failed:', err)
      }
    }
  }

  function emitError(errorInfo: UpdateErrorInfo): void {
    for (const listener of [...errorListeners]) {
      try {
        listener(errorInfo)
      } catch (err) {
        // 单 listener 异常不中断其余监听者与状态机主链
        console.warn('[update-state] error listener failed:', err)
      }
    }
  }

  function baseSnapshot(): UpdateStatusSnapshotBase {
    return { currentVersion, latestRelease, preloadedVersion, rateLimited }
  }

  function getSnapshot(): UpdateStatusSnapshot {
    if (phase === 'downloading') {
      return {
        ...baseSnapshot(),
        phase,
        progress: downloadProgress ?? { percent: 0, bytes: 0 },
        error: null,
      }
    }
    if (phase === 'error') {
      return { ...baseSnapshot(), phase, error: error ?? { message: 'update failed' } }
    }
    return { ...baseSnapshot(), phase, error: null }
  }

  function transition(event: UpdateTransitionEvent): boolean {
    const next = applyUpdatePhaseTransition(phase, event)
    if (next === null) return false
    phase = next
    if (event === 'downloadDone' || event === 'downloadFailed') {
      downloadProgress = null
    }
    return true
  }

  function adoptDiskPhase(target: UpdatePhase): void {
    if (target === phase) return
    for (const event of DISK_TARGET_EVENTS[target]) {
      if (transition(event)) return
    }
    phase = target
  }

  function applyDiskError(reason: string): void {
    adoptDiskPhase('error')
    const errorInfo: UpdateErrorInfo = { message: reason, errorCode: DISK_CORRUPT_ERROR_CODE, suggestion: DISK_CORRUPT_SUGGESTION }
    error = errorInfo
    emitError(errorInfo)
  }

  async function refreshFromDisk(): Promise<void> {
    const activityInProgress = phase === 'downloading' || phase === 'checking' || phase === 'replacing' || phase === 'restarting'

    const resultFact = readUpdateResult(updateDir)
    if (resultFact.kind === 'corrupt') {
      if (!activityInProgress) {
        applyDiskError(`update-result.json is unreadable (${resultFact.reason})`)
      }
      return
    }

    const pendingFact = readPendingRelease(currentVersion, updateDir)
    if (pendingFact.kind === 'corrupt') {
      if (!activityInProgress) {
        applyDiskError(`pending-update.json is unreadable (${pendingFact.reason})`)
      }
      return
    }
    const pendingRelease = pendingFact.kind === 'ok' ? pendingFact.value : null

    let diskPreloadedVersion: string | null = null
    try {
      const preloaded = await readPreloadedUpdateRaw(currentVersion, updateDir)
      diskPreloadedVersion = preloaded ? preloaded.release.version : null
    } catch (err) {
      if (!activityInProgress) {
        applyDiskError(`preloaded-update.json is unreadable (${err instanceof Error ? err.message : String(err)})`)
        return
      }
    }

    preloadedVersion = diskPreloadedVersion
    latestRelease = pendingRelease

    if (activityInProgress) return

    if (resultFact.kind === 'ok') {
      const result = resultFact.value
      if (result.status === 'replacing') {
        adoptDiskPhase('replacing')
        return
      }
      if (result.status === 'failed') {
        const rawError = typeof result.error === 'string' ? result.error : undefined
        adoptDiskPhase('error')
        error = {
          message: rawError ? `update to ${String(result.version ?? '')} failed: ${rawError}` : `update to ${String(result.version ?? '')} failed`,
          errorCode: rawError,
        }
        emitError(error)
        return
      }
      if (result.status === 'rolled-back') {
        adoptDiskPhase('error')
        error = { message: `update to ${String(result.version ?? '')} was rolled back` }
        emitError(error)
        return
      }
    }

    if (diskPreloadedVersion !== null) {
      adoptDiskPhase('downloaded')
      return
    }
    if (pendingRelease !== null) {
      adoptDiskPhase('available')
      return
    }
    adoptDiskPhase('idle')
  }

  function canAutoCheck(): boolean {
    return AUTO_CHECKABLE_PHASES.includes(phase)
  }

  function beginCheck(): boolean {
    return transition('checkStart')
  }

  function applyCheckOutcome(outcome: CheckOutcome): void {
    latestRelease = outcome.latestRelease
    rateLimited = outcome.rateLimited
    transition(outcome.latestRelease ? 'checkFound' : 'checkNotFound')
  }

  function applyCheckFailure(errorInfo: UpdateErrorInfo): void {
    if (!transition('checkFailed')) return
    error = errorInfo
    emitError(errorInfo)
  }

  function beginDownload(): boolean {
    if (!transition('downloadStart')) return false
    downloadProgress = { percent: 0, bytes: 0 }
    return true
  }

  function reportProgress(progressPhase: UpdateStage, progress: UpdateProgress): void {
    if (progressPhase === 'downloading' && phase === 'downloading') {
      downloadProgress = progress
    }
    emitProgress({ phase: progressPhase, progress })
  }

  function finishDownload(ok: boolean, errorInfo?: UpdateErrorInfo): void {
    if (ok) {
      transition('downloadDone')
      return
    }
    if (transition('downloadFailed') && errorInfo) {
      error = errorInfo
      emitError(errorInfo)
    }
  }

  function setError(errorInfo: UpdateErrorInfo): void {
    error = errorInfo
    emitError(errorInfo)
  }

  function onProgress(listener: UpdateProgressListener): () => void {
    progressListeners.add(listener)
    return () => progressListeners.delete(listener)
  }

  function onError(listener: UpdateErrorListener): () => void {
    errorListeners.add(listener)
    return () => errorListeners.delete(listener)
  }

  return {
    getSnapshot,
    refreshFromDisk,
    canAutoCheck,
    transition,
    beginCheck,
    applyCheckOutcome,
    applyCheckFailure,
    beginDownload,
    reportProgress,
    finishDownload,
    setError,
    onProgress,
    onError,
  }
}
