import { Type, type Static } from 'typebox'

export const PlanContextProducerSchema = Type.Object({}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const PlanContextSchema = PlanContextProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type PlanContextProducer = Static<typeof PlanContextProducerSchema>
export type PlanContext = Static<typeof PlanContextSchema>
export const PlanContextContract = {customType:'plan-context',payload:'details',stripUnknown:true,producerSchema:PlanContextProducerSchema,schema:PlanContextSchema} as const
