import { closeSync, openSync, readFileSync, statSync } from 'node:fs'
import { readJsonlTailVerifiableLine } from '../infra/pi/jsonl-tail-read.js'
import type { ClaimLedger, DeathCause, RespondPayload, RespondTarget, SettleOutcome } from '../services/session/notify-claims.js'
import { toErrorMessage, isEnoent } from '../utils/errors.js'
import type { SessionManagerWatchRespondPayload } from '@zhushanwen/extension-protocol'

/**
 * settle 依据不可读的显式失败词形（fail-visible）：复用 error→failed 通知词形，不冒充 completed。
 */
const SETTLE_BASIS_UNREADABLE: SettleOutcome = 'error'
/** ② 提取抛错收口专用词形（同 'error'；保留独立常量作机器变异单点锚定）。 */
const SETTLE_EXTRACT_THREW: SettleOutcome = 'error'

/** stderr 摘要上限（诊断价值 > 完整性，防爆量撑爆文案）。 */
const STDERR_TAIL_LIMIT = 400

const OUTBOX_CUSTOM_TYPE = 'delivery-port-outbox'
const ACK_CUSTOM_TYPE = 'delivery-port-ack'
const V1_OUTBOX_CUSTOM_TYPE = 'subagent-bg-notify-ledger'
const V1_ACK_CUSTOM_TYPE = 'subagent-bg-notify-ack'
const V2_SCHEMA_VERSION = 2

/** settled outcome → 协议 reason 词形（done→completed、error→failed、stopped→stopped；null 视同 done）。 */
const SETTLED_REASON_BY_OUTCOME: Record<Exclude<SettleOutcome, null>, 'completed' | 'failed' | 'stopped'> = {
  done: 'completed',
  error: 'failed',
  stopped: 'stopped',
}

/** watch respond 写回通道（boolean 传导，D7①）：true = 已写入发起方 pi 进程 stdin。 */
export type WatchRespondFn = (
  parentSid: string,
  watchId: string,
  payload: SessionManagerWatchRespondPayload,
) => boolean

/** respond payload 的 additive 采集项（death/settle/catch-up 路径按需携带，查不到不填）。 */
export type WatchRespondExtra = {
  /** 通知正文 `Full transcript:` 指针行数据源（经 session 服务读取，缺席整行省略） */
  sessionFilePath?: string
  /** death 应答携带：exit 诊断通路复刻（forceQuit / 信号杀 → null） */
  exitCode?: number | null
  /** death 应答携带：stderr 尾部摘要（400 字截尾，见 collectStderrTail） */
  stderrTail?: string
}

/** 采集 stderr 尾部摘要（death 汇聚点用）：空串 → undefined（缺席不填），超长取末 400 字。 */
export function collectStderrTail(stderr: string): string | undefined {
  if (stderr === '') return undefined
  return stderr.length > STDERR_TAIL_LIMIT ? stderr.slice(-STDERR_TAIL_LIMIT) : stderr
}

/**
 * 主 JSONL 尾行格式校验本体（④；stat/读/解析失败都归 fail-visible 出声，不抛）。
 * 尾窗读机械下沉共享原语 readJsonlTailVerifiableLine（message-domain 改造：64KiB 起步
 * ×8 扩窗 + 行首完整性判定单实现，见 infra/pi/jsonl-tail-read.ts）；本函数只承载 settle
 * 语义——读到行即 JSON.parse 校验，解析失败 = 文件损坏/截断，notify as failed。
 */
function verifyJsonlTailFormat(sessionFile: string, fileSize: number): boolean {
  const read = readJsonlTailVerifiableLine(sessionFile, fileSize)
  if (read.status === 'unreadable') {
    console.warn(
      `[session-manager] settle outcome basis unreadable (tail ${read.stage} failed) — notify as failed, not completed: ${sessionFile} (${read.reason})`,
    )
    return false
  }
  if (read.line !== null) {
    try {
      JSON.parse(read.line)
    } catch (e) {
      console.warn(
        `[session-manager] settle outcome basis tail line is not valid JSON (truncated/corrupted) — notify as failed, not completed: ${sessionFile} (${toErrorMessage(e)})`,
      )
      return false
    }
  }
  return true
}

