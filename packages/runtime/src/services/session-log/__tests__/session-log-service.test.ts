/**
 * 会话日志门面测试（T-b1）：SessionLogService 的切源判据 / 快照 / 回放 / 导出。
 *
 * 覆盖（api.md「命令」节 + 挂点「快照切 W」）：
 * - 未种子化 session：snapshot 返 undefined（调用方走 epoch 0 文件直读）、recordsSince 空、
 *   dump 空记录；
 * - 已种子化 session：snapshot 的 messages ≡ fold(records[anchor..W]) ⊕ inflight，
 *   epoch / watermark / anchorEntryId / anchorSeq 与窗口元数据齐；
 * - recordsSince 只含 seq > fromSeq 且恒 seq 升序（entry 记录不重建帧——防与 live 专任帧双入流）；
 * - dump 导出驻留记录全量（含 kind / key / seq）；
 * - dispose 后全部查询落空（LRU 驱逐 / 删除的清理语义）。
 */
import { describe, it, expect } from 'vitest'
import { SessionLogService } from '../session-log-service.js'
import { SessionLogRegistry } from '../session-log.js'
import type { SeedSeqPort } from '../session-log-seeder.js'
import { MessageBus } from '../../message-bus/message-bus.js'
import type { ServerMessage } from '@taiji/shared'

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

function makeService(): SessionLogService {
  return new SessionLogService({
    registry: new SessionLogRegistry(),
    scanner: { readSeedEntries: async () => ({ entries: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }) },
    seq: seqStub(),
  })
}

describe('SessionLogService 未种子化降级', () => {
  it('snapshot undefined / recordsSince 空 / dump epoch 0 空记录', () => {
    const svc = makeService()
    expect(svc.snapshot('nope')).toBeUndefined()
    expect(svc.recordsSince('nope', 0)).toEqual([])
    expect(svc.dump('nope')).toEqual({ sessionId: 'nope', epoch: 0, watermark: 0, anchorEntryId: null, anchorSeq: 0, records: [] })
  })
})

describe('SessionLogService 已种子化', () => {
  function seeded(): SessionLogService {
    const svc = makeService()
    svc.registry.seed('s1', [USER_ENTRY, ASSISTANT_ENTRY], {
      anchorEntryId: 'e1',
      baseSeq: 0,
      truncated: false,
      loadedTurns: 1,
      totalTurnsEstimate: 1,
    })
    return svc
  }

  it('snapshot：messages ≡ fold(种子段)，锚/水位/窗口元数据齐', () => {
    const cut = seeded().snapshot('s1')!
    expect(cut.epoch).toBe(1)
    expect(cut.watermark).toBe(2)
    expect(cut.anchorEntryId).toBe('e1')
    expect(cut.anchorSeq).toBe(2)
    expect(cut.truncated).toBe(false)
    expect(cut.loadedTurns).toBe(1)
    expect(cut.totalTurnsEstimate).toBe(1)
    expect(cut.inflight).toEqual({ blocks: [], tools: [] })
    expect(cut.messages.map((m) => [m.role, m.status, m.piEntryId])).toEqual([
      ['user', 'complete', 'e1'],
      ['assistant', 'complete', 'e2'],
    ])
    expect(cut.messages[0]!.id).not.toBe(cut.messages[1]!.id)
  })

  // [chat-log T-b2] entry 记录不重建回放帧：该类记录的文件侧事实在 live 侧各有专任帧承载
  // （custom_message → customStart / compaction → compactionSummary / bash_execution →
  // bashResult），回放里再合成 message_end 会让已应用过专任帧的消费方二次入流（双行）；
  // 投影经「快照 fold（foldLogRecords 直读记录载荷）+ 记录帧」单通路收敛。
  it('recordsSince：只含 seq > fromSeq、恒升序；entry 记录不重建帧（防双入流）', () => {
    const svc = seeded()
    expect(svc.recordsSince('s1', 0)).toEqual([])
    expect(svc.recordsSince('s1', 1)).toEqual([])
    expect(svc.recordsSince('s1', 2)).toEqual([])
  })

  it('recordsSince：非 entry 记录帧照常重建（notice / turn_complete / message_start 等）', () => {
    const svc = makeService()
    svc.registry.seed('s1', [USER_ENTRY, ASSISTANT_ENTRY], {
      anchorEntryId: 'e1', baseSeq: 0, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1,
    })
    // 与生产同构：record 帧经 bus publish 记录化（seq 与种子段同一 seqCounter 空间）
    const bus = new MessageBus(undefined, undefined, undefined, svc.registry)
    bus.reserveSeq('s1', 2)
    bus.publish('s1', { type: 'message.notice', payload: { sessionId: 's1', key: 'n-1', kind: 'skill' } } as unknown as ServerMessage)
    const all = svc.recordsSince('s1', 0)
    expect(all.map((f) => [f.seq, f.type])).toEqual([[3, 'message.notice']])
    expect((all[0]!.payload as { key?: unknown }).key).toBe('n-1')
  })

  it('dump：驻留记录全量（seq/epoch/kind/key/payload）', () => {
    const dumped = seeded().dump('s1')
    expect(dumped.epoch).toBe(1)
    expect(dumped.watermark).toBe(2)
    expect(dumped.anchorEntryId).toBe('e1')
    expect(dumped.anchorSeq).toBe(2)
    expect(dumped.records.map((r) => [r.seq, r.kind, r.key])).toEqual([
      [1, 'entry', ''],
      [2, 'entry', ''],
    ])
    expect(dumped.records[0]!.payload).toEqual(USER_ENTRY)
  })

  it('dispose 后 snapshot undefined / recordsSince 空 / dump 空（再 seed 可重建）', () => {
    const svc = seeded()
    svc.dispose('s1')
    expect(svc.snapshot('s1')).toBeUndefined()
    expect(svc.recordsSince('s1', 0)).toEqual([])
    expect(svc.dump('s1').epoch).toBe(0)
  })
})
