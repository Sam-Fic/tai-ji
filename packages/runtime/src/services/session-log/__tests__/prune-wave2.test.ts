import { describe, expect, it, vi } from 'vitest'
import { SessionLogRegistry } from '../session-log.js'
import { SessionLogService } from '../session-log-service.js'
import { SessionLogSeeder } from '../session-log-seeder.js'
import { DeltaBatchCoalescer } from '../../message-bus/delta-batch-coalescer.js'
import { MessageBus, topicOf } from '../../message-bus/message-bus.js'

vi.mock('../../../infra/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

const emptyScan = { entries: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }
const serviceFor = (registry: SessionLogRegistry) => new SessionLogService({ registry, scanner: { async readSeedEntries() { return emptyScan } }, seq: { reserveSeq(_s, n) { return n } } })

describe('chat-log prune W2', () => {
  it('C1: batch 累积文本进入 inflight 与快照消息', async () => {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    registry.seed('s', [], { anchorEntryId: null, baseSeq: 0, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
    bus.publish('s', { type: 'message.message_start', payload: { sessionId: 's', key: 'a' } })
    bus.publish('s', { type: 'message.text_delta', payload: { sessionId: 's', key: 'a', contentIndex: 0, from: 0, delta: 'ABC' } })
    bus.publish('s', { type: 'message.text_delta', payload: { sessionId: 's', key: 'a', contentIndex: 0, from: 3, delta: 'DEF' } })
    await Promise.resolve()
    expect(registry.get('s')!.cutWatermark().inflight.blocks).toEqual([{ key: 'a', contentIndex: 0, type: 'text', text: 'ABCDEF' }])
    expect(serviceFor(registry).snapshot('s')!.messages.find((m) => m.id === 'a')?.content).toBe('ABCDEF')
  })

  it('C3: turn_complete 后 ready file_changes 推进 W 且随快照导出', () => {
    const registry = new SessionLogRegistry()
    registry.seed('s', [], { anchorEntryId: null, baseSeq: 0, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
    const log = registry.get('s')!
    log.append({ seq: 1, epoch: 1, kind: 'turn_complete', key: 'a', payload: { sessionId: 's', reason: 'stop' } })
    log.append({ seq: 2, epoch: 1, kind: 'file_changes', key: 'a', payload: { sessionId: 's', changeSetStatus: 'ready', isFullSet: true, fileChanges: [{ filePath: 'x.ts', status: 'modified' }] } })
    const snap = serviceFor(registry).snapshot('s')!
    expect(snap.watermark).toBe(2)
    expect(snap.fileChanges.map((r) => ('seq' in r ? r.seq : r.afterOrdinal))).toEqual([2])
  })

  it('C9: 惰性种子后的 runtime-restart 复用扫描并排对执行翻转', async () => {
    const registry = new SessionLogRegistry()
    let resolveScan!: (value: typeof emptyScan) => void
    const readSeedEntries = vi.fn(() => new Promise<typeof emptyScan>((r) => { resolveScan = r }))
    const seeder = new SessionLogSeeder({ registry, scanner: { readSeedEntries }, seq: { reserveSeq(_s, n) { return n } } })
    const lazy = seeder.seed('s')
    const restart = seeder.seed('s', 'runtime-restart')
    resolveScan(emptyScan)
    await expect(restart).resolves.toBe(true)
    await expect(lazy).resolves.toBe(true)
    expect(readSeedEntries).toHaveBeenCalledTimes(1)
    expect(registry.get('s')!.epoch).toBe(2)
    expect(registry.get('s')!.recordsSnapshot.map((r) => r.kind)).toEqual(['epoch'])
  })

  it('B2: 畸形 message 折叠失败返回 false，不 reject', async () => {
    const seeder = new SessionLogSeeder({
      registry: new SessionLogRegistry(),
      scanner: { async readSeedEntries() { return { ...emptyScan, entries: [{ type: 'message', id: 'e', message: null }] } } },
      seq: { reserveSeq(_s, n) { return n } },
    })
    await expect(seeder.seed('bad')).resolves.toBe(false)
  })

  it('C4: tool_call_update 是无 seq 的 transient，不进 ring', () => {
    const registry = new SessionLogRegistry()
    const bus = new MessageBus(undefined, undefined, undefined, registry)
    registry.seed('s', [], { anchorEntryId: null, baseSeq: 0, truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
    const sent: Array<{ seq?: number }> = []
    const ws = { readyState: 1, send(raw: string) { sent.push(JSON.parse(raw)); return true } }
    bus.publish('s', { type: 'message.tool_call_update', payload: { sessionId: 's', toolCallId: 'tc', output: 'tail' } })
    expect(topicOf('message.tool_call_update')).toBe('transient')
    expect(sent[0]?.seq).toBeUndefined()
    expect(bus.subscribe('s', ws).snapshot.some((f) => f.type === 'message.tool_call_update')).toBe(false)
  })

  it('A1: 块闭合权威体回收该块扣留提示', () => {
    const c = new DeltaBatchCoalescer({ broadcast() {}, sendTo() {}, broadcastSelective() {}, observe() {}, epochOf: () => 1, subscribersOf: () => [{}], seqOf: () => 2 })
    c.acknowledge('s', 0)
    c.offer('s', { key: 'warm', contentIndex: 0, type: 'text', from: 0, text: 'warmup' })
    c.flush('s')
    c.offer('s', { key: 'a', contentIndex: 0, type: 'text', from: 0, text: 'x' })
    c.flush('s')
    expect((c as unknown as { sessionAcks: Map<string, { held?: unknown }> }).sessionAcks.get('s')!.held).toBeDefined()
    c.reclaimAuthoritative('s', { type: 'message.block_end', seq: 1, payload: { sessionId: 's', key: 'a', contentIndex: 0, type: 'text', text: 'x' } } as never)
    c.acknowledge('s', 1)
    expect((c as unknown as { sessionAcks: Map<string, { held?: unknown }> }).sessionAcks.get('s')!.held).toBeUndefined()
  })
})
