import { Type } from "typebox"

export const SampleProducerSchema = { allOf: [Type.Object({ "value": {"type":"string"} }, {"required":["value"],"additionalProperties":false}), Type.Object({ "other": {"type":"string"} }, {"required":[],"additionalProperties":false})] }
export const SampleSchema = { allOf: [Type.Object({ "value": {"type":"string"} }, {"required":["value"],"additionalProperties":false}), Type.Object({ "other": {"type":"string"} }, {"required":[],"additionalProperties":false})] }
export const SampleContract = {
  id: "sample",
  customType: "sample",
  payload: "details",
  stripUnknown: false,
  producerSchema: SampleProducerSchema,
  schema: SampleSchema,
}
