/** F-C10：在途三态与 reattach 窗口单一降级。 */
import { verifySessionLeafAfterReply } from '../../../runtime/src/services/session/session-leaf-verify.js'
import {
  assertEqual,
  assertTrue,
  assistantEntry,
  endWithOrdinal,
  fail,
  hint,
  makeStore,
  markers,
  snapshotMessages,
  userEntry,
} from './_lib.mts'

const SID = 'probe-filelog-c10'
const PATH_VERSION = { instance: 'probe-runtime-c10', n: 0 }

function main(): void {
  const { store, dispose } = makeStore()
  try {
    const user = userEntry('f-u10', 'q', 1_700_000_400_000)
    store.applySnapshot(SID, {
      messages: snapshotMessages([user]), watermark: 0, pathVersion: PATH_VERSION, leafEntryId: 'f-u10', windowStartOrdinal: 0,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] }, pending: [], notices: [], fileChanges: [],
    })
    store.applyRecord(SID, hint(SID, 'message.message_start', { key: 'a-local', role: 'assistant' }))
    store.applyRecord(SID, hint(SID, 'message.delta_batch', { deltas: [{ key: 'a-local', contentIndex: 0, type: 'text', from: 0, text: 'local-inflight' }] }))
    store.applySnapshot(SID, {
      messages: snapshotMessages([user]), watermark: 0, pathVersion: PATH_VERSION, leafEntryId: 'f-u10', windowStartOrdinal: 0,
      inflight: { state: 'unknown', openMessages: [], blocks: [], tools: [] }, pending: [], notices: [], fileChanges: [],
    })
    assertEqual(store.getMessages(SID).find((message) => message.id === 'a-local')?.content, 'local-inflight', 'unknown snapshot preserves local inflight')
    assertTrue(store.isGenerating(SID), 'unknown snapshot does not reset turnInFlight')
    const assistant = assistantEntry('f-a10', { text: 'authoritative', timestamp: 1_700_000_400_500 })
    store.applyRecord(SID, endWithOrdinal(SID, 1, 'f-a10', 'a-local', assistant))
    assertEqual(store.getMessages(SID).filter((message) => message.id === 'a-local').length, 1, 'confirmation replaces preserved inflight without duplicate')
    assertEqual(store.getMessages(SID).find((message) => message.id === 'a-local')?.content, 'authoritative', 'confirmation installs authoritative content')
    store.applyRecord(SID, hint(SID, 'message.turn_complete', { key: 'turn-10', reason: 'stop' }))

    store.applyRecord(SID, hint(SID, 'message.message_start', { key: 'a-clear', role: 'assistant' }))
    store.applySnapshot(SID, {
      messages: snapshotMessages([user, assistant]), watermark: 1, pathVersion: PATH_VERSION, leafEntryId: 'f-a10', windowStartOrdinal: 0,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] }, pending: [], notices: [], fileChanges: [],
    })
    assertTrue(!store.getMessages(SID).some((message) => message.id === 'a-clear'), 'known-empty clears local inflight')
    assertTrue(!store.isGenerating(SID), 'known-empty resets turnInFlight')

    store.applySnapshot(SID, {
      messages: snapshotMessages([user, assistant]), watermark: 1, pathVersion: PATH_VERSION, leafEntryId: 'f-a10', windowStartOrdinal: 0,
      inflight: { state: 'known-present', openMessages: [{ key: 'a-zero', role: 'assistant' }], blocks: [], tools: [] }, pending: [], notices: [], fileChanges: [],
    })
    const zero = store.getMessages(SID).find((message) => message.id === 'a-zero')
    assertTrue(zero !== undefined, 'known-present zero-block placeholder exists')
    assertEqual(zero?.content, '', 'zero-block placeholder keeps empty content')
    assertEqual(zero?.status, 'streaming', 'zero-block placeholder stays streaming')

    const before = JSON.stringify(store.getMessages(SID))
    const originalWarn = console.warn
    const warnings: unknown[][] = []
    console.warn = (...args: unknown[]) => { warnings.push(args) }
    return verifySessionLeafAfterReply(SID, {
      sessionId: SID,
      messages: snapshotMessages([user, assistant]),
      truncated: false,
      loadedTurns: 1,
      totalTurnsEstimate: 1,
      watermark: 1,
      pathVersion: PATH_VERSION,
      leafEntryId: 'f-a10',
      windowStartOrdinal: 0,
      anchorEntryId: null,
      anchorSeq: 0,
      inflight: { state: 'unknown', openMessages: [], blocks: [], tools: [] },
      pending: [],
      notices: [],
      noticeDiagnostics: { droppedCount: 0, droppedBytes: 0, budgetBytes: 0 },
      fileChanges: [],
    }, {
      chatLog: {
        snapshot: () => undefined,
        recordsSince: () => [],
        dump: () => ({ sessionId: SID, watermark: 1 }),
        pathVersion: () => PATH_VERSION,
      },
      getPiEntries: async () => { throw new Error('reattach window') },
      publish: () => { throw new Error('must not publish') },
    }).then(() => {
      console.warn = originalWarn
      equalWarnings(warnings)
      assertEqual(JSON.stringify(store.getMessages(SID)), before, 'failed leaf verification leaves synchronous snapshot untouched')
      assertEqual(store.testInternals._foldStatesForTest.get(SID)?.pathVersion?.instance, PATH_VERSION.instance, 'current instance owns pathVersion')
      markers('INFLIGHT_TRISTATE_OK')
    }).catch((error: unknown) => {
      console.warn = originalWarn
      fail(`unexpected error: ${error instanceof Error ? error.message : String(error)}`)
    }).finally(() => {
      dispose()
    })
  } catch (error) {
    dispose()
    fail(`unexpected error: ${error instanceof Error ? error.message : String(error)}`)
  }
}

function equalWarnings(warnings: unknown[][]): void {
  assertEqual(warnings.length, 1, 'reattach failure warns once')
}

void main()
