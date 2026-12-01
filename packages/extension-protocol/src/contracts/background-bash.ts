import { Type, type Static } from 'typebox'

export const BackgroundBashProducerSchema = Type.Object({taskId:Type.String({minLength:1}),command:Type.String({minLength:1}),durationMs:Type.Number(),endReason:Type.Union([Type.Literal('natural'),Type.Literal('timeout')]),exitCode:Type.Union([Type.Number(),Type.Null()])}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const BackgroundBashSchema = BackgroundBashProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type BackgroundBashProducer = Static<typeof BackgroundBashProducerSchema>
export type BackgroundBash = Static<typeof BackgroundBashSchema>
export const BackgroundBashContract = {customType:'background-bash',payload:'details',stripUnknown:true,producerSchema:BackgroundBashProducerSchema,schema:BackgroundBashSchema} as const
