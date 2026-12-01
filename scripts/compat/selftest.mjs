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

function mutate(schema) {
  const variants = []
  const add = (value) => variants.push(clone(value))
  if (!schema || typeof schema !== 'object') return variants
  for (const key of Object.keys(schema.properties ?? {})) {
    for (const operation of ['enum-add', 'enum-remove', 'const', 'type', 'required-add', 'required-remove', 'optional-add', 'optional-remove', 'additionalProperties', 'union-add', 'union-remove']) {
      const next = clone(schema)
      const target = next.properties[key]
      if (operation === 'enum-add' || operation === 'union-add') {
        const values = literals(target)
        if (values !== null) {
          const value = values.some((entry) => entry === '__selftest_new__') ? '__selftest_other__' : '__selftest_new__'
          if (Array.isArray(target.anyOf)) target.anyOf.push({ type: typeof value === 'string' ? 'string' : 'number', const: value })
          else if (Array.isArray(target.enum)) target.enum.push(value)
          else target.anyOf = [{ ...target }, { type: 'string', const: value }]
          delete target.const
        }
      } else if (operation === 'enum-remove' || operation === 'union-remove') {
        const values = literals(target)
        if (values !== null && values.length > 1) {
          if (Array.isArray(target.anyOf)) target.anyOf.pop()
          else if (Array.isArray(target.enum)) target.enum.pop()
          else delete target.const
        }
      } else if (operation === 'const') {
        if (literals(target) !== null) {
          const value = literals(target)[0]
          target.const = typeof value === 'string' ? `${value}-changed` : typeof value === 'number' ? value + 1 : !value
          delete target.enum
          delete target.anyOf
        }
      } else if (operation === 'type') {
        if (!Object.hasOwn(target, 'const') && !Object.hasOwn(target, 'anyOf') && !Object.hasOwn(target, 'enum')) {
          const types = ['string', 'number', 'integer', 'boolean', 'null']
          const current = target.type ?? 'unknown'
          target.type = types[(types.indexOf(current) + 1) % types.length] ?? 'string'
          if (target.type === 'unknown') delete target.type
        }
      } else if (operation === 'required-add') {
        if (!(next.required ?? []).includes(key)) next.required = [...(next.required ?? []), key]
      } else if (operation === 'required-remove') {
        next.required = (next.required ?? []).filter((field) => field !== key)
      } else if (operation === 'optional-add') {
        next.properties[key] = { type: 'string' }
      } else if (operation === 'optional-remove') {
        delete next.properties[key]
        next.required = (next.required ?? []).filter((field) => field !== key)
      } else if (operation === 'additionalProperties') {
        next.additionalProperties = !(next.additionalProperties === false)
      }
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

export function runSelftest(tree) {
  let pairs = 0
  let mismatches = 0
  let counterexamplesVerified = 0
  const examples = []
  for (const face of tree.faces) {
    const producer = face.producerSchema
    const single = [face.schema, ...mutate(face.schema)]
    const unique = [...new Map(single.map((schema) => [canonicalJson(schema), schema])).values()]
    const pool = [...new Map([...unique, ...unique.flatMap((schema) => mutate(schema))].map((schema) => [canonicalJson(schema), schema])).values()]
    const variants = [...pool]
    for (const left of pool) {
      for (const right of pool) {
        if (variants.length >= 2500) break
        const combined = clone(left)
        for (const [key, value] of Object.entries(right.properties ?? {})) {
          combined.properties[key] = clone(value)
          if (right.required?.includes(key) && !combined.required?.includes(key)) combined.required = [...(combined.required ?? []), key]
          if (!right.required?.includes(key)) combined.required = (combined.required ?? []).filter((field) => field !== key)
        }
        combined.additionalProperties = right.additionalProperties
        variants.push(combined)
      }
      if (variants.length >= 2500) break
    }
    for (const schema of variants) {
      const consumerFace = { ...face, schema }
      const values = valuesForPair(producer, schema)
      const expected = truth(producer, schema, values)
      let actual
      try {
        actual = subsume(face, consumerFace, face.stripUnknown)
      } catch (error) {
        mismatches += 1
        examples.push({ id: face.id, schema, error: error.message })
        if (examples.length >= 20) return { pairs, mismatches, counterexamplesVerified, examples }
        continue
      }
      pairs += 1
      const decision = actual.reasons.length === 0 ? 'compatible' : 'incompatible'
      if ((decision === 'compatible') !== expected.compatible) {
        mismatches += 1
        examples.push({ id: face.id, expected: expected.compatible ? 'compatible' : 'incompatible', actual: decision, reasons: actual.reasons })
      } else if (decision === 'incompatible') {
        const verified = actual.counterexamples.filter(({ value }) => Value.Check(producer, value) && !Value.Check(schema, value))
        counterexamplesVerified += verified.length
        if (verified.length === 0) {
          mismatches += 1
          examples.push({ id: face.id, error: 'counterexample-not-verified', reasons: actual.reasons })
        }
      }
      if (examples.length >= 20) return { pairs, mismatches, counterexamplesVerified, examples }
    }
  }
  return { pairs, mismatches, counterexamplesVerified, ...(examples.length > 0 ? { examples } : {}) }
}
