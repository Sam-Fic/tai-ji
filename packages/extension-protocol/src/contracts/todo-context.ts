import { Type, type Static } from 'typebox'

export const TodoContextProducerSchema = Type.Object({}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const TodoContextSchema = TodoContextProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type TodoContextProducer = Static<typeof TodoContextProducerSchema>
export type TodoContext = Static<typeof TodoContextSchema>
export const TodoContextContract = {customType:'todo-context',payload:'details',stripUnknown:true,producerSchema:TodoContextProducerSchema,schema:TodoContextSchema} as const
