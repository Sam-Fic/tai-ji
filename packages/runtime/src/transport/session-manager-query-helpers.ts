/**
 * SessionManagerHandler 纯查询、分页、历史截断、跨请求幂等回放与错误格式化助手。
 *
 * 从 session-manager-handler.ts 拆出以控制文件行数；所有行为、错误文案与边界判定与
 * 原方法保持逐字等价。
 */
import { accessSync, constants as fsConstants, lstatSync, statSync } from 'node:fs'
import { DeliveryPersistFailedError } from '@zhushanwen/session-delivery'
import { isSessionManagerNotifyId } from '@zhushanwen/extension-protocol'
import type { ClaimLedger } from '../services/session/notify-claims.js'
import { ArchiveError } from '../services/archive/archive-service.js'
import type { ArchiveService } from '../services/archive/archive-service.js'
import { isEnoent, toErrorMessage } from '../utils/errors.js'
import { assertCrossSessionSendDetails } from '@zhushanwen/extension-protocol/contracts'
import type {
  SessionManagerErrorResult,
  SessionManagerListParams,
  SessionManagerListResult,
  SessionManagerSendResult,
  SessionManagerSessionSummary,
} from '@zhushanwen/extension-protocol'

/** 按 sessionId 寻址的 action 在目标不在册时的统一文案（未知 / 已删除 / 已归档三类统一）。 */
export const TARGET_NOT_FOUND_ERROR = 'target session not found'

/** send / 映射失败附带的恢复指引（目标不在册）：统一导向 re-list 而非重试同一 id。 */
export const TARGET_NOT_FOUND_HINT =
  'the id is unknown, deleted, or archived — re-list with list_sessions instead of retrying the same id'

/** abort 对「在册但无活进程」（仅磁盘在册的冷会话）的显式错误。 */
export const TARGET_NOT_RUNNING_ERROR = 'target session is not running — nothing to abort'

/** archive action 在归档服务未装配时的可操作错误。 */
export const ARCHIVE_SERVICE_MISSING_ERROR =
  'archive service is not available in this runtime — archive_session requires the taiji desktop runtime with archive wiring'

/** manage action 停用象限的可操作错误。 */
export const MESSAGE_MANAGE_MISSING_ERROR =
  'message manage is not available in this runtime — message_manage requires the taiji desktop runtime with delivery wiring'

const SEND_REJECTED_HINT =
  'delivery rejected — nothing was queued (no promise created); resolve the cause, then resending the same content is safe'
const SEND_QUEUED_HINT =
  'delivery promise kept in outbox; redelivery is owned by outbox startup verification (same-id resend) — do not resend the same content, it would be created as a new message'

const CROSS_SEND_SOURCE_LABEL_MAX_CHARS = 200

const ARCHIVE_WIRING_MISSING_ERROR =
  'archive service is not available in this runtime — includeArchived requires the taiji desktop runtime with archive wiring'

const ARCHIVE_ROOT_UNREADABLE_ERROR =
  'archive storage root is not readable — cannot list archived sessions (fix the directory permissions or remove the obstruction, then retry)'

const SEARCH_MAX_LENGTH = 200
const LIST_DEFAULT_LIMIT = 20
const LIST_MAX_LIMIT = 100

/** 内核 not-found 词形判定（DR-7 收窄为精确抛点前缀，不误伤路径文本或无关内核文案）。 */
const KERNEL_NOT_FOUND_PATTERNS = [/^Session \S+ not found\b/, /^Persisted session \S+ not found\b/]

function isTargetNotFoundForm(message: string): boolean {
  return message === TARGET_NOT_FOUND_ERROR || KERNEL_NOT_FOUND_PATTERNS.some((p) => p.test(message))
}

