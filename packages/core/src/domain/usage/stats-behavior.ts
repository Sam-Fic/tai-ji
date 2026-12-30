/**
 * 模型使用特征纯函数域（stats-behavior）——与用量规模无关的行为画像指标。
 *
 * 输入 = 账本聚合的 `UsageStatsRow[]` + 区间与模型筛选，输出 = 每模型一行的特征画像。
 * 零 IO、零 Vue 依赖、确定性；纯标量桶合并（思考方差用二阶矩合并、字符/Token 比用
 * 配对观测子集合计），不需要原始事件数组。
 *
 * 口径单源（字段即约束）：
 * - 思考率 = `thinkTurns / observedCalls`（`th > 0` 的非空思考回复占比，而非空 thinking 块数 `thinkingCount`）；
 * - 思考均长/标准差：样本 = `th > 0` 的思考回复，标准差 = 总体标准差 `sqrt(max(0, E[x²]-E[x]²))`；
 * - 工具使用率 = `toolCallTurns / observedCalls`（含工具调用的回复占比）；Text 率 = 纯文本回复占比
 *   （无工具调用回复占比 = `1 - 工具使用率`），两者互补相加为 100%；
 * - 思考/工具/Text 三个比率的分母 `observedCalls` 排除 zcode 行（zcode 不记思考文本且历史行缺 `tw`，
 *   混入会产假 0 或虚高 Text 率）；纯 zcode 模型分母为 0 时给 null 显示 `—`；
 * - 回复形态四象限（replyQuadrants）：每条非 zcode 回复按「`th > 0` × `tw === true`」落入
 *   纯文本/仅思考/仅工具/思考+工具 四类之一，占比分母与 `observedCalls` 一致，四者和为 1；
 * - 工具功能族（toolFamilies）：非 zcode 行的工具调用按名（小写切 token）归入
 *   探查/改码/执行/联网/委派/规划/其他 七族（`toolFamilyOf` 优先级裁决），
 *   share 分母 = 非 zcode 工具调用总数；读:写比与委派率同源派生；
 * - 思考变异系数 CV = `thinkStdChars / thinkAvgChars`（纯派生，无新累加量）；
 * - 输出字符/Token 比 = `(textChars + textThinkChars) / textTokens`（正文+思考字符 ÷ 输出 token，
 *   仅统计记录了 `tx` 的观测子集，反映 tokenizer 与输出语言/代码构成的综合压缩率）；
 * - 不可知一律给 `null`（无样本 / 无观测子集 / 分母为 0），不产假 0。
 */
import type { UsageStatsRow } from '@taiji/shared'
import { modelColorMap, seriesColor } from './stats-compare'

export interface BehaviorToolItem { // oe-exempt:20261230:framework:特征画像工具项契约（唯一声明处）
  name: string
  count: number
  share: number
}

/**
 * 回复形态四象限占比（0..1，四者和为 1；分母 = 非 zcode 回复数，纯 zcode / 无样本为 null
 * 见 {@link BehaviorProfile.replyQuadrants}）。
 */
export interface BehaviorQuadrants { // oe-exempt:20261230:framework:回复四象限契约（唯一声明处，跨 core/renderer 消费）
  /** 纯文本回复占比（`th <= 0` 且无工具调用） */
  textOnly: number
  /** 仅思考回复占比（`th > 0` 且无工具调用） */
  thinkOnly: number
  /** 仅工具回复占比（`th <= 0` 且带工具调用） */
  toolOnly: number
  /** 思考+工具回复占比（`th > 0` 且带工具调用） */
  thinkTool: number
}

/** 工具功能族词表（七族互斥穷尽，`toolFamilyOf` 裁决）。 */
export type ToolFamily = 'explore' | 'edit' | 'exec' | 'web' | 'delegate' | 'plan' | 'other'

/** 功能族输出顺序（`toolFamilies` 数组按此序，count>0 才输出）。 */
export const TOOL_FAMILY_ORDER: readonly ToolFamily[] = ['explore', 'edit', 'exec', 'web', 'delegate', 'plan', 'other']

