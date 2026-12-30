/**
 * 用量分析聚合数学（纯函数，无 IO）
 *
 * 输入 = 账本记录集合（事件级）+ 筛选条件，输出 = `UsageAnalysisResult` 聚合视图。
 * 放 core 的理由：runtime 与渲染层需要同一套聚合口径；core 只做纯计算，不持有账本
 * 状态，可独立单测（给定一组记录与筛选，输出是确定的）。
 *
 * 分位数口径 = nearest-rank（`rank = ceil(p/100 * n)`，1-based，不插值）。
 * 为什么必须精确：用户要「中位数/最大最小值」这类可核对的数字；近似结构（t-digest
 * 等）的误差无法声明，等于给出一个无法验证的答案。
 */

import type {
  UsageAnalysisFilter,
  UsageAnalysisGroupRow,
  UsageAnalysisResult,
  UsageAnalysisScalars,
  UsageAnalysisSourceTotals,
  UsageAnalysisDayRow,
  UsageDistribution,
  UsageLedgerMessageRow,
  UsageLedgerOwnerRow,
  UsageLedgerRecord,
  UsageLedgerToolRow,
  UsageModelAnalysis,
  UsageModelToolEntry,
  UsageSource,
  UsageStatsRow,
  UsageLedgerTokens,
  UsageTokenBreakdown,
} from '@taiji/shared'
import { USAGE_SOURCES } from '@taiji/shared'

/**
 * 内部累加器形状：契约的 UsageAnalysisScalars + reasoning（perSource 的 token 五维含 r，
 * 但标量视图没有该字段——累加期先带上，出视图时丢弃）。
 */
type MetricsLike = UsageAnalysisScalars & { reasoning: number }

/** 百分位标尺（p 的取值域 0–100）与 1-based 秩偏移。 */
const PERCENTILE_SCALE = 100
const RANK_TO_INDEX_OFFSET = 1
/** 产品口径的两个固定分位点（中位数 + 尾部分位）。 */
const PERCENT_MEDIAN = 50
const PERCENT_TAIL = 95

/** nearest-rank 分位：升序数组第 `ceil(p/100 * n)` 个值（1-based，不插值）。 */
export function percentileNearestRank(sortedAsc: readonly number[], p: number): number | null {
  if (sortedAsc.length === 0) return null
  const rank = Math.ceil((p / PERCENTILE_SCALE) * sortedAsc.length)
  const index = Math.max(0, Math.min(sortedAsc.length - RANK_TO_INDEX_OFFSET, rank - RANK_TO_INDEX_OFFSET))
  return sortedAsc[index] ?? null
}

/** 分布视图（空集全 null——不可知，不产假 0）。 */
export function describeDistribution(values: readonly number[]): UsageDistribution {
  if (values.length === 0) return { p50: null, p95: null, min: null, max: null, avg: null }
  const sorted = [...values].sort((a, b) => a - b)
  const sum = sorted.reduce((acc, v) => acc + v, 0)
  return {
    // 50/95 是产品口径的两个固定分位点（中位数 + 尾部），不是可调参数
    p50: percentileNearestRank(sorted, PERCENT_MEDIAN),
    p95: percentileNearestRank(sorted, PERCENT_TAIL),
    min: sorted[0] ?? null,
    max: sorted[sorted.length - 1] ?? null,
    avg: sum / sorted.length,
  }
}

/** 工具时长分布（契约形状：无 min/avg）。 */
export function describeToolDuration(values: readonly number[]): { p50: number | null; p95: number | null; max: number | null } {
  const d = describeDistribution(values)
  return { p50: d.p50, p95: d.p95, max: d.max }
}

/**
 * 记录键解析（`${fk}:${g}:${lineNo}`，归属记录的键为 `${fk}:g:${index}` 不参与本解析）。
 *
 * 解析失败返回 null（未知形态的记录不参与世代判定，也不因此被判非法——它们仍可入账，
 * 只是不具备世代语义）。
 */
function parseLedgerRecordKey(key: string): { fk: string; g: number } | null {
  const m = /^([^:]+):(\d+):(\d+)$/.exec(key)
  if (!m) return null
  const g = Number(m[2])
  return Number.isInteger(g) ? { fk: m[1] ?? '', g } : null
}

