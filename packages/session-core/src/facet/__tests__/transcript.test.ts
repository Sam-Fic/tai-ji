/** trellis-case:case-a-transcript-01 */
import { describe, expect, it } from 'vitest'
import { foldTranscript, type AssistantMessageView, type SystemRecordView, type TranscriptEntryLike, type UserMessageView } from '../../index.js'

const fixture: TranscriptEntryLike[] = [
  { type: 'message', id: 'e-1', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: '第一问' }], timestamp: 1000 } },
  {
    type: 'message',
    id: 'e-2',
    timestamp: '2026-01-01T00:00:01.000Z',
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '想一想' },
        { type: 'text', text: '回答一' },
        { type: 'toolCall', id: 'tc-1', name: 'bash', arguments: { command: 'ls' } },
      ],
      stopReason: 'stop',
      timestamp: 2000,
    },
  },
  { type: 'message', id: 'e-3', message: { role: 'toolResult', toolCallId: 'tc-99', content: 'orphan' } },
  { type: 'message', id: 'e-4', timestamp: 3000, message: { role: 'bashExecution', command: 'pwd', output: '/ws', exitCode: 0, cancelled: false } },
  { type: 'compaction', id: 'e-5', timestamp: '2026-01-01T00:00:04.000Z', summary: '压缩摘要', tokensBefore: 1234 },
  { type: 'model_change', id: 'e-6', timestamp: 5000, provider: 'p', modelId: 'm1' },
  { type: 'message', id: 'e-7', timestamp: '2026-01-01T00:00:06.000Z', message: { role: 'user', content: '第二问', timestamp: 6000 } },
  {
    type: 'message',
    id: 'e-8',
    timestamp: '2026-01-01T00:00:07.000Z',
    message: { role: 'assistant', content: [{ type: 'text', text: '回答二' }], stopReason: 'error', errorMessage: 'boom', timestamp: 7000 },
  },
  { type: 'branch_summary', id: 'e-9', timestamp: '2026-01-01T00:00:08.000Z', summary: '分支摘要' },
  { type: 'custom_message', id: 'e-10', timestamp: '2026-01-01T00:00:09.000Z', customType: 'notice', content: '自定义内容', display: true, details: { k: 1 } },
  { type: 'model_change', id: 'e-11', timestamp: 11000, provider: 'p', modelId: 'm2' },
  { type: 'label', id: 'e-12' },
  { type: 'unknown_future_type', id: 'e-13' },
]

describe('case-a-transcript-01: foldTranscript 三种 message 视图', () => {
  it('孤立 toolResult 不产出独立 item；未知 entry no-op', () => {
    const items = foldTranscript(fixture, 'sess-1')
    expect(items.some((i) => i.kind === 'user' && i.entryId === 'e-3')).toBe(false)
    // label / unknown_future_type 不产出 item
    expect(items.some((i) => i.entryId === 'e-12' || i.entryId === 'e-13')).toBe(false)
  })

  it('user / assistant 视图字段与状态（含 error 与 stop.reason）', () => {
    const items = foldTranscript(fixture, 'sess-1')
    const users = items.filter((i): i is UserMessageView => i.kind === 'user')
    expect(users).toHaveLength(2)
    expect(users[0]!.messageId).toBe('e-1')
    expect(users[0]!.sessionId).toBe('sess-1')
    expect(users[0]!.content).toBe('第一问')
    expect(users[0]!.createdAt).toBe(1000)
    expect(users[1]!.content).toBe('第二问')

    const assistants = items.filter((i): i is AssistantMessageView => i.kind === 'assistant')
    expect(assistants).toHaveLength(2)
    const a1 = assistants[0]!
    expect(a1.messageId).toBe('e-2')
    expect(a1.status).toBe('complete')
    expect(a1.contentBlocks.map((b) => b.type)).toEqual(['thinking', 'text', 'toolCall'])
    expect(a1.contentBlocks[1]).toMatchObject({ type: 'text', text: '回答一' })
    expect(a1.stop).toEqual({ reason: 'stop' })
    const a2 = assistants[1]!
    expect(a2.status).toBe('error')
    expect(a2.stop).toEqual({ reason: 'error', error: 'boom' })
  })

  it('SystemRecord 五类 payload 判别正确（userBash / compaction / modelSwitch / branchSummary / custom）', () => {
    const items = foldTranscript(fixture)
    const sys = items.filter((i): i is SystemRecordView => i.kind === 'system')
    const kinds = sys.map((s) => s.payload.recordKind)
    expect(kinds).toContain('userBash')
    expect(kinds).toContain('compaction')
    expect(kinds).toContain('modelSwitch')
    expect(kinds).toContain('branchSummary')
    expect(kinds).toContain('custom')

    const bash = sys.find((s) => s.payload.recordKind === 'userBash')!
    expect(bash.payload).toEqual({ recordKind: 'userBash', command: 'pwd', output: '/ws', exitCode: 0, cancelled: false })
    const compaction = sys.find((s) => s.payload.recordKind === 'compaction')!
    expect(compaction.payload).toEqual({ recordKind: 'compaction', summary: '压缩摘要', tokensBefore: 1234 })
    const branch = sys.find((s) => s.payload.recordKind === 'branchSummary')!
    expect(branch.payload).toEqual({ recordKind: 'branchSummary', summary: '分支摘要' })
    const custom = sys.find((s) => s.payload.recordKind === 'custom')!
    expect(custom.payload).toEqual({ recordKind: 'custom', customType: 'notice', content: '自定义内容', display: true, details: { k: 1 } })

    // model_change：首条只是基线不出行；真实变化才产出 modelSwitch
    const switches = sys.filter((s) => s.payload.recordKind === 'modelSwitch')
    expect(switches).toHaveLength(1)
    expect(switches[0]!.payload).toEqual({ recordKind: 'modelSwitch', modelId: 'm2', previousModelId: 'm1' })
  })

  it('确定性：缺 entry.id 时按 e<N> 派生；两次 fold 结果 deep-equal（live ≡ reload 的纯函数内核）', () => {
    const entries: TranscriptEntryLike[] = [
      { type: 'message', message: { role: 'user', content: 'hi' } },
      { type: 'message', message: { role: 'assistant', content: 'yo', stopReason: 'stop' } },
    ]
    const a = foldTranscript(entries, 's')
    const b = foldTranscript(entries, 's')
    expect(a).toEqual(b)
    expect(a[0]!.kind).toBe('user')
    expect(a[0]!.kind === 'user' ? a[0]!.messageId : '').toBe('e0')
    expect(a[1]!.kind === 'assistant' ? a[1]!.messageId : '').toBe('e1')
    expect(a.map((i) => i.kind)).toEqual(['user', 'assistant'])
  })
})