/** 单功能族画像项（share 分母 = 非 zcode 工具调用总数）。 */
export interface BehaviorToolFamilyItem { // oe-exempt:20261230:framework:工具功能族项契约（唯一声明处，跨 core/renderer 消费）
  family: ToolFamily
  count: number
  share: number
}

/**
 * 工具名 → 功能族（优先级裁决：委派 > 联网 > 规划 > 执行 > 改码 > 探查 > 其他）。
 * 小写后按分隔符切 token，与词表**精确命中**（token 已是词，不再子串匹配——
 * 子串会误伤，如 'tools' 含 'ls' 会被误判成探查族）。优先级保证复合名落对族：
 * `todo_write` → plan（规划在改码前）、`web_search` → web（联网在探查前）、
 * `subagent_start` → delegate。
 */
const TOOL_FAMILY_TOKENS: readonly { family: ToolFamily; words: ReadonlySet<string> }[] = [
  { family: 'delegate', words: new Set(['subagent', 'workflow', 'task', 'delegate', 'dispatch']) },
  { family: 'web', words: new Set(['web', 'fetch', 'http', 'browser', 'browse', 'url']) },
  { family: 'plan', words: new Set(['todo', 'plan']) },
  { family: 'exec', words: new Set(['bash', 'shell', 'exec', 'command', 'run', 'terminal']) },
  { family: 'edit', words: new Set(['edit', 'write', 'patch', 'replace', 'create', 'delete', 'remove', 'apply']) },
  { family: 'explore', words: new Set(['read', 'grep', 'find', 'glob', 'ls', 'list', 'search', 'cat', 'view', 'inspect']) },
]

const TOOL_NAME_TOKEN_SPLIT = /[_\-./\s]+/

export function toolFamilyOf(name: string): ToolFamily {
  const tokens = name.toLowerCase().split(TOOL_NAME_TOKEN_SPLIT).filter((t) => t.length > 0)
  for (const { family, words } of TOOL_FAMILY_TOKENS) {
    if (tokens.some((t) => words.has(t))) return family
  }
  return 'other'
}

export interface BehaviorProfile { // oe-exempt:20261230:framework:特征画像行契约（唯一声明处，跨 core/renderer 消费）
  key: string
  provider: string
  model: string
  color: string
  calls: number
  /** 思考率（0..1，thinkTurns / observedCalls，非空思考文本口径） */
  thinkRate: number | null
  /** 思考块触发率（0..1，thinkingCount / calls，含空 thinking 块——与旧明细表展开区口径一致） */
  blockThinkRate: number | null
  /** 非空思考回复的平均思考字符数 */
  thinkAvgChars: number | null
  /** 非空思考回复的思考字符总体标准差 */
  thinkStdChars: number | null
  /** 工具使用率（含工具调用的回复占比） */
  toolTurnRate: number | null
  /** Text 率（无工具调用的回复占比，与工具使用率互补） */
  textTurnRate: number | null
  /** 输出字符/Token 比（配对观测子集） */
  charsPerToken: number | null
  /** 思考/正文字符比（配对观测子集，>1 表示思考多过正文） */
  thinkTextRatio: number | null
  /** 每次工具回复平均工具调用数（并行工具调用倾向） */
  toolsPerToolTurn: number | null
  /** 工具错误率（toolErrors / toolCalls） */
  toolErrorRate: number | null
  /** 输入侧缓存命中率（cacheRead / (input + cacheRead + cacheWrite)） */
  cacheHitRate: number | null
  /** 工具 Top1 占比（0..1，偏好集中度） */
  topToolShare: number | null
  /** Top 工具列表（最多 TOP_TOOLS_SHOWN 个，count 降序、名称升序） */
  topTools: BehaviorToolItem[]
  /** 回复形态四象限占比（非 zcode 回复，和为 1；纯 zcode / 无样本为 null） */
  replyQuadrants: BehaviorQuadrants | null
  /** 工具功能族画像（按 {@link TOOL_FAMILY_ORDER} 序，count>0 才输出；非 zcode 工具调用口径） */
  toolFamilies: BehaviorToolFamilyItem[]
  /** 读:写工具比（explore ÷ edit；无改码族或无工具为 null） */
  readWriteRatio: number | null
  /** 委派率（delegate 族 ÷ 非 zcode 工具调用总数；无工具为 null） */
  delegateRate: number | null
  /** 思考长度变异系数（thinkStdChars / thinkAvgChars，越大波动越大；不可知或均长为 0 为 null） */
  thinkCv: number | null
}

