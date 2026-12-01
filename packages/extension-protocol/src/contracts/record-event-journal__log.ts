import { Type, type Static } from 'typebox'

export const ExtensionLogRecordEventJournalProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogRecordEventJournalSchema = ExtensionLogRecordEventJournalProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogRecordEventJournalProducer = Static<typeof ExtensionLogRecordEventJournalProducerSchema>
export type ExtensionLogRecordEventJournal = Static<typeof ExtensionLogRecordEventJournalSchema>
export const ExtensionLogRecordEventJournalContract = {customType:'record-event-journal:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogRecordEventJournalProducerSchema,schema:ExtensionLogRecordEventJournalSchema} as const
