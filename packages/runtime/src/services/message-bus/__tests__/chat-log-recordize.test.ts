/**
 * chat-log 记录化集成测试（T-b1）：message-bus publish → SessionLog 的帧序 / seq / key 契约。
 *
 * 覆盖（api.md「协议帧」表 + 「存储」节 + fact-check L01 / P1a）：
 * - record 类帧（message_start / block_end / message_end / tool_call_start / tool_call_end）
 *   统一附 seq / epoch / key 并入日志，日志 records 与帧序一致；
 * - hint 类（tool_call_update）与 transient 类（delta / thinking 族）不进日志（L01），
 *   transient 也不占 seq；
 * - record 帧的 seq 与 ring 中同帧 seq 相等（同一 seqCounter 空间，不另起计数器）；
 * - 日志未种子化时 publish 不惰性建实例（种子才是日志创建者）。
 */
import { describe, it, expect } from 'vitest'
import { MessageBus } from '../message-bus.js'
import { SessionLogRegistry } from '../../session-log/session-log.js'
import type { BusClient } from '../types.js'
import type { ServerMessage } from '@taiji/shared'

function mockClient(): BusClient & { sent: string[] } {
  const sent: string[] = []
  return {
    readyState: 1,
    send: (data: string) => {
      sent.push(data)
      return true
    },
    sent,
  } as unknown as BusClient & { sent: string[] }
}

function frame(type: string, payload: Record<string, unknown>): ServerMessage {
  return { type, payload } as unknown as ServerMessage
}

/** 取某连接收到的全部帧（parse 后）。 */
function receivedFrames(client: BusClient & { sent: string[] }): Array<{ type: string; seq?: number; payload: Record<string, unknown> }> {
  return client.sent.map((raw) => JSON.parse(raw) as { type: string; seq?: number; payload: Record<string, unknown> })
}

/** 日志记录序（seq + kind + key）。 */
function recordSeqKindKey(registry: SessionLogRegistry, sid: string): Array<[number, string, string]> {
  const log = registry.get(sid)
  if (log === undefined) return []
  return log.recordsSnapshot.map((r) => [r.seq, r.kind, r.key] as [number, string, string])
}

/** 助手回合全帧序（task book 集成单测要求的形状）。 */
const TURN_FRAMES: Array<{ type: string; payload: Record<string, unknown> }> = [
  { type: 'message.message_start', payload: { key: 'a-1' } },
  { type: 'message.block_end', payload: { key: 'a-1', contentIndex: 0, type: 'text', text: 'hello' } },
  {
    type: 'message.message_end',
    payload: {
      key: 'a-1',
      entry: { type: 'message', id: 'e1', parentId: null, timestamp: 't', message: { role: 'assistant', content: 'hello' } },
    },
  },
  { type: 'message.tool_call_start', payload: { entry: { type: 'toolCall', toolCallId: 'tc1', toolName: 'bash', arguments: {} }, key: 'tc1', hostKey: 'a-1' } },
  {
    type: 'message.tool_call_end',
    payload: {
      key: 'tc1',
      hostKey: 'a-1',
      entry: { type: 'message', id: 'tr1', parentId: null, timestamp: 't', message: { role: 'toolResult', toolCallId: 'tc1', content: [] } },
    },
  },
]

