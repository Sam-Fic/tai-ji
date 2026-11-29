/**
 * chat-log notice / turn_complete / epoch 记录帧（T-b2，docs/chat-log/api.md「协议帧」表）：
 *
 * - `message.turn_complete`：agent_end 翻译点双发（托管定稿：既有 message.complete 帧 +
 *   新记录帧同 seq 段、记录帧入日志）；key = 本回合首个 assistant message_start 的 live key；
 *   willRetry=true 的 attempt 级终态照发（reason 派生自 stopReason）。
 * - `message.notice`：kind 全集的生产点与 key（`n-<uuid>`）——turn-stopped / turn-truncated
 *   （agent_end 翻译点）、stream-warn（event-adapter 单帧翻译失败）、stream-error
 *   （message_update.error 子事件）；pi-respawn / skill / fork / compacting-reason 的生产点
 *   在 services 层（另见 chat-log-notice-producers.test.ts）。
 * - `message.epoch`：flipEpoch 三触发点（重启 reattach / restore / revoke）→ 旧日志整体废弃
 *   + 重种子 + epoch+1 + epoch 记录帧驻留窗首条。
 *
 * Mock 边界：真实 EventAdapter + EventInterpreter + MessageBus + SessionLogRegistry；pi 事件
 * 为手造流，不拉真 pi、不触真实数据目录。
 */
import { describe, it, expect } from 'vitest'
import { EventAdapter } from '../infra/pi/event-adapter.js'
import { EventInterpreter } from '../services/session/event-interpreter.js'
import { MessageBus } from '../services/message-bus/message-bus.js'
import { SessionLogRegistry } from '../services/session-log/session-log.js'
import type { ServerMessage } from '@taiji/shared'

const SID = 'sess-chatlog-b2-frames'

interface Chain { // oe-exempt:20261129:test:测试替身形状（单测试文件内单实例）
  emit: (event: unknown) => void
  sent: ServerMessage[]
  registry: SessionLogRegistry
  bus: MessageBus
}

function buildChain(): Chain {
  const registry = new SessionLogRegistry()
  const bus = new MessageBus(undefined, undefined, undefined, registry)
  const sent: ServerMessage[] = []
  const interp = new EventInterpreter(SID, {
    send: (m) => { sent.push(m); bus.publish(SID, m) },
    appendChatLogEntry: (entry, key) => bus.appendChatLogRecord(SID, { kind: 'entry', key: key ?? '', payload: entry }),
  })
  const adapter = new EventAdapter(SID, (events) => interp.interpret(events))
  let listener: ((event: unknown) => void) | undefined
  adapter.attach({ onEvent: (cb: (event: unknown) => void) => { listener = cb; return () => {} } } as never)
  return { emit: (event) => listener?.(event), sent, registry, bus }
}

function seed(registry: SessionLogRegistry, bus: MessageBus, entries: unknown[]): void {
  const base = bus.reserveSeq(SID, entries.length)
  registry.seed(SID, entries, { anchorEntryId: null, baseSeq: base, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
}

async function flush(): Promise<void> {
  for (let i = 0; i < 50; i += 1) await Promise.resolve()
}

function payloadOf(m: ServerMessage): Record<string, unknown> {
  return m.payload as Record<string, unknown>
}

/** 跑一个完整 assistant 回合（start → delta → end）并返回 live key。 */
function runAssistantTurn(chain: Chain, stopReason = 'stop'): string {
  chain.emit({ type: 'message_start', message: undefined })
  const start = chain.sent.find((m) => m.type === 'message.message_start')
  const key = payloadOf(start!)['key'] as string
  chain.emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'hi' } })
  chain.emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }], stopReason } })
  return key
}

