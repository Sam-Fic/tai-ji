import type { TSchema } from 'typebox'
import { CONTRACTS } from './index'
import { CompatContractViolation, assertDetails } from './assert-core'

// CompatContractViolation / assertDetails 的实体在 assert-core.ts（不 import 全量索引）。
// 本模块保留 re-export：'./contracts/assert' 旧路径消费方（assert.test.ts 等）不受拆分影响。
export { CompatContractViolation, assertDetails } from './assert-core'

export function assertContractPayload(payload: { customType: string; details?: unknown; data?: unknown }): void {
  // hasOwnProperty 只查自有键：裸索引 CONTRACTS 会沿原型链命中原型键（constructor/toString
  // 等）的函数对象 → contract.payload/producerSchema 均为 undefined，未登记 customType 既不
  // 被 COMPAT_NO_SCHEMA 拒绝也不可校验（炸 TypeError/按空载荷面放行），产出断言被绕过。
  // 词表查表不可走原型链，与 state-machine.ts 的 Map 复合键先例同一口径。
  const customType = payload.customType
  const contract = Object.prototype.hasOwnProperty.call(CONTRACTS, customType)
    ? (CONTRACTS as Record<string, { payload: 'details' | 'data'; producerSchema: TSchema; allowAbsentPayload?: boolean }>)[customType]
    : undefined
  if (!contract) throw new CompatContractViolation('COMPAT_NO_SCHEMA', customType)
  const value = payload[contract.payload]
  // 无 details/data 的空载荷面没有业务对象可校验：① schema 无 required（如 scheduler
  // 派发）；② contract 显式登记 allowAbsentPayload（background-bash 收殓补投简报——
  // 收殓时点无时长/成败事实可报，不谎报裁决；登记处见 background-bash.ts）。
  if (value === undefined && (contract.allowAbsentPayload === true || ((contract.producerSchema as { required?: string[] }).required?.length ?? 0) === 0)) return
  assertDetails(contract.producerSchema, payload.customType, value)
}
