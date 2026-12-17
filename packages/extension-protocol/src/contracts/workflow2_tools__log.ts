import { Type, type Static } from 'typebox'

export const ExtensionLogWorkflow2ToolsProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogWorkflow2ToolsSchema = ExtensionLogWorkflow2ToolsProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogWorkflow2ToolsProducer = Static<typeof ExtensionLogWorkflow2ToolsProducerSchema>
export type ExtensionLogWorkflow2Tools = Static<typeof ExtensionLogWorkflow2ToolsSchema>
export const ExtensionLogWorkflow2ToolsContract = {customType:'workflow2-tools:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogWorkflow2ToolsProducerSchema,schema:ExtensionLogWorkflow2ToolsSchema} as const
