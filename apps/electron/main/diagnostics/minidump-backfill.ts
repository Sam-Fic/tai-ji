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
 *   （已回填文件名从 journal 读集合跳过，append 前先查）；不做任何时间窗判断；
 * - 解析失败只 warn 不抛：回填是崩溃取证旁路，任何失败不得阻断启动（调用方 try/catch
 *   兜底 + 本模块逐文件逐 key 零抛错）；「不知道 ≠ 没打点」：注解缺席的 dump 也回填
 *   仅含 file 的摘要行（dump 本体仍是归因权威）；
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

/** 注解单值字节上限（pid/ptype/location 远小于此；栈注解超长时截 240 后仍在此界内）。 */
const MAX_VALUE_BYTES = MAX_VALUE_KB * BYTES_PER_KB

/** v8-oom-stack 只留头部摘要（完整栈在 dump 本体，条目清单行不吞 MB 级文本）。 */
export const V8_OOM_STACK_HEAD_MAX_CHARS = 240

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
    } else if (target.field === 'v8OomStackHead') {
      out.v8OomStackHead = value.slice(0, V8_OOM_STACK_HEAD_MAX_CHARS)
    } else {
      out[target.field] = value
    }
  }
  return out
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
 * 启动回填：扫描 pendingDir 下 .dmp，跳过 journal 已回填文件名（幂等），逐个解析
 * 注解并 append `event=crash` 摘要行。返回本次新回填（append）条数。
 *
 * 零抛错契约：目录不存在 / 扫描失败 / 单文件读失败都不抛（扫描级失败 warn 后返回 0）。
 */
export function backfillMinidumpSummaries(opts: MinidumpBackfillOptions): number {
  const fs = opts.fs ?? realFs
  const logger = opts.logger
  let dumpNames: string[]
  try {
    if (!fs.existsSync(opts.pendingDir)) return 0
    dumpNames = fs.readdirSync(opts.pendingDir).filter((name) => name.endsWith('.dmp'))
  } catch (err) {
    logger?.warn(`[minidump-backfill] scan failed: ${messageOf(err)}`)
    return 0
  }
  if (dumpNames.length === 0) return 0
  const alreadyBackfilled = readBackfilledDumpNames(fs, opts.journalPath)
  let appended = 0
  for (const name of dumpNames) {
    if (alreadyBackfilled.has(name)) continue
    let annotations: Omit<MinidumpSummary, 'file'> = {}
    try {
      annotations = parseMinidumpAnnotations(fs.readHead(join(opts.pendingDir, name), SCAN_WINDOW_BYTES))
    } catch (err) {
      logger?.warn(`[minidump-backfill] read failed: ${name}: ${messageOf(err)}`)
    }
    // ptype=browser 是 main 自身崩溃（renderer 崩溃行由 render-process-gone 写）；
    // 其余（renderer/gpu-process 等）归 renderer 层；注解缺席保守归 renderer。
    const layer: 'main' | 'renderer' = annotations.ptype === 'browser' ? 'main' : 'renderer'
    const reason = annotations.v8OomLocation ? 'oom' : (annotations.ptype ?? 'minidump')
    opts.journal.append({
      layer,
      event: 'crash',
      reason,
      minidumpSummary: {
        file: name,
        ...annotations,
      },
    })
    appended += 1
  }
  return appended
}

/**
 * journal 已回填文件名集合（幂等跳过依据）。journal 缺失 = 空集（首启全量回填）；
 * 单行损坏跳过（崩溃瞬间断行合法，JSONL 容忍）；读取失败按空集降级——最坏代价是
 * 重复 append 一行，本次 append 行自带 minidumpSummary.file，下次启动恢复幂等。
 */
function readBackfilledDumpNames(fs: MinidumpBackfillFsOps, journalPath: string): Set<string> {
  const names = new Set<string>()
  let text: string
  try {
    if (!fs.existsSync(journalPath)) return names
    text = fs.readText(journalPath)
  } catch {
    return names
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
  return names
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
