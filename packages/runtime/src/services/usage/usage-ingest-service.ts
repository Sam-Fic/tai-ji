/**
 * 用量入账服务（ingest）：把三类源的新增内容沉淀到账本
 *
 * 触发方式 = 拉取驱动（`usage.getAnalysis` 到达时执行一次），**没有 watch / 轮询 /
 * 常驻任务**——统计页是查询场景，按需入账即可（项目 ADR-0122「禁止监视存储模拟实时」）。
 *
 * 三类源（用户裁决「subagent 和 workflow 都是消耗的，都要记录」）：
 * - s-main：主会话（getSessionsDir 两层）
 * - s-sub-pi：pi 引擎 subagent 会话（同构 JSONL，复用同一提取器）
 * - s-zcode：zcode 引擎库 turn_usage/tool_usage（只读 SQL，pi 会话文件里没有）
 */

import { readdir, stat, unlink } from 'node:fs/promises'
import type { Dirent } from 'node:fs'
import { join } from 'node:path'
import type { UsageLedgerRecord, UsageSource } from '@taiji/shared'
import { getSessionsDir } from '../../infra/pi/pi-paths.js'
import {
  getSessionStoreDir,
  getSessionSubagentSessionsDir,
  getSubagentSessionsDir,
  getUsageLedgerDir,
  isPiSessionId,
} from '@taiji/shared/paths'
import { extractSessionFile, type ExtractContext, type ExtractResult } from './usage-session-extractor.js'
import {
  appendRecords,
  LEDGER_EXTRACTOR_VERSION,
  fkFromPath,
  maxGenerationByFk,
  readCursors,
  readLedger,
  tailHashAt,
  truncateTail,
  writeCursors,
  type LedgerCursor,
  type LedgerCursors,
} from './usage-ledger-store.js'
import { ingestZcode } from './usage-zcode-source.js'

/** 入账可观测计数（RPC 响应透传，失败必须可见）。 */
export interface IngestCounters {
  /** 本次检查的源文件/源表数量。 */
  scanned: number
  /** 有新内容并追加了记录的文件数。 */
  appended: number
  /** 读取/解析失败的文件数（数据点缺失，聚合偏低须可观测）。 */
  failed: number
  /** 被跳过的行数（timestamp 无效/JSON 损坏）。 */
  skippedLines: number
}

/** 入账结果。 */
export interface IngestResult { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  counters: IngestCounters
  /** 账本记录总数（重建后）。 */
  recordCount: number
}

/** 尾哈希窗口字节数（与账本侧 tailHashAt 的同一位数对齐）。 */
const TAIL_HASH_WINDOW_BYTES = 64

/** 一个入账源的定义（源清单是代码常量，新增源 = 加一项 + 各聚合器补分组）。 */
interface IngestSource { // oe-exempt:20261201:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  source: UsageSource
  /** 列出该源下的「可入账单元」（文件或表）。 */
  list: () => Promise<Array<{ path: string; kind: 'jsonl' }>>
  /** 归属 run id（workflow 派发的 subagent 从子代理读取）；null = 无归属。 */
  runOf?: (path: string) => Promise<string | null>
  /**
   * 本源已知的游标集合（剪除消失文件的依据）。
   *
   * 为什么不能「本次没见到就剪」：多个入账源共享同一个 cursors 对象，按「本次 seen」
   * 剪除会把**别的源**的游标一起删掉（main 源跑完后 subagent 游标全丢 → 下次全量
   * 重解并重复追加，实测记录数翻倍）。正确判据 = 该 fk 是否属于本源（路径前缀匹配）。
   */
  owns?: (fk: string) => boolean
}

/**
 * 主会话源：`getSessionsDir()` 根层 + 一层 encodeCwd 子目录。
 *
 * 不递归到第二层：pi 的第三层只有 `workflow-state/` 等非会话内容，递归会把它们
 * 误当会话文件。
 */