describe('chat-log message.turn_complete 双发（托管定稿）', () => {
  it('agent_end → message.complete 与 message.turn_complete 同 seq 段双发，记录帧入日志', async () => {
    const chain = buildChain()
    seed(chain.registry, chain.bus, [{ type: 'message', id: 'e1', parentId: null, timestamp: 't', message: { role: 'user', content: 'hi' } }])
    const key = runAssistantTurn(chain)
    chain.emit({ type: 'agent_end', messages: [{ role: 'assistant', content: [], stopReason: 'stop', usage: { totalTokens: 10 } }], willRetry: false })
    await flush()

    const completeIdx = chain.sent.findIndex((m) => m.type === 'message.complete')
    const turnCompleteIdx = chain.sent.findIndex((m) => m.type === 'message.turn_complete')
    expect(completeIdx).toBeGreaterThanOrEqual(0)
    expect(turnCompleteIdx).toBeGreaterThan(completeIdx)
    // 同 seq 段（相邻两帧，序号连续）——双发不是两个独立发布拍
    expect(chain.sent[turnCompleteIdx]!.seq).toBe(chain.sent[completeIdx]!.seq! + 1)

    const turnComplete = chain.sent[turnCompleteIdx]!
    expect(payloadOf(turnComplete)).toMatchObject({ sessionId: SID, key, reason: 'stop' })
    expect(payloadOf(turnComplete)['stopReason']).toBe('end_turn')
    // 记录帧入日志（kind turn_complete、key = turnKey = 本回合首个 assistant message_start 的 key）
    const records = chain.registry.get(SID)!.recordsSnapshot
    const turnCompleteRecords = records.filter((r) => r.kind === 'turn_complete')
    expect(turnCompleteRecords).toHaveLength(1)
    expect(turnCompleteRecords[0]!.key).toBe(key)
    expect(turnCompleteRecords[0]!.seq).toBe(turnComplete.seq)
  })

  it('aborted → reason aborted；error → reason error + errorMessage 语义由 message.complete 承载', async () => {
    const chain = buildChain()
    seed(chain.registry, chain.bus, [])
    runAssistantTurn(chain, 'aborted')
    chain.emit({ type: 'agent_end', messages: [{ role: 'assistant', content: [], stopReason: 'aborted' }], willRetry: false })
    await flush()
    const frame = chain.sent.find((m) => m.type === 'message.turn_complete')!
    expect(payloadOf(frame)).toMatchObject({ reason: 'aborted', stopReason: 'aborted' })
    expect(payloadOf(frame)['willRetry']).toBeUndefined()
  })

  it('willRetry=true（attempt 级中间失败）→ reason error + willRetry:true（不收尾、不出提示行）', async () => {
    const chain = buildChain()
    seed(chain.registry, chain.bus, [])
    runAssistantTurn(chain, 'error')
    chain.emit({ type: 'agent_end', messages: [{ role: 'assistant', content: [], stopReason: 'error' }], willRetry: true })
    await flush()
    const frame = chain.sent.find((m) => m.type === 'message.turn_complete')!
    expect(payloadOf(frame)).toMatchObject({ reason: 'error', willRetry: true })
  })
})

