/**
 * 用量账本存储层（usage ledger store）
 *
 * 职责边界：文件格式的读写与完整性恢复，不做任何事件语义提取（那是
 * usage-session-extractor 的事），也不做聚合（那是 core 的 usage-analysis-math）。
 *
 * 可靠性根基（设计「方案对比①」）：账本只追加，游标 sidecar 与账本**无强一致需求**——
 * 崩溃窗口「记录已写、游标未更新」靠记录键去重兜底；游标损坏/缺失则视空全量回填，
 * 靠记录键不双计。因此这里是唯一允许「从数据自身重建元信息」的层。
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { appendFile, mkdir, readFile, truncate } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { readJsonFile } from '../../utils/json-store.js'
import { atomicWriteAsync } from '../../utils/fs-utils.js'
import type { LedgerRowType, UsageLedgerRecord, UsageSource } from '@taiji/shared'
import { isPlainRecord, LEDGER_ROW_MAX_VERSION, LEDGER_ROW_TYPES } from '@taiji/shared'
import { getUsageLedgerDir } from '@taiji/shared/paths'

/**
 * 记录键三段常量：fk 16-hex（sha256 截断长度）+ 世代 + 行号。
 *
 * 截断到 16 位（64 bit）的理由：按 7,200 源文件规模，生日碰撞概率 ≈ 7,200²/(2·2⁶⁴)
 * ≈ 1.4e-12，可忽略；而 32 位会让每条记录多付 16B（100× 规模 ≈ 86MB）。
 */
const FK_HEX_CHARS = 16
/** 尾哈希窗口字节数（判「真追加 vs 被重写」的哨兵长度）。 */
const TAIL_HASH_WINDOW_BYTES = 64

/** 账本文件名（append-only，UTF-8，一条记录一行）。 */
export const LEDGER_FILE_NAME = 'ledger.jsonl'
/** 游标 sidecar 文件名（tmp + rename 原子写）。 */
export const CURSORS_FILE_NAME = 'cursors.json'

/**
 * 游标提取器格式版本：提取器新增 m 行字段（如 `tx` 正文字符数）时 +1。
 *
 * 为什么版本挂在游标上而不是升 `LEDGER_ROW_VERSION`：新读侧仍能读旧行（可选字段
 * 缺省 = 未观测），无需拒读旧账本；而游标版本落后意味着「已入账行缺新字段」，
 * 需要在下次入账时对该文件做一次**世代 +1 的全文件重解**（新世代行键不撞旧键，
 * 聚合只取最大世代故不双计，已删除源文件不在扫描清单内、旧世代继续保留）。
 */
export const LEDGER_EXTRACTOR_VERSION = 1

/**
 * 单个源文件的入账游标。
 *
 * `g` 世代号是「真追加」与「文件被原地重写」的判别结果：重写（尾哈希不匹配）
 * 时 g+1、offset 归零全量重解，旧世代记录留在账本但**不入统计**——如果只按
 * offset 增量读，重写后的内容会被当成新事件重复计数。
 */
export interface LedgerCursor { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  g: number
  offset: number
  /** offset 前 64 字节的哈希：判「真追加」用的哨兵，不匹配即视为重写。 */
  tailHash: string
  size: number
  mtimeMs: number
  /**
   * 该世代已读过的源文件行数（增量段行号接续用）。
   *
   * 为什么按行数而不是 max lineNo：源文件行号连续，末行被 skip 时 max lineNo 会偏小，
   * 下次重读会重叠出同事件的第二个键（双计）。行数覆盖全部读过（含 skip）的行。
   */
  linesProcessed?: number
  /** 已产出的归属段数（增量段序号接续，避免与全量段撞键）。 */
  ownerSeq?: number
  /** 当前生效归属（增量段继承：增量段读不到 session 头与首段消息）。 */
  owner?: { ok: string; p: string; m: string; pr: string }
  /** 最近的工具调用 id → 归属键（增量段 toolResult 配对用）。 */
  callOwners?: Array<[string, string]>
  /** 本源标识（跨进程判断「该游标属于哪个源」，用于文件消失时正确剪除）。 */
  source?: UsageSource
  /** 写入本游标的提取器版本（见 {@link LEDGER_EXTRACTOR_VERSION}）；缺失 = 旧版游标需全量重解一次。 */
  ev?: number
}

