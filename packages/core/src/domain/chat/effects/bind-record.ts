/**
 * `message.bind` 记录的消费侧（chat-log identity-bind 枝，design.md 契约要点 6）。
 *
 * 契约（api.md「协议帧」表 `message.bind` 行）：
 * - 帧载荷 `{ durableKey, piEntryId, source }`：durable key → pi entry id 的 1:1 绑定，
 *   source = runtime 翻译点（现役生产点只有 `agent-end`）。
 * - 消费方按 durableKey 在分区内定位消息 → 回填 `Message.piEntryId`（不改 `Message.id`）。
 * - 同 durableKey 第二个不同 piEntryId → **拒绝后者 + warn**（不覆盖）；同值重复 → no-op。
 * - bind 先于其 `message_end` 记录到达 → 进 per-session 待缺索引（`Map<durableKey, piEntryId>`，
 *   无定时器），message_end 到达时应用并清理（消息始终未场的 bind 留在索引里，随分区销毁）。
 * - `message_end` 帧无 durableKey（旧版 runtime / 扩展未装）→ durableKey 缺省 + warn 一次，
 *   不按 timestamp / responseId / 正文猜（api.md「原子性语义」节）。
 *
 * 独立成文件的对齐先例 = effects/notice-record.ts / block-close.ts（注册表只留接线）。
 */

import type { Message } from '@taiji/shared'
import type { MessageEffectContext } from '../effect-types'
import { readString } from '../readers'
import { commitMessages } from '../mutations'

/** payload 读取用宽松 record（与主文件其他 effect 一致，readers 安全窄化）。 */
type Payload = Record<string, unknown>

/** 待缺 bind 索引（per-session）：durableKey → piEntryId。无定时器，靠消息到达 / 分区销毁收敛。
 * @data-owner #102 —— 登记见 docs/architecture/data-source-registry.md「bind 待缺索引」行。 */
const pendingBinds = new Map<string, Map<string, string>>()

/** 已 warn 过的 session（缺字段 / durableKey 缺省两类，各一次）。
 * @data-owner #102 —— 同上（warn 去重簿记，非 GUI 数据）。 */
const warnedSessions = new Set<string>()

/** 已 warn 过的冲突键（`${sid}\u0000${durableKey}`，防同一冲突刷屏）。
 * @data-owner #102 —— 同上（warn 去重簿记，非 GUI 数据）。 */
const warnedConflicts = new Set<string>()

function getPending(sessionId: string): Map<string, string> {
  let bucket = pendingBinds.get(sessionId)
  if (bucket === undefined) {
    bucket = new Map<string, string>()
    pendingBinds.set(sessionId, bucket)
  }
  return bucket
}

function dropPending(sessionId: string, durableKey: string): void {
  const bucket = pendingBinds.get(sessionId)
  if (bucket === undefined) return
  bucket.delete(durableKey)
  if (bucket.size === 0) pendingBinds.delete(sessionId)
}

function warnOnce(sessionId: string, message: string): void {
  if (warnedSessions.has(sessionId)) return
  warnedSessions.add(sessionId)
  console.warn(message)
}

function warnConflictOnce(sessionId: string, durableKey: string, message: string): void {
  const key = `${sessionId}\u0000${durableKey}`
  if (warnedConflicts.has(key)) return
  warnedConflicts.add(key)
  console.warn(message)
}

/**
 * 分区内按 durableKey 定位消息。
 *
 * `durableKey` 字段优先（reducer 从 pi 消息体 `taijiMsgId` 派生，live 与 reload 同源）；
 * `id` 同值回退——user 消息带标记时 live key 与 durableKey 同值（乐观气泡 id = clientUuid
 * = taijiMsgId），而该气泡由乐观插入创建、message_end 的 consumed 分支不重建它，字段未必
 * 在场；id 与 durableKey 同值即同一消息（uuid 空间），不构成误命中。
 */
export function locateByDurableKey(prev: readonly Message[], durableKey: string): number {
  const byField = prev.findIndex((m) => m.durableKey === durableKey)
  if (byField >= 0) return byField
  return prev.findIndex((m) => m.id === durableKey)
}

