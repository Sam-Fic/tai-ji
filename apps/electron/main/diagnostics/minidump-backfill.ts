/**
 * 启动期 minidump 自动归因回填（frontend-incremental F11 / Stage 3 观测补强）。
 *
 * 上次运行崩溃留下的 minidump（`<dataDir>/crash-dumps/pending/*.dmp`）在本次启动时
 * 单次扫描：读文件头解析 Crashpad 注解（ptype / pid / v8-oom-location / v8-oom-stack），
 * 以 `event=crash` + `minidumpSummary` 追加到 crashes/main.jsonl——把「这个 dump 是谁、
 * 为何崩」从人工开二进制提取提为条目清单可读行（render-process-gone 的 reason 字段
 * 只有粗粒度 oom/crashed，堆 OOM 的具体崩点只在 minidump crash key 里）。
 *
 * 设计边界（ADR-0190 / 启动期一次性事实扫描）：
 * - 单次启动扫描，零重试零定时器零轮询——本次解析未完整的 dump 下次启动仍会被幂等
 *   回填（幂等判据见 backfillMinidumpSummaries 注）；不做任何时间窗判断；
 * - 解析失败只 warn 不抛：回填是崩溃取证旁路，任何失败不得阻断启动（调用方 try/catch
 *   兜底 + 本模块逐文件逐 key 零抛错）；「不知道 ≠ 没打点」：读成功但注解缺席的 dump
 *   也回填仅含 file 的摘要行（dump 本体仍是归因权威）；读失败（目录占位 / 权限 / IO /
 *   非常规文件拒读）的条目是「不知道是不是 dump」，直接跳过不产行——伪造崩溃记录比
 *   漏记更有害；
 * - 半成品 dump 重试语义（P-02-1）：Crashpad 在进程死亡后异步写 pending/<uuid>.dmp，
 *   「崩溃→立即重启」窗口内会读到注解区未写全的半成品。file-only 行仍照写（登记文件
 *   名），但幂等集只收注解读全（minidumpSummary 带 ptype 或 v8OomLocation）的行——
 *   file-only 行不阻止下次启动重试，届时注解读到再 append 一条带注解的行。crash 行
 *   是追加日志，同一 dump 两条行（file-only → 带注解）是设计允许形态，带注解行为
 *   归因权威；
 * - 读前非常规文件拒开（F-05-1）：读路径 open 前先 lstat 拒非常规（FIFO/socket/dir）——
 *   无写端 FIFO 的 open/read 永久阻塞，而本扫描位于 main 启动同步段（窗口创建前），
 *   一次阻塞 = 双击图标无窗口无日志无退出，且 ADR-0190 禁判死兜底；非常规一律按读
 *   失败走（dump → skipped / journal 段 → 该段丢弃），绝不阻塞；
 * - 回执与落盘事实对齐：journal writer 的 append 是 fire-and-forget void，写失败内部
 *   best-effort 吞掉，故「写成功」以写后回读（minidumpSummary.file 在 journal 任一段
 *   在场）为准，不在调用侧数 append 次数（见 MinidumpBackfillResult）；
 * - 单文件只扫头 SCAN_WINDOW_BYTES（2MB）：Crashpad info stream 位于文件头部区，
 *   防 MB 级 dump 整文件读入内存（fs ops readHead 语义）。值撞窗口边界无法区分
 *   「真这么长」与「被窗口截断」→ 该键按缺席处理（P-02-3，走上面的半成品重试
 *   语义），截断残值不得当完整标记落盘。
 * - 权限位事实与写入边界（P-09-2）：pending dump 是 0600（仅本用户可读），回填
 *   journal crashes/main.jsonl 是 0644 且诊断导出整文件外发。注解值写入 journal 前
 *   经两道收缩（本模块的权限位取舍）：① 键 = ANNOTATION_TARGETS 已知 Crashpad
 *   注解键白名单（prod 真实 dump 键表枚举见该常量注），dump 内存区的环境变量 /
 *   会话文本（PI_TASK 等，实测真实 dump 大量存在）永不进 0644 面；② 值 =
 *   v8-oom-location 文本通道字符集白名单（排 sk-/Bearer/长 base64 秘密形态，见
 *   isAllowlistedV8OomLocationText）。因此 0644 journal 中的 minidumpSummary 注解
 *   仅 Crashpad 结构化注解、不含用户内容；设计 D6「不脱敏」只覆盖路径与会话标识，
 *   上述白名单收缩是注解值的独立写入边界。
 * - layer 判据三层（P-08-1，防非本应用 dump 伪造 TaiJi 崩溃行）：① ptype 注解在场
 *   → 按 ptype 派生；② ptype 缺席但主模块名可读 → 非 TaiJi/Electron 主模块不入账
 *   （skippedForeign 计数，不 append）——app 派生的 Node 子进程（node/fallow）dump
 *   无 ptype，曾 11/11 被伪记成 TaiJi renderer 崩溃；③ 都缺席 → 保守归 renderer +
 *   minidumpSummary.layerBasis='fallback'（弱信号显式标注）。
 *
 * fs 操作经依赖注入（缺省 node:fs 真实实现，单测注入内存 fake——纯内存零磁盘触点，
 * 不触发 test-guard/integration-fs-pool.json 登记义务）。
 */
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { join } from 'node:path'
import type { CrashJournalWriter, MinidumpSummary } from '@taiji/shared'

