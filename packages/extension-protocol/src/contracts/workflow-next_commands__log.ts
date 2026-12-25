import { Type, type Static } from 'typebox'

export const ExtensionLogWorkflowNextCommandsProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261222:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogWorkflowNextCommandsSchema = ExtensionLogWorkflowNextCommandsProducerSchema // oe-exempt:20261222:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogWorkflowNextCommandsProducer = Static<typeof ExtensionLogWorkflowNextCommandsProducerSchema>
export type ExtensionLogWorkflowNextCommands = Static<typeof ExtensionLogWorkflowNextCommandsSchema>
export const ExtensionLogWorkflowNextCommandsContract = {customType:'workflow-next-commands:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogWorkflowNextCommandsProducerSchema,schema:ExtensionLogWorkflowNextCommandsSchema} as const
