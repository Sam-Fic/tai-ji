/**
 * 磁盘投递记录 —— DeliveryStore 的磁盘半区实现（JSONL 追加文件，行族读兼容层）。
 *
 * 消息域收敛（message-domain-refactor）后的定位：**用户消息域不再使用本磁盘写路径**
 * （registry L3 改用 outbox.json，见 outbox.ts 契约）；本实现保留的服务对象 =
 * 子代理 chat 承诺域（subagent-workflow chat-delivery-store 写侧：persist/ack 走
 * appendFileSync，崩溃后由 core 启动重放补投）+ 旧 `delivery-records/*.jsonl` 目录
 * 的只读兼容（计数与读取，exclusion #6——旧目录一次性迁移砍掉，静置文件继续可读
 * 可计数，不参与任何写路径）。
 *
 * 形态：JSONL 追加文件，每行一个 JSON 对象（`t` 字段判别行型），单调累积——
 * - `{"t":"record","r":<DeliveryStoreRecord>}`：受理前写入记录（承诺先于投递尝试）；
 * - `{"t":"settled","id":...,"at":...}`：终局（delivered / cancelled 同形，判重只看
 *   id）——终局行保留是判重依据，单调累积、不实现清理通道。读侧对旧 `{"t":"ack"}`
 *   行同义折叠进终局集；
 * - `{"t":"discard","id":...}`：写点已退役（失败不再无痕移除承诺）——仅由历史文件
 *   产生，读侧保留折叠进 discardedIds；
 * - `{"t":"meta","id":...,"segments":...}`：segments 补记行（写点 attachSegments 已
 *   随 registry 收敛退役）——仅由历史文件产生，读侧保留并入记录 meta（无记录在册
 *   时丢弃）；
 * - `{"t":"ok","id":...,"at":...}`：已证实行（写点 markOk 已随重放退役）——仅由
 *   历史文件产生，读侧折叠进 okIds（可丢加速索引：折叠只填 okIds 不删子代理）。
 *
 * 读取 = 全量行序重放（后行覆盖前行）：record 建记录 / settled·ack 进终局集 / discard
 * 进弃置集 / meta 并入记录 meta / ok 进已证实集。同 id 先 discard 后 record = 记录复活
 * （新承诺覆盖弃置）；同 id 先 settled 后 record = 判重保持（终局集不撤销——宁可误吞
 * 不误重投）。
 *
 * 目录改名兼容：目录 `delivery-outbox/` → `delivery-records/` 的迁移由装配方负责
 * （rename）；rename 无法执行时，装配方把旧文件经 `legacyFile` 传入本实现作为
 * **只读前置层**——加载序 = 旧文件先重放、当前文件后重放（同 id 以当前文件为准），
 * 写入恒落当前文件，旧文件零改写。
 *
 * 本文件零 node:fs 依赖：全部 fs 操作经 DiskStoreFs 窄接口注入（内核包零 fs 知识
 * 纪律）；目录与文件路径由装配方动态推导后以字符串传入。崩溃写入的中途半行由读取
 * 容错覆盖（JSON.parse 失败 warn 跳过 + corruptLines 计数）——最坏丢一行 = 最坏多投
 * 一次，与「必达优先于去重」语义一致，不需要原子替换协议。读失败（文件存在但不可读）
 * 显式分型上抛 DiskStoreReadError，不折叠成空结果；文件不存在 = 合法空态。
 */
import type { DeliveryStore, DeliveryStoreRecord } from './types.js'

/** fs 窄接口（注入点；生产 = node:fs 适配，测试 = 内存替身）。 */
export interface DiskStoreFs { // oe-exempt:20261017:framework:磁盘投递记录的 fs 注入端口（宿主侧注入实现，内核零 fs 知识）
  existsSync(path: string): boolean
  mkdirSync(path: string, opts: { recursive: true }): unknown
  readFileSync(path: string, encoding: 'utf8'): string
  appendFileSync(path: string, data: string): void
}

