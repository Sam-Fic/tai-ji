import { Type, type Static } from 'typebox'

export const GoalLogProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.String(),component:Type.String(),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const GoalLogSchema = GoalLogProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type GoalLogProducer = Static<typeof GoalLogProducerSchema>
export type GoalLog = Static<typeof GoalLogSchema>
export const GoalLogContract = {customType:'goal:log',payload:'data',stripUnknown:true,producerSchema:GoalLogProducerSchema,schema:GoalLogSchema} as const
