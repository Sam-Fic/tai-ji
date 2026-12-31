/**
 * stats-behavior 纯函数域单测：思考率（非空思考口径）、思考均长/标准差二阶矩合并、
 * 工具使用率与 Text 率互补、字符/Token 观测子集配对、工具偏好 Top3 与集中度、
 * 不可知 null 不产假 0、排序 null 恒末尾、跨卡同色与分类色板无重复。
 */
import { describe, expect, it } from 'vitest'
import type { UsageStatsRow } from '@taiji/shared'
import { STATS_SERIES_COLORS, seriesColor } from '../stats-compare'
import {
  MODEL_TIMELINE_FEATURES,
  buildModelTimeline,
  buildTimelineBuckets,
  rankInRangeModels,
} from '../stats-model-timeline'
import {
  TOOL_FAMILY_ORDER,
  buildBehaviorProfiles,
  fmtBehaviorPct,
  fmtBehaviorRatio,
  sortBehaviorProfiles,
  stdFromMoments,
  toolFamilyOf,
} from '../stats-behavior'

const row = (over: Partial<UsageStatsRow> & Pick<UsageStatsRow, 'provider' | 'model'>): UsageStatsRow => ({
  date: '2026-12-20', src: 'main', calls: 0, durationMs: 0, thinkingChars: 0, thinkingCount: 0, toolCalls: 0,
  tools: [], input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUSD: 0,
  thinkTurns: 0, thinkingCharsSq: 0, toolCallTurns: 0, toolErrors: 0,
  textCalls: 0, textChars: 0, textThinkChars: 0, textTokens: 0,
  replyTextOnly: 0, replyThinkOnly: 0, replyToolOnly: 0, replyThinkTool: 0, ...over,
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
    // 四象限与功能族同口径：zcode 行不计入（纯 zcode 模型给 null / 空数组）
    expect(zOnly.replyQuadrants).toBeNull()
    expect(zOnly.toolFamilies).toEqual([])
    expect(zOnly.delegateRate).toBeNull()

    const mixed = profiles.find((p) => p.key === 'z/pi-m')!
    expect(mixed.thinkRate).toBeCloseTo(3 / 4) // 分母只含非 zcode 的 4 次回复，不是 10 次
  })
})