/** 游标表：键 = fk（源文件相对路径 16-hex sha256）。 */
export type LedgerCursors = Record<string, LedgerCursor>

/** readLedger 结果。 */
export interface LedgerReadResult { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  records: UsageLedgerRecord[]
  /** 撕裂尾截断偏移；无撕裂时 null。调用方追加前应先 truncateTail。 */
  truncateTo: number | null
  /** 解析失败（跳过的）记录数——可观测性：静默丢行会让统计偏低且无法归因。 */
  skippedLines: number
  /** 末条记录的结束偏移（无撕裂时的文件尾）。 */
  endOffset: number
}

/**
 * 记录形状校验：只有带 `t`（已知行型）与 `k`（去重键）的 JSON 才是账本记录。
 *
 * 为什么必须校验而不是「parse 成功就收」：`{"not-a-record":1}` 是合法 JSON，
 * 但收进聚合会让下游按未知 `t` 分发时报错或静默错算。未知行型（未来版本新增）
 * 一律跳过并计数，旧读侧不被新数据打崩。
 */
export function isLedgerRecord(value: unknown): value is UsageLedgerRecord {
  if (value === null || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  if (typeof v['k'] !== 'string' || typeof v['t'] !== 'string') return false
  if (!LEDGER_ROW_TYPES.includes(v['t'] as LedgerRowType)) return false
  if (!isVersionAware(v['v'])) return false
  if (v['t'] === 'g') return isOwnerRecordShape(v)
  return isEventRecordShape(v)
}

/** g 型（归属元数据）形状：四个归属字段都必须是字符串。 */
function isOwnerRecordShape(v: Record<string, unknown>): boolean {
  return typeof v['ok'] === 'string' && typeof v['p'] === 'string' && typeof v['m'] === 'string' && typeof v['pr'] === 'string'
}

/** 事件记录形状：ts 必须是有限数、o 必须是字符串（聚合按 o 查归属，缺了会静默丢事件）。 */
function isEventRecordShape(v: Record<string, unknown>): boolean {
  if (typeof v['ts'] !== 'number' || !Number.isFinite(v['ts'])) return false
  if (typeof v['o'] !== 'string' || v['o'] === '') return false
  if (v['t'] !== 't') {
    // m/c/r/u 型必须有合法 usage 六字段（缺 u 会让聚合抛 TypeError，G2-F02 实测整个 RPC 失败）
    return isTokenPayload(v['u'])
  }
  return typeof v['tn'] === 'string'
}

/** v 版本：必须是正整数且不超过当前版本（未来版本行由旧读侧跳过，不误读）。 */
function isVersionAware(v: unknown): boolean {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= LEDGER_ROW_MAX_VERSION
}

/** usage 六字段必须都是有限非负数（脏值会污染聚合与展示）。 */
function isTokenPayload(u: unknown): boolean {
  if (u === null || typeof u !== 'object') return false
  const t = u as Record<string, unknown>
  for (const key of ['i', 'o', 'cr', 'cw', 'r', 'c']) {
    const value = t[key]
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return false
  }
  return true
}

/** 记录键解析结果。 */
export interface ParsedRecordKey { // oe-exempt:20261202:framework:账本契约类型（记录/RPC 形态的唯一声明处，非可替代实装）
  fk: string
  g: number
  lineNo: number
}

/**
 * 记录键：`${fk}:${g}:${lineNo}`。
 *
 * 三段的必要性见 UsageLedgerRowBase['k'] 注释——这里只保证拼装/解析双向一致。
 */
export function buildRecordKey(fk: string, g: number, lineNo: number): string {
  return `${fk}:${g}:${lineNo}`
}

/**
 * 解析记录键；非法形态返回 null。
 *
 * fk 为 16-hex（不含冒号），g 与 lineNo 为十进制——按最后一个冒号右切两次即可，
 * 不用 split(':').slice 以免 fk 未来变长时静默错位。
 */
export function parseRecordKey(key: string): ParsedRecordKey | null {
  const lastColon = key.lastIndexOf(':')
  if (lastColon < 0) return null
  const secondLast = key.lastIndexOf(':', lastColon - 1)
  if (secondLast < 0) return null
  const fk = key.slice(0, secondLast)
  const g = Number(key.slice(secondLast + 1, lastColon))
  const lineNo = Number(key.slice(lastColon + 1))
  if (!fk || !Number.isInteger(g) || !Number.isInteger(lineNo) || g < 0 || lineNo < 1) return null
  return { fk, g, lineNo }
}

/**
 * 源文件伪名（fk）：绝对路径的 16-hex sha256。
 *
 * 为什么用伪名而不是相对路径：账本要在会话文件删除后仍保留统计，而相对路径本身
 * 就带会话身份（encodeCwd 目录名含工作区路径）。伪名不可逆，只能用来聚类「同一
 * 源文件」的记录，这是案 B（无 sessionId）隐私语义的落地形态。
 */
export function fkFromPath(absPath: string): string {
  return createHash('sha256').update(absPath).digest('hex').slice(0, FK_HEX_CHARS)
}

/**
 * 任意稳定字符串 → 匿名化 fk（与 fkFromPath 同算法）。zcode 库的 session_id 明文
 * 具备会话身份（可与引擎库对账还原），落账本前哈希化——与案 B（无 sessionId）隐私
 * 语义一致：删除会话后账本不留可关联的明文标识（合入点审查 AB3/DG4）。
 */
export function fkFromString(v: string): string {
  return createHash('sha256').update(v).digest('hex').slice(0, FK_HEX_CHARS)
}

/** 账本目录（惰性创建）。 */
function ledgerPaths(env?: NodeJS.ProcessEnv): { dir: string; ledger: string; cursors: string } {
  const dir = getUsageLedgerDir(env)
  return { dir, ledger: join(dir, LEDGER_FILE_NAME), cursors: join(dir, CURSORS_FILE_NAME) }
}

/**
 * 追加记录。
 *
 * 单次 appendFile 一次调用：Node 的 appendFile 对单次写入是原子的（同进程内），
 * 但**不保证掉电原子**——所以读取侧必须能识别撕裂尾（见 readLedger），而不是
 * 假定每条追加都完整。
 */
export async function appendRecords(records: UsageLedgerRecord[], env?: NodeJS.ProcessEnv): Promise<void> {
  if (records.length === 0) return
  const { dir, ledger } = ledgerPaths(env)
  await mkdir(dir, { recursive: true })
  const payload = records.map((r) => `${JSON.stringify(r)}\n`).join('')
  await appendFile(ledger, payload, 'utf8')
}

/**
 * 读取账本全部记录，并识别撕裂尾。
 *
 * 撕裂判定（两种形态都要覆盖，缺一都会把坏数据带进统计）：
 * 1. 末条没有 `\n` 结尾——写入被中断（进程被杀/掉电），该条不完整；
 * 2. 末条有 `\n` 但 JSON.parse 失败——内容损坏（外部改写）。
 *
 * 只在**末尾**做撕裂判定：中间行损坏属于更严重的信号（外部篡改），计为
 * skippedLines 并保留文件不动，避免「静默修正」掩盖问题。
 */
export async function readLedger(env?: NodeJS.ProcessEnv): Promise<LedgerReadResult> {
  const { ledger } = ledgerPaths(env)
  let content: string
  try {
    content = await readFile(ledger, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { records: [], truncateTo: null, skippedLines: 0, endOffset: 0 }
    }
    throw err
  }
  if (content.length === 0) return { records: [], truncateTo: null, skippedLines: 0, endOffset: 0 }

  const lines = content.split('\n')
  // 以 '\n' 结尾时 split 会产生一个空尾元素，去掉它；否则最后一个是撕裂的残条。
  const complete = content.endsWith('\n')
  const rawLines = complete ? lines.slice(0, -1) : lines
  const records: UsageLedgerRecord[] = []
  let skippedLines = 0
  let endOffset = 0
  let truncateTo: number | null = null
  const byteLength = (s: string) => Buffer.byteLength(s, 'utf8')

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i]!
    const isLast = i === rawLines.length - 1
    const lineStart = endOffset
    const nextOffset = lineStart + byteLength(line) + 1 // +1 = '\n'
    let parsed: UsageLedgerRecord
    try {
      const candidate: unknown = JSON.parse(line)
      if (!isLedgerRecord(candidate)) throw new TypeError('not a ledger record')
      parsed = candidate
    } catch {
      if (isLast) {
        // 末条 parse 失败：可能是「有换行但内容被截断」——交给截断恢复，不计 skipped。
        truncateTo = lineStart
        break
      }
      skippedLines++
      endOffset = nextOffset
      continue
    }
    if (!complete && isLast) {
      // 末条无 '\n' 结尾：写入中断，不入统计并截断到本条起始。
      truncateTo = lineStart
      break
    }
    records.push(parsed)
    endOffset = nextOffset
  }

  return { records, truncateTo, skippedLines, endOffset }
}

