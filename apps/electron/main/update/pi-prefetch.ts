/**
 * 升级前备齐目标 release 声明的 pi。
 *
 * 新版首次启动按它锚定的版本号查 runtime-cache，升级前备齐就没有「应用已换、pi 还没
 * 下载」的窗口（v0.13.10 实测：升级只换应用，pi 等新版启动后才在后台下载，有全局 pi
 * 的机器会先拉起 PATH 上的旧 pi 并记住路径）。清单的 piVersion / piAssets 在顶层，
 * 由 compat-ingest 并入 compat 后到达这里。
 *
 * 依赖方向：pi-prefetch → shared + interfaces(类型) + update/{pi-guidance, pi-runtime-cache,
 * proxy-config, error-log, types}
 */
import { UPDATE_ERROR, type LatestReleaseInfo, type UpdateStage } from '@taiji/shared'
import { getDataDir } from '@taiji/shared/paths'
import type { IpcHandlerDeps } from '../interfaces.js'
import { toErrorMessage } from '../utils/error-message'
import { appendUpdateError } from './error-log.js'
import { ensurePiInstalled } from './pi-guidance.js'
import { hasInstalledPi, type PiProgress } from './pi-runtime-cache.js'
import { readProxyConfig, resolveProxyUrl, stripCredential } from './proxy-config.js'
import { UPDATE_ERROR_MESSAGES, type UpdateErrorCode } from './types.js'

// pi 下载进度回调形态单点定义在 pi-runtime-cache.ts（与 PiCacheOptions 同文件）；此处 re-export
// 保住 update-handlers 等既有 import 来源不断链，形态注释见单点定义
export type { PiProgress }

/** pi 包在合成下载进度里的权重，其余归应用包；两者并行下载，合成值单调不回退 */
export const PI_PROGRESS_WEIGHT = 0.3

const FULL_PERCENT = 100

/** 目标 release 声明的 pi 下载失败；message 是原因码原文（排障线索） */
export class PiPrefetchError extends Error {
  constructor(readonly piVersion: string, reason: string) {
    super(reason)
    this.name = 'PiPrefetchError'
  }
}

/** 让目标 release 声明的 pi 就绪：清单未声明或已装则零网络返回，否则下载到 runtime-cache（版本目录并存，不碰运行中的 pi）。 */
export async function ensureReleasePi(release: LatestReleaseInfo, onProgress?: PiProgress): Promise<void> {
  const version = release.compat?.piVersion
  if (version === undefined) return
  // 平台包版本 = release 的 Taiji app 版本（每次 release 重新发布 bundled 二进制），
  // 上游 piVersion 仍是 1.12.x 语义；旧版本按上游版本发的包在未传 packageVersion 时保持兼容。
  await ensurePiVersion(version, onProgress, release.version)
}

/** 指定 pi 版本的平台包未装（按 packageVersion 定位缓存目录）则下载；失败包成 PiPrefetchError。 */
export async function ensurePiVersion(version: string, onProgress?: PiProgress, packageVersion?: string): Promise<void> {
  const targetVersion = packageVersion ?? version
  if (hasInstalledPi(getDataDir(), targetVersion)) return
  try {
    await ensurePiInstalled(getDataDir(), version, onProgress, targetVersion)
  } catch (err) {
    throw new PiPrefetchError(version, toErrorMessage(err))
  }
}

/** pi 包已下载百分比；镜像未给 content-length 时无法计算，返回 undefined */
export function piPercent(downloaded: number, total?: number): number | undefined {
  return total !== undefined && total > 0 ? Math.min(FULL_PERCENT, (downloaded / total) * FULL_PERCENT) : undefined
}

/** 单独下载 pi 包时的进度回调：换算成百分比交给 send；镜像未给 content-length 时不回调。 */
export function reportPiPercent(send: (percent: number) => void): PiProgress {
  return (downloaded, total) => {
    const percent = piPercent(downloaded, total)
    if (percent !== undefined) send(percent)
  }
}

/**
 * 升级下载阶段的进度源：应用包与 pi 包并行下载。pi 需要下载时推两者的合成值
 * （单调不回退），否则只推应用包自己的百分比。
 */
