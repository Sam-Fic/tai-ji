/**
 * chat-log T-a2：块闭合门控 + 回合级在途（turnInFlight）+ 消息级 status 按记录 单测。
 *
 * 契约（docs/chat-log/design.md「推荐方案 A 的契约要点」5/7、「回合级在途派生点改源」表）：
 * - text / thinking 块：delta 只在该块未闭合时追加；块闭合 = 该块 block_end 记录，或所属
 *   消息 message_end 记录已应用（textFinalized）。闭合后到达的 delta 一律 no-op（ABC→ABCABC
 *   结构性无效）。
 * - 工具：tool_call_update 按 toolCallId 锚定；该工具 tool_call_end（或 message_end{toolResult}）
 *   已应用（状态非 running）→ update no-op；tool_call_start 不受「块闭合即拒」约束（C#9）。
 * - 回合级在途：turnInFlight = 首个 message_start 之后尚无 turn_complete——工具执行窗口
 *   （所有 mid-turn 气泡已 complete）内 isGenerating 保持 true；message.complete 帧与
 *   turn_complete 记录在双发期经 finalizeSession 同一出口复位（T-b2 托管定稿，见
 *   data-source-registry #99 注记）。
 * - 消息级 status：message_end 应用后该消息 complete（规则 2 退役）；stopReason:'error' →
 *   error 气泡；isInterrupted 由 turn_complete{reason:'aborted'} 派生。
 * - 快照 inflight 非空 → turnInFlight 恢复 true（整体替换时按快照重算，无定时器）。
 *
 * 运行：cd packages/core && npx vitest run src/domain/chat/__tests__/chat-log-block-gate.test.ts
 */
import { describe, it, expect, afterEach } from 'vitest'
import { effectScope } from 'vue'
import { createChatStore } from '../store'
import type { ChatStoreInstance } from '../store'
import type { Message, PiMessageEntry, ServerMessage } from '@taiji/shared'
import { msg } from './helpers/fixtures'

function makeStore(): { store: ChatStoreInstance; dispose: () => void } {
  const scope = effectScope(true)
  const store = scope.run(() => createChatStore())!
  return { store, dispose: () => scope.stop() }
}

let cleanup: (() => void) | undefined
afterEach(() => {
  cleanup?.()
  cleanup = undefined
})

const SID = 's1'
const KEY = 'a-live-1'

/** 记录帧：seq 落 envelope，epoch 落 payload（chat-log-record-gate.test 同款构造）。 */
function rec(type: string, seq: number, payload: Record<string, unknown> = {}, epoch?: number): ServerMessage {
  return {
    ...msg(SID, type, { ...(epoch !== undefined && { epoch }), ...payload }),
    seq,
  } as ServerMessage
}

/** legacy 帧（无 seq）：过渡期 runtime 逐条 delta / complete 形态。 */
function legacy(type: string, payload: Record<string, unknown> = {}): ServerMessage {
  return msg(SID, type, payload)
}

/** assistant 权威体 entry（message_end 载荷）：content 数组按 pi 真实形态构造（含 thinking/toolCall part）。 */
function assistantEntry(opts: {
  content?: string
  thinking?: string
  toolCallId?: string
  stopReason?: string
  errorMessage?: string
  id?: string
} = {}): PiMessageEntry {
  const parts: unknown[] = []
  if (opts.thinking !== undefined) parts.push({ type: 'thinking', thinking: opts.thinking })
  if (opts.content !== undefined || opts.toolCallId === undefined) parts.push({ type: 'text', text: opts.content ?? '' })
  if (opts.toolCallId !== undefined) parts.push({ type: 'toolCall', id: opts.toolCallId, name: 'read', arguments: { path: 'a.ts' } })
  return {
    type: 'message',
    id: opts.id ?? 'entry-1',
    parentId: null,
    timestamp: '2026-01-01T00:00:00.000Z',
    message: {
      role: 'assistant',
      content: parts,
      timestamp: 1,
      ...(opts.stopReason !== undefined && { stopReason: opts.stopReason }),
      ...(opts.errorMessage !== undefined && { errorMessage: opts.errorMessage }),
    },
  }
}

function startTurn(seq: number, key = KEY): ServerMessage {
  return rec('message.message_start', seq, { key, role: 'assistant' })
}

function endAssistant(seq: number, opts: Parameters<typeof assistantEntry>[0] = {}, key = KEY): ServerMessage {
  return rec('message.message_end', seq, { key, entry: assistantEntry(opts) })
}

