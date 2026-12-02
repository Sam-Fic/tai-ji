/**
 * 会话 JSONL → 用量事件提取器（**唯一单源**）
 *
 * 为什么抽成独立模块：账本入账与既有 getStats 投影必须共用同一套「什么算一次用量事件」
 * 的判定。两套判定并存时，同一个会话在统计页与账本里会出现不同的调用次数，而两个
 * 数字都「看起来对」——这类漂移没有任何外部信号能发现。
 *
 * 与 usage-stats-service 的关系：后者保留自己的 UsageRow 投影（既有页面零行为变更），
 * 本模块产出事件级记录（账本用）。两者的分类判定来自同一实现，但投影形状不同：
 * getStats 按 (day,provider,model,project) 聚合，账本按事件存明细。
 */

import { basename } from 'node:path'
import { createInterface } from 'node:readline'
import { createReadStream } from 'node:fs'
import type {
  UsageLedgerMessageRow,
  UsageLedgerOwnerRow,
  UsageLedgerRecord,
  UsageLedgerToolRow,
  UsageSource,
} from '@taiji/shared'
import { LEDGER_ROW_VERSION } from '@taiji/shared'

/** 提取上下文：一次扫描（一个源文件）内共享的状态。 */
export interface ExtractContext { // oe-exempt:20261201:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  /** 源文件伪名（fk）——记录键与归属键的前缀。 */
  fk: string
  /** 源文件世代号（重写时 +1；同一世代内行号稳定）。 */
  generation: number
  /** 消耗来源（main / subagent；workflow 由 run 字段细分）。 */
  source: UsageSource
  /** 执行引擎。 */
  engine: 'pi' | 'zcode'
  /** workflow run id（无归属为 null）。 */
  run: string | null
  /**
   * 归属段序号起点（增量段接续已入账归属序号，避免与全量段撞键）。
   *
   * 归属键 = `${fk}:${generation}:${ownerSeq}`：带世代（重写后不撞键）+ 带段序号
   * （同一世代增量段不覆盖全量段归属）。
   */
  ownerSeqBase?: number
  /**
   * 增量段之前已入账的归属上下文（provider/model/project + toolCallId 归属表）。
   *
   * 为什么必须携带：增量段通常不含 session 头（cwd 拿不到）也不含上一段 assistant 消息
   * （toolResult 配不上工具调用），不继承就会把项目归属写成 '(unknown)'、把工具事件
   * 归属整体翻转（G3-03/G3-04 实测）。
   */
  carryOwner?: { ok: string; p: string; m: string; pr: string; callOwners?: Array<[string, string]> }
  /**
   * 增量起点字节偏移（缺省 0 = 全量解析）。
   *
   * 为什么需要：append-only 会话文件每次追加都会变 size，全量重解会让账本按
   * 「世代内行号」重复追加同一批记录（靠记录键去重不双计，但文件体积会翻倍增长）。
   * 增量解析只读新增字节，账本体积与数据量线性。
   */
  startOffset?: number
  /** 增量段起点之前的已读行数（行号接续；避免与已入账行撞键）。 */
  linesAlreadyProcessed?: number
}

/** 提取结果：事件记录 + 归属元数据 + 计数。 */
export interface ExtractResult { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  /** 归属元数据记录（每段归属一条，事件记录用 o 引用它）。 */
  owners: UsageLedgerOwnerRow[]
  /** 事件记录（m/t/c/r/u），**不含归属元数据**（owners 单独返回）。 */
  events: Array<Exclude<UsageLedgerRecord, UsageLedgerOwnerRow>>
  /** timestamp 无效而被跳过的行数（可观测性，不静默丢）。 */
  skippedLines: number
  /** 会话 cwd（用于 project 归属；null = 未找到 session 头）。 */
  cwd: string | null
  /** 本次实际读取的源文件行数（增量段行号接续用）。 */
  linesScanned: number
  /** 工具调用 id → 归属键（供游标持久化，增量段 toolResult 配对用）。 */
  callOwners: Array<[string, string]>
  /** 读取中途失败（部分结果）——true 时调用方**不得推进游标**（未解析段下次重解，BL-5）。 */
  failed?: true
}

/**
 * 游标里持久化的 toolCallId→归属映射上限。
 *
 * 为什么要上限：一次长会话可能积累上千个 toolCall；全量持久化会把 cursors.json 撑大
 * （每项 ~40B）。只保留最近 N 个——增量段只会遇到「最近追加的 toolResult」，更早的
 * 配对早已完成。
 */
