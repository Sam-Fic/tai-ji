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
import { NOTICE_APPEND_DETAILS_MAX_BYTES, NOTICE_APPEND_LOG_UNAVAILABLE, NOTICE_APPEND_TEXT_MAX_BYTES, NOTICE_APPEND_TOO_LARGE, type ClientMessage, type ServerMessage } from '@taiji/shared'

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
  seedLog: ReturnType<typeof vi.spyOn>
}

function makeHarness(opts: { seeded?: boolean } = {}): Harness {
  const registry = new SessionLogRegistry()
  const chatLog = new SessionLogService({
    registry,
    scanner: { readSeedEntries: async () => ({ entries: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }) },
    seq: seqStub(),
  })
  const bus = new MessageBus(undefined, undefined, undefined, registry)
  const seedLog = vi.spyOn(chatLog, 'seed')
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
    seedLog,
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
    const pending = h.handler.handleSessionMessage(msg('session.history', { sessionId: SID }), WS)
    expect(h.replyOf('session.history')).toBeDefined()
    expect(h.seedLog).not.toHaveBeenCalled()
    await pending
    const reply = h.replyOf('session.history')!
    expect(reply['epoch']).toBe(1)
    expect(reply['watermark']).toBe(2)
    expect(reply['anchorEntryId']).toBe('e1')
    expect(reply['inflight']).toEqual({ state: 'known-empty', openMessages: [], blocks: [], tools: [] })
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

describe('重同步诊断记录的 reason 字段（chat-log T-c）', () => {
  /** 抓 console.info 的结构化事实（transport 出口 = console.info，logger tee 落盘）。 */
  function captureResyncFacts(): { lines: Array<Record<string, unknown>>; restore: () => void } {
    const lines: Array<Record<string, unknown>> = []
    const spy = vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => {
      const first = args[0]
      if (typeof first === 'string' && first.startsWith('[chat-log] resync')) {
        lines.push((args[1] ?? {}) as Record<string, unknown>)
      }
    })
    return { lines, restore: () => spy.mockRestore() }
  }

  it('session.history：请求体 reason 原样进诊断日志', async () => {
    const h = makeHarness()
    const cap = captureResyncFacts()
    try {
      await h.handler.handleSessionMessage(msg('session.history', { sessionId: SID, reason: 'switch-back' }), WS)
    } finally {
      cap.restore()
    }
    expect(cap.lines).toHaveLength(1)
    expect(cap.lines[0]).toMatchObject({ reason: 'switch-back', sessionId: SID, epoch: 1, watermark: 2 })
  })

  it('session.history：reason 缺省 = unspecified；词表外值归一 unspecified（不拒帧）', async () => {
    const h = makeHarness({ seeded: false })
    const cap = captureResyncFacts()
    try {
      await h.handler.handleSessionMessage(msg('session.history', { sessionId: SID }), WS)
      await h.handler.handleSessionMessage(msg('session.history', { sessionId: SID, reason: 'not-a-reason' }), WS)
    } finally {
      cap.restore()
    }
    expect(cap.lines.map((l) => l['reason'])).toEqual(['unspecified', 'unspecified'])
    // 归一不影响 reply：文件直读快照仍正常回
    expect(h.replyOf('session.history')!['epoch']).toBe(0)
    expect(h.errors).toEqual([])
  })

  it('session.subscribe：请求体 reason 原样进诊断日志', async () => {
    const h = makeHarness()
    const client = h.attachSubscriber()
    const cap = captureResyncFacts()
    try {
      await h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID, fromSeq: 2, reason: 'runtime-restart' }), client as never)
    } finally {
      cap.restore()
    }
    expect(cap.lines).toHaveLength(1)
    expect(cap.lines[0]).toMatchObject({ reason: 'runtime-restart', sessionId: SID })
  })
})