/** 字节换算与二进制布局常量（命名化供 no-magic-numbers 与读侧对齐）。 */
const BYTES_PER_KB = 1024
const SCAN_WINDOW_MB = 2
const MAX_VALUE_KB = 64
/** u32 字段宽度（minidump 全部长度前缀/RVA 都是 LE u32；SimpleStringDictionary 对齐宽度）。 */
const U32_BYTES = 4
/** ASCII 控制字符上界（行边界判定：前一字节 < 此值视为边界）。 */
const ASCII_CONTROL_MIN = 0x20
/** '=' 的 ASCII 码（形态 B k=v 分隔符）。 */
const ASCII_EQUALS = 0x3d

// ── minidump 二进制头部布局常量（P-08-1；对拍基准 = 20 份 prod 真实 dump 逐字段核实）──

/** MINIDUMP_HEADER 定长（Signature/Version/NumberOfStreams/StreamDirectoryRva/CheckSum/TimeDateStamp + Flags u64）。 */
const MINIDUMP_HEADER_BYTES = 32
/** 流目录单项（StreamType u32 + DataSize u32 + Rva u32）。 */
const DIRECTORY_ENTRY_BYTES = 12
/** 'MDMP' 的 LE u32（头部签名；不匹配 = 非 minidump，头部 facts 按缺席）。 */
const MINIDUMP_SIGNATURE = 0x504d444d
/** MiscInfo 流类型（MDRawMiscInfo 携带进程 OS 事实）。 */
const MISC_INFO_STREAM_TYPE = 15
/** ModuleList 流类型（首模块 = 主可执行文件，macOS Crashpad 按加载地址升序）。 */
const MODULE_LIST_STREAM_TYPE = 4
/** ProcessId 在 MDRawMiscInfo 的偏移：[SizeOfInfo u32 @0][flags1 u32 @4][ProcessId u32 @8]——
 * +4 是 flags 位掩码不是 pid（真实 dump 实测：注解 pid 与 @+8 一致、@+4 恒 0x147 掩码）。 */
const MISC_INFO_PID_OFFSET = 8
/** MINIDUMP_MODULE 定长。 */
const MINIDUMP_MODULE_BYTES = 108
/** ModuleNameRva 在 MINIDUMP_MODULE 内偏移（模块名是 MINIDUMP_STRING：u32 字节长 + UTF-16LE）。 */
const MODULE_NAME_RVA_OFFSET = 20
/** 模块名 MINIDUMP_STRING 字节长上界（全路径实测 < 200 字节；4096 压伪造越界声明）。 */
const MAX_MODULE_NAME_BYTES = 4096
/** MINIDUMP_HEADER 内字段偏移（NumberOfStreams u32 / StreamDirectoryRva u32）。 */
const HEADER_STREAMS_OFFSET = 8
const HEADER_DIR_RVA_OFFSET = 12
/** 流目录单项内 Rva 字段偏移（StreamType u32 @0 / DataSize u32 @4 / Rva u32 @8）。 */
const DIRECTORY_ENTRY_RVA_OFFSET = 8
/** UTF-16LE 码元宽度（MINIDUMP_STRING 字节长必须是它的倍数，奇数 = 畸形）。 */
const UTF16_UNIT_BYTES = 2

/** 单文件扫描窗口（Crashpad 注解区在文件头；2MB 上限防读爆）。 */
const SCAN_WINDOW_BYTES = SCAN_WINDOW_MB * BYTES_PER_KB * BYTES_PER_KB

/** 注解单值字节上限（pid/ptype/location 远小于此；超长值按下方各自字符帽截断后落盘）。 */
const MAX_VALUE_BYTES = MAX_VALUE_KB * BYTES_PER_KB

/** v8-oom-stack 只留头部摘要（完整栈在 dump 本体，条目清单行不吞 MB 级文本）。 */
export const V8_OOM_STACK_HEAD_MAX_CHARS = 240

/**
 * v8-oom-location 截断上限：Blink V8 OOM handler 写的是单行崩点描述
 * （`Reached heap limit Allocation failed - JavaScript heap out of memory` 级长度，
 * 实测真 dump < 120 字符）；512 留 4× 余量容纳地址/size 细节，同时把条目行压在小 KB 级。
 * 该字段随条目清单进 D2 统计与诊断导出，不设帽时单个 64KB 注解就能撑成巨行
 * （与 v8-oom-stack 的 240 帽同族：条目清单是摘要，全文在 dump 本体）。
 */
