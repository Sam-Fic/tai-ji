/** trellis-case:case-a-result-02 */
import { describe, expect, it } from 'vitest'
import type { Entry } from '@zhushanwen/session-core'
import { foldTranscript, readResultWindow } from '@zhushanwen/session-core'
import { createSubagentState, rebuildResult } from '@zhushanwen/subagent-core/execution/persistence/subagent-execution.ts'
import { extractFinalAssistantText } from '../result-action.js'

function entry(id: string, role: 'user' | 'assistant', text: string): Entry {
  return {
    type: 'message',
    id,
    parentId: null,
    message: { role, content: [{ type: 'text', text }] },
  }
}

const MULTI: Entry[] = [
  entry('u1', 'user', '第一轮'),
  entry('a1', 'assistant', '第一轮回答'),
  entry('u2', 'user', '第二轮'),
  entry('a2', 'assistant', '第二轮回答一'),
  { type: 'message', id: 'x1', parentId: null, message: { role: 'toolResult', content: 'ignored' } },
  entry('a3', 'assistant', '第二轮回答二'),
  entry('a4', 'assistant', ''),
]

describe('case-a-result-02: readResultWindow ≡ 旧 extractFinalAssistantText（旧体未改）', () => {
  it('多轮只取末 user 后：新读取器与旧实现逐字节相等', () => {
    const oldText = extractFinalAssistantText(MULTI)
    const newText = readResultWindow(foldTranscript(MULTI))
    expect(newText).toBe('第二轮回答一\n\n第二轮回答二')
    expect(newText).toBe(oldText)
  })

  it('单轮 fixture 与旧实现逐字节一致（空文本过滤 + \\n\\n）', () => {
    const one: Entry[] = [entry('u1', 'user', 'q'), entry('a1', 'assistant', 'A'), entry('a2', 'assistant', ''), entry('a3', 'assistant', 'B')]
    expect(readResultWindow(foldTranscript(one))).toBe(extractFinalAssistantText(one))
    expect(readResultWindow(foldTranscript(one))).toBe('A\n\nB')
  })

  it('one-shot 子代理 ≡ rebuildResult(record) 逐字节一致', () => {
    const texts = ['turn one answer', 'turn two answer']
    const entries: Entry[] = [entry('u1', 'user', 'task'), ...texts.map((t, i) => entry(`a${i}`, 'assistant', t))]
    const record = createSubagentState('sa-parity', {
      agent: 'worker',
      task: 'task',
      slug: 'worker',
      startedAt: 1_780_000_000_000,
    })
    record.turns = texts.map((text) => ({ text, thinking: '', toolCalls: [], usageDelta: undefined, closed: true, closedTs: 1 }))
    expect(readResultWindow(foldTranscript(entries))).toBe(rebuildResult(record))
  })

  it('无 user 有 assistant：新读取器与旧实现逐字节一致（窗口起点 0）', () => {
    const noUser: Entry[] = [entry('a1', 'assistant', 'A'), entry('a2', 'assistant', 'B')]
    expect(readResultWindow(foldTranscript(noUser))).toBe('A\n\nB')
    expect(readResultWindow(foldTranscript(noUser))).toBe(extractFinalAssistantText(noUser))
  })

  it('空窗口：新读取器与旧实现均为空串', () => {
    const empty: Entry[] = [entry('u1', 'user', 'q')]
    expect(extractFinalAssistantText(empty)).toBe('')
    expect(readResultWindow(foldTranscript(empty))).toBe('')
  })
})
