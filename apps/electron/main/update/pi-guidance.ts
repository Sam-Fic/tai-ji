/** 首启 pi 引导标记与主进程编排；失败只记原因，等待用户动作。 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PI_VERSION } from '@taiji/shared'
import type { PiGuidance } from '@taiji/shared'
import { ensurePiRuntime, hasInstalledPi } from './pi-runtime-cache.js'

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
  if (dataDir && hasInstalledPi(dataDir, process.env.PI_VERSION ?? PI_VERSION)) return null
  const path = markerPath(dataDir)
  if (!path || !existsSync(path)) return null
  try {
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (value === null || typeof value !== 'object') return null
    const guidance = value as PiGuidance
    return typeof guidance.reason === 'string' ? guidance : null
  } catch { return null }
}
export function markPiSetupPending(reason: string, dataDir?: string): void {
  if (!dataDir) throw new Error('pi-setup-data-dir-required')
  const path = markerPath(dataDir)
  mkdirSync(dirname(path), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify({ state: 'pending', reason, version: process.env.PI_VERSION ?? 'unknown' }), { mode: 0o600 })
  renameSync(tmp, path)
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
