import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
process.on('uncaughtException', (e) => { console.log(`FAIL: ${e instanceof Error ? e.message : String(e)}`); process.exit(1) })
process.on('unhandledRejection', (e) => { console.log(`FAIL: ${e instanceof Error ? e.message : String(e)}`); process.exit(1) })
import { MessageBus, topicOf } from '../../src/services/message-bus/message-bus.ts'
import { SessionLogRegistry } from '../../src/services/session-log/session-log.ts'
const sid = 'probe-tool-hint'
const registry = new SessionLogRegistry()
const bus = new MessageBus(undefined, undefined, undefined, registry)
registry.seed(sid, [], { anchorEntryId: null, baseSeq: 0, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
const sent: Array<{ type: string; seq?: number }> = []
bus.subscribe(sid, { readyState: 1, send(raw) { sent.push(JSON.parse(raw)); return true } })
bus.publish(sid, { type: 'message.tool_call_update', payload: { sessionId: sid, toolCallId: 'tc1', output: 'tail' } })
assert.equal(topicOf('message.tool_call_update'), 'transient')
assert.equal(sent.length, 1)
assert.equal(sent[0]!.type, 'message.tool_call_update')
assert.equal(sent[0]!.seq, undefined)
assert.equal(bus.subscribe(sid, { readyState: 1, send: () => true }).snapshot.some((f) => f.type === 'message.tool_call_update'), false)
const api = readFileSync(new URL('../../../../docs/chat-log/api.md', import.meta.url), 'utf8')
assert.match(api, /`message\.tool_call_update`（扩展） \| hint（独立 hint 帧，不占 seq、不进 ring）/)
assert.match(api, /`message\.delta_batch`（新增） \| transient \| `\{ sessionId, epoch, deltas\?: Delta\[\], progress\?: Progress\[\] \}`/)
console.log('OK: C4 tool hint is transient; API matches wire contract')
