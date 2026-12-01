import { Type, type Static } from 'typebox'

export const GoalContextProducerSchema = Type.Object({}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const GoalContextSchema = GoalContextProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type GoalContextProducer = Static<typeof GoalContextProducerSchema>
export type GoalContext = Static<typeof GoalContextSchema>
export const GoalContextContract = {customType:'goal-context',payload:'details',stripUnknown:true,producerSchema:GoalContextProducerSchema,schema:GoalContextSchema} as const