/** card-09-2 §3.2：sourceLabel 只做展示，压平换行 + ≤200 字；不拼进 content。 */
export function crossSessionSourceLabel(label: unknown): string | undefined {
  if (typeof label !== 'string') return undefined
  const flat = label.replace(/[\r\n\u2028\u2029]+/g, ' ').trim()
  if (flat === '') return undefined
  return flat.length > CROSS_SEND_SOURCE_LABEL_MAX_CHARS
    ? flat.slice(0, CROSS_SEND_SOURCE_LABEL_MAX_CHARS)
    : flat
}

/** card-09-2 §3.2：跨会话投递 details 构造（按 schema 断言，畸形即 fail-closed）。 */
export function buildCrossSendDetails(
  parentSessionId: string,
  sessionId: string,
  deliveryId: string,
  sourceLabel: string | undefined,
): ReturnType<typeof assertCrossSessionSendDetails> {
  return assertCrossSessionSendDetails({
    schemaVersion: 1,
    kind: 'agent-cross-session-send',
    sourceSessionId: parentSessionId,
    ...(sourceLabel !== undefined ? { sourceLabel } : {}),
    sourceKind: 'agent',
    targetSessionId: sessionId,
    deliveryId,
    sentAt: new Date().toISOString(),
  })
}

/**
 * 跨请求幂等回放表（MF-1-7，bridge 面）：作用域键 `parentSid\0targetSid\0idempotencyKey`
 * → 首受理结果（含 runtime 生成的裸 uuid messageId）。同键重入 → 回放原受理结果、不
 * 双投；失败不入表（重试真实执行）；跨进程重启不重放（at-least-once，恢复归 outbox
 * 启动对账）。键空间与消息身份分离：messageId 恒为 runtime 生成的裸 uuid（isMessageId
 * 契约），pi 侧幂等键不作条目 id / 交付 id（16-hex 内容派生键既不合形态，又会吞同参重发）。
 * 表挂 handler 实例（WeakMap 键 = 实例）：不随模块常驻，实例回收即清。
 *
 * 有界（S-2-1）：每 owner 表按插入序 FIFO 上限 SEND_IDEMPOTENCY_MAX_ENTRIES（**按计数
 * 淘汰，不用时间窗**——ADR-0190 红线）；同键重入命中时刷新其插入位（最近用者留尾，
 * 淘汰只赶最旧）。目标会话终结（delete / archive）另按 targetSid 整批淘汰
 * （evictSendIdempotencyEntries）——session 已删的键永不再被重入命中。
 */
const SEND_IDEMPOTENCY_MAX_ENTRIES = 256

const sendIdempotencyTables = new WeakMap<object, Map<string, SessionManagerSendResult>>()

/** 作用域键（三段 NUL 分隔）：第二段恒为 target sessionId（前缀淘汰据此切分）。 */
function sendIdempotencyScope(parentSessionId: string, sessionId: string, key: string): string {
  return `${parentSessionId}\u0000${sessionId}\u0000${key}`
}

/** 同键已受理 → 回放首受理结果；无注入键 / 首次受理 / 失败后重试 → undefined。 */
export function sendIdempotent(
  owner: object,
  parentSessionId: string,
  sessionId: string,
  params: unknown,
): SessionManagerSendResult | undefined
/** 首受理结果入表并原样返回（仅带幂等键的请求入表；无键请求直返）。 */
export function sendIdempotent(
  owner: object,
  parentSessionId: string,
  sessionId: string,
  params: unknown,
  result: SessionManagerSendResult,
): SessionManagerSendResult
export function sendIdempotent(
  owner: object,
  parentSessionId: string,
  sessionId: string,
  params: unknown,
  result?: SessionManagerSendResult,
): SessionManagerSendResult | undefined {
  const raw = (params as { __idempotencyKey?: unknown } | null | undefined)?.__idempotencyKey
  if (typeof raw !== 'string' || raw === '') return result
  const table = sendIdempotencyTables.get(owner)
  const scope = sendIdempotencyScope(parentSessionId, sessionId, raw)
  if (result !== undefined) {
    let target = table
    if (target === undefined) {
      target = new Map()
      sendIdempotencyTables.set(owner, target)
    }
    // 同键重新落表先删再加：Map 插入序 = 最近写入落尾（FIFO 淘汰只淘汰最旧）
    target.delete(scope)
    target.set(scope, result)
    while (target.size > SEND_IDEMPOTENCY_MAX_ENTRIES) {
      const oldest = target.keys().next().value
      if (oldest === undefined) break
      target.delete(oldest)
    }
    return result
  }
  if (table === undefined) return undefined
  const hit = table.get(scope)
  if (hit !== undefined) {
    // 命中刷新插入序（值不变，仅保最近用者不被 FIFO 淘汰）
    table.delete(scope)
    table.set(scope, hit)
  }
  return hit
}

