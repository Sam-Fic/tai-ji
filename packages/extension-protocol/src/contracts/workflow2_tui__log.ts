import { Type, type Static } from 'typebox'

export const ExtensionLogWorkflow2TuiProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogWorkflow2TuiSchema = ExtensionLogWorkflow2TuiProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogWorkflow2TuiProducer = Static<typeof ExtensionLogWorkflow2TuiProducerSchema>
export type ExtensionLogWorkflow2Tui = Static<typeof ExtensionLogWorkflow2TuiSchema>
export const ExtensionLogWorkflow2TuiContract = {customType:'workflow2-tui:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogWorkflow2TuiProducerSchema,schema:ExtensionLogWorkflow2TuiSchema} as const
