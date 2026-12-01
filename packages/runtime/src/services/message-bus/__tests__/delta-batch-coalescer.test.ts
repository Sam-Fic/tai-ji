/**
 * delta 同拍合并器单测（chat-log perf-batch 枝 design.md 契约要点 5 + conflation-ack 枝 K1）。
 *
 * 覆盖（↔ 实现位置）：
 * - 同拍多条 delta 合成一帧（`from` = 块内绝对偏移；一批 = 一帧）
 * - flush 由 queueMicrotask 驱动（同步段内不发送；无任何 timer）
 * - `flushBefore` 顺序保证：非 delta 帧发布前先冲刷待发批
 * - 多块 / 多消息在一帧内各成一个 delta 条目
 * - body 订阅分化：无订阅 → 单 payload；有订阅 → 订阅者收全量、未订阅者只收 text + progress
 * - 空 delta 不成帧（无内容可送）
 * - dispose 丢弃待发批
 * - [conflation-ack] ack 滞后时同块多批合并为一帧；ack 追平即放行；ack 及时逐批发送
 * - [conflation-ack] 权威体（block_end / message_end）超前时扣留批作废
 *
 * 运行：cd packages/runtime && npx vitest run src/services/message-bus/__tests__/delta-batch-coalescer.test.ts
 */
import { describe, it, expect, vi } from 'vitest'
import type { ServerMessage } from '@taiji/shared'
import { DeltaBatchCoalescer } from '../delta-batch-coalescer.js'

interface Recorder { // oe-exempt:20261130:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  broadcast: string[]
  selective: Array<{ pick: (c: object) => ServerMessage }>
  targeted: Array<{ client: object; frame: ServerMessage }>
  observed: string[]
}

function makeHost(epoch = 3, seq = 0) {
  const rec: Recorder = { broadcast: [], selective: [], targeted: [], observed: [] }
  const host = {
    broadcast: (sid: string, frame: ServerMessage) => { rec.broadcast.push(frame.type) },
    broadcastSelective: (sid: string, pick: (c: object) => ServerMessage) => { rec.selective.push({ pick }) },
    sendTo: (_sid: string, client: object, frame: ServerMessage) => { rec.targeted.push({ client, frame }) },
    observe: (sid: string, frame: ServerMessage) => { rec.observed.push(frame.type) },
    epochOf: () => epoch,
    subscribersOf: () => [] as object[],
    seqOf: () => seq,
  }
  return { host, rec }
}

/** 微任务排空（同拍合并的 flush 时机；不用 timer）。 */
const drain = async () => { for (let i = 0; i < 4; i++) await Promise.resolve() }

function textDelta(key: string, from: number, text: string) {
  return { key, contentIndex: 0, type: 'text' as const, from, text }
}

