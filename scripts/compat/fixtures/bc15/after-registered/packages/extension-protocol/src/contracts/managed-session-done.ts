import { Type } from "typebox"

export const ManagedSessionDoneProducerSchema = Type.Object({ "status": {"type":"string","anyOf":[{"type":"string","const":"open"},{"type":"string","const":"done"}]} }, {"required":["status"],"additionalProperties":false})
export const ManagedSessionDoneSchema = Type.Object({ "status": {"type":"string","anyOf":[{"type":"string","const":"open"},{"type":"string","const":"done"}]} }, {"required":["status"],"additionalProperties":false})
export const ManagedSessionDoneContract = {
  id: "managed-session-done",
  customType: "managed-session-done",
  payload: "details",
  stripUnknown: false,
  producerSchema: ManagedSessionDoneProducerSchema,
  schema: ManagedSessionDoneSchema,
}
