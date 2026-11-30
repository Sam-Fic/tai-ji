/**
 * delta 同拍合并器单测（chat-log perf-batch 枝，design.md 契约要点 5）。
 *
 * 覆盖（↔ 实现位置）：
 * - 同拍多条 delta 合成一帧（`from` = 块内绝对偏移；一批 = 一帧）
 * - flush 由 queueMicrotask 驱动（同步段内不发送；无任何 timer）
 * - `flushBefore` 顺序保证：非 delta 帧发布前先冲刷待发批
 * - 多块 / 多消息在一帧内各成一个 delta 条目
 * - body 订阅分化：无订阅 → 单 payload；有订阅 → 订阅者收全量、未订阅者只收 text + progress
 * - 空 delta 不成帧（无内容可送）
 * - dispose 丢弃待发批
 *
 * 运行：cd packages/runtime && npx vitest run src/services/message-bus/__tests__/delta-batch-coalescer.test.ts
 */
import { describe, it, expect, vi } from 'vitest'
import type { ServerMessage } from '@taiji/shared'
import { DeltaBatchCoalescer } from '../delta-batch-coalescer.js'

interface Recorder { // oe-exempt:20261130:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  broadcast: string[]
  selective: Array<{ pick: (c: object) => ServerMessage }>
  observed: string[]
}

function makeHost(epoch = 3) {
  const rec: Recorder = { broadcast: [], selective: [], observed: [] }
  const host = {
    broadcast: (sid: string, frame: ServerMessage) => { rec.broadcast.push(frame.type) },
    broadcastSelective: (sid: string, pick: (c: object) => ServerMessage) => { rec.selective.push({ pick }) },
    observe: (sid: string, frame: ServerMessage) => { rec.observed.push(frame.type) },
    epochOf: () => epoch,
    subscribersOf: () => [] as object[],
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
    const rec = { broadcast: [] as string[], selective: [] as Array<{ pick: (c: object) => ServerMessage }>, observed: [] as string[] }
    const host = {
      broadcast: () => { rec.broadcast.push('single') },
      broadcastSelective: (_sid: string, pick: (c: object) => ServerMessage) => { rec.selective.push({ pick }) },
      observe: () => { rec.observed.push('observed') },
      epochOf: () => 1,
      subscribersOf: () => subscribers,
    }
    const c = new DeltaBatchCoalescer(host)
    c.subscribeBody('s1', wsA, 0)
    c.offer('s1', { key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 'think' })
    c.offer('s1', textDelta('a-1', 5, 'say'))
    await drain()
    // 有订阅 → 走选择性广播（不是单 payload 快路）
    expect(rec.broadcast).toEqual([])
    expect(rec.selective).toHaveLength(1)
    const forSubscriber = rec.selective[0]!.pick(wsA) as { payload: { deltas?: unknown[]; progress?: unknown[] } }
    const forOther = rec.selective[0]!.pick(wsB) as { payload: { deltas?: unknown[]; progress?: unknown[] } }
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

  it('退订后回到单 payload 快路', async () => {
    const wsA = { id: 'ws-a' }
    const subscribers = new Set<object>([wsA])
    const rec = { broadcast: [] as string[], selective: [] as unknown[], observed: [] as string[] }
    const host = {
      broadcast: () => { rec.broadcast.push('single') },
      broadcastSelective: () => { rec.selective.push(1) },
      observe: () => {},
      epochOf: () => 1,
      subscribersOf: () => subscribers,
    }
    const c = new DeltaBatchCoalescer(host)
    c.subscribeBody('s1', wsA, 0)
    c.unsubscribeBody('s1', wsA, 0)
    c.offer('s1', { key: 'a-1', contentIndex: 0, type: 'thinking', from: 0, text: 't' })
    await drain()
    expect(rec.selective).toEqual([])
    expect(rec.broadcast).toEqual(['single'])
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
