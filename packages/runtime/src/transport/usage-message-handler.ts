/**
 * Usage message handler — 用量统计 RPC 处理。
 *
 * 处理 3 个 RPC：
 * - usage.getStats：既有用量统计（session JSONL 扫描聚合，行为零变更）
 * - usage.getAnalysis：深度分析（先惰性入账到账本，再按筛选聚合）
 * - usage.clearLedger：清除账本（已删会话统计永久消失，存活会话重新累计）
 *
 * 入账时机 = 本 RPC 到达时（拉取驱动）。没有 watch / 轮询 / 后台任务——
 * 统计页是查询场景，打开页面时现算即可（ADR-0122「禁止监视存储模拟实时」）。
 */

import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, ClientMessageType, UsageAnalysisFilter, UsageAnalysisResult } from '@taiji/shared'
import type { MessageHandlerContext } from './message-context.js'
import type { UsageStatsService } from '../services/usage/usage-stats-service.js'
import { createAnalysisAggregator } from '@taiji/core/domain/usage/usage-analysis-math'
import { clearLedger, ingestSync } from '../services/usage/usage-ingest-service.js'
import { streamLedger } from '../services/usage/usage-ledger-store.js'
import { toErrorMessage } from '../utils/errors.js'

/** Usage handler 的上下文（共享发消息契约 + UsageStatsService） */
export interface UsageHandlerContext extends MessageHandlerContext {
  usageStatsService: UsageStatsService
}

// 30 天 = 分析页默认时间窗（领域值，与既有统计页一致；数值本身即语义）
// eslint-disable-next-line no-magic-numbers -- 30 天是默认时间窗领域值（与既有统计页一致）
const DEFAULT_RANGE_DAYS = 30 as const

const DEFAULT_FILTER: UsageAnalysisFilter = {
  rangeDays: DEFAULT_RANGE_DAYS,
  offProv: [],
  isolate: null,
  project: null,
  withThinking: false,
  withTools: false,
  sources: ['main', 'subagent', 'workflow', 'zcode'],
}

export class UsageMessageHandler {
  constructor(private ctx: UsageHandlerContext) {}

  /** 本 handler 认领的 ClientMessageType 清单。 */
  readonly handles: ClientMessageType[] = ['usage.getStats', 'usage.getAnalysis', 'usage.clearLedger']

  async handleUsageMessage(msg: ClientMessage, ws: WsType): Promise<void> {
    switch (msg.type) {
      case 'usage.getStats': {
        try {
          const result = await this.ctx.usageStatsService.getStats()
          this.ctx.reply(ws, msg.id, 'usage.getStats:result', result)
        } catch (e) {
          // taste:allow-outbound-without-session-id — usage.getStats 是全局聚合统计，无会话归属
          this.ctx.sendError(ws, 'usage_scan_failed', toErrorMessage(e), msg.id, {
            hint: '扫描失败，可重试；详情见 runtime 日志',
          })
        }
        return
      }
      case 'usage.getAnalysis': {
        try {
          const filter = normalizeFilter(msg.payload)
          const ingest = await ingestSync()
          // 流式两遍聚合（不入内存全量数组：100× 规模 ≈ 537 万条，双数组驻留堆峰值
          // 超预算一个数量级——审查 AB2）。第一遍建归属表/去重集/世代图，第二遍累积；
          // 撕裂尾已由 ingestSync 内 readLedger+truncateTail 处理，此处读到的是干净文件。
          const agg = createAnalysisAggregator(filter)
          await streamLedger((record) => {
            if (record.t === 'g') agg.addOwner(record)
            else agg.noteEvent(record)
          })
          await streamLedger((record) => {
            if (record.t !== 'g') agg.accumulate(record)
          })
          const result = agg.finish()
          // 入账计数与解析跳过行数透传（失败必须可见：静默少计与「无用」不可区分）
          const withIngest: UsageAnalysisResult = {
            ...result,
            ingest: {
              // files 语义 = 本次确实新增入账的源文件数（不是「扫到的文件数」——后者
              // 含未变化文件，UI 文案「入账 N 个文件」会误导，G3-16）
              files: ingest.counters.appended,
              failedFiles: ingest.counters.failed,
              skippedLines: ingest.counters.skippedLines,
              errors: 0,
            },
          }
          this.ctx.reply(ws, msg.id, 'usage.getAnalysis:result', withIngest)
        } catch (e) {
          // taste:allow-outbound-without-session-id — 全局聚合统计，无会话归属
          this.ctx.sendError(ws, 'usage_analysis_failed', toErrorMessage(e), msg.id, {
            hint: '分析失败，可重试；详情见 runtime 日志',
          })
        }
        return
      }
      case 'usage.clearLedger': {
        try {
          const result = await clearLedger()
          this.ctx.reply(ws, msg.id, 'usage.clearLedger:result', result)
        } catch (e) {
          // taste:allow-outbound-without-session-id — 全局操作，无会话归属
          this.ctx.sendError(ws, 'usage_clear_failed', toErrorMessage(e), msg.id, {
            hint: '清除失败，可重试；详情见 runtime 日志',
          })
        }
        return
      }
    }
  }
}

/** 请求参数归一化：容忍前端漏传字段（缺省值即页面默认态）。 */
function normalizeFilter(payload: unknown): UsageAnalysisFilter {
  if (payload === null || typeof payload !== 'object') return DEFAULT_FILTER
  const raw = payload as Partial<UsageAnalysisFilter>
  return {
    rangeDays: isRange(raw.rangeDays) ? raw.rangeDays : DEFAULT_FILTER.rangeDays,
    offProv: Array.isArray(raw.offProv) ? raw.offProv.filter((p): p is string => typeof p === 'string') : [],
    isolate: typeof raw.isolate === 'string' ? raw.isolate : null,
    project: typeof raw.project === 'string' ? raw.project : null,
    withThinking: raw.withThinking === true,
    withTools: raw.withTools === true,
    // 缺字段（undefined）才用默认；**空数组原样传递**（契约：空 = 一个来源都不要，
    // 不做「空即全」的隐式兜底，G3-10 实测空数组被当成全选）
    sources: Array.isArray(raw.sources) ? raw.sources.filter(isSource) : DEFAULT_FILTER.sources,
  }
}

function isRange(value: unknown): value is UsageAnalysisFilter['rangeDays'] {
  // 时间窗枚举值是领域语义（周/月/季 + 全部哨兵），数字即契约，见 shared 契约注释
  // eslint-disable-next-line no-magic-numbers -- 时间窗枚举 7/30/90/0 是领域值（周/月/季 + 全部哨兵）
  return value === 7 || value === 30 || value === 90 || value === 0
}

const SOURCES = ['main', 'subagent', 'workflow', 'zcode'] as const
function isSource(value: unknown): value is (typeof SOURCES)[number] {
  return typeof value === 'string' && (SOURCES as readonly string[]).includes(value)
}