/**
 * 截断撕裂尾（追加前调用）。
 *
 * 截断是「把不完整写入的痕迹清掉」，不重建、不修补：账本的价值来自「每条记录都是
 * 某次提取的完整投影」，半条记录无法修复成完整语义。
 */
export async function truncateTail(truncateTo: number, env?: NodeJS.ProcessEnv): Promise<void> {
  const { ledger } = ledgerPaths(env)
  await truncate(ledger, truncateTo)
  return
}

/**
 * 读取游标表；缺失或损坏一律返回空表（调用方视为全量回填）。
 *
 * 为什么不报错：游标是纯性能缓存，事实源是账本记录键。游标损坏时把它当成「什么
 * 都没入账过」重扫一遍，结果与正常路径等价（靠记录键去重），所以这里静默降级是
 * 安全语义，不是掩盖问题——真正的失败信号是「重扫后总数与源文件不符」，由入账
 * 计数（failedFiles/skippedLines）承载。
 */
export async function readCursors(env?: NodeJS.ProcessEnv): Promise<LedgerCursors> {
  const { cursors } = ledgerPaths(env)
  const read = await readJsonFile(cursors)
  if (read.kind !== 'ok' || !isPlainRecord(read.value)) return {}
  return collectValidCursors(read.value)
}

/** 游标表收集：逐条目校验后入表（保留键原样透传；非法条目丢弃）。 */
function collectValidCursors(parsed: Record<string, unknown>): LedgerCursors {
  const out: LedgerCursors = {}
  for (const [fk, value] of Object.entries(parsed)) {
    if (value === null || typeof value !== 'object') continue
    // 保留键（__zcode 等）：zcode 源的表级游标槽，形态与文件游标不同，原样透传
    if (fk.startsWith('__')) {
      ;(out as Record<string, unknown>)[fk] = value
      continue
    }
    const cursor = validateCursorEntry(value)
    if (cursor) out[fk] = cursor
  }
  return out
}

