import { Type, type Static } from 'typebox'

export const ExtensionLogWorkflowNextProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261222:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogWorkflowNextSchema = ExtensionLogWorkflowNextProducerSchema // oe-exempt:20261222:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogWorkflowNextProducer = Static<typeof ExtensionLogWorkflowNextProducerSchema>
export type ExtensionLogWorkflowNext = Static<typeof ExtensionLogWorkflowNextSchema>
export const ExtensionLogWorkflowNextContract = {customType:'workflow-next:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogWorkflowNextProducerSchema,schema:ExtensionLogWorkflowNextSchema} as const
