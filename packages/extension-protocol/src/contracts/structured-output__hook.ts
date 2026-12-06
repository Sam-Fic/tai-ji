import { Type, type Static } from 'typebox'

export const StructuredOutputHookProducerSchema = Type.Object({event:Type.String(),hookRetryCount:Type.Optional(Type.Number()),error:Type.String(),guidance:Type.String()}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const StructuredOutputHookSchema = StructuredOutputHookProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type StructuredOutputHookProducer = Static<typeof StructuredOutputHookProducerSchema>
export type StructuredOutputHook = Static<typeof StructuredOutputHookSchema>
export const StructuredOutputHookContract = {customType:'structured-output:hook',payload:'data',stripUnknown:true,producerSchema:StructuredOutputHookProducerSchema,schema:StructuredOutputHookSchema} as const
