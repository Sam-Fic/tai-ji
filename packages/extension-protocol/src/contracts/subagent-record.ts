import { Type, type Static } from 'typebox'

const SUBAGENT_RECORD_VERSION = 2

export const SubagentRecordProducerSchema = Type.Object({v:Type.Literal(SUBAGENT_RECORD_VERSION),kind:Type.Union([Type.Literal('registered'),Type.Literal('settled')]),id:Type.String({minLength:1}),agent:Type.Optional(Type.String()),task:Type.Optional(Type.String()),slug:Type.Optional(Type.String()),origin:Type.Optional(Type.String()),parentRunId:Type.Optional(Type.String()),stepIndex:Type.Optional(Type.Number()),modelSource:Type.Optional(Type.String()),rootSessionId:Type.Optional(Type.String()),parentRecordId:Type.Optional(Type.String()),depth:Type.Optional(Type.Number()),startedAt:Type.Optional(Type.Number()),status:Type.Optional(Type.String()),stopReason:Type.Optional(Type.String()),outcome:Type.Optional(Type.String()),error:Type.Optional(Type.String()),endedAt:Type.Optional(Type.Number()),turns:Type.Optional(Type.Number()),totalTokens:Type.Optional(Type.Number()),model:Type.Optional(Type.String()),thinkingLevel:Type.Optional(Type.String()),engine:Type.Optional(Type.String()),engineHandle:Type.Optional(Type.Object({}, {additionalProperties:true})),sessionFile:Type.Optional(Type.String()),result:Type.Optional(Type.String())}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const SubagentRecordSchema = SubagentRecordProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type SubagentRecordProducer = Static<typeof SubagentRecordProducerSchema>
export type SubagentRecord = Static<typeof SubagentRecordSchema>
export const SubagentRecordContract = {customType:'subagent-record',payload:'data',stripUnknown:true,producerSchema:SubagentRecordProducerSchema,schema:SubagentRecordSchema} as const