describe('DeltaBatchCoalescer 同拍合并', () => {
  it('同拍多条 delta 合成一帧，from = 块内绝对偏移', async () => {
    const { host, rec } = makeHost()
    const c = new DeltaBatchCoalescer(host)
    c.offer('s1', textDelta('a-1', 0, 'he'))
    c.offer('s1', textDelta('a-1', 2, 'llo'))
    // 同步段内不出站（拍尾才 flush）
    expect(rec.broadcast).toEqual([])
    await drain()
    expect(rec.broadcast).toEqual(['message.delta_batch'])
    expect(rec.observed).toEqual(['message.delta_batch'])
  })

  it('flushBefore 顺序保证：非 delta 帧前先冲刷', async () => {
    const { host, rec } = makeHost()
    const c = new DeltaBatchCoalescer(host)
    c.offer('s1', textDelta('a-1', 0, 'x'))
    c.flushBefore('s1')
    expect(rec.broadcast).toEqual(['message.delta_batch'])
    await drain()
    // 已冲刷：拍尾不再重复发
    expect(rec.broadcast).toEqual(['message.delta_batch'])
  })

  it('空 delta 不成帧', async () => {
    const { host, rec } = makeHost()
    const c = new DeltaBatchCoalescer(host)
    c.offer('s1', textDelta('a-1', 0, ''))
    await drain()
    expect(rec.broadcast).toEqual([])
  })

  it('dispose 丢弃待发批', async () => {
    const { host, rec } = makeHost()
    const c = new DeltaBatchCoalescer(host)
    c.offer('s1', textDelta('a-1', 0, 'x'))
    c.dispose('s1')
    await drain()
    expect(rec.broadcast).toEqual([])
  })

  it('thinking 块带 progress chip；body 订阅分化 payload', async () => {
    const wsA = { id: 'ws-a' }
    const wsB = { id: 'ws-b' }
    const subscribers = new Set<object>([wsA, wsB])
    const rec = { broadcast: [] as string[], selective: [] as Array<{ pick: (c: object) => ServerMessage }>, targeted: [] as Array<{ client: object; frame: ServerMessage }>, observed: [] as string[] }
    const host = {
      broadcast: () => { rec.broadcast.push('single') },
      broadcastSelective: (_sid: string, pick: (c: object) => ServerMessage) => { rec.selective.push({ pick }) },
      sendTo: (_sid: string, client: object, frame: ServerMessage) => { rec.targeted.push({ client, frame }) },
      observe: () => { rec.observed.push('observed') },
      epochOf: () => 1,
      subscribersOf: () => subscribers,
      seqOf: () => 0,
    }
    const c = new DeltaBatchCoalescer(host)
    c.subscribeBody('s1', wsA, 'a-1', 0)
    // 两个连接各自建立订阅基线；本验证的是 body 订阅分化，不依赖跨连接 ack。
    c.registerSubscriber('s1', wsA, 0)
    c.registerSubscriber('s1', wsB, 0)
    c.offer('s1', { key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 'think' })
    c.offer('s1', textDelta('a-1', 5, 'say'))
    await drain()
    // 每连接只收到自己的帧，body 过滤仍按目标连接计算。
    expect(rec.broadcast).toEqual([])
    expect(rec.selective).toEqual([])
    expect(rec.targeted).toHaveLength(2)
    const forSubscriber = rec.targeted.find((t) => t.client === wsA)!.frame as { payload: { deltas?: unknown[]; progress?: unknown[] } }
    const forOther = rec.targeted.find((t) => t.client === wsB)!.frame as { payload: { deltas?: unknown[]; progress?: unknown[] } }
    expect(forSubscriber.payload.deltas).toHaveLength(2)
    expect(forOther.payload.deltas).toHaveLength(1)
    expect(forOther.payload.deltas?.[0]).toMatchObject({ type: 'text' })
    // 两侧都带进度 chip（思考块的 chars）
    expect(forSubscriber.payload.progress).toEqual([{ key: 'a-1', contentIndex: 0, bytes: 5, chars: 5 }])
    expect(forSubscriber.payload.deltas).toEqual([
      { key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 'think' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 5, text: 'say' },
    ])
    expect(forOther.payload.progress).toHaveLength(1)
  })

  it('不同 key 不共享 body 订阅', async () => {
    const wsA = { id: 'ws-a' }
    const subscribers = new Set<object>([wsA])
    const rec = { broadcast: [] as string[], selective: [] as unknown[], targeted: [] as ServerMessage[], observed: [] as string[] }
    const host = {
      broadcast: () => { rec.broadcast.push('single') },
      broadcastSelective: (_sid: string, pick: (client: object) => ServerMessage) => { rec.selective.push(pick(wsA)) },
      sendTo: (_sid: string, _client: object, frame: ServerMessage) => { rec.targeted.push(frame) },
      observe: () => {},
      epochOf: () => 1,
      subscribersOf: () => subscribers,
      seqOf: () => 0,
    }
    const c = new DeltaBatchCoalescer(host)
    c.subscribeBody('s1', wsA, 'a-1', 0)
    c.registerSubscriber('s1', wsA, 0)
    c.offer('s1', { key: 'a-2', contentIndex: 0, type: 'thinking', from: 0, text: 't' })
    await drain()
    expect(rec.targeted).toHaveLength(1)
    expect(rec.targeted[0]!.payload).not.toHaveProperty('deltas')
  })

  it('无 body subscription 时所有连接收到完整 thinking delta', async () => {
    const a = { id: 'a' }; const b = { id: 'b' }
    const targeted: Array<{ client: object; frame: ServerMessage }> = []
    const host = {
      broadcast: () => { throw new Error('per-client path must not broadcast') },
      sendTo: (_sid: string, client: object, frame: ServerMessage) => { targeted.push({ client, frame }) },
      broadcastSelective: () => { throw new Error('selective path not expected') },
      observe: () => {}, epochOf: () => 1, subscribersOf: () => [a, b], seqOf: () => 0,
    }
    const c = new DeltaBatchCoalescer(host)
    c.registerSubscriber('s1', a, 0)
    c.registerSubscriber('s1', b, 0)
    c.acknowledge('s1', 0, a)
    c.acknowledge('s1', 0, b)
    c.offer('s1', { key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 'think' })
    await drain()
    for (const client of [a, b]) {
      const frames = targeted.filter((t) => t.client === client).map((t) => t.frame)
      expect(batchDeltas(frames)).toEqual([{ key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 'think' }])
    }
  })

  it('无订阅时单 payload 快路（w09 TC-V1：一帧一次 stringify）', async () => {
    const { host, rec } = makeHost()
    const c = new DeltaBatchCoalescer(host)
    c.offer('s1', { key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 't' })
    await drain()
    expect(rec.broadcast).toEqual(['message.delta_batch'])
    expect(rec.selective).toEqual([])
  })
})

