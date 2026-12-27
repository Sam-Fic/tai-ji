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
  [key: string]: unknown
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

export function foldTranscript(_entries: readonly TranscriptEntryLike[], _sessionId?: string): TranscriptItem[] {
  throw new Error('not implemented')
}
