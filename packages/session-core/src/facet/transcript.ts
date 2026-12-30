/**
 * Transcript fold（Slice A 共享只读 facet）：pi entries → 三种 message 只读视图。
 *
 * 映射规则与 packages/core/src/domain/chat/apply-entry.ts 同源（不修改旧 reducer）：
 * - message(user) → UserMessageView；message(assistant) → AssistantMessageView；
 * - message(bashExecution) / compaction / model_change / branch_summary / custom_message
 *   与 message 特殊 role（compactionSummary / custom / branchSummary）→ SystemRecordView；
 * - toolResult 不产出独立 item（只回填 assistant toolCall —— 只读视图不承载回填）；
 * - label / usage / context_edit / 未知 entry → no-op；model_change 首条只作基线不出行。
 */

export interface TranscriptEntryLike { // oe-exempt:20261227:framework:pi entry reader input shape contract
  type: string
  id?: string
  timestamp?: number | string
  message?: {
    role?: string
    content?: unknown
    stopReason?: string
    errorMessage?: string
    toolCallId?: string
    timestamp?: number
    [key: string]: unknown
  }
  /** compaction / branch_summary / custom_message / model_change 条目载荷字段（按条型可选）。 */
  summary?: unknown
  tokensBefore?: number
  customType?: string
  /** custom_message 顶层正文（pi CustomMessage.content = string | (TextContent|ImageContent)[]），消费侧按 string 收窄 */
  content?: unknown
  display?: boolean
  details?: unknown
  provider?: string
  modelId?: string
}

export type AssistantMessageStatus = 'streaming' | 'complete' | 'error'

export interface UserMessageView { // oe-exempt:20261227:framework:transcript message read view contract
  kind: 'user'
  messageId: string
  sessionId: string
  content: string
  segments?: unknown[]
  images?: unknown[]
  createdAt: number
  updatedAt: number
  entryId?: string
  ordinal?: number
}

export interface AssistantMessageView { // oe-exempt:20261227:framework:transcript message read view contract
  kind: 'assistant'
  messageId: string
  sessionId: string
  status: AssistantMessageStatus
  contentBlocks: ReadonlyArray<{ type: 'text' | 'thinking' | 'toolCall'; [key: string]: unknown }>
  stop?: { reason: string; error?: string }
  fileChanges?: unknown[]
  timestamp: number
  endedAt?: number
  entryId?: string
  ordinal?: number
}

export type SystemRecordPayload =
  | { recordKind: 'userBash'; command: string; output?: string; exitCode?: number; cancelled?: boolean }
  | { recordKind: 'compaction'; summary: string; tokensBefore?: number }
  | { recordKind: 'modelSwitch'; modelId: string; previousModelId?: string }
  | { recordKind: 'branchSummary'; summary: string }
  | { recordKind: 'custom'; customType: string; content: string; display?: boolean; details?: unknown }

export interface SystemRecordView { // oe-exempt:20261227:framework:transcript system record read view contract
  kind: 'system'
  entryId: string
  ordinal: number
  timestamp: number
  payload: SystemRecordPayload
}

export type TranscriptItem = UserMessageView | AssistantMessageView | SystemRecordView

interface ContentPart {
  type: string
  text?: string
  thinking?: string
  id?: string
  name?: string
  arguments?: Record<string, unknown>
  [key: string]: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toMs(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (!Number.isNaN(parsed)) return parsed
  }
  return fallback
}

function contentParts(content: unknown): ContentPart[] {
  if (Array.isArray(content)) return content.filter(isRecord) as ContentPart[]
  if (typeof content === 'string') return content.length > 0 ? [{ type: 'text', text: content }] : []
  if (content === null || content === undefined) return []
  return [{ type: 'text', text: String(content) }]
}

function joinedText(parts: readonly ContentPart[]): string {
  return parts
    .filter((p) => p.type === 'text')
    .map((p) => (typeof p.text === 'string' ? p.text : ''))
    .join('')
}

/** 模型基线（model_change 追踪用）。 */
interface ModelRef {
  provider: string
  modelId: string
}

function strOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** message 条时间戳：body 显式 number 优先，否则解析 entry.timestamp（不可解析 → 0）。 */
function messageTimestampOf(body: Record<string, unknown>, entry: TranscriptEntryLike): number {
  return typeof body.timestamp === 'number' ? body.timestamp : toMs(entry.timestamp)
}

