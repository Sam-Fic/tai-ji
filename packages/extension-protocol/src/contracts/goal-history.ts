import { Type, type Static } from 'typebox'

export const GoalHistoryProducerSchema = Type.Object({goalId:Type.String({minLength:1}),objective:Type.String(),successCriteria:Type.Optional(Type.Array(Type.String())),slug:Type.Optional(Type.String()),status:Type.String(),elapsedSeconds:Type.Number(),timestamp:Type.Number()}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const GoalHistorySchema = GoalHistoryProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type GoalHistoryProducer = Static<typeof GoalHistoryProducerSchema>
export type GoalHistory = Static<typeof GoalHistorySchema>
export const GoalHistoryContract = {customType:'goal-history',payload:'data',stripUnknown:true,producerSchema:GoalHistoryProducerSchema,schema:GoalHistorySchema} as const
