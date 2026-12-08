/**
 * [M5] smart-context 落盘信号的第二路上下文估算登记（退役提交 4af342e16 连带删除的恢复）：
 * 只断言估算登记回调的触发与门控（tokensAfter > 0 才登记；缺省/0/NaN 不登记）。
 * 不做会话条目查询、不合成展示帧、不复活专任帧（ADR-0209 ④）——第一路（compaction_end
 * estimatedTokensAfter）在 event-interpreter.test.ts 既有覆盖。
 */
import { describe, expect, it, vi } from 'vitest'
import { EventInterpreter } from '../event-interpreter.js'
import type { EventInterpreterOptions } from '../event-interpreter.js'

function smartContextEndFrame(tokensAfter: unknown): { type: 'message.message_end'; payload: Record<string, unknown> } {
  return {
    type: 'message.message_end',
    payload: {
      sessionId: 'sess-m5',
      entry: {
        type: 'message',
        parentId: null,
        timestamp: 't',
        message: {
          role: 'custom',
          customType: 'smart-context',
          content: '',
          display: false,
          details: { source: 'compaction-entry-appended', tokensAfter },
        },
      },
    },
  }
}

function runInterpreter(): { estimates: Array<{ sessionId: string; tokens: number }> } {
  const estimates: Array<{ sessionId: string; tokens: number }> = []
  const opts: EventInterpreterOptions = {
    cwd: '/tmp/unused',
    send: () => {},
    onCompactionContextEstimate: (sessionId, estimatedTokens) => { estimates.push({ sessionId, tokens: estimatedTokens }) },
    executeHooks: vi.fn(),
  }
  const interpreter = new EventInterpreter('sess-m5', opts)
  interpreter.interpret([{ kind: 'message', message: smartContextEndFrame(12345) } as never])
  return { estimates }
}

describe('[M5] smart-context 落盘信号 → onCompactionContextEstimate', () => {
  it('正数 tokensAfter 触发登记回调（第二路恢复）', () => {
    const { estimates } = runInterpreter()
    expect(estimates).toEqual([{ sessionId: 'sess-m5', tokens: 12345 }])
  })

  it('缺省 / 0 / NaN 不登记（无值占位帧语义保持）', () => {
    const estimates: Array<{ sessionId: string; tokens: number }> = []
    const opts: EventInterpreterOptions = {
      cwd: '/tmp/unused',
      send: () => {},
      onCompactionContextEstimate: (sessionId, estimatedTokens) => { estimates.push({ sessionId, tokens: estimatedTokens }) },
      executeHooks: vi.fn(),
    }
    const interpreter = new EventInterpreter('sess-m5', opts)
    for (const tokensAfter of [undefined, 0, Number.NaN]) {
      interpreter.interpret([{ kind: 'message', message: smartContextEndFrame(tokensAfter) } as never])
    }
    // 非 smart-context 的普通 message_end 同样不触发
    interpreter.interpret([{
      kind: 'message',
      message: {
        type: 'message.message_end',
        payload: { sessionId: 'sess-m5', entry: { type: 'message', parentId: null, timestamp: 't', message: { role: 'user', content: [{ type: 'text', text: 'hi' }], timestamp: 1 } } },
      },
    } as never])
    expect(estimates).toEqual([])
  })
})
