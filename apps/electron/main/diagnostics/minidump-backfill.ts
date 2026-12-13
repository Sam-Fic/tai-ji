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
 * - 单次启动扫描，零重试零定时器零轮询——本次失败的 dump 下次启动仍会被幂等回填
 *   （已回填文件名从 journal 全段读集合跳过，append 前先查）；不做任何时间窗判断；
 * - 解析失败只 warn 不抛：回填是崩溃取证旁路，任何失败不得阻断启动（调用方 try/catch
 *   兜底 + 本模块逐文件逐 key 零抛错）；「不知道 ≠ 没打点」：读成功但注解缺席的 dump
 *   也回填仅含 file 的摘要行（dump 本体仍是归因权威）；读失败（目录占位 / 权限 / IO）
 *   的条目是「不知道是不是 dump」，直接跳过不产行——伪造崩溃记录比漏记更有害；
 * - 回执与落盘事实对齐：journal writer 的 append 是 fire-and-forget void，写失败内部
 *   best-effort 吞掉，故「写成功」以写后回读（minidumpSummary.file 在 journal 任一段
 *   在场）为准，不在调用侧数 append 次数（见 MinidumpBackfillResult）；
 * - 单文件只扫头 SCAN_WINDOW_BYTES（2MB）：Crashpad info stream 位于文件头部区，
 *   防 MB 级 dump 整文件读入内存（fs ops readHead 语义）。
 *
 * fs 操作经依赖注入（缺省 node:fs 真实实现，单测注入内存 fake——纯内存零磁盘触点，
 * 不触发 test-guard/integration-fs-pool.json 登记义务）。
 */
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { join } from 'node:path'
import type { CrashJournalWriter, MinidumpSummary } from '@taiji/shared'

/** 字节换算与二进制布局常量（命名化供 no-magic-numbers 与读侧对齐）。 */
const BYTES_PER_KB = 1024
const SCAN_WINDOW_MB = 2
const MAX_VALUE_KB = 64
/** u32 字段宽度（minidump 全部长度前缀/RVA 都是 LE u32）。 */
const U32_BYTES = 4
/** ASCII 控制字符上界（行边界判定：前一字节 < 此值视为边界）。 */
const ASCII_CONTROL_MIN = 0x20
/** '=' 的 ASCII 码（形态 B k=v 分隔符）。 */
const ASCII_EQUALS = 0x3d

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

/** fs 操作注入面（backfill 全部磁盘触点的闭合集合；realFs 生产实现 + 测试 fake fs 双消费方）。 */
export interface MinidumpBackfillFsOps { // oe-exempt:20261213:framework:fs 注入契约——测试侧 fake fs 是真实第二消费方，非投机抽象
  existsSync(path: string): boolean
  readdirSync(path: string): string[]
  /** 只读文件头 maxBytes 字节（扫描窗口语义，不整文件读入）。 */
  readHead(path: string, maxBytes: number): Buffer
  /** 读小文本文件（journal JSONL，≤10MB 轮转帽内）。 */
  readText(path: string): string
}