export const V8_OOM_LOCATION_MAX_CHARS = 512

/**
 * ptype 截断上限：Crashpad ptype 是进程类型短标签（browser / renderer /
 * gpu-process / utility / ppapi / crasher 等，最长 < 20 字符）；64 覆盖带前后缀的
 * 变体形态并把伪造超长值压回标签量级（该值直接进 minidumpSummary.ptype 与 layer 派生）。
 */
export const PTYPE_MAX_CHARS = 64

/**
 * journal 轮转段后缀（顺序 = 从新到旧）：与 crash-journal.ts rotate 的级联段位
 * （主文件 + `.1` + `.2`）一一对应，任一侧增删段位须同步本常量。
 */
const JOURNAL_SEGMENT_SUFFIXES = ['', '.1', '.2'] as const

/**
 * 读前非常规文件拒开（F-05-1）：openSync('r') / readFileSync 对无写端 FIFO（及 socket
 * 等非常规文件）永久阻塞——启动同步段内一次阻塞 = 应用无窗口启动且 ADR-0190 禁判死
 * 兜底，唯一正确形态是 open 前拒开。stat 形参化（fs.Stats 满足此形态）：lstat 在调用
 * 侧执行，本函数只做判定，测试可注入假 stat。symlink 也不放行（lstat 不跟随）：
 * pending 下出现链接形态即非 Crashpad 常规产物，按读失败走。
 */
export function assertRegularFileForRead(stat: { isFile(): boolean }, path: string): void {
  if (!stat.isFile()) {
    throw new Error(`ENOTREG: refusing to open non-regular file: ${path}`)
  }
}

/** fs 操作注入面（backfill 全部磁盘触点的闭合集合；realFs 生产实现 + 测试 fake fs 双消费方）。 */
export interface MinidumpBackfillFsOps { // oe-exempt:20261213:framework:fs 注入契约——测试侧 fake fs 是真实第二消费方，非投机抽象
  existsSync(path: string): boolean
  readdirSync(path: string): string[]
  /** 只读文件头 maxBytes 字节（扫描窗口语义，不整文件读入）。 */
  readHead(path: string, maxBytes: number): Buffer
  /** 读小文本文件（journal JSONL，≤10MB 轮转帽内）。 */
  readText(path: string): string
}

/**
 * node:fs 真实实现（生产缺省）。导出仅供测试断言真实实现的非常规拒读行为；
 * 生产消费方经 MinidumpBackfillOptions.fs 缺省取用。
 */
export const realFs: MinidumpBackfillFsOps = {
  // existsSync 只做存在性探测（stat 语义，无 open 句柄）：对 FIFO 不阻塞，不在
  // F-05-1 的拒读面上（阻塞面只在你真正 open/read 的地方）。
  existsSync: (p) => existsSync(p),
  readdirSync: (p) => readdirSync(p),
  readHead: (p, maxBytes) => {
    assertRegularFileForRead(lstatSync(p), p)
    const fd = openSync(p, 'r')
    try {
      const buf = Buffer.alloc(maxBytes)
      const read = readSync(fd, buf, 0, maxBytes, 0)
      return read === maxBytes ? buf : buf.subarray(0, read)
    } finally {
      closeSync(fd)
    }
  },
  readText: (p) => {
    assertRegularFileForRead(lstatSync(p), p)
    return readFileSync(p, 'utf8')
  },
}

export type MinidumpBackfillOptions = {
  /** minidump 待处理目录（crash-dumps/pending；不存在视为零待回填）。 */
  pendingDir: string
  /** 崩溃条目清单路径（crashes/main.jsonl；缺失视为空集——无历史回填即全量待回填）。 */
  journalPath: string
  /** 条目清单 writer（回填行经 append 落盘；fire-and-forget 契约见 shared 接口）。 */
  journal: CrashJournalWriter
  /** warn 出口（main-logger；缺席 = 静默降级，诊断旁路不放大）。 */
  logger?: { warn(message: string): void }
  /** fs 操作（缺省 node:fs；测试注入内存 fake）。 */
  fs?: MinidumpBackfillFsOps
}

/**
 * v8-oom-location 形态 B（文本回退）值白名单（P-09-1 / P-09-2）：文本通道的值无结构
 * 守卫（任一行首 k=v 都命中），是 0600 dump 内用户文本流入 0644 journal 的唯一通道，
 * 因此收紧到「已知崩点描述形态」：① 字符集（V8 OOM handler 输出实测 = 含空格的
 * 短描述如 'Reached heap limit' / 'Ineffective mark-compacts near heap limit'，
 * 预期 file:line:col / 函数名形态同在集内）；② 排除 sk-/pk- 秘密键前缀、Bearer
 * 凭据、长无空白 base64 段三形态。不合规值按缺席处理（走半成品重试语义）。
 * 形态 A（SimpleStringDictionary 结构守卫）不经此白名单：结构键值由 Crashpad 写入，
 * 真实 dump 的 OOM 崩点描述全部在形态 A 区。
 */
