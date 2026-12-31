/**
 * usage-analysis-math 单测（用量聚合数学，纯函数无 IO）。
 *
 * 覆盖：
 * - percentileNearestRank / describeDistribution / describeToolDuration（nearest-rank 口径、空集 null）
 * - toLocalDayString（本地日冻结口径）
 * - aggregateAnalysis 全链路：归属解析 / 首写去重 / 世代过滤 / effectiveSource
 *   （subagent+run → workflow）/ 筛选链（offProv/isolate/project/withThinking/withTools/rangeDays）/
 *   perRun 投影 / statsRows 对比统计行（四象限 / 思考量 / 工具计数 / tx 观测子集）
 * - 饱和加法：1e308 级单值相加钳到 MAX_SAFE_INTEGER（不产 Infinity）
 *
 * 运行：cd packages/core && npx vitest run src/domain/usage/__tests__/usage-analysis-math.test.ts
 */
import { describe, it, expect } from 'vitest'
import {
  aggregateAnalysis,
  createAnalysisAggregator,
  describeDistribution,
  describeToolDuration,
  percentileNearestRank,
  toLocalDayString,
} from '../usage-analysis-math'
import { LEDGER_ROW_VERSION } from '@taiji/shared'
import type { UsageAnalysisFilter, UsageLedgerRecord, UsageSource } from '@taiji/shared'

const NOW = new Date('2026-06-15T12:00:00')
const DAY = '2026-06-15'

function baseFilter(overrides: Partial<UsageAnalysisFilter> = {}): UsageAnalysisFilter {
  return {
    rangeDays: 0,
    offProv: [],
    isolate: null,
    project: null,
    withThinking: false,
    withTools: false,
    sources: ['main', 'subagent', 'workflow'],
    ...overrides,
  }
}

function ownerRow(ok: string, overrides: Partial<Extract<UsageLedgerRecord, { t: 'g' }>> = {}): UsageLedgerRecord {
  return {
    v: LEDGER_ROW_VERSION,
    k: `k-${ok}`,
    t: 'g',
    ok,
    ts: 0,
    p: 'prov-a',
    m: 'model-x',
    pr: 'proj',
    src: 'main',
    eng: 'pi',
    run: null,
    ...overrides,
  }
}

function messageRow(k: string, ok: string, overrides: Partial<Omit<Extract<UsageLedgerRecord, { t: 'm' }>, 't' | 'k' | 'o' | 'v'>> = {}): UsageLedgerRecord {
  return {
    v: LEDGER_ROW_VERSION,
    k,
    t: 'm',
    ts: 0,
    d: DAY,
    o: ok,
    th: 0,
    tc: 0,
    u: { i: 10, o: 5, cr: 1, cw: 2, r: 0, c: 0.01 },
    ...overrides,
  }
}

function toolRow(k: string, ok: string, overrides: Partial<Omit<Extract<UsageLedgerRecord, { t: 't' }>, 't' | 'k' | 'o' | 'v'>> = {}): UsageLedgerRecord {
  return {
    v: LEDGER_ROW_VERSION,
    k,
    t: 't',
    ts: 0,
    d: DAY,
    o: ok,
    tn: 'bash',
    ...overrides,
  }
}

describe('percentileNearestRank / describeDistribution / describeToolDuration', () => {
  it('空集 null；nearest-rank 取 ceil(p/100*n) 位；尾部越界钳到最后一位', () => {
    expect(percentileNearestRank([], 50)).toBeNull()
    // 契约输入 = 升序数组（调用方自行排序，函数不排）
    expect(percentileNearestRank([1, 2, 3], 50)).toBe(2)
    expect(percentileNearestRank([1, 2, 3], 100)).toBe(3)
    expect(percentileNearestRank([1, 2], 60)).toBe(2)
  })

  it('describeDistribution：空集全 null；非空产 p50/p95/min/max/avg', () => {
    expect(describeDistribution([])).toEqual({ p50: null, p95: null, min: null, max: null, avg: null })
    const d = describeDistribution([4, 1, 2, 3])
    // describeDistribution 内部排序后取分位
    expect(d).toEqual({ p50: 2, p95: 4, min: 1, max: 4, avg: 2.5 })
  })

  it('describeToolDuration：无 min/avg 的契约形状', () => {
    expect(describeToolDuration([10, 20])).toEqual({ p50: 10, p95: 20, max: 20 })
    expect(describeToolDuration([]).p50).toBeNull()
  })

  it('toLocalDayString：sv-SE 本地日串', () => {
    expect(toLocalDayString(NOW)).toBe(DAY)
  })
})