function turnComplete(seq: number, reason: 'stop' | 'aborted' | 'error', extra: Record<string, unknown> = {}): ServerMessage {
  return rec('message.turn_complete', seq, { key: 'turn-1', reason, ...extra })
}

function lastMessage(store: ChatStoreInstance): Message | undefined {
  const list = store.getMessages(SID)
  return list[list.length - 1]
}

function lastAssistant(store: ChatStoreInstance): Message | undefined {
  const list = store.getMessages(SID)
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]!.role === 'assistant') return list[i]
  }
  return undefined
}

// ── 块闭合门控：text ────────────────────────────────────────────────

describe('块闭合门控：text delta', () => {
  it('message_end 应用（textFinalized）后到达的 text_delta 丢弃（ABC→ABCABC 结构性无效）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 0 })
    store.applyRecord(SID, startTurn(1))
    store.applyMessageEvent(SID, legacy('message.text_delta', { delta: 'AB' }))
    expect(lastAssistant(store)?.content).toBe('AB')
    // 定稿：message_end 权威体应用 → status complete + textFinalized
    store.applyRecord(SID, endAssistant(2, { content: 'AB' }))
    const sealed = lastAssistant(store)!
    expect(sealed.status).toBe('complete')
    expect(sealed.textFinalized).toBe(true)
    // 闭合后迟到 delta：no-op
    store.applyMessageEvent(SID, legacy('message.text_delta', { delta: 'C' }))
    expect(lastAssistant(store)?.content).toBe('AB')
  })

  it('block_end{text} 应用即闭合：后续 text_delta 丢弃', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 0 })
    store.applyRecord(SID, startTurn(1))
    store.applyMessageEvent(SID, legacy('message.text_delta', { delta: 'AB' }))
    store.applyRecord(SID, rec('message.block_end', 2, { key: KEY, contentIndex: 0, type: 'text', text: 'AB' }))
    const sealed = lastAssistant(store)!
    expect(sealed.content).toBe('AB')
    expect(sealed.textFinalized).toBe(true)
    store.applyMessageEvent(SID, legacy('message.text_delta', { delta: 'C' }))
    expect(lastAssistant(store)?.content).toBe('AB')
  })
})

// ── 块闭合门控：thinking ────────────────────────────────────────────

describe('块闭合门控：thinking delta', () => {
  it('thinking_end（块闭合）后到达的 thinking_delta 丢弃', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 0 })
    store.applyRecord(SID, startTurn(1))
    store.applyMessageEvent(SID, legacy('message.thinking_start', { thinkingId: 'th-1' }))
    store.applyMessageEvent(SID, legacy('message.thinking_delta', { delta: 'T1' }))
    store.applyMessageEvent(SID, legacy('message.thinking_end', {}))
    // 块已闭合（endTime 写入）：迟到 delta no-op
    store.applyMessageEvent(SID, legacy('message.thinking_delta', { delta: 'T2' }))
    expect(lastAssistant(store)?.thinking?.[0]?.content).toBe('T1')
    expect(typeof lastAssistant(store)?.thinking?.[0]?.endTime).toBe('number')
  })

  it('message_end 应用后到达的 thinking_delta 丢弃（所属消息闭合 = 全块闭合）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 0 })
    store.applyRecord(SID, startTurn(1))
    store.applyMessageEvent(SID, legacy('message.thinking_start', { thinkingId: 'th-1' }))
    store.applyMessageEvent(SID, legacy('message.thinking_delta', { delta: 'T1' }))
    // 定稿：pi 权威体携带完整 thinking part（重建后 live ≡ reload），thinking_delta 晚到丢弃
    store.applyRecord(SID, endAssistant(2, { thinking: 'T1' }))
    store.applyMessageEvent(SID, legacy('message.thinking_delta', { delta: 'T2' }))
    expect(lastAssistant(store)?.thinking?.[0]?.content).toBe('T1')
  })
})

// ── 块闭合门控：tool update ─────────────────────────────────────────

function toolStartFrame(seq: number, callId = 'call-1'): ServerMessage {
  return rec('message.tool_call_start', seq, {
    key: callId,
    hostKey: KEY,
    entry: { type: 'toolCall', toolCallId: callId, toolName: 'read', arguments: { path: 'a.ts' }, messageId: KEY },
  })
}

