import type { Static, TSchema } from 'typebox'
import { Value } from 'typebox/value'
import { CONTRACTS } from './index'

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

export function assertContractPayload(payload: { customType: string; details?: unknown; data?: unknown }): void {
  const contract = (CONTRACTS as Record<string, { payload: 'details' | 'data'; producerSchema: TSchema; allowAbsentPayload?: boolean }>)[payload.customType]
  if (!contract) throw new CompatContractViolation('COMPAT_NO_SCHEMA', payload.customType)
  const value = payload[contract.payload]
  // 无 details/data 的空载荷面没有业务对象可校验：① schema 无 required（如 scheduler
  // 派发）；② contract 显式登记 allowAbsentPayload（background-bash 收殓补投简报——
  // 收殓时点无时长/成败事实可报，不谎报裁决；登记处见 background-bash.ts）。
  if (value === undefined && (contract.allowAbsentPayload === true || Object.keys((contract.producerSchema as { required?: Record<string, unknown> }).required ?? {}).length === 0)) return
  assertDetails(contract.producerSchema, payload.customType, value)
}
