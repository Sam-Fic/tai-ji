import { Type, type Static } from 'typebox'

export const TaijiModelSelectProducerSchema = Type.Object({provider:Type.String(),modelId:Type.String()}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const TaijiModelSelectSchema = TaijiModelSelectProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type TaijiModelSelectProducer = Static<typeof TaijiModelSelectProducerSchema>
export type TaijiModelSelect = Static<typeof TaijiModelSelectSchema>
export const TaijiModelSelectContract = {customType:'taiji:model-select',payload:'details',stripUnknown:true,producerSchema:TaijiModelSelectProducerSchema,schema:TaijiModelSelectSchema} as const
