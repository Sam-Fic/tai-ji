import { Type } from "typebox"

export const SampleProducerSchema = Type.Object({ "startedAt": {"type":"integer"}, "error": {"type":"string"} }, {"required":["startedAt","error"],"additionalProperties":false})
export const SampleSchema = Type.Object({ "startedAt": {"type":"integer"}, "error": {"type":"string"} }, {"required":["startedAt","error"],"additionalProperties":false})
export const SampleContract = {
  id: "sample",
  customType: "sample",
  payload: "details",
  stripUnknown: false,
  producerSchema: SampleProducerSchema,
  schema: SampleSchema,
}
