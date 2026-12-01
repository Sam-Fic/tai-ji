import { Type, type Static } from 'typebox'

export const TaijiSystemPromptProducerSchema = Type.Object({version:Type.Number(),hash:Type.String({minLength:1}),reason:Type.Union([Type.Literal('initial'),Type.Literal('resume'),Type.Literal('change')]),fullText:Type.String(),charCount:Type.Number(),presetFallback:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const TaijiSystemPromptSchema = TaijiSystemPromptProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type TaijiSystemPromptProducer = Static<typeof TaijiSystemPromptProducerSchema>
export type TaijiSystemPrompt = Static<typeof TaijiSystemPromptSchema>
export const TaijiSystemPromptContract = {customType:'taiji:system-prompt',payload:'data',stripUnknown:true,producerSchema:TaijiSystemPromptProducerSchema,schema:TaijiSystemPromptSchema} as const
