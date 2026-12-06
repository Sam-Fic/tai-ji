/** 首启 pi 引导标记与主进程编排；失败只记原因，等待用户动作。
 *  版本锚点只认 @taiji/shared 的 PI_VERSION 常量：宿主 shell 的同名 ambient env 一律不读——
 *  env 劈叉会让引导按 env 版本查 runtime-cache 而 runtime 按常量版本找 pi，装机缺失被引导条隐藏。 */
import { accessSync, constants, cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PI_VERSION, piBinaryName } from '@taiji/shared'
import { getPiRuntimeCacheDir } from '@taiji/shared/paths'
import type { PiGuidance } from '@taiji/shared'
import { ensurePiRuntime, hasInstalledPi, resolvePiHostTarget, verifyPiCacheContent } from './pi-runtime-cache.js'
import { readRegularFileText } from '../utils/read-regular-file.js'

export const PI_GUIDANCE_MARKER = 'runtime-cache/pi-setup-pending.json'
export type PiGuidanceListener = (guidance: PiGuidance | null) => void
const listeners = new Set<PiGuidanceListener>()

export function onPiGuidance(listener: PiGuidanceListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
export function emitPiGuidance(guidance: PiGuidance | null): void {
  for (const listener of listeners) listener(guidance)
}
function markerPath(dataDir?: string): string { return join(dataDir ?? process.env.TAIJI_AGENT_DATA_DIR ?? '', PI_GUIDANCE_MARKER) }
export function readPiGuidance(dataDir?: string): PiGuidance | null {
  if (dataDir && hasInstalledPi(dataDir, PI_VERSION)) return null
  const path = markerPath(dataDir)
  if (!path) return null
  const text = readRegularFileText(path, { label: 'pi-setup-pending' })
  if (text === undefined) return null
  try {
    const value: unknown = JSON.parse(text)
    if (value === null || typeof value !== 'object') return null
    const guidance = value as PiGuidance
    return typeof guidance.reason === 'string' ? guidance : null
  } catch { return null }
}
export function markPiSetupPending(reason: string, dataDir?: string): void {
  if (!dataDir) throw new Error('pi-setup-data-dir-required')
  const path = markerPath(dataDir)
  mkdirSync(dirname(path), { recursive: true })
  // tmp 名带 pid：两个实例（打包首启 + 用户手动重试 / 双窗口）同时写时不能互踩同一个
  // 固定名 tmp（会读到对方半截内容）；崩溃残留由后续写在 rename 前后自行清理。
  const tmp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify({ state: 'pending', reason, version: PI_VERSION }), { mode: 0o600 })
    renameSync(tmp, path)
  } catch (error) {
    // 本次失败（含崩溃前残留的旧 tmp）不把半份内容留在目录里：清理后再上抛。
    rmSync(tmp, { force: true })
    throw error
  }
  const guidance = readPiGuidance(dataDir)
  emitPiGuidance(guidance)
}
export function clearPiSetupPending(dataDir?: string): void {
  if (!dataDir) return
  rmSync(markerPath(dataDir), { force: true })
  emitPiGuidance(null)
}
export async function predownloadPi(dataDir: string, version?: string, install = () => ensurePiRuntime({ dataDir, version })): Promise<{ ready: boolean; reason?: string }> {
  try {
    await install()
    clearPiSetupPending(dataDir)
    return { ready: true }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    markPiSetupPending(reason, dataDir)
    return { ready: false, reason }
  }
}

export type PiInstallerHydrationResult =
  | { ready: true; version: string; copied: boolean }
  | { ready: false; reason: string }

type InstallerStatus = { state?: unknown; version?: unknown; reason?: unknown }

function readInstallerStatus(resourcesPath: string): InstallerStatus | undefined {
  const text = readRegularFileText(join(resourcesPath, 'pi-installer', 'status.json'), { label: 'installer-status' })
  if (text === undefined) return undefined
  try {
    const value: unknown = JSON.parse(text)
    return value !== null && typeof value === 'object' ? value as InstallerStatus : undefined
  } catch { return undefined }
}

function validateExecutable(path: string): void {
  const { platform, arch } = resolvePiHostTarget()
  const executable = join(path, piBinaryName(platform, arch))
  if (!statSync(executable).isFile()) throw new Error('pi-installer-executable-missing')
  accessSync(executable, constants.X_OK)
}

/** 首启只消费随包 payload；不访问网络，失败由用户显式重试。 */
export function hydratePiFromInstaller(dataDir: string, resourcesPath: string): PiInstallerHydrationResult {
  const version = PI_VERSION
  try {
    const target = getPiRuntimeCacheDir(dataDir, version)
    if (hasInstalledPi(dataDir, version)) {
      clearPiSetupPending(dataDir)
      return { ready: true, version, copied: false }
    }
    const status = readInstallerStatus(resourcesPath)
    if (status?.state === 'pending') {
      const reason = typeof status.reason === 'string' && status.reason ? status.reason : 'pi-predownload-failed'
      markPiSetupPending(reason, dataDir)
      return { ready: false, reason }
    }
    if (status?.state !== 'ready') {
      markPiSetupPending('pi-not-bundled', dataDir)
      return { ready: false, reason: 'pi-not-bundled' }
    }
    if (status.version !== version) {
      const reason = 'pi-installer-version-mismatch'
      markPiSetupPending(reason, dataDir)
      return { ready: false, reason }
    }
    const source = join(resourcesPath, 'pi-installer', `pi-${version}`)
    validateExecutable(source)
    mkdirSync(dirname(target), { recursive: true })
    const staging = mkdtempSync(join(dirname(target), '.pi-installer-'))
    try {
      cpSync(source, staging, { recursive: true })
      validateExecutable(staging)
      rmSync(target, { recursive: true, force: true })
      renameSync(staging, target)
      // 内容级全量复验只保留在下载/水合完成时各一次（常态校验已降为对账回执 + size 抽查）：
      // 随包 payload 在打包/分发/落盘任一环损坏时这里显式失败落 pending 标记等待重试，
      // 不再依赖后续读取的全量重验兜底——那正是要退役的高频阻塞源（dmg-r1-15）。
      if (!verifyPiCacheContent(target)) {
        const reason = 'pi-installer-payload-integrity-mismatch'
        markPiSetupPending(reason, dataDir)
        return { ready: false, reason }
      }
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
    clearPiSetupPending(dataDir)
    return { ready: true, version, copied: true }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    markPiSetupPending(reason, dataDir)
    return { ready: false, reason }
  }
}