// ── [chat-log conflation-ack] ack 滞后合并（K1）────────────────────────────
//
// 判据 = ack 事实（`ackedWatermark < seqAt`），零定时器：合并的发起是「新批产生而消费方
// 未追平」，解除是「ack 到达」。用例里三次 offer 之间只 await 微任务排空（同拍合并的拍界），
// 不引入任何时钟等待。

/** 扣留用例的宿主：记帧本体（不止类型），恒有一个订阅者（无订阅者时无合并对象）。 */
function makeConflationHost(seq = 1) {
  const ws = { id: 'ws-conflation' }
  const rec = { frames: [] as ServerMessage[] }
  const host = {
    broadcast: (_sid: string, frame: ServerMessage) => { rec.frames.push(frame) },
    sendTo: (_sid: string, _client: object, frame: ServerMessage) => { rec.frames.push(frame) },
    broadcastSelective: (_sid: string, pick: (client: object) => ServerMessage) => { rec.frames.push(pick(ws)) },
    observe: () => {},
    epochOf: () => 0,
    subscribersOf: () => [ws],
    seqOf: () => seq,
  }
  const primeLegacy = (c: DeltaBatchCoalescer) => {
    c.acknowledge('s1', 0)
    c.offer('s1', textDelta('warm', 0, 'warmup'))
    c.flush('s1')
    rec.frames.length = 0
  }
  return { host, rec, ws, primeLegacy }
}

/** 取出发过的 delta_batch 帧的 deltas 段（wire 形状）。 */
function batchDeltas(frames: readonly ServerMessage[]): Array<{ key: string; contentIndex: number; type: string; from: number; text: string }> {
  const out: Array<{ key: string; contentIndex: number; type: string; from: number; text: string }> = []
  for (const frame of frames) {
    if (frame.type !== 'message.delta_batch') continue
    for (const d of (frame.payload as { deltas?: unknown[] }).deltas ?? []) {
      out.push(d as { key: string; contentIndex: number; type: string; from: number; text: string })
    }
  }
  return out
}

