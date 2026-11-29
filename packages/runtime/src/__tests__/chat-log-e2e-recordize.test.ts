/**
 * chat-log 记录化端到端集成测试（T-b1）：pi 事件流 → EventAdapter 翻译 → EventInterpreter
 * 编排 → MessageBus.publish → SessionLog。
 *
 * 覆盖 task book「event-adapter / interpreter 集成单测」要求的全链路：
 * `message_start → block_end → message_end → tool_call_start → tool_call_end → turn end`
 * 全程记录帧都带 `seq/epoch/key`，日志 `records` 与帧序一致；`message_end` 与 ring 中同帧
 * `seq` 相等。另覆盖：
 * - block_end 记录帧的全量体 = 本回合 delta 累积（text_end / thinking_end 时点）；
 * - 工具记录帧 key = pi toolCallId、hostKey = 所属 assistant live key；
 * - hint / transient 帧（delta / thinking 族 / tool_call_update）不进日志。
 *
 * Mock 边界：真实 EventAdapter + 真实 EventInterpreter + 真实 MessageBus + 真实
 * SessionLogRegistry（组合根同构装配）；pi 事件为手造流（faux 形态最小集），不拉真 pi、
 * 不触真实数据目录。
 */
import { describe, it, expect } from 'vitest'
import { EventAdapter } from '../infra/pi/event-adapter.js'
import { EventInterpreter } from '../services/session/event-interpreter.js'
import { MessageBus } from '../services/message-bus/message-bus.js'
import { SessionLogRegistry } from '../services/session-log/session-log.js'
import type { ServerMessage } from '@taiji/shared'

const SID = 'sess-chatlog-e2e'

/** assistant turn 起始的 live key（message_start 占位记录）。 */
const LIVE_KEY = /^a-[0-9a-f-]{36}$/

function buildChain(): { emit: (event: unknown) => void; sent: ServerMessage[]; registry: SessionLogRegistry; bus: MessageBus } {
  const registry = new SessionLogRegistry()
  const bus = new MessageBus(undefined, undefined, undefined, registry)
  const sent: ServerMessage[] = []
  const interp = new EventInterpreter(SID, { send: (m) => { sent.push(m); bus.publish(SID, m) } })
  const adapter = new EventAdapter(SID, (events) => interp.interpret(events))
  let listener: ((event: unknown) => void) | undefined
  adapter.attach({ onEvent: (cb: (event: unknown) => void) => { listener = cb; return () => {} } } as never)
  return { emit: (event) => listener?.(event), sent, registry, bus }
}

function payloadOf(m: ServerMessage): Record<string, unknown> {
  return m.payload as Record<string, unknown>
}

