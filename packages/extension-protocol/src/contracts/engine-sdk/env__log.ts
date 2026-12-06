import { Type, type Static } from 'typebox'

export const ExtensionLogEngineSdkEnvProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogEngineSdkEnvSchema = ExtensionLogEngineSdkEnvProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogEngineSdkEnvProducer = Static<typeof ExtensionLogEngineSdkEnvProducerSchema>
export type ExtensionLogEngineSdkEnv = Static<typeof ExtensionLogEngineSdkEnvSchema>
export const ExtensionLogEngineSdkEnvContract = {customType:'engine-sdk/env:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogEngineSdkEnvProducerSchema,schema:ExtensionLogEngineSdkEnvSchema} as const