export type BehaviorSortKey =
  | 'calls'
  | 'thinkRate'
  | 'thinkAvgChars'
  | 'thinkStdChars'
  | 'toolTurnRate'
  | 'textTurnRate'
  | 'charsPerToken'
  | 'thinkTextRatio'
  | 'toolsPerToolTurn'
  | 'toolErrorRate'

export type BehaviorSortDir = 'asc' | 'desc'

export const TOP_TOOLS_SHOWN = 3
const PERCENT_SCALE = 100
const RATIO_DECIMALS = 2
/** 标准差最小样本量：单个样本无波动可言，样本数不足视为不可知（null，非 0）。 */
const MIN_SAMPLES_FOR_STD = 2

interface BehaviorAcc { // oe-exempt:20261230:framework:特征画像聚合累加器契约（唯一声明处）
  provider: string
  model: string
  calls: number
  /**
   * 行为比率分母（仅非 zcode 来源 m 行）：zcode `turn_usage` 表不记思考文本（`th` 硬编码 0），
   * 且历史已入账 zcode 行无 `tw` 标记——若混入分母会产假 0% 思考率与虚高 Text 率。
   * 因此思考率/工具使用率/Text 率/思考长度只统计非 zcode 回复（全不可观测时给 null）。
   */
  observedCalls: number
  thinkTurns: number
  thinkingCount: number
  thinkingChars: number
  thinkingCharsSq: number
  toolCallTurns: number
  toolCalls: number
  toolErrors: number
  textCalls: number
  textChars: number
  textThinkChars: number
  textTokens: number
  input: number
  cacheRead: number
  cacheWrite: number
  tools: Map<string, number>
  /** 回复形态四象限原始计数（仅非 zcode 行，与 `observedCalls` 同分母；Σ = observedCalls） */
  replyTextOnly: number
  replyThinkOnly: number
  replyToolOnly: number
  replyThinkTool: number
  /** 功能族计数（仅非 zcode 行工具调用，与四象限/比率口径一致；zcode 工具名虽可靠，但族占比的语义分母是「非 zcode 回复的工具调用」） */
  familyCounts: Map<ToolFamily, number>
}

function createAcc(provider: string, model: string): BehaviorAcc {
  return {
    provider,
    model,
    calls: 0,
    observedCalls: 0,
    thinkTurns: 0,
    thinkingCount: 0,
    thinkingChars: 0,
    thinkingCharsSq: 0,
    toolCallTurns: 0,
    toolCalls: 0,
    toolErrors: 0,
    textCalls: 0,
    textChars: 0,
    textThinkChars: 0,
    textTokens: 0,
    input: 0,
    cacheRead: 0,
    cacheWrite: 0,
    tools: new Map(),
    replyTextOnly: 0,
    replyThinkOnly: 0,
    replyToolOnly: 0,
    replyThinkTool: 0,
    familyCounts: new Map(),
  }
}

