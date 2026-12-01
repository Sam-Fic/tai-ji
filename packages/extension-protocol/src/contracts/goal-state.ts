import { Type, type Static } from 'typebox'

export const GoalStateProducerSchema = Type.Object({goalId:Type.String({minLength:1}),objective:Type.String(),successCriteria:Type.Optional(Type.Array(Type.String())),slug:Type.Optional(Type.String()),status:Type.Union([Type.Literal('active'),Type.Literal('paused'),Type.Literal('blocked'),Type.Literal('complete'),Type.Literal('budget_limited'),Type.Literal('cancelled')]),tokensUsed:Type.Number(),timeStartedAt:Type.Number(),timeUsedSeconds:Type.Number(),budget:Type.Object({tokenBudget:Type.Optional(Type.Number())}, {additionalProperties:false}),budgetLimitSteeringSent:Type.Boolean(),lastBlockerReason:Type.Union([Type.String(),Type.Null()]),tokenWarning70Sent:Type.Boolean(),tokenWarning90Sent:Type.Boolean(),lastTurnTokensUsed:Type.Number(),currentTurnIndex:Type.Number(),lastDeferredPendingIds:Type.Array(Type.String())}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const GoalStateSchema = GoalStateProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type GoalStateProducer = Static<typeof GoalStateProducerSchema>
export type GoalState = Static<typeof GoalStateSchema>
export const GoalStateContract = {customType:'goal-state',payload:'data',stripUnknown:true,producerSchema:GoalStateProducerSchema,schema:GoalStateSchema} as const