describe('aggregateAnalysis 聚合管道', () => {
  it('归属解析 + 去重 + effectiveSource + perRun 投影', () => {
    const records: UsageLedgerRecord[] = [
      ownerRow('o1'),
      ownerRow('o2', { src: 'subagent', run: 'run-9' }),
      // 同键重复行：首写保留，不双计
      messageRow('k1:0:2', 'o1'),
      messageRow('k1:0:2', 'o1'),
      // subagent + run → workflow 来源桶
      messageRow('k1:0:3', 'o2'),
      // 工具事件：零 token 参与分组计数 + 工具细分
      toolRow('k1:0:4', 'o1', { du: 120 }),
      toolRow('k1:0:5', 'o1', { tn: 'read', err: true }),
    ]
    const r = aggregateAnalysis(records, baseFilter(), NOW)
    expect(r.totals.calls).toBe(2)
    expect(r.totals.messages).toBe(4)
    expect(r.totals.input).toBe(20)
    expect(r.perSource.main.calls).toBe(1)
    expect(r.perSource.workflow.calls).toBe(1)
    expect(r.perSource.subagent.calls).toBe(0)
    // workflow 在筛选内 → perRun 投影在场
    expect(r.perRun?.['run-9']?.calls).toBe(1)
    // 每模型维度：m 型 call 计数 + t 型工具细分（completed/errors）
    const model = r.perModel['prov-a/model-x']!
    expect(model.calls).toBe(2)
    expect(model.tools.bash).toMatchObject({ count: 1, completed: 1, errors: 0 })
    expect(model.tools.read).toMatchObject({ count: 1, errors: 1 })
    expect(model.tools.bash.dur.max).toBe(120)
    // 工具全局统计经 statsRows.tools 汇出
    const row = r.statsRows.find((s) => s.provider === 'prov-a')!
    expect(row.tools).toEqual([
      { name: 'bash', count: 1 },
      { name: 'read', count: 1 },
    ])
  })

  it('世代过滤：noteEvent 登记当代世代，旧世代行不入统计', () => {
    const records: UsageLedgerRecord[] = [
      ownerRow('o1'),
      messageRow('k1:0:2', 'o1'),
      // 同 fk 世代 1 的旧行（世代图最大 g=0）→ 不入统计
      messageRow('k1:1:2', 'o1'),
    ]
    const agg = createAnalysisAggregator(baseFilter(), NOW)
    for (const rec of records) {
      if (rec.t === 'g') agg.addOwner(rec)
      else agg.noteEvent(rec)
    }
    for (const rec of records) {
      if (rec.t !== 'g') agg.accumulate(rec)
    }
    expect(agg.finish().totals.messages).toBe(1)
  })

  it('筛选链：offProv / isolate / project / sources / withThinking / withTools / rangeDays', () => {
    const records: UsageLedgerRecord[] = [
      ownerRow('o1'),
      ownerRow('o2', { p: 'prov-b', m: 'model-y', pr: 'other', src: 'subagent', run: null }),
      messageRow('k1:0:2', 'o1'),
      messageRow('k1:0:3', 'o2'),
      messageRow('k1:0:4', 'o1', { th: 5, tc: 1, tw: true }),
      messageRow('k1:0:5', 'o1', { d: '2026-01-01' }),
    ]
    expect(aggregateAnalysis(records, baseFilter({ offProv: ['prov-b'] }), NOW).totals.messages).toBe(3)
    expect(aggregateAnalysis(records, baseFilter({ isolate: 'prov-a/model-x' }), NOW).totals.messages).toBe(3)
    expect(aggregateAnalysis(records, baseFilter({ project: 'other' }), NOW).totals.messages).toBe(1)
    expect(aggregateAnalysis(records, baseFilter({ sources: ['subagent'] }), NOW).totals.messages).toBe(1)
    expect(aggregateAnalysis(records, baseFilter({ withThinking: true }), NOW).totals.messages).toBe(1)
    expect(aggregateAnalysis(records, baseFilter({ withThinking: true, withTools: true }), NOW).totals.messages).toBe(1)
    expect(aggregateAnalysis(records, baseFilter({ withTools: true }), NOW).totals.messages).toBe(1)
    expect(aggregateAnalysis(records, baseFilter({ rangeDays: 7 }), NOW).totals.messages).toBe(3)
    // workflow 不在筛选 → 无 perRun 键
    expect(aggregateAnalysis(records, baseFilter({ sources: ['main'] }), NOW).perRun).toBeUndefined()
  })

  it('statsRows 四象限 / 思考量 / tx 观测子集 / 工具错误计数', () => {
    const records: UsageLedgerRecord[] = [
      ownerRow('o1'),
      // th>0 + tw → replyThinkTool
      messageRow('k1:0:2', 'o1', { th: 4, tc: 1, tw: true, tx: 10, du: 100, u: { i: 1, o: 7, cr: 0, cw: 0, r: 2, c: 0 } }),
      // th>0 无 tw → replyThinkOnly
      messageRow('k1:0:3', 'o1', { th: 6, tc: 1, tx: 20, u: { i: 1, o: 3, cr: 0, cw: 0, r: 1, c: 0 } }),
      // th=0 + tw → replyToolOnly
      messageRow('k1:0:4', 'o1', { th: 0, tc: 0, tw: true }),
      // th=0 无 tw → replyTextOnly
      messageRow('k1:0:5', 'o1'),
      // tx 缺省 = 未观测行，不进 text* 子集
      toolRow('k1:0:6', 'o1', { err: true }),
    ]
    const r = aggregateAnalysis(records, baseFilter(), NOW)
    const row = r.statsRows[0]!
    expect(row.replyThinkTool).toBe(1)
    expect(row.replyThinkOnly).toBe(1)
    expect(row.replyToolOnly).toBe(1)
    expect(row.replyTextOnly).toBe(1)
    expect(row.calls).toBe(4)
    expect(row.thinkTurns).toBe(2)
    expect(row.thinkingChars).toBe(10)
    expect(row.thinkingCharsSq).toBe(4 * 4 + 6 * 6)
    expect(row.toolCallTurns).toBe(2)
    expect(row.toolCalls).toBe(1)
    expect(row.toolErrors).toBe(1)
    expect(row.textCalls).toBe(2)
    expect(row.textChars).toBe(30)
    expect(row.textThinkChars).toBe(10)
    expect(row.textTokens).toBe(10)
    expect(row.durationMs).toBe(100)
  })

  it('饱和加法：非有限值钳到 MAX_SAFE_INTEGER（不产 Infinity 进 RPC）', () => {
    const records: UsageLedgerRecord[] = [
      ownerRow('o1'),
      messageRow('k1:0:2', 'o1', { u: { i: 1e308, o: 0, cr: 0, cw: 0, r: 0, c: 1e308 } }),
      messageRow('k1:0:3', 'o1', { u: { i: 1e308, o: 0, cr: 0, cw: 0, r: 0, c: 1e308 } }),
    ]
    const r = aggregateAnalysis(records, baseFilter(), NOW)
    expect(r.totals.input).toBe(Number.MAX_SAFE_INTEGER)
    expect(r.totals.costUSD).toBe(Number.MAX_SAFE_INTEGER)
  })
})
