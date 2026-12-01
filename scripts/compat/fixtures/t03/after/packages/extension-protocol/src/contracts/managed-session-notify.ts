import { Type, type Static } from 'typebox'

export const DetailsSchema = Type.Object({
  id: Type.String(),
  status: Type.Union([Type.Literal('closed'), Type.Literal('running')]),
  result: Type.String(),
}, { required: ['id', 'status', 'result'], additionalProperties: false })

export type Details = Static<typeof DetailsSchema>

export const contract = {
  id: 'managed-session-notify',
  customType: 'managed-session-notify',
  payload: 'details' as const,
  stripUnknown: true,
  producerSchema: DetailsSchema,
  schema: DetailsSchema,
}
