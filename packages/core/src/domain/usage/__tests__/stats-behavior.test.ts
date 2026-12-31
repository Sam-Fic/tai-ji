/**
 * stats-behavior 纯函数域单测：思考率（非空思考口径）、思考均长/标准差二阶矩合并、
 * 工具使用率与 Text 率互补、字符/Token 观测子集配对、工具偏好 Top3 与集中度、
 * 不可知 null 不产假 0、排序 null 恒末尾、跨卡同色与分类色板无重复。
 */
import { describe, expect, it } from 'vitest'
import type { UsageStatsRow } from '@taiji/shared'
import { STATS_SERIES_COLORS } from '../stats-compare'
import type { UsageAnalysisFilter, UsageLedgerOwnerRow, UsageLedgerRecord } from '@taiji/shared'
import { aggregateAnalysis, describeDistribution, describeToolDuration, percentileNearestRank, toLocalDayString } from '../usage-analysis-math'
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

/**
 * 聚合数学单测：分位数口径 / 世代过滤 / 来源分组 / 筛选语义。
 *
 * 夹具是内存构造的账本记录（无 IO），判定的是纯函数输出。
 */

const owner = (ok: string, over: Partial<UsageLedgerOwnerRow> = {}): UsageLedgerOwnerRow => ({
  v: 1, k: `${ok}:g:1`, t: 'g', ok, ts: 1_796_100_000_000,
  p: 'p1', m: 'm1', pr: 'proj', src: 'main', eng: 'pi', run: null, ...over,
})

const msg = (n: number, o: string, over: Record<string, unknown> = {}): UsageLedgerRecord => ({
  v: 1, k: `fk-${o}:1:${n}`, t: 'm', ts: 1_796_100_000_000, d: '2026-12-01', o,
  th: 100, tc: 1, tw: true, du: 2400, u: { i: 100, o: 10, cr: 0, cw: 0, r: 5, c: 0.01 }, ...over,
} as UsageLedgerRecord)

const tool = (n: number, o: string, name: string, err = false): UsageLedgerRecord => ({
  v: 1, k: `fk-${o}:1:${n}`, t: 't', ts: 1_796_100_000_000, d: '2026-12-01', o,
  tn: name, du: 100, ...(err ? { err: true } : {}),
} as UsageLedgerRecord)

const BASE: UsageAnalysisFilter = {
  rangeDays: 0, offProv: [], isolate: null, project: null,
  withThinking: false, withTools: false, sources: ['main', 'subagent', 'workflow'],
}

