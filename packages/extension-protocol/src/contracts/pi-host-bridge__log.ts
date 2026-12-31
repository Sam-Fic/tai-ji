import { Type, type Static } from 'typebox'

export const ExtensionLogPiHostBridgeProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261228:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogPiHostBridgeSchema = ExtensionLogPiHostBridgeProducerSchema // oe-exempt:20261228:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogPiHostBridgeProducer = Static<typeof ExtensionLogPiHostBridgeProducerSchema>
export type ExtensionLogPiHostBridge = Static<typeof ExtensionLogPiHostBridgeSchema>
export const ExtensionLogPiHostBridgeContract = {customType:'pi-host-bridge:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogPiHostBridgeProducerSchema,schema:ExtensionLogPiHostBridgeSchema} as const
