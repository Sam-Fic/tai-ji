import { Type } from "typebox"

export const SampleProducerSchema = Type.Object({ "record": { anyOf: [Type.Object({ "kind": {"type":"string","const":"single"} }, {"required":["kind"],"additionalProperties":false}), Type.Object({ "kind": {"type":"string","const":"batch"} }, {"required":["kind"],"additionalProperties":false}), Type.Object({ "kind": {"type":"string","const":"stream"} }, {"required":["kind"],"additionalProperties":false})] } }, {"required":["record"],"additionalProperties":false})
export const SampleSchema = Type.Object({ "record": { anyOf: [Type.Object({ "kind": {"type":"string","const":"single"} }, {"required":["kind"],"additionalProperties":false}), Type.Object({ "kind": {"type":"string","const":"batch"} }, {"required":["kind"],"additionalProperties":false}), Type.Object({ "kind": {"type":"string","const":"stream"} }, {"required":["kind"],"additionalProperties":false})] } }, {"required":["record"],"additionalProperties":false})
export const SampleContract = {
  id: "sample",
  customType: "sample",
  payload: "details",
  stripUnknown: false,
  producerSchema: SampleProducerSchema,
  schema: SampleSchema,
}
