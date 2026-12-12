/** F-C1：回合中快照替换后 usage 不双计。 */
import type { PiEntry } from '@taiji/shared'
import { deriveTurnAggregates } from '../../src/domain/chat/turn-aggregates'
import { toRenderItems } from '../../src/domain/chat/message-turns'
import { flattenTurnBlocks, splitProcessSegments } from '../../src/domain/chat/trace-window'
import {
  assertEqual,
  assertTrue,
  assistantEntry,
  endWithOrdinal,
  fail,
  hint,
  makeStore,
  markers,
  readFixture,
  snapshotMessages,
  userEntry,
} from './_lib.mts'

const SID = 'probe-filelog-c1'
const PATH_VERSION = { instance: 'probe-runtime-c1', n: 0 }
const A204_KEY = 'a-live-703'

interface FixtureFinalized {
  turn: number
  fileId: string
  role: string
  textLen: number
  outputTokens?: number
}
interface FixtureShape {
  finalized: FixtureFinalized[]
  inflight: { liveKey: string; outputTokens: number; textLen: number }
}

const PROCESS_SPEC: Record<number, { thinking: number; tools: number }> = {
  1: { thinking: 0, tools: 0 },
  2: { thinking: 0, tools: 0 },
  3: { thinking: 0, tools: 0 },
  4: { thinking: 1, tools: 0 },
  5: { thinking: 2, tools: 2 },
  6: { thinking: 5, tools: 5 },
  7: { thinking: 2, tools: 2 },
}

function finalizedEntry(item: FixtureFinalized): PiEntry {
  const spec = PROCESS_SPEC[item.turn] ?? { thinking: 0, tools: 0 }
  const text = 'x'.repeat(item.textLen)
  return item.role === 'user'
    ? userEntry(item.fileId, text, 1_700_000_000_000 + item.turn * 1000)
    : assistantEntry(item.fileId, {
        text,
        thinking: Array.from({ length: spec.thinking }, (_, index) => `t${item.turn}-${index}`),
        tools: Array.from({ length: spec.tools }, (_, index) => ({ id: `call-${item.turn}-${index}` })),
        ...(item.outputTokens !== undefined ? { usage: { input: 10, output: item.outputTokens } } : {}),
        timestamp: 1_700_000_000_000 + item.turn * 1000 + 500,
      })
}

function lastTurnTokens(messages: ReturnType<ReturnType<typeof makeStore>['store']['getMessages']>): number {
  const turns = toRenderItems(messages).filter((item) => item.kind === 'turn')
  const last = turns.at(-1)
  return last?.kind === 'turn' ? deriveTurnAggregates(last.turn).generatedTokens : 0
}

function processCounts(messages: ReturnType<ReturnType<typeof makeStore>['store']['getMessages']>): string[] {
  return toRenderItems(messages)
    .filter((item) => item.kind === 'turn')
    .map((item) => {
      if (item.kind !== 'turn') return ''
      const segments = splitProcessSegments(flattenTurnBlocks(item.turn.assistants))
      const steps = segments.reduce(
        (count, segment) => count + segment.members.filter((member) => member.block.kind !== 'thinking').length,
        0,
      )
      const thinking = segments.reduce((count, segment) => count + segment.counts.thinkingCount, 0)
      return `${steps}/${thinking}`
    })
}

