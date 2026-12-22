import { Type, type Static } from 'typebox'

export const ExtensionLogModelConfigProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogModelConfigSchema = ExtensionLogModelConfigProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogModelConfigProducer = Static<typeof ExtensionLogModelConfigProducerSchema>
export type ExtensionLogModelConfig = Static<typeof ExtensionLogModelConfigSchema>
export const ExtensionLogModelConfigContract = {customType:'model-config:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogModelConfigProducerSchema,schema:ExtensionLogModelConfigSchema} as const
