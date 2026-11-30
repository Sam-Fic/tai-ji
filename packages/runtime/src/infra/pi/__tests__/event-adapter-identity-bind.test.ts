/**
 * identity-bind 的 event-adapter 翻译侧测试（chat-log identity-bind 枝）。
 *
 * 锁定两处翻译行为（api.md「消息体字段」节 + 「协议帧」表 `message.bind` 行）：
 * 1. `handleMessageEnd`：host-internals 替换钩子写进消息体的 `taijiMsgId` → 帧顶层
 *    `durableKey` + user 记录的 `key`（缺省 = 该消息未绑定，不猜）。
 * 2. `handleAgentEnd`：`messages[*]` 的 `taijiMsgId` + `taijiEntryId` 双字段齐备才产
 *    `message.bind` 记录帧（key = durableKey，source = agent-end）；零命中不产 + warn。
 *
 * translate 是纯函数（event-adapter.ts 头注释），直接调用断言产出。
 */
import { describe, expect, it, vi } from 'vitest'
import { translate } from '../event-adapter.js'
import type { PiAgentEndEvent, PiMessageEndEvent } from '../pi-protocol.js'

const SID = 's-identity-bind'

function messageEnd(message: Record<string, unknown>): PiMessageEndEvent {
  return { type: 'message_end', message } as unknown as PiMessageEndEvent
}

function agentEnd(messages: unknown[]): PiAgentEndEvent {
  return { type: 'agent_end', messages, willRetry: false } as unknown as PiAgentEndEvent
}

function messagesOf(events: ReturnType<typeof translate>): { type: string; payload: Record<string, unknown> }[] {
  return events.filter((e) => e.kind === 'message').map((e) => {
    const m = (e as { message: { type: string; payload: Record<string, unknown> } }).message
    return { type: m.type, payload: m.payload }
  })
}

describe('message_end · durableKey 透传（identity-bind）', () => {
  it('user 消息带 taijiMsgId → 帧带 durableKey + key（同值）', () => {
    const events = messagesOf(translate(messageEnd({ role: 'user', content: [], taijiMsgId: 'u-11111111-2222-3333-4444-555555555555' }), SID))
    const end = events.find((e) => e.type === 'message.message_end')!

    expect(end.payload.durableKey).toBe('u-11111111-2222-3333-4444-555555555555')
    expect(end.payload.key).toBe('u-11111111-2222-3333-4444-555555555555')
    // entry 载荷镜像 pi 消息体（taijiMsgId 随 entry 持久化）
    expect((end.payload.entry as { message: { taijiMsgId?: string } }).message.taijiMsgId).toBe(
      'u-11111111-2222-3333-4444-555555555555',
    )
  })

  it('assistant 消息带 taijiMsgId → 帧带 durableKey（live key 由 interpreter 的 messageId 另载）', () => {
    const events = messagesOf(translate(messageEnd({ role: 'assistant', content: [], taijiMsgId: 'a-11111111-2222-3333-4444-555555555555' }), SID))
    const end = events.find((e) => e.type === 'message.message_end')!

    expect(end.payload.durableKey).toBe('a-11111111-2222-3333-4444-555555555555')
  })

  it('消息无 taijiMsgId（旧版 / 扩展未装）→ 帧不带 durableKey / key（消费方 warn 一次后按 live key 处理）', () => {
    const events = messagesOf(translate(messageEnd({ role: 'user', content: [] }), SID))
    const end = events.find((e) => e.type === 'message.message_end')!

    expect(end.payload.durableKey).toBeUndefined()
    expect(end.payload.key).toBeUndefined()
  })

  it('taijiMsgId 为空串 → 同缺省（不当已绑定）', () => {
    const events = messagesOf(translate(messageEnd({ role: 'user', content: [], taijiMsgId: '' }), SID))
    const end = events.find((e) => e.type === 'message.message_end')!

    expect(end.payload.durableKey).toBeUndefined()
  })
})

describe('agent_end · message.bind 记录帧（identity-bind）', () => {
  it('taijiMsgId + taijiEntryId 齐备 → 每条消息一条 bind（key = durableKey，source = agent-end）', () => {
    const events = messagesOf(
      translate(
        agentEnd([
          { role: 'user', content: [], taijiMsgId: 'u-11111111-2222-3333-4444-555555555555', taijiEntryId: 'e-user' },
          { role: 'assistant', content: [], stopReason: 'stop', taijiMsgId: 'a-11111111-2222-3333-4444-555555555555', taijiEntryId: 'e-assistant' },
        ]),
        SID,
      ),
    )
    const binds = events.filter((e) => e.type === 'message.bind')

    expect(binds).toHaveLength(2)
    expect(binds[0]!.payload).toEqual({
      sessionId: SID,
      durableKey: 'u-11111111-2222-3333-4444-555555555555',
      piEntryId: 'e-user',
      source: 'agent-end',
    })
    expect(binds[1]!.payload).toEqual({
      sessionId: SID,
      durableKey: 'a-11111111-2222-3333-4444-555555555555',
      piEntryId: 'e-assistant',
      source: 'agent-end',
    })
  })

  it('toolResult 无 taijiMsgId（结构上无 durable key）→ 不产 bind', () => {
    const events = messagesOf(
      translate(agentEnd([{ role: 'toolResult', toolCallId: 'tc-1', content: [], taijiEntryId: 'e-tool' }]), SID),
    )

    expect(events.filter((e) => e.type === 'message.bind')).toHaveLength(0)
  })

  it('有 taijiMsgId 无 taijiEntryId（身份查找零命中）→ 不产 bind + warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const events = messagesOf(
        translate(agentEnd([{ role: 'assistant', content: [], stopReason: 'stop', taijiMsgId: 'a-11111111-2222-3333-4444-555555555555' }]), SID),
      )

      expect(events.filter((e) => e.type === 'message.bind')).toHaveLength(0)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('without taijiEntryId'))
    } finally {
      warn.mockRestore()
    }
  })

  it('无 taijiMsgId 的消息（system 等）→ 静默跳过，不 warn', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const events = messagesOf(translate(agentEnd([{ role: 'system', content: [] }]), SID))

      expect(events.filter((e) => e.type === 'message.bind')).toHaveLength(0)
      expect(warn).not.toHaveBeenCalled()
    } finally {
      warn.mockRestore()
    }
  })

  it('bind 帧排在 notice 帧之后（回合级提示先于身份绑定）', () => {
    const events = messagesOf(
      translate(
        agentEnd([
          { role: 'assistant', content: [], stopReason: 'aborted', taijiMsgId: 'a-11111111-2222-3333-4444-555555555555', taijiEntryId: 'e-assistant' },
        ]),
        SID,
      ),
    )
    const types = events.map((e) => e.type)

    expect(types.indexOf('message.bind')).toBeGreaterThan(types.indexOf('message.notice'))
  })
})
