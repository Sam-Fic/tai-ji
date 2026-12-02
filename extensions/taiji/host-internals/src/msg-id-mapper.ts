/**
 * Client UUID ↔ user entry ID mapping.
 *
 * taiji appends `<!--taiji:msg:u-<uuid>-->` to RPC prompts. The input hook strips
 * every marker, queues the client UUID together with a digest of the submitted
 * text, and returns the stripped text (what pi persists). After the user message
 * is persisted, the next message_start / turn_end / agent_end hook writes a
 * custom entry that maps the client UUID to the persisted user entry ID.
 *
 * Pending state is a module-level FIFO queue because the input and lifecycle hooks
 * are registered by the same singleton extension instance. pi 1.0.0 prompt() runs
 * the input hook at submit time and only persists queued user entries later, so
 * several markers can be pending at once (steer/followUp while streaming) — a
 * single slot let the last marker overwrite earlier ones and bound every mapping
 * to the wrong entry (prune B4-1/C8-1). Two orderings keep the queue aligned with
 * persistence order:
 * - Capture matches by content digest, not strictly by queue head (prune RV-3):
 *   a queued prompt can legitimately never persist (pi rejects the prompt after
 *   the input hook — no model / no credentials — or taiji cancels a queued entry
 *   and re-submits it under the same id). Strict head binding let one dead head
 *   shift every later mapping by one for the pi process lifetime. The user
 *   message_end hook computes the persisted text digest and captures the nearest
 *   uncaptured queue item with the same digest, so dropped prompts never receive
 *   a binding meant for their successor.
 * - Flush consumes every captured item in queue order instead of halting at an
 *   uncaptured head, so mappings are written in persistence order even when a
 *   ghost sits before resolved items. The leaf-id fallback (hosts without
 *   `getEntries()`) still consumes one queue item per flush.
 * Ghosts (queue items whose digest matched no persisted message) are purged
 * after GHOST_TURN_LIMIT consecutive turn boundaries without a capture, with one
 * warning per purge, so the queue stays memory-bounded.
 */

import type {
  AgentEndEvent,
  ExtensionAPI,
  ExtensionContext,
  InputEvent,
  MessageEndEvent,
  MessageStartEvent,
  TurnEndEvent,
} from '@earendil-works/pi-coding-agent'
import { getLogger } from '@zhushanwen/pi-extension-logger'

const logger = getLogger('taiji-client-msg-id-mapper')

// The sender appends the authoritative marker last, so the last match wins.
const TAG_MATCH = /<!--taiji:msg:(u-[0-9a-fA-F-]{36})-->/
const TAG_STRIP = /<!--taiji:msg:u-[0-9a-fA-F-]{36}-->/g
const ENTRY_TYPE = 'taiji.client-msg-id'
/**
 * 幽灵判定窗（prune RV-3，最小可行值）：合法排队项至多跨越 2 个 turn 边界即被捕获——
 * pi 在同一回合终态成对触发 turn_end 与 agent_end（真机 C8-1 实测：流式期间排队的 prompt
 * 在这两个边界之后才落盘），下一回合的 user message_end 即捕获；连续 3 个边界仍未被任何
 * 落盘 user 消息按摘要命中的条目 = 永不落盘的幽灵（pi 拒绝 prompt / 撤销收回），清除。
 */
const GHOST_TURN_LIMIT = 3

/** 一条待落盘映射：clientUuid 与提交内容摘要在 input（排队时刻）入队，userMessage 由 user message_end 按摘要捕获。 */
interface PendingUserMapping { // oe-exempt:20261201:framework:模块内部队列项，单实现常态
  clientUuid: string
  digest: string
  userMessage?: object
  /** 连续未捕获的 turn 边界数（幽灵判定窗计数，捕获即归零意义——捕获项直接出队）。 */
  unmatchedTurns: number
}

let pendingMappings: PendingUserMapping[] = []

/** FNV-1a 32 位摘要常量（偏移基数 / 素数 / 十六进制基数）：只做同进程内的提交内容比对，不承担跨进程身份。 */
const FNV_OFFSET_BASIS = 0x811c9dc5
const FNV_PRIME = 0x01000193
const HEX_RADIX = 16

function digestOf(text: string): string {
  let hash = FNV_OFFSET_BASIS
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, FNV_PRIME)
  }
  return (hash >>> 0).toString(HEX_RADIX)
}

/** pi user message 的文本形态（content 字符串或 text 块数组串联），供摘要比对。 */
function messageTextOf(message: unknown): string {
  if (typeof message !== 'object' || message === null || !('content' in message)) return ''
  const content = (message as { content: unknown }).content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (typeof block !== 'object' || block === null || !('type' in block)) return undefined
      const shaped = block as { type: unknown; text?: unknown }
      return shaped.type === 'text' && typeof shaped.text === 'string' ? shaped.text : undefined
    })
    .filter((text): text is string => typeof text === 'string')
    .join('')
}

function extractClientUuid(text: string): string | undefined {
  const matches = [...text.matchAll(new RegExp(TAG_MATCH.source, 'g'))]
  return matches[matches.length - 1]?.[1]
}

/** sessionManager 宿主形态：pi 1.0.0 实装带 getEntries（对象身份反查），测试桩可能只有 getLeafId。 */
interface HostSessionManager {
  getEntries?: () => Array<{ id?: string; message?: unknown }>
  getLeafId?: () => string | null
}

/**
 * 从 sessionManager 按对象身份反查 user message 自身的 entry id（C8-1 平台精确信号）；
 * `getEntries()` 不可用（非 pi 宿主 / 测试桩）返回 undefined，调用方退回 leaf 代理。
 */
