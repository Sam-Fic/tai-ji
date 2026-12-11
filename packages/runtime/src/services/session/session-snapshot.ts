import type { ServerMessageMap } from '@taiji/shared'
import type { ChatLogSnapshotView } from '../ports/session-chat-log.js'

/** history reply、subscribe 快照与 session.snapshot 推送共用的装配单点。 */
export function buildSessionSnapshotReply(
  sessionId: string,
  cut: ChatLogSnapshotView,
): ServerMessageMap['session.history'] {
  return {
    sessionId,
    messages: cut.messages,
    // [chat-flow-v2 M3] 模型切换行基线随快照透传（core 置 st.lastModel，确认路径出行判据）
    ...(cut.lastModel !== undefined && { lastModel: cut.lastModel }),
    truncated: cut.truncated,
    loadedTurns: cut.loadedTurns,
    totalTurnsEstimate: cut.totalTurnsEstimate,
    watermark: cut.watermark,
    pathVersion: cut.pathVersion,
    leafEntryId: cut.leafEntryId,
    windowStartOrdinal: cut.windowStartOrdinal,
    inflight: cut.inflight,
    pending: cut.pending,
    notices: cut.notices,
    noticeDiagnostics: cut.noticeDiagnostics,
    fileChanges: cut.fileChanges,
  }
}
