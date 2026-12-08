/** F-C6：provider identity 缺口与工具直发 user 的确认路径。 */
import { replayEntries } from '../../src/domain/chat/apply-entry'
import {
  assertEqual,
  assertTrue,
  assistantEntry,
  confirmation,
  endWithOrdinal,
  fail,
  hint,
  makeStore,
  markers,
  normalizeProjection,
  userEntry,
} from './_lib.mts'

const SID = 'probe-filelog-c6'
const PATH_VERSION = { instance: 'probe-runtime-c6', n: 0 }

function snapshot(entries: Parameters<typeof replayEntries>[0], watermark: number) {
  return {
    messages: replayEntries([...entries]).messages.map((message, index) => ({ ...message, ordinal: index })),
    watermark,
    pathVersion: PATH_VERSION,
    leafEntryId: entries.at(-1)?.id ?? null,
    windowStartOrdinal: 0,
    inflight: { state: 'known-empty' as const, openMessages: [], blocks: [], tools: [] },
    pending: [],
    notices: [],
    fileChanges: [],
  }
}

function main(): void {
  const { store, dispose } = makeStore()
  try {
    const user = userEntry('f-u6', 'question', 1_700_000_100_000)
    const noIdentity = assistantEntry('f-a6-no-id', { text: 'no-response-id', timestamp: 1_700_000_100_500 })
    store.applyRecord(SID, confirmation(SID, 0, 'f-u6', 'u-live-6', user))
    store.applyRecord(SID, hint(SID, 'message.message_start', { key: 'a-no-id', role: 'assistant' }))
    store.applyRecord(SID, endWithOrdinal(SID, 1, 'f-a6-no-id', 'a-no-id', noIdentity))
    store.applyRecord(SID, hint(SID, 'message.turn_complete', { key: 'turn-1', reason: 'stop' }))

    const endOnly = assistantEntry('f-a6-end-id', { text: 'end-has-identity', timestamp: 1_700_000_101_000 })
    store.applyRecord(SID, hint(SID, 'message.message_start', { key: 'a-end-id', role: 'assistant' }))
    store.applyRecord(SID, endWithOrdinal(SID, 2, 'f-a6-end-id', 'a-end-id', endOnly))
    store.applyRecord(SID, hint(SID, 'message.turn_complete', { key: 'turn-2', reason: 'stop' }))

    const errorEntry = assistantEntry('f-a6-error', {
      text: 'provider failed',
      stopReason: 'error',
      errorMessage: 'provider identity missing',
      timestamp: 1_700_000_101_500,
    })
    store.applyRecord(SID, hint(SID, 'message.message_start', { key: 'a-error', role: 'assistant' }))
    store.applyRecord(SID, endWithOrdinal(SID, 3, 'f-a6-error', 'a-error', errorEntry))
    store.applyRecord(SID, hint(SID, 'message.turn_complete', { key: 'turn-3', reason: 'error' }))

    const entries = [user, noIdentity, endOnly, errorEntry]
    assertEqual(JSON.stringify(normalizeProjection(store.getMessages(SID))), JSON.stringify(normalizeProjection(replayEntries(entries).messages)), 'identity-gap projection equals file replay')
    const errorMessage = store.getMessages(SID).find((message) => message.id === 'a-error')
    assertEqual(errorMessage?.status, 'error', 'error assistant renders as error bubble')
    assertTrue(!store.isGenerating(SID), 'error turn resets generating')

    const foreign = userEntry('foreign-user', 'tool-direct-user', 1_700_000_102_000)
    store.applyRecord(SID, endWithOrdinal(SID, 4, 'foreign-user', 'm-foreign-uuid', foreign))
    assertEqual(store.getMessages(SID).filter((message) => message.piEntryId === 'foreign-user').length, 1, 'tool-direct user live single copy')
    assertEqual(store.testInternals._foldStatesForTest.get(SID)?.pending.size, 0, 'no pending user remains')

    const reloaded = makeStore()
    try {
      reloaded.store.applySnapshot(SID, snapshot([...entries, foreign], 4))
      const copies = reloaded.store.getMessages(SID).filter((message) => message.piEntryId === 'foreign-user')
      assertEqual(copies.length, 1, 'tool-direct user reload single copy')
      assertEqual(copies[0]?.id, 'foreign-user', 'tool-direct user reload key falls back to entry id')
      assertEqual(reloaded.store.testInternals._foldStatesForTest.get(SID)?.pending.size, 0, 'reload has no pending user')
    } finally {
      reloaded.dispose()
    }
    markers('IDENTITY_GAP_OK')
  } catch (error) {
    fail(`unexpected error: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    dispose()
  }
}

main()