describe('回复形态四象限 / 工具功能族 / 思考 CV 指纹', () => {
  it('toolFamilyOf 按优先级裁决（委派>联网>规划>执行>改码>探查），词表外归 other', () => {
    expect(toolFamilyOf('bash')).toBe('exec')
    expect(toolFamilyOf('read')).toBe('explore')
    expect(toolFamilyOf('grep')).toBe('explore')
    expect(toolFamilyOf('edit')).toBe('edit')
    expect(toolFamilyOf('write')).toBe('edit')
    expect(toolFamilyOf('apply_patch')).toBe('edit')
    expect(toolFamilyOf('web_search')).toBe('web') // 联网在探查前（search 也是探查词）
    expect(toolFamilyOf('web_fetch')).toBe('web')
    expect(toolFamilyOf('subagent_start')).toBe('delegate')
    expect(toolFamilyOf('workflow_run')).toBe('delegate') // workflow 优先于 run(exec)
    expect(toolFamilyOf('todo')).toBe('plan')
    expect(toolFamilyOf('todo_write')).toBe('plan') // 规划在改码前（write 也是改码词）
    expect(toolFamilyOf('codemode')).toBe('other')
    expect(toolFamilyOf('ask_user')).toBe('other')
    expect(toolFamilyOf('totally_unknown')).toBe('other')
    expect(toolFamilyOf('Web_Search')).toBe('web') // 大小写不敏感
    expect(TOOL_FAMILY_ORDER).toEqual(['explore', 'edit', 'exec', 'web', 'delegate', 'plan', 'other'])
  })

  it('四象限：互斥四类占比和为 1；zcode 行不进分母；纯 zcode 为 null', () => {
    const p = buildBehaviorProfiles([
      row({
        provider: 'pa', model: 'm1', calls: 10, thinkTurns: 6, toolCallTurns: 6,
        replyTextOnly: 2, replyThinkOnly: 2, replyToolOnly: 2, replyThinkTool: 4,
      }),
    ], RANGE)[0]!
    expect(p.replyQuadrants).toEqual({ textOnly: 0.2, thinkOnly: 0.2, toolOnly: 0.2, thinkTool: 0.4 })
    const q = p.replyQuadrants!
    expect(q.textOnly + q.thinkOnly + q.toolOnly + q.thinkTool).toBeCloseTo(1)

    // 混入 zcode 行：其四象限计数不进占比（分母只含非 zcode 的 4 次回复）
    const mixed = buildBehaviorProfiles([
      row({ provider: 'z', model: 'm', src: 'zcode', calls: 10, replyTextOnly: 10 }),
      row({ provider: 'z', model: 'm', calls: 4, thinkTurns: 2, toolCallTurns: 2, replyTextOnly: 1, replyThinkOnly: 1, replyToolOnly: 1, replyThinkTool: 1 }),
    ], RANGE).find((x) => x.key === 'z/m')!
    expect(mixed.replyQuadrants).toEqual({ textOnly: 0.25, thinkOnly: 0.25, toolOnly: 0.25, thinkTool: 0.25 })

    const zOnly = buildBehaviorProfiles([
      row({ provider: 'z', model: 'solo', src: 'zcode', calls: 8, replyTextOnly: 8 }),
    ], RANGE)[0]!
    expect(zOnly.replyQuadrants).toBeNull()
  })

  it('工具族：按 TOOL_FAMILY_ORDER 过滤零并 share 正确，读:写比 / 委派率派生；无工具为 []/null', () => {
    const p = buildBehaviorProfiles([
      row({
        provider: 'pa', model: 'm1', calls: 6,
        tools: [
          { name: 'read', count: 4 }, { name: 'bash', count: 2 }, { name: 'edit', count: 2 },
          { name: 'web_search', count: 1 }, { name: 'subagent_start', count: 1 },
          { name: 'todo_write', count: 1 }, { name: 'codemode', count: 1 },
        ],
      }),
    ], RANGE)[0]!
    // 探查 4 / 改码 2 / 执行 2 / 联网 1 / 委派 1 / 规划 1 / 其他 1，共 12 次工具调用
    expect(p.toolFamilies.map((f) => f.family)).toEqual(['explore', 'edit', 'exec', 'web', 'delegate', 'plan', 'other'])
    expect(p.toolFamilies.map((f) => f.count)).toEqual([4, 2, 2, 1, 1, 1, 1])
    expect(p.toolFamilies.every((f) => Math.abs(f.share - f.count / 12) < 1e-12)).toBe(true)
    expect(p.readWriteRatio).toBeCloseTo(2)
    expect(p.delegateRate).toBeCloseTo(1 / 12)

    const noTools = buildBehaviorProfiles([row({ provider: 'pa', model: 'm2', calls: 3 })], RANGE)[0]!
    expect(noTools.toolFamilies).toEqual([])
    expect(noTools.readWriteRatio).toBeNull()
    expect(noTools.delegateRate).toBeNull()

    // 只有探查族（无改码调用）→ 读:写比不可知为 null；委派 0 是真 0 不是 null
    const exploreOnly = buildBehaviorProfiles([row({ provider: 'pa', model: 'm3', calls: 2, tools: [{ name: 'grep', count: 3 }] })], RANGE)[0]!
    expect(exploreOnly.toolFamilies.map((f) => f.family)).toEqual(['explore'])
    expect(exploreOnly.readWriteRatio).toBeNull()
    expect(exploreOnly.delegateRate).toBeCloseTo(0)
  })

  it('思考 CV = 标准差 ÷ 均长；单样本不可知为 null；等值样本为 0', () => {
    const p = buildBehaviorProfiles([
      row({ provider: 'pa', model: 'm1', calls: 2, thinkTurns: 2, thinkingChars: 400, thinkingCharsSq: 100_000 }),
    ], RANGE)[0]!
    expect(p.thinkAvgChars).toBe(200)
    expect(p.thinkStdChars).toBe(100)
    expect(p.thinkCv).toBeCloseTo(0.5)

    const single = buildBehaviorProfiles([
      row({ provider: 'pa', model: 'm2', calls: 1, thinkTurns: 1, thinkingChars: 50, thinkingCharsSq: 2_500 }),
    ], RANGE)[0]!
    expect(single.thinkStdChars).toBeNull()
    expect(single.thinkCv).toBeNull()

    const flat = buildBehaviorProfiles([
      row({ provider: 'pa', model: 'm3', calls: 2, thinkTurns: 2, thinkingChars: 200, thinkingCharsSq: 20_000 }),
    ], RANGE)[0]!
    expect(flat.thinkStdChars).toBe(0)
    expect(flat.thinkCv).toBe(0)
  })
})

