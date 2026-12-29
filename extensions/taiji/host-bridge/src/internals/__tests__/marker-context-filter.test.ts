/**
 * marker-context-filter 单测（消息域重构 C-IDENT-2 配套）：context 钩子剥 user 消息里的
 * 投递标记——新单形态（空格分隔）、legacy u- 前缀与旧换行形态、content 数组的 text 块；
 * 非 marker 文本与非 user 消息不动；无标记时不产出新数组（直通）。
 */
import { describe, expect, it, vi } from 'vitest'

import { registerMarkerContextFilter } from '../marker-context-filter'
import type { ContextEvent, ExtensionAPI } from '@earendil-works/pi-coding-agent'

const UUID = '123e4567-e89b-42d3-a456-426614174000'

const userMessage = (text: string): { role: 'user'; content: string; timestamp: number } => ({
  role: 'user',
  content: text,
  timestamp: 0,
})

function createHarness(): { run: (messages: unknown[]) => ReturnType<(event: ContextEvent) => unknown>; registered: string[] } {
  const registered: string[] = []
  let handler: ((event: ContextEvent) => unknown) | undefined
  const pi = {
    on: (event: string, h: (e: ContextEvent) => unknown) => {
      registered.push(event)
      handler = h
    },
  } as unknown as ExtensionAPI
  registerMarkerContextFilter(pi)
  return {
    registered,
    run: (messages: unknown[]) => handler!({ type: 'context', messages } as ContextEvent),
  }
}

describe('marker-context-filter', () => {
  it('注册 context 事件（仅此一个钩子）', () => {
    expect(createHarness().registered).toEqual(['context'])
  })

  it('新单形态（空格分隔尾附）：剥标记与紧邻前导空格，正文与其余空白保留', () => {
    const { run } = createHarness()
    const result = run([userMessage('你好 <!--taiji:msg:123e4567-e89b-42d3-a456-426614174000-->')]) as { messages: Array<{ content: string }> }
    expect(result.messages[0]!.content).toBe('你好')
    // 只剥紧邻单个分隔符：用户原文自身的尾随空白保留
    const trailing = run([userMessage(`标记 <!--taiji:msg:${UUID}--> 尾随 `)]) as { messages: Array<{ content: string }> }
    expect(trailing.messages[0]!.content).toBe('标记 尾随 ')
  })

  it('legacy u- 前缀与旧换行分隔形态同样剥净', () => {
    const { run } = createHarness()
    const legacy = run([userMessage(`line1\n<!--taiji:msg:u-${UUID}-->`)]) as { messages: Array<{ content: string }> }
    expect(legacy.messages[0]!.content).toBe('line1')
    const adopted = run([userMessage(`正文 <!--taiji:msg:m-ab12cd-34ef-->`)]) as { messages: Array<{ content: string }> }
    expect(adopted.messages[0]!.content).toBe('正文')
  })

  it('content 数组形态：text 块剥标记，image 块原样保留', () => {
    const { run } = createHarness()
    const message = {
      role: 'user',
      timestamp: 0,
      content: [
        { type: 'text', text: `看图 <!--taiji:msg:${UUID}-->` },
        { type: 'image', data: 'Zm9v' },
      ],
    }
    const result = run([message]) as { messages: Array<{ content: Array<{ type: string; text?: string; data?: string }> }> }
    expect(result.messages[0]!.content).toEqual([
      { type: 'text', text: '看图' },
      { type: 'image', data: 'Zm9v' },
    ])
  })

  it('非 marker 文本不动且直通（返回 undefined，不产出新数组）', () => {
    const { run } = createHarness()
    const untouched = [userMessage('plain text'), { role: 'assistant', content: [{ type: 'text', text: '回应' }] }]
    expect(run(untouched)).toBeUndefined()
  })

  it('assistant 文本同样剥（模型回显面，prune G3-P1 拓宽）', () => {
    const { run } = createHarness()
    const mixed = run([
      userMessage(`问 <!--taiji:msg:${UUID}-->`),
      { role: 'assistant', content: `回 <!--taiji:msg:${UUID}-->` },
    ]) as { messages: Array<{ role: string; content: unknown }> }
    expect(mixed.messages[0]!.content).toBe('问')
    expect(mixed.messages[1]!.content).toBe('回')
  })

  it('compactionSummary / branchSummary 的 summary 字段剥标记（压缩摘要回显面，prune G3-P1）', () => {
    const { run } = createHarness()
    const result = run([
      { role: 'compactionSummary', summary: `摘要含 <!--taiji:msg:${UUID}--> 标记`, tokensBefore: 1, timestamp: 0 },
      { role: 'branchSummary', summary: `分支摘要 <!--taiji:msg:${UUID}-->`, fromId: null, timestamp: 0 },
    ]) as { messages: Array<{ summary: string }> }
    expect(result.messages[0]!.summary).toBe('摘要含 标记')
    expect(result.messages[1]!.summary).toBe('分支摘要')
  })

  it('多 user 消息批量剥（历史 user 轮次同样进 LLM 视野）', () => {
    const { run } = createHarness()
    const result = run([
      userMessage(`一 <!--taiji:msg:u-${UUID}-->`),
      userMessage('二'),
      userMessage(`三 <!--taiji:msg:${UUID}-->`),
    ]) as { messages: Array<{ content: string }> }
    expect(result.messages.map((m) => m.content)).toEqual(['一', '二', '三'])
  })

  it('剥标记后不改原消息对象（返回新数组与新对象）', () => {
    const { run } = createHarness()
    const original = userMessage(`问 <!--taiji:msg:${UUID}-->`)
    const result = run([original]) as { messages: Array<{ content: string }> }
    expect(original.content).toContain('taiji:msg')
    expect(result.messages[0]).not.toBe(original)
  })

  it('vi.fn 兼容：注册调用形态与既有 harness 一致', () => {
    const on = vi.fn()
    registerMarkerContextFilter({ on } as unknown as ExtensionAPI)
    expect(on).toHaveBeenCalledWith('context', expect.any(Function))
  })
})
