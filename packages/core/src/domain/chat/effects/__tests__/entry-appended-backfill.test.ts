/**
 * message.entry_appended effect 单测（auto-retry-aggregate 方案 A legacy 投影分区回填）。
 *
 * 覆盖（↔ 实现 registry.ts 'message.entry_appended' handler）：
 * - 非对象 entry / 非 context_edit / replacement 非 null / targetId 缺失 → 全部 no-op
 * - piEntryId 锚定命中：error assistant 原位打 retryOmitted 标记（其余消息不动）
 * - 锚定 miss → 回退「末条未标记 error assistant」（位置回退即属主）
 * - 无可省略消息（无 error assistant / 已全部标记）→ no-op 不 commit
 *
 * 运行：cd packages/core && npx vitest run src/domain/chat/effects/__tests__/entry-appended-backfill.test.ts
 */
import { describe, it, expect } from 'vitest'
import { dispatchMessageEvent } from '../registry'
import { makeCtx } from '../../__tests__/helpers/fixtures'
import type { MessageEffectContext } from '../../effect-types'
import type { Message } from '@taiji/shared'

const SID = 's-entry-appended'

function listOf(ctx: MessageEffectContext): Message[] {
  return ctx.messages.value.get(SID)?.value ?? []
}

function errorAssistant(id: string, overrides: Partial<Message> = {}): Message {
  return {
    id,
    role: 'assistant',
    content: '',
    error: 'ECONNRESET',
    status: 'error',
    timestamp: 0,
    ...overrides,
  } as Message
}

function contextEditFrame(targetId: unknown, replacement: unknown = null): Parameters<typeof dispatchMessageEvent>[2] {
  return {
    type: 'message.entry_appended',
    payload: { sessionId: SID, entry: { type: 'context_edit', targetId, replacement } },
  } as Parameters<typeof dispatchMessageEvent>[2]
}

describe('message.entry_appended context_edit 省略回填（legacy live 投影）', () => {
  it('非对象 entry / 非 context_edit / replacement 非 null / targetId 缺失 → no-op', () => {
    const ctx = makeCtx([errorAssistant('a-1', { piEntryId: 'e-1' })], SID)
    dispatchMessageEvent(ctx, SID, { type: 'message.entry_appended', payload: { sessionId: SID, entry: 'nope' } } as Parameters<typeof dispatchMessageEvent>[2])
    dispatchMessageEvent(ctx, SID, contextEditFrame('e-1', { revised: true }))
    dispatchMessageEvent(ctx, SID, { type: 'message.entry_appended', payload: { sessionId: SID, entry: { type: 'message', replacement: null } } } as Parameters<typeof dispatchMessageEvent>[2])
    dispatchMessageEvent(ctx, SID, contextEditFrame(undefined))
    dispatchMessageEvent(ctx, SID, contextEditFrame(''))
    expect(listOf(ctx)[0]!.retryOmitted).toBeUndefined()
  })

  it('piEntryId 锚定命中：error assistant 原位打标，其余消息不动', () => {
    const user = { id: 'u-1', role: 'user', content: 'hi', timestamp: 0 } as Message
    const ctx = makeCtx([user, errorAssistant('a-1', { piEntryId: 'e-1' }), errorAssistant('a-2', { piEntryId: 'e-2' })], SID)
    dispatchMessageEvent(ctx, SID, contextEditFrame('e-2'))
    const list = listOf(ctx)
    expect(list[0]!.retryOmitted).toBeUndefined()
    expect(list[1]!.retryOmitted).toBeUndefined()
    expect(list[2]!.retryOmitted).toBe(true)
    expect(list[2]!.error).toBe('ECONNRESET')
  })

  it('锚定 miss → 回退末条未标记 error assistant', () => {
    const ctx = makeCtx([errorAssistant('a-1', { piEntryId: 'e-1' }), errorAssistant('a-2', { piEntryId: 'e-2' })], SID)
    dispatchMessageEvent(ctx, SID, contextEditFrame('e-missing'))
    const list = listOf(ctx)
    expect(list[0]!.retryOmitted).toBeUndefined()
    expect(list[1]!.retryOmitted).toBe(true)
  })

  it('无可省略消息（无 error assistant / 已标记 / 非 assistant error）→ no-op 不 commit', () => {
    const marked = errorAssistant('a-1', { piEntryId: 'e-1', retryOmitted: true })
    const streaming = errorAssistant('a-2', { status: 'streaming' })
    const ctx = makeCtx([marked, streaming], SID)
    dispatchMessageEvent(ctx, SID, contextEditFrame('e-1'))
    dispatchMessageEvent(ctx, SID, contextEditFrame('e-none'))
    expect(listOf(ctx)[0]!.retryOmitted).toBe(true)
    expect(listOf(ctx)[1]!.retryOmitted).toBeUndefined()
  })
})
