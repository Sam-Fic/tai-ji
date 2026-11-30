/**
 * chat-log 恢复路径种子（T-f F6，docs/chat-log/t1-rootcause.md §4 F6）：
 *
 * 锁定语义（任务书 F6，2026-11-30 修订）：
 * - 种子挂点 = 恢复内核内、lifecycle 恢复**之前**、onRestoreSuccess 之前（respawn 的 restore
 *   闭包头部）——全部恢复入口（惰性 ensureActive / 手动 session.restore RPC /
 *   startup-reattach）经 facade.restoreSession 收敛到该内核，翻转原因随入口透传；
 * - 种子先于 notice 发布：崩溃恢复横幅（notice{pi-respawn}）等恢复窗口内发布的记录才进得了
 *   新纪元的日志——旧形态种子挂 facade 尾部、惰性 ensureActive 直连 ensureRestored 绕过
 *   facade，该路径永不种子，notice 被 ChatLogRecordSink.recordize 的「未建日志即 no-op」门
 *   丢弃（T2 段 3.5「notice{skill} 0 条」的根因）；
 * - 种子先于 lifecycle 恢复的任何 publish：runtime 重启形态（新进程）的 seq 契约 = epoch
 *   记录占首个 seq、records[0].seq === 1（api.md「epoch 翻转」行）——排在其后实测 epoch 记录
 *   落到 seq 15（恢复期 publish 占号），契约破灭且翻转信令被重订阅基线 seqGate 吞掉；
 * - 无重试 / 无定时 / 无轮询：种子失败 = 显式降级（history 继续文件直读），恢复本身照常成功。
 *
 * 构造模式 = session-service-w07-bus.test.ts 的集成环境（真实 SessionService + 真实
 * MessageBus + 共享 SessionLogRegistry），恢复执行内核经 spy lifecycle.restoreSession 替身
 * （白盘访问理由同 session-history-engine-bundle.test.ts 的 spyRestoreKernel）。替身体内
 * 复刻真实 registerSession 的 occupancy 宣告 publish——bus 会话状态由此重建（继承
 * clearSession 登记的 seq 高水位），种子编排的「扫描前快照 vs 预留基线」对账才成立
 * （崩溃后 clearSession 删状态、高水位保留，无任何 publish 时 currentSeq=0 而 reserveSeq
 * 继承高水位 → 对账误判「序号空间被并发推进」而放弃本轮种子）。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/chat-log-restore-seed.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SessionService } from '../session-service.js'
import { MessageBus } from '../../message-bus/message-bus.js'
import { SessionLogRegistry } from '../../session-log/session-log.js'
import type { IMessageBroker } from '../../../interfaces.js'
import type { IPiEngine, IProcessManager } from '../../ports/pi-engine.js'
import type { SessionSummary, ServerMessage } from '@taiji/shared'

const SID = 'sess-chatlog-restore-seed'
const CWD = '/test/chatlog-restore'

/** 种子扫描产物（history-reader 同窗读出的透传；两条消息 entry = 一个已完成回合）。 */
const SEED_ENTRIES = [
  { type: 'message', id: 'e-user', parentId: null, timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: 'hi', timestamp: 1 } },
  { type: 'message', id: 'e-assistant', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'assistant', content: 'yo', timestamp: 2 } },
]

function makeClient(): IPiEngine {
  return {
    getCommands: vi.fn(async () => []),
    getState: vi.fn(async () => ({
      sessionName: 'restore-seed',
      thinkingLevel: 'low',
      model: { id: 'test-model', provider: 'test-provider' },
      pendingMessageCount: 0,
    })),
    getSessionStats: vi.fn(async () => ({
      contextUsage: { tokens: 100, contextWindow: 128000, percent: 0.1 },
    })),
  } as unknown as IPiEngine
}

/**
 * 构造真实 SessionService + 真实 MessageBus（共享 registry）+ chat-log 绑定。
 * pm.onSessionExit 捕获 handler 供测试显式触发 pi 崩溃（真实崩溃收敛链）。
 */
