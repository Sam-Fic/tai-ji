import { Type, type Static } from 'typebox'

export const ExtensionLogPiDeliveryPortProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogPiDeliveryPortSchema = ExtensionLogPiDeliveryPortProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogPiDeliveryPortProducer = Static<typeof ExtensionLogPiDeliveryPortProducerSchema>
export type ExtensionLogPiDeliveryPort = Static<typeof ExtensionLogPiDeliveryPortSchema>
export const ExtensionLogPiDeliveryPortContract = {customType:'pi-delivery-port:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogPiDeliveryPortProducerSchema,schema:ExtensionLogPiDeliveryPortSchema} as const
