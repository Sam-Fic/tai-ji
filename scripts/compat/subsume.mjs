import { canonicalJson } from './canonical.mjs'

export class Undecidable extends Error {
  constructor(keyword, path, all = []) {
    super(`undecidable-keyword:${keyword}:${path || '<root>'}`)
    this.keyword = keyword
    this.path = path
    this.all = all
  }
}

const isObject = (schema) => schema !== null && typeof schema === 'object' && !Array.isArray(schema)
const pathOf = (path, key) => path ? `${path}.${key}` : key
const clone = (value) => structuredClone(value)
const own = (schema, key) => Object.hasOwn(schema, key)

function typeOf(schema) {
  if (!isObject(schema)) return 'unknown'
  if (own(schema, 'type')) return schema.type
  if (own(schema, 'properties') || own(schema, 'required') || own(schema, 'additionalProperties')) return 'object'
  if (own(schema, 'items')) return 'array'
  if (own(schema, 'anyOf') || own(schema, 'oneOf')) return 'union'
  return 'unknown'
}

function resolveRef(root, ref) {
  if (typeof ref !== 'string' || !ref.startsWith('#/')) throw new Error('external-ref')
  let value = root
  for (const segment of ref.slice(2).split('/').map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))) {
    if (!isObject(value) || !own(value, segment)) throw new Error('unresolved-ref')
    value = value[segment]
  }
  return value
}

function expand(schema, root, depth) {
  if (!isObject(schema) || !own(schema, '$ref')) return { schema, root, depth }
  if (depth >= 3) throw new Undecidable('$ref', '', [`undecidable-keyword:$ref:<root>`])
  return expand(resolveRef(root, schema.$ref), root, depth + 1)
}

const forbiddenKeywords = ['pattern', 'format', 'patternProperties', 'propertyNames', 'not', 'if', 'then', 'else']
const nonValueKinds = new Set(['Record', 'Transform', 'Date', 'BigInt', 'Uint8Array', 'Symbol'])

function collectUnsupported(schema, root, path, producerSide, depth = 0, found = new Map()) {
  if (!isObject(schema)) {
    found.set(`schema:${path || '<root>'}`, `undecidable-keyword:schema:${path || '<root>'}`)
    return found
  }
  if (own(schema, '$ref')) {
    if (depth >= 3) {
      found.set(`$ref:${path}`, `undecidable-keyword:$ref:${path || '<root>'}`)
      return found
    }
    let target
    try {
      target = resolveRef(root, schema.$ref)
    } catch {
      found.set(`$ref:${path}`, `undecidable-keyword:$ref:${path || '<root>'}`)
      return found
    }
    return collectUnsupported(target, root, path, producerSide, depth + 1, found)
  }
  for (const keyword of forbiddenKeywords) {
    if (own(schema, keyword)) {
      const label = ['if', 'then', 'else'].includes(keyword) && (own(schema, 'if') || own(schema, 'then') || own(schema, 'else')) ? 'if-then-else' : keyword
      found.set(`${label}:${path}`, `undecidable-keyword:${label}:${path || '<root>'}`)
    }
  }
  if (own(schema, 'patternProperties') && Object.keys(schema.patternProperties).length === 1 && Object.hasOwn(schema.patternProperties, '^.*$')) {
    found.delete(`patternProperties:${path}`)
    found.set(`Record:${path}`, `undecidable-keyword:Record:${path || '<root>'}`)
  }
  if (schema.kind && nonValueKinds.has(schema.kind)) {
    found.set(`${schema.kind}:${path}`, `undecidable-keyword:${schema.kind}:${path || '<root>'}`)
  }
  if (own(schema, 'allOf')) {
    for (const member of schema.allOf) collectUnsupported(member, root, path, producerSide, depth, found)
  } else {
    for (const keyword of ['properties', '$defs', 'patternProperties']) {
      if (!isObject(schema[keyword])) continue
      for (const [key, member] of Object.entries(schema[keyword])) collectUnsupported(member, root, pathOf(path, key), producerSide, depth, found)
    }
    for (const keyword of ['items', 'additionalItems', 'additionalProperties', 'contains']) {
      if (Array.isArray(schema[keyword])) schema[keyword].forEach((member, index) => collectUnsupported(member, root, `${path}[${index}]`, producerSide, depth, found))
      else if (isObject(schema[keyword])) collectUnsupported(schema[keyword], root, keyword === 'items' ? `${path}[i]` : path, producerSide, depth, found)
    }
    for (const keyword of ['anyOf', 'oneOf']) {
      if (Array.isArray(schema[keyword])) schema[keyword].forEach((member, index) => collectUnsupported(member, root, `${path}<${index}>`, producerSide, depth, found))
    }
  }
  return found
}

