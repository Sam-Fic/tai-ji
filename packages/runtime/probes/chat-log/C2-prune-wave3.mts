import { DeltaBatchCoalescer } from '../../src/services/message-bus/delta-batch-coalescer.ts'
const ws = {}
const frames: Array<{ payload: { deltas?: unknown[] } }> = []
const host = {
  broadcast: (_s: string, f: { payload: { deltas?: unknown[] } }) => { frames.push(f) },
  sendTo: (_s: string, _c: object, f: { payload: { deltas?: unknown[] } }) => { frames.push(f) },
  broadcastSelective: (_s: string, pick: (c: object) => { payload: { deltas?: unknown[] } }) => { frames.push(pick(ws)) },
  observe: () => {}, epochOf: () => 1, subscribersOf: () => [ws], seqOf: () => 0,
}
const c = new DeltaBatchCoalescer(host)
c.subscribeBody('s1', ws, 'a-old', 0)
c.acknowledge('s1', 0, ws)
c.offer('s1', { key: 'a-new', contentIndex: 0, type: 'thinking', from: 0, text: 'unrequested-thinking' })
await Promise.resolve()
const deltas = frames.flatMap((f) => f.payload.deltas ?? [])
if (deltas.length !== 0) {
  console.log('FAIL: C2 body subscription leaked across message keys', JSON.stringify(deltas))
  process.exit(1)
}
console.log('OK: C2 body subscription is key-scoped', JSON.stringify(deltas))
c.offer('s1', { key: 'a-old', contentIndex: 0, type: 'thinking', from: 0, text: 'requested-thinking' })
await Promise.resolve()
const requested = frames.flatMap((f) => f.payload.deltas ?? [])
if (!requested.some((delta) => (delta as { text?: string }).text === 'requested-thinking')) {
  console.log('FAIL: C2 requested body delta was not delivered', JSON.stringify(requested))
  process.exit(1)
}
console.log('OK: C2 requested key still receives body deltas')
