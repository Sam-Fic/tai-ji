/**
 * read action 的筛选与渲染纯函数模块（单一事实源）。
 *
 * read = 在 entry 时间线上按 kind（user/assistant/error/thinking/toolcall/toolresult/
 * bash/notice/custom/compaction）与 id 区间（fromId/toId 闭区间）圈选内容，全文原样
 * 输出（无硬截断——体积保护唯一形态是无损外置，落盘逻辑在 tool-handler 的 doRead）。
 *
 * 本模块零 I/O、零 pi 依赖：输入 Entry[]（pi JSONL parse 或 zcode converter 直出的
 * canonical Entry），输出块列表与统计。kind 判别与提取函数在此集中（分类判别的
 * 单一事实源），tool-handler 只做薄编排。
 *
 * 字段读取防御：zcode 数据源不经 parse.ts（converter 直出 Entry），顶层/ message
 * 侧新字段可能缺省——逐字段 typeof 守卫读取，缺失即跳过对应展示段，不伪造。
 */
import type { Entry } from '@zhushanwen/session-core'
import { READ_KINDS, type ReadKind } from '@zhushanwen/session-core/port'
import { buildTreeView } from './core/tree.js'
import { extractToolCalls } from './core/toolcall.js'
import { textBlockParts } from './core/render.js'
import { err } from './handler-utils.js'

// ---------------------------------------------------------------------------
// kind 词表
// ---------------------------------------------------------------------------

/**
 * read 正文内联上限（字符）：超过即触发无损外置（完整 body 落盘 mkdtemp 临时文件，
 * 正文给路径 + 前 N 字符预览）。唯一的体积保护形态——正文本身无任何截断
 * （禁止任意硬截断红线：无损外置不算截断）。
 */
export const MAX_INLINE_OUTPUT_CHARS = 200_000

// ReadKind / READ_KINDS 单源在 @zhushanwen/session-core/port（SessionReadQuery.types 同型），此处转出供 reader 内消费。
export { READ_KINDS, type ReadKind }

type _KindExhaustive = Exclude<ReadKind, (typeof READ_KINDS)[number]>
const _KIND_EXHAUSTIVE: _KindExhaustive extends never ? true : [_KindExhaustive] = true
void _KIND_EXHAUSTIVE

/** 同 entry 多 kind 命中时的节展示顺序（固定序，保证输出确定性）。 */
const KIND_DISPLAY_ORDER: readonly ReadKind[] = READ_KINDS

export type ReadFilterParams = {
  /** 圈选种类；空/缺省 = 默认纯对话（user text + assistant text + error/aborted 标注） */
  types?: readonly ReadKind[]
  /** 起始 entry id（完整 id 或唯一前缀，闭区间含本条） */
  fromId?: string
  /** 结束 entry id（完整 id 或唯一前缀，闭区间含本条） */
  toId?: string
  /** 在筛选结果正文上再做大小写不敏感子串匹配 */
  keyword?: string
  /** true = 全部 entry 文件顺序（含旁支）；缺省 = 主链（leafPath）顺序 */
  allBranches?: boolean
}

/** 单条 entry 的渲染块（一个 entry 至多一个块）。 */
export type ReadBlock = {
  id: string
  kinds: ReadKind[]
  /** 块全文（头行 + 各节），keyword 过滤与外置计量用 */
  text: string
}

export type ReadRenderResult = {
  blocks: ReadBlock[]
  /** 渲染正文（blocks join '\n\n'） */
  body: string
  /** 实际产块数（keyword 过滤后） */
  matchedCount: number
  /** 读取序列全长（区间前的视图序列） */
  sequenceLength: number
  /** 实际生效区间（索引闭区间；序列空时 undefined） */
  range?: { start: number; end: number; startId: string; endId: string }
  /** error kind 命中统计（omitted = 已被 pi 自动恢复省略的中间失败） */
  errorStats: { total: number; omitted: number }
}

// ---------------------------------------------------------------------------
// 视图序列与区间解析
// ---------------------------------------------------------------------------

/**
 * 读取序列：缺省沿 buildTreeView().leafPath 主链顺序（pi 重开视角的当前对话线）；
 * allBranches = 原 entries 文件顺序全量（含旁支）。同 id 后写覆盖先写（与 tree.ts
 * 索引语义一致），主链 id 映射不到（理论不可达）跳过。
 */
