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
 * - 单次启动扫描，零重试零定时器零轮询——未入账 dump 的再回填只由「下次启动」事件驱动，
 *   且受两档幂等门约束（见下半成品重试语义）；不做任何时间窗判断；
 * - 半成品 dump 重试语义（P-02-1 / R3 两档幂等）：Crashpad 在进程死亡后异步写
 *   pending/<uuid>.dmp，「崩溃→立即重启」窗口内会读到注解区未写全的半成品。幂等集
 *   分两档：① 注解读全（minidumpSummary 带 ptype 或 v8OomLocation）的完整行永不
 *   重填；② file-only 行允许重试，但重试以 dump 文件实际变化为前提——file-only 行
 *   携带 dumpFingerprint（size+mtime 指纹），指纹不变则跳过：解析是 buffer 的纯函数，
 *   文件未变重试必然产出同形行，「本应用主模块 + 注解真缺席」的合法 dump 不再每次
 *   启动 +1 行无上界。指纹选型理由：mtime 与回填时刻的时钟序比较是间接推断（跨源
 *   对时，且 mtime 被触碰即误重试），指纹直接回答「文件变了吗」这一唯一决定重试
 *   价值的问题。crash 行是追加日志，同一 dump 两条行（file-only → 带注解）是设计
 *   允许形态，带注解行为归因权威；
 * - 读前非常规文件拒开（F-05-1 / R4 单步原子原语，先例 = runtime tail-reader-file
 *   withRegularFileFd）：FIFO 的阻塞点在 open 本身（POSIX：O_RDONLY 打开无写端 FIFO
 *   直到写端出现才返回），「lstat 前置」对 lstat→open 窗口内被置换成无写端 FIFO 的
 *   路径不设防——正确形态是 O_RDONLY|O_NONBLOCK 打开（该 open 立即返回）后 fstat
 *   复核文件类型，非常规关 fd 按读失败走（dump → skipped / journal 段 → 该段丢弃），
 *   常规文件从已验证的 fd 读（后续 read 钉定在该 inode 上，路径级置换不再可达）。
 *   Windows 无 O_NONBLOCK 语义，回退 lstat 前置守卫（平台分支；Crashpad 在 Windows
 *   侧不产 FIFO 形态 pending 文件）。任何路径绝不阻塞启动同步段（窗口创建前）；
 * - 回执与落盘事实对齐：journal writer 的 append 是 fire-and-forget void，写失败内部
 *   best-effort 吞掉，故「写成功」以写后回读（minidumpSummary.file 在 journal 任一段
 *   在场）为准，不在调用侧数 append 次数（见 MinidumpBackfillResult）；
 * - 单文件只扫头 SCAN_WINDOW_BYTES（2MB）：Crashpad info stream 位于文件头部区，
 *   防 MB 级 dump 整文件读入内存（fs ops readHead 语义）。值撞窗口边界无法区分
 *   「真这么长」与「被窗口截断」→ 该键按缺席处理（P-02-3，走上面的半成品重试
 *   语义），截断残值不得当完整标记落盘。
 * - 解析失败只 warn 不抛：回填是崩溃取证旁路，任何失败不得阻断启动（调用方 try/catch
 *   兜底 + 本模块逐文件逐 key 零抛错）；「不知道 ≠ 没打点」：读成功、归属可判（判据①
 *   /②，见 layer 判据条）但注解缺席的 dump 回填仅含 file 的摘要行（dump 本体仍是归因
 *   权威）；读失败（非常规文件拒读 / 目录占位 / 权限 / IO）与归属未判（判据③，R5）
 *   的条目直接跳过不产行——伪造崩溃记录比漏记更有害；
 * - 权限位事实与写入边界（P-09-2）：pending dump 是 0600（仅本用户可读），回填
 *   journal crashes/main.jsonl 是 0644 且诊断导出整文件外发。注解值写入 journal 前
 *   经两道收缩（本模块的权限位取舍）：① 键 = ANNOTATION_TARGETS 已知 Crashpad
 *   注解键白名单（prod 真实 dump 键表枚举见该常量注），dump 内存区的环境变量 /
 *   会话文本（PI_TASK 等，实测真实 dump 大量存在）永不进 0644 面；② 值 =
 *   v8-oom-location 文本通道字符集白名单（排 sk-/Bearer/长 base64 秘密形态，见
 *   isAllowlistedV8OomLocationText）。因此 0644 journal 中的 minidumpSummary 注解
 *   仅 Crashpad 结构化注解、不含用户内容；设计 D6「不脱敏」只覆盖路径与会话标识，
 *   上述白名单收缩是注解值的独立写入边界。
 * - layer 判据（P-08-1 / R7 词表 / R5 保守降级删除）：① ptype 注解在场 → 按
 *   PTYPE_TO_LAYER 派生 MinidumpLayer（browser→main / renderer→renderer /
 *   gpu-process→gpu / utility→utility / 其他→unknown——二值收窄曾把 GPU/utility
 *   进程崩溃全记成 renderer，D2 按 layer 统计归因错配）；② ptype 缺席但主模块名可读
 *   → 非 TaiJi/Electron 主模块不入账（skippedForeign 计数，不 append）——app 派生
 *   Node 子进程（node/fallow）dump 无 ptype，曾 11/11 被伪记成 TaiJi renderer 崩溃；
 *   ③ ptype 与主模块名都读不到（含 ModuleList RVA 越 2MB 扫描窗的大 dump、非
 *   minidump 垃圾文件）→ 归属未定，不入账（skippedUnresolved 计数 + 回执列出文件名
 *   + warn 标注 layerBasis unknown）——「保守归 renderer」降级已删除，它正是 R5 的
 *   问题本体（伪造归属比漏记更有害）。只有①或②可判才 append crash 行；
 * - 权限位事实与写入边界（P-09-2）：pending dump 是 0600（仅本用户可读），回填
 *
 * fs 操作经依赖注入（缺省 node:fs 真实实现，单测注入内存 fake——纯内存零磁盘触点，
 * 不触发 test-guard/integration-fs-pool.json 登记义务）。
 */
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from 'node:fs'
import { join } from 'node:path'
import type { CrashJournalWriter, MinidumpLayer, MinidumpSummary } from '@taiji/shared'

