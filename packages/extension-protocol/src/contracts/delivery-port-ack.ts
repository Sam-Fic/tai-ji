import { Type, type Static } from 'typebox'

/** v2 entry data 版本单源（写侧 delivery-port.ts 四写点与 Type.Literal 同引此常量，防双源漂移）。 */
export const DELIVERY_PORT_ACK_VERSION = 2

export const DeliveryPortAckProducerSchema = Type.Object({v:Type.Literal(DELIVERY_PORT_ACK_VERSION),id:Type.String({minLength:1}),outcome:Type.Optional(Type.Union([Type.Literal('delivered'),Type.Literal('discarded'),Type.Literal('collected')]))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const DeliveryPortAckSchema = DeliveryPortAckProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type DeliveryPortAckProducer = Static<typeof DeliveryPortAckProducerSchema>
export type DeliveryPortAck = Static<typeof DeliveryPortAckSchema>
export const DeliveryPortAckContract = {customType:'delivery-port-ack',payload:'data',stripUnknown:true,producerSchema:DeliveryPortAckProducerSchema,schema:DeliveryPortAckSchema} as const
