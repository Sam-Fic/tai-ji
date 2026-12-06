import { Type, type Static } from 'typebox'

export const StructuredOutputRetryReminderProducerSchema = Type.Object({}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const StructuredOutputRetryReminderSchema = StructuredOutputRetryReminderProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type StructuredOutputRetryReminderProducer = Static<typeof StructuredOutputRetryReminderProducerSchema>
export type StructuredOutputRetryReminder = Static<typeof StructuredOutputRetryReminderSchema>
export const StructuredOutputRetryReminderContract = {customType:'structured-output:retry-reminder',payload:'details',stripUnknown:true,producerSchema:StructuredOutputRetryReminderProducerSchema,schema:StructuredOutputRetryReminderSchema} as const
