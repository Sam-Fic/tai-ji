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
 * - dispose 后全部查询落空（LRU 驱逐 / 删除的清理语义）；
 * - 空种子补锚（api.md「冷启动种子」降级条款）：登记 anchorEntryId 恒 null 的空种子，
 *   snapshot() 在切快照时按 fold 首条消息的文件侧身份补派生锚；anchorSeq 语义不动。
 */
import { describe, it, expect } from 'vitest'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionLogService } from '../session-log-service.js'
import { SessionLogRegistry } from '../session-log.js'
import type { SeedSeqPort } from '../session-log-seeder.js'
import { MessageBus } from '../../message-bus/message-bus.js'
import { TailReaderRegistry } from '../../session/tail-reader-registry.js'
import type { ServerMessage } from '@taiji/shared'

const USER_ENTRY = { type: 'message', id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hi', timestamp: 1 } }
const ASSISTANT_ENTRY = { type: 'message', id: 'e2', parentId: 'e1', timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'assistant', content: 'yo', timestamp: 2 } }
/** live 合成 user entry（event-adapter message_end 构造形态）：pi 在 emit 之后才分配 entry id，
 *  事件上拿不到 → 无 id 字段（空种子窗口内唯一可得的 user 消息来源）。 */
const LIVE_USER_ENTRY = { type: 'message', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hi', timestamp: 1 } }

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
    expect(cut.inflight).toEqual({ state: 'known-empty', openMessages: [], blocks: [], tools: [] })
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
    const records = dumped.records ?? []
    expect(records.map((r) => [r.seq, r.kind, r.key])).toEqual([
      [1, 'entry', ''],
      [2, 'entry', ''],
    ])
    expect(records[0]!.payload).toEqual(USER_ENTRY)
  })

  it('dispose 后 snapshot undefined / recordsSince 空 / dump 空（再 seed 可重建）', () => {
    const svc = seeded()
    svc.dispose('s1')
    expect(svc.snapshot('s1')).toBeUndefined()
    expect(svc.recordsSince('s1', 0)).toEqual([])
    expect(svc.dump('s1').epoch).toBe(0)
  })
})