function toolEndFrame(seq: number, callId = 'call-1'): ServerMessage {
  return rec('message.tool_call_end', seq, {
    key: callId,
    hostKey: KEY,
    entry: {
      type: 'message',
      id: `tr-${callId}`,
      parentId: null,
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { role: 'toolResult', content: [{ type: 'text', text: 'done' }], toolCallId: callId, isError: false, timestamp: 2 },
    } as PiMessageEntry,
  })
}

describe('块闭合门控：tool_call_update', () => {
  it('tool_call_end 应用后到达的 update no-op（运行中输出尾窗闭合）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 0 })
    store.applyRecord(SID, startTurn(1))
    // 定稿：pi 权威体携带 toolCall part（重建后 live ≡ reload）→ 工具窗口由记录驱动
    store.applyRecord(SID, endAssistant(2, { toolCallId: 'call-1' }))
    store.applyRecord(SID, toolStartFrame(3))
    store.applyMessageEvent(SID, legacy('message.tool_call_update', { toolCallId: 'call-1', output: 'partial' }))
    expect(lastAssistant(store)?.toolCalls?.[0]?.output).toBe('partial')
    // 权威体闭合
    store.applyRecord(SID, toolEndFrame(4))
    expect(lastAssistant(store)?.toolCalls?.[0]).toMatchObject({ id: 'call-1', status: 'completed' })
    // 闭合后迟到 update：no-op
    store.applyMessageEvent(SID, legacy('message.tool_call_update', { toolCallId: 'call-1', output: 'stale-tail' }))
    expect(lastAssistant(store)?.toolCalls?.[0]?.output).toBe('done')
  })

  it('tool_call_start 在 assistant message_end 之后到达不被丢弃（C#9：工具执行晚于 message_end）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 0 })
    store.applyRecord(SID, startTurn(1))
    store.applyRecord(SID, endAssistant(2, { toolCallId: 'call-1' }))
    // 气泡已 complete（规则 2 退役）→ 旧 sealed guard 会整体丢弃；新门控放行
    store.applyRecord(SID, toolStartFrame(3))
    expect(lastAssistant(store)?.toolCalls?.[0]).toMatchObject({ id: 'call-1', status: 'running' })
  })
})

// ── 回合级在途（turnInFlight）───────────────────────────────────────

describe('回合级在途：turnInFlight', () => {
  it('工具执行窗口全程 isGenerating=true：首 message_start 置位，turn_complete 复位', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 0 })
    expect(store.isGenerating(SID)).toBe(false)
    store.applyRecord(SID, startTurn(1))
    expect(store.isGenerating(SID)).toBe(true)
    // 第一条 assistant 定稿（消息级 complete；权威体含本步 toolCall part）
    store.applyRecord(SID, endAssistant(2, { toolCallId: 'call-1' }))
    expect(lastAssistant(store)?.status).toBe('complete')
    // 工具执行窗口：所有 mid-turn 气泡已 complete，回合仍在途
    store.applyRecord(SID, toolStartFrame(3))
    expect(store.isGenerating(SID)).toBe(true)
    store.applyRecord(SID, toolEndFrame(4))
    expect(store.isGenerating(SID)).toBe(true)
    // 第二条 assistant（总结气泡）产出 + 定稿：仍 true
    store.applyRecord(SID, startTurn(5, 'a-live-2'))
    store.applyMessageEvent(SID, legacy('message.text_delta', { delta: '总结' }))
    store.applyRecord(SID, rec('message.message_end', 6, { key: 'a-live-2', entry: assistantEntry({ content: '总结' }) }))
    expect(store.isGenerating(SID)).toBe(true)
    // 回合终态记录：复位
    store.applyRecord(SID, turnComplete(7, 'stop'))
    expect(store.isGenerating(SID)).toBe(false)
  })

  it('[过渡期兼容] 旧 message.complete 帧复位 isGenerating（T-b 落地 turn_complete 后删除此兼容）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 0 })
    store.applyRecord(SID, startTurn(1))
    store.applyMessageEvent(SID, legacy('message.text_delta', { delta: 'AB' }))
    expect(store.isGenerating(SID)).toBe(true)
    store.applyMessageEvent(SID, legacy('message.complete', { stopReason: 'stop' }))
    expect(store.isGenerating(SID)).toBe(false)
  })

  it('快照 inflight 非空恢复 turnInFlight=true（重同步后按快照重算，无定时器）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, {
      messages: [{ id: KEY, role: 'assistant', content: '', status: 'streaming', timestamp: 1 }],
      epoch: 1,
      watermark: 10,
      inflight: { blocks: [{ key: KEY, contentIndex: 0, type: 'text', text: '在飞' }], tools: [] },
    })
    expect(store.isGenerating(SID)).toBe(true)
    // 回合终态到达：复位
    store.applyRecord(SID, turnComplete(11, 'stop'))
    expect(store.isGenerating(SID)).toBe(false)
  })

  it('快照 inflight 空 + 分区无未收尾回合 → turnInFlight=false（离线快照不误报生成中）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, {
      messages: [{ id: KEY, role: 'assistant', content: '已定稿', status: 'complete', timestamp: 1 }],
      epoch: 0,
    })
    expect(store.isGenerating(SID)).toBe(false)
  })

  it('快照重算（整体替换）覆盖本地残留 true：替换后按快照重算不残留', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 0 })
    store.applyRecord(SID, startTurn(1))
    expect(store.isGenerating(SID)).toBe(true)
    // 新快照（回合已收尾的窗口）整体替换 → 重算为 false
    store.applySnapshot(SID, {
      messages: [{ id: 'u-1', role: 'user', content: '问', status: 'complete', timestamp: 1 }],
      epoch: 1,
      watermark: 5,
    })
    expect(store.isGenerating(SID)).toBe(false)
  })
})

