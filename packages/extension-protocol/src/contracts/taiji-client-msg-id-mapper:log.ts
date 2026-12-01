import { Type, type Static } from 'typebox'

export const ExtensionLogTaijiClientMsgIdMapperProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogTaijiClientMsgIdMapperSchema = ExtensionLogTaijiClientMsgIdMapperProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogTaijiClientMsgIdMapperProducer = Static<typeof ExtensionLogTaijiClientMsgIdMapperProducerSchema>
export type ExtensionLogTaijiClientMsgIdMapper = Static<typeof ExtensionLogTaijiClientMsgIdMapperSchema>
export const ExtensionLogTaijiClientMsgIdMapperContract = {customType:'taiji-client-msg-id-mapper:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogTaijiClientMsgIdMapperProducerSchema,schema:ExtensionLogTaijiClientMsgIdMapperSchema} as const
