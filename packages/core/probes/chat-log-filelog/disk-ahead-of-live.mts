/** F-C3：磁盘领先、待确认层与陈旧快照拒绝。 */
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
  toolCallForm,
  toolResultEntry,
  userEntry,
} from './_lib.mts'

const SID = 'probe-filelog-c3'
const PATH_VERSION = { instance: 'probe-runtime-c3', n: 0 }
const A204_KEY = 'a-live-204'

function main(): void {
  const { store, dispose } = makeStore()
  try {
    const entries = [
      userEntry('f-u101', 'x'.repeat(24), 1_700_000_100_000),
      assistantEntry('f-a187', {
        text: 'x'.repeat(400),
        usage: { input: 10, output: 100 },
        timestamp: 1_700_000_100_500,
      }),
    ]
    const inflightBlock = { key: A204_KEY, contentIndex: 0, type: 'text' as const, text: 'x'.repeat(120) }
    store.applySnapshot(SID, {
      messages: snapshotMessages(entries),
      watermark: 1,
      pathVersion: PATH_VERSION,
      leafEntryId: 'f-a187',
      windowStartOrdinal: 0,
      inflight: {
        state: 'known-present',
        openMessages: [{ key: A204_KEY, role: 'assistant' }],
        blocks: [inflightBlock],
        tools: [],
      },
      pending: [],
      notices: [],
      fileChanges: [],
    })
    assertTrue(store.isGenerating(SID), 'generating while inflight present')

    store.applySnapshot(SID, {
      messages: snapshotMessages(entries),
      watermark: 1,
      pathVersion: PATH_VERSION,
      leafEntryId: 'f-a187',
      windowStartOrdinal: 0,
      inflight: { state: 'unknown', openMessages: [], blocks: [], tools: [] },
      pending: [],
      notices: [],
      fileChanges: [],
    })
    assertEqual(store.getMessages(SID).filter((message) => message.id === A204_KEY).length, 1, 'unknown snapshot preserves local inflight')

    store.applyRecord(SID, endWithOrdinal(
      SID,
      1,
      'f-a187',
      'a-live-187',
      assistantEntry('f-a187', { text: 'x'.repeat(400), usage: { input: 10, output: 100 } }),
    ))
    store.applyRecord(SID, hint(SID, 'message.delta_batch', {
      deltas: [{ key: 'a-live-187', contentIndex: 0, type: 'text', from: 400, text: 'stale' }],
    }))
    assertEqual(store.getMessages(SID).filter((message) => message.piEntryId === 'f-a187').length, 1, 'A187 single copy')

    store.applyRecord(SID, hint(SID, 'message.tool_call_start', {
      key: 'call-204',
      hostKey: A204_KEY,
      entry: toolCallForm('call-204', 'read', A204_KEY),
    }))
    store.applyRecord(SID, hint(SID, 'message.tool_call_update', {
      toolCallId: 'call-204', output: 'tail',
    }))
    assertEqual(store.getMessages(SID).find((message) => message.id === A204_KEY)?.toolCalls?.[0]?.status, 'running', 'tool start/update stays in flight')
    assertEqual(store.getMessages(SID).find((message) => message.id === A204_KEY)?.toolCalls?.[0]?.output, 'tail', 'tool update output tail')
    store.applyRecord(SID, hint(SID, 'message.tool_call_end', {
      key: 'call-204',
      hostKey: A204_KEY,
      entry: toolResultEntry('f-tr204', 'call-204', 'done'),
    }))
    assertEqual(store.getMessages(SID).find((message) => message.id === A204_KEY)?.toolCalls?.[0]?.status, 'completed', 'tool end closes in-flight tool')

    store.applyRecord(SID, hint(SID, 'message.message_end', {
      key: A204_KEY,
      entry: assistantEntry(undefined, { text: 'x'.repeat(150), usage: { input: 5, output: 40 } }),
    }))
    assertEqual(store.getMessages(SID).filter((message) => message.id === A204_KEY).length, 1, 'A204 pending single copy')
    assertTrue(store.isGenerating(SID), 'generating while pending')

    store.applyRecord(SID, endWithOrdinal(
      SID,
      2,
      'f-a204',
      A204_KEY,
      assistantEntry('f-a204', { text: 'x'.repeat(150), usage: { input: 5, output: 40 } }),
    ))
    assertEqual(store.getMessages(SID).filter((message) => message.id === A204_KEY).length, 1, 'A204 confirmed single copy')
    assertEqual(store.getMessages(SID).find((message) => message.id === A204_KEY)?.content.length, 150, 'A204 authoritative text')
    assertTrue(store.isGenerating(SID), 'generating until turn complete')

    store.applyRecord(SID, hint(SID, 'message.turn_complete', { key: 'turn-1', reason: 'stop' }))
    assertTrue(!store.isGenerating(SID), 'turn complete resets generating')

    store.applySnapshot(SID, {
      messages: snapshotMessages(entries),
      watermark: 3,
      pathVersion: PATH_VERSION,
      leafEntryId: 'f-newer',
      windowStartOrdinal: 0,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
      pending: [],
      notices: [],
      fileChanges: [],
    })
    const accepted = store.getMessages(SID)
    store.applySnapshot(SID, {
      messages: snapshotMessages([userEntry('f-stale', 'stale')]),
      watermark: 2,
      pathVersion: PATH_VERSION,
      leafEntryId: 'f-stale',
      windowStartOrdinal: 0,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
      pending: [],
      notices: [],
      fileChanges: [],
    })
    assertEqual(JSON.stringify(store.getMessages(SID)), JSON.stringify(accepted), 'stale snapshot changes nothing')
    assertEqual(store.testInternals._foldStatesForTest.get(SID)?.watermark, 3, 'stale snapshot keeps watermark')

    store.applySnapshot(SID, {
      messages: snapshotMessages(entries),
      watermark: 4,
      pathVersion: PATH_VERSION,
      leafEntryId: 'f-newest',
      windowStartOrdinal: 0,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
      pending: [],
      notices: [],
      fileChanges: [],
    })
    assertEqual(store.testInternals._foldStatesForTest.get(SID)?.watermark, 4, 'newer snapshot accepted')

    store.applySnapshot(SID, {
      messages: snapshotMessages(entries),
      watermark: 1,
      pathVersion: { instance: 'probe-runtime-c3-restarted', n: 0 },
      leafEntryId: 'f-a187',
      windowStartOrdinal: 0,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
      pending: [],
      notices: [],
      fileChanges: [],
    })
    assertTrue(!store.getMessages(SID).some((message) => message.id === 'a-live-187'), 'instance change clears old aliases')
    markers('SINGLE_COPY', 'STALE_SNAPSHOT_REJECTED')
  } catch (error) {
    fail(`unexpected error: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    dispose()
  }
}

main()