/** 字节换算与二进制布局常量（命名化供 no-magic-numbers 与读侧对齐）。 */
const BYTES_PER_KB = 1024
const BYTES_PER_MB = BYTES_PER_KB * BYTES_PER_KB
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

/** journal fd 读的块大小（readText 逐块读至 EOF；块大小对行为无影响，取 IO 友好量级）。 */
const JOURNAL_READ_CHUNK_MB = 1
const JOURNAL_READ_CHUNK_BYTES = JOURNAL_READ_CHUNK_MB * BYTES_PER_MB
/** journal 单段读取上界（轮转帽 10MB 的 6× 余量；防御性封顶，防病态持续增长文件把启动同步段变成无限读）。 */
const JOURNAL_READ_CAP_MB = 64
const JOURNAL_MAX_READ_BYTES = JOURNAL_READ_CAP_MB * BYTES_PER_MB

/**
 * 非常规文件拒读的错误面（F-05-1）：无写端 FIFO（及 socket 等非常规文件）的 open/read
 * 永久阻塞——启动同步段内一次阻塞 = 应用无窗口启动且 ADR-0190 禁判死兜底。R4 后阻塞
 * 防护本体在 openVerifiedRegularFd（O_NONBLOCK + fstat），本函数只保留两处职责：
 * win32 分支的前置守卫 + 统一 ENOTREG 错误面（fstat 拒读同形）。stat 形参化
 * （fs.Stats 满足此形态）：lstat 在调用侧执行，本函数只做判定，测试可注入假 stat。
 * symlink 也不放行（lstat 不跟随）：pending 下出现链接形态即非 Crashpad 常规产物，
 * 按读失败走。
 */
export function assertRegularFileForRead(stat: { isFile(): boolean }, path: string): void {
  if (!stat.isFile()) {
    throw new Error(`ENOTREG: refusing to open non-regular file: ${path}`)
  }
}

/**
 * node:fs 文件读取原语注入面（R4 测试 seam）：realFs 的 open→fstat→read 链闭合在这
 * 5 个原语上。形态 = node:fs 同名函数的窄化签名（fs.Stats 满足 isFile 形态、fd 是
 * number），生产实现直接绑 node:fs；单测注入 fake（openSync 返回假 fd、fstatSync
 * 报 FIFO）验证 stat→open 窗口置换守卫，零真实磁盘触点。
 */
