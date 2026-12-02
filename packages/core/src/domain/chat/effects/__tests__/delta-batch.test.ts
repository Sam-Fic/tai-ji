/**
 * message.delta_batch effect 单测（chat-log perf-batch 枝，design.md 契约要点 5）。
 *
 * 覆盖（↔ 实现位置 effects/delta-batch.ts）：
 * - 一批多条 delta → 一次 commitMessages（响应式触发一次）
 * - 偏移门控：`from ≠ block.len` 的 delta 丢弃；混合批只应用有效段
 * - 分块链表：textChunks.chunks / len + joinBlockChunks 单点 join
 * - 消息定稿（textFinalized）后整批丢弃
 * - thinking 块：progress 建块 + chip；delta 按 contentIndex 锚定；闭合块（endTime）拒收
 * - 无归属 assistant（末位非 assistant）→ no-op
 *
 * 运行：cd packages/core && npx vitest run src/domain/chat/effects/__tests__/delta-batch.test.ts
 */
import { describe, it, expect } from 'vitest'
import { effectScope } from 'vue'
import { createChatStore } from '../../store'
import { dispatchMessageEvent } from '../registry'
import { applyThinkingBodySnapshot } from '../delta-batch'
import { makeCtx, msg } from '../../__tests__/helpers/fixtures'
import { joinBlockChunks } from '@taiji/shared'
import type { MessageEffectContext } from '../../effect-types'
import type { Message, ServerMessage } from '@taiji/shared'

const SID = 's-delta-batch'

function listOf(ctx: MessageEffectContext): Message[] {
  return ctx.messages.value.get(SID)?.value ?? []
}

function startTurn(key = 'a-1'): ServerMessage {
  return msg(SID, 'message.message_start', { messageId: key, key })
}

function batch(deltas: unknown[], progress?: unknown[]): ServerMessage {
  return msg(SID, 'message.delta_batch', { epoch: 1, deltas, ...(progress !== undefined ? { progress } : {}) })
}