const V8_OOM_LOCATION_TEXT_ALLOWED = /^[A-Za-z0-9 ./_():-]+$/
const V8_OOM_LOCATION_TEXT_FORBIDDEN: ReadonlyArray<RegExp> = [
  /^s[kp][-_]/i, // sk-…/pk-… API 秘密键前缀
  /bearer[ \t]/i, // Authorization Bearer 凭据
  /[A-Za-z0-9+/]{40,}/, // ≥40 字符无空白 base64 段（编码后的秘密/凭据体）
]

/** v8-oom-location 注解键字面量（ANNOTATION_TARGETS 与形态 B 白名单共用，防漂移）。 */
const V8_OOM_LOCATION_KEY = 'v8-oom-location'

function isAllowlistedV8OomLocationText(value: string): boolean {
  if (value.length === 0 || value.length > V8_OOM_LOCATION_MAX_CHARS) return false
  if (!V8_OOM_LOCATION_TEXT_ALLOWED.test(value)) return false
  return !V8_OOM_LOCATION_TEXT_FORBIDDEN.some((re) => re.test(value))
}

/**
 * 解析 Crashpad 注解中的归因键（健壮启发式，非完整 minidump 结构解析）：
 * - 形态 A（Crashpad SimpleStringDictionary 条目实布局，F-04-1 按实布局重写）：
 *   [u32 keyLen][key][\0][pad→4 字节对齐][u32 vLen][value][\0][pad→4]——keyLen/vLen
 *   均不含 \0；vLen 前有把 key 终止符补齐到 4 字节对齐的 padding，必须跳过它再读
 *   （keyLen∉{3,7,11,15} 的键不对齐就全部读不出：ptype(5) / v8-oom-*(12/15) 曾恒空）；
 * - 形态 B（文本 k=v 回退）：行边界后的 `key=value`（Crashpad settings / 文本注解形态）。
 * 值被扫描窗口截断（声明长度越窗 / 文本值无终止符直达窗口末）→ 该键按缺席处理
 * （P-02-3：截断残值不得当完整标记落盘，走 P-02-1 重试语义）。
 * 任一形态失败/缺席 → 对应字段省略；整体失败返回空对象不抛。
 *
 * onFallback（P-07-9）：解析回退（提取异常 / v8-oom-location 文本值被白名单拒绝）
 * 的可观测出口——调用方汇总后每文件 warn 一条（不逐键刷屏）；缺席 = 静默降级。
 */
export function parseMinidumpAnnotations(
  buf: Buffer,
  onFallback?: (reason: string) => void,
): Omit<MinidumpSummary, 'file'> {
  const out: Omit<MinidumpSummary, 'file'> = {}
  if (buf.length === 0) return out
  const window = buf.length > SCAN_WINDOW_BYTES ? buf.subarray(0, SCAN_WINDOW_BYTES) : buf
  for (const target of ANNOTATION_TARGETS) {
    if (out[target.field] !== undefined) continue
    let value: string | undefined
    try {
      value = extractAnnotationValue(window, target.key, onFallback)
    } catch (err) {
      // 提取异常 = 解析回退（P-07-9）：不再静默吞掉，接 onFallback 供调用方汇总 warn。
      // 当前各提取守卫完备，此分支是防御线；异常照旧按缺席处理（半成品重试语义）。
      onFallback?.(`注解提取异常: ${messageOf(err)}`)
      value = undefined
    }
    // vLen 不含 \0，正常无尾 NUL；残尾 NUL 剥除兜底（剥后空串 = 空值省略）
    if (value !== undefined) {
      value = value.replace(/\0+$/, '')
      if (value.length === 0) value = undefined
    }
    if (value === undefined) continue
    if (target.field === 'pid') {
      const pid = Number.parseInt(value, 10)
      if (Number.isSafeInteger(pid) && pid > 0) out.pid = pid
    } else {
      out[target.field] = truncateAnnotationValue(target.field, value)
    }
  }
  return out
}

// ── minidump 头部 facts（P-08-1）：MiscInfo ProcessId + ModuleList 首模块名 ─────────

/** minidump 头部可读事实（字段缺席 = null：越窗 / 流缺席 / 结构畸形 / 非 minidump）。 */
export type MinidumpHeaderFacts = {
  /** MDRawMiscInfo.ProcessId（进程 OS pid；与注解 pid 独立的第二 pid 信号）。 */
  processId: null | number
  /** ModuleList 首模块全路径（macOS Crashpad 按加载地址升序，首模块 = 主可执行文件）。 */
  primaryModuleName: null | string
}