describe('C8 connection-scoped ack', () => {
  function harness(seq = 1) {
    const a = { id: 'a' }; const b = { id: 'b' }
    const subscribers = new Set<object>([a, b])
    const targeted: Array<{ client: object; frame: ServerMessage }> = []
    const broadcast: ServerMessage[] = []
    const host = {
      broadcast: (_sid: string, frame: ServerMessage) => { broadcast.push(frame) },
      sendTo: (_sid: string, client: object, frame: ServerMessage) => { targeted.push({ client, frame }) },
      broadcastSelective: () => { throw new Error('per-client path must not broadcast') },
      observe: () => {}, epochOf: () => 1, subscribersOf: () => subscribers, seqOf: () => seq,
    }
    const c = new DeltaBatchCoalescer(host)
    const forClient = (client: object) => targeted.filter((t) => t.client === client).map((t) => t.frame)
    return { a, b, subscribers, targeted, broadcast, host, c, forClient }
  }

  it('A ack、B 从未 ack 时两者实时收批；A 的 ack 不改变 B 的交付', async () => {
    const h = harness()
    h.c.registerSubscriber('s1', h.a, 0)
    h.c.registerSubscriber('s1', h.b, 0)
    h.c.acknowledge('s1', 1, h.a)
    h.c.offer('s1', textDelta('a-1', 0, 'A'))
    await drain()
    expect(batchDeltas(h.forClient(h.a)).map((d) => d.text)).toEqual(['A'])
    expect(batchDeltas(h.forClient(h.b)).map((d) => d.text)).toEqual(['A'])
    h.c.acknowledge('s1', 1, h.a)
    h.c.offer('s1', textDelta('a-1', 1, 'B'))
    await drain()
    expect(batchDeltas(h.forClient(h.a)).map((d) => d.text)).toEqual(['A', 'B'])
    expect(batchDeltas(h.forClient(h.b)).map((d) => d.text)).toEqual(['A', 'B'])
    expect(h.broadcast).toEqual([])
  })

  it('B 首次 ack 后只按自己的滞后水位扣留，并由自己的后续 ack 释放', async () => {
    const h = harness()
    h.c.registerSubscriber('s1', h.a, 0)
    h.c.registerSubscriber('s1', h.b, 0)
    h.c.offer('s1', textDelta('a-1', 0, 'warmup'))
    await drain()
    h.targeted.length = 0
    h.c.acknowledge('s1', 1, h.a)
    h.c.acknowledge('s1', 0, h.b)
    h.c.offer('s1', textDelta('a-1', 0, 'held-B'))
    await drain()
    expect(batchDeltas(h.forClient(h.a)).map((d) => d.text)).toEqual(['held-B'])
    expect(h.forClient(h.b)).toEqual([])
    h.c.acknowledge('s1', 1, h.a)
    expect(h.forClient(h.b)).toEqual([])
    h.c.acknowledge('s1', 1, h.b)
    expect(batchDeltas(h.forClient(h.b)).map((d) => d.text)).toEqual(['held-B'])
  })

  it('B 退订只删除 B 的 held，A 后续无 held 且不滞后时立即收批', async () => {
    const h = harness()
    h.c.registerSubscriber('s1', h.a, 0)
    h.c.registerSubscriber('s1', h.b, 0)
    h.c.offer('s1', textDelta('a-1', 0, 'warmup'))
    await drain()
    h.targeted.length = 0
    h.c.acknowledge('s1', 1, h.a)
    h.c.acknowledge('s1', 0, h.b)
    h.c.offer('s1', textDelta('a-1', 0, 'held-B'))
    await drain()
    h.c.acknowledge('s1', 1, h.a)
    h.subscribers.delete(h.b)
    h.c.subscribersChanged('s1')
    expect(h.forClient(h.b)).toEqual([])
    h.c.offer('s1', textDelta('a-1', 7, 'live-A'))
    await drain()
    expect(batchDeltas(h.forClient(h.a)).map((d) => d.text)).toEqual(['held-B', 'live-A'])
  })

  it('纪元翻转只清除各连接自己的旧 held，新批仍按各自水位决定', async () => {
    let epoch = 1
    const a = { id: 'a' }; const b = { id: 'b' }
    const targeted: Array<{ client: object; frame: ServerMessage }> = []
    const host = {
      broadcast: () => { throw new Error('per-client path must not broadcast') },
      sendTo: (_sid: string, client: object, frame: ServerMessage) => { targeted.push({ client, frame }) },
      broadcastSelective: () => { throw new Error('selective path not expected') },
      observe: () => {}, epochOf: () => epoch, subscribersOf: () => [a, b], seqOf: () => 1,
    }
    const c = new DeltaBatchCoalescer(host)
    c.registerSubscriber('s1', a, 0)
    c.registerSubscriber('s1', b, 0)
    c.offer('s1', textDelta('a-1', 0, 'warmup'))
    await drain()
    targeted.length = 0
    c.acknowledge('s1', 0, a)
    c.acknowledge('s1', 0, b)
    c.offer('s1', textDelta('a-1', 0, 'old'))
    await drain()
    epoch = 2
    c.acknowledge('s1', 1, a)
    expect(targeted).toEqual([])
    c.offer('s1', textDelta('a-1', 3, 'new'))
    await drain()
    expect(batchDeltas(targeted.filter((t) => t.client === a).map((t) => t.frame)).map((d) => d.text)).toEqual(['new'])
    expect(targeted.filter((t) => t.client === b)).toEqual([])
    c.acknowledge('s1', 1, b)
    expect(batchDeltas(targeted.filter((t) => t.client === b).map((t) => t.frame)).map((d) => d.text)).toEqual(['new'])
  })

  it('4096 条上限按连接计：B 的积压不得挤占 A 的实时出站', async () => {
    const h = harness()
    h.c.registerSubscriber('s1', h.a, 0)
    h.c.registerSubscriber('s1', h.b, 0)
    h.c.offer('s1', textDelta('warm', 0, 'warmup'))
    await drain()
    h.targeted.length = 0
    h.c.acknowledge('s1', 1, h.a)
    h.c.acknowledge('s1', 0, h.b)
    for (let i = 0; i < 4097; i += 1) h.c.offer('s1', textDelta('b-1', i, 'x'))
    h.c.offer('s1', textDelta('b-2', 0, 'newest'))
    await drain()
    expect(batchDeltas(h.forClient(h.a))).toHaveLength(4098)
    const stateOf = (client: object) => (h.c as unknown as {
      conflation: Map<string, Map<object, { held?: { entryCount: number } }>>
    }).conflation.get('s1')!.get(client)!
    expect(stateOf(h.a).held).toBeUndefined()
    expect(stateOf(h.b).held?.entryCount).toBe(1)
  })

  it('权威体只按对应连接的水位回收 held', async () => {
    const h = harness()
    h.c.registerSubscriber('s1', h.a, 0)
    h.c.registerSubscriber('s1', h.b, 0)
    h.c.offer('s1', textDelta('warm', 0, 'warmup'))
    await drain()
    h.targeted.length = 0
    h.c.acknowledge('s1', 0, h.a)
    h.c.acknowledge('s1', 0, h.b)
    h.c.offer('s1', textDelta('a-1', 0, 'A'))
    h.c.offer('s1', textDelta('b-1', 0, 'B'))
    await drain()
    h.c.reclaimAuthoritative('s1', { type: 'message.block_end', seq: 1, payload: { sessionId: 's1', key: 'a-1', contentIndex: 0, type: 'text' } } as ServerMessage)
    h.c.acknowledge('s1', 1, h.a)
    expect(batchDeltas(h.forClient(h.a))).toEqual([{ key: 'b-1', contentIndex: 0, type: 'text', from: 0, text: 'B' }])
    expect(h.forClient(h.b)).toEqual([])
    h.c.acknowledge('s1', 1, h.b)
    expect(batchDeltas(h.forClient(h.b))).toEqual([{ key: 'b-1', contentIndex: 0, type: 'text', from: 0, text: 'B' }])
  })
})

