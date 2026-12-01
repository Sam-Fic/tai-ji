import { canonicalJson } from './canonical.mjs'

class Undecidable extends Error {}

const isObject = (schema) => schema !== null && typeof schema === 'object' && !Array.isArray(schema)
const pathOf = (path, key) => path ? `${path}.${key}` : key

function assertSupported(schema, path) {
  if (!isObject(schema)) throw new Undecidable(`undecidable-keyword:schema:${path || '<root>'}`)
  for (const keyword of ['pattern', 'format', 'patternProperties', 'propertyNames', 'not', 'if', 'then', 'else']) {
    if (Object.hasOwn(schema, keyword)) throw new Undecidable(`undecidable-keyword:${keyword}:${path || '<root>'}`)
  }
  if (Object.hasOwn(schema, '$ref')) throw new Undecidable(`undecidable-keyword:$ref:${path || '<root>'}`)
  if (Object.hasOwn(schema, 'oneOf')) throw new Undecidable(`undecidable-keyword:oneOf:${path || '<root>'}`)
  if (Object.hasOwn(schema, 'allOf')) throw new Undecidable(`undecidable-keyword:allOf:${path || '<root>'}`)
  for (const keyword of ['minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'minProperties', 'maxProperties']) {
    if (Object.hasOwn(schema, keyword)) throw new Undecidable(`undecidable-keyword:bounds:${path || '<root>'}`)
  }
}

function literals(schema) {
  if (Object.hasOwn(schema, 'const')) return [{ key: canonicalJson(schema.const), value: schema.const }]
  const members = schema.anyOf ?? schema.enum
  if (!Array.isArray(members)) return null
  const values = []
  for (const member of schema.enum ? { const: member } : members) {
    if (!isObject(member) || !Object.hasOwn(member, 'const')) return null
    values.push({ key: canonicalJson(member.const), value: member.const })
  }
  return values
}

function typeOf(schema) {
  if (Object.hasOwn(schema, 'type')) return schema.type
  if (Object.hasOwn(schema, 'properties')) return 'object'
  if (Object.hasOwn(schema, 'items')) return 'array'
  return 'unknown'
}

function compareLiterals(producer, consumer, path, reasons) {
  const produced = literals(producer)
  const consumed = literals(consumer)
  if (produced === null || consumed === null) return false
  const accepted = new Set(consumed.map((entry) => entry.key))
  for (const entry of produced) {
    if (!accepted.has(entry.key)) {
      reasons.push(`enum-value-missing:${path}:${entry.value}`)
    }
  }
  return true
}

function compareObject(producer, consumer, path, stripUnknown, reasons) {
  const producedProperties = producer.properties ?? {}
  const consumedProperties = consumer.properties ?? {}
  const producedRequired = new Set(producer.required ?? [])
  const consumedRequired = new Set(consumer.required ?? [])

  for (const field of consumedRequired) {
    if (!producedRequired.has(field)) reasons.push(`required-missing:${field}`)
  }
  for (const [key, producedSchema] of Object.entries(producedProperties)) {
    const fieldPath = pathOf(path, key)
    if (Object.hasOwn(consumedProperties, key)) {
      compare(producedSchema, consumedProperties[key], fieldPath, stripUnknown, reasons)
    } else if (!stripUnknown) {
      reasons.push(`additional-key-rejected:${fieldPath}:${key}`)
    }
  }
}

function compare(producer, consumer, path, stripUnknown, reasons) {
  assertSupported(producer, path)
  assertSupported(consumer, path)

  if (compareLiterals(producer, consumer, path, reasons)) return
  if (literals(consumer) !== null) {
    reasons.push(`enum-value-missing:${path}:${literals(producer)?.[0]?.value ?? '<non-literal>'}`)
    return
  }

  const producedType = typeOf(producer)
  const consumedType = typeOf(consumer)
  if (producedType === 'unknown' || producedType === 'any') {
    reasons.push(`producer-leaf-unbounded:${path}`)
    return
  }
  if (consumedType === 'unknown' || consumedType === 'any') return
  if (producedType !== consumedType && !(producedType === 'integer' && consumedType === 'number')) {
    reasons.push(`type-not-subsumed:${path}`)
    return
  }

  if (producedType === 'object') compareObject(producer, consumer, path, stripUnknown, reasons)
  if (producedType === 'array' && isObject(produced.items) && isObject(consumer.items)) {
    compare(producer.items, consumer.items, `${path}[i]`, stripUnknown, reasons)
  }
}

export function subsume(producer, consumer, stripUnknown) {
  const reasons = []
  compare(producer.schema, consumer.schema, '', stripUnknown === true, reasons)
  return reasons
}
