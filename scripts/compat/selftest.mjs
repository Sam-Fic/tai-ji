import { Value } from 'typebox/value'

import { canonicalJson } from './canonical.mjs'
import { representativeValue, subsume } from './subsume.mjs'

const clone = (value) => structuredClone(value)

function literals(schema) {
  if (Object.hasOwn(schema, 'const')) return [schema.const]
  if (Array.isArray(schema.enum)) return schema.enum
  if (Array.isArray(schema.anyOf) && schema.anyOf.every((member) => Object.hasOwn(member, 'const'))) return schema.anyOf.map((member) => member.const)
  return null
}

const NEW_VALUE = '__selftest_new__'

function mutateEnumAdd(target) {
  const values = literals(target)
  if (values === null) return
  const value = values.some((entry) => entry === NEW_VALUE) ? '__selftest_other__' : NEW_VALUE
  if (Array.isArray(target.anyOf)) target.anyOf.push({ type: typeof value === 'string' ? 'string' : 'number', const: value })
  else if (Array.isArray(target.enum)) target.enum.push(value)
  else target.anyOf = [{ ...target }, { type: 'string', const: value }]
  delete target.const
}

function mutateEnumRemove(target) {
  const values = literals(target)
  if (values === null || values.length <= 1) return
  if (Array.isArray(target.anyOf)) target.anyOf.pop()
  else if (Array.isArray(target.enum)) target.enum.pop()
  else delete target.const
}

function mutateConst(target) {
  const values = literals(target)
  if (values === null) return
  const value = values[0]
  target.const = typeof value === 'string' ? `${value}-changed` : typeof value === 'number' ? value + 1 : !value
  delete target.enum
  delete target.anyOf
}

const typeCycle = ['string', 'number', 'integer', 'boolean', 'null']

function mutateType(target) {
  if (Object.hasOwn(target, 'const') || Object.hasOwn(target, 'anyOf') || Object.hasOwn(target, 'enum')) return
  const current = target.type ?? 'unknown'
  target.type = typeCycle[(typeCycle.indexOf(current) + 1) % typeCycle.length] ?? 'string'
  if (target.type === 'unknown') delete target.type
}

function mutateRequiredAdd(next, key) {
  if (!(next.required ?? []).includes(key)) next.required = [...(next.required ?? []), key]
}

function mutateRequiredRemove(next, key) {
  next.required = (next.required ?? []).filter((field) => field !== key)
}

function mutateOptionalAdd(next, key) {
  next.properties[key] = { type: 'string' }
}

function mutateOptionalRemove(next, key) {
  delete next.properties[key]
  next.required = (next.required ?? []).filter((field) => field !== key)
}

function mutateAdditionalProperties(next) {
  next.additionalProperties = !(next.additionalProperties === false)
}

// 字段级变异（作用在 properties[key] 上）与 schema 级变异（作用在整份 schema 上）分表。
// 键 = 原 operations 数组的字面量；enum-add/union-add、enum-remove/union-remove 同实现。
const propertyMutations = {
  'enum-add': mutateEnumAdd,
  'union-add': mutateEnumAdd,
  'enum-remove': mutateEnumRemove,
  'union-remove': mutateEnumRemove,
  const: mutateConst,
  type: mutateType,
}
const schemaMutations = {
  'required-add': mutateRequiredAdd,
  'required-remove': mutateRequiredRemove,
  'optional-add': mutateOptionalAdd,
  'optional-remove': mutateOptionalRemove,
  additionalProperties: mutateAdditionalProperties,
}
const mutationOrder = ['enum-add', 'enum-remove', 'const', 'type', 'required-add', 'required-remove', 'optional-add', 'optional-remove', 'additionalProperties', 'union-add', 'union-remove']

function applyMutation(next, target, key, operation) {
  const mutateProperty = propertyMutations[operation]
  if (mutateProperty !== undefined) {
    mutateProperty(target)
    return
  }
  schemaMutations[operation](next, key)
}

function mutate(schema) {
  const variants = []
  const add = (value) => variants.push(clone(value))
  if (!schema || typeof schema !== 'object') return variants
  for (const key of Object.keys(schema.properties ?? {})) {
    for (const operation of mutationOrder) {
      const next = clone(schema)
      applyMutation(next, next.properties[key], key, operation)
      add(next)
    }
  }
  const withOptional = clone(schema)
  withOptional.properties = { ...withOptional.properties, selftestOptional: { type: 'string' } }
  add(withOptional)
  return variants
}

