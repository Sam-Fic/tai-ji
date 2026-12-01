import { Type } from "typebox"

export const SampleProducerSchema = Type.Object({ "status": {"type":"string","anyOf":[{"type":"string","const":"open"},{"type":"string","const":"done"}]}, "count": {"type":"number"}, "note": {"type":"string"} }, {"required":["status","count"],"additionalProperties":false})
export const SampleSchema = Type.Object({ "status": {"type":"string","anyOf":[{"type":"string","const":"open"},{"type":"string","const":"done"}]}, "count": {"type":"number"}, "note": {"type":"string"} }, {"required":["status","count"],"additionalProperties":false})
export const SampleContract = {
  id: "sample",
  customType: "sample",
  payload: "details",
  stripUnknown: false,
  producerSchema: SampleProducerSchema,
  schema: SampleSchema,
}
