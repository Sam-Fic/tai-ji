import { Type, type Static } from 'typebox'

export const WorkflowRecordProducerSchema = Type.Object({v:Type.Union([Type.Literal('1'),Type.Literal('2')]),kind:Type.Optional(Type.Union([Type.Literal('registered'),Type.Literal('settled')])),runId:Type.Optional(Type.String({minLength:1})),workflowName:Type.Optional(Type.String()),scriptName:Type.Optional(Type.String()),slug:Type.Optional(Type.String()),scriptPath:Type.Optional(Type.String()),startedAt:Type.Optional(Type.Number()),recordPath:Type.Optional(Type.String()),snapshot:Type.Optional(Type.Object({}, {additionalProperties:true})),updatedAt:Type.Optional(Type.Number()),settledAt:Type.Optional(Type.Number()),outcome:Type.Optional(Type.String()),errorCode:Type.Optional(Type.String())}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const WorkflowRecordSchema = WorkflowRecordProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type WorkflowRecordProducer = Static<typeof WorkflowRecordProducerSchema>
export type WorkflowRecord = Static<typeof WorkflowRecordSchema>
export const WorkflowRecordContract = {customType:'workflow-record',payload:'data',stripUnknown:true,producerSchema:WorkflowRecordProducerSchema,schema:WorkflowRecordSchema} as const