function makeEnv() {
  const registry = new SessionLogRegistry()
  const bus = new MessageBus(undefined, undefined, undefined, registry)
  const broadcasts: ServerMessage[] = []
  const broker = { broadcast: vi.fn((m: ServerMessage) => { broadcasts.push(m) }) } as unknown as IMessageBroker
  const client = makeClient()

  let exitHandler: ((sessionId: string, code: number | null, stderr: string) => void) | null = null
  const pm = {
    onSessionExit: vi.fn((h: (sessionId: string, code: number | null, stderr: string) => void) => { exitHandler = h }),
    getClient: vi.fn(() => client),
  } as unknown as IProcessManager

  const svc = new SessionService(
    pm,
    broker,
    () => ({ attach: vi.fn(), detach: vi.fn() }),
    '/test/project-root',
    {} as never,
    { getDefaultModel: () => ({ provider: 'test-provider', modelId: 'test-model' }) } as never,
    { scanSessions: vi.fn(() => []), extractSessionOutcome: vi.fn(() => null), persistSessionEnd: vi.fn() } as never,
    { pruneStaleCache: vi.fn(), readGitInfo: vi.fn(() => undefined) } as never,
    {} as never,
  )
  svc.setMessageBus(bus)
  // 对齐组合根（index.ts:1132）：registry 与 bus 的 seq 原语同源注入，翻转公告经
  // broadcastChatLogRecord 走出站批（不二次记录化）。
  const epochBroadcasts: string[] = []
  svc.setChatLog({
    registry,
    seq: bus,
    epochBroadcast: {
      broadcastEpochFrame: (sid) => {
        epochBroadcasts.push(sid)
        const frame = registry.epochFrame(sid)
        if (frame !== undefined) bus.broadcastChatLogRecord(sid, frame)
      },
    },
  })

  // 种子扫描 port：historyReader 私有字段经类型收窄访问（spyRestoreKernel 同款白盘路径），
  // 返回值 = 一个已完成回合的文件侧 entry。
  const historyReader = (svc as unknown as {
    historyReader: { readSeedEntries: (sid: string, q?: unknown) => Promise<unknown> }
  }).historyReader
  vi.spyOn(historyReader, 'readSeedEntries').mockResolvedValue({
    entries: SEED_ENTRIES,
    truncated: false,
    loadedTurns: 1,
    totalTurnsEstimate: 1,
  })

  return {
    svc, bus, registry, client, epochBroadcasts,
    triggerExit: (code: number | null = null) => {
      if (!exitHandler) throw new Error('onSessionExit handler not registered')
      exitHandler(SID, code, 'stderr tail')
    },
  }
}

/** 恢复执行内核 spy：替身体内复刻 registerSession 的 occupancy 宣告 publish（见文件头）。 */
function spyRestoreKernel(svc: SessionService, bus: MessageBus) {
  const lc = (svc as unknown as { lifecycle: { restoreSession: (sid: string) => Promise<SessionSummary> } }).lifecycle
  return vi.spyOn(lc, 'restoreSession').mockImplementation(async () => {
    bus.publish(SID, {
      type: 'session.occupancy',
      payload: { sessionId: SID, turn: 'idle', compacting: false, bash: false, handingOff: false },
    })
    return { id: SID } as unknown as SessionSummary
  })
}

/** 日志记录按 kind 过滤。 */
function recordsOfKind(registry: SessionLogRegistry, kind: string) {
  return (registry.get(SID)?.recordsSnapshot ?? []).filter((r) => r.kind === kind)
}