function fieldValues(schema, key) {
  const child = schema.properties?.[key] ?? {}
  const values = literals(child) ?? []
  const result = [...values, '__other__', 0, false, null, {}, []]
  if ((child.type === 'string' || child.type === undefined) && values.length === 0) result.push('', 'value')
  if (child.type === 'number' || child.type === 'integer') result.push(-1, 1, 1.5)
  return [...new Map(result.map((value) => [canonicalJson(value), clone(value)])).values()]
}

function valuesForPair(producer, consumer) {
  const values = [representativeValue(producer, producer), representativeValue(consumer, consumer), undefined, null]
  const keys = new Set([...Object.keys(producer.properties ?? {}), ...Object.keys(consumer.properties ?? {})])
  for (const key of keys) {
    const base = representativeValue(producer, producer)
    for (const field of fieldValues(producer, key)) values.push({ ...base, [key]: field })
    for (const field of fieldValues(consumer, key)) values.push({ ...base, [key]: field })
    const missing = { ...base }
    delete missing[key]
    values.push(missing)
  }
  return [...new Map(values.map((value) => [value === undefined ? 'undefined' : canonicalJson(value), value])).values()]
}

function truth(producer, consumer, values) {
  const accepted = values.filter((value) => Value.Check(producer, value))
  return {
    compatible: accepted.every((value) => Value.Check(consumer, value)),
    counterexample: accepted.find((value) => !Value.Check(consumer, value)),
  }
}

function combineSchemas(left, right) {
  const combined = clone(left)
  for (const [key, value] of Object.entries(right.properties ?? {})) {
    combined.properties[key] = clone(value)
    if (right.required?.includes(key) && !combined.required?.includes(key)) combined.required = [...(combined.required ?? []), key]
    if (!right.required?.includes(key)) combined.required = (combined.required ?? []).filter((field) => field !== key)
  }
  combined.additionalProperties = right.additionalProperties
  return combined
}

const VARIANT_LIMIT = 2500

function expandVariants(face) {
  const single = [face.schema, ...mutate(face.schema)]
  const unique = [...new Map(single.map((schema) => [canonicalJson(schema), schema])).values()]
  const pool = [...new Map([...unique, ...unique.flatMap((schema) => mutate(schema))].map((schema) => [canonicalJson(schema), schema])).values()]
  const variants = [...pool]
  for (const left of pool) {
    for (const right of pool) {
      if (variants.length >= VARIANT_LIMIT) break
      variants.push(combineSchemas(left, right))
    }
    if (variants.length >= VARIANT_LIMIT) break
  }
  return variants
}

const EXAMPLE_BUDGET = 20

// 单个变异 schema 的判定；返回 true = example 预算耗尽，调用方须立即停止。
// state = { pairs, mismatches, counterexamplesVerified, examples }，原地累加。
function judgeVariant(face, producer, schema, state) {
  const consumerFace = { ...face, schema }
  const values = valuesForPair(producer, schema)
  const expected = truth(producer, schema, values)
  let actual
  try {
    actual = subsume(face, consumerFace, face.stripUnknown)
  } catch (error) {
    state.mismatches += 1
    state.examples.push({ id: face.id, schema, error: error.message })
    return state.examples.length >= EXAMPLE_BUDGET
  }
  state.pairs += 1
  const decision = actual.reasons.length === 0 ? 'compatible' : 'incompatible'
  if ((decision === 'compatible') !== expected.compatible) {
    state.mismatches += 1
    state.examples.push({ id: face.id, expected: expected.compatible ? 'compatible' : 'incompatible', actual: decision, reasons: actual.reasons })
  } else if (decision === 'incompatible') {
    verifyCounterexamples(face, producer, schema, actual, state)
  }
  return state.examples.length >= EXAMPLE_BUDGET
}

function verifyCounterexamples(face, producer, schema, actual, state) {
  const verified = actual.counterexamples.filter(({ value }) => Value.Check(producer, value) && !Value.Check(schema, value))
  state.counterexamplesVerified += verified.length
  if (verified.length === 0) {
    state.mismatches += 1
    state.examples.push({ id: face.id, error: 'counterexample-not-verified', reasons: actual.reasons })
  }
}

function selftestResult(state) {
  const { pairs, mismatches, counterexamplesVerified, examples } = state
  return examples.length > 0 ? { pairs, mismatches, counterexamplesVerified, examples } : { pairs, mismatches, counterexamplesVerified }
}

export function runSelftest(tree) {
  const state = { pairs: 0, mismatches: 0, counterexamplesVerified: 0, examples: [] }
  for (const face of tree.faces) {
    const producer = face.producerSchema
    for (const schema of expandVariants(face)) {
      if (judgeVariant(face, producer, schema, state)) return selftestResult(state)
    }
  }
  return selftestResult(state)
}
