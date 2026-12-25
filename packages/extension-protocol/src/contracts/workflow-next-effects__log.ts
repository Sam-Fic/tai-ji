import { Type, type Static } from 'typebox'

export const ExtensionLogWorkflowNextEffectsProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261222:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogWorkflowNextEffectsSchema = ExtensionLogWorkflowNextEffectsProducerSchema // oe-exempt:20261222:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogWorkflowNextEffectsProducer = Static<typeof ExtensionLogWorkflowNextEffectsProducerSchema>
export type ExtensionLogWorkflowNextEffects = Static<typeof ExtensionLogWorkflowNextEffectsSchema>
export const ExtensionLogWorkflowNextEffectsContract = {customType:'workflow-next-effects:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogWorkflowNextEffectsProducerSchema,schema:ExtensionLogWorkflowNextEffectsSchema} as const
