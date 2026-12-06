import { Type, type Static } from 'typebox'

export const SubagentBgNotifyLedgerProducerSchema = Type.Object({v:Type.Literal(1),notifyId:Type.String({minLength:1}),content:Type.String(),record:Type.Object({}, {additionalProperties:true}),deliveryCustomType:Type.Optional(Type.String())}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const SubagentBgNotifyLedgerSchema = SubagentBgNotifyLedgerProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type SubagentBgNotifyLedgerProducer = Static<typeof SubagentBgNotifyLedgerProducerSchema>
export type SubagentBgNotifyLedger = Static<typeof SubagentBgNotifyLedgerSchema>
export const SubagentBgNotifyLedgerContract = {customType:'subagent-bg-notify-ledger',payload:'data',stripUnknown:true,producerSchema:SubagentBgNotifyLedgerProducerSchema,schema:SubagentBgNotifyLedgerSchema} as const