/** ① 常规文件前置（主 JSONL + `.meta.json` sidecar）：返回主文件大小，不合规则 warn 并返回 null。 */
function validateSettleBasisFiles(sessionFile: string): number | null {
  let stat
  try {
    stat = statSync(sessionFile)
  } catch (e) {
    console.warn(
      `[session-manager] settle outcome basis unreadable (stat failed) — notify as failed, not completed: ${sessionFile} (${toErrorMessage(e)})`,
    )
    return null
  }
  if (!stat.isFile()) {
    console.warn(
      `[session-manager] settle outcome basis is not a regular file — notify as failed, not completed: ${sessionFile}`,
    )
    return null
  }
  const sidecarPath = `${sessionFile}.meta.json`
  let sidecarStat
  try {
    sidecarStat = statSync(sidecarPath)
  } catch (e) {
    if (!isEnoent(e)) {
      console.warn(
        `[session-manager] settle outcome sidecar unreadable (stat failed) — notify as failed, not completed: ${sidecarPath} (${toErrorMessage(e)})`,
      )
      return null
    }
  }
  if (sidecarStat && !sidecarStat.isFile()) {
    console.warn(
      `[session-manager] settle outcome sidecar is not a regular file — notify as failed, not completed: ${sidecarPath}`,
    )
    return null
  }
  return stat.size
}

/**
 * settle 提取裁决（session-free-interconnect G12 + card-05-1/2/3 + DR-2/5/6 + DR2-1）：
 * 有在途债权且 sessionFile 在位时，经「①常规文件前置 → ②提取链异常收口 → ③开放探测 →
 * ④尾行格式校验」四步 fail-visible 读链返回 outcome，不冒充 completed。
 */
export function extractSettleOutcomeFor(
  claims: ClaimLedger,
  sessionId: string,
  summary: { sessionFile?: string } | undefined,
  readOutcome: (sessionFile: string) => SettleOutcome,
): SettleOutcome {
  if (!claims.hasClaimsOf(sessionId)) return null
  const sessionFile = summary?.sessionFile
  if (sessionFile === undefined) return null
  const fileSize = validateSettleBasisFiles(sessionFile)
  if (fileSize === null) return SETTLE_BASIS_UNREADABLE

  let outcome: SettleOutcome
  try {
    outcome = readOutcome(sessionFile)
  } catch (e) {
    console.warn(
      `[session-manager] settle outcome extraction threw — notify as failed, not completed: ${sessionFile} (${toErrorMessage(e)})`,
    )
    return SETTLE_EXTRACT_THREW
  }
  if (outcome !== null) return outcome

  try {
    const fd = openSync(sessionFile, 'r')
    closeSync(fd)
  } catch (e) {
    console.warn(
      `[session-manager] settle outcome basis unreadable (open probe failed) — notify as failed, not completed: ${sessionFile} (${toErrorMessage(e)})`,
    )
    return SETTLE_BASIS_UNREADABLE
  }
  if (!verifyJsonlTailFormat(sessionFile, fileSize)) return SETTLE_BASIS_UNREADABLE
  return null
}

