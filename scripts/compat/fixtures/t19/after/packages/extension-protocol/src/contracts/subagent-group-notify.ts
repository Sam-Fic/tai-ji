import { Type, type Static } from 'typebox'

// consumer 收紧了 pattern（两侧不再逐字相等）：必须保守判 undecidable，
// 不猜正则蕴含关系。
export const ProducerSchema = Type.Object({
  id: Type.String(),
  groupId: Type.String({ minLength: 1, maxLength: 35, pattern: '^[A-Za-z0-9._-]+$' }),
}, { required: ['id', 'groupId'], additionalProperties: false })

export const ConsumerSchema = Type.Object({
  id: Type.String(),
  groupId: Type.String({ minLength: 1, maxLength: 35, pattern: '^[a-z0-9._-]+$' }),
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