const DAY_FORMATTER = new Intl.DateTimeFormat('sv-SE')

/** 本地日串（与入账时冻结的口径一致；禁止 UTC 切日）。 */
export function toLocalDayString(date: Date): string {
  return DAY_FORMATTER.format(date)
}

/** 时间窗判定（rangeDays=0 = 全部）。 */
function isWithinRange(day: string, rangeDays: number, now: Date): boolean {
  if (rangeDays === 0) return true
  const cutoff = new Date(now)
  cutoff.setDate(cutoff.getDate() - (rangeDays - 1))
  return day >= toLocalDayString(cutoff)
}

/**
 * 来源归类：subagent 源里 `run` 非空的记录属于 workflow 派发的消耗。
 *
 * 为什么单独成类：用户可见筛选语义是「workflow 派发的消耗」，而 workflow 自身不产生
 * 独立计量（run 记录只有 durationMs 无 token），它的消耗全在派出的 agent 会话里。
 */
function effectiveSource(owner: UsageLedgerOwnerRow): UsageSource {
  return owner.src === 'subagent' && owner.run !== null ? 'workflow' : owner.src
}

function zeroMetrics(): MetricsLike {
  return { calls: 0, messages: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUSD: 0, reasoning: 0 }
}

/**
 * 饱和加法：结果一旦溢出非有限值即钳到上限。
 *
 * 为什么必须做：单条 1e308 是合法有限数（入账侧放行），两条相加即 Infinity；
 * Infinity 经 JSON 序列化变 null → 前端 `fmtCost(null)` 抛错 → 整个区块渲染为空
 * （G2-F03 实测）。聚合是最后一道防线，不能让非有限值进入 RPC 响应。
 */