/** message(bashExecution) → userBash 系统记录载荷。 */
function userBashPayloadOf(body: Record<string, unknown>): SystemRecordPayload {
  return {
    recordKind: 'userBash',
    command: strOrEmpty(body.command),
    ...(typeof body.output === 'string' ? { output: body.output } : {}),
    ...(typeof body.exitCode === 'number' ? { exitCode: body.exitCode } : {}),
    cancelled: body.cancelled === true,
  }
}

/** message(compactionSummary) → compaction 系统记录载荷。 */
function compactionPayloadOf(body: Record<string, unknown>): SystemRecordPayload {
  return {
    recordKind: 'compaction',
    summary: strOrEmpty(body.summary),
    ...(typeof body.tokensBefore === 'number' ? { tokensBefore: body.tokensBefore } : {}),
  }
}

/** message(branchSummary) → branchSummary 系统记录载荷。 */
function branchSummaryPayloadOf(body: Record<string, unknown>): SystemRecordPayload {
  return {
    recordKind: 'branchSummary',
    summary: strOrEmpty(body.summary),
  }
}

/** message(custom) → custom 系统记录载荷。 */
function customPayloadOf(body: Record<string, unknown>): SystemRecordPayload {
  return {
    recordKind: 'custom',
    customType: strOrEmpty(body.customType),
    content: strOrEmpty(body.content),
    ...(typeof body.display === 'boolean' ? { display: body.display } : {}),
    ...(body.details !== undefined ? { details: body.details } : {}),
  }
}

/**
 * message 特殊 role → 系统记录载荷查表（Map：普通对象表会被 `constructor` 这类
 * role 命中原型属性，产生假记录）。未登记 role（toolResult / system / 未知）→ undefined。
 */
const MESSAGE_SYSTEM_PAYLOAD_BUILDERS = new Map<string, (body: Record<string, unknown>) => SystemRecordPayload>([
  ['bashExecution', userBashPayloadOf],
  ['compactionSummary', compactionPayloadOf],
  ['branchSummary', branchSummaryPayloadOf],
  ['custom', customPayloadOf],
])

/** 非 message 条 → 系统记录载荷（compaction / branch_summary / custom_message；其余 undefined）。 */
function entrySystemPayloadOf(entry: TranscriptEntryLike): SystemRecordPayload | undefined {
  switch (entry.type) {
    case 'compaction':
      return {
        recordKind: 'compaction',
        summary: strOrEmpty(entry.summary),
        ...(typeof entry.tokensBefore === 'number' ? { tokensBefore: entry.tokensBefore } : {}),
      }
    case 'branch_summary':
      return {
        recordKind: 'branchSummary',
        summary: strOrEmpty(entry.summary),
      }
    case 'custom_message':
      return {
        recordKind: 'custom',
        customType: strOrEmpty(entry.customType),
        content: strOrEmpty(entry.content),
        ...(typeof entry.display === 'boolean' ? { display: entry.display } : {}),
        ...(entry.details !== undefined ? { details: entry.details } : {}),
      }
    default:
      return undefined
  }
}

/** model_change 条 → 模型基线更新与 modelSwitch 记录决策（record undefined = 不出行）。 */
function modelSwitchDecision(
  entry: TranscriptEntryLike,
  previous: ModelRef | undefined,
): { next: ModelRef | undefined; record: SystemRecordPayload | undefined } {
  const provider = typeof entry.provider === 'string' ? entry.provider : ''
  const modelId = typeof entry.modelId === 'string' ? entry.modelId : ''
  // 空 provider+modelId：表变化，基线保持不动。
  if (provider === '' && modelId === '') return { next: previous, record: undefined }
  const next: ModelRef = { provider, modelId }
  // 首条只作基线不出行；与基线相同不出行。
  if (previous === undefined) return { next, record: undefined }
  if (previous.provider === provider && previous.modelId === modelId) return { next, record: undefined }
  return {
    next,
    record: {
      recordKind: 'modelSwitch',
      modelId,
      ...(previous.modelId !== '' ? { previousModelId: previous.modelId } : {}),
    },
  }
}

