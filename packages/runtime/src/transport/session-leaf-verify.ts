import type { ServerMessage } from '@taiji/shared'
import type { ChatLogSnapshotView, SessionChatLogPort } from '../services/ports/session-chat-log.js'
import { buildSessionSnapshotReply } from './session-snapshot.js'

export interface SessionLeafVerifyDeps { // oe-exempt:20261202:framework:快照核对依赖契约，单实现常态
  chatLog: SessionChatLogPort
  /** 触发请求的窗口参数（filelog F-12）：导航重建的推送快照沿用同一窗口，防默认窗口缩回覆盖请求窗口。 */
  window?: { limitTurns?: number; maxBytes?: number }
  getPiEntries(sessionId: string, since?: string): Promise<{ entries: unknown[]; leafId: string | null } | undefined>
  publish(sessionId: string, frame: ServerMessage): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fileTailIsAncestor(fileLeaf: string | undefined, leafId: string | null, entries: readonly unknown[]): boolean {
  if (leafId === (fileLeaf ?? null)) return true
  if (leafId === null || fileLeaf === undefined) return false
  const byId = new Map<string, Record<string, unknown>>()
  for (const entry of entries) {
    if (!isRecord(entry) || typeof entry['id'] !== 'string') continue
    byId.set(entry['id'], entry)
  }
  const seen = new Set<string>()
  let current: string | null = leafId
  while (current !== null && !seen.has(current)) {
    if (current === fileLeaf) return true
    seen.add(current)
    const entry = byId.get(current)
    current = entry !== undefined && typeof entry['parentId'] === 'string' ? entry['parentId'] : null
  }
  return false
}

function isEntryNotFound(error: unknown): boolean {
  return error instanceof Error && error.message.includes('Entry not found')
}

/**
 * 同步 reply 之后的异步核对段。只读活跃 pi，不 ensureActive；
 * 文件在回复后继续增长属于良性竞争，只有 pi leaf 明确导航才翻转路径并广播新快照。
 */
export async function verifySessionLeafAfterReply(
  sessionId: string,
  cut: ChatLogSnapshotView,
  deps: SessionLeafVerifyDeps,
): Promise<void> {
  if (cut.pathVersion === undefined) return
  const fileLeaf = cut.leafEntryId ?? undefined
  const lastPiEntryId = deps.chatLog.lastPiEntryId?.(sessionId)
  let result: { entries: unknown[]; leafId: string | null } | undefined
  try {
    result = await deps.getPiEntries(sessionId, fileLeaf)
  } catch (error) {
    if (!isEntryNotFound(error) || lastPiEntryId === undefined || lastPiEntryId === fileLeaf) {
      console.warn('[chat-log] leaf verification failed; synchronous snapshot retained', { sessionId, error })
      return
    }
    try {
      result = await deps.getPiEntries(sessionId, lastPiEntryId)
    } catch (retryError) {
      console.warn('[chat-log] leaf verification retry failed; synchronous snapshot retained', { sessionId, error: retryError })
      return
    }
  }
  if (result === undefined) return
  const latestEntryId = result.entries.at(-1)
  if (latestEntryId !== undefined && typeof latestEntryId === 'object' && latestEntryId !== null
    && typeof (latestEntryId as Record<string, unknown>)['id'] === 'string') {
    deps.chatLog.notePiEntryId?.(sessionId, (latestEntryId as Record<string, unknown>)['id'] as string)
  }
  if (fileTailIsAncestor(fileLeaf, result.leafId, result.entries)) return
  const current = deps.chatLog.pathVersion?.(sessionId)
  if (current !== undefined && (current.instance !== cut.pathVersion.instance || current.n !== cut.pathVersion.n)) return
  deps.chatLog.bumpPathVersion?.(sessionId)
  const rebuilt = deps.chatLog.snapshot(sessionId, {
    leafEntryId: result.leafId,
    ...(deps.window?.limitTurns !== undefined ? { limitTurns: deps.window.limitTurns } : {}),
    ...(deps.window?.maxBytes !== undefined ? { maxBytes: deps.window.maxBytes } : {}),
    includeOversizeBodies: false,
    checkIdentity: false,
  })
  if (rebuilt === undefined) return
  deps.publish(sessionId, {
    type: 'session.snapshot',
    payload: buildSessionSnapshotReply(sessionId, rebuilt),
  })
}
