/**
 * stats-behavior 纯函数域单测：思考率（非空思考口径）、思考均长/标准差二阶矩合并、
 * 工具使用率与 Text 率互补、字符/Token 观测子集配对、工具偏好 Top3 与集中度、
 * 不可知 null 不产假 0、排序 null 恒末尾、跨卡同色与分类色板无重复。
 */
import { describe, expect, it } from 'vitest'
import type { UsageStatsRow } from '@taiji/shared'
import { STATS_SERIES_COLORS } from '../stats-compare'
import {
  buildBehaviorProfiles,
  fmtBehaviorPct,
  fmtBehaviorRatio,
  sortBehaviorProfiles,
  stdFromMoments,
} from '../stats-behavior'

const row = (over: Partial<UsageStatsRow> & Pick<UsageStatsRow, 'provider' | 'model'>): UsageStatsRow => ({
  date: '2026-12-20', src: 'main', calls: 0, durationMs: 0, thinkingChars: 0, thinkingCount: 0, toolCalls: 0,
  tools: [], input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUSD: 0,
  thinkTurns: 0, thinkingCharsSq: 0, toolCallTurns: 0, toolErrors: 0,
  textCalls: 0, textChars: 0, textThinkChars: 0, textTokens: 0, ...over,
})

const RANGE = { start: '2026-12-01', end: '2026-12-31' }