/**
 * 解析 minidump 二进制头（Crashpad 格式）：MINIDUMP_HEADER（签名 'MDMP'）→ 流目录 →
 * MiscInfo 流（type 15）取 ProcessId、ModuleList 流（type 4）取首模块名。只在传入
 * buffer（扫描窗口内头部）读，任一越窗 / 畸形按缺席（null），不抛。判据语义见模块
 * 头注「layer 判据三层」；ProcessId 不参与 layer 判据（pid 无法判应用归属），作
 * skipForeign 日志的对照信号与对拍验证出口。
 */
export function parseMinidumpHeaderFacts(buf: Buffer): MinidumpHeaderFacts {
  const facts: MinidumpHeaderFacts = { processId: null, primaryModuleName: null }
  if (buf.length < MINIDUMP_HEADER_BYTES) return facts
  if (buf.readUInt32LE(0) !== MINIDUMP_SIGNATURE) return facts
  const numberOfStreams = buf.readUInt32LE(HEADER_STREAMS_OFFSET)
  const dirRva = buf.readUInt32LE(HEADER_DIR_RVA_OFFSET)
  for (let i = 0; i < numberOfStreams; i++) {
    const at = dirRva + i * DIRECTORY_ENTRY_BYTES
    if (at + DIRECTORY_ENTRY_BYTES > buf.length) break
    const streamType = buf.readUInt32LE(at)
    const rva = buf.readUInt32LE(at + DIRECTORY_ENTRY_RVA_OFFSET)
    if (streamType === MISC_INFO_STREAM_TYPE && facts.processId === null) {
      if (rva + MISC_INFO_PID_OFFSET + U32_BYTES <= buf.length) {
        const pid = buf.readUInt32LE(rva + MISC_INFO_PID_OFFSET)
        if (pid > 0) facts.processId = pid
      }
    } else if (streamType === MODULE_LIST_STREAM_TYPE && facts.primaryModuleName === null) {
      facts.primaryModuleName = readFirstModuleName(buf, rva)
    }
  }
  return facts
}

/**
 * 本应用主模块判定：全路径含 taiji/electron（大小写不敏感，覆盖 TaiJi.app / 太极
 * Helper 路径 / Electron.app 及 dev 变体）。prod 实测：本应用 dump 首模块 =
 * `/Applications/TaiJi.app/…/TaiJi`（browser）或 `/Applications/TaiJi.app/…/太极
 * Helper (Renderer)`；app 派生 Node 子进程 = `…/bin/node` 或 `…/fallow`——不含标记
 * 词 → 非本应用，不入账（P-08-1）。
 */
export function isOwnPrimaryModule(modulePath: string): boolean {
  const lower = modulePath.toLowerCase()
  return lower.includes('taiji') || lower.includes('electron')
}

/** ModuleList（type 4）首模块名：u32 模块数 + MINIDUMP_MODULE[0].ModuleNameRva →
 * MINIDUMP_STRING（u32 字节长 + UTF-16LE，长度不含终止符）。任一越窗 / 畸形 → null。 */
function readFirstModuleName(buf: Buffer, listRva: number): null | string {
  if (listRva + U32_BYTES + MINIDUMP_MODULE_BYTES > buf.length) return null
  const nameRva = buf.readUInt32LE(listRva + U32_BYTES + MODULE_NAME_RVA_OFFSET)
  if (nameRva + U32_BYTES > buf.length) return null
  const byteLen = buf.readUInt32LE(nameRva)
  if (byteLen === 0 || byteLen % UTF16_UNIT_BYTES !== 0 || byteLen > MAX_MODULE_NAME_BYTES) return null
  const start = nameRva + U32_BYTES
  if (start + byteLen > buf.length) return null
  return buf.toString('utf16le', start, start + byteLen)
}

/**
 * 字符串注解逐字段字符帽（所有进条目清单的注解值都有上界：journal 单行是摘要形态，
 * 完整取证在 dump 本体——字段间策略不对称会让超长值原样落成巨行）。
 */
function truncateAnnotationValue(
  field: Exclude<MinidumpSummaryField, 'pid'>,
  value: string,
): string {
  switch (field) {
    case 'ptype':
      return value.slice(0, PTYPE_MAX_CHARS)
    case 'v8OomLocation':
      return value.slice(0, V8_OOM_LOCATION_MAX_CHARS)
    case 'v8OomStackHead':
      return value.slice(0, V8_OOM_STACK_HEAD_MAX_CHARS)
  }
}

// layerBasis 不在字段集：它是回填侧派生标注（layer 判据③），不是从 dump 注解解析的值
 type MinidumpSummaryField = Exclude<keyof MinidumpSummary, 'file' | 'layerBasis'>

