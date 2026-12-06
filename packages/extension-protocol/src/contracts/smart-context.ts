import { Type, type Static } from 'typebox'

export const SmartContextProducerSchema = Type.Object({source:Type.Optional(Type.String()),tokens:Type.Optional(Type.Number()),percent:Type.Optional(Type.Number()),contextWindow:Type.Optional(Type.Number()),crossedTiers:Type.Optional(Type.Array(Type.Number())),crossedTierOrdinals:Type.Optional(Type.Array(Type.Number())),tierCount:Type.Optional(Type.Number()),firedAt:Type.Optional(Type.Number()),advice:Type.Optional(Type.String()),reason:Type.Optional(Type.String()),circuitBreakerOpen:Type.Optional(Type.Boolean()),compactionId:Type.Optional(Type.String())}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const SmartContextSchema = SmartContextProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type SmartContextProducer = Static<typeof SmartContextProducerSchema>
export type SmartContext = Static<typeof SmartContextSchema>
export const SmartContextContract = {customType:'smart-context',payload:'details',stripUnknown:true,producerSchema:SmartContextProducerSchema,schema:SmartContextSchema} as const
