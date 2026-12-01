import assert from 'node:assert/strict'
import { EventInterpreter } from '../../src/services/session/event-interpreter.ts'
import { flushCompactionPersistSignal } from '../../src/services/session/event-interpreter-compaction-record.ts'
import { MessageBus } from '../../src/services/message-bus/message-bus.ts'
import { SessionLogRegistry } from '../../src/services/session-log/session-log.ts'
import { COMPACTION_ENTRY_APPENDED_SOURCE, SMART_CONTEXT_NOTICE_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
import type { PiTranslatedEvent } from '../../src/services/session/types.ts'
import type { ServerMessage } from '@taiji/shared'

const sid = 'sid-a2-review-fix'
const signal = { source: COMPACTION_ENTRY_APPENDED_SOURCE, compactionId: 'old-compaction' }
const compaction = { type: 'compaction', id: 'old-compaction', summary: 'OLD BRANCH SUMMARY', tokensBefore: 10, firstKeptEntryId: 'old' }
const drain = async (): Promise<void> => { for (let i = 0; i < 12; i += 1) await Promise.resolve() }

async function pairing(): Promise<void> {
  const start = {
    kind: 'message',
    message: { type: 'message.customStart', payload: { sessionId: sid, customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE, details: signal } },
  } as PiTranslatedEvent
  const end = {
    kind: 'message',
    message: {
      type: 'message.message_end',
      payload: {
        sessionId: sid,
        entry: { type: 'message', id: 'notice-old', parentId: null, timestamp: 't', message: { role: 'custom', customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE, content: '', display: false, timestamp: 0 } },
      },
    },
  } as unknown as PiTranslatedEvent
  const registry = new SessionLogRegistry()
  const bus = new MessageBus(undefined, undefined, undefined, registry)
  const sent: ServerMessage[] = []
  let release!: (entries: unknown[]) => void
  const gate = new Promise<unknown[]>((resolve) => { release = resolve })
  const interp = new EventInterpreter(sid, {
    send: (m) => { sent.push(m); bus.publish(sid, m) },
    getPiEntries: () => gate,
    appendChatLogEntry: (entry) => bus.appendChatLogRecord!(sid, { kind: 'entry', key: '', payload: entry }),
    chatLogEpoch: () => registry.get(sid)?.epoch,
  })
  registry.seed(sid, [], { anchorEntryId: null, baseSeq: bus.reserveSeq(sid, 1), truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
  interp.interpret([start, end])
  const log = registry.get(sid)!
  const epochSeq = bus.reserveSeq(sid, 1)
  log.flipEpoch('revoke', epochSeq)
  log.reseed([{ type: 'message', id: 'new-branch', message: { role: 'user', content: 'new branch' } }], { anchorEntryId: 'new-branch', baseSeq: epochSeq, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
  release([compaction])
  await drain()
  assert.equal(log.epoch, 2)
  assert.equal(log.recordsSnapshot.some((r) => (r.payload as { summary?: string })?.summary === compaction.summary), false)
  assert.equal(sent.some((m) => m.type === 'message.customStart' || m.type === 'message.compactionSummary'), false)
  assert.equal(sent.some((m) => m.type === 'message.message_end'), false, '配对的旧纪元 message_end 不得恢复执行')
}

async function undefinedToEpoch(): Promise<void> {
  const epochState: { value?: number } = {}
  let release!: (entries: unknown[]) => void
  const gate = new Promise<unknown[]>((resolve) => { release = resolve })
  const sent: ServerMessage[] = []
  const appended: unknown[] = []
  const pending = flushCompactionPersistSignal(
    { type: 'message.customStart', payload: { sessionId: sid, customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE, details: signal } } as ServerMessage,
    {
      sessionId: sid,
      send: (m) => sent.push(m),
      appendChatLogEntry: (entry) => appended.push(entry),
      getPiEntries: () => gate,
      currentEpoch: () => epochState.value,
    },
  )
  epochState.value = 1
  release([compaction])
  await pending
  assert.deepEqual(sent, [])
  assert.deepEqual(appended, [])
}

const scenario = process.argv[2]
if (scenario === undefined || scenario === 'pairing') await pairing()
if (scenario === undefined || scenario === 'undefined') await undefinedToEpoch()
console.log(`OK: A2 review guards (${scenario ?? 'all'})`)