const ANNOTATION_TARGETS: ReadonlyArray<{ key: string; field: MinidumpSummaryField }> = [
  { key: 'ptype', field: 'ptype' },
  { key: 'pid', field: 'pid' },
  { key: V8_OOM_LOCATION_KEY, field: 'v8OomLocation' },
  { key: 'v8-oom-stack', field: 'v8OomStackHead' },
]

/**
 * 形态 B 目标键即键白名单（P-09-1）：提取只认上表 4 个已知 Crashpad 注解键，dump
 * 内存区其它任何 k=v 文本（环境变量 PI_TASK/TAIJI_*、会话内容等——prod 真实 dump
 * 实测大量存在）永不提取。真实 dump 的结构化注解键表（20 份 prod dump 枚举，2026-12
 * 只读扫描）：通用产品注解 `_productName/_version/plat/prod/ver`；Electron 注解
 * `ptype/pid/process_type/osarch/platform/chrome-trace-id`；V8 OOM 族
 * `v8-oom-location`/`v8-oom-stack`/`v8-oom-*`（≈40 个数值键）与 `electron.v8-oom.*`；
 * renderer 杂项 `devtools_present`、`discardable-memory-*`、`max_idle_tasks`、
 * `renderer_foreground`、`v8_isolate_address`、`num-experiments` 等。归因只需上表 4 键，
 * 其余键不入提取表（不做推测性扩面）；auser/alink 等键未见本机 macOS dump（Windows
 * Crashpad 专有），不登记。
 */

/** 形态 A 优先（前缀长度 + null 终止 + 对齐的结构守卫最强），未命中再试形态 B。 */
function extractAnnotationValue(
  window: Buffer,
  key: string,
  onFallback?: (reason: string) => void,
): string | undefined {
  const structured = extractPrefixedValue(window, key)
  if (structured !== undefined) return structured
  const text = extractTextKeyValue(window, key)
  if (text !== undefined && key === V8_OOM_LOCATION_KEY && !isAllowlistedV8OomLocationText(text)) {
    // P-09-1：文本通道值不合规 → 按缺席处理（半成品重试语义），且回退可观测（P-07-9）
    onFallback?.(`v8-oom-location 文本值不合白名单（字符集/秘密形态），按缺席`)
    return undefined
  }
  return text
}

/**
 * 形态 A：[u32 keyLen][key][\0][pad→4][u32 vLen][value]（Crashpad SimpleStringDictionary
 * 实布局；对拍基准 = prune-attacks p04-1 真值解码器，prod 真实 dump 逐字节核实）。
 * 守卫压误报（'pid' 等 3 字节键在二进制区大量碰撞）：前缀 keyLen 精确等于键字节长
 * （key_size 不含 \0，无 ±1 容差——容差会让对齐后的 vLen 读撞上相邻条目字节）、
 * key 后紧跟 \0、对齐后的 vLen 与 value 都在窗口剩余范围内；vLen 越窗 = 窗口截断
 * → 该键缺席（P-02-3）。
 */
function extractPrefixedValue(window: Buffer, key: string): string | undefined {
  const keyBuf = Buffer.from(key, 'utf8')
  let from = 0
  while (from <= window.length - keyBuf.length) {
    const at = window.indexOf(keyBuf, from)
    if (at < 0) return undefined
    from = at + 1
    if (at < U32_BYTES) continue
    if (window.readUInt32LE(at - U32_BYTES) !== keyBuf.length) continue
    if (window[at + keyBuf.length] !== 0) continue
    const afterKey = at + keyBuf.length + 1
    // key 终止符补齐到 4 字节对齐后才是 vLen（F-04-1 的事故点：曾按 at+keyLen+1 直读）
    const valueLenAt = afterKey + ((U32_BYTES - (afterKey % U32_BYTES)) % U32_BYTES)
    if (valueLenAt + U32_BYTES > window.length) continue
    const valueLen = window.readUInt32LE(valueLenAt)
    if (valueLen <= 0 || valueLen > MAX_VALUE_BYTES) continue
    if (valueLenAt + U32_BYTES + valueLen > window.length) continue
    return window.toString('utf8', valueLenAt + U32_BYTES, valueLenAt + U32_BYTES + valueLen)
  }
  return undefined
}

/**
 * 形态 B：行边界（文件头 / 控制字符）后的 `key=value`，值读到下一控制字符。
 * 前边界守卫（前一字节 < 0x20 或文件头）压子串误报。值无控制字符终止、直达窗口
 * 末尾 → 缺席（P-02-3：无声明长度，无法区分「真这么长」与「被窗口截断」，不写
 * 截断残值）。
 */
