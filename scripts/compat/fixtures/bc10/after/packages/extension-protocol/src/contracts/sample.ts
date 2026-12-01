import { Type } from "typebox"

export const SampleProducerSchema = Type.Object({ "status": {"type":"string","anyOf":[{"type":"string","const":"closed"},{"type":"string","const":"running"},{"type":"string","const":"paused"}]} }, {"required":["status"],"additionalProperties":false})
export const SampleSchema = Type.Object({ "status": {"type":"string","anyOf":[{"type":"string","const":"closed"},{"type":"string","const":"running"},{"type":"string","const":"paused"}]} }, {"required":["status"],"additionalProperties":false})
export const SampleContract = {
  id: "sample",
  customType: "sample",
  payload: "details",
  stripUnknown: false,
  producerSchema: SampleProducerSchema,
  schema: SampleSchema,
}
