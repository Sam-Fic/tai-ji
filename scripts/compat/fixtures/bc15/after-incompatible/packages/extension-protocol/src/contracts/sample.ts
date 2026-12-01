import { Type } from "typebox"

export const SampleProducerSchema = Type.Object({ "status": {"type":"string","anyOf":[{"type":"string","const":"open"}]} }, {"required":["status"],"additionalProperties":false})
export const SampleSchema = Type.Object({ "status": {"type":"string","anyOf":[{"type":"string","const":"open"}]} }, {"required":["status"],"additionalProperties":false})
export const SampleContract = {
  id: "sample",
  customType: "sample",
  payload: "details",
  stripUnknown: false,
  producerSchema: SampleProducerSchema,
  schema: SampleSchema,
}
