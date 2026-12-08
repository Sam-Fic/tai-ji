import { Type, type Static } from 'typebox'
import { assertDetails } from './assert-core'

/** 跨会话 agent 文本 custom_message 的 customType SSOT（写侧 / runtime / UI 共用）。 */
export const SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE = 'session-manager:cross-session-send' as const

const SESSION_MANAGER_CROSS_SEND_SCHEMA_VERSION = 1

/**
 * send_to_session 落盘 details（§3.2 八字段）：只承载来源标注与回执凭据，
 * 不进 content / LLM（pi convertToLlm 的 custom case 只取 content）。
 * sourceLabel 由 handler 侧压平换行并截到 200 字，空/缺失时 UI 回退短 id。
 */
export const CrossSessionSendSchema = Type.Object({
  schemaVersion: Type.Literal(SESSION_MANAGER_CROSS_SEND_SCHEMA_VERSION),
  kind: Type.Literal('agent-cross-session-send'),
  sourceSessionId: Type.String({ minLength: 1 }),
  sourceLabel: Type.Optional(Type.String({ maxLength: 200 })),
  sourceKind: Type.Literal('agent'),
  targetSessionId: Type.String({ minLength: 1 }),
  deliveryId: Type.String({ minLength: 1 }),
  sentAt: Type.String({ minLength: 1 }),
}, { additionalProperties: false }) // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export const CrossSessionSendProducerSchema = CrossSessionSendSchema // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
export type CrossSessionSendProducer = Static<typeof CrossSessionSendProducerSchema>
export type CrossSessionSend = Static<typeof CrossSessionSendSchema>
export const CrossSessionSendContract = {
  customType: SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE,
  payload: 'details',
  stripUnknown: true,
  producerSchema: CrossSessionSendProducerSchema,
  schema: CrossSessionSendSchema,
  isCompleteNotify: false,
} as const

/**
 * 生产侧 assertDetails 唯一收口：畸形 details fail-closed（不写 session），
 * 避免每个写点各持一份 schema 造成来源标注漂移。
 */
export function assertCrossSessionSendDetails(details: unknown): CrossSessionSendProducer {
  return assertDetails(CrossSessionSendProducerSchema, SESSION_MANAGER_CROSS_SEND_CUSTOM_TYPE, details)
}
