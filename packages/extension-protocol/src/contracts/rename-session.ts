import { Type, type Static } from 'typebox'

export const RenameSessionProducerSchema = Type.Object({model:Type.String(),usage:Type.Object({}, {additionalProperties:true})}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const RenameSessionSchema = RenameSessionProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type RenameSessionProducer = Static<typeof RenameSessionProducerSchema>
export type RenameSession = Static<typeof RenameSessionSchema>
export const RenameSessionContract = {customType:'rename-session',payload:'data',stripUnknown:true,producerSchema:RenameSessionProducerSchema,schema:RenameSessionSchema} as const
