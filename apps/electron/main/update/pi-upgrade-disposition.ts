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
export async function executePiUpgradeDisposition(deps: PiUpgradeDeps): Promise<'pi-only' | 'app-upgrade'> {
  const resolved = resolveCompatDisposition(deps.manifest, deps.currentAppVersion)
  const targetPiVersion = deps.manifest?.piVersion
  if (resolved.disposition === 'compatible' && targetPiVersion !== undefined && targetPiVersion !== deps.installedPiVersion) {
    await deps.downloadPi(targetPiVersion)
    await deps.restartPi()
    return 'pi-only'
  }
  await deps.restartApp()
  return 'app-upgrade'
}
