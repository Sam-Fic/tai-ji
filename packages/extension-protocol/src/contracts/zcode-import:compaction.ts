import { Type, type Static } from 'typebox'

export const ZcodeImportCompactionProducerSchema = Type.Object({summary:Type.String(),timestamp:Type.Optional(Type.Number())}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ZcodeImportCompactionSchema = ZcodeImportCompactionProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ZcodeImportCompactionProducer = Static<typeof ZcodeImportCompactionProducerSchema>
export type ZcodeImportCompaction = Static<typeof ZcodeImportCompactionSchema>
export const ZcodeImportCompactionContract = {customType:'zcode-import:compaction',payload:'data',stripUnknown:true,producerSchema:ZcodeImportCompactionProducerSchema,schema:ZcodeImportCompactionSchema} as const
