/**
 * pi tool-result 数据归一（W1 提取的深模块）。
 *
 * 消除实时路径（event-adapter.handleToolExecutionEnd）和历史路径
 *（message-converter toolResult 分支）重复的归一逻辑：三态判定（string /
 * content-array / 其他对象）+ stripAnsi + images/details 提取。
 *
 * 设计要点：
 * - details 来自 `raw.details`（实时路语义：raw 即 event.result，pi 把 __gui__ 等放 result 内）。
 *   历史路径传 toolResult（顶层无 result 包装），归一返回的 details 通常为 undefined，
 *   由调用方独立透传顶层 toolResult.details（message-converter 已保留该逻辑）。
 * - outputRaw 仅在 raw 含 ANSI 时出现（与 output 不同），用于对称恢复对话流状态（关键规则 9）。
 */

/** 归一后的工具结果。 */
export interface NormalizedToolResult {
  /** 归一化后的纯文本 output（已剥离 ANSI）。 */
  output: string
  /** 原始文本（含 ANSI 转义），仅当 raw 含 ANSI 时出现。有 ANSI 时 outputRaw !== output。 */
  outputRaw?: string
  /** 工具结构化细节（如 __gui__），来自 raw.details（仅当对象且非数组）。 */
  details?: Record<string, unknown>
  /** 提取出的 image 块（来自 content-array 的 type==='image' 块，过滤空 data）。 */
  images?: Array<{ data: string; mimeType: string }>
  /**
   * pi 权威工具执行耗时（毫秒）。来源 = 显式第二参数（live 事件 tool_execution_end 顶层
   * durationMs）或 raw 自带的 durationMs（历史 toolResult 消息体）；缺省 = pi 未提供
   * （旧会话文件，或 pi 的 immediate / aborted / 截断路径）——透传不估算。
   */
  durationMs?: number
}

/** Strip ANSI escape sequences from text (pi RPC mode sends raw escape codes for themed output) */
const ANSI_REGEX = /\x1b\[[0-9;]*m/g

/** Strip ANSI escape sequences — 单一定义点，被 event-adapter / message-converter 共享。 */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, '')
}

/** durationMs 是外部宽形态数据：仅有限非负数采信，负值 / NaN 视为缺省（不钳值、不伪造）。 */
function readDurationMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** 归一中间形态：output / outputRaw / images 三键恒在（值为 undefined 表示不产出）。 */
interface NormalizedRawOutput {
  output: string
  outputRaw: string | undefined
  images: Array<{ data: string; mimeType: string }> | undefined
}

/** content 数组形态：提取 text（join '\\n'）+ images，output=stripAnsi(text)。 */
function normalizeContentArray(contentArr: Array<Record<string, unknown>>): NormalizedRawOutput {
  const rawText = contentArr
    .filter((c) => c.type === 'text')
    .map((c) => (c.text as string) ?? '')
    .join('\n')
  const output = stripAnsi(rawText)
  const outputRaw = output !== rawText ? rawText : undefined
  const imageBlocks = contentArr
    .filter((c) => c.type === 'image')
    .map((c) => ({ data: String(c.data ?? ''), mimeType: String(c.mimeType ?? '') }))
    .filter((img) => img.data !== '' || img.mimeType !== '')
  return {
    output,
    outputRaw,
    images: imageBlocks.length > 0 ? imageBlocks : undefined,
  }
}

/** 三态判定（string / content 数组 / 其他对象 / null）归一为 output 三键。 */
function normalizeRawOutput(raw: unknown): NormalizedRawOutput {
  if (typeof raw === 'string') {
    const output = stripAnsi(raw)
    return { output, outputRaw: output !== raw ? raw : undefined, images: undefined }
  }
  if (raw && typeof raw === 'object') {
    const content = (raw as Record<string, unknown>).content
    if (Array.isArray(content)) return normalizeContentArray(content as Array<Record<string, unknown>>)
    return { output: JSON.stringify(raw), outputRaw: undefined, images: undefined }
  }
  return { output: raw != null ? JSON.stringify(raw) : '', outputRaw: undefined, images: undefined }
}

/** details：从 raw.details 提取（typeof==='object' && !Array.isArray）。 */
function readDetails(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const d = (raw as Record<string, unknown>).details
  if (!d || typeof d !== 'object' || Array.isArray(d)) return undefined
  return d as Record<string, unknown>
}

/** raw 自带的 durationMs（历史 toolResult 消息体）；非对象 raw 无此字段。 */
function readRawDurationMs(raw: unknown): number | undefined {
  return raw && typeof raw === 'object' ? readDurationMs((raw as Record<string, unknown>).durationMs) : undefined
}

/**
 * 把 pi tool-result 的多形态 raw 归一为 { output, outputRaw, details, images }。
 *
 * 三态判定（与原 event-adapter.handleToolExecutionEnd:135-168 逐字对齐）：
 * - string → output=stripAnsi(raw)，含 ANSI 时 outputRaw=raw
 * - 对象 + content 数组 → 提取 text（join '\\n'）+ images，output=stripAnsi(text)
 * - 非 null 对象（非 content 形态）→ output=JSON.stringify(raw)
 * - null/undefined → output=''
 * details：从 raw.details 提取（typeof==='object' && !Array.isArray）。
 */
export function normalizePiToolResult(raw: unknown, durationMs?: unknown): NormalizedToolResult {
  const normalized = normalizeRawOutput(raw)
  const resolvedDurationMs = readDurationMs(durationMs) ?? readRawDurationMs(raw)

  return {
    output: normalized.output,
    outputRaw: normalized.outputRaw,
    details: readDetails(raw),
    images: normalized.images,
    ...(resolvedDurationMs !== undefined && { durationMs: resolvedDurationMs }),
  }
}
