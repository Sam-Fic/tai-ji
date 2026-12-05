/** pi 独立升级分流；执行层由 holder 枝注入，本模块不伪装已保活。 */
import type { CompatManifest } from '@taiji/shared'
import { resolveCompatDisposition, type CompatibleRestartHandler } from './compat-restart.js'

export type PiUpgradeDeps = {
  manifest: CompatManifest | undefined
  currentAppVersion: string
  installedPiVersion: string
  downloadPi: (version: string) => Promise<void>
  restartPi: () => Promise<void>
  restartApp: (handler?: CompatibleRestartHandler) => Promise<void>
}
/**
 * 分流只负责「这次升级能不能只换 pi」；app 升级支的退出调度必须由调用方
 * （install handler）统一编排——否则 handler 在 installUpdate 之后还会再走一次
 * `executeCompatRestartDisposition`，同一退出链被调度两遍（2026-12-03 回归）。
 */
export async function executePiUpgradeDisposition(deps: PiUpgradeDeps): Promise<'pi-only' | 'app-upgrade'> {
  const resolved = resolveCompatDisposition(deps.manifest, deps.currentAppVersion)
  const targetPiVersion = deps.manifest?.piVersion
  if (resolved.disposition === 'compatible' && targetPiVersion !== undefined && targetPiVersion !== deps.installedPiVersion) {
    await deps.downloadPi(targetPiVersion)
    await deps.restartPi()
    return 'pi-only'
  }
  return 'app-upgrade'
}
