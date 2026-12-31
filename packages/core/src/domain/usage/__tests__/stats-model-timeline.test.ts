/**
 * stats-model-timeline 纯函数域单测：日/周/月桶边界（周一起始 + 区间裁剪）、
 * 用量特征累加与行为特征逐桶重算、无样本桶 null 不产假 0、zcode 不可观测 null、
 * 模型隔离与特征顺序/固定配色。
 */
import { describe, expect, it } from 'vitest'
import type { UsageStatsRow } from '@taiji/shared'
import {
  MODEL_TIMELINE_FEATURES,
  buildModelTimeline,
  buildTimelineBuckets,
  rankInRangeModels,
} from '../stats-model-timeline'
import { seriesColor } from '../stats-compare'

const row = (over: Partial<UsageStatsRow> & Pick<UsageStatsRow, 'provider' | 'model' | 'date'>): UsageStatsRow => ({
  src: 'main', calls: 0, durationMs: 0, thinkingChars: 0, thinkingCount: 0, toolCalls: 0,
  tools: [], input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUSD: 0,
  thinkTurns: 0, thinkingCharsSq: 0, toolCallTurns: 0, toolErrors: 0,
  textCalls: 0, textChars: 0, textThinkChars: 0, textTokens: 0,
  replyTextOnly: 0, replyThinkOnly: 0, replyToolOnly: 0, replyThinkTool: 0, ...over,
})

const RANGE = { start: '2026-12-01', end: '2026-12-03' }

describe('时间桶划分', () => {
  it('日桶逐日；周桶周一起始且区间边缘裁剪；月桶自然月', () => {
    expect(buildTimelineBuckets('2026-12-01', '2026-12-03', 'day').map((b) => b.key)).toEqual([
      '2026-12-01', '2026-12-02', '2026-12-03',
    ])

    // 2026-12-02 是周三 → 周一为 11-30；跨周 12-07、12-14
    const weeks = buildTimelineBuckets('2026-12-02', '2026-12-15', 'week')
    expect(weeks.map((b) => b.key)).toEqual(['2026-11-30', '2026-12-07', '2026-12-14'])
    expect(weeks[0]).toMatchObject({ start: '2026-12-02', end: '2026-12-06' })
    expect(weeks[1]).toMatchObject({ start: '2026-12-07', end: '2026-12-13' })
    expect(weeks[2]).toMatchObject({ start: '2026-12-14', end: '2026-12-15' })

    const months = buildTimelineBuckets('2026-11-20', '2026-12-10', 'month')
    expect(months.map((b) => b.key)).toEqual(['2026-11-01', '2026-12-01'])
    expect(months[0]).toMatchObject({ start: '2026-11-20', end: '2026-11-30', label: '2026-11' })
    expect(months[1]).toMatchObject({ start: '2026-12-01', end: '2026-12-10', label: '2026-12' })
  })
})

