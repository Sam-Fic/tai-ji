import { Type, type Static } from 'typebox'

export const ExtensionLogWorkflowNextTrayProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261222:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogWorkflowNextTraySchema = ExtensionLogWorkflowNextTrayProducerSchema // oe-exempt:20261222:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogWorkflowNextTrayProducer = Static<typeof ExtensionLogWorkflowNextTrayProducerSchema>
export type ExtensionLogWorkflowNextTray = Static<typeof ExtensionLogWorkflowNextTraySchema>
export const ExtensionLogWorkflowNextTrayContract = {customType:'workflow-next-tray:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogWorkflowNextTrayProducerSchema,schema:ExtensionLogWorkflowNextTraySchema} as const
