/**
 * SessionManager notify-once 桥接与 settle 依据读链助手。
 *
 * 从 session-manager-handler.ts 拆出以控制文件行数；原文件经 re-export 保持既有公开
 * 导出路径（组合根 index.ts 与测试 import 路径零改动）。
 *
 * undelivered 读侧（message-domain L5）：ClaimLedger 缩为传输映射后，未送达计数改从
 * 发起方 session JSONL 投递日志派生，读侧纯函数 = 本文件 countUndeliveredFromDeliveryLog，
 * 装配端经 SessionManagerHandlerOptions.readUndelivered 接线。
 */
import { closeSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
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

/** ④ 尾行校验的初始窗口（64 KiB）；行首不在窗口内时按倍率扩窗。 */
const BYTES_PER_KIB = 1024
const TAIL_CHECK_WINDOW_KIB = 64
const TAIL_CHECK_WINDOW_BYTES = TAIL_CHECK_WINDOW_KIB * BYTES_PER_KIB
const TAIL_CHECK_WINDOW_GROWTH = 8

/** 投递日志 entry customType（v2 现行 + v1 账本存量，与 pi-delivery-port delivery-log 同名常量镜像——runtime 不反向依赖 extensions 包，词形漂移由 delivery-port 测试对拍拦截）。 */
const OUTBOX_CUSTOM_TYPE = 'delivery-port-outbox'
const ACK_CUSTOM_TYPE = 'delivery-port-ack'
const V1_OUTBOX_CUSTOM_TYPE = 'subagent-bg-notify-ledger'
const V1_ACK_CUSTOM_TYPE = 'subagent-bg-notify-ack'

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
 * ④ 尾行校验的窗口内取行（DR-5）：返回最后一个「行首可证明在窗口内」的非空行；null = 空文件；
 * 'truncated' = 最后一个非空行行首在窗口外，调用方需扩窗重读。
 */
function lastVerifiableLineOf(text: string, windowStart: number): string | null | 'truncated' {
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim()
    if (line === '') continue
    if (i === 0 && windowStart > 0) return 'truncated'
    return line
  }
  return null
}

/** 主 JSONL 尾行格式校验本体（④；stat/读/解析失败都归 fail-visible 出声，不抛）。 */
function verifyJsonlTailFormat(sessionFile: string, fileSize: number): boolean {
  let window = TAIL_CHECK_WINDOW_BYTES
  for (;;) {
    const start = Math.max(0, fileSize - window)
    let fd: number
    try {
      fd = openSync(sessionFile, 'r')
    } catch (e) {
      console.warn(
        `[session-manager] settle outcome basis unreadable (tail read open failed) — notify as failed, not completed: ${sessionFile} (${toErrorMessage(e)})`,
      )
      return false
    }
    let line: string | null | 'truncated'
    try {
      const length = fileSize - start
      const buf = Buffer.alloc(length)
      const bytesRead = readSync(fd, buf, 0, length, start)
      line = lastVerifiableLineOf(buf.toString('utf-8', 0, bytesRead), start)
    } catch (e) {
      console.warn(
        `[session-manager] settle outcome basis unreadable (tail read failed) — notify as failed, not completed: ${sessionFile} (${toErrorMessage(e)})`,
      )
      return false
    } finally {
      closeSync(fd)
    }
    if (line === 'truncated') {
      window *= TAIL_CHECK_WINDOW_GROWTH
      continue
    }
    if (line !== null) {
      try {
        JSON.parse(line)
      } catch (e) {
        console.warn(
          `[session-manager] settle outcome basis tail line is not valid JSON (truncated/corrupted) — notify as failed, not completed: ${sessionFile} (${toErrorMessage(e)})`,
        )
        return false
      }
    }
    return true
  }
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

/**
 * 投递日志未送达计数（发起方维度；managed 目标维度按 payload details.sessionId 过滤）。
 *
 * 差集 = outbox 意图条目（v2/v1 两代兼容读）− ack 终局 − 对话记录送达凭据
 *（custom_message entry details 携带 deliveryId；不按通道集合门控——凭据 id 为端口
 * 签发唯一键，跨通道撞键不可达）。文件读失败/缺席 → 0（计数是派生视图，读失败按
 * 不可知降级，不虚构）。
 *
 * targetSessionId 传入时只统计 managed 通知（outbox payload details.sessionId === 目标）
 * 的未送达——status 消费点的「该目标名下」口径；v1 账本条目无目标事实，不计入目标
 * 维度（v1 为账本存量，目标维度计数缺一代可接受）。
 */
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
  const outboxIds = new Set<string>()
  const targetIds = new Set<string>()
  const terminalIds = new Set<string>()
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    let entry: unknown
    try {
      entry = JSON.parse(line)
    } catch {
      continue
    }
    if (entry === null || typeof entry !== 'object') continue
    const e = entry as Record<string, unknown>
    if (e['type'] !== 'custom' && e['type'] !== 'custom_message') continue
    if (e['type'] === 'custom_message') {
      const details = e['details']
      if (details !== null && typeof details === 'object') {
        const deliveryId = (details as Record<string, unknown>)['deliveryId']
        if (typeof deliveryId === 'string' && deliveryId !== '') terminalIds.add(deliveryId)
      }
      continue
    }
    const customType = e['customType']
    const data = e['data']
    if (data === null || typeof data !== 'object') continue
    const d = data as Record<string, unknown>
    if (customType === OUTBOX_CUSTOM_TYPE && d['v'] === 2) {
      const id = d['id']
      if (typeof id !== 'string' || id === '') continue
      outboxIds.add(id)
      if (targetSessionId !== undefined) {
        const payload = d['payload']
        const details = payload !== null && typeof payload === 'object'
          ? (payload as Record<string, unknown>)['details']
          : undefined
        if (details !== null && typeof details === 'object' &&
          (details as Record<string, unknown>)['sessionId'] === targetSessionId) {
          targetIds.add(id)
        }
      }
    } else if (customType === V1_OUTBOX_CUSTOM_TYPE && d['v'] === 1) {
      const notifyId = d['notifyId']
      if (typeof notifyId === 'string' && notifyId !== '') outboxIds.add(notifyId)
    } else if (customType === ACK_CUSTOM_TYPE || customType === V1_ACK_CUSTOM_TYPE) {
      const id = d['v'] === 2 ? d['id'] : d['notifyId']
      if (typeof id === 'string' && id !== '') terminalIds.add(id)
    }
  }
  let count = 0
  for (const id of outboxIds) {
    if (terminalIds.has(id)) continue
    if (targetSessionId !== undefined && !targetIds.has(id)) continue
    count += 1
  }
  return count
}
