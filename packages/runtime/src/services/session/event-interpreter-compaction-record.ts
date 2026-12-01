/**
 * chat-log 记录补登（R1 export(log) ≡ 文件重放）：smart-context 落盘信号 → compaction entry 记录。
 *
 * 背景：现行压缩所有权在 smart-context，后台落盘直调 `sessionManager.appendCompaction`，
 * **不发 `compaction_end`**（UD6：appendCompaction 纯追加无事件）；runtime 侧原只经落盘信号
 * （smart-context notice）拉 entry 合成 live 分界行帧，零 `entry{type:compaction}` 记录——
 * 切快照后压缩提示行从投影消失，live ≡ reload 破绽（api.md 记录种类登记表 `entry`(compaction)
 * 行声明的 `compaction_end` 来源在现行所有权下已不可达）。
 *
 * 本模块把落盘信号的完整续段收成单点，次序契约 = 文件侧 pi 落盘序的镜像：
 *   ① compaction entry 记录（`pickCompactionEntryForRecord` 取回的 pi 权威 entry 原样入日志，
 *      含 firstKeptEntryId 等折叠输入——重造字段会丢输入）；
 *   ② notice 的 message_end 帧（bus 发布时才分配 seq 并入日志）；
 *   ③ message.compactionSummary 分界行帧（live 侧既有行为，字段口径不变）。
 *
 * 调用点（interpreter）还需把 notice 的 message_end 挂等到本续段之后：pi 对同一 custom message
 * 双发 start + end（可同批也可跨批），不挂等则 notice 记录先入日志、compaction 记录后落，
 * 两条提示行的相对次序即与文件侧重放相反。
 */
import type { ServerMessage } from '@taiji/shared'
import { parseCompactionPersistSignal, SMART_CONTEXT_NOTICE_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
import { toErrorMessage } from '../../utils/errors.js'
import { pickCompactionEntryForRecord } from './event-interpreter-compaction.js'

/** smart-context 落盘信号帧判定（customType + details 双命中；供 send 前置分流）。 */
export function isCompactionPersistSignalFrame(msg: ServerMessage): boolean {
  const payload = msg.payload as { customType?: string; details?: Record<string, unknown> } | undefined
  if (payload?.customType !== SMART_CONTEXT_NOTICE_CUSTOM_TYPE) return false
  return parseCompactionPersistSignal(payload.details) !== undefined
}

/** smart-context notice 的 message_end 帧判定（customType 命中即可，details 不参与）。 */
export function isSmartContextNoticeEndFrame(msg: ServerMessage): boolean {
  const payload = msg.payload as { entry?: { message?: { customType?: string } } } | undefined
  return payload?.entry?.message?.customType === SMART_CONTEXT_NOTICE_CUSTOM_TYPE
}

/**
 * 落盘信号续段：拉取 → 落账 → 发 notice 帧 → 发分界行帧（次序见模块头注）。
 *
 * 降级契约（不新增故障面）：信号本身畸形 → 按原行为直接转发帧；拉取失败 / 未注入 / 目标缺失
 * → 只跳 ①（notice 帧与分界行帧照旧），warn 留痕——最坏结果 = 分界行退回「重开会话才可见」
 * 原状，不阻断事件流。
 */
export async function flushCompactionPersistSignal(
  frame: ServerMessage,
  deps: {
    sessionId: string
    send: (m: ServerMessage) => void
    appendChatLogEntry?: (entry: unknown, key?: string) => void
    getPiEntries?: () => Promise<readonly unknown[] | undefined>
    /** 已注入即启用纪元守卫；未注入时保持旧调用方兼容。 */
    currentEpoch?: () => number | undefined
  },
): Promise<void> {
  const epochTracked = deps.currentEpoch !== undefined
  const capturedEpoch = deps.currentEpoch?.()
  const payload = frame.payload as { customType?: string; details?: Record<string, unknown> } | undefined
  const signal = payload?.customType === SMART_CONTEXT_NOTICE_CUSTOM_TYPE
    ? parseCompactionPersistSignal(payload.details)
    : undefined
  if (signal === undefined || signal === null) {
    // 非落盘信号（smart-context 的其他通知）→ 原路径直接转发，零行为变化
    deps.send(frame)
    return
  }
  let entry: Record<string, unknown> | undefined
  try {
    const entries = await deps.getPiEntries?.()
    entry = pickCompactionEntryForRecord(entries, signal.compactionId)
    if (entry === undefined) {
      console.warn(
        `[event-interpreter] compaction persist signal: no compaction entry found (id=${signal.compactionId ?? 'none'}), record skipped, sid=${deps.sessionId}`,
      )
    }
  } catch (err: unknown) {
    // best-effort 降级（不新增故障面）：拉取失败只放弃「压缩提示行的提前可见与记录」，notice
    // 帧与后续事件流照常——分界行退回「重开会话才可见」原状，warn 留痕可归因。
    console.warn(
      `[event-interpreter] compaction persist signal: entry pull failed (record skipped): ${toErrorMessage(err)}, sid=${deps.sessionId}`,
    )
  }
  if (epochTracked && deps.currentEpoch?.() !== capturedEpoch) {
    console.warn(
      `[event-interpreter] compaction persist signal: late callback discarded after epoch change (${capturedEpoch} -> ${deps.currentEpoch?.()}), sid=${deps.sessionId}`,
    )
    return
  }
  if (entry !== undefined) deps.appendChatLogEntry?.(entry)
  deps.send(frame)
  if (entry !== undefined) {
    deps.send({
      type: 'message.compactionSummary',
      payload: {
        sessionId: deps.sessionId,
        summary: typeof entry.summary === 'string' ? entry.summary : undefined,
        tokensBefore: typeof entry.tokensBefore === 'number' ? entry.tokensBefore : undefined,
        timestamp: Date.now(),
      },
    })
  }
}
