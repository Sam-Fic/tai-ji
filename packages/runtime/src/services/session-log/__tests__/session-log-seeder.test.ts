/**
 * 会话日志种子编排测试（T-b1，api.md 挂点「冷启动种子」）。
 *
 * 覆盖：
 * - 种子成功：锚推导 = 种子窗 fold 的首条消息文件侧身份；种子段 seq = baseSeq+1..；
 * - 序号空间在扫描窗口内被并发推进 → 放弃本轮种子（warn + 返 false），不产出倒挂记录；
 * - 已种子化日志不重种子（重种子 = epoch 翻转，不是恢复重复调用的语义）；
 * - 扫描失败 → warn + false，history 保持文件直读现状语义；
 * - in-flight join：并发 seed 复用同一 Promise（单次扫描）；
 * - history-reader.readSeedEntries 真实文件扫描：剥 header + 活跃路径裁剪 + 轮次口径。
 */
import { describe, it, expect, vi } from 'vitest'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionLogSeeder, type SeedSeqPort } from '../session-log-seeder.js'
import { SessionLogRegistry } from '../session-log.js'

vi.mock('../../../infra/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

interface SeqStub extends SeedSeqPort { // oe-exempt:20261129:test:测试替身形状（单测试文件内单实例）
  seq: number
}

function seqStub(start = 0): SeqStub {
  const stub: SeqStub = {
    seq: start,
    reserveSeq: (_sid, count) => {
      const base = stub.seq
      stub.seq += count
      return base
    },
  }
  return stub
}

const USER_ENTRY = { type: 'message', id: 'e1', parentId: null, timestamp: 't', message: { role: 'user', content: 'hi', timestamp: 1 } }

describe('SessionLogSeeder', () => {
  it('种子成功：锚 = 种子窗 fold 首条消息文件侧身份；段 seq 连续；epoch=1', async () => {
    const registry = new SessionLogRegistry()
    const entries = [
      { type: 'custom', id: 'c0', parentId: null, timestamp: 't', customType: 'pending:x', data: {} },
      USER_ENTRY,
      { type: 'message', id: 'e2', parentId: 'e1', timestamp: 't', message: { role: 'assistant', content: 'yo', timestamp: 2 } },
    ]
    const seeder = new SessionLogSeeder({
      registry,
      scanner: { readSeedEntries: async () => ({ entries, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }) },
      seq: seqStub(),
    })
    await expect(seeder.seed('s1')).resolves.toBe(true)
    const log = registry.get('s1')!
    expect(log.seeded).toBe(true)
    expect(log.epoch).toBe(1)
    expect(log.anchorEntryId).toBe('e1')
    expect(log.recordsSnapshot.map((r) => r.seq)).toEqual([1, 2, 3])
    expect(log.recordsSnapshot.every((r) => r.kind === 'entry')).toBe(true)
    expect(log.anchorSeq).toBe(3)
    expect(log.seedWindowMeta).toEqual({ truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 })
  })

  it('扫描窗口内序号空间被推进 → 种子段号段高于窗口帧，仍成功（T-f F6：无对账放弃）', async () => {
    const registry = new SessionLogRegistry()
    const seq = seqStub(7)
    const seeder = new SessionLogSeeder({
      registry,
      scanner: {
        readSeedEntries: async () => {
          // 扫描期间一条 live 帧抢先取得 seq（恢复路径常态：pi 启动事件 / RPC 回执）
          seq.seq += 1
          return { entries: [USER_ENTRY], truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }
        },
      },
      seq,
    })
    await expect(seeder.seed('s2')).resolves.toBe(true)
    // 窗口帧占 8，种子段从 9 起——高于窗口帧，日志 seq 升序保持
    expect(registry.get('s2')!.recordsSnapshot.map((r) => r.seq)).toEqual([9])
 })

  it('已种子化日志不重种子（恢复入口的重复调用不是纪元事件）', async () => {
    const registry = new SessionLogRegistry()
    let calls = 0
    const seeder = new SessionLogSeeder({
      registry,
      scanner: {
        readSeedEntries: async () => {
          calls += 1
          return { entries: [USER_ENTRY], truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }
        },
      },
      seq: seqStub(),
    })
    await seeder.seed('s3')
    await seeder.seed('s3')
    expect(calls).toBe(1)
    expect(registry.get('s3')!.epoch).toBe(1)
  })

  it('扫描失败 → warn + false（history 保持文件直读现状语义）', async () => {
    const registry = new SessionLogRegistry()
    const seeder = new SessionLogSeeder({
      registry,
      scanner: { readSeedEntries: async () => { throw new Error('scan boom') } },
      seq: seqStub(),
    })
    await expect(seeder.seed('s4')).resolves.toBe(false)
    expect(registry.get('s4')).toBeUndefined()
  })

  it('并发 seed 复用同一 Promise（单次扫描）', async () => {
    const registry = new SessionLogRegistry()
    let calls = 0
    const seeder = new SessionLogSeeder({
      registry,
      scanner: {
        readSeedEntries: async () => {
          calls += 1
          return { entries: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 }
        },
      },
      seq: seqStub(),
    })
    const [a, b] = await Promise.all([seeder.seed('s5'), seeder.seed('s5')])
    expect(calls).toBe(1)
    expect(a).toBe(true)
    expect(b).toBe(true)
  })
})

describe('history-reader.readSeedEntries 真实文件扫描', () => {
  it('剥 session header + 裁活跃路径（文件尾为叶），轮次口径随窗携带', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chat-log-seed-'))
    try {
      const sessionsDir = join(dir, 'sessions')
      mkdirSync(sessionsDir, { recursive: true })
      const filePath = join(sessionsDir, 'seed-target.jsonl')
      const lines = [
        { type: 'session', id: 'h0', timestamp: 't', cwd: dir },
        { type: 'message', id: 'e1', parentId: null, timestamp: 't', message: { role: 'user', content: 'hi', timestamp: 1 } },
        // 被撤分支：parentId 指回 e1 且按文件序先于叶（叶 = 文件末条 e2）→ 活跃路径滤除
        { type: 'message', id: 'e3', parentId: 'e1', timestamp: 't', message: { role: 'assistant', content: 'revoked', timestamp: 3 } },
        { type: 'message', id: 'e2', parentId: 'e1', timestamp: 't', message: { role: 'assistant', content: 'yo', timestamp: 2 } },
      ]
      writeFileSync(filePath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`)

      const { SessionHistoryReader } = await import('../../session/history-reader.js')
      const { scanTurnBoundariesForward, verifyTurnBoundaries } = await import('../../../infra/pi/turn-index-scanner.js')
      const reader = new SessionHistoryReader({
        pm: { getClient: () => undefined } as never,
        sessionStore: {
          scanSessions: () => [{ id: 'seed-target', filePath }],
          convertHistory: (messages: unknown[]) => messages,
        } as never,
        scanner: { scanTurnBoundariesForward, verifyTurnBoundaries },
      })
      const scan = await reader.readSeedEntries('seed-target')
      expect(scan.entries.map((e) => (e as { id: string }).id)).toEqual(['e1', 'e2'])
      expect(scan.loadedTurns).toBe(1)
      expect(scan.totalTurnsEstimate).toBe(1)
      expect(scan.truncated).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})


describe('SessionLogSeeder 纪元翻转路径（T-b2，api.md 挂点「epoch 翻转」）', () => {
  const FLIP_ENTRIES = [
    { type: 'custom', id: 'c0', parentId: null, timestamp: 't', customType: 'pending:x', data: {} },
    USER_ENTRY,
  ]

  it('已种子化 + flip 原因 → 旧记录整体废弃 + epoch+1 + epoch 记录驻留窗首条 + 重种子', async () => {
    const registry = new SessionLogRegistry()
    const seq = seqStub()
    const broadcast: string[] = []
    const makeSeeder = () => new SessionLogSeeder({
      registry,
      scanner: { readSeedEntries: async () => ({ entries: FLIP_ENTRIES, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }) },
      seq,
      epochBroadcast: { broadcastEpochFrame: (sid) => broadcast.push(sid) },
    })
    await expect(makeSeeder().seed('s1')).resolves.toBe(true)
    expect(registry.get('s1')!.epoch).toBe(1)

    await expect(makeSeeder().seed('s1', 'revoke')).resolves.toBe(true)
    const log = registry.get('s1')!
    expect(log.epoch).toBe(2)
    // 驻留窗 = [epoch 记录, 种子段]；epoch 记录占预留号段首位（seq 3），种子段 4..5
    expect(log.recordsSnapshot.map((r) => [r.seq, r.kind, r.epoch])).toEqual([
      [3, 'epoch', 2],
      [4, 'entry', 2],
      [5, 'entry', 2],
    ])
    expect(log.recordsSnapshot[0]!.payload).toEqual({ sessionId: 's1', reason: 'revoke' })
    expect(log.anchorSeq).toBe(5)
    expect(log.anchorEntryId).toBe('e1')
    // 翻转公告广播一次（记录帧已随 flipAndSeed 入日志，广播只走出站批）
    expect(broadcast).toEqual(['s1'])
  })

  it('未种子化 + flip 原因（runtime-restart）→ 仍写 epoch 记录 + 广播（T-f：新进程的消费方投影来自旧进程）', async () => {
    const registry = new SessionLogRegistry()
    const broadcast: string[] = []
    const seeder = new SessionLogSeeder({
      registry,
      scanner: { readSeedEntries: async () => ({ entries: FLIP_ENTRIES, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }) },
      seq: seqStub(),
      epochBroadcast: { broadcastEpochFrame: (sid) => broadcast.push(sid) },
    })
    await expect(seeder.seed('s2', 'runtime-restart')).resolves.toBe(true)
    const log = registry.get('s2')!
    expect(log.epoch).toBe(2)
    // 驻留窗 = [epoch 记录@1, 种子段 2..3]——records[0].seq === 1（重启后重种子的验收面）
    expect(log.recordsSnapshot.map((r) => [r.seq, r.kind, r.epoch])).toEqual([
      [1, 'epoch', 2],
      [2, 'entry', 2],
      [3, 'entry', 2],
    ])
    expect(log.recordsSnapshot[0]!.payload).toEqual({ sessionId: 's2', reason: 'runtime-restart' })
    expect(broadcast).toEqual(['s2'])
  })

  it('未种子化 + flip 原因（restore/revoke）→ 退化为普通首种子（无旧纪元可废弃，无 epoch 记录）', async () => {
    const registry = new SessionLogRegistry()
    const broadcast: string[] = []
    const seeder = new SessionLogSeeder({
      registry,
      scanner: { readSeedEntries: async () => ({ entries: FLIP_ENTRIES, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }) },
      seq: seqStub(),
      epochBroadcast: { broadcastEpochFrame: (sid) => broadcast.push(sid) },
    })
    await expect(seeder.seed('s2', 'restore')).resolves.toBe(true)
    const log = registry.get('s2')!
    expect(log.epoch).toBe(1)
    expect(log.recordsSnapshot.every((r) => r.kind === 'entry')).toBe(true)
    expect(broadcast).toEqual([])
  })

  it('已种子化 + 无 flip 原因 → 仍是不重种子 no-op（恢复重复调用不是纪元事件）', async () => {
    const registry = new SessionLogRegistry()
    const seq = seqStub()
    const makeSeeder = () => new SessionLogSeeder({
      registry,
      scanner: { readSeedEntries: async () => ({ entries: FLIP_ENTRIES, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }) },
      seq,
    })
    await expect(makeSeeder().seed('s3')).resolves.toBe(true)
    const before = registry.get('s3')!.recordsSnapshot.length
    await expect(makeSeeder().seed('s3')).resolves.toBe(true)
    expect(registry.get('s3')!.recordsSnapshot.length).toBe(before)
    expect(registry.get('s3')!.epoch).toBe(1)
  })

  it('扫描窗口内帧抢先 → 种子段仍成功且号段高于窗口帧（T-f F6：快照后移，无对账放弃）', async () => {
    const registry = new SessionLogRegistry()
    const seq = seqStub()
    const seeder = new SessionLogSeeder({
      registry,
      scanner: { readSeedEntries: async () => ({ entries: FLIP_ENTRIES, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }) },
      seq,
    })
    // 首轮种子（干净起点）
    await expect(seeder.seed('s4')).resolves.toBe(true)
    expect(registry.get('s4')!.recordsSnapshot.map((r) => r.seq)).toEqual([1, 2])
    // 翻转路径：扫描窗口内一帧抢先（seq 3 被窗口帧占用）——快照与预留在扫描后的同一同步段，
    // 种子段号段从 4 起（高于窗口帧），不放弃本轮
    const flip = new SessionLogSeeder({
      registry,
      scanner: {
        readSeedEntries: async () => {
          seq.seq += 1
          return { entries: FLIP_ENTRIES, truncated: false, loadedTurns: 1, totalTurnsEstimate: 1 }
        },
      },
      seq,
    })
    await expect(flip.seed('s4', 'restore')).resolves.toBe(true)
    const log = registry.get('s4')!
    expect(log.epoch).toBe(2)
    // 驻留窗 = [epoch 记录@4, 种子段 5..6]——窗口帧的 3 低于种子段，日志数组 seq 升序保持
    expect(log.recordsSnapshot.map((r) => [r.seq, r.kind, r.epoch])).toEqual([
      [4, 'epoch', 2],
      [5, 'entry', 2],
      [6, 'entry', 2],
    ])
    expect(log.recordsSnapshot[0]!.payload).toEqual({ sessionId: 's4', reason: 'restore' })
  })

  it('扫描失败（scanner 抛错）→ 显式降级不种子（序号空间不被占用）', async () => {
    const registry = new SessionLogRegistry()
    const seq = seqStub()
    const seeder = new SessionLogSeeder({
      registry,
      scanner: { readSeedEntries: async () => { throw new Error('scan boom') } },
      seq,
    })
    await expect(seeder.seed('s4')).resolves.toBe(false)
    expect(registry.get('s4')).toBeUndefined()
    expect(seq.seq).toBe(0)
  })
})
