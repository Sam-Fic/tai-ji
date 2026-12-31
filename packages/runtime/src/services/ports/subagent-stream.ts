/**
 * 子代理实时流快照端口契约（services/ports 纯类型文件）：
 * 由 infra/pi/subagent-tee.ts 实装产出、组合根注入 SessionService，供 services / transport
 * 按依赖倒置方向 type-only 消费，不在 services 层引入 pi 协议解析或 Pi* 类型。
 */
export type SubagentTeeStreamState = {
  found: boolean
  msgSeq: number
  lastDeltaSeq: number
  lines: string[]
  degraded?: boolean
}
