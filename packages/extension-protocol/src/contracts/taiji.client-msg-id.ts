import { Type, type Static } from 'typebox'

export const TaijiClientMsgIdProducerSchema = Type.Object({clientUuid:Type.String({minLength:1}),userEntryId:Type.String({minLength:1})}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const TaijiClientMsgIdSchema = TaijiClientMsgIdProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type TaijiClientMsgIdProducer = Static<typeof TaijiClientMsgIdProducerSchema>
export type TaijiClientMsgId = Static<typeof TaijiClientMsgIdSchema>
export const TaijiClientMsgIdContract = {customType:'taiji.client-msg-id',payload:'data',stripUnknown:true,producerSchema:TaijiClientMsgIdProducerSchema,schema:TaijiClientMsgIdSchema} as const
