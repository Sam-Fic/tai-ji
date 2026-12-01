import { Type, type Static } from 'typebox'

export const GoalContextExceededProducerSchema = Type.Object({}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const GoalContextExceededSchema = GoalContextExceededProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type GoalContextExceededProducer = Static<typeof GoalContextExceededProducerSchema>
export type GoalContextExceeded = Static<typeof GoalContextExceededSchema>
export const GoalContextExceededContract = {customType:'goal-context-exceeded',payload:'details',stripUnknown:true,producerSchema:GoalContextExceededProducerSchema,schema:GoalContextExceededSchema} as const
