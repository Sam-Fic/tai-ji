import { EventInterpreter } from '../../src/services/session/event-interpreter.ts'
import { MessageBus } from '../../src/services/message-bus/message-bus.ts'
import { SessionLogRegistry } from '../../src/services/session-log/session-log.ts'
import { COMPACTION_ENTRY_APPENDED_SOURCE, SMART_CONTEXT_NOTICE_CUSTOM_TYPE } from '@zhushanwen/extension-protocol'
const sid = 'sid-prune-late'
const registry = new SessionLogRegistry()
const bus = new MessageBus(undefined, undefined, undefined, registry)
const sent: string[] = []
let release!: (entries: unknown[]) => void
const gate = new Promise<unknown[]>((resolve) => { release = resolve })
const interp = new EventInterpreter(sid, {
  send: (m) => { sent.push(m.type); bus.publish(sid, m) },
  getPiEntries: () => gate,
  appendChatLogEntry: (entry, key) => bus.appendChatLogRecord!(sid, { kind: 'entry', key: key ?? '', payload: entry }),
  chatLogEpoch: () => registry.get(sid)?.epoch,
})
registry.seed(sid, [], { anchorEntryId: null, baseSeq: bus.reserveSeq(sid, 1), truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
interp.interpret([{ kind: 'message', message: { type: 'message.customStart', payload: { sessionId: sid, customType: SMART_CONTEXT_NOTICE_CUSTOM_TYPE, details: { source: COMPACTION_ENTRY_APPENDED_SOURCE, compactionId: 'old-compaction' } } } }])
const log = registry.get(sid)!
const epochSeq = bus.reserveSeq(sid, 1)
log.flipEpoch('revoke', epochSeq)
log.reseed([{ type: 'message', id: 'new-branch', message: { role: 'user', content: 'new branch' } }], { anchorEntryId: 'new-branch', baseSeq: epochSeq, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
release([{ type: 'compaction', id: 'old-compaction', summary: 'OLD BRANCH SUMMARY', tokensBefore: 10, firstKeptEntryId: 'old' }])
for (let i = 0; i < 8; i += 1) await Promise.resolve()
const records = log.recordsSnapshot.map((r) => ({ seq: r.seq, epoch: r.epoch, kind: r.kind, summary: (r.payload as { summary?: string })?.summary }))
if (log.epoch !== 2 || records.some((r) => r.summary === 'OLD BRANCH SUMMARY') || sent.some((type) => type === 'message.customStart' || type === 'message.compactionSummary')) {
  console.log('FAIL: A2 late compaction callback crossed epoch', JSON.stringify({ epoch: log.epoch, records, sent }))
  process.exit(1)
}
console.log('OK: A2 late compaction callback discarded', JSON.stringify({ epoch: log.epoch, records, sent }))