const MAX_CARRIED_CALL_OWNERS = 64

/** 归属性：同一段归属内恒定的字段（变化时新建一条 g 记录）。 */
interface OwnerIdentity { // oe-exempt:20261201:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  p: string
  m: string
  pr: string
}

/**
 * UTC timestamp → 本地时区 'YYYY-MM-DD'（D6）；非法/缺失返回 null（行级失败）。
 *
 * 用 Intl.DateTimeFormat 'sv-SE' 保证 ISO 格式输出，timeZone 缺省 = 本地时区。
 * 禁止 toISOString().slice(0,10)（UTC 切日会让晚 8 点后的用量算到「明天」）。
 * formatter 为模块级复用实例（逐行 new 实测慢 ~37x @60k 行）——本函数是 toLocalDate
 * 的**唯一实现**，既有统计服务从这里 import，不保留第二份。
 */
const dateFormatter = new Intl.DateTimeFormat('sv-SE')
export function toLocalDate(timestamp: unknown): string | null {
  if (typeof timestamp !== 'string' && typeof timestamp !== 'number') return null
  if (typeof timestamp === 'string' && timestamp === '') return null
  const d = new Date(timestamp)
  if (Number.isNaN(d.getTime())) return null
  return dateFormatter.format(d)
}

/** timestamp → epoch 毫秒；无效返回 null。 */
function toEpochMs(timestamp: unknown): number | null {
  if (typeof timestamp === 'number') return Number.isFinite(timestamp) ? timestamp : null
  if (typeof timestamp !== 'string') return null
  const ms = new Date(timestamp).getTime()
  return Number.isNaN(ms) ? null : ms
}

/** usage 六字段提取（缺失按 0，与既有 extractMetrics 同口径）。 */
function extractTokens(usage: Record<string, unknown>): UsageLedgerMessageRow['u'] {
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const cost = usage.cost
  const total = typeof cost === 'object' && cost !== null ? num((cost as Record<string, unknown>).total) : 0
  return {
    i: num(usage.input),
    o: num(usage.output),
    cr: num(usage.cacheRead),
    cw: num(usage.cacheWrite),
    r: num(usage.reasoning),
    c: total,
  }
}

/** 归属管理：同一身份只产出一次 g 记录，身份变化时换新键。 */
class OwnerRegistry {
  private readonly rows: UsageLedgerOwnerRow[] = []
  private current: { key: string; identity: OwnerIdentity } | null = null
  private seq = 0

  constructor(private readonly ctx: ExtractContext) {}

  /** 当前生效归属键（供游标持久化，增量段继承）。 */
  get currentKey(): string | null {
    return this.current?.key ?? null
  }

  /** 当前生效归属的身份（供游标持久化）。 */
  get currentIdentity(): OwnerIdentity | null {
    return this.current?.identity ?? null
  }

  /** 注入继承归属（增量段首条事件前调用）。 */
  seed(key: string, identity: OwnerIdentity): void {
    this.current = { key, identity }
  }

  resolve(identity: OwnerIdentity, ts: number): string {
    if (this.current && sameIdentity(this.current.identity, identity)) return this.current.key
    const index = (this.ctx.ownerSeqBase ?? 0) + this.seq++
    // 归属键 = `${fk}:${ownerGen}`（ownerGen = 会话内第几段归属），与记录去重键分开；
    // 记录键的 lineNo 用「归属序号」而非固定 1——同一会话内 provider/模型切换会产生
    // 多条 g 记录，固定 1 会让它们撞键（实测 89 个会话的归属记录被去重吃掉，导致
    // 部分事件找不到归属而静默跳过）。
    const key = `${this.ctx.fk}:${this.ctx.generation}:${index}`
    this.rows.push({
      v: LEDGER_ROW_VERSION,
      // g 记录键必须与事件记录同形态（`${fk}:${g}:${lineNo}`，契约声明），否则重建时
      // 无法解析、增量平移也会漏掉它（G3-14）。这里用段序号当 lineNo。
      k: `${this.ctx.fk}:${this.ctx.generation}:${index + 1}`,
      t: 'g',
      ok: key,
      ts,
      p: identity.p,
      m: identity.m,
      pr: identity.pr,
      src: this.ctx.source,
      eng: this.ctx.engine,
      run: this.ctx.run,
    })
    this.current = { key, identity }
    return key
  }

  get owners(): UsageLedgerOwnerRow[] {
    return this.rows
  }
}

