import type { ServerMessage } from '@taiji/shared'
import type { ChatLogSnapshotView, SessionChatLogPort } from '../services/ports/session-chat-log.js'
import { buildSessionSnapshotReply } from './session-snapshot.js'

export interface SessionLeafVerifyDeps { // oe-exempt:20261202:framework:快照核对依赖契约，单实现常态
  chatLog: SessionChatLogPort
  getPiEntries(sessionId: string, since?: string): Promise<{ entries: unknown[]; leafId: string | null } | undefined>
  publish(sessionId: string, frame: ServerMessage): void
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
  if (result.entries.length > 0 || result.leafId === cut.leafEntryId) return
  const current = deps.chatLog.pathVersion?.(sessionId)
  if (current !== undefined && (current.instance !== cut.pathVersion.instance || current.n !== cut.pathVersion.n)) return
  if (result.leafId === null) {
    console.warn('[chat-log] pi leaf is empty while file tail exists; synchronous snapshot retained', { sessionId })
    return
  }
  deps.chatLog.bumpPathVersion?.(sessionId)
  const rebuilt = deps.chatLog.snapshot(sessionId, { leafEntryId: result.leafId })
  if (rebuilt === undefined) return
  deps.publish(sessionId, {
    type: 'session.snapshot',
    payload: buildSessionSnapshotReply(sessionId, rebuilt),
  })
}
