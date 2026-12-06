/**
 * 守望状态/结果文件读写（扩展侧；路径公式单源 = extension-protocol provider-store-paths）。
 *
 * 一个文件只有一个写方（api.md「存储」节）：watch.json 写方 = 本模块（扩展），tmp+rename
 * 原子写；result.json 写方 = CLI 子进程，本模块只读。损坏处置（api.md）：watch.json
 * 解析失败或版本号不是 1 → 改名留证并按「无守望」处理；result.json 解析失败 → 按
 * 「无结果文件」处理（状态机 failed 分支）。读失败（存在但 EACCES 等）按「无守望 /
 * 无结果」同径处理并 warn——磁盘异常不阻断命令入口与投递边沿（api.md 挂点表降级行为）。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

import {
  getQuotaWatchResultPath,
  getQuotaWatchStatePath,
} from '@zhushanwen/extension-protocol/provider-store-paths'
import { getLogger } from '@zhushanwen/pi-extension-logger'

import { isWatchResultFile, isWatchStateFile, type WatchResultFile, type WatchStateFile } from './protocol.ts'

const logger = getLogger('provider-aggregation')

/** 目录不存在时创建（守望目录随首写建立；删除会话整树清理由宿主承担，无独立清理通道）。 */
function ensureWatchDir(statePath: string): void {
  const dir = dirname(statePath)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
}

/** 临时文件后缀（同目录改名，跨设备 rename 不成立的风险结构性排除）。 */
const TMP_SUFFIX = '.tmp'

/** watch.json 原子写（tmp+rename；唯一写方入口）。 */
export function writeWatchState(dataDir: string, sessionId: string, state: WatchStateFile): void {
  const path = getQuotaWatchStatePath(dataDir, sessionId)
  ensureWatchDir(path)
  const tmp = `${path}${TMP_SUFFIX}`
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  renameSync(tmp, path)
}

/** 读 watch.json；损坏（版本不符/解析失败/读失败）改名留证并按「无守望」返回 null。 */
export function readWatchState(dataDir: string, sessionId: string): WatchStateFile | null {
  const path = getQuotaWatchStatePath(dataDir, sessionId)
  if (!existsSync(path)) return null
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    logger.warn(`quota-watch state read failed — treated as no watch (${err instanceof Error ? err.message : String(err)})`)
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    quarantineWatchState(path, 'not valid JSON')
    return null
  }
  if (!isWatchStateFile(parsed)) {
    quarantineWatchState(path, 'version or shape mismatch')
    return null
  }
  return parsed
}

/** 损坏留证：改名 `<path>.corrupt-<updatedAtMs>`（api.md「损坏时的行为」）。 */
function quarantineWatchState(path: string, reason: string): void {
  try {
    renameSync(path, `${path}.corrupt-${Date.now()}`)
    logger.warn(`quota-watch state quarantined (${reason}): ${path}`)
  } catch (err) {
    logger.warn(`quota-watch state quarantine rename failed (${reason}): ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** 读 result.json；无文件 / 损坏 / 形态不符 → null（状态机按「无结果文件」走 failed）。 */
export function readWatchResult(dataDir: string, sessionId: string): WatchResultFile | null {
  const path = getQuotaWatchResultPath(dataDir, sessionId)
  if (!existsSync(path)) return null
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    return isWatchResultFile(parsed) ? parsed : null
  } catch {
    return null
  }
}
