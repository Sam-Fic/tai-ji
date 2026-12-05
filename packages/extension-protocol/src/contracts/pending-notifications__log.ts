import { Type, type Static } from 'typebox'

export const ExtensionLogPendingNotificationsProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogPendingNotificationsSchema = ExtensionLogPendingNotificationsProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogPendingNotificationsProducer = Static<typeof ExtensionLogPendingNotificationsProducerSchema>
export type ExtensionLogPendingNotifications = Static<typeof ExtensionLogPendingNotificationsSchema>
export const ExtensionLogPendingNotificationsContract = {customType:'pending-notifications:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogPendingNotificationsProducerSchema,schema:ExtensionLogPendingNotificationsSchema} as const
