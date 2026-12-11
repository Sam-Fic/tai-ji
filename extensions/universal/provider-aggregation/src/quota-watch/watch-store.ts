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
 *
 * 日志尺寸上限（dmg-r1-7）：watch.log 是追加型不解析，openWatchLog 在追加打开前超
 * WATCH_LOG_MAX_BYTES 即轮转 `.old`（单文件保留最近一份；轮转失败 warn 后照常追加）。
 */

import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from 'node:fs'
import { dirname } from 'node:path'

import { getProcessStartTimeSec, isPidAlive } from '@zhushanwen/extension-protocol/background-task'
import {
  getQuotaWatchDir,
  getQuotaWatchLogPath,
  getQuotaWatchResultPath,
  getQuotaWatchStatePath,
} from '@zhushanwen/extension-protocol/provider-store-paths'
import { getLogger } from '@zhushanwen/pi-extension-logger'

import { irregularKindDescription, probeFile } from './fs-read-guard.ts'
import { WATCH_LOG_MAX_BYTES } from './quota-watch-constants.ts'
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
/** arm 占位获取尝试次数（首建 EEXIST → 探测消失「gone」场景重试 link；陈旧接管在同
 * 一轮内完成暂扣再裁与 link，不占重试预算）。 */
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

/** 路径条目探测（lstat 语义——写侧身份判定判的是路径本身，不解析符号链接目标；
 * 实现单源 fs-read-guard.probeFile，rr-17 两套探测收敛）。 */
type FileProbe = import('./fs-read-guard.ts').FileProbe

function probeRegularFile(path: string): FileProbe {
  return probeFile(path, false)
}

