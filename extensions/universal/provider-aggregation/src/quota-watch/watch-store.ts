/**
 * 守望状态/结果文件读写（扩展侧；路径公式单源 = extension-protocol provider-store-paths）。
 *
 * 一个文件只有一个写方（api.md「存储」节）：watch.json 写方 = 本模块（扩展），tmp+rename
 * 原子写；result.json 写方 = CLI 子进程，本模块只读。损坏处置（api.md）：watch.json
 * 解析失败或版本号不是 1 → 改名留证并按「无守望」处理；result.json 解析失败 → 按
 * 「无结果文件」处理（状态机 failed 分支）。读失败（存在但 EACCES 等）按「无守望 /
 * 无结果」同径处理并 warn——磁盘异常不阻断命令入口与投递边沿（api.md 挂点表降级行为）。
 *
 * 特殊文件防线（card-05-1）：读 watch.json / result.json 与打开 watch.log 前先 lstat，
 * 非常规文件（FIFO / socket / 目录）按「损坏 / 无守望 / 启动失败」拒绝，绝不进入可能
 * 永久阻塞的 open/read。损坏的 watch.json 在 arm 入口按 fail-closed 处理（card-05-7）：
 * 读侧详情接口把「解析/版本/形态不符」与「文件不存在」分开，命令入口据此拒绝新守望。
 *
 * 写侧防线（card-03-2 / card-05-2）：临时文件按写者唯一化（pid + 随机后缀），并发写者
 * 不共享 rename 目标；写失败清理自己的临时文件，并顺带清理旧版本固定名残留
 * `watch.json.tmp`（常规文件才删，目录占位留给 fail-closed 判定）。
 *
 * 权限位（card-09-1）：守望目录 0700、三文件 0600；目录随首写建立时设 mode，已存在
 * 目录补 chmod（best-effort，失败只 warn——权限错误由后续写入口按 errno 回执）。
 */

import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { dirname } from 'node:path'

import { isPidAlive } from '@zhushanwen/extension-protocol/background-task'
import {
  getQuotaWatchDir,
  getQuotaWatchLogPath,
  getQuotaWatchResultPath,
  getQuotaWatchStatePath,
} from '@zhushanwen/extension-protocol/provider-store-paths'
import { getLogger } from '@zhushanwen/pi-extension-logger'

import { isWatchResultFile, isWatchStateFile, type WatchResultFile, type WatchStateFile } from './protocol.ts'

const logger = getLogger('provider-aggregation')

/** 守望目录权限位（会话衍生数据：同用户可读，其他用户不可读）。 */
const WATCH_DIR_MODE = 0o700
/** 守望文件权限位（watch.json / result.json / watch.log 同权）。 */
const WATCH_FILE_MODE = 0o600
/** 权限位 owner 写位（收紧判据一：目录可写才需要收紧，只读目录不反向放宽）。 */
const MODE_OWNER_WRITE_BIT = 0o200
/** 权限位 group/other 段掩码（收紧判据二：任一非零 = 对其他用户开放）。 */
const MODE_GROUP_OTHER_MASK = 0o077
/** 临时文件随机后缀字节数（card-03-2 写者唯一化）。 */
const TMP_RANDOM_BYTES = 6
/** watch.json 落盘 JSON 缩进（人读可 diff 的产物形态）。 */
const STATE_JSON_INDENT = 2
/** arm 占位获取尝试次数（首建 EEXIST → 陈旧占位清除后重试一次）。 */
const ARM_SLOT_ACQUIRE_ATTEMPTS = 2

