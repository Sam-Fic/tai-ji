import { Type, type Static } from 'typebox'

export const ExtensionLogWorkflowNextToolsProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261222:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogWorkflowNextToolsSchema = ExtensionLogWorkflowNextToolsProducerSchema // oe-exempt:20261222:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogWorkflowNextToolsProducer = Static<typeof ExtensionLogWorkflowNextToolsProducerSchema>
export type ExtensionLogWorkflowNextTools = Static<typeof ExtensionLogWorkflowNextToolsSchema>
export const ExtensionLogWorkflowNextToolsContract = {customType:'workflow-next-tools:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogWorkflowNextToolsProducerSchema,schema:ExtensionLogWorkflowNextToolsSchema} as const