describe('chat-log 记录化端到端（pi 事件流 → 日志）', () => {
  it('message_start → block_end → message_end → tool_call_start → tool_call_end → turn end 全程带 seq/epoch/key', async () => {
    const { emit, sent, registry, bus } = buildChain()
    // 种子段（与生产同构：seq 经 bus.reserveSeq 预留，种子段与 live 帧同一 seqCounter 空间）
    const base = bus.reserveSeq(SID, 1)
    registry.seed(SID, [
      { type: 'message', id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hi', timestamp: 1 } },
    ], { anchorEntryId: 'e1', baseSeq: base, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })

    // 1) assistant turn 开始（无 role 的 message_start）
    emit({ type: 'message_start', message: undefined })
    // 2) 思考块：start → delta → end（block_end 全量体 = 累积）
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_start', contentIndex: 0 } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: '思考' } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'thinking_end' } })
    // 3) 文本块：delta ×2 → text_end
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: '你' } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: '好' } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 1 } })
    // 4) assistant message_end（权威全量体）
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '你好' }], stopReason: 'toolUse' } })
    // 5) 工具执行（tool_execution_update = hint 类，不入日志）
    emit({ type: 'tool_execution_start', toolCallId: 'tc1', toolName: 'read', args: { path: 'a.ts' } })
    emit({ type: 'tool_execution_update', toolCallId: 'tc1', partialResult: 'partial' })
    emit({ type: 'tool_execution_end', toolCallId: 'tc1', toolName: 'read', result: 'ok', isError: false })
    // 6) turn end（agent_end → message.complete，本段非记录帧）
    emit({ type: 'agent_end', messages: [], willRetry: false })
    for (let i = 0; i < 50; i += 1) await Promise.resolve()

    const records = registry.get(SID)!.recordsSnapshot
    // 注意 seq 7 被 hint 帧（tool_execution_update → message.tool_call_update）占用：hint 是
    // stream topic 仍占号，只是不入日志（api.md「Client → Runtime 的出站约束」节）。
    // [chat-log T-b2] agent_end 翻译点双发（托管定稿）：message.complete（legacy 帧，seq 9）
    // + message.turn_complete 记录帧（seq 10，入日志）。stopReason 'stop' → reason 'stop'，
    // 不产 turn-stopped / turn-truncated notice（白名单不含正常业务终止）。
    expect(records.map((r) => [r.seq, r.kind])).toEqual([
      [1, 'entry'],
      [2, 'message_start'],
      [3, 'block_end'],
      [4, 'block_end'],
      [5, 'message_end'],
      [6, 'tool_call_start'],
      [8, 'tool_call_end'],
      [10, 'turn_complete'],
    ])
    const liveKey = records[1]!.key
    expect(liveKey).toMatch(LIVE_KEY)
    // [chat-log T-b2] turn_complete 记录的 key = turnKey（本回合首个 assistant message_start 的 key）
    expect(records.slice(1).map((r) => r.key)).toEqual([liveKey, liveKey, liveKey, liveKey, 'tc1', 'tc1', liveKey])

    // wire 侧：全程记录帧都带 seq / epoch / key，且与日志序逐条同序
    const wireRecords = sent.filter((m) =>
      m.type === 'message.message_start' || m.type === 'message.block_end' || m.type === 'message.message_end' ||
      m.type === 'message.tool_call_start' || m.type === 'message.tool_call_end')
    expect(wireRecords.map((m) => m.seq)).toEqual([2, 3, 4, 5, 6, 8])
    expect(wireRecords.every((m) => payloadOf(m)['epoch'] === 1)).toBe(true)
    expect(wireRecords.map((m) => payloadOf(m)['key'])).toEqual([liveKey, liveKey, liveKey, liveKey, 'tc1', 'tc1'])

    // block_end 全量体 = 本回合 delta 累积（thinking 先闭合、text 后闭合，按 contentIndex）
    const blockEnds = wireRecords
      .filter((m) => m.type === 'message.block_end')
      .map((m) => payloadOf(m) as unknown as { contentIndex: number; type: string; text: string })
    expect(blockEnds.map((b) => [b.contentIndex, b.type, b.text])).toEqual([
      [0, 'thinking', '思考'],
      [1, 'text', '你好'],
    ])
    expect(blockEnds.every((b) => (b as unknown as { key: string }).key === liveKey)).toBe(true)

    // 工具帧 hostKey = 所属 assistant live key（start / end 同值）
    expect(payloadOf(wireRecords.find((m) => m.type === 'message.tool_call_start')!)['hostKey']).toBe(liveKey)
    expect(payloadOf(wireRecords.find((m) => m.type === 'message.tool_call_end')!)['hostKey']).toBe(liveKey)

    // message_end 与 ring 中同帧 seq 相等（同一 seqCounter 空间，不另起计数器）
    const ring = bus.subscribe(SID, { readyState: 1, send: () => true } as never).snapshot
    const ringEnd = ring.find((m) => m.type === 'message.message_end')
    const wireEnd = wireRecords.find((m) => m.type === 'message.message_end')
    expect(ringEnd?.seq).toBe(wireEnd?.seq)

    // hint / transient 帧确实出站但未入日志（tool_execution_update → message.tool_call_update）
    expect(sent.some((m) => m.type === 'message.tool_call_update')).toBe(true)
    expect(records.some((r) => r.kind === 'tool_call_start' && r.seq === 7)).toBe(false)
    // message.complete（seq 9）非记录帧：不在日志（其记录化载体是 message.turn_complete）
    expect(records.some((r) => r.seq === 9)).toBe(false)
    // turn_complete 记录的 key = turnKey = 本回合首个 assistant message_start 的 live key
    const turnComplete = records.find((r) => r.kind === 'turn_complete')!
    expect(turnComplete.key).toBe(liveKey)
  })

  it('message_start 前到达的 delta 不产块闭合记录（无归属消息 → 丢弃）', async () => {
    const { emit, registry } = buildChain()
    const base = 0
    registry.seed(SID, [], { anchorEntryId: null, baseSeq: base, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'orphan' } })
    emit({ type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0 } })
    for (let i = 0; i < 20; i += 1) await Promise.resolve()
    expect(registry.get(SID)!.recordsSnapshot).toEqual([])
  })
})
