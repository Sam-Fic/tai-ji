import { Type, type Static } from 'typebox'

// fiveHour 窗口投影（结果文件 FiveHourSnapshot 直投；失败收尾无最后成功查询 = null）。
const QuotaWatchFiveHour = Type.Union([
  Type.Null(),
  Type.Object({
    pct: Type.Union([Type.Null(), Type.Number()]),
    used: Type.Union([Type.Null(), Type.Number()]),
    resetSec: Type.Union([Type.Null(), Type.Number()]),
  }, { additionalProperties: false }),
])

// reason 词表 = result.json reason 六值 + 投递侧合成 no-result（api.md 唤醒/失败消息段）。
const QuotaWatchFinishReason = Type.Union([
  Type.Literal('recovered'), Type.Literal('deadline'), Type.Literal('terminated'),
  Type.Literal('first-query-failed'), Type.Literal('poll-failed'), Type.Literal('no-window'),
  Type.Literal('no-result'),
])

export const QuotaWatchFinishedProducerSchema = Type.Object({ // oe-exempt:20261207:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
  sessionId: Type.String({ minLength: 1 }),
  providerId: Type.String({ minLength: 1 }),
  reason: QuotaWatchFinishReason,
  untilMs: Type.Union([Type.Null(), Type.Number()]),
  expectedResetAt: Type.Union([Type.Null(), Type.String()]),
  fiveHour: QuotaWatchFiveHour,
}, { additionalProperties: false })
export const QuotaWatchFinishedSchema = Type.Object({ // oe-exempt:20261207:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
  sessionId: Type.Optional(Type.String({ minLength: 1 })),
  providerId: Type.Optional(Type.String({ minLength: 1 })),
  reason: Type.Optional(QuotaWatchFinishReason),
  untilMs: Type.Optional(Type.Union([Type.Null(), Type.Number()])),
  expectedResetAt: Type.Optional(Type.Union([Type.Null(), Type.String()])),
  fiveHour: Type.Optional(QuotaWatchFiveHour),
  deliveryId: Type.Optional(Type.String()),
}, { additionalProperties: false })
export type QuotaWatchFinishedProducer = Static<typeof QuotaWatchFinishedProducerSchema>
export type QuotaWatchFinished = Static<typeof QuotaWatchFinishedSchema>
export const QuotaWatchFinishedContract = { customType: 'quota-watch:finished', payload: 'details', stripUnknown: true, producerSchema: QuotaWatchFinishedProducerSchema, schema: QuotaWatchFinishedSchema, isCompleteNotify: true } as const
