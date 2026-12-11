/** F-C9：离线快照与激活后的序号订阅幂等。 */
import { readFileSync } from 'node:fs'
import { configureRouteInbound, type InboundEffects, type TransportPorts } from '../../src/coordination/route-inbound'
import { getSubscriptionState, resetSubscriptionStates, subscribeSessionFromOrdinal } from '../../src/coordination/subscription-state'
import {
  assertEqual,
  assertTrue,
  assistantEntry,
  fail,
  makeStore,
  markers,
  snapshotMessages,
  userEntry,
} from './_lib.mts'

const SID = 'probe-filelog-c9'
const PATH_VERSION = { instance: 'probe-runtime-c9', n: 0 }

function main(): void {
  resetSubscriptionStates()
  const { store, dispose } = makeStore()
  try {
    const entries = [userEntry('f-u9', 'offline', 1_700_000_300_000), assistantEntry('f-a9', { text: 'answer', timestamp: 1_700_000_300_500 })]
    store.applySnapshot(SID, {
      messages: snapshotMessages(entries),
      watermark: 1,
      pathVersion: PATH_VERSION,
      leafEntryId: 'f-a9',
      windowStartOrdinal: 0,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
      pending: [],
      notices: [],
      fileChanges: [],
    })
    assertEqual(store.getMessages(SID).length, 2, 'offline snapshot hydrates file messages')
    assertTrue(!store.isGenerating(SID), 'offline snapshot is known-empty')

    const reply = {
      snapshot: [],
      stateSnapshot: [],
      lastSeq: 0,
      entries: [{ ordinal: 1, entryId: 'f-a9', key: 'a-live-9', entry: entries[1]! }],
      watermark: 1,
      pathVersion: PATH_VERSION,
      leafEntryId: 'f-a9',
      inflight: { state: 'known-empty' as const, openMessages: [], blocks: [], tools: [] },
      pending: [],
      notices: [],
      fileChanges: [],
    }
    const ports: TransportPorts = {
      pending: { resolve: () => {}, reject: () => {}, rejectAll: () => {}, has: () => false, resolveEnvelope: () => {} },
      events: {
        dispatchSession: (sid, message) => store.applyMessageEvent(sid, message),
        dispatchGlobal: () => {},
        dispatchCrossSession: () => {},
      },
      subscribe: async () => reply,
      subscribeByOrdinal: async () => reply,
    }
    configureRouteInbound(ports, {} satisfies InboundEffects)
    return subscribeSessionFromOrdinal(SID, 1).then(() => {
      assertEqual(store.getMessages(SID).length, 2, 'activation subscribe replay is idempotent')
      assertEqual(getSubscriptionState(SID)?.lastOrdinal, 1, 'ordinal subscription records W')
      const handler = readFileSync(new URL('../../../runtime/src/transport/session-message-handler.ts', import.meta.url), 'utf8')
      const verifyAt = handler.indexOf('private verifyLeafAfterReply')
      const portDelegate = handler.indexOf('chatLog?.verifyLeafAfterReply?.(', verifyAt)
      assertTrue(verifyAt >= 0 && portDelegate > verifyAt, 'handler delegates verifyLeafAfterReply to chatLog port')
      const fileLogService = readFileSync(new URL('../../../runtime/src/services/session/file-log-service.ts', import.meta.url), 'utf8')
      const svcVerifyAt = fileLogService.indexOf('verifyLeafAfterReply(')
      const activeGuard = fileLogService.indexOf('isActiveSession?.(sessionId) !== true', svcVerifyAt)
      const leafVerify = fileLogService.indexOf('verifySessionLeafAfterReply(', svcVerifyAt)
      assertTrue(svcVerifyAt >= 0 && activeGuard > svcVerifyAt && leafVerify > activeGuard, 'offline path returns before get_entries')
      markers('OFFLINE_SNAPSHOT_OK')
    }).catch((error: unknown) => {
      fail(`unexpected error: ${error instanceof Error ? error.message : String(error)}`)
    }).finally(() => {
      dispose()
      resetSubscriptionStates()
    })
  } catch (error) {
    dispose()
    resetSubscriptionStates()
    fail(`unexpected error: ${error instanceof Error ? error.message : String(error)}`)
  }
}

void main()
