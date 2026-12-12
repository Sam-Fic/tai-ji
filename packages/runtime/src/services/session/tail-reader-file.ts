import { closeSync, constants as fsConstants, fstatSync, openSync, readSync, statSync } from 'node:fs'
import { HISTORY_BUDGET, type ConfirmedEntry } from '@taiji/shared'

export const TAIL_READ_INLINE_MAX_BYTES = 262144
const RECENT_LINE_LIMIT = 64
const LOG_IDENTITY_READ_BYTES = 4096
/** 初始化畸形行 warn 的行号列举上限（超出以省略号收尾，不逐行刷屏）。 */
const INIT_WARN_MAX_ORDINALS = 20
const NEWLINE_BYTE = 0x0a
const UTF8_BOM = '\uFEFF'
const LOG_IDENTITY_BUFFER = Buffer.alloc(LOG_IDENTITY_READ_BYTES)
const CLIENT_MSG_ID_TYPE = 'taiji.client-msg-id'
let TAIL_READ_BUFFER: Buffer | undefined
/**
 * 超阈值行字段提取的有界窗口（filelog R6）：只在行首/行尾有界片段内取顶层字段，
 * 绝不扫中段 content/details——嵌套结构里的同名字段（扩展 details、结构化 content 数组）
 * 可伪造 type/id/role/parentId，把 live 消息误配到伪造行。
 */
const TAIL_FIELD_PREFIX_BYTES = 512
/** custom 类行（pi appendCustomEntry / _appendCustomMessage 键序 data 在 id 之前）的行尾补扫窗口。 */
const TAIL_FIELD_CUSTOM_TAIL_BYTES = 2048
const TAIL_FIELD_STRING_RE = '"([^"\\\\]*(?:\\\\.[^"\\\\]*)*)"'
const TAIL_FIELD_TYPE_RE = new RegExp(`"type"\\s*:\\s*${TAIL_FIELD_STRING_RE}`)
// id/parentId 相邻锚的窗口取法按行类分两态（见 oversizeLineFields 头注）：message 类在
// 行首前缀窗口取**首个**命中（pi 顶层键序 id/parentId 恒最先出现），custom 类在行尾窗口
// 取**最后**一次命中（pi appendCustomEntry 键序 data 在 id 之前）。
const TAIL_FIELD_ID_PARENT_RE = new RegExp(`"id"\\s*:\\s*${TAIL_FIELD_STRING_RE}\\s*,\\s*"parentId"\\s*:`, 'g')
const TAIL_FIELD_ID_RE = new RegExp(`"id"\\s*:\\s*${TAIL_FIELD_STRING_RE}`)
const TAIL_FIELD_PARENT_RE = new RegExp(`"parentId"\\s*:\\s*(${TAIL_FIELD_STRING_RE}|null)`)
const TAIL_FIELD_ROLE_RE = new RegExp(`"role"\\s*:\\s*${TAIL_FIELD_STRING_RE}`)

export interface TailFileEntry { // oe-exempt:20261201:framework:文件行解析内部结构，单实现常态
  ordinal: number
  entryId: string
  type?: string
  role?: string
  parentId?: string | null
  bytes: number
  oversize: boolean
  entry?: Record<string, unknown>
}

