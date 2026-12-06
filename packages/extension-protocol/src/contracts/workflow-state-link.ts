import { Type, type Static } from 'typebox'

export const WorkflowStateLinkProducerSchema = Type.Object({runId:Type.String({minLength:1}),manifestPath:Type.Optional(Type.String())}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const WorkflowStateLinkSchema = WorkflowStateLinkProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type WorkflowStateLinkProducer = Static<typeof WorkflowStateLinkProducerSchema>
export type WorkflowStateLink = Static<typeof WorkflowStateLinkSchema>
export const WorkflowStateLinkContract = {customType:'workflow-state-link',payload:'data',stripUnknown:true,producerSchema:WorkflowStateLinkProducerSchema,schema:WorkflowStateLinkSchema} as const
