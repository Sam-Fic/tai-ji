import { Type, type Static } from 'typebox'

export const PendingRegisterProducerSchema = Type.Object({id:Type.String({minLength:1}),type:Type.String(),sessionId:Type.Optional(Type.String()),deathSeq:Type.Optional(Type.Number())}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const PendingRegisterSchema = PendingRegisterProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type PendingRegisterProducer = Static<typeof PendingRegisterProducerSchema>
export type PendingRegister = Static<typeof PendingRegisterSchema>
export const PendingRegisterContract = {customType:'pending:register',payload:'data',stripUnknown:true,producerSchema:PendingRegisterProducerSchema,schema:PendingRegisterSchema} as const
