import { Type, type Static } from 'typebox'

export const ExtensionLogGoalPlanProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogGoalPlanSchema = ExtensionLogGoalPlanProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogGoalPlanProducer = Static<typeof ExtensionLogGoalPlanProducerSchema>
export type ExtensionLogGoalPlan = Static<typeof ExtensionLogGoalPlanSchema>
export const ExtensionLogGoalPlanContract = {customType:'goal/plan:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogGoalPlanProducerSchema,schema:ExtensionLogGoalPlanSchema} as const
