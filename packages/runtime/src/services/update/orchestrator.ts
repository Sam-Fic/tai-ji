import type { B1UpdateResultRef, IProxyConfig, LatestReleaseInfo, ReleaseAsset, UpdateCheckResult, UpdateErrorInfo, UpdateProgress, UpdateStatusSnapshot } from '@taiji/shared'
import { getDataDir } from '@taiji/shared/paths'
import { join } from 'node:path'
import type { B1UpdateBridge } from './b1-bridge.js'
import type { CheckOutcome, UpdateStateApi } from './state/update-state.js'
import { readUpdateResult, type DiskFact, type UpdateResultFact } from './state/disk-facts.js'
import { createUpgradeProgress, ensureReleasePi } from './pi/pi-prefetch.js'
import { hasInstalledPi } from './pi/pi-runtime-cache.js'
import { downloadAsset } from './download/download-asset.js'
import { pickPlatformAsset } from './download/pick-platform-asset.js'
import { resolveUpdateDir } from './download/update-paths.js'
import { readProxyConfig } from './download/proxy-config.js'
import { readPreloadedUpdate, writePreloadedUpdate } from './preloaded/preloaded-update.js'
import { toErrorMessage } from '../../utils/errors.js'

const REQUESTED_VERSION_RE = /^\d+\.\d+\.\d+(?:\.\d+)?$/

// main 委托链注入的已解密 proxyUrl 复用 downloadAsset 既有 resolveProxyUrl 消费契约直达：
// manual 形态单字段（httpsProxy）使 resolveProxyUrl 恒返回注入值本身，不触发运行时内部代理配置读取
function injectedProxyConfig(proxyUrl: string | undefined): IProxyConfig | undefined {
  return proxyUrl === undefined ? undefined : { mode: 'manual', httpsProxy: proxyUrl }
}

// 下载互斥（同内容并发写恰好一条）：silentDownload 与显式 download/B1 委托同落
// downloadAsset，其 temp 名与 resume-state.json 是单例——同 release 的并发双流会写同一
// .downloading 互踩（rename ENOENT / 字节撕裂）。入路收敛在 downloadReleaseAsset 后按
// release.version 去重（后来者订阅在途进度并共享同一 promise）；跨版本下载经
// downloadQueueTail 串行（resume-state.json 单文件只允许单一写流）。
type InFlightDownload = { promise: Promise<void>; subscribe(cb: (progress: UpdateProgress) => void): () => void }
const inFlightDownloads = new Map<string, InFlightDownload>()
let downloadQueueTail: Promise<void> = Promise.resolve()

type OnPiDownloaded = (downloaded: number, total?: number) => void

export class UpdateActionError extends Error { // oe-exempt:20261228:framework:编排拒绝分支错误载体（errorCode 随 error frame 透出，单实现常态）
  constructor(readonly errorCode: string, message: string) {
    super(message)
    this.name = 'UpdateActionError'
  }
}

export interface UpdateCheckerPort { // oe-exempt:20261228:framework:check 域消费端口（ReleaseChecker 结构子集，测试假对象同形）
  checkForLatestRelease(currentVersion: string, opts?: { force?: boolean; proxyUrl?: string }): Promise<LatestReleaseInfo | null>
  getRateLimitedUntil(): number
}

export type InstallSettlement =
  | { kind: 'receipt'; outcome: 'success'; resultRef: B1UpdateResultRef | null; piOnly?: boolean }
  | { kind: 'receipt'; outcome: 'failure'; error: UpdateErrorInfo }
  | { kind: 'disconnected'; outcome: 'restarting'; error: null }
  | { kind: 'disconnected'; outcome: 'failed'; error: UpdateErrorInfo }
  | { kind: 'disk'; error: UpdateErrorInfo }

export interface UpdateOrchestratorDeps { // oe-exempt:20261228:framework:编排依赖注入契约（域出口缺省内置 + 测试注入假实现，单实现常态）
  currentVersion: string
  state: UpdateStateApi
  bridge: B1UpdateBridge
  checker: UpdateCheckerPort
  updateDir?: string
  downloadFile?: (release: LatestReleaseInfo, onAppPercent: (percent: number) => void, proxyUrl?: string) => Promise<string>
  readPreloadedFile?: (release: LatestReleaseInfo) => Promise<string | null>
  writePreloadedFile?: (release: LatestReleaseInfo, filePath: string) => void
  ensurePi?: (release: LatestReleaseInfo, onPiProgress?: OnPiDownloaded) => Promise<void>
  piInstalled?: (piVersion: string) => boolean
  readDiskResult?: () => DiskFact<UpdateResultFact>
}