/** 尾读行：超阈值时 entry 缺省，role/bytes 供弱匹配，绝不保存正文副本。 */
export interface TailLine extends ConfirmedEntry { // oe-exempt:20261201:framework:尾读行内部结构，单实现常态
  role?: string
  parentId?: string | null
  bytes: number
  oversize: boolean
  malformed?: boolean
  confirmed?: boolean
  digest?: string
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 非常规文件占位/置换（会话路径被 FIFO / 字符设备 / socket / 目录占用）的拒绝信号。
 * 调用方按各自降级出口处置（初始化失败 / 读失败保持游标），绝不对其做 readSync——
 * FIFO / 设备上的同步 read 永不返回 EOF，会挂死整个 runtime 事件循环。
 * [prune C7-6] 类本体不导出；跨文件降级出口用下方谓词判定（attachment-store 写路径
 * [prune RV2-1] 复用同一守卫族，不做字符串匹配式判型）。
 */
class TailNotRegularFileError extends Error {
  constructor(filePath: string, reason: string) {
    super(`not a regular file path=${filePath} (${reason})`)
    this.name = 'TailNotRegularFileError'
  }
}

/** 非常规文件占位错误判定（[prune RV2-1] 跨模块降级出口共用，类本体保持模块私有）。 */
export function isNotRegularFileError(error: unknown): boolean {
  return error instanceof Error && error.name === 'TailNotRegularFileError'
}

/**
 * 常规文件守卫下的同步读（B5-1，RV-5 收敛为单步原子原语）：O_NONBLOCK 打开 + fstat 复核。
 * 真实保证：FIFO 的阻塞点在 open 本身（POSIX：O_RDONLY 打开 FIFO 在写端出现前不返回），
 * 「先 stat 后 open」的两步形态对 stat→open 窗口内的 FIFO 置换不设防——本形态以
 * O_NONBLOCK 打开（FIFO 无写端时 open 立即返回，事件循环绝不阻塞在 open），打开后 fstat
 * 判定真实文件类型并核对与打开前 stat 同 inode，非常规文件抛 TailNotRegularFileError
 * 交调用方降级出口；通过后从该 fd 读，fd 已钉定在已验证的 regular inode 上。
 */
function withRegularFileFd<T>(filePath: string, read: (fd: number, fileSize: number) => T): T {
  const pre = statSync(filePath)
  if (!pre.isFile()) throw new TailNotRegularFileError(filePath, `stat mode=${pre.mode}`)
  const fd = openSync(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK) // PRUNE4-RV5-NONBLOCK-OPEN
  try {
    const post = fstatSync(fd)
    if (!post.isFile()) throw new TailNotRegularFileError(filePath, 'fstat after open')
    if (post.dev !== pre.dev || post.ino !== pre.ino) throw new TailNotRegularFileError(filePath, 'inode changed between stat and open')
    return read(fd, post.size)
  } finally {
    closeSync(fd)
  }
}

/**
 * fd 上的整段循环读（[prune RV2-13] 单点实现：initializeTailFile / readTailFileEntries /
 * readRegularFileSync 三处此前各持一份逐 token 相同的「按 fileSize 循环 readSync」副本，
 * jscpd 生产口径该文件 clone 非零——收敛为本助手后副本归零）。读 [0, want) 区间（want 缺省
 * = fileSize 整文件；传入 cursor 即只读前缀段），EOF 提前收口。
 */
function readFullyFromFd(fd: number, fileSize: number, want: number = fileSize): Buffer {
  const bounded = Math.min(Math.max(want, 0), fileSize)
  const whole = Buffer.alloc(Math.max(bounded, 1))
  let offset = 0
  while (offset < bounded) {
    const read = readSync(fd, whole, offset, bounded - offset, offset) // PRUNE5-RV2-13-READ-LOOP
    if (read <= 0) break
    offset += read
  }
  return whole.subarray(0, offset)
}

/**
 * 常规文件守卫下的整文件同步读（RV-1 供快照装配段 sidecar 等非会话文件复用 withRegularFileFd
 * 形态）：O_NONBLOCK 打开 + fstat 复核后才读全文；同 withRegularFileFd，非常规文件（FIFO /
 * 设备 / 目录占位）抛 TailNotRegularFileError，绝不在 open 处阻塞事件循环。
 */
export function readRegularFileSync(filePath: string): string {
  return withRegularFileFd(filePath, (fd, fileSize) => readFullyFromFd(fd, fileSize).toString('utf8'))
}

/** 剥离 UTF-8 BOM（B5-4）：带 BOM 的会话文件首行必须仍能建立日志身份。 */
function stripUtf8Bom(text: string): string {
  return text.startsWith(UTF8_BOM) ? text.slice(UTF8_BOM.length) : text
}

export function clientMsgIdOf(line: TailLine): { userEntryId: string; clientUuid: string } | undefined {
  const entry: unknown = line.entry
  if (line.type !== 'custom' || !isRecord(entry) || entry['customType'] !== CLIENT_MSG_ID_TYPE) return undefined
  const data = entry['data']
  if (!isRecord(data) || typeof data['userEntryId'] !== 'string' || typeof data['clientUuid'] !== 'string') return undefined
  return { userEntryId: data['userEntryId'], clientUuid: data['clientUuid'] }
}

export function rememberRecentLine(lines: TailLine[], line: TailLine): void {
  lines.push(line)
  if (lines.length > RECENT_LINE_LIMIT) lines.splice(0, lines.length - RECENT_LINE_LIMIT)
}

function lastIdParentAnchor(text: string): { id: string; index: number } | undefined {
  TAIL_FIELD_ID_PARENT_RE.lastIndex = 0
  let last: RegExpExecArray | null = null
  for (let match = TAIL_FIELD_ID_PARENT_RE.exec(text); match !== null; match = TAIL_FIELD_ID_PARENT_RE.exec(text)) {
    last = match
  }
  return last !== null ? { id: last[1]!, index: last.index } : undefined
}

/** 行首窗口的**首个**相邻锚（C7-2）：pi 顶层 id/parentId 恒在行首键序段最先出现。 */
function firstIdParentAnchor(text: string): { id: string; index: number } | undefined {
  TAIL_FIELD_ID_PARENT_RE.lastIndex = 0
  const first = TAIL_FIELD_ID_PARENT_RE.exec(text)
  return first !== null ? { id: first[1]!, index: first.index } : undefined
}

/** custom 类行的行尾身份锚（filelog R6 原语义，B4-5 与 C7-2 共用本函数的锚定取法）。 */
function tailAnchoredIdentity(line: string, type: string): { type: string; id?: string; parentId?: string } {
  const tail = line.length > TAIL_FIELD_CUSTOM_TAIL_BYTES ? line.slice(-TAIL_FIELD_CUSTOM_TAIL_BYTES) : line
  const anchored = lastIdParentAnchor(tail)
  if (anchored === undefined) return { type }
  const parent = TAIL_FIELD_PARENT_RE.exec(tail.slice(anchored.index))
  // STRING_RE 自带捕获组：外层组 = 带引号原文，内层组（2） = 去引号值
  const parentValue = parent?.[2]
  return {
    type,
    id: anchored.id,
    ...(parentValue !== undefined && parentValue !== 'null' ? { parentId: parentValue } : {}),
  }
}

/**
 * 超阈值行的顶层字段提取（filelog R6）：按 schema 锚定取法，不扫中段。
 * - `type`：行首有界前缀的第一个 "type"（pi entry 顶层 type 恒为首键）；
 * - id/parentId：`"id":"..","parentId":` 相邻锚（pi entry 顶层 id/parentId 恒相邻），
 *   窗口与命中序按行类分两态：
 *   message 类在行首前缀窗口取**首个**命中——pi 键序 { type, id, parentId, timestamp, message }
 *   中顶层对恒最先出现；取**最后**命中会被 message 正文之前的嵌套同形对（assistant 的
 *   toolCall.arguments 是对象、引号不转义，C7-2）覆盖成伪造身份锚；
 *   custom 类行（pi appendCustomEntry / _appendCustomMessage 键序 data 在 id 之前，B4-5）
 *   在行尾段，查行尾 2KB 窗口取最后一次命中——data 一长真实 id/parentId 必在窗口内
 *   （恒在行尾键序段），前缀窗口反而只会命中 data 内部的同形嵌套对；
 * - role：仅 message 类取，且只取 `"message":` 之后的第一个 "role"（message.role 在
 *   content 之前）；custom_message 恒 'custom'（由 tailLineRole 按 type 判定），其余类型
 *   不产 role。取不到的字段置缺省，绝不用嵌套猜测值参与配对。
 */
function boundedPrefix(line: string): string {
  return line.length > TAIL_FIELD_PREFIX_BYTES ? line.slice(0, TAIL_FIELD_PREFIX_BYTES) : line
}

function extractParentId(prefix: string, idAnchor: ReturnType<typeof firstIdParentAnchor>): string | undefined {
  const parent = idAnchor !== undefined
    ? TAIL_FIELD_PARENT_RE.exec(prefix.slice(idAnchor.index))
    : TAIL_FIELD_PARENT_RE.exec(prefix)
  const parentValue = parent?.[2]
  return parentValue !== undefined && parentValue !== 'null' ? parentValue : undefined
}

function extractRole(prefix: string): string | undefined {
  const messageKey = prefix.indexOf('"message"')
  if (messageKey < 0) return undefined
  return TAIL_FIELD_ROLE_RE.exec(prefix.slice(messageKey))?.[1]
}

function oversizeLineFields(line: string): { type?: string; id?: string; role?: string; parentId?: string } {
  const prefix = boundedPrefix(line)
  const type = TAIL_FIELD_TYPE_RE.exec(prefix)?.[1]
  if (type === undefined) return {}
  if (type === 'custom_message' || type === 'custom') return tailAnchoredIdentity(line, type) // PRUNE-B4-5-CUSTOM-TAIL-GUARD
  const idAnchor = firstIdParentAnchor(prefix) // PRUNE2-C7-2-FIRST-ANCHOR
  const id = idAnchor?.id ?? TAIL_FIELD_ID_RE.exec(prefix)?.[1]
  const parentId = extractParentId(prefix, idAnchor)
  const role = extractRole(prefix)
  return {
    type,
    ...(id !== undefined ? { id } : {}),
    ...(parentId !== undefined ? { parentId } : {}),
    ...(role !== undefined ? { role } : {}),
  }
}

/** 先按原始行字节判阈值；超阈值只提取 type/id/role/parentId，不调用 JSON.parse。 */
export function scanTailLine(line: string, ordinal: number): TailLine {
  const bytes = Buffer.byteLength(line, 'utf8')
  if (bytes > TAIL_READ_INLINE_MAX_BYTES) {
    const fields = oversizeLineFields(line)
    return {
      ordinal,
      entryId: fields.id ?? '',
      type: fields.type,
      role: fields.role,
      parentId: fields.parentId,
      bytes,
      oversize: true,
    }
  }
  return scanRegularLine(line, bytes, ordinal)
}

/**
 * [PRUNE6-3-GUARD] 超阈值行的**零全文解码**扫行（scanTailFileChunk 字节空间切行的快路径）：
 * 增量拍的超阈值行只消费骨架字段（type/id/role/parentId + 字节数，正文按需解析走 B6-2 的
 * 窗口重读），整行 toString 是纯浪费——512KB 行的全文解码在 GC 压力下实测可到数十毫秒，
 * 直接打穿事件拍 p99 < 2ms 预算（F-N1）。本路径只解码锚定窗（行首前缀 / custom 行尾窗），
 * 字节数用切行偏移差（A3-1 口径：偏移差是真实字节长，解码串的 byteLength 对非法 UTF-8
 * 会算重）。字段提取与 scanTailLine 的超阈值分支同源（oversizeLineFields 单点）。
 *
 * 窗口解码宽度 = 字符窗 × 4（UTF-8 每字符最坏 4 字节）：解码 ≥ 字符窗字节数后按字符数
 * 截断，与「整行解码后 slice 同宽」取到同一窗口。
 */
const OVERSIZE_WINDOW_DECODE_SCALE = 4 // PRUNE6-3-GUARD

export function scanOversizeLineChunk(chunk: Buffer, start: number, end: number, ordinal: number): TailLine {
  const bytes = end - start
  const prefixDecodeEnd = Math.min(end, start + TAIL_FIELD_PREFIX_BYTES * OVERSIZE_WINDOW_DECODE_SCALE)
  const prefix = chunk.toString('utf8', start, prefixDecodeEnd).slice(0, TAIL_FIELD_PREFIX_BYTES)
  const type = TAIL_FIELD_TYPE_RE.exec(prefix)?.[1]
  let fields: { type?: string; id?: string; role?: string; parentId?: string } = {}
  if (type !== undefined) {
    if (type === 'custom_message' || type === 'custom') {
      // custom 类身份锚在行尾窗（B4-5）：行尾 2048 字符窗 × 4 解码后按字符数截断。
      const tailDecodeStart = Math.max(start, end - TAIL_FIELD_CUSTOM_TAIL_BYTES * OVERSIZE_WINDOW_DECODE_SCALE)
      const tail = chunk.toString('utf8', tailDecodeStart, end).slice(-TAIL_FIELD_CUSTOM_TAIL_BYTES)
      fields = tailAnchoredIdentity(tail, type)
    } else {
      fields = oversizeLineFields(prefix)
    }
  }
  return {
    ordinal,
    entryId: fields.id ?? '',
    type,
    role: fields.role,
    parentId: fields.parentId,
    bytes,
    oversize: true,
  }
}

/** 常规行（≤ 阈值）的解析与形状校验（scanTailLine 与 B6-2 窗口解析共用）。 */
function scanRegularLine(line: string, bytes: number, ordinal: number): TailLine {
  try {
    const parsed: unknown = JSON.parse(line)
    if (!isRecord(parsed)) return { ordinal, entryId: '', bytes, oversize: false, malformed: true }
    // [chat-log prune B4-2/B4-4] message 行形状校验：message 缺失 / null / role 非字符串 /
    // id 非字符串 → 按畸形行处理（有界跳过 + warn，不发确认帧、不进投影）——放行会在
    // 投影派生（dispatchEntry 读 message.role）抛 TypeError，把 session.history /
    // subscribe / 快照推送整条链路炸掉。合法形状才进 entry。
    if (parsed['type'] === 'message') {
      const message = parsed['message']
      const roleOk = isRecord(message) && typeof message['role'] === 'string'
      if (!roleOk || typeof parsed['id'] !== 'string') {
        return { ordinal, entryId: '', bytes, oversize: false, malformed: true } // PRUNE-B4-2-SHAPE-GUARD PRUNE-B4-4-ID-GUARD
      }
    }
    const message = isRecord(parsed['message']) ? parsed['message'] : undefined
    return {
      ordinal,
      entryId: typeof parsed['id'] === 'string' ? parsed['id'] : '',
      type: typeof parsed['type'] === 'string' ? parsed['type'] : undefined,
      role: typeof message?.['role'] === 'string' ? message['role'] : undefined,
      parentId: typeof parsed['parentId'] === 'string' || parsed['parentId'] === null ? parsed['parentId'] : undefined,
      entry: parsed as unknown as NonNullable<ConfirmedEntry['entry']>,
      bytes,
      oversize: false,
    }
  } catch {
    return { ordinal, entryId: '', bytes, oversize: false, malformed: true }
  }
}

export interface TailFileInitialization { // oe-exempt:20261202:framework:首次文件初始化契约，单实现常态
  cursor: number
  tailOrdinal: number
  tailEntryId?: string
  lastLineEntryId?: string
  logIdentity?: string
  /** 首次全量扫描同步建立 entryId → 物理行号映射，供 cursor 前缀页标注。 */
  ordinalByEntryId: Map<string, number>
  /** 首次全量扫描同步建立 entryId → parentId 映射，供文件链向上回溯（A3-2 叶子核对回退）。 */
  parentByEntryId: Map<string, string>
  ordinalMapComplete: boolean
  /** userEntryId → clientUuid，来自 taiji.client-msg-id custom entry。 */
  clientUuidByEntryId: Map<string, string>
}

interface TailScanAccumulator {
  tailEntryId?: string
  lastLineEntryId?: string
  logIdentity?: string
  ordinalByEntryId: Map<string, number>
  parentByEntryId: Map<string, string>
  clientUuidByEntryId: Map<string, string>
}

function createTailScanAccumulator(): TailScanAccumulator {
  return {
    ordinalByEntryId: new Map(),
    parentByEntryId: new Map(),
    clientUuidByEntryId: new Map(),
  }
}

function sessionEntryId(line: TailLine): string | undefined {
  return typeof line.entry?.['id'] === 'string' ? line.entry['id'] : undefined
}

function accumulateTailLine(acc: TailScanAccumulator, line: TailLine, ordinal: number): void {
  const mapping = clientMsgIdOf(line)
  if (mapping !== undefined) acc.clientUuidByEntryId.set(mapping.userEntryId, mapping.clientUuid)
  if (line.entryId === '') return
  acc.tailEntryId = line.entryId
  acc.lastLineEntryId = line.entryId
  acc.ordinalByEntryId.set(line.entryId, ordinal)
  if (typeof line.parentId === 'string') acc.parentByEntryId.set(line.entryId, line.parentId)
}

// [prune B5-5] 初始化路径的畸形行回执对齐 tick 路径口径（「malformed JSON ... ordinal=N」）：
// 坏行 entry 静默缺席时至少落一条 warn 指明文件与行号（一次性汇总，不逐行刷屏）。
function warnMalformedInitialization(malformedOrdinals: readonly number[], filePath: string): void {
  if (malformedOrdinals.length === 0) return // PRUNE2-B5-5-INIT-WARN
  const suffix = malformedOrdinals.length > INIT_WARN_MAX_ORDINALS ? ',…' : ''
  console.warn(`[tail-reader] initialization scan skipped ${malformedOrdinals.length} malformed JSON line(s) path=${filePath} ordinals=${malformedOrdinals.slice(0, INIT_WARN_MAX_ORDINALS).join(',')}${suffix}`)
}

function buildTailFileInitialization(
  completeEnd: number,
  lineCount: number,
  acc: TailScanAccumulator,
): TailFileInitialization {
  return {
    cursor: completeEnd,
    tailOrdinal: lineCount - 1,
    ...(acc.tailEntryId !== undefined ? { tailEntryId: acc.tailEntryId } : {}),
    ...(acc.lastLineEntryId !== undefined ? { lastLineEntryId: acc.lastLineEntryId } : {}),
    ...(acc.logIdentity !== undefined ? { logIdentity: acc.logIdentity } : {}),
    ordinalByEntryId: acc.ordinalByEntryId,
    parentByEntryId: acc.parentByEntryId,
    ordinalMapComplete: true,
    clientUuidByEntryId: acc.clientUuidByEntryId,
  }
}

export function initializeTailFile(
  filePath: string,
  recentLines: TailLine[],
): TailFileInitialization {
  // B5-1：open 前后双检（stat regular → open → fstat 同 inode regular）后经 fd 读全量——
  // 路径被 FIFO/设备/目录占位时抛 TailNotRegularFileError 走初始化失败降级出口，绝不阻塞读。
  const buffer = withRegularFileFd(filePath, (fd, fileSize) => readFullyFromFd(fd, fileSize)) // PRUNE-B5-1-FD-GUARD
  const completeEnd = buffer.lastIndexOf(NEWLINE_BYTE) + 1
  const lines = stripUtf8Bom(buffer.subarray(0, completeEnd).toString('utf8')).split('\n')
  if (lines.at(-1) === '') lines.pop()
  const acc = createTailScanAccumulator()
  // 全量静默扫描（filelog R10/R11）：无论是否携带待确认帧，初始化都做同一件事——读 header
  // 建立日志身份（带 pending 初始化漏读 header 会让整文件改写漏检）、建 entryId→ordinal 与
  // clientUuid 索引、保留尾部 recentLines 作配对候选；游标定位到 EOF，不发任何确认帧
  //（历史行由快照承载，首个事件是 message_end 也不会全量重放历史）。
  const malformedOrdinals: number[] = []
  for (let ordinal = 0; ordinal < lines.length; ordinal += 1) {
    const raw = lines[ordinal]!
    if (raw.trim() === '') continue
    const line = scanTailLine(raw, ordinal)
    if (line.malformed === true) {
      malformedOrdinals.push(ordinal)
      continue
    }
    rememberRecentLine(recentLines, line)
    if (line.type === 'session') {
      acc.logIdentity = sessionEntryId(line) ?? acc.logIdentity
      continue
    }
    accumulateTailLine(acc, line, ordinal)
  }
  warnMalformedInitialization(malformedOrdinals, filePath)
  return buildTailFileInitialization(completeEnd, lines.length, acc)
}

/**
 * 首行身份读结果（B5-2 严格分流）：`status:'ok'` 才允许参与「文件身份变化」判定
 * （id 缺省 = header 不可解析，identity 判定按不可核对处理）；`status:'error'` = 瞬时读失败
 * （EACCES / EISDIR / EBUSY / 非常规文件占位），调用方必须走读失败降级出口——保留上一良好
 * 状态、游标不前进、不递增 pathVersion、不推快照。ENOENT 归 ok（文件尚未建立是常态，
 * AGENTS「pi session 文件延迟写入」）。
 */
type TailIdentityRead =
  | { status: 'ok'; id?: string; bytesRead: number }
  | { status: 'error'; reason: string; bytesRead: 0 }

/** 只读首行 header 的 session.id；用于识别整文件改写，不读取正文（身份读有界 = 首块 4KB）。 */
export function readTailFileIdentityInfo(filePath: string | undefined): TailIdentityRead {
  if (filePath === undefined) return { status: 'ok', bytesRead: 0 }
  try {
    return withRegularFileFd(filePath, (fd) => {
      const buffer = LOG_IDENTITY_BUFFER
      const bytesRead = readSync(fd, buffer, 0, buffer.length, 0)
      const headerText = stripUtf8Bom(buffer.toString('utf8', 0, bytesRead)) // PRUNE-B5-4-BOM-GUARD
      if (bytesRead === buffer.length && !headerText.includes('\n')) {
        console.warn(`[tail-reader] identity header may be truncated path=${filePath}`)
      }
      const firstLine = headerText.split('\n')[0] ?? ''
      try {
        const parsed: unknown = JSON.parse(firstLine)
        return {
          status: 'ok' as const,
          bytesRead,
          ...(isRecord(parsed) && parsed['type'] === 'session' && typeof parsed['id'] === 'string' ? { id: parsed['id'] } : {}),
        }
      } catch {
        return { status: 'ok' as const, bytesRead }
      }
    })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'ok', bytesRead: 0 }
    if (error instanceof TailNotRegularFileError) {
      console.warn(`[tail-reader] identity read refused non-regular file path=${filePath}: ${error.message}`)
      return { status: 'error', reason: error.message, bytesRead: 0 }
    }
    console.warn(`[tail-reader] identity read failed path=${filePath}:`, error)
    return { status: 'error', reason: String(error), bytesRead: 0 }
  }
}

