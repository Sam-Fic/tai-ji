/**
 * 磁盘投递记录 —— DeliveryStore 的 runtime 半区实现（统一消息投递设计 §3.5.1 / §3.8
 * 文本行；v13.1 行型族 = 承诺 / 终局 / 已证实 / 附实四族，状态不入盘）。
 *
 * 形态：JSONL 追加文件，每行一个 JSON 对象（`t` 字段判别行型），单调累积——
 * - `{"t":"record","r":<DeliveryStoreRecord>}`：受理前写入记录（耐久承诺先于投递尝试）；
 * - `{"t":"settled","id":...,"at":...}`：终局（delivered / cancelled 同形，判重只看
 *   id）——终局行保留是判重依据（已撤销消息的防复活凭据同样在此），**单调累积、
 *   不实现清理通道**。v13.1 写侧改名（旧 `{"t":"ack"}` 退役）；读侧两型同义折叠
 *   进终局集。**终局行不蒙住重放裁决**：
 *   重放（runtime 侧 loadAll 消费方）以会话记录为准，有终局行但会话记录无凭据的
 *   记录仍补投（T9 早 ack 窗口）；
 * - `{"t":"discard","id":...}`：写点已随 v13.1 D9 失败政策统一退役（失败不再无痕
 *   移除承诺）——本行型仅由历史文件产生，读侧保留折叠进 discardedIds（旧文件兼容）；
 * - `{"t":"meta","id":...,"segments":...}`：segments 快照补记（runtime 侧撤销编排的
 *   回填通道——重启重放后撤销仍返回原始 segments）；
 * - `{"t":"ok","id":...,"at":...}`：已证实行（v13.1 新增）——重放以会话记录裁决命中
 *   后的已完成索引（省扫描用）。可丢加速索引（非第二事实源）：折叠只填 okIds、
 *   **不删 record**（否则重放无法重扫），索引丢失可重扫重建。
 *
 * 读取 = 全量行序重放（后行覆盖前行）：record 建记录 / settled·ack 进终局集 / discard
 * 进弃置集 / meta 并入记录 meta / ok 进已证实集。同 id 先 discard 后 record = 记录复活
 * （新承诺覆盖弃置）；同 id 先 settled 后 record = 判重保持（终局集不撤销——宁可误吞
 * 不误重投，与内核 store.hasTerminal 注释口径一致）。
 *
 * 目录改名兼容（v13.1 B 档）：目录 `delivery-outbox/` → `delivery-records/` 的迁移由装配
 * 方负责（rename）；rename 无法执行（跨设备失败 / 新目录已存在使 rename 跳过）时，装配
 * 方把旧文件经 `legacyFile` 传入本实现作为**只读前置层**——加载序 = 旧文件先重放、当前
 * 文件后重放（同 id 以当前文件为准），写入恒落当前文件，旧文件零改写。因此「旧目录可读
 * 一版」不依赖 rename 成功，也不存在双写。
 *
 * 本文件零 node:fs 依赖：全部 fs 操作经 DiskStoreFs 窄接口注入（内核包零 fs 知识纪律，
 * 设计 §3.5.1「两个实现在两半区适配层」）；目录与文件路径由装配方（runtime 侧）动态
 * 推导后以字符串传入。崩溃写入的中途半行由读取容错覆盖（JSON.parse 失败 warn 跳过 +
 * corruptLines 计数）——最坏丢一行 = 最坏多投一次，与「必达优先于去重」语义一致，不
 * 需要原子替换协议。损坏行计数经 loadAll().corruptLines 暴露（D4 唯一实现通道：投递
 * 记录文件自身损坏时上报不重投，design §1.5）。
 * 读失败（文件存在但不可读）显式分型上抛 DiskStoreReadError，不折叠成空结果（见
 * ensureLoaded 注释）；文件不存在 = 合法空态。旧文件读失败同口径上抛（不静默丢历史
 * 记录——静默丢会让已送达承诺重投）。
 */
import type { DeliveryStore, DeliveryStoreRecord } from './types.js'

/** fs 窄接口（注入点；生产 = node:fs 适配，测试 = 内存替身）。 */
export interface DiskStoreFs { // oe-exempt:20261017:framework:磁盘投递记录的 fs 注入端口（runtime 侧注入实现，内核零 fs 知识）
  existsSync(path: string): boolean
  mkdirSync(path: string, opts: { recursive: true }): unknown
  readFileSync(path: string, encoding: 'utf8'): string
  appendFileSync(path: string, data: string): void
}

