import { execFileSync } from 'node:child_process'
import { SAFE_KILL_NAMES } from './safe-kill-names.ts'
import type { ProcessTreeOps } from './process-tree-ops.js'

const WINDOWS_NO_PROCESS_EXIT_CODE = 128

function getWindowsProcessName(pid: number): string {
  try {
    const output = execFileSync(
      'tasklist.exe',
      ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'],
      { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    ).trim()
    if (!output || output.startsWith('INFO:')) return ''
    return (output.match(/^"([^"]+)"/)?.[1] ?? '').replace(/\s*\*32$/i, '')
  } catch {
    return ''
  }
}

export function terminateWindowsProcessTree(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    return true
  } catch (error) {
    const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
    if (status !== WINDOWS_NO_PROCESS_EXIT_CODE) {
      console.warn(
        `[runtime] taskkill failed for PID ${pid}:`,
        error instanceof Error ? error.message : String(error),
      )
    }
    return false
  }
}

export const windowsProcessTreeOps = {
  gracefulSignalAvailable: false,
  enumerateDescendants(): number[] { return [] },
  killTree(rootPid: number): void { terminateWindowsProcessTree(rootPid) },
  isSafeToKill(pid: number, ownPid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0 || pid === ownPid) return false
    return SAFE_KILL_NAMES.test(getWindowsProcessName(pid))
  },
} satisfies ProcessTreeOps