function literals(schema) {
  if (own(schema, 'const')) return [{ key: canonicalJson(schema.const), value: schema.const }]
  if (Array.isArray(schema.enum)) return schema.enum.map((value) => ({ key: canonicalJson(value), value }))
  if (Array.isArray(schema.anyOf) && schema.anyOf.every((member) => isObject(member) && own(member, 'const'))) {
    return schema.anyOf.map((member) => ({ key: canonicalJson(member.const), value: member.const }))
  }
  return null
}

export function representativeValue(schema, root = schema, depth = 0) {
  if (!isObject(schema) || depth > 8) return null
  if (own(schema, '$ref')) return representativeValue(resolveRef(root, schema.$ref), root, depth + 1)
  if (own(schema, 'const')) return clone(schema.const)
  if (Array.isArray(schema.enum)) return clone(schema.enum[0] ?? null)
  if (Array.isArray(schema.anyOf)) return representativeValue(schema.anyOf[0], root, depth + 1)
  if (Array.isArray(schema.oneOf)) return representativeValue(schema.oneOf[0], root, depth + 1)
  if (Array.isArray(schema.allOf)) return representativeValue(schema.allOf[0], root, depth + 1)
  const type = typeOf(schema)
  if (type === 'object') {
    const value = {}
    for (const key of schema.required ?? []) value[key] = representativeValue(schema.properties?.[key] ?? {}, root, depth + 1)
    return value
  }
  if (type === 'array') {
    if (Array.isArray(schema.items)) return schema.items.map((item) => representativeValue(item, root, depth + 1))
    const length = schema.minItems ?? 0
    return Array.from({ length }, () => representativeValue(schema.items ?? {}, root, depth + 1))
  }
  if (type === 'string') return ''
  if (type === 'number' || type === 'integer') return 0
  if (type === 'boolean') return false
  if (type === 'null') return null
  return null
}

function discriminate(members) {
  if (!Array.isArray(members) || members.length === 0) return null
  const keys = new Set(members.flatMap((member) => Object.keys(member.properties ?? {})))
  for (const key of keys) {
    const domains = members.map((member) => {
      const values = literals(member.properties?.[key] ?? {})
      return values === null ? null : new Set(values.map((entry) => entry.key))
    })
    if (domains.some((domain) => domain === null || domain.size === 0)) continue
    const disjoint = domains.every((domain, index) => domains.every((other, otherIndex) => index === otherIndex || [...domain].every((value) => !other.has(value))))
    if (disjoint) return key
  }
  return null
}

function memberLabel(member, discriminator) {
  if (discriminator) {
    const value = literals(member.properties?.[discriminator] ?? {})?.[0]?.value
    if (value !== undefined) return String(value)
  }
  return canonicalJson(member)
}

