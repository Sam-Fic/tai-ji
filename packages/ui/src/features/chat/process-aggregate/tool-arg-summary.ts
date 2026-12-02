/**
 * 工具参数摘要文本（过程卡行组件与右抽屉 toolCall tab 面板共用：SegmentToolRow / AggregateHoverCard /
 * renderer ToolCallDetailPanel 的目标行单源；经 @taiji/ui 顶层 barrel 导出）。
 *
 * 字段序 command/path/pattern/query/code 是展示级提取（覆盖高频工具：bash→command、
 * read/write/edit→path、grep→pattern、tool_search→query、codemode→code），非成员资格
 * 判定。三个变体对应三档回退义务：
 * - 行内窄行（SegmentToolRow）：未覆盖形态回退空串（超宽省略是模板层约束，长 JSON 不进窄行）；
 * - 悬停预览（AggregateHoverCard）：字段截断，object 回退深度 / 节点 / 字符有界 JSON；
 * - 完整参数通道（右抽屉）：未覆盖形态回退单行 JSON（完整参数义务）。
 * 归并边界：ToolRow.vue argPath 是近似但不同形的既有实现（无 v.length>0 命中检查、不接
 * string input 原样透传、无 JSON 回退），行为细节属真差异，不并入本单源。
 */
/** 参数摘要字段序（命中优先级从高到低）。 */
const TOOL_ARG_SUMMARY_KEYS = ['command', 'path', 'pattern', 'query', 'code'] as const

/**
 * 字段序命中文本；undefined = 未覆盖形态（string input 原样返回，object 按字段序取第一个
 * 非空 string 值）。回退策略由调用方决定（见本文件头注释的三档义务）。
 */
export function toolArgFieldText(input: unknown): string | undefined {
  if (typeof input === 'string') return input
  if (input && typeof input === 'object') {
    const obj = input as Record<string, unknown>
    for (const key of TOOL_ARG_SUMMARY_KEYS) {
      const v = obj[key]
      if (typeof v === 'string' && v.length > 0) return v
    }
  }
  return undefined
}

/**
 * 有界预览预算：字段 / 输出单行 / JSON 预览各自封顶，截断符计入预算。
 */
export const TOOL_ARG_PREVIEW_MAX_CHARS = 500
export const TOOL_OUTPUT_PREVIEW_MAX_LINES = 8
export const TOOL_OUTPUT_PREVIEW_MAX_LINE_CHARS = 500

const JSON_PREVIEW_MAX_CHARS = 800
const JSON_PREVIEW_MAX_DEPTH = 4
const JSON_PREVIEW_MAX_NODES = 32
const JSON_CONTROL_CHAR_MAX = 0x20
const UTF16_HIGH_SURROGATE_START = 0xD800
const UTF16_HIGH_SURROGATE_END = 0xDBFF
const UTF16_LOW_SURROGATE_START = 0xDC00
const UTF16_LOW_SURROGATE_END = 0xDFFF

/** 按 UTF-16 预算截取，但绝不留下孤立的高/低代理项。 */
function slicePreviewRange(text: string, start: number, end: number): string {
  if (end > start && end < text.length) {
    const before = text.charCodeAt(end - 1)
    const after = text.charCodeAt(end)
    if (before >= UTF16_HIGH_SURROGATE_START && before <= UTF16_HIGH_SURROGATE_END && after >= UTF16_LOW_SURROGATE_START && after <= UTF16_LOW_SURROGATE_END) end -= 1
  }
  return text.slice(start, end)
}