function resolveUserEntryId(sessionManager: HostSessionManager | undefined, userMessage: object): string | undefined {
  const getEntries = sessionManager?.getEntries
  if (typeof getEntries !== 'function') return undefined
  const hit = getEntries.call(sessionManager).find((entry) => entry.message === userMessage) // PRUNE-C8-1-IDENTITY-GUARD
  return typeof hit?.id === 'string' && hit.id !== '' ? hit.id : undefined
}

/** Test-only reset for the module-level handoff queue. */
export function __resetPendingClientUuidForTest(): void {
  pendingMappings = []
}

/** Test-only introspection for the module-level handoff queue (pending item count). */
export function __pendingClientUuidCountForTest(): number {
  return pendingMappings.length
}

export function registerMsgIdMapper(pi: ExtensionAPI): void {
  pi.on('input', (event: InputEvent) => {
    try {
      if (event.source !== 'rpc') return { action: 'continue' as const }
      const clientUuid = extractClientUuid(event.text)
      if (clientUuid === undefined) return { action: 'continue' as const }
      const submitted = event.text.replace(TAG_STRIP, '').trimEnd()
      pendingMappings.push({ clientUuid, digest: digestOf(submitted), unmatchedTurns: 0 }) // PRUNE-B4-1-QUEUE-GUARD
      return { action: 'transform' as const, text: submitted }
    } catch (error) {
      logger.error('input hook error', { detail: String(error) })
      return undefined
    }
  })

  pi.on('message_end', (event: MessageEndEvent) => {
    try {
      if (event.message.role !== 'user') return undefined
      const message = event.message as unknown
      if (typeof message !== 'object' || message === null) return undefined
      // FIFO 对齐（prune RV-3）：按落盘内容摘要匹配最近的未捕获队列项（不严格限队头）——
      // 永不落盘的排队项（pi 拒绝 prompt / 撤销收回）不再把后继消息的绑定整体错一位；
      // 摘要不命中（无标记消息、本地图形界输入等）不捕获、不占用队列项，直接忽略。
      const digest = digestOf(messageTextOf(message))
      const slot = pendingMappings.find((item) => item.userMessage === undefined && item.digest === digest) // PRUNE4-RV3-DIGEST-MATCH
      if (slot !== undefined) slot.userMessage = message
    } catch (error) {
      logger.error('message_end hook error', { detail: String(error) })
    }
    return undefined
  })

  const flush = (ctx: ExtensionContext, turnBoundary: boolean): void => {
    try {
      const sessionManager = (ctx as { sessionManager: HostSessionManager | undefined }).sessionManager
      // 幽灵清除（prune RV-3）：turn 边界推进未捕获条目的等待计数，连续 GHOST_TURN_LIMIT
      // 个 turn 边界无捕获 = 永不落盘的幽灵（pi 拒绝 prompt / 撤销收回的条目），整批清除
      // 并 warn 一次；捕获随消息落盘发生，合法排队项至多跨 1 个 turn 边界，永不误清。
      if (turnBoundary) { // PRUNE4-RV3-GHOST-PURGE
        let purged = 0
        pendingMappings = pendingMappings.filter((item) => {
          if (item.userMessage !== undefined) return true
          item.unmatchedTurns += 1
          if (item.unmatchedTurns >= GHOST_TURN_LIMIT) {
            purged += 1
            return false
          }
          return true
        })
        if (purged > 0) {
          logger.warn('purged ghost pending mappings that never matched a persisted user message', {
            detail: `count=${purged} ghostTurnLimit=${GHOST_TURN_LIMIT}`,
          })
        }
      }
      // 按队列序消费**已捕获**项：未捕获项（含队头幽灵）不再阻塞后继已落盘消息的映射写入；
      // 已捕获项之间保持队列序 = 落盘序（捕获按落盘顺序发生）。已捕获但身份反查尚未出结果
      // （entry 尚未可见）时停止，保持已捕获段「落盘顺序 = 写入顺序」。写入成功才出队
      // （appendEntry 抛错 / 身份未出都保留 pending，下一钩子幂等重试）。leaf 代理一次 flush
      // 至多消费一项（getLeafId 只能指名一个 entry），身份反查可连续消费多项。
      while (pendingMappings.length > 0) {
        const index = pendingMappings.findIndex((item) => item.userMessage !== undefined)
        if (index < 0) break
        const item = pendingMappings[index]!
        // 精确信号优先（对象身份反查）；宿主不带 getEntries（测试桩 / 非 pi 宿主）才退回
        // leaf 代理。
        const identityId = resolveUserEntryId(sessionManager, item.userMessage!)
        const userEntryId = identityId
          ?? (typeof sessionManager?.getEntries !== 'function' ? sessionManager?.getLeafId?.() ?? undefined : undefined)
        if (!userEntryId) break
        pi.appendEntry(ENTRY_TYPE, {
          clientUuid: item.clientUuid,
          userEntryId,
        })
        pendingMappings.splice(index, 1)
        if (identityId === undefined) break
      }
    } catch (error) {
      logger.error('flush error', { detail: String(error) })
    }
  }

  pi.on('message_start', (_event: MessageStartEvent, ctx: ExtensionContext) => flush(ctx, false))
  pi.on('turn_end', (_event: TurnEndEvent, ctx: ExtensionContext) => flush(ctx, true))
  pi.on('agent_end', (_event: AgentEndEvent, ctx: ExtensionContext) => flush(ctx, true))
}
