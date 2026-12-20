import { Type, type Static } from 'typebox'

/**
 * subagent 组交付通知契约（[subagent-domain-redesign §6.2 M2]）。
 *
 * 交付模型：组内全部成员落定（两态 idle ⟺ 无在途回合）后一次性交付——正文全文
 * 进 `<dataDir>/ext-sessions/<rootSid>/artifacts/subagent-group-<groupId>-<n>.md`
 * （不截断），通知只承载有界索引（≤4KB content：组 id / 交付序号 / 成败统计 /
 * 文件绝对路径 / 每成员一行 200 字预览）。**不回显任务提示词原文**——成员 task
 * 是调用方自己的输入，回显是纯预算浪费（老方案 §2.3 事故形态）。
 *
 * 与 subagent-bg-notify 的分工：成员级通知对组成员被静默漏斗截断（notify-host
 * toNotifyRecord），组是唯一交付出口——两通道互斥不并存。
 */
const MemberSchema = Type.Object({
  /** 成员在本组交付文件中的节序号（0 起连续，与文件节标题 [n] 同值）。 */
  index: Type.Number(),
  subagentId: Type.String({ minLength: 1 }),
  slug: Type.String(),
  agent: Type.String(),
  /** 成员三态：ok / failed（error 有值）/ cancelled（用户取消或宿主中断族停因）。 */
  status: Type.Union([Type.Literal('ok'), Type.Literal('failed'), Type.Literal('cancelled')]),
  /** 回合收尾停因原值（引擎 stop/error/aborted 或宿主中断族）；undefined = 无停因事实。 */
  stopReason: Type.Optional(Type.String()),
  /** 世代（reopen 防撞维度；0 = 首世代）。 */
  reopenGeneration: Type.Number(),
  /** 已完成回合数（回合落定后 settleTurn 推进；0 = 尚无完成回合）。 */
  turn: Type.Number(),
  /** 成员正文字符数（交付文件中逐字全文的长度）。 */
  chars: Type.Number(),
  /** 成员正文在交付文件内的行范围（1-based 闭区间，供 read offset/limit 精读单成员）。 */
  lineStart: Type.Number(),
  lineEnd: Type.Number(),
  sessionFile: Type.Optional(Type.String()),
  /** 失败成员的错误全文（进 details 不进通知 content——通知索引行只有状态词）。 */
  error: Type.Optional(Type.String()),
}, { additionalProperties: false })

export const SubagentGroupNotifyProducerSchema = Type.Object({
  groupId: Type.String({ minLength: 1, maxLength: 35, pattern: '^[A-Za-z0-9._-]+$' }),
  /** 交付序号（账本条数派生，1 起）——与交付文件名 <n> 段同值。 */
  delivery: Type.Number({ minimum: 1 }),
  /** 派发者身份（根层 undefined 序列化为空串——组键 = (派发者, groupId) 的前半）。 */
  dispatcher: Type.String(),
  /** 交付文件绝对路径（全文恢复通道）。 */
  resultFile: Type.String({ minLength: 1 }),
  /** 投递幂等键 `group-done:<groupId>:<事实指纹>`（port 账本判重）。 */
  notifyId: Type.String({ minLength: 1 }),
  members: Type.Array(MemberSchema, { minItems: 1 }),
}, { additionalProperties: false })

/** 新契约无双读面（无历史载荷形态），producer 与消费 schema 同构。 */
export const SubagentGroupNotifySchema = SubagentGroupNotifyProducerSchema
export type SubagentGroupNotifyProducer = Static<typeof SubagentGroupNotifyProducerSchema>
export type SubagentGroupNotify = Static<typeof SubagentGroupNotifySchema>
export const SubagentGroupNotifyContract = {
  // customType 字面量直写（契约面机检约定——check-system-notice-contract 按字面提取；
  // 与 custom-types.ts SUBAGENT_GROUP_NOTIFY_CUSTOM_TYPE 的值等值由壳词表锁定测试对拍）。
  customType: 'subagent-group-notify', payload: 'details', stripUnknown: true,
  producerSchema: SubagentGroupNotifyProducerSchema, schema: SubagentGroupNotifySchema, isCompleteNotify: true,
} as const