async function listSessionFiles(root: string): Promise<Array<{ path: string; kind: 'jsonl' }>> {
  const out: Array<{ path: string; kind: 'jsonl' }> = []
  let entries: Dirent[]
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    const full = join(root, entry.name)
    if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      out.push({ path: full, kind: 'jsonl' })
      continue
    }
    if (!entry.isDirectory()) continue
    // 一层子目录（pi 用 encodeCwd 目录名）；跳过迁移临时目录（与既有扫描同规则）
    if (entry.name.startsWith('.tmp-migrate-')) continue
    let children: Dirent[]
    try {
      children = await readdir(full, { withFileTypes: true })
    } catch {
      continue
    }
    for (const child of children) {
      if (child.isFile() && child.name.endsWith('.jsonl')) out.push({ path: join(full, child.name), kind: 'jsonl' })
    }
  }
  return out
}

/** pi 引擎 subagent 会话旧布局：`<piAgentDir>/subagents/<encodeCwd>/sessions/*.jsonl`（三层固定布局）。
 *
 * [session-store-layout-inversion] 该布局已停写（磁盘实证 2026-10 后零新增），但存量
 * 会话的历史消耗仍在旧布局里——账本「保留历史」的语义要求两个布局都扫，旧布局停止
 * 扫描即丢失全部存量 subagent 消耗。 */
