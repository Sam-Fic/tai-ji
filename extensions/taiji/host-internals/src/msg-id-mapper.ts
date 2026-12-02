/**
 * Client UUID ↔ user entry ID mapping.
 *
 * taiji appends `<!--taiji:msg:u-<uuid>-->` to RPC prompts. The input hook strips
 * every marker and queues the client UUID. After the user message is persisted,
 * the next message_start / turn_end / agent_end hook writes a custom entry that
 * maps the client UUID to the persisted user entry ID.
 *
 * Pending state is a module-level FIFO queue because the input and lifecycle hooks
 * are registered by the same singleton extension instance. pi 1.0.0 prompt() runs
 * the input hook at submit time and only persists queued user entries later, so
 * several markers can be pending at once (steer/followUp while streaming) — a
 * single slot let the last marker overwrite earlier ones and bound every mapping
 * to the wrong entry (prune B4-1/C8-1). The queue consumes in persistence order:
 * the user message_end hook captures the message object, and each flush resolves
 * that exact object against `sessionManager.getEntries()` by object identity —
 * the precise platform signal — instead of the `getLeafId()` proxy (which only
 * points at "whatever happens to be the leaf right now"). The leaf id remains a
 * fallback solely for hosts without `getEntries()`, consumed one queue item per
 * flush so queue order still aligns with persistence order.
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

/** 一条待落盘映射：clientUuid 在 input（排队时刻）入队，userMessage 由 user message_end 捕获。 */
interface PendingUserMapping { // oe-exempt:20261201:framework:模块内部队列项，单实现常态
  clientUuid: string
  userMessage?: object
}

let pendingMappings: PendingUserMapping[] = []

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

export function registerMsgIdMapper(pi: ExtensionAPI): void {
  pi.on('input', (event: InputEvent) => {
    try {
      if (event.source !== 'rpc') return { action: 'continue' as const }
      const clientUuid = extractClientUuid(event.text)
      if (clientUuid === undefined) return { action: 'continue' as const }
      pendingMappings.push({ clientUuid }) // PRUNE-B4-1-QUEUE-GUARD
      return { action: 'transform' as const, text: event.text.replace(TAG_STRIP, '').trimEnd() }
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
      // FIFO 对齐：消息对象按落盘顺序补到第一个还没有 userMessage 的队列项上；
      // 无标记消息（本地图形界输入等）不入队，也没有空闲项可补，直接忽略。
      const slot = pendingMappings.find((item) => item.userMessage === undefined)
      if (slot !== undefined) slot.userMessage = message
    } catch (error) {
      logger.error('message_end hook error', { detail: String(error) })
    }
    return undefined
  })

  const flush = (ctx: ExtensionContext): void => {
    try {
      const sessionManager = (ctx as { sessionManager?: HostSessionManager }).sessionManager
      // 按队列序消费：队头无法解析（消息未捕获 / entry 尚未落盘）时停止，保持
      // 「user entry 落盘顺序 = 映射写入顺序」；已解析的项逐条弹出。leaf 代理一次
      // flush 至多消费一项（getLeafId 只能指名一个 entry），身份反查可连续消费多项。
      while (pendingMappings.length > 0) {
        const item = pendingMappings[0]!
        if (item.userMessage === undefined) break
        // 精确信号优先（对象身份反查）；宿主不带 getEntries（测试桩 / 非 pi 宿主）才退回
        // leaf 代理。
        const identityId = resolveUserEntryId(sessionManager, item.userMessage)
        const userEntryId = identityId
          ?? (typeof sessionManager?.getEntries !== 'function' ? sessionManager?.getLeafId?.() ?? undefined : undefined)
        if (!userEntryId) break
        pi.appendEntry(ENTRY_TYPE, {
          clientUuid: item.clientUuid,
          userEntryId,
        })
        pendingMappings.shift()
        if (identityId === undefined) break
      }
    } catch (error) {
      logger.error('flush error', { detail: String(error) })
    }
  }

  pi.on('message_start', (_event: MessageStartEvent, ctx: ExtensionContext) => flush(ctx))
  pi.on('turn_end', (_event: TurnEndEvent, ctx: ExtensionContext) => flush(ctx))
  pi.on('agent_end', (_event: AgentEndEvent, ctx: ExtensionContext) => flush(ctx))
}