// ── 消息级 status 按记录 ────────────────────────────────────────────

describe('消息级 status 按记录', () => {
  it('message_end 应用后该消息 status=complete（规则 2 退役：不再保持 streaming 到回合级）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 0 })
    store.applyRecord(SID, startTurn(1))
    store.applyMessageEvent(SID, legacy('message.text_delta', { delta: 'AB' }))
    store.applyRecord(SID, endAssistant(2, { content: 'AB' }))
    expect(lastAssistant(store)?.status).toBe('complete')
    // turn 仍在途（工具窗口）：回合级与消息级解耦
    expect(store.isGenerating(SID)).toBe(true)
  })

  it('message_end{stopReason:error} → error 气泡（status error + error 文本），turn_complete{error} 复位 isGenerating', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 0 })
    store.applyRecord(SID, startTurn(1))
    store.applyRecord(SID, endAssistant(2, { stopReason: 'error', errorMessage: 'provider 401' }))
    const bubble = lastAssistant(store)!
    expect(bubble.status).toBe('error')
    expect(bubble.error).toBeTruthy()
    // 回合终态到达：isGenerating 复位（finalizeSession 收尾）
    store.applyRecord(SID, turnComplete(3, 'error'))
    expect(store.isGenerating(SID)).toBe(false)
  })

  it('turn_complete{reason:aborted} → 末位 assistant isInterrupted=true 且 isGenerating 复位', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 0 })
    store.applyRecord(SID, startTurn(1))
    store.applyMessageEvent(SID, legacy('message.text_delta', { delta: '写到一半' }))
    store.applyRecord(SID, turnComplete(2, 'aborted'))
    const aborted = lastAssistant(store)!
    expect(aborted.isInterrupted).toBe(true)
    expect(store.isGenerating(SID)).toBe(false)
  })

  it('turn_complete{reason:aborted} 在 dispatching 窗口（本回合无 assistant）不误标上一回合', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, {
      messages: [
        { id: 'u-0', role: 'user', content: '上一问', status: 'complete', timestamp: 1 },
        { id: KEY, role: 'assistant', content: '上一答', status: 'complete', timestamp: 2 },
        // 乐观气泡已在场（send 置入），本回合 assistant 气泡未到
        { id: 'u-opt', role: 'user', content: '新问', status: 'complete', timestamp: 3 },
      ],
      epoch: 1,
      watermark: 0,
    })
    // dispatching 窗口中止：本回合尚无 assistant 气泡
    store.applyRecord(SID, turnComplete(1, 'aborted'))
    expect(lastAssistant(store)?.isInterrupted).toBeUndefined()
  })

  it('turn_complete{willRetry:true} = attempt 级终态：不复位 isGenerating（回合仍在重试）', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: [], epoch: 1, watermark: 0 })
    store.applyRecord(SID, startTurn(1))
    store.applyMessageEvent(SID, legacy('message.text_delta', { delta: 'AB' }))
    store.applyRecord(SID, turnComplete(2, 'error', { willRetry: true }))
    expect(store.isGenerating(SID)).toBe(true)
  })
})