function truncatePreviewText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${slicePreviewRange(text, 0, maxChars - 1)}…` : text
}

/** 输出预览按换行位置扫描，只消费前 8 行；不分配全文行数组。 */
export function toolOutputPreviewText(raw: string): string {
  if (!raw) return ''
  const lines: string[] = []
  let start = 0
  while (lines.length < TOOL_OUTPUT_PREVIEW_MAX_LINES) {
    const end = raw.indexOf('\n', start)
    const lineEnd = end === -1 ? raw.length : end
    const previewEnd = Math.min(lineEnd, start + TOOL_OUTPUT_PREVIEW_MAX_LINE_CHARS)
    const truncated = previewEnd < lineEnd
    const textEnd = truncated ? previewEnd - 1 : previewEnd
    lines.push(slicePreviewRange(raw, start, textEnd) + (truncated ? '…' : ''))
    if (end === -1) break
    start = end + 1
  }
  return lines.join('\n')
}

interface JsonPreviewState {
  chunks: string[]
  length: number
  nodes: number
  stopped: boolean
}

function appendJsonText(state: JsonPreviewState, text: string): void {
  if (state.stopped) return
  const remaining = JSON_PREVIEW_MAX_CHARS - state.length
  if (text.length > remaining) {
    if (remaining > 0) {
      const part = slicePreviewRange(text, 0, remaining - 1)
      state.chunks.push(part, '…')
      state.length += part.length + 1
    } else {
      // 恰好写满预算时仍需显式截断标记：替换末字符，不突破字符上限。
      const last = state.chunks.length - 1
      const lastChunk = state.chunks[last]
      state.chunks[last] = slicePreviewRange(lastChunk, 0, lastChunk.length - 1)
      state.chunks.push('…')
    }
    state.stopped = true
    return
  }
  state.chunks.push(text)
  state.length += text.length
}

/** 逐字符写 JSON 字符串，避免为超长字段先构造完整转义串。 */
function appendJsonString(state: JsonPreviewState, value: string): void {
  appendJsonText(state, '"')
  for (const char of value) {
    if (state.stopped) return
    const code = char.charCodeAt(0)
    const escaped = char === '"' || char === '\\'
      ? `\\${char}`
      : code < JSON_CONTROL_CHAR_MAX
        ? JSON.stringify(char)
        : char
    appendJsonText(state, escaped)
  }
  appendJsonText(state, '"')
}

function appendJsonArray(state: JsonPreviewState, value: unknown[], depth: number, ancestors: Set<object>): void {
  appendJsonText(state, '[')
  for (let i = 0; i < value.length && !state.stopped; i += 1) {
    if (i > 0) appendJsonText(state, ',')
    appendJsonValue(state, value[i], depth + 1, ancestors)
  }
  appendJsonText(state, ']')
}

function appendJsonObject(state: JsonPreviewState, value: object, depth: number, ancestors: Set<object>): void {
  appendJsonText(state, '{')
  let first = true
  for (const key in value) {
    if (state.stopped) break
    if (!Object.prototype.hasOwnProperty.call(value, key)) continue
    if (state.nodes >= JSON_PREVIEW_MAX_NODES) {
      appendJsonText(state, first ? '…' : ',…')
      break
    }
    if (!first) appendJsonText(state, ',')
    first = false
    appendJsonString(state, key)
    appendJsonText(state, ':')
    appendJsonValue(state, (value as Record<string, unknown>)[key], depth + 1, ancestors)
  }
  appendJsonText(state, '}')
}

function appendJsonValue(state: JsonPreviewState, value: unknown, depth: number, ancestors: Set<object>): void {
  if (state.stopped) return
  if (state.nodes >= JSON_PREVIEW_MAX_NODES) {
    appendJsonText(state, '…')
    state.stopped = true
    return
  }
  state.nodes += 1

  if (typeof value === 'string') {
    appendJsonString(state, value)
    return
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') {
    appendJsonText(state, String(value))
    return
  }
  if (typeof value !== 'object') {
    appendJsonText(state, JSON.stringify(value) ?? 'null')
    return
  }
  if (depth >= JSON_PREVIEW_MAX_DEPTH || ancestors.has(value)) {
    appendJsonText(state, '"[Truncated]"')
    return
  }

  ancestors.add(value)
  if (Array.isArray(value)) {
    appendJsonArray(state, value, depth, ancestors)
  } else {
    appendJsonObject(state, value, depth, ancestors)
  }
  ancestors.delete(value)
}

/**
 * 悬停卡专用参数预览：字段截断；object fallback 直接增量写 JSON，深度 / 节点 / 字符
 * 三 budget 同时封顶，循环引用与不可序列化值安全降级，不对完整对象 JSON.stringify。
 */
export function toolArgPreviewText(input: unknown): string {
  let field: string | undefined
  try {
    field = toolArgFieldText(input)
  } catch {
    return ''
  }
  if (field !== undefined) return truncatePreviewText(field, TOOL_ARG_PREVIEW_MAX_CHARS)
  if (input && typeof input === 'object') {
    const state: JsonPreviewState = { chunks: [], length: 0, nodes: 0, stopped: false }
    try {
      appendJsonValue(state, input, 0, new Set())
      return state.chunks.join('')
    } catch {
      return ''
    }
  }
  return ''
}

/** 字段序命中 + 单行 JSON 回退（完整参数通道变体；JSON 序列化抛错按空串）。 */
export function toolArgSummaryText(input: unknown): string {
  const field = toolArgFieldText(input)
  if (field !== undefined) return field
  if (input && typeof input === 'object') {
    try {
      return JSON.stringify(input)
    } catch {
      return ''
    }
  }
  return ''
}