function main(): void {
  const fixture = readFixture<FixtureShape>('midturn-7plus7.json')
  const { store, dispose } = makeStore()
  try {
    const entries = fixture.finalized.map(finalizedEntry)
    const baselineEntries = entries.slice(0, 12)
    store.applySnapshot(SID, {
      messages: snapshotMessages(baselineEntries),
      watermark: 11,
      pathVersion: PATH_VERSION,
      leafEntryId: baselineEntries.at(-1)?.id ?? null,
      windowStartOrdinal: 0,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
      pending: [],
      notices: [],
      fileChanges: [],
    })

    const turn7 = fixture.finalized.filter((item) => item.turn === 7)
    const user = turn7.find((item) => item.role === 'user')!
    const assistant = turn7.find((item) => item.role === 'assistant')!
    const a204 = fixture.inflight
    const a204Entry = assistantEntry('f-a703', {
      text: 'x'.repeat(a204.textLen),
      usage: { input: 5, output: a204.outputTokens },
      timestamp: 1_700_000_009_000,
    })

    store.applyRecord(SID, endWithOrdinal(SID, 12, user.fileId, 'u-live-701', finalizedEntry(user)))
    store.applyRecord(SID, hint(SID, 'message.message_start', { key: 'a-live-702', role: 'assistant' }))
    store.applyRecord(SID, hint(SID, 'message.delta_batch', {
      deltas: [{ key: 'a-live-702', contentIndex: 0, type: 'text', from: 0, text: 'x'.repeat(1400) }],
    }))
    store.applyRecord(SID, hint(SID, 'message.block_end', {
      key: 'a-live-702', contentIndex: 0, type: 'text', text: 'x'.repeat(assistant.textLen),
    }))
    store.applyRecord(SID, hint(SID, 'message.delta_batch', {
      deltas: [{ key: 'a-live-702', contentIndex: 0, type: 'text', from: assistant.textLen, text: 'stale' }],
    }))
    assertEqual(store.getMessages(SID).find((message) => message.id === 'a-live-702')?.content.length, assistant.textLen, 'closed block rejects stale delta')
    store.applyRecord(SID, endWithOrdinal(SID, 13, assistant.fileId, 'a-live-702', finalizedEntry(assistant)))
    store.applyRecord(SID, hint(SID, 'message.message_start', { key: A204_KEY, role: 'assistant' }))
    store.applyRecord(SID, hint(SID, 'message.delta_batch', {
      deltas: [{ key: A204_KEY, contentIndex: 0, type: 'text', from: 0, text: 'x'.repeat(a204.textLen) }],
    }))

    assertEqual(store.getMessages(SID).filter((message) => message.id === 'a-live-702').length, 1, 'A187 live copy')
    assertEqual(lastTurnTokens(store.getMessages(SID)), 4133, 'usage before snapshot')

    store.applySnapshot(SID, {
      messages: snapshotMessages(entries),
      watermark: 13,
      pathVersion: PATH_VERSION,
      leafEntryId: assistant.fileId,
      windowStartOrdinal: 0,
      inflight: {
        state: 'known-present',
        openMessages: [{ key: A204_KEY, role: 'assistant' }],
        blocks: [{ key: A204_KEY, contentIndex: 0, type: 'text', text: 'x'.repeat(a204.textLen) }],
        tools: [],
      },
      pending: [],
      notices: [],
      fileChanges: [],
    })

    const afterSnapshot = store.getMessages(SID)
    assertEqual(afterSnapshot.filter((message) => message.usage?.outputTokens === 4133).length, 1, 'A187 snapshot copy')
    assertEqual(afterSnapshot.filter((message) => message.id === A204_KEY).length, 1, 'A204 snapshot copy')
    assertEqual(lastTurnTokens(afterSnapshot), 4133, 'usage at snapshot')
    assertEqual(processCounts(afterSnapshot).slice(-4).join(' '), '0/1 2/2 5/5 2/2', 'process counts')

    store.applyRecord(SID, endWithOrdinal(SID, 14, 'f-a703', A204_KEY, a204Entry))
    store.applyRecord(SID, hint(SID, 'message.turn_complete', { key: 'turn-7', reason: 'stop' }))

    const converged = store.getMessages(SID)
    assertEqual(converged.filter((message) => message.usage?.outputTokens === 4133).length, 1, 'A187 final copy')
    assertEqual(converged.filter((message) => message.id === A204_KEY).length, 1, 'A204 final copy')
    assertEqual(lastTurnTokens(converged), 4471, 'usage after confirmation')
    assertTrue(store.isGenerating(SID) === false, 'turn complete resets generating')
    assertEqual(store.testInternals._foldStatesForTest.get(SID)?.watermark, 14, 'watermark converges')
    markers('USAGE_4471', 'NO_DUPLICATE')
  } catch (error) {
    fail(`unexpected error: ${error instanceof Error ? error.message : String(error)}`)
  } finally {
    dispose()
  }
}

main()
