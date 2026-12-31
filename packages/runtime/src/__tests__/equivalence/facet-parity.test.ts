/** trellis-case:case-a-parity-01 */
import { describe, expect, it } from 'vitest'
import { replayEntries, type ChatViewState } from '@taiji/core/domain/chat/apply-entry'
import {
  foldTranscript,
  readResultWindow,
  type AssistantMessageView,
  type SystemRecordView,
  type TranscriptEntryLike,
  type UserMessageView,
} from '@zhushanwen/session-core'
import {
  factsFromDeliveryEntry,
  factsFromDeliveryRecord,
  factsFromOutboxMessage,
  projectDeliveryState,
  type DeliveryEntry,
  type DeliveryStoreRecord,
  type OutboxMessage,
} from '@zhushanwen/session-delivery'

function userText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((p): p is { type: string; text?: string } => typeof p === 'object' && p !== null)
      .filter((p) => p.type === 'text')
      .map((p) => p.text ?? '')
      .join('')
  }
  return ''
}

const ENTRIES: TranscriptEntryLike[] = [
  { type: 'message', id: 'e1', timestamp: 1000, message: { role: 'user', content: [{ type: 'text', text: '你好' }], timestamp: 1000 } },
  {
    type: 'message',
    id: 'e2',
    timestamp: 2000,
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '思考中' },
        { type: 'text', text: '答一' },
        { type: 'toolCall', id: 'tc-1', name: 'bash', arguments: { command: 'ls' } },
      ],
      stopReason: 'stop',
      timestamp: 2000,
    },
  },
  { type: 'message', id: 'e3', timestamp: 2500, message: { role: 'toolResult', toolCallId: 'tc-1', content: 'out' } },
  { type: 'message', id: 'e4', timestamp: 3000, message: { role: 'bashExecution', command: 'pwd', output: '/ws', exitCode: 0 } },
  { type: 'compaction', id: 'e5', timestamp: '1970-01-01T00:00:04.000Z', summary: '摘要', tokensBefore: 100 },
  { type: 'model_change', id: 'e6', timestamp: 5000, provider: 'p', modelId: 'm1' },
  { type: 'message', id: 'e7', timestamp: 6000, message: { role: 'user', content: '再问', timestamp: 6000 } },
  { type: 'branch_summary', id: 'e8', timestamp: '1970-01-01T00:00:07.000Z', summary: '分支' },
  { type: 'custom_message', id: 'e9', timestamp: '1970-01-01T00:00:08.000Z', customType: 'notice', content: '通知', display: true },
  { type: 'model_change', id: 'e10', timestamp: 9000, provider: 'p', modelId: 'm2' },
  { type: 'message', id: 'e11', timestamp: 10000, message: { role: 'assistant', content: [{ type: 'text', text: '答二' }], stopReason: 'error', errorMessage: 'boom', timestamp: 10000 } },
  { type: 'label', id: 'e12' },
  { type: 'unknown_future', id: 'e13' },
]

function legacyRecordKindOf(m: ChatViewState['messages'][number]): string | undefined {
  if (m.bashExecution !== undefined) return 'userBash'
  if (m.compactionSummary !== undefined) return 'compaction'
  if (m.modelSwitch !== undefined) return 'modelSwitch'
  if (m.branchSummary !== undefined) return 'branchSummary'
  if (m.customType !== undefined) return 'custom'
  return undefined
}