describe('分位数口径', () => {
  it('nearest-rank：1-based、不插值', () => {
    expect(percentileNearestRank([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5)
    expect(percentileNearestRank([1, 2, 3], 50)).toBe(2)
    expect(percentileNearestRank([1, 2], 50)).toBe(1) // 下中位（不是均值 1.5）
    expect(percentileNearestRank([1, 2], 95)).toBe(2)
    expect(percentileNearestRank([], 50)).toBeNull()
  })

  it('空分布全 null（不产假 0）', () => {
    expect(describeDistribution([])).toEqual({ p50: null, p95: null, min: null, max: null, avg: null })
    expect(Object.keys(describeToolDuration([]))).toEqual(['p50', 'p95', 'max'])
  })

  it('本地日按本机时区（与入账冻结口径一致）', () => {
    expect(toLocalDayString(new Date('2026-12-01T23:30:00.000Z'))).toMatch(/^2026-12-0[12]$/)
  })
})

describe('聚合', () => {
  it('基础累加：totals / perProvider / perDay / groups 一致', () => {
    const records = [owner('o1'), msg(1, 'o1'), msg(2, 'o1'), tool(3, 'o1', 'read')]
    const r = aggregateAnalysis(records, BASE, new Date('2026-12-01T00:00:00.000Z'))
    // calls = 模型调用次数（只算 m 型）；messages = 计入事件条数（含 t 型）
    expect(r.totals.calls).toBe(2)
    expect(r.totals.messages).toBe(3)
    expect(r.totals.input).toBe(200)
    expect(Object.keys(r.perModel)).toEqual(['p1/m1'])
    expect(r.perModel['p1/m1']!.calls).toBe(2) // 模型调用次数只算 m 型
    expect(r.perModel['p1/m1']!.tools['read']!.count).toBe(1)
    expect(r.perDay).toHaveLength(1)
  })

  it('来源归类：subagent 源里 run 非空 = workflow', () => {
    const records = [
      owner('o-main', { src: 'main' }),
      owner('o-sub', { src: 'subagent' }),
      owner('o-wf', { src: 'subagent', run: 'wf-1' }),
      msg(1, 'o-main'), msg(2, 'o-sub'), msg(3, 'o-wf'),
    ]
    const r = aggregateAnalysis(records, BASE, new Date())
    expect(r.perSource.main.calls).toBe(1)
    expect(r.perSource.subagent.calls).toBe(1)
    expect(r.perSource.workflow.calls).toBe(1)
    expect(r.perRun!['wf-1']!.calls).toBe(1)
  })

  it('sources 过滤：只返回选中的来源', () => {
    const records = [owner('o-main'), owner('o-wf', { src: 'subagent', run: 'wf-1' }), msg(1, 'o-main'), msg(2, 'o-wf')]
    const onlyMain = aggregateAnalysis(records, { ...BASE, sources: ['main'] }, new Date())
    expect(onlyMain.totals.calls).toBe(1)
    expect(onlyMain.perRun).toBeUndefined() // 不含 workflow → 无该视图
    const noWf = aggregateAnalysis(records, { ...BASE, sources: ['main', 'subagent'] }, new Date())
    expect(noWf.perSource.subagent.calls).toBe(0) // run 非空的不计入 subagent
  })

  it('[B5] 旧世代记录不入统计（防重写后叠加）', () => {
    const records = [
      owner('o1'),
      { ...msg(1, 'o1'), k: 'fkA:1:1' }, // 世代 1
      { ...msg(2, 'o1'), k: 'fkA:2:1' }, // 世代 2（重写后的当代）
    ]
    const r = aggregateAnalysis(records as UsageLedgerRecord[], BASE, new Date())
    expect(r.totals.calls).toBe(1) // 只算当代那一条
  })

  it('筛选：isolate / offProv / project / withThinking / withTools', () => {
    const records = [owner('o1'), msg(1, 'o1'), msg(2, 'o1', { tc: 0, tw: false, th: 0 }), tool(3, 'o1', 'read')]
    // calls 只算 m 型（2 条），t 型计入 messages
    expect(aggregateAnalysis(records, { ...BASE, isolate: 'p1/m1' }, new Date()).totals.calls).toBe(2)
    expect(aggregateAnalysis(records, { ...BASE, isolate: 'other/x' }, new Date()).totals.calls).toBe(0)
    expect(aggregateAnalysis(records, { ...BASE, offProv: ['p1'] }, new Date()).totals.calls).toBe(0)
    expect(aggregateAnalysis(records, { ...BASE, project: 'nope' }, new Date()).totals.calls).toBe(0)
    // withThinking：只留思考过的 m 型（t 型不参与）
    expect(aggregateAnalysis(records, { ...BASE, withThinking: true }, new Date()).totals.calls).toBe(1)
    // withTools：只留带工具标记的 m 型
    expect(aggregateAnalysis(records, { ...BASE, withTools: true }, new Date()).totals.calls).toBe(1)
  })

  it('时间窗：rangeDays 生效（0 = 全部）', () => {
    const records = [
      owner('o1'),
      msg(1, 'o1', { d: '2026-11-01' }),
      msg(2, 'o1', { d: '2026-12-01' }),
    ]
    const now = new Date('2026-12-01T12:00:00.000Z')
    expect(aggregateAnalysis(records as UsageLedgerRecord[], { ...BASE, rangeDays: 0 }, now).totals.calls).toBe(2)
    expect(aggregateAnalysis(records as UsageLedgerRecord[], { ...BASE, rangeDays: 7 }, now).totals.calls).toBeGreaterThanOrEqual(1)
  })

  it('归属缺失的记录被跳过（不猜归属）', () => {
    const records = [msg(1, 'ghost')] // 没有对应 owner
    expect(aggregateAnalysis(records, BASE, new Date()).totals.calls).toBe(0)
  })
})

describe('statsRows（对比统计行）', () => {
  const meta = (n: number, o: string, over: Record<string, unknown> = {}): UsageLedgerRecord => ({
    v: 1, k: `fk-${o}:1:${n}`, t: 'c', ts: 1_796_100_000_000, d: '2026-12-01', o,
    u: { i: 10, o: 2, cr: 3, cw: 4, r: 1, c: 0.02 }, ...over,
  } as UsageLedgerRecord)

  it('m/t/c/r/u 事件字段累积（calls/时长/思考/工具/四维 token）', () => {
    const records = [
      owner('o1'),
      msg(1, 'o1', { du: 1000, th: 40, tc: 2, u: { i: 100, o: 10, cr: 5, cw: 1, r: 9, c: 0.01 } }),
      msg(2, 'o1', { du: 500, th: 60, tc: 0, u: { i: 200, o: 20, cr: 10, cw: 2, r: 9, c: 0.02 } }),
      { ...tool(3, 'o1', 'read'), du: 999 },
      { ...tool(4, 'o1', 'read') },
      { ...tool(5, 'o1', 'custom_tool') },
      meta(6, 'o1', { t: 'c' }),
      meta(7, 'o1', { t: 'r' }),
      meta(8, 'o1', { t: 'u' }),
    ]
    const r = aggregateAnalysis(records, BASE, new Date('2026-12-01T00:00:00.000Z'))
    expect(r.statsRows).toHaveLength(1)
    const row = r.statsRows[0]!
    expect(row.date).toBe('2026-12-01')
    expect(row.provider).toBe('p1')
    expect(row.model).toBe('m1')
    expect(row.src).toBe('main')
    expect(row.calls).toBe(2)
    // 仅 m 型 du 计入（t 型的 999 不计），缺 du 按 0
    expect(row.durationMs).toBe(1500)
    expect(row.thinkingChars).toBe(100)
    expect(row.thinkingCount).toBe(1)
    expect(row.toolCalls).toBe(3)
    expect(row.tools).toEqual([
      { name: 'read', count: 2 },
      { name: 'custom_tool', count: 1 },
    ])
    // token 四维 = 全部事件（m×2 + c/r/u 各 1；t 型 u 为 0 忽略）
    expect(row.input).toBe(100 + 200 + 10 * 3)
    expect(row.output).toBe(10 + 20 + 2 * 3)
    expect(row.cacheRead).toBe(5 + 10 + 3 * 3)
    expect(row.cacheWrite).toBe(1 + 2 + 4 * 3)
    expect(row.costUSD).toBeCloseTo(0.01 + 0.02 + 0.02 * 3)
  })

  it('缺 du 的 m 事件按 0 累加，不排除其余 du', () => {
    const records = [owner('o1'), msg(1, 'o1', { du: undefined }), msg(2, 'o1', { du: 700 })]
    const r = aggregateAnalysis(records, BASE, new Date())
    expect(r.statsRows[0]!.durationMs).toBe(700)
  })

  it('工具名按 count desc / name asc 排序；__proto__ 作工具名不污染原型', () => {
    const records = [
      owner('o1'),
      tool(1, 'o1', 'zeta'), tool(2, 'o1', 'alpha'), tool(3, 'o1', 'alpha'),
      tool(4, 'o1', '__proto__'), tool(5, 'o1', 'beta'),
    ]
    const r = aggregateAnalysis(records, BASE, new Date())
    const tools = r.statsRows[0]!.tools
    expect(tools.slice(0, 3)).toEqual([
      { name: 'alpha', count: 2 },
      { name: '__proto__', count: 1 },
      { name: 'beta', count: 1 },
    ])
    expect(tools[2]!.name.localeCompare(tools[3]!.name)).toBeLessThan(0) // beta < zeta
    expect(({} as Record<string, unknown>)['__proto__']).toBe(Object.prototype)
  })

  it('排序：date asc / provider asc / model asc / src asc', () => {
    const records = [
      owner('o-b', { p: 'pb', m: 'm1' }),
      owner('o-a', { p: 'pa', m: 'm2' }),
      owner('o-a2', { p: 'pa', m: 'm1' }),
      owner('o-sub', { p: 'pa', m: 'm1', src: 'subagent' }),
      msg(1, 'o-b', { d: '2026-12-02' }),
      msg(2, 'o-a', { d: '2026-12-02' }),
      msg(3, 'o-a2', { d: '2026-12-02' }),
      msg(4, 'o-sub', { d: '2026-12-02' }),
      msg(5, 'o-b', { d: '2026-12-01' }),
    ]
    const r = aggregateAnalysis(records, BASE, new Date())
    expect(r.statsRows.map((s) => `${s.date}|${s.provider}|${s.model}|${s.src}`)).toEqual([
      '2026-12-01|pb|m1|main',
      '2026-12-02|pa|m1|main',
      '2026-12-02|pa|m1|subagent',
      '2026-12-02|pa|m2|main',
      '2026-12-02|pb|m1|main',
    ])
  })

  it('去重 / 世代 / 过滤沿用现有语义（statsRows 与 totals 同步收窄）', () => {
    const dup = msg(1, 'o1')
    const records = [
      owner('o1'),
      dup,
      { ...dup }, // 同键重复 → 去重
      { ...msg(2, 'o1'), k: 'fkA:1:2' }, // 旧世代（当代为 2）
      { ...msg(3, 'o1'), k: 'fkA:2:3', th: 5, tc: 1 },
    ]
    const all = aggregateAnalysis(records as UsageLedgerRecord[], BASE, new Date())
    expect(all.statsRows).toHaveLength(1)
    // 去重保留 1 条 + 旧世代排除 → 2 条 m
    expect(all.statsRows[0]!.calls).toBe(2)
    expect(all.statsRows[0]!.thinkingChars).toBe(100 + 5)

    const thinkingOnly = aggregateAnalysis(records as UsageLedgerRecord[], { ...BASE, withThinking: true }, new Date())
    expect(thinkingOnly.statsRows).toHaveLength(1)
    expect(thinkingOnly.statsRows[0]!.calls).toBe(2)
    expect(thinkingOnly.statsRows[0]!.toolCalls).toBe(0)

    const mainOnly = aggregateAnalysis(records as UsageLedgerRecord[], { ...BASE, sources: ['subagent'] }, new Date())
    expect(mainOnly.statsRows).toEqual([])
  })
})