/** assistant content parts → 渲染 blocks（tool_use 归一 toolCall；字段缺省安全）。 */
function assistantBlocksOf(
  id: string,
  parts: readonly ContentPart[],
): Array<{ type: 'text' | 'thinking' | 'toolCall'; [key: string]: unknown }> {
  const blocks: Array<{ type: 'text' | 'thinking' | 'toolCall'; [key: string]: unknown }> = []
  parts.forEach((part, index) => {
    if (part.type === 'text') {
      blocks.push({ type: 'text', text: typeof part.text === 'string' ? part.text : '' })
    } else if (part.type === 'thinking') {
      blocks.push({ type: 'thinking', thinking: typeof part.thinking === 'string' ? part.thinking : '' })
    } else if (part.type === 'toolCall' || part.type === 'tool_use') {
      blocks.push({
        type: 'toolCall',
        id: typeof part.id === 'string' ? part.id : `${id}-tc${index}`,
        name: typeof part.name === 'string' ? part.name : '',
        arguments: isRecord(part.arguments) ? part.arguments : {},
      })
    }
  })
  return blocks
}

function pushSystem(items: TranscriptItem[], entry: TranscriptEntryLike, timestamp: number, payload: SystemRecordPayload): void {
  const ordinal = items.length
  items.push({
    kind: 'system',
    entryId: entry.id ?? `e${ordinal}`,
    ordinal,
    timestamp,
    payload,
  })
}

function pushUser(items: TranscriptItem[], sessionId: string, entry: TranscriptEntryLike, body: Record<string, unknown>, parts: ContentPart[]): void {
  const ordinal = items.length
  const id = entry.id ?? `e${items.length}`
  const ts = messageTimestampOf(body, entry)
  const view: UserMessageView = {
    kind: 'user',
    messageId: id,
    sessionId,
    content: joinedText(parts),
    createdAt: ts,
    updatedAt: ts,
    ...(entry.id !== undefined ? { entryId: entry.id } : {}),
    ordinal,
  }
  items.push(view)
}

function pushAssistant(items: TranscriptItem[], sessionId: string, entry: TranscriptEntryLike, body: Record<string, unknown>, parts: ContentPart[]): void {
  const ordinal = items.length
  const id = entry.id ?? `e${items.length}`
  const ts = messageTimestampOf(body, entry)
  const blocks = assistantBlocksOf(id, parts)
  const stopReason = typeof body.stopReason === 'string' ? body.stopReason : undefined
  const errorMessage = typeof body.errorMessage === 'string' && body.errorMessage.length > 0 ? body.errorMessage : undefined
  const view: AssistantMessageView = {
    kind: 'assistant',
    messageId: id,
    sessionId,
    status: stopReason === 'error' ? 'error' : 'complete',
    contentBlocks: blocks,
    ...(stopReason !== undefined
      ? { stop: { reason: stopReason, ...(stopReason === 'error' && errorMessage !== undefined ? { error: errorMessage } : {}) } }
      : {}),
    timestamp: ts,
    endedAt: ts,
    ...(entry.id !== undefined ? { entryId: entry.id } : {}),
    ordinal,
  }
  items.push(view)
}

/** message 条折叠：user / assistant 直推视图，特殊 role 走系统记录查表，其余 no-op。 */
function foldMessageEntry(items: TranscriptItem[], sessionId: string, entry: TranscriptEntryLike): void {
  const body = isRecord(entry.message) ? entry.message : {}
  const role = typeof body.role === 'string' ? body.role : ''
  const parts = contentParts(body.content)
  if (role === 'user') return pushUser(items, sessionId, entry, body, parts)
  if (role === 'assistant') return pushAssistant(items, sessionId, entry, body, parts)
  const payload = MESSAGE_SYSTEM_PAYLOAD_BUILDERS.get(role)?.(body)
  if (payload !== undefined) pushSystem(items, entry, messageTimestampOf(body, entry), payload)
}

/** 非 message 条折叠；model_change 返回新模型基线（其余基线不动）。 */
function foldSystemEntry(
  items: TranscriptItem[],
  entry: TranscriptEntryLike,
  lastModel: ModelRef | undefined,
): ModelRef | undefined {
  if (entry.type === 'model_change') {
    const decision = modelSwitchDecision(entry, lastModel)
    if (decision.record !== undefined) pushSystem(items, entry, toMs(entry.timestamp), decision.record)
    return decision.next
  }
  const payload = entrySystemPayloadOf(entry)
  if (payload !== undefined) pushSystem(items, entry, toMs(entry.timestamp), payload)
  return lastModel
}

export function foldTranscript(entries: readonly TranscriptEntryLike[], sessionId = ''): TranscriptItem[] {
  const items: TranscriptItem[] = []
  let lastModel: ModelRef | undefined
  for (const entry of entries) {
    if (entry.type === 'message') {
      foldMessageEntry(items, sessionId, entry)
      continue
    }
    lastModel = foldSystemEntry(items, entry, lastModel)
  }
  return items
}