describe('message.delta_batch effect', () => {
  it('一批 50 条 text delta：一次 commit + chunks 链表 + join 等于全量', () => {
    const ctx = makeCtx()
    dispatchMessageEvent(ctx, SID, startTurn())
    const texts = Array.from({ length: 50 }, (_, i) => `t${i}-`)
    let from = 0
    const deltas = texts.map((t) => {
      const d = { key: 'a-1', contentIndex: 0, type: 'text', from, text: t }
      from += t.length
      return d
    })
    dispatchMessageEvent(ctx, SID, batch(deltas))
    const m = listOf(ctx)[0]!
    expect(m.content).toBe(texts.join(''))
    expect(m.textChunks?.chunks).toHaveLength(50)
    expect(m.textChunks?.len).toBe(texts.join('').length)
    expect(joinBlockChunks(m.textChunks)).toBe(m.content)
  })

  it('偏移门控：from ≠ len 丢弃；混合批只应用有效段', () => {
    const ctx = makeCtx()
    dispatchMessageEvent(ctx, SID, startTurn())
    dispatchMessageEvent(ctx, SID, batch([{ key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'AB' }]))
    expect(listOf(ctx)[0]!.content).toBe('AB')
    // 陈旧段（from=0）+ 有效段（from=2）
    dispatchMessageEvent(ctx, SID, batch([
      { key: 'a-1', contentIndex: 0, type: 'text', from: 2, text: 'CD' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'STALE' },
    ]))
    expect(listOf(ctx)[0]!.content).toBe('ABCD')
  })

  it('全陈旧批：无 commit（投影引用不变）', () => {
    const ctx = makeCtx()
    dispatchMessageEvent(ctx, SID, startTurn())
    dispatchMessageEvent(ctx, SID, batch([{ key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'AB' }]))
    const before = listOf(ctx)[0]
    dispatchMessageEvent(ctx, SID, batch([{ key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'X' }]))
    expect(listOf(ctx)[0]).toBe(before)
  })

  it('消息定稿后整批丢弃（块闭合即拒）', () => {
    const ctx = makeCtx()
    dispatchMessageEvent(ctx, SID, startTurn())
    dispatchMessageEvent(ctx, SID, batch([{ key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'AB' }]))
    dispatchMessageEvent(ctx, SID, msg(SID, 'message.message_end', {
      key: 'a-1',
      entry: {
        type: 'message', parentId: null, timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'assistant', content: [{ type: 'text', text: 'AB' }], timestamp: 0 },
      },
    }))
    expect(listOf(ctx)[0]!.textFinalized).toBe(true)
    expect(listOf(ctx)[0]!.textChunks).toBeUndefined()
    dispatchMessageEvent(ctx, SID, batch([{ key: 'a-1', contentIndex: 0, type: 'text', from: 2, text: 'CD' }]))
    expect(listOf(ctx)[0]!.content).toBe('AB')
  })

  it('thinking：progress 建块 + chip；delta 按 contentIndex 锚定；闭合块拒收', () => {
    const ctx = makeCtx()
    dispatchMessageEvent(ctx, SID, startTurn())
    // 先到 progress（未订阅正文时的唯一反馈）→ 建块
    dispatchMessageEvent(ctx, SID, batch([], [{ key: 'a-1', contentIndex: 0, bytes: 5, chars: 5 }]))
    let thinking = listOf(ctx)[0]!.thinking!
    expect(thinking).toHaveLength(1)
    expect(thinking[0]!.progress).toEqual({ bytes: 5, chars: 5 })
    expect(thinking[0]!.content).toBe('')
    expect(thinking[0]!.contentIndex).toBe(0)
    // 同块 delta 推入
    dispatchMessageEvent(ctx, SID, batch([{ key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 'think' }]))
    thinking = listOf(ctx)[0]!.thinking!
    expect(thinking[0]!.content).toBe('think')
    expect(joinBlockChunks(thinking[0]!.chunks)).toBe('think')
    // 块闭合（block_end{thinking}）→ 后续 delta 丢弃、瞬态簿记清除
    dispatchMessageEvent(ctx, SID, msg(SID, 'message.block_end', {
      key: 'a-1', contentIndex: 0, type: 'thinking', text: 'think', seq: 2, epoch: 1,
    }))
    thinking = listOf(ctx)[0]!.thinking!
    expect(typeof thinking[0]!.endTime).toBe('number')
    expect(thinking[0]!.chunks).toBeUndefined()
    expect(thinking[0]!.progress).toBeUndefined()
    dispatchMessageEvent(ctx, SID, batch([{ key: 'a-1', contentIndex: 0, type: 'thinking', from: 5, text: 'more' }]))
    expect(listOf(ctx)[0]!.thinking![0]!.content).toBe('think')
  })

  it('thinking：progress 先建块后收到 start，仍更新同 contentIndex 的块而非末块', () => {
    const ctx = makeCtx()
    dispatchMessageEvent(ctx, SID, startTurn())
    dispatchMessageEvent(ctx, SID, batch([], [{ key: 'a-1', contentIndex: 0, bytes: 5, chars: 5 }]))
    dispatchMessageEvent(ctx, SID, msg(SID, 'message.thinking_start', {
      key: 'a-1', thinkingId: 'real-thinking-0', contentIndex: 0,
    }))
    dispatchMessageEvent(ctx, SID, batch([], [{ key: 'a-1', contentIndex: 0, bytes: 9, chars: 9 }]))
    const thinking = listOf(ctx)[0]!.thinking!
    expect(thinking).toHaveLength(2)
    expect(thinking[0]!.progress).toEqual({ bytes: 9, chars: 9 })
    expect(thinking[1]!.progress).toBeUndefined()
  })

  it('thinking：body snapshot 按 contentIndex 更新目标块，不误写末块', () => {
    const message: Message = {
      id: 'a-1',
      role: 'assistant',
      content: '',
      status: 'streaming',
      timestamp: 0,
      thinking: [
        { id: 'th-0', contentIndex: 0, content: 'old', collapsed: true, startTime: 1 },
        { id: 'th-1', contentIndex: 1, content: 'other', collapsed: true, startTime: 2 },
      ],
      contentBlocks: [
        { type: 'thinking', refId: 'th-0', contentIndex: 0 },
        { type: 'thinking', refId: 'th-1', contentIndex: 1 },
      ],
    }
    const updated = applyThinkingBodySnapshot(message, 0, 'full')
    expect(updated.thinking?.[0]?.content).toBe('full')
    expect(updated.thinking?.[1]?.content).toBe('other')
  })

  it('filelog store：delta_batch progress 写入在飞思考块并保留 chip 数据', () => {
    const scope = effectScope(true)
    const store = scope.run(() => createChatStore())!
    try {
      store.applySnapshot(SID, { messages: [], watermark: 0, pathVersion: { instance: 'test', n: 0 } })
      store.applyRecord(SID, startTurn())
      store.applyRecord(SID, batch([], [{ key: 'a-1', contentIndex: 0, bytes: 5, chars: 5 }]))
      const message = store.getMessages(SID).find((item) => item.id === 'a-1')
      expect(message?.thinking?.[0]?.progress).toEqual({ bytes: 5, chars: 5 })
    } finally {
      scope.stop()
    }
  })

  it('无归属 assistant（分区为空 / 末位非 assistant）→ no-op', () => {
    const ctx = makeCtx()
    dispatchMessageEvent(ctx, SID, batch([{ key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'AB' }]))
    expect(listOf(ctx)).toHaveLength(0)
  })
})
