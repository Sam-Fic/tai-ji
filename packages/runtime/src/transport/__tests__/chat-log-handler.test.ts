/**
 * chat-log handler 切源测试（T-b1）：session.history / session.subscribe / session.logDump /
 * client.ack 的日志侧 reply 字段。
 *
 * 覆盖（api.md「命令」节）：
 * - session.history：已种子化 session 从日志切（epoch ≥ 1 + watermark + anchorEntryId +
 *   inflight + messages ≡ fold(records)）；未种子化 = epoch 0 文件直读；cursor 翻页 =
 *   prepend 前缀段（epoch 0，水位不动）；
 * - session.subscribe：reply 增 records（seq > fromSeq）+ epoch / watermark / inflight；
 *   fromSeq < anchorSeq → gap=true 且 records 空；首订（无 fromSeq）records = 全量；
 * - session.logDump：导出驻留记录全量；未种子化 = epoch 0 空记录；
 * - client.ack：认领路由、无 reply。
 *
 * Mock 边界：真实 SessionLogService + 真实 MessageBus（组合根同构装配）；sessionService
 * 最小 mock（getHistory 委托桩）——不触真实数据目录、不拉真 pi。
 */
import { describe, it, expect, vi } from 'vitest'
import { SessionMessageHandler, type SessionHandlerContext } from '../session-message-handler.js'
import { MessageBus } from '../../services/message-bus/message-bus.js'
import { SessionLogService } from '../../services/session-log/session-log-service.js'
import { SessionLogRegistry } from '../../services/session-log/session-log.js'
import type { SeedSeqPort } from '../../services/session-log/session-log-seeder.js'
import type { BusClient } from '../../services/message-bus/types.js'
import type { ClientMessage, ServerMessage } from '@taiji/shared'

const SID = 'sess-chatlog-1'

const USER_ENTRY = { type: 'message', id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hi', timestamp: 1 } }
const ASSISTANT_ENTRY = { type: 'message', id: 'e2', parentId: 'e1', timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'assistant', content: 'yo', timestamp: 2 } }

function seqStub(): SeedSeqPort & { seq: number } {
  const stub = {
    seq: 0,
    reserveSeq: (_sid: string, count: number) => {
      const base = stub.seq
      stub.seq += count
      return base
    },
    currentSeq: () => stub.seq,
  }
  return stub
}

interface Harness { // oe-exempt:20261129:test:测试替身形状（单测试文件内单实例）
  handler: SessionMessageHandler
  chatLog: SessionLogService
  bus: MessageBus
  replies: Array<{ id: string | undefined; type: string; payload: Record<string, unknown> }>
  errors: Array<{ code: string; message: string }>
  attachSubscriber: () => BusClient & { sent: string[] }
  replyOf: (type: string) => Record<string, unknown> | undefined
}

function makeHarness(opts: { seeded?: boolean } = {}): Harness {
  const registry = new SessionLogRegistry()
  const chatLog = new SessionLogService({
    registry,
    scanner: { readSeedEntries: async () => ({ entries: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }) },
    seq: seqStub(),
  })
  const bus = new MessageBus(undefined, undefined, undefined, registry)
  if (opts.seeded !== false) {
    // 与生产同构：种子段 seq 经 bus.reserveSeq 预留（同一 seqCounter 空间）——否则 live 帧会
    // 与种子段号段相撞。
    const baseSeq = bus.reserveSeq(SID, 2)
    registry.seed(SID, [USER_ENTRY, ASSISTANT_ENTRY], {
      anchorEntryId: 'e1',
      baseSeq,
      truncated: false,
      loadedTurns: 1,
      totalTurnsEstimate: 1,
    })
  }
  const replies: Harness['replies'] = []
  const errors: Harness['errors'] = []
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      replies.push({ id, type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string) => {
      errors.push({ code, message })
    }),
    sessionService: {
      getHistory: vi.fn(async () => ({ messages: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })),
      chatLog,
    } as unknown as SessionHandlerContext['sessionService'],
    messageBus: bus,
    nextPushId: vi.fn(() => 'push-1'),
    broadcastSessionList: vi.fn(),
    broadcast: vi.fn(),
    deliveryRegistry: { onChange: () => () => {}, getDelivery: () => undefined },
  }
  const handler = new SessionMessageHandler(ctx as unknown as SessionHandlerContext)
  return {
    handler,
    chatLog,
    bus,
    replies,
    errors,
    attachSubscriber: () => {
      const sent: string[] = []
      return {
        readyState: 1,
        send: (raw: string) => {
          sent.push(raw)
          return true
        },
        sent,
      } as unknown as BusClient & { sent: string[] }
    },
    replyOf: (type) => {
      const hits = replies.filter((r) => r.type === type)
      return hits[hits.length - 1]?.payload
    },
  }
}

function msg(type: string, payload: Record<string, unknown>, id = 'req-1'): ClientMessage {
  return { type, payload, id } as unknown as ClientMessage
}

const WS = {} as never