/** 值域校验通过后的必有字段形态（供 buildValidatedCursor 免断言取值）。 */
type ValidatedCursorCore = Partial<LedgerCursor> & {
  g: number
  offset: number
  size: number
  tailHash: string
  mtimeMs: number
}

/** 游标必填字段的值域（F-16）：类型对但值非法的游标会把「纯追加」判成真 → 静默漏计。 */
function hasValidCursorCore(c: Partial<LedgerCursor>): boolean {
  return (
    typeof c.g === 'number' && Number.isInteger(c.g) && c.g >= 1 &&
    typeof c.offset === 'number' && Number.isInteger(c.offset) && c.offset >= 0 &&
    typeof c.size === 'number' && Number.isInteger(c.size) && c.size >= 0 &&
    c.offset <= c.size
  )
}

/** 游标尾部字段值域：尾哈希形态 + mtime 有限数。 */
function hasValidCursorTail(c: Partial<LedgerCursor>): boolean {
  return (
    typeof c.tailHash === 'string' && /^[0-9a-f]{16}$|^$/.test(c.tailHash) &&
    typeof c.mtimeMs === 'number' && Number.isFinite(c.mtimeMs)
  )
}

/** 单条目游标值域校验 + 构造；非法返回 null（调用方丢弃 → 视同损坏全量回填，安全方向）。 */
function validateCursorEntry(value: unknown): LedgerCursor | null {
  const c = value as Partial<LedgerCursor>
  if (!hasValidCursorCore(c) || !hasValidCursorTail(c)) return null
  return buildValidatedCursor(c as ValidatedCursorCore)
}