describe('DeltaBatchCoalescer ack 滞后合并', () => {
  it('ack 滞后：同块 3 批合并为 1 帧，各条 from 保持、文本顺序拼接', async () => {
    const { host, rec, primeLegacy } = makeConflationHost(1)
    const c = new DeltaBatchCoalescer(host)
    primeLegacy(c)
    c.offer('s1', textDelta('a-1', 0, 'he'))
    await drain()
    c.offer('s1', textDelta('a-1', 2, 'llo'))
    await drain()
    c.offer('s1', textDelta('a-1', 5, '!'))
    await drain()
    // 消费方未回水位（ackedWatermark 0 < seqAt 1）→ 三批全部扣留，零出站
    expect(rec.frames).toEqual([])
    c.acknowledge('s1', 1)
    // 追平扣留起点 → 放行一帧；帧内三条 delta 逐条保留（合并粒度 = 帧，见 HeldBatch 注释）
    expect(rec.frames).toHaveLength(1)
    expect(rec.frames[0]!.type).toBe('message.delta_batch')
    expect(batchDeltas(rec.frames)).toEqual([
      { key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'he' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 2, text: 'llo' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 5, text: '!' },
    ])
    // 文本顺序拼接与逐批到达逐字相等（消费方按 block.len === from 门控落地）
    expect(batchDeltas(rec.frames).map((d) => d.text).join('')).toBe('hello!')
  })

  it('ack 部分追平不放行：水位仍低于扣留起点时继续扣留', async () => {
    const { host, rec, primeLegacy } = makeConflationHost(5)
    const c = new DeltaBatchCoalescer(host)
    primeLegacy(c)
    c.offer('s1', textDelta('a-1', 0, 'x'))
    await drain()
    c.acknowledge('s1', 4)
    expect(rec.frames).toEqual([])
    c.acknowledge('s1', 5)
    expect(batchDeltas(rec.frames)).toEqual([{ key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'x' }])
  })

  it('ack 及时：每批追平后逐批发送，不合块', async () => {
    const { host, rec } = makeConflationHost(1)
    const c = new DeltaBatchCoalescer(host)
    c.offer('s1', textDelta('a-1', 0, 'he'))
    c.acknowledge('s1', 1)
    await drain()
    c.offer('s1', textDelta('a-1', 2, 'llo'))
    c.acknowledge('s1', 1)
    await drain()
    expect(rec.frames).toHaveLength(2)
    expect(batchDeltas(rec.frames)).toEqual([
      { key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'he' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 2, text: 'llo' },
    ])
  })

  it('水位未变（纯文本流式期）不扣留：seqAt ≤ ackedWatermark 即逐批发送', async () => {
    const { host, rec } = makeConflationHost(1)
    const c = new DeltaBatchCoalescer(host)
    c.acknowledge('s1', 1)
    c.offer('s1', textDelta('a-1', 0, 'a'))
    await drain()
    c.offer('s1', textDelta('a-1', 1, 'b'))
    await drain()
    expect(rec.frames).toHaveLength(2)
  })

  it('扣留期间记录帧即时出站：合并不延迟记录，放行后 delta 批紧随其后', async () => {
    const { host, rec, primeLegacy } = makeConflationHost(1)
    const c = new DeltaBatchCoalescer(host)
    primeLegacy(c)
    c.offer('s1', textDelta('a-1', 0, 'he'))
    await drain()
    expect(rec.frames).toEqual([])
    // 记录帧（block_end）在扣留期间照常出站——不参与合并、不被延迟
    host.broadcast('s1', { type: 'message.block_end', payload: { sessionId: 's1' } } as ServerMessage)
    expect(rec.frames.map((f) => f.type)).toEqual(['message.block_end'])
    // ack 到达后放行：迟到的 delta 批由消费方块闭合门丢弃（不丢字、不重复）
    c.acknowledge('s1', 1)
    expect(rec.frames.map((f) => f.type)).toEqual(['message.block_end', 'message.delta_batch'])
    expect(batchDeltas(rec.frames)).toEqual([{ key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'he' }])
  })

  it('已 ack 过且上一条批已 ack → 逐批发送（健康消费方不被回路延迟误判）', async () => {
    // P1 真机形态：消费方已回报到 seq 8，随后 message_start 占 seq 9、整回合 delta 同拍倾泻。
    // 若判据看「当前批 seqAt > acked」，健康消费方也会因 ack 回路未到被逐拍扣留、整回合合成
    // 一两条（P1 实测 refAssignmentsPer100Deltas 1.4 → 50）。精确判据看「上一条批是否已 ack」。
    let seq = 8
    const ws = { id: 'ws-conflation' }
    const rec = { frames: [] as ServerMessage[] }
    const host = {
      broadcast: (_sid: string, frame: ServerMessage) => { rec.frames.push(frame) },
      sendTo: (_sid: string, _client: object, frame: ServerMessage) => { rec.frames.push(frame) },
      broadcastSelective: () => { throw new Error('selective path not expected') },
      observe: () => {},
      epochOf: () => 0,
      subscribersOf: () => [ws],
      seqOf: () => seq,
    }
    const c = new DeltaBatchCoalescer(host)
    c.acknowledge('s1', 8) // 订阅收敛点的基线回报
    seq = 9
    c.offer('s1', textDelta('a-1', 0, 'think'))
    await drain()
    expect(rec.frames).toHaveLength(1) // 上一条批不存在 → 不扣留
    seq = 10 // 期间发布了 block_end 记录（seq 10），消费方还没轮到回报它
    c.offer('s1', textDelta('a-1', 0, 'say'))
    await drain()
    expect(rec.frames).toHaveLength(1) // 上一条批（seq 9）已被 ack(8)? 否——9 > 8 → 扣留
    c.acknowledge('s1', 9)
    expect(rec.frames).toHaveLength(1) // 水位 9 < 扣留起点 10 → 继续扣留
    c.acknowledge('s1', 10)
    expect(rec.frames).toHaveLength(2) // 追平 → 放行一条
    expect(batchDeltas(rec.frames)).toEqual([
      { key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'think' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'say' },
    ])
  })

  it('同块多条被扣留后放行成一帧（≥2 条未发即合并；条目逐条保留）', async () => {
    const { host, rec, primeLegacy } = makeConflationHost(1)
    const c = new DeltaBatchCoalescer(host)
    primeLegacy(c)
    // legacy 已回报水位 0，上一条批 seq 1 未追平 → 后续批扣留。
    c.offer('s1', textDelta('a-1', 0, 'he'))
    await drain()
    c.offer('s1', textDelta('a-1', 2, 'llo'))
    await drain()
    c.offer('s1', textDelta('a-1', 5, '!'))
    await drain()
    expect(rec.frames).toEqual([])
    c.acknowledge('s1', 1)
    expect(rec.frames).toHaveLength(1)
    expect(batchDeltas(rec.frames).map((d) => d.text).join('')).toBe('hello!')
  })

  it('纪元翻转后旧纪元扣留批作废（pruneStaleHeld 经 epochOf 读当前纪元）', async () => {
    let epoch = 2
    const ws = { id: 'ws-conflation' }
    const rec = { frames: [] as ServerMessage[] }
    const host = {
      broadcast: (_sid: string, frame: ServerMessage) => { rec.frames.push(frame) },
      sendTo: (_sid: string, _client: object, frame: ServerMessage) => { rec.frames.push(frame) },
      broadcastSelective: () => { throw new Error('selective path not expected') },
      observe: () => {},
      epochOf: () => epoch,
      subscribersOf: () => [ws],
      seqOf: () => 1,
    }
    const c = new DeltaBatchCoalescer(host)
    c.acknowledge('s1', 0)
    c.offer('s1', textDelta('warm', 0, 'warmup'))
    c.flush('s1')
    rec.frames.length = 0
    c.offer('s1', textDelta('a-1', 0, 'he'))
    await drain()
    expect(rec.frames).toEqual([])
    epoch = 3 // 纪元翻转（投影被整体替换）
    c.acknowledge('s1', 1)
    expect(rec.frames).toEqual([])
  })

  it('dispose 丢弃扣留批（session 清场）', async () => {
    const { host, rec, primeLegacy } = makeConflationHost(1)
    const c = new DeltaBatchCoalescer(host)
    primeLegacy(c)
    c.offer('s1', textDelta('a-1', 0, 'x'))
    await drain()
    c.dispose('s1')
    c.acknowledge('s1', 1)
    expect(rec.frames).toEqual([])
  })

  it('多块扣留放行成一帧：各块一条 concat delta', async () => {
    const { host, rec, ws, primeLegacy } = makeConflationHost(1)
    const c = new DeltaBatchCoalescer(host)
    primeLegacy(c)
    c.subscribeBody('s1', ws, 'a-1', 0)
    c.offer('s1', { key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 'th1' })
    c.offer('s1', textDelta('a-1', 0, 'tx1'))
    await drain()
    c.offer('s1', { key: 'a-1', contentIndex: 0, type: 'thinking', from: 3, text: 'th2' })
    c.offer('s1', textDelta('a-1', 3, 'tx2'))
    await drain()
    c.acknowledge('s1', 1)
    expect(rec.frames).toHaveLength(1)
    expect(batchDeltas(rec.frames)).toEqual([
      { key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 'th1' },
      { key: 'a-1', contentIndex: 0, type: 'thinking', from: 3, text: 'th2' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 0, text: 'tx1' },
      { key: 'a-1', contentIndex: 0, type: 'text', from: 3, text: 'tx2' },
    ])
  })
})