function compare(producer, consumer, path, stripUnknown, producerRoot, consumerRoot, depth = 0) {
  if (depth > 32) throw new Undecidable('depth', path)
  const p = expand(producer, producerRoot, 0)
  const c = expand(consumer, consumerRoot, 0)
  producer = p.schema
  consumer = c.schema
  const failures = []
  const add = (reason, value) => failures.push({ reason, value })

  if (own(producer, 'allOf')) {
    const memberFailures = producer.allOf.map((member) => compare(member, consumer, path, stripUnknown, producerRoot, consumerRoot, depth + 1))
    if (memberFailures.every((entries) => entries.length === 0)) return []
    throw new Undecidable('allOf', path)
  }
  if (own(consumer, 'allOf')) {
    if (consumer.allOf.length !== 1) throw new Undecidable('allOf', path)
    return compare(producer, consumer.allOf[0], path, stripUnknown, producerRoot, consumerRoot, depth + 1)
  }

  if (own(producer, 'oneOf') || own(consumer, 'oneOf')) {
    const pMembers = producer.anyOf ?? [producer]
    const cMembers = consumer.oneOf ?? [consumer]
    const discriminator = discriminate(cMembers)
    if (discriminator === null) throw new Undecidable('oneOf-indiscriminable', path)
    if (producer.oneOf) {
      return producer.oneOf.flatMap((member) => compare(member, consumer, path, stripUnknown, producerRoot, consumerRoot, depth + 1))
    }
    for (const member of pMembers) {
      const covered = cMembers.some((candidate) => compare(member, candidate, path, stripUnknown, producerRoot, consumerRoot, depth + 1).length === 0)
      if (!covered) add(`union-member-uncovered:${path}:${memberLabel(member, discriminator)}`, representativeValue(member, producerRoot))
    }
    return failures
  }

  const producedLiterals = own(producer, 'anyOf') && own(producer, 'type') ? null : literals(producer)
  const consumedLiterals = literals(consumer)
  if (producedLiterals !== null && consumedLiterals !== null) {
    const accepted = new Set(consumedLiterals.map((entry) => entry.key))
    const singleConst = own(producer, 'const')
    for (const entry of producedLiterals) {
      if (!accepted.has(entry.key)) add(`${singleConst ? 'const-mismatch' : 'enum-value-missing'}:${path}:${entry.value}`, clone(entry.value))
    }
    return failures
  }
  if (producedLiterals !== null && consumedLiterals !== null) {
    const value = representativeValue(producer, producerRoot)
    add(`enum-value-missing:${path}:${value}`, value)
    return failures
  }

  const pMembers = producer.anyOf
  const cMembers = consumer.anyOf
  if (pMembers !== undefined || cMembers !== undefined) {
    const produced = pMembers ?? [producer]
    const consumed = cMembers ?? [consumer]
    for (const member of produced) {
      const covered = consumed.some((candidate) => compare(member, candidate, path, stripUnknown, producerRoot, consumerRoot, depth + 1).length === 0)
      if (!covered) add(`union-member-uncovered:${path}:${own(member, 'const') ? member.const : canonicalJson(member)}`, representativeValue(member, producerRoot))
    }
    return failures
  }

  const producedType = typeOf(producer)
  const consumedType = typeOf(consumer)
  if (producedType === 'unknown' || producedType === 'any') {
    add(`producer-leaf-unbounded:${path}`, representativeValue(producer, producerRoot))
    return failures
  }
  if (consumedType === 'unknown' || consumedType === 'any') return []
  if (producedType !== consumedType && !(producedType === 'integer' && consumedType === 'number')) {
    const value = representativeValue(producer, producerRoot)
    add(`type-not-subsumed:${path}:${producedType} not-in ${consumedType}`, producedType === 'number' && consumedType === 'integer' ? 0.5 : value)
    return failures
  }

  const bounds = producedType === 'string'
    ? [['minLength', 0], ['maxLength', Infinity]]
    : producedType === 'array'
      ? [['minItems', 0], ['maxItems', Infinity]]
      : producedType === 'object'
        ? [['minProperties', 0], ['maxProperties', Infinity]]
        : [['minimum', -Infinity], ['maximum', Infinity]]
  for (const [keyword, fallback] of bounds) {
    const produced = producer[keyword] ?? fallback
    const consumed = consumer[keyword] ?? fallback
    const lower = keyword.startsWith('min')
    if (lower ? produced < consumed : produced > consumed) {
      let value = representativeValue(producer, producerRoot)
      if (producedType === 'string') value = 'x'.repeat(lower ? Math.max(0, consumed - 1) : consumed + 1)
      if (producedType === 'array') value = Array.from({ length: lower ? Math.max(0, consumed - 1) : consumed + 1 }, () => representativeValue(producer.items ?? {}, producerRoot))
      if (producedType === 'number' || producedType === 'integer') return [{
        reason: `bounds-not-subsumed:${path}`,
        value: lower ? Math.min(producer.maximum ?? Infinity, consumed - 1) : Math.max(producer.minimum ?? -Infinity, consumed + 1),
      }]
      if (producedType === 'object') {
        const object = {}
        const keys = [...new Set([...(producer.required ?? []), ...Object.keys(producer.properties ?? {})])]
        for (const key of keys) {
          if (Object.keys(object).length >= produced) break
          object[key] = representativeValue(producer.properties?.[key] ?? {}, producerRoot)
        }
        if (Object.keys(object).length <= consumed && producer.additionalProperties !== false) {
          for (let index = Object.keys(object).length; index <= consumed; index += 1) object[`extra${index}`] = null
        }
        add(`bounds-not-subsumed:${path}`, object)
        continue
      }
      add(`bounds-not-subsumed:${path}`, value)
    }
  }

  if (producedType === 'object') {
    const producedProperties = producer.properties ?? {}
    const consumedProperties = consumer.properties ?? {}
    const producedRequired = new Set(producer.required ?? [])
    const consumedRequired = new Set(consumer.required ?? [])
    const base = representativeValue(producer, producerRoot)
    for (const field of consumedRequired) {
      if (!producedRequired.has(field)) add(`required-missing:${pathOf(path, field)}`, base)
    }
    for (const [key, producedSchema] of Object.entries(producedProperties)) {
      const fieldPath = pathOf(path, key)
      if (own(consumedProperties, key)) {
        for (const failure of compare(producedSchema, consumedProperties[key], fieldPath, stripUnknown, producerRoot, consumerRoot, depth + 1)) {
          add(failure.reason, { ...base, [key]: failure.value })
        }
      } else if (isObject(consumer.additionalProperties)) {
        for (const failure of compare(producedSchema, consumer.additionalProperties, fieldPath, stripUnknown, producerRoot, consumerRoot, depth + 1)) {
          add(failure.reason, { ...base, [key]: failure.value })
        }
      } else if (consumer.additionalProperties === false && !stripUnknown) {
        add(`additional-key-rejected:${fieldPath}:${key}`, { ...base, [key]: representativeValue(producedSchema, producerRoot) })
      }
    }
  }

  if (producedType === 'array') {
    if (Array.isArray(producer.items) || Array.isArray(consumer.items)) {
      const pItems = Array.isArray(producer.items) ? producer.items : null
      const cItems = Array.isArray(consumer.items) ? consumer.items : null
      const pMin = producer.minItems ?? (pItems?.length ?? 0)
      const pMax = producer.maxItems ?? (pItems ? (producer.additionalItems === false ? pItems.length : Infinity) : Infinity)
      const cMin = consumer.minItems ?? (cItems?.length ?? 0)
      const cMax = consumer.maxItems ?? (cItems ? (consumer.additionalItems === false ? cItems.length : Infinity) : Infinity)
      if (pMin < cMin || pMax > cMax) {
        const length = pMax > cMax ? Math.min(pMax, cMax + 1) : Math.max(pMin, cMin - 1)
        const value = Array.from({ length }, (_, index) => representativeValue(pItems?.[index] ?? producer.items ?? producer.additionalItems ?? {}, producerRoot))
        add('tuple-length-not-subsumed:' + path, value)
      }
      const count = Math.max(pItems?.length ?? 0, cItems?.length ?? 0)
      for (let index = 0; index < count; index += 1) {
        const ps = pItems?.[index] ?? producer.items ?? producer.additionalItems
        const cs = cItems?.[index] ?? consumer.items ?? consumer.additionalItems
        if (!isObject(ps) || !isObject(cs)) continue
        for (const failure of compare(ps, cs, `${path}[${index}]`, stripUnknown, producerRoot, consumerRoot, depth + 1)) {
          const value = representativeValue(producer, producerRoot)
          value[index] = failure.value
          add(failure.reason, value)
        }
      }
    } else if (isObject(producer.items) && isObject(consumer.items)) {
      for (const failure of compare(producer.items, consumer.items, `${path}[i]`, stripUnknown, producerRoot, consumerRoot, depth + 1)) {
        add(failure.reason, [failure.value])
      }
    }
  }
  return failures
}

export function subsume(producer, consumer, stripUnknown) {
  const found = new Map()
  collectUnsupported(producer.producerSchema, producer.producerSchema, '', true, 0, found)
  collectUnsupported(consumer.schema, consumer.schema, '', false, 0, found)
  if (found.size > 0) throw new Undecidable('unsupported', '', [...found.values()])
  const failures = compare(producer.producerSchema, consumer.schema, '', stripUnknown === true, producer.producerSchema, consumer.schema)
  return {
    reasons: failures.map((failure) => failure.reason),
    counterexamples: failures.map(({ reason, value }) => ({ reason, value })),
  }
}
