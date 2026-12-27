/** trellis-case:case-a-result-02 / case-r6-parity-02 */
import { describe, expect, it } from 'vitest'
import type { Entry } from '@zhushanwen/session-core'
import { foldTranscript, readResultWindow } from '@zhushanwen/session-core'
import { createSubagentState, rebuildResult } from '@zhushanwen/subagent-core/execution/persistence/subagent-execution.ts'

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

describe('case-a-result-02 / case-r6-parity-02: readResultWindow 冻结字面表（旧 result 提取函数已删）', () => {
  it('多轮只取末 user 后（冻结字面表逐字节）', () => {
    expect(readResultWindow(foldTranscript(MULTI))).toBe('第二轮回答一\n\n第二轮回答二')
  })

  it('单轮冻结字面表（空文本过滤 + \\n\\n 连接）', () => {
    const one: Entry[] = [entry('u1', 'user', 'q'), entry('a1', 'assistant', 'A'), entry('a2', 'assistant', ''), entry('a3', 'assistant', 'B')]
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

  it('无 user 有 assistant：窗口起点 0，取全部 assistant（冻结字面表）', () => {
    const noUser: Entry[] = [entry('a1', 'assistant', 'A'), entry('a2', 'assistant', 'B')]
    expect(readResultWindow(foldTranscript(noUser))).toBe('A\n\nB')
  })

  it('空窗口 → 空串', () => {
    const empty: Entry[] = [entry('u1', 'user', 'q')]
    expect(readResultWindow(foldTranscript(empty))).toBe('')
  })
})