describe('chat-log message.notice 记录帧（agent_end 翻译失败两个生产点）', () => {
  it('aborted → notice{kind:turn-stopped}（key = n-<uuid>，带 seq/epoch）', async () => {
    const chain = buildChain()
    seed(chain.registry, chain.bus, [])
    chain.emit({ type: 'agent_end', messages: [{ role: 'assistant', content: [], stopReason: 'aborted' }], willRetry: false })
    await flush()
    const notice = chain.sent.find((m) => m.type === 'message.notice')!
    expect(payloadOf(notice)['kind']).toBe('turn-stopped')
    expect(payloadOf(notice)['key']).toMatch(/^n-[0-9a-f-]{36}$/)
    expect(typeof notice.seq).toBe('number')
    expect(payloadOf(notice)['epoch']).toBe(1)
    const records = chain.registry.get(SID)!.recordsSnapshot.filter((r) => r.kind === 'notice')
    expect(records).toHaveLength(1)
    expect(records[0]!.key).toBe(payloadOf(notice)['key'])
  })

  it('max_tokens / content_filter → notice{kind:turn-truncated}，details.stopReason 携带具体原因', async () => {
    for (const [stopReason, expected] of [['max_tokens', 'max_tokens'], ['content_filter', 'content_filter']] as const) {
      const chain = buildChain()
      seed(chain.registry, chain.bus, [])
      chain.emit({ type: 'agent_end', messages: [{ role: 'assistant', content: [], stopReason }], willRetry: false })
      await flush()
      const notice = chain.sent.find((m) => m.type === 'message.notice')!
      expect(payloadOf(notice)['kind']).toBe('turn-truncated')
      expect(payloadOf(notice)['details']).toEqual({ stopReason: expected })
    }
  })

  it('end_turn / tool_use 不产截断提示（白名单不含正常业务终止）', async () => {
    const chain = buildChain()
    seed(chain.registry, chain.bus, [])
    chain.emit({ type: 'agent_end', messages: [{ role: 'assistant', content: [], stopReason: 'end_turn' }], willRetry: false })
    await flush()
    expect(chain.sent.some((m) => m.type === 'message.notice')).toBe(false)
  })

  it('event-adapter 单帧翻译失败 → stream_warn 帧 + notice{kind:stream-warn} 双发（同一失败原因只提示一次）', async () => {
    const chain = buildChain()
    seed(chain.registry, chain.bus, [])
    // pi 字段漂移形态（partialResult.content 缺位，MF-1-13 注释同款）：translate 内直读炸掉，
    // 落 adapter 的 translate catch（单帧翻译失败，流继续）。
    chain.emit({ type: 'tool_execution_update', toolCallId: 'tc1', partialResult: { content: [null] } })
    await flush()
    const notices = chain.sent.filter((m) => m.type === 'message.notice')
    expect(notices).toHaveLength(1)
    expect(payloadOf(notices[0]!)['kind']).toBe('stream-warn')
    expect(chain.sent.some((m) => m.type === 'message.stream_warn')).toBe(true)
    // 同一失败原因第二次出现：去重，不再产提示
    chain.emit({ type: 'tool_execution_update', toolCallId: 'tc1', partialResult: { content: [null] } })
    await flush()
    expect(chain.sent.filter((m) => m.type === 'message.notice')).toHaveLength(1)
  })

  it('message_update.error 子事件 → stream_error 帧 + notice{kind:stream-error} 双发；aborted 不产', async () => {
    const chain = buildChain()
    seed(chain.registry, chain.bus, [])
    chain.emit({ type: 'message_update', assistantMessageEvent: { type: 'error', reason: 'error', error: { errorMessage: 'boom' } } })
    await flush()
    expect(chain.sent.some((m) => m.type === 'message.stream_error')).toBe(true)
    const notice = chain.sent.find((m) => m.type === 'message.notice')!
    expect(payloadOf(notice)['kind']).toBe('stream-error')
    expect(payloadOf(notice)['text']).toBe('boom')

    const chain2 = buildChain()
    seed(chain2.registry, chain2.bus, [])
    chain2.emit({ type: 'message_update', assistantMessageEvent: { type: 'error', reason: 'aborted', error: { errorMessage: 'aborted' } } })
    await flush()
    expect(chain2.sent.some((m) => m.type === 'message.stream_error')).toBe(false)
    expect(chain2.sent.some((m) => m.type === 'message.notice')).toBe(false)
  })
})

