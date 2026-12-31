/** 首启 pi 引导标记与主进程编排；失败只记原因，等待用户动作。
 *  版本锚点只认 @taiji/shared 的 PI_VERSION 常量：宿主 shell 的同名 ambient env 一律不读——
 *  env 劈叉会让引导按 env 版本查 runtime-cache 而 runtime 按常量版本找 pi，装机缺失被引导条隐藏。 */
import { accessSync, constants, cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PI_VERSION, piBinaryName } from '@taiji/shared'
import { getPiRuntimeCacheDir } from '@taiji/shared/paths'
import type { PiGuidance } from '@taiji/shared'
import { ensurePiRuntime, hasInstalledPi, resolvePiHostTarget, verifyPiCacheContent, type InstalledPi, type PiProgress } from './pi-runtime-cache.js'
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

/** @data-owner #102（④ 伴生进程内瞬态，登记见 data-source-registry.md #102）：进行中的下载，
 *  同一时刻至多一个（见 ensurePiInstalled 的单飞）；下载态只在进程内，不落盘。 */
let downloading: { dataDir: string; version: string; guidance: PiGuidance } | null = null
let inFlight: { key: string; promise: Promise<InstalledPi> } | null = null

/**
 * 幂等安装 + 进程内单飞：首启自动下载、用户重试、升级前预取共用同一次下载。
 * 不单飞时提示条的重试按钮会在自动下载进行中再起一个下载（v0.13.10 实测：两个下载并行，
 * 应用退出时在途的那个留下半截暂存目录）。进度回调只挂在首个调用上。
 */
export function ensurePiInstalled(
  dataDir: string | undefined,
  version = PI_VERSION,
  onProgress?: PiProgress,
  packageVersion?: string,
): Promise<InstalledPi> {
  // version = 上游 pi 版本（引导文案/兼容语义）；packageVersion = 当前平台包版本（= Taiji app 版本，
  // 每次 app release 重新构建 bundled 二进制）。未传 packageVersion 时保持旧口径（version 同值）。
  const targetVersion = packageVersion ?? version
  const key = `${dataDir ?? ''}|${version}|${targetVersion}`
  if (inFlight?.key === key) return inFlight.promise
  const promise: Promise<InstalledPi> = ensurePiRuntime({ dataDir, version: targetVersion, onProgress }).finally(() => {
    if (inFlight?.promise === promise) inFlight = null
  })
  inFlight = { key, promise }
  return promise
}

export function readPiGuidance(dataDir?: string, packageVersion?: string): PiGuidance | null {
  if (dataDir && hasInstalledPi(dataDir, packageVersion ?? PI_VERSION)) return null
  if (downloading !== null && downloading.dataDir === dataDir) return { ...downloading.guidance }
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
/**
 * 首启 / 重试 / 升级前预取的统一入口：下载期间对外呈现 downloading 引导态（含已下载字节数），
 * 成功清标记，失败落 pending 标记等待用户动作（不自动重试）。
 */
export async function predownloadPi(
  dataDir: string,
  version?: string,
  install?: (onProgress?: PiProgress) => Promise<unknown>,
  packageVersion?: string,
): Promise<{ ready: boolean; reason?: string }> {
  const target = version ?? PI_VERSION
  const installFn = install ?? ((onProgress?: PiProgress) => ensurePiInstalled(dataDir, target, onProgress, packageVersion))
  downloading = { dataDir, version: target, guidance: { state: 'downloading', version: target } }
  emitPiGuidance(downloading.guidance)
  try {
    try {
      await installFn((downloadedBytes) => {
        const guidance: PiGuidance = { state: 'downloading', version: target, downloadedBytes }
        if (downloading?.dataDir === dataDir) downloading.guidance = guidance
        emitPiGuidance(guidance)
      })
    } finally {
      // 先于 markPiSetupPending 清：readPiGuidance 以进行中的下载态优先，残留会把失败态盖成下载中
      downloading = null
    }
    clearPiSetupPending(dataDir)
    return { ready: true }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    markPiSetupPending(reason, dataDir)
    return { ready: false, reason }
  }
}

/**
 * 进程内只做一次的 pi 就绪等待，在首启拉起 runtime 之前调用：应用锚定的 pi 未装时先等
 * 下载完成。不等的话 runtime 会在 pi 到位前启动——有全局 pi 的机器会拉起 PATH 上的旧 pi
 * 并记住路径，要重启整个应用才换得回来（v0.13.10 实测）；普通机器直接进启动失败态，下载
 * 完成后还得手动重试。
 * 下载进行中的后续调用等同一个 promise（窗口重建不会提前放行）；下载失败也照样放行，
 * runtime 回落到 PATH 上的 pi 或显式报错，失败原因由引导条呈现，再次下载只来自用户点击
 * 重试（ADR-0190 不自动重试）。
 */
export function createPiStartupGate(deps: { isReady: () => boolean; download: () => Promise<unknown> }): () => Promise<void> {
  let settled: Promise<void> | null = null
  return () => {
    if (settled === null) {
      settled = (async () => {
        if (deps.isReady()) return
        // 下载函数负责登记失败并呈现原因；这里只保证放行，runtime 的回落路径照常可走
        await deps.download().catch(() => undefined)
      })()
    }
    return settled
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
export function hydratePiFromInstaller(dataDir: string, resourcesPath: string, packageVersion?: string): PiInstallerHydrationResult {
  // 平台包版本 = Taiji app 版本（每次 release 重建 bundled）；未传 packageVersion 的
  // 旧调用/probe 保持 PI_VERSION 旧口径。
  const targetVersion = packageVersion ?? PI_VERSION
  try {
    const target = getPiRuntimeCacheDir(dataDir, targetVersion)
    if (hasInstalledPi(dataDir, targetVersion)) {
      clearPiSetupPending(dataDir)
      return { ready: true, version: targetVersion, copied: false }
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
    if (status.version !== targetVersion) {
      const reason = 'pi-installer-version-mismatch'
      markPiSetupPending(reason, dataDir)
      return { ready: false, reason }
    }
    const source = join(resourcesPath, 'pi-installer', `pi-${targetVersion}`)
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
    return { ready: true, version: targetVersion, copied: true }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    markPiSetupPending(reason, dataDir)
    return { ready: false, reason }
  }
}