describe('session.history 从日志切', () => {
  it('已种子化：epoch/watermark/anchorEntryId/inflight 齐，messages ≡ fold(records)', async () => {
    const h = makeHarness()
    await h.handler.handleSessionMessage(msg('session.history', { sessionId: SID }), WS)
    const reply = h.replyOf('session.history')!
    expect(reply['epoch']).toBe(1)
    expect(reply['watermark']).toBe(2)
    expect(reply['anchorEntryId']).toBe('e1')
    expect(reply['inflight']).toEqual({ blocks: [], tools: [] })
    expect(reply['prepend']).toBeUndefined()
    expect((reply['messages'] as Array<{ role: string }>).map((m) => m.role)).toEqual(['user', 'assistant'])
    expect(reply['loadedTurns']).toBe(1)
    expect(reply['totalTurnsEstimate']).toBe(1)
    expect(reply['truncated']).toBe(false)
  })

  it('未种子化：epoch 0 文件直读（getHistory 桩被调用，reply 无水位字段）', async () => {
    const h = makeHarness({ seeded: false })
    await h.handler.handleSessionMessage(msg('session.history', { sessionId: SID }), WS)
    const reply = h.replyOf('session.history')!
    expect(reply['epoch']).toBe(0)
    expect(reply['anchorEntryId']).toBeNull()
    expect(reply['inflight']).toEqual({ blocks: [], tools: [] })
    expect(reply['prepend']).toBeUndefined()
  })

  it('cursor 翻页：prepend=true 前缀段，epoch 0（不进 seq 空间）', async () => {
    const h = makeHarness()
    await h.handler.handleSessionMessage(msg('session.history', { sessionId: SID, cursor: 'e2' }), WS)
    const reply = h.replyOf('session.history')!
    expect(reply['prepend']).toBe(true)
    expect(reply['epoch']).toBe(0)
  })
})

describe('session.subscribe 记录回放', () => {
  it('reply 增 records / epoch / watermark / inflight；records 只含 seq > fromSeq', async () => {
    const h = makeHarness()
    // 先发两条 record 帧（种子段 seq 1..2 之后 → 3..4）
    const client = h.attachSubscriber()
    void h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), client as never)
    h.bus.publish(SID, { type: 'message.message_start', payload: { sessionId: SID, key: 'a-9' } } as unknown as ServerMessage)
    h.bus.publish(SID, {
      type: 'message.message_end',
      payload: {
        sessionId: SID,
        key: 'a-9',
        entry: { type: 'message', id: 'e9', parentId: 'e2', timestamp: 't', message: { role: 'assistant', content: 'x' } },
      },
    } as unknown as ServerMessage)

    const client2 = h.attachSubscriber()
    await h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID, fromSeq: 3 }), client2 as never)
    const reply = h.replyOf('session.subscribe')!
    expect(reply['epoch']).toBe(1)
    expect(reply['watermark']).toBe(4)
    expect((reply['records'] as Array<{ seq: number; type: string }>).map((r) => [r.seq, r.type])).toEqual([
      [4, 'message.message_end'],
    ])
    expect(reply['gap']).toBe(false)
    expect(reply['inflight']).toEqual({ blocks: [], tools: [] })
  })

  it('首订（无 fromSeq）：records = 日志全量（seq > 0）', async () => {
    const h = makeHarness()
    const client = h.attachSubscriber()
    await h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), client as never)
    const reply = h.replyOf('session.subscribe')!
    expect((reply['records'] as Array<{ seq: number }>).map((r) => r.seq)).toEqual([1, 2])
  })

  it('fromSeq < anchorSeq → gap=true 且 records 空（缺段早于日志锚）', async () => {
    const h = makeHarness()
    const client = h.attachSubscriber()
    await h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID, fromSeq: 0 }), client as never)
    // 种子段 = seq 1..2，anchorSeq = 2；fromSeq=0 < 2 → gap
    const reply = h.replyOf('session.subscribe')!
    expect(reply['gap']).toBe(true)
    expect(reply['records']).toEqual([])
  })

  it('未种子化：epoch 0 / records 空 / watermark 0', async () => {
    const h = makeHarness({ seeded: false })
    const client = h.attachSubscriber()
    await h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), client as never)
    const reply = h.replyOf('session.subscribe')!
    expect(reply['epoch']).toBe(0)
    expect(reply['watermark']).toBe(0)
    expect(reply['records']).toEqual([])
    expect(reply['inflight']).toEqual({ blocks: [], tools: [] })
  })
})

describe('session.logDump / client.ack', () => {
  it('logDump 导出驻留记录全量（seq/epoch/kind/key）', async () => {
    const h = makeHarness()
    await h.handler.handleSessionMessage(msg('session.logDump', { sessionId: SID }), WS)
    const reply = h.replyOf('session.logDump')!
    expect(reply['sessionId']).toBe(SID)
    expect(reply['epoch']).toBe(1)
    expect(reply['watermark']).toBe(2)
    expect(reply['anchorEntryId']).toBe('e1')
    expect(reply['anchorSeq']).toBe(2)
    expect((reply['records'] as Array<{ seq: number; kind: string }>).map((r) => [r.seq, r.kind])).toEqual([
      [1, 'entry'],
      [2, 'entry'],
    ])
  })

  it('logDump 未种子化 = epoch 0 空记录', async () => {
    const h = makeHarness({ seeded: false })
    await h.handler.handleSessionMessage(msg('session.logDump', { sessionId: SID }), WS)
    const reply = h.replyOf('session.logDump')!
    expect(reply['epoch']).toBe(0)
    expect(reply['records']).toEqual([])
  })

  it('client.ack 认领路由且无 reply', async () => {
    const h = makeHarness()
    await h.handler.handleSessionMessage(msg('client.ack', { sessionId: SID, watermark: 4 }), WS)
    expect(h.replies.filter((r) => r.type === 'client.ack')).toEqual([])
    expect(h.errors).toEqual([])
    expect(h.handler.handles).toEqual(expect.arrayContaining(['client.ack', 'session.logDump']))
  })
})
