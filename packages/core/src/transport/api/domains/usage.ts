/**
 * Usage 域 —— 用量统计数据 RPC 封装。
 *
 * 设计文档：usage-stats-design §3.4 W2
 */
import type { UsageAnalysisFilter, UsageAnalysisResult, UsageStatsResult } from '@taiji/shared'
import { command } from '../request'

/**
 * 拉取用量统计数据（session JSONL 扫描聚合）。
 * 返回 UsageStatsResult（rows / scannedAt / sessionCount / skippedLines）。
 */
export function getUsageStats(): Promise<UsageStatsResult> {
  return command('usage.getStats', {})
}

/**
 * 拉取深度分析统计（先惰性入账到账本，再按筛选聚合）。
 *
 * 与 getUsageStats 的差异：本接口读持久账本（会话删除后历史仍在），且支持来源筛选
 * （主会话 / subagent / workflow / zcode）与思考/工具维度。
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