/** 目录不存在时创建（守望目录随首写建立；删除会话整树清理由宿主承担）。 */
function ensureWatchDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: WATCH_DIR_MODE })
  // 旧版本建立的 755 目录收紧到 0700；已是更严权限（如只读 0555）不反向放宽——
  // 磁盘只读/权限故障要让写入口按 errno 报错，而不是被 chmod 掩盖。
  try {
    const stats = lstatSync(dir)
    if (stats.isDirectory() && (stats.mode & MODE_OWNER_WRITE_BIT) !== 0 && (stats.mode & MODE_GROUP_OTHER_MASK) !== 0) {
      chmodSync(dir, WATCH_DIR_MODE)
    }
  } catch (err) {
    logger.warn(`quota-watch directory chmod failed (${dirname(dir)}): ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** 写者唯一临时文件名（同目录改名；并发写者不共享 tmp 路径——card-03-2）。 */
function uniqueTmpPath(path: string): string {
  return `${path}.${process.pid}.${randomBytes(TMP_RANDOM_BYTES).toString('hex')}.tmp`
}

/** 旧版本固定名 tmp 残留清理（只删常规文件；目录/FIFO 等交给 lstat 防线判定）。 */
function removeLegacyTmp(path: string): void {
  const legacy = `${path}.tmp`
  let stats: Stats
  try {
    stats = lstatSync(legacy)
  } catch {
    return
  }
  if (!stats.isFile()) return
  try {
    unlinkSync(legacy)
  } catch (err) {
    logger.warn(`quota-watch legacy tmp cleanup failed: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** 常规文件探测（lstat；不跟随符号链接，不打开目标）。 */
type FileProbe =
  | { kind: 'absent' }
  | { kind: 'regular'; stats: Stats }
  | { kind: 'irregular'; stats: Stats }
  | { kind: 'failed'; error: unknown }

function probeRegularFile(path: string): FileProbe {
  let stats: Stats
  try {
    stats = lstatSync(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { kind: 'absent' }
    return { kind: 'failed', error: err }
  }
  return stats.isFile() ? { kind: 'regular', stats } : { kind: 'irregular', stats }
}

/** 非常规形态短语（回执/日志分因用；与 fs-read-guard 的描述词表同族）。 */
function irregularDetail(stats: Stats): string {
  if (stats.isDirectory()) return 'directory'
  if (stats.isFIFO()) return 'FIFO'
  if (stats.isSocket()) return 'socket'
  if (stats.isCharacterDevice() || stats.isBlockDevice()) return 'device file'
  return 'non-regular file'
}

/** watch.json 原子写（tmp+rename；唯一写方入口）。 */
export function writeWatchState(dataDir: string, sessionId: string, state: WatchStateFile): void {
  const path = getQuotaWatchStatePath(dataDir, sessionId)
  ensureWatchDir(dirname(path))
  const tmp = uniqueTmpPath(path)
  try {
    writeFileSync(tmp, `${JSON.stringify(state, null, STATE_JSON_INDENT)}\n`, { encoding: 'utf8', mode: WATCH_FILE_MODE })
    renameSync(tmp, path)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch (cleanupErr) {
      // ENOENT = tmp 未创建（writeFileSync open 失败）或已随 rename 消失——清理的常态
      // 结果，静默（card-05-7：必然 ENOENT 不是新故障，落日志是噪音）；其余清理失败
      // 只落日志，不覆盖原始写失败（原始 err 向上抛）
      if ((cleanupErr as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
        logger.warn(`quota-watch state tmp cleanup skipped: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`)
      }
    }
    removeLegacyTmp(path)
    throw err
  }
  removeLegacyTmp(path)
}

/** watch.json 读取结论（arm 入口需要把「不存在」与「损坏」分开：fail-closed）。
 * quarantined = 已留证（改名备份 + 稳定标记在场）：恢复动作指向这两类文件；false =
 * 非常规文件 / 不可读两类不留证，挡路的是 watch.json 本身（回执动作据此分流，M4）。 */
export type WatchStateReadResult =
  | { kind: 'absent' }
  | { kind: 'ok'; state: WatchStateFile }
  | { kind: 'corrupt'; reason: string; quarantined: boolean }

/**
 * 读 watch.json 详情；损坏（非常规文件/读失败/非法 JSON/版本或形态不符）返回 corrupt。
 * 解析失败留证（常规文件改名 `<path>.corrupt-<updatedAtMs>` + 稳定标记）；非常规文件
 * 与读失败不留证（没有可改名的常规文件）。调用方按 fail-closed 语义处理。
 */
export function readWatchStateDetailed(dataDir: string, sessionId: string): WatchStateReadResult {
  const path = getQuotaWatchStatePath(dataDir, sessionId)
  // 损坏留证标记（card-05-7）：任何读点把损坏文件改名后留下稳定标记，arm 入口据此
  // 持续 fail-closed——否则其他读点先改名后，arm 只看到「文件不存在」而起第二个守望。
  if (hasCorruptMarker(path)) return { kind: 'corrupt', reason: 'quarantined corrupt state present', quarantined: true }
  const probe = probeRegularFile(path)
  if (probe.kind === 'absent') return { kind: 'absent' }
  if (probe.kind === 'irregular') {
    logger.warn(`quota-watch state is not a regular file — treated as corrupt: ${path}`)
    return { kind: 'corrupt', reason: 'not a regular file', quarantined: false }
  }
  if (probe.kind === 'failed') {
    logger.warn(`quota-watch state lstat failed — treated as corrupt (${errText(probe.error)})`)
    return { kind: 'corrupt', reason: 'unreadable', quarantined: false }
  }
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    logger.warn(`quota-watch state read failed — treated as corrupt (${errText(err)})`)
    return { kind: 'corrupt', reason: 'unreadable', quarantined: false }
  }
  const parsed = parseWatchStateJson(raw)
  if (!parsed.ok) {
    quarantineWatchState(path, parsed.reason)
    return corruptStateResult(parsed.reason)
  }
  return { kind: 'ok', state: parsed.state }
}

/** watch.json 内容解析（唯一损坏判定点：JSON 解析与结构 guard）。 */
function parseWatchStateJson(raw: string): { ok: true; state: WatchStateFile } | { ok: false; reason: string } {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return { ok: false, reason: 'not valid JSON' }
  }
  if (!isWatchStateFile(value)) return { ok: false, reason: 'version or shape mismatch' }
  return { ok: true, state: value }
}

/** 损坏结论构造点（解析失败 = 已留证；fail-closed 语义的单一返回形状）。 */
function corruptStateResult(reason: string): WatchStateReadResult {
  return { kind: 'corrupt', reason, quarantined: true }
}

/** 读 watch.json；任何损坏/读失败按「无守望」返回 null（非 arm 读点的既有降级语义）。 */
export function readWatchState(dataDir: string, sessionId: string): WatchStateFile | null {
  const result = readWatchStateDetailed(dataDir, sessionId)
  return result.kind === 'ok' ? result.state : null
}

/** 损坏留证：改名 `<path>.corrupt-<updatedAtMs>` + 写稳定标记（api.md「损坏时的行为」）。 */
function quarantineWatchState(path: string, reason: string): void {
  try {
    renameSync(path, `${path}.corrupt-${Date.now()}`)
    logger.warn(`quota-watch state quarantined (${reason}): ${path}`)
  } catch (err) {
    logger.warn(`quota-watch state quarantine rename failed (${reason}): ${errText(err)}`)
  }
  try {
    writeFileSync(corruptMarkerPath(path), '', { encoding: 'utf8', mode: WATCH_FILE_MODE })
  } catch (err) {
    logger.warn(`quota-watch corrupt marker write failed: ${errText(err)}`)
  }
}

/** 损坏标记路径（与带时间戳的留证备份区分：标记是 fail-closed 的唯一依据）。 */
function corruptMarkerPath(path: string): string {
  return `${path}.corrupt-marker`
}

/** 损坏标记存在 = 上一次损坏尚未人工确认（非常规文件同判 fail-closed）。 */
function hasCorruptMarker(path: string): boolean {
  return probeRegularFile(corruptMarkerPath(path)).kind !== 'absent'
}

/** 读 result.json；无文件 / 非常规文件 / 损坏 / 形态不符 → null（状态机按「无结果文件」）。 */
export function readWatchResult(dataDir: string, sessionId: string): WatchResultFile | null {
  const path = getQuotaWatchResultPath(dataDir, sessionId)
  const probe = probeRegularFile(path)
  if (probe.kind !== 'regular') {
    if (probe.kind === 'irregular') logger.warn(`quota-watch result is not a regular file — treated as no result: ${path}`)
    return null
  }
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    // probe 已确认常规文件，读失败几乎必然非 ENOENT：瞬时读失败会把可投递的
    // recovered 结果误判为无结果收尾，必须留痕（与 state 读失败 warn 同形）
    logger.warn(`quota-watch result read failed — treated as no result (${errText(err)})`)
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    return isWatchResultFile(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * 打开 watch.log 追加句柄；路径存在且不是常规文件（FIFO 等）时抛错，绝不阻塞在 open。
 * 打开成功后补 chmod 0600（已存在旧文件也收口到文件权限位）。
 */
export function openWatchLog(dataDir: string, sessionId: string): number {
  const path = getQuotaWatchLogPath(dataDir, sessionId)
  const probe = probeRegularFile(path)
  if (probe.kind === 'irregular') throw new Error(`watch.log 不是常规文件：${path}`)
  if (probe.kind === 'failed') throw probe.error
  const fd = openSync(path, 'a', WATCH_FILE_MODE)
  try {
    chmodSync(path, WATCH_FILE_MODE)
  } catch (err) {
    logger.warn(`quota-watch log chmod failed: ${errText(err)}`)
  }
  return fd
}

/**
 * 清掉上一次守望遗留的 result.json（arm 起新守望前调用：身份比对之外的第二道防线）。
 * 目录占位等无法 unlink 的形态抛出原始 errno（调用方回执 error，零进程启动）。
 */
export function clearWatchResult(dataDir: string, sessionId: string): void {
  const path = getQuotaWatchResultPath(dataDir, sessionId)
  const probe = probeRegularFile(path)
  if (probe.kind === 'absent') return
  if (probe.kind === 'failed') throw probe.error
  if (probe.kind === 'irregular') {
    // card-05-7：目录占位的 unlink 在 macOS 上报 EPERM，会被 errno 表误读成「权限不足」
    // ——非常规形态在抛错前显式分因（挡路的是该路径本身，不是目录权限）。
    throw new Error(`旧守望结果文件路径被非常规文件（${irregularDetail(probe.stats)}）占用，无法清理：${path}`)
  }
  unlinkSync(path)
}

// ── 单名额原子占位（card-03-1 / card-08-2 / card-01-2） ──────────────────

/** 占位句柄（release 只删自己创建且仍存在的锁文件）。 */
export interface ArmSlot {
  lockPath: string
}

/** 占位获取结论：acquired = 本调用赢得名额；busy = 另一 arm 在途或已持有；blocked =
 * 占位路径被非常规文件占用（无守望在跑，接管无从谈起——回执指向移走该路径）。 */
export type ArmSlotAcquireResult =
  | { kind: 'acquired'; slot: ArmSlot }
  | { kind: 'busy' }
  | { kind: 'blocked'; reason: string }

/** 占位持有者文件内容判定：pid = 合法 JSON 且 pid 是正整数时取值，否则 null
 * （0 字节 / 读失败 / 不可解析 / pid 形态不合法）。 */
function readArmSlotHolderPid(lockPath: string): number | null {
  let raw: string
  try {
    raw = readFileSync(lockPath, 'utf8')
  } catch {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    const pid = (parsed as { pid?: unknown } | null)?.pid
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) return pid
  } catch (err) {
    // 不可解析 → null（调用方按残留占位接管并 warn 留痕，此处 debug 记原文）
    logger.debug(`quota-watch arm slot holder content unparseable: ${err instanceof Error ? err.message : String(err)}`)
  }
  return null
}

/**
 * 原子占位：`<quota-watch>/arm.lock` 以 O_CREAT|O_EXCL 创建（writeFileSync flag 'wx'），
 * 内容写持有者 pid 与获取时刻。已存在时按持有者判活：同进程 / 活进程 = busy；
 * 合法 JSON 且 pid 已死 = 陈旧占位，删除后重试一次。0 字节或不可解析 = 写者第二步
 * 失败的残留（open 成功后 write 失败如 EFBIG/ENOSPC，或进程在两步间被强杀）——视同
 * 陈旧抢占，warn 留痕后接管（card-02-1：残留占位会把该会话的 arm/stop 永久卡死在
 * 「正在启动」；接管窗口 = 内核 open→write 间隙，微秒级，且有 watch.json 单名额判定
 * 兜底）。路径被非常规文件占用 = blocked（card-05-7：无守望在跑，busy 文案误导）。
 */
export function acquireArmSlot(dataDir: string, sessionId: string): ArmSlotAcquireResult {
  const dir = getQuotaWatchDir(dataDir, sessionId)
  ensureWatchDir(dir)
  const lockPath = `${dir}/arm.lock`
  const payload = `${JSON.stringify({ pid: process.pid, startedAtMs: Date.now() })}\n`
  for (let attempt = 0; attempt < ARM_SLOT_ACQUIRE_ATTEMPTS; attempt += 1) {
    try {
      writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx', mode: WATCH_FILE_MODE })
      return { kind: 'acquired', slot: { lockPath } }
    } catch (err) {
      if ((err as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw err
    }
    const probe = probeRegularFile(lockPath)
    if (probe.kind === 'irregular') {
      return { kind: 'blocked', reason: `占位路径被非常规文件（${irregularDetail(probe.stats)}）占用：${lockPath}` }
    }
    if (probe.kind === 'failed') {
      return { kind: 'blocked', reason: `占位路径探测失败（${probe.error instanceof Error ? probe.error.message : String(probe.error)}）：${lockPath}` }
    }
    if (probe.kind === 'absent') continue
    const holderPid = readArmSlotHolderPid(lockPath)
    if (holderPid === null) {
      // card-02-1：0 字节 / 不可解析 = 残留占位，warn 留痕后接管
      logger.warn(`quota-watch arm slot holder file empty or unparseable — taking over stale slot: ${lockPath}`)
      try {
        unlinkSync(lockPath)
      } catch {
        return { kind: 'busy' }
      }
      continue
    }
    if (holderPid === process.pid || isPidAlive(holderPid)) return { kind: 'busy' }
    try {
      unlinkSync(lockPath)
    } catch {
      return { kind: 'busy' }
    }
  }
  return { kind: 'busy' }
}

/** 释放占位（只删锁文件；异常吞掉——释放失败不改变 arm 结果）。 */
export function releaseArmSlot(slot: ArmSlot): void {
  try {
    unlinkSync(slot.lockPath)
  } catch (err) {
    // ENOENT（已被清理）或权限异常：占位随后续 arm 的判活/陈旧逻辑收口，落 debug 留痕
    logger.debug(`quota-watch arm slot release skipped: ${err instanceof Error ? err.message : String(err)}`)
  }
}

/** stop 的占位判定：存在且持有者仍活 → true；合法且已死 → 清掉返回 false；
 * 0 字节 / 不可解析 = 残留占位（card-02-1 同判 acquire 侧）→ warn 留痕清掉返回 false
 * ——消除「守望正在启动，稍后重试 /quota-wait stop」的永久卡死。 */
export function isArmSlotHeld(dataDir: string, sessionId: string): boolean {
  const lockPath = `${getQuotaWatchDir(dataDir, sessionId)}/arm.lock`
  const probe = probeRegularFile(lockPath)
  if (probe.kind === 'absent') return false
  if (probe.kind !== 'regular') return true
  const holderPid = readArmSlotHolderPid(lockPath)
  if (holderPid === null) {
    logger.warn(`quota-watch arm slot holder file empty or unparseable — taking over stale slot: ${lockPath}`)
    try {
      unlinkSync(lockPath)
    } catch {
      return true
    }
    return false
  }
  if (holderPid === process.pid || isPidAlive(holderPid)) return true
  try {
    unlinkSync(lockPath)
  } catch {
    return true
  }
  return false
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
