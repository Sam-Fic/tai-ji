/** F-C8：assistant 确认后的工具记录门控与回合在途。 */
import { configureRouteInbound, type InboundEffects, type TransportPorts } from '../../src/coordination/route-inbound'
import { deriveStatus } from '../../src/domain/chat/derive-status'
import { computeIsStreaming } from '../../src/domain/chat/turn-derived'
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
  toolCallForm,
  toolResultEntry,
} from './_lib.mts'

const SID = 'probe-filelog-c8'
const KEY = 'a-live-tool'
const CALL = 'call-tool-1'
const PATH_VERSION = { instance: 'probe-runtime-c8', n: 0 }

function main(): void {
  const { store, dispose } = makeStore()
  try {
    const ports: TransportPorts = {
      pending: { resolve: () => {}, reject: () => {}, rejectAll: () => {}, has: () => false, resolveEnvelope: () => {} },
      events: {
        dispatchSession: (sid, message) => store.applyMessageEvent(sid, message),
        dispatchGlobal: () => {},
        dispatchCrossSession: () => {},
      },
      subscribe: async () => ({ snapshot: [], stateSnapshot: [], lastSeq: 0, entries: [], watermark: 0, pathVersion: PATH_VERSION, inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] }, pending: [], notices: [], fileChanges: [] }),
    }
    const dispatch = configureRouteInbound(ports, {} satisfies InboundEffects)
    store.applySnapshot(SID, {
      messages: [], watermark: 0, pathVersion: PATH_VERSION, leafEntryId: null, windowStartOrdinal: 0,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] }, pending: [], notices: [], fileChanges: [],
    })
    dispatch(hint(SID, 'message.message_start', { key: KEY, role: 'assistant' }))
    const assistant = assistantEntry('f-a-tool', { text: 'tool turn', tools: [{ id: CALL, name: 'read' }], timestamp: 1_700_000_200_000 })
    dispatch(endWithOrdinal(SID, 1, 'f-a-tool', KEY, assistant))
    assertTrue(store.isGenerating(SID), 'assistant confirmation keeps turn in flight')

    dispatch(hint(SID, 'message.tool_call_start', { key: CALL, hostKey: KEY, entry: toolCallForm(CALL, 'read', KEY) }))
    dispatch(hint(SID, 'message.tool_call_start', { key: CALL, hostKey: KEY, entry: toolCallForm(CALL, 'read', KEY) }))
    let host = store.getMessages(SID).find((message) => message.id === KEY)!
    assertEqual(host.toolCalls?.length, 1, 'tool_call_start is idempotent by toolCallId')
    assertEqual(host.toolCalls?.[0]?.status, 'running', 'tool_start after assistant confirmation upserts persistent tool')

    dispatch(hint(SID, 'message.tool_call_update', { toolCallId: CALL, output: 'partial-tail' }))
    host = store.getMessages(SID).find((message) => message.id === KEY)!
    assertEqual(host.toolCalls?.[0]?.output, 'partial-tail', 'tool update before toolResult applies')
    assertEqual(deriveStatus(SID, store, store.isActive(SID)), 'waiting', 'running tool derives waiting')

    dispatch(confirmation(SID, 2, 'f-tr-tool', undefined, toolResultEntry('f-tr-tool', CALL, 'authoritative-result')))
    host = store.getMessages(SID).find((message) => message.id === KEY)!
    assertEqual(host.toolCalls?.[0]?.status, 'completed', 'toolResult confirmation closes tool')
    assertEqual(host.toolCalls?.[0]?.output, 'authoritative-result', 'toolResult confirmation replaces output')
    dispatch(hint(SID, 'message.tool_call_update', { toolCallId: CALL, output: 'late-tail' }))
    host = store.getMessages(SID).find((message) => message.id === KEY)!
    assertEqual(host.toolCalls?.[0]?.output, 'authoritative-result', 'tool update after toolResult is dropped')

    assertTrue(store.isGenerating(SID), 'toolResult does not end turn')
    assertTrue(store.isActive(SID), 'isActive stays true until turn_complete')
    assertTrue(store.isLruExempt(SID), 'LRU exemption stays true until turn_complete')
    assertTrue(computeIsStreaming([host], true, false, store.isGenerating(SID)), 'computeIsStreaming stays true until turn_complete')
    dispatch(hint(SID, 'message.turn_complete', { key: 'turn-tool', reason: 'stop' }))
    assertTrue(!store.isGenerating(SID), 'turn_complete resets generating')
    assertTrue(!store.isActive(SID), 'turn_complete resets active')
    assertTrue(!store.isLruExempt(SID), 'turn_complete removes LRU exemption')
    assertTrue(!computeIsStreaming([host], true, false, store.isGenerating(SID)), 'computeIsStreaming false after turn_complete')
    markers('TOOL_GATE_OK')
  } catch (error) {
    fail(`unexpected error: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    dispose()
  }
}

main()