export function sequenceForView(entries: Entry[], allBranches?: boolean): Entry[] {
  if (allBranches) return entries
  const index = new Map<string, Entry>()
  for (const e of entries) index.set(e.id, e)
  return buildTreeView(entries).leafPath.flatMap((id) => {
    const e = index.get(id)
    return e !== undefined ? [e] : []
  })
}

/** 错误提示候选列出上限（错误提示不是正文，克制列出 + 报总数）。 */
const ID_CANDIDATE_LIST_LIMIT = 20
/** 零命中示例取样份数（首/中/尾三态）的分段除数（取中点下标）。 */
const SAMPLE_MIDPOINT_DIVISOR = 2
/** JSON 序列化缩进空格数（全文可读形态，同 JSON.stringify 默认推荐）。 */
const JSON_INDENT_SPACES = 2

/**
 * query（完整 id 或前缀）→ 序列内索引。
 * 精确优先；前缀恰一命中用之；零命中 / 多命中抛带 👉 恢复指引的 Error。
 */
function resolveEntryIndex(seq: Entry[], query: string, paramName: 'fromId' | 'toId'): number {
  const exact = seq.findIndex((e) => e.id === query)
  if (exact >= 0) return exact
  const hits: number[] = []
  for (let i = 0; i < seq.length; i++) {
    if (seq[i]!.id.startsWith(query)) hits.push(i)
  }
  if (hits.length === 1) return hits[0]!
  if (hits.length === 0) {
    const samples: string[] = []
    if (seq.length > 0) {
      for (const idx of [0, Math.floor((seq.length - 1) / SAMPLE_MIDPOINT_DIVISOR), seq.length - 1]) {
        const id = seq[idx]?.id
        if (id !== undefined && !samples.includes(id)) samples.push(id)
      }
    }
    throw err(
      `${paramName} "${query}" 在该 session 的读取序列中无匹配。` +
        (samples.length > 0 ? `序列内示例 entry id：${samples.join(' / ')}。` : '') +
        `👉 用 expand/detail/read 输出条目头部的完整 entry id（方括号内原文）重试。`,
    )
  }
  const shown = hits.slice(0, ID_CANDIDATE_LIST_LIMIT).map((i) => seq[i]!.id)
  throw err(
    `${paramName} "${query}" 前缀不唯一（${hits.length} 个候选）：${shown.join(' / ')}` +
      `${hits.length > shown.length ? ` …等共 ${hits.length} 个` : ''}。` +
      `👉 输入更长前缀或完整 entry id 重试。`,
  )
}

/** fromId/toId → 闭区间索引。fromId 位于 toId 之后显式报错（不静默给空）。 */
function resolveRange(
  seq: Entry[],
  params: ReadFilterParams,
): ReadRenderResult['range'] {
  if (seq.length === 0) return undefined
  const last = seq.length - 1
  let start = 0
  let end = last
  if (params.fromId !== undefined && params.fromId !== '') {
    start = resolveEntryIndex(seq, params.fromId, 'fromId')
  }
  if (params.toId !== undefined && params.toId !== '') {
    end = resolveEntryIndex(seq, params.toId, 'toId')
  }
  if (start > end) {
    throw err(
      `fromId（${seq[start]?.id}）在序列中位于 toId（${seq[end]?.id}）之后，区间为空。` +
        `👉 交换 fromId/toId（时间线上早者为 fromId）重试。`,
    )
  }
  return { start, end, startId: seq[start]!.id, endId: seq[end]!.id }
}

// ---------------------------------------------------------------------------
// content 块级读取（局部守卫，zcode 直出形态缺字段安全降级）
// ---------------------------------------------------------------------------

type ContentBlockView = {
  type?: unknown
  text?: unknown
  thinking?: unknown
}

function blockArrayOf(content: unknown): ContentBlockView[] {
  if (!Array.isArray(content)) return []
  return content.filter((b): b is ContentBlockView => b !== null && typeof b === 'object')
}

/** text 块文本（与 render.ts textBlockParts 同口径：string content 直取，块取 text 字段）。 */
function textPartsJoined(content: unknown): string {
  return textBlockParts(content).join('\n')
}

