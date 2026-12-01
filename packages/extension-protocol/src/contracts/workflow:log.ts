import { Type, type Static } from 'typebox'

export const WorkflowLogProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.String(),component:Type.String(),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const WorkflowLogSchema = WorkflowLogProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type WorkflowLogProducer = Static<typeof WorkflowLogProducerSchema>
export type WorkflowLog = Static<typeof WorkflowLogSchema>
export const WorkflowLogContract = {customType:'workflow:log',payload:'data',stripUnknown:true,producerSchema:WorkflowLogProducerSchema,schema:WorkflowLogSchema} as const