/** 行型判别字段与记录行负载（文件格式契约，版本演进只加行型不改行义）。 */
interface RecordLine { // oe-exempt:20261017:framework:投递记录 JSONL record 行形态（版本化行族，坏行容错读）
  t: 'record'
  r: DeliveryStoreRecord
}
/**
 * 终局行（写侧恒 `t:'settled'`；读侧对历史 `t:'ack'` 行同义兼容，折叠时进终局集）。
 * 写侧改名属 B 档：方法名 DeliveryStore.ack() 不改，只改行型字面。
 */
interface SettledLine { // oe-exempt:20261017:framework:投递记录 JSONL settled 行形态（终局行，单调累积判重依据）
  t: 'settled' | 'ack'
  id: string
  /** 终局落定时间（epoch ms；诊断信息，判重不读）。 */
  at: number
}
interface DiscardLine { // oe-exempt:20261017:framework:投递记录 JSONL discard 行形态（历史文件兼容：D9 前的失败弃置终局）
  t: 'discard'
  id: string
  at: number
}
interface MetaLine { // oe-exempt:20261017:framework:投递记录 JSONL meta 行形态（撤销 segments 跨重启回填载体）
  t: 'meta'
  id: string
  segments: unknown[]
}
/** 已证实行（v13.1）：重放裁决命中的已完成索引——可丢加速索引，折叠不删 record。 */
interface OkLine { // oe-exempt:20261017:framework:投递记录 JSONL ok 行形态（会话记录裁决命中的已完成索引）
  t: 'ok'
  id: string
  at: number
}
/** 行型族（五型：record / settled·ack 同族 / discard / meta / ok）。 */
type OutboxLine = RecordLine | SettledLine | DiscardLine | MetaLine | OkLine

function isSettledLine(line: OutboxLine): line is SettledLine {
  return line.t === 'settled' || line.t === 'ack'
}

export interface DiskDeliveryStoreDeps { // oe-exempt:20261017:framework:磁盘 store 装配契约（DeliveryStore 端口的 runtime 半区实现）
  /** fs 操作面（注入；内核零 node:fs import）。 */
  fs: DiskStoreFs
  /** 投递记录目录（绝对路径，装配方动态推导；首次写入前惰性创建）。 */
  dir: string
  /** 投递记录文件（`<dir>/<sessionId 编码>.jsonl`，装配方拼装）。 */
  file: string
  /**
   * 旧布局只读前置文件（B 档目录改名的兼容读；缺省 = 无兼容层）。存在时在 `file` 之前
   * 按行序重放：旧行先折叠、当前文件后写覆盖（同 id 以当前文件为准）。**只读**——
   * 任何写入恒落 `file`，本文件不被改写；目录 rename 成功时装配方不再传入本参数。
   */
  legacyFile?: string
  /** 读取容错与写失败的留痕出口；缺省 console.warn。 */
  log?: (message: string, err?: unknown) => void
}

/** 磁盘投递记录 store：DeliveryStore 契约 + segments 补记扩展（registry 撤销回填通道）。 */
export interface DiskDeliveryStore extends DeliveryStore { // oe-exempt:20261017:framework:DeliveryStore 端口的文本投递路径磁盘实现契约
  /**
   * 隔离装配元数据（[C02-1] 只读暴露，非隔离逻辑）：记录文件路径 + 注入 fs——
   * corruptLines 隔离（侧文件归档 + 尾部半行终结）的实现在 corrupt-quarantine.ts
   * （内核包内、读侧消费方装配点应用），store 不实现隔离；本字段只把 store 已知的
   * (file, fs) 交给装配点（withCorruptLineQuarantine）。内存替身 / 无文件 store
   * 不携带本字段 → 隔离不可用 → 重放 D4 分支走保守上报降级路径。
   */
  readonly recordFileInfo: { file: string; fs: DiskStoreFs }
  /**
   * segments 快照补记（实现侧扩展，**非 DeliveryStore 端口成员**——内核不感知）：
   * 把提交侧 attachSegments 登记的原始快照追加为 meta 行，随记录跨重启存活；
   * 重放侧经 loadAll 的 record.meta.segments 取回。同 id 多次补记按行序
   * 后写覆盖先写。
   */
  attachSegments(id: string, segments: readonly unknown[]): void
}

/** 行序列化（单行 JSON + 换行；JSON.stringify 不保字段序稳定性无影响——按 t 判别）。 */
function serializeLine(line: OutboxLine): string {
  return `${JSON.stringify(line)}\n`
}

