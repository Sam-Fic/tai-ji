import { Type } from "typebox"

export const SampleProducerSchema = Type.Object({ "record": { oneOf: [Type.Object({ "value": {"type":"string"} }, {"required":["value"],"additionalProperties":false}), Type.Object({ "value": {"type":"number"} }, {"required":["value"],"additionalProperties":false})] } }, {"required":["record"],"additionalProperties":false})
export const SampleSchema = Type.Object({ "record": { oneOf: [Type.Object({ "value": {"type":"string"} }, {"required":["value"],"additionalProperties":false}), Type.Object({ "value": {"type":"number"} }, {"required":["value"],"additionalProperties":false})] } }, {"required":["record"],"additionalProperties":false})
export const SampleContract = {
  id: "sample",
  customType: "sample",
  payload: "details",
  stripUnknown: false,
  producerSchema: SampleProducerSchema,
  schema: SampleSchema,
}
