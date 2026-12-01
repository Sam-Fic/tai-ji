/** F-S2：LRU 驱逐后按旧 W 重订阅，并验证退订 RPC。 */
import { readFileSync } from 'node:fs'
import { configureRouteInbound, type InboundEffects, type TransportPorts } from '../../src/coordination/route-inbound'
import { getSubscriptionState, resetSubscriptionStates, subscribeSessionFromOrdinal } from '../../src/coordination/subscription-state'
import { evictLruWithUnsubscribe } from '../../src/domain/chat/useChat'
import { _resetLruForTest, setLruMaxSessions } from '../../src/domain/chat/lru'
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

const SID = 'probe-filelog-s2'
const PATH_VERSION = { instance: 'probe-runtime-s2', n: 0 }
let unsubscribed = 0

function snapshot(entries: Parameters<typeof snapshotMessages>[0], watermark: number) {
  return {
    messages: snapshotMessages(entries), watermark, pathVersion: PATH_VERSION,
    leafEntryId: entries.at(-1)?.id ?? null, windowStartOrdinal: 0,
    inflight: { state: 'known-empty' as const, openMessages: [], blocks: [], tools: [] },
    pending: [], notices: [], fileChanges: [],
  }
}

function main(): void {
  resetSubscriptionStates()
  _resetLruForTest()
  setLruMaxSessions(1)
  const { store, dispose } = makeStore()
  try {
    const entries = [userEntry('f-u-s2', 'q', 1_700_000_500_000), assistantEntry('f-a-s2', { text: 'a', timestamp: 1_700_000_500_500 })]
    store.applySnapshot(SID, snapshot(entries, 1))
    const beforeEvict = store.getFileLogWatermark(SID)!
    store.applySnapshot('newer-session', snapshot([], -1))
    store.touchLru(SID)
    store.touchLru('newer-session')
    evictLruWithUnsubscribe(store, { unsubscribe: async () => { unsubscribed += 1 } })
    assertEqual(unsubscribed, 1, 'LRU eviction issues session.unsubscribe RPC')
    assertTrue(!store.testInternals._foldStatesForTest.has(SID), 'LRU eviction destroys fold state')
    store.hydrate(SID, snapshotMessages(entries), undefined, snapshot(entries, beforeEvict))

    const requested: Array<number | undefined> = []
    const ports: TransportPorts = {
      pending: { resolve: () => {}, reject: () => {}, rejectAll: () => {}, has: () => false, resolveEnvelope: () => {} },
      events: {
        dispatchSession: (sid, message) => store.applyMessageEvent(sid, message),
        dispatchGlobal: () => {},
        dispatchCrossSession: () => {},
      },
      subscribe: async () => ({ snapshot: [], stateSnapshot: [], lastSeq: 0, entries: [], watermark: beforeEvict, pathVersion: PATH_VERSION, inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] }, pending: [], notices: [], fileChanges: [] }),
      subscribeByOrdinal: async (_sid, fromOrdinal) => {
        requested.push(fromOrdinal)
        return {
          snapshot: [], stateSnapshot: [], lastSeq: 0,
          entries: [{ ordinal: 1, entryId: 'f-a-s2', key: 'a-s2', entry: entries[1]! }],
          watermark: beforeEvict, pathVersion: PATH_VERSION, leafEntryId: 'f-a-s2',
          inflight: { state: 'known-empty' as const, openMessages: [], blocks: [], tools: [] }, pending: [], notices: [], fileChanges: [],
        }
      },
    }
    configureRouteInbound(ports, {} satisfies InboundEffects)
    return subscribeSessionFromOrdinal(SID, beforeEvict).then(() => {
      assertEqual(requested.length, 1, 'one ordinal resubscribe request')
      assertEqual(requested[0], beforeEvict, 'resubscribe fromOrdinal equals pre-eviction W')
      assertEqual(store.getMessages(SID).length, 2, 'rehydrated projection equals reference after resubscribe')
      assertEqual(getSubscriptionState(SID)?.lastOrdinal, beforeEvict, 'resubscribe keeps pre-eviction W')
      const useChatSource = readFileSync(new URL('../../src/domain/chat/useChat.ts', import.meta.url), 'utf8')
      assertTrue(useChatSource.includes('deps.unsubscribe(sid)'), 'unsubscribe RPC call is wired')
      markers('LRU_RESUBSCRIBE_OK')
    }).catch((error: unknown) => {
      fail(`unexpected error: ${error instanceof Error ? error.message : String(error)}`)
    }).finally(() => {
      dispose()
      setLruMaxSessions(null)
      _resetLruForTest()
      resetSubscriptionStates()
    })
  } catch (error) {
    dispose()
    setLruMaxSessions(null)
    _resetLruForTest()
    resetSubscriptionStates()
    fail(`unexpected error: ${error instanceof Error ? error.message : String(error)}`)
  }
}

void main()
