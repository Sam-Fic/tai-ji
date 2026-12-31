/**
 * 子代理实时流快照端口契约（services/ports 纯类型文件）：
 * 由 infra/pi/subagent-tee.ts 实装产出、组合根注入 SessionService，供 services / transport
 * 按依赖倒置方向 type-only 消费，不在 services 层引入 pi 协议解析或 Pi* 类型。
 */
export type SubagentTeeStreamState = {
  /** 该子代理当前有进行中的 assistant 流（未开始/已定稿/已销毁/上游丢批复位中 = false，其余字段恒 0/0/[]）。 */
  found: boolean
  /** 当前 assistant 消息序号（从 1 起，message_start 递进）。 */
  msgSeq: number
  /** 当前消息已含到第几条 delta（最后一条 chunk 的 deltaSeq；尚无 delta = -1）。 */
  lastDeltaSeq: number
  /** 当前消息累积全文（textAccumulated 的 split('\n') 形态，与旧 stream_delta payload 的 lines 同形）。 */
  lines: string[]
  /**
   * tee 放弃标注（additive，缺省不出现）：连续翻译失败放弃该子代理 tee 分支 → true；此后
   * live 发布停止，由 runtime warn + session.subagentStreamDegraded observability 帧承载
   * （无前端 UI 呈现，reload 从 pi session/JSONL 恢复完整历史）。上游丢批（seq 空洞）不产生
   * 本标注——改走 session.subagentStreamResync 收敛。
   */
  degraded?: boolean
}
