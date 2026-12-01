/** F-C2：序号确认回放与陈旧增量交错，正文保持单份。 */
import { configureRouteInbound } from '../../src/coordination/route-inbound'
import type { InboundEffects, TransportPorts } from '../../src/coordination/route-inbound'
import { getSubscriptionState, subscribeSessionFromOrdinal } from '../../src/coordination/subscription-state'
import type { ServerMessage, ServerMessageMap } from '@taiji/shared'
import {
  assertEqual,
  assistantEntry,
  confirmation,
  drainMicrotasks,
  fail,
  hint,
  makeStore,
  markers,
  userEntry,
} from './_lib.mts'

const SID = 'probe-filelog-c2'
const KEY = 'a-live-abc'
const TEXT = 'ABC'
const PATH_VERSION = { instance: 'probe-runtime-c2', n: 0 }

function fakeSubscribeByOrdinal(): Promise<ServerMessageMap['session.subscribe']> {
  const entry = assistantEntry('f-a-abc', { text: TEXT, timestamp: 1_700_000_010_000 })
  return Promise.resolve({
    snapshot: [],
    stateSnapshot: [],
    lastSeq: 0,
    entries: [{ ordinal: 1, entryId: 'f-a-abc', key: KEY, entry }],
    watermark: 1,
    pathVersion: PATH_VERSION,
    leafEntryId: 'f-a-abc',
    inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
    pending: [],
    notices: [],
    fileChanges: [],
  })
}

async function main(): Promise<void> {
  const { store, dispose } = makeStore()
  try {
    const ports: TransportPorts = {
      pending: {
        resolve: () => {},
        reject: () => {},
        rejectAll: () => {},
        has: () => false,
        resolveEnvelope: () => {},
      },
      events: {
        dispatchSession: (sid, message) => store.applyMessageEvent(sid, message),
        dispatchGlobal: () => {},
        dispatchCrossSession: () => {},
      },
      subscribe: fakeSubscribeByOrdinal,
      subscribeByOrdinal: fakeSubscribeByOrdinal,
    }
    const effects: InboundEffects = {}
    const dispatch = configureRouteInbound(ports, effects)

    dispatch(confirmation(SID, 0, 'f-u0', 'u-live-0', userEntry('f-u0', 'seed')))
    dispatch(hint(SID, 'message.message_start', { key: KEY, role: 'assistant' }))
    dispatch(hint(SID, 'message.delta_batch', {
      deltas: [{ key: KEY, contentIndex: 0, type: 'text', from: 0, text: TEXT }],
    }))
    assertEqual(store.getMessages(SID).filter((message) => message.id === KEY).length, 1, 'file-log mode stays sticky before first snapshot')

    store.applySnapshot(SID, {
      messages: [],
      watermark: 0,
      pathVersion: PATH_VERSION,
      leafEntryId: null,
      windowStartOrdinal: 0,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
      pending: [],
      notices: [],
      fileChanges: [],
    })
    dispatch(hint(SID, 'message.message_start', { key: KEY, role: 'assistant' }))
    dispatch(hint(SID, 'message.delta_batch', {
      deltas: [{ key: KEY, contentIndex: 0, type: 'text', from: 0, text: TEXT }],
    }))

    await subscribeSessionFromOrdinal(SID, 0)
    await drainMicrotasks()

    const entry = assistantEntry('f-a-abc', { text: TEXT, timestamp: 1_700_000_010_000 })
    const duplicate = confirmation(SID, 1, 'f-a-abc', KEY, entry)
    dispatch(duplicate)
    dispatch(duplicate)
    dispatch(duplicate)
    dispatch(hint(SID, 'message.delta_batch', {
      deltas: [{ key: KEY, contentIndex: 0, type: 'text', from: 3, text: TEXT }],
    }))

    const messages = store.getMessages(SID)
    assertEqual(messages.length, 1, 'assistant count')
    assertEqual(messages[0]?.content, TEXT, 'authoritative text')
    assertEqual(messages[0]?.status, 'complete', 'confirmed status')
    assertEqual(store.testInternals._foldStatesForTest.get(SID)?.watermark, 1, 'watermark')
    assertEqual(getSubscriptionState(SID)?.lastOrdinal, 1, 'live ordinal advances reconnect watermark')
    markers('TEXT_ABC')
  } catch (error) {
    fail(`unexpected error: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    dispose()
  }
}

void main()