export function readTailChunk(filePath: string, cursor: number, length: number): { bytesRead: number; chunk: Buffer } {
  if (TAIL_READ_BUFFER === undefined || TAIL_READ_BUFFER.length < length) TAIL_READ_BUFFER = Buffer.allocUnsafe(length)
  const buffer = TAIL_READ_BUFFER
  // B5-1：增量读同样走常规文件守卫（路径被置换成 FIFO 时抛错给调用方降级，不阻塞读）。
  return withRegularFileFd(filePath, (fd) => {
    const bytesRead = readSync(fd, buffer, 0, length, cursor)
    return { bytesRead, chunk: buffer.subarray(0, bytesRead) }
  })
}

export function stableDigest(value: unknown): string {
  return JSON.stringify(value)
}

/** 快照全量读结果（B5-2）：`readFailed` 在场 = 本次读失败，调用方不得把 entries 当真值用。 */
interface TailFileEntriesRead {
  entries: TailFileEntry[]
  /** 读失败原因（EACCES / 非常规文件等瞬时读错误）；ENOENT（文件未建立）不算失败。 */
  readFailed?: string
  /**
   * [prune B6-2] includeOversizeBodies 时超阈值行的**原始行文本**（ordinal → line）：
   * 读阶段不解析（D-29 窗口语义——只有进入最终窗口的超阈值行才由调用方按需 JSON.parse，
   * 窗口外行只保留骨架）；本次装配结束即丢弃，不构成常驻副本。
   */
  oversizeRawByOrdinal?: Map<number, string>
}

