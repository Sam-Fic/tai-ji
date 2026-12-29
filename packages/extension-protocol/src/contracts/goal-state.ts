import { Type, type Static } from 'typebox'

// D50 放宽：仅 goalId/objective/status 必填；lastBlockerReason 缺省 null、
// currentTurnIndex 缺省 0、lastDeferredPendingIds 缺省 []（旧 entry 缺键不 throw 不丢 Goal）。
// 预算族键（tokensUsed/timeStartedAt/timeUsedSeconds/budget/budgetLimitSteeringSent/
// tokenWarning70Sent/tokenWarning90Sent/lastTurnTokensUsed）已退役，stripUnknown 读侧剥掉。

export const GoalStateProducerSchema = Type.Object({goalId:Type.String({minLength:1}),objective:Type.String(),successCriteria:Type.Optional(Type.Array(Type.String())),slug:Type.Optional(Type.String()),status:Type.Union([Type.Literal('active'),Type.Literal('paused'),Type.Literal('blocked'),Type.Literal('complete'),Type.Literal('cancelled')]),lastBlockerReason:Type.Optional(Type.Union([Type.String(),Type.Null()])),currentTurnIndex:Type.Optional(Type.Number()),lastDeferredPendingIds:Type.Optional(Type.Array(Type.String())),noAsk:Type.Optional(Type.Boolean()),noProgressTurns:Type.Optional(Type.Number()),cancelReason:Type.Optional(Type.String())}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const GoalStateSchema = GoalStateProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type GoalStateProducer = Static<typeof GoalStateProducerSchema>
export type GoalState = Static<typeof GoalStateSchema>
export const GoalStateContract = {customType:'goal-state',payload:'data',stripUnknown:true,producerSchema:GoalStateProducerSchema,schema:GoalStateSchema} as const
