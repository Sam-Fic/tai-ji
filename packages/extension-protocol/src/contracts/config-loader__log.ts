import { Type, type Static } from 'typebox'

export const ExtensionLogConfigLoaderProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogConfigLoaderSchema = ExtensionLogConfigLoaderProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogConfigLoaderProducer = Static<typeof ExtensionLogConfigLoaderProducerSchema>
export type ExtensionLogConfigLoader = Static<typeof ExtensionLogConfigLoaderSchema>
export const ExtensionLogConfigLoaderContract = {customType:'config-loader:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogConfigLoaderProducerSchema,schema:ExtensionLogConfigLoaderSchema} as const
