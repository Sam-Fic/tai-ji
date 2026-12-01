import { Type, type Static } from 'typebox'

export const ExtensionLogRetryRulesProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogRetryRulesSchema = ExtensionLogRetryRulesProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogRetryRulesProducer = Static<typeof ExtensionLogRetryRulesProducerSchema>
export type ExtensionLogRetryRules = Static<typeof ExtensionLogRetryRulesSchema>
export const ExtensionLogRetryRulesContract = {customType:'retry-rules:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogRetryRulesProducerSchema,schema:ExtensionLogRetryRulesSchema} as const