export function readTailFileEntries(
  filePath: string | undefined,
  cursor: number,
  includeOversizeBodies = false,
): TailFileEntriesRead {
  if (filePath === undefined) return { entries: [] }
  let text: string
  try {
    // B5-1：常规文件守卫下的有界读（open 前 stat + open 后 fstat 同 inode 双检）；
    // 只读 cursor 前缀段（快照窗口 = 游标前的文件前缀，filelog 设计）。
    const buffer = withRegularFileFd(filePath, (fd, fileSize) =>
      readFullyFromFd(fd, fileSize, cursor > 0 ? Math.min(fileSize, cursor) : 0))
    text = stripUtf8Bom(buffer.toString('utf8'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [] }
    const reason = error instanceof TailNotRegularFileError ? error.message : String(error)
    console.warn(`[tail-reader] snapshot read failed path=${filePath}:`, reason)
    return { entries: [], readFailed: reason }
  }
  const entries: TailFileEntry[] = []
  const oversizeRawByOrdinal = includeOversizeBodies ? new Map<number, string>() : undefined
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    if (line.trim() === '') continue
    const scanned = scanTailLine(line, index)
    if (scanned.malformed === true || scanned.type === 'session') continue
    const entry = scanned.entry as unknown as Record<string, unknown> | undefined
    // [prune B6-2] 超阈值正文不在读阶段解析：显式 history（includeOversizeBodies）的按需读
    // 按**窗口**收敛（D-29）——全文件每条超阈值行 JSON.parse 的同步耗时随全会话超阈值字节
    // 线性增长并阻塞事件循环；原始行暂存给调用方，窗口内的行才解析。
    if (scanned.oversize && oversizeRawByOrdinal !== undefined) oversizeRawByOrdinal.set(index, line) // PRUNE2-B6-2-WINDOW-PARSE
    entries.push({
      ordinal: index,
      entryId: scanned.entryId,
      type: scanned.type,
      role: scanned.role,
      parentId: scanned.parentId,
      bytes: scanned.bytes,
      oversize: scanned.oversize,
      ...(entry !== undefined ? { entry } : {}),
    })
  }
  return { entries, ...(oversizeRawByOrdinal !== undefined ? { oversizeRawByOrdinal } : {}) }
}

