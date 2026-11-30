/**
 * `message.bind` 记录消费侧单测（chat-log identity-bind 枝，effects/bind-record.ts）。
 *
 * 覆盖 api.md「协议帧」表 `message.bind` 行的四条边界 + message_end 的 durableKey 缺省：
 * - durableKey 命中分区内消息 → 回填 piEntryId；
 * - 同 durableKey 第二个不同 piEntryId → 拒绝后者 + warn（不覆盖）；
 * - 同 durableKey 同值重复 bind → no-op；
 * - bind 先于其 message_end 记录到达 → 待缺索引暂存，message_end 到达时应用并清理；
 * - message_end 帧无 durableKey（旧版 / 扩展未装）→ warn 一次，不猜。
 *
 * 运行：cd packages/core && npx vitest run src/domain/chat/effects/__tests__/bind-record.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { effectScope } from 'vue'
import { createChatStore } from '../../store'
import type { ChatStoreInstance } from '../../store'
import type { Message, PiEntry, ServerMessage } from '@taiji/shared'
import {
  __clearBindRecordStateForTest,
  clearBindRecordState,
} from '../bind-record'

const SID = 's-bind-1'

function makeStore(): { store: ChatStoreInstance; dispose: () => void } {
  const scope = effectScope(true)
  const store = scope.run(() => createChatStore())!
  return { store, dispose: () => scope.stop() }
}

function frame(type: string, payload: Record<string, unknown>, seq?: number): ServerMessage {
  return { type, payload: { sessionId: SID, ...payload }, ...(seq !== undefined ? { seq } : {}) } as unknown as ServerMessage
}

/** user message entry（durableKey 经消息体 taijiMsgId 派生）。 */
function userEntry(id: string | undefined, taijiMsgId: string | undefined, text = 'hi'): PiEntry {
  return {
    type: 'message',
    ...(id !== undefined ? { id } : {}),
    parentId: null,
    timestamp: new Date(1_700_000_000_000).toISOString(),
    message: {
      role: 'user',
      content: [{ type: 'text', text }],
      timestamp: 1_700_000_000_000,
      ...(taijiMsgId !== undefined ? { taijiMsgId } : {}),
    },
  } as unknown as PiEntry
}

function assistantEntry(id: string | undefined, taijiMsgId: string | undefined, text = 'ok'): PiEntry {
  return {
    type: 'message',
    ...(id !== undefined ? { id } : {}),
    parentId: null,
    timestamp: new Date(1_700_000_001_000).toISOString(),
    message: {
      role: 'assistant',
      content: [{ type: 'text', text }],
      timestamp: 1_700_000_001_000,
      ...(taijiMsgId !== undefined ? { taijiMsgId } : {}),
    },
  } as unknown as PiEntry
}

function messagesOf(store: ChatStoreInstance): Message[] {
  return store.messages.value.get(SID)?.value ?? []
}

