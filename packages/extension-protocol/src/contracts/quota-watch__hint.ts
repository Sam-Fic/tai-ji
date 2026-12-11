import { Type, type Static } from 'typebox'

// quota-watch:hint 可守望提醒 details 契约（api.md「可守望提醒」节：providerIds 与
// memberRefs 按下标一一对应；写侧 = provider-aggregation 扩展的 route 求值检测点）。
export const QuotaWatchHintProducerSchema = Type.Object({ // oe-exempt:20261207:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
  routeId: Type.String({ minLength: 1 }),
  providerIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  memberRefs: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
}, { additionalProperties: false })
export const QuotaWatchHintSchema = Type.Object({ // oe-exempt:20261207:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
  routeId: Type.Optional(Type.String({ minLength: 1 })),
  providerIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
  memberRefs: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
}, { additionalProperties: false })
export type QuotaWatchHintProducer = Static<typeof QuotaWatchHintProducerSchema>
export type QuotaWatchHint = Static<typeof QuotaWatchHintSchema>
export const QuotaWatchHintContract = { customType: 'quota-watch:hint', payload: 'details', stripUnknown: true, producerSchema: QuotaWatchHintProducerSchema, schema: QuotaWatchHintSchema } as const