function accumulate(acc: BehaviorAcc, r: UsageStatsRow): void {
  acc.calls += r.calls
  if (r.src !== 'zcode') {
    acc.observedCalls += r.calls
    acc.thinkTurns += r.thinkTurns
    acc.thinkingCount += r.thinkingCount
    acc.thinkingChars += r.thinkingChars
    acc.thinkingCharsSq += r.thinkingCharsSq
    acc.toolCallTurns += r.toolCallTurns
    acc.replyTextOnly += r.replyTextOnly
    acc.replyThinkOnly += r.replyThinkOnly
    acc.replyToolOnly += r.replyToolOnly
    acc.replyThinkTool += r.replyThinkTool
  }
  acc.toolCalls += r.toolCalls
  acc.toolErrors += r.toolErrors
  acc.textCalls += r.textCalls
  acc.textChars += r.textChars
  acc.textThinkChars += r.textThinkChars
  acc.textTokens += r.textTokens
  acc.input += r.input
  acc.cacheRead += r.cacheRead
  acc.cacheWrite += r.cacheWrite
  for (const t of r.tools) {
    acc.tools.set(t.name, (acc.tools.get(t.name) ?? 0) + t.count)
    if (r.src === 'zcode') continue
    const family = toolFamilyOf(t.name)
    acc.familyCounts.set(family, (acc.familyCounts.get(family) ?? 0) + t.count)
  }
}

function ratioOrNull(num: number, den: number): number | null {
  return den > 0 ? num / den : null
}

/** 由二阶矩算总体标准差（浮点误差致负值时钳 0；样本 < 2 视为不可知）。 */
export function stdFromMoments(sumSq: number, mean: number, n: number): number | null {
  if (n < MIN_SAMPLES_FOR_STD) return null
  const variance = sumSq / n - mean * mean
  return Math.sqrt(Math.max(0, variance))
}

function projectProfile(key: string, acc: BehaviorAcc, color: string): BehaviorProfile {
  const thinkAvg = ratioOrNull(acc.thinkingChars, acc.thinkTurns)
  const totalTools = [...acc.tools.values()].reduce((s, c) => s + c, 0)
  const sortedTools = [...acc.tools.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, TOP_TOOLS_SHOWN)
    .map(([name, count]) => ({ name, count, share: totalTools > 0 ? count / totalTools : 0 }))
  const thinkRate = ratioOrNull(acc.thinkTurns, acc.observedCalls)
  const toolTurnRate = ratioOrNull(acc.toolCallTurns, acc.observedCalls)
  const quadrantTotal = acc.replyTextOnly + acc.replyThinkOnly + acc.replyToolOnly + acc.replyThinkTool
  const familyTotal = [...acc.familyCounts.values()].reduce((s, c) => s + c, 0)
  const familyCount = (family: ToolFamily): number => acc.familyCounts.get(family) ?? 0
  const thinkStd = thinkAvg !== null ? stdFromMoments(acc.thinkingCharsSq, thinkAvg, acc.thinkTurns) : null
  return {
    key,
    provider: acc.provider,
    model: acc.model,
    color,
    calls: acc.calls,
    thinkRate,
    blockThinkRate: ratioOrNull(acc.thinkingCount, acc.observedCalls),
    thinkAvgChars: thinkAvg,
    thinkStdChars: thinkStd,
    toolTurnRate,
    textTurnRate: toolTurnRate !== null ? Math.max(0, 1 - toolTurnRate) : null,
    charsPerToken: acc.textCalls > 0 ? ratioOrNull(acc.textChars + acc.textThinkChars, acc.textTokens) : null,
    thinkTextRatio: acc.textCalls > 0 ? ratioOrNull(acc.textThinkChars, acc.textChars) : null,
    toolsPerToolTurn: acc.observedCalls > 0 ? ratioOrNull(acc.toolCalls, acc.toolCallTurns) : null,
    toolErrorRate: ratioOrNull(acc.toolErrors, acc.toolCalls),
    cacheHitRate: ratioOrNull(acc.cacheRead, acc.input + acc.cacheRead + acc.cacheWrite),
    topToolShare: sortedTools.length > 0 ? (sortedTools[0]?.share ?? 0) : null,
    topTools: sortedTools,
    replyQuadrants:
      acc.observedCalls === 0 || quadrantTotal === 0
        ? null
        : {
          textOnly: acc.replyTextOnly / quadrantTotal,
          thinkOnly: acc.replyThinkOnly / quadrantTotal,
          toolOnly: acc.replyToolOnly / quadrantTotal,
          thinkTool: acc.replyThinkTool / quadrantTotal,
        },
    toolFamilies: TOOL_FAMILY_ORDER.map((family) => ({ family, count: familyCount(family), share: familyCount(family) / familyTotal })).filter((f) => f.count > 0),
    readWriteRatio: familyTotal > 0 ? ratioOrNull(familyCount('explore'), familyCount('edit')) : null,
    delegateRate: ratioOrNull(familyCount('delegate'), familyTotal),
    thinkCv: thinkStd !== null && thinkAvg !== null && thinkAvg > 0 ? thinkStd / thinkAvg : null,
  }
}