describe('session.subscribe 记录回放', () => {
  it('reply 增 records / epoch / watermark / inflight；records 只含 seq > fromSeq', async () => {
    const h = makeHarness()
    // 先发两条 record 帧（种子段 seq 1..2 之后 → 3..4）
    const client = h.attachSubscriber()
    const pending = h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), client as never)
    expect(h.replyOf('session.subscribe')).toBeDefined()
    expect(h.seedLog).not.toHaveBeenCalled()
    await pending
    h.bus.publish(SID, { type: 'message.message_start', payload: { sessionId: SID, key: 'a-9' } } as unknown as ServerMessage)
    h.chatLog.registry.get(SID)!.append({
      seq: 4,
      epoch: 1,
      kind: 'message_end',
      key: 'a-9',
      payload: {
        sessionId: SID,
        key: 'a-9',
        entry: { type: 'message', id: 'e9', parentId: 'e2', timestamp: 't', message: { role: 'assistant', content: 'x' } },
      },
    })

    const client2 = h.attachSubscriber()
    await h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID, fromSeq: 3 }), client2 as never)
    const reply = h.replyOf('session.subscribe')!
    expect(reply['epoch']).toBe(1)
    expect(reply['watermark']).toBe(4)
    expect((reply['records'] as Array<{ seq: number; type: string }>).map((r) => [r.seq, r.type])).toEqual([
      [4, 'message.message_end'],
    ])
    expect(reply['gap']).toBe(false)
    expect(reply['inflight']).toEqual({ state: 'known-empty', openMessages: [], blocks: [], tools: [] })
    expect(h.seedLog).not.toHaveBeenCalled()
  })

  // [chat-log T-b2] entry 记录不重建回放帧：种子段（kind 'entry'）的文件侧事实在 live 侧
  // 各有专任帧承载（custom_message → customStart / compaction → compactionSummary /
  // bash_execution → bashResult），回放里再合成 message_end 会让已应用过专任帧的消费方
  // 二次入流（双行）；投影经「快照 fold（foldLogRecords 直读记录载荷）+ 记录帧」单通路收敛。
  it('首订（无 fromSeq）：records 不含 entry 记录（种子段只在快照 fold 里投影）', async () => {
    const h = makeHarness()
    const client = h.attachSubscriber()
    await h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), client as never)
    const reply = h.replyOf('session.subscribe')!
    expect((reply['records'] as Array<{ seq: number }>).map((r) => r.seq)).toEqual([])
    // 快照侧仍含种子段投影（fold 不经 recordToFrame）
    const history = await h.handler.handleSessionMessage(msg('session.history', { sessionId: SID }), client as never)
    expect(history).toBeUndefined()
    expect((h.replyOf('session.history')!['messages'] as Array<{ role: string }>).map((m) => m.role)).toEqual(['user', 'assistant'])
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

  it('logDump 透传 sinceOrdinal 排他下界', async () => {
    const h = makeHarness()
    const dump = vi.spyOn(h.chatLog, 'dump')
    await h.handler.handleSessionMessage(msg('session.logDump', { sessionId: SID, sinceOrdinal: 1 }), WS)
    expect(dump).toHaveBeenCalledWith(SID, 1)
  })

  it('logDump 未种子化 = epoch 0 空记录', async () => {
    const h = makeHarness({ seeded: false })
    await h.handler.handleSessionMessage(msg('session.logDump', { sessionId: SID }), WS)
    const reply = h.replyOf('session.logDump')!
    expect(reply['epoch']).toBe(0)
    expect(reply['records']).toEqual([])
  })

  it('transport 订阅建立后单连接首批 delta 不扣留，思考正文按连接放行', async () => {
    const h = makeHarness()
    const client = h.attachSubscriber()
    await h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), client as never)
    h.bus.publish(SID, { type: 'message.text_delta', payload: { sessionId: SID, key: 'a-1', contentIndex: 0, from: 0, delta: 'live' } } as unknown as ServerMessage)
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
    expect(client.sent.some((raw) => (JSON.parse(raw) as ServerMessage).type === 'message.delta_batch')).toBe(true)

    await h.handler.handleSessionMessage(msg('body.subscribe', { sessionId: SID, key: 'a-1', contentIndex: 0 }), client as never)
    h.bus.publish(SID, { type: 'message.thinking_delta', payload: { sessionId: SID, key: 'a-1', contentIndex: 0, from: 0, delta: 'think' } } as unknown as ServerMessage)
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
    const batches = client.sent.map((raw) => JSON.parse(raw) as ServerMessage).filter((frame) => frame.type === 'message.delta_batch')
    expect(batches.some((frame) => (frame.payload as { deltas?: unknown[] }).deltas?.some((d) => (d as { text?: string }).text === 'think'))).toBe(true)
  })

  it('慢连接扣留不阻塞已追平连接；退订只清理慢连接', async () => {
    const h = makeHarness()
    const fast = h.attachSubscriber()
    const slow = h.attachSubscriber()
    await h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), fast as never)
    await h.handler.handleSessionMessage(msg('session.subscribe', { sessionId: SID }), slow as never)
    h.bus.publish(SID, { type: 'message.message_start', payload: { sessionId: SID, key: 'a-1' } } as unknown as ServerMessage)
    await h.handler.handleSessionMessage(msg('client.ack', { sessionId: SID, watermark: 3 }), fast as never)
    await h.handler.handleSessionMessage(msg('client.ack', { sessionId: SID, watermark: 2 }), slow as never)
    h.bus.publish(SID, { type: 'message.text_delta', payload: { sessionId: SID, key: 'a-1', contentIndex: 0, from: 0, delta: 'A' } } as unknown as ServerMessage)
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
    h.bus.publish(SID, { type: 'message.text_delta', payload: { sessionId: SID, key: 'a-1', contentIndex: 0, from: 1, delta: 'B' } } as unknown as ServerMessage)
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
    const hasB = (client: BusClient & { sent: string[] }): boolean => client.sent.some((raw) => {
      const frame = JSON.parse(raw) as ServerMessage
      return frame.type === 'message.delta_batch' && (frame.payload as { deltas?: unknown[] }).deltas?.some((d) => (d as { text?: string }).text === 'B') === true
    })
    expect(hasB(fast)).toBe(true)
    expect(hasB(slow)).toBe(false)
    await h.handler.handleSessionMessage(msg('session.unsubscribe', { sessionId: SID }), slow as never)
    expect(hasB(fast)).toBe(true)
  })

  it('client.ack 认领路由且无 reply', async () => {
    const h = makeHarness()
    await h.handler.handleSessionMessage(msg('client.ack', { sessionId: SID, watermark: 4 }), WS)
    expect(h.replies.filter((r) => r.type === 'client.ack')).toEqual([])
    expect(h.errors).toEqual([])
    expect(h.handler.handles).toEqual(expect.arrayContaining(['client.ack', 'session.logDump']))
  })
})

