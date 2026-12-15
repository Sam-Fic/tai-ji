import { Type, type Static } from 'typebox'

export const ExtensionLogWorkflow2TrayProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogWorkflow2TraySchema = ExtensionLogWorkflow2TrayProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogWorkflow2TrayProducer = Static<typeof ExtensionLogWorkflow2TrayProducerSchema>
export type ExtensionLogWorkflow2Tray = Static<typeof ExtensionLogWorkflow2TraySchema>
export const ExtensionLogWorkflow2TrayContract = {customType:'workflow2-tray:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogWorkflow2TrayProducerSchema,schema:ExtensionLogWorkflow2TraySchema} as const