/** loadAll 返回形态（DeliveryStore 端口契约的内联形状实现侧具名化）。 */
export interface DiskStoreLoadAllResult {
  /** 全量记录（含已 ok / 已终局项——ok 行丢失时可重扫，不丢承诺）。 */
  records: readonly DeliveryStoreRecord[]
  /** 已证实 id 集（ok 行折叠；可丢加速索引）。 */
  okIds: readonly string[]
  /** 损坏行计数（坏 JSON / 半行 / 未知行型；D4 上报通道）。 */
  corruptLines: number
}

// ── 生产磁盘布局契约（跨进程单一事实源：runtime 装配方与扩展宿主消费方共用）──────
//
// 磁盘投递记录的目录段 / 文件名转义是**跨进程磁盘契约**（runtime 写、扩展宿主读——
// v13.1 D1a close 回执 pending:N 的宿主计数端口读同一目录），常量单源在本文件：
// 任何一侧自行字面量镜像都会在对拍外漂移（同 id 两个文件名 = 跨进程互不可见）。

/** 磁盘投递记录目录段（`<dataDir>/delivery-records/`；磁盘态与 session 文件树分离）。 */
export const DELIVERY_RECORDS_DIRNAME = 'delivery-records'
/** 可逆转义的十六进制进制位（charCodeAt → `~<hex>`）。 */
const HEX_RADIX = 16

/**
 * sessionId/target → 投递记录文件名安全段（可逆转义：非 `[A-Za-z0-9._-]` 字符逐字
 * `~<hex>`）。虚拟 id 家族含冒号（`btw:<piSessionId>`）与路径毒字符，直拼文件名跨平台
 * 不安全；可逆转义保证不同 id 不碰撞（碰撞 = 两个 session 共享判重文件 = 跨会话误吞）。
 */
export function deliveryRecordFileId(target: string): string {
  return target.replace(/[^A-Za-z0-9._-]/g, (c) => `~${c.charCodeAt(0).toString(HEX_RADIX)}`)
}

/** target → 投递记录文件全名（转义安全段 + `.jsonl` 后缀）。 */
export function deliveryRecordsFileName(target: string): string {
  return `${deliveryRecordFileId(target)}.jsonl`
}