/** 行型判别字段与记录行负载（文件格式契约，版本演进只加行型不改行义）。 */
interface RecordLine { // oe-exempt:20261017:framework:投递记录 JSONL 子代理行形态（版本化行族，坏行容错读）
  t: 'record'
  r: DeliveryStoreRecord
}
/** 终局行（读侧对历史 `t:'ack'` 行同义兼容，折叠时进终局集）。 */
interface SettledLine { // oe-exempt:20261017:framework:投递记录 JSONL settled 行形态（终局行，单调累积判重依据）
  t: 'settled' | 'ack'
  id: string
  /** 终局落定时间（epoch ms；诊断信息，判重不读）。 */
  at: number
}
/** 历史文件兼容：D9 前的失败弃置终局（写点已退役）。 */
interface DiscardLine { // oe-exempt:20261017:framework:投递记录 JSONL discard 行形态（历史文件兼容读）
  t: 'discard'
  id: string
  at: number
}
/** 历史 segments 补记行（写点已退役，读兼容保留）。 */
interface MetaLine { // oe-exempt:20261017:framework:投递记录 JSONL meta 行形态（历史文件兼容读）
  t: 'meta'
  id: string
  segments: unknown[]
}
/** 历史已证实行（写点已退役，读兼容保留——可丢加速索引）。 */
interface OkLine { // oe-exempt:20261017:framework:投递记录 JSONL ok 行形态（历史文件兼容读）
  t: 'ok'
  id: string
  at: number
}
/** 行型族（record / settled·ack 同族 / discard / meta / ok）。 */
type OutboxLine = RecordLine | SettledLine | DiscardLine | MetaLine | OkLine

function isSettledLine(line: OutboxLine): line is SettledLine {
  return line.t === 'settled' || line.t === 'ack'
}

export interface DiskDeliveryStoreDeps { // oe-exempt:20261017:framework:磁盘 store 装配契约（DeliveryStore 端口的磁盘半区实现）
  /** fs 操作面（注入；内核零 node:fs import）。 */
  fs: DiskStoreFs
  /** 投递记录目录（绝对路径，装配方动态推导；首次写入前惰性创建）。 */
  dir: string
  /** 投递记录文件（`<dir>/<id 转义>.jsonl`，装配方拼装）。 */
  file: string
  /**
   * 旧布局只读前置文件（目录改名的兼容读；缺省 = 无兼容层）。存在时在 `file` 之前
   * 按行序重放：旧行先折叠、当前文件后写覆盖（同 id 以当前文件为准）。**只读**——
   * 任何写入恒落 `file`，本文件不被改写；目录 rename 成功时装配方不再传入本参数。
   */
  legacyFile?: string
  /** 读取容错与写失败的留痕出口；缺省 console.warn。 */
  log?: (message: string, err?: unknown) => void
}

/**
 * 磁盘投递记录 store：DeliveryStore 契约（最小面）+ 读侧兼容扩展（loadAll 宽形状 /
 * loadTerminalIds / hasTerminal / recordFileInfo——子代理 chat 承诺域的宿主端口
 * 〔core 结构镜像〕与 close 计数读点消费这些成员）。
 */
export interface DiskDeliveryStore extends DeliveryStore { // oe-exempt:20261017:framework:DeliveryStore 端口的磁盘实现契约
  /**
   * 隔离装配元数据（只读暴露）：记录文件路径 + 注入 fs。损坏行隔离器已随终局行族
   * 收敛退役；本字段保留给读侧损坏评估（assessCorruptLines）与诊断定位消费。
   */
  readonly recordFileInfo: { file: string; fs: DiskStoreFs }
  /** loadAll 宽形状（协变收窄）：okIds / corruptLines 供计数读点消费（C07-4 口径）。 */
  loadAll(): DiskStoreLoadAllResult
  /** 已完结 id 全量（终局 ∪ ok；启动重放/计数的读取源——DeliveryStore 端口已收敛删除，磁盘实现保留）。 */
  loadTerminalIds(): readonly string[]
  /** 持久终局按 id 查询（幂等判重的持久兜底——子代理 chat 承诺域端口消费）。 */
  hasTerminal(id: string): boolean
}

/** 行序列化（单行 JSON + 换行）。 */
function serializeLine(line: OutboxLine): string {
  return `${JSON.stringify(line)}\n`
}

