process.on('uncaughtException', (e) => { console.log(`FAIL: ${e instanceof Error ? e.message : String(e)}`); process.exit(1) })
process.on('unhandledRejection', (e) => { console.log(`FAIL: ${e instanceof Error ? e.message : String(e)}`); process.exit(1) })
import assert from 'node:assert/strict'
import { DeltaBatchCoalescer } from '../../src/services/message-bus/delta-batch-coalescer.ts'
const ws = {}
const host = { broadcast() {}, sendTo() {}, broadcastSelective() {}, observe() {}, epochOf: () => 1, subscribersOf: () => [ws], seqOf: () => 1 }
const c = new DeltaBatchCoalescer(host)
c.acknowledge('sid', 0)
c.offer('sid', { key: 'warm', contentIndex: 0, type: 'text', from: 0, text: 'warmup' })
c.flush('sid')
for (let i = 0; i < 10000; i += 1) { c.offer('sid', { key: 'a-1', contentIndex: 0, type: 'text', from: i, text: 'x' }); c.flush('sid') }
const held = (c as unknown as { sessionAcks: Map<string, { held?: { blocks: Map<string, Map<string, { entries: unknown[] }>> } }> }).sessionAcks.get('sid')!.held!
const count = [...held.blocks.values()].reduce((n, m) => n + [...m.values()].reduce((s, v) => s + v.entries.length, 0), 0)
assert.ok(count < 10000, `heldEntries=${count}`)
console.log(`OK: C1/A1 bounded held entries=${count}`)