describe('模型特征画像口径', () => {
  it('思考率用 thinkTurns（非空思考回复）而非 thinkingCount（空块不计），均长与总体标准差精确', () => {
    // 4 次回复，其中 2 次有非空思考（字符 100、300；平方和 10000+90000=100000），1 次空 thinking 块 tc=1 th=0，1 次未思考
    const profiles = buildBehaviorProfiles([
      row({ provider: 'pa', model: 'm1', calls: 4, thinkTurns: 2, thinkingChars: 400, thinkingCharsSq: 100_000, thinkingCount: 3 }),
    ], RANGE)
    const p = profiles[0]!
    expect(p.thinkRate).toBeCloseTo(0.5, 10)
    expect(p.blockThinkRate).toBeCloseTo(0.75, 10) // 块存在口径 3/4，含 1 个空 thinking 块
    expect(p.thinkAvgChars).toBe(200)
    expect(p.thinkStdChars).toBeCloseTo(100, 10) // sqrt(100000/2 - 200²) = 100
  })

  it('跨桶二阶矩合并标准差 = 原始样本直接计算的总体标准差', () => {
    const values = [10, 120, 300, 450]
    const mean = values.reduce((s, v) => s + v, 0) / values.length
    const expected = Math.sqrt(values.reduce((s, v) => s + (v - mean) ** 2, 0) / values.length)
    const profiles = buildBehaviorProfiles([
      row({ provider: 'pa', model: 'm1', date: '2026-12-10', calls: 2, thinkTurns: 2, thinkingChars: 130, thinkingCharsSq: 14_500 }),
      row({ provider: 'pa', model: 'm1', date: '2026-12-11', calls: 2, thinkTurns: 2, thinkingChars: 750, thinkingCharsSq: 292_500 }),
    ], RANGE)
    expect(profiles[0]!.thinkAvgChars).toBeCloseTo(mean, 10)
    expect(profiles[0]!.thinkStdChars).toBeCloseTo(expected, 8)
    expect(stdFromMoments(100, 10, 1)).toBeNull()
  })

  it('工具使用率 + Text 率 = 100%；并行工具数、错误率、缓存命中率与工具 Top3/集中度正确', () => {
    const p = buildBehaviorProfiles([
      row({
        provider: 'pa', model: 'm1', calls: 10, toolCallTurns: 8,
        toolCalls: 20, toolErrors: 2,
        tools: [{ name: 'bash', count: 10 }, { name: 'read', count: 6 }, { name: 'edit', count: 3 }, { name: 'grep', count: 1 }],
        input: 200, cacheRead: 700, cacheWrite: 100,
      }),
    ], RANGE)[0]!
    expect(p.toolTurnRate).toBeCloseTo(0.8)
    expect(p.textTurnRate).toBeCloseTo(0.2)
    expect(p.toolTurnRate! + p.textTurnRate!).toBeCloseTo(1)
    expect(p.toolsPerToolTurn).toBeCloseTo(2.5)
    expect(p.toolErrorRate).toBeCloseTo(0.1)
    expect(p.cacheHitRate).toBeCloseTo(0.7)
    expect(p.topToolShare).toBeCloseTo(0.5)
    expect(p.topTools.map((t) => t.name)).toEqual(['bash', 'read', 'edit'])
  })

  it('字符/Token 与思考/正文比只用配对观测子集（无 tx 记录的历史行不混进分母）', () => {
    // 观测子集：2 次回复，正文字符 400 + 思考 600，输出 token 250 → chars/token = 1000/250 = 4，思考/正文 = 1.5
    // 另有 3 次未观测回复（textCalls 未加）不应拉低比值
    const p = buildBehaviorProfiles([
      row({
        provider: 'pa', model: 'm1', calls: 5,
        textCalls: 2, textChars: 400, textThinkChars: 600, textTokens: 250,
        output: 900,
      }),
    ], RANGE)[0]!
    expect(p.charsPerToken).toBeCloseTo(4)
    expect(p.thinkTextRatio).toBeCloseTo(1.5)
  })

  it('无样本 / 分母为 0 时全给 null（不产假 0），格式化输出 —', () => {
    expect(buildBehaviorProfiles([row({ provider: 'pa', model: 'm1', calls: 0 })], RANGE)).toEqual([])

    const q = buildBehaviorProfiles([
      row({ provider: 'pa', model: 'm1', calls: 3, thinkTurns: 0, toolCallTurns: 0, toolCalls: 0, textCalls: 0 }),
    ], RANGE)[0]!
    expect(q.thinkRate).toBe(0) // 思考率分母 = calls = 3，真 0 就是 0%
    expect(q.thinkAvgChars).toBeNull()
    expect(q.thinkStdChars).toBeNull()
    expect(q.toolTurnRate).toBe(0)
    expect(q.textTurnRate).toBe(1)
    expect(q.charsPerToken).toBeNull()
    expect(q.toolErrorRate).toBeNull()
    expect(q.topToolShare).toBeNull()
    expect(fmtBehaviorPct(q.charsPerToken === null ? null : 0.5)).toBe('—')
    expect(fmtBehaviorRatio(null)).toBe('—')
    expect(fmtBehaviorPct(0.625, 1)).toBe('62.5%')
  })

  it('区间过滤、selectedModels 过滤、排序 null 恒末尾、颜色前 12 个不重复且不受排序影响', () => {
    const rows = [
      row({ provider: 'pa', model: 'b', date: '2026-12-05', calls: 10, thinkTurns: 5 }),
      row({ provider: 'pa', model: 'a', date: '2026-12-05', calls: 5, thinkTurns: 0, toolCallTurns: 5, textCalls: 0 }),
      row({ provider: 'pa', model: 'out', date: '2026-11-30', calls: 100 }),
    ]
    const all = buildBehaviorProfiles(rows, RANGE, undefined, 'charsPerToken', 'desc')
    expect(all.map((p) => p.key)).toEqual(['pa/a', 'pa/b']) // 两个 charsPerToken 都 null → key 升序
    expect(all[0]!.color).toBe('var(--chart-c1)')
    expect(all[1]!.color).toBe('var(--chart-c2)')

    // null 恒排末尾：用 thinkAvgChars，a 无思考为 null，b 有思考应排前
    const sorted = sortBehaviorProfiles(buildBehaviorProfiles(rows, RANGE), 'thinkAvgChars', 'asc')
    expect(sorted.map((p) => p.key)).toEqual(['pa/b', 'pa/a'])
    // 排序后模型颜色保持不变（pa/b 目录顺序第 2 → c2）
    expect(sorted[0]!.color).toBe('var(--chart-c2)')

    const filtered = buildBehaviorProfiles(rows, RANGE, new Set(['pa/b']))
    expect(filtered.map((p) => p.key)).toEqual(['pa/b'])
    // 过滤后模型颜色不变（pa/b 仍是目录第 2 的 c2，而非子集第 1 的 c1）
    expect(filtered[0]!.color).toBe('var(--chart-c2)')

    // 分类色板 12 色全不同且不使用灰阶旧色
    expect(new Set(STATS_SERIES_COLORS).size).toBe(12)
    expect(STATS_SERIES_COLORS.every((c) => c.startsWith('var(--chart-c'))).toBe(true)
  })

  it('zcode 来源思考文本与历史工具标记不可观测：比率指标给 null 不产假 0，工具偏好/缓存仍给值', () => {
    const rows = [
      row({ src: 'zcode', provider: 'z', model: '(unknown)', calls: 10, thinkTurns: 0, thinkingCount: 0, toolCallTurns: 0, toolCalls: 5, toolErrors: 1, tools: [{ name: 'read', count: 5 }], cacheRead: 50, input: 50 }),
      row({ src: 'main', provider: 'z', model: 'pi-m', calls: 4, thinkTurns: 3, thinkingChars: 300, thinkingCharsSq: 30_000, toolCallTurns: 2 }),
      // zcode 行混进同一模型键时也不进入 pi 比率分母
      row({ src: 'zcode', provider: 'z', model: 'pi-m', calls: 6, thinkTurns: 0, thinkingCount: 0, toolCallTurns: 0 }),
    ]
    const profiles = buildBehaviorProfiles(rows, RANGE)
    const zOnly = profiles.find((p) => p.key === 'z/(unknown)')!
    expect(zOnly.thinkRate).toBeNull()
    expect(zOnly.toolTurnRate).toBeNull()
    expect(zOnly.textTurnRate).toBeNull()
    expect(zOnly.toolsPerToolTurn).toBeNull()
    expect(zOnly.toolErrorRate).toBeCloseTo(0.2)
    expect(zOnly.topTools[0]!.name).toBe('read')

    const mixed = profiles.find((p) => p.key === 'z/pi-m')!
    expect(mixed.thinkRate).toBeCloseTo(3 / 4) // 分母只含非 zcode 的 4 次回复，不是 10 次
  })
})