/**
 * 按 target sessionId 前缀整批淘汰（delete / archive 终结边沿调用）：只删目标会话的键
 * （不同 parent 侧同目标会话的键一并清理——会话已终结，任何重入都无处可投）。
 * 返回删除条数（无该 owner 表即 0）。
 */
export function evictSendIdempotencyEntries(owner: object, sessionId: string): number {
  const table = sendIdempotencyTables.get(owner)
  if (table === undefined) return 0
  let removed = 0
  for (const key of [...table.keys()]) {
    if (key.split('\u0000')[1] === sessionId) {
      table.delete(key)
      removed += 1
    }
  }
  return removed
}

/** handle() catch 块错误折叠：ArchiveError 独占透传 code；create 携带 sessionId 走重试指引；内核 not-found 统一映射。 */
export function formatHandlerCatchError(e: unknown): SessionManagerErrorResult {
  const rawMessage = toErrorMessage(e)
  const errorResult: SessionManagerErrorResult = { error: rawMessage }
  if (e instanceof ArchiveError) {
    errorResult.code = e.code
    return errorResult
  }
  const createdId = (e as { sessionId?: string }).sessionId
  if (createdId) {
    errorResult.sessionId = createdId
    errorResult.hint = 'use send_to_session to retry'
  } else if (isTargetNotFoundForm(rawMessage)) {
    console.warn(`[session-manager] target not found (kernel form mapped): ${rawMessage}`)
    errorResult.error = TARGET_NOT_FOUND_ERROR
    errorResult.hint = TARGET_NOT_FOUND_HINT
  }
  return errorResult
}

/**
 * send/create 的 notifyId 债权 arm（notify-once D2/D6）：notifyId 畸形/缺席 → log 留痕
 * 不 arm（willNotify:false）；重复 arm → duplicate 错误信封。从 handler 迁出（MF-11
 * 行数预算）：纯 claims 交互，无 this 依赖。
 */
export function armNotifyClaim(
  claims: ClaimLedger | undefined,
  parentSessionId: string,
  sessionId: string,
  notifyId: string | undefined,
  logAbsence: (action: 'send' | 'create') => void,
): { armedNotifyId: string | undefined } | SessionManagerErrorResult {
  if (!isSessionManagerNotifyId(notifyId)) {
    logAbsence('send')
  }
  let armedNotifyId: string | undefined
  if (isSessionManagerNotifyId(notifyId) && claims) {
    const armResult = claims.arm({ parentSid: parentSessionId, notifyId, kind: 'claim', sessionId })
    if (!armResult.ok) {
      return { error: 'duplicate notifyId — claim already armed for this agent session' }
    }
    armedNotifyId = notifyId
  }
  return { armedNotifyId }
}

/**
 * MF-11 bridge 面错误契约：delivery_persist_failed 业务错误信封不入 ok:true value——
 * 折为带 code 错误 throw（MethodRouter 按 rec.code 透传产生 result{ok:false}）。
 * marker 面不经此（handle 的 respond 保持 value 信封，外部旧扩展契约不变）。
 */
export function throwIfDeliveryPersistFailedEnvelope(result: unknown): void {
  if (typeof result !== 'object' || result === null || (result as { code?: unknown }).code !== 'delivery_persist_failed') return
  const folded = result as { error?: unknown; hint?: unknown }
  throw Object.assign(new Error(typeof folded.error === 'string' ? folded.error : 'delivery persist failed'), {
    code: 'delivery_persist_failed',
    ...(typeof folded.hint === 'string' ? { hint: folded.hint } : {}),
  })
}