const realFs: MinidumpBackfillFsOps = {
  existsSync: (p) => existsSync(p),
  readdirSync: (p) => readdirSync(p),
  readHead: (p, maxBytes) => {
    const fd = openSync(p, 'r')
    try {
      const buf = Buffer.alloc(maxBytes)
      const read = readSync(fd, buf, 0, maxBytes, 0)
      return read === maxBytes ? buf : buf.subarray(0, read)
    } finally {
      closeSync(fd)
    }
  },
  readText: (p) => readFileSync(p, 'utf8'),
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
 * 解析 Crashpad 注解中的归因键（健壮启发式，非完整 minidump 结构解析）：
 * - 形态 A（minidump string 布局）：[u32 len][key][\0][u32 len][value]——MinidumpUTF8String
 *   的 len 不含 \0、MinidumpString（ASCII）的 len 含 \0，两种前缀长度都接受；
 * - 形态 B（文本 k=v）：行边界后的 `key=value`（Crashpad settings / 文本注解形态）。
 * 任一形态失败/缺席 → 对应字段省略；整体失败返回空对象不抛。
 */
export function parseMinidumpAnnotations(buf: Buffer): Omit<MinidumpSummary, 'file'> {
  const out: Omit<MinidumpSummary, 'file'> = {}
  if (buf.length === 0) return out
  const window = buf.length > SCAN_WINDOW_BYTES ? buf.subarray(0, SCAN_WINDOW_BYTES) : buf
  for (const target of ANNOTATION_TARGETS) {
    if (out[target.field] !== undefined) continue
    let value: string | undefined
    try {
      value = extractAnnotationValue(window, target.key)
    } catch {
      value = undefined
    }
    // MinidumpString（ASCII）布局的声明长度含尾部 \0：提取后剥尾 null；剥后空串 = 空值省略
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

type MinidumpSummaryField = Exclude<keyof MinidumpSummary, 'file'>

const ANNOTATION_TARGETS: ReadonlyArray<{ key: string; field: MinidumpSummaryField }> = [
  { key: 'ptype', field: 'ptype' },
  { key: 'pid', field: 'pid' },
  { key: 'v8-oom-location', field: 'v8OomLocation' },
  { key: 'v8-oom-stack', field: 'v8OomStackHead' },
]

/** 形态 A 优先（前缀长度 + null 终止的结构守卫最强），未命中再试形态 B。 */
function extractAnnotationValue(window: Buffer, key: string): string | undefined {
  return extractPrefixedValue(window, key) ?? extractTextKeyValue(window, key)
}

/**
 * 形态 A：[u32 len][key][\0][u32 vlen][value bytes]。
 * 三重守卫压误报（'pid' 等 3 字节键在二进制区大量碰撞）：前缀长度精确等于 key 长度
 * （±1 两种 string 布局约定）、key 后紧跟 \0、值长度在窗口剩余范围内。
 */
function extractPrefixedValue(window: Buffer, key: string): string | undefined {
  const keyBuf = Buffer.from(key, 'utf8')
  let from = 0
  while (from <= window.length - keyBuf.length) {
    const at = window.indexOf(keyBuf, from)
    if (at < 0) return undefined
    from = at + 1
    if (at < U32_BYTES) continue
    const lenPrefix = window.readUInt32LE(at - U32_BYTES)
    if (lenPrefix !== keyBuf.length && lenPrefix !== keyBuf.length + 1) continue
    if (window[at + keyBuf.length] !== 0) continue
    const valueLenAt = at + keyBuf.length + 1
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
 * 前边界守卫（前一字节 < 0x20 或文件头）压子串误报。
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
    return window.toString('utf8', eq + 1, end)
  }
  return undefined
}

/**
 * 回填回执（与落盘事实对齐）。三个计数互斥且覆盖全部候选 dump：
 * appended + skipped + failed + 幂等跳过数 = pending 下 .dmp 条目总数。
 */
export type MinidumpBackfillResult = {
  /** 已 append 且写后回读在 journal 任一段命中 minidumpSummary.file 的条数（真落盘）。 */
  appended: number
  /** 读取失败被跳过的条目数（EISDIR 目录 / EACCES / IO——不产伪造崩溃行）。 */
  skipped: number
  /** 已调用 append 但回读命中不到的条数（journal 不可写 / crashes 目录被占位 / 磁盘故障）。 */
  failed: number
}

/** 空回执（无候选 dump / 扫描级失败共用：零 append 零跳过零失败）。 */
function zeroBackfillResult(): MinidumpBackfillResult {
  return { appended: 0, skipped: 0, failed: 0 }
}

/**
 * 启动回填：扫描 pendingDir 下 .dmp，跳过 journal 已回填文件名（幂等），逐个解析
 * 注解并 append `event=crash` 摘要行，返回 appended / skipped / failed 回执。
 *
 * 零抛错契约：目录不存在 / 扫描失败 / 单文件读失败都不抛（扫描级失败 warn 后空回执）。
 * 写成功判定 = 写后回读（append 契约是 fire-and-forget void，吞错的写失败只有回读能看见）。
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
  const alreadyBackfilled = readBackfilledDumpNames(fs, opts.journalPath)
  let skipped = 0
  const appendAttempts: string[] = []
  for (const name of dumpNames) {
    if (alreadyBackfilled.has(name)) continue
    let annotations: Omit<MinidumpSummary, 'file'>
    try {
      annotations = parseMinidumpAnnotations(fs.readHead(join(opts.pendingDir, name), SCAN_WINDOW_BYTES))
    } catch (err) {
      // 读失败 = 无法证明这是可读 dump（目录占位 EISDIR / 权限 / IO）：跳过且不 append。
      // 只有「读成功但注解缺席」才是真实 dump 的 file-only 摘要行（不知道 ≠ 没打点），
      // 把读失败也当空注解会凭空制造崩溃记录。
      logger?.warn(`[minidump-backfill] read failed, entry skipped: ${name}: ${messageOf(err)}`)
      skipped += 1
      continue
    }
    // ptype=browser 是 main 自身崩溃（renderer 崩溃行由 render-process-gone 写）；
    // 其余（renderer/gpu-process 等）归 renderer 层；注解缺席保守归 renderer。
    const layer: 'main' | 'renderer' = annotations.ptype === 'browser' ? 'main' : 'renderer'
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
      },
    })
    appendAttempts.push(name)
  }
  if (appendAttempts.length === 0) return { appended: 0, skipped, failed: 0 }
  // 写后回读校验（ADR-0097 拉为主）：append 无返回值，写失败被 writer best-effort 吞掉；
  // 只有「file 在 journal 任一段在场」才算真落盘，回执不得与磁盘事实相反。
  const persisted = readBackfilledDumpNames(fs, opts.journalPath)
  const appended = appendAttempts.filter((name) => persisted.has(name)).length
  return { appended, skipped, failed: appendAttempts.length - appended }
}

/**
 * journal 已回填文件名集合（幂等跳过依据）。按轮转段序读全三段（主文件 + `.1` + `.2`）：
 * 只读主文件时，任一轮转都会把旧段的 minidumpSummary.file 记录搬出读面，而 pending
 * 目录里的 dump 无删除/标记通道 → 每轮轮转都把存量 dump 重放一遍（行数增长又加速
 * 下次轮转，正反馈）。journal 缺失 = 空集（首启全量回填）；单行损坏跳过（崩溃瞬间
 * 断行合法，JSONL 容忍）；单段读取失败只丢该段——最坏代价是重放一条，本次 append 行
 * 自带 minidumpSummary.file，下次启动恢复幂等。
 */
function readBackfilledDumpNames(fs: MinidumpBackfillFsOps, journalPath: string): Set<string> {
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
      const summary = (parsed as { minidumpSummary?: unknown }).minidumpSummary
      if (typeof summary !== 'object' || summary === null) continue
      const file = (summary as { file?: unknown }).file
      if (typeof file === 'string' && file.length > 0) names.add(file)
    }
  }
  return names
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