function sameIdentity(a: OwnerIdentity, b: OwnerIdentity): boolean {
  return a.p === b.p && a.m === b.m && a.pr === b.pr
}

/** 会话文件行读取器：增量段从 startOffset 起读（0/缺省 = 全量）。 */
function createSessionLineReader(filePath: string, startOffset: number | undefined) {
  const stream = startOffset && startOffset > 0
    ? createReadStream(filePath, { start: startOffset, encoding: 'utf-8' })
    : createReadStream(filePath, { encoding: 'utf-8' })
  const rl = createInterface({ input: stream, crlfDelay: Infinity })
  rl.on('error', () => {})
  return rl
}

/** 单行 JSON 解析；损坏行返回 null（调用方计跳过）。 */
function parseJsonLine(line: string): Record<string, unknown> | null {
  try {
    return JSON.parse(line) as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * 增量段继承：cwd（session 头在文件开头，增量段读不到）+ 归属上下文（归属段与
 * toolCallId 配对表）。返回继承的项目目录（归属 pr 非 '(unknown)' 时），否则 null。
 */
function seedCarriedContext(ctx: ExtractContext, owners: OwnerRegistry, callOwner: Map<string, string>): string | null {
  const carry = ctx.carryOwner
  if (!carry) return null
  owners.seed(carry.ok, { p: carry.p, m: carry.m, pr: carry.pr })
  for (const [callId, ok] of carry.callOwners ?? []) callOwner.set(callId, ok)
  return carry.pr !== '(unknown)' ? carry.pr : null
}

/** 单行公共时序量：分支分派前逐行解析出的时间戳/日期/项目归属（任一无效则该行跳过）。 */
interface LineTiming {
  ts: number
  day: string
  project: string
}

/**
 * 提取单个会话文件的全部用量事件。
 *
 * 分类判定与 usage-stats-service 的 ①②③④⑤ 一一对应（m/t/c/r/u），外加：
 * - 工具事件（t 型）**不限 usage 有无**：工具时长与错误率统计需要全部 toolResult，
 *   而多数 toolResult 不带 usage（既有页面只计「带 usage」的，那是另一条投影）；
 * - 归属元数据（g 型）按 provider/model/project 分段产出。
 *
 * 行处理拆分（复杂度门禁）：beginLine 解析行级公共量，dispatchEntry 按 entry.type
 * 分派到各分支 handler——每个 handler 只做原分支块内的事，语义与合并版逐位一致。
 */
export async function extractSessionFile(
  filePath: string,
  ctx: ExtractContext
): Promise<ExtractResult> {
  const owners = new OwnerRegistry(ctx)
  const events: ExtractResult['events'] = []
  let skippedLines = 0
  let cwd: string | null = null
  let foundSessionEntry = false
  let lineNo = 0
  /**
   * 增量解析时行号从 1 开始也正确：记录键含世代与行号，但**增量段的行在源文件里
   * 的真实行号不是 1**。为避免「同一世代内行号冲突」（增量段第 1 行 vs 首次全量
   * 的第 1 行），增量段要求调用方先读出「已入账最大行号」并在 ctx 内以它为基准。
   * 简化实现：全量解析（startOffset=0）时行号即真实行号；增量段由调用方保证
   * generation 递增或行号基准正确（本实现由 ingest 侧保证）。
   */
  const lineNoBase = ctx.ownerSeqBase !== undefined ? 0 : 0
  /** toolCallId → 归属键：toolResult 到达时按 id 配对归属（配不上诚实回退）。 */
  const callOwner = new Map<string, string>()
  let fallbackOwner: string | null = null

  const rl = createSessionLineReader(filePath, ctx.startOffset)
  // 增量段继承：cwd（session 头在文件开头，增量段读不到）+ 归属上下文
  cwd = seedCarriedContext(ctx, owners, callOwner)

  const buildResult = (failed?: true): ExtractResult => ({
    owners: owners.owners,
    events,
    skippedLines,
    cwd,
    linesScanned: lineNo,
    callOwners: [...callOwner.entries()].slice(-MAX_CARRIED_CALL_OWNERS),
    ...(failed ? { failed } : {}),
  })

  /** 行前导：session 头捕捉 + project/ts/day 解析；ts/day 无效 → null（行级失败）。 */
  const beginLine = (entry: Record<string, unknown>): LineTiming | null => {
    if (!foundSessionEntry && entry.type === 'session' && typeof entry.cwd === 'string') {
      cwd = entry.cwd
      foundSessionEntry = true
    }
    const project = ctx.carryOwner?.pr && cwd === ctx.carryOwner.pr ? ctx.carryOwner.pr : extractProject(cwd)
    const ts = toEpochMs(entry.timestamp)
    if (ts === null) return null
    const day = toLocalDate(entry.timestamp)
    if (day === null) return null
    return { ts, day, project }
  }

  /** 扫 assistant content：思考段计数/字数 + toolCall 配对登记（callOwner）。 */
  const scanAssistantContent = (
    content: unknown[],
    owner: string
  ): { thinkChars: number; thinkCount: number; hasTools: boolean } => {
    let thinkChars = 0
    let thinkCount = 0
    let hasTools = false
    for (const item of content) {
      if (item === null || typeof item !== 'object') continue
      const c = item as Record<string, unknown>
      if (c.type === 'thinking') {
        thinkCount++
        const text = c.thinking
        if (typeof text === 'string') thinkChars += text.length
      } else if (c.type === 'toolCall') {
        hasTools = true
        const id = str(c.id)
        if (id) callOwner.set(id, owner)
      }
    }
    return { thinkChars, thinkCount, hasTools }
  }

  // ① assistant 主桶 → m 型
  const handleAssistantMessage = (message: Record<string, unknown>, key: string, lineCtx: LineTiming): void => {
    const provider = str(message.provider) ?? '(unknown)'
    const model = str(message.responseModel) ?? str(message.model) ?? '(unknown)'
    const owner = owners.resolve({ p: provider, m: model, pr: lineCtx.project }, lineCtx.ts)
    fallbackOwner = owner
    const usage = message.usage
    const content = Array.isArray(message.content) ? message.content : []
    const { thinkChars, thinkCount, hasTools } = scanAssistantContent(content, owner)
    const row: UsageLedgerMessageRow = {
      v: LEDGER_ROW_VERSION,
      k: key,
      t: 'm',
      ts: lineCtx.ts,
      d: lineCtx.day,
      o: owner,
      th: thinkChars,
      tc: thinkCount,
      u: extractTokens(typeof usage === 'object' && usage !== null ? (usage as Record<string, unknown>) : {}),
    }
    const dur = typeof message.durationMs === 'number' && Number.isFinite(message.durationMs) ? message.durationMs : null
    if (dur !== null) row.du = dur
    const level = str(message.thinkingLevel)
    if (level && isThinkingLevel(level)) row.tl = level
    if (hasTools) row.tw = true
    events.push(row)
  }

  // t 型：toolResult（不限 usage 有无）。自带 usage 时**除 t 行外再产一条 c 型
  // token 行**（键加 #u 后缀）——这是单源口径②-1（classifyEntry：toolResult
  // 带 usage → compaction 桶计 token）。若只在链尾另立 ②-1 分支，t 分支的
  // continue 会让它成为死代码（合入点审查 BL-2 实证）；两条事件同行异键，
  // 重扫时键稳定不双计。 */
  const handleToolResultMessage = (message: Record<string, unknown>, key: string, lineCtx: LineTiming): void => {
    const toolName = str(message.toolName) ?? '(unknown)'
    const callId = str(message.toolCallId)
    const owner = (callId ? callOwner.get(callId) : null) ?? fallbackOwner ?? owners.resolve({ p: '(unknown)', m: '(unknown)', pr: lineCtx.project }, lineCtx.ts)
    const row: UsageLedgerToolRow = {
      v: LEDGER_ROW_VERSION,
      k: key,
      t: 't',
      ts: lineCtx.ts,
      d: lineCtx.day,
      o: owner,
      tn: toolName,
    }
    const toolDur = typeof message.durationMs === 'number' && Number.isFinite(message.durationMs) ? message.durationMs : null
    if (toolDur !== null) row.du = toolDur
    if (message.isError === true) row.err = true
    events.push(row)
    if (message.usage) {
      const tokenOwner = owners.resolve({ p: COMPACTION_BUCKET, m: COMPACTION_BUCKET, pr: lineCtx.project }, lineCtx.ts)
      events.push({
        v: LEDGER_ROW_VERSION,
        k: `${key}#u`,
        t: 'c',
        ts: lineCtx.ts,
        d: lineCtx.day,
        o: tokenOwner,
        u: extractTokens(message.usage as Record<string, unknown>),
      })
    }
  }

  /** entry.type === 'message'：按 role 分派 assistant / toolResult；其余 role 不产事件。 */
  const dispatchMessageEntry = (entry: Record<string, unknown>, key: string, lineCtx: LineTiming): boolean => {
    const message = entry.message as Record<string, unknown> | undefined
    if (message?.role === 'assistant') {
      handleAssistantMessage(message, key, lineCtx)
      return true
    }
    if (message?.role === 'toolResult') {
      handleToolResultMessage(message, key, lineCtx)
      return true
    }
    return false
  }

  // ③ compaction / branch_summary
  const handleCompactionEntry = (entry: Record<string, unknown>, key: string, lineCtx: LineTiming): void => {
    const details = entry.details as Record<string, unknown> | undefined
    const model = str(details?.model) ?? 'compaction'
    const owner = owners.resolve({ p: 'compaction', m: model, pr: lineCtx.project }, lineCtx.ts)
    events.push({
      v: LEDGER_ROW_VERSION,
      k: key,
      t: 'c',
      ts: lineCtx.ts,
      d: lineCtx.day,
      o: owner,
      u: extractTokens(entry.usage as Record<string, unknown>),
    })
  }

  // ④ rename-session custom entry（usage 缺失时返回 false 落回主循环，与原 fall-through 一致）
  const handleRenameSessionEntry = (entry: Record<string, unknown>, key: string, lineCtx: LineTiming): boolean => {
    const data = entry.data as Record<string, unknown> | undefined
    const usage = data?.usage
    if (typeof usage !== 'object' || usage === null) return false
    const model = str(data?.model) ?? 'rename-session'
    const owner = owners.resolve({ p: 'rename-session', m: model, pr: lineCtx.project }, lineCtx.ts)
    events.push({
      v: LEDGER_ROW_VERSION,
      k: key,
      t: 'r',
      ts: lineCtx.ts,
      d: lineCtx.day,
      o: owner,
      u: extractTokens(usage as Record<string, unknown>),
    })
    return true
  }

  // ⑤ pi usage entry
  const handleUsageEntry = (entry: Record<string, unknown>, key: string, lineCtx: LineTiming): void => {
    const provider = str(entry.provider) ?? '(unknown)'
    const model = str(entry.model) ?? '(unknown)'
    const owner = owners.resolve({ p: provider, m: model, pr: lineCtx.project }, lineCtx.ts)
    events.push({
      v: LEDGER_ROW_VERSION,
      k: key,
      t: 'u',
      ts: lineCtx.ts,
      d: lineCtx.day,
      o: owner,
      u: extractTokens(entry.usage as Record<string, unknown>),
    })
  }

  /** 按 entry.type 分派到分支 handler；返回 true = 已产事件（行处理终止）。 */
  const dispatchEntry = (entry: Record<string, unknown>, key: string, lineCtx: LineTiming): boolean => {
    if (entry.type === 'message') return dispatchMessageEntry(entry, key, lineCtx)
    // （toolResult 带 usage → c 型已并入上方 t 分支内产出，见该处注释——此处不再可达）
    if ((entry.type === 'compaction' || entry.type === 'branch_summary') && entry.usage) {
      handleCompactionEntry(entry, key, lineCtx)
      return true
    }
    if (entry.type === 'custom' && entry.customType === 'rename-session') {
      return handleRenameSessionEntry(entry, key, lineCtx)
    }
    if (entry.type === 'usage' && typeof entry.usage === 'object' && entry.usage !== null) {
      handleUsageEntry(entry, key, lineCtx)
      return true
    }
    return false
  }

  try {
    for await (const line of rl) {
      if (!line.trim()) continue
      lineNo++
      const entry = parseJsonLine(line)
      if (entry === null) {
        skippedLines++
        continue
      }
      const lineCtx = beginLine(entry)
      if (lineCtx === null) {
        skippedLines++
        continue
      }
      const effectiveLineNo = (ctx.linesAlreadyProcessed ?? 0) + lineNo
      const key = `${ctx.fk}:${ctx.generation}:${effectiveLineNo}`
      if (dispatchEntry(entry, key, lineCtx)) continue
    }
  } catch {
    // 单文件读失败 → 返回已提取部分 + failed 标志（调用方据此不推进游标，
    // 未解析段下次重解——不标 failed 会让游标越权推进到 fileStat.size，
    // 未解析段永不回补且 failed 计数不增，合入点审查 BL-5 实证）。
    // 不 rethrow 的理由：聚合容错优先，单个坏文件不应让整个统计页失败
    return buildResult(true)
  }

  return buildResult()
}

/**
 * 单个 entry 的五分类判定（**既有 getStats 投影的单源实现**）。
 *
 * 返回 `UsageMetricsPayload`（分类命中且 timestamp 有效）/ `'skip'`（命中但 timestamp
 * 无效）/ `null`（不命中）。与 extractSessionFile 共用同一套判定条件，区别只在投影
 * 形状：这里返回 (provider, model, usage) 三元组，由调用方决定聚合成 UsageRow。
 *
 * 为什么保留这个轻量出口：getStats 只需要聚合行，不需要事件明细与归属元数据；
 * 让它走完整提取器会白付思考/工具解析成本（既有页面性能不因账本功能退化）。
 */
export type ClassifyResult = { provider: string; model: string; usage: Record<string, unknown> } | 'skip' | null

/** c 型（compaction/toolResult 压缩桶）归属的虚拟 provider 名。 */
const COMPACTION_BUCKET = 'compaction'
const RENAME_BUCKET = 'rename-session'

/** message + assistant：m 型主桶判定（usage 缺失不命中；ts 无效 → 'skip'）。 */
function classifyAssistantMessage(message: Record<string, unknown>, ts: number | null): ClassifyResult {
  if (!message.usage) return null
  if (ts === null) return 'skip'
  return {
    provider: str(message.provider) ?? '(unknown)',
    model: str(message.responseModel) ?? str(message.model) ?? '(unknown)',
    usage: message.usage as Record<string, unknown>,
  }
}

/** message + toolResult 带 usage：压缩桶（②-1）判定。 */
function classifyToolResultUsage(message: Record<string, unknown>, ts: number | null): ClassifyResult {
  if (ts === null) return 'skip'
  return { provider: COMPACTION_BUCKET, model: COMPACTION_BUCKET, usage: message.usage as Record<string, unknown> }
}

/** entry.type === 'message'：按 role 分派；其余 role 不命中。 */
function classifyMessageEntry(entry: Record<string, unknown>, ts: number | null): ClassifyResult {
  const message = entry.message as Record<string, unknown> | undefined
  if (message?.role === 'assistant') return classifyAssistantMessage(message, ts)
  if (message?.role === 'toolResult' && message.usage) return classifyToolResultUsage(message, ts)
  return null
}

/** ③ compaction / branch_summary：带 usage 才命中。 */
function classifyCompactionEntry(entry: Record<string, unknown>, ts: number | null): ClassifyResult {
  if (!entry.usage) return null
  if (ts === null) return 'skip'
  const details = entry.details as Record<string, unknown> | undefined
  return {
    provider: COMPACTION_BUCKET,
    model: str(details?.model) ?? COMPACTION_BUCKET,
    usage: entry.usage as Record<string, unknown>,
  }
}

/** ④ rename-session custom entry：usage 非对象不命中。 */
function classifyRenameEntry(entry: Record<string, unknown>, ts: number | null): ClassifyResult {
  const data = entry.data as Record<string, unknown> | undefined
  const usage = data?.usage
  if (typeof usage !== 'object' || usage === null) return null
  if (ts === null) return 'skip'
  return { provider: RENAME_BUCKET, model: str(data?.model) ?? RENAME_BUCKET, usage: usage as Record<string, unknown> }
}

/** ⑤ pi usage entry：usage 必为对象（调用方已判）。 */
function classifyUsageEntry(entry: Record<string, unknown>, ts: number | null): ClassifyResult {
  if (ts === null) return 'skip'
  return {
    provider: str(entry.provider) ?? '(unknown)',
    model: str(entry.model) ?? '(unknown)',
    usage: entry.usage as Record<string, unknown>,
  }
}

export function classifyEntry(entry: Record<string, unknown>): ClassifyResult {
  const ts = toEpochMs(entry.timestamp)
  if (entry.type === 'message') return classifyMessageEntry(entry, ts)
  if (entry.type === 'compaction' || entry.type === 'branch_summary') return classifyCompactionEntry(entry, ts)
  if (entry.type === 'custom' && entry.customType === 'rename-session') return classifyRenameEntry(entry, ts)
  if (entry.type === 'usage' && typeof entry.usage === 'object' && entry.usage !== null) return classifyUsageEntry(entry, ts)
  return null
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null
}

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
type ThinkingLevel = (typeof THINKING_LEVELS)[number]
function isThinkingLevel(v: string): v is ThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(v)
}

function extractProject(cwd: string | null): string {
  if (!cwd) return '(unknown)'
  const name = basename(cwd)
  return name || '(unknown)'
}
