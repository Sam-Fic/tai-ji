import { Type, type Static } from 'typebox'

export const ManagedSessionNotifyProducerSchema = Type.Object({ // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
  notifyId: Type.String({ minLength: 1 }), sessionId: Type.Optional(Type.String({ minLength: 1 })), reason: Type.String(), fulfills: Type.Number(), label: Type.String(),
}, { additionalProperties: false })
export const ManagedSessionNotifySchema = Type.Object({ // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
  notifyId: Type.String({ minLength: 1 }), sessionId: Type.Optional(Type.String({ minLength: 1 })), reason: Type.Optional(Type.Union([Type.Literal('completed'), Type.Literal('failed'), Type.Literal('stopped'), Type.Literal('exited'), Type.Literal('deleted'), Type.Literal('cancelled'), Type.Literal('orphaned')])), status: Type.Optional(Type.String()), fulfills: Type.Optional(Type.Number()), label: Type.Optional(Type.String()),
}, { additionalProperties: false })
export type ManagedSessionNotifyProducer = Static<typeof ManagedSessionNotifyProducerSchema>
export type ManagedSessionNotify = Static<typeof ManagedSessionNotifySchema>
export const ManagedSessionNotifyContract = { customType: 'managed-session-notify', payload: 'details', stripUnknown: true, producerSchema: ManagedSessionNotifyProducerSchema, schema: ManagedSessionNotifySchema, isCompleteNotify: true } as const
