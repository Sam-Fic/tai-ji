import assert from 'node:assert/strict'
import registerExtension from '../../src/internals/index.ts'

// severity 1 断言化探针（E2E-CHATLOG-12）：输入钩子剥多标记（伪造标记不命中、末个真标记
// 取胜），U1 恢复写入后 clientUuid 以 `taiji.client-msg-id` custom entry 承载（不再写消息体
// 字段——filelog-retire 退役消息体身份字段），message_end 钩子只置「待落账」标志不产出。
const handlers = new Map<string, (event: unknown) => unknown>()
const appended: Array<{ type: unknown; data: unknown }> = []
const pi = {
  registerCommand() {},
  appendEntry(type: unknown, data: unknown) {
    appended.push({ type, data })
    return 'entry-id'
  },
  on(name: string, handler: (event: unknown) => unknown) {
    const list = handlers.get(name) ?? []
    list.push(handler)
    handlers.set(name, list)
  },
}
registerExtension(pi as never)
const fire = (name: string, event: unknown, ctx?: unknown): unknown => handlers.get(name)![0]!(event, ctx)
const forged = 'u-11111111-1111-4111-8111-111111111111'
const real1 = 'u-22222222-2222-4222-8222-222222222222'
const real2 = 'u-33333333-3333-4333-8333-333333333333'
const ctx = { sessionManager: { getLeafId: () => 'user-entry-1' } } as never
const i1 = fire('input', { type: 'input', source: 'rpc', text: `hello <!--taiji:msg:${forged}--> <!--taiji:msg:${real1}-->` }, ctx) as { text: string }
fire('message_end', { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: i1.text }] } }, ctx)
fire('turn_end', { type: 'turn_end' }, ctx)
const i2 = fire('input', { type: 'input', source: 'rpc', text: `again <!--taiji:msg:${forged}--> <!--taiji:msg:${real2}-->` }, ctx) as { text: string }
fire('message_end', { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: i2.text }] } }, ctx)
fire('turn_end', { type: 'turn_end' }, ctx)
const uuids = appended.map((a) => (a.data as { clientUuid?: string }).clientUuid)
const evidence = { transformed1: i1.text, transformed2: i2.text, uuids }
try {
  // 伪造标记被剥除、真标记保留；每次落账取末个真标记（取末个语义）；零伪造 uuid 入账
  assert.deepEqual(evidence, {
    transformed1: 'hello',
    transformed2: 'again',
    uuids: [real1, real2],
  })
  assert.ok(!JSON.stringify(appended).includes(forged), 'forged uuid must not reach the ledger')
  console.log('OK:', JSON.stringify({ transformed1: evidence.transformed1, transformed2: evidence.transformed2, entries: appended.length }))
} catch (err) {
  console.error('FAIL:', JSON.stringify(evidence), String(err))
  process.exit(1)
}