/** 回填单条消息的 piEntryId（拒绝 / 幂等在此单点裁决）。 */
function backfillPiEntryId(
  ctx: Pick<MessageEffectContext, 'messages'>,
  sid: string,
  idx: number,
  durableKey: string,
  piEntryId: string,
): void {
  const prev = ctx.messages.value.get(sid)?.value ?? []
  const target = prev[idx]
  if (target === undefined) return
  if (target.piEntryId === piEntryId) return // 同值重复 → no-op
  if (target.piEntryId !== undefined) {
    // 同 durableKey 第二个不同 piEntryId → 拒绝后者 + warn（不覆盖已绑定值）
    warnConflictOnce(
      sid,
      durableKey,
      `[chat] bind rejected: durableKey=${durableKey} already bound to piEntryId=${target.piEntryId}, ` +
        `refusing piEntryId=${piEntryId} (sid=${sid})`,
    )
    return
  }
  const next = [...prev]
  next[idx] = { ...target, piEntryId }
  commitMessages(ctx.messages, sid, next)
}

/** 尝试把已存量的 bind 应用到分区内消息（消息在场即回填并清理索引）。 */
function tryApplyPending(
  ctx: Pick<MessageEffectContext, 'messages'>,
  sid: string,
  durableKey: string,
): void {
  const bucket = pendingBinds.get(sid)
  if (bucket === undefined) return
  const piEntryId = bucket.get(durableKey)
  if (piEntryId === undefined) return
  const idx = locateByDurableKey(ctx.messages.value.get(sid)?.value ?? [], durableKey)
  if (idx < 0) return // 消息仍未场：留在索引里等它
  backfillPiEntryId(ctx, sid, idx, durableKey, piEntryId)
  dropPending(sid, durableKey)
}

/**
 * `message.bind` effect：按 durableKey 回填 piEntryId；消息未在场 → 进待缺索引。
 *
 * 顺序门控豁免类（core store SEQ_GATE_EXEMPT_TYPES）：本帧恒即时应用，不缓冲、不推进
 * appliedSeq（其 seq 是 runtime 发布序，可晚于其后 pi 事件的记录）。
 */
export function bindRecordEffect(ctx: MessageEffectContext, sid: string, payload: Payload): void {
  const durableKey = readString(payload, 'durableKey') ?? readString(payload, 'key')
  const piEntryId = readString(payload, 'piEntryId')
  if (durableKey === undefined || piEntryId === undefined) {
    warnOnce(
      sid,
      `[chat] bind frame without durableKey/piEntryId — skipped (sid=${sid}, ` +
        `durableKey=${String(durableKey)}, piEntryId=${String(piEntryId)})`,
    )
    return
  }
  const idx = locateByDurableKey(ctx.messages.value.get(sid)?.value ?? [], durableKey)
  if (idx < 0) {
    // bind 先于其 message_end 记录到达：进待缺索引（同值幂等 / 不同值拒绝同在场路径）
    const bucket = getPending(sid)
    const existing = bucket.get(durableKey)
    if (existing === piEntryId) return
    if (existing !== undefined) {
      warnConflictOnce(
        sid,
        durableKey,
        `[chat] bind rejected: durableKey=${durableKey} already bound to piEntryId=${existing}, ` +
          `refusing piEntryId=${piEntryId} (sid=${sid}, message not yet materialized)`,
      )
      return
    }
    bucket.set(durableKey, piEntryId)
    return
  }
  backfillPiEntryId(ctx, sid, idx, durableKey, piEntryId)
  dropPending(sid, durableKey)
}

/**
 * `message_end` 应用后的 bind 收敛（两件事）：
 * ① 该消息的 durableKey 缺省（旧版 runtime / 扩展未装）→ warn 一次，不猜；
 * ② 消费先到此消息到达前暂存的 bind（先于 message_end 到达的形态）。
 *
 * @param durableKey 帧携带的 durableKey（`entry.message.taijiMsgId` 的顶层冗余字段）
 */
export function settleBindOnMessageEnd(
  ctx: Pick<MessageEffectContext, 'messages'>,
  sid: string,
  durableKey: string | undefined,
): void {
  if (durableKey === undefined) {
    warnOnce(
      sid,
      `[chat] message_end without durableKey (taijiMsgId) — message left unbound (sid=${sid}); ` +
        'install/upgrade @zhushanwen/pi-host-internals; no timestamp/responseId/content guessing',
    )
    return
  }
  tryApplyPending(ctx, sid, durableKey)
}

/** 清指定 session 的 bind 簿记（待缺索引 + warn 去重集合）。store.disposeSession / LRU 驱逐同点调用。 */
export function clearBindRecordState(sessionId: string): void {
  pendingBinds.delete(sessionId)
  for (const key of [...warnedConflicts]) {
    if (key.startsWith(`${sessionId}\u0000`)) warnedConflicts.delete(key)
  }
  warnedSessions.delete(sessionId)
}

/** 测试专用：清空全部 bind 簿记（跨用例隔离）。 */
export function __clearBindRecordStateForTest(): void {
  pendingBinds.clear()
  warnedSessions.clear()
  warnedConflicts.clear()
}
