import { Type, type Static } from 'typebox'

export const SubagentIdentityProducerSchema = Type.Object({id:Type.String({minLength:1}),agent:Type.String(),mode:Type.Union([Type.Literal('background'),Type.Literal('chat')]),task:Type.String(),slug:Type.Optional(Type.String()),startedAt:Type.Number(),mainSessionId:Type.Optional(Type.String()),parentSubagentId:Type.Optional(Type.String()),depth:Type.Optional(Type.Number()),forkDepth:Type.Optional(Type.Number()),worktree:Type.Boolean()}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const SubagentIdentitySchema = SubagentIdentityProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type SubagentIdentityProducer = Static<typeof SubagentIdentityProducerSchema>
export type SubagentIdentity = Static<typeof SubagentIdentitySchema>
export const SubagentIdentityContract = {customType:'subagent-identity',payload:'data',stripUnknown:true,producerSchema:SubagentIdentityProducerSchema,schema:SubagentIdentitySchema} as const
