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

// pattern 不在 forbidden 清单：两侧逐字相等 = 约束未变（确定性兼容），由 compare 链的
// comparePattern 裁决；不等/单侧在链内升级 Undecidable（见 comparePattern 注释）。
const forbiddenKeywords = ['format', 'patternProperties', 'propertyNames', 'not', 'if', 'then', 'else']
const nonValueKinds = new Set(['Record', 'Transform', 'Date', 'BigInt', 'Uint8Array', 'Symbol'])

function collectUnsupported(schema, root, path, producerSide, depth = 0, found = new Map()) {
  if (!isObject(schema)) {
    found.set(`schema:${path || '<root>'}`, `undecidable-keyword:schema:${path || '<root>'}`)
    return found
  }
  if (own(schema, '$ref')) return followRef(schema, root, path, producerSide, depth, found)
  markForbiddenKeywords(schema, path, found)
  markPatternProperties(schema, path, found)
  markNonValueKind(schema, path, found)
  if (own(schema, 'allOf')) {
    for (const member of schema.allOf) collectUnsupported(member, root, path, producerSide, depth, found)
    return found
  }
  collectChildren(schema, root, path, producerSide, depth, found)
  return found
}

function followRef(schema, root, path, producerSide, depth, found) {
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

const ifThenElseKeywords = ['if', 'then', 'else']

function markForbiddenKeywords(schema, path, found) {
  for (const keyword of forbiddenKeywords) {
    if (!own(schema, keyword)) continue
    const label = ifThenElseKeywords.includes(keyword) && (own(schema, 'if') || own(schema, 'then') || own(schema, 'else')) ? 'if-then-else' : keyword
    found.set(`${label}:${path}`, `undecidable-keyword:${label}:${path || '<root>'}`)
  }
}

// patternProperties 只有一个 `^.*$` 键时语义就是 Record（宽松匹配），不算 undecidable。
function markPatternProperties(schema, path, found) {
  const singleCatchAll = own(schema, 'patternProperties')
    && Object.keys(schema.patternProperties).length === 1
    && Object.hasOwn(schema.patternProperties, '^.*$')
  if (!singleCatchAll) return
  found.delete(`patternProperties:${path}`)
  found.set(`Record:${path}`, `undecidable-keyword:Record:${path || '<root>'}`)
}

function markNonValueKind(schema, path, found) {
  if (schema.kind && nonValueKinds.has(schema.kind)) {
    found.set(`${schema.kind}:${path}`, `undecidable-keyword:${schema.kind}:${path || '<root>'}`)
  }
}

function collectChildren(schema, root, path, producerSide, depth, found) {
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

function literals(schema) {
  if (own(schema, 'const')) return [{ key: canonicalJson(schema.const), value: schema.const }]
  if (Array.isArray(schema.enum)) return schema.enum.map((value) => ({ key: canonicalJson(value), value }))
  if (Array.isArray(schema.anyOf) && schema.anyOf.every((member) => isObject(member) && own(member, 'const'))) {
    return schema.anyOf.map((member) => ({ key: canonicalJson(member.const), value: member.const }))
  }
  return null
}

// 字面快捷形态（$ref / const / enum / anyOf / oneOf / allOf）的样本取值；null = 无快捷形态。
function representativeShortcut(schema, root, depth) {
  if (own(schema, '$ref')) return { value: representativeValue(resolveRef(root, schema.$ref), root, depth + 1) }
  if (own(schema, 'const')) return { value: clone(schema.const) }
  if (Array.isArray(schema.enum)) return { value: clone(schema.enum[0] ?? null) }
  if (Array.isArray(schema.anyOf)) return { value: representativeValue(schema.anyOf[0], root, depth + 1) }
  if (Array.isArray(schema.oneOf)) return { value: representativeValue(schema.oneOf[0], root, depth + 1) }
  if (Array.isArray(schema.allOf)) return { value: representativeValue(schema.allOf[0], root, depth + 1) }
  return null
}

const leafValues = { string: '', number: 0, integer: 0, boolean: false, null: null }

function representativeByType(schema, root, depth) {
  const type = typeOf(schema)
  if (type === 'object') return representativeObject(schema, root, depth)
  if (type === 'array') return representativeArray(schema, root, depth)
  return leafValues[type] ?? null
}

function representativeObject(schema, root, depth) {
  const value = {}
  for (const key of schema.required ?? []) value[key] = representativeValue(schema.properties?.[key] ?? {}, root, depth + 1)
  return value
}

function representativeArray(schema, root, depth) {
  if (Array.isArray(schema.items)) return schema.items.map((item) => representativeValue(item, root, depth + 1))
  const length = schema.minItems ?? 0
  return Array.from({ length }, () => representativeValue(schema.items ?? {}, root, depth + 1))
}

export function representativeValue(schema, root = schema, depth = 0) {
  if (!isObject(schema) || depth > 8) return null
  const shortcut = representativeShortcut(schema, root, depth)
  if (shortcut !== null) return shortcut.value
  return representativeByType(schema, root, depth)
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

// compare 的上下文：path/roots/depth 随递归不变或逐层传递，failures + add 是共亨的收集器。
// 各 compareXxx 阶段函数约定：返回 null = 本阶段不适用（compare 继续下一阶段）；
// 返回数组 = 本阶段已裁决（compare 直接返回该数组）；阶段内部用 ctx.add 收集失败。
function compare(producer, consumer, path, stripUnknown, producerRoot, consumerRoot, depth = 0) {
  if (depth > 32) throw new Undecidable('depth', path)
  const p = expand(producer, producerRoot, 0)
  const c = expand(consumer, consumerRoot, 0)
  const failures = []
  const ctx = {
    path,
    stripUnknown,
    producerRoot,
    consumerRoot,
    depth,
    failures,
    add: (reason, value) => failures.push({ reason, value }),
  }
  const allOf = compareAllOf(p.schema, c.schema, ctx)
  if (allOf !== null) return allOf
  const oneOf = compareOneOf(p.schema, c.schema, ctx)
  if (oneOf !== null) return oneOf
  const literal = compareLiterals(p.schema, c.schema, ctx)
  if (literal !== null) return literal
  const anyOf = compareAnyOf(p.schema, c.schema, ctx)
  if (anyOf !== null) return anyOf
  const producedType = typeOf(p.schema)
  const consumedType = typeOf(c.schema)
  const typeStop = checkTypeCompatibility(p.schema, producedType, consumedType, ctx)
  if (typeStop !== null) return typeStop
  const boundsStop = compareBounds(p.schema, c.schema, producedType, ctx)
  if (boundsStop !== null) return boundsStop
  // pattern 约束：两侧相等继续，不等/单侧直接 Undecidable 升级（comparePattern 抛错）。
  comparePattern(p.schema, c.schema, ctx)
  compareObjectSchema(p.schema, c.schema, producedType, ctx)
  compareArraySchema(p.schema, c.schema, producedType, ctx)
  return failures
}

function compareAllOf(producer, consumer, ctx) {
  if (own(producer, 'allOf')) {
    const memberFailures = producer.allOf.map((member) => compare(member, consumer, ctx.path, ctx.stripUnknown, ctx.producerRoot, ctx.consumerRoot, ctx.depth + 1))
    if (memberFailures.every((entries) => entries.length === 0)) return []
    throw new Undecidable('allOf', ctx.path)
  }
  if (!own(consumer, 'allOf')) return null
  if (consumer.allOf.length !== 1) throw new Undecidable('allOf', ctx.path)
  return compare(producer, consumer.allOf[0], ctx.path, ctx.stripUnknown, ctx.producerRoot, ctx.consumerRoot, ctx.depth + 1)
}

function compareOneOf(producer, consumer, ctx) {
  if (!own(producer, 'oneOf') && !own(consumer, 'oneOf')) return null
  const pMembers = producer.anyOf ?? [producer]
  const cMembers = consumer.oneOf ?? [consumer]
  const discriminator = discriminate(cMembers)
  if (discriminator === null) throw new Undecidable('oneOf-indiscriminable', ctx.path)
  if (producer.oneOf) {
    return producer.oneOf.flatMap((member) => compare(member, consumer, ctx.path, ctx.stripUnknown, ctx.producerRoot, ctx.consumerRoot, ctx.depth + 1))
  }
  const failures = []
  for (const member of pMembers) {
    const covered = cMembers.some((candidate) => compare(member, candidate, ctx.path, ctx.stripUnknown, ctx.producerRoot, ctx.consumerRoot, ctx.depth + 1).length === 0)
    if (!covered) failures.push({ reason: `union-member-uncovered:${ctx.path}:${memberLabel(member, discriminator)}`, value: representativeValue(member, ctx.producerRoot) })
  }
  return failures
}

function compareLiterals(producer, consumer, ctx) {
  const producedLiterals = own(producer, 'anyOf') && own(producer, 'type') ? null : literals(producer)
  const consumedLiterals = literals(consumer)
  if (producedLiterals === null || consumedLiterals === null) return null
  const accepted = new Set(consumedLiterals.map((entry) => entry.key))
  const singleConst = own(producer, 'const')
  const failures = []
  for (const entry of producedLiterals) {
    if (!accepted.has(entry.key)) failures.push({ reason: `${singleConst ? 'const-mismatch' : 'enum-value-missing'}:${ctx.path}:${entry.value}`, value: clone(entry.value) })
  }
  return failures
}

function compareAnyOf(producer, consumer, ctx) {
  const pMembers = producer.anyOf
  const cMembers = consumer.anyOf
  if (pMembers === undefined && cMembers === undefined) return null
  const produced = pMembers ?? [producer]
  const consumed = cMembers ?? [consumer]
  const failures = []
  for (const member of produced) {
    const covered = consumed.some((candidate) => compare(member, candidate, ctx.path, ctx.stripUnknown, ctx.producerRoot, ctx.consumerRoot, ctx.depth + 1).length === 0)
    if (!covered) failures.push({ reason: `union-member-uncovered:${ctx.path}:${own(member, 'const') ? member.const : canonicalJson(member)}`, value: representativeValue(member, ctx.producerRoot) })
  }
  return failures
}

// 类型层裁决：不兼容时收集失败并返回裁决数组；兼容（进入 bounds / properties 比较）返回 null。
function checkTypeCompatibility(producer, producedType, consumedType, ctx) {
  if (producedType === 'unknown' || producedType === 'any') {
    ctx.add(`producer-leaf-unbounded:${ctx.path}`, representativeValue(producer, ctx.producerRoot))
    return ctx.failures
  }
  if (consumedType === 'unknown' || consumedType === 'any') return []
  if (producedType !== consumedType && !(producedType === 'integer' && consumedType === 'number')) {
    const value = representativeValue(producer, ctx.producerRoot)
    ctx.add(`type-not-subsumed:${ctx.path}:${producedType} not-in ${consumedType}`, producedType === 'number' && consumedType === 'integer' ? 0.5 : value)
    return ctx.failures
  }
  return null
}

const boundsByType = {
  string: [['minLength', 0], ['maxLength', Infinity]],
  array: [['minItems', 0], ['maxItems', Infinity]],
  object: [['minProperties', 0], ['maxProperties', Infinity]],
}

function boundsFor(type) {
  return boundsByType[type] ?? [['minimum', -Infinity], ['maximum', Infinity]]
}

// 边界比较：违反时收集失败；数值类型首次违反即整段裁决（返回该数组终止后续阶段）。
// 返回 null = 无数值终止，失败已进 ctx.failures，继续对象/数组阶段。
function compareBounds(producer, consumer, producedType, ctx) {
  for (const [keyword, fallback] of boundsFor(producedType)) {
    const produced = producer[keyword] ?? fallback
    const consumed = consumer[keyword] ?? fallback
    const lower = keyword.startsWith('min')
    if (lower ? produced < consumed : produced > consumed) {
      const stop = boundsViolation(producer, consumer, producedType, produced, consumed, lower, ctx)
      if (stop !== null) return stop
    }
  }
  return null
}

function boundsViolation(producer, consumer, producedType, produced, consumed, lower, ctx) {
  let value = representativeValue(producer, ctx.producerRoot)
  if (producedType === 'string') value = 'x'.repeat(lower ? Math.max(0, consumed - 1) : consumed + 1)
  if (producedType === 'array') value = Array.from({ length: lower ? Math.max(0, consumed - 1) : consumed + 1 }, () => representativeValue(producer.items ?? {}, ctx.producerRoot))
  if (producedType === 'number' || producedType === 'integer') {
    return [{
      reason: `bounds-not-subsumed:${ctx.path}`,
      value: lower ? Math.min(producer.maximum ?? Infinity, consumed - 1) : Math.max(producer.minimum ?? -Infinity, consumed + 1),
    }]
  }
  if (producedType === 'object') {
    ctx.add(`bounds-not-subsumed:${ctx.path}`, boundsCounterexampleObject(producer, produced, consumed, ctx))
    return null
  }
  ctx.add(`bounds-not-subsumed:${ctx.path}`, value)
  return null
}

function boundsCounterexampleObject(producer, produced, consumed, ctx) {
  const object = {}
  const keys = [...new Set([...(producer.required ?? []), ...Object.keys(producer.properties ?? {})])]
  for (const key of keys) {
    if (Object.keys(object).length >= produced) break
    object[key] = representativeValue(producer.properties?.[key] ?? {}, ctx.producerRoot)
  }
  if (Object.keys(object).length <= consumed && producer.additionalProperties !== false) {
    for (let index = Object.keys(object).length; index <= consumed; index += 1) object[`extra${index}`] = null
  }
  return object
}

// pattern 关键字确定性裁决：两侧逐字相等 = 约束未变（兼容，compare 继续后续阶段）；
// 任一侧缺失或不相等 = 保守升级 Undecidable（不猜正则蕴含关系）。违反时抛错而非
// 收集失败，与数值 bounds 的反例枚举路径不同源——无法构造正则反例就无确定性反例。
function comparePattern(producer, consumer, ctx) {
  const produced = own(producer, 'pattern') ? producer.pattern : undefined
  const consumed = own(consumer, 'pattern') ? consumer.pattern : undefined
  if (produced === undefined && consumed === undefined) return
  if (produced !== undefined && produced === consumed) return
  throw new Undecidable('pattern', ctx.path)
}

function compareObjectSchema(producer, consumer, producedType, ctx) {
  if (producedType !== 'object') return
  const producedProperties = producer.properties ?? {}
  const producedRequired = new Set(producer.required ?? [])
  const base = representativeValue(producer, ctx.producerRoot)
  for (const field of consumer.required ?? []) {
    if (!producedRequired.has(field)) ctx.add(`required-missing:${pathOf(ctx.path, field)}`, base)
  }
  for (const [key, producedSchema] of Object.entries(producedProperties)) {
    compareObjectProperty(producer, consumer, producedSchema, key, base, ctx)
  }
}

function compareObjectProperty(producer, consumer, producedSchema, key, base, ctx) {
  const fieldPath = pathOf(ctx.path, key)
  const consumedProperties = consumer.properties ?? {}
  if (own(consumedProperties, key)) {
    for (const failure of compare(producedSchema, consumedProperties[key], fieldPath, ctx.stripUnknown, ctx.producerRoot, ctx.consumerRoot, ctx.depth + 1)) {
      ctx.add(failure.reason, { ...base, [key]: failure.value })
    }
    return
  }
  if (isObject(consumer.additionalProperties)) {
    for (const failure of compare(producedSchema, consumer.additionalProperties, fieldPath, ctx.stripUnknown, ctx.producerRoot, ctx.consumerRoot, ctx.depth + 1)) {
      ctx.add(failure.reason, { ...base, [key]: failure.value })
    }
    return
  }
  if (consumer.additionalProperties === false && !ctx.stripUnknown) {
    ctx.add(`additional-key-rejected:${fieldPath}:${key}`, { ...base, [key]: representativeValue(producedSchema, ctx.producerRoot) })
  }
}

function compareArraySchema(producer, consumer, producedType, ctx) {
  if (producedType !== 'array') return
  if (Array.isArray(producer.items) || Array.isArray(consumer.items)) {
    compareTupleItems(producer, consumer, ctx)
    return
  }
  if (isObject(producer.items) && isObject(consumer.items)) {
    for (const failure of compare(producer.items, consumer.items, `${ctx.path}[i]`, ctx.stripUnknown, ctx.producerRoot, ctx.consumerRoot, ctx.depth + 1)) {
      ctx.add(failure.reason, [failure.value])
    }
  }
}

function tupleBounds(producer, consumer, pItems, cItems) {
  return {
    pMin: producer.minItems ?? (pItems?.length ?? 0),
    pMax: producer.maxItems ?? (pItems ? (producer.additionalItems === false ? pItems.length : Infinity) : Infinity),
    cMin: consumer.minItems ?? (cItems?.length ?? 0),
    cMax: consumer.maxItems ?? (cItems ? (consumer.additionalItems === false ? cItems.length : Infinity) : Infinity),
  }
}

function compareTupleItems(producer, consumer, ctx) {
  const pItems = Array.isArray(producer.items) ? producer.items : null
  const cItems = Array.isArray(consumer.items) ? consumer.items : null
  const { pMin, pMax, cMin, cMax } = tupleBounds(producer, consumer, pItems, cItems)
  if (pMin < cMin || pMax > cMax) {
    const length = pMax > cMax ? Math.min(pMax, cMax + 1) : Math.max(pMin, cMin - 1)
    const value = Array.from({ length }, (_, index) => representativeValue(pItems?.[index] ?? producer.items ?? producer.additionalItems ?? {}, ctx.producerRoot))
    ctx.add('tuple-length-not-subsumed:' + ctx.path, value)
  }
  compareTupleIndices(producer, consumer, pItems, cItems, ctx)
}

function compareTupleIndices(producer, consumer, pItems, cItems, ctx) {
  const count = Math.max(pItems?.length ?? 0, cItems?.length ?? 0)
  for (let index = 0; index < count; index += 1) {
    const ps = pItems?.[index] ?? producer.items ?? producer.additionalItems
    const cs = cItems?.[index] ?? consumer.items ?? consumer.additionalItems
    if (!isObject(ps) || !isObject(cs)) continue
    for (const failure of compare(ps, cs, `${ctx.path}[${index}]`, ctx.stripUnknown, ctx.producerRoot, ctx.consumerRoot, ctx.depth + 1)) {
      const value = representativeValue(producer, ctx.producerRoot)
      value[index] = failure.value
      ctx.add(failure.reason, value)
    }
  }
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
