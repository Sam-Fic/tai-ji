import { Type, type Static } from 'typebox'

export const ExtensionLogTaijiSystemPromptExtensionProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogTaijiSystemPromptExtensionSchema = ExtensionLogTaijiSystemPromptExtensionProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogTaijiSystemPromptExtensionProducer = Static<typeof ExtensionLogTaijiSystemPromptExtensionProducerSchema>
export type ExtensionLogTaijiSystemPromptExtension = Static<typeof ExtensionLogTaijiSystemPromptExtensionSchema>
export const ExtensionLogTaijiSystemPromptExtensionContract = {customType:'taiji-system-prompt-extension:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogTaijiSystemPromptExtensionProducerSchema,schema:ExtensionLogTaijiSystemPromptExtensionSchema} as const