export interface UpdateOrchestratorApi { // oe-exempt:20261228:framework:升级编排出口契约（L2 RPC 门面/B1 委托/autocheck 三方消费，接口先立）
  getSnapshot(): UpdateStatusSnapshot
  refreshFromDisk(): Promise<void>
  checkOutcome(opts?: { force?: boolean }): Promise<CheckOutcome>
  check(opts?: { force?: boolean }): Promise<CheckOutcome>
  download(opts?: { version?: string; reportToMain?: boolean }): Promise<void>
  silentDownload(release: LatestReleaseInfo): Promise<void>
  install(): Promise<InstallSettlement>
}

export function createUpdateOrchestrator(deps: UpdateOrchestratorDeps): UpdateOrchestratorApi {
  const { currentVersion, state, bridge, checker } = deps
  const updateDir = deps.updateDir

  const downloadFile = deps.downloadFile ?? defaultDownloadFile
  const readPreloadedFile = deps.readPreloadedFile ?? ((release) => readPreloadedUpdate(release, updateDir))
  const writePreloadedFile = deps.writePreloadedFile ?? ((release, filePath) => writePreloadedUpdate(release, filePath, updateDir))
  const ensurePi = deps.ensurePi ?? ((release, onPiProgress) => ensureReleasePi(release, onPiProgress))
  const piInstalled = deps.piInstalled ?? ((piVersion) => hasInstalledPi(getDataDir(), piVersion))
  const readDiskResult = deps.readDiskResult ?? (() => readUpdateResult(updateDir))

  async function runDownloadReleaseAsset(release: LatestReleaseInfo, onProgress: (progress: UpdateProgress) => void, proxyUrl?: string): Promise<void> {
    const piVersion = release.compat?.piVersion
    const piTracking = piVersion !== undefined && !piInstalled(piVersion)
    const progress = createUpgradeProgress((percent) => onProgress({ percent }), piTracking)
    const piPrefetch = ensurePi(release, progress.onPi)
    void piPrefetch.catch(() => undefined)
    const filePath = await downloadFile(release, progress.onApp, proxyUrl)
    writePreloadedFile(release, filePath)
    await piPrefetch
  }

  function toErrorInfo(err: unknown, fallbackCode: string): UpdateErrorInfo {
    const code = err instanceof UpdateActionError ? err.errorCode : fallbackCode
    return { message: toErrorMessage(err), errorCode: code }
  }

  async function checkOutcome(opts?: { force?: boolean; proxyUrl?: string }): Promise<CheckOutcome> {
    try {
      const latestRelease = await checker.checkForLatestRelease(currentVersion, { force: opts?.force, proxyUrl: opts?.proxyUrl })
      return { latestRelease, rateLimited: !latestRelease && checker.getRateLimitedUntil() > Date.now() }
    } catch (err) {
      throw new UpdateActionError('UPDATE_CHECK_FAILED', `update check failed: ${toErrorMessage(err)}`)
    }
  }

  async function check(opts?: { force?: boolean; proxyUrl?: string }): Promise<CheckOutcome> {
    if (!state.beginCheck()) {
      throw new UpdateActionError('UPDATE_CHECK_BUSY', `update check not allowed from phase ${state.getSnapshot().phase}`)
    }
    try {
      const outcome = await checkOutcome(opts)
      state.applyCheckOutcome(outcome)
      return outcome
    } catch (err) {
      state.applyCheckFailure(toErrorInfo(err, 'UPDATE_CHECK_FAILED'))
      throw err
    }
  }

  async function resolveTargetRelease(version: string | undefined, proxyUrl?: string): Promise<LatestReleaseInfo> {
    if (version === undefined) {
      const pending = state.getSnapshot().latestRelease
      if (!pending) throw new UpdateActionError('UPDATE_CHECK_REQUIRED', 'no checked release available, run update check first')
      return pending
    }
    if (!REQUESTED_VERSION_RE.test(version)) {
      throw new UpdateActionError('UPDATE_INVALID_VERSION', `invalid requested version format: ${version}`)
    }
    const cached = await checker.checkForLatestRelease(currentVersion, { proxyUrl })
    if (cached && cached.version === version) return cached
    const latest = await checker.checkForLatestRelease(currentVersion, { force: true, proxyUrl })
    if (!latest) throw new UpdateActionError('UPDATE_NETWORK_FAILED', 'latest release check failed (network)')
    if (latest.version !== version) {
      throw new UpdateActionError('UPDATE_STALE_RELEASE', `requested version ${version} is stale (latest is ${latest.version})`)
    }
    return latest
  }

  function requirePlatformAsset(release: LatestReleaseInfo): ReleaseAsset {
    const asset = pickPlatformAsset(release)
    if (!asset) {
      throw new UpdateActionError('UPDATE_UNSUPPORTED_PLATFORM', `no installable asset for this platform (release ${release.version})`)
    }
    return asset
  }

  async function defaultDownloadFile(release: LatestReleaseInfo, onAppPercent: (percent: number) => void, proxyUrl?: string): Promise<string> {
    const asset = requirePlatformAsset(release)
    const { filePath } = await downloadAsset(asset, onAppPercent, injectedProxyConfig(proxyUrl) ?? readProxyConfig(), updateDir)
    return filePath
  }

  async function downloadReleaseAsset(release: LatestReleaseInfo, onProgress: (progress: UpdateProgress) => void, proxyUrl?: string): Promise<void> {
    const inFlight = inFlightDownloads.get(release.version)
    if (inFlight) {
      const unsub = inFlight.subscribe(onProgress)
      try {
        await inFlight.promise
      } finally {
        unsub()
      }
      return
    }
    const subscribers = new Set<(progress: UpdateProgress) => void>()
    const entry: InFlightDownload = {
      promise: null as unknown as Promise<void>,
      subscribe(cb) {
        subscribers.add(cb)
        return () => subscribers.delete(cb)
      },
    }
    entry.promise = downloadQueueTail.then(() => runDownloadReleaseAsset(release, (progress) => {
      for (const cb of [...subscribers]) cb(progress)
    }, proxyUrl))
    inFlightDownloads.set(release.version, entry)
    downloadQueueTail = entry.promise.then(() => undefined, () => undefined)
    subscribers.add(onProgress)
    try {
      await entry.promise
    } finally {
      subscribers.delete(onProgress)
      if (inFlightDownloads.get(release.version) === entry) inFlightDownloads.delete(release.version)
    }
  }

  async function download(opts?: { version?: string; reportToMain?: boolean; proxyUrl?: string }): Promise<void> {
    const release = await resolveTargetRelease(opts?.version, opts?.proxyUrl)
    requirePlatformAsset(release)
    const pushProgress = (progress: UpdateProgress): void => {
      state.reportProgress('downloading', progress)
      if (opts?.reportToMain) bridge.sendProgressFrame('downloading', progress)
    }
    const preloaded = await readPreloadedFile(release)
    if (preloaded) {
      if (state.beginDownload()) state.finishDownload(true)
      return
    }
    if (!state.beginDownload()) {
      if (state.getSnapshot().phase !== 'idle' || !state.beginCheck()) {
        throw new UpdateActionError('UPDATE_DOWNLOAD_BUSY', `download not allowed from phase ${state.getSnapshot().phase}`)
      }
      state.applyCheckOutcome({ latestRelease: release, rateLimited: false })
      if (!state.beginDownload()) {
        throw new UpdateActionError('UPDATE_DOWNLOAD_BUSY', `download not allowed from phase ${state.getSnapshot().phase}`)
      }
    }
    pushProgress({ percent: 0 })
    try {
      await downloadReleaseAsset(release, pushProgress, opts?.proxyUrl)
    } catch (err) {
      const errorInfo = toErrorInfo(err, 'UPDATE_PI_DOWNLOAD_FAILED')
      state.finishDownload(false, errorInfo)
      throw err
    }
    state.finishDownload(true)
  }

  async function silentDownload(release: LatestReleaseInfo): Promise<void> {
    const preloaded = await readPreloadedFile(release)
    if (preloaded) return
    await downloadReleaseAsset(release, () => undefined)
  }

  async function handleCheckRequest(proxyUrl?: string): Promise<{ checkResult: UpdateCheckResult }> {
    const outcome = await check({ proxyUrl })
    return { checkResult: { rateLimited: outcome.rateLimited, info: outcome.latestRelease } }
  }

  async function handleDownloadRequest(version: string, proxyUrl?: string): Promise<{ resultRef: B1UpdateResultRef }> {
    await download({ version, reportToMain: true, proxyUrl })
    return { resultRef: { kind: 'preloaded-json', path: join(resolveUpdateDir(updateDir), 'preloaded-update.json') } }
  }

  function readDiskFailureAfterDisconnect(): UpdateErrorInfo | null {
    const fact = readDiskResult()
    if (fact.kind !== 'ok' || fact.value.status !== 'failed') return null
    const rawError = typeof fact.value.error === 'string' ? fact.value.error : undefined
    const target = String(fact.value.version ?? '')
    return {
      message: rawError ? `update to ${target} failed: ${rawError}` : `update to ${target} failed`,
      errorCode: rawError,
    }
  }

  async function install(): Promise<InstallSettlement> {
    if (!bridge.isConnected()) {
      throw new UpdateActionError('UPDATE_B1_CHANNEL_UNAVAILABLE', 'B1 IPC channel unavailable (runtime not spawned with ipc stdio)')
    }
    if (!state.transition('installStart')) {
      throw new UpdateActionError('UPDATE_INSTALL_BUSY', `install not allowed from phase ${state.getSnapshot().phase}`)
    }
    state.reportProgress('replacing', { percent: 0 })
    return new Promise<InstallSettlement>((resolve) => {
      let settled = false
      let installPiOnly = false
      const unsubs: Array<() => void> = []
      const settle = (settlement: InstallSettlement): void => {
        if (settled) return
        settled = true
        for (const unsub of unsubs) unsub()
        resolve(settlement)
      }
      const finishInstallPhase = (event: 'installDone' | 'installReplaced' | 'installFailed'): void => {
        if (!state.transition(event)) {
          console.warn(`[update-orchestrator] install transition ${event} rejected from phase ${state.getSnapshot().phase} — settlement already recorded`)
          return
        }
        if (event === 'installReplaced') state.reportProgress('restarting', { percent: 100 })
      }
      unsubs.push(bridge.onInstallAccepted((accepted) => {
        installPiOnly = accepted.piOnly === true
        console.log(`[update-orchestrator] install accepted by main (piOnly=${String(accepted.piOnly)}, version=${accepted.version})`)
      }))
      unsubs.push(bridge.onInstallResult((frame) => {
        if (frame.piOnly === true) installPiOnly = true
        if (frame.outcome === 'success') {
          settle({ kind: 'receipt', outcome: 'success', resultRef: frame.resultRef, ...(installPiOnly ? { piOnly: true } : {}) })
          finishInstallPhase(installPiOnly ? 'installDone' : 'installReplaced')
          return
        }
        settle({ kind: 'receipt', outcome: 'failure', error: frame.error })
        finishInstallPhase('installFailed')
        state.setError(frame.error)
      }))
      unsubs.push(bridge.onDisconnected(() => {
        const diskFailure = readDiskFailureAfterDisconnect()
        if (diskFailure) {
          settle({ kind: 'disconnected', outcome: 'failed', error: diskFailure })
          finishInstallPhase('installFailed')
          state.setError(diskFailure)
          return
        }
        settle({ kind: 'disconnected', outcome: 'restarting', error: null })
        finishInstallPhase('installReplaced')
      }))
      unsubs.push(state.onError((errorInfo) => {
        settle({ kind: 'disk', error: errorInfo })
      }))
      bridge.sendInstallRequest()
    })
  }

  bridge.registerDelegates({
    handleCheckRequest,
    handleDownloadRequest,
  })

  return {
    getSnapshot: () => state.getSnapshot(),
    refreshFromDisk: () => state.refreshFromDisk(),
    checkOutcome,
    check,
    download,
    silentDownload,
    install,
  }
}