function saturatingAdd(current: number, delta: number): number {
  const sum = current + delta
  if (!Number.isFinite(sum) || sum > Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER
  return sum
}

/** 对比统计行累加态（key = d\0provider\0model\0src；工具名用 Map 防 __proto__ 污染）。 */
interface StatsBucket {
  date: string
  provider: string
  model: string
  src: UsageSource
  calls: number
  durationMs: number
  thinkingChars: number
  thinkingCount: number
  thinkTurns: number
  thinkingCharsSq: number
  toolCallTurns: number
  toolCalls: number
  toolErrors: number
  tools: Map<string, number>
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  costUSD: number
  textCalls: number
  textChars: number
  textThinkChars: number
  textTokens: number
  replyTextOnly: number
  replyThinkOnly: number
  replyToolOnly: number
  replyThinkTool: number
}

/** 对比统计行投影：桶 → 契约行（date/provider/model/src 升序；工具计数 count desc/name asc）。 */
function projectStatsRows(buckets: Map<string, StatsBucket>): UsageStatsRow[] {
  return [...buckets.values()]
    .sort(
      (a, b) =>
        compareStr(a.date, b.date) ||
        compareStr(a.provider, b.provider) ||
        compareStr(a.model, b.model) ||
        compareStr(a.src, b.src)
    )
    .map((bucket) => ({
      date: bucket.date,
      provider: bucket.provider,
      model: bucket.model,
      src: bucket.src,
      calls: bucket.calls,
      durationMs: bucket.durationMs,
      thinkingChars: bucket.thinkingChars,
      thinkingCount: bucket.thinkingCount,
      toolCalls: bucket.toolCalls,
      tools: [...bucket.tools.entries()]
        .map(([name, count]) => ({ name, count }))
        .sort((a, b) => b.count - a.count || compareStr(a.name, b.name)),
      input: bucket.input,
      output: bucket.output,
      cacheRead: bucket.cacheRead,
      cacheWrite: bucket.cacheWrite,
      costUSD: bucket.costUSD,
      thinkTurns: bucket.thinkTurns,
      thinkingCharsSq: bucket.thinkingCharsSq,
      toolCallTurns: bucket.toolCallTurns,
      toolErrors: bucket.toolErrors,
      textCalls: bucket.textCalls,
      textChars: bucket.textChars,
      textThinkChars: bucket.textThinkChars,
      textTokens: bucket.textTokens,
      replyTextOnly: bucket.replyTextOnly,
      replyThinkOnly: bucket.replyThinkOnly,
      replyToolOnly: bucket.replyToolOnly,
      replyThinkTool: bucket.replyThinkTool,
    }))
}

/**
 * 累加一条事件的标量。
 *
 * `calls` 只对 assistant 事件（m 型）加 1：契约里 calls = 模型调用次数，与 messages
 * （计入事件条数，含工具事件）不是同一维度（G3-05 实测用户看到 3 次调用而实际 1 次）。
 */
function addMetrics(target: MetricsLike, token: UsageTokenBreakdown, costUSD: number, isAssistantCall: boolean): void {
  if (isAssistantCall) target.calls += 1
  target.messages += 1
  target.input = saturatingAdd(target.input, token.i)
  target.output = saturatingAdd(target.output, token.o)
  target.cacheRead = saturatingAdd(target.cacheRead, token.cr)
  target.cacheWrite = saturatingAdd(target.cacheWrite, token.cw)
  target.costUSD = saturatingAdd(target.costUSD, costUSD)
  target.reasoning = saturatingAdd(target.reasoning, token.r)
}

function toSourceTotals(metrics: MetricsLike): UsageAnalysisSourceTotals {
  return {
    calls: metrics.calls,
    tokens: { i: metrics.input, o: metrics.output, cr: metrics.cacheRead, cw: metrics.cacheWrite, r: metrics.reasoning },
    costUSD: metrics.costUSD,
  }
}

/**
 * 聚合入口。
 *
 * @param 子代理账本全部记录（含归属元数据 g 型）
 * @param filter 筛选条件
 * @param now 参照「今天」（注入便于测试）
 */
/**
 * 回复形态四象限计数（互斥且穷尽：`th > 0` × `tw === true`，Σ = 该桶 `calls`）。
 * 抽成独立纯函数（无闭包引用）：四分支是完整判定树，内联进累加链会把聚合器主函数的
 * 行数与圈复杂度都顶过限。
 */
function accumulateReplyQuadrant(bucket: StatsBucket, event: UsageLedgerMessageRow): void {
  if (event.th > 0) {
    if (event.tw === true) bucket.replyThinkTool += 1
    else bucket.replyThinkOnly += 1
  } else if (event.tw === true) {
    bucket.replyToolOnly += 1
  } else {
    bucket.replyTextOnly += 1
  }
}

/**
 * 聚合器（增量喂数形态）：runtime 侧经 streamLedger 两遍逐行喂数，事件记录**零驻留**
 * （100× 规模 ≈ 537 万条，全量数组堆峰值超预算一个数量级——合入点审查 AB2）。
 * 第一遍 noteEvent 建归属表与当代世代图（有界态）；第二遍 accumulate 直接累积进
 * 分桶（按记录键首写去重）。世代图必须先于累积完成——旧世代行的判定依赖完整图，
 * 这是两遍语义的由来；与全量版 aggregateAnalysis 行为逐位一致。
 */
export interface AnalysisAggregator { // oe-exempt:20261202:framework:账本聚合契约（唯一声明处，非可替代实装）
  /** 归属元数据记录（g 型）入归属表。 */
  addOwner(record: UsageLedgerOwnerRow): void
  /** 第一遍：事件键登记（去重集 + 当代世代图）。 */
  noteEvent(record: Exclude<UsageLedgerRecord, UsageLedgerOwnerRow>): void
  /** 第二遍：事件入累积队列。 */
  accumulate(record: Exclude<UsageLedgerRecord, UsageLedgerOwnerRow>): void
  /** 按队序累积并投影终态（perModel/perSource/perDay/groups/...）。 */
  finish(): UsageAnalysisResult
}

export function createAnalysisAggregator(filter: UsageAnalysisFilter, now: Date = new Date()): AnalysisAggregator {
  // 1) 归属表：`o` 引用 → 归属内容（g 型不是事件，聚合前必须分离）
  const owners = new Map<string, UsageLedgerOwnerRow>()
  /**
   * 去重是可靠性根基（design「游标落后窗口由记录键兜底」）：游标丢失/损坏/崩溃窗
   * 会让同一源事件被追加两次（同键），聚合不去重就双计——实测 input 1000 → 2000。
   * 首写保留。流式形态下去重集仍常驻（Set<string> 远小于全量记录数组）。
   */
  const seenKeys = new Set<string>()
  /**
   * 世代过滤（B5）：源文件被原地重写后，旧世代记录保留在账本（供审计）但**不入统计**。
   * 判据 = 每个 fk 的当代世代（记录键出现过的最大 g，noteEvent 阶段登记）。不过滤会让
   * 重写前后的数据叠加（实测把 1000 变成 3000，用户可见数字虚高）。
   */
  const currentGeneration = new Map<string, number>()

  const totals = zeroMetrics()
  const perProvider = new Map<string, MetricsLike>()
  const perDay = new Map<string, { total: MetricsLike; providers: Record<string, MetricsLike> }>()
  const groups = new Map<string, UsageAnalysisGroupRow & { reasoning: number }>()
  const perSourceMetrics: Record<UsageSource, MetricsLike> = {
    main: zeroMetrics(),
    subagent: zeroMetrics(),
    workflow: zeroMetrics(),
    zcode: zeroMetrics(),
  }
  const perRunMetrics = new Map<string, MetricsLike>()

  /** 对比统计行累加态（键含不可信 provider/model/工具名，一律走 Map）。 */
  const statsBuckets = new Map<string, StatsBucket>()

  // 每模型维度的原始值数组（分位数必须从原始值算，不能从聚合桶推导）
  const modelDurations = new Map<string, number[]>()
  const modelThinkingChars = new Map<string, number[]>()
  const modelThinkingCount = new Map<string, number>()
  const modelCallCount = new Map<string, number>()
  const modelTokens = new Map<string, UsageTokenBreakdown>()
  const modelCost = new Map<string, number>()
  const modelTools = new Map<string, Map<string, { count: number; completed: number; errors: number; durations: number[] }>>()
  const modelDisplay = new Map<string, { provider: string; model: string }>()

  // 工具全局统计
  const toolStats = new Map<string, { calls: number; errors: number; durations: number[] }>()

  /** 筛选链：世代 / 来源 / 时间窗 / provider 黑名单 / 模型隔离 / 项目。 */
  function passesFilters(
    event: Exclude<UsageLedgerRecord, UsageLedgerOwnerRow>,
    owner: UsageLedgerOwnerRow,
    parsedKey: { fk: string; g: number } | null
  ): boolean {
    if (parsedKey && currentGeneration.get(parsedKey.fk) !== parsedKey.g) return false // 旧世代不入统计
    if (!filter.sources.includes(effectiveSource(owner))) return false
    if (!isWithinRange(event.d, filter.rangeDays, now)) return false
    if (filter.offProv.includes(owner.p)) return false
    if (filter.isolate !== null && `${owner.p}/${owner.m}` !== filter.isolate) return false
    if (filter.project !== null && owner.pr !== filter.project) return false
    return passesThinkingToolFilter(event)
  }

  /** 思考/工具维度筛选：只存在于 assistant 事件；带筛选时非 m 型不属于该视图。 */
  function passesThinkingToolFilter(event: Exclude<UsageLedgerRecord, UsageLedgerOwnerRow>): boolean {
    if (!filter.withThinking && !filter.withTools) return true
    if (event.t !== 'm') return false
    if (filter.withThinking && event.tc === 0) return false
    if (filter.withTools && event.tw !== true) return false
    return true
  }

  /** 全局桶累积：totals / perSource / perRun / perProvider / perDay / groups。 */
  function accumulateBuckets(
    event: Exclude<UsageLedgerRecord, UsageLedgerOwnerRow>,
    owner: UsageLedgerOwnerRow,
    token: UsageTokenBreakdown,
    costUSD: number,
    src: UsageSource
  ): void {
    addMetrics(totals, token, costUSD, event.t === 'm')
    addMetrics(perSourceMetrics[src], token, costUSD, event.t === 'm')
    if (owner.run !== null) {
      const runMetrics = perRunMetrics.get(owner.run) ?? zeroMetrics()
      addMetrics(runMetrics, token, costUSD, event.t === 'm')
      perRunMetrics.set(owner.run, runMetrics)
    }
    const provMetrics = perProvider.get(owner.p) ?? zeroMetrics()
    addMetrics(provMetrics, token, costUSD, event.t === 'm')
    perProvider.set(owner.p, provMetrics)

    // providers 用无原型对象：provider 名来自不可信会话文件，'__proto__' 作键会污染
    // Object.prototype（G2-F04 实测 runtime 进程全局污染）
    const dayEntry = perDay.get(event.d) ?? { total: zeroMetrics(), providers: Object.create(null) as Record<string, MetricsLike> }
    addMetrics(dayEntry.total, token, costUSD, event.t === 'm')
    const dayProv = dayEntry.providers[owner.p] ?? zeroMetrics()
    addMetrics(dayProv, token, costUSD, event.t === 'm')
    dayEntry.providers[owner.p] = dayProv
    perDay.set(event.d, dayEntry)

    const groupKey = `${event.d}\u0000${owner.p}\u0000${owner.m}\u0000${owner.pr}\u0000${src}`
    const group = groups.get(groupKey)
    if (group) {
      addMetrics(group, token, costUSD, event.t === 'm')
    } else {
      const created: UsageAnalysisGroupRow & { reasoning: number } = {
        ...zeroMetrics(),
        date: event.d,
        provider: owner.p,
        model: owner.m,
        project: owner.pr,
        src,
      }
      addMetrics(created, token, costUSD, event.t === 'm')
      groups.set(groupKey, created)
    }
  }

  /** 每模型维度（m 型）：调用数/时长样本/思考样本。 */
  function trackAssistantModelEvent(event: UsageLedgerMessageRow, modelKey: string): void {
    modelCallCount.set(modelKey, (modelCallCount.get(modelKey) ?? 0) + 1)
    // 时长缺失（旧会话/跨引擎转译）→ 该样本不参与分位数（不写 0 的理由见契约注释）
    if (event.du !== undefined) push(modelDurations, modelKey, event.du)
    if (event.tc > 0) {
      modelThinkingCount.set(modelKey, (modelThinkingCount.get(modelKey) ?? 0) + 1)
      push(modelThinkingChars, modelKey, event.th)
    }
  }

  /** 每模型维度（t 型）：工具全局统计 + 按模型工具细分。 */
  function trackToolModelEvent(event: UsageLedgerToolRow, modelKey: string): void {
    const stat = toolStats.get(event.tn) ?? { calls: 0, errors: 0, durations: [] }
    stat.calls++
    if (event.err === true) stat.errors++
    if (event.du !== undefined) stat.durations.push(event.du)
    toolStats.set(event.tn, stat)

    const toolsForModel = modelTools.get(modelKey) ?? new Map()
    const entry = toolsForModel.get(event.tn) ?? { count: 0, completed: 0, errors: 0, durations: [] }
    entry.count++
    if (event.err === true) entry.errors++
    else entry.completed++
    if (event.du !== undefined) entry.durations.push(event.du)
    toolsForModel.set(event.tn, entry)
    modelTools.set(modelKey, toolsForModel)
  }

  /** 每模型维度累积：调用数/时长/思考/工具细分（全局+按模型）/token/成本。 */
  function accumulateModelStats(
    event: Exclude<UsageLedgerRecord, UsageLedgerOwnerRow>,
    owner: UsageLedgerOwnerRow,
    token: UsageTokenBreakdown,
    costUSD: number
  ): void {
    const modelKey = `${owner.p}/${owner.m}`
    modelDisplay.set(modelKey, { provider: owner.p, model: owner.m })
    if (event.t === 'm') {
      trackAssistantModelEvent(event, modelKey)
    } else if (event.t === 't') {
      trackToolModelEvent(event, modelKey)
    }
    const accToken = modelTokens.get(modelKey) ?? { i: 0, o: 0, cr: 0, cw: 0, r: 0 }
    accToken.i += token.i
    accToken.o += token.o
    accToken.cr += token.cr
    accToken.cw += token.cw
    accToken.r += token.r
    modelTokens.set(modelKey, accToken)
    modelCost.set(modelKey, (modelCost.get(modelKey) ?? 0) + costUSD)
  }

  /** m 行行为特征累加（观测子集四量仅收 `tx !== undefined` 行，与思考/总调用分开）。 */
  function accumulateAssistantStatsRow(bucket: StatsBucket, event: UsageLedgerMessageRow, outputTokens: number): void {
    bucket.calls += 1
    bucket.durationMs = saturatingAdd(bucket.durationMs, event.du ?? 0)
    bucket.thinkingChars = saturatingAdd(bucket.thinkingChars, event.th)
    if (event.tc > 0) bucket.thinkingCount += 1
    // 真思考口径 = th > 0（过滤端点吐出的空 thinking 块 tc>0 但 th=0）
    if (event.th > 0) {
      bucket.thinkTurns += 1
      bucket.thinkingCharsSq = saturatingAdd(bucket.thinkingCharsSq, event.th * event.th)
    }
    if (event.tw === true) bucket.toolCallTurns += 1
    accumulateReplyQuadrant(bucket, event)
    if (event.tx !== undefined) {
      bucket.textCalls += 1
      bucket.textChars = saturatingAdd(bucket.textChars, event.tx)
      bucket.textThinkChars = saturatingAdd(bucket.textThinkChars, event.th)
      bucket.textTokens = saturatingAdd(bucket.textTokens, outputTokens)
    }
  }

  /** 对比统计行累积：与全局桶同一批事件（筛选/去重/世代已在上游裁决）。 */
  function accumulateStatsRow(
    event: Exclude<UsageLedgerRecord, UsageLedgerOwnerRow>,
    owner: UsageLedgerOwnerRow,
    token: UsageTokenBreakdown,
    costUSD: number,
    src: UsageSource
  ): void {
    const key = `${event.d}\u0000${owner.p}\u0000${owner.m}\u0000${src}`
    let bucket = statsBuckets.get(key)
    if (!bucket) {
      bucket = {
        date: event.d,
        provider: owner.p,
        model: owner.m,
        src,
        calls: 0,
        durationMs: 0,
        thinkingChars: 0,
        thinkingCount: 0,
        toolCalls: 0,
        tools: new Map<string, number>(),
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        costUSD: 0,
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
      }
      statsBuckets.set(key, bucket)
    }
    if (event.t === 'm') {
      accumulateAssistantStatsRow(bucket, event, token.o)
    } else if (event.t === 't') {
      bucket.toolCalls += 1
      bucket.tools.set(event.tn, (bucket.tools.get(event.tn) ?? 0) + 1)
      if (event.err === true) bucket.toolErrors += 1
    }
    bucket.input = saturatingAdd(bucket.input, token.i)
    bucket.output = saturatingAdd(bucket.output, token.o)
    bucket.cacheRead = saturatingAdd(bucket.cacheRead, token.cr)
    bucket.cacheWrite = saturatingAdd(bucket.cacheWrite, token.cw)
    bucket.costUSD = saturatingAdd(bucket.costUSD, costUSD)
  }

  function consumeEvent(event: Exclude<UsageLedgerRecord, UsageLedgerOwnerRow>): void {
    if (seenKeys.has(event.k)) return
    seenKeys.add(event.k)
    const owner = owners.get(event.o)
    if (!owner) return // 归属缺失：无法归入任何维度（诚实跳过，不猜）
    const parsedKey = parseLedgerRecordKey(event.k)
    if (!passesFilters(event, owner, parsedKey)) return

    // t 型（工具事件）没有用量字段（工具本身不产生 token），按零值参与分组计数
    const fullTokens: UsageLedgerTokens =
      event.t === 't' ? { i: 0, o: 0, cr: 0, cw: 0, r: 0, c: 0 } : event.u
    const token: UsageTokenBreakdown = fullTokens
    const costUSD = fullTokens.c
    const src = effectiveSource(owner)
    accumulateBuckets(event, owner, token, costUSD, src)
    accumulateModelStats(event, owner, token, costUSD)
    accumulateStatsRow(event, owner, token, costUSD, src)
  }

  // ---- 投影（分桶 → 终态形状）----

  function project(): UsageAnalysisResult {
    const statsRows = projectStatsRows(statsBuckets)

    const perModel: Record<string, UsageModelAnalysis> = {}
    for (const key of modelDisplay.keys()) {
      const tools: Record<string, UsageModelToolEntry> = {}
      for (const [name, entry] of modelTools.get(key) ?? new Map()) {
      // 工具名同样来自不可信输入（__proto__ 会让该工具从细分里消失，G2-F04）
        Object.defineProperty(tools, name, { value: {
          count: entry.count,
          completed: entry.completed,
          errors: entry.errors,
          dur: describeToolDuration(entry.durations),
        }, enumerable: true, configurable: true, writable: true })
      }
      Object.defineProperty(perModel, key, { value: {
        calls: modelCallCount.get(key) ?? 0,
        tokens: modelTokens.get(key) ?? { i: 0, o: 0, cr: 0, cw: 0, r: 0 },
        costUSD: modelCost.get(key) ?? 0,
        thinking: {
          count: modelThinkingCount.get(key) ?? 0,
          chars: describeDistribution(modelThinkingChars.get(key) ?? []),
        },
        duration: describeDistribution(modelDurations.get(key) ?? []),
        tools,
      }, enumerable: true, configurable: true, writable: true })
    }

    // 3) 来源汇总：键集穷举（未选中来源给零值而非缺键，前端不必判 undefined）
    const perSource = {} as Record<UsageSource, UsageAnalysisSourceTotals>
    for (const src of USAGE_SOURCES) perSource[src] = toSourceTotals(perSourceMetrics[src])

    // 4) 按日序列（按日期升序）
    const dayRows: UsageAnalysisDayRow[] = [...perDay.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([date, entry]) => {
        const { reasoning: _r, ...total } = entry.total
        return { date, total, providers: entry.providers as Record<string, UsageAnalysisScalars> }
      })

    const result: UsageAnalysisResult = {
      generatedAt: now.getTime(),
      ingestedAt: now.getTime(),
      ingest: { files: 0, failedFiles: 0, skippedLines: 0, errors: 0 },
      groups: [...groups.values()].map((g) => {
        const { reasoning: _r, ...row } = g
        return row
      }),
      perSource,
      perModel,
      totals,
      // 标量视图不含 reasoning（契约 UsageAnalysisScalars 无该字段；token 五维见 perSource）
      perProvider: Object.fromEntries(
        [...perProvider.entries()].map(([k, v]) => {
          const { reasoning: _r, ...scalars } = v
          return [k, scalars]
        })
      ),
      perDay: dayRows,
      statsRows,
    }
    if (filter.sources.includes('workflow')) {
      result.perRun = Object.fromEntries(
        [...perRunMetrics.entries()].map(([runId, metrics]) => [runId, toSourceTotals(metrics)])
      )
    }
    return result
  }

  return {
    addOwner(record) {
      owners.set(record.ok, record)
    },
    noteEvent(record) {
      const parsed = parseLedgerRecordKey(record.k)
      if (!parsed) return
      const known = currentGeneration.get(parsed.fk)
      if (known === undefined || parsed.g > known) currentGeneration.set(parsed.fk, parsed.g)
    },
    accumulate(record) {
      return consumeEvent(record)
    },
    finish() {
      return project()
    },
  }
}

/** 全量数组形态（薄壳）：状态独立初始化后两遍喂入，行为与流式形态逐位一致。 */
export function aggregateAnalysis(
  records: readonly UsageLedgerRecord[],
  filter: UsageAnalysisFilter,
  now: Date = new Date()
): UsageAnalysisResult {
  const agg = createAnalysisAggregator(filter, now)
  // 第一遍：归属表 + 当代世代图（世代图完整是第二遍过滤正确性的前提）
  for (const record of records) {
    if (record.t === 'g') agg.addOwner(record)
    else agg.noteEvent(record)
  }
  // 第二遍：按记录键首写去重后直接累积（事件不驻留数组）
  for (const record of records) {
    if (record.t !== 'g') agg.accumulate(record)
  }
  return agg.finish()
}


function push(map: Map<string, number[]>, key: string, value: number): void {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

/** 稳定字符串比较（排序键用，避免依赖 locale）。 */
function compareStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