/** [prune C7-6] 活跃路径回溯结果契约（[prune B5-3]：chainBreak 在场 = 回溯中断于 parentId 指向缺失 entry），不对外导出。 */
interface ActivePathSelection {
  entries: TailFileEntry[]
  chainBreak?: { entryId: string; parentId: string }
}

export function selectActiveEntries(entries: readonly TailFileEntry[]): ActivePathSelection {
  return selectActiveEntriesFromLeaf(entries, entries.at(-1)?.entryId)
}

export function selectActiveEntriesFromLeaf(entries: readonly TailFileEntry[], leafEntryId: unknown): ActivePathSelection {
  if (entries.length === 0 || leafEntryId === null) return { entries: [] }
  const byId = new Map<string, TailFileEntry>()
  for (const item of entries) {
    if (item.entryId !== '') byId.set(item.entryId, item)
  }
  const active = new Set<string>()
  let current = typeof leafEntryId === 'string' ? byId.get(leafEntryId) : entries.at(-1)
  while (current !== undefined) {
    const id = current.entryId
    if (id === '' || active.has(id)) break
    active.add(id)
    // [prune B5-3] parentId 指向缺失 entry = 活跃路径在此断裂（断点之前的全部历史掉出）：
    // 显式上交断点，由调用方落 warn + pathVersion 递增（或按文件身份变化语义处置），不得静默吞。
    if (typeof current.parentId === 'string') {
      const parent = byId.get(current.parentId)
      if (parent === undefined) {
        return {
          entries: entries.filter((item) => item.entryId === '' || active.has(item.entryId)),
          chainBreak: { entryId: id, parentId: current.parentId }, // PRUNE2-B5-3-CHAIN-BREAK
        }
      }
      current = parent
      continue
    }
    current = undefined
  }
  return { entries: entries.filter((item) => item.entryId === '' || active.has(item.entryId)) }
}