describe('message-bus chat-log 记录化', () => {
  it('record 类帧全程带 seq/epoch/key，日志 records 与帧序一致', () => {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    const sid = 's-rec-1'
    registry.seed(sid, [], { anchorEntryId: null, baseSeq: 0, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
    const client = mockClient()
    bus.subscribe(sid, client)

    for (const f of TURN_FRAMES) {
      bus.publish(sid, frame(f.type, { sessionId: sid, ...f.payload }))
    }

    expect(recordSeqKindKey(registry, sid)).toEqual([
      [1, 'message_start', 'a-1'],
      [2, 'block_end', 'a-1'],
      [3, 'tool_call_start', 'tc1'],
      [4, 'tool_call_end', 'tc1'],
    ])
    // 对话事实 message_end 走 transient：无 bus seq、无 epoch、不进 ring/旧日志副本。
    const wire = receivedFrames(client).filter((m) => m.type.startsWith('message.'))
    expect(wire.map((m) => m.type)).toEqual(TURN_FRAMES.map((f) => f.type))
    expect(wire.map((m) => m.seq)).toEqual([1, 2, undefined, 3, 4])
    expect(wire.map((m) => m.payload['epoch'])).toEqual([1, 1, undefined, 1, 1])
    expect(wire.map((m) => m.payload['key'])).toEqual(['a-1', 'a-1', 'a-1', 'tc1', 'tc1'])
  })

  it('message_end 走 transient：无 seq、不进 ring、不进旧日志副本', () => {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    const sid = 's-rec-2'
    registry.seed(sid, [], { anchorEntryId: null, baseSeq: 0, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
    const client = mockClient()
    bus.subscribe(sid, client)
    bus.publish(sid, frame('message.message_end', {
      sessionId: sid,
      key: 'a-2',
      entry: { type: 'message', id: 'e1', parentId: null, timestamp: 't', message: { role: 'assistant', content: 'x' } },
    }))
    const wire = receivedFrames(client)[0]!
    expect(wire.seq).toBeUndefined()
    expect(wire.payload['epoch']).toBeUndefined()
    const ring = bus.subscribe(sid, mockClient()).snapshot.find((m) => m.type === 'message.message_end')
    expect(ring).toBeUndefined()
    expect(recordSeqKindKey(registry, sid)).toEqual([])
  })

  it('hint（tool_call_update）与 transient（delta/thinking 族）不进日志、不占 seq', () => {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    const sid = 's-rec-3'
    registry.seed(sid, [], { anchorEntryId: null, baseSeq: 0, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
    const client = mockClient()
    bus.subscribe(sid, client)

    bus.publish(sid, frame('message.message_start', { sessionId: sid, key: 'a-3' }))
    bus.publish(sid, frame('message.text_delta', { sessionId: sid, delta: 'a', contentIndex: 0 }))
    bus.publish(sid, frame('message.thinking_delta', { sessionId: sid, delta: 't', contentIndex: 0 }))
    bus.publish(sid, frame('message.thinking_start', { sessionId: sid, contentIndex: 0 }))
    bus.publish(sid, frame('message.thinking_end', { sessionId: sid }))
    bus.publish(sid, frame('message.tool_call_update', { sessionId: sid, toolCallId: 'tc1', output: 'tail' }))

    expect(recordSeqKindKey(registry, sid)).toEqual([[1, 'message_start', 'a-3']])
    // hint 与 transient 均不占 seq、不进 ring；块闭合记录紧随 message_start。
    bus.publish(sid, frame('message.block_end', { sessionId: sid, key: 'a-3', contentIndex: 0, type: 'text', text: 'a' }))
    expect(recordSeqKindKey(registry, sid)).toEqual([
      [1, 'message_start', 'a-3'],
      [2, 'block_end', 'a-3'],
    ])
  })

  it('日志未种子化时 publish 不惰性建实例（种子段才是日志创建者）', () => {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    const sid = 's-rec-4'
    bus.publish(sid, frame('message.message_end', {
      sessionId: sid,
      key: 'a-1',
      entry: { type: 'message', id: 'e', parentId: null, timestamp: 't', message: { role: 'assistant', content: 'x' } },
    }))
    expect(registry.get(sid)).toBeUndefined()
  })

  it('assistant message_end 无 key 时不进旧日志副本（配对归尾读器）', () => {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    const sid = 's-rec-5'
    registry.seed(sid, [], { anchorEntryId: null, baseSeq: 0, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
    bus.publish(sid, frame('message.message_end', {
      sessionId: sid,
      messageId: 'a-legacy',
      entry: { type: 'message', id: 'e', parentId: null, timestamp: 't', message: { role: 'assistant', content: 'x' } },
    }))
    expect(recordSeqKindKey(registry, sid)).toEqual([])
  })

  // [chat-log identity-bind] bind 记录的记录化：帧载荷 durableKey 即记录 key（api.md
  // 「协议帧」表 message.bind 行），wire 帧由 enrichRecordFrame 补 key / epoch / seq。
  it('message.bind 记录以 durableKey 为键入日志并附 seq/epoch/key', () => {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    const sid = 's-rec-bind'
    registry.seed(sid, [], { anchorEntryId: null, baseSeq: 0, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
    const client = mockClient()
    bus.subscribe(sid, client)

    bus.publish(sid, frame('message.bind', {
      sessionId: sid,
      durableKey: 'u-11111111-2222-3333-4444-555555555555',
      piEntryId: 'e-user-1',
      source: 'agent-end',
    }))

    expect(recordSeqKindKey(registry, sid)).toEqual([[1, 'bind', 'u-11111111-2222-3333-4444-555555555555']])
    const wire = receivedFrames(client)[0]!
    expect(wire.type).toBe('message.bind')
    expect(wire.seq).toBe(1)
    expect(wire.payload['epoch']).toBe(1)
    // enrichRecordFrame 把提取到的 durableKey 写回 payload.key（记录键与帧字段同源）
    expect(wire.payload['key']).toBe('u-11111111-2222-3333-4444-555555555555')
    expect(wire.payload['durableKey']).toBe('u-11111111-2222-3333-4444-555555555555')
    expect(wire.payload['piEntryId']).toBe('e-user-1')
    expect(wire.payload['source']).toBe('agent-end')
  })

  // [chat-log identity-bind] bind 不推进 W（非权威全量体种类）：其后消息的 W 仍由
  // message_end 决定——bind 只是身份绑定，不是内容权威体。
  it('message.bind 不推进 watermark', () => {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    const sid = 's-rec-bind-w'
    registry.seed(sid, [], { anchorEntryId: null, baseSeq: 0, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
    bus.publish(sid, frame('message.bind', {
      sessionId: sid,
      durableKey: 'u-1',
      piEntryId: 'e-1',
      source: 'agent-end',
    }))
    expect(registry.get(sid)!.cutWatermark().watermark).toBe(0)
  })
})