describe('单模型特征趋势（stats-model-timeline）', () => {
  const TL_RANGE = { start: '2026-12-01', end: '2026-12-03' }

  it('时间桶划分：日桶逐日；周桶周一起始且区间边缘裁剪；月桶自然月', () => {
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

  it('用量特征桶内累加；行为特征逐桶重算；无样本桶用量 0 / 行为 null', () => {
    const rows = [
      row({
        provider: 'pa', model: 'm1', date: '2026-12-01', calls: 4, durationMs: 4000,
        thinkTurns: 2, toolCallTurns: 3, toolCalls: 6, input: 100, output: 50, cacheRead: 50,
        costUSD: 0.4, tools: [{ name: 'bash', count: 3 }, { name: 'read', count: 1 }, { name: 'subagent_start', count: 2 }],
      }),
      row({
        provider: 'pa', model: 'm1', date: '2026-12-03', calls: 2, durationMs: 2000,
        thinkTurns: 0, toolCallTurns: 1, toolCalls: 2, input: 100, output: 50, costUSD: 0.1,
        tools: [{ name: 'edit', count: 2 }],
      }),
      row({ provider: 'pb', model: 'm2', date: '2026-12-01', calls: 99, durationMs: 9900 }),
    ]
    const result = buildModelTimeline(rows, {
      modelKey: 'pa/m1', ...TL_RANGE, granularity: 'day',
      features: ['calls', 'tokens', 'duration', 'toolCalls', 'thinkingChars', 'cost', 'thinkRate', 'toolTurnRate', 'textTurnRate', 'delegateRate'],
    })
    expect(result.buckets.map((b) => b.key)).toEqual(['2026-12-01', '2026-12-02', '2026-12-03'])
    const byFeature = new Map(result.series.map((s) => [s.feature, s.values]))
    expect(byFeature.get('calls')).toEqual([4, 0, 2])
    expect(byFeature.get('tokens')).toEqual([200, 0, 150])
    expect(byFeature.get('duration')).toEqual([4000, 0, 2000])
    expect(byFeature.get('toolCalls')).toEqual([6, 0, 2])
    expect(byFeature.get('thinkingChars')).toEqual([0, 0, 0])
    expect(byFeature.get('cost')).toEqual([0.4, 0, 0.1])
    expect(byFeature.get('thinkRate')![0]).toBeCloseTo(0.5)
    expect(byFeature.get('thinkRate')![1]).toBeNull()
    expect(byFeature.get('thinkRate')![2]).toBe(0)
    expect(byFeature.get('toolTurnRate')![0]).toBeCloseTo(0.75)
    expect(byFeature.get('textTurnRate')![0]).toBeCloseTo(0.25)
    expect(byFeature.get('delegateRate')![0]).toBeCloseTo(2 / 6)
  })

  it('只统计目标模型；特征按传入顺序输出且颜色按特征固定序（勾选变化不改色）', () => {
    const rows = [
      row({ provider: 'pa', model: 'm1', date: '2026-12-01', calls: 4 }),
      row({ provider: 'pb', model: 'm2', date: '2026-12-01', calls: 99 }),
    ]
    const result = buildModelTimeline(rows, {
      modelKey: 'pa/m1', ...TL_RANGE, granularity: 'day', features: ['thinkRate', 'calls'],
    })
    expect(result.series.map((s) => s.feature)).toEqual(['thinkRate', 'calls'])
    expect(result.series[0]!.color).toBe(seriesColor(MODEL_TIMELINE_FEATURES.indexOf('thinkRate')))
    expect(result.series[1]!.color).toBe(seriesColor(MODEL_TIMELINE_FEATURES.indexOf('calls')))
    expect(result.series[1]!.values[0]).toBe(4)
  })

  it('zcode 行：用量照常累加，行为率因无观测样本为 null', () => {
    const zrows = [row({ provider: 'pz', model: 'zm', date: '2026-12-01', src: 'zcode', calls: 3, thinkTurns: 0, toolCallTurns: 0 })]
    const result = buildModelTimeline(zrows, {
      modelKey: 'pz/zm', ...TL_RANGE, granularity: 'day', features: ['calls', 'thinkRate', 'toolTurnRate'],
    })
    expect(result.series[0]!.values).toEqual([3, 0, 0])
    expect(result.series[1]!.values).toEqual([null, null, null])
    expect(result.series[2]!.values).toEqual([null, null, null])
  })

  it('区间模型排名：按区间内调用次数降序，并列按模型键升序，只收 calls>0', () => {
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