export interface MinidumpFileReadPrimitives { // oe-exempt:20261213:framework:open/fstat 原语注入契约——测试侧 fake 是真实第二消费方
  lstatSync(path: string): { isFile(): boolean }
  openSync(path: string, flags: number): number
  fstatSync(fd: number): { isFile(): boolean }
  readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number | null): number
  closeSync(fd: number): void
}

/** node:fs 生产实现（readRegularFileHead / readRegularFileText 缺省消费）。 */
const nodeFsReadPrimitives: MinidumpFileReadPrimitives = {
  lstatSync: (p) => lstatSync(p),
  openSync: (p, flags) => openSync(p, flags),
  fstatSync: (fd) => fstatSync(fd),
  readSync: (fd, buffer, offset, length, position) => readSync(fd, buffer, offset, length, position),
  closeSync: (fd) => closeSync(fd),
}

/**
 * 非常规文件拒开（F-05-1 / R4 单步原子原语）：非 win32 用 O_RDONLY|O_NONBLOCK 打开
 * 后 fstat 复核真实文件类型——FIFO 的阻塞点在 open 本身（POSIX：O_RDONLY 打开无写端
 * FIFO 直到写端出现才返回），「lstat 前置」对 lstat→open 窗口内被置换成无写端 FIFO
 * 的路径不设防；O_NONBLOCK 使该 open 立即返回，fstat 在已打开的 fd 上判定，非常规
 * 文件关 fd 抛 ENOTREG（与前置守卫同形错误面，调用方统一按读失败走），常规文件返回
 * 已验证的 fd（后续 read 钉定在该 inode 上，路径级置换不再可达，因此不做 lstat→open
 * inode 对账——fd 读取本身免疫路径置换，类型复核是唯一必要检查）。win32：O_NONBLOCK
 * 无语义（libuv 忽略该标志），回退 lstat 前置守卫——残留 lstat→open 置换窗（Windows
 * 命名管道经 fs.open 的阻塞面与 POSIX FIFO 不同族，且 Crashpad 在 Windows 侧不产
 * FIFO 形态 pending 文件）；平台分支形态同仓内 process.platform !== 'win32' 先例。
 */
function openVerifiedRegularFd(path: string, primitives: MinidumpFileReadPrimitives): number {
  if (process.platform !== 'win32') {
    const fd = primitives.openSync(path, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK)
    try {
      if (!primitives.fstatSync(fd).isFile()) {
        throw new Error(`ENOTREG: refusing to read non-regular file (fstat after open): ${path}`)
      }
      return fd
    } catch (err) {
      primitives.closeSync(fd)
      throw err
    }
  }
  assertRegularFileForRead(primitives.lstatSync(path), path)
  return primitives.openSync(path, fsConstants.O_RDONLY)
}

/**
 * 只读文件头 maxBytes 字节（扫描窗口语义，不整文件读入；常规文件守卫见
 * openVerifiedRegularFd）。原语形参化供测试注入（缺省 node:fs）。
 */
export function readRegularFileHead(
  path: string,
  maxBytes: number,
  primitives: MinidumpFileReadPrimitives = nodeFsReadPrimitives,
): Buffer {
  const fd = openVerifiedRegularFd(path, primitives)
  try {
    const buf = Buffer.alloc(maxBytes)
    const read = primitives.readSync(fd, buf, 0, maxBytes, 0)
    return read === maxBytes ? buf : buf.subarray(0, read)
  } finally {
    primitives.closeSync(fd)
  }
}

/**
 * 读小文本文件（journal JSONL，≤10MB 轮转帽内）逐块读至 EOF；超过 JOURNAL_MAX_READ_BYTES
 * 抛错（防御性封顶：病态持续增长文件不得把启动同步段变成无限读）。原语形参化供测试注入。
 */
