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
import { type LatestReleaseInfo } from '@taiji/shared'
import { getDataDir } from '@taiji/shared/paths'
import { toErrorMessage } from '../../../utils/errors.js'
import { ensurePiRuntime, hasInstalledPi, type InstalledPi, type PiProgress } from './pi-runtime-cache.js'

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

let inFlight: { key: string; promise: Promise<InstalledPi> } | null = null

function ensurePiInstalled(dataDir: string, version: string, onProgress?: PiProgress): Promise<InstalledPi> {
  const key = `${dataDir}|${version}`
  if (inFlight?.key === key) return inFlight.promise
  const promise = ensurePiRuntime({ dataDir, version, onProgress }).finally(() => {
    if (inFlight?.promise === promise) inFlight = null
  })
  inFlight = { key, promise }
  return promise
}

/** 让目标 release 声明的 pi 就绪：清单未声明或已装则零网络返回，否则下载到 runtime-cache（版本目录并存，不碰运行中的 pi）。 */
export async function ensureReleasePi(release: LatestReleaseInfo, onProgress?: PiProgress, dataDir?: string): Promise<void> {
  const version = release.compat?.piVersion
  if (version === undefined) return
  await ensurePiVersion(version, onProgress, dataDir)
}

/** 指定版本未装则下载；失败包成 PiPrefetchError，调用方据此区分「应用包有效、只差 pi」。 */
export async function ensurePiVersion(version: string, onProgress?: PiProgress, dataDir?: string): Promise<void> {
  const resolvedDataDir = dataDir ?? getDataDir()
  if (hasInstalledPi(resolvedDataDir, version)) return
  try {
    await ensurePiInstalled(resolvedDataDir, version, onProgress)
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
