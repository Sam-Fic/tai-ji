/**
 * 用量统计共享类型。
 *
 * UsageMetrics 是 token/费用/消息数的标量口径单源（账本聚合与展示层共用），
 * 不承载布局或传输形态——账本 RPC 契约见 `usage-ledger.ts`。
 */

/** 单条用量指标（Token 五分类 + 费用 + 消息计数）。 */
export interface UsageMetrics {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  /** pi cost.total 逐条累加（D2 透传不重算）。 */
  costUSD: number
  /** assistant 消息条数；compaction 桶 = 压缩/摘要事件数（D1）。 */
  messages: number
}
