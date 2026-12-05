import { Type, type Static } from 'typebox'

export const PiRespawnNoticeProducerSchema = Type.Object({variant:Type.Union([Type.Literal('restored'),Type.Literal('restoreFailed')])}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const PiRespawnNoticeSchema = PiRespawnNoticeProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type PiRespawnNoticeProducer = Static<typeof PiRespawnNoticeProducerSchema>
export type PiRespawnNotice = Static<typeof PiRespawnNoticeSchema>
export const PiRespawnNoticeContract = {customType:'pi-respawn-notice',payload:'details',stripUnknown:true,producerSchema:PiRespawnNoticeProducerSchema,schema:PiRespawnNoticeSchema} as const