/** 构造已校验游标：可选字段按各自值域条件并入（字段展开顺序与原实现一致）。 */
function buildValidatedCursor(c: ValidatedCursorCore): LedgerCursor {
  return {
    g: c.g,
    offset: c.offset,
    tailHash: c.tailHash,
    size: c.size,
    mtimeMs: c.mtimeMs,
    ...(typeof c.linesProcessed === 'number' && Number.isInteger(c.linesProcessed) && c.linesProcessed >= 0
      ? { linesProcessed: c.linesProcessed }
      : {}),
    ...(typeof c.ownerSeq === 'number' && Number.isInteger(c.ownerSeq) && c.ownerSeq >= 0 ? { ownerSeq: c.ownerSeq } : {}),
    ...(c.owner && typeof c.owner === 'object' ? { owner: c.owner as LedgerCursor['owner'] } : {}),
    ...(Array.isArray(c.callOwners) ? { callOwners: c.callOwners as LedgerCursor['callOwners'] } : {}),
    ...(typeof c.source === 'string' ? { source: c.source as UsageSource } : {}),
    ...(typeof c.ev === 'number' && Number.isInteger(c.ev) && c.ev >= 1 ? { ev: c.ev } : {}),
  }
}

/**
 * 写游标表：tmp + rename 原子替换。
 *
 * 直接 writeFile 到目标名会留下「半个 JSON」的窗口，下次读游标 parse 失败 →
 * 走全量回填（安全但慢）；原子替换让「旧版本完整」或「新版本完整」二选一。
 */
export async function writeCursors(cursors: LedgerCursors, env?: NodeJS.ProcessEnv): Promise<void> {
  const { dir, cursors: file } = ledgerPaths(env)
  await mkdir(dir, { recursive: true })
  await atomicWriteAsync(file, JSON.stringify(cursors), { fixedTmpSuffix: '.tmp' })
}

/**
 * 各 fk 的当代世代（游标优先，游标缺失/损坏的 fk 从记录键反推 max）。
 *
 * 游标丢失（cursors.json 损坏/清空）但账本已有该文件更高世代记录时，重解必须
 * 接续记录键里的 max 世代——若重置为 1，重解行会被聚合层「当代 = max 世代」过滤
 * 永久排除，该文件新数据从此不可见（合入点审查 BL-3 实证）。
 */
