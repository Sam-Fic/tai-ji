import { Type, type Static } from 'typebox'

export const SubagentManifestInvalidStatusProducerSchema = Type.Object({subagentId:Type.Optional(Type.String({minLength:1})),status:Type.Optional(Type.String()),error:Type.Optional(Type.String())}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const SubagentManifestInvalidStatusSchema = SubagentManifestInvalidStatusProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type SubagentManifestInvalidStatusProducer = Static<typeof SubagentManifestInvalidStatusProducerSchema>
export type SubagentManifestInvalidStatus = Static<typeof SubagentManifestInvalidStatusSchema>
export const SubagentManifestInvalidStatusContract = {customType:'subagent:manifest-invalid-status',payload:'data',stripUnknown:true,producerSchema:SubagentManifestInvalidStatusProducerSchema,schema:SubagentManifestInvalidStatusSchema} as const