export function readRegularFileText(
  path: string,
  primitives: MinidumpFileReadPrimitives = nodeFsReadPrimitives,
): string {
  const fd = openVerifiedRegularFd(path, primitives)
  try {
    const chunks: Buffer[] = []
    let total = 0
    const chunk = Buffer.alloc(JOURNAL_READ_CHUNK_BYTES)
    for (;;) {
      const read = primitives.readSync(fd, chunk, 0, chunk.length, null)
      if (read <= 0) break
      total += read
      if (total > JOURNAL_MAX_READ_BYTES) {
        throw new Error(`E2BIG: journal read exceeded ${JOURNAL_MAX_READ_BYTES} bytes: ${path}`)
      }
      chunks.push(Buffer.from(chunk.subarray(0, read)))
    }
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    primitives.closeSync(fd)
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
  /**
   * dump 文件 stat（R3 指纹源：size+mtimeMs）；缺席/失败返回 undefined——指纹不可得
   * 按可重试走（不因指纹基建故障扩大跳过面）。
   */
  statFile(path: string): MinidumpStatFacts | undefined
}

/** dump 文件指纹源（R3：size+mtime 指纹的原始事实）。 */
export type MinidumpStatFacts = { size: number; mtimeMs: number }

/**
 * node:fs 真实实现（生产缺省）。导出仅供测试断言真实实现的非常规拒读行为；
 * 生产消费方经 MinidumpBackfillOptions.fs 缺省取用。
 */
export const realFs: MinidumpBackfillFsOps = {
  // existsSync 只做存在性探测（stat 语义，无 open 句柄）：对 FIFO 不阻塞，不在
  // F-05-1 的拒读面上（阻塞面只在你真正 open/read 的地方）。
  existsSync: (p) => existsSync(p),
  readdirSync: (p) => readdirSync(p),
  readHead: (p, maxBytes) => readRegularFileHead(p, maxBytes),
  readText: (p) => readRegularFileText(p),
  // 指纹源（R3）：lstat 不跟随 symlink（pending 侧链接形态即非 Crashpad 产物）；
  // stat 对 FIFO/目录不阻塞，失败（ENOENT 等）返回 undefined。
  statFile: (p) => {
    try {
      const st = lstatSync(p)
      return { size: st.size, mtimeMs: st.mtimeMs }
    } catch {
      return undefined
    }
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

/** minidump 头部可读事实（字段缺席 = null：越窗 / 流缺席 / 结构畸形 / 非 minidump）。
 *  非导出：仅本文件消费（parseMinidumpHeaderFacts 返回值经结构推断对外可见，全仓无直接引用）。 */
type MinidumpHeaderFacts = {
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

/**
 * Crashpad ptype → minidump 行 layer 映射表（R7 五值词表的唯一执行点，词表登记见
 * shared MinidumpLayer / MinidumpSummary 注）。gpu-process / utility 之外的无词表值
 * （ppapi / crasher 等）→ unknown：二值收窄曾把它们全记成 renderer，D2 按 layer
 * 统计时 GPU/utility 进程崩溃误计入 renderer 归因。
 */
const PTYPE_TO_LAYER: Readonly<Record<string, MinidumpLayer>> = {
  browser: 'main',
  renderer: 'renderer',
  'gpu-process': 'gpu',
  utility: 'utility',
}

function layerOfPtype(ptype: string): MinidumpLayer {
  return PTYPE_TO_LAYER[ptype] ?? 'unknown'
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

// layerBasis / dumpFingerprint 不在字段集：两者是回填侧派生标注（R5 归属词表 / R3 重试门），
// 不是从 dump 注解解析的值
 type MinidumpSummaryField = Exclude<keyof MinidumpSummary, 'file' | 'layerBasis' | 'dumpFingerprint'>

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
 * 回填回执（与落盘事实对齐）。计数互斥且覆盖全部候选 dump：appended + skipped +
 * skippedForeign + skippedUnresolved + failed + 幂等跳过数 = pending 下 .dmp 条目总数。
 * 非导出：仅本文件消费（backfillMinidumpSummaries 返回值经结构推断对外可见，全仓无直接引用）。
 */
type MinidumpBackfillResult = {
  /** 已 append 且写后回读在 journal 任一段命中 minidumpSummary.file 的条数（真落盘；不限注解完整性）。 */
  appended: number
  /** 读取失败被跳过的条目数（非常规文件拒读 / EISDIR 目录 / EACCES / IO——不产伪造崩溃行）。 */
  skipped: number
  /** 主模块可判非本应用（不含 taiji/electron）不入账的条数（P-08-1：app 派生 Node 子进程 dump 不伪记成 TaiJi 崩溃）。 */
  skippedForeign: number
  /**
   * layer 归属未定（ptype 与主模块事实都读不到，R5）不入账的条数——不产 crash 行，
   * 不做「保守归 renderer」降级（外来进程大 dump 会被伪记成 TaiJi 崩溃；伪造归属比
   * 漏记更有害）。
   */
  skippedUnresolved: number
  /** skippedUnresolved 对应的 .dmp 文件名（与计数同源：长度恒相等；供人工核查 dump 本体）。 */
  unresolvedFiles: string[]
  /** 已调用 append 但回读命中不到的条数（journal 不可写 / crashes 目录被占位 / 磁盘故障）。 */
  failed: number
}

/** 空回执（无候选 dump / 扫描级失败共用：零 append 零跳过零未决零失败）。 */
function zeroBackfillResult(): MinidumpBackfillResult {
  return {
    appended: 0,
    skipped: 0,
    skippedForeign: 0,
    skippedUnresolved: 0,
    unresolvedFiles: [],
    failed: 0,
  }
}

/**
 * 启动回填：扫描 pendingDir 下 .dmp，按两档幂等门跳过已回填文件（R3）：① 完整行
 * （minidumpSummary 带 ptype 或 v8OomLocation，P-02-1）永不重填；② file-only 行在
 * dump 指纹（size+mtime，存于行的 dumpFingerprint）未变时跳过——解析是 buffer 纯
 * 函数，文件未变重试必产同形行。逐个解析注解并 append `event=crash` 摘要行，返回
 * appended / skipped / skippedForeign / skippedUnresolved / failed 回执。
 *
 * 零抛错契约：目录不存在 / 扫描失败 / 单文件读失败都不抛（扫描级失败 warn 后空回执）。
 * 写成功判定 = 写后回读（append 契约是 fire-and-forget void，吞错的写失败只有回读能
 * 看见）；回读集合不限注解完整性——file-only 行落盘也算写成功。
 */
export function backfillMinidumpSummaries(opts: MinidumpBackfillOptions): MinidumpBackfillResult {
  const fs = opts.fs ?? realFs
  const logger = opts.logger
  const dumpNames = scanPendingDumpNames(fs, opts.pendingDir, logger)
  if (dumpNames.length === 0) return zeroBackfillResult()
  const registry = readJournalDumpRegistry(fs, opts.journalPath)
  let skipped = 0
  let skippedForeign = 0
  const unresolvedFiles: string[] = []
  const appendAttempts: string[] = []
  for (const name of dumpNames) {
    if (registry.complete.has(name)) continue
    const fingerprint = dumpFingerprintOf(fs.statFile(join(opts.pendingDir, name)))
    if (isFingerprintUnchangedEntry(name, registry, fingerprint)) continue
    let headBuf: Buffer
    try {
      headBuf = fs.readHead(join(opts.pendingDir, name), SCAN_WINDOW_BYTES)
    } catch (err) {
      // 读失败 = 无法证明这是可读 dump（非常规文件拒读 / 目录占位 EISDIR / 权限 / IO）：
      // 跳过且不 append。只有「读成功、归属可判但注解缺席」才是真实 dump 的 file-only
      // 摘要行（不知道 ≠ 没打点），把读失败也当空注解会凭空制造崩溃记录。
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
    const resolved = resolveDumpLayer(header, annotations, logger, name)
    if (resolved.kind === 'foreign') {
      skippedForeign += 1
      continue
    }
    if (resolved.kind === 'unresolved') {
      unresolvedFiles.push(name)
      continue
    }
    appendCrashSummaryRow(opts.journal, name, resolved.layer, annotations, fingerprint)
    appendAttempts.push(name)
  }
  const baseResult = {
    skipped,
    skippedForeign,
    skippedUnresolved: unresolvedFiles.length,
    unresolvedFiles,
  }
  if (appendAttempts.length === 0) return { appended: 0, ...baseResult, failed: 0 }
  // 写后回读校验（ADR-0097 拉为主）：append 无返回值，写失败被 writer best-effort 吞掉；
  // 只有「file 在 journal 任一段在场」才算真落盘，回执不得与磁盘事实相反（集合不限
  // 注解完整性——file-only 行落盘也算写成功，与幂等判据是两个问题）。
  const persisted = readJournalDumpFiles(fs, opts.journalPath)
  const appended = appendAttempts.filter((name) => persisted.has(name)).length
  return { appended, ...baseResult, failed: appendAttempts.length - appended }
}

/** pending 目录 .dmp 扫描：目录不存在 / 扫描失败返回空集（零抛错契约，扫描级失败 warn）。 */
function scanPendingDumpNames(
  fs: MinidumpBackfillFsOps,
  pendingDir: string,
  logger: MinidumpBackfillOptions['logger'],
): string[] {
  try {
    if (!fs.existsSync(pendingDir)) return []
    return fs.readdirSync(pendingDir).filter((name) => name.endsWith('.dmp'))
  } catch (err) {
    logger?.warn(`[minidump-backfill] scan failed: ${messageOf(err)}`)
    return []
  }
}

/**
 * R3 指纹门：file-only 行在册且指纹未变 → 跳过（含「注解真缺席的合法 dump」的
 * 恒 1 行收敛）。指纹不可得（stat 失败）按可重试走——readable-but-unstatable 是
 * 病态角落，退回旧行为，不因指纹基建故障扩大跳过面；无指纹的旧版 file-only 行
 * 同样可重试一次，重写后携带指纹，下次启动即收敛。
 */
function isFingerprintUnchangedEntry(
  name: string,
  registry: JournalDumpRegistry,
  fingerprint: string | undefined,
): boolean {
  return (
    registry.fileOnlyFingerprints.has(name) &&
    fingerprint !== undefined &&
    fingerprint === registry.fileOnlyFingerprints.get(name)
  )
}

/** layer 裁决结果：resolved（可入账）/ foreign（非本应用，不入账）/ unresolved（归属未定，不入账）。 */
type DumpLayerResolution =
  | { kind: 'resolved'; layer: MinidumpLayer }
  | { kind: 'foreign' }
  | { kind: 'unresolved' }

/**
 * layer 判据（优先序从强到弱）：① ptype 注解（Crashpad 亲写）→ R7 五值映射；
 * ② 主模块名（OS 加载事实）——只用于排除非本应用 dump（app 派生 Node 子进程
 * node/fallow 无 ptype，不排除就伪记成 TaiJi renderer 崩溃）；③ 都读不到（含
 * ModuleList RVA 越窗的大 dump / 非 minidump 文件）→ 归属未定不入账（R5：保守归
 * renderer 的降级已删除，伪造归属比漏记更有害）。
 */
function resolveDumpLayer(
  header: MinidumpHeaderFacts,
  annotations: Omit<MinidumpSummary, 'file'>,
  logger: MinidumpBackfillOptions['logger'],
  name: string,
): DumpLayerResolution {
  if (annotations.ptype !== undefined) return { kind: 'resolved', layer: layerOfPtype(annotations.ptype) }
  if (header.primaryModuleName === null) {
    logger?.warn(
      `[minidump-backfill] unresolved dump skipped (layerBasis unknown`
        + `${header.processId !== null ? `, pid ${header.processId}` : ''}): ${name}`,
    )
    return { kind: 'unresolved' }
  }
  if (!isOwnPrimaryModule(header.primaryModuleName)) {
    logger?.warn(
      `[minidump-backfill] foreign dump skipped (primary module ${header.primaryModuleName}`
        + `${header.processId !== null ? `, pid ${header.processId}` : ''}): ${name}`,
    )
    return { kind: 'foreign' }
  }
  return { kind: 'resolved', layer: 'renderer' }
}

/** `event=crash` 摘要行 append（reason 归因闭集 + R3 file-only 行指纹携带）。 */
function appendCrashSummaryRow(
  journal: CrashJournalWriter,
  name: string,
  layer: MinidumpLayer,
  annotations: Omit<MinidumpSummary, 'file'>,
  fingerprint: string | undefined,
): void {
  // reason 是归因原因闭集（登记 CRASH_JOURNAL_KNOWN_REASONS）：oom = V8 OOM 崩点注解
  // 在场，minidump = 其余二进制崩溃。ptype 是进程类型维度，原值只进
  // minidumpSummary.ptype（layer 已由其派生），不塞进 reason 污染归因统计。
  const reason = annotations.v8OomLocation ? 'oom' : 'minidump'
  // R3：file-only 摘要行携带 dump 指纹（重试门的事实源）；完整行不携带（永不重填，
  // 指纹无消费方）。
  const isFileOnlyRow = !isFullyAttributedSummary(annotations)
  journal.append({
    layer,
    event: 'crash',
    reason,
    minidumpSummary: {
      file: name,
      ...annotations,
      ...(isFileOnlyRow && fingerprint !== undefined ? { dumpFingerprint: fingerprint } : {}),
    },
  })
}

/**
 * 回填完整性判据（P-02-1 / R3 两档幂等的分档器）：minidumpSummary 带 ptype 或
 * v8OomLocation = 注解读全的「已完整回填」行（永不重填档）；仅 file（可带 pid /
 * v8OomStackHead）的行 = file-only 行，进指纹重试档——重试以 dumpFingerprint 未变为
 * 阻断条件（重试语义见模块头注）。回填侧行形状（append 前的 annotations 展开进
 * minidumpSummary）与本判据天然对称，无需分支。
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
 * journal 内 minidump 登记的两档幂等集（R3）：
 * - complete：注解读全（minidumpSummary 带 ptype 或 v8OomLocation）的「已完整回填」
 *   行——永不重填；
 * - fileOnlyFingerprints：file-only 行的 file → 最近一条行的 dumpFingerprint
 *   （undefined = 无指纹的旧版行）——允许重试，但指纹未变时跳过（R3 重试门）。
 * 回填侧行形状（append 前的 annotations 展开进 minidumpSummary）与 isFullyAttributedSummary
 * 判据天然对称，无需分支。按轮转段序读全三段（主文件 + `.1` + `.2`）：只读主文件时，
 * 任一轮转都会把旧段的 minidumpSummary.file 记录搬出读面，而 pending 目录里的 dump
 * 无删除/标记通道 → 每轮轮转都把存量 dump 重放一遍（行数增长又加速下次轮转，正反馈）。
 * journal 缺失 = 空集（首启全量回填）；单行损坏跳过（崩溃瞬间断行合法，JSONL 容忍）；
 * 单段读取失败（含非常规文件拒读）只丢该段——最坏代价是重放一条，本次 append 行
 * 自带 minidumpSummary.file，下次启动恢复幂等。
 */
type JournalDumpRegistry = {
  complete: Set<string>
  fileOnlyFingerprints: Map<string, string | undefined>
}

function readJournalDumpRegistry(fs: MinidumpBackfillFsOps, journalPath: string): JournalDumpRegistry {
  const registry: JournalDumpRegistry = { complete: new Set(), fileOnlyFingerprints: new Map() }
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
        parsed as {
          minidumpSummary?: {
            file?: unknown
            ptype?: unknown
            v8OomLocation?: unknown
            dumpFingerprint?: unknown
          }
        }
      ).minidumpSummary
      if (typeof summary !== 'object' || summary === null) continue
      const file = summary.file
      if (typeof file !== 'string' || file.length === 0) continue
      if (isFullyAttributedSummary(summary)) {
        registry.complete.add(file)
      } else {
        const fingerprint = summary.dumpFingerprint
        registry.fileOnlyFingerprints.set(file, typeof fingerprint === 'string' ? fingerprint : undefined)
      }
    }
  }
  return registry
}

/** 回执回读集合：journal 任一段任一行登记过的 file（complete ∪ fileOnly，与完整性无关）。 */
function readJournalDumpFiles(fs: MinidumpBackfillFsOps, journalPath: string): Set<string> {
  const registry = readJournalDumpRegistry(fs, journalPath)
  return new Set([...registry.complete, ...registry.fileOnlyFingerprints.keys()])
}

/** R3 指纹：size+mtimeMs 字符串形态（只做等值比较不解析；stat 缺席 = undefined 按可重试走）。 */
function dumpFingerprintOf(facts: MinidumpStatFacts | undefined): string | undefined {
  return facts === undefined ? undefined : `${facts.size}:${facts.mtimeMs}`
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
