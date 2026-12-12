import { readFileSync } from 'node:fs'
import path from 'node:path'
const root = path.resolve(import.meta.dirname, '../../../..')
const checks: Array<[string, string, RegExp]> = [
  ['ChatLogRecordSink.append', 'packages/runtime/src/services/message-bus/chat-log-record-sink.ts', /^\s{2}append\(sessionId: string, record:/m],
  ['DeltaBatchBusAdapter.flushBefore', 'packages/runtime/src/services/message-bus/delta-batch-bus.ts', /^\s{2}flushBefore\(sessionId: string\)/m],
  ['DeltaBatchCoalescer.offerProgress', 'packages/runtime/src/services/message-bus/delta-batch-coalescer.ts', /^\s{2}offerProgress\(/m],
]
const offenders: string[] = []
for (const [name, rel, pattern] of checks) if (pattern.test(readFileSync(path.join(root, rel), 'utf8'))) offenders.push(name)
for (const rel of ['packages/runtime/src/services/message-bus/message-bus.ts', 'packages/runtime/src/services/message-bus/message-bus-interface.ts', 'packages/runtime/src/services/message-bus/delta-batch-bus.ts', 'packages/runtime/src/services/message-bus/delta-batch-coalescer.ts', 'packages/runtime/src/transport/session-message-handler.ts', 'packages/core/src/transport/api/domains/chat.ts']) {
  if (/unsubscribeBody/.test(readFileSync(path.join(root, rel), 'utf8'))) offenders.push(`unsubscribeBody:${rel}`)
}
if (offenders.length > 0) { console.log('FAIL: C7 dead batch interfaces remain', offenders.join('; ')); process.exit(1) }
console.log('OK: C7 dead batch interfaces removed')
