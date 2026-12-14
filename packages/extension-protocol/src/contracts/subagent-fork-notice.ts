import { Type, type Static } from 'typebox'

// subagent-fork-notice 一次性提示 details 契约（subagent-domain-redesign §6.6 U1）。
// details 只承载判重作用域键 sessionId（= fork 会话自身的 pi sessionId）——「消息即标记」
// 的判重读侧按 details.sessionId === 当前 sessionId 过滤（fork 链继承源 session entries，
// 作用域过滤挡继承误判）。content 正文四要素不经 schema（payload 形态，registry agent 行）。
export const SubagentForkNoticeProducerSchema = Type.Object({ // oe-exempt:20261216:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
  sessionId: Type.String({ minLength: 1 }),
}, { additionalProperties: false })
export const SubagentForkNoticeSchema = Type.Object({ // oe-exempt:20261216:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
  sessionId: Type.Optional(Type.String({ minLength: 1 })),
}, { additionalProperties: false })
export type SubagentForkNoticeProducer = Static<typeof SubagentForkNoticeProducerSchema>
export type SubagentForkNotice = Static<typeof SubagentForkNoticeSchema>
export const SubagentForkNoticeContract = { customType: 'subagent-fork-notice', payload: 'details', stripUnknown: true, producerSchema: SubagentForkNoticeProducerSchema, schema: SubagentForkNoticeSchema } as const