export function maxGenerationByFk(
  records: readonly UsageLedgerRecord[],
  cursors: LedgerCursors = {}
): Map<string, number> {
  const maxGenByFk = new Map<string, number>()
  for (const [fk, cursor] of Object.entries(cursors)) {
    maxGenByFk.set(fk, cursor.g)
  }
  for (const record of records) {
    const parsed = parseRecordKey(record.k)
    if (!parsed) continue
    const current = maxGenByFk.get(parsed.fk)
    if (current === undefined || parsed.g > current) maxGenByFk.set(parsed.fk, parsed.g)
  }
  return maxGenByFk
}

/**
 * 每个 fk 的「当代世代内最大已入账行号」。
 *
 * **[MANDATORY 世代 scoping]**：先取 per-fk 当代 g（游标有效时以游标 g 为准，游标
 * 缺失/损坏时从记录键取 max g），再在**该 g 内**取 max lineNo。
 *
 * 为什么不能直接跨世代取 max lineNo：文件被原地重写后（B5），旧世代可能留有远大于
 * 当代行数的行号（例如旧世代 5000 行、当代 1200 行）。若用跨世代 max 当跳过阈值，
 * 当代 1201–1255 行全部会被判「已入账」而永久漏计——此后源文件与游标都不再变化，
 * 偏差永久留存且无任何信号。
 */
export function maxLineNoByFk(
  records: readonly UsageLedgerRecord[],
  cursors: LedgerCursors = {}
): Map<string, number> {
  const maxGenByFk = maxGenerationByFk(records, cursors)
  const maxLineByFk = new Map<string, number>()
  for (const record of records) {
    const parsed = parseRecordKey(record.k)
    if (!parsed) continue
    if (maxGenByFk.get(parsed.fk) !== parsed.g) continue // 旧世代记录不参与当代阈值
    const current = maxLineByFk.get(parsed.fk)
    if (current === undefined || parsed.lineNo > current) maxLineByFk.set(parsed.fk, parsed.lineNo)
  }
  return maxLineByFk
}

/** 游标尾哈希：offset 前 64 字节（不足则取全部）的 sha256 前 16 hex。 */
export function tailHashAt(content: string, offset: number): string {
  const start = Math.max(0, offset - TAIL_HASH_WINDOW_BYTES)
  return createHash('sha256').update(content.slice(start, offset)).digest('hex').slice(0, FK_HEX_CHARS)
}

/** 便捷读取：仅取记录（不需要截断信息时）。 */
export async function readRecords(env?: NodeJS.ProcessEnv): Promise<UsageLedgerRecord[]> {
  return (await readLedger(env)).records
}


/**
 * 流式扫描账本（大账本重建时避免整文件进内存字符串）。
 *
 * 与 readLedger 的差异：不识别撕裂尾（调用方先 readLedger 做完整性检查再流式重建），
 * 用于 100× 规模下 rebuild 的内存友好路径。返回逐条回调计数。
 */
export async function streamLedger(
  onRecord: (record: UsageLedgerRecord) => void,
  env?: NodeJS.ProcessEnv
): Promise<{ count: number; skippedLines: number }> {
  const { ledger } = ledgerPaths(env)
  let count = 0
  let skippedLines = 0
  try {
    const stream = createReadStream(ledger, { encoding: 'utf8' })
    const rl = createInterface({ input: stream, crlfDelay: Infinity })
    // readline 把 input 流 error 转发到 interface 实例 re-emit；无 listener 直接 throw
    // → uncaughtException（2026-09-04 事故审计）。真实处置归调用方 try/catch。
    rl.on('error', () => {})
    for await (const line of rl) {
      if (!line) continue
      try {
        const candidate: unknown = JSON.parse(line)
        if (!isLedgerRecord(candidate)) throw new TypeError('not a ledger record')
        onRecord(candidate)
        count++
      } catch {
        skippedLines++
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { count: 0, skippedLines: 0 }
    throw err
  }
  return { count, skippedLines }
}