export function createUpgradeProgress(
  send: (percent: number) => void,
  piTracking: boolean,
): { onApp: (percent: number) => void; onPi: PiProgress } {
  let appPercent = 0
  let piDone = 0
  const combined = (): number => Math.round(appPercent * (1 - PI_PROGRESS_WEIGHT) + piDone * PI_PROGRESS_WEIGHT)
  return {
    onApp: (percent) => { appPercent = percent; send(piTracking ? combined() : percent) },
    onPi: (downloaded, total) => {
      const percent = piPercent(downloaded, total)
      if (percent === undefined || !piTracking) return
      piDone = percent
      send(combined())
    },
  }
}

/**
 * 让 runtime 改用 runtime-cache 里新装好的 pi。先重开 holder 再重启 runtime：关 holder
 * （SIGTERM pi + 自退）后，新 runtime 继承的 TAIJI_PI_HOLDER_SOCKET 指向同一 socket 路径，
 * 必须已有活 holder 监听——否则新 runtime 首次接触 holder 就 holderFatal → shutdown，
 * 应用不可用直到整个 app 重启。
 */
export async function restartRuntimeOntoCachedPi(deps: IpcHandlerDeps): Promise<void> {
  await deps.holder?.restart()
  await deps.runtime.restartForConfigChange()
}

/**
 * UPDATE_ERROR 错误收尾三件套单点：落 update-error.log、推 update:error、throw 可序列化
 * 对象（恒 throw）。此前该形态在 prefetch/restart 两处 pi 失败收尾逐行手抄（payload 构造
 * 点全仓已达 4 处），扩 payload 字段漏改任意一处即静默丢字段——三件套统一从本 helper 走。
 * 既有 download/install catch 构造点（errorCode 可选、stage 随错误分类）形状不同，后续跟进。
 */
export class ReportedUpdateFailure {
  readonly stage: UpdateStage
  readonly message: string
  readonly errorCode: string | undefined
  readonly suggestion: string | undefined

  constructor(payload: { stage: UpdateStage; message: string; errorCode?: string; suggestion?: string }) {
    this.stage = payload.stage
    this.message = payload.message
    this.errorCode = payload.errorCode
    this.suggestion = payload.suggestion
  }
}

export function isReportedUpdateFailure(value: unknown): value is ReportedUpdateFailure {
  return value instanceof ReportedUpdateFailure
}

function sanitizedProxyUrlForLog(): string | undefined {
  const url = resolveProxyUrl(readProxyConfig())
  return url === undefined ? undefined : stripCredential(url).safeUrl
}

export function reportUpdateErrorAndThrow(
  deps: IpcHandlerDeps,
  params: { source: string; stage: UpdateStage; errorCode: UpdateErrorCode; message: string; suggestion: string; rawCause: string },
): never {
  const errorPayload = {
    stage: params.stage,
    message: params.message,
    errorCode: params.errorCode,
    suggestion: params.suggestion,
  }
  appendUpdateError({
    at: new Date().toISOString(),
    source: params.source,
    stage: params.stage,
    errorCode: errorPayload.errorCode,
    rawCause: params.rawCause,
    proxyUrl: sanitizedProxyUrlForLog(),
  })
  const win = deps.getMainWindow()
  if (win && !win.isDestroyed()) {
    win.webContents.send(UPDATE_ERROR, errorPayload)
  }
  throw new ReportedUpdateFailure(errorPayload)
}

/**
 * pi 失败的统一收尾（升级预取失败 UPDATE_PI_DOWNLOAD_FAILED / pi-only 支 restart 失败
 * UPDATE_PI_RESTART_FAILED 共用）：落 update-error.log、推 update:error、throw 可序列化
 * 对象（恒 throw）。应用包不重下——两种失败都不清 preloaded，应用包产物仍然有效（语义
 * 见各 catch 构造点）。原因码随文案透出：v0.13.9 的首启 404 正是靠原因码定位的。
 */
export function reportPiFailure(deps: IpcHandlerDeps, source: 'download' | 'install', errorCode: UpdateErrorCode, err: { piVersion: string; message: string }): never {
  const info = UPDATE_ERROR_MESSAGES[errorCode]
  reportUpdateErrorAndThrow(deps, {
    source,
    stage: info.stage,
    errorCode,
    message: `${info.message}（pi ${err.piVersion}）：${err.message}`,
    suggestion: info.suggestion,
    rawCause: err.message,
  })
}