/** 非常规形态短语（回执/日志分因用；词表单源 fs-read-guard.irregularKindDescription）。 */
function irregularDetail(stats: Stats): string {
  return irregularKindDescription(stats)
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
 * 带恢复动作的显式错误（rr-11）：与 errno 形态错误走不同回执组装——arm 的
 * describeArmLaunchFsFailure 优先取用本类的 recovery，非常规文件占路径的恢复动作
 * 与 arm.lock 那一例一致（移走该路径后重试），不再被通用句覆盖。
 */
export class RecoveryActionError extends Error {
  readonly recovery: string
  constructor(message: string, recovery: string) {
    super(message)
    this.name = 'RecoveryActionError'
    this.recovery = recovery
  }
}

/** 轮转目标后缀（单文件保留最近一份超限前的历史；每次轮转覆盖上一份）。 */
const WATCH_LOG_ROTATED_SUFFIX = '.old'

/**
 * 超限轮转（branch-review dmg-r1-7）：watch.log 追加打开零上限时跨多次 arm 持续增长
 * 无界（until 最长 366 天、轮询地板 1s）。rename 换名 `.old` 覆盖上一份（POSIX 原子；
 * 上限 = quota-watch-constants WATCH_LOG_MAX_BYTES，登记值见 extension-conventions.md
 * 守望 CLI spawn 条目）。轮转失败不阻断 arm——尺寸上限是磁盘纪律不是正确性前提，
 * 与 chmod 失败同径 warn 后按超限日志继续追加。
 */
function rotateOversizedWatchLog(path: string, size: number): void {
  try {
    renameSync(path, `${path}${WATCH_LOG_ROTATED_SUFFIX}`)
    logger.warn(`quota-watch log rotated (size ${size} > cap ${WATCH_LOG_MAX_BYTES}): ${path}`)
  } catch (err) {
    logger.warn(`quota-watch log rotate failed — appending oversized log (${errText(err)}): ${path}`)
  }
}

/**
 * 打开 watch.log 追加句柄；路径存在且不是常规文件（FIFO 等）时抛错，绝不阻塞在 open。
 * 抛错带路径专属恢复动作（rr-11）。打开成功后补 chmod 0600（已存在旧文件也收口到
 * 文件权限位）。追加打开前超 WATCH_LOG_MAX_BYTES 先轮转 `.old`（单文件上限口径：
 * watch.log + watch.log.old ≤ 2×上限 + 当前一次守望的追加量）。
 */
export function openWatchLog(dataDir: string, sessionId: string): number {
  const path = getQuotaWatchLogPath(dataDir, sessionId)
  const probe = probeRegularFile(path)
  if (probe.kind === 'irregular') {
    throw new RecoveryActionError(`watch.log 不是常规文件：${path}`, '恢复动作：移走该路径后重试')
  }
  if (probe.kind === 'failed') throw probe.error
  if (probe.kind === 'regular' && probe.stats.size > WATCH_LOG_MAX_BYTES) rotateOversizedWatchLog(path, probe.stats.size)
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
 * 目录占位等无法 unlink 的形态抛出带恢复动作的分因错误（rr-11；调用方回执 error，
 * 零进程启动）。
 */
export function clearWatchResult(dataDir: string, sessionId: string): void {
  const path = getQuotaWatchResultPath(dataDir, sessionId)
  const probe = probeRegularFile(path)
  if (probe.kind === 'absent') return
  if (probe.kind === 'failed') throw probe.error
  if (probe.kind === 'irregular') {
    // card-05-7：目录占位的 unlink 在 macOS 上报 EPERM，会被 errno 表误读成「权限不足」
    // ——非常规形态在抛错前显式分因（挡路的是该路径本身，不是目录权限）。
    throw new RecoveryActionError(
      `旧守望结果文件路径被非常规文件（${irregularDetail(probe.stats)}）占用，无法清理：${path}`,
      '恢复动作：移走该路径后重试',
    )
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

/** 占位探测结论（acquire 与 stop 共用同一判定单源——rr-6）：free = 无占位；held =
 * 占位在且持有者进程活；stale = 占位在但持有者已死 / 0 字节 / 不可解析（接管判定）；
 * blocked = 路径被非常规文件占用。 */
type ArmSlotProbe =
  | { kind: 'free' }
  | { kind: 'held' }
  | { kind: 'stale' }
  | { kind: 'blocked'; reason: string }

/** 暂扣身份复核尝试次数（rr2-2：判定与改名之间被换过就重探；仍不稳保守按 busy）。 */
const WITHHOLD_IDENTITY_ATTEMPTS = 3
/** 占位负载字段数（pid + pidStartTimeSec）。 */
const SLOT_PAYLOAD_FIELD_COUNT = 2

/** 占位持有者内容解析（rr-1 判定矩阵的解析半边）：`<pid> <pidStartTimeSec>` 空白分隔
 * 负载，可解析返回 { pid, startSec? }；0 字节 / 不可解析 / pid 形态不合法返回 null
 * （调用方按 stale 接管）。旧版 JSON 负载（{pid, startedAtMs}）兼容读取为 pid 单判
 * ——升级窗口内的旧占位不误判接管。 */
function parseArmSlotHolder(raw: string): { pid: number; startSec?: number } | null {
  const fields = raw.trim().split(/\s+/)
  const pid = Number(fields[0])
  if (!Number.isInteger(pid) || pid <= 0) return legacyJsonSlotHolder(raw)
  if (fields.length === 1) return { pid }
  if (fields.length === SLOT_PAYLOAD_FIELD_COUNT && /^\d+$/.test(fields[1])) return { pid, startSec: Number(fields[1]) }
  return legacyJsonSlotHolder(raw)
}

/** 旧版 JSON 负载兼容读取；不可解析 → null（调用方按残留占位接管并 warn 留痕）。 */
function legacyJsonSlotHolder(raw: string): { pid: number } | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    const pid = (parsed as { pid?: unknown } | null)?.pid
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) return { pid }
  } catch (err) {
    logger.debug(`quota-watch arm slot holder content unparseable: ${err instanceof Error ? err.message : String(err)}`)
  }
  return null
}

/**
 * 占位持有者内容判定（rr-1 保守接管矩阵；rr2-2 暂扣再裁共用同一判定）：内容可解析且
 * 持有者活（pid 判活 + 启动时刻一致双判，启动时刻复用 watch.json 身份核验现成的
 * getProcessStartTimeSec）= live；pid 已死 / 启动时刻不符（pid 已被复用）/ 0 字节 /
 * 不可解析 = stale。探测半边（probeArmSlotState）与暂扣再裁半边（withholdStaleSlot）
 * 判的是同一套矩阵。
 */
function judgeSlotHolderContent(raw: string): 'live' | 'stale' {
  const holder = parseArmSlotHolder(raw)
  if (holder === null) return 'stale'
  if (!isPidAlive(holder.pid)) return 'stale'
  if (holder.startSec !== undefined) {
    const actual = getProcessStartTimeSec(holder.pid)
    if (actual !== undefined && actual !== holder.startSec) return 'stale'
  }
  return 'live'
}

/** 占位持有者判定（rr-1）：探测结论以「此刻盘上那个文件」为准；读失败（非 ENOENT）
 * 保守按 held——不再视同 null 触发接管。 */
function probeArmSlotState(lockPath: string): ArmSlotProbe {
  const probe = probeRegularFile(lockPath)
  if (probe.kind === 'absent') return { kind: 'free' }
  if (probe.kind === 'irregular') {
    return { kind: 'blocked', reason: `占位路径被非常规文件（${irregularDetail(probe.stats)}）占用：${lockPath}` }
  }
  if (probe.kind === 'failed') {
    return { kind: 'blocked', reason: `占位路径探测失败（${errText(probe.error)}）：${lockPath}` }
  }
  let raw: string
  try {
    raw = readFileSync(lockPath, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { kind: 'free' }
    logger.warn(`quota-watch arm slot read failed — treated as held (${errText(err)}): ${lockPath}`)
    return { kind: 'held' }
  }
  return { kind: judgeSlotHolderContent(raw) === 'live' ? 'held' : 'stale' }
}

/** 占位持有者负载（rr-1）：`<pid> <pidStartTimeSec>`——登记值与判定值同源
 * getProcessStartTimeSec；ps 不可用平台缺该字段（判定退化为 pid 判活单判，保守不变）。 */
function armSlotPayload(): string {
  const startSec = getProcessStartTimeSec(process.pid)
  return startSec !== undefined ? `${process.pid} ${startSec}\n` : `${process.pid}\n`
}

/** 占位单步原子创建（rr-1）：持有者内容先落唯一名 tmp，再 link 换正式占位——目标在
 * 场即 EEXIST 失败，发布即内容完整，不存在「先建空文件再补写」的被读窗口；进程任何
 * 一步崩溃只会留下唯一名 tmp（acquire 入口按文件名 pid 判活清扫），不再产生空占位。
 * 返回 false = EEXIST；其余错误向上抛。 */
function linkSlotFromTmp(lockPath: string, payload: string): boolean {
  const tmp = `${lockPath}.${process.pid}.${randomBytes(TMP_RANDOM_BYTES).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: WATCH_FILE_MODE })
    try {
      linkSync(tmp, lockPath)
      return true
    } finally {
      // link 成功后 tmp 与正式占位同一 inode，删 tmp 只留正式占位；link 失败删 tmp 清
      // 自己的残留。删除失败留给 cleanupDeadSlotTmp 按 pid 判活兜底
      try {
        unlinkSync(tmp)
      } catch (err) {
        // ENOENT = 常态，静默；其余清理失败 debug 留痕
        if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
          logger.debug(`quota-watch arm slot tmp cleanup skipped: ${errText(err)}`)
        }
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'EEXIST') throw err
    return false
  }
}

/** 唯一名 tmp 残留清扫（rr-1 确定性通道）：文件名里编码的持有者 pid 已死才删（判活，
 * 不用时间阈值——活进程的 tmp / 暂扣文件属于正在进行的另一次 acquire 或接管）。 */
function cleanupDeadSlotTmp(dir: string): void {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const name of names) {
    // 两类写者唯一化残留：rr-1 的 tmp（`arm.lock.<pid>.<rand>.tmp`）与 rr2-2 的暂扣
    // 文件（`arm.lock.withhold.<pid>.<rand>`）——同按文件名 pid 判活清扫
    const match = /^arm\.lock\.(?:(withhold)\.)?(\d+)\.[0-9a-f]+(\.tmp)?$/.exec(name)
    if (match === null) continue
    const pid = Number(match[2])
    if (pid === process.pid || isPidAlive(pid)) continue
    try {
      unlinkSync(`${dir}/${name}`)
    } catch (err) {
      // best-effort：清不掉（权限/竞态）留待下次 acquire 再扫，debug 留痕
      logger.debug(`quota-watch arm slot tmp sweep skipped (${name}): ${errText(err)}`)
    }
  }
}

/** 暂扣文件名（rr2-2）：接管方唯一的 rename 目标；带写者 pid 供死进程清扫。 */
function withholdSlotPath(lockPath: string): string {
  return `${lockPath}.withhold.${process.pid}.${randomBytes(TMP_RANDOM_BYTES).toString('hex')}`
}

/** 删除本方暂扣文件（best-effort；失败留给 cleanupDeadSlotTmp 按文件名 pid 判活兜底）。 */
function discardWithheldSlot(path: string): void {
  try {
    unlinkSync(path)
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'ENOENT') {
      logger.debug(`quota-watch arm slot withhold discard skipped: ${errText(err)}`)
    }
  }
}

/**
 * 陈旧占位暂扣结果（rr2-2 改名暂扣再裁）：stale = rename 赢得独占裁决权且再裁确认
 * 陈旧（暂扣文件在场，调用方 link 后删除）；held = 暂扣的是活持有者（已 link 回原位
 * 恢复，或他方已重建正式占位——两种情形调用方都按 busy 收口）；gone = rename 前
 * 占位已消失（调用方重试 link）；unavailable = rename 失败非 ENOENT（权限等——
 * 调用方保守按 busy / held 收口，不抛）。
 */
type StaleSlotWithhold =
  | { kind: 'stale'; withheldPath: string }
  | { kind: 'held' }
  | { kind: 'gone' }
  | { kind: 'unavailable' }

/** 陈旧判定读：内容已取得 / 占位已消失（ENOENT）/ 读失败不可裁决。 */
type SlotJudgeRead = { kind: 'read'; raw: string } | { kind: 'gone' } | { kind: 'unavailable' }

/** 陈旧判定读（慢调用，此刻我方未动盘）：读失败非 ENOENT 保守按 busy（unavailable）。 */
function readSlotForJudge(lockPath: string): SlotJudgeRead {
  try {
    return { kind: 'read', raw: readFileSync(lockPath, 'utf8') }
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { kind: 'gone' }
    logger.warn(`quota-watch arm slot withhold read failed — treated as busy (${errText(err)}): ${lockPath}`)
    return { kind: 'unavailable' }
  }
}

/** rename 前身份复核：判定期间文件被换过（写入方互斥的合法换名）= 不稳定（(ino,size)
 * 任一漂移即否决），调用方重探；有限次仍不稳 = unavailable（调用方保守按 busy）。 */
function slotIdentityStable(recheck: FileProbe, probe: FileProbe): boolean {
  return recheck.kind === 'regular'
    && probe.kind === 'regular'
    && recheck.stats.ino === probe.stats.ino
    && recheck.stats.size === probe.stats.size
}

/** rename 暂扣（原子摘走正式占位，同刻只有一方成功 = 线性化点）：返回 null = 摘下
 * 成功；非 null = 已收口（ENOENT = 占位恰好消失 / 其余失败保守按 busy）。 */
function renameWithhold(lockPath: string, withheldPath: string): StaleSlotWithhold | null {
  try {
    renameSync(lockPath, withheldPath)
    return null
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return { kind: 'gone' }
    logger.warn(`quota-watch arm slot withhold failed — treated as busy (${errText(err)}): ${lockPath}`)
    return { kind: 'unavailable' }
  }
}

/**
 * 暂扣后再裁（摘下即复读，零慢调用——恢复路径上活锁离位窗口只有读 + link 两个快系统
 * 调用）：与判定内容不符 = 判定到改名之间的纳秒窗内被第三方偷换（rename 按路径，搬走
 * 的可能已是别人的活锁）——立即 link 回原位恢复（link 的「目标在场即失败」语义，绝不
 * 顶掉他方新建的占位；EEXIST = 他方已重建 = 让位丢弃，warn 留痕），丢弃暂扣文件并返回
 * held 让调用方按 busy 收口；内容一致 = 拿到的正是判陈旧的那个文件 → 返回 null，
 * 接管成立（暂扣文件保留到调用方 link 落定后删除，EEXIST = 别人赢 = busy）。
 */
function reverifyWithheldOrRestore(withheldPath: string, lockPath: string, judgedRaw: string): StaleSlotWithhold | null {
  let stolen = false
  try {
    stolen = readFileSync(withheldPath, 'utf8') !== judgedRaw
  } catch {
    stolen = false // 我方独占保管（无第三方路径），读失败按判定内容收口
  }
  if (!stolen) return null
  logger.warn(`quota-watch arm slot withhold caught a live swap — restoring: ${lockPath}`)
  try {
    linkSync(withheldPath, lockPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException | null)?.code !== 'EEXIST') {
      logger.warn(`quota-watch arm slot withhold restore failed (${errText(err)}): ${lockPath}`)
    }
  }
  discardWithheldSlot(withheldPath)
  return { kind: 'held' }
}

/**
 * 陈旧占位的原子暂扣与再裁（rr2-2 改名暂扣再裁）：unlink 接管存在双持窗口——B 的
 * 陈旧判定先于 A 的新建时，B 的 unlink 会删掉 A 刚 link 成的正式占位，双方同认持有。
 * 改为 rename 暂扣：renameSync(lockPath, 暂扣名) 原子摘走正式占位（同刻只有一方成功
 * = 线性化点），确认拿到的正是判陈旧的那个文件后才接管。
 *
 * 时序收口（慢调用一律不进临界区——ps 判活是毫秒级，放错位置会把偷换窗拉宽到可撞）：
 * 1. lstat 取 (ino,size) → 读内容 → 判定（慢，安全：此刻我方未动任何东西）；判活 =
 *    直接 held，不 rename（不碰活锁）；
 * 2. 判陈旧后 rename 前再 lstat 核对 (ino,size)——期间被换过（可能换成了活锁）就重探
 *    （有限次，仍不稳 = unavailable，调用方保守按 busy）；
 * 3. rename（与上一步 lstat 之间只隔一个系统调用的纳秒窗）后立刻复读暂扣内容：与判定
 *    内容不符 = 纳秒窗内被第三方偷换——立即 link 回原位恢复，调用方按 busy 收口；
 * 4. 内容一致 = 拿到的正是判陈旧的那个文件 → 接管成立，暂扣文件保留到调用方 link
 *    落定后删除（EEXIST = 别人赢 = busy）。
 * 任何两方时序下正式占位不会双主：活锁在盘上的时段要么原位不动（判活短路 / 恢复成功）
 * 要么被他方占位顶替（恢复让位）；陈旧文件离位后 lockPath 的短暂缺席与既有「占位在
 * link 与探测之间消失」同口径，接手的必是新建占位。已知残余（登记）：rename 按路径
 * 语义没有「路径仍持该 inode 才摘」的原语，三个进程在两个纳秒窗各撞一次（判陈旧到
 * rename 之间活锁新建 + 暂扣到恢复之间第三方 link）时活锁恢复让位会丢——12 进程饱和
 * 争用同一陈旧占位的实测 3/100 轮；arm 全流程（真实 arm 链，150 轮 × 8 宿主）实测 0。
 */
function withholdStaleSlot(lockPath: string): StaleSlotWithhold {
  const withheldPath = withholdSlotPath(lockPath)
  for (let attempt = 0; attempt < WITHHOLD_IDENTITY_ATTEMPTS; attempt += 1) {
    const probe = probeRegularFile(lockPath)
    if (probe.kind === 'absent') return { kind: 'gone' }
    if (probe.kind !== 'regular') {
      logger.warn(`quota-watch arm slot withhold skipped — path not a regular file: ${lockPath}`)
      return { kind: 'unavailable' }
    }
    const judged = readSlotForJudge(lockPath)
    if (judged.kind !== 'read') return { kind: judged.kind }
    // 慢判定在动手前（ps 判活毫秒级，此刻我方未动盘）
    if (judgeSlotHolderContent(judged.raw) === 'live') return { kind: 'held' }
    // rename 前身份复核：判定期间文件被换过（写入方互斥的合法换名）就重探
    const recheck = probeRegularFile(lockPath)
    if (!slotIdentityStable(recheck, probe)) continue
    const renameFailure = renameWithhold(lockPath, withheldPath)
    if (renameFailure !== null) return renameFailure
    const stolenRestore = reverifyWithheldOrRestore(withheldPath, lockPath, judged.raw)
    if (stolenRestore !== null) return stolenRestore
    return { kind: 'stale', withheldPath }
  }
  logger.warn(`quota-watch arm slot withhold could not stabilize identity — treated as busy: ${lockPath}`)
  return { kind: 'unavailable' }
}

/**
 * 原子占位（rr-1 单步创建 + rr2-2 改名暂扣再裁）：持有者内容先写唯一名 tmp 再 link 换
 * `<quota-watch>/arm.lock`，目标在场即 EEXIST。既有占位判定与 stop 入口共用同一探测
 * （probeArmSlotState——rr-6）：持有者活（pid 判活 + 启动时刻一致双判）= busy；pid
 * 已死 / 启动时刻不符 / 0 字节 / 不可解析 = 陈旧接管（warn 留痕后 rename 暂扣再裁，
 * 确认陈旧才 link，仍 EEXIST = busy）；占位读失败（非 ENOENT）保守按 busy；路径被
 * 非常规文件占用 = blocked（card-05-7：无守望在跑，busy 文案误导）。陈旧接管不再是
 * 「探测 → unlink → 重 link」三步——unlink 会删掉他人此刻刚 link 的正式占位（rr2-2
 * 双持窗口），rename 暂扣 + 内容再裁把它收口；陈旧接管保留是为清掉旧版两步写入与
 * 强杀留下的遗留占位（card-02-1：不清会把该会话的 arm/stop 永久卡死）。
 */
export function acquireArmSlot(dataDir: string, sessionId: string): ArmSlotAcquireResult {
  const dir = getQuotaWatchDir(dataDir, sessionId)
  ensureWatchDir(dir)
  const lockPath = `${dir}/arm.lock`
  cleanupDeadSlotTmp(dir)
  const payload = armSlotPayload()
  for (let attempt = 0; attempt < ARM_SLOT_ACQUIRE_ATTEMPTS; attempt += 1) {
    if (linkSlotFromTmp(lockPath, payload)) return { kind: 'acquired', slot: { lockPath } }
    const probe = probeArmSlotState(lockPath)
    if (probe.kind === 'blocked') return { kind: 'blocked', reason: probe.reason }
    if (probe.kind === 'held') return { kind: 'busy' }
    if (probe.kind === 'free') continue // 占位在 link 与探测之间消失：重试 link
    logger.warn(`quota-watch arm slot holder is stale (dead pid or unparseable content) — taking over stale slot: ${lockPath}`)
    const withheld = withholdStaleSlot(lockPath)
    if (withheld.kind === 'held') return { kind: 'busy' } // 活持有者恢复或他方已重建
    if (withheld.kind === 'gone') continue // 占位已被他方摘走：重试 link
    if (withheld.kind === 'unavailable') return { kind: 'busy' }
    try {
      if (linkSlotFromTmp(lockPath, payload)) return { kind: 'acquired', slot: { lockPath } }
      return { kind: 'busy' } // EEXIST = 他方接管方已赢
    } finally {
      discardWithheldSlot(withheld.withheldPath)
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

/** stop 入口的占位判定结论（rr-6）：held = arm 在「检查 → spawn → 写 running」窗口内；
 * blocked = 占位路径被非常规文件占用（没有守望在启动，「正在启动」文案会误导重试，
 * 回执带与 arm 同一句恢复动作）；free = 无在途 arm。 */
export type ArmSlotHoldProbe =
  | { kind: 'free' }
  | { kind: 'held' }
  | { kind: 'blocked'; reason: string }

/**
 * stop 的占位探测（与 acquireArmSlot 共用 probeArmSlotState 同一结论——rr-6）：stale
 * 残留占位（card-02-1 同判 acquire 侧）warn 留痕后走同一改名暂扣再裁（rr2-2——stop
 * 侧 unlink 同样会删掉他人刚 link 的占位），确认陈旧才清掉按 free；清理失败保守按
 * held。
 */
export function probeArmSlotHold(dataDir: string, sessionId: string): ArmSlotHoldProbe {
  const lockPath = `${getQuotaWatchDir(dataDir, sessionId)}/arm.lock`
  const probe = probeArmSlotState(lockPath)
  if (probe.kind === 'stale') {
    logger.warn(`quota-watch arm slot holder is stale (dead pid or unparseable content) — clearing stale slot: ${lockPath}`)
    const withheld = withholdStaleSlot(lockPath)
    if (withheld.kind === 'gone') return { kind: 'free' }
    if (withheld.kind === 'stale') {
      discardWithheldSlot(withheld.withheldPath)
      return { kind: 'free' }
    }
    return { kind: 'held' } // 活持有者恢复 / 他方已重建 / 摘除失败：保守按 held
  }
  if (probe.kind === 'blocked') return { kind: 'blocked', reason: probe.reason }
  return probe.kind === 'held' ? { kind: 'held' } : { kind: 'free' }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
