/**
 * UsagePage 测试 transport seam 桩脚手架（UsagePage-stats.test.ts 消费；
 * 范式同 preset-page-mock.ts——脚手架收敛单源，消费文件顶层调用一次）。
 *
 * 契约 = 账本 `usage.getAnalysis`（getUsageAnalysis）回包，页面只消费其中的 statsRows 与
 * ingest/generatedAt；其余字段给零值骨架（页面不读，但类型要求齐全）。
 *
 * 使用约束：无 vi.mock 注册，无 TDZ 风险；消费文件如需叠加自己的 beforeEach 照常另写，
 * 钩子按注册顺序叠加执行。
 */
import { beforeEach, vi } from 'vitest'
import { provideSettingsTransport } from '@taiji/core'
import type { UsageAnalysisFilter, UsageAnalysisResult, UsageSource, UsageStatsRow } from '@taiji/shared'
import { makeSettingsTransportStub } from './settings-transport-stub'

/** 固定聚合时点（2026-12-18 10:30 本地时区的 epoch ms 由用例按需覆盖；此处只取稳定整数）。 */
export const FIXED_GENERATED_AT = 1_766_029_000_000

/** getUsageAnalysis 捕获单例（用例经 mockResolvedValue / mockRejectedValue 注入场景）。 */
export const mockedGetUsageAnalysis = vi.fn<(filter: UsageAnalysisFilter) => Promise<UsageAnalysisResult>>()

export interface StatsRowInput {
  date: string
  provider: string
  model: string
  src?: UsageSource
  calls?: number
  durationMs?: number
  thinkingChars?: number
  thinkingCount?: number
  toolCalls?: number
  tools?: { name: string; count: number }[]
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  costUSD?: number
  thinkTurns?: number
  thinkingCharsSq?: number
  toolCallTurns?: number
  toolErrors?: number
  textCalls?: number
  textChars?: number
  textThinkChars?: number
  textTokens?: number
  replyTextOnly?: number
  replyThinkOnly?: number
  replyToolOnly?: number
  replyThinkTool?: number
}

/** 单行 statsRows（未给的字段取 0）。 */
export function makeStatsRow(input: StatsRowInput): UsageStatsRow {
  return {
    src: 'main',
    calls: 0,
    durationMs: 0,
    thinkingChars: 0,
    thinkingCount: 0,
    thinkTurns: 0,
    thinkingCharsSq: 0,
    toolCallTurns: 0,
    toolErrors: 0,
    textCalls: 0,
    textChars: 0,
    textThinkChars: 0,
    textTokens: 0,
    replyTextOnly: 0,
    replyThinkOnly: 0,
    replyToolOnly: 0,
    replyThinkTool: 0,
    toolCalls: 0,
    tools: [],
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    costUSD: 0,
    ...input,
  }
}

const ZERO_SOURCE = { calls: 0, tokens: { i: 0, o: 0, cr: 0, cw: 0, r: 0 }, costUSD: 0 }
const ZERO_SCALARS = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUSD: 0, messages: 0, calls: 0 }

/** 页面消费字段的确定性回包；其余字段零值骨架。 */
export function makeAnalysisResult(statsRows: UsageStatsRow[], overrides: Partial<UsageAnalysisResult> = {}): UsageAnalysisResult {
  return {
    generatedAt: FIXED_GENERATED_AT,
    ingestedAt: FIXED_GENERATED_AT,
    ingest: { files: 3, failedFiles: 0, skippedLines: 0, errors: 0 },
    groups: [],
    perSource: { main: ZERO_SOURCE, subagent: ZERO_SOURCE, workflow: ZERO_SOURCE, zcode: ZERO_SOURCE },
    perModel: {},
    totals: ZERO_SCALARS,
    perProvider: {},
    perDay: [],
    statsRows,
    ...overrides,
  }
}

/** UsagePage 测试 beforeEach 接线：getUsageAnalysis 经 SettingsTransport seam 桩注入。消费文件顶层调用一次。 */
export function setupUsagePageTest(): void {
  beforeEach(() => {
    mockedGetUsageAnalysis.mockReset()
    provideSettingsTransport(makeSettingsTransportStub({ getUsageAnalysis: mockedGetUsageAnalysis }))
  })
}
