import { Type, type Static } from 'typebox'

export const DetailsSchema = Type.Object({
  id: Type.String(),
  groupId: Type.String({ minLength: 1, maxLength: 35, pattern: '^[A-Za-z0-9._-]+$' }),
}, { required: ['id', 'groupId'], additionalProperties: false })

export type Details = Static<typeof DetailsSchema>

export const contract = {
  id: 'sample-group',
  customType: 'sample-group',
  payload: 'details' as const,
  stripUnknown: true,
  producerSchema: DetailsSchema,
  schema: DetailsSchema,
}