/** loadAll 返回形状（宽形状：折叠记录 + 已证实集 + 损坏行计数）。 */
export interface DiskStoreLoadAllResult {
  /** 全量记录（含已 ok / 已终局项——ok 行丢失时可重扫，不丢承诺）。 */
  records: readonly DeliveryStoreRecord[]
  /** 已证实 id 集（ok 行折叠；可丢加速索引）。 */
  okIds: readonly string[]
  /** 损坏行计数（坏 JSON / 半行 / 未知行型；上报通道）。 */
  corruptLines: number
}

// ── 生产磁盘布局契约（跨进程单一事实源：宿主写侧与扩展宿主计数读点共用）──────
//
// 磁盘投递记录的目录段 / 文件名转义是**跨进程磁盘契约**（subagent-workflow 写、
// 扩展宿主 close 计数读点读同一目录），常量单源在本文件：任何一侧自行字面量镜像
// 都会在对拍外漂移（同 id 两个文件名 = 跨进程互不可见）。

/** 磁盘投递记录目录段（`<dataDir>/delivery-records/`；磁盘态与 session 文件树分离）。 */
export const DELIVERY_RECORDS_DIRNAME = 'delivery-records'
/** 可逆转义的十六进制进制位（charCodeAt → `~<hex>`）。 */
const HEX_RADIX = 16

/**
 * sessionId/target → 投递记录文件名安全段（可逆转义：非 `[A-Za-z0-9._-]` 字符逐字
 * `~<hex>`）。虚拟 id 家族含冒号（`btw:<piSessionId>`）与路径毒字符，直拼文件名跨
 * 平台不安全；可逆转义保证不同 id 不碰撞（碰撞 = 两个 id 共享判重文件 = 跨域误吞）。
 */
export function deliveryRecordFileId(target: string): string {
  return target.replace(/[^A-Za-z0-9._-]/g, (c) => `~${c.charCodeAt(0).toString(HEX_RADIX)}`)
}

/** target → 投递记录文件全名（转义安全段 + `.jsonl` 后缀）。 */
export function deliveryRecordsFileName(target: string): string {
  return `${deliveryRecordFileId(target)}.jsonl`
}

/**
 * 未结清投递承诺计数（close 回执 `pending:N` 口径的单一实现）：
 * 子代理 −（耐久终局 ∪ ok）。送达/撤销终局由内核 ack 在终局化时写 settled 行，
 * ok 行由重放裁决命中标记完成写——只减 ok 会把已送达承诺恒计入未结清。settled-but-
 * 未落地不计入：恢复会话后由重放自动补投（at-least-once），无需用户重发。旧 ack 行
 * 折叠在终局集内（isSettledLine 两型同义）。消费方 = 扩展宿主 close 注入端口。
 */
export function countUnsettledRecords(
  all: Pick<DiskStoreLoadAllResult, 'records' | 'okIds'>,
  terminalIds: readonly string[],
): number {
  const settled = new Set<string>(all.okIds)
  for (const id of terminalIds) settled.add(id)
  return all.records.reduce((n, r) => (settled.has(r.id) ? n : n + 1), 0)
}

/**
 * 投递记录读失败错误（显式分型：读失败 ≠ 空文件）。文件存在但不可读（权限 / 瞬时 fs
 * 故障）时由 ensureLoaded 抛出——消费侧按「计数不可知（不谎报 0）」处置。
 */
export class DiskStoreReadError extends Error {
  /** 投递记录文件路径（诊断定位）。 */
  readonly file: string

  constructor(file: string, cause?: unknown) {
    super(`disk delivery store read failed: ${file}`, { cause })
    this.name = 'DiskStoreReadError'
    this.file = file
  }
}

/** 子代理行专检（r 存在性 + r.id 非空字符串 + r.payload 对象）。 */
function recordRowShapeError(r: unknown): string | undefined {
  if (typeof r !== 'object' || r === null) return 'record row missing r'
  const rid = (r as { id?: unknown }).id
  if (typeof rid !== 'string' || rid === '') return 'record row missing r.id'
  const payload = (r as { payload?: unknown }).payload
  if (typeof payload !== 'object' || payload === null) return 'record row missing r.payload'
  return undefined
}

/** 已知行型词表（词表外未知行型 = 前向兼容静默跳过，不计损坏）。 */
const KNOWN_OUTBOX_LINE_TYPES: ReadonlySet<string> = new Set(['record', 'settled', 'ack', 'discard', 'meta', 'ok'])

