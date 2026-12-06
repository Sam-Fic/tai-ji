import { execFileSync, execSync } from 'node:child_process'
import type { ProcessTreeOps } from './process-tree-ops.js'
import { SAFE_KILL_NAMES } from './safe-kill-names.ts'

export { SAFE_KILL_NAMES } from './safe-kill-names.ts'

function queryChildPids(pid: number): number[] {
  try {
    const output = execFileSync('pgrep', ['-P', String(pid)], {
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    }).trim()
    if (!output) return []
    return output.split('\n').map(Number).filter(n => !isNaN(n) && n > 0)
  } catch (e) {
    const status = (e && typeof e === 'object' && 'status' in e) ? e.status : undefined
    const code = (e && typeof e === 'object' && 'code' in e) ? e.code : undefined
    if (status !== 1 && code !== 'ENOENT') {
      console.warn(`[runtime] getDescendantPids failed for PID ${pid}:`, e instanceof Error ? e.message : String(e))
    }
    return []
  }
}

function isValidPid(pid: number): boolean {
  return Number.isInteger(pid) && pid > 0
}

export const posixProcessTreeOps = {
  gracefulSignalAvailable: true,
  enumerateDescendants(parentPid: number): number[] {
    if (!parentPid || isNaN(parentPid)) return []
    const result: number[] = []
    const queue = [parentPid]
    while (queue.length > 0) {
      const childPids = queryChildPids(queue.shift()!)
      result.push(...childPids)
      queue.push(...childPids)
    }
    return result
  },
  killTree(rootPid: number, precomputedDescendants?: number[]): void {
    const pids = precomputedDescendants ?? posixProcessTreeOps.enumerateDescendants(rootPid)
    for (const pid of pids.reverse()) {
      // 目标可能已退出，继续终止其余后代。
      try { process.kill(pid, 'SIGKILL') } catch { continue }
    }
    try { process.kill(rootPid, 'SIGKILL') } catch { return }
  },
  isSafeToKill(pid: number, ownPid: number): boolean {
    if (!isValidPid(pid) || pid === ownPid) return false
    try {
      const name = execSync(`ps -p ${pid} -o comm= 2>/dev/null || true`, {
        encoding: 'utf-8', shell: '/bin/bash', stdio: ['pipe', 'pipe', 'pipe'],
      }).trim()
      return Boolean(name) && SAFE_KILL_NAMES.test(name)
    } catch {
      return false
    }
  },
} satisfies ProcessTreeOps
