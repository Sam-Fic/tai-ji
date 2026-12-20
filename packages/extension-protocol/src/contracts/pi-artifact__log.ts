import { Type, type Static } from 'typebox'

export const ExtensionLogPiArtifactProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261218:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogPiArtifactSchema = ExtensionLogPiArtifactProducerSchema // oe-exempt:20261218:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogPiArtifactProducer = Static<typeof ExtensionLogPiArtifactProducerSchema>
export type ExtensionLogPiArtifact = Static<typeof ExtensionLogPiArtifactSchema>
export const ExtensionLogPiArtifactContract = {customType:'pi-artifact:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogPiArtifactProducerSchema,schema:ExtensionLogPiArtifactSchema} as const