/** thinking 块文本（thinking 字段优先，type==='thinking' 的 text 字段兜底，同 render.ts 口径）。 */
function thinkingText(content: unknown): string {
  const parts: string[] = []
  for (const b of blockArrayOf(content)) {
    if (b.type !== 'thinking') continue
    if (typeof b.thinking === 'string') parts.push(b.thinking)
    else if (typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join('\n')
}

/** image 块计数（toolresult/notice 展示占位标注用）。 */
function imageBlockCount(content: unknown): number {
  return blockArrayOf(content).filter((b) => b.type === 'image').length
}

// ---------------------------------------------------------------------------
// context_edit 恢复省略集（error 联动标注的事实源）
// ---------------------------------------------------------------------------

/**
 * pi 自动恢复省略集：`context_edit` 且 `replacement===null` 的 targetId 集合——
 * 这些 entry 是 pi 重试链上已被省略的中间失败（重放 LLM 上下文时不可见）。
 * replacement 非 null（改写体在场）不属于「省略」。
 */
export function collectRecoveredOmittedIds(entries: Entry[]): Set<string> {
  const ids = new Set<string>()
  for (const e of entries) {
    if (e.type === 'context_edit' && typeof e.targetId === 'string' && e.replacement === null) {
      ids.add(e.targetId)
    }
  }
  return ids
}

// ---------------------------------------------------------------------------
// kind 判别（单一事实源）与节文本提取
// ---------------------------------------------------------------------------

/**
 * kind 判别表（单一事实源）：每个 kind 一个谓词，Record 键覆盖 ReadKind 全集
 * （缺键即类型错误，与旧 switch 的 never 穷尽检查同构）。
 */
const KIND_PREDICATES: Record<ReadKind, (e: Entry) => boolean> = {
  user: (e) => e.message?.role === 'user',
  assistant: (e) => e.message?.role === 'assistant',
  error: (e) =>
    (e.message?.role === 'assistant' && e.message.stopReason === 'error') ||
    (e.message?.role === 'toolResult' && e.message.isError === true),
  thinking: (e) => e.message !== undefined && thinkingText(e.message.content) !== '',
  toolcall: (e) => e.message?.role === 'assistant' && extractToolCalls(e).length > 0,
  toolresult: (e) => e.message?.role === 'toolResult',
  bash: (e) => e.message?.role === 'bashExecution',
  notice: (e) => e.type === 'custom_message',
  custom: (e) => e.type === 'custom',
  compaction: (e) => e.type === 'compaction',
}

/** 该 entry 是否可能命中该 kind（与请求集合求交前的谓词层）。 */
function entryHasKind(e: Entry, kind: ReadKind): boolean {
  return KIND_PREDICATES[kind](e)
}

/** JSON 序列化（2 空格缩进全文；循环引用等序列化失败降级 String()，不静默丢）。 */
function jsonFull(v: unknown): string {
  try {
    return JSON.stringify(v, null, JSON_INDENT_SPACES) ?? String(v)
  } catch {
    return String(v)
  }
}

/**
 * 单 kind 节渲染表：每个 kind 一个纯函数（返回 undefined = 该 kind 在此 entry 无可
 * 展示正文，节省略），Record 键覆盖 ReadKind 全集（缺键即类型错误）。
 * 全文原样，不做任何截断（体积保护在 doRead 的无损外置层）。
 */
type KindSectionRenderer = (e: Entry, recoveredIds: Set<string>) => string | undefined

/** error 节的状态标注：pi 自动恢复省略集内的 entry 是重试链上被省略的中间失败。 */
function errorStatus(e: Entry, recoveredIds: Set<string>): string {
  return recoveredIds.has(e.id) ? 'omitted_recovered' : 'active_error'
}

/** exitCode 段：number / null 都展示（null = 进行中未退出）。 */
function pushBashExitCode(parts: string[], exitCode: unknown): void {
  if (typeof exitCode === 'number' || exitCode === null) parts.push(`exitCode=${String(exitCode)}`)
}

/** output 段：字符串原样；null（无输出）显式占位，不伪造空文本。 */
function pushBashOutput(parts: string[], output: unknown): void {
  if (typeof output === 'string' && output !== '') parts.push(output)
  else if (output === null) parts.push('(no output)')
}

const KIND_SECTIONS: Record<ReadKind, KindSectionRenderer> = {
  user: (e) => {
    const text = textPartsJoined(e.message?.content)
    return text === '' ? undefined : text
  },
  assistant: (e) => {
    const msg = e.message
    const parts: string[] = []
    const text = textPartsJoined(msg?.content)
    if (text !== '') parts.push(text)
    if (msg?.stopReason === 'error') parts.push(`[error] ${msg.errorMessage ?? 'Unknown error'}`)
    if (msg?.stopReason === 'aborted') parts.push('[aborted]')
    return parts.length > 0 ? parts.join('\n') : undefined
  },
  error: (e, recoveredIds) => {
    const msg = e.message
    const parts: string[] = []
    if (msg?.role === 'assistant') {
      const model = typeof msg.model === 'string' && msg.model !== '' ? ` · model=${msg.model}` : ''
      parts.push(`status=${errorStatus(e, recoveredIds)}${model}`)
      parts.push(msg.errorMessage ?? 'Unknown error')
      const text = textPartsJoined(msg.content)
      if (text !== '') parts.push(text)
      return parts.join('\n')
    }
    // toolResult isError 分支
    const text = textPartsJoined(msg?.content)
    const images = imageBlockCount(msg?.content)
    parts.push(`tool=${msg?.toolName ?? '?'} isError=true`)
    if (text !== '') parts.push(text)
    if (images > 0) parts.push(`[image ×${images}]`)
    return parts.join('\n')
  },
  thinking: (e) => {
    const text = thinkingText(e.message?.content)
    return text === '' ? undefined : text
  },
  toolcall: (e) => {
    const calls = extractToolCalls(e)
    if (calls.length === 0) return undefined
    const parts: string[] = []
    for (const tc of calls) {
      parts.push(`tool ${tc.name} · id=${tc.id}`)
      parts.push(jsonFull(tc.arguments))
    }
    return parts.join('\n')
  },
  toolresult: (e) => {
    const msg = e.message
    const parts: string[] = [`tool=${msg?.toolName ?? '?'} isError=${msg?.isError === true}`]
    const text = textPartsJoined(msg?.content)
    if (text !== '') parts.push(text)
    const images = imageBlockCount(msg?.content)
    if (images > 0) parts.push(`[image ×${images}]`)
    return parts.join('\n')
  },
  bash: (e) => {
    const msg = e.message
    const parts: string[] = []
    if (typeof msg?.command === 'string') parts.push(`$ ${msg.command}`)
    pushBashExitCode(parts, msg?.exitCode)
    pushBashOutput(parts, msg?.output)
    if (msg?.cancelled === true) parts.push('[cancelled]')
    if (msg?.excludeFromContext === true) parts.push('[excluded-from-context]')
    return parts.length > 0 ? parts.join('\n') : undefined
  },
  notice: (e) => {
    const parts: string[] = [`customType=${e.customType ?? '?'} display=${e.display === true}`]
    if (typeof e.content === 'string' && e.content !== '') parts.push(e.content)
    else if (e.content !== undefined && e.content !== null) {
      const text = textPartsJoined(e.content)
      parts.push(text !== '' ? text : jsonFull(e.content))
    }
    if (e.details !== undefined && e.details !== null) parts.push(`details:\n${jsonFull(e.details)}`)
    return parts.length > 0 ? parts.join('\n') : undefined
  },
  custom: (e) => {
    const parts: string[] = [`customType=${e.customType ?? '?'}`]
    if (e.data !== undefined) parts.push(jsonFull(e.data))
    return parts.join('\n')
  },
  compaction: (e) => {
    const parts: string[] = []
    if (typeof e.tokensBefore === 'number') parts.push(`tokensBefore=${String(e.tokensBefore)}`)
    if (typeof e.summary === 'string') parts.push(e.summary)
    else if (e.summary !== undefined) parts.push(jsonFull(e.summary))
    return parts.length > 0 ? parts.join('\n') : undefined
  },
}

/** 单 kind 节文本（分发到 KIND_SECTIONS 表；undefined = 无可展示正文）。 */
function kindSection(e: Entry, kind: ReadKind, recoveredIds: Set<string>): string | undefined {
  return KIND_SECTIONS[kind](e, recoveredIds)
}

// ---------------------------------------------------------------------------
// 头行渲染
// ---------------------------------------------------------------------------

/** ISO timestamp → HH:MM:SS（直接抽取 ISO 字面，不转时区，同 render.ts formatHHMM 口径扩展到秒）；失败返回空串。 */
function formatHMS(timestamp: string | undefined): string {
  if (timestamp === undefined) return ''
  const m = timestamp.match(/T(\d{2}:\d{2}:\d{2})/)
  return m ? m[1]! : ''
}

function formatBlockHeader(e: Entry, kinds: ReadKind[], recoveredIds: Set<string>): string {
  const bits: string[] = [kinds.join('+')]
  const time = formatHMS(e.timestamp)
  if (time !== '') bits.push(time)
  if (kinds.includes('error')) {
    const msg = e.message
    const omitted = recoveredIds.has(e.id)
    const status =
      msg?.role === 'assistant' ? (omitted ? 'status=omitted_recovered' : 'status=active_error') : undefined
    if (status !== undefined) bits.push(status)
  }
  return `[${e.id}] ${bits.join(' ')}`
}

// ---------------------------------------------------------------------------
// 主渲染
// ---------------------------------------------------------------------------

/** 单 entry 的 kind 命中集合：defaultMode = 纯对话只认 user text / assistant text（含标注），
 * 其余 kind 不命中；显式 types 模式按 KIND_DISPLAY_ORDER 求交。空数组 = 不产出块。 */
function matchedKinds(e: Entry, defaultMode: boolean, requested: readonly ReadKind[]): ReadKind[] {
  if (defaultMode) {
    const isUser = entryHasKind(e, 'user')
    if (!isUser && !entryHasKind(e, 'assistant')) return []
    return [isUser ? 'user' : 'assistant']
  }
  return KIND_DISPLAY_ORDER.filter((k) => requested.includes(k) && entryHasKind(e, k))
}

/** 单 entry 块全文（头行 + 各节拼接；keyword 不命中返回 undefined，不产出块）。 */
function buildBlockText(e: Entry, kinds: ReadKind[], recoveredIds: Set<string>, keyword: string | undefined): string | undefined {
  const sections: string[] = []
  for (const k of kinds) {
    const s = kindSection(e, k, recoveredIds)
    if (s !== undefined && s !== '') sections.push(s)
  }
  if (sections.length === 0) return undefined
  const text = [formatBlockHeader(e, kinds, recoveredIds), ...sections].join('\n')
  if (keyword !== undefined && !text.toLowerCase().includes(keyword)) return undefined
  return text
}

/**
 * 按参数筛选并渲染 read 块序列。
 *
 * 顺序契约：输出保持视图序列（时间线）原始先后顺序，不按 kind 分组重排。同 entry
 * 多 kind 命中合并为一个块（KIND_DISPLAY_ORDER 节序）。默认（types 缺省/空）只产
 * 纯对话块（user text / assistant text+error 标注），完全跳过 toolResult/bashExecution/
 * custom_message 等。
 *
 * 区间/前缀错误抛 Error（含 👉），由 handler 统一走既有错误通道。
 */
export function renderReadBlocks(entries: Entry[], params: ReadFilterParams): ReadRenderResult {
  const seq = sequenceForView(entries, params.allBranches)
  const range = resolveRange(seq, params)
  const recoveredIds = collectRecoveredOmittedIds(entries)

  const requested = (params.types ?? []).filter((t): t is ReadKind => (READ_KINDS as readonly string[]).includes(t))
  // 显式传了非空 types（即便全部非法被过滤光）也不回退默认对话——静默回退会把工具调用
  // 当对话文本吐出误导调用方；非空 types 无合法项时自然产出空结果。
  const defaultMode = params.types === undefined || params.types.length === 0

  const keyword = params.keyword?.toLowerCase() ?? undefined

  const blocks: ReadBlock[] = []
  const errorStats = { total: 0, omitted: 0 }
  if (range === undefined) {
    return { blocks, body: '', matchedCount: 0, sequenceLength: seq.length, errorStats }
  }
  for (let i = range.start; i <= range.end; i++) {
    const e = seq[i]!
    const kinds = matchedKinds(e, defaultMode, requested)
    if (kinds.length === 0) continue
    const text = buildBlockText(e, kinds, recoveredIds, keyword)
    if (text === undefined) continue
    if (kinds.includes('error')) {
      errorStats.total++
      if (recoveredIds.has(e.id)) errorStats.omitted++
    }
    blocks.push({ id: e.id, kinds, text })
  }

  return {
    blocks,
    body: blocks.map((b) => b.text).join('\n\n'),
    matchedCount: blocks.length,
    sequenceLength: seq.length,
    range,
    errorStats,
  }
}