describe('notice.append（chat-log T-b2，api.md「命令」节）', () => {
  it('目标 session 无日志 → NOTICE_APPEND_LOG_UNAVAILABLE，不 publish、不 reply', async () => {
    const h = makeHarness({ seeded: false })
    const subscriber = h.attachSubscriber()
    h.bus.subscribe(SID, subscriber)
    await h.handler.handleSessionMessage(
      msg('notice.append', { sessionId: SID, kind: 'mobile-action', text: '不可投影' }),
      WS,
    )
    expect(h.errors.map((error) => error.code)).toEqual([NOTICE_APPEND_LOG_UNAVAILABLE])
    expect(h.replyOf('notice.append')).toBeUndefined()
    expect(subscriber.sent).toEqual([])
    expect(h.chatLog.dump(SID).epoch).toBe(0)
  })

  it('目标 session 有日志 → 先 publish 再 reply，记录与回执身份一致', async () => {
    const h = makeHarness()
    const subscriber = h.attachSubscriber()
    h.bus.subscribe(SID, subscriber)
    await h.handler.handleSessionMessage(
      msg('notice.append', { sessionId: SID, kind: 'mobile-action', text: '可投影' }),
      WS,
    )
    const reply = h.replyOf('notice.append')!
    expect(h.errors).toEqual([])
    expect(subscriber.sent).toHaveLength(1)
    expect(JSON.parse(subscriber.sent[0]!)).toMatchObject({ type: 'message.notice', payload: { key: reply['key'], afterOrdinal: reply['afterOrdinal'] } })
    expect((h.chatLog.dump(SID).records ?? []).filter((record) => record.kind === 'notice')).toHaveLength(1)
  })

  it('mobile-action → 产 notice 记录并入日志 + reply 携带 sessionId/key/afterOrdinal', async () => {
    const h = makeHarness()
    await h.handler.handleSessionMessage(
      msg('notice.append', { sessionId: SID, kind: 'mobile-action', text: '已复制到剪贴板' }),
      WS,
    )
    const reply = h.replyOf('notice.append')!
    expect(reply['sessionId']).toBe(SID)
    expect(typeof reply['afterOrdinal']).toBe('number')
    expect(String(reply['key'])).toMatch(/^n-[0-9a-f-]{36}$/)
    // 记录入日志（kind notice、key = reply key）
    const records = (h.chatLog.dump(SID).records ?? []).filter((r) => r.kind === 'notice')
    expect(records).toHaveLength(1)
    expect(records[0]!.key).toBe(reply['key'])
    expect(records[0]!.payload).toMatchObject({ sessionId: SID, kind: 'mobile-action', text: '已复制到剪贴板', afterOrdinal: reply['afterOrdinal'] })
    expect(h.errors).toHaveLength(0)
  })

  it('非 mobile-action kind → invalid_payload 显式拒绝（不静默接受越权帧）', async () => {
    const h = makeHarness()
    await h.handler.handleSessionMessage(
      msg('notice.append', { sessionId: SID, kind: 'skill', text: 'x' } as unknown as Record<string, unknown>),
      WS,
    )
    expect(h.replyOf('notice.append')).toBeUndefined()
    expect(h.errors).toHaveLength(1)
    expect(h.errors[0]!.code).toBe('invalid_payload')
    expect((h.chatLog.dump(SID).records ?? []).some((r) => r.kind === 'notice')).toBe(false)
  })

  it('text 超单条字节上限 → notice_append_too_large，不入日志不发布', async () => {
    const h = makeHarness()
    await h.handler.handleSessionMessage(
      msg('notice.append', { sessionId: SID, kind: 'mobile-action', text: 'x'.repeat(NOTICE_APPEND_TEXT_MAX_BYTES + 1) }),
      WS,
    )
    expect(h.replyOf('notice.append')).toBeUndefined()
    expect(h.errors.map((e) => e.code)).toEqual([NOTICE_APPEND_TOO_LARGE])
    expect((h.chatLog.dump(SID).records ?? []).some((r) => r.kind === 'notice')).toBe(false)
  })

  it('details 序列化超单条字节上限 → notice_append_too_large，不入日志不发布', async () => {
    const h = makeHarness()
    await h.handler.handleSessionMessage(
      msg('notice.append', { sessionId: SID, kind: 'mobile-action', text: 'ok', details: { value: 'x'.repeat(NOTICE_APPEND_DETAILS_MAX_BYTES) } }),
      WS,
    )
    expect(h.replyOf('notice.append')).toBeUndefined()
    expect(h.errors.map((e) => e.code)).toEqual([NOTICE_APPEND_TOO_LARGE])
    expect((h.chatLog.dump(SID).records ?? []).some((r) => r.kind === 'notice')).toBe(false)
  })

  it('details 透传（移动壳动作通知的结构化补充）', async () => {
    const h = makeHarness()
    await h.handler.handleSessionMessage(
      msg('notice.append', { sessionId: SID, kind: 'mobile-action', text: '已撤回', details: { action: 'revoke' } }),
      WS,
    )
    const reply = h.replyOf('notice.append')!
    const record = (h.chatLog.dump(SID).records ?? []).find((r) => r.kind === 'notice')!
    expect(record.payload).toMatchObject({ details: { action: 'revoke' } })
    expect(reply['key']).toBe(record.key)
  })
})
