import { Type } from "typebox"

export const SampleProducerSchema = Type.Object({ "outcome": {"type":"string","anyOf":[{"type":"string","const":"done"},{"type":"string","const":"failed"},{"type":"string","const":"cancelled"},{"type":"string","const":"pending"}]} }, {"required":["outcome"],"additionalProperties":false})
export const SampleSchema = Type.Object({ "outcome": {"type":"string","anyOf":[{"type":"string","const":"done"},{"type":"string","const":"failed"},{"type":"string","const":"cancelled"},{"type":"string","const":"pending"}]} }, {"required":["outcome"],"additionalProperties":false})
export const SampleContract = {
  id: "sample",
  customType: "sample",
  payload: "details",
  stripUnknown: false,
  producerSchema: SampleProducerSchema,
  schema: SampleSchema,
}
