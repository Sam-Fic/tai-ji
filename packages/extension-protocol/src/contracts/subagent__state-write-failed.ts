import { Type, type Static } from 'typebox'

export const SubagentStateWriteFailedProducerSchema = Type.Object({subagentId:Type.Optional(Type.String({minLength:1})),error:Type.String()}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const SubagentStateWriteFailedSchema = SubagentStateWriteFailedProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type SubagentStateWriteFailedProducer = Static<typeof SubagentStateWriteFailedProducerSchema>
export type SubagentStateWriteFailed = Static<typeof SubagentStateWriteFailedSchema>
export const SubagentStateWriteFailedContract = {customType:'subagent:state-write-failed',payload:'data',stripUnknown:true,producerSchema:SubagentStateWriteFailedProducerSchema,schema:SubagentStateWriteFailedSchema} as const
