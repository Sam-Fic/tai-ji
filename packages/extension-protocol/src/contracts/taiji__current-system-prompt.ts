import { Type, type Static } from 'typebox'

export const TaijiCurrentSystemPromptProducerSchema = Type.Object({fullText:Type.String(),charCount:Type.Number(),fetchedAt:Type.String({minLength:1})}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const TaijiCurrentSystemPromptSchema = TaijiCurrentSystemPromptProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type TaijiCurrentSystemPromptProducer = Static<typeof TaijiCurrentSystemPromptProducerSchema>
export type TaijiCurrentSystemPrompt = Static<typeof TaijiCurrentSystemPromptSchema>
export const TaijiCurrentSystemPromptContract = {customType:'taiji:current-system-prompt',payload:'data',stripUnknown:true,producerSchema:TaijiCurrentSystemPromptProducerSchema,schema:TaijiCurrentSystemPromptSchema} as const
