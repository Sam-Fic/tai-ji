import { Type, type Static } from 'typebox'

export const ExtensionLogRecordEventsProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogRecordEventsSchema = ExtensionLogRecordEventsProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogRecordEventsProducer = Static<typeof ExtensionLogRecordEventsProducerSchema>
export type ExtensionLogRecordEvents = Static<typeof ExtensionLogRecordEventsSchema>
export const ExtensionLogRecordEventsContract = {customType:'record-events:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogRecordEventsProducerSchema,schema:ExtensionLogRecordEventsSchema} as const