describe('chat-log 恢复路径种子（T-f F6：种子在恢复内核成功尾部，先于 notice 发布）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('惰性恢复路径（ensureActive → facade → 内核）种子化日志：种子段在场、epoch≥1', async () => {
    const { svc, bus, registry, triggerExit } = makeEnv()
    await svc.initializeManagedSession(SID, makeClient(), CWD, 'restore-seed')
    await vi.advanceTimersByTimeAsync(1) // flush 四实例播种 refetch

    // pi 崩溃：真实 exit 收敛链（removeSessionEntry → 含 chat-log dispose + bus.clearSession）
    triggerExit(137)
    const kernelSpy = spyRestoreKernel(svc, bus)
    // 崩溃后日志已随销毁链 dispose——恢复前无日志（recordize 的 no-op 门前提）
    expect(registry.get(SID)).toBeUndefined()

    // 惰性恢复入口（用户向死 session 发消息的 ensureActive 路径）
    // 内核替身不重开进程也不落 Map 条目 → facade 的 getSummary 落空（恢复替身的artifact），
    // 种子与 notice 发布已在内核内完成，断言不受该 throw 影响。
    await expect(svc.ensureActive(SID)).rejects.toThrow('summary unavailable')

    const log = registry.get(SID)
    expect(log).toBeDefined()
    expect(log!.seeded).toBe(true)
    expect(log!.epoch).toBeGreaterThanOrEqual(1)
    // 种子段 = 文件侧 entry 记录（records.length > 0，api.md「冷启动种子」挂点）
    expect(recordsOfKind(registry, 'entry')).toHaveLength(SEED_ENTRIES.length)
    // 种子段 seq 延续崩溃前的 seq 空间（clearSession 登记高水位、getOrCreateSession 继承）
    const seqs = log!.recordsSnapshot.map((r) => r.seq)
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b))
    kernelSpy.mockRestore()
  })

  it('notice{pi-respawn} 在种子之后发布 → 入日志（F6 顺序契约：恢复窗口记录不再被 no-op 门丢弃）', async () => {
    const { svc, bus, registry, triggerExit } = makeEnv()
    await svc.initializeManagedSession(SID, makeClient(), CWD, 'restore-seed')
    await vi.advanceTimersByTimeAsync(1)

    triggerExit(137)
    const kernelSpy = spyRestoreKernel(svc, bus)
    await expect(svc.ensureActive(SID)).rejects.toThrow('summary unavailable')

    // 崩溃恢复横幅记录化：notice 记录在新种子的日志里（旧形态：无日志 → recordize no-op）
    const notices = recordsOfKind(registry, 'notice')
    expect(notices).toHaveLength(1)
    expect(notices[0]!.payload).toMatchObject({ sessionId: SID, kind: 'pi-respawn', variant: 'restored' })
    expect(notices[0]!.key).toMatch(/^n-[0-9a-f-]{36}$/)
    // 顺序可证：notice 的 seq 高于种子段末条（种子先完成、notice 后发布）
    const entrySeqs = recordsOfKind(registry, 'entry').map((r) => r.seq)
    expect(notices[0]!.seq).toBeGreaterThan(Math.max(...entrySeqs))
    kernelSpy.mockRestore()
  })

  it('手动 session.restore RPC 入口同样在成功尾部种子（facade 收敛点，翻转原因 restore）', async () => {
    const { svc, bus, registry } = makeEnv()
    // 未经 initializeManagedSession：restore 内核替身直接解析（手动 RPC 的激活形态）
    const kernelSpy = spyRestoreKernel(svc, bus)
    await expect(svc.restoreSession(SID)).rejects.toThrow('summary unavailable')

    const log = registry.get(SID)
    expect(log).toBeDefined()
    expect(log!.seeded).toBe(true)
    // 未种子化的首种子：'restore' 翻转变荫为普通首种子（epoch 1，无 epoch 记录）
    expect(log!.epoch).toBe(1)
    expect(recordsOfKind(registry, 'epoch')).toHaveLength(0)
    expect(recordsOfKind(registry, 'entry')).toHaveLength(SEED_ENTRIES.length)
    kernelSpy.mockRestore()
  })

  it('runtime 重启形态（reattach，新进程）：epoch 记录占首个 seq（records[0].seq === 1），恢复期 publish 取更高号', async () => {
    const { svc, bus, registry } = makeEnv()
    // 新进程形态：无 initializeManagedSession（无 seqHighWater、无既有日志），总线计数器从 0 起。
    // 内核替身复刻真实 restore 期间的 publish 批（occupancy 等 state 帧——占 seq、不入日志）。
    const publishedSeqs: number[] = []
    const lc = (svc as unknown as { lifecycle: { restoreSession: (sid: string) => Promise<SessionSummary> } }).lifecycle
    const kernelSpy = vi.spyOn(lc, 'restoreSession').mockImplementation(async () => {
      for (let i = 0; i < 3; i += 1) {
        const frame = {
          type: 'session.occupancy',
          payload: { sessionId: SID, turn: 'idle', compacting: false, bash: false, handingOff: false },
        } as unknown as ServerMessage
        bus.publish(SID, frame)
        publishedSeqs.push(frame.seq as number)
      }
      return { id: SID } as unknown as SessionSummary
    })
    await expect(svc.restoreSession(SID, { epochFlip: 'runtime-restart' })).rejects.toThrow('summary unavailable')

    const log = registry.get(SID)
    expect(log).toBeDefined()
    // 未种子化 + runtime-restart → 写 epoch 记录（flipWritesEpochRecord），epoch 1 → 翻到 2
    expect(log!.epoch).toBe(2)
    const records = [...log!.recordsSnapshot]
    expect(records[0]!.kind).toBe('epoch')
    // seq 契约（api.md「epoch 翻转」行）：epoch 记录占新进程首个 seq，种子段紧随、连续无断档
    expect(records[0]!.seq).toBe(1)
    expect(records[0]!.payload).toMatchObject({ reason: 'runtime-restart' })
    const entrySeqs = recordsOfKind(registry, 'entry').map((r) => r.seq)
    expect(entrySeqs).toEqual(entrySeqs.map((_, i) => i + 2))
    // 种子先于 lifecycle 恢复：恢复期的 publish 全部取高于种子段末条的 seq
    const seedLastSeq = records[records.length - 1]!.seq
    expect(publishedSeqs).toHaveLength(3)
    for (const s of publishedSeqs) expect(s).toBeGreaterThan(seedLastSeq)
    kernelSpy.mockRestore()
  })

  it('种子失败（扫描抛错）不阻断恢复：notice 仍发布、日志保持未种子化（显式降级）', async () => {
    const { svc, bus, registry, triggerExit } = makeEnv()
    await svc.initializeManagedSession(SID, makeClient(), CWD, 'restore-seed')
    await vi.advanceTimersByTimeAsync(1)
    const historyReader = (svc as unknown as {
      historyReader: { readSeedEntries: (sid: string, q?: unknown) => Promise<unknown> }
    }).historyReader
    vi.spyOn(historyReader, 'readSeedEntries').mockRejectedValue(new Error('scan boom'))

    triggerExit(137)
    const kernelSpy = spyRestoreKernel(svc, bus)
    // 种子失败不是恢复失败：ensureRestored 解析，facade 只因替身未注册条目而抛
    await expect(svc.ensureActive(SID)).rejects.toThrow('summary unavailable')

    // 日志未建（种子放弃）→ notice 记录被 no-op 门丢弃 = 显式降级形态，不抛不错
    expect(registry.get(SID)).toBeUndefined()
    expect(recordsOfKind(registry, 'notice')).toHaveLength(0)
    kernelSpy.mockRestore()
  })
})
