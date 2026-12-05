import { Type, type Static } from 'typebox'

export const ExtensionLogRawMirrorProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogRawMirrorSchema = ExtensionLogRawMirrorProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogRawMirrorProducer = Static<typeof ExtensionLogRawMirrorProducerSchema>
export type ExtensionLogRawMirror = Static<typeof ExtensionLogRawMirrorSchema>
export const ExtensionLogRawMirrorContract = {customType:'raw-mirror:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogRawMirrorProducerSchema,schema:ExtensionLogRawMirrorSchema} as const
