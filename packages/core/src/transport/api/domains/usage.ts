/**
 * Usage 域 —— 用量统计数据 RPC 封装。
 *
 * 单源 = 账本（usage-ledger）：先惰性入账再按筛选聚合，含已删会话 / subagent /
 * workflow / zcode 口径；清除账本供用户显式清理。
 */
import type { UsageAnalysisFilter, UsageAnalysisResult } from '@taiji/shared'
import { command } from '../request'

/**
 * 拉取深度分析统计（先惰性入账到账本，再按筛选聚合）。
 * 响应含 `statsRows`（日 × provider × model × 来源），供统计页按任意区间/维度聚合。
 */
export function getUsageAnalysis(filter: UsageAnalysisFilter): Promise<UsageAnalysisResult> {
  return command('usage.getAnalysis', filter)
}

/**
 * 清除用量账本。语义：已删会话的统计永久消失；存活会话下次查询全量回填重新累计。
 * 调用方必须先做用户确认（不可撤销）。
 */
export function clearUsageLedger(): Promise<{ clearedAt: number }> {
  return command('usage.clearLedger', {})
}
