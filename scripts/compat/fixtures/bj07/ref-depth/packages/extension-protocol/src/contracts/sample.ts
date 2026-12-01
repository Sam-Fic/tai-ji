import { Type } from "typebox"

export const SampleProducerSchema = Type.Object({ "value": {"type":"string"} }, {"required":["value"],"additionalProperties":false})
export const SampleSchema = { ...Type.Object({ value: { $ref: '#/$defs/a' } }, { required: ['value'], additionalProperties: false }), $defs: { a: { $ref: '#/$defs/b' }, b: { $ref: '#/$defs/c' }, c: { $ref: '#/$defs/d' }, d: { type: 'string' } } }
export const SampleContract = {
  id: "sample",
  customType: "sample",
  payload: "details",
  stripUnknown: false,
  producerSchema: SampleProducerSchema,
  schema: SampleSchema,
}
