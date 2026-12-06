/** pi 独立升级分流；执行层由 holder 枝注入，本模块不伪装已保活。 */
import type { CompatManifest } from '@taiji/shared'
import { resolveCompatDisposition, type CompatibleRestartHandler } from './compat-restart.js'
import { toErrorMessage } from '../utils/error-message'

/**
 * pi-only 支 restartPi 失败的专用错误形态：此刻 pi 已装进 runtime-cache、应用包产物完全
 * 有效——install catch 据此保留 preloaded（PiPrefetchError「产物仍有效」同款语义），不落
 * 入「清 preloaded → 重试报 No preloaded update available → 同版本应用全量重下」的劣化。
 */
export class PiRestartError extends Error {
  constructor(readonly piVersion: string, reason: string) {
    super(reason)
    this.name = 'PiRestartError'
  }
}

export type PiUpgradeDeps = {
  manifest: CompatManifest | undefined
  currentAppVersion: string
  /** 目标 release 的应用版本 */
  releaseVersion: string
  installedPiVersion: string
  downloadPi: (version: string) => Promise<void>
  restartPi: () => Promise<void>
  restartApp: (handler?: CompatibleRestartHandler) => Promise<void>
}
/**
 * 分流只负责「这次升级能不能只换 pi」；app 升级支的退出调度必须由调用方
 * （install handler）统一编排——否则 handler 在 installUpdate 之后还会再走一次
 * `executeCompatRestartDisposition`，同一退出链被调度两遍（2026-12-03 回归）。
 *
 * 只换 pi 的前提是应用版本不变。应用版本有变化时一律走应用升级支，目标 pi 由调用方在
 * 切换前预取：按「pi 版本不同即只换 pi」分流，会让同时改了应用和 pi 的 release 第一次点击
 * 只换到 pi，应用部分要等第二次点击才装上。
 */
export async function executePiUpgradeDisposition(deps: PiUpgradeDeps): Promise<'pi-only' | 'app-upgrade'> {
  if (deps.releaseVersion !== deps.currentAppVersion) return 'app-upgrade'
  const resolved = resolveCompatDisposition(deps.manifest, deps.currentAppVersion)
  const targetPiVersion = deps.manifest?.piVersion
  if (resolved.disposition === 'compatible' && targetPiVersion !== undefined && targetPiVersion !== deps.installedPiVersion) {
    await deps.downloadPi(targetPiVersion)
    try {
      await deps.restartPi()
    } catch (err) {
      // restartPi 失败 ≠ 下载失败：pi 已就位，包成专用形态让调用方保留 preloaded
      throw new PiRestartError(targetPiVersion, toErrorMessage(err))
    }
    return 'pi-only'
  }
  return 'app-upgrade'
}