async function listLegacySubagentFiles(): Promise<Array<{ path: string; kind: 'jsonl' }>> {
  const root = getSubagentSessionsDir()
  const out: Array<{ path: string; kind: 'jsonl' }> = []
  let dirs: Dirent[]
  try {
    dirs = await readdir(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const dir of dirs) {
    if (!dir.isDirectory()) continue
    const sessionsDir = join(root, dir.name, 'sessions')
    let files: Dirent[]
    try {
      files = await readdir(sessionsDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const file of files) {
      if (file.isFile() && file.name.endsWith('.jsonl')) out.push({ path: join(sessionsDir, file.name), kind: 'jsonl' })
    }
  }
  return out
}

/** pi 引擎 subagent 会话现役布局（存储树）：`ext-sessions/<mainSessionId>/subagents/sessions/*.jsonl`。
 *
 * 树内一级目录名非合法 sessionId 形态一律跳过（ADR-0141 树内遍历纪律）；子代理归属
 * 与旧布局同构（`sessions/../records`），workflowRunOf 无需分叉。 */
async function listSubagentTreeFiles(): Promise<Array<{ path: string; kind: 'jsonl' }>> {
  const root = getSessionStoreDir()
  const out: Array<{ path: string; kind: 'jsonl' }> = []
  let dirs: Dirent[]
  try {
    dirs = await readdir(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const dir of dirs) {
    if (!dir.isDirectory() || !isPiSessionId(dir.name)) continue
    const sessionsDir = getSessionSubagentSessionsDir(dir.name)
    let files: Dirent[]
    try {
      files = await readdir(sessionsDir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const file of files) {
      if (file.isFile() && file.name.endsWith('.jsonl')) out.push({ path: join(sessionsDir, file.name), kind: 'jsonl' })
    }
  }
  return out
}

/** subagent 源清单 = 旧布局存量 + 存储树现役（两布局同源 s-sub-pi，fk 归属一致）。 */
async function listSubagentFiles(): Promise<Array<{ path: string; kind: 'jsonl' }>> {
  // 两布局是独立数据源，各自内部已按目录级降级（读失败返回空集）——allSettled 允许
  // 单边失败继续入账另一边，与文件级「数据点缺失可观测但不断链」语义一致。
  const [legacy, tree] = await Promise.allSettled([listLegacySubagentFiles(), listSubagentTreeFiles()])
  const legacyFiles = legacy.status === 'fulfilled' ? legacy.value : []
  const treeFiles = tree.status === 'fulfilled' ? tree.value : []
  return [...legacyFiles, ...treeFiles]
}

/**
 * subagent 记录的 workflow 归属：同目录 `records/*.json` 的 parentRunId。
 *
 * 为什么按目录匹配而不是按文件：pi subagent 记录没有回指会话文件的字段（实测
 * records/*.json 只有 mainSessionId/parentRunId，无 session 路径），同一 encodeCwd
 * 目录下的子代理就是该目录内会话的派发记录；同目录多 run 时取最新记录（时间上
 * 后派发的覆盖先派发的，与「当前归属」语义一致）。
 */
// @data-owner #16（docs/architecture/data-source-registry.md）：用量统计页数据 = 账本聚合；
// 本 Map 是 workflow run 归属的进程级派生缓存（纯派生可重建，键 = recordsDir@dirMtime）
const runCache = new Map<string, string | null>()

async function workflowRunOf(sessionPath: string): Promise<string | null> {
  const sessionsDir = join(sessionPath, '..')
  const subagentDir = join(sessionsDir, '..')
  const recordsDir = join(subagentDir, 'records')
  // 目录级缓存：同一 encodeCwd 目录下的所有会话共享一份归属（不缓存时是 O(文件×记录)
  // 的重复 JSON 读取——298 文件 × 最多 175 条记录 = 数万次读，实测把首扫拖到 34s）
  // 缓存键带目录 mtime：新 run 追加子代理后必须重读（无失效时 workflow 归属永久陈旧，
  // G3-23 实测：新 run 的会话仍归旧 run）
  let dirMtime = 0
  try {
    const dirStat = await stat(recordsDir)
    dirMtime = dirStat.mtimeMs
  } catch {
    return null
  }
  const cacheKey = `${recordsDir}@${dirMtime}`
  const cached = runCache.get(cacheKey)
  if (cached !== undefined) return cached
  let entries: Dirent[]
  try {
    entries = await readdir(recordsDir, { withFileTypes: true })
  } catch {
    return null
  }
  let best: { createdAt: number; run: string | null } | null = null
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    try {
      const raw = await readFileText(join(recordsDir, entry.name))
      const parsed = JSON.parse(raw) as Record<string, unknown>
      const createdAt = Number(parsed.createdAt ?? 0)
      const parentRunId = typeof parsed.parentRunId === 'string' ? parsed.parentRunId : null
      if (!best || createdAt > best.createdAt) best = { createdAt, run: parentRunId }
    } catch {
      continue
    }
  }
  const resolved = best?.run ?? null
  runCache.set(cacheKey, resolved)
  return resolved
}

async function readFileText(path: string): Promise<string> {
  const { readFile } = await import('node:fs/promises')
  return readFile(path, 'utf8')
}

/**
 * 源→fk 归属表：fw 无法从哈希反推路径，故按「首次列出时按源记录」维护。
 *
 * 生命周期 = 进程级；文件被删除后其 fk 仍留在对应源的集合里，正好用于「本源内
 * 该 fk 不见了 = 文件消失」，而不会误伤其它源。
 */
const fkOwners = new Map<string, UsageSource>()
function rememberOwner(fk: string, source: UsageSource): void {
  fkOwners.set(fk, source)
}
function isOwnedBy(source: UsageSource): (fk: string) => boolean {
  return (fk) => fkOwners.get(fk) === source
}

const MAIN_SOURCE: IngestSource = {
  source: 'main',
  list: () => listSessionFiles(getSessionsDir()),
  owns: isOwnedBy('main'),
}

const SUBAGENT_SOURCE: IngestSource = {
  source: 'subagent',
  list: () => listSubagentFiles(),
  runOf: (path) => workflowRunOf(path),
  owns: isOwnedBy('subagent'),
}

/** 单个入账单元处理期间的共享环境（ingestSource 循环内不变量打包）。 */
interface UnitProcessEnv {
  source: IngestSource
  cursors: LedgerCursors
  pending: UsageLedgerRecord[]
  counters: IngestCounters
  /** 游标丢失时的世代下界（从账本记录键反推，见 maxGenerationByFk 的 BL-3 注释）。 */
  recordedMaxGen: Map<string, number>
}

/** 本单元的增量解析方案（世代 / 起始偏移 / 行号基准）。 */
interface IngestPlan {
  generation: number
  startOffset: number
  lineNoBase: number
}

/**
 * 增量判定：游标在 → 判「真追加 or 重写」得增量方案；游标丢失 → 世代从账本记录反推
 * （max 世代，重置为 1 的重解行会被聚合层当代过滤永久排除，BL-3），全文件重解。
 */
async function resolveIngestPlan(
  path: string,
  cursor: LedgerCursor | undefined,
  fileSize: number,
  recordedMaxGen: Map<string, number>,
  fk: string
): Promise<IngestPlan> {
  // 世代接续：游标在 → 以游标为准；游标丢失但账本已有该文件记录 → 从记录键反推
  // max 世代（重置为 1 的重解行会被聚合层当代过滤永久排除，BL-3）；全新文件 → 1
  let generation = cursor?.g ?? recordedMaxGen.get(fk) ?? 1
  let startOffset = 0
  let lineNoBase = 0
  // 提取器版本落后：强制全文件重解且世代 +1（同世代重解会被聚合层首写保留去重丢掉新字段；
  // 世代 +1 后旧世代自动退出统计，未在磁盘上的已删源文件不参与重解、旧记录保留）。
  const extractorOutdated = cursor !== undefined && cursor.ev !== LEDGER_EXTRACTOR_VERSION
  if (cursor && extractorOutdated) {
    generation = Math.max(cursor.g, recordedMaxGen.get(fk) ?? 1) + 1
  } else if (cursor) {
    const grew = fileSize > cursor.size
    const appendedCleanly = grew && (await readTailHash(path, cursor.offset)) === cursor.tailHash
    if (appendedCleanly) {
      startOffset = cursor.offset
      // 行号基准 = 该世代已入账的行数（不是 max lineNo：lineNo 是源文件真实行号，
      // 增量段的行号必须接着源文件走，平移会造出同事件的第二个键 → 双计 G3-02）
      lineNoBase = cursor.linesProcessed ?? 0
    } else {
      // 重写嫌疑（size 缩小或尾哈希不匹配）→ 世代替换，全文件重解
      generation = cursor.g + 1
      startOffset = 0
      lineNoBase = 0
    }
  }
  return { generation, startOffset, lineNoBase }
}

/** 增量段继承的归属上下文（游标持久化；无继承返回 undefined）。 */
function carriedOwnerFrom(cursor: LedgerCursor | undefined): ExtractContext['carryOwner'] {
  const owner = cursor?.owner
  if (!owner || !owner.ok) return undefined
  return { ok: owner.ok, p: owner.p, m: owner.m, pr: owner.pr, callOwners: cursor?.callOwners }
}

/** 游标推进：世代/偏移/行数/归属上下文/调用配对表全部持久化（增量段与跨进程重启接续用）。 */
async function writeUnitCursor(
  env: UnitProcessEnv,
  path: string,
  fk: string,
  cursor: LedgerCursor | undefined,
  plan: IngestPlan,
  fileStat: { mtimeMs: number; size: number },
  extract: ExtractResult
): Promise<void> {
  const newTail = await readTailHash(path, fileStat.size)
  const carriedOwner = cursor?.owner
  const lastOwner = extract.owners[extract.owners.length - 1]
  const currentOwner = lastOwner ?? (carriedOwner && carriedOwner.ok ? carriedOwner : undefined)
  env.cursors[fk] = {
    g: plan.generation,
    ev: LEDGER_EXTRACTOR_VERSION,
    offset: fileStat.size,
    tailHash: newTail,
    size: fileStat.size,
    mtimeMs: fileStat.mtimeMs,
    source: env.source.source,
    // 归属上下文与行数持久化：增量段/跨进程重启都要能接续（G3-03/G3-04/G3-05）
    linesProcessed: plan.lineNoBase + countSourceLines(extract),
    ownerSeq: (cursor?.ownerSeq ?? 0) + extract.owners.length,
    owner: currentOwner
      ? { ok: currentOwner.ok, p: currentOwner.p, m: currentOwner.m, pr: currentOwner.pr }
      : undefined,
    callOwners: extract.callOwners,
  }
}

/** 单个源文件的入账处理：stat → 增量判定 → 提取 → pending 追加 → 游标推进。 */
async function processIngestUnit(unit: { path: string; kind: 'jsonl' }, env: UnitProcessEnv, seen: Set<string>): Promise<void> {
  let fileStat: { mtimeMs: number; size: number }
  try {
    const s = await stat(unit.path)
    fileStat = { mtimeMs: s.mtimeMs, size: s.size }
  } catch {
    // 读失败（stat 失败）：不推进游标（否则权限恢复后仍缺数据，F-09）
    env.counters.failed++
    return
  }
  const fk = fkFromPath(unit.path)
  seen.add(fk)
  rememberOwner(fk, env.source.source)
  const cursor = env.cursors[fk]

  if (cursor && cursor.ev === LEDGER_EXTRACTOR_VERSION && cursor.mtimeMs === fileStat.mtimeMs && cursor.size === fileStat.size) return

  const run = env.source.runOf ? await env.source.runOf(unit.path) : null
  const plan = await resolveIngestPlan(unit.path, cursor, fileStat.size, env.recordedMaxGen, fk)
  const isFullRescan = plan.startOffset === 0

  const extract = await extractSessionFile(unit.path, {
    fk,
    generation: plan.generation,
    source: env.source.source,
    engine: 'pi',
    run,
    startOffset: plan.startOffset,
    ownerSeqBase: isFullRescan ? 0 : (cursor?.ownerSeq ?? 0),
    linesAlreadyProcessed: plan.lineNoBase,
    carryOwner: isFullRescan ? undefined : carriedOwnerFrom(cursor),
  })
  env.counters.skippedLines += extract.skippedLines
  // 读取中途失败：计数可见但不推进游标（未解析段下次重解；部分事件已入 pending，
  // 重解同键由聚合层去重兑底不双计）。推进游标 = 未解析段永不回补（BL-5）。
  if (extract.failed) {
    env.counters.failed++
    return
  }
  if (extract.events.length > 0 || extract.owners.length > 0) {
    // 分批 push：单文件事件数可上万，`push(...arr)` 会撞 JS 实参上限（RangeError，
    // G1-F10 实测 ≥123,776 条时统计页持续失败）
    appendAll(env.pending, extract.owners)
    appendAll(env.pending, extract.events)
    env.counters.appended++
  }
  await writeUnitCursor(env, unit.path, fk, cursor, plan, fileStat, extract)
}

/**
 * 增量判定与入账。
 *
 * 判定顺序（与设计「入账链路·增量判定」一致）：
 * 1. stat 双键与游标一致 → 跳过（无变化）
 * 2. size 增长且「offset 前 64B 内容哈希」与游标 tailHash 一致 → 真追加，只解析新增字节
 * 3. 其余（size 缩小 / 哈希不匹配 / mtime 变）→ 世代 +1、全文件重解
 * 4. 文件消失 → 剪游标（账本记录保留，这是「删除会话统计不丢」的实现点）
 *
 * 行号基准：增量段的行号必须接续「已入账行数」，否则同一世代内新旧行会撞键。
 * 基准持久化在游标 linesProcessed（writeUnitCursor 写入），经 extractSessionFile 的
 * linesAlreadyProcessed 承接；游标丢失 → 全文件重解，世代从账本记录反推
 *（maxGenerationByFk，BL-3），重解行靠记录键去重。
 *
 * 单文件处理拆在 processIngestUnit（复杂度门禁）：本函数只留遍历与消失剪除编排。
 */
export async function ingestSource(
  source: IngestSource,
  cursors: LedgerCursors,
  ledgerRecords: readonly UsageLedgerRecord[],
  pending: UsageLedgerRecord[],
  counters: IngestCounters
): Promise<void> {
  const units = await source.list()
  counters.scanned += units.length
  const seen = new Set<string>()
  // 游标丢失时的世代下界（从账本记录键反推）：见 maxGenerationByFk 的 BL-3 注释。
  const recordedMaxGen = maxGenerationByFk(ledgerRecords, cursors)
  const env: UnitProcessEnv = { source, cursors, pending, counters, recordedMaxGen }

  for (const unit of units) {
    await processIngestUnit(unit, env, seen)
  }

  // 源文件消失 → 剪游标（账本记录保留，统计不回退）。
  // 只剪源于本源的游标：跨源共享 cursors 对象，误剪他人游标会让对方全量重解并重复追加。
  if (source.owns) {
    for (const fk of Object.keys(cursors)) {
      if (!seen.has(fk) && source.owns(fk)) delete cursors[fk]
    }
  }
}

/**
 * 增量段覆盖的源文件行数（提取器逐行计数，含被 skip 的行）。
 *
 * 为什么按行数而不是 max lineNo：`lineNoBase` 要的是「上次读到第几行」，源文件的
 * 行号是连续的；用 max lineNo 会在「末行被 skip」时偏小，导致下次重读重叠。
 */
function countSourceLines(extract: ExtractResult): number {
  return extract.linesScanned
}

/** 读取 path 前 offset 字节的尾哈希（算法与账本侧 tailHashAt 一致）。 */
async function readTailHash(path: string, offset: number): Promise<string> {
  if (offset <= 0) return ''
  const { createReadStream: crs } = await import('node:fs')
  const start = Math.max(0, offset - TAIL_HASH_WINDOW_BYTES)
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = []
    const stream = crs(path, { start, end: Math.max(start, offset - 1) })
    stream.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    stream.on('error', () => resolve(''))
    stream.on('end', () => {
      const content = Buffer.concat(chunks).toString('utf8')
      resolve(tailHashAt(content, content.length))
    })
  })
}



/** 入账编排状态（进程级单例；账本只有一个写者 = 本 runtime）。 */
interface IngestState { // oe-exempt:20261201:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  /** 单飞互斥：进行中的入账 promise（并发 RPC 复用同一个）。 */
  inFlight: Promise<IngestResult> | null
}

/** zcode 游标在 cursors.json 里的保留键（双下划线避免与 fk 哈希键冲突）。 */
const ZCODE_CURSOR_KEY = '__zcode'

interface ZcodeCursorSlot { // oe-exempt:20261201:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  turnUsageRowId: number
  toolUsageRowId: number
}

/**
 * 入账编排状态（进程级单例；账本只有一个写者 = 本 runtime）。
 *
 * zcode 游标**不放在这里**——它持久化在 cursors.json 的 `__zcode` 键（与文件游标同一次
 * 原子写）。放内存会让每次 runtime 重启后重追全表（G3-07 实测：两进程各一次，
 * 记录数翻倍、用量翻倍）。
 */
const state: IngestState = {
  inFlight: null,
}

/**
 * 串行队列：ingest 与 clear 共用（保证「清除」不会与在途入账交错）。
 *
 * 为什么需要单独一个队列而不复用 inFlight：inFlight 在 await 后被清空（供并发 RPC
 * 复用同一结果），而「清除要在入账之后执行」需要的是**顺序保证**——清除必须排在
 * 任何在途入账之后。用一条 promise 链表达顺序，避免 clear 与 ingest 的回包时序竞争
 * （G3-11 实测：clear 与 ingest 同时完成，终态是第三种状态）。
 */
let serialTail: Promise<unknown> = Promise.resolve()

function enqueueSerial<T>(task: () => Promise<T>): Promise<T> {
  const run = serialTail.then(task, task)
  // 队尾吞错：单个任务失败不应中断后续排队（失败由各自调用方处理）
  serialTail = run.catch(() => undefined)
  return run
}

/**
 * 执行一次入账（单飞互斥）。
 *
 * 单飞的理由：两个 `usage.getAnalysis` 并发到达时，若各自跑一遍 ingest，会同时读
 * 游标、各自追加记录——记录键去重能防双计，但会白付两倍扫描成本且游标写入互相覆盖。
 * 复用同一个 promise 让并发退化为「等同一份结果」。
 */
export async function ingestSync(): Promise<IngestResult> {
  if (state.inFlight) return state.inFlight
  // 单飞（并发 RPC 复用同一结果）+ 串行队（排在清除之后）
  state.inFlight = enqueueSerial(() => runIngest())
  try {
    return await state.inFlight
  } finally {
    state.inFlight = null
  }
}

async function runIngest(): Promise<IngestResult> {
  const counters: IngestCounters = { scanned: 0, appended: 0, failed: 0, skippedLines: 0 }

  const ledger = await readLedger()
  // 撕裂尾：追加前先截断到最后一个完整记录（否则新记录会接在半条后面）
  if (ledger.truncateTo !== null) await truncateTail(ledger.truncateTo)

  const cursors = await readCursors()
  const pending: UsageLedgerRecord[] = []

  await ingestSource(MAIN_SOURCE, cursors, ledger.records, pending, counters)
  await ingestSource(SUBAGENT_SOURCE, cursors, ledger.records, pending, counters)

  // zcode 源（游标与文件游标同一次原子写，见 ZCODE_CURSOR_KEY 注释）
  const storedZcode = (cursors[ZCODE_CURSOR_KEY] as unknown as ZcodeCursorSlot | undefined) ?? {
    turnUsageRowId: 0,
    toolUsageRowId: 0,
  }
  const zcode = await ingestZcode({ turnUsageRowId: storedZcode.turnUsageRowId, toolUsageRowId: storedZcode.toolUsageRowId })
  if (zcode.unavailable) counters.failed++
  else {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- cursors 是Record<string, LedgerCursor>，zcode 槽形态不同
    ;(cursors as any)[ZCODE_CURSOR_KEY] = zcode.cursors
    counters.skippedLines += zcode.skippedRows
    if (zcode.records.length > 0) {
      pending.push(...zcode.records)
      counters.appended++
    }
  }

  if (pending.length > 0) await appendRecords(pending)
  await writeCursors(cursors)

  return {
    counters,
    recordCount: ledger.records.length + pending.length,
  }
}

/**
 * 清除账本（与在途入账互斥）。
 *
 * 为什么必须等入账完成：在途 ingest 末尾会无条件 appendRecords + writeCursors——
 * 清除后它照样把增量写回（终态=只剩增量的第三种状态，存活会话历史永不补回，
 * G3-11 实测 5/40/120/300ms 四档全复现）。这里先等在途入账结束（同一 Promise 队列），
 * 清除后内存态与游标一并重置。
 */
export async function clearLedger(): Promise<{ clearedAt: number }> {
  // 排到串行队尾：任何在途入账完成后才执行清除（G3-11）
  return enqueueSerial(async () => {
    const dir = getUsageLedgerDir()
    for (const name of ['ledger.jsonl', 'cursors.json']) {
      try {
        await unlink(join(dir, name))
      } catch (err) {
      // 不存在即已完成（幂等）；其余错误（权限等）上抛，不清除假成功
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
      }
    }
    return { clearedAt: Date.now() }
  })
}

/**
 * 追加全部元素（逐条 push，不用 `push(...items)` spread：单文件事件数可上万，一次
 * 调用的实参数超过 JS 引擎上限会抛 RangeError——统计页持续失败直到该文件被改
 *（G1-F10 实测 ≥123,776 条）。
 */
function appendAll<T>(target: T[], items: readonly T[]): void {
  for (const item of items) target.push(item)
}