/**
 * 行形校验（已知行型的字段形状门；坏形行归入 corrupt 计数通道，不穿透折叠层）。
 * 返回 undefined = 形状合法（或词表外未知行型：前向兼容静默跳过）；返回字符串 =
 * 损坏原因（replayFile 的 corruptLines 计数与 assessCorruptLines 的归档分类共用
 * 同一判定，双口不分叉）。
 */
export function outboxLineShapeError(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return 'line is not an object'
  const t = (value as { t?: unknown }).t
  if (typeof t !== 'string') return 'line missing discriminator t'
  if (!KNOWN_OUTBOX_LINE_TYPES.has(t)) {
    return undefined // 未知行型：前向兼容静默跳过（不计损坏）
  }
  if (t === 'record') return recordRowShapeError((value as { r?: unknown }).r)
  const id = (value as { id?: unknown }).id
  if (typeof id !== 'string' || id === '') return `${t} row missing id`
  return undefined
}

export function createDiskDeliveryStore(deps: DiskDeliveryStoreDeps): DiskDeliveryStore {
  const { fs, dir, file, legacyFile } = deps
  const log = deps.log ?? ((message: string, err?: unknown): void => { console.warn(message, err ?? '') })
  let legacyLoaded = false

  // 全量行序重放的内存派生数据（懒加载一次；此后运行期直接维护，不重读文件）
  let loaded = false
  const records = new Map<string, DeliveryStoreRecord>()
  const terminalIds = new Set<string>()
  const discardedIds = new Set<string>()
  const okIds = new Set<string>()
  let corruptLines = 0
  let dirCreated = false

  function applyLine(line: OutboxLine): void {
    if (line.t === 'record') {
      records.set(line.r.id, line.r)
      discardedIds.delete(line.r.id) // discard 后同 id 新子代理行 = 新承诺，记录复活
      return
    }
    if (isSettledLine(line)) {
      // 旧 ack 行与新 settled 行同义折叠
      terminalIds.add(line.id)
      return
    }
    if (line.t === 'discard') {
      discardedIds.add(line.id)
      records.delete(line.id)
      return
    }
    if (line.t === 'ok') {
      // 已证实行：只填 okIds，不删子代理（重放以会话记录裁决，ok 丢失可重扫）
      okIds.add(line.id)
      return
    }
    // meta 行（历史兼容）：segments 并入记录 meta。无子代理在册的 meta 行直接丢弃。
    const record = records.get(line.id)
    if (record) {
      record.meta = { ...record.meta, segments: line.segments }
    }
  }

  /** 单文件全量行序重放（读失败显式分型上抛；坏行计数跳过）。 */
  function replayFile(path: string): void {
    let raw: string
    try {
      raw = fs.readFileSync(path, 'utf8')
    } catch (err) {
      // 读失败显式分型上抛：不缓存「已加载空态」——loaded 保持 false，下次调用重读
      //（瞬时故障自愈）；持久故障的下游形态：persist 一并失败 → 内核 persistBeforeAccept
      // 拒收；loadAll 上抛 → 计数读点按「计数不可知」处置；hasTerminal 上抛 → 调用方
      // 保守降级。旧文件读失败同口径（不静默丢历史记录 → 不误重报）。
      log(`[disk-delivery-store] read failed (propagating; not treated as empty), file=${path}`, err)
      throw new DiskStoreReadError(path, err)
    }
    let lineNumber = 0
    for (const lineText of raw.split('\n')) {
      lineNumber += 1
      const trimmed = lineText.trim()
      if (trimmed === '') continue
      let line: OutboxLine
      try {
        line = JSON.parse(trimmed) as OutboxLine
      } catch {
        // 损坏行（含崩溃写入的中途半行）跳过不炸启动——最坏多投一次，必达优先；
        // corruptLines 计数经 loadAll 暴露
        corruptLines += 1
        log(`[disk-delivery-store] corrupted line skipped, file=${path}, line=${lineNumber}`)
        continue
      }
      // 形状门：已知行型字段形状不符同归 corrupt 通道——不穿透折叠层。
      const shapeError = outboxLineShapeError(line)
      if (shapeError !== undefined) {
        corruptLines += 1
        log(`[disk-delivery-store] malformed line skipped (${shapeError}), file=${path}, line=${lineNumber}`)
        continue
      }
      applyLine(line)
    }
  }

  function ensureLoaded(): void {
    if (loaded) return
    // 旧布局兼容读：先重放旧文件、再重放当前文件——同 id 以当前文件后写为准。
    // legacyLoaded 独立标记：当前文件读失败重试时不重复计数旧文件的坏行。
    if (!legacyLoaded) {
      if (legacyFile !== undefined && fs.existsSync(legacyFile)) replayFile(legacyFile)
      legacyLoaded = true // 成功重放后才落标记（读失败下次重试，不把历史记录静默吞掉）
    }
    if (!fs.existsSync(file)) {
      loaded = true // 文件不存在 = 合法空态（从未写入），可缓存
      return
    }
    replayFile(file)
    loaded = true
  }

  function appendLine(line: OutboxLine): void {
    if (!dirCreated) {
      fs.mkdirSync(dir, { recursive: true })
      dirCreated = true
    }
    fs.appendFileSync(file, serializeLine(line))
  }

  return {
    persist(record: DeliveryStoreRecord): void {
      ensureLoaded()
      appendLine({ t: 'record', r: record })
      applyLine({ t: 'record', r: record })
    },
    ack(id: string): void {
      ensureLoaded()
      appendLine({ t: 'settled', id, at: Date.now() })
      applyLine({ t: 'settled', id, at: 0 })
    },
    loadUndelivered(): readonly DeliveryStoreRecord[] {
      ensureLoaded()
      const out: DeliveryStoreRecord[] = []
      for (const record of records.values()) {
        if (terminalIds.has(record.id) || discardedIds.has(record.id)) continue
        out.push(record)
      }
      return out
    },
    loadAll(): DiskStoreLoadAllResult {
      ensureLoaded()
      // 折叠层语义：已撤销（discard 行在册）的记录不属折叠视图——重放以本方法为
      // 裁决源，含 discarded 记录会让撤销承诺经重放直投复活出站。settled 项保留
      //（终局不蒙住裁决）。
      const folded = [...records.values()].filter((r) => !discardedIds.has(r.id))
      return {
        records: folded,
        okIds: [...okIds],
        corruptLines,
      }
    },
    loadTerminalIds(): readonly string[] {
      ensureLoaded()
      return [...terminalIds]
    },
    hasTerminal(id: string): boolean {
      ensureLoaded()
      return terminalIds.has(id)
    },
    recordFileInfo: { file, fs },
  }
}

