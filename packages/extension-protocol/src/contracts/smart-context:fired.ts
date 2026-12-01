import { Type, type Static } from 'typebox'

export const SmartContextFiredProducerSchema = Type.Object({tiers:Type.Array(Type.String()),tokens:Type.Number()}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const SmartContextFiredSchema = SmartContextFiredProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type SmartContextFiredProducer = Static<typeof SmartContextFiredProducerSchema>
export type SmartContextFired = Static<typeof SmartContextFiredSchema>
export const SmartContextFiredContract = {customType:'smart-context:fired',payload:'data',stripUnknown:true,producerSchema:SmartContextFiredProducerSchema,schema:SmartContextFiredSchema} as const
