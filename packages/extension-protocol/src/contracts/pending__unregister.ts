import { Type, type Static } from 'typebox'

export const PendingUnregisterProducerSchema = Type.Object({id:Type.String({minLength:1}),reason:Type.String(),status:Type.String()}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const PendingUnregisterSchema = PendingUnregisterProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type PendingUnregisterProducer = Static<typeof PendingUnregisterProducerSchema>
export type PendingUnregister = Static<typeof PendingUnregisterSchema>
export const PendingUnregisterContract = {customType:'pending:unregister',payload:'data',stripUnknown:true,producerSchema:PendingUnregisterProducerSchema,schema:PendingUnregisterSchema} as const
