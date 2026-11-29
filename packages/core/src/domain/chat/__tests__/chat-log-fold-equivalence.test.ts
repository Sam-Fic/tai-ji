/**
 * chat-log T-a1：export(log) 折叠等价单测（任务书交付物 3）。
 *
 * 「快照 messages ≡ 直接重放日志记录」：同一份 pi entry 日志——
 * - 快照路径：runtime fold 产物（测试内用真实 replayEntries 产基线）经 applySnapshot 一次应用；
 * - 记录路径：快照切在 W（只含前缀），seq > W 的记录以 message_start / message_end 帧
 *   （形态照 docs/chat-log/api.md 协议帧表）经 applyRecord 依序应用。
 * 两条路径的投影相等。全程真实模块（replayEntries / applyEntry reducer / effects registry），
 * 不 mock 内部实现。
 *
 * 运行：cd packages/core && npx vitest run src/domain/chat/__tests__/chat-log-fold-equivalence.test.ts
 */
import { describe, it, expect, afterEach } from 'vitest'
import { effectScope } from 'vue'
import { createChatStore } from '../store'
import type { ChatStoreInstance } from '../store'
import type { PiEntry, PiMessageEntry, ServerMessage } from '@taiji/shared'
import { replayEntries } from '../apply-entry'
import { msgEntry, msg } from './helpers/fixtures'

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

/** 日志（pi entry 序列）：两轮 user→assistant，第二轮 assistant 带思考 + 工具 + usage。 */
function log(): PiEntry[] {
  return [
    msgEntry('f-u1', { role: 'user', content: '帮我看看这个文件', timestamp: 1700000000000 }),
    msgEntry('f-a2', {
      role: 'assistant',
      content: [
        { type: 'text', text: '我先看一下' },
        { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'a.ts' } },
      ],
      usage: { inputTokens: 100, outputTokens: 21 },
      stopReason: 'toolUse',
      timestamp: 1700000001000,
    }),
    msgEntry('f-t3', { role: 'toolResult', toolCallId: 'call-1', toolName: 'read', content: '文件内容占位', timestamp: 1700000002000 }),
    msgEntry('f-u4', { role: 'user', content: '继续', timestamp: 1700000003000 }),
    msgEntry('f-a5', {
      role: 'assistant',
      content: [{ type: 'text', text: '第二轮完整结论' }],
      usage: { inputTokens: 120, outputTokens: 55 },
      stopReason: 'stop',
      timestamp: 1700000004000,
    }),
  ]
}

/** 投影归一视图（live 与重放的 status/timestamp 语义差属 T-a2 范围，不参与本等价断言）。 */
function normalize(messages: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return messages.map((m) => ({
    id: m['id'],
    role: m['role'],
    text: typeof m['content'] === 'string' ? m['content'] : '',
    outputTokens: (m['usage'] as { outputTokens?: number } | undefined)?.outputTokens ?? 0,
  }))
}

function partitionOf(store: ChatStoreInstance) {
  return normalize(store.getMessages(SID) as unknown as Array<Record<string, unknown>>)
}

/** message_end 记录帧（entry 载荷 + key，形态照 api.md 协议帧表）。 */
function endRecord(seq: number, entry: PiMessageEntry): ServerMessage {
  return { ...msg(SID, 'message.message_end', { key: entry.id, entry }), seq } as ServerMessage
}

/** message_start 记录帧（在飞占位，key = entry id——快照 fold 与记录应用的身份对齐前提）。 */
function startRecord(seq: number, key: string): ServerMessage {
  return { ...msg(SID, 'message.message_start', { key, role: 'assistant' }), seq } as ServerMessage
}

describe('export(log) 折叠等价：快照 ≡ 直接重放日志记录', () => {
  const entries = log()
  const baseline = replayEntries(entries).messages

  it('基线锚定：replayEntries 产出四条消息的投影（toolResult 折入 assistant.toolCalls，不单列）', () => {
    expect(partitionIdsShape(baseline)).toEqual(['f-u1', 'f-a2', 'f-u4', 'f-a5'])
  })

  it('快照路径：整段快照（epoch/W）一次应用 ≡ 基线', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    store.applySnapshot(SID, { messages: baseline, epoch: 1, watermark: entries.length })
    expect(partitionOf(store)).toEqual(normalize(baseline as unknown as Array<Record<string, unknown>>))
  })

  it('记录路径：快照切 W=2 + seq>W 记录依序应用 ≡ 基线', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    // 快照 = 日志前缀 fold（W=2：f-u1、f-a2 已入快照）
    store.applySnapshot(SID, {
      messages: replayEntries(entries.slice(0, 2)).messages,
      epoch: 1,
      watermark: 2,
    })
    // seq 3..5 记录：toolResult 定稿（tool_call_end 豁免类）、user 定稿、assistant 定稿
    const t3 = entries[2] as PiMessageEntry
    store.applyRecord(SID, { ...msg(SID, 'message.tool_call_end', { key: 'call-1', hostKey: 'f-a2', entry: t3 }), seq: 3 } as ServerMessage)
    store.applyRecord(SID, endRecord(4, entries[3] as PiMessageEntry))
    store.applyRecord(SID, startRecord(5, 'f-a5'))
    store.applyRecord(SID, endRecord(6, entries[4] as PiMessageEntry))
    expect(partitionOf(store)).toEqual(normalize(baseline as unknown as Array<Record<string, unknown>>))
  })

  it('快照替换 + 记录重放（规则⑤）收敛到同一投影：W 回切后重放 seq>W 记录 ≡ 基线', () => {
    const { store, dispose } = makeStore()
    cleanup = dispose
    // 先全量（记录路径已收敛到基线形态）
    store.applySnapshot(SID, {
      messages: replayEntries(entries.slice(0, 2)).messages,
      epoch: 1,
      watermark: 2,
    })
    const t3 = entries[2] as PiMessageEntry
    store.applyRecord(SID, { ...msg(SID, 'message.tool_call_end', { key: 'call-1', hostKey: 'f-a2', entry: t3 }), seq: 3 } as ServerMessage)
    store.applyRecord(SID, endRecord(4, entries[3] as PiMessageEntry))
    store.applyRecord(SID, startRecord(5, 'f-a5'))
    store.applyRecord(SID, endRecord(6, entries[4] as PiMessageEntry))
    expect(partitionOf(store)).toEqual(normalize(baseline as unknown as Array<Record<string, unknown>>))

    // 同 epoch 重同步：快照 W 仍为 2（anchor 未命中 → 整体替换）→ 本地 seq>2 记录按序重放
    store.applySnapshot(SID, {
      messages: replayEntries(entries.slice(0, 2)).messages,
      epoch: 1,
      watermark: 2,
      anchorEntryId: 'f-missing-anchor',
    })
    expect(partitionOf(store)).toEqual(normalize(baseline as unknown as Array<Record<string, unknown>>))
  })
})

/** 基线 id 序列断言（normalize 前的原始 id 面）。 */
function partitionIdsShape(messages: Array<{ id?: unknown }>): unknown[] {
  return messages.map((m) => m['id'])
}
