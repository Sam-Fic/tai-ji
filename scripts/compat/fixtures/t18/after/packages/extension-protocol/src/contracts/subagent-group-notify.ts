import { Type, type Static } from 'typebox'

// producer 与 consumer 的 groupId pattern 逐字相等（约束未变），consumer 另收可选 note：
// 本 fixture 必须走 compare 判 compatible（fastPath 不命中）——防回潮（pattern 曾被
// 无差别判 undecidable）。
export const ProducerSchema = Type.Object({
  id: Type.String(),
  groupId: Type.String({ minLength: 1, maxLength: 35, pattern: '^[A-Za-z0-9._-]+$' }),
}, { required: ['id', 'groupId'], additionalProperties: false })

export const ConsumerSchema = Type.Object({
  id: Type.String(),
  groupId: Type.String({ minLength: 1, maxLength: 35, pattern: '^[A-Za-z0-9._-]+$' }),
  note: Type.Optional(Type.String()),
}, { required: ['id', 'groupId'], additionalProperties: false })

export type Details = Static<typeof ProducerSchema>

export const contract = {
  id: 'sample-group',
  customType: 'sample-group',
  payload: 'details' as const,
  stripUnknown: true,
  producerSchema: ProducerSchema,
  schema: ConsumerSchema,
}