function metricOf(p: BehaviorProfile, key: BehaviorSortKey): number | null {
  switch (key) {
    case 'calls': return p.calls
    case 'thinkRate': return p.thinkRate
    case 'thinkAvgChars': return p.thinkAvgChars
    case 'thinkStdChars': return p.thinkStdChars
    case 'toolTurnRate': return p.toolTurnRate
    case 'textTurnRate': return p.textTurnRate
    case 'charsPerToken': return p.charsPerToken
    case 'thinkTextRatio': return p.thinkTextRatio
    case 'toolsPerToolTurn': return p.toolsPerToolTurn
    case 'toolErrorRate': return p.toolErrorRate
  }
}

/** 排序：null（不可知）恒排末尾（不随升降序翻转到第一），并列按 key 升序稳定。 */
export function sortBehaviorProfiles(profiles: readonly BehaviorProfile[], sortKey: BehaviorSortKey, sortDir: BehaviorSortDir): BehaviorProfile[] {
  const sign = sortDir === 'desc' ? -1 : 1
  return [...profiles].sort((a, b) => {
    const va = metricOf(a, sortKey)
    const vb = metricOf(b, sortKey)
    if (va === null && vb === null) return a.key < b.key ? -1 : a.key > b.key ? 1 : 0
    if (va === null) return 1
    if (vb === null) return -1
    return (va - vb) * sign || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  })
}

/**
 * 构建区间内特征画像列表。
 * 颜色经 `modelColorMap(rows)` 绑定模型键（全量目录序，与对比图/图例/明细表同色，筛选与排序不变色）。
 * 只收区间内 `calls > 0` 的模型。
 */
export function buildBehaviorProfiles(
  rows: readonly UsageStatsRow[],
  range: { start: string; end: string },
  selectedModels?: ReadonlySet<string>,
  sortKey: BehaviorSortKey = 'calls',
  sortDir: BehaviorSortDir = 'desc'
): BehaviorProfile[] {
  const colors = modelColorMap(rows)
  const accs = new Map<string, BehaviorAcc>()
  for (const r of rows) {
    if (r.date < range.start || r.date > range.end) continue
    const key = `${r.provider}/${r.model}`
    if (selectedModels && !selectedModels.has(key)) continue
    const acc = accs.get(key) ?? createAcc(r.provider, r.model)
    accumulate(acc, r)
    accs.set(key, acc)
  }
  const activeKeys = [...accs.entries()].filter(([, acc]) => acc.calls > 0).map(([key]) => key)
  const profiles = activeKeys.map((key) => projectProfile(key, accs.get(key)!, colors.get(key) ?? seriesColor(0)))
  return sortBehaviorProfiles(profiles, sortKey, sortDir)
}

export function fmtBehaviorPct(v: number | null, decimals = 0): string {
  return v === null ? '—' : `${(v * PERCENT_SCALE).toFixed(decimals)}%`
}

export function fmtBehaviorRatio(v: number | null): string {
  return v === null ? '—' : v.toFixed(RATIO_DECIMALS)
}
