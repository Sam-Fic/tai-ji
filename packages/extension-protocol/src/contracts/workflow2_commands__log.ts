import { Type, type Static } from 'typebox'

export const ExtensionLogWorkflow2CommandsProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogWorkflow2CommandsSchema = ExtensionLogWorkflow2CommandsProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogWorkflow2CommandsProducer = Static<typeof ExtensionLogWorkflow2CommandsProducerSchema>
export type ExtensionLogWorkflow2Commands = Static<typeof ExtensionLogWorkflow2CommandsSchema>
export const ExtensionLogWorkflow2CommandsContract = {customType:'workflow2-commands:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogWorkflow2CommandsProducerSchema,schema:ExtensionLogWorkflow2CommandsSchema} as const
