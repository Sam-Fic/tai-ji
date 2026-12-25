import { Type, type Static } from 'typebox'

export const SubagentManifestWriteFailedProducerSchema = Type.Object({subagentId:Type.Optional(Type.String({minLength:1})),error:Type.String()}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const SubagentManifestWriteFailedSchema = SubagentManifestWriteFailedProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type SubagentManifestWriteFailedProducer = Static<typeof SubagentManifestWriteFailedProducerSchema>
export type SubagentManifestWriteFailed = Static<typeof SubagentManifestWriteFailedSchema>
export const SubagentManifestWriteFailedContract = {customType:'subagent:manifest-write-failed',payload:'data',stripUnknown:true,producerSchema:SubagentManifestWriteFailedProducerSchema,schema:SubagentManifestWriteFailedSchema} as const