function extractTextKeyValue(window: Buffer, key: string): string | undefined {
  const keyBuf = Buffer.from(key, 'utf8')
  let from = 0
  while (from <= window.length - keyBuf.length) {
    const at = window.indexOf(keyBuf, from)
    if (at < 0) return undefined
    from = at + 1
    if (at > 0 && window[at - 1] >= ASCII_CONTROL_MIN) continue
    const eq = at + keyBuf.length
    if (eq >= window.length || window[eq] !== ASCII_EQUALS) continue
    let end = eq + 1
    while (end < window.length && window[end] >= ASCII_CONTROL_MIN) end += 1
    if (end === eq + 1) continue
    if (end === window.length) continue
    return window.toString('utf8', eq + 1, end)
  }
  return undefined
}

/**
 * 回填回执（与落盘事实对齐）。四个计数互斥且覆盖全部候选 dump：
 * appended + skipped + skippedForeign + failed + 幂等跳过数 = pending 下 .dmp 条目总数。
 */
export type MinidumpBackfillResult = {
  /** 已 append 且写后回读在 journal 任一段命中 minidumpSummary.file 的条数（真落盘；不限注解完整性）。 */
  appended: number
  /** 读取失败被跳过的条目数（非常规文件拒读 / EISDIR 目录 / EACCES / IO——不产伪造崩溃行）。 */
  skipped: number
  /** 主模块可判非本应用（不含 taiji/electron）不入账的条数（P-08-1：app 派生 Node 子进程 dump 不伪记成 TaiJi 崩溃）。 */
  skippedForeign: number
  /** 已调用 append 但回读命中不到的条数（journal 不可写 / crashes 目录被占位 / 磁盘故障）。 */
  failed: number
}

/** 空回执（无候选 dump / 扫描级失败共用：零 append 零跳过零失败）。 */
function zeroBackfillResult(): MinidumpBackfillResult {
  return { appended: 0, skipped: 0, skippedForeign: 0, failed: 0 }
}

/**
 * 启动回填：扫描 pendingDir 下 .dmp，跳过 journal 已完整回填的文件名（幂等判据 =
 * journal 行的 minidumpSummary 带 ptype 或 v8OomLocation，P-02-1——file-only 行是半成品
 * dump 的登记，不阻止下次启动重试，重试语义见模块头注），逐个解析注解并 append
 * `event=crash` 摘要行，返回 appended / skipped / failed 回执。
 *
 * 零抛错契约：目录不存在 / 扫描失败 / 单文件读失败都不抛（扫描级失败 warn 后空回执）。
 * 写成功判定 = 写后回读（append 契约是 fire-and-forget void，吞错的写失败只有回读能
 * 看见）；回读集合不限注解完整性——file-only 行落盘也算写成功。
 */
export function backfillMinidumpSummaries(opts: MinidumpBackfillOptions): MinidumpBackfillResult {
  const fs = opts.fs ?? realFs
  const logger = opts.logger
  let dumpNames: string[]
  try {
    if (!fs.existsSync(opts.pendingDir)) return zeroBackfillResult()
    dumpNames = fs.readdirSync(opts.pendingDir).filter((name) => name.endsWith('.dmp'))
  } catch (err) {
    logger?.warn(`[minidump-backfill] scan failed: ${messageOf(err)}`)
    return zeroBackfillResult()
  }
  if (dumpNames.length === 0) return zeroBackfillResult()
  const alreadyBackfilled = readJournalDumpFiles(fs, opts.journalPath, true)
  let skipped = 0
  let skippedForeign = 0
  const appendAttempts: string[] = []
  for (const name of dumpNames) {
    if (alreadyBackfilled.has(name)) continue
    let headBuf: Buffer
    try {
      headBuf = fs.readHead(join(opts.pendingDir, name), SCAN_WINDOW_BYTES)
    } catch (err) {
      // 读失败 = 无法证明这是可读 dump（非常规文件拒读 / 目录占位 EISDIR / 权限 / IO）：
      // 跳过且不 append。只有「读成功但注解缺席」才是真实 dump 的 file-only 摘要行
      // （不知道 ≠ 没打点），把读失败也当空注解会凭空制造崩溃记录。
      logger?.warn(`[minidump-backfill] read failed, entry skipped: ${name}: ${messageOf(err)}`)
      skipped += 1
      continue
    }
    // 解析回退可观测（P-07-9）：每文件汇总一条 warn（不逐键刷屏——多键回退只记首因）
    let fallbackReason: string | undefined
    const annotations = parseMinidumpAnnotations(headBuf, (reason) => {
      if (fallbackReason === undefined) fallbackReason = reason
    })
    if (fallbackReason !== undefined) {
      logger?.warn(`[minidump-backfill] ${name} 注解解析回退（${fallbackReason}）`)
    }
    const header = parseMinidumpHeaderFacts(headBuf)
    // layer 判据三层（P-08-1，优先序从强到弱）：① ptype 注解（Crashpad 亲写）；
    // ② 主模块名（OS 加载事实）——只用于排除非本应用 dump（app 派生 Node 子进程
    // node/fallow 无 ptype，不排除就伪记成 TaiJi renderer 崩溃）；③ 都缺席保守归
    // renderer（保留历史降级）+ layerBasis='fallback' 显式标注弱信号。
    let layer: 'main' | 'renderer'
    let layerBasis: 'fallback' | undefined
    if (annotations.ptype !== undefined) {
      layer = annotations.ptype === 'browser' ? 'main' : 'renderer'
    } else if (header.primaryModuleName !== null) {
      if (!isOwnPrimaryModule(header.primaryModuleName)) {
        logger?.warn(
          `[minidump-backfill] foreign dump skipped (primary module ${header.primaryModuleName}`
            + `${header.processId !== null ? `, pid ${header.processId}` : ''}): ${name}`,
        )
        skippedForeign += 1
        continue
      }
      layer = 'renderer'
    } else {
      layer = 'renderer'
      layerBasis = 'fallback'
    }
    // reason 是归因原因闭集（登记 CRASH_JOURNAL_KNOWN_REASONS）：oom = V8 OOM 崩点注解
    // 在场，minidump = 其余二进制崩溃。ptype 是进程类型维度，原值只进
    // minidumpSummary.ptype（layer 已由其派生），不塞进 reason 污染归因统计。
    const reason = annotations.v8OomLocation ? 'oom' : 'minidump'
    opts.journal.append({
      layer,
      event: 'crash',
      reason,
      minidumpSummary: {
        file: name,
        ...annotations,
        ...(layerBasis !== undefined ? { layerBasis } : {}),
      },
    })
    appendAttempts.push(name)
  }
  if (appendAttempts.length === 0) return { appended: 0, skipped, skippedForeign, failed: 0 }
  // 写后回读校验（ADR-0097 拉为主）：append 无返回值，写失败被 writer best-effort 吞掉；
  // 只有「file 在 journal 任一段在场」才算真落盘，回执不得与磁盘事实相反（集合不限
  // 注解完整性——file-only 行落盘也算写成功，与幂等判据是两个问题）。
  const persisted = readJournalDumpFiles(fs, opts.journalPath, false)
  const appended = appendAttempts.filter((name) => persisted.has(name)).length
  return { appended, skipped, skippedForeign, failed: appendAttempts.length - appended }
}