/** send 受理成功结果判定（MF-11 marker 兼容面分流锚：accepted:true = bridge 新形状）。 */
export function isAcceptedSendResult(result: unknown): result is { accepted: true; willNotify: boolean } {
  return typeof result === 'object' && result !== null && (result as { accepted?: unknown }).accepted === true
}

/**
 * MF-11 bridge 面错误折锥（invokeAction catch）：formatHandlerCatchError 产物组装为带
 * code/hint/data 的错误 throw（MethodRouter 透传）；persist 失败已在上游折锥，直通。
 */
export function rethrowSessionManagerActionError(e: unknown): never {
  if ((e as { code?: unknown }).code === 'delivery_persist_failed') throw e
  const folded = formatHandlerCatchError(e)
  const message = typeof folded.error === 'string' ? folded.error : 'session-manager action failed'
  const notFound = folded.hint === TARGET_NOT_FOUND_HINT
  throw Object.assign(new Error(message), {
    code: folded.code ?? (notFound ? 'not_found' : 'invalid_params'),
    ...(folded.hint !== undefined ? { hint: folded.hint } : {}),
    ...(folded.sessionId !== undefined ? { data: { sessionId: folded.sessionId } } : {}),
  })
}

/** v13.1 D8/D9 send 派发失败分型（persist 抛错回滚 armed；not-found 映射回滚；出站首败保留承诺待重放）。 */
export function formatSendDispatchFailure(params: {
  claims: ClaimLedger | undefined
  parentSessionId: string
  sessionId: string
  armedNotifyId: string | undefined
  error: unknown
}): SessionManagerErrorResult {
  const { claims, parentSessionId, sessionId, armedNotifyId, error } = params
  const message = toErrorMessage(error)
  if (error instanceof DeliveryPersistFailedError) {
    if (armedNotifyId !== undefined) claims?.disarmDeliveryFailed(parentSessionId, armedNotifyId)
    // code = machine 错误码（C1 投递契约：bridge 面 ChannelRpcError 透传，不压 invalid_params；
    // marker 面 SessionManagerErrorResult.code 同形状随 error 闭环下发）。
    return { error: message, hint: SEND_REJECTED_HINT, code: 'delivery_persist_failed' }
  }
  if (isTargetNotFoundForm(message)) {
    console.warn(`[session-manager] send target vanished after gate (kernel form mapped): ${message}`)
    if (armedNotifyId !== undefined) claims?.disarmDeliveryFailed(parentSessionId, armedNotifyId)
    return { error: TARGET_NOT_FOUND_ERROR, hint: TARGET_NOT_FOUND_HINT }
  }
  console.warn('[session-manager] send dispatch failed; promise kept in outbox, sid=', sessionId, message)
  return {
    error: `delivery accepted and queued, outbound send failed (${message}); the pending record persists in the outbox and is redelivered by startup verification (same id) — do not resend the same content (it would be created as a new message)`,
    hint: SEND_QUEUED_HINT,
  }
}

/** history tailTurns 截断：从末尾保留指定 user turn 数，不足则返回全部历史。 */
export function sliceHistoryTailTurns<M extends { role: unknown }>(
  messages: M[],
  truncated: boolean,
  tailTurns: number | undefined,
): { messages: M[]; truncated: boolean } {
  if (!tailTurns || tailTurns <= 0 || messages.length === 0) {
    return { messages, truncated }
  }
  let userCount = 0
  let cutIndex = messages.length
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      userCount++
      if (userCount >= tailTurns) {
        cutIndex = i
        break
      }
    }
  }
  if (userCount < tailTurns) cutIndex = 0
  return {
    messages: messages.slice(cutIndex),
    truncated: cutIndex > 0 || truncated,
  }
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const n = Math.floor(value ?? fallback)
  return Math.min(Math.max(n, min), max)
}

