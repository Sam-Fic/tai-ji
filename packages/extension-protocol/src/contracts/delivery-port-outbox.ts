import { Type, type Static } from 'typebox'

/** v2 entry data 版本单源（写侧 delivery-port.ts persistOutboxRecord 与 Type.Literal 同引此常量，防双源漂移）。 */
export const DELIVERY_PORT_OUTBOX_VERSION = 2

export const DeliveryPortOutboxProducerSchema = Type.Object({v:Type.Literal(DELIVERY_PORT_OUTBOX_VERSION),id:Type.String({minLength:1}),timing:Type.Union([Type.Literal('steer'),Type.Literal('followUp')]),payload:Type.Object({kind:Type.Literal('custom'),customType:Type.String({minLength:1}),content:Type.String(),display:Type.Boolean(),details:Type.Optional(Type.Object({}, {additionalProperties:true}))}, {additionalProperties:false}),recordedAt:Type.Number(),collectKey:Type.Optional(Type.Array(Type.String()))}, {additionalProperties:false}) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const DeliveryPortOutboxSchema = DeliveryPortOutboxProducerSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type DeliveryPortOutboxProducer = Static<typeof DeliveryPortOutboxProducerSchema>
export type DeliveryPortOutbox = Static<typeof DeliveryPortOutboxSchema>
export const DeliveryPortOutboxContract = {customType:'delivery-port-outbox',payload:'data',stripUnknown:true,producerSchema:DeliveryPortOutboxProducerSchema,schema:DeliveryPortOutboxSchema} as const
