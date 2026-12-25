/**
 * 探针 env 自净 + 等待原语（真机探针共享库，acceptance.md case 表「探针共享库」条款）。
 *
 * env 自净（design.md 非功能设计「探针 env 自净」）：宿主 zcode bash 环境可能泄漏
 * TAIJI_AGENT_DATA_DIR=~/.taiji 与 TAIJI_AGENT_PACKAGED——非打包进程持真实 ~/.taiji
 * 树值时 getDataDir 准入检查直接 throw（packages/shared/src/paths.ts），全部真机 case
 * 即红。探针进程起始必须先调用 selfCleanEnv()：数据目录钉到探针自建 tmp、清打包标记。
 * 探针绝不触碰真实 ~/.taiji。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** 探针进程起始调用：返回值 = 本 case 的隔离数据目录（已同步钉进 process.env）。 */
export function selfCleanEnv(prefix = 'holder-probe-') {
  const dataDir = mkdtempSync(join(tmpdir(), prefix))
  process.env.TAIJI_AGENT_DATA_DIR = dataDir
  delete process.env.TAIJI_AGENT_PACKAGED
  return dataDir
}

export function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 条件轮询（每轮重算判定，先查条件再 sleep）；到上限即失败——上限是等待上界，非判死判据。 */
export async function until(predicate, { timeoutMs = 10_000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() >= deadline) throw new Error(`probe wait exceeded ${timeoutMs}ms: ${label}`)
    await sleep(100)
  }
}

export function isAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** 等待子进程退出并返回 { code, signal, stdout, stderr }（不吞 stdout——存活标记走它）。 */
export function waitExit(child, { timeoutMs = 30_000, label = 'child exit' } = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`probe wait exceeded ${timeoutMs}ms: ${label}`)), timeoutMs)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (c) => { stdout += c })
    child.stderr?.on('data', (c) => { stderr += c })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}
