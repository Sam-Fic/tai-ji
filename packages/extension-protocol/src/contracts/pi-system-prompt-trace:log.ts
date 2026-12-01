import { Type, type Static } from 'typebox'

export const ExtensionLogPiSystemPromptTraceProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogPiSystemPromptTraceSchema = ExtensionLogPiSystemPromptTraceProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogPiSystemPromptTraceProducer = Static<typeof ExtensionLogPiSystemPromptTraceProducerSchema>
export type ExtensionLogPiSystemPromptTrace = Static<typeof ExtensionLogPiSystemPromptTraceSchema>
export const ExtensionLogPiSystemPromptTraceContract = {customType:'pi-system-prompt-trace:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogPiSystemPromptTraceProducerSchema,schema:ExtensionLogPiSystemPromptTraceSchema} as const
