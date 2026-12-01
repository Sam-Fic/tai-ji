import { join } from 'node:path'

import { writeTree } from '../fixture-lib.mjs'

const root = new URL('../fixtures/', import.meta.url).pathname
const object = (properties, required = Object.keys(properties), additionalProperties = false) => {
  const source = typeof properties === 'string' ? properties : `{ ${Object.entries(properties).map(([key, value]) => `${JSON.stringify(key)}: ${value?.__raw ?? JSON.stringify(value)}`).join(', ')} }`
  return `Type.Object(${source}, ${JSON.stringify({ required, additionalProperties })})`
}
const str = { type: 'string' }
const num = { type: 'number' }
const integer = { type: 'integer' }
const literalUnion = (key, values) => ({ type: 'string', anyOf: values.map((value) => ({ type: 'string', const: value })) })
const sample = (properties, required, extra = {}) => ({ id: 'sample', name: 'Sample', producer: object(properties, required), consumer: object(properties, required), ...extra })
const tree = async (path, ...args) => {
  const extra = args.length > 1 && !Object.hasOwn(args[args.length - 1], 'producer') ? args.pop() : {}
  return writeTree(join(root, path), args, extra)
}

const kind = { type: 'string', const: 'record' }
await tree('bj01/before', sample({ kind }))
await tree('bj01/after-const-changed', sample({ kind: { type: 'string', const: 'entry' } }))
await tree('bj01/after-const-widened', sample({ kind: literalUnion('kind', ['entry', 'record']) }))

const base = { startedAt: num, error: str }
await tree('bj02/before', sample(base))
await tree('bj02/after-integer', sample({ startedAt: integer, error: str }))
await tree('bj02/producer-unknown', sample(base, undefined, { producer: object({ startedAt: num, error: {} }) }))
await tree('bj02/consumer-unknown', sample(base, undefined, { consumer: object({ startedAt: num, error: {} }) }))

await tree('bj03/before', sample({ startedAt: num, agent: str }, ['startedAt']))
await tree('bj03/after-required-added', sample({ startedAt: num, agent: str }))
await tree('bj03/after-required-removed', sample({ startedAt: num, agent: str }, []))

await tree('bj04/with-cost', sample({ startedAt: num, cost: num }, ['startedAt']))
await tree('bj04/after-strip', sample({ startedAt: num }, ['startedAt'], { stripUnknown: true }))
await tree('bj04/after-strict', sample({ startedAt: num }))

const outcomes = ['done', 'failed', 'cancelled']
await tree('bj05/before', sample({ outcome: literalUnion('outcome', outcomes) }))
await tree('bj05/after-narrowed', sample({ outcome: literalUnion('outcome', ['done', 'failed']) }))
await tree('bj05/after-widened', sample({ outcome: literalUnion('outcome', [...outcomes, 'pending']) }))

const recordUnion = (members) => `{ anyOf: [${members.map((value) => object({ kind: { type: 'string', const: value } })).join(', ')}] }`
await tree('bj06/before', sample({ record: { __raw: recordUnion(['single', 'batch', 'stream']) } }))
await tree('bj06/after-discriminable', sample({ record: { __raw: `{ oneOf: [${object({ kind: { type: 'string', const: 'single' } })}, ${object({ kind: { type: 'string', const: 'record' } })}] }` } }))
await tree('bj06/after-indiscriminable', sample({ record: { __raw: `{ oneOf: [${object({ value: str })}, ${object({ value: num })}] }` } }))

const value = { type: 'string' }
await tree('bj07/common', sample({ value }, undefined, { producer: `{ allOf: [${object({ value })}] }` }))
const unsupported = {
  pattern: { type: 'string', pattern: '^x' },
  format: { type: 'string', format: 'date-time' },
  'if-then-else': { if: { type: 'string' }, then: { type: 'string' }, else: { type: 'number' } },
  not: { not: { type: 'string' } },
  'ref-depth': { $ref: '#/$defs/a' },
  record: 'Type.Record(Type.String(), Type.String())',
  transform: 'Type.Unsafe({ kind: "Transform" })',
  'date-leaf': 'Type.Unsafe({ kind: "Date" })',
  'allof-insufficient': value,
}
for (const [name, schema] of Object.entries(unsupported)) {
  const producer = name === 'allof-insufficient' ? `{ allOf: [${object({ value })}, ${object({ other: str }, [])}] }` : object({ value })
  const consumer = name === 'allof-insufficient'
    ? `{ allOf: [${object({ value })}, ${object({ other: str }, [])}] }`
    : name === 'ref-depth'
      ? `{ ...Type.Object({ value: { $ref: '#/$defs/a' } }, { required: ['value'], additionalProperties: false }), $defs: { a: { $ref: '#/$defs/b' }, b: { $ref: '#/$defs/c' }, c: { $ref: '#/$defs/d' }, d: { type: 'string' } } }`
      : object({ value: typeof schema === 'string' ? { __raw: schema } : schema })
  await tree(`bj07/${name}`, { id: 'sample', name: 'Sample', producer, consumer })
}

const status = literalUnion('status', ['closed', 'running'])
await tree('bc10/before', sample({ status }))
await tree('bc10/after', sample({ status: literalUnion('status', ['closed', 'running', 'paused']) }))

await tree('bj09/contracts', sample({ status: literalUnion('status', ['open', 'done']), count: num, note: str }, ['status', 'count']))
await tree('bc14/before', sample({ status: literalUnion('status', ['open', 'done']) }))
await tree('bc14/after', sample({ status: literalUnion('status', ['open', 'done']) }), { 'packages/producer.ts': `export const event = { customType: 'managed-session-done' }\n` })
await tree('bc15/before', sample({ status: literalUnion('status', ['open', 'done']) }))
await tree('bc15/after-registered', sample({ status: literalUnion('status', ['open', 'done']) }), sample({ status: literalUnion('status', ['open', 'done']) }, undefined, { id: 'managed-session-done', name: 'ManagedSessionDone' }), { 'packages/producer.ts': `export const event = { customType: 'managed-session-done' }\n` })
await tree('bc15/after-incompatible', sample({ status: literalUnion('status', ['open']) }), { 'packages/producer.ts': `export const event = { customType: 'sample' }\n` })
