import { Type, type Static } from 'typebox'

export const ExtensionLogRunStateEvidenceProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogRunStateEvidenceSchema = ExtensionLogRunStateEvidenceProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogRunStateEvidenceProducer = Static<typeof ExtensionLogRunStateEvidenceProducerSchema>
export type ExtensionLogRunStateEvidence = Static<typeof ExtensionLogRunStateEvidenceSchema>
export const ExtensionLogRunStateEvidenceContract = {customType:'run-state-evidence:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogRunStateEvidenceProducerSchema,schema:ExtensionLogRunStateEvidenceSchema} as const
