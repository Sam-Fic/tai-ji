import { createHash } from 'node:crypto'

export const CANONICAL_VERSION = 1

function compareCodePoints(left, right) {
  const a = left[Symbol.iterator]()
  const b = right[Symbol.iterator]()
  for (;;) {
    const nextA = a.next()
    const nextB = b.next()
    if (nextA.done || nextB.done) return nextA.done === nextB.done ? 0 : nextA.done ? -1 : 1
    const difference = nextA.value.codePointAt(0) - nextB.value.codePointAt(0)
    if (difference !== 0) return difference
  }
}

function normalize(value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => normalize(item) ?? null)
  const result = {}
  for (const key of Object.keys(value).sort(compareCodePoints)) {
    const item = value[key]
    if (item !== undefined && typeof item !== 'function' && typeof item !== 'symbol') {
      result[key] = normalize(item)
    }
  }
  return result
}

export function canonicalJson(value) {
  const json = JSON.stringify(normalize(value))
  if (json === undefined) throw new TypeError('CANONICAL_VALUE_UNSUPPORTED')
  return json
}

export function sha1(value) {
  return createHash('sha1').update(canonicalJson(value)).digest('hex')
}

// TypeBox 的运行时辅助字段不参与接受集；其余 schema 字段全部保留。
// stripUnknown 也进入哈希，避免消费侧剥离策略变化被快速通道掩盖。
export function producerHash(producerSchema, stripUnknown) {
  return sha1({ schema: producerSchema, stripUnknown: stripUnknown === true })
}

export function consumerHash(consumerSchema, stripUnknown) {
  return sha1({ schema: consumerSchema, stripUnknown: stripUnknown === true })
}
