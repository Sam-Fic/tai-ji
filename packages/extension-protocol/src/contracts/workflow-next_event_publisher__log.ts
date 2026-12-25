import { Type, type Static } from 'typebox'

export const ExtensionLogWorkflowNextEventPublisherProducerSchema = Type.Object({timestamp:Type.Number(),level:Type.Union([Type.Literal('debug'),Type.Literal('info'),Type.Literal('warn'),Type.Literal('error')]),message:Type.String(),data:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}) // oe-exempt:20261222:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const ExtensionLogWorkflowNextEventPublisherSchema = ExtensionLogWorkflowNextEventPublisherProducerSchema // oe-exempt:20261222:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type ExtensionLogWorkflowNextEventPublisherProducer = Static<typeof ExtensionLogWorkflowNextEventPublisherProducerSchema>
export type ExtensionLogWorkflowNextEventPublisher = Static<typeof ExtensionLogWorkflowNextEventPublisherSchema>
export const ExtensionLogWorkflowNextEventPublisherContract = {customType:'workflow-next-event-publisher:log',payload:'data',stripUnknown:true,producerSchema:ExtensionLogWorkflowNextEventPublisherProducerSchema,schema:ExtensionLogWorkflowNextEventPublisherSchema} as const
