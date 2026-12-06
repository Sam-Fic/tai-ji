import { Type, type Static } from 'typebox'

export const PiSchedulerTaskProducerSchema = Type.Object({op:Type.String(),task:Type.Optional(Type.Object({}, {additionalProperties:true})),taskId:Type.Optional(Type.String()),at:Type.Optional(Type.Number()),status:Type.Optional(Type.String())}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const PiSchedulerTaskSchema = PiSchedulerTaskProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type PiSchedulerTaskProducer = Static<typeof PiSchedulerTaskProducerSchema>
export type PiSchedulerTask = Static<typeof PiSchedulerTaskSchema>
export const PiSchedulerTaskContract = {customType:'pi-scheduler:task',payload:'data',stripUnknown:true,producerSchema:PiSchedulerTaskProducerSchema,schema:PiSchedulerTaskSchema} as const
