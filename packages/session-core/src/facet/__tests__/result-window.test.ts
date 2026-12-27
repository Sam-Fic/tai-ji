/** trellis-case:case-a-result-01 */
import { describe, expect, it } from 'vitest'
import { foldTranscript, readResultWindow, type TranscriptEntryLike } from '../../index.js'

const entries: TranscriptEntryLike[] = [
  { type: 'message', id: 'u1', message: { role: 'user', content: '第一轮提问' } },
  { type: 'message', id: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: '第一轮回答' }], stopReason: 'stop' } },
  {
    type: 'message',
    id: 'a2',
    message: { role: 'assistant', content: [{ type: 'text', text: '补充一' }, { type: 'thinking', thinking: '略' }, { type: 'text', text: '补充二' }], stopReason: 'stop' },
  },
  { type: 'message', id: 'u2', message: { role: 'user', content: '第二轮提问' } },
  { type: 'message', id: 'a3', message: { role: 'assistant', content: [{ type: 'text', text: '第二轮回答' }], stopReason: 'stop' } },
  { type: 'message', id: 'a4', message: { role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'stop' } },
  { type: 'message', id: 'a5', message: { role: 'assistant', content: [{ type: 'text', text: '第二轮补充' }], stopReason: 'stop' } },
]

describe('case-a-result-01: readResultWindow 末 user 后窗口', () => {
  it('多轮只取末 user 之后；消息内 text 块空串拼接，跨消息非空过滤 \\n\\n', () => {
    const items = foldTranscript(entries)
    expect(readResultWindow(items)).toBe('第二轮回答\n\n第二轮补充')
  })

  it('消息内多 text 块无分隔拼接，thinking 不进文本', () => {
    const items = foldTranscript([
      { type: 'message', message: { role: 'user', content: 'q' } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'A' }, { type: 'thinking', thinking: 'T' }, { type: 'text', text: 'B' }], stopReason: 'stop' } },
    ])
    expect(readResultWindow(items)).toBe('AB')
  })

  it('无 user 有 assistant → 窗口起点 0（取全部 assistant 文本）', () => {
    const items = foldTranscript([
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'A' }], stopReason: 'stop' } },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'B' }], stopReason: 'stop' } },
    ])
    expect(readResultWindow(items)).toBe('A\n\nB')
  })

  it('空窗口 / 无 assistant → 空串', () => {
    expect(readResultWindow([])).toBe('')
    expect(readResultWindow(foldTranscript([{ type: 'message', message: { role: 'user', content: 'q' } }]))).toBe('')
    expect(readResultWindow(foldTranscript([{ type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: '' }], stopReason: 'stop' } }]))).toBe('')
  })

  it('system 记录不打断窗口', () => {
    const items = foldTranscript([
      { type: 'message', message: { role: 'user', content: 'q' } },
      { type: 'compaction', summary: 's' },
      { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'ans' }], stopReason: 'stop' } },
    ])
    expect(readResultWindow(items)).toBe('ans')
  })
})
