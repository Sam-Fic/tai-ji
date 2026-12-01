import { Type, type Static } from 'typebox'

export const PiSchedulerDispatchedProducerSchema = Type.Object({}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const PiSchedulerDispatchedSchema = PiSchedulerDispatchedProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type PiSchedulerDispatchedProducer = Static<typeof PiSchedulerDispatchedProducerSchema>
export type PiSchedulerDispatched = Static<typeof PiSchedulerDispatchedSchema>
export const PiSchedulerDispatchedContract = {customType:'pi-scheduler:dispatched',payload:'details',stripUnknown:true,producerSchema:PiSchedulerDispatchedProducerSchema,schema:PiSchedulerDispatchedSchema} as const