describe('chat-log message.epoch 翻转（SessionLogRegistry.flipAndSeed）', () => {
  it('flipAndSeed：旧纪元记录整体废弃、epoch+1、epoch 记录驻留窗首条、种子段接后', () => {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    seed(registry, bus, [
      { type: 'message', id: 'e1', parentId: null, timestamp: 't', message: { role: 'user', content: 'hi' } },
      { type: 'message', id: 'e2', parentId: null, timestamp: 't', message: { role: 'assistant', content: 'yo' } },
    ])
    const log = registry.get(SID)!
    // 翻转前的 live 记录
    bus.publish(SID, { type: 'message.notice', payload: { sessionId: SID, key: 'n-old', kind: 'skill' } })
    expect(log.recordsSnapshot.length).toBe(3)

    // revoke 形态翻转 + 重种子（epoch 记录占预留号段首位）
    const epochSeq = bus.reserveSeq(SID, 1) + 1
    const baseSeq = bus.reserveSeq(SID, 1)
    registry.flipAndSeed(SID, [
      { type: 'message', id: 'f1', parentId: null, timestamp: 't', message: { role: 'user', content: 'after' } },
    ], { anchorEntryId: 'f1', baseSeq, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }, 'revoke', epochSeq)

    expect(log.epoch).toBe(2)
    expect(log.recordsSnapshot.map((r) => [r.seq, r.kind, r.epoch])).toEqual([
      [epochSeq, 'epoch', 2],
      [baseSeq + 1, 'entry', 2],
    ])
    expect(log.recordsSnapshot[0]!.payload).toEqual({ sessionId: SID, reason: 'revoke' })
    expect(log.anchorEntryId).toBe('f1')
    expect(log.anchorSeq).toBe(baseSeq + 1)
  })

  it('未种子化的 session 走 flipAndSeed（restore/revoke）= 普通首种子（无旧纪元可废弃）', () => {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    const epochSeq = bus.reserveSeq(SID, 1) + 1
    const baseSeq = bus.reserveSeq(SID, 1)
    registry.flipAndSeed(SID, [
      { type: 'message', id: 'e1', parentId: null, timestamp: 't', message: { role: 'user', content: 'hi' } },
    ], { anchorEntryId: 'e1', baseSeq, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }, 'restore', epochSeq)
    const log = registry.get(SID)!
    expect(log.epoch).toBe(1)
    expect(log.recordsSnapshot.map((r) => r.kind)).toEqual(['entry'])
  })

  it('未种子化的 session 走 flipAndSeed（runtime-restart）仍写 epoch 记录（T-f：消费方投影来自旧进程）', () => {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    const epochSeq = bus.reserveSeq(SID, 1) + 1
    const baseSeq = bus.reserveSeq(SID, 1)
    registry.flipAndSeed(SID, [
      { type: 'message', id: 'e1', parentId: null, timestamp: 't', message: { role: 'user', content: 'hi' } },
    ], { anchorEntryId: 'e1', baseSeq, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }, 'runtime-restart', epochSeq)
    const log = registry.get(SID)!
    // 新进程首种子也翻转：epoch 1 → 2，驻留窗 = [epoch 记录, 种子段]
    expect(log.epoch).toBe(2)
    expect(log.recordsSnapshot.map((r) => [r.seq, r.kind, r.epoch])).toEqual([
      [epochSeq, 'epoch', 2],
      [baseSeq + 1, 'entry', 2],
    ])
    expect(log.recordsSnapshot[0]!.payload).toEqual({ sessionId: SID, reason: 'runtime-restart' })
    expect(log.anchorEntryId).toBe('e1')
    expect(log.anchorSeq).toBe(baseSeq + 1)
  })

  it('epochFrame：翻转后的 epoch 记录可重建为 wire 帧（广播源，不分配 seq）', () => {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    seed(registry, bus, [{ type: 'message', id: 'e1', parentId: null, timestamp: 't', message: { role: 'user', content: 'hi' } }])
    expect(registry.epochFrame(SID)).toBeUndefined()
    const epochSeq = bus.reserveSeq(SID, 1) + 1
    const baseSeq = bus.reserveSeq(SID, 1)
    registry.flipAndSeed(SID, [], { anchorEntryId: null, baseSeq, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }, 'restore', epochSeq)
    const frame = registry.epochFrame(SID)
    expect(frame?.type).toBe('message.epoch')
    expect(frame?.seq).toBe(epochSeq)
    expect(payloadOf(frame!)).toMatchObject({ sessionId: SID, reason: 'restore', epoch: 2 })
  })
})

describe('chat-log entry 记录不重建回放帧（防双入流）', () => {
  it('recordsSince 跳过 entry 记录（其 live 显示各有专任帧），其余记录照常重建', () => {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    seed(registry, bus, [
      { type: 'message', id: 'e1', parentId: null, timestamp: 't', message: { role: 'user', content: 'hi' } },
      { type: 'custom', id: 'c1', parentId: null, timestamp: 't', customType: 'plan-state', data: {} },
    ])
    bus.publish(SID, { type: 'message.notice', payload: { sessionId: SID, key: 'n-1', kind: 'skill' } })
    const frames = registry.get(SID)!.recordsSince(0)
    expect(frames.map((f) => f.type)).toEqual(['message.notice'])
  })
})