export function countUserTurns(entries: readonly TailFileEntry[]): number {
  return entries.filter((item) => item.entry?.type === 'message'
    && isRecord(item.entry.message)
    && item.entry.message['role'] === 'user').length
}

/**
 * [prune B6-2] 窗口参数钳制：非有限 / 非正数 / 超出默认预算的请求值回落默认预算——
 * NaN 序列化进缓存键为 null、1e9/1e15 这类值会把窗口放大成整文件（显式 history 的按需读
 * 随之整文件解析）。上限 = HISTORY_BUDGET 默认预算：显式请求只能收窄，不能放大。
 * [prune RV-13] cursor 翻页形状（history-reader selectIndexWindow / tailReadCompat）与快照
 * 形状共用本助手——同一 RPC 的两条窗口形状必须同口径。
 */
export function clampWindowValue(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0 || value > fallback) return fallback
  return value
}

export function selectWindowEntries(
  entries: readonly TailFileEntry[],
  query?: { limitTurns?: number; maxBytes?: number },
): TailFileEntry[] {
  const limitTurns = clampWindowValue(query?.limitTurns, HISTORY_BUDGET.RECENT_TURNS) // PRUNE2-B6-2-WINDOW-CLAMP
  const maxBytes = clampWindowValue(query?.maxBytes, HISTORY_BUDGET.MAX_BYTES)
  let turns = 0
  let bytes = 0
  let start = entries.length
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const item = entries[index]!
    const isUser = item.entry?.type === 'message'
      && isRecord(item.entry.message)
      && item.entry.message['role'] === 'user'
    const lineBytes = item.bytes
    if (turns >= limitTurns || (turns > 0 && bytes + lineBytes > maxBytes)) break
    if (isUser) turns += 1
    bytes += lineBytes
    start = index
  }
  return entries.slice(start)
}
