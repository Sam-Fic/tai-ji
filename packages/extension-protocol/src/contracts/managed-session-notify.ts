import { Type, type Static } from 'typebox'

// reason 封闭 7 值词表（= SessionManagerWatchReason 同词形）：生产/消费两侧同源共用——
// 声明如实化，兼容判定靠 produced ⊆ consumed 结构可判，不依赖 subsume 对
// string→anyOf-enum 的宽松兜底（判定器收紧时渡口升级全量失效）。
const NotifyReason = Type.Union([Type.Literal('completed'), Type.Literal('failed'), Type.Literal('stopped'), Type.Literal('exited'), Type.Literal('deleted'), Type.Literal('cancelled'), Type.Literal('orphaned')])
export const ManagedSessionNotifyProducerSchema = Type.Object({ // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
  notifyId: Type.String({ minLength: 1 }), sessionId: Type.Optional(Type.String({ minLength: 1 })), reason: NotifyReason, fulfills: Type.Number(), label: Type.String(),
}, { additionalProperties: false })
export const ManagedSessionNotifySchema = Type.Object({ // oe-exempt:20261201:framework:契约索引经 spread 单源消费，导出名由判定器按文件约定加载
  notifyId: Type.String({ minLength: 1 }), sessionId: Type.Optional(Type.String({ minLength: 1 })), reason: Type.Optional(NotifyReason), status: Type.Optional(Type.String()), fulfills: Type.Optional(Type.Number()), label: Type.Optional(Type.String()),
}, { additionalProperties: false })
export type ManagedSessionNotifyProducer = Static<typeof ManagedSessionNotifyProducerSchema>
export type ManagedSessionNotify = Static<typeof ManagedSessionNotifySchema>
export const ManagedSessionNotifyContract = { customType: 'managed-session-notify', payload: 'details', stripUnknown: true, producerSchema: ManagedSessionNotifyProducerSchema, schema: ManagedSessionNotifySchema, isCompleteNotify: true } as const