describe('message.bind 消费侧（identity-bind）', () => {
  let sut: { store: ChatStoreInstance; dispose: () => void }

  beforeEach(() => {
    __clearBindRecordStateForTest()
    sut = makeStore()
  })
  afterEach(() => {
    sut.dispose()
    clearBindRecordState(SID)
    vi.restoreAllMocks()
  })

  it('durableKey 命中 → 回填 piEntryId（不改消息 id）', () => {
    // message_end{user}（durableKey = 消息体 taijiMsgId）→ 投影出带 durableKey 的消息
    sut.store.applyMessageEvent(SID, frame('message.message_end', {
      key: 'u-11111111-2222-3333-4444-555555555555',
      durableKey: 'u-11111111-2222-3333-4444-555555555555',
      entry: userEntry(undefined, 'u-11111111-2222-3333-4444-555555555555'),
    }))
    const before = messagesOf(sut.store)
    expect(before).toHaveLength(1)
    expect(before[0]!.durableKey).toBe('u-11111111-2222-3333-4444-555555555555')
    const idBefore = before[0]!.id

    sut.store.applyMessageEvent(SID, frame('message.bind', {
      durableKey: 'u-11111111-2222-3333-4444-555555555555',
      piEntryId: 'e-user-1',
      source: 'agent-end',
    }, 5))

    const after = messagesOf(sut.store)
    expect(after[0]!.piEntryId).toBe('e-user-1')
    expect(after[0]!.id).toBe(idBefore)
  })

  it('assistant：durableKey 与 live key 不同源也命中（定稿重建携带 durableKey）', () => {
    sut.store.applyMessageEvent(SID, frame('message.message_start', { key: 'a-live-1' }, 1))
    sut.store.applyMessageEvent(SID, frame('message.message_end', {
      key: 'a-live-1',
      durableKey: 'a-99999999-8888-7777-6666-555555555555',
      entry: assistantEntry(undefined, 'a-99999999-8888-7777-6666-555555555555'),
    }, 2))
    sut.store.applyMessageEvent(SID, frame('message.bind', {
      durableKey: 'a-99999999-8888-7777-6666-555555555555',
      piEntryId: 'e-assistant-1',
      source: 'agent-end',
    }, 3))

    const after = messagesOf(sut.store)
    expect(after[0]!.id).toBe('a-live-1')
    expect(after[0]!.durableKey).toBe('a-99999999-8888-7777-6666-555555555555')
    expect(after[0]!.piEntryId).toBe('e-assistant-1')
  })

  it('同 durableKey 第二个不同 piEntryId → 拒绝后者 + warn（不覆盖）', () => {
    sut.store.applyMessageEvent(SID, frame('message.message_end', {
      key: 'u-1',
      durableKey: 'u-1',
      entry: userEntry(undefined, 'u-1'),
    }))
    sut.store.applyMessageEvent(SID, frame('message.bind', { durableKey: 'u-1', piEntryId: 'e-first', source: 'agent-end' }, 2))

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    sut.store.applyMessageEvent(SID, frame('message.bind', { durableKey: 'u-1', piEntryId: 'e-second', source: 'agent-end' }, 3))

    expect(messagesOf(sut.store)[0]!.piEntryId).toBe('e-first')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('bind rejected'))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('e-second'))
  })

  it('同 durableKey 同值重复 bind → no-op（不重复 commit、不 warn）', () => {
    sut.store.applyMessageEvent(SID, frame('message.message_end', {
      key: 'u-1',
      durableKey: 'u-1',
      entry: userEntry(undefined, 'u-1'),
    }))
    sut.store.applyMessageEvent(SID, frame('message.bind', { durableKey: 'u-1', piEntryId: 'e-1', source: 'agent-end' }, 2))

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const before = messagesOf(sut.store)[0]!
    sut.store.applyMessageEvent(SID, frame('message.bind', { durableKey: 'u-1', piEntryId: 'e-1', source: 'agent-end' }, 3))

    expect(messagesOf(sut.store)[0]).toBe(before)
    expect(warn).not.toHaveBeenCalled()
  })

  it('bind 先于其 message_end 记录到达 → 待缺索引暂存，message_end 到达时应用并清理', () => {
    sut.store.applyMessageEvent(SID, frame('message.bind', {
      durableKey: 'u-early',
      piEntryId: 'e-early',
      source: 'agent-end',
    }, 1))
    // 消息未场：bind 不产生任何投影变化
    expect(messagesOf(sut.store)).toHaveLength(0)

    sut.store.applyMessageEvent(SID, frame('message.message_end', {
      key: 'u-early',
      durableKey: 'u-early',
      entry: userEntry(undefined, 'u-early'),
    }, 2))

    expect(messagesOf(sut.store)[0]!.piEntryId).toBe('e-early')
    // 索引已清理：重复 bind 同值走 no-op（无 warn）
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    sut.store.applyMessageEvent(SID, frame('message.bind', { durableKey: 'u-early', piEntryId: 'e-early', source: 'agent-end' }, 3))
    expect(warn).not.toHaveBeenCalled()
  })

  it('bind 帧缺 durableKey / piEntryId → 跳过 + warn 一次', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    sut.store.applyMessageEvent(SID, frame('message.bind', { piEntryId: 'e-1', source: 'agent-end' }, 1))
    sut.store.applyMessageEvent(SID, frame('message.bind', { durableKey: 'u-1', source: 'agent-end' }, 2))

    expect(messagesOf(sut.store)).toHaveLength(0)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('bind frame without durableKey/piEntryId'))
  })

  it('message_end 帧无 durableKey（旧版 / 扩展未装）→ warn 一次，不猜、不回填', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    sut.store.applyMessageEvent(SID, frame('message.message_end', {
      key: 'u-legacy',
      entry: userEntry(undefined, undefined),
    }, 1))
    sut.store.applyMessageEvent(SID, frame('message.message_end', {
      key: 'u-legacy-2',
      entry: userEntry(undefined, undefined),
    }, 2))

    const after = messagesOf(sut.store)
    expect(after).toHaveLength(2)
    expect(after.every((m) => m.durableKey === undefined)).toBe(true)
    expect(after.every((m) => m.piEntryId === undefined)).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('without durableKey'))
  })

  it('toolResult / system message_end 不触发 durableKey 缺省 warn（结构上无 durable key）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    sut.store.applyMessageEvent(SID, frame('message.message_end', {
      key: 'tc-1',
      entry: {
        type: 'message',
        id: 'tr-1',
        parentId: null,
        timestamp: new Date(1_700_000_002_000).toISOString(),
        message: { role: 'toolResult', toolCallId: 'tc-1', content: [{ type: 'text', text: 'out' }], timestamp: 1_700_000_002_000 },
      } as unknown as PiEntry,
    }, 1))

    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('without durableKey'), expect.anything())
  })

  it('消息体 taijiMsgId 缺顶层 durableKey 字段时仍可取到（旧 runtime 兼容）', () => {
    sut.store.applyMessageEvent(SID, frame('message.message_end', {
      key: 'u-1',
      entry: userEntry(undefined, 'u-1'),
    }, 1))
    sut.store.applyMessageEvent(SID, frame('message.bind', { durableKey: 'u-1', piEntryId: 'e-1', source: 'agent-end' }, 2))

    expect(messagesOf(sut.store)[0]!.piEntryId).toBe('e-1')
  })

  it('disposeSession 清空 bind 簿记（待缺索引 + warn 去重），重进后重新 warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    sut.store.applyMessageEvent(SID, frame('message.bind', { durableKey: 'u-gone', piEntryId: 'e-1', source: 'agent-end' }, 1))
    expect(warn).not.toHaveBeenCalled()

    sut.store.disposeSession(SID)
    sut.store.applyMessageEvent(SID, frame('message.message_end', {
      key: 'u-new',
      entry: userEntry(undefined, undefined),
    }, 2))
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
