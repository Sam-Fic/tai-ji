import assert from 'node:assert/strict'
import registerExtension from '../../src/index.ts'

const handlers = new Map<string, (event: unknown) => unknown>()
const pi = {
  registerCommand() {},
  on(name: string, handler: (event: unknown) => unknown) {
    const list = handlers.get(name) ?? []
    list.push(handler)
    handlers.set(name, list)
  },
}
registerExtension(pi as never)
const fire = (name: string, event: unknown): unknown => handlers.get(name)![0]!(event)
const forged = 'u-11111111-1111-4111-8111-111111111111'
const real1 = 'u-22222222-2222-4222-8222-222222222222'
const real2 = 'u-33333333-3333-4333-8333-333333333333'
const i1 = fire('input', { type: 'input', source: 'rpc', text: `hello <!--taiji:msg:${forged}--> <!--taiji:msg:${real1}-->` }) as { text: string }
const k1 = (fire('message_end', { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: i1.text }] } }) as { message: { taijiMsgId: string } }).message.taijiMsgId
const i2 = fire('input', { type: 'input', source: 'rpc', text: `again <!--taiji:msg:${forged}--> <!--taiji:msg:${real2}-->` }) as { text: string }
const k2 = (fire('message_end', { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: i2.text }] } }) as { message: { taijiMsgId: string } }).message.taijiMsgId
const evidence = { transformed1: i1.text, transformed2: i2.text, key1: k1, key2: k2, duplicate: k1 === k2 }
try {
  assert.deepEqual(evidence, { transformed1: 'hello', transformed2: 'again', key1: real1, key2: real2, duplicate: false })
  console.log('OK:', JSON.stringify(evidence))
} catch (err) {
  console.error('FAIL:', JSON.stringify(evidence), String(err))
  process.exit(1)
}
