import { Type, type Static } from 'typebox'

export const UnifiedHooksToolErrorProducerSchema = Type.Object({timestamp:Type.Number(),toolName:Type.String(),toolCallId:Type.String(),errorText:Type.Union([Type.String(),Type.Null()])}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const UnifiedHooksToolErrorSchema = UnifiedHooksToolErrorProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type UnifiedHooksToolErrorProducer = Static<typeof UnifiedHooksToolErrorProducerSchema>
export type UnifiedHooksToolError = Static<typeof UnifiedHooksToolErrorSchema>
export const UnifiedHooksToolErrorContract = {customType:'unified-hooks:tool-error',payload:'data',stripUnknown:true,producerSchema:UnifiedHooksToolErrorProducerSchema,schema:UnifiedHooksToolErrorSchema} as const