/** state → 协议 reason 词形映射（F3 裁定：ClaimLedger 内部态不 import 协议）。 */
export function toWatchRespondPayload(
  payload: RespondPayload,
  sessionId: string,
  extra: WatchRespondExtra = {},
): SessionManagerWatchRespondPayload {
  const file = extra.sessionFilePath !== undefined ? { sessionFilePath: extra.sessionFilePath } : {}
  switch (payload.type) {
    case 'settled': {
      const reason = payload.outcome === null ? 'completed' : SETTLED_REASON_BY_OUTCOME[payload.outcome]
      return { reason, sessionId, settleSeq: payload.settleSeq, fulfillsN: payload.fulfills, ...file }
    }
    case 'aborted':
      return { reason: 'cancelled', sessionId }
    case 'death':
      return {
        reason: payload.cause === 'delete' ? 'deleted' : 'exited',
        sessionId,
        deathSeq: payload.deathSeq,
        fulfillsN: payload.fulfills,
        ...file,
        ...(extra.exitCode !== undefined ? { exitCode: extra.exitCode } : {}),
        ...(extra.stderrTail !== undefined ? { stderrTail: extra.stderrTail } : {}),
      }
  }
}

/** respond 素材回执循环（D7① boolean 传导）：每条 RespondTarget 恰回一次 onRespond。 */
export function deliverRespondTargets(
  claims: ClaimLedger,
  targets: readonly RespondTarget[],
  respond: WatchRespondFn,
  extra: WatchRespondExtra = {},
): void {
  for (const t of targets) {
    const payload = toWatchRespondPayload(t.payload, t.sessionId, extra)
    const ok = respond(t.parentSid, t.watchId, payload) === true
    if (!ok) {
      console.warn(
        `[notify-claims] watch respond failed — notifyId=${t.notifyId} sessionId=${t.sessionId} reason=${payload.reason}`,
      )
    }
    claims.onRespond(t.parentSid, t.notifyId, ok)
  }
}

/** 终局死亡收尾序列（D5 汇聚点的唯一实装；组合根 speakSessionDeath 消费）。 */
export function settleClaimsOnDeath(
  claims: ClaimLedger,
  sessionId: string,
  cause: DeathCause,
  respond: WatchRespondFn,
  resolveSessionFile: (sessionId: string) => string | undefined,
  extra: WatchRespondExtra = {},
): void {
  const batch = claims.onSessionDeath(sessionId, cause)
  if (batch.terminated.length > 0) {
    deliverRespondTargets(claims, batch.targets, respond, {
      sessionFilePath: extra.sessionFilePath ?? resolveSessionFile(sessionId),
      ...(extra.exitCode !== undefined ? { exitCode: extra.exitCode } : {}),
      ...(extra.stderrTail !== undefined ? { stderrTail: extra.stderrTail } : {}),
    })
  }
  claims.clearSession(sessionId)
}

// ── 投递日志单行扫描（按条目类型分组的纯函数族；主函数只做读文件 + 逐行分派 + 计数）──
// 拆分动线：单函数圈复杂度 40 超 metrics 门（≤15）——行为不变，各条目类型（outbox
// v1/v2 / ack / custom_message 终态凭据）一个纯函数，主函数组合。

/** 单行扫描累积桶：outbox 待终结 id / 终结 id / 目标会话过滤命中 id。 */
type DeliveryLogScan = {
  outboxIds: Set<string>
  targetIds: Set<string>
  terminalIds: Set<string>
}

/** custom_message 终态条目：details.deliveryId 计入终结集合（collect 送达凭据）。 */
function scanCustomMessageEntry(e: Record<string, unknown>, scan: DeliveryLogScan): void {
  const details = e['details']
  if (details !== null && typeof details === 'object') {
    const deliveryId = (details as Record<string, unknown>)['deliveryId']
    if (typeof deliveryId === 'string' && deliveryId !== '') scan.terminalIds.add(deliveryId)
  }
}

/** v2 outbox 条目：登记待终结 id；指定 targetSessionId 时按 payload.details.sessionId 过滤。 */
function scanOutboxV2Entry(d: Record<string, unknown>, targetSessionId: string | undefined, scan: DeliveryLogScan): void {
  const id = d['id']
  if (typeof id !== 'string' || id === '') return
  scan.outboxIds.add(id)
  if (targetSessionId === undefined) return
  const payload = d['payload']
  const details = payload !== null && typeof payload === 'object'
    ? (payload as Record<string, unknown>)['details']
    : undefined
  if (details !== null && typeof details === 'object' &&
    (details as Record<string, unknown>)['sessionId'] === targetSessionId) {
    scan.targetIds.add(id)
  }
}

