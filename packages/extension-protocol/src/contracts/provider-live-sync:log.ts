import { Type, type Static } from 'typebox'

export const ExtensionLogProviderLiveSyncProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogProviderLiveSyncSchema = ExtensionLogProviderLiveSyncProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogProviderLiveSyncProducer = Static<typeof ExtensionLogProviderLiveSyncProducerSchema>
export type ExtensionLogProviderLiveSync = Static<typeof ExtensionLogProviderLiveSyncSchema>
export const ExtensionLogProviderLiveSyncContract = {customType:'provider-live-sync:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogProviderLiveSyncProducerSchema,schema:ExtensionLogProviderLiveSyncSchema} as const
