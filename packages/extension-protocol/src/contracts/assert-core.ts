import type { Static, TSchema } from 'typebox'
import { Value } from 'typebox/value'

// 断言纯核：本模块禁止 import contracts/index（94 模块全量急切装载）。CompatContractViolation
// 与 assertDetails 的入参显式携带 schema，按 customType 查全词表的职责只属于 assert.ts 的
// assertContractPayload（未登记 customType 拒绝需要完整 CONTRACTS 索引）。轻量消费方
// （shared message.ts、各 extension 通知链）经 contracts-entry 子出口从本模块取符号，
// 冷载不再被全量索引传染——test-growth CPU 棘轮的 shared → contracts 全索引装载链在此切断。

export class CompatContractViolation extends Error {
  readonly code: 'COMPAT_PRODUCER_SCHEMA_VIOLATION' | 'COMPAT_NO_SCHEMA'
  readonly customType: string
  readonly errors: { path: string; message: string }[]

  constructor(code: CompatContractViolation['code'], customType: string, errors: CompatContractViolation['errors'] = []) {
    super(`${code}: ${customType}${errors.length > 0 ? ` (${errors.map((error) => `${error.path}: ${error.message}`).join('; ')})` : ''}`)
    this.name = 'CompatContractViolation'
    this.code = code
    this.customType = customType
    this.errors = errors
  }
}

export function assertDetails<T extends TSchema>(schema: T, customType: string, value: unknown): Static<T> {
  if (Value.Check(schema, value)) return value as Static<T>
  const errors = [...Value.Errors(schema, value)].map((error) => ({ path: error.instancePath, message: error.message }))
  throw new CompatContractViolation('COMPAT_PRODUCER_SCHEMA_VIOLATION', customType, errors)
}