/**
 * 回填完整性判据（P-02-1）：minidumpSummary 带 ptype 或 v8OomLocation = 注解读全的
 * 「已完整回填」行；仅 file 的行 = 半成品 dump（Crashpad 异步写中）的登记，不算——
 * 幂等集不收，下次启动重试（重试语义见模块头注）。回填侧行形状（append 前的
 * annotations 展开进 minidumpSummary）与本判据天然对称，无需分支。
 */
function isFullyAttributedSummary(
  summary: { ptype?: unknown; v8OomLocation?: unknown },
): boolean {
  return (
    (typeof summary.ptype === 'string' && summary.ptype.length > 0) ||
    (typeof summary.v8OomLocation === 'string' && summary.v8OomLocation.length > 0)
  )
}

/**
 * journal 内 minidumpSummary 登记的文件名集合。completeOnly=true 只收「已完整回填」行
 * （幂等跳过依据，P-02-1）；false 收全部带 file 的行（append 写后回读校验依据，与
 * 完整性无关）。按轮转段序读全三段（主文件 + `.1` + `.2`）：只读主文件时，任一轮转
 * 都会把旧段的 minidumpSummary.file 记录搬出读面，而 pending 目录里的 dump 无删除/
 * 标记通道 → 每轮轮转都把存量 dump 重放一遍（行数增长又加速下次轮转，正反馈）。
 * journal 缺失 = 空集（首启全量回填）；单行损坏跳过（崩溃瞬间断行合法，JSONL 容忍）；
 * 单段读取失败（含非常规文件拒读）只丢该段——最坏代价是重放一条，本次 append 行
 * 自带 minidumpSummary.file，下次启动恢复幂等。
 */
function readJournalDumpFiles(
  fs: MinidumpBackfillFsOps,
  journalPath: string,
  completeOnly: boolean,
): Set<string> {
  const names = new Set<string>()
  for (const suffix of JOURNAL_SEGMENT_SUFFIXES) {
    const segmentPath = journalPath + suffix
    let text: string
    try {
      if (!fs.existsSync(segmentPath)) continue
      text = fs.readText(segmentPath)
    } catch {
      continue
    }
    for (const line of text.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        continue
      }
      if (typeof parsed !== 'object' || parsed === null) continue
      const summary = (
        parsed as { minidumpSummary?: { file?: unknown; ptype?: unknown; v8OomLocation?: unknown } }
      ).minidumpSummary
      if (typeof summary !== 'object' || summary === null) continue
      const file = summary.file
      if (typeof file === 'string' && file.length > 0) {
        if (!completeOnly || isFullyAttributedSummary(summary)) names.add(file)
      }
    }
  }
  return names
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
