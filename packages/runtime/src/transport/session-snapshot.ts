import type { ServerMessageMap } from '@taiji/shared'
import type { ChatLogSnapshotView } from '../services/ports/session-chat-log.js'

/** history reply、subscribe 快照与 session.snapshot 推送共用的装配单点。 */
export function buildSessionSnapshotReply(
  sessionId: string,
  cut: ChatLogSnapshotView,
): ServerMessageMap['session.history'] {
  return {
    sessionId,
    messages: cut.messages,
    truncated: cut.truncated,
    loadedTurns: cut.loadedTurns,
    totalTurnsEstimate: cut.totalTurnsEstimate,
    epoch: cut.epoch,
    watermark: cut.watermark,
    pathVersion: cut.pathVersion,
    leafEntryId: cut.leafEntryId,
    windowStartOrdinal: cut.windowStartOrdinal,
    anchorEntryId: cut.anchorEntryId,
    inflight: cut.inflight,
    pending: cut.pending,
    notices: cut.notices,
    noticeDiagnostics: cut.noticeDiagnostics,
    fileChanges: cut.fileChanges,
  }
}
