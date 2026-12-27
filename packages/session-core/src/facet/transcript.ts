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
  content?: string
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

export function foldTranscript(entries: readonly TranscriptEntryLike[], sessionId = ''): TranscriptItem[] {
  const items: TranscriptItem[] = []
  let lastModel: { provider: string; modelId: string } | undefined

  const nextOrdinal = () => items.length
  const baseIdOf = (entry: TranscriptEntryLike) => entry.id ?? `e${items.length}`

  const pushSystem = (entry: TranscriptEntryLike, timestamp: number, payload: SystemRecordPayload) => {
    const ordinal = nextOrdinal()
    items.push({
      kind: 'system',
      entryId: entry.id ?? `e${ordinal}`,
      ordinal,
      timestamp,
      payload,
    })
  }

  const pushUser = (entry: TranscriptEntryLike, body: Record<string, unknown>, parts: ContentPart[]) => {
    const ordinal = nextOrdinal()
    const id = baseIdOf(entry)
    const ts = typeof body.timestamp === 'number' ? body.timestamp : toMs(entry.timestamp)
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

  const pushAssistant = (entry: TranscriptEntryLike, body: Record<string, unknown>, parts: ContentPart[]) => {
    const ordinal = nextOrdinal()
    const id = baseIdOf(entry)
    const ts = typeof body.timestamp === 'number' ? body.timestamp : toMs(entry.timestamp)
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

  for (const entry of entries) {
    if (entry.type === 'message') {
      const body = isRecord(entry.message) ? entry.message : {}
      const role = typeof body.role === 'string' ? body.role : ''
      const parts = contentParts(body.content)
      switch (role) {
        case 'user':
          pushUser(entry, body, parts)
          break
        case 'assistant':
          pushAssistant(entry, body, parts)
          break
        case 'bashExecution': {
          const ts = typeof body.timestamp === 'number' ? body.timestamp : toMs(entry.timestamp)
          const payload: SystemRecordPayload = {
            recordKind: 'userBash',
            command: typeof body.command === 'string' ? body.command : '',
            ...(typeof body.output === 'string' ? { output: body.output } : {}),
            ...(typeof body.exitCode === 'number' ? { exitCode: body.exitCode } : {}),
            cancelled: body.cancelled === true,
          }
          pushSystem(entry, ts, payload)
          break
        }
        case 'compactionSummary': {
          const ts = typeof body.timestamp === 'number' ? body.timestamp : toMs(entry.timestamp)
          pushSystem(entry, ts, {
            recordKind: 'compaction',
            summary: typeof body.summary === 'string' ? body.summary : '',
            ...(typeof body.tokensBefore === 'number' ? { tokensBefore: body.tokensBefore } : {}),
          })
          break
        }
        case 'branchSummary': {
          const ts = typeof body.timestamp === 'number' ? body.timestamp : toMs(entry.timestamp)
          pushSystem(entry, ts, {
            recordKind: 'branchSummary',
            summary: typeof body.summary === 'string' ? body.summary : '',
          })
          break
        }
        case 'custom': {
          const ts = typeof body.timestamp === 'number' ? body.timestamp : toMs(entry.timestamp)
          pushSystem(entry, ts, {
            recordKind: 'custom',
            customType: typeof body.customType === 'string' ? body.customType : '',
            content: typeof body.content === 'string' ? body.content : '',
            ...(typeof body.display === 'boolean' ? { display: body.display } : {}),
            ...(body.details !== undefined ? { details: body.details } : {}),
          })
          break
        }
        case 'toolResult':
        case 'system':
        default:
          break
      }
      continue
    }

    switch (entry.type) {
      case 'compaction':
        pushSystem(entry, toMs(entry.timestamp), {
          recordKind: 'compaction',
          summary: typeof entry.summary === 'string' ? entry.summary : '',
          ...(typeof entry.tokensBefore === 'number' ? { tokensBefore: entry.tokensBefore } : {}),
        })
        break
      case 'branch_summary':
        pushSystem(entry, toMs(entry.timestamp), {
          recordKind: 'branchSummary',
          summary: typeof entry.summary === 'string' ? entry.summary : '',
        })
        break
      case 'custom_message':
        pushSystem(entry, toMs(entry.timestamp), {
          recordKind: 'custom',
          customType: typeof entry.customType === 'string' ? entry.customType : '',
          content: typeof entry.content === 'string' ? entry.content : '',
          ...(typeof entry.display === 'boolean' ? { display: entry.display } : {}),
          ...(entry.details !== undefined ? { details: entry.details } : {}),
        })
        break
      case 'model_change': {
        const provider = typeof entry.provider === 'string' ? entry.provider : ''
        const modelId = typeof entry.modelId === 'string' ? entry.modelId : ''
        if (provider === '' && modelId === '') break
        const previous = lastModel
        lastModel = { provider, modelId }
        if (previous === undefined) break
        if (previous.provider === provider && previous.modelId === modelId) break
        pushSystem(entry, toMs(entry.timestamp), {
          recordKind: 'modelSwitch',
          modelId,
          ...(previous.modelId !== '' ? { previousModelId: previous.modelId } : {}),
        })
        break
      }
      default:
        break
    }
  }

  return items
}
