import { Type, type Static } from 'typebox'

export const ExtensionLogWorkflow2ProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogWorkflow2Schema = ExtensionLogWorkflow2ProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogWorkflow2Producer = Static<typeof ExtensionLogWorkflow2ProducerSchema>
export type ExtensionLogWorkflow2 = Static<typeof ExtensionLogWorkflow2Schema>
export const ExtensionLogWorkflow2Contract = {customType:'workflow2:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogWorkflow2ProducerSchema,schema:ExtensionLogWorkflow2Schema} as const
