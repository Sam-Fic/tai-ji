import { Type, type Static } from 'typebox'

export const SubagentBgNotifyAckProducerSchema = Type.Object({v:Type.Literal(1),notifyId:Type.String({minLength:1})}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const SubagentBgNotifyAckSchema = SubagentBgNotifyAckProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type SubagentBgNotifyAckProducer = Static<typeof SubagentBgNotifyAckProducerSchema>
export type SubagentBgNotifyAck = Static<typeof SubagentBgNotifyAckSchema>
export const SubagentBgNotifyAckContract = {customType:'subagent-bg-notify-ack',payload:'data',stripUnknown:true,producerSchema:SubagentBgNotifyAckProducerSchema,schema:SubagentBgNotifyAckSchema} as const