describe('SessionLogService 文件路径版本', () => {
  it('撤回重种子不重复计数：尾读检测 label 断链只递增一次', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'taiji-session-log-path-version-'))
    const file = join(dir, 'session.jsonl')
    const header = { type: 'session', id: 'session-1', timestamp: '2026-01-01T00:00:00.000Z', cwd: dir }
    const user = { type: 'message', id: 'e1', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hi', timestamp: 1 } }
    const assistant = { type: 'message', id: 'e2', parentId: 'e1', timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'assistant', content: 'yo', timestamp: 2 } }
    writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(user)}\n${JSON.stringify(assistant)}\n`)
    try {
      const tailReaders = new TailReaderRegistry({
        instance: 'test-instance',
        resolveFile: () => file,
        send: () => {},
      })
      const svc = new SessionLogService({
        registry: new SessionLogRegistry(),
        scanner: { readSeedEntries: async () => ({ entries: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }) },
        seq: seqStub(),
        tailReaders,
      })
      expect(svc.snapshot('s1')?.pathVersion?.n).toBe(0)
      appendFileSync(file, `${JSON.stringify({
        type: 'custom',
        id: 'label-1',
        parentId: 'e1',
        timestamp: '2026-01-01T00:00:01.000Z',
        customType: 'taiji:revoked',
        data: { targetId: 'e2' },
      })}\n`)
      await svc.seed('s1', 'revoke')
      const snapshot = svc.snapshot('s1')
      expect(snapshot?.pathVersion?.n).toBe(1)
      expect(snapshot?.watermark).toBe(3)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

describe('SessionLogService 空种子补锚（api.md「冷启动种子」降级条款）', () => {
  /** 空种子（激活早于 pi 首次落盘：文件不存在 → 零 entry / 零锚）+ 真实总线记录化链。 */
  function emptySeeded(): { svc: SessionLogService; bus: MessageBus } {
    const svc = makeService()
    svc.registry.seed('s1', [], {
      anchorEntryId: null,
      baseSeq: 0,
      truncated: false,
      loadedTurns: 0,
      totalTurnsEstimate: 0,
    })
    const bus = new MessageBus(undefined, undefined, undefined, svc.registry)
    return { svc, bus }
  }

  it('空种子 + live user message_end → snapshot().anchorEntryId = fold 首条消息的 piEntryId ?? id', () => {
    const { svc } = emptySeeded()
    svc.registry.get('s1')!.append({ seq: 1, epoch: 1, kind: 'message_end', key: '', payload: { sessionId: 's1', entry: LIVE_USER_ENTRY } })
    const cut = svc.snapshot('s1')!
    const first = cut.messages[0]!
    expect(cut.messages).toHaveLength(1)
    expect(cut.anchorEntryId).toBe(first.piEntryId ?? first.id)
    // live 合成 entry 无 id → 无 piEntryId → 锚回退派生 id
    expect(first.piEntryId).toBeUndefined()
    expect(cut.anchorEntryId).toBe(first.id)
    // 补锚只发生在快照出口：日志登记的锚（logDump 所见）恒 null，anchorSeq 语义不动
    const dumped = svc.dump('s1')
    expect(dumped.anchorEntryId).toBeNull()
    expect(cut.anchorSeq).toBe(dumped.anchorSeq)
    expect(cut.anchorSeq).toBe(0)
  })

  it('空种子且 fold 无消息（纯记录无 entry 体）→ 锚仍为 null（不造锚）', () => {
    const { svc, bus } = emptySeeded()
    // F-2026-11-30-2：零块在飞消息（message_start 已到、无任何块）也要物化成流式占位
    // （content:'' / status:'streaming'）——否则切快照后气泡消失，直到 message_end 才自愈。
    bus.publish('s1', {
      type: 'message.message_start',
      payload: { sessionId: 's1', key: 'a-1', role: 'assistant' },
    } as unknown as ServerMessage)
    const cut = svc.snapshot('s1')!
    expect(cut.messages).toHaveLength(1)
    expect(cut.messages[0]).toMatchObject({ id: 'a-1', role: 'assistant', content: '', status: 'streaming' })
    expect(cut.anchorEntryId).toBeNull()
  })

  it('非空种子路径逐字不变（回归）：登记锚优先，快照出口不重新派生', () => {
    const svc = makeService()
    svc.registry.seed('s1', [USER_ENTRY, ASSISTANT_ENTRY], {
      anchorEntryId: 'e1',
      baseSeq: 0,
      truncated: false,
      loadedTurns: 1,
      totalTurnsEstimate: 1,
    })
    const cut = svc.snapshot('s1')!
    expect(cut.anchorEntryId).toBe('e1')
    expect(cut.anchorEntryId).toBe(cut.messages[0]!.piEntryId)
  })

  it('空种子补锚 = 首条消息身份 → core 规则④ anchorIdx=0 → splice=false（与补锚前等价）', () => {
    const { svc } = emptySeeded()
    svc.registry.get('s1')!.append({ seq: 1, epoch: 1, kind: 'message_end', key: '', payload: { sessionId: 's1', entry: LIVE_USER_ENTRY } })
    const cut = svc.snapshot('s1')!
    // 派生锚恒等于快照首条消息自身身份：消费方在分区首条命中时 anchorIdx=0，
    // 规则④ 的 splice 条件是 anchorIdx > 0 → false → 整体替换，与补锚前（无锚）逐字等价。
    expect(cut.anchorEntryId).toBe(cut.messages[0]!.piEntryId ?? cut.messages[0]!.id)
    const anchorIdx = cut.messages.findIndex((m) => (m.piEntryId ?? m.id) === cut.anchorEntryId)
    expect(anchorIdx).toBe(0)
  })
})
