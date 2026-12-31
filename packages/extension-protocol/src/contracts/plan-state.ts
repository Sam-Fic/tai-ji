import { Type, type Static } from 'typebox'

export const PlanStateProducerSchema = Type.Object({isActive:Type.Boolean(),planFilePath:Type.String(),requirement:Type.String(),templateName:Type.String(),templateProvided:Type.Optional(Type.Boolean()),skills:Type.Array(Type.String()),docs:Type.Array(Type.Object({fileName:Type.String(),absPath:Type.String(),sourceSkill:Type.String(),version:Type.Number(),artifactId:Type.Optional(Type.String())}, {additionalProperties:false})),state:Type.Union([Type.Literal('idle'),Type.Literal('planning'),Type.Literal('reviewing'),Type.Literal('revising'),Type.Literal('approved'),Type.Literal('dispatching'),Type.Literal('completed'),Type.Literal('exited')]),selfReview:Type.Optional(Type.String()),resumeHint:Type.Optional(Type.String()),lastSubmitReviewDocsFingerprint:Type.Optional(Type.String())}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const PlanStateSchema = PlanStateProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type PlanStateProducer = Static<typeof PlanStateProducerSchema>
export type PlanState = Static<typeof PlanStateSchema>
export const PlanStateContract = {customType:'plan-state',payload:'data',stripUnknown:true,producerSchema:PlanStateProducerSchema,schema:PlanStateSchema} as const
