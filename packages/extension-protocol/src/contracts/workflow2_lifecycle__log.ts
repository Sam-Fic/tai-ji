import { Type, type Static } from 'typebox'

export const ExtensionLogWorkflow2LifecycleProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogWorkflow2LifecycleSchema = ExtensionLogWorkflow2LifecycleProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogWorkflow2LifecycleProducer = Static<typeof ExtensionLogWorkflow2LifecycleProducerSchema>
export type ExtensionLogWorkflow2Lifecycle = Static<typeof ExtensionLogWorkflow2LifecycleSchema>
export const ExtensionLogWorkflow2LifecycleContract = {customType:'workflow2-lifecycle:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogWorkflow2LifecycleProducerSchema,schema:ExtensionLogWorkflow2LifecycleSchema} as const
