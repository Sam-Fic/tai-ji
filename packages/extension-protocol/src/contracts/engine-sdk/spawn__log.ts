import { Type, type Static } from 'typebox'

export const ExtensionLogEngineSdkSpawnProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogEngineSdkSpawnSchema = ExtensionLogEngineSdkSpawnProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogEngineSdkSpawnProducer = Static<typeof ExtensionLogEngineSdkSpawnProducerSchema>
export type ExtensionLogEngineSdkSpawn = Static<typeof ExtensionLogEngineSdkSpawnSchema>
export const ExtensionLogEngineSdkSpawnContract = {customType:'engine-sdk/spawn:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogEngineSdkSpawnProducerSchema,schema:ExtensionLogEngineSdkSpawnSchema} as const
