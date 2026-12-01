import { Type } from "typebox"

export const SampleProducerSchema = Type.Object({ "kind": {"type":"string","const":"record"} }, {"required":["kind"],"additionalProperties":false})
export const SampleSchema = Type.Object({ "kind": {"type":"string","const":"record"} }, {"required":["kind"],"additionalProperties":false})
export const SampleContract = {
  id: "sample",
  customType: "sample",
  payload: "details",
  stripUnknown: false,
  producerSchema: SampleProducerSchema,
  schema: SampleSchema,
}