/** 归档根可读性前置（card-05-4/07-3 + DR-6/DR2-4）：根存在但不可读或非目录时抛可操作错误；双 ENOENT 放行。 */
function assertArchiveRootReadable(root: string): void {
  let stat
  try {
    stat = statSync(root)
  } catch (e) {
    if (!isEnoent(e)) {
      throw new Error(`${ARCHIVE_ROOT_UNREADABLE_ERROR} (${root}: ${toErrorMessage(e)})`)
    }
    try {
      lstatSync(root)
    } catch (le) {
      if (isEnoent(le)) return
      throw new Error(`${ARCHIVE_ROOT_UNREADABLE_ERROR} (${root}: ${toErrorMessage(le)})`)
    }
    throw new Error(`${ARCHIVE_ROOT_UNREADABLE_ERROR} (dangling symlink: ${root})`)
  }
  if (!stat.isDirectory()) {
    throw new Error(`${ARCHIVE_ROOT_UNREADABLE_ERROR} (root is not a directory: ${root})`)
  }
  try {
    accessSync(root, fsConstants.R_OK)
  } catch (e) {
    throw new Error(`${ARCHIVE_ROOT_UNREADABLE_ERROR} (${root}: ${toErrorMessage(e)})`)
  }
}

function mergeArchiveEntries(
  entries: SessionManagerSessionSummary[],
  archiveService: ArchiveService | undefined,
): void {
  if (!archiveService) {
    throw new Error(ARCHIVE_WIRING_MISSING_ERROR)
  }
  assertArchiveRootReadable(archiveService.archiveRoot)
  const scannedIds = new Set(entries.map((s) => s.id))
  for (const ledger of archiveService.listArchiveEntries()) {
    if (scannedIds.has(ledger.sessionId)) continue
    entries.push({
      id: ledger.sessionId,
      label: ledger.name !== '' ? ledger.name : ledger.sessionId,
      cwd: ledger.cwd,
      status: 'archived',
      lastActiveAt: Date.parse(ledger.archivedAt),
      archived: true,
    })
  }
}

function filterBySearch(
  entries: SessionManagerSessionSummary[],
  search: string | undefined,
): SessionManagerSessionSummary[] {
  const rawSearch = search ?? ''
  const boundedSearch = rawSearch.length > SEARCH_MAX_LENGTH ? rawSearch.slice(0, SEARCH_MAX_LENGTH) : rawSearch
  const needle = boundedSearch.trim().toLowerCase()
  if (needle === '') return entries
  return entries.filter(
    (s) =>
      s.label.toLowerCase().includes(needle) ||
      s.id.toLowerCase().includes(needle) ||
      s.cwd.toLowerCase().includes(needle),
  )
}

/** list 组装管线：并入归档 → 全局重排 → search 过滤 → 分页切片。 */
export function listAndPaginateSessions(params: {
  scanEntries: SessionManagerSessionSummary[]
  archiveService: ArchiveService | undefined
  listParams: SessionManagerListParams
  undeliveredResults: number
}): SessionManagerListResult {
  const { scanEntries, archiveService, listParams, undeliveredResults } = params
  let entries = scanEntries
  if (listParams.includeArchived === true) {
    mergeArchiveEntries(entries, archiveService)
  }
  entries.sort((a, b) => {
    const at = a.lastActiveAt ?? 0
    const bt = b.lastActiveAt ?? 0
    if (at !== bt) return bt - at
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
  entries = filterBySearch(entries, listParams.search)

  const total = entries.length
  const limit = clampInt(listParams.limit, LIST_DEFAULT_LIMIT, 1, LIST_MAX_LIMIT)
  const offset = clampInt(listParams.offset, 0, 0, Number.MAX_SAFE_INTEGER)
  const page = entries.slice(offset, offset + limit)

  return {
    sessions: page,
    total,
    hasMore: offset + page.length < total,
    undeliveredResults,
  }
}