// ─── 损坏行只读评估（[DG-3] assess 与 archive 分离；损坏行隔离器随
// 终局行族收敛退役，评估读点保留——消费方 = 扩展宿主 close 计数（损坏行是否已被
// 历史隔离覆盖）。零写副作用：不补终止符、不写侧文件、不焊接回主文件。──────────

/** 只读损坏评估结果（计数读点消费）。 */
export interface CorruptAssessInfo {
  /** 损坏行总数（含已被历史提取覆盖的——隔离过的文件坏行主体不物理截断，恒在扫描面）。 */
  readonly corruptLines: number
  /** 未被提取覆盖的损坏行数（折叠视图可能永久漏计这些行内的承诺）。 */
  readonly uncoveredLines: number
}

/** 行内 id 提取（顶层 id 优先，子代理行嵌套 r.id 兼容——两种行形的身份键）。 */
function assessedRowIdOf(row: unknown): string | undefined {
  const r = row as { t?: unknown; id?: unknown; r?: { id?: unknown } }
  if (typeof r?.id === 'string' && r.id !== '') return r.id
  if (typeof r?.r?.id === 'string' && r.r.id !== '') return r.r.id
  return undefined
}

type AssessedRowKind = 'record' | 'terminal' | 'ok' | 'other'

/** kind 行型分类：子代理 / terminal（settled·ack·discard）/ ok / other（meta 等无判重语义行型）。 */
function assessedRowKindOf(row: unknown): AssessedRowKind {
  const t = (row as { t?: unknown }).t
  if (t === 'record') return 'record'
  if (t === 'settled' || t === 'ack' || t === 'discard') return 'terminal'
  if (t === 'ok') return 'ok'
  return 'other'
}

interface AssessedValidRow { lineIndex: number; id: string; kind: AssessedRowKind }

