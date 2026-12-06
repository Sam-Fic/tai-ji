import { Type } from "typebox"

export const SampleProducerSchema = Type.Object({ "value": {"type":"string"} }, {"required":["value"],"additionalProperties":false})
export const SampleSchema = Type.Object({ "value": Type.Unsafe({ kind: "Date" }) }, {"required":["value"],"additionalProperties":false})
export const SampleContract = {
  id: "sample",
  customType: "sample",
  payload: "details",
  stripUnknown: false,
  producerSchema: SampleProducerSchema,
  schema: SampleSchema,
}