describe('单模型多特征序列', () => {
  const rows = [
    row({
      provider: 'pa', model: 'm1', date: '2026-12-01', calls: 4, durationMs: 4000,
      thinkTurns: 2, toolCallTurns: 3, toolCalls: 6, input: 100, output: 50, cacheRead: 50,
      costUSD: 0.4, tools: [{ name: 'bash', count: 3 }, { name: 'read', count: 1 }, { name: 'subagent_start', count: 2 }],
    }),
    // 12-02 无行 → 无样本桶
    row({
      provider: 'pa', model: 'm1', date: '2026-12-03', calls: 2, durationMs: 2000,
      thinkTurns: 0, toolCallTurns: 1, toolCalls: 2, input: 100, output: 50, costUSD: 0.1,
      tools: [{ name: 'edit', count: 2 }],
    }),
    row({ provider: 'pb', model: 'm2', date: '2026-12-01', calls: 99, durationMs: 9900 }),
  ]

  it('用量特征桶内累加；行为特征逐桶重算；无样本桶用量 0 / 行为 null', () => {
    const result = buildModelTimeline(rows, {
      modelKey: 'pa/m1', ...RANGE, granularity: 'day',
      features: ['calls', 'tokens', 'duration', 'toolCalls', 'thinkingChars', 'cost', 'thinkRate', 'toolTurnRate', 'textTurnRate', 'delegateRate'],
    })
    expect(result.buckets.map((b) => b.key)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03'])
    const byFeature = new Map(result.series.map((s) => [s.feature, s.values]))
    expect(byFeature.get('calls')).toEqual([4, 0, 2])
    expect(byFeature.get('tokens')).toEqual([200, 0, 150]) // input+output+cacheRead+cacheWrite
    expect(byFeature.get('duration')).toEqual([4000, 0, 2000])
    expect(byFeature.get('toolCalls')).toEqual([6, 0, 2])
    expect(byFeature.get('thinkingChars')).toEqual([0, 0, 0])
    expect(byFeature.get('cost')).toEqual([0.4, 0, 0.1])
    expect(byFeature.get('thinkRate')![0]).toBeCloseTo(0.5) // 2/4
    expect(byFeature.get('thinkRate')![1]).toBeNull() // 无样本不产假 0
    expect(byFeature.get('thinkRate')![2]).toBe(0) // 有样本无思考 = 0
    expect(byFeature.get('toolTurnRate')![0]).toBeCloseTo(0.75) // 3/4
    expect(byFeature.get('textTurnRate')![0]).toBeCloseTo(0.25)
    expect(byFeature.get('delegateRate')![0]).toBeCloseTo(2 / 6) // subagent_start 2 / 6 工具调用
  })

  it('只统计目标模型；特征按传入顺序输出且颜色按特征固定序（勾选变化不改色）', () => {
    const result = buildModelTimeline(rows, {
      modelKey: 'pa/m1', ...RANGE, granularity: 'day', features: ['thinkRate', 'calls'],
    })
    expect(result.series.map((s) => s.feature)).toEqual(['thinkRate', 'calls'])
    expect(result.series[0]!.color).toBe(seriesColor(MODEL_TIMELINE_FEATURES.indexOf('thinkRate')))
    expect(result.series[1]!.color).toBe(seriesColor(MODEL_TIMELINE_FEATURES.indexOf('calls')))
    // pb/m2 的 99 次调用不混入
    expect(result.series[1]!.values[0]).toBe(4)
  })

  it('zcode 行：用量照常累加，行为率因无观测样本为 null', () => {
    const zrows = [row({ provider: 'pz', model: 'zm', date: '2026-12-01', src: 'zcode', calls: 3, thinkTurns: 0, toolCallTurns: 0 })]
    const result = buildModelTimeline(zrows, {
      modelKey: 'pz/zm', ...RANGE, granularity: 'day', features: ['calls', 'thinkRate', 'toolTurnRate'],
    })
    expect(result.series[0]!.values).toEqual([3, 0, 0])
    expect(result.series[1]!.values).toEqual([null, null, null])
    expect(result.series[2]!.values).toEqual([null, null, null])
  })
})

describe('区间模型排名', () => {
  it('按区间内调用次数降序，并列按模型键升序，只收 calls>0', () => {
    const ranked = rankInRangeModels([
      row({ provider: 'pb', model: 'm1', date: '2026-12-01', calls: 2 }),
      row({ provider: 'pa', model: 'm1', date: '2026-12-01', calls: 2 }),
      row({ provider: 'pc', model: 'm3', date: '2026-12-01', calls: 5 }),
      row({ provider: 'pd', model: 'm4', date: '2026-12-01', calls: 0 }),
      row({ provider: 'pe', model: 'm5', date: '2026-11-01', calls: 99 }),
    ], '2026-12-01', '2026-12-03')
    expect(ranked.map((m) => m.key)).toEqual(['pc/m3', 'pa/m1', 'pb/m1'])
  })
})
