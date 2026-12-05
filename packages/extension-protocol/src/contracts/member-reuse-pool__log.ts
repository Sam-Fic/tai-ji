import { Type, type Static } from 'typebox'

export const ExtensionLogMemberReusePoolProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogMemberReusePoolSchema = ExtensionLogMemberReusePoolProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogMemberReusePoolProducer = Static<typeof ExtensionLogMemberReusePoolProducerSchema>
export type ExtensionLogMemberReusePool = Static<typeof ExtensionLogMemberReusePoolSchema>
export const ExtensionLogMemberReusePoolContract = {customType:'member-reuse-pool:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogMemberReusePoolProducerSchema,schema:ExtensionLogMemberReusePoolSchema} as const
