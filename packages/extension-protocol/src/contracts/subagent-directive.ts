import { Type, type Static } from 'typebox'

export const SubagentDirectiveProducerSchema = Type.Object({subagentId:Type.String({minLength:1}),slug:Type.String({minLength:1}),direction:Type.Literal('user')}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const SubagentDirectiveSchema = SubagentDirectiveProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type SubagentDirectiveProducer = Static<typeof SubagentDirectiveProducerSchema>
export type SubagentDirective = Static<typeof SubagentDirectiveSchema>
export const SubagentDirectiveContract = {customType:'subagent-directive',payload:'details',stripUnknown:true,producerSchema:SubagentDirectiveProducerSchema,schema:SubagentDirectiveSchema} as const