describe('case-a-parity-01: 跨包对拍（new ≡ old / live ≡ reload / 两适配器同投影 / result）', () => {
  it('transcript: foldTranscript ≡ 旧 replayEntries 投影（同一 fixture）', () => {
    const items = foldTranscript(ENTRIES, 'sess-x')
    const old = replayEntries(ENTRIES as Parameters<typeof replayEntries>[0])
    // 孤立/已配对 toolResult 不进消息流（旧路径为孤儿收集，不进 messages）
    expect(items.length).toBe(old.messages.length)

    for (let i = 0; i < items.length; i++) {
      const item = items[i]!
      const msg = old.messages[i]!
      if (item.kind === 'user') {
        const u = item as UserMessageView
        expect(msg.role).toBe('user')
        expect(u.content).toBe(userText(msg.content))
        expect(u.messageId).toBe(msg.id)
      } else if (item.kind === 'assistant') {
        const a = item as AssistantMessageView
        expect(msg.role).toBe('assistant')
        expect(a.status).toBe(msg.status === 'error' ? 'error' : 'complete')
        expect(a.messageId).toBe(msg.id)
        const textBlocks = a.contentBlocks.filter((b) => b.type === 'text').map((b) => String(b.text ?? '')).join('')
        expect(textBlocks).toBe(userText(msg.content))
        expect(a.contentBlocks.map((b) => b.type)).toEqual((msg.contentBlocks ?? []).map((b) => b.type))
        expect(a.contentBlocks.filter((b) => b.type === 'toolCall').map((b) => b.id)).toEqual((msg.toolCalls ?? []).map((tc) => tc.id))
      } else {
        const s = item as SystemRecordView
        expect(msg.role).toBe('system')
        expect(s.payload.recordKind).toBe(legacyRecordKindOf(msg))
      }
    }
    // 三类视图均出现
    expect(items.some((i) => i.kind === 'user')).toBe(true)
    expect(items.some((i) => i.kind === 'assistant')).toBe(true)
    expect(items.some((i) => i.kind === 'system')).toBe(true)
    // 未知 entry 与 label 不产 item
    expect(items.some((i) => i.entryId === 'e12' || i.entryId === 'e13')).toBe(false)
  })

  it('transcript: live ≡ reload（JSONL 重放等价同一 entries 序列）', () => {
    const reloaded = JSON.parse(JSON.stringify(ENTRIES)) as TranscriptEntryLike[]
    const live = [...ENTRIES]
    expect(foldTranscript(live, 's')).toEqual(foldTranscript(reloaded, 's'))
  })

  it('delivery: 两适配器输出同一四态投影（outbox 主通路 / 子代理 JSONL + terminal 事实）', () => {
    const outboxMsg: OutboxMessage = { messageId: 'm-1', content: 'x', intent: 'steer', createdAt: 1, attempted: true }
    const plainRecord: DeliveryStoreRecord = {
      id: 'm-1',
      lane: 'direct',
      payload: { kind: 'text', content: 'x' },
      intent: 'after-run',
      recordedAt: 1,
    }
    const fromOutbox = projectDeliveryState(factsFromOutboxMessage(outboxMsg))
    const fromSubagent = projectDeliveryState(factsFromDeliveryRecord(plainRecord, { terminal: false, attempted: true }))
    expect(fromOutbox).toBe('delivering')
    expect(fromSubagent).toBe(fromOutbox)

    const deliveredEntry: DeliveryEntry = {
      id: 'm-1',
      state: 'delivered',
      lane: 'direct',
      intent: 'interrupt-at-turn-boundary',
      payload: { kind: 'text', content: 'x' },
      createdAt: 1,
      updatedAt: 2,
      attempted: true,
    }
    const deliveredFromEntry = projectDeliveryState(factsFromDeliveryEntry(deliveredEntry))
    const deliveredSubagent = projectDeliveryState(factsFromDeliveryRecord(plainRecord, { terminal: true }))
    expect(deliveredSubagent).toBe('delivered')
    expect(deliveredSubagent).toBe(deliveredFromEntry)

    // 无终局事实不伪 delivered
    expect(projectDeliveryState(factsFromDeliveryRecord(plainRecord, { terminal: false }))).toBe('queued')
  })

  it('result 窗口：readResultWindow(foldTranscript(entries)) ≡ 旧 reducer 末 user 后 assistant 文本', () => {
    const items = foldTranscript(ENTRIES, 'sess-x')
    const next = readResultWindow(items)
    const old = replayEntries(ENTRIES as Parameters<typeof replayEntries>[0])
    let lastUser = -1
    for (let i = old.messages.length - 1; i >= 0; i--) {
      if (old.messages[i]!.role === 'user') {
        lastUser = i
        break
      }
    }
    const texts = old.messages
      .slice(lastUser + 1)
      .filter((m) => m.role === 'assistant')
      .map((m) => userText(m.content))
      .filter((t) => t.length > 0)
    expect(next).toBe(texts.join('\n\n'))
    expect(next).toBe('答二')
  })
})