/**
 * 未结清投递承诺计数（v13.1 D1a close 回执 `pending:N` 口径的单一实现）：
 * records −（耐久终局 ∪ ok）。[C07-4 口径修正] 送达/撤销终局由内核 ack 在终局化时写
 * settled 行（finalizeEntry / drain），ok 行由重放裁决命中标记完成写（正常送达路径不写 ok）
 * ——只减 ok 会把已送达承诺恒计入未结清（close 回执与归档上报对任何有历史的会话恒误
 * 报）。settled-but-未落地（早 ack 窗，T9）不计入：恢复会话后由重放自动补投
 * （at-least-once），无需用户重发。旧 ack 行折叠在终局集内（isSettledLine 两型同义），
 * 无需独立 legacy 集。消费方 = runtime countUnsettledOf 与扩展宿主 close 注入端口。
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
 * 故障）时由 ensureLoaded 抛出——判别形态与 DeliveryReclaimError 同理（进程内同包
 * 调用边界，instanceof 最简判别）。消费侧（runtime 重放）按「会话锁箱 + 上报」处置
 * （design §1.5 两介质损坏处置）。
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

/** record 行专检（r 存在性 + r.id 非空字符串 + r.payload 对象——构造期 TypeError 的两类穿透源）。 */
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
 * 行形校验（[C05-2] 已知行型的字段形状门；坏形行归入 corrupt 隔离通道，不再穿透折叠层）。
 * 返回 undefined = 形状合法（或词表外未知行型：前向兼容静默跳过——版本演进只加行型，
 * 新版本文件不能锁死旧版重放，不计损坏）；返回字符串 = 损坏原因（replayFile 的
 * corruptLines 计数与 corrupt-quarantine 的归档分类共用同一判定，双口不分叉）。
 * 形状门消除的两类穿透：① `{"t":"record"}` 缺 r / r 无 id → applyLine 读 r.id 抛
 * TypeError（构造期炸内核装配）；② `{"t":"settled"}` 缺 id → terminalIds.add(undefined)
 * 幽灵终局（hasTerminal(undefined) 恒真）。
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
      discardedIds.delete(line.r.id) // discard 后同 id 新 record 行 = 新承诺，记录复活
      return
    }
    if (isSettledLine(line)) {
      // 旧 ack 行与新 settled 行同义折叠（写侧 B 档改名，读侧两型同族）
      terminalIds.add(line.id)
      return
    }
    if (line.t === 'discard') {
      discardedIds.add(line.id)
      records.delete(line.id)
      return
    }
    if (line.t === 'ok') {
      // 已证实行：只填 okIds，**不删 record**（重放以会话记录裁决，ok 丢失可重扫）
      okIds.add(line.id)
      return
    }
    // meta 行：segments 并入记录 meta。无 record 在册的 meta 行直接丢弃不保留（此处
    // 无 else、无暂存结构）；归并恒命中由调用序保证——record 行在条目受理前已 persist
    // 落盘（耐久承诺先于投递尝试），meta 行只来自提交侧受理后的 attachSegments，恒后到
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
      // 读失败显式分型上抛（失败语义折叠修复）：不缓存「已加载空态」——loaded 保持
      // false，下次调用重读（瞬时故障自愈）；持久故障的下游形态：persist 一并失败 →
      // 内核 persistBeforeAccept 拒收（不作耐久承诺）；loadAll 上抛 → runtime 重放按
      // 会话锁箱处置（design §1.5）；hasTerminal 上抛 → safeHasTerminal 保守放行 +
      // warn（重投可见可查）。旧文件读失败同口径（不静默丢历史记录 → 不误重投）。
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
        // corruptLines 计数经 loadAll 暴露（D4 v2：隔离归档 + 完好部分重放，见
        // corrupt-quarantine.ts；隔离不可用时重放 D4 分支保守上报不重投）
        corruptLines += 1
        log(`[disk-delivery-store] corrupted line skipped, file=${path}, line=${lineNumber}`)
        continue
      }
      // [C05-2] 形状门：已知行型字段形状不符（缺 r / 缺 id 等）同归 corrupt 通道——
      // 不再穿透折叠层（此前会炸构造期或产出 id=undefined 幽灵记录/终局）。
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
    // 旧布局兼容读（B 档一版）：先重放旧文件、再重放当前文件——同 id 以当前文件后写
    // 为准。legacyLoaded 独立标记：当前文件读失败重试时不重复计数旧文件的坏行。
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
      // 写侧行型 settled（v13.1 B 档改名：方法名不改，只改行字面；读侧 ack/settled 同义）
      appendLine({ t: 'settled', id, at: Date.now() })
      applyLine({ t: 'settled', id, at: 0 })
    },
    discard(id: string): void {
      ensureLoaded()
      appendLine({ t: 'discard', id, at: Date.now() })
      applyLine({ t: 'discard', id, at: 0 })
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
    loadTerminalIds(): readonly string[] {
      ensureLoaded()
      return [...terminalIds]
    },
    hasTerminal(id: string): boolean {
      ensureLoaded()
      return terminalIds.has(id)
    },
    loadAll(): DiskStoreLoadAllResult {
      ensureLoaded()
      // 折叠层语义：已撤销（discard 行在册）的记录不属折叠视图——重放以本方法为裁决源，
      // 含 discarded 记录会让撤销承诺经重放直投复活出站（R1 违例；loadUndelivered 同谓词
      // 已滤，两读口不同源是 C03-2 门失效根因）。settled 项保留（终局不蒙住裁决，T9）。
      const folded = [...records.values()].filter((r) => !discardedIds.has(r.id))
      return {
        records: folded,
        okIds: [...okIds],
        corruptLines,
      }
    },
    markOk(id: string): void {
      ensureLoaded()
      // [C05-4③] ok 行 = 可丢加速索引（本文件头部注「丢失可重扫重建」）：写失败不上抛
      // （消费方 replayOneRecord 既有「markOk failed (non-fatal, rescannable)」非致命口径
      // 下沉到唯一写点）——索引缺失由重放重扫天然补偿，不属承诺写（persist/ack/discard
      // 保持抛错语义不变）。
      try {
        appendLine({ t: 'ok', id, at: Date.now() })
      } catch (err) {
        log(`[disk-delivery-store] ok index write failed (dispensable index, rescan compensates), file=${file}, id=${id}`, err)
      }
      applyLine({ t: 'ok', id, at: 0 })
    },
    attachSegments(id: string, segments: readonly unknown[]): void {
      ensureLoaded()
      appendLine({ t: 'meta', id, segments: [...segments] })
      applyLine({ t: 'meta', id, segments: [...segments] })
    },
    recordFileInfo: { file, fs },
  }
}