/** v1 outbox 条目（subagent-bg-notify-ledger 遗留形态）：notifyId 计入待终结。 */
function scanOutboxV1Entry(d: Record<string, unknown>, scan: DeliveryLogScan): void {
  const notifyId = d['notifyId']
  if (typeof notifyId === 'string' && notifyId !== '') scan.outboxIds.add(notifyId)
}

/** ack 条目（v1/v2 同族）：id/notifyId 计入终结集合。 */
function scanAckEntry(d: Record<string, unknown>, scan: DeliveryLogScan): void {
  const id = d['v'] === V2_SCHEMA_VERSION ? d['id'] : d['notifyId']
  if (typeof id === 'string' && id !== '') scan.terminalIds.add(id)
}

/** 单行 → 投递域条目对象；空行 / 解析失败 / 非对象 / 非投递域条目 → null（伴生噪音不放大）。 */
function parseDeliveryLogEntry(line: string): Record<string, unknown> | null {
  if (line.trim() === '') return null
  let entry: unknown
  try {
    entry = JSON.parse(line)
  } catch {
    return null
  }
  if (entry === null || typeof entry !== 'object') return null
  const e = entry as Record<string, unknown>
  if (e['type'] !== 'custom' && e['type'] !== 'custom_message') return null
  return e
}

/** custom 条目 → data 对象（缺失 / 非对象 → null）。 */
function customDataOf(e: Record<string, unknown>): Record<string, unknown> | null {
  const data = e['data']
  if (data === null || typeof data !== 'object') return null
  return data as Record<string, unknown>
}

/** 单行分类：解析 + 按条目类型分派到各 scan* 纯函数（分派顺序 = 原实现，行为不变）。 */
function scanDeliveryLogLine(line: string, targetSessionId: string | undefined, scan: DeliveryLogScan): void {
  const e = parseDeliveryLogEntry(line)
  if (e === null) return
  if (e['type'] === 'custom_message') {
    scanCustomMessageEntry(e, scan)
    return
  }
  const d = customDataOf(e)
  if (d === null) return
  const customType = e['customType']
  if (customType === OUTBOX_CUSTOM_TYPE && d['v'] === V2_SCHEMA_VERSION) {
    scanOutboxV2Entry(d, targetSessionId, scan)
  } else if (customType === V1_OUTBOX_CUSTOM_TYPE && d['v'] === 1) {
    scanOutboxV1Entry(d, scan)
  } else if (customType === ACK_CUSTOM_TYPE || customType === V1_ACK_CUSTOM_TYPE) {
    scanAckEntry(d, scan)
  }
}

/** 未送达计数：outbox 中未终结、且（指定目标会话时）属于该会话的 id 数。 */
function countUndelivered(scan: DeliveryLogScan, targetSessionId: string | undefined): number {
  let count = 0
  for (const id of scan.outboxIds) {
    if (scan.terminalIds.has(id)) continue
    if (targetSessionId !== undefined && !scan.targetIds.has(id)) continue
    count += 1
  }
  return count
}

/** 投递日志（session JSONL）中未送达通知计数（L5 ClaimLedger 缩为传输映射后从日志读）。 */
export function countUndeliveredFromDeliveryLog(
  sessionFile: string | undefined,
  targetSessionId?: string,
): number {
  if (sessionFile === undefined) return 0
  let text: string
  try {
    text = readFileSync(sessionFile, 'utf-8')
  } catch {
    return 0
  }
  const scan: DeliveryLogScan = {
    outboxIds: new Set<string>(),
    targetIds: new Set<string>(),
    terminalIds: new Set<string>(),
  }
  for (const line of text.split('\n')) {
    scanDeliveryLogLine(line, targetSessionId, scan)
  }
  return countUndelivered(scan, targetSessionId)
}