/** 整行是否为合法 outbox 行（含词表外未知行型）：合法行不计损。 */
function isWellFormedOutboxLine(trimmed: string): boolean {
  try {
    return outboxLineShapeError(JSON.parse(trimmed)) === undefined
  } catch {
    return false
  }
}

/** 全文件合法行索引（覆盖判定的扫描面）。 */
function collectAssessValidRows(lines: readonly string[]): AssessedValidRow[] {
  const validRows: AssessedValidRow[] = []
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (trimmed === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (outboxLineShapeError(parsed) !== undefined) continue
    const id = assessedRowIdOf(parsed)
    if (id === undefined) continue
    validRows.push({ lineIndex: i, id, kind: assessedRowKindOf(parsed) })
  }
  return validRows
}

/** 焊接行续接提取的出现点收集：行内全部 `{"t":"` 位置，自右向左严格递减。 */
function collectSalvageStarts(trimmed: string): number[] {
  const starts: number[] = []
  let searchFrom = trimmed.length
  for (;;) {
    const at = trimmed.lastIndexOf('{"t":"', searchFrom - 1)
    // at <= 0 终止：无更早出现点（行首 0 处的候选不可提取——若 slice(0) 完整合法则
    // 整行已 wellFormed，不会进入坏行分支；且 fromIndex<=0 时 lastIndexOf 钳到 0，
    // 不终止会死循环）。
    if (at <= 0) break
    starts.push(at)
    searchFrom = at
  }
  return starts
}

/** 单个出现点的段解析（段区间 = [at, 右邻出现点或行尾)：相邻出现点为界逐段独立解析）。 */
function parseSalvageCandidate(trimmed: string, at: number, end: number): { id: string; kind: AssessedRowKind } | undefined {
  let row: unknown
  try {
    row = JSON.parse(trimmed.slice(at, end))
  } catch {
    return undefined
  }
  if (outboxLineShapeError(row) !== undefined) return undefined
  const id = assessedRowIdOf(row)
  if (id === undefined) return undefined
  return { id, kind: assessedRowKindOf(row) }
}

/** 单坏行的覆盖判定：行内全部完控行候选均已作为合法行在册 → covered（历史隔离焊接
 * 落盘，折叠视图完整）；任一候选不在册 → uncovered（折叠视图可能永久漏计该承诺）。 */
function corruptLineCoveredOf(trimmed: string, validRows: readonly AssessedValidRow[]): boolean {
  const starts = collectSalvageStarts(trimmed)
  let candidateSeen = false
  for (let k = 0; k < starts.length; k++) {
    const at = starts[k] as number
    const end = k === 0 ? trimmed.length : (starts[k - 1] as number)
    const parsed = parseSalvageCandidate(trimmed, at, end)
    if (parsed === undefined) continue
    candidateSeen = true
    const kind = parsed.kind
    const inRegistry = validRows.some((v) => v.id === parsed.id && (kind === 'record' ? true : v.kind === kind))
    if (!inRegistry) return false
  }
  return candidateSeen
}

/**
 * 损坏行只读评估（assess 与 archive 分离；计数读点专用）：零写副作用，只回答
 * 「损坏行是否已被提取覆盖」：覆盖 = 行内全部完控行候选已作为合法行在册（此前隔离
 * 焊接落盘，折叠视图完整）；未覆盖 = 存在既不在册、隔离通道也救不回的候选（折叠
 * 视图可能永久漏计该承诺——计数不可知）。文件无损坏行返回 undefined。读失败原样
 * 上抛（调用方按读失败同族口径归 undefined）。
 */
export function assessCorruptLines(
  fs: Pick<DiskStoreFs, 'existsSync' | 'readFileSync'>,
  file: string,
): CorruptAssessInfo | undefined {
  if (!fs.existsSync(file)) return undefined
  const raw = fs.readFileSync(file, 'utf8')
  const lines = raw.split('\n')
  const validRows = collectAssessValidRows(lines)
  let corruptLines = 0
  let uncoveredLines = 0
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (trimmed === '') continue
    if (isWellFormedOutboxLine(trimmed)) continue
    corruptLines += 1
    if (!corruptLineCoveredOf(trimmed, validRows)) uncoveredLines += 1
  }
  if (corruptLines === 0) return undefined
  return { corruptLines, uncoveredLines }
}
