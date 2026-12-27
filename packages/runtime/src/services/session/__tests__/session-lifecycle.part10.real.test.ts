/** @real-impl src/infra/logger.ts, src/infra/pi/entry-tree-builder.ts, src/infra/pi/pi-config-store.ts, src/infra/pi/pi-paths.ts, src/infra/pi/pi-provider-store.ts, src/infra/pi/session-file-utils.ts, src/infra/pi/session-store.ts, src/infra/pi/turn-index-scanner.ts, src/interfaces.ts, src/services/archive/archive-paths.ts, src/services/archive/archive-service.ts, src/services/message-bus/message-bus.ts, src/services/plugin-service/session-data-store.ts, src/services/ports/config.ts, src/services/ports/git-info.ts, src/services/ports/pi-engine.ts, src/services/ports/session.ts, src/services/ports/turn-index-scanner.ts, src/services/session-history.ts, src/services/session/event-interpreter.ts, src/services/session/message-dispatcher.ts, src/services/session/notify-claims.ts, src/services/session/outbox-store.ts, src/services/session/restore-seeding.ts, src/services/session/runtime-checkpoint.ts, src/services/session/session-delivery-registry.ts, src/services/session/session-internal.ts, src/services/session/session-lifecycle.ts, src/services/session/session-mutation-guard.ts, src/services/session/session-records.ts, src/services/session/session-service.ts, src/services/session/types.ts, src/services/session/warmup-pi-slot.ts, src/services/workspace/workspace-service.ts, src/transport/session-manager-handler.ts, src/utils/errors.ts, src/utils/history-reverse-read.ts */
// 机械合并产物（跨目录合并，相对路径已重算）；源文件见各节横幅。
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type Mock, type MockInstance } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createEmptyOutboxState, type OutboxState, type OutboxStorage } from '@zhushanwen/session-delivery'
import { getSubagentMessageResultsDir } from '@zhushanwen/subagent-core'
import { CrashLogWriter, READ_PRECHECK_MAX_BYTES, decodeNewlineEscapes, type BatchDeleteResult, type CrashRunLogEvent, type Message, type ProviderId, type SegmentsMetadataEntry, type SegmentsMetadataFile, type ServerMessage, type SessionGroup, type SessionSummary } from '@taiji/shared'
import { RUN_CHECKPOINT_FAILED_PREFIX as CHECKPOINT_FAILED_PREFIX, RUN_CHECKPOINT_FAILED_RETENTION as DEFAULT_FAILED_SNAPSHOT_RETENTION, RUN_CHECKPOINT_FILENAME as CHECKPOINT_FILENAME, getAttachmentsDir, getDataDir, getSessionPluginDataPath } from '@taiji/shared/paths'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../test-guard/integration-gate.ts'
import { logger } from '../../../infra/logger.js'
import { PiConfigStore } from '../../../infra/pi/pi-config-store.js'
import { PiSessionStore } from '../../../infra/pi/session-store.js'
import { getConfigDir } from '../../../infra/pi/pi-paths.js'
import { scanTurnBoundariesForward, verifyTurnBoundaries } from '../../../infra/pi/turn-index-scanner.js'
import { type IEventAdapter, type IExtensionService, type IMessageBroker, type ISessionService } from '../../../interfaces.js'
import { SESSION_NOT_FOUND } from '../../../utils/errors.js'
import { SessionManagerHandler, extractSettleOutcomeFor, settleClaimsOnDeath, type SessionManagerHandlerOptions } from '../../../transport/session-manager-handler.js'
import { ArchiveError, ArchiveService } from '../../archive/archive-service.js'
import { scanLedgers } from '../../archive/archive-paths.js'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import { SessionDataStore, isSessionDataCleared } from '../../plugin-service/session-data-store.js'
import type { IConfigStore } from '../../ports/config.js'
import type { IGitInfoReader } from '../../ports/git-info.js'
import type { IPiEngine, IProcessManager, PiEventListener } from '../../ports/pi-engine.js'
import type { IProcessManager as IProcessManager_z2 } from '../../ports/pi-engine.js'
import type { ISessionStore } from '../../ports/session.js'
import type { ITurnIndexScanner } from '../../ports/turn-index-scanner.js'
import type { WorkspaceService } from '../../workspace/workspace-service.js'
import { applySessionOccupancyTransition } from '../event-interpreter.js'
import { MessageDispatcher } from '../message-dispatcher.js'
import { createClaimLedger, type ClaimLedger, type SettleOutcome } from '../notify-claims.js'
import { normalizeInactiveSessionFileIfNeeded, streamNormalizeSessionFile, stripSessionEndEntries, applyHeaderCwdFallback, type StreamingNormalizer } from '../restore-seeding.js'
import { RuntimeCheckpointStore, WRITE_FAILURE_LEDGER_THRESHOLD, WRITE_FAILURE_WARN_INTERVAL_MS, getRuntimeCheckpointStore, initRuntimeCheckpointStore } from '../runtime-checkpoint.js'
import { createSessionDeliveryRegistry, type SessionDeliveryRegistry } from '../session-delivery-registry.js'
import { type IDispatcherSessionOps, type ILifecycleSessionOps, type ISessionRegisterDeps } from '../session-internal.js'
import { SessionLifecycle } from '../session-lifecycle.js'
import { sessionMutationGuard } from '../session-mutation-guard.js'
import { encodeDirectiveText } from '../session-records.js'
import { SessionService } from '../session-service.js'
import type { ScannedSession } from '../types.js'
import { WarmupPiSlot, WARMUP_SLOT_SESSION_ID, isPiProcessAlive, type WarmupSlotSpawned, type WarmupSlotTarget } from '../warmup-pi-slot.js'
import { flushDelivery } from '../../../../test/helpers/flush-delivery.js'
import { createSetup as createSetup_z2 } from './helpers/session-service-setup.js'

const TEST_SESSION_FILE = join(tmpdir(), 'taiji-sl-p10', 'test-session-id.jsonl')
const FAKE_ROOT = join(tmpdir(), 'taiji-sl-p10-fake')

// ── vi.hoisted：在 vi.mock 工厂执行前就绪的 mock 句柄 ───────────────

/** scanPiSessions mock 的行形状（pushScannedSession helper 与 hoisted 声明共用）。 */
interface MockScannedSession { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
  id: string
  filePath: string
  cwd: string
  name: string | null
  lastModified: number
  timestamp: string
  size: number
  outcome: 'done' | 'error' | 'stopped' | null
  origin?: { kind: string }
  originSource?: 'meta' | 'fallback'
}

const mocks = vi.hoisted(() => ({
  mockScannedSessions: [] as Array<MockScannedSession>,
  // 可重新赋值：null 表示未配置 model
  defaultModel: {
    value: { provider: 'test-provider', modelId: 'test-model' } as
      { provider: string; modelId: string } | null,
  },
  refreshAllMock: vi.fn(),
  trashMock: vi.fn(),
  convertPiHistoryMock: vi.fn((raw: unknown) => raw),
  // entry-tree-builder.rebuildHistoryFromEntries mock：默认 identity-ish（返 entries 当 messages），
  // 单测按需 mockReturnValueOnce 控制重建结果。与 convertPiHistoryMock 同范式（隔离重建逻辑）。
  // [turn-boundary-index] getHistory 数据路径已不经该函数（history-reader 索引窗口编排）；
  // 保留 mock 仅因 PiSessionStore（infra）实装仍消费该符号，隔离其在其他用例中的重建逻辑。
  rebuildHistoryFromEntriesMock: vi.fn((entries: unknown[]): { messages: unknown[]; clientUuidMap: Map<string, string>; orphanToolResults?: unknown[] } => ({ messages: entries as unknown[], clientUuidMap: new Map<string, string>() })),
  getHistoryFromFilePathMock: vi.fn().mockResolvedValue([]),
}))

// ── 合并的 hoisted 状态 + 共享模块 mock ────────────────────────────

/** 结果回执通道（subagent-composer 2026-10-18）读侧的 getPiAgentDir 重定向目标
 * （hoisted：vi.mock 工厂内引用；缺省维持原静态值，回执用例临时切 tmpdir 代理目录）。 */
const piAgentDirRef = vi.hoisted(() => ({ dir: '/mock/taiji/agent' }))

vi.mock('../../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-paths.js')>()
  return {
    ...actual,
    getPiAgentDir: () => piAgentDirRef.dir,
  }
})

// warmup-pi-slot 双态 mock：缺省恒空槽（session-service 源需要，防 restoreSession 后台
// 补位吃掉 createSession 的 mockResolvedValueOnce 槽位）；warmup-pi-slot 节切真实实现。
const warmupSlotMockState = vi.hoisted(() => ({ stub: true }))

vi.mock('../../../services/session/warmup-pi-slot.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/session/warmup-pi-slot.js')>()
  class WarmupPiSlotMock extends actual.WarmupPiSlot {
    take(target: Parameters<typeof actual.WarmupPiSlot.prototype.take>[0]) {
      if (warmupSlotMockState.stub) return { kind: 'empty' as const }
      return super.take(target)
    }
    warm(target: Parameters<typeof actual.WarmupPiSlot.prototype.warm>[0]): void {
      if (warmupSlotMockState.stub) return
      super.warm(target)
    }
  }
  return { ...actual, WarmupPiSlot: WarmupPiSlotMock }
})

/** scanPiSessions mock 的行数组（vi.mock 工厂闭包引用，必须在模块顶层）。 */
const { mockScannedSessions } = mocks

// ======================================================================
// ← src/__tests__/session-lifecycle-restore-seeding.test.ts
// ======================================================================

/**
 * U2/U9 restore/create 播种测试（composer-model-session-isolation 设计 §3.3 D2，r3 校准）。
 *
 * 验证 restoreSession 在 switchSession 成功后 get_state 读回生效 model+thinkingLevel，
 * 通过 registerSession 新参 metaOverride 播种。r3 校准：metaOverride 恒提供（读回成功/
 * 失败两路径同构），每字段独立走「读回值 → 扫描 meta 值 → ''」兜底链——restore 任何
 * 情况不播种全局默认（D2 不采用记录：全局默认播种 = restore 窗口显示他 session 的假值，违 G4）。
 *
 * [缓存治理 U8a W3/W4] restore 播种不再写任何持久层（原写点⑤ sidecar 自愈已退役，
 * 持久层唯一写方 = pi JSONL；兜底扫描 meta 值 U7 起即反向读 JSONL 真值）。原写点③/⑤
 * 正断言随写点退役改写为「磁盘零写入」负检查。
 *
 * 测试场景（r3 校准后）：
 * 1. 读回成功全字段 → 播种真值
 * 2. 读回成功部分字段 → 缺字段回落扫描 meta 值再 '' 占位
 * 3. 读回失败 + 扫描 meta 部分字段 → 有值字段播种扫描值、缺字段播种 ''
 * 4. 读回失败 + 扫描 meta 双无值 → metaOverride {modelId:'', thinkingLevel:''}（不回落全局默认）
 * 5. hydrateBindingMeta restore='none' 不覆写播种值（D1 生效验证）
 *
 * 运行：cd packages/runtime && pnpm vitest run src/__tests__/session-lifecycle-restore-seeding.test.ts
 */












// applyHeaderCwdFallback 自 session-lifecycle 迁出（max-lines 行数合规），权威源在本文件同目录。

// ======================================================================
// ← src/__tests__/warmup-pi-slot.test.ts（本节置于文件前部：其用例先于下节 U2 的
// vi.doMock 注册执行，防 doMock 残留泄漏进本节的动态 import）
// ======================================================================

/**
 * 预热空 pi 单槽单测（session-cold-switch-perf u2-warmup-slot）。
 *
 * 验收覆盖：
 * ① 槽状态机全路径：取用三道检查（槽空 / 签名不匹配 / 探活失败 / 命中）+ 失败即空槽 +
 *    消费驱动补位（无自动重试，下次消费重试）；
 * ② 签名不匹配弃槽回退行为等价断言（接线层：弃槽销毁 + 回退 pm.createSession 现状链；
 *    命中层：rekey 到目标会话而非 createSession）；
 * ③ 冷启动槽恒空断言（构造零副作用、无启动期接线——无消费即无 spawn）；
 * ④ P4 命中率日志四态结构化断言（hit / signature-mismatch / empty / process-dead 各一行）。
 * 附：reattach 让位（busy 时补位单次同步跳过，槽保持空待后续消费重试）。
 *
 * 全部用 mock 进程句柄（pid/exited/kill 字面量）与注入时钟，无真实子进程 / 真实 RPC。
 */

// 本节 import 增量（其余与文件头部 import 集合重合，已去重）

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('warmup-pi-slot', () => {
beforeAll(() => { warmupSlotMockState.stub = false })
afterAll(() => { warmupSlotMockState.stub = true })
// ── mock 原语 ────────────────────────────────────────────────

/** 冲刷微任务 + 定时器 0 队列（补位 spawn 的 then 链落地）。 */
const flushAsync = async (): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
}

function makeFakeClient(pid: number | null = process.pid, exited = false): IPiEngine {
  // 默认 pid = 测试进程自身（必然存活）——探活是真实 process.kill(pid, 0)，字面量 pid
  // 会被 OS 判 ESRCH 而误入 process-dead 分支。
  return {
    pid,
    exited,
    kill: vi.fn(async () => {}),
  } as unknown as IPiEngine
}

/** 可注入失败序列的 spawn 桩：calls 记录消费参数，failures 队首非空时本次 spawn 抛错。 */
function makeSpawnPool() {
  const calls: Array<{ slotSessionId: string; target: WarmupSlotTarget }> = []
  const clients: IPiEngine[] = []
  const failures: unknown[] = []
  const spawn = vi.fn(async (slotSessionId: string, target: WarmupSlotTarget): Promise<WarmupSlotSpawned> => {
    calls.push({ slotSessionId, target })
    if (failures.length > 0) throw failures.shift()
    const client = makeFakeClient()
    clients.push(client)
    return { client, allExtPaths: [`ext-for-${target.presetId}`] }
  })
  return { calls, clients, failures, spawn }
}

interface HarnessOptions { // oe-exempt:20261029:test:测试 harness 参数包（单文件局部，非架构契约）
  spawnPool?: ReturnType<typeof makeSpawnPool>
  isReattachBusy?: () => boolean
}

function makeSlot(options: HarnessOptions = {}): {
  slot: WarmupPiSlot
  spawn: ReturnType<typeof makeSpawnPool>
  destroy: ReturnType<typeof vi.fn>
  busy: { value: boolean }
} {
  const spawn = options.spawnPool ?? makeSpawnPool()
  const destroy = vi.fn(async () => {})
  const busy = { value: false }
  const slot = new WarmupPiSlot({
    spawnSlotProcess: spawn.spawn,
    destroySlotProcess: destroy,
    isReattachBusy: options.isReattachBusy ?? (() => busy.value),
  })
  return { slot, spawn, destroy, busy }
}

const TARGET_A: WarmupSlotTarget = { presetId: 'preset-a', cwd: '/proj/a' }
const TARGET_B: WarmupSlotTarget = { presetId: 'preset-b', cwd: '/proj/a' }

/** 测试侧翻转 fake 进程的退出标记（IPiEngine.exited 对消费者只读，fake 对象运行时可写）。 */
function markExited(client: IPiEngine): void {
  ;(client as { exited: boolean }).exited = true
}

/** 预热到「槽已填充」态：一次 empty 消费触发补位 + 冲刷异步链。 */
async function warmViaConsume(slot: WarmupPiSlot, target: WarmupSlotTarget): Promise<void> {
  expect(slot.take(target).kind).toBe('empty')
  await flushAsync()
}

// ── ① 槽状态机：取用三道检查 ─────────────────────────────────

describe('WarmupPiSlot 取用三道检查', () => {
  let logSpy: ReturnType<typeof vi.spyOn>
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    logSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it('检查① 槽空：回退 empty，并按消费目标触发补位', async () => {
    const { slot, spawn } = makeSlot()
    const result = slot.take(TARGET_A)
    expect(result).toEqual({ kind: 'empty' })
    await flushAsync()
    expect(spawn.calls).toEqual([{ slotSessionId: WARMUP_SLOT_SESSION_ID, target: TARGET_A }])
  })

  it('检查③通过 = 命中：返回槽进程句柄（用后不回收）+ 槽立刻补位', async () => {
    const { slot, spawn } = makeSlot()
    await warmViaConsume(slot, TARGET_A)
    const warmedClient = spawn.clients[0]

    const result = slot.take(TARGET_A)
    expect(result).toEqual({
      kind: 'hit',
      client: warmedClient,
      allExtPaths: [`ext-for-${TARGET_A.presetId}`],
      fellBackFromPresetId: undefined,
    })
    // 取用即转移所有权：不杀被取用进程（归目标会话生命周期管理），槽补位新空进程。
    expect(warmedClient.kill).not.toHaveBeenCalled()
    await flushAsync()
    expect(spawn.calls).toHaveLength(2)
    expect(spawn.calls[1]?.target).toEqual(TARGET_A)
  })

  it('检查② 参数签名不匹配：弃槽销毁 + 回退 + 按目标会话参数补位', async () => {
    const { slot, spawn, destroy } = makeSlot()
    await warmViaConsume(slot, TARGET_A)
    const slotClient = spawn.clients[0]

    const result = slot.take(TARGET_B)
    expect(result).toEqual({ kind: 'signature-mismatch' })
    // 弃槽 = 杀掉槽进程（fire-and-forget，不阻塞回退链）。
    expect(destroy).toHaveBeenCalledTimes(1)
    await flushAsync()
    // 后台按目标会话参数补位（§3.3-2 检查②）。
    expect(spawn.calls[1]?.target).toEqual(TARGET_B)
    // 槽进程被销毁而非复用（状态残留不可证伪 → 一次性消费）。
    expect(slotClient.kill).not.toHaveBeenCalled()
  })

  it('检查③ 探活失败（进程死）：清槽回退，不立即补位（等下次消费）', async () => {
    const { slot, spawn, destroy } = makeSlot()
    await warmViaConsume(slot, TARGET_A)
    markExited(spawn.clients[0]!)

    const result = slot.take(TARGET_A)
    expect(result).toEqual({ kind: 'process-dead' })
    expect(destroy).toHaveBeenCalledTimes(1)
    await flushAsync()
    // 死亡环境里补位再死 = 空转：本消费不触发补位（§3.3-2 补位策略段）。
    expect(spawn.calls).toHaveLength(1)
  })

  it('补位在途（spawning）：消费视同槽空回退，不重复触发 spawn', async () => {
    let release!: (s: WarmupSlotSpawned) => void
    const gate = new Promise<WarmupSlotSpawned>((resolve) => { release = resolve })
    const spawn = vi.fn((_id: string, target: WarmupSlotTarget) => {
      void target
      return gate
    })
    const slot = new WarmupPiSlot({
      spawnSlotProcess: spawn,
      destroySlotProcess: vi.fn(async () => {}),
      isReattachBusy: () => false,
    })

    expect(slot.take(TARGET_A).kind).toBe('empty')
    // spawn 在途期间再次消费：视同槽空（不阻塞冷切），不重复 spawn。
    expect(slot.take(TARGET_A).kind).toBe('empty')
    expect(spawn).toHaveBeenCalledTimes(1)

    release({ client: makeFakeClient(), allExtPaths: [] })
    await flushAsync()
    // 槽就绪后同签名消费 = 命中。
    expect(slot.take(TARGET_A).kind).toBe('hit')
  })
})

// ── ①（续）失败即空槽 + 消费驱动补位 ─────────────────────────

describe('WarmupPiSlot 失败即空槽 + 消费驱动补位', () => {
  let logSpy: ReturnType<typeof vi.spyOn>
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    logSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it('补位 spawn 失败：槽保持空 + 无自动重试；下次消费经检查①天然重试', async () => {
    const pool = makeSpawnPool()
    pool.failures.push(new Error('spawn failed (transient)'))
    const { slot, spawn } = makeSlot({ spawnPool: pool })

    // 首次消费：补位失败，槽保持空。
    expect(slot.take(TARGET_A).kind).toBe('empty')
    await flushAsync()
    expect(spawn.calls).toHaveLength(1)
    expect(warnSpyHas('slot refill failed')).toBe(true)

    // 无自动重试：无消费时槽保持空（无定时器驱动）。
    await flushAsync()
    expect(spawn.calls).toHaveLength(1)

    // 下次消费：empty 分支顺带再触发补位（消费即天然重试点）→ 本次成功填槽。
    expect(slot.take(TARGET_A).kind).toBe('empty')
    await flushAsync()
    expect(spawn.calls).toHaveLength(2)
    expect(slot.take(TARGET_A).kind).toBe('hit')
  })
})

// ── ② 签名不匹配弃槽回退：接线层行为等价断言 ─────────────────

describe('restoreSession 接线（session-lifecycle）', () => {
  let logSpy: ReturnType<typeof vi.spyOn>
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    logSpy.mockRestore()
    warnSpy.mockRestore()
  })

  // 动态 import（避免 ESM 循环，形态同 session-lifecycle-restore-seeding.test.ts）。
  let SessionLifecycle: typeof import('../session-lifecycle.js').SessionLifecycle
  let tmpDir: string

  // transform 预热：session-lifecycle 模块图在 worker 内首载 = vite transform 冷编译
  // ~4s（单跑 verbose 实测首个接线用例 4381ms、后续用例 ~40ms），gate 全量满载下放大
  // 即顶满用例超时窗与 2s 慢用例门禁。beforeAll 预热付一次冷编译（hookTimeout 显式
  // 30s 留满载余量），beforeEach 的 resetModules 后 import 命中 transform 缓存。
  beforeAll(async () => {
    await import('../session-lifecycle.js')
  }, 30_000)

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'warmup-slot-wiring-'))
    vi.resetModules()
    const mod = await import('../session-lifecycle.js')
    SessionLifecycle = mod.SessionLifecycle
  })
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function makeSessionFile(sid: string): string {
    const filePath = join(tmpDir, `${sid}.jsonl`)
    writeFileSync(filePath, `{"type":"session","cwd":"${tmpDir}"}\n`)
    return filePath
  }

  function makeWiring(overrides?: { presetBySid?: Record<string, string> }): {
    lifecycle: InstanceType<typeof SessionLifecycle>
    pm: {
      createSession: ReturnType<typeof vi.fn>
      destroySession: ReturnType<typeof vi.fn>
      rekey: ReturnType<typeof vi.fn>
    }
    clientsBySid: Map<string, IPiEngine>
  } {
    const presetBySid = overrides?.presetBySid ?? { 'sid-a': 'preset-a', 'sid-b': 'preset-b' }
    const clientsBySid = new Map<string, IPiEngine>()
    const spawnClient = (sid: string): IPiEngine => {
      const client = makeFakeClient()
      // 附着链保真：switchSession 记录附着目标，getState 回读同值（真实 pi 的
      // switch_session 永久重绑语义）→ I1 附着断言真实走到比对分支且通过，不落 skip。
      const state: { sessionFile: string | undefined } = { sessionFile: undefined }
      ;(client as unknown as Record<string, unknown>).switchSession = vi.fn(async (filePath: string) => {
        state.sessionFile = filePath
      })
      ;(client as unknown as Record<string, unknown>).getState = vi.fn(async () => ({
        sessionId: sid,
        sessionFile: state.sessionFile,
      }))
      ;(client as unknown as Record<string, unknown>).setSessionName = vi.fn(async () => {})
      clientsBySid.set(sid, client)
      return client
    }

    const createSession = vi.fn(async (sessionId: string, _cwd: string, _options?: unknown) => spawnClient(sessionId))
    const destroySession = vi.fn(async () => {})
    const rekey = vi.fn()
    const pm = { createSession, destroySession, rekey, getClient: vi.fn(() => undefined), onSessionExit: vi.fn(() => () => {}) } as unknown as IProcessManager

    const svc = {
      findScannedSession: vi.fn((sid: string) => sid in presetBySid
        ? {
          id: sid,
          filePath: makeSessionFile(sid),
          cwd: tmpDir,
          timestamp: new Date().toISOString(),
          name: sid,
          outcome: null,
          lastModified: Date.now(),
          size: 100,
          launchPresetId: presetBySid[sid],
        }
        : undefined),
      getLaunchPresetOptions: vi.fn(async () => undefined),
      getExtensionPaths: vi.fn(async () => []),
      getSkillPaths: vi.fn(() => []),
      getReplaceSystemPrompt: vi.fn(() => undefined),
      toSummary: vi.fn((s: Record<string, unknown>) => ({ id: String(s.id), label: 'test', cwd: tmpDir, status: 'idle' as const, lastActiveAt: 0 })),
      fetchAndBroadcastContext: vi.fn(async () => {}),
      removeSessionEntry: vi.fn(),
      notifySessionCreated: vi.fn(),
      getActiveSummaries: vi.fn(() => []),
    } as unknown as ILifecycleSessionOps

    const registerDeps = {
      adapterFactory: vi.fn((): IEventAdapter => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter),
      getMessageBus: vi.fn(() => null),
      broadcastGlobal: vi.fn(),
    } as unknown as ISessionRegisterDeps

    const lifecycle = new SessionLifecycle(
      svc,
      pm,
      { getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })) } as unknown as IConfigStore,
      { scanSessions: vi.fn(() => []) } as unknown as ISessionStore,
      {} as unknown as WorkspaceService,
      registerDeps,
    )
    return { lifecycle, pm: { createSession, destroySession, rekey }, clientsBySid }
  }

  it('签名不匹配：弃槽销毁（槽 id）+ 回退 pm.createSession 现状链（行为等价断言）', async () => {
    const { lifecycle, pm } = makeWiring()

    // 首次冷切：槽空 → 回退现状链建 sid-a + 后台补位（槽进程 = createSession(槽 id)）。
    await lifecycle.restoreSession('sid-a')
    expect(pm.createSession).toHaveBeenCalledWith(
      WARMUP_SLOT_SESSION_ID,
      tmpDir,
      expect.objectContaining({ inheritSessionModel: true }),
    )
    await flushAsync()

    // 第二次冷切不同 preset 会话：签名不匹配 → 弃槽销毁 + 回退现状链建 sid-b。
    await lifecycle.restoreSession('sid-b')
    expect(pm.destroySession).toHaveBeenCalledWith(WARMUP_SLOT_SESSION_ID)
    expect(pm.createSession).toHaveBeenCalledWith(
      'sid-b',
      tmpDir,
      expect.objectContaining({ inheritSessionModel: true }),
    )
  })

  it('命中：槽进程 rekey 到目标会话（归属转移），不经 createSession 重开', async () => {
    const { lifecycle, pm, clientsBySid } = makeWiring({ presetBySid: { 'sid-a': 'preset-a', 'sid-b': 'preset-a' } })

    await lifecycle.restoreSession('sid-a')
    await flushAsync()
    const slotClient = clientsBySid.get(WARMUP_SLOT_SESSION_ID)
    expect(slotClient).toBeDefined()

    // 同 preset 同 cwd 的第二次冷切：三道检查全过 → rekey 归属转移（tee 树随迁 + exit 反查正确）。
    await lifecycle.restoreSession('sid-b')
    expect(pm.rekey).toHaveBeenCalledWith(WARMUP_SLOT_SESSION_ID, 'sid-b')
  })
})

// ── ③ 冷启动槽恒空（无启动期接线）────────────────────────────

describe('冷启动槽恒空', () => {
  let logSpy: ReturnType<typeof vi.spyOn>
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    logSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it('构造零副作用：不 spawn、不挂定时器（无启动期预热接线）', async () => {
    const { slot, spawn } = makeSlot()
    expect(spawn.calls).toHaveLength(0)
    await flushAsync()
    // 无任何消费驱动下，槽保持空 = 冷启动（lastViewedAtBySession 空表、无 switch）恒空。
    expect(slot.take(TARGET_A).kind).toBe('empty')
  })
})

// ── ④ P4 命中率结构化日志（四态）─────────────────────────────

describe('P4 命中率日志（消费路径一行结构化）', () => {
  let logSpy: ReturnType<typeof vi.spyOn>
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    logSpy.mockRestore()
    warnSpy.mockRestore()
  })

  function outcomeLines(): string[] {
    return logSpy.mock.calls
      .map((args: unknown[]) => args.map(String).join(' '))
      .filter((line: string) => line.startsWith('[warmup] slot outcome='))
  }

  it('四态各产生一行 outcome=<态> 结构化日志', async () => {
    const { slot, spawn } = makeSlot()

    // empty。
    slot.take(TARGET_A)
    expect(outcomeLines().at(-1)).toContain('outcome=empty')
    await flushAsync()

    // hit。
    slot.take(TARGET_A)
    expect(outcomeLines().at(-1)).toContain('outcome=hit')
    await flushAsync()

    // signature-mismatch：以不同签名消费（弃槽 + 按目标参数补位）。
    slot.take(TARGET_B)
    expect(outcomeLines().at(-1)).toContain('outcome=signature-mismatch')
    await flushAsync()

    // process-dead：补位就绪（槽 = B）后标记退出，同签名消费命中检查③。
    markExited(spawn.clients.at(-1)!)
    slot.take(TARGET_B)
    expect(outcomeLines().at(-1)).toContain('outcome=process-dead')

    // 四态各恰一行（本用例内每种 outcome 恰好消费一次）。
    const outcomes = outcomeLines().map((line) => line.replace('[warmup] slot outcome=', '').split(' ')[0])
    expect(outcomes).toEqual(['empty', 'hit', 'signature-mismatch', 'process-dead'])
  })
})

// ── reattach 让位（§3.3-6）───────────────────────────────────

describe('WarmupPiSlot reattach 让位', () => {
  let logSpy: ReturnType<typeof vi.spyOn>
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    logSpy.mockRestore()
    warnSpy.mockRestore()
  })

  it('reattach 活跃：补位单次同步跳过；busy 解除后下次消费重试补位', async () => {
    const { slot, spawn, busy } = makeSlot()

    // busy 期间消费：回退照常（不阻塞冷切），补位跳过（无 spawn）。
    busy.value = true
    expect(slot.take(TARGET_A).kind).toBe('empty')
    await flushAsync()
    expect(spawn.calls).toHaveLength(0)

    // busy 解除：下次消费经检查①（槽空）天然重试补位。
    busy.value = false
    expect(slot.take(TARGET_A).kind).toBe('empty')
    await flushAsync()
    expect(spawn.calls).toEqual([{ slotSessionId: WARMUP_SLOT_SESSION_ID, target: TARGET_A }])
  })
})


// ── 断言辅助 ─────────────────────────────────────────────────

function warnSpyHas(substring: string): boolean {
  return vi.mocked(console.warn).mock.calls.some((args) => args.map(String).join(' ').includes(substring))
}

});

// ── mock 辅助 ────────────────────────────────────────────────

function makeMockAdapter(): IEventAdapter {
  return { attach: vi.fn(), detach: vi.fn() } as unknown as IEventAdapter
}

function makeRegisterDeps(): ISessionRegisterDeps {
  return {
    adapterFactory: vi.fn(() => makeMockAdapter()),
    getMessageBus: vi.fn(() => null),
    broadcastGlobal: vi.fn(),
  }
}

function makeConfigStore(defaultModel?: { provider: string; modelId: string }): IConfigStore {
  return {
    getDefaultModel: vi.fn(() => defaultModel ?? { provider: 'test-provider', modelId: 'test-model' }),
  } as unknown as IConfigStore
}

function makeSessionStore(): ISessionStore {
  return {
    scanSessions: vi.fn(() => []),
    refreshAll: vi.fn(),
    invalidateScanCache: vi.fn(),
    invalidateMetaCache: vi.fn(),
    persistPresetBinding: vi.fn(),
    persistProjectBinding: vi.fn(),
    persistAgentBinding: vi.fn(),
    trash: vi.fn(),
  } as unknown as ISessionStore
}

function makeScannedSession(overrides: Record<string, unknown> = {}) {
  return {
    id: 'test-session-id',
    filePath: TEST_SESSION_FILE,
    cwd: '/test',
    timestamp: new Date().toISOString(),
    name: 'test-session',
    outcome: null,
    lastModified: Date.now(),
    size: 100,
    launchPresetId: 'builtin:full',
    ...overrides,
  }
}

function makeSvc(overrides: Record<string, unknown> = {}): ILifecycleSessionOps {
  return {
    findScannedSession: vi.fn(() => makeScannedSession()),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    getExtensionPaths: vi.fn(async () => []),
    getSkillPaths: vi.fn(() => []),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    // W3：SessionSummary 三状态字段已删，toSummary mock 只回最小描述形状（断言读
    // lifecycle 注册表记录的 modelId/thinkingLevel 双写缓存字段，不经 summary）。
    toSummary: vi.fn((s: Record<string, unknown>) => ({ id: String(s.id), label: 'test', cwd: '/test', status: 'idle' as const, lastActiveAt: 0 } as SessionSummary)),
    fetchAndBroadcastContext: vi.fn(async () => {}),
    removeSessionEntry: vi.fn(),
    notifySessionCreated: vi.fn(),
    getActiveSummaries: vi.fn(() => []),
    ...overrides,
  } as unknown as ILifecycleSessionOps
}

function makePm(clientStateData?: Record<string, unknown> | Error): IProcessManager {
  const client: Partial<IPiEngine> = {
    switchSession: vi.fn(async () => {}),
    getState: vi.fn(async () => {
      if (clientStateData instanceof Error) throw clientStateData
      return clientStateData ?? { sessionId: 'test-session-id', sessionFile: TEST_SESSION_FILE }
    }),
    setSessionName: vi.fn(async () => {}),
  }
  return {
    createSession: vi.fn(async () => client as IPiEngine),
    destroySession: vi.fn(async () => {}),
    getClient: vi.fn(() => undefined),
    rekey: vi.fn(),
    onSessionExit: vi.fn(() => () => {}),
  } as unknown as IProcessManager
}

// ── 测试 ─────────────────────────────────────────────────────

/**
 * 集成门控说明（TAIJI_TEST_INTEGRATION，SSOT = test-guard/integration-gate.ts）：
 * 本 describe 的 beforeEach 经 vi.resetModules() + 动态 import 加载 session-lifecycle 真模块图，
 * 冷编译成本由首个用例支付——runtime 全量满并行落盘 junit 实测场景 1 达 2.81s（超默认组 2s
 * 阈值，docs/TEST-STRATEGY.md「新写测试判据」），后续用例命中 vite 变换缓存仅毫秒级；单跑
 * 本文件场景 1 亦 788ms。判据第三档（负载下拉长无稳定上界）不满足单测层「只测逻辑、高负载
 * 极快」定位，且只挂首例会把冷编译成本转嫁给场景 2，故整 describe 挂门控：本地默认跳过，
 * CI 与按改动范围触发时 TAIJI_TEST_INTEGRATION=1 真跑（run 命令见 e2e-map E2E-INTEG-73）。
 * applyHeaderCwdFallback describe（纯字符串变换，零 IO）留无门控默认组。
 */
// ── applyHeaderCwdFallback（自 test/session-file-utils.test.ts 并入，随 SUT 归位）──
// F3 归一化管线内 header cwd 降级，纯字符串变换。权威源在本目录 restore-seeding.ts:104。

describe('applyHeaderCwdFallback（F3 归一化管线内 header cwd 降级，纯字符串变换）', () => {
  it('替换首行 session header 的 cwd，其余 entry 原样保留', () => {
    const content = [
      JSON.stringify({ type: 'session', version: 3, id: 'test-id', cwd: '/dead/cwd', timestamp: '2025-01-01T00:00:00Z' }),
      JSON.stringify({ type: 'message', id: 'u1', message: { role: 'user', content: [] } }),
      JSON.stringify({ type: 'message', id: 'a1', message: { role: 'assistant', content: [] } }),
    ].join('\n') + '\n'

    const patched = applyHeaderCwdFallback(content, '/home/fallback')

    const lines = patched.split('\n')
    const header = JSON.parse(lines[0])
    expect(header.cwd).toBe('/home/fallback')
    // 其他 header 字段与后续 entry 字节不变（只动 cwd）
    expect(header.id).toBe('test-id')
    expect(header.version).toBe(3)
    expect(lines[1]).toBe(JSON.stringify({ type: 'message', id: 'u1', message: { role: 'user', content: [] } }))
    expect(lines[2]).toBe(JSON.stringify({ type: 'message', id: 'a1', message: { role: 'assistant', content: [] } }))
    // 末尾换行保留（pi _persist 期望每行以 \n 结尾，与 stripSessionEndEntries 契约一致）
    expect(patched.endsWith('\n')).toBe(true)
  })

  it('首行非 session 类型 → 原样返回（防御，与原 patchSessionCwd 同语义）', () => {
    const content = JSON.stringify({ type: 'other', cwd: '/old' }) + '\n'
    expect(applyHeaderCwdFallback(content, '/new')).toBe(content)
  })

  it('首行 JSON 损坏 → 原样返回不抛', () => {
    const content = 'not-json\nmore\n'
    expect(applyHeaderCwdFallback(content, '/new')).toBe(content)
  })

  it('空文本 → 原样返回', () => {
    expect(applyHeaderCwdFallback('', '/new')).toBe('')
  })
})

// ======================================================================
// ← src/__tests__/session-manager-prune-fixes.test.ts
// ======================================================================

describe('session-manager-prune-fixes', () => {
/**
 * session-free-interconnect 修剪波次修复升格单测（runtime 侧 17 条发现，prune-fixes-runtime
 * 报告的回归锚）。每条修复一个 test，test 名以发现 id 开头（reproCmd 以 `-t "<发现 id>"`
 * 单点触发；card-07-1 注释腿的 reproCmd 是 rg 断言，不在本文件）。
 *
 * 断言口径：对外可观察行为（回包 / watch 应答 / undelivered 计数 / 注入替身是否被触碰），
 * 不断言内部标记位。替身模式复用 session-manager-handler.test.ts 的装配（mock
 * ISessionService / delivery + 真 ClaimLedger）。
 *
 * 文件含 mkdtemp 真文件系统协作用例（card-05-1/2/3/4/07-3 的读失败/非常规文件形态必须
 * 真文件承载）→ 按 test-guard/integration-fs-pool.json 门控：默认单测档不收集，
 * TAIJI_TEST_INTEGRATION=1 时真跑（reproCmd 已带）。所有临时目录 mkdtemp 自隔离。
 */


















const PARENT = 'sid-parent'
const VALID_NID = 'sm-12345678-1234-4234-8234-123456789012'
const TARGET_NOT_FOUND_ERROR = 'target session not found'
const TARGET_NOT_FOUND_HINT =
  'the id is unknown, deleted, or archived — re-list with list_sessions instead of retrying the same id'

function makeMockSessionService(overrides: Partial<ISessionService> = {}): ISessionService {
  return {
    create: vi.fn(),
    sendMessage: vi.fn(),
    getHistory: vi.fn(),
    getSummary: vi.fn().mockImplementation(() => makeSessionSummary({ id: 's1' })),
    listPersistedSessions: vi.fn().mockReturnValue([]),
    abort: vi.fn().mockResolvedValue(undefined),
    delete: vi.fn().mockResolvedValue(undefined),
    clearSessionOutcome: vi.fn(),
    getRpcClient: vi.fn(),
    getActiveSessionIds: vi.fn(),
    getSession: vi.fn().mockReturnValue(undefined),
    ...overrides,
  } as unknown as ISessionService
}

function makeMockDelivery(overrides: Partial<SessionDeliveryRegistry> = {}): SessionDeliveryRegistry {
  return {
    getOrCreateDelivery: vi.fn().mockReturnValue({
      sendChecked: vi.fn().mockResolvedValue(undefined),
      send: vi.fn(),
      flush: vi.fn(),
      depth: vi.fn().mockReturnValue(0),
      dispose: vi.fn(),
    }),
    sendDirect: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
    disposeAll: vi.fn(),
    ...overrides,
  } as unknown as SessionDeliveryRegistry
}

const spawnedLedgers: ClaimLedger[] = []

function makeMockOptions(overrides: Partial<SessionManagerHandlerOptions> = {}): SessionManagerHandlerOptions {
  const claims = overrides.claims ?? createClaimLedger()
  spawnedLedgers.push(claims)
  return {
    sessionService: makeMockSessionService(),
    delivery: makeMockDelivery(),
    sendExtensionUiResponse: vi.fn(() => true),
    notifySessionChanged: vi.fn(),
    claims,
    ...overrides,
    // claims 覆盖后仍登记同一实例（above spread 不重复登记）
  }
}

afterEach(() => {
  while (spawnedLedgers.length > 0) spawnedLedgers.pop()!.dispose()
  // DR-1：守卫单例是跨用例共享事实源——断言失败中断未走 finally 时防御性清空，不污染后续用例
  sessionMutationGuard.resetForTests()
})

function makeSessionSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's1',
    label: 'test-label',
    cwd: '/test/cwd',
    status: 'active',
    lastActiveAt: Date.now(),
    spawnSource: 'agent',
    parentAgentSessionId: PARENT,
    ...overrides,
  }
}

function respondAt(opts: SessionManagerHandlerOptions, call = 0): Record<string, unknown> {
  const mock = opts.sendExtensionUiResponse as ReturnType<typeof vi.fn>
  return JSON.parse(mock.mock.calls[call]![2] as string) as Record<string, unknown>
}

/** mkdtemp 自隔离临时目录登记（afterEach 统一清理；chmod 000 目录由用例自行恢复权限后再删） */
const tempDirs: string[] = []
function makeTempDir(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `sfi-prune-${tag}-`))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

/** 真 ledger 上 arm+受理回执（send 形态） */
function armSent(ledger: ClaimLedger, parentSid: string, notifyId: string, sessionId: string): void {
  expect(ledger.arm({ parentSid, notifyId, kind: 'claim', sessionId })).toEqual({ ok: true })
  expect(ledger.markInjected(parentSid, notifyId)).toBe(true)
}

// ─── card-03-2 / card-02-2 / card-03-3：变更中守卫（delete/archive await 窗口）─────────

describe('变更中守卫（card-03-2 / card-02-2 / card-03-3）', () => {
  /** pending delete 场景：delete 挂在手动 promise 上模拟 destroySession/cascade await 窗口。
   * DR-1：真装配下守卫 acquire/release 在服务层门面（SessionService.delete 内 try/finally）——
   * mock 模拟同一行为：delete 被调时 acquire、手动 release 时配对释放（handler 不再自维护登记）。 */
  function makePendingDeleteOptions(): { opts: SessionManagerHandlerOptions; release: () => void } {
    let release: () => void = () => {}
    const opts = makeMockOptions({
      sessionService: makeMockSessionService({
        getSummary: vi.fn().mockImplementation((sid: string) => (sid === 's1' ? makeSessionSummary({ id: 's1' }) : undefined)),
        delete: vi.fn().mockImplementation((sid: string) => {
          sessionMutationGuard.acquire(sid)
          return new Promise<void>((res) => {
            release = () => {
              sessionMutationGuard.release(sid)
              res()
            }
          })
        }),
      }),
    })
    return { opts, release: () => release() }
  }

  it('card-03-2: delete 死亡收尾 await 窗口内，新 send 在门口被拒、status 判不存在；窗口关闭恢复可寻址', async () => {
    const { opts, release } = makePendingDeleteOptions()
    const handler = new SessionManagerHandler(opts)
    const deleting = handler.handle('req-del', PARENT, 'delete', { sessionId: 's1' })
    // await 窗口内：send 在存在性门口被拒（统一 TARGET_NOT_FOUND 文案），delivery 不被触碰
    await handler.handle('req-send', PARENT, 'send', { sessionId: 's1', prompt: 'hello' })
    expect(respondAt(opts, 0).error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(respondAt(opts, 0).hint).toBe(TARGET_NOT_FOUND_HINT)
    expect(opts.delivery.getOrCreateDelivery).not.toHaveBeenCalled()
    // status 同窗判不存在（变更中 → not_found）
    await handler.handle('req-status', PARENT, 'status', { sessionId: 's1' })
    expect(respondAt(opts, 1)).toEqual({ status: 'not_found', undeliveredResults: 0 })
    // 窗口关闭后恢复可寻址
    release()
    await deleting
    await handler.handle('req-send-2', PARENT, 'send', { sessionId: 's1', prompt: 'hello' })
    // index 2 = delete 完成回包；send-2 在 index 3
    expect(respondAt(opts, 2)).toEqual({ sessionId: 's1', deleted: true })
    expect(respondAt(opts, 3)).toEqual({ queued: true, willNotify: false })
  })

  it('card-02-2: 变更中窗口内带 notifyId 的 send 被拒且零写入记录（watch 长挂根因关闭）', async () => {
    const { opts, release } = makePendingDeleteOptions()
    const handler = new SessionManagerHandler(opts)
    const deleting = handler.handle('req-del', PARENT, 'delete', { sessionId: 's1' })
    await handler.handle('req-send', PARENT, 'send', { sessionId: 's1', prompt: 'hello', notifyId: VALID_NID })
    expect(respondAt(opts, 0).error).toBe(TARGET_NOT_FOUND_ERROR)
    // 关键断言：claim 未写入记录——窗口内 arm 会被死亡收尾漏掉，watch 将永挂（card-02-2 根因）
    expect(opts.claims!.getClaim(PARENT, VALID_NID)).toBeUndefined()
    // 迟到的 watch 也 fail-closed（查无 claim 即结束，不挂等）
    await handler.handle('req-watch', PARENT, 'watch', { notifyId: VALID_NID })
    expect(respondAt(opts, 1)).toEqual({ reason: 'cancelled' })
    release()
    await deleting
  })

  it('card-03-3: 并发 archive∥delete —— 第二个变更型 action 在门口被拒（互斥）', async () => {
    let releaseArchive: () => void = () => {}
    // DR-1：守卫 acquire 在归档执行体（ArchiveService.archive）——mock 模拟同一行为
    const archive = vi.fn().mockImplementation((sid: string) => {
      sessionMutationGuard.acquire(sid)
      return new Promise<void>((res) => {
        releaseArchive = () => {
          sessionMutationGuard.release(sid)
          res()
        }
      })
    })
    const opts = makeMockOptions({
      archiveService: { archive } as unknown as ArchiveService,
      sessionService: makeMockSessionService({
        getSummary: vi.fn().mockImplementation((sid: string) => (sid === 's1' ? makeSessionSummary({ id: 's1' }) : undefined)),
      }),
    })
    const handler = new SessionManagerHandler(opts)
    const archiving = handler.handle('req-arch', PARENT, 'archive', { sessionId: 's1' })
    await handler.handle('req-del', PARENT, 'delete', { sessionId: 's1' })
    // 第二个变更型 action 在门口被拒：统一文案 + 执行体不被触碰
    expect(respondAt(opts, 0).error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(opts.sessionService.delete).not.toHaveBeenCalled()
    expect(archive).toHaveBeenCalledTimes(1) // 在途 archive 不受扰
    releaseArchive()
    await archiving
  })
})

// ─── card-03-1 / card-08-1 / card-01-2：死亡 catch-up 与 abort 语义 ──────────────────

describe('死亡 catch-up 与 abort 语义（card-03-1 / card-08-1 / card-01-2）', () => {
  it('card-03-1: send 回包→watch 之间目标死亡——迟到 watch 走 catch-up 拿真实死亡原因（非 fail-closed 静默吞）', async () => {
    const opts = makeMockOptions({
      sessionService: makeMockSessionService({
        getSummary: vi.fn().mockImplementation((sid: string) => (sid === 's1' ? makeSessionSummary({ id: 's1' }) : undefined)),
      }),
    })
    const handler = new SessionManagerHandler(opts)
    // send 受理（queued + willNotify=true）；extension 尚未开 watch（跨一次 LLM 工具往返）
    await handler.handle('req-send', PARENT, 'send', { sessionId: 's1', prompt: 'hello', notifyId: VALID_NID })
    expect(respondAt(opts, 0)).toEqual({ queued: true, willNotify: true })
    // 窗口内目标被删除：死亡收尾（真实链 = delete 死亡处置汇聚点 settleClaimsOnDeath('delete')）
    settleClaimsOnDeath(opts.claims!, 's1', 'delete', handler.watchRespond, () => undefined)
    expect(opts.claims!.onRespond(PARENT, VALID_NID, false)).toBe('kept')
    // 迟到 watch → catch-up 应答真实死亡原因 'deleted'（非 fail-closed 'cancelled' 静默吞通知）
    await handler.handle('req-watch', PARENT, 'watch', { notifyId: VALID_NID })
    expect(respondAt(opts, 1)).toEqual({ reason: 'deleted', sessionId: 's1', deathSeq: 1, fulfillsN: 1 })
    expect(opts.claims!.onRespond(PARENT, VALID_NID, true)).toBe('absent')
  })

  it('card-08-1: abort 只清发起方自己的 claim——他父债权留给真实收尾链结算（DR-11：settle(\'stopped\') 兑现，非死亡处置）', async () => {
    const NID_A = 'sm-12345678-1234-4234-8234-123456789013'
    const NID_B = 'sm-12345678-1234-4234-8234-123456789014'
    const opts = makeMockOptions()
    const handler = new SessionManagerHandler(opts)
    armSent(opts.claims!, 'parent-a', NID_A, 's1')
    opts.claims!.openWatch('parent-a', NID_A, 'w-a')
    armSent(opts.claims!, 'parent-b', NID_B, 's1') // B 无 watch（工具往返窗口）
    // A 对共享目标 abort（DR-11：abort 只停回合、进程保留——旧测试把它建模成进程死亡、
    // 锚在死亡收尾链上，不实，已改锚真实兑现链）
    await handler.handle('req-abort', 'parent-a', 'abort', { sessionId: 's1' })
    expect(respondAt(opts, 0)).toEqual({ reason: 'cancelled', sessionId: 's1' }) // 只 A 收 cancelled
    expect(opts.claims!.getClaim('parent-a', NID_A)).toBeUndefined()
    // 关键断言：B 的债权零损伤（第三方 abort 不再静默作废他人承诺）
    expect(opts.claims!.getClaim('parent-b', NID_B)?.dispatched).toBe(true)
    // 真实兑现链（DR-11 回归锚从死亡结算改为真实流程）：agent_settled('stopped') →
    // settle(X,'stopped') 兑现 B 的承诺 → B 迟到 watch 收快照应答（词形 stopped）
    opts.claims!.settle('s1', 'stopped')
    await handler.handle('req-watch-b', 'parent-b', 'watch', { notifyId: NID_B })
    expect(respondAt(opts, 2)).toEqual({ reason: 'stopped', sessionId: 's1', settleSeq: 1, fulfillsN: 1 })
  })

  it('card-01-2: abort 动作失败 → 调用方收错误、债权零损伤（副作用后置，先 abort 后 claims）', async () => {
    const opts = makeMockOptions({
      sessionService: makeMockSessionService({
        // client 缺席窗口：dispatcher abort 抛内核原文
        abort: vi.fn().mockRejectedValue(new Error('Session s1 not found')),
      }),
    })
    const handler = new SessionManagerHandler(opts)
    armSent(opts.claims!, PARENT, VALID_NID, 's1')
    opts.claims!.openWatch(PARENT, VALID_NID, 'w-1')
    await handler.handle('req-abort', PARENT, 'abort', { sessionId: 's1' })
    // 失败则调用方收错误（card-07-2 映射），债权不动、无 cancel respond
    expect(respondAt(opts, 0).error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(opts.claims!.getClaim(PARENT, VALID_NID)?.dispatched).toBe(true)
  })
})

// ─── card-05-1 / card-05-2 / card-05-3：settle 读链 fail-visible ────────────────────

describe('settle 读链 fail-visible（card-05-1 / card-05-2 / card-05-3）', () => {
  /** 对齐 sessionStore.extractSessionOutcome 的吞错语义（INVAR-tail-7：读错误不抛，返回 null） */
  const swallowAndNull = (f: string): SettleOutcome => {
    try {
      readFileSync(f, 'utf-8')
    } catch {
      /* 读失败吞掉（真实 extractSessionOutcome 对 EACCES 等同形） */
    }
    return null
  }

  function ledgerWithClaim(): ClaimLedger {
    const ledger = createClaimLedger()
    armSent(ledger, PARENT, VALID_NID, 's1')
    return ledger
  }

  it('card-05-1: settle 依据读失败（chmod 000）→ 显式失败不冒充 completed；可读无依据仍 completed', () => {
    const dir = makeTempDir('05-1')
    const sessionFile = join(dir, 'session.jsonl')
    writeFileSync(sessionFile, '{}\n')
    const ledger = ledgerWithClaim()
    chmodSync(sessionFile, 0o000)
    // 读失败（开放探测 EACCES）→ 显式失败词形（通知报 failed），不是 completed
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, swallowAndNull)).toBe('error')
    // 对照：可读且确无依据 → null（genuine 无依据仍映射 completed，口径不变）
    chmodSync(sessionFile, 0o644)
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, swallowAndNull)).toBe(null)
  })

  it('card-05-2: 提取链抛错（目录占位 EISDIR / 提取器 throw）→ fail-visible 失败，不再穿透滞留', () => {
    const dir = makeTempDir('05-2')
    const ledger = ledgerWithClaim()
    // 形态①：session 文件被目录占位（EISDIR 家族）——lstat 前置判非常规 → 显式失败
    const dirAsFile = join(dir, 'session.jsonl')
    mkdirSync(dirAsFile)
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile: dirAsFile }, swallowAndNull)).toBe('error')
    // 形态②：常规文件 + 提取链抛错——异常在提取裁决点收口为显式失败，不穿透订阅者链
    const regular = join(dir, 'ok.jsonl')
    writeFileSync(regular, '{}\n')
    const throwing = vi.fn(() => {
      throw new Error('EISDIR: illegal operation on a directory, read')
    })
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile: regular }, throwing)).toBe('error')
  })

  it('card-05-3: 非常规文件绝不进入读链——settle 读不触碰注入读函数；归档簿记扫描 warn+跳过不阻塞', () => {
    const dir = makeTempDir('05-3')
    const ledger = ledgerWithClaim()
    // settle 腿：目录占位 sessionFile（与 FIFO 同走 isFile 前置——非常规一律不进读链，
    // 杜绝 openSync/readFileSync 永久阻塞且无超时兜底的形态）
    const dirAsFile = join(dir, 'session.jsonl')
    mkdirSync(dirAsFile)
    const realRead = vi.fn((f: string): SettleOutcome => {
      readFileSync(f, 'utf-8') // 若前置失效，读目录抛 EISDIR（FIFO 形态则是永久阻塞）
      return null
    })
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile: dirAsFile }, realRead)).toBe('error')
    expect(realRead).not.toHaveBeenCalled() // 读链未进入（FIFO 挂起主线程的构造性防线）
    // 归档簿记扫描腿：桶内 *.archive.json 被目录占位 → warn + 跳过 + 空列表，绝不阻塞
    const root = join(dir, 'archive')
    const bucket = join(root, 'bucket')
    mkdirSync(bucket, { recursive: true })
    mkdirSync(join(bucket, 'x.archive.json'))
    const warn = vi.fn()
    expect(scanLedgers(root, warn)).toEqual([])
    expect(warn.mock.calls.some((c) => String(c[0]).includes('非常规文件'))).toBe(true)
  })
})

// ─── card-05-4 / card-07-3：归档根可读性前置（不静默降级成「无归档」假象）──────────────

describe('归档根可读性前置（card-05-4 / card-07-3）', () => {
  function makeUnreadableRoot(): { dir: string; root: string; restore: () => void } {
    const dir = makeTempDir('05-4')
    const root = join(dir, 'archive-root')
    mkdirSync(root)
    chmodSync(root, 0o000)
    return { dir, root, restore: () => chmodSync(root, 0o700) }
  }

  function makeListOptions(root: string): { opts: SessionManagerHandlerOptions; listArchiveEntries: ReturnType<typeof vi.fn> } {
    const listArchiveEntries = vi.fn().mockReturnValue([])
    const opts = makeMockOptions({
      archiveService: { archiveRoot: root, listArchiveEntries } as unknown as ArchiveService,
      sessionService: makeMockSessionService({ listPersistedSessions: vi.fn().mockReturnValue([]) }),
    })
    return { opts, listArchiveEntries }
  }

  it('card-05-4: 归档根不可读 → list includeArchived 可操作错误（不静默呈现无归档假象）', async () => {
    const { root, restore } = makeUnreadableRoot()
    try {
      const { opts, listArchiveEntries } = makeListOptions(root)
      const handler = new SessionManagerHandler(opts)
      await handler.handle('req-1', PARENT, 'list', { includeArchived: true })
      const response = respondAt(opts)
      expect(String(response.error)).toContain('archive storage root is not readable')
      expect(listArchiveEntries).not.toHaveBeenCalled() // 前置检查拦截，不进入静默空扫描
    } finally {
      restore()
    }
  })

  it('card-07-3: 归档根 readdir EACCES（scanLedgers 静默空形态）→ handler 前置检查显式报错', async () => {
    const { root, restore } = makeUnreadableRoot()
    try {
      // archive-service 语义未改（对照）：根不可读时 scanLedgers 仍静默空、零 warn——
      // 「不可读」与「从未归档」的区分职责由 handler 前置检查承担
      const warn = vi.fn()
      expect(scanLedgers(root, warn)).toEqual([])
      expect(warn).not.toHaveBeenCalled()
      // handler 侧：includeArchived 不再静默呈现「无归档」
      const { opts, listArchiveEntries } = makeListOptions(root)
      const handler = new SessionManagerHandler(opts)
      await handler.handle('req-1', PARENT, 'list', { includeArchived: true })
      expect(String(respondAt(opts).error)).toContain('archive storage root is not readable')
      expect(listArchiveEntries).not.toHaveBeenCalled()
    } finally {
      restore()
    }
  })

  it('DR2-4: stat ENOENT 二分——坏链接归档根（lstat 可见）→ 可操作错误不静默空；lstat 也 ENOENT（从未归档）放行；非 ENOENT stat 失败同错误腿', async () => {
    const dir = makeTempDir('dr24')
    // 腿1：dangling symlink（外置盘未挂载形态）——stat ENOENT 但 lstat 可见 → 错误腿（L6：
    // 修复前静默放行成「无归档」假象）
    const dangling = join(dir, 'dangling-root')
    symlinkSync(join(dir, 'unmounted-target'), dangling)
    const danglingList = vi.fn().mockReturnValue([])
    const danglingOpts = makeMockOptions({
      archiveService: { archiveRoot: dangling, listArchiveEntries: danglingList } as unknown as ArchiveService,
      sessionService: makeMockSessionService({ listPersistedSessions: vi.fn().mockReturnValue([]) }),
    })
    const danglingHandler = new SessionManagerHandler(danglingOpts)
    await danglingHandler.handle('r-1', PARENT, 'list', { includeArchived: true })
    const danglingResp = respondAt(danglingOpts)
    expect(String(danglingResp.error)).toContain('archive storage root is not readable')
    expect(String(danglingResp.error)).toContain('dangling symlink')
    expect(danglingList).not.toHaveBeenCalled() // 不进入静默空扫描
    // 腿2：lstat 也 ENOENT（路径真不存在）= 从未归档的合法空态 → 放行，list 正常走扫描
    const absent = join(dir, 'never-archived-root')
    const absentList = vi.fn().mockReturnValue([])
    const absentOpts = makeMockOptions({
      archiveService: { archiveRoot: absent, listArchiveEntries: absentList } as unknown as ArchiveService,
      sessionService: makeMockSessionService({ listPersistedSessions: vi.fn().mockReturnValue([]) }),
    })
    const absentHandler = new SessionManagerHandler(absentOpts)
    await absentHandler.handle('r-2', PARENT, 'list', { includeArchived: true })
    expect(respondAt(absentOpts).error).toBeUndefined()
    expect(absentList).toHaveBeenCalled()
    // 腿3：非 ENOENT stat 失败（父目录不可搜索 → stat EACCES）→ 错误腿（不静默放行）
    const guarded = join(dir, 'guarded')
    mkdirSync(join(guarded, 'inner-root'), { recursive: true })
    chmodSync(guarded, 0o000)
    try {
      const guardedList = vi.fn().mockReturnValue([])
      const guardedOpts = makeMockOptions({
        archiveService: { archiveRoot: join(guarded, 'inner-root'), listArchiveEntries: guardedList } as unknown as ArchiveService,
        sessionService: makeMockSessionService({ listPersistedSessions: vi.fn().mockReturnValue([]) }),
      })
      const guardedHandler = new SessionManagerHandler(guardedOpts)
      await guardedHandler.handle('r-3', PARENT, 'list', { includeArchived: true })
      expect(String(respondAt(guardedOpts).error)).toContain('archive storage root is not readable')
      expect(guardedList).not.toHaveBeenCalled()
    } finally {
      chmodSync(guarded, 0o755) // 恢复父目录权限，mkdtemp 清理可删
    }
  })
})

// ─── card-07-5 / card-08-2 / card-06-2：记录集短路谓词与桶回收、search 钳位 ─────────────

describe('记录集谓词与输入上界（card-07-5 / card-08-2 / card-06-2）', () => {
  it('card-07-5: 短路谓词只计在途可兑现 claim——已结算/吸收态不触发 outcome 重读', () => {
    const dir = makeTempDir('07-5')
    const sessionFile = join(dir, 'session.jsonl')
    writeFileSync(sessionFile, '{}\n')
    const ledger = createClaimLedger()
    const readOutcome = vi.fn(() => 'done' as SettleOutcome)
    // 已结算保留记录（fulfilled 无 watch）：不触发重读
    armSent(ledger, PARENT, VALID_NID, 's1')
    ledger.settle('s1', 'done')
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, readOutcome)).toBe(null)
    expect(readOutcome).not.toHaveBeenCalled()
    ledger.arm({ parentSid: PARENT, notifyId: 'nid-2', kind: 'claim', sessionId: 's1' })
    ledger.markInjected(PARENT, 'nid-2')
    ledger.orphanByParent(PARENT)
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, readOutcome)).toBe(null)
    expect(readOutcome).not.toHaveBeenCalled()
    // 在途 injected：照常读
    ledger.arm({ parentSid: PARENT, notifyId: 'nid-3', kind: 'claim', sessionId: 's1' })
    ledger.markInjected(PARENT, 'nid-3')
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, readOutcome)).toBe('done')
    expect(readOutcome).toHaveBeenCalledTimes(1)
  })

  it('card-08-2: 父会话删除后父键死亡 catch-up 同步回收（身份键滞留面关闭）', () => {
    const ledger = createClaimLedger()
    ledger.arm({ parentSid: PARENT, notifyId: 'n1', kind: 'claim', sessionId: 't1' })
    ledger.arm({ parentSid: PARENT, notifyId: 'n2', kind: 'claim', sessionId: 't2' })
    ledger.orphanByParent(PARENT)
    expect(ledger.count()).toBe(0)
    ledger.arm({ parentSid: PARENT, notifyId: 'n3', kind: 'claim', sessionId: 't3' })
    ledger.onSessionDeath('t3', 'exit')
    expect(ledger.count()).toBe(1)
    ledger.clearSession(PARENT) // 父会话被删除
    expect(ledger.count()).toBe(0)
    expect(ledger.openWatch(PARENT, 'n3', 'w')).toEqual({ action: 'fail-closed' })
  })

  it('card-06-2: search 串钳位到 200 字符（截断即语义）；超大串不进扫描面匹配', async () => {
    const labeled = makeSessionSummary({ id: 'target-1', label: 'x'.repeat(200) + 'TAIL' })
    const opts = makeMockOptions({
      sessionService: makeMockSessionService({
        listPersistedSessions: vi.fn().mockReturnValue([{ cwd: '/w', sessions: [labeled] }]),
      }),
    })
    const handler = new SessionManagerHandler(opts)
    // 252 字符 search：未钳位则匹配不到（needle 长于 label），钳位后前 200 字符命中
    await handler.handle('req-1', PARENT, 'list', { search: 'x'.repeat(200) + 'TAIL-extra' })
    const found = respondAt(opts) as { sessions: Array<{ id: string }>; total: number }
    expect(found.total).toBe(1)
    expect(found.sessions[0]!.id).toBe('target-1')
    // 1MB search：钳位后无命中，不报错不崩溃
    await handler.handle('req-2', PARENT, 'list', { search: 'y'.repeat(1_000_000) })
    expect((respondAt(opts, 1) as { total: number }).total).toBe(0)
  })
})

// ─── card-06-1 / card-01-1 / card-07-2 / card-05-6：存在性判定与文案映射 ─────────────

describe('btw 边界与文案映射（card-06-1 / card-01-1 / card-07-2 / card-05-6）', () => {
  it('card-06-1: surface===btw 活跃线——按 id 寻址 action 全部判不存在（R5：旁路线不可被操作）', async () => {
    const btwSummary = makeSessionSummary({ id: 'btw-1', surface: 'btw' })
    const deleteFn = vi.fn().mockResolvedValue(undefined)
    const abortFn = vi.fn().mockResolvedValue(undefined)
    const archive = vi.fn().mockResolvedValue(undefined)
    const sessionService = makeMockSessionService({
      getSummary: vi.fn().mockImplementation((sid: string) => (sid === 'btw-1' ? btwSummary : undefined)),
      listPersistedSessions: vi.fn().mockReturnValue([]), // 扫描面不含 btw（scanner 只列 sidebar）
      delete: deleteFn,
      abort: abortFn,
    })
    const opts = makeMockOptions({ sessionService, archiveService: { archive } as unknown as ArchiveService })
    const handler = new SessionManagerHandler(opts)
    await handler.handle('r-status', PARENT, 'status', { sessionId: 'btw-1' })
    expect(respondAt(opts, 0)).toEqual({ status: 'not_found', undeliveredResults: 0 })
    await handler.handle('r-send', PARENT, 'send', { sessionId: 'btw-1', prompt: 'x' })
    expect(respondAt(opts, 1).error).toBe(TARGET_NOT_FOUND_ERROR)
    // 内存腿必须短路拒绝（守卫行承重性锚）：扫描面本就不含 btw，若内存腿放行会跌入
    // 磁盘回退全量扫描——断言零扫描调用，使「删除内存腿 btw 判否」在行为上可观察（变异可杀死）
    const lps = sessionService.listPersistedSessions as ReturnType<typeof vi.fn>
    expect(lps.mock.calls.length).toBe(0)
    await handler.handle('r-hist', PARENT, 'history', { sessionId: 'btw-1' })
    expect(respondAt(opts, 2).error).toBe(TARGET_NOT_FOUND_ERROR)
    await handler.handle('r-abort', PARENT, 'abort', { sessionId: 'btw-1' })
    expect(respondAt(opts, 3).error).toBe(TARGET_NOT_FOUND_ERROR)
    await handler.handle('r-del', PARENT, 'delete', { sessionId: 'btw-1' })
    expect(respondAt(opts, 4).error).toBe(TARGET_NOT_FOUND_ERROR)
    await handler.handle('r-arch', PARENT, 'archive', { sessionId: 'btw-1' })
    expect(respondAt(opts, 5).error).toBe(TARGET_NOT_FOUND_ERROR)
    // 执行体全部不被触碰
    expect(deleteFn).not.toHaveBeenCalled()
    expect(abortFn).not.toHaveBeenCalled()
    expect(archive).not.toHaveBeenCalled()
    expect(opts.delivery.getOrCreateDelivery).not.toHaveBeenCalled()
  })

  it('card-01-1: 门后目标消失——内核 not-found 原文不进回包，统一映射 + re-list hint', async () => {
    // send 腿：gate 通过后 restore 抛点原文（session-lifecycle restore 形态）
    const sendRejected = makeMockDelivery({
      getOrCreateDelivery: vi.fn().mockReturnValue({
        sendChecked: vi.fn().mockRejectedValue(
          new Error('Persisted session s1 not found — 该会话无已保存内容（进程在首次保存前退出），请新建会话'),
        ),
        send: vi.fn(),
        flush: vi.fn(),
        depth: vi.fn().mockReturnValue(0),
        dispose: vi.fn(),
      }),
    })
    const opts = makeMockOptions({ delivery: sendRejected })
    const handler = new SessionManagerHandler(opts)
    await handler.handle('req-send', PARENT, 'send', { sessionId: 's1', prompt: 'hello' })
    const sendResponse = respondAt(opts)
    expect(sendResponse.error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(sendResponse.hint).toBe(TARGET_NOT_FOUND_HINT)
    expect(JSON.stringify(sendResponse)).not.toContain('Persisted session') // 原文不进回包
    // delete 腾腿：delete 执行体抛「Session X not found」内核形态
    const optsDel = makeMockOptions({
      sessionService: makeMockSessionService({
        delete: vi.fn().mockRejectedValue(new Error('Session s1 not found (不在内存 Map 且磁盘无主文件，无归档对象)')),
      }),
    })
    const handlerDel = new SessionManagerHandler(optsDel)
    await handlerDel.handle('req-del', PARENT, 'delete', { sessionId: 's1' })
    const delResponse = respondAt(optsDel)
    expect(delResponse.error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(delResponse.hint).toBe(TARGET_NOT_FOUND_HINT)
    expect(JSON.stringify(delResponse)).not.toContain('不在内存 Map')
  })

  it('card-07-2: abort 在 client 缺席窗口——dispatcher 内部文案不泄露', async () => {
    const opts = makeMockOptions({
      sessionService: makeMockSessionService({
        abort: vi.fn().mockRejectedValue(new Error('Session s1 not found')),
      }),
    })
    const handler = new SessionManagerHandler(opts)
    await handler.handle('req-abort', PARENT, 'abort', { sessionId: 's1' })
    const response = respondAt(opts)
    expect(response.error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(JSON.stringify(response)).not.toContain('Session s1 not found') // dispatcher 原文不外泄
  })

  it('card-05-6: history/abort/delete/archive 的 not-found 回包带 re-list hint（与 send 对齐）', async () => {
    const opts = makeMockOptions({
      archiveService: { archive: vi.fn() } as unknown as ArchiveService,
      sessionService: makeMockSessionService({
        getSummary: vi.fn().mockReturnValue(undefined),
        listPersistedSessions: vi.fn().mockReturnValue([]),
      }),
    })
    const handler = new SessionManagerHandler(opts)
    await handler.handle('r-hist', PARENT, 'history', { sessionId: 'ghost' })
    expect(respondAt(opts, 0)).toEqual({ error: TARGET_NOT_FOUND_ERROR, hint: TARGET_NOT_FOUND_HINT })
    await handler.handle('r-abort', PARENT, 'abort', { sessionId: 'ghost' })
    expect(respondAt(opts, 1)).toEqual({ error: TARGET_NOT_FOUND_ERROR, hint: TARGET_NOT_FOUND_HINT })
    await handler.handle('r-del', PARENT, 'delete', { sessionId: 'ghost' })
    expect(respondAt(opts, 2)).toEqual({ error: TARGET_NOT_FOUND_ERROR, hint: TARGET_NOT_FOUND_HINT })
    await handler.handle('r-arch', PARENT, 'archive', { sessionId: 'ghost' })
    expect(respondAt(opts, 3)).toEqual({ error: TARGET_NOT_FOUND_ERROR, hint: TARGET_NOT_FOUND_HINT })
  })
})

// ─── 定向复审 DR-1..DR-8 / DR-11 回归（每条修复一个 test，断言对外可观察行为）────────

describe('定向复审 DR 回归（DR-1..DR-8 / DR-11）', () => {
  /** 与真实 extractSessionOutcome 同构的吞错替身（INVAR-tail-7：读错误不抛，返回 null） */
  const swallowAndNull = (f: string): SettleOutcome => {
    try {
      readFileSync(f, 'utf-8')
    } catch {
      /* 读失败吞掉 */
    }
    return null
  }

  function ledgerWithClaim(): ClaimLedger {
    const ledger = createClaimLedger()
    armSent(ledger, PARENT, VALID_NID, 's1')
    return ledger
  }

  it('DR-1: 守卫引用计数嵌套对称释放；GUI 删除窗口（同一事实源）内 agent send 零写入记录、status 判不存在、并发变更第二者门口互斥', async () => {
    // 腿a：引用计数嵌套（deleteByCwd 批内与并发单删同 id 二次 acquire → 先完成者不提前解除）
    sessionMutationGuard.acquire('gx')
    sessionMutationGuard.acquire('gx')
    expect(sessionMutationGuard.isMutating('gx')).toBe(true)
    sessionMutationGuard.release('gx')
    expect(sessionMutationGuard.isMutating('gx')).toBe(true) // 计数仍 1，窗口未关
    sessionMutationGuard.release('gx')
    expect(sessionMutationGuard.isMutating('gx')).toBe(false)
    // 腿b：GUI 发起的删除窗口（守卫已登记 = GUI session.delete await 中）——handler 查询
    // 同一守卫单例：send 零写入记录（DR-1 修复前 GUI 入口不经 handler，窗口内照常过门写入记录）
    sessionMutationGuard.acquire('s1')
    try {
      const opts = makeMockOptions({
        sessionService: makeMockSessionService({
          getSummary: vi.fn().mockImplementation((sid: string) => (sid === 's1' ? makeSessionSummary({ id: 's1' }) : undefined)),
        }),
      })
      const handler = new SessionManagerHandler(opts)
      await handler.handle('r-send', PARENT, 'send', { sessionId: 's1', prompt: 'hello', notifyId: VALID_NID })
      expect(respondAt(opts, 0).error).toBe(TARGET_NOT_FOUND_ERROR)
      expect(opts.claims!.getClaim(PARENT, VALID_NID)).toBeUndefined() // 零写入记录（watch 永挂根因关闭）
      await handler.handle('r-status', PARENT, 'status', { sessionId: 's1' })
      expect(respondAt(opts, 1)).toEqual({ status: 'not_found', undeliveredResults: 0 })
      // 并发变更型第二者（agent delete）在门口被拒，执行体不被触碰
      await handler.handle('r-del', PARENT, 'delete', { sessionId: 's1' })
      expect(respondAt(opts, 2).error).toBe(TARGET_NOT_FOUND_ERROR)
      expect(opts.sessionService.delete).not.toHaveBeenCalled()
    } finally {
      sessionMutationGuard.release('s1')
    }
    expect(sessionMutationGuard.isMutating('s1')).toBe(false) // 窗口关闭后恢复可寻址
  })

  it('DR-2: settle 前置扩到读链首站 sidecar——sidecar 目录占位（FIFO 同族）绝不进读链', () => {
    const dir = makeTempDir('dr2')
    const sessionFile = join(dir, 'session.jsonl')
    writeFileSync(sessionFile, '{}\n')
    mkdirSync(`${sessionFile}.meta.json`) // sidecar 被目录占位（FIFO 同族；card-05-3 同款替形）
    const ledger = ledgerWithClaim()
    const realRead = vi.fn(() => null)
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, realRead)).toBe('error')
    expect(realRead).not.toHaveBeenCalled() // 读链未进入（readFileSync 对 FIFO 永久阻塞的构造性防线）
  })

  it('DR-3: 死亡 catch-up 迟到 watch 送达成功 → 消费；失败保留（发起方可重试 watch）', () => {
    const okLedger = createClaimLedger()
    armSent(okLedger, PARENT, VALID_NID, 's1')
    okLedger.onSessionDeath('s1', 'delete')
    expect(okLedger.onRespond(PARENT, VALID_NID, true)).toBe('deleted')
    expect(okLedger.count()).toBe(0)
    const failLedger = createClaimLedger()
    armSent(failLedger, PARENT, VALID_NID, 's1')
    failLedger.onSessionDeath('s1', 'delete')
    expect(failLedger.onRespond(PARENT, VALID_NID, false)).toBe('kept')
    expect(failLedger.count()).toBe(1)
  })

  it('DR-4: 父死亡摘除与 clearSession 的叠加序（孤儿摘除后清理幂等）', () => {
    const ledger = createClaimLedger()
    ledger.arm({ parentSid: PARENT, notifyId: 'n1', kind: 'claim', sessionId: 't1' })
    const batch = ledger.orphanByParent(PARENT)
    expect(batch.orphaned.map((v) => v.notifyId)).toEqual(['n1'])
    expect(ledger.count()).toBe(0)
    ledger.clearSession(PARENT)
    expect(ledger.count()).toBe(0)
  })

  it('DR-5: 可读但损坏的依据（截断尾行）→ 显式失败；合法尾行与空文件仍 completed（既有口径不扩）', () => {
    const dir = makeTempDir('dr5')
    const sessionFile = join(dir, 'session.jsonl')
    const ledger = ledgerWithClaim()
    // 截断尾行（崩溃半写）：可读、无完整 session_end → 修复前 completed（谎报回合完成），现在显式失败
    writeFileSync(sessionFile, '{"type":"user"}\n{"type":"assistant","tex')
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, swallowAndNull)).toBe('error')
    // 合法尾行（无 session_end 记录）→ null → completed（口径不变，不扩语义）
    writeFileSync(sessionFile, '{"type":"user"}\n{"type":"assistant"}\n')
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, swallowAndNull)).toBe(null)
    // 空文件（零消息）→ 无非空行 → 校验通过 → null（可读无依据仍 completed）
    writeFileSync(sessionFile, '')
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, swallowAndNull)).toBe(null)
    // 超长单行（> 64KB 窗口）：行首不在窗口内 → 扩窗重读，不误报损坏
    const bigLine = JSON.stringify({ type: 'big', text: 'y'.repeat(200 * 1024) })
    writeFileSync(sessionFile, `${bigLine}\n`)
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile }, swallowAndNull)).toBe(null)
  })

  it('DR-6: symlink→常规 JSONL 照常 settle；链接到目录仍拦；symlink 归档根与簿记照常可读（坏链接/主文件 ENOENT 腿随 DR2-1 收口移出，见 DR2-1 用例）', async () => {
    const dir = makeTempDir('dr6')
    const ledger = ledgerWithClaim()
    // 腿1：链接到常规 JSONL 的 session 文件——修复前 lstat 判非文件每回合误报 failed，现在照常 null
    const real = join(dir, 'real.jsonl')
    writeFileSync(real, '{}\n')
    const link = join(dir, 'linked.jsonl')
    symlinkSync(real, link)
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile: link }, swallowAndNull)).toBe(null)
    // 腿3：链接到目录（非常规目标）仍被 stat 捕获 → 显式失败（FIFO 语义不变）
    const dirTarget = join(dir, 'dir-target')
    mkdirSync(dirTarget)
    const linkToDir = join(dir, 'link-to-dir.jsonl')
    symlinkSync(dirTarget, linkToDir)
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile: linkToDir }, swallowAndNull)).toBe('error')
    // 腿4：symlink 归档根 → 目录照常放行（修复前 lstat 判非目录误报 not readable）；
    // symlink 簿记（→ 常规文件）照常进扫描列表
    const root = join(dir, 'real-archive-root')
    mkdirSync(join(root, 'bucket'), { recursive: true })
    writeFileSync(
      join(root, 'bucket', 'x.archive.json'),
      JSON.stringify({ sessionId: 'a1', name: 'n', originalFile: 'x.jsonl', cwd: '/w', archivedAt: new Date().toISOString(), rawBytes: 0, status: 'staging', summary: null }),
    )
    const linkedRoot = join(dir, 'linked-archive-root')
    symlinkSync(root, linkedRoot)
    const listArchiveEntries = vi.fn().mockReturnValue([])
    const opts = makeMockOptions({
      archiveService: { archiveRoot: linkedRoot, listArchiveEntries } as unknown as ArchiveService,
      sessionService: makeMockSessionService({ listPersistedSessions: vi.fn().mockReturnValue([]) }),
    })
    const handler = new SessionManagerHandler(opts)
    await handler.handle('r-list', PARENT, 'list', { includeArchived: true })
    expect(respondAt(opts).error).toBeUndefined() // 不再误报 archive storage root is not readable
    expect(listArchiveEntries).toHaveBeenCalled()
    const warn = vi.fn()
    expect(scanLedgers(linkedRoot, warn).length).toBe(1) // symlink 簿记照常扫描
    expect(warn).not.toHaveBeenCalled()
  })

  it('DR-7: ArchiveError（message 含 not found 子串）只透传 code 不改写；非内核词形不误映射；内核精确词形仍映射 + re-list hint', async () => {
    // 腿1：archive 抛 ArchiveError（路径含 "not found" 子串）——修复前被通用映射改写成
    // target session not found + re-list hint 而 code 仍是 archive_io_error（自相矛盾回包）
    const archive = vi.fn().mockRejectedValue(new ArchiveError('archive_io_error', '归档搬移失败: /data/not found dir/x.jsonl (EACCES)'))
    const opts = makeMockOptions({
      archiveService: { archive } as unknown as ArchiveService,
      sessionService: makeMockSessionService({
        getSummary: vi.fn().mockImplementation((sid: string) => (sid === 's1' ? makeSessionSummary({ id: 's1' }) : undefined)),
      }),
    })
    const handler = new SessionManagerHandler(opts)
    await handler.handle('r-arch', PARENT, 'archive', { sessionId: 's1' })
    const resp = respondAt(opts)
    expect(resp.code).toBe('archive_io_error')
    expect(resp.error).not.toBe(TARGET_NOT_FOUND_ERROR) // 原文保留，不被改写
    expect(resp.hint).toBeUndefined() // 不误导 re-list
    // 腿2：send 抛非内核词形（"Model not found:"）→ 原文透传 + unreachable hint（不误导 re-list）
    const opts2 = makeMockOptions({
      delivery: makeMockDelivery({
        getOrCreateDelivery: vi.fn().mockReturnValue({
          sendChecked: vi.fn().mockRejectedValue(new Error('Model not found: p/m')),
          send: vi.fn(),
          flush: vi.fn(),
          depth: vi.fn().mockReturnValue(0),
          dispose: vi.fn(),
        }),
      }),
    })
    const handler2 = new SessionManagerHandler(opts2)
    await handler2.handle('r-send', PARENT, 'send', { sessionId: 's1', prompt: 'x' })
    const resp2 = respondAt(opts2)
    // [DR2-3] 腿2按现行首败回包契约修正（原断言「原文透传」自 wave1 e14e48056 起过期，
    // W4 90227855a 定稿现文案；[E2] 回执改英文 accepted and queued；门控关闭态不收集本
    // 文件致六波未发现，CI 门控开启态必红）：
    // [C02-3/C04-6] 事实驱动语义——原文进原因段 + 已受理留队 + 补投归重放对账，
    // 禁「将自动补投」失真承诺与 retry 话术；hint = 重放接管指引（不误导 re-list）。
    expect(resp2.error).toContain('Model not found: p/m')
    expect(resp2.error).toContain('accepted and queued')
    expect(resp2.error).toContain('redelivered by startup verification')
    expect(resp2.error).not.toContain('将自动补投')
    expect(resp2.hint).toContain('delivery promise kept in outbox')
    expect(resp2.hint).not.toBe(TARGET_NOT_FOUND_HINT)
    expect(resp2.hint).not.toContain('retry')
    // 腿3：内核精确词形（lifecycle delete scanned 抛点）仍映射 + re-list hint（card-01-1 行为保持）
    const opts3 = makeMockOptions({
      sessionService: makeMockSessionService({
        getSummary: vi.fn().mockImplementation((sid: string) => (sid === 's1' ? makeSessionSummary({ id: 's1' }) : undefined)),
        delete: vi.fn().mockRejectedValue(new Error('Session s1 not found')),
      }),
    })
    const handler3 = new SessionManagerHandler(opts3)
    await handler3.handle('r-del', PARENT, 'delete', { sessionId: 's1' })
    expect(respondAt(opts3).error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(respondAt(opts3).hint).toBe(TARGET_NOT_FOUND_HINT)
  })

  it('DR-11: abort 不产生死亡词形——他父 watch 应答 stopped（真实链：agent_settled → settle）', async () => {
    const NID_B = 'sm-12345678-1234-4234-8234-123456789014'
    const opts = makeMockOptions()
    const handler = new SessionManagerHandler(opts)
    armSent(opts.claims!, 'parent-b', NID_B, 's1')
    // 他父发起的 abort（DR-11：只停回合、进程保留——旧注释把它建模成进程死亡，不实）
    await handler.handle('req-abort', 'parent-a', 'abort', { sessionId: 's1' })
    // 真实兑现链：agent_settled('stopped') → settle(X,'stopped')；无死亡事件
    opts.claims!.settle('s1', 'stopped')
    await handler.handle('req-watch', 'parent-b', 'watch', { notifyId: NID_B })
    const payload = respondAt(opts, 1)
    expect(payload.reason).toBe('stopped') // 非 exited/deleted（死亡词形不出现）
    expect(payload.deathSeq).toBeUndefined()
  })
})

// ─── 定向复审第 2 回合 DR2 回归（DR2-1 / DR2-2 / DR2-4；DR2-6 死分支删除无行为变化不设用例）──

describe('定向复审第 2 回合 DR2 回归', () => {
  /** 与真实 extractSessionOutcome 同构的吞错替身（同 DR describe 局部助手，describe 作用域不复用） */
  const swallowAndNull = (f: string): SettleOutcome => {
    try {
      readFileSync(f, 'utf-8')
    } catch {
      /* 读失败吞掉 */
    }
    return null
  }

  function ledgerWithClaim(): ClaimLedger {
    const ledger = createClaimLedger()
    armSent(ledger, PARENT, VALID_NID, 's1')
    return ledger
  }

  /** DR2-2 真挂点替身：原型实例 + 实例级私有域替换（r2-probe.mjs R2-A/C 同构；禁 any → 结构化窄接口） */
  interface FacadeStub { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
    lifecycle: { delete: (sessionId: string) => Promise<void> }
    getSummary: (sessionId: string) => SessionSummary | undefined
    listPersistedSessions: () => Array<{ sessions: Array<{ id: string }> }>
    clearSessionOutcome: (sessionId: string) => void
  }

  it('DR2-1: 主文件 stat ENOENT（删除/断链）→ 显式失败不冒充 completed（与 chmod 000 同路；DR-6 只收窄「跟随链接」不豁免失败）', () => {
    const dir = makeTempDir('dr21')
    const ledger = ledgerWithClaim()
    // 腿1：路径从未存在（外部删除形态）——依据在册（claim injected）却读不到 = 失败
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile: join(dir, 'deleted.jsonl') }, swallowAndNull)).toBe('error')
    // 腿2：坏链接（stat ENOENT 形态）同路失败——「更不可读」不得反谎报完成（修复前 null）
    const broken = join(dir, 'broken.jsonl')
    symlinkSync(join(dir, 'missing-target'), broken)
    expect(extractSettleOutcomeFor(ledger, 's1', { sessionFile: broken }, swallowAndNull)).toBe('error')
  })

  it('DR2-2a: 真 SessionService 门面 delete 挂点——窗口内 send 零写入记录/status 判不存在，finally 后恢复；reject 路径同释放（删 acquire 即红）', async () => {
    let release!: () => void
    const gate = new Promise<void>((res) => {
      release = res
    })
    const svc = Object.create(SessionService.prototype) as ISessionService
    const stub = svc as unknown as FacadeStub
    stub.lifecycle = { delete: () => gate }
    stub.getSummary = (sid: string) => (sid === 'gx' ? makeSessionSummary({ id: 'gx' }) : undefined)
    stub.listPersistedSessions = () => []
    stub.clearSessionOutcome = () => {} // 窗口关闭后的恢复 send 走到受理尾部清点（mock 同款 no-op）
    const opts = makeMockOptions({ sessionService: svc })
    const handler = new SessionManagerHandler(opts)
    // 真门面 delete（非 mock double）：acquire 在门面同步置位，lifecycle 桩挂起模拟 await 窗口
    const deleting = handler.handle('req-del', PARENT, 'delete', { sessionId: 'gx' })
    expect(sessionMutationGuard.isMutating('gx')).toBe(true)
    await handler.handle('r-send', PARENT, 'send', { sessionId: 'gx', prompt: 'x', notifyId: VALID_NID })
    expect(respondAt(opts, 0).error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(opts.claims!.getClaim(PARENT, VALID_NID)).toBeUndefined() // 零写入记录（watch 永挂根因）
    await handler.handle('r-status', PARENT, 'status', { sessionId: 'gx' })
    expect(respondAt(opts, 1)).toEqual({ status: 'not_found', undeliveredResults: 0 })
    release()
    await deleting
    expect(sessionMutationGuard.isMutating('gx')).toBe(false) // finally 配对释放
    // 恢复可寻址：窗口关闭后 send 正常受理（index 2 = delete 完成回包，send-2 在 index 3）
    await handler.handle('r-send-2', PARENT, 'send', { sessionId: 'gx', prompt: 'x' })
    expect(respondAt(opts, 2)).toEqual({ sessionId: 'gx', deleted: true })
    expect(respondAt(opts, 3)).toEqual({ queued: true, willNotify: false })
    // reject 腿：lifecycle.delete 拒绝 → finally 仍释放（deleteByCwd 批内 catch 依赖此性质）
    const boom = Object.create(SessionService.prototype) as ISessionService
    ;(boom as unknown as FacadeStub).lifecycle = { delete: () => Promise.reject(new Error('Session bx not found')) }
    await boom.delete('bx').catch(() => {})
    expect(sessionMutationGuard.isMutating('bx')).toBe(false)
  })

  it('DR2-2b: 真 SessionLifecycle.deleteByCwd 逐项挂点——批内逐项窗口置位，成功/失败/幂等腿全配对释放（删循环内 acquire 即红）', async () => {
    interface LifecycleRig { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
      svc: { getActiveSummaries: () => Array<{ id: string; cwd: string }>; findScannedSession: (id: string) => undefined }
      sessionStore: { scanSessions: (opts: { force: boolean }) => Array<{ id: string; cwd: string }> }
      delete: (id: string) => Promise<void>
      get: () => undefined
      deleteByCwd: (cwd: string) => Promise<BatchDeleteResult>
    }
    const lc = Object.create(SessionLifecycle.prototype) as unknown as LifecycleRig
    const seen: string[] = []
    lc.svc = {
      getActiveSummaries: () => [
        { id: 'da', cwd: '/w' },
        { id: 'db', cwd: '/w' },
        { id: 'dg', cwd: '/w' },
      ],
      findScannedSession: () => undefined,
    }
    lc.sessionStore = { scanSessions: () => [] }
    lc.delete = async (id: string) => {
      // 批内（逐项窗口中）必已置位——DR2-2 修复前该断言对真实链路不成立（mock double 顶替）
      seen.push(`${id}=${sessionMutationGuard.isMutating(id)}`)
      if (id === 'db') throw new Error('EPERM real failure') // 真实失败腿
      if (id === 'dg') throw new Error('Session dg not found') // 批内幂等腿（alreadyGone）
    }
    lc.get = () => undefined
    const res = await lc.deleteByCwd('/w')
    expect(seen).toEqual(['da=true', 'db=true', 'dg=true']) // 逐项窗口覆盖每项（含失败/幂等腿）
    expect(res.deleted).toEqual(['da', 'dg'])
    expect(res.failed.map((f) => f.sessionId)).toEqual(['db'])
    expect(sessionMutationGuard.isMutating('da')).toBe(false)
    expect(sessionMutationGuard.isMutating('db')).toBe(false) // 失败腿 finally 释放
    expect(sessionMutationGuard.isMutating('dg')).toBe(false) // 幂等腿 finally 释放
  })

  it('DR2-2c: 真 ArchiveService.archive 包裹挂点——窗口内 send 零写入记录/status 判不存在，finally（含同步 reject 腿）后恢复（删 acquire 即红）', async () => {
    let releaseArchive!: () => void
    const gate = new Promise<{ sessionId: string }>((res) => {
      releaseArchive = () => res({ sessionId: 'az' })
    })
    interface ArchiveRig { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
      archive: (id: string) => Promise<{ sessionId: string }>
      archiveInner: () => Promise<{ sessionId: string }>
    }
    const as = Object.create(ArchiveService.prototype) as unknown as ArchiveRig
    ;(as as unknown as Record<string, unknown>).archiveInner = () => gate
    const opts = makeMockOptions({
      archiveService: as as unknown as ArchiveService,
      sessionService: makeMockSessionService({
        getSummary: vi.fn().mockImplementation((sid: string) => (sid === 'az' ? makeSessionSummary({ id: 'az' }) : undefined)),
      }),
    })
    const handler = new SessionManagerHandler(opts)
    const archiving = handler.handle('req-arch', PARENT, 'archive', { sessionId: 'az' })
    expect(sessionMutationGuard.isMutating('az')).toBe(true) // 包裹层 acquire 在门 1 之前同步置位
    await handler.handle('r-send', PARENT, 'send', { sessionId: 'az', prompt: 'x', notifyId: VALID_NID })
    expect(respondAt(opts, 0).error).toBe(TARGET_NOT_FOUND_ERROR)
    expect(opts.claims!.getClaim(PARENT, VALID_NID)).toBeUndefined()
    await handler.handle('r-status', PARENT, 'status', { sessionId: 'az' })
    expect(respondAt(opts, 1)).toEqual({ status: 'not_found', undeliveredResults: 0 })
    releaseArchive()
    await archiving
    expect(sessionMutationGuard.isMutating('az')).toBe(false)
    // 同步 reject 腿：执行体同步抛（门 1 拒绝形态）→ finally 仍配对释放
    const as2 = Object.create(ArchiveService.prototype) as unknown as ArchiveRig
    ;(as2 as unknown as Record<string, unknown>).archiveInner = () => Promise.reject(new Error('archive_generating gate'))
    await as2.archive('aw').catch(() => {})
    expect(sessionMutationGuard.isMutating('aw')).toBe(false)
  })

  it('DR2-2d: settleClaimsOnDeath 的 cause 接线——两 cause 同收尾序列（映射摘除 + 清理；undelivered 归投递日志读侧，本账不承载）', () => {
    const del = createClaimLedger()
    del.arm({ parentSid: PARENT, notifyId: 'n1', kind: 'claim', sessionId: 't1' })
    del.orphanByParent(PARENT)
    settleClaimsOnDeath(del, PARENT, 'delete', () => true, () => undefined)
    expect(del.count()).toBe(0)
    const exit = createClaimLedger()
    exit.arm({ parentSid: PARENT, notifyId: 'n1', kind: 'claim', sessionId: 't1' })
    exit.orphanByParent(PARENT)
    settleClaimsOnDeath(exit, PARENT, 'exit', () => true, () => undefined)
    expect(exit.count()).toBe(0)
  })
})
})

// ======================================================================
// ← src/services/session/__tests__/session-service2-bundle.test.ts
// ======================================================================

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← src/services/session/__tests__/session-service-abort-plan.test.ts
// ======================================================================

const SID = 'sess-abort-plan'


// ── SessionService 最小装置（仿 session-service-background-task.test.ts）────────

function createService(): SessionService {
  return new SessionService(
    // pm：构造期只注册 onSessionExit 回调（ensureActive 经 spy 桩掉，其余不触达）
    { onSessionExit: vi.fn(), getClient: vi.fn(), hasClient: vi.fn(() => false), destroyAll: vi.fn() } as unknown as IProcessManager,
    // broker
    { send: vi.fn(), broadcast: vi.fn(), sendError: vi.fn() },
    // adapterFactory：桩（本域不附着 session）
    () => ({ attach: vi.fn(), detach: vi.fn() }),
    // dataDir：os.tmpdir()（构造期零 IO，同 session-service-background-task.test.ts 装置）
    tmpdir(),
    { getExtensionPaths: vi.fn().mockResolvedValue([]) } as unknown as IExtensionService,
    // configStore / sessionStore：真实实例（构造期零 IO，同既有 session-service 测试范式）
    new PiConfigStore(),
    new PiSessionStore(),
    { readGitInfo: vi.fn(() => undefined), pruneStaleCache: vi.fn() },
    { record: vi.fn(), list: vi.fn(() => []) } as unknown as WorkspaceService,
  )
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-service-abort-plan', () => {
afterEach(() => {
  vi.restoreAllMocks()
})
// ── abortPlan 编排 ───────────────────────────────────────────────

describe('SessionService.abortPlan（MF-1-7 下沉编排）', () => {
  it('ensureActive（自动恢复，join 语义）先于 prompt("/plan abort") 直发；成功后失效回调上抛', async () => {
    const service = createService()
    const prompt = vi.fn(async () => {
      // 顺序断言：恢复完成后才直发（pi 未活窗口 restoreSession spawn pi 先行）
      expect(ensureActiveSpy).toHaveBeenCalledTimes(1)
    })
    const ensureActiveSpy = vi.spyOn(service, 'ensureActive').mockResolvedValue({ prompt } as never)
    const onPlanAborted = vi.fn()
    service.setOnPlanAborted(onPlanAborted)

    await service.abortPlan(SID)

    expect(ensureActiveSpy).toHaveBeenCalledWith(SID)
    // 直发参数断言：extension command 字面量（pi 对 / 前缀 prompt 先行执行，不经 LLM）
    expect(prompt).toHaveBeenCalledTimes(1)
    expect(prompt).toHaveBeenCalledWith('/plan abort')
    expect(onPlanAborted).toHaveBeenCalledTimes(1)
    expect(onPlanAborted).toHaveBeenCalledWith(SID)
  })

  it('prompt throw（直发失败）→ 异常上抛 + 失效回调不上抛', async () => {
    const service = createService()
    vi.spyOn(service, 'ensureActive').mockResolvedValue({
      prompt: vi.fn(async () => {
        throw new Error('client gone')
      }),
    } as never)
    const onPlanAborted = vi.fn()
    service.setOnPlanAborted(onPlanAborted)

    await expect(service.abortPlan(SID)).rejects.toThrow('client gone')
    expect(onPlanAborted).not.toHaveBeenCalled()
  })

  it('ensureActive throw（恢复失败，E9）→ 异常上抛 + 失效回调不上抛', async () => {
    const service = createService()
    vi.spyOn(service, 'ensureActive').mockRejectedValue(new Error('Session file corrupted'))
    const onPlanAborted = vi.fn()
    service.setOnPlanAborted(onPlanAborted)

    await expect(service.abortPlan(SID)).rejects.toThrow('Session file corrupted')
    expect(onPlanAborted).not.toHaveBeenCalled()
  })

  it('回调未注入（仅测试最小构造形态）→ abortPlan 正常完成不抛', async () => {
    const service = createService()
    const prompt = vi.fn(async () => ({}))
    vi.spyOn(service, 'ensureActive').mockResolvedValue({ prompt } as never)

    await expect(service.abortPlan(SID)).resolves.toBeUndefined()
    expect(prompt).toHaveBeenCalledWith('/plan abort')
  })
})
});

// ======================================================================
// ← src/services/session/__tests__/session-service-checkpoint.test.ts
// ======================================================================

const SID_m2_m2_m2_m2_z2 = 'sid-checkpoint'

/** client 空闲信号（u1a）——checkpoint 的 lastActivityAt 权威源。 */
const CLIENT_ACTIVITY_AT = 1_700_000_500_000


let runDir: string


/** 读 checkpoint 主文件条目（不存在返回空数组）。 */
function readEntries(): Array<Record<string, unknown>> {
  const p = join(runDir, 'runtime-checkpoint.json')
  if (!existsSync(p)) return []
  return (JSON.parse(readFileSync(p, 'utf8')) as { sessions: Array<Record<string, unknown>> }).sessions
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-service-checkpoint', () => {
beforeAll(() => {
  runDir = mkdtempSync(join(tmpdir(), 'session-service-checkpoint-'))
  initRuntimeCheckpointStore({ dir: runDir })
})
beforeEach(() => {
  getRuntimeCheckpointStore().reset()
  // 磁盘旧版不参与判定（覆盖式写入），但清掉以免跨用例读到上一拍的清单
  rmSync(join(runDir, 'runtime-checkpoint.json'), { force: true })
})
afterAll(() => {
  rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('SessionService × runtime checkpoint（D3 attach/detach/reclaim 挂点）', () => {
  it('attach：onSessionRegistered 汇聚点写入条目（filePath / client lastActivityAt / viewedAt）', async () => {
    const { service } = createSetup_m2()
    service.markSessionViewed(SID_m2_m2_m2_m2_z2) // 先于 attach 的查看记录（真实序列：switch 处理器写表）

    await service.initializeManagedSession(SID_m2_m2_m2_m2_z2, {} as unknown as IPiEngine, '/project', 'label', '/project/s.jsonl')

    const entries = readEntries()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({
      piSessionId: SID_m2_m2_m2_m2_z2,
      filePath: '/project/s.jsonl',
      lastActivityAt: CLIENT_ACTIVITY_AT,
      occupancy: 'idle',
      backgroundTasks: false,
      relayChildren: false,
    })
    expect(typeof entries[0]!.lastViewedAt).toBe('number')
  })

  it('detach（removeSessionEntry 汇聚点）：条目摘除且 checkpoint 文件保留', async () => {
    const { service } = createSetup_m2()
    await service.initializeManagedSession(SID_m2_m2_m2_m2_z2, {} as unknown as IPiEngine, '/project', 'label', '/project/s.jsonl')

    service.removeSessionEntry(SID_m2_m2_m2_m2_z2)

    expect(getRuntimeCheckpointStore().hasSession(SID_m2_m2_m2_m2_z2)).toBe(false)
    expect(readEntries()).toEqual([])
    // 契约 1：runtime 侧任何路径都不删文件（删除属主 = main 退出链 / u5 reattach 编排）
    expect(existsSync(join(runDir, 'runtime-checkpoint.json'))).toBe(true)
  })

  it('respawn 成功：重新附着（同一 registerSession 汇聚点）把条目加回清单', async () => {
    const { service } = createSetup_m2()
    await service.initializeManagedSession(SID_m2_m2_m2_m2_z2, {} as unknown as IPiEngine, '/project', 'label', '/project/s.jsonl')
    service.removeSessionEntry(SID_m2_m2_m2_m2_z2) // pi 崩死 → 条目摘除（respawn pending 不进 checkpoint）
    expect(readEntries()).toEqual([])

    // respawn 成功的真实形态 = restoreSession → lifecycle.restoreSession → registerSession
    await service.initializeManagedSession(SID_m2_m2_m2_m2_z2, {} as unknown as IPiEngine, '/project', 'label', '/project/s.jsonl')

    expect(readEntries().map((e) => e.piSessionId)).toEqual([SID_m2_m2_m2_m2_z2])
  })

  it('不在每次 touch 刷盘（时效性裁决）：markSessionViewed 不写 checkpoint', async () => {
    const { service } = createSetup_m2()
    await service.initializeManagedSession(SID_m2_m2_m2_m2_z2, {} as unknown as IPiEngine, '/project', 'label', '/project/s.jsonl')
    const before = readFileSync(join(runDir, 'runtime-checkpoint.json'), 'utf8')

    service.markSessionViewed(SID_m2_m2_m2_m2_z2)
    service.markSessionViewed(SID_m2_m2_m2_m2_z2)

    expect(readFileSync(join(runDir, 'runtime-checkpoint.json'), 'utf8')).toBe(before)
  })
})
});

// ======================================================================
// ← src/services/session/__tests__/session-service-plugin-data-clear.test.ts
// ======================================================================

// trash port 注入式 mock（B5 port 化：SessionDataStore 构造参数注入，非模块 mock）；
// 同步移除文件模拟 trash 语义
const trashState = { calls: [] as string[] }

const mockTrashFile = async (filePath: string): Promise<void> => {
  trashState.calls.push(filePath)
  rmSync(filePath, { force: true })
}

const CLIENT_ACTIVITY_AT_m2 = 1_700_000_500_000


let runDir_m2_m2_m2_z3: string

let store: SessionDataStore


/** plugin sessionData 持久化文件路径（session 存储树域 4，SessionDataStore 内部推导同源）。 */
const dataFile = (sid: string): string => getSessionPluginDataPath(sid, runDir_m2_m2_m2_z3)


interface Setup_m2 {  // oe-exempt:20261027:test:
  service: SessionService
  /** pi 崩溃入口：构造器注册的 pm.onSessionExit 回调（真实 exit 收敛链）。 */
  triggerExit: (sessionId: string, code: number | null, stderr?: string) => void
}


/** 真 SessionService 最小装置（session-service-checkpoint.test.ts 同款，构造期零 fs 触点）。 */
function createSetup_m2(): Setup_m2 {
  const client = { lastActivityAt: CLIENT_ACTIVITY_AT_m2, exited: false } as unknown as IPiEngine
  // 捕获构造器注册的 exit 回调（反例①的驱动入口）
  let exitCb: ((sessionId: string, code: number | null, stderr?: string) => void) | undefined
  const pm = {
    onSessionExit: vi.fn((cb: NonNullable<typeof exitCb>) => { exitCb = cb }),
    getClient: vi.fn(() => client),
    hasClient: vi.fn(() => false),
    destroySession: vi.fn(async () => undefined),
    destroyAll: vi.fn(async () => undefined),
  }
  // 真删除链尾的 refreshAll（pi provider 盘上重扫）与 trash（真实废纸篓）不属本域断言范围：
  // spy 掉——refreshAll/invalidateScanCache no-op 化，trash 落 tmp 内 rm（mockTrashFile 同款
  // 语义，保 existsSync 断言可判）。
  const sessionStore = new PiSessionStore()
  vi.spyOn(sessionStore, 'refreshAll').mockImplementation(() => {})
  vi.spyOn(sessionStore, 'invalidateScanCache').mockImplementation(() => {})
  vi.spyOn(sessionStore, 'trash').mockImplementation(mockTrashFile)
  const service = new SessionService(
    pm as unknown as IProcessManager_z2,
    { broadcast: vi.fn(), send: vi.fn(), sendError: vi.fn() },
    () => ({ attach: vi.fn(), detach: vi.fn() }),
    tmpdir(),
    { getExtensionPaths: vi.fn().mockResolvedValue([]) } as unknown as IExtensionService,
    new PiConfigStore(),
    sessionStore,
    { readGitInfo: vi.fn(() => undefined), pruneStaleCache: vi.fn() },
    { record: vi.fn(), list: vi.fn(() => []) } as unknown as WorkspaceService,
  )
  return { service, triggerExit: (sid, code, stderr) => exitCb?.(sid, code, stderr) }
}


/** 反例②装置：真 MessageDispatcher，removeSessionEntry 等收殓面桥接真 SessionService。 */
function createDispatcher(service: SessionService): MessageDispatcher {
  const ops: IDispatcherSessionOps = {
    getSessionByClient: vi.fn(() => undefined),
    detachSession: (sid) => service.detachSession(sid),
    persistSessionOutcome: (sid, outcome, reason) => service.persistSessionOutcome(sid, outcome, reason),
    clearSessionOutcome: (sid) => service.clearSessionOutcome(sid),
    getSession: (sid) => service.getSession(sid),
    removeSessionEntry: (sid) => service.removeSessionEntry(sid),
    ensureActive: vi.fn(async () => { throw new Error('forceQuit path must not call ensureActive') }),
  }
  const pm = {
    // forceQuit 入口检查：getClient 非 null 才走强杀编排（null 会早退不触发收殓链）
    getClient: vi.fn(() => ({ lastActivityAt: CLIENT_ACTIVITY_AT_m2, exited: false } as unknown as IPiEngine)),
    destroySession: vi.fn(async () => undefined),
  }
  return new MessageDispatcher(
    ops,
    pm as unknown as IProcessManager_z2,
    { record: vi.fn() } as unknown as WorkspaceService,
    undefined,
  )
}


/**
 * 反例③装置：真 SessionLifecycle（kill-path-logging.test.ts K3 harness 同款），唯独
 * removeSessionEntry 桥接真 SessionService——restore 清场→removeSessionEntry 正是被测的
 * 生产接线边（其余 svc 面 mock，证明 harness 同款已green的 K3）。
 */
function createRestoreLifecycle(service: SessionService, sid: string, bodyFile: string): {
  lifecycle: SessionLifecycle
  notifyCreated: ReturnType<typeof vi.fn>
  removeEntryOnService: ReturnType<typeof vi.spyOn>
  pm: { createSession: ReturnType<typeof vi.fn>; destroySession: ReturnType<typeof vi.fn>; getClient: ReturnType<typeof vi.fn> }
} {
  const restoreClient = {
    exited: false,
    lastActivityAt: CLIENT_ACTIVITY_AT_m2,
    getState: vi.fn(async () => ({ sessionId: sid })),
    switchSession: vi.fn(async (_path: string) => {}),
    setSessionName: vi.fn(async () => undefined),
  }
  const pm = {
    createSession: vi.fn(async () => restoreClient),
    destroySession: vi.fn(async () => undefined),
    // D5② 短路预检：undefined = 无 client → 不短路 → 二次 restore 走清场分支
    getClient: vi.fn(() => undefined),
  }
  const notifyCreated = vi.fn()
  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => [] as string[]),
    getSkillPaths: vi.fn(() => [] as string[]),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    toSummary: vi.fn((s): SessionSummary => ({
      id: s.id, label: s.label, cwd: s.cwd, status: 'active',
      lastActiveAt: 1,
    })),
    findScannedSession: vi.fn((id: string): ScannedSession | undefined =>
      id === sid
        ? { id, filePath: bodyFile, cwd: runDir_m2_m2_m2_z3, name: 'target', lastModified: Date.now(), timestamp: '2026-09-15T00:00:00.000Z', size: 0 } as ScannedSession
        : undefined),
    // 被测接线边：清场收殓走真 SessionService.removeSessionEntry（生产中 lifecycle.svc 即它）
    removeSessionEntry: (id: string) => service.removeSessionEntry(id),
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    notifySessionCreated: notifyCreated,
    getActiveSummaries: vi.fn(() => []),
  }
  const configStore = { getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })) } as unknown as IConfigStore
  const sessionStore = {
    refreshAll: vi.fn(),
    invalidateScanCache: vi.fn(),
    persistPresetBinding: vi.fn(),
    persistProjectBinding: vi.fn(),
    trash: vi.fn(async () => undefined),
    invalidateMetaCache: vi.fn(),
  } as unknown as ISessionStore
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }
  const removeEntryOnService = vi.spyOn(service, 'removeSessionEntry')
  const lifecycle = new SessionLifecycle(
    svc,
    pm as unknown as IProcessManager_z2,
    configStore,
    sessionStore,
    { record: vi.fn() } as unknown as WorkspaceService,
    registerDeps,
  )
  return { lifecycle, notifyCreated, removeEntryOnService, pm }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-service-plugin-data-clear', () => {
beforeAll(() => {
  runDir_m2_m2_m2_z3 = mkdtempSync(join(tmpdir(), 'session-service-plugin-data-clear-'))
  initRuntimeCheckpointStore({ dir: runDir_m2_m2_m2_z3 })
  piAgentDirRef.dir = mkdtempSync(join(tmpdir(), 'session-service-plugin-data-clear-agent-'))
})
beforeEach(() => {
  // 每 case 独立 store（tombstone/分发表模块级共享态，sid 也唯一化由各 case 自带）
  store = new SessionDataStore(runDir_m2_m2_m2_z3, undefined, undefined, mockTrashFile)
  trashState.calls.length = 0
})
afterEach(() => {
  store.dispose()
})
afterAll(() => {
  rmSync(runDir_m2_m2_m2_z3, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  rmSync(piAgentDirRef.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  piAgentDirRef.dir = '/mock/taiji/agent'
})
describe('B5 触发点收窄：真删除才清 plugin sessionData（§3.1 trash 绑定用户删除）', () => {
  it('真删除（lifecycle.delete active 分支）：tombstone + 文件进 trash + 迟到 set 被丢弃', async () => {
    const sid = 'sid-delete-active'
    const { service } = createSetup_m2()
    await service.initializeManagedSession(sid, {} as unknown as IPiEngine, '/project', 'label')

    // session 存续期的插件数据（模拟 plugin worker 已写入）
    store.set(sid, 'k1', 'v1')
    store.flushSession(sid)
    expect(existsSync(dataFile(sid))).toBe(true)

    // 用户删除（session-message-handler session.delete RPC 同链：facade.delete → lifecycle.delete）
    await service.delete(sid)

    // 清理是 void…catch 分发（异步路径），trash 到达是微任务
    await vi.waitFor(() => expect(trashState.calls).toContain(dataFile(sid)), { interval: 1 })
    expect(isSessionDataCleared(sid)).toBe(true)
    expect(existsSync(dataFile(sid))).toBe(false)
    expect(service.getSummary(sid)).toBeUndefined() // 真销毁完成（内存条目已收殓）

    // didDestroy fire-and-forget 后插件 worker 迟到的 set：被写检查丢弃，不复活文件
    store.set(sid, 'k2', 'late-write')
    store.flushAll()
    expect(existsSync(dataFile(sid))).toBe(false)
    expect(store.keys(sid)).toEqual([])
  })

  it('真删除（lifecycle.delete scanned 分支——非活跃 session）：插件数据同样随本体进 trash', async () => {
    const sid = 'sid-delete-scanned'
    const { service } = createSetup_m2()
    // scanned 分支：session 不在 Map，findScannedSession 命中盘上文件（spy 定向，绕开
    // 全量扫描装置——分支语义只依赖 target 存在 + 主文件 existsSync）
    const bodyFile = join(runDir_m2_m2_m2_z3, `${sid}.jsonl`)
    writeFileSync(bodyFile, JSON.stringify({ type: 'session', version: 3, id: sid }) + '\n', 'utf-8')
    vi.spyOn(service, 'findScannedSession').mockReturnValue(
      { id: sid, filePath: bodyFile, cwd: runDir_m2_m2_m2_z3, name: 'scanned', lastModified: Date.now(), timestamp: '2026-09-15T00:00:00.000Z', size: 0 } as ScannedSession,
    )
    store.set(sid, 'k1', 'v1')
    store.flushSession(sid)

    await service.delete(sid)

    await vi.waitFor(() => expect(trashState.calls).toContain(dataFile(sid)), { interval: 1 })
    expect(trashState.calls).toContain(bodyFile) // session 本体同trash（§3.1 一同进废纸篓）
    expect(isSessionDataCleared(sid)).toBe(true)
    expect(existsSync(dataFile(sid))).toBe(false)
  })

  it('未注册任何 store（无插件系统场景）时真删除不抛（分发空集 no-op）', async () => {
    store.dispose() // 摘除唯一注册实例
    const sid = 'sid-no-store'
    const { service } = createSetup_m2()
    await service.initializeManagedSession(sid, {} as unknown as IPiEngine, '/project', 'label')
    await expect(service.delete(sid)).resolves.toBeUndefined()
    expect(trashState.calls).toHaveLength(0)
  })

  it('反例①pi 崩溃（onSessionExit 收殓链）：插件数据存活——respawn 后继续写（不打 tombstone）', async () => {
    const sid = 'sid-crash-exit'
    const { service, triggerExit } = createSetup_m2()
    await service.initializeManagedSession(sid, {} as unknown as IPiEngine, '/project', 'label')
    store.set(sid, 'k1', 'v1')
    store.flushSession(sid)

    // pi 崩溃：真实 exit 收敛链（detach → session.exited publish → removeSessionEntry →
    // respawn.schedule）。respawn timer unref，不悬挂测试进程。
    triggerExit(sid, 1, 'boom')

    expect(service.getSummary(sid)).toBeUndefined() // 内存收殓链真实走到 removeSessionEntry
    // 三不：不 trash、不摘数据、不打 tombstone
    expect(trashState.calls).toHaveLength(0)
    expect(isSessionDataCleared(sid)).toBe(false)
    expect(existsSync(dataFile(sid))).toBe(true)
    // respawn 后插件的「新写」照常（k1 保留、k2 追加——tombstone 未打，写通道畅通）
    store.set(sid, 'k2', 'v2')
    store.flushSession(sid)
    expect(store.keys(sid)).toEqual(['k1', 'k2'])
  })

  it('反例②forceQuit（dispatcher 强杀收敛）：插件数据存活——restore 复活后可续读写', async () => {
    const sid = 'sid-force-quit'
    const { service } = createSetup_m2()
    await service.initializeManagedSession(sid, {} as unknown as IPiEngine, '/project', 'label')
    store.set(sid, 'k1', 'v1')
    store.flushSession(sid)

    await createDispatcher(service).forceQuit(sid)

    expect(service.getSummary(sid)).toBeUndefined() // 强杀收敛链真实走到 removeSessionEntry
    expect(trashState.calls).toHaveLength(0)
    expect(isSessionDataCleared(sid)).toBe(false)
    expect(store.get(sid, 'k1')).toBe('v1')
    expect(existsSync(dataFile(sid))).toBe(true)
    // 用户随后 restore 重开（dead session 点击）：插件写不受阻
    store.set(sid, 'k2', 'v2')
    expect(store.keys(sid)).toEqual(['k1', 'k2'])
  })

  it('反例③restore 清场（clearExistingSessionForRestore）：同链 notifySessionCreated 摘碑复活，插件数据完好', async () => {
    const sid = 'sid-restore-clear'
    const { service } = createSetup_m2()
    // 真 session 文件（attachRestoreFile 的 assertPiSessionFile 校验目标，kill-path 同款格式）
    const bodyFile = join(runDir_m2_m2_m2_z3, `${sid}.jsonl`)
    writeFileSync(
      bodyFile,
      [
        JSON.stringify({ type: 'session', version: 3, id: sid, timestamp: '2026-09-15T00:00:00.000Z', cwd: runDir_m2_m2_m2_z3 }),
        JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-09-15T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }),
      ].join('\n') + '\n',
      'utf-8',
    )
    const { lifecycle, notifyCreated, removeEntryOnService, pm } = createRestoreLifecycle(service, sid, bodyFile)

    // #1：注册进 Map（真实 registerSession 链）
    await lifecycle.restoreSession(sid)
    store.set(sid, 'k1', 'v1')
    store.flushSession(sid)
    expect(existsSync(dataFile(sid))).toBe(true)
    removeEntryOnService.mockClear()

    // #2：命中 existing → 清场重开（detach → safeDestroy → 真 removeSessionEntry → respawn+switch）
    await lifecycle.restoreSession(sid)

    // 清场链真实走到：旧 pi 销毁 + 真 removeSessionEntry + 同链复活收敛点（生产中此处
    // 链式摘碑——修复后 tombstone 从未打，摘碑为幂等 no-op，插件数据全程完好）
    expect(pm.destroySession).toHaveBeenCalledWith(sid)
    expect(removeEntryOnService).toHaveBeenCalledWith(sid)
    expect(notifyCreated).toHaveBeenCalled()
    expect(trashState.calls).toHaveLength(0)
    expect(isSessionDataCleared(sid)).toBe(false)
    expect(store.get(sid, 'k1')).toBe('v1')
    expect(existsSync(dataFile(sid))).toBe(true)
    store.set(sid, 'k2', 'v2')
    expect(store.keys(sid)).toEqual(['k1', 'k2'])
  })
})
});

// ======================================================================
// ← src/services/session/__tests__/restore-seeding-precheck.test.ts
// ======================================================================

const { reverseReads } = vi.hoisted(() => ({ reverseReads: [] as { totalBytesRead: number }[] }))


// 包装逆序分块读工具（行为不变）+ 记录读取量：判定路径「不触全量」的机械断言锚点
vi.mock('../../../utils/history-reverse-read.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../utils/history-reverse-read.js')>()
  return {
    ...actual,
    forEachReversedLineChunk: (
      filePath: string,
      options: Parameters<typeof actual.forEachReversedLineChunk>[1],
      visit: Parameters<typeof actual.forEachReversedLineChunk>[2],
    ) => {
      const summary = actual.forEachReversedLineChunk(filePath, options, visit)
      reverseReads.push({ totalBytesRead: summary.totalBytesRead })
      return summary
    },
  }
})
// 流式归一化 IO 依赖：真 infra 实现（PiSessionStore 经 ISessionStore port 注入——与生产
// session-lifecycle 传 this.sessionStore 同通道；port 分层接线后 transformLine 是纯回调，
// IO 在 infra 实现内，测试对「注入实现」走真实代码路径）
const streamingImpl = new PiSessionStore()

const streaming: StreamingNormalizer = {
  normalizeSessionFileStreaming: (filePath, transformLine, chunkBytes) => streamingImpl.normalizeSessionFileStreaming(filePath, transformLine, chunkBytes),
}


let tmpDir: string


function write(name: string, content: string): string {
  const filePath = join(tmpDir, name)
  writeFileSync(filePath, Buffer.from(content, 'utf-8'))
  return filePath
}


function headerLine(cwd = '/tmp/alive-worktree'): string {
  return JSON.stringify({ type: 'session', version: 2, id: 's-fix', timestamp: '2026-09-09T00:00:00.000Z', cwd })
}


function assistantLine(id: string, parentId: string | null, content = 'hello'): string {
  return JSON.stringify({ type: 'assistant', id, parentId, message: { role: 'assistant', content } })
}


function sessionEndLine(outcome = 'done'): string {
  return JSON.stringify({ type: 'session_end', outcome })
}


/** ~1MB 合法 assistant entry（padding：撑体积，带 id/parentId 保持链形态真实）。 */
function bigEntryLine(id: string, parentId: string): string {
  return JSON.stringify({ type: 'assistant', id, parentId, message: { role: 'assistant', content: 'x'.repeat(1024 * 1024) } })
}


/** 超阈值大文件：header + 33 条 1MB entry（parentId 链完整）+ 尾部正常 turn + 尾行。
 *  变体差异经 includeTailSessionEnd / deadCwd 开关组合（A11 构造声明的两个变体）。 */
function writeBigSessionFile(name: string, opts: { includeTailSessionEnd: boolean; deadCwd: boolean }): { filePath: string; oldTailId: string } {
  const lines = [headerLine(opts.deadCwd ? join(tmpdir(), 'deleted-worktree-taiji') : '/tmp/alive-worktree')]
  let prev = 's-fix'
  for (let i = 0; i < 33; i++) {
    const id = `big-${i}`
    lines.push(bigEntryLine(id, prev))
    prev = id
  }
  // 尾部正常 turn（文件尾旧 entry = 分支一断言的回溯终点）
  lines.push(assistantLine('tail-user', prev, 'question'))
  lines.push(assistantLine('tail-assistant', 'tail-user', 'answer'))
  if (opts.includeTailSessionEnd) lines.push(sessionEndLine('done'))
  const filePath = write(name, lines.join('\n') + '\n')
  expect(statSync(filePath).size).toBeGreaterThan(READ_PRECHECK_MAX_BYTES)
  return { filePath, oldTailId: 'tail-assistant' }
}


/**
 * pi _buildIndex + appendMessage 断链语义的测试模拟器（零模型）。
 *
 * 语义锚 = pi 0.84.4 dist/core/session-manager.js：_buildIndex（:673-694）对所有非
 * session entry 无差别 `byId.set(entry.id); leafId = entry.id`（entry 无 id 时
 * leafId=undefined）；appendMessage（:768+）产物 `parentId: this.leafId`。分支一主断言 =
 * 模拟附着后追加 entry（parentId=leafId），其 parentId 链（byId.get 逐级上溯）能连通到
 * 文件尾旧 entry——旧历史进入 LLM 上下文的机械等价条件。
 */
function simulateAppendAndTrace(jsonl: string, oldTailId: string): { leafId: unknown; connected: boolean } {
  const byId = new Map<unknown, { parentId?: string }>()
  let leafId: unknown = undefined // 无差别赋值：entry 无 id → leafId=undefined（断链根源）
  for (const line of jsonl.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const entry = JSON.parse(trimmed) as { type?: string; id?: string; parentId?: string }
    if (entry.type === 'session') continue
    byId.set(entry.id, entry)
    leafId = entry.id // 无差别（含 undefined）——与实装逐行对照
  }
  // appendMessage 语义：新增 entry 的 parentId = this.leafId
  let cur: unknown = leafId
  let hop = 0
  while (cur !== undefined && cur !== null && hop < 10_000) {
    if (cur === oldTailId) return { leafId, connected: true }
    cur = byId.get(cur)?.parentId
    hop++
  }
  return { leafId, connected: false }
}


/** pi dist 定位（cwd/测试文件位置上溯，pi-semantics-agent-session 同款范式）+ CJS 行为加载。 */
async function loadPiSessionCwd(): Promise<{ assertSessionCwdExists: unknown } | null> {
  const { createRequire } = await import('node:module')
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let i = 0; i < 8; i++) {
    const candidate = join(dir, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'core', 'session-cwd.js')
    if (existsSync(candidate)) {
      const require = createRequire(import.meta.url)
      return require(candidate) as { assertSessionCwdExists: unknown }
    }
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return null
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('restore-seeding-precheck', () => {
beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'restore-seeding-precheck-'))
  reverseReads.length = 0
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('P-restore-skip 分支一（失忆半边）：尾 session_end 变体 + cwd 存活', () => {
  it('超阈值 + 尾部 session_end → 最小规范化剔除 session_end，parentId 链回溯连通到文件尾旧 entry', () => {
    const { filePath, oldTailId } = writeBigSessionFile('tail-end.jsonl', { includeTailSessionEnd: true, deadCwd: false })

    // 反例先行：未 normalize 的原文件按 pi 语义 = leafId undefined（session_end 无 id）→ 断链
    const before = readFileSync(filePath, 'utf-8')
    const beforeResult = simulateAppendAndTrace(before, oldTailId)
    expect(beforeResult.leafId).toBeUndefined()
    expect(beforeResult.connected).toBe(false)

    normalizeInactiveSessionFileIfNeeded(filePath, false, streaming)

    const after = readFileSync(filePath, 'utf-8')
    expect(after).not.toContain('"session_end"')
    // 其余内容完整保留（header + 33 padding + 尾 turn，仅 session_end 被剔除）
    expect(after).toContain(headerLine())
    expect(after).toContain(assistantLine('tail-assistant', 'tail-user', 'answer'))
    // 主断言（P-restore-skip 分支一·两步式机械形态）：附着后新增 entry（parentId=leafId）
    // 的 parentId 链回溯连通到文件尾旧 entry
    const afterResult = simulateAppendAndTrace(after, oldTailId)
    expect(afterResult.leafId).toBe(oldTailId)
    expect(afterResult.connected).toBe(true)
    // 判定路径不触全量：尾扫命中即止，读取量 ~首块量级
    expect(reverseReads).toHaveLength(1)
    expect(reverseReads[0].totalBytesRead).toBeLessThan(2 * 1024 * 1024)
    // 预检 warn（含大小与原因）
    expect(vi.mocked(console.warn).mock.calls.some((args) => String(args[0]).includes('read-precheck cap') && String(args[0]).includes('streaming minimal normalization'))).toBe(true)
  }, 30_000)

  it('超阈值 + 无 session_end + cwd 存活 → 零变换直附着（文件字节不变，无 tmp 残留）', () => {
    const { filePath } = writeBigSessionFile('clean-big.jsonl', { includeTailSessionEnd: false, deadCwd: false })
    const before = readFileSync(filePath, 'utf-8')

    normalizeInactiveSessionFileIfNeeded(filePath, false, streaming)

    expect(readFileSync(filePath, 'utf-8')).toBe(before)
    const residue = readdirSync(tmpDir).filter((n) => n.includes('.tmp-migrate-'))
    expect(residue).toEqual([])
  }, 30_000)
})
describe('P-restore-skip 分支二（cwd 半边）：cwd 死路径', () => {
  it('超阈值 + cwd 死路径 → 首行 header cwd 被修复为 homedir（真 pi assertSessionCwdExists 对修复后 header 不抛）', async () => {
    const { filePath } = writeBigSessionFile('dead-cwd.jsonl', { includeTailSessionEnd: false, deadCwd: true })
    const deadCwd = JSON.parse(readFileSync(filePath, 'utf-8').split('\n')[0] ?? '{}') as { cwd: string }
    expect(existsSync(deadCwd.cwd)).toBe(false)

    normalizeInactiveSessionFileIfNeeded(filePath, true, streaming)

    // header cwd 已修复（最小规范化的 cwd 半边安全——附着不再硬拒绝）
    const header = JSON.parse(readFileSync(filePath, 'utf-8').split('\n')[0] ?? '{}') as { cwd: string }
    expect(header.cwd).toBe(homedir())
    // 真 pi 实装行为断言（node_modules dist 行为加载）：修复后 header 的 cwd 存在 →
    // assertSessionCwdExists 不抛（pi switchSession 硬拒绝被附着前修复消解）
    const piCwd = await loadPiSessionCwd()
    if (!piCwd) {
      console.warn('[restore-seeding-precheck] pi dist 不可达，跳过 assertSessionCwdExists 行为断言')
      return
    }
    const assertSessionCwdExists = piCwd.assertSessionCwdExists as (m: unknown, cwd: string) => void
    const stubManager = { getSessionFile: () => filePath, getCwd: () => header.cwd }
    expect(() => assertSessionCwdExists(stubManager, homedir())).not.toThrow()
    // 反例：未修复的死 cwd → 同一实装抛 MissingSessionCwdError（断言器有效）
    const stubDead = { getSessionFile: () => filePath, getCwd: () => deadCwd.cwd }
    let threwName = ''
    try {
      assertSessionCwdExists(stubDead, homedir())
    } catch (e) {
      threwName = (e as Error).name
    }
    expect(threwName).toBe('MissingSessionCwdError')
  }, 30_000)

  it('小文件 + cwd 死路径 → 行为不变（首行 header cwd 同样修复为 homedir）', () => {
    const filePath = write('small-dead-cwd.jsonl', [headerLine(join(tmpdir(), 'gone-dir')), assistantLine('e1', null)].join('\n') + '\n')

    normalizeInactiveSessionFileIfNeeded(filePath, true, streaming)

    const header = JSON.parse(readFileSync(filePath, 'utf-8').split('\n')[0] ?? '{}') as { cwd: string }
    expect(header.cwd).toBe(homedir())
  })
})
describe('正常大小路径行为逐字节不变', () => {
  it('小文件含 session_end → 落盘产物 === 生产纯函数变换（stripSessionEndEntries）', () => {
    const lines = [headerLine(), assistantLine('e1', null), sessionEndLine('stopped'), assistantLine('e2', 'e1')]
    const filePath = write('small-strip.jsonl', lines.join('\n') + '\n')
    const raw = readFileSync(filePath, 'utf-8')

    normalizeInactiveSessionFileIfNeeded(filePath, false, streaming)

    expect(readFileSync(filePath, 'utf-8')).toBe(stripSessionEndEntries(raw))
  })

  it('小文件无 session_end 且 cwd 活 → 文件字节不变（零变换直附着）', () => {
    const filePath = write('small-clean.jsonl', [headerLine(), assistantLine('e1', null)].join('\n') + '\n')
    const before = readFileSync(filePath, 'utf-8')

    normalizeInactiveSessionFileIfNeeded(filePath, false, streaming)

    expect(readFileSync(filePath, 'utf-8')).toBe(before)
    expect(vi.mocked(console.warn).mock.calls.some((args) => String(args[0]).includes('read-precheck cap'))).toBe(false)
  })

  it('小文件 cwd 死 + session_end → 产物 === stripSessionEndEntries + applyHeaderCwdFallback 纯函数链', () => {
    const lines = [headerLine(join(tmpdir(), 'gone-dir-2')), assistantLine('e1', null), sessionEndLine('done')]
    const filePath = write('small-dead-strip.jsonl', lines.join('\n') + '\n')
    const raw = readFileSync(filePath, 'utf-8')

    normalizeInactiveSessionFileIfNeeded(filePath, true, streaming)

    expect(readFileSync(filePath, 'utf-8')).toBe(applyHeaderCwdFallback(stripSessionEndEntries(raw), homedir()))
  })
})
describe('流式变换与全量路径等价（跨块行拼接 + UTF-8 块边界）', () => {
  it('小 chunkBytes 注入下 streamWrite 产物 === 纯函数产物（含中文多字节跨块与 EOF 无尾换行）', () => {
    // 中文（3 字节/字）密集行 + 无尾换行：小 chunk（97 字节）必然切断多字节序列与行
    const lines = [
      headerLine(),
      assistantLine('e1', null, '这是一段中文内容用于制造多字节块边界'),
      sessionEndLine('done'),
      assistantLine('e2', 'e1', '另一段中文响应，含标点：、。！'),
    ]
    const src = write('stream-equiv-src.jsonl', lines.join('\n')) // 无尾 \n（EOF 终止行分支）
    const raw = readFileSync(src, 'utf-8')

    // streamNormalizeSessionFile 是原地 rename-over（附着路径无独立产物文件）——对源跑完读源即产物
    streamNormalizeSessionFile(src, false, streaming, 97)

    expect(readFileSync(src, 'utf-8')).toBe(stripSessionEndEntries(raw))
  })

  it('cwdFellBack 时流式产物首行 === 全量路径纯函数链产物首行', () => {
    const lines = [headerLine(join(tmpdir(), 'gone-dir-3')), assistantLine('e1', null, '中文内容中文内容中文内容'), sessionEndLine('done')]
    const src = write('stream-cwd-src.jsonl', lines.join('\n') + '\n')
    const raw = readFileSync(src, 'utf-8')

    streamNormalizeSessionFile(src, true, streaming, 53)

    expect(readFileSync(src, 'utf-8')).toBe(applyHeaderCwdFallback(stripSessionEndEntries(raw), homedir()))
  })
})
});

// ======================================================================
// ← src/services/session/__tests__/runtime-checkpoint.test.ts
// ======================================================================

// root 下 chmod 权限位不生效（写/rename 照常成功）——权限类用例在 root 环境跳过
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0


const createdDirs: string[] = []

let runDir_m2: string


/** 恒定可控时钟（时间戳/排序断言可精确到毫秒）。 */
const T0 = 1_700_000_000_000


interface Harness {
  store: RuntimeCheckpointStore
  events: CrashRunLogEvent[]
  setNow: (ms: number) => void
}


function makeHarness(dir: string): Harness {
  const events: CrashRunLogEvent[] = []
  const runLog: CrashLogWriter = { append: (e) => { events.push(e) } }
  let nowMs = T0
  const store = new RuntimeCheckpointStore({ dir, now: () => nowMs, runLog })
  return { store, events, setNow: (ms) => { nowMs = ms } }
}


/** 读主文件（不存在返回 undefined）。 */
function readMainFile(dir: string): Record<string, unknown> | undefined {
  const p = join(dir, CHECKPOINT_FILENAME)
  if (!existsSync(p)) return undefined
  return JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>
}


/** 取主文件里的 sessions 数组。 */
function readSessions(dir: string): Array<Record<string, unknown>> {
  return (readMainFile(dir)?.sessions ?? []) as Array<Record<string, unknown>>
}


/** 失败现场文件名（已排序）。 */
function listFailedSnapshots(dir: string): string[] {
  return readdirSync(dir).filter((n) => n.startsWith(CHECKPOINT_FAILED_PREFIX)).sort()
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('runtime-checkpoint', () => {
beforeEach(() => {
  runDir_m2 = mkdtempSync(join(tmpdir(), 'runtime-checkpoint-'))
  createdDirs.push(runDir_m2)
})
afterAll(() => {
  // maxRetries + retryDelay（教训 d9ad39cb8）：teardown 递归删除瞬态重试
  for (const dir of createdDirs) {
    try {
      chmodSync(dir, 0o700) // 权限用例可能把目录留在只读态
    // eslint-disable-next-line taste/no-silent-catch -- best-effort 清理前恢复权限，失败不阻断 teardown
    } catch {
      // no-op
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})
describe('runtime checkpoint 原子写与完整性降级（D3 契约 3）', () => {
  it('upsert 原子落盘：主文件可解析、无 .tmp 残留', () => {
    const h = makeHarness(runDir_m2)
    h.store.upsertSession({ sessionId: 's1', filePath: '/repo/s1.jsonl', activityAt: T0, viewedAt: T0 - 1000 })

    const parsed = readMainFile(runDir_m2)
    expect(parsed?.version).toBe(1)
    expect(parsed?.updatedAt).toBe(new Date(T0).toISOString())
    expect(readSessions(runDir_m2)).toHaveLength(1)
    expect(readSessions(runDir_m2)[0]).toMatchObject({
      piSessionId: 's1',
      filePath: '/repo/s1.jsonl',
      lastActivityAt: T0,
      lastViewedAt: T0 - 1000,
      occupancy: 'idle',
      backgroundTasks: false,
      relayChildren: false,
    })
    // 原子写完成态：tmp 已被 rename 消费
    expect(existsSync(join(runDir_m2, `${CHECKPOINT_FILENAME}.tmp`))).toBe(false)
  })

  it('中途崩溃读旧版：残留 .tmp（写后未 rename 即崩）不影响 read，且被下次写入覆盖', () => {
    const h = makeHarness(runDir_m2)
    h.store.upsertSession({ sessionId: 's-old', activityAt: T0 })
    const before = readFileSync(join(runDir_m2, CHECKPOINT_FILENAME), 'utf8')
    // 模拟上一进程在 writeFileSync(tmp) 之后、rename 之前死亡：tmp 半截 JSON
    writeFileSync(join(runDir_m2, `${CHECKPOINT_FILENAME}.tmp`), '{"version":1,"sessions":[', 'utf8')

    // 主文件仍是完整旧版（消费方读不到半截 JSON）
    expect(h.store.read()?.sessions.map((s) => s.piSessionId)).toEqual(['s-old'])
    expect(readFileSync(join(runDir_m2, CHECKPOINT_FILENAME), 'utf8')).toBe(before)

    // 下次写入接管 tmp 名并落定新版本
    h.store.upsertSession({ sessionId: 's-new', activityAt: T0 + 1 })
    expect(existsSync(join(runDir_m2, `${CHECKPOINT_FILENAME}.tmp`))).toBe(false)
    expect(h.store.read()?.sessions.map((s) => s.piSessionId)).toEqual(['s-old', 's-new'])
  })

  it.skipIf(isRoot)('写失败（只读目录）保留上一版完整内容 + 不留 tmp + 不抛', () => {
    const h = makeHarness(runDir_m2)
    h.store.upsertSession({ sessionId: 's1', activityAt: T0 })
    const before = readFileSync(join(runDir_m2, CHECKPOINT_FILENAME), 'utf8')

    chmodSync(runDir_m2, 0o500) // 目录不可写：writeFileSync(tmp) EACCES
    expect(() => h.store.upsertSession({ sessionId: 's2', activityAt: T0 + 1 })).not.toThrow()
    chmodSync(runDir_m2, 0o700)

    expect(readFileSync(join(runDir_m2, CHECKPOINT_FILENAME), 'utf8')).toBe(before)
    expect(existsSync(join(runDir_m2, `${CHECKPOINT_FILENAME}.tmp`))).toBe(false)
    // 内存态与磁盘态分叉是容忍的（best-effort 旁路设施）；下次成功写入整体覆盖
    h.store.upsertSession({ sessionId: 's3', activityAt: T0 + 2 })
    expect(readSessions(runDir_m2).map((s) => s.piSessionId).sort()).toEqual(['s1', 's2', 's3'])
  })

  it('read 文件不存在 → undefined（不是空清单：staleness guard 的第 0 步语义）', () => {
    const h = makeHarness(runDir_m2)
    expect(h.store.read()).toBeUndefined()
  })
})
describe('runtime checkpoint 解析失败降级 + 失败现场（D3 契约 3/4）', () => {
  it('损坏文件：read 返回 undefined（不抛）+ 一条 checkpoint-corrupt + 隔离进失败现场', () => {
    const h = makeHarness(runDir_m2)
    writeFileSync(join(runDir_m2, CHECKPOINT_FILENAME), '{ this is not json', 'utf8')

    expect(() => h.store.read()).not.toThrow()
    expect(h.store.read()).toBeUndefined()

    expect(h.events).toHaveLength(1)
    expect(h.events[0]).toMatchObject({ layer: 'runtime', event: 'checkpoint-corrupt', reason: 'parse-failed' })
    expect(h.events[0]!.detailPath).toBe(join(runDir_m2, CHECKPOINT_FILENAME))
    // 失败现场：主位已腾空（消灭「陈旧清单 × 后续真 unclean」误配对窗口）
    expect(existsSync(join(runDir_m2, CHECKPOINT_FILENAME))).toBe(false)
    expect(listFailedSnapshots(runDir_m2)).toHaveLength(1)
  })

  it('形状不合法（sessions 非数组 / 条目无 piSessionId）同样降级', () => {
    const h = makeHarness(runDir_m2)
    writeFileSync(join(runDir_m2, CHECKPOINT_FILENAME), JSON.stringify({ version: 1, sessions: {} }), 'utf8')
    expect(h.store.read()).toBeUndefined()
    expect(h.events).toHaveLength(1)

    writeFileSync(join(runDir_m2, CHECKPOINT_FILENAME), JSON.stringify({ sessions: [{ filePath: '/x' }] }), 'utf8')
    const h2 = makeHarness(runDir_m2)
    expect(h2.store.read()).toBeUndefined()
    expect(h2.events[0]).toMatchObject({ event: 'checkpoint-corrupt' })
  })

  it('失败现场保留最近 3 份（新失败覆盖最旧）', () => {
    const h = makeHarness(runDir_m2)
    for (let i = 0; i < DEFAULT_FAILED_SNAPSHOT_RETENTION + 1; i++) {
      h.setNow(T0 + i * 1000)
      writeFileSync(join(runDir_m2, CHECKPOINT_FILENAME), 'garbage', 'utf8')
      expect(h.store.read()).toBeUndefined()
    }
    const snapshots = listFailedSnapshots(runDir_m2)
    expect(snapshots).toHaveLength(DEFAULT_FAILED_SNAPSHOT_RETENTION)
    // 最旧（T0）被最晚（T0+3000）覆盖，保留 T0+1000..T0+3000
    expect(snapshots[0]).toContain('2023-11-14T22-13-21-000Z')
    expect(snapshots.at(-1)).toContain('2023-11-14T22-13-23-000Z')
  })

  it('保留份数可注入（构造参数）', () => {
    const events: CrashRunLogEvent[] = []
    let nowMs = T0
    const store = new RuntimeCheckpointStore({
      dir: runDir_m2,
      now: () => nowMs,
      runLog: { append: (e) => { events.push(e) } },
      failedSnapshotRetention: 1,
    })
    for (let i = 0; i < 3; i++) {
      nowMs = T0 + i * 1000
      writeFileSync(join(runDir_m2, CHECKPOINT_FILENAME), 'garbage', 'utf8')
      expect(store.read()).toBeUndefined()
    }
    expect(listFailedSnapshots(runDir_m2)).toHaveLength(1)
  })
})
describe('runtime checkpoint rename 同域失败幂等（D3 降级声明）', () => {
  it('ENOENT：源不存在 → already-absent（视为已隔离，非失败）', () => {
    const h = makeHarness(runDir_m2)
    expect(h.store.isolateResidual()).toBe('already-absent')
    expect(h.events).toEqual([])
  })

  it.skipIf(isRoot)('EACCES：rename 与 unlink 同域失败 → 原地残留静默（不抛、主位文件仍在）', () => {
    const h = makeHarness(runDir_m2)
    writeFileSync(join(runDir_m2, CHECKPOINT_FILENAME), 'garbage', 'utf8')
    chmodSync(runDir_m2, 0o500)
    try {
      expect(h.store.isolateResidual()).toBe('residual')
      expect(listFailedSnapshots(runDir_m2)).toEqual([])
      // 反复失败幂等：仍是 residual，且不产生任何事件（静默）
      expect(h.store.isolateResidual()).toBe('residual')
      expect(h.events).toEqual([])
    } finally {
      chmodSync(runDir_m2, 0o700)
    }
    // 权限恢复后重试隔离成功（收敛通道①：下次启动重试）——unlink 同域失败同款
    expect(h.store.isolateResidual()).toBe('isolated')
    expect(listFailedSnapshots(runDir_m2)).toHaveLength(1)
  })

  it.skipIf(isRoot)('重复失败不重复记事件：损坏 + EACCES 原地残留形态 read 两次只记一次', () => {
    const h = makeHarness(runDir_m2)
    writeFileSync(join(runDir_m2, CHECKPOINT_FILENAME), 'garbage', 'utf8')
    chmodSync(runDir_m2, 0o500)
    try {
      expect(h.store.read()).toBeUndefined() // 记 checkpoint-corrupt + 隔离失败（residual）
      expect(h.store.read()).toBeUndefined() // 重复失败：不重复记事件
      expect(h.events).toHaveLength(1)
      expect(existsSync(join(runDir_m2, CHECKPOINT_FILENAME))).toBe(true) // 原地残留（未静默删除）
    } finally {
      chmodSync(runDir_m2, 0o700)
    }
  })
})
describe('runtime checkpoint 持续维护（D3 生命周期事件挂点的写入语义）', () => {
  it('upsert 覆盖式写入（attach / respawn 成功整条刷新）', () => {
    const h = makeHarness(runDir_m2)
    h.store.upsertSession({ sessionId: 's1', filePath: '/a.jsonl', activityAt: T0, viewedAt: T0 })
    h.setNow(T0 + 5000)
    h.store.upsertSession({ sessionId: 's1', filePath: '/a.jsonl', activityAt: T0 + 5000, occupancy: 'occupied' })

    const sessions = readSessions(runDir_m2)
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({ lastActivityAt: T0 + 5000, occupancy: 'occupied', lastViewedAt: null })
  })

  it('removeSession：摘除条目并落盘；未知 session 不落盘（防误删/空写）', () => {
    const h = makeHarness(runDir_m2)
    h.store.upsertSession({ sessionId: 's1', activityAt: T0 })
    h.store.upsertSession({ sessionId: 's2', activityAt: T0 })
    h.store.removeSession('s1')
    expect(readSessions(runDir_m2).map((s) => s.piSessionId)).toEqual(['s2'])

    const before = readFileSync(join(runDir_m2, CHECKPOINT_FILENAME), 'utf8')
    h.store.removeSession('s-unknown')
    expect(readFileSync(join(runDir_m2, CHECKPOINT_FILENAME), 'utf8')).toBe(before)
  })

  it('refreshSessions：只更新已存在条目（不新增——未附着候选不入清单）', () => {
    const h = makeHarness(runDir_m2)
    h.store.upsertSession({ sessionId: 's1', activityAt: T0, viewedAt: T0 })
    h.setNow(T0 + 300_000)
    h.store.refreshSessions([
      { sessionId: 's1', activityAt: T0 + 299_000, viewedAt: T0 + 298_000, occupancy: 'occupied', backgroundTasks: true, relayChildren: false },
      { sessionId: 's-ghost', activityAt: T0 + 299_000 },
    ])

    expect(h.store.hasSession('s-ghost')).toBe(false)
    const sessions = readSessions(runDir_m2)
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({
      piSessionId: 's1',
      lastActivityAt: T0 + 299_000,
      lastViewedAt: T0 + 298_000,
      occupancy: 'occupied',
      backgroundTasks: true,
      relayChildren: false,
    })
  })

  it('refreshSessions：本拍未判定的字段保留现值（undefined ≠ 判定为 false/idle）', () => {
    const h = makeHarness(runDir_m2)
    h.store.upsertSession({ sessionId: 's1', activityAt: T0, viewedAt: T0 - 10, occupancy: 'occupied', backgroundTasks: true })
    h.store.refreshSessions([{ sessionId: 's1', activityAt: T0 + 1000 }])

    expect(readSessions(runDir_m2)[0]).toMatchObject({
      lastActivityAt: T0 + 1000,
      lastViewedAt: T0 - 10,
      occupancy: 'occupied',
      backgroundTasks: true,
    })
  })

  it('refreshSessions：无匹配条目 → 不落盘（checkpoint 文件不因空 tick 被创建）', () => {
    const h = makeHarness(runDir_m2)
    mkdirSync(runDir_m2, { recursive: true })
    h.store.refreshSessions([{ sessionId: 's-ghost', activityAt: T0 }])
    expect(existsSync(join(runDir_m2, CHECKPOINT_FILENAME))).toBe(false)
  })

  it('reset：清内存清单且不动磁盘文件（删除属主在 main / u5，不在本模块）', () => {
    const h = makeHarness(runDir_m2)
    h.store.upsertSession({ sessionId: 's1', activityAt: T0 })
    h.store.reset()
    expect(h.store.listEntries()).toEqual([])
    expect(existsSync(join(runDir_m2, CHECKPOINT_FILENAME))).toBe(true)
  })

  it('覆盖式写入不 seed 磁盘旧文件（残留清单不被当成本进程活跃集复活）', () => {
    // 预置一份「上次遗留」文件（含用户已删的 session）
    writeFileSync(join(runDir_m2, CHECKPOINT_FILENAME), JSON.stringify({
      version: 1,
      updatedAt: new Date(T0).toISOString(),
      sessions: [{ piSessionId: 's-stale', lastActivityAt: T0, occupancy: 'idle', backgroundTasks: false, relayChildren: false }],
    }), 'utf8')

    const h = makeHarness(runDir_m2)
    h.store.upsertSession({ sessionId: 's-live', activityAt: T0 + 1 })
    expect(readSessions(runDir_m2).map((s) => s.piSessionId)).toEqual(['s-live'])
  })
})
describe('runtime checkpoint 写失败可见性（code-harden RT-4#6）', () => {
  it.skipIf(isRoot)('首次写失败立即 warn（限流窗内不刷屏）；窗口过后再失败再 warn（携带连续次数与 last-success 时刻）', () => {
    const h = makeHarness(runDir_m2)
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      // 成功写盘：last-success 时刻更新、非 stale
      h.store.upsertSession({ sessionId: 's1', activityAt: T0 })
      expect(h.store.getLastSuccessfulWriteAt()).toBe(T0)
      expect(h.store.isCheckpointStale()).toBe(false)

      // 失败 1：立即 warn；失败 2（同窗口，now 未推进）：不新增 warn，但 stale 置位
      chmodSync(runDir_m2, 0o500)
      h.store.upsertSession({ sessionId: 's2', activityAt: T0 + 1 })
      h.store.upsertSession({ sessionId: 's3', activityAt: T0 + 2 })
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(h.store.isCheckpointStale()).toBe(true)
      const firstWarn = String(warnSpy.mock.calls[0]?.[0])
      expect(firstWarn).toContain('consecutive=1')
      expect(firstWarn).toContain(new Date(T0).toISOString()) // lastSuccessfulWriteAt 如实携带

      // 窗口（5min）过后再失败：再 warn 一条
      h.setNow(T0 + WRITE_FAILURE_WARN_INTERVAL_MS + 1)
      h.store.upsertSession({ sessionId: 's4', activityAt: T0 + 3 })
      expect(warnSpy).toHaveBeenCalledTimes(2)
      expect(String(warnSpy.mock.calls[1]?.[0])).toContain('consecutive=3')
    } finally {
      chmodSync(runDir_m2, 0o700)
      warnSpy.mockRestore()
    }
  })

  it.skipIf(isRoot)('连续失败达阈值落运行日志事件（每轮连续失败期一次）；成功写盘复位后新一轮再落', () => {
    const h = makeHarness(runDir_m2)
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    try {
      h.store.upsertSession({ sessionId: 's0', activityAt: T0 }) // 成功基线
      chmodSync(runDir_m2, 0o500)
      for (let i = 0; i < WRITE_FAILURE_LEDGER_THRESHOLD; i++) {
        h.store.upsertSession({ sessionId: `s${i}`, activityAt: T0 + i })
      }
      const ledgerAt = (reason: string) => h.events.filter((e) => e.reason === reason)
      expect(ledgerAt('checkpoint-write-failed')).toHaveLength(1)
      expect(ledgerAt('checkpoint-write-failed')[0]).toMatchObject({
        layer: 'runtime',
        event: 'crash',
        reason: 'checkpoint-write-failed',
        detailPath: join(runDir_m2, CHECKPOINT_FILENAME),
      })

      // 同一轮连续失败期内继续失败：不重复运行日志
      h.store.upsertSession({ sessionId: 's-extra', activityAt: T0 })
      expect(ledgerAt('checkpoint-write-failed')).toHaveLength(1)

      // 成功写盘：清 stale、复位计数（新一轮失败可再落运行日志）
      chmodSync(runDir_m2, 0o700)
      h.setNow(T0 + 10)
      h.store.upsertSession({ sessionId: 's-ok', activityAt: T0 + 10 })
      expect(h.store.isCheckpointStale()).toBe(false)
      expect(h.store.getLastSuccessfulWriteAt()).toBe(T0 + 10)

      chmodSync(runDir_m2, 0o500)
      for (let i = 0; i < WRITE_FAILURE_LEDGER_THRESHOLD; i++) {
        h.store.upsertSession({ sessionId: `t${i}`, activityAt: T0 + i })
      }
      expect(ledgerAt('checkpoint-write-failed')).toHaveLength(2)
    } finally {
      chmodSync(runDir_m2, 0o700)
      warnSpy.mockRestore()
    }
  })

  it('成功写盘更新 last-success 时刻；从未写过时为 null（诊断导出范围初始语义）', () => {
    const h = makeHarness(runDir_m2)
    expect(h.store.getLastSuccessfulWriteAt()).toBeNull()
    h.store.upsertSession({ sessionId: 's1', activityAt: T0 })
    h.setNow(T0 + 7_777)
    h.store.removeSession('s1')
    expect(h.store.getLastSuccessfulWriteAt()).toBe(T0 + 7_777)
  })
})
describe('runtime checkpoint 时效性（lag 方向 = 偏漏恢复，D3 显式口径）', () => {
  it('lastActivityAt 只在 tick 刷新：checkpoint 值 ≤ 真实值 → 消费侧算出的 idle ≥ 真实 idle', () => {
    const h = makeHarness(runDir_m2)
    const attachAt = T0
    h.store.upsertSession({ sessionId: 's1', activityAt: attachAt, viewedAt: attachAt })

    // attach 后用户又交互了一次（真实活动时刻 = attachAt + 20min），但本进程尚未到 5min tick
    const realActivityAt = attachAt + 20 * 60 * 1000
    const crashAt = attachAt + 40 * 60 * 1000
    h.setNow(crashAt)

    const entry = h.store.listEntries()[0]!
    const realIdle = crashAt - realActivityAt // 20min
    const computedIdle = crashAt - entry.lastActivityAt! // 40min
    expect(computedIdle).toBeGreaterThanOrEqual(realIdle) // 偏「漏恢复」方向的数学事实

    // tick 搭车刷新后才回到真实值（reaper 每拍调用 refreshSessions 的语义）
    h.store.refreshSessions([{ sessionId: 's1', activityAt: realActivityAt, viewedAt: realActivityAt }])
    expect(h.store.listEntries()[0]!.lastActivityAt).toBe(realActivityAt)
  })
})
describe('runtime checkpoint 单例（生产零新增组合根接线）', () => {
  // 本节验证生产懒初始化语义，但同文件前序节（session-service-checkpoint 等）已用
  // initRuntimeCheckpointStore 固化单例（幂等首个生效），静态绑定拿不到未初始化状态——
  // resetModules 后动态 import 取新模块实例，本节自包含、不影响其他节的静态绑定。
  it('getRuntimeCheckpointStore 懒初始化走 <dataDir>/run/runtime-checkpoint.json', async () => {
    vi.resetModules()
    const mod = await import('../runtime-checkpoint.js')
    const store = mod.getRuntimeCheckpointStore()
    expect(store.runDir).toBe(join(getDataDir(), 'run'))
    expect(store.checkpointPath).toBe(join(getDataDir(), 'run', CHECKPOINT_FILENAME))
  })

  it('initRuntimeCheckpointStore 幂等（重复 init 返回同一实例）', async () => {
    const mod = await import('../runtime-checkpoint.js')
    const first = mod.initRuntimeCheckpointStore({ dir: runDir_m2 })
    const second = mod.initRuntimeCheckpointStore({ dir: join(runDir_m2, 'other') })
    expect(second).toBe(first)
    expect(second.runDir).toBe(first.runDir)
  })
})
});

// ======================================================================
// ← test/session-service.test.ts
// ======================================================================

describe('session-service', () => {
/**
 * SessionService 行为测试（架构重构 Phase 3 第一步 · TDD 护栏）。
 *
 * 目的：在拆分 session-service.ts（722 行巨石）为 3 协作模块之前，
 * 用测试钉住全部 21 个 public 方法 + onSessionExit 回调的现有行为。
 * 拆分后此测试保持绿即证明行为不变。
 *
 * Mock 边界（不 spawn 真 pi、不碰真文件系统）：
 * - pi-config-bridge / trash / message-converter / session-history 全部 vi.mock。
 * - IGitInfoReader 经构造注入（不再 vi.mock 模块），createSetup 提供桩实现。
 * - 构造函数依赖（pm / broker / extensionService）注入 mock 对象。
 * - pm 通过共享 clientMap 让 getClient/hasClient/rekey/getSessionIdByClient 行为自洽。
 * - existsSync 用真实 node:fs，测试数据用真实存在的 cwd（tmpdir）。
 *
 * 覆盖分类（对应 plan 归属表）：
 * - dispatcher：sendMessage / abort（steerMessage/followUpMessage 已随 MF-1-8 退役；compact 编排随 C2 /compact 后台化退役——compactBackground 直投内部命令不经 dispatcher）
 *   （[HISTORICAL] sendSubagentMessage 已随 marker 通道废弃删除，composer 四符号设计 D2）
 * - lifecycle：create / delete / renameSession / restoreSession
 * - Facade：switchModel / setThinkingLevel / getHistory / hasActiveSession / getRpcClient /
 *           ensureActive / listPersistedSessions / getSummary / destroyAll / setSendMessageHook
 * - onSessionExit：构造函数注册的进程退出回调
 */


/** 有状态内存 outbox store 替身（SessionDeliveryDeps 必需项；save 后 load 回读同态）。 */
function memOutboxStore(): OutboxStorage {
  const states = new Map<string, OutboxState>()
  return {
    load: (sid) => states.get(sid) ?? createEmptyOutboxState(),
    save: (sid, state) => {
      states.set(sid, state)
    },
  }
}
















// 索引窗口读模型（turn-boundary-index）：getHistory 用例直 import infra 同源扫描器装配
// （services 层禁 value import infra 实装，测试侧同源装配是 port 注释钦定的恢复动作，
// turn-index-store.ts scanner fail-fast 提示语同款）



// pi-config-bridge 已拆分：session 函数迁入 session-file-utils，model/settings 函数
// 归 pi-provider-store，配置目录归 pi-paths。按 session-store/pi-config-store 的实际
// import 来源分别 mock 各符号（其余实现保留原模块，importOriginal）。
vi.mock('../../../infra/pi/session-file-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/session-file-utils.js')>()
  return {
    ...actual,
    scanPiSessions: () => mockScannedSessions,
  }
})
vi.mock('../../../infra/pi/pi-provider-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-provider-store.js')>()
  return {
    ...actual,
    refreshAll: mocks.refreshAllMock,
    getDefaultModel: () => mocks.defaultModel.value,
    getSkillPaths: () => [],
    readModels: () => ({ providers: {} }),
    readSettings: () => ({}),
  }
})

vi.mock('../../../infra/system/trash.js', () => ({ trash: mocks.trashMock }))
vi.mock('../../../infra/pi/message-converter.js', () => ({ convertPiHistory: mocks.convertPiHistoryMock }))
// importOriginal 形态（非整模块替换）：history-reader 索引窗口编排消费 session-history 的
// 转换复用出口（convertWindowEntries / filterObjectEntries / activePathEntriesOf）与尾读
// 兼容链（tailReadHistory）——这些走实装（真转换 + 真文件读，与 history-bundle 索引用例
// 同范式）；仅隔离 IO 包装（session-records的 fork 定位链消费 getHistoryFromFilePath）。
// getHistoryFromFile / getHistoryTailFromFile 已随全量通路退役（session-history.ts 无此
// 导出），不再提供。
vi.mock('../../../infra/pi/entry-tree-builder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/entry-tree-builder.js')>()
  return {
    ...actual,
    rebuildHistoryFromEntries: mocks.rebuildHistoryFromEntriesMock,
  }
})
vi.mock('../../../services/session-history.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/session-history.js')>()
  return {
    ...actual,
    getHistoryFromFilePath: mocks.getHistoryFromFilePathMock,
  }
})


// ── Mock 之后再 import 被测对象 ─────────────────────────────────────







// ── Mock client / 依赖工厂 ─────────────────────────────────────────

// sendCommand 的完整签名（与 IPiEngine.sendCommand 对齐），复用于多处 mock。
type SendCommandFn = (type: string, params?: Record<string, unknown>, timeout?: number) => Promise<unknown>

/**
 * IPiEngine 的最小可断言 mock。
 * 每个方法用 MockInstance<具体签名>，保证 MockClient 可结构赋给 IPiEngine，
 * 同时允许测试直接访问 client.xxx.mock.calls。
 */
interface MockClient { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
  prompt: MockInstance<(content: string) => Promise<unknown>>
  abort: MockInstance<() => Promise<unknown>>
  steer: MockInstance<(content: string) => Promise<unknown>>
  followUp: MockInstance<(content: string) => Promise<unknown>>
  setModel: MockInstance<(provider: string, modelId: string) => Promise<unknown>>
  setThinkingLevel: MockInstance<(level: string) => Promise<unknown>>
  /** set_session_name RPC mock（W1 数据源治理：活跃 label 持久化唯一写入口）。 */
  setSessionName: MockInstance<(name: string) => Promise<unknown>>
  clear: MockInstance<() => Promise<unknown>>
  getHistory: MockInstance<() => Promise<unknown>>
  /** get_entries RPC mock（entry 树重建路径）。默认空 entries（触发 fallback 尾读）。 */
  getEntries: MockInstance<(since?: string) => Promise<unknown>>
  sendCommand: MockInstance<SendCommandFn>
  /** 切换 pi session 文件（W2 收尾：替代 sendCommand('switch_session')）。 */
  switchSession: MockInstance<(sessionPath: string) => Promise<void>>
  /** 查询 pi get_state（W2 收尾：替代 readPiState/sendCommand('get_state')），返回归一后的 state 对象。 */
  getState: MockInstance<() => Promise<Record<string, unknown> | undefined>>
  getCommands: MockInstance<() => Promise<unknown>>
  getSessionStats: MockInstance<() => Promise<unknown>>
  onEvent: MockInstance<(listener: PiEventListener) => () => void>
  onExit: MockInstance<(callback: (code: number | null) => void) => void>
  kill: MockInstance<() => Promise<void>>
  start: MockInstance<() => Promise<void>>
  /** touchActivity：sendPrompt 入口同步 touch（idle-pi-reclamation D6-1）。 */
  touchActivity: MockInstance<() => void>
  exited: boolean
  /** onEvent 注册的 listener 列表（测试触发 agent_end 用） */
  eventListeners: PiEventListener[]
}

function makeMockClient(overrides: Partial<MockClient> = {}): MockClient {
  const eventListeners: PiEventListener[] = []
  return {
    prompt: vi.fn<(content: string) => Promise<unknown>>().mockResolvedValue(undefined),
    abort: vi.fn<() => Promise<unknown>>().mockResolvedValue(undefined),
    steer: vi.fn<(content: string) => Promise<unknown>>().mockResolvedValue(undefined),
    followUp: vi.fn<(content: string) => Promise<unknown>>().mockResolvedValue(undefined),
    setModel: vi.fn<(provider: string, modelId: string) => Promise<unknown>>().mockResolvedValue(undefined),
    setThinkingLevel: vi.fn<(level: string) => Promise<unknown>>().mockResolvedValue(undefined),
    setSessionName: vi.fn<(name: string) => Promise<unknown>>().mockResolvedValue(undefined),
    clear: vi.fn<() => Promise<unknown>>().mockResolvedValue(undefined),
    getHistory: vi.fn<() => Promise<unknown>>().mockResolvedValue({ data: { messages: [] } }),
    // 默认空 entries → getHistory 走 fallback 尾读（与旧 getHistory 空 messages 行为一致）
    getEntries: vi.fn<(since?: string) => Promise<unknown>>().mockResolvedValue({ data: { entries: [], leafId: null } }),
    sendCommand: vi.fn<SendCommandFn>().mockResolvedValue({ data: {} }),
    switchSession: vi.fn<(sessionPath: string) => Promise<void>>().mockResolvedValue(undefined),
    getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>().mockResolvedValue({}),
    getCommands: vi.fn<() => Promise<unknown>>().mockResolvedValue([]),
    getSessionStats: vi.fn<() => Promise<unknown>>().mockResolvedValue({}),
    // 保存 listener 到 eventListeners，测试可取出触发 agent_end 事件
    onEvent: vi.fn<(listener: PiEventListener) => () => void>((listener) => {
      eventListeners.push(listener)
      return () => { /* noop unsub */ }
    }),
    onExit: vi.fn<(callback: (code: number | null) => void) => void>(),
    kill: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    start: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    // touchActivity：sendPrompt 入口同步 touch（idle-pi-reclamation D6-1）经 pm.getClient
    // 到达 fake client——fake 须补齐该接口成员
    touchActivity: vi.fn(),
    exited: false,
    eventListeners,
    ...overrides,
  }
}

/** 重置跨用例共享状态。 */
function resetMockState(): void {
  mockScannedSessions.length = 0
  mocks.defaultModel.value = { provider: 'test-provider', modelId: 'test-model' }
  mocks.convertPiHistoryMock.mockImplementation((raw: unknown) => raw)
  mocks.rebuildHistoryFromEntriesMock.mockImplementation((entries: unknown[]) => ({ messages: entries as unknown[], clientUuidMap: new Map<string, string>() }))
}

/** 一份完整测试装置：service + 各 mock 依赖 + clientMap + exit 触发器。 */
interface Setup {
  service: SessionService
  pm: IProcessManager
  broker: IMessageBroker
  /** mock IMessageBus（wave:perf-w09 单通道：session 级消息的发布目标） */
  messageBus: IMessageBus
  extensionService: IExtensionService
  clientMap: Map<string, MockClient>
  /** mock 的 IGitInfoReader（readGitInfo 恒 undefined → 摘要 git 字段留空）。供 localSession 复用。 */
  gitInfoReader: IGitInfoReader
  /** [u2] 投递所有权内核注册表（dispatcher 只提交，出站交接在适配层）。 */
  deliveryRegistry: ReturnType<typeof createSessionDeliveryRegistry>
  triggerExit: (sessionId: string, code: number | null, stderr?: string) => void
  /** 直接挂载一个 client 到 clientMap（不走 create），用于 dispatcher 类测试。 */
  mountClient: (sessionId: string, client?: MockClient) => MockClient
  /** 走真实 create 建立一个 session，返回其 id + client。 */
  seedSession: (opts?: {
    label?: string
    cwd?: string
    sessionFile?: string
    commands?: Array<{ name: string; source: string; sourceInfo?: Record<string, unknown> }>
    surface?: 'sidebar' | 'btw'
  }) => Promise<{ id: string; client: MockClient }>
}

let autoId = 0

/**
 * per-session replicated-state 实例组的 teardown 登记表。
 *
 * 播种 refetch 失败（mock 缺 wire 字段）的实例以真时钟 1s/5s 退避重试；用例结束无人
 * dispose 时定时器穿越文件生命周期，全包跑撞上 vitest worker teardown →
 * EnvironmentTeardownError: Closing rpc while "onUserConsoleLog" was pending（exit=1）。
 * 每个创建点（createSetup / 局部 new SessionService）经 trackScalarStates 登记，
 * afterEach 统一 dispose 四实例停止全部定时器。
 */
const liveScalarStateOwners: Array<{ service: SessionService; sids: () => Iterable<string> }> = []

function trackScalarStates(service: SessionService, sids: () => Iterable<string>): void {
  liveScalarStateOwners.push({ service, sids })
}

function createSetup(opts?: { turnIndexScanner?: ITurnIndexScanner }): Setup {
  const clientMap = new Map<string, MockClient>()
  let exitCb: ((sessionId: string, code: number | null, stderr: string) => void) | null = null

  const pm: IProcessManager = {
    // createSession：默认返回一个带唯一 pi sessionId 的 client（模拟 pi get_state）。
    createSession: vi.fn(async (_id: string, _cwd: string) => {
      const piSid = `pi-auto-${++autoId}`
      const client = makeMockClient({
        // W2 收尾后 create 用 client.getState()（返回归一后的 state 对象）
        getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>().mockResolvedValue({
          sessionId: piSid, sessionFile: `${FAKE_ROOT}/${piSid}.jsonl`,
        }),
      })
      clientMap.set(piSid, client)
      return client
    }),
    destroySession: vi.fn(async (id: string) => { clientMap.delete(id) }),
    getClient: vi.fn((id: string) => clientMap.get(id)),
    getSessionIdByClient: vi.fn((client: MockClient) => {
      for (const [k, v] of clientMap) if (v === client) return k
      return undefined
    }),
    hasClient: vi.fn((id: string) => clientMap.has(id)),
    rekey: vi.fn((oldId: string, newId: string) => {
      const c = clientMap.get(oldId)
      if (c) { clientMap.delete(oldId); clientMap.set(newId, c) }
    }),
    onSessionExit: vi.fn((cb) => { exitCb = cb }),
    destroyAll: vi.fn(async () => { clientMap.clear() }),
    // W11：短命 pi 附着 mock——默认以新 ephemeral client 执行 fn（受控可断言）
    withEphemeralPi: vi.fn(async <T,>(_sessionFile: string, fn: (c: IPiEngine) => Promise<T>) =>
      fn(makeMockClient() as unknown as IPiEngine)),
  } as unknown as IProcessManager

  const broker: IMessageBroker = {
    send: vi.fn(),
    broadcast: vi.fn(),
    sendError: vi.fn(),
  } as unknown as IMessageBroker

  // wave:perf-w09（02 文档 D1-2）：session 级消息单通道走 bus.publish（broker 双写路径已删）。
  // dispatcher（构造参数注入）与 session-service 自身（setMessageBus，对齐组合根）共用此 mock。
  const messageBus: IMessageBus = {
    publish: vi.fn(),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    unsubscribeAll: vi.fn(),
    clearSession: vi.fn(),
    forgetSession: vi.fn(),
  } as unknown as IMessageBus

  const extensionService: IExtensionService = {
    getExtensionPaths: vi.fn().mockResolvedValue([]),
  } as unknown as IExtensionService

  const adapterFactory = (_sid: string, _interceptor: unknown): IEventAdapter => ({
    attach: vi.fn(),
    detach: vi.fn(),
  })

  // IGitInfoReader 桩：readGitInfo 恒 undefined（摘要 git 字段留空），pruneStaleCache no-op。
  // 经构造注入（git-info 已 port 化，不再 vi.mock 模块）。
  const gitInfoReader: IGitInfoReader = {
    readGitInfo: vi.fn(() => undefined),
    pruneStaleCache: vi.fn(),
  }

  // WorkspaceService 桩：record no-op，list 返空（W2 构造注入）。
  const workspaceService = {
    record: vi.fn(),
    list: vi.fn().mockReturnValue([]),
  }

  const service = new SessionService(
    pm,
    broker,
    adapterFactory,
    '/tmp',
    extensionService,
    new PiConfigStore(),
    new PiSessionStore(),
    gitInfoReader,
    workspaceService as unknown as ConstructorParameters<typeof SessionService>[8],
    messageBus,
    // [turn-boundary-index] turn 边界扫描 port（SessionService 末位可选构造参，透传给
    // SessionHistoryReader）。缺省不注入 = 索引路径用即抛（scannerPort fail-fast），
    // 存量用例零波及；getHistory 块经 realTurnIndexScanner 注入后索引窗口路径可达。
    opts?.turnIndexScanner,
  )
  service.setMessageBus(messageBus)

  // [u2 投递所有权内核] 出站交接经内核适配层（dispatcher 只提交；交接异步落在注册表）——
  // fixture 按真实组合根装配接内核：session 视图 / ensureActive / workspace.record / bus 同源。
  // 未接线时 dispatcher 的 submitToKernel 显式失败（message.error「delivery registry not wired」）。
  const deliveryRegistry = createSessionDeliveryRegistry({
    getSession: (sid) => service.getSession(sid),
    ensureActive: (sid) => service.ensureActive(sid),
    subscribeAgentSettled: () => () => {},
    recordWorkspace: (cwd) => workspaceService.record(cwd),
    getMessageBus: () => messageBus,
    outboxStore: memOutboxStore(),
  })
  // [MF-1-7] 注册表后置注入 SessionService（活动槽已退役）
  service.setDeliveryRegistry(deliveryRegistry)

  const mountClient = (sessionId: string, client?: MockClient): MockClient => {
    const c = client ?? makeMockClient()
    clientMap.set(sessionId, c)
    return c
  }

  const seedSession: Setup['seedSession'] = async (opts = {}) => {
    const piSid = `pi-seed-${++autoId}`
    const client = makeMockClient({
      // W2 收尾后 create 用 client.getState()（返回归一后的 state 对象）
      getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>().mockResolvedValue({
        sessionId: piSid, sessionFile: opts.sessionFile ?? `${FAKE_ROOT}/${piSid}.jsonl`,
      }),
      getCommands: vi.fn<() => Promise<unknown>>().mockResolvedValue(opts.commands ?? []),
    })
    // 让 createSession mock 本次返回该 client
    vi.mocked(pm.createSession).mockResolvedValueOnce(client as unknown as IPiEngine)
    clientMap.set(piSid, client)
    if (opts.surface === 'btw') {
      // surface 只经 registerSession 尾部参数落地（生产 create 协议无 surface 入参）——
      // btw 归属条目走兼容委托直注册（与 btw 直注册链同形态）
      await service.initializeManagedSession(
        piSid, client as unknown as IPiEngine, opts.cwd ?? tmpdir(), opts.label ?? 'seed',
        opts.sessionFile ?? `${FAKE_ROOT}/${piSid}.jsonl`, undefined, undefined, undefined, undefined, undefined, 'btw',
      )
    } else {
      await service.create(opts.cwd ?? tmpdir(), opts.label ?? 'seed')
    }
    return { id: piSid, client }
  }

  trackScalarStates(service, () => clientMap.keys())

  const setup: Setup = {
    service, pm, broker, messageBus, extensionService, clientMap, gitInfoReader,
    triggerExit: (sid, code, stderr = '') => exitCb?.(sid, code, stderr),
    mountClient, seedSession, deliveryRegistry,
  }
  lastCreatedSetup = setup
  return setup
}

/** 最近一次 createSetup 的装置（用例间清理注册表 timer 用）。 */
let lastCreatedSetup: Setup | undefined

/** 辅助：找指定 type 的已发布消息（按 type 收窄返回 payload 类型）。
 * wave:perf-w09（D1-2）双通道查询：session 级消息走 bus.publish（call[1]），
 * 全局消息（config.sessions 等）仍走 broker.broadcast（call[0]）。 */
function findBroadcast<T extends ServerMessage['type']>(setup: Setup, type: T): ServerMessage<T> | undefined {
  for (const call of vi.mocked(setup.messageBus.publish).mock.calls) {
    if (call[1].type === type) return call[1] as ServerMessage<T>
  }
  for (const call of vi.mocked(setup.broker.broadcast).mock.calls) {
    if (call[0].type === type) return call[0] as ServerMessage<T>
  }
  return undefined
}

/**
 * W12：按 type 取**最后一条** publish——state 话题快照挂钩在多实例收敛过程中可能发
 * 中间组合帧（如 modelId 先收敛、thinkingLevel 在途），终态 = 最后一条（last-value 语义，
 * 与 renderer stateSnapshot 回放同口径）。
 */
function findLastBroadcast<T extends ServerMessage['type']>(setup: Setup, type: T): ServerMessage<T> | undefined {
  const calls = vi.mocked(setup.messageBus.publish).mock.calls
  for (let i = calls.length - 1; i >= 0; i--) {
    if (calls[i]![1].type === type) return calls[i]![1] as ServerMessage<T>
  }
  return undefined
}

/**
 * W10：播种 usage 实例快照（inputTokens 唯一数据源 = get_session_stats，旧 setInputTokens
 * 缓存直写已删——用例需要预设 inputTokens 时经权威源播种，对齐生产行为）。
 * refetch 绕过防抖立即拉取，flush 一个 macrotask 等 doFetch promise 落位。
 */
async function seedUsageSnapshot(
  setup: Setup,
  id: string,
  client: MockClient,
  contextUsage: { tokens: number; contextWindow: number; percent: number },
): Promise<void> {
  client.getSessionStats.mockResolvedValue({ contextUsage })
  setup.service.getScalarReplicatedStates(id)?.usage.refetch()
  await new Promise<void>(r => setTimeout(r, 0))
}

/**
 * W12：等 state 话题快照挂钩发布落地——对齐 w12-owner-snapshot-publish.test.ts 正解
 * （fake timers 推进，替换旧「真 timers 固定睡 400ms」）。
 *
 * 调用契约：vi.useFakeTimers() 须在触发动作（seedSession/switchModel/applyContextUpdate/
 * fetchAndBroadcastContext 等）之前安装——advanceTimersByTimeAsync flush 微任务链需要 fake
 * 时钟语境。推进覆盖整链：markDirty 即拉取（message-domain 改造，无防抖）→ fetch（client
 * 全 mock，微任务即时落定）→ onApplied 同步发布；随后还原真 timers。
 */
async function waitForSnapshotPublish(): Promise<void> {
  await vi.advanceTimersByTimeAsync(50)
  vi.useRealTimers()
}

/**
 * 向 scanPiSessions mock 追加一条 scanned session（补默认字段：name/outcome null、
 * lastModified/timestamp 取当下）。listPersistedSessions 排序类断言需要稳定值时显式传。
 */
function pushScannedSession(input: {
  id: string
  filePath: string
  cwd: string
  name?: string | null
  lastModified?: number
  timestamp?: string
}): MockScannedSession {
  const row: MockScannedSession = {
    id: input.id,
    filePath: input.filePath,
    cwd: input.cwd,
    name: input.name ?? null,
    lastModified: input.lastModified ?? Date.now(),
    timestamp: input.timestamp ?? new Date().toISOString(),
    size: 0,
    outcome: null,
    origin: { kind: 'direct' },
    originSource: 'meta',
  }
  mockScannedSessions.push(row)
  return row
}

/**
 * 让下一次 pm.createSession 返回给定 client。默认 mockResolvedValueOnce（单次）；
 * `persistent` 走 mockResolvedValue（同 id 二次 restore 等需要持续返回的场景）。
 * mockResolvedValueOnce 会绕过 createSession 默认实现（后者负责写 clientMap），
 * 需要 ensureActive/getClient 取到该 client 时传 `clientMapId` 手动关联。
 */
function stubNextCreatedClient(
  target: Setup,
  client: MockClient,
  opts?: { persistent?: boolean; clientMapId?: string },
): void {
  const mocked = vi.mocked(target.pm.createSession)
  if (opts?.persistent) mocked.mockResolvedValue(client as unknown as IPiEngine)
  else mocked.mockResolvedValueOnce(client as unknown as IPiEngine)
  if (opts?.clientMapId !== undefined) target.clientMap.set(opts.clientMapId, client)
}

/**
 * pi message entry JSONL 行（turn 边界 = role:'user'，scanner 边界判定
 * isUserMessageBoundary 同语义）。
 * getHistory 索引窗口用例的 fixture 行构造（与 src/__tests__/history-bundle.test.ts 同范式）。
 */
function piEntryLine(id: string, role: 'user' | 'assistant', text: string): string {
  return JSON.stringify({
    type: 'message',
    id,
    parentId: null,
    timestamp: '2026-11-03T00:00:00.000Z',
    message: { role, content: [{ type: 'text', text }] },
  })
}

/** pi session header JSONL 行（文件首行；索引路径剥 header，转换链单根检查要求剥除）。 */
function piHeaderLine(sid: string): string {
  return JSON.stringify({ type: 'session', id: sid, version: 3 })
}

/**
 * 建真实临时 session 文件（mkdtemp + writeFileSync），用例体跑完无论成败都递归清理
 * （rmSync 参数单点化）。fn 收到目录与文件路径——restoreSession/delete 等直读 JSONL
 * 的路径必须用真实文件（existsSync / stripEnd 语义）。
 */
async function withTempSessionFile(
  dirPrefix: string,
  fileName: string,
  content: string,
  fn: (dir: string, filePath: string) => Promise<void>,
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), dirPrefix))
  try {
    const filePath = join(dir, fileName)
    writeFileSync(filePath, content)
    await fn(dir, filePath)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
}

/**
 * 双 createSetup 用例（adapter detach/attach 可观测断言）的第二套装置：在独立 setup 上
 * 手动装配 SessionService，adapter 工厂注入 spy（attach/detach 调用可断言），
 * workspace 桩与 createSetup 同形（record no-op / list 空）。
 */
function createServiceWithSpyAdapters(
  base: Setup,
  attachSpy: Mock<() => void>,
  detachSpy: Mock<() => void>,
): SessionService {
  return new SessionService(
    base.pm,
    base.broker,
    () => ({ attach: attachSpy, detach: detachSpy }),
    '/tmp',
    base.extensionService,
    new PiConfigStore(),
    new PiSessionStore(),
    base.gitInfoReader,
    { record: vi.fn(), list: vi.fn().mockReturnValue([]) } as unknown as ConstructorParameters<typeof SessionService>[8],
  )
}

// 保险：waitForSnapshotPublish 契约外的 fake timers 泄漏防护（用例中途 fail 时未及还原，
// useRealTimers 幂等，真 timers 下 no-op——不影响 2062 行自管 fake timers 的既有用例）
afterEach(() => {
  vi.useRealTimers()
  // 停掉全部登记实例组的退避/防抖/周期定时器（见 liveScalarStateOwners JSDoc——
  // 泄漏定时器在文件 teardown 后 fire 会撞 vitest worker 关闭，报 unhandled rejection）
  for (const { service, sids } of liveScalarStateOwners) {
    for (const sid of sids()) {
      const states = service.getScalarReplicatedStates(sid)
      if (states) {
        states.scalars.dispose()
        states.usage.dispose()
        states.commands.dispose()
      }
    }
  }
  liveScalarStateOwners.length = 0
})

// [u2] 用例间清理投递内核：释放 30s watchdog（持有期轮询已事件化，无轮询 timer）
afterEach(() => {
  lastCreatedSetup?.deliveryRegistry.disposeAll()
  lastCreatedSetup = undefined
})

// ───────────────────────────────────────────────────────────────────
// dispatcher 类
// ───────────────────────────────────────────────────────────────────

describe('SessionService · dispatcher', () => {
  let setup: Setup
  beforeEach(() => {
    vi.clearAllMocks()
    resetMockState()
    autoId = 0
    setup = createSetup()
  })

  describe('sendMessage', () => {
    it('calls client.prompt with the user content on normal send', async () => {
      const client = setup.mountClient('sid-1')
      // 快路径前提 = 完整注册态 [switch-race-window]：不注册 = 恢复窗口半成品 → 走恢复链
      await setup.service.initializeManagedSession('sid-1', client as unknown as IPiEngine, tmpdir(), 'label')
      await setup.service.sendMessage('sid-1', 'hello pi')
      await flushDelivery()
      // [u2 投递所有权内核] 出站交接在适配层：正文 + 裸标记身份（D2），无图片、direct 投递路径
      expect(client.prompt).toHaveBeenCalledTimes(1)
      const [text, images] = client.prompt.mock.calls[0] as unknown as [string, unknown]
      expect(text).toContain('hello pi')
      expect(text).toMatch(/<!--taiji:msg:[^>]+-->$/) // 裸标记 id（D2 身份）
      expect(images).toBeUndefined()
    })

    it('does not call prompt when hook blocks, and broadcasts message.error with reason', async () => {
      const client = setup.mountClient('sid-1')
      setup.service.setSendMessageHook(async () => ({ blocked: true, reason: 'plugin says no' }))
      await setup.service.sendMessage('sid-1', 'try')
      expect(client.prompt).not.toHaveBeenCalled()
      const err = findBroadcast(setup, 'message.error')
      expect(err?.payload).toMatchObject({ sessionId: 'sid-1', message: 'plugin says no' })
    })

    it('uses default reason when hook blocks without reason', async () => {
      setup.mountClient('sid-1')
      setup.service.setSendMessageHook(async () => ({ blocked: true }))
      await setup.service.sendMessage('sid-1', 'try')
      const err = findBroadcast(setup, 'message.error')
      expect(err?.payload).toMatchObject({ message: 'Message blocked by plugin hook' })
    })

    it('passes through when hook returns blocked:false', async () => {
      const client = setup.mountClient('sid-1')
      // 快路径前提 = 完整注册态 [switch-race-window]（同上）
      await setup.service.initializeManagedSession('sid-1', client as unknown as IPiEngine, tmpdir(), 'label')
      setup.service.setSendMessageHook(async () => ({ blocked: false }))
      await setup.service.sendMessage('sid-1', 'go')
      await flushDelivery()
      expect(client.prompt).toHaveBeenCalledTimes(1)
      expect((client.prompt.mock.calls[0] as unknown as [string])[0]).toContain('go')
    })

    it('passes through when hook returns null', async () => {
      const client = setup.mountClient('sid-1')
      // 快路径前提 = 完整注册态 [switch-race-window]（同上）
      await setup.service.initializeManagedSession('sid-1', client as unknown as IPiEngine, tmpdir(), 'label')
      setup.service.setSendMessageHook(async () => null)
      await setup.service.sendMessage('sid-1', 'go')
      await flushDelivery()
      expect(client.prompt).toHaveBeenCalledTimes(1)
      expect((client.prompt.mock.calls[0] as unknown as [string])[0]).toContain('go')
    })

    // Fix-1：onBeforeSendMessage 的 transform 语义消费侧——hook 返回 modifiedContent
    // 时 dispatcher 用改写后的文本发 pi（demo 插件 !important → IMPORTANT 的消费链路）
    it('sends the hook-modified content when hook returns modifiedContent', async () => {
      const client = setup.mountClient('sid-1')
      // 快路径前提 = 完整注册态 [switch-race-window]（同上）
      await setup.service.initializeManagedSession('sid-1', client as unknown as IPiEngine, tmpdir(), 'label')
      setup.service.setSendMessageHook(async (_sid, content) => ({
        blocked: false,
        modifiedContent: content.replace('!important', 'IMPORTANT'),
      }))
      await setup.service.sendMessage('sid-1', 'hello !important world')
      await flushDelivery()
      expect(client.prompt).toHaveBeenCalledTimes(1)
      const sentText = (client.prompt.mock.calls[0] as unknown as [string])[0]
      expect(sentText).toContain('hello IMPORTANT world')
      expect(sentText).not.toContain('!important') // 改写生效（原文未送出）
    })

    it('blocks take precedence over modifiedContent (no prompt sent)', async () => {
      const client = setup.mountClient('sid-1')
      setup.service.setSendMessageHook(async () => ({
        blocked: true,
        reason: 'denied',
        modifiedContent: 'should not be sent',
      }))
      await setup.service.sendMessage('sid-1', 'go')
      expect(client.prompt).not.toHaveBeenCalled()
      const err = findBroadcast(setup, 'message.error')
      expect(err?.payload).toMatchObject({ message: 'denied' })
    })

    it('broadcasts message.error and skips prompt when hook throws', async () => {
      const client = setup.mountClient('sid-1')
      setup.service.setSendMessageHook(async () => { throw new Error('hook boom') })
      await setup.service.sendMessage('sid-1', 'go')
      expect(client.prompt).not.toHaveBeenCalled()
      const err = findBroadcast(setup, 'message.error')
      expect(err?.payload).toMatchObject({ sessionId: 'sid-1' })
      expect(String(err?.payload.message)).toContain('hook boom')
    })

    it('broadcasts message.error when prompt rejects', async () => {
      const client = setup.mountClient('sid-1')
      // 快路径前提 = 完整注册态 [switch-race-window]（同上）
      await setup.service.initializeManagedSession('sid-1', client as unknown as IPiEngine, tmpdir(), 'label')
      client.prompt.mockRejectedValueOnce(new Error('pi down'))
      await setup.service.sendMessage('sid-1', 'go')
      await flushDelivery()
      // 消息域收敛：受理成功后的出站首败 = 承诺保留 outbox（lastError 落档）+ 同 id 启动
      // 校验重投；上报面 = send RPC envelope，不再走 message.error 广播
      const err = findBroadcast(setup, 'message.error')
      expect(err).toBeUndefined()
    })

    it('marks session isGenerating when session is active (via create)', async () => {
      const { id } = await setup.seedSession()
      await setup.service.sendMessage(id, 'hi')
      await flushDelivery() // 三副作用置位在 prompt 受理之后（D-18）
      const summary = setup.service.getSummary(id)
      expect(summary?.status).toBe('active')
    })
  })

  describe('abort / steer / followUp', () => {
    it('abort calls client.abort', async () => {
      const client = setup.mountClient('sid-a')
      await setup.service.abort('sid-a')
      expect(client.abort).toHaveBeenCalledTimes(1)
    })

    // [HISTORICAL] abort 必须广播 message.complete{stopReason:'aborted'} 终态。
    // handoff 2026-07-04 P2：pi 卡死（静默不退出）时不发 agent_end，若 abort 只调
    // client.abort() 不广播终态，前端 isStreaming 永不复位（违反规则 #3）。
    // session-message-handler 的 message.status reply 走 pending 通道，不触发
    // chat store 收尾逻辑——必须走流式 message.complete 广播。
    it('abort broadcasts message.complete with stopReason aborted', async () => {
      const client = setup.mountClient('sid-a')
      // [U1 迁移] abort 入口三分型（message-dispatcher.ts abort）：型 1「有回合可中止」
      // 才写 stopped 终态 + 广播 complete{aborted}，判定读 occupancy（isGeneratingTurn）
      // ——「有回合在跑」场景须先注册 session 并经转移原语置 generating（禁止直写字段）。
      await setup.service.initializeManagedSession('sid-a', client as unknown as IPiEngine, tmpdir(), 'label')
      applySessionOccupancyTransition(setup.service.getSession('sid-a')!, setup.messageBus, 'generating')
      await setup.service.abort('sid-a')
      const complete = findBroadcast(setup, 'message.complete')
      expect(complete?.payload).toMatchObject({ sessionId: 'sid-a', stopReason: 'aborted' })
    })

    it('abort broadcasts message.error when client.abort fails', async () => {
      const client = setup.mountClient('sid-a')
      client.abort.mockRejectedValueOnce(new Error('pi gone'))
      // abort 失败不 rethrow（已广播 message.error 终态，与 sendPrompt 错误路径对称）
      await setup.service.abort('sid-a')
      const err = findBroadcast(setup, 'message.error')
      expect(err?.payload).toMatchObject({ sessionId: 'sid-a' })
      expect(String(err?.payload?.message)).toContain('pi gone')
    })

    it('abort throws when session has no client', async () => {
      await expect(setup.service.abort('missing')).rejects.toThrow('Session missing not found')
    })

    // [MF-1-8 退役] steerMessage / followUpMessage 用例已删除：renderer/core 消费方经
    // delivery.submit 统一提交（u3b 内核化），dispatcher/sessionService 转发路径与协议条目
    // message.steer / message.follow_up 同批退役——同语义覆盖由 sendMessage（steer 投递路径）
    // 与 useChat 提交链测试承接。
  })

  describe('compactBackground', () => {
    /** seedSession 的在册命令清单（requireCommand 探测命中形态：pi getCommands 返回注册名，无斜杠）。 */
    const compactRegistered = [{ name: '__taiji_compact__', description: '', source: 'extension' }]

    it('命令在册 → prompt 发内部命令（受理即回，不等待压缩全程）+ 零 compaction 广播', async () => {
      // seedSession 注册完整 session 态（ensureActive 快路径需要 sessions Map 条目）+ 命令在册
      const { id, client } = await setup.seedSession({ commands: compactRegistered })
      await setup.service.compactBackground(id)
      expect(client.prompt).toHaveBeenCalledTimes(1)
      expect(client.prompt).toHaveBeenCalledWith('/__taiji_compact__')
      // 零 compaction 广播（后台压缩不发 pi compaction 事件；生命周期态由 interpreter 从
      // pi 事件唯一编排——本 RPC 只承载受理语义）
      const types = [
        ...vi.mocked(setup.broker.broadcast).mock.calls.map(c => c[0].type),
        ...vi.mocked(setup.messageBus.publish).mock.calls.map(c => c[1].type),
      ]
      const compactionTypes = types.filter(t =>
        ['session.compacting', 'session.compacted', 'message.compactionSummary'].includes(t),
      )
      expect(compactionTypes).toHaveLength(0)
    })

    it('customInstructions percent 编码进命令 args（含空格/引号可逆还原）', async () => {
      const { id, client } = await setup.seedSession({ commands: compactRegistered })
      const instructions = '保留 关键决策 与 "引号" 内容'
      await setup.service.compactBackground(id, instructions)
      const sent = vi.mocked(client.prompt).mock.calls[0]?.[0] ?? ''
      // 命令名后恰一个空格 + 编码段（无原始空格——pi args = 首空格后原样余串）
      expect(sent.startsWith('/__taiji_compact__ ')).toBe(true)
      const encoded = sent.slice('/__taiji_compact__ '.length)
      expect(encoded).not.toContain(' ')
      expect(decodeURIComponent(encoded)).toBe(instructions)
    })

    it('命令不在册（扩展未加载）→ 拒发抛错且 prompt 零调用（命令串不进模型，E14 结构性防线）', async () => {
      // seedSession 不传 commands = getCommands 返回 []（smart-context 扩展未加载形态）
      const { id, client } = await setup.seedSession()
      await expect(setup.service.compactBackground(id)).rejects.toThrow(/后台压缩未启动.*smart-context/)
      // 拒发 = 命令串未被 prompt 直投（pi 未注册命令时会把原文当用户消息发给模型）
      expect(client.prompt).not.toHaveBeenCalled()
    })

    it('prompt reject（传输级失败）→ 上抛（renderer toast compactStartFailed 承载）', async () => {
      const { id, client } = await setup.seedSession({ commands: compactRegistered })
      vi.mocked(client.prompt).mockRejectedValueOnce(new Error('pi gone'))
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await expect(setup.service.compactBackground(id)).rejects.toThrow('后台压缩未启动')
      errSpy.mockRestore()
    })

    it('session 无注册（ensureActive 拉活失败）→ 抛错（pi-reclaimed 回执文案）', async () => {
      await expect(setup.service.compactBackground('missing')).rejects.toThrow('后台压缩未启动')
    })
  })
})

// ───────────────────────────────────────────────────────────────────
// lifecycle 类
// ───────────────────────────────────────────────────────────────────

describe('SessionService · lifecycle', () => {
  let setup: Setup
  beforeEach(() => {
    vi.clearAllMocks()
    resetMockState()
    autoId = 0
    setup = createSetup()
  })

  describe('create', () => {
    it('builds a managed session: rekeys to pi sessionId, registers summary', async () => {
      const summary = await setup.service.create(tmpdir(), 'my-label')
      // summary.id 来自 mock client 的 get_state
      expect(summary.id).toMatch(/^pi-auto-\d+$/)
      expect(summary.label).toBe('my-label')
      // rekey 被调用（tempId → piSid）
      expect(setup.pm.rekey).toHaveBeenCalledTimes(1)
      expect(vi.mocked(setup.pm.rekey).mock.calls[0][1]).toBe(summary.id)
      // session 进入 sessions Map
      expect(setup.service.getSummary(summary.id)?.label).toBe('my-label')
    })

    it('queries commands and broadcasts session.commands on create', async () => {
      // fake timers 先于 seedSession 安装：激活发布的挂钩宏任务挂 fake 时钟（create 链全 mock，微任务即时落定）
      vi.useFakeTimers()
      const { id } = await setup.seedSession({ commands: [{ name: 'foo-navigate', source: 'extension' }] })
      // W12：激活发布 = 播种 fetch 快照应用后的挂钩（异步宏任务），等落地
      await waitForSnapshotPublish()
      // commands 广播给前端
      const cmds = findBroadcast(setup, 'session.commands')
      expect(cmds?.payload).toMatchObject({ sessionId: id })
    })

    it('broadcasts session.commands 含 sourceInfo 透传（W2）', async () => {
      // fake timers 先于 seedSession 安装（同上用例：激活挂钩挂 fake 时钟）
      vi.useFakeTimers()
      const { id } = await setup.seedSession({
        commands: [
          {
            name: 'fix',
            source: 'skill',
            sourceInfo: { path: '/proj/skills/fix/SKILL.md', source: 'skill', scope: 'project' },
          },
        ],
      })
      // W12：激活发布经快照挂钩，等落地
      await waitForSnapshotPublish()
      const cmds = findBroadcast(setup, 'session.commands')
      // sourceInfo 从 pi get_commands 透传到快照（commands 实例整字段持有）再到广播 payload
      expect(cmds?.payload.commands[0]).toMatchObject({
        name: 'fix',
        source: 'skill',
        sourceInfo: { path: '/proj/skills/fix/SKILL.md', source: 'skill', scope: 'project' },
      })
      expect(id).toBeDefined()
    })

    it('throws when no default model configured', async () => {
      mocks.defaultModel.value = null
      await expect(setup.service.create(tmpdir())).rejects.toThrow('No model configured')
    })

    it('throws and destroys session when pi returns no sessionId', async () => {
      // W2 收尾后 create 用 client.getState()，返回空对象 → 无 sessionId → 抛错
      const stateless = makeMockClient({
        getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>().mockResolvedValue({}),
      })
      stubNextCreatedClient(setup, stateless)
      await expect(setup.service.create(tmpdir())).rejects.toThrow('did not return a session ID')
      expect(setup.pm.destroySession).toHaveBeenCalledTimes(1)
    })

    it('calls refreshAll after create', async () => {
      await setup.service.create(tmpdir())
      expect(mocks.refreshAllMock).toHaveBeenCalledTimes(1)
    })

    // F7 (remote-host-parity): create 收到不存在的 cwd → 显式 cwd_not_found 零创建（原 INV-7
    // 静默降级 homedir 已退役；existsSync 真实，路径保证不存在）
    it('throws cwd_not_found when requested cwd does not exist (F7, zero creation)', async () => {
      const nonexistentCwd = '/tmp/taiji-test-cwd-nonexistent-' + Date.now()
      await expect(setup.service.create(nonexistentCwd, 'label')).rejects.toMatchObject({
        code: 'cwd_not_found',
        message: expect.stringContaining(nonexistentCwd),
      })
      // 零创建：无 spawn
      expect(setup.pm.createSession).not.toHaveBeenCalled()
    })
  })

  describe('delete', () => {
    it('detaches, destroys process, removes from map (active session)', async () => {
      const { id } = await setup.seedSession()
      await setup.service.delete(id)
      expect(setup.pm.destroySession).toHaveBeenCalledWith(id)
      expect(setup.service.getSummary(id)).toBeUndefined()
      expect(mocks.refreshAllMock).toHaveBeenCalled()
    })

    it('trashes the session file when it exists on disk (non-active scanned)', async () => {
      // 用真实临时文件让 existsSync 返回 true
      await withTempSessionFile('del-', 's.jsonl', '{}', async (dir, filePath) => {
        pushScannedSession({ id: 'scan-del', filePath, cwd: dir })
        await setup.service.delete('scan-del')
        expect(mocks.trashMock).toHaveBeenCalledWith(filePath)
      })
    })

    it('throws when session neither active nor scanned', async () => {
      await expect(setup.service.delete('ghost')).rejects.toThrow('Session ghost not found')
    })
  })

  describe('renameSession', () => {
    it('active session：新名经 pi set_session_name RPC 持久化（W1：不再直写 session JSONL）', async () => {
      const { id, client } = await setup.seedSession({ sessionFile: `${FAKE_ROOT}/x.jsonl` })
      await setup.service.renameSession(id, 'new name')
      // W1 接口契约：活跃分支唯一写入口 = setSessionName RPC（seedSession 的 create 显式
      // label 也走同一 RPC，故断言最后一次调用是 rename 的新名）
      expect(client.setSessionName).toHaveBeenLastCalledWith('new name')
      // 直写路径已随 W11 全删（persistSessionName 不存在），回归检查由 R1 检查承担
      expect(mocks.refreshAllMock).toHaveBeenCalled()
      expect(setup.service.getSummary(id)?.label).toBe('new name')
    })

    it('active session：pi client 不可用（崩溃窗口）时 throw，不静默丢写', async () => {
      const { id } = await setup.seedSession({ sessionFile: `${FAKE_ROOT}/x.jsonl` })
      // 模拟 pi 崩溃：clientMap 移除该 session 的 client（pm.getClient 返回 undefined）
      setup.clientMap.delete(id)
      await expect(setup.service.renameSession(id, 'new name')).rejects.toThrow('pi process is not available')
      // 未持久化、内存 label 也未变（先 RPC 后改内存，失败保留旧名可重试）
      expect(setup.service.getSummary(id)?.label).toBe('seed')
    })

    it('non-active session：短命 pi 附着后 set_session_name RPC（W11：直写全删）', async () => {
      pushScannedSession({ id: 'scan-ren', filePath: `${FAKE_ROOT}/scan-ren.jsonl`, cwd: tmpdir() })
      const ephemeral = makeMockClient()
      vi.mocked(setup.pm.withEphemeralPi).mockImplementationOnce(async (_f, fn) =>
        fn(ephemeral as unknown as IPiEngine))
      await setup.service.renameSession('scan-ren', 'renamed')
      // 非活跃分支经短命 pi 附着目标文件后 RPC（taiji 不再直写 session JSONL）
      expect(setup.pm.withEphemeralPi).toHaveBeenCalledWith(`${FAKE_ROOT}/scan-ren.jsonl`, expect.any(Function))
      expect(ephemeral.setSessionName).toHaveBeenCalledWith('renamed')
    })
  })

  describe('restoreSession', () => {
    it('reuses scanned sessionId and sends switch_session with file path', async () => {
      // B7: restoreSession 直读 JSONL 文件（stripSessionEnd 已删），需真实文件
      await withTempSessionFile(
        'restore-',
        'persist-1.jsonl',
        JSON.stringify({ type: 'session_info', name: 'old' }),
        async (dir, filePath) => {
          pushScannedSession({ id: 'persist-1', filePath, cwd: dir, name: 'old' })
          const client = makeMockClient()
          stubNextCreatedClient(setup, client)
          const summary = await setup.service.restoreSession('persist-1')
          expect(summary.id).toBe('persist-1')
          // [W1 语义变更：直附着正式文件] switchSession 收到原 filePath（不再写
          // $TMPDIR tmpFile 后切 tmp——pi switch_session 永久重绑读写目标）
          expect(client.switchSession).toHaveBeenCalledWith(filePath)
        },
      )
    })

    it('throws when persisted session not found', async () => {
      await expect(setup.service.restoreSession('nope')).rejects.toThrow('Persisted session nope not found')
    })

    it('throws when no default model configured', async () => {
      pushScannedSession({ id: 'persist-2', filePath: `${FAKE_ROOT}/p2.jsonl`, cwd: tmpdir() })
      mocks.defaultModel.value = null
      await expect(setup.service.restoreSession('persist-2')).rejects.toThrow('No model configured')
    })

    // W3 事件监听器所有权（自 session-pool-restoresession.test.ts 归并）：
    // 同 id 二次 restore 必须先 detach 第一次的 adapter（EventAdapter 是 pi 事件监听唯一 owner）
    it('detaches the first adapter when the same sessionId is restored twice', async () => {
      await withTempSessionFile(
        'restore-detach-',
        'persist-detach.jsonl',
        JSON.stringify({ type: 'session_info' }),
        async (dir, filePath) => {
          pushScannedSession({ id: 'persist-detach', filePath, cwd: dir })
          const detachSpy = vi.fn()
          const attachSpy = vi.fn()
          const localSetup = createSetup()
          // 用可观测的 adapter 工厂捕获 detach（同 Facade 组 onSessionExited detach 先例）
          const localService = createServiceWithSpyAdapters(localSetup, attachSpy, detachSpy)
          stubNextCreatedClient(localSetup, makeMockClient(), { persistent: true })
          // 防泄漏登记（notify-once review must-fix）：localService 的 replicated-state
          // 实例定时器需 afterEach 统一 dispose，否则撞 vitest worker teardown
          trackScalarStates(localService, () => ['persist-detach'])

          await localService.restoreSession('persist-detach')
          expect(detachSpy).not.toHaveBeenCalled()

          // 同 id 二次 restore——应先 detach 第一次的 adapter
          await localService.restoreSession('persist-detach')
          expect(detachSpy).toHaveBeenCalledTimes(1)
          expect(attachSpy).toHaveBeenCalledTimes(2)
        },
      )
    })

    // cwd fallback（自 session-pool-restoresession.test.ts 归并）：死路径 cwd → homedir 兜底
    it('falls back to home dir when the scanned session cwd does not exist', async () => {
      await withTempSessionFile(
        'restore-cwd-',
        'persist-cwd.jsonl',
        JSON.stringify({ type: 'session_info' }),
        async (dir, filePath) => {
          const nonexistentCwd = join(dir, 'taiji-test-cwd-nonexistent')
          pushScannedSession({ id: 'persist-cwd', filePath, cwd: nonexistentCwd })
          const client = makeMockClient()
          stubNextCreatedClient(setup, client)

          await setup.service.restoreSession('persist-cwd')

          // createSession 收到的 cwd 不含死路径（F3 归一化兜底 homedir）
          expect(vi.mocked(setup.pm.createSession).mock.calls[0]?.[1]).not.toContain('taiji-test-cwd-nonexistent')
        },
      )
    })

    it('destroys created session when switch_session fails', async () => {
      // B7: restoreSession 直读 JSONL 文件，需真实文件
      await withTempSessionFile(
        'restore-fail-',
        'persist-3.jsonl',
        JSON.stringify({ type: 'session_info' }),
        async (dir, filePath) => {
          pushScannedSession({ id: 'persist-3', filePath, cwd: dir })
          const client = makeMockClient({
            // W2 收尾后 restoreSession 用 client.switchSession，失败时抛错触发清理
            switchSession: vi.fn<(sessionPath: string) => Promise<void>>().mockRejectedValue(new Error('switch failed')),
          })
          stubNextCreatedClient(setup, client)
          await expect(setup.service.restoreSession('persist-3')).rejects.toThrow('switch failed')
          expect(setup.pm.destroySession).toHaveBeenCalledWith('persist-3')
        },
      )
    })
  })
})

// ───────────────────────────────────────────────────────────────────
// Facade 类
// ───────────────────────────────────────────────────────────────────

describe('SessionService · Facade', () => {
  let setup: Setup
  beforeEach(() => {
    vi.clearAllMocks()
    resetMockState()
    autoId = 0
    setup = createSetup()
  })

  describe('switchModel（session 级状态单一 owner：RPC + 缓存 + 广播）', () => {
    it('calls client.setModel and updates cached modelId', async () => {
      const { id, client } = await setup.seedSession()
      vi.mocked(client.setModel).mockClear()
      const returned = await setup.service.switchModel(id, 'anthropic' as ProviderId, 'claude-x')
      // U6 回执普查：返回 get_state 读回的生效模型复合串（非 sessionId）
      expect(returned).toBe('anthropic/claude-x')
      expect(client.setModel).toHaveBeenCalledWith('anthropic', 'claude-x')
      expect(setup.service.getSession(id)?.modelId).toBe('anthropic/claude-x')
    })

    it('session 不在 Map → 先 ensureActive（U2/D5）；该 session 无落盘文件 → 既有码 SESSION_NOT_FOUND 透传（fail-fast，不静默成功）', async () => {
      // model-switch-live-provider-sync U2：停止态不再 throw 'session not active' 早退，
      // 而是 ensureActive 拉活/join；ghost 无落盘 session 文件 → 激活阶段以既有码
      // SESSION_NOT_FOUND 失败（前端据此引导「侧栏删除该会话记录」）。
      await expect(setup.service.switchModel('ghost', 'p' as ProviderId, 'm')).rejects.toMatchObject({
        code: SESSION_NOT_FOUND,
      })
    })

    it('切换后广播 session.state_changed（payload 来自 modelId/thinkingLevel 快照，W12；usage 走 context.update，D1）', async () => {
      const { id, client } = await setup.seedSession()
      // W18：resolver 注入链已删（W12 后生产零消费）——payload 数值全部来自 pi 快照
      // W10：inputTokens 唯一数据源 = usage 实例快照（播种替代旧 setInputTokens 直写）
      await seedUsageSnapshot(setup, id, client, { tokens: 12000, contextWindow: 200000, percent: 6 })
      vi.mocked(client.setModel).mockClear()
      vi.mocked(setup.broker.broadcast).mockClear()
      vi.mocked(setup.messageBus.publish).mockClear()
      // W12：get_state 权威翻新（thinkingLevel + 新模型）——mockResolvedValue 持续，
      // modelId / thinkingLevel 两实例防抖重新拉取都消费同一权威值
      vi.mocked(client.getState).mockResolvedValue({
        thinkingLevel: 'high',
        model: { id: 'claude-x', provider: 'anthropic' },
      })

      // fake timers 安装在播种（真 timers 的 setTimeout 0 flush）之后、动作之前：
      // switchModel 的失效防抖挂 fake 时钟，waitForSnapshotPublish advance 推进收敛
      vi.useFakeTimers()
      await setup.service.switchModel(id, 'anthropic' as ProviderId, 'claude-x')
      // W12：即时广播退役——三实例防抖重新拉取收敛后经快照挂钩发布
      await waitForSnapshotPublish()

      // D1 协议收敛：state_changed 只携带 sessionId/modelId/thinkingLevel（usage 三字段已删）
      const stateChanged = findLastBroadcast(setup, 'session.state_changed')
      expect(stateChanged).toBeDefined()
      expect(stateChanged!.payload).toMatchObject({
        sessionId: id,
        modelId: 'anthropic/claude-x',
        thinkingLevel: 'high',
      })
      // usage 快照真值经 context.update 帧贯穿（单帧单数据，D1）
      const contextUpdate = findLastBroadcast(setup, 'context.update')
      expect(contextUpdate).toBeDefined()
      expect(contextUpdate!.payload).toMatchObject({
        sessionId: id,
        inputTokens: 12000,
        contextLimit: 200000,
        usagePercent: 6,
      })
    })

    it('未注入 resolver 时 usage 帧仍读快照真值（旧「resolver 缺省 0」口径随 W12 退役；断言移至 context.update，D1）', async () => {
      const { id, client } = await setup.seedSession()
      // 不注入 resolver；快照播种 inputTokens（usage 真值经 context.update 帧透出）
      await seedUsageSnapshot(setup, id, client, { tokens: 5000, contextWindow: 100000, percent: 5 })
      // message-domain 单快照改造：state_changed 发布随 scalars 快照应用（onApplied）——
      // getState 须返回合法标量形态，否则 'required' 归一失败即无帧（发布随应用语义）
      vi.mocked(client.getState).mockResolvedValue({
        thinkingLevel: 'medium',
        model: { provider: 'anthropic', id: 'claude-x' },
      })

      vi.useFakeTimers()
      await setup.service.switchModel(id, 'anthropic' as ProviderId, 'claude-x')
      await waitForSnapshotPublish()

      // state_changed 帧恒不含 usage（D1 协议不变量）
      const stateChanged = findBroadcast(setup, 'session.state_changed')
      expect(stateChanged).toBeDefined()
      expect(JSON.stringify(stateChanged!.payload)).not.toContain('usagePercent')
      // usage 快照三字段真值在 context.update 帧
      const contextUpdate = findBroadcast(setup, 'context.update')
      expect(contextUpdate).toBeDefined()
      expect(contextUpdate!.payload).toMatchObject({
        contextLimit: 100000,
        usagePercent: 5,
        inputTokens: 5000,
      })
    })

    it('get_state 失败不反噬主链路：无 state_changed 帧（message-domain：发布随快照应用，失败路径无应用）、switchModel 正常返回生效值', async () => {
      const { id, client } = await setup.seedSession()
      await setup.service.setThinkingLevel(id, 'medium')
      // get_state 持续失败 → scalars 快照未应用 → onApplied 不触发 → 无 state_changed 帧
      //（message-domain 改造：旧「fetch 失败兜底发布 fallback 缓存帧」随发布随应用语义退场，
      // 失败保留 dirty + 退避重试，恢复后下一成功快照的发布帧携带缓存 fallback 值）
      vi.mocked(client.getState).mockRejectedValue(new Error('get_state boom'))

      vi.useFakeTimers()
      const effective = await setup.service.switchModel(id, 'anthropic' as ProviderId, 'claude-x')
      await waitForSnapshotPublish()

      expect(effective).toBe('anthropic/claude-x') // 读回失败 fallback 请求值，主链路不受阻
      const stateChanged = findBroadcast(setup, 'session.state_changed')
      expect(stateChanged).toBeUndefined()
    })
  })

  describe('setThinkingLevel', () => {
    it('updates cache and calls client.setThinkingLevel', async () => {
      const { id, client } = await setup.seedSession()
      vi.mocked(client.setThinkingLevel).mockClear()
      await setup.service.setThinkingLevel(id, 'high')
      expect(client.setThinkingLevel).toHaveBeenCalledWith('high')
      expect(setup.service.getSession(id)?.thinkingLevel).toBe('high')
    })
  })

  describe('getInputTokens（W10：usage 实例快照派生，唯一数据源 = get_session_stats）', () => {
    it('U-setInput-1：快照播种后 getInputTokens 读回快照 inputTokens', async () => {
      const { id, client } = await setup.seedSession()
      await seedUsageSnapshot(setup, id, client, { tokens: 12345, contextWindow: 200000, percent: 6 })
      expect(setup.service.getInputTokens(id)).toBe(12345)
    })

    it('U-setInput-2：不存在的 session（无实例）返回 null（[RT-4#7] 无值 ≠ 0），不抛错', () => {
      expect(setup.service.getInputTokens('nonexistent')).toBe(null)
    })

    it('U-setInput-2b：session 存在但 usage 快照未就绪（fetch 失败保留空）返回 null——无快照与上下文真空显式分形', async () => {
      const { id } = await setup.seedSession()
      // 不播种快照（mock getSessionStats 默认 {} → 拉取失败保留空）：读侧 null 而非折叠为 0
      expect(setup.service.getInputTokens(id)).toBe(null)
      expect(setup.service.getUsagePercent(id)).toBe(null)
    })

    it('U-setInput-2c：[RT-4#7] getUsagePercent 无实例返回 null（语义对齐 getInputTokens）', () => {
      expect(setup.service.getUsagePercent('nonexistent')).toBe(null)
    })

    it('U-setInput-3：applyContextUpdate 事件不直写快照（事件只做失效，W10 五写点收编）', async () => {
      const { id, client } = await setup.seedSession()
      await seedUsageSnapshot(setup, id, client, { tokens: 12345, contextWindow: 200000, percent: 6 })
      setup.service.applyContextUpdate(id, 99999)
      // 事件参数不直写：快照保持播种值（真 timers 下防抖未到点，无重新拉取）
      expect(setup.service.getInputTokens(id)).toBe(12345)
    })
  })

  describe('applyContextUpdate（session 级状态单一 owner：W12 事件只失效，发布归快照挂钩）', () => {
    it('失效收敛后广播 context.update（payload 全字段来自 usage 快照），不直写快照', async () => {
      const { id, client } = await setup.seedSession()
      await seedUsageSnapshot(setup, id, client, { tokens: 10000, contextWindow: 100000, percent: 10 })
      // pi 侧权威已翻新为事件值 25000（同源：turn_end 事件与 get_session_stats 同一数据，
      // 事件即时值即快照将收敛的值——等价性依据）
      client.getSessionStats.mockResolvedValue({ contextUsage: { tokens: 25000, contextWindow: 100000, percent: 25 } })
      vi.mocked(setup.broker.broadcast).mockClear()
      vi.mocked(setup.messageBus.publish).mockClear()

      // W12：事件只失效（markDirty），发布由防抖重新拉取的快照挂钩承担
      //（fake timers 安装在动作前：失效防抖挂 fake 时钟）
      vi.useFakeTimers()
      setup.service.applyContextUpdate(id, 25000)
      await waitForSnapshotPublish()

      const ctxUpdate = findLastBroadcast(setup, 'context.update')
      expect(ctxUpdate).toBeDefined()
      expect(ctxUpdate!.payload).toMatchObject({
        sessionId: id,
        inputTokens: 25000,
        contextLimit: 100000,
        usagePercent: 25, // round(pi percent 25)——与旧「事件值 + resolver 重算」round(25000/100000*100) 同值
      })
      // 快照经唯一数据写路径（fetch）收敛 pi 权威值
      expect(setup.service.getInputTokens(id)).toBe(25000)
    })

    it('inputTokens 为 0 时不广播（agent_end 前的空 usage；markDirty 失效仍发出）', async () => {
      const { id } = await setup.seedSession()
      vi.mocked(setup.broker.broadcast).mockClear()

      setup.service.applyContextUpdate(id, 0)

      // [RT-4#7] 快照未播种（mock getSessionStats 默认 {} → 拉取失败保留空）→ null（无值 ≠ 0）
      expect(setup.service.getInputTokens(id)).toBe(null)
      expect(findBroadcast(setup, 'context.update')).toBeUndefined()
    })

    it('session 不存在时不广播', async () => {
      expect(() => setup.service.applyContextUpdate('ghost', 1000)).not.toThrow()
      expect(findBroadcast(setup, 'context.update')).toBeUndefined()
    })

    it('未注入 resolver：payload 读快照 pi 权威值（resolver 不再参与，W12）', async () => {
      const { id, client } = await setup.seedSession()
      await seedUsageSnapshot(setup, id, client, { tokens: 5000, contextWindow: 100000, percent: 5 })

      vi.useFakeTimers()
      setup.service.applyContextUpdate(id, 5000)
      await waitForSnapshotPublish()

      const ctxUpdate = findBroadcast(setup, 'context.update')
      expect(ctxUpdate).toBeDefined()
      expect(ctxUpdate!.payload).toMatchObject({ contextLimit: 100000, usagePercent: 5, inputTokens: 5000 })
    })
  })

  describe('getUsagePercent（W10：usage 实例快照派生 pi 权威 percent）', () => {
    it('读快照 usagePercent（pi get_session_stats 派生视图，不再本地按缓存重算）', async () => {
      const { id, client } = await setup.seedSession()
      await seedUsageSnapshot(setup, id, client, { tokens: 100000, contextWindow: 200000, percent: 50 })

      expect(setup.service.getUsagePercent(id)).toBe(50)
    })

    it('快照 percent 已被 pi clamp 到 100（inputTokens 超过 contextWindow）', async () => {
      const { id, client } = await setup.seedSession()
      await seedUsageSnapshot(setup, id, client, { tokens: 150000, contextWindow: 100000, percent: 100 })

      expect(setup.service.getUsagePercent(id)).toBe(100)
    })

    it('快照未播种（percent 缺失）返回 null（[RT-4#7] 无值 ≠ 0%）', async () => {
      const { id } = await setup.seedSession()
      expect(setup.service.getUsagePercent(id)).toBe(null)
    })

    it('session 不存在返回 null（[RT-4#7] 无实例 ≠ 0%）', () => {
      expect(setup.service.getUsagePercent('ghost')).toBe(null)
    })
  })

  describe('setLabelCache 回写缓存（session_info_changed 打通用例，MF-3 ③）', () => {
    // 链路：pi session_info_changed → interpreter onSessionRenamed → setLabelCache →
    // 内存 session.label（唯一数据源，commit 9aec7748a toSummary 直读 session.label）→
    // getSummary / listPersistedSessions（broadcastSessionList 数据源）。缺刻痕时 runtime
    // 内存 label 过期会覆盖前端 rename（本批修复的核心 bug）。
    it('U-setLabel-1：setLabelCache 写入后 getSummary().label 读回新值', async () => {
      const { id } = await setup.seedSession({ label: 'old-label' })
      expect(setup.service.getSummary(id)?.label).toBe('old-label')
      // 模拟 EventInterpreter onSessionRenamed 回调（pi auto-rename）
      setup.service.setLabelCache(id, 'renamed-by-pi')
      expect(setup.service.getSummary(id)?.label).toBe('renamed-by-pi')
    })

    it('U-setLabel-2：setLabelCache 后 listPersistedSessions()（broadcastSessionList 数据源）summary.label 为新值', async () => {
      const cwd = tmpdir()
      const { id } = await setup.seedSession({ cwd, label: 'old-label' })
      setup.service.setLabelCache(id, 'renamed-by-pi')
      const groups = setup.service.listPersistedSessions()
      const summary = groups.flatMap(g => g.sessions).find(s => s.id === id)
      expect(summary?.label).toBe('renamed-by-pi')
    })

    it('U-setLabel-3：setLabelCache 对不存在的 session 不抛错（迟到事件的迟到回调）', () => {
      expect(() => setup.service.setLabelCache('ghost', 'x')).not.toThrow()
    })

    it('U-setLabel-empty：空串 label 是权威空值必须写入（pi 清空 session name 场景，组合根 name ?? "" 兜底的下游路径）', async () => {
      // 链路：pi session_info_changed name 为空 → interpreter onSessionRenamed 透传
      // undefined → 组合根 index.ts name ?? '' 兜底为 '' → setLabelCache(id, '')。
      // '' 是 pi 的权威「未命名」声明（sessionName 空 = 未命名合法态）——若 setLabelCache
      // 对空值 return early，内存 label 永远停留在旧名，getSummary/listPersistedSessions
      // 与 pi 侧持久化漂移（旧名复活 bug）。
      const { id } = await setup.seedSession({ label: 'old-label' })
      setup.service.setLabelCache(id, '')
      expect(setup.service.getSummary(id)?.label).toBe('')

      // broadcastSessionList 数据源同值（空串覆盖旧名，非「字段不动」）
      const groups = setup.service.listPersistedSessions()
      const summary = groups.flatMap(g => g.sessions).find(s => s.id === id)
      expect(summary?.label).toBe('')
    })
  })

  describe('inputTokens / tokenCount（W3 事件链路迁移 → W10 usage 实例收编）', () => {
    // W3：attachUsageListener 已删除，回写经中间事件链路（applyContextUpdate /
    // handleTurnEndSideEffects）。W10：applyContextUpdate 不再直写 inputTokens/tokenCount
    //   - applyContextUpdate(sid, inputTokens, totalTokens)：只失效 usage 实例 + 即时广播
    //   - getInputTokens / tokenCount（toSummary）：usage 实例快照派生
    //   - handleTurnEndSideEffects(sid)：复位 isGenerating（agent_end 副作用）
    it('getInputTokens 派生自 usage 实例快照（唯一数据源）', async () => {
      const { id, client } = await setup.seedSession()
      // 播种权威快照（事件链路三条路径 totalTokens 与 inputTokens 同值）
      await seedUsageSnapshot(setup, id, client, { tokens: 15000, contextWindow: 100000, percent: 15 })
      expect(setup.service.getInputTokens(id)).toBe(15000)
    })

    it('agent_end 无 usage（inputTokens=0）时 applyContextUpdate 早退，快照保持', async () => {
      const { id, client } = await setup.seedSession()
      await seedUsageSnapshot(setup, id, client, { tokens: 15000, contextWindow: 100000, percent: 15 })
      // inputTokens=0 检查：不广播（markDirty 失效仍发出，真 timers 防抖未到点无重新拉取）
      setup.service.applyContextUpdate(id, 0, 0)
      expect(setup.service.getInputTokens(id)).toBe(15000)
    })

    it('handleTurnEndSideEffects 复位 isGenerating（agent_end 迁移）', async () => {
      const { id } = await setup.seedSession()
      await setup.service.sendMessage(id, 'hi') // 标记 generating（受理后三副作用置位，D-18）
      await flushDelivery()
      expect(setup.service.getSummary(id)?.status).toBe('active')
      setup.service.handleTurnEndSideEffects(id)
      expect(setup.service.getSummary(id)?.status).toBe('idle')
    })

    it('getInputTokens 对未知 session 返回 null（[RT-4#7] 无实例 ≠ 0）', () => {
      expect(setup.service.getInputTokens('ghost')).toBe(null)
    })
  })

  describe('fetchAndBroadcastContext（session 恢复后推送用量）', () => {
    it('contextUsage.tokens 有值 → 查询失效收敛后经快照挂钩广播 context.update（W12）', async () => {
      const { id, client } = await setup.seedSession()
      // mockResolvedValue 持续：fetchContext 查询 RPC 与防抖重新拉取 RPC 拿同一权威值
      client.getSessionStats.mockResolvedValue({
        contextUsage: { tokens: 69000, contextWindow: 512000, percent: 13.5 },
      })

      // fake timers 安装在动作前：查询失效的防抖挂 fake 时钟
      vi.useFakeTimers()
      await setup.service.fetchAndBroadcastContext(id)
      // W12：fetchAndBroadcastContext 只做查询失效，发布归 usage fetch 快照挂钩
      await waitForSnapshotPublish()

      const msg = findBroadcast(setup, 'context.update')
      expect(msg).toBeDefined()
      expect(msg!.payload).toMatchObject({
        sessionId: id,
        inputTokens: 69000,
        contextLimit: 512000,
        usagePercent: 14, // Math.round(13.5)
      })
    })

    it('contextUsage.tokens=null（compaction 后未跑新 turn）→ 不广播', async () => {
      const client = setup.mountClient('sid-null')
      client.getSessionStats.mockResolvedValueOnce({
        contextUsage: { tokens: null, contextWindow: 512000, percent: null },
      })

      await setup.service.fetchAndBroadcastContext('sid-null')

      expect(findBroadcast(setup, 'context.update')).toBeUndefined()
    })

    it('contextUsage 缺失 → 不广播', async () => {
      const client = setup.mountClient('sid-no-ctx')
      client.getSessionStats.mockResolvedValueOnce({})

      await setup.service.fetchAndBroadcastContext('sid-no-ctx')

      expect(findBroadcast(setup, 'context.update')).toBeUndefined()
    })

    it('session 不存在（client 未挂载）→ no-op 不抛错', async () => {
      await expect(setup.service.fetchAndBroadcastContext('ghost-session')).resolves.toBeUndefined()
      expect(findBroadcast(setup, 'context.update')).toBeUndefined()
    })

    it('getSessionStats 抛错 → 不广播，不抛错（fire-and-forget）', async () => {
      const client = setup.mountClient('sid-err')
      client.getSessionStats.mockRejectedValueOnce(new Error('pi rpc timeout'))

      await expect(setup.service.fetchAndBroadcastContext('sid-err')).resolves.toBeUndefined()
      expect(findBroadcast(setup, 'context.update')).toBeUndefined()
    })
  })

  describe('fetchContext（RPC handler session.getContext 调用，返回 payload）', () => {
    it('contextUsage.tokens 有值 → 返回 {inputTokens, contextLimit, usagePercent}', async () => {
      const client = setup.mountClient('sid-fc')
      client.getSessionStats.mockResolvedValueOnce({
        contextUsage: { tokens: 1630000, contextWindow: 2000000, percent: 81.5 },
      })

      const payload = await setup.service.fetchContext('sid-fc')
      expect(payload).toEqual({
        inputTokens: 1630000,
        contextLimit: 2000000,
        usagePercent: 82, // Math.round(81.5)
      })
    })

    it('contextUsage.tokens=null → 返回 null（不广播、handler reply 空对象）', async () => {
      const client = setup.mountClient('sid-fc-null')
      client.getSessionStats.mockResolvedValueOnce({
        contextUsage: { tokens: null, contextWindow: 512000, percent: null },
      })

      expect(await setup.service.fetchContext('sid-fc-null')).toBeNull()
    })

    it('session 未激活（client 未挂载）→ 抛错（handler 调方 catch）', async () => {
      await expect(setup.service.fetchContext('ghost')).rejects.toThrow('not active')
    })
  })

  describe('hasActiveSession / getRpcClient', () => {
    it('hasActiveSession delegates to pm.hasClient', () => {
      setup.mountClient('sid-h')
      expect(setup.service.hasActiveSession('sid-h')).toBe(true)
      expect(setup.service.hasActiveSession('missing')).toBe(false)
    })

    it('getRpcClient returns the underlying client', () => {
      const client = setup.mountClient('sid-g')
      expect(setup.service.getRpcClient('sid-g')).toBe(client)
      expect(setup.service.getRpcClient('missing')).toBeUndefined()
    })
  })

  describe('getSummary', () => {
    it('returns undefined for unknown session', () => {
      expect(setup.service.getSummary('ghost')).toBeUndefined()
    })

    it('returns summary for active session', async () => {
      const { id } = await setup.seedSession({ label: 'sum' })
      expect(setup.service.getSummary(id)?.label).toBe('sum')
    })
  })

  describe('ensureActive', () => {
    it('returns existing client without restoring', async () => {
      // 快路径前提 = 完整注册态 [switch-race-window]：mountClient 只放 pm 不注册——
      // 活 client + Map 缺条目 = 恢复窗口半成品，会走恢复内核；seedSession 经 create
      // 注册汇聚点播种完整注册态。
      const { id, client } = await setup.seedSession()
      const got = await setup.service.ensureActive(id)
      expect(got).toBe(client)
    })

    it('restores session when client missing and returns new client', async () => {
      // [switch-race-window] 原用例经 stubNextCreatedClient 的 clientMapId 预挂 client，
      // 实际命中的是快路径（空转通过）；快路径加注册态前提后本用例回到真恢复链——
      // 真实临时 session 文件（attach 的 statSync / seeding 读侧都要真文件）。
      await withTempSessionFile('svc-restore-ens', 'ens.jsonl', '{"entries":[]}', async (_dir, filePath) => {
        pushScannedSession({ id: 'persist-ens', filePath, cwd: tmpdir() })
        const client = makeMockClient()
        // spawn 替身：恢复内核 pm.createSession 返回新 client 并按 clientMapId 入进程表
        stubNextCreatedClient(setup, client, { clientMapId: 'persist-ens' })
        const got = await setup.service.ensureActive('persist-ens')
        expect(got).toBe(client)
      })
    })

    it('joins the same in-flight restore when called concurrently (crash-resilience D7-3 join)', async () => {
      // [HISTORICAL] 原断言第二个并发调用被 already being restored 拒绝（throw 语义）；
      // u8（crash-resilience D7-③）throw→join：并发调用等待同一 in-flight Promise，
      // restore 内核只进入一次（不报错不双跑）。
      // [switch-race-window] 恢复执行内核 = RespawnDeps.restore 直连 lifecycle.restoreSession
      // （facade 只是 join 包装）——门控内核须 spy lifecycle，spy facade 拦不到 ensureActive 链。
      // 让 restore 内核挂起，模拟并发 restore。不能 mountClient，否则 ensureActive
      // 走 fast path（直接返回现有 client），不会进入 restoring 分支。
      const lc = setup.service as unknown as { lifecycle: { restoreSession: (sessionId: string) => Promise<SessionSummary> } }
      let resolveRestore!: (v: SessionSummary) => void
      const pending = new Promise<SessionSummary>(r => { resolveRestore = r })
      const kernelSpy = vi.spyOn(lc.lifecycle, 'restoreSession').mockReturnValueOnce(pending)

      const first = setup.service.ensureActive('dedup-sid')
      const second = setup.service.ensureActive('dedup-sid')
      // join：restore 内核只进入一次（没有第二路并发 restore）
      expect(kernelSpy).toHaveBeenCalledTimes(1)
      resolveRestore({} as SessionSummary)
      // 双方都等恢复完成后继续；随后都因恢复后无 summary/client 而 reject（符合无进程的真实场景）。
      // [chat-log T-f F6] ensureActive 慢路径现经 facade.restoreSession 收敛：恢复内核成功但
      // getSummary 落空时先触发 facade 的 summary 守卫（session-service.ts restoreSession），
      // 不再到达 ensureActive 的 `client not available` 兜底——断言对齐现行契约。
      await expect(first).rejects.toThrow(/dedup-sid restored but summary unavailable/)
      await expect(second).rejects.toThrow(/dedup-sid restored but summary unavailable/)
      expect(kernelSpy).toHaveBeenCalledTimes(1)
      kernelSpy.mockRestore()
    })
  })

  describe('getHistory', () => {
    // [turn-boundary-index] 索引窗口读模型（设计 §3.1 AX4）：正常历史查看只有索引窗口这一条
    // 数据路径，读取分派与 pi 进程在场性解耦。旧「缓存×进程四态分派 / 尾读先行首屏 / 后台
    // 全量重建 / 增量合并」用例随 history-rebuild-cache 退役删除（D4），本块钉新终态语义。
    // 装置：createSetup 末位构造参注入 infra 同源扫描器（services 层禁 value import infra，
    // 测试直 import 同源装配 = scannerPort fail-fast 提示的恢复动作）；会话定位经
    // pushScannedSession 喂 scanPiSessions mock（reader.locateMainSessionFile =
    // sessionStore.scanSessions({force:true}) 按 id 查找）+ withTempSessionFile 真实落盘
    // JSONL（索引构建与窗口字节读是真实文件 IO）。各用例 sid 唯一——索引按 sessionId 落盘
    // 到测试 tmp dataDir（vitest globalSetup 钉 TAIJI_AGENT_DATA_DIR），同 sid 跨用例会读到
    // 上一用例的磁盘索引快照。
    beforeEach(() => {
      setup = createSetup({ turnIndexScanner: { scanTurnBoundariesForward, verifyTurnBoundaries } })
    })

    /** 标准三 turn fixture（每 turn = user + assistant 相邻行），header 用传入 sid。 */
    function threeTurnContent(sid: string): string {
      return [
        piHeaderLine(sid),
        piEntryLine('u1', 'user', 'q1'),
        piEntryLine('a1', 'assistant', 'r1'),
        piEntryLine('u2', 'user', 'q2'),
        piEntryLine('a2', 'assistant', 'r2'),
        piEntryLine('u3', 'user', 'q3'),
        piEntryLine('a3', 'assistant', 'r3'),
      ].join('\n') + '\n'
    }

    it('无活跃 client（离线）：首屏返回索引窗口真实内容——读取不依赖 pi 进程（GL1）', async () => {
      await withTempSessionFile('gethist-', 'idx-offline.jsonl', threeTurnContent('idx-offline'), async (dir, filePath) => {
        pushScannedSession({ id: 'idx-offline', filePath, cwd: dir })
        const result = await setup.service.getHistory('idx-offline')
        // identity convertPiHistory 下 messages = pi message 体透传（mapSessionEntries 单点映射）
        expect(result.messages).toEqual([
          { role: 'user', content: [{ type: 'text', text: 'q1' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'r1' }] },
          { role: 'user', content: [{ type: 'text', text: 'q2' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'r2' }] },
          { role: 'user', content: [{ type: 'text', text: 'q3' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'r3' }] },
        ])
        expect(result.truncated).toBe(false)
        expect(result.loadedTurns).toBe(3)
        // totalTurnsEstimate = 完整索引精确总数（设计「cursor 未命中」段改写的字段口径）
        expect(result.totalTurnsEstimate).toBe(3)
      })
    })

    it('pi client 在场：get_entries 零调用，窗口仍来自索引文件（AX4 单一路径）', async () => {
      await withTempSessionFile('gethist-', 'idx-attached.jsonl', threeTurnContent('idx-attached'), async (dir, filePath) => {
        pushScannedSession({ id: 'idx-attached', filePath, cwd: dir })
        const client = setup.mountClient('idx-attached')
        const result = await setup.service.getHistory('idx-attached')
        // 旧链经 client.getEntries 全量重建（rebuildHistoryFromEntries）已退役——
        // 进程在场也不改变读取口径（执行进程是否存在不得改变消息口径）
        expect(client.getEntries).not.toHaveBeenCalled()
        expect(result.messages).toHaveLength(6)
        expect(result.totalTurnsEstimate).toBe(3)
      })
    })

    it('generating 会话不分派：读取仍走索引窗口（执行状态不改变消息口径，AX4）', async () => {
      await withTempSessionFile('gethist-', 'idx-generating.jsonl', threeTurnContent('idx-generating'), async (dir, filePath) => {
        pushScannedSession({ id: 'idx-generating', filePath, cwd: dir })
        const client = setup.mountClient('idx-generating')
        await setup.service.initializeManagedSession('idx-generating', client as unknown as IPiEngine, tmpdir(), 'seed')
        // 经转移原语置 generating（与 abort 用例同款，禁止直写状态字段）
        applySessionOccupancyTransition(setup.service.getSession('idx-generating')!, setup.messageBus, 'generating')
        const result = await setup.service.getHistory('idx-generating')
        // 旧「generating 参与四态分派」语义退役——任意执行状态下窗口照常返回
        expect(result.messages).toHaveLength(6)
        expect(result.loadedTurns).toBe(3)
      })
    })

    it('零 turn 文件（无 user 边界）：索引落盘 turns=[] 后走尾读兼容分支（现有计数口径）', async () => {
      await withTempSessionFile('gethist-', 'idx-zero-turn.jsonl', [
        piHeaderLine('idx-zero-turn'),
        piEntryLine('a1', 'assistant', 'only-reply'),
      ].join('\n') + '\n', async (dir, filePath) => {
        pushScannedSession({ id: 'idx-zero-turn', filePath, cwd: dir })
        const result = await setup.service.getHistory('idx-zero-turn')
        // 兼容分支 = tailReadHistory 现状语义：无 user turn 文件 loadedTurns 0（不视作 1 turn），
        // assistant 行内容照常返回；出现首个 user turn 后自然回到索引路径
        expect(result.messages).toEqual([
          { role: 'assistant', content: [{ type: 'text', text: 'only-reply' }] },
        ])
        expect(result.truncated).toBe(false)
        expect(result.loadedTurns).toBe(0)
        expect(result.totalTurnsEstimate).toBe(0)
      })
    })

    it('定位 miss（无扫描条目）→ 空页静默降级（scanSessions 按 id 查找 miss = 现状空）', async () => {
      const result = await setup.service.getHistory('idx-loc-miss')
      expect(result.messages).toEqual([])
      expect(result.truncated).toBe(false)
      expect(result.loadedTurns).toBe(0)
      expect(result.totalTurnsEstimate).toBe(0)
    })

    it('cursor 未命中 turns → 尾读 cursor 兼容链：真正未知 cursor 空页 truncated=false（不报错）', async () => {
      await withTempSessionFile('gethist-', 'idx-cursor-miss.jsonl', threeTurnContent('idx-cursor-miss'), async (dir, filePath) => {
        pushScannedSession({ id: 'idx-cursor-miss', filePath, cwd: dir })
        await setup.service.getHistory('idx-cursor-miss') // 先建索引
        const page = await setup.service.getHistory('idx-cursor-miss', { cursor: 'gone-entry' })
        // 兼容链定位失败 → 空页 + truncated=false（翻页到头语义，与旧未知 cursor 行为一致）
        expect(page.messages).toEqual([])
        expect(page.truncated).toBe(false)
      })
    })

    it('cursor 命中翻页：锚前窗口 + limitTurns 透传；两次读取返回独立数组实例（就地变更不打穿）', async () => {
      await withTempSessionFile('gethist-', 'idx-cursor-page.jsonl', threeTurnContent('idx-cursor-page'), async (dir, filePath) => {
        pushScannedSession({ id: 'idx-cursor-page', filePath, cwd: dir })
        const page = await setup.service.getHistory('idx-cursor-page', { cursor: 'u3', limitTurns: 2 })
        // 锚（u3 所在 turn 3）之前最近 2 turns；锚所在 turn 只进校验集合不返回（D3）
        expect(page.messages).toEqual([
          { role: 'user', content: [{ type: 'text', text: 'q1' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'r1' }] },
          { role: 'user', content: [{ type: 'text', text: 'q2' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'r2' }] },
        ])
        expect(page.truncated).toBe(false) // 锚前窗口含首条 turn（无更早历史）
        expect(page.loadedTurns).toBe(2)

        // 实例隔离（旧「浅拷贝」用例的索引版语义）：每次读取新数组交付，调用方可就地变更，
        // 不影响后续读取（emptyPage/窗口 messages 均为每次新对象）
        const latest = await setup.service.getHistory('idx-cursor-page')
        latest.messages.push({ role: 'user', content: [] } as unknown as Message)
        const again = await setup.service.getHistory('idx-cursor-page')
        expect(again.messages).toHaveLength(6)
      })
    })
  })

  describe('listPersistedSessions', () => {
    it('groups persisted sessions by cwd', () => {
      pushScannedSession({ id: 'a', filePath: `${FAKE_ROOT}/a.jsonl`, cwd: '/proj', lastModified: 1, timestamp: '' })
      pushScannedSession({ id: 'b', filePath: `${FAKE_ROOT}/b.jsonl`, cwd: '/proj', lastModified: 2, timestamp: '' })
      pushScannedSession({ id: 'c', filePath: `${FAKE_ROOT}/c.jsonl`, cwd: '/other', lastModified: 3, timestamp: '' })
      const groups = setup.service.listPersistedSessions() as SessionGroup[]
      const projGroup = groups.find(g => g.cwd === '/proj')
      expect(projGroup?.sessions.map(s => s.id).sort()).toEqual(['a', 'b'])
      expect(groups.find(g => g.cwd === '/other')?.sessions.length).toBe(1)
    })

    it('includes active sessions and excludes their duplicate file entries', async () => {
      const { id } = await setup.seedSession({ sessionFile: `${FAKE_ROOT}/dup.jsonl`, cwd: tmpdir() })
      pushScannedSession({ id, filePath: `${FAKE_ROOT}/dup.jsonl`, cwd: tmpdir(), lastModified: 1, timestamp: '' })
      const groups = setup.service.listPersistedSessions()
      const allIds = groups.flatMap(g => g.sessions.map(s => s.id))
      // 活跃 session 出现一次，持久化副本被过滤
      expect(allIds.filter(x => x === id).length).toBe(1)
    })

    it('excludes non-sidebar sessions (surface=btw 不进 sidebar 列表)', async () => {
      const cwd = tmpdir()
      // 普通session：可见
      const { id: visibleId } = await setup.seedSession({ cwd, label: 'visible' })
      // btw 线（surface=btw）：应被过滤
      const { id: btwId } = await setup.seedSession({ cwd, label: 'line', surface: 'btw' })

      const groups = setup.service.listPersistedSessions()
      const allIds = groups.flatMap(g => g.sessions.map(s => s.id))
      expect(allIds).toContain(visibleId)
      expect(allIds).not.toContain(btwId)
    })
  })

  /** 结果回执通道装置（subagent-composer 2026-10-18 契约）：cancel/message 转发带
   * --req=<uuid>，runtime 在 prompt resolve 后读请求作用域回执文件（缺失 = 通道失败
   * throw）。装置：① getPiAgentDir 临时切到 tmpdir 下 agentDir（读侧目录推导生产同源）；
   * ② prompt mock 解析命令内 --req=<id>，按 service 同源 cwd 写 {"scope":"ok"} 回执
   * （extension 写侧时序：handler 落盘先于 prompt resolve）。返回恢复函数（finally 调）。 */
  const armSubagentReceiptChannel = (
    prompt: MockInstance<(content: string) => Promise<unknown>>,
    sessionId: string,
  ): (() => void) => {
    const agentDir = mkdtempSync(join(tmpdir(), 'session-service-receipt-'))
    piAgentDirRef.dir = agentDir
    prompt.mockImplementation(async (text: string) => {
      const req = /--req=([\w-]+)/.exec(text)?.[1]
      if (req !== undefined) {
        // 与读侧 consumeSubagentActionResultFile 同键：sessionId + getConfigDir()（同 env 数据根）
        const dir = getSubagentMessageResultsDir(sessionId, getConfigDir())
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, `${req}.json`), JSON.stringify({ scope: 'ok' }))
      }
    })
    return () => {
      piAgentDirRef.dir = '/mock/taiji/agent'
      rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  }

  describe('subagentAction（扩展 slash command 转发）', () => {
    it('subagentAction cancel 转发 /subagents cancel <subagentId> --req=<uuid> 到 pi prompt', async () => {
      const { id, client } = await setup.seedSession()
      vi.mocked(client.prompt).mockClear()
      const restore = armSubagentReceiptChannel(client.prompt, id)
      try {
        await setup.service.subagentAction(id, 'cancel', { subagentId: 'bg-abc-1-123' })
        // [结果回执契约 2026-10-18] 请求作用域 --req=<uuid>（uuid 段锚形态不锚值）
        expect(client.prompt).toHaveBeenCalledWith(
          expect.stringMatching(/^\/subagents cancel bg-abc-1-123 --req=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
        )
      } finally {
        restore()
      }
    })

    it('subagentAction session 不活跃 → throw', async () => {
      await expect(setup.service.subagentAction('ghost', 'cancel', { subagentId: 'bg-x' })).rejects.toThrow('not active')
    })

    it('subagentAction message 转发 /subagents message <subagentId> --req=<uuid> <text>', async () => {
      const { id, client } = await setup.seedSession()
      vi.mocked(client.prompt).mockClear()
      const restore = armSubagentReceiptChannel(client.prompt, id)
      try {
        await setup.service.subagentAction(id, 'message', { subagentId: 'sa-1', text: '汇报当前进度' })
        const sent = (client.prompt.mock.calls[0] as unknown as [string])[0]
        const parsed = /^\/subagents message sa-1 --req=([\w-]+) (.*)$/.exec(sent)
        // --req=<uuid> 夹在 subagentId 与 text 之间；uuid 锚形态，无标记文本原文通过
        expect(parsed).not.toBeNull()
        expect(parsed![1]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
        expect(parsed![2]).toBe('汇报当前进度')
      } finally {
        restore()
      }
    })

    it('subagentAction start 转发 /subagents start <slug> <task>', async () => {
      const { id, client } = await setup.seedSession()
      vi.mocked(client.prompt).mockClear()
      await setup.service.subagentAction(id, 'start', { slug: 'fix-login', task: '修复登录页 并写测试' })
      expect(client.prompt).toHaveBeenCalledWith('/subagents start fix-login 修复登录页 并写测试')
    })

    // ── 换行编码（转义协议，composer 四符号 §3.3.3 / 探针 P3）──
    // 命令必须单行：真实换行编码为字面 \n 两字符，原生反斜杠编码为 \\（防歧义），
    // extension 侧经 shared decodeNewlineEscapes 互逆还原（规范实现单源，见下方互逆断言）。

    it('message text 含真实换行 → 编码为字面 \\n（命令保持单行）', async () => {
      const { id, client } = await setup.seedSession()
      const restore = armSubagentReceiptChannel(client.prompt, id)
      try {
        await setup.service.subagentAction(id, 'message', { subagentId: 'sa-1', text: '第一行\n第二行' })
        // 期望串是字面反斜杠+n（源码里写 \\n）；--req=<uuid> 之后的 text 为 encode 产物
        const sent = (client.prompt.mock.calls[0] as unknown as [string])[0]
        const parsed = /^\/subagents message sa-1 --req=[\w-]+ (.*)$/.exec(sent)
        expect(parsed).not.toBeNull()
        expect(parsed![1]).toBe('第一行\\n第二行')
        expect(sent.includes('\n')).toBe(false)
      } finally {
        restore()
      }
    })

    it('message text 含字面反斜杠+n（如路径 C:\\new）→ 反斜杠转义，不与换行歧义', async () => {
      const { id, client } = await setup.seedSession()
      // 源码 'C:\\new' = 字面反斜杠 + n
      const restore = armSubagentReceiptChannel(client.prompt, id)
      try {
        await setup.service.subagentAction(id, 'message', { subagentId: 'sa-1', text: '路径 C:\\new 的说明' })
        // 期望：反斜杠翻倍为 \\，n 保持字面
        const sent = (client.prompt.mock.calls[0] as unknown as [string])[0]
        const parsed = /^\/subagents message sa-1 --req=[\w-]+ (.*)$/.exec(sent)
        expect(parsed).not.toBeNull()
        expect(parsed![1]).toBe('路径 C:\\\\new 的说明')
      } finally {
        restore()
      }
    })

    it('start task 同样走换行编码', async () => {
      const { id, client } = await setup.seedSession()
      await setup.service.subagentAction(id, 'start', { slug: 'my-slug', task: '任务一\n任务二' })
      expect(client.prompt).toHaveBeenCalledWith('/subagents start my-slug 任务一\\n任务二')
    })

    // ── 转义协议互逆（encode（runtime 自写）↔ decodeNewlineEscapes（@taiji/shared 规范实现））──
    // 真单源断言：decode 不再用本文件手工镜像（双侧同错假绿形态），直接消费 shared
    // 导出的规范实现（extension command-actions 同语义），encode 与 decode 分属两处实现。
    it.each([
      ['原文含字面 \\n（反斜杠+n）', '路径 C:\\new folder'],
      ['原文含反斜杠（非 n 前缀）', '正则 \\d+ 与 \\\\server\\share'],
      ['原文含真实换行', '第一行\n第二行'],
      ['混合：反斜杠 + 真实换行 + 字面 \\n 同文', 'C:\\new\n正则 \\d+\n收尾'],
    ])('encodeDirectiveText 互逆（%s）→ decode(encode(x)) === x', (_label, original) => {
      expect(decodeNewlineEscapes(encodeDirectiveText(original))).toBe(original)
    })

    it('encodeDirectiveText 产物不含真实换行（命令单行不变式）', () => {
      const encoded = encodeDirectiveText('a\nb\nc\\d')
      expect(encoded.includes('\n')).toBe(false)
    })

    // ── 必填字段 fail-fast（错误指向恢复动作：调用方补齐字段）──

    it('cancel 缺 subagentId → throw', async () => {
      const { id } = await setup.seedSession()
      await expect(setup.service.subagentAction(id, 'cancel', {})).rejects.toThrow('subagentId is required')
    })

    it('message 缺 text → throw', async () => {
      const { id } = await setup.seedSession()
      await expect(setup.service.subagentAction(id, 'message', { subagentId: 'sa-1' })).rejects.toThrow('subagentId and text are required')
    })

    it('start 缺 slug → throw', async () => {
      const { id } = await setup.seedSession()
      await expect(setup.service.subagentAction(id, 'start', { task: 't' })).rejects.toThrow('slug and task are required')
    })
  })

  describe('setSendMessageHook', () => {
    it('stores the hook (subsequent sendMessage uses it)', async () => {
      const client = setup.mountClient('sid-hook')
      // 内核 submit 受理门（消息域收敛）：未注册 session 直接拒——hook 用例补完整注册态
      await setup.service.initializeManagedSession('sid-hook', client as unknown as IPiEngine, tmpdir(), 'label')
      const hook = vi.fn(async () => ({ blocked: false }))
      setup.service.setSendMessageHook(hook)
      await setup.service.sendMessage('sid-hook', 'x')
      expect(hook).toHaveBeenCalledWith('sid-hook', 'x')
    })
  })

  describe('destroyAll', () => {
    it('detaches, calls pm.destroyAll, clears map', async () => {
      const { id: id1 } = await setup.seedSession({ label: 's1' })
      const { id: id2 } = await setup.seedSession({ label: 's2' })
      await setup.service.destroyAll()
      expect(setup.pm.destroyAll).toHaveBeenCalledTimes(1)
      expect(setup.service.getSummary(id1)).toBeUndefined()
      expect(setup.service.getSummary(id2)).toBeUndefined()
    })
  })
})

// ───────────────────────────────────────────────────────────────────
// onSessionExit 回调（构造函数注册）
// ───────────────────────────────────────────────────────────────────

describe('SessionService · onSessionExit callback', () => {
  let setup: Setup
  beforeEach(() => {
    vi.clearAllMocks()
    resetMockState()
    autoId = 0
    setup = createSetup()
  })

  it('constructor registers a callback on pm.onSessionExit', () => {
    expect(setup.pm.onSessionExit).toHaveBeenCalledTimes(1)
    expect(typeof vi.mocked(setup.pm.onSessionExit).mock.calls[0][0]).toBe('function')
  })

  it('on exit: removes session, list 帧经摘要 publisher + session.exited', async () => {
    // E 程序 M1/M2：退出收敛的列表刷新已从 config.sessions 整表广播改为摘要增量帧
    // （notifySessionChanged 'terminal'，dead 簿记 upsert）——fixture 注入 spy publisher
    // 钉住新通道（publisher 未注入 = no-op，无帧可断言）。
    const notifySessionChanged = vi.fn()
    setup.service.setSummaryPublisher({
      notifySessionChanged,
    } as unknown as Parameters<SessionService['setSummaryPublisher']>[0])
    const { id } = await setup.seedSession()
    setup.triggerExit(id, 1)
    // session 已移除
    expect(setup.service.getSummary(id)).toBeUndefined()
    // 列表刷新 = publisher 增量帧（dead 语义：removed 帧会抹行，破坏置灰/重开入口）
    expect(notifySessionChanged).toHaveBeenCalledWith(id, 'terminal')
    // 不再广播 config.sessions 整表（E 程序 M1/M2 后 publisher 单点 [过渡] 通道）
    expect(findBroadcast(setup, 'config.sessions')).toBeUndefined()
    // 广播 session.exited（含 exit code），不再用 message.error（消除双广播 + 语义分离）
    const exitedMsg = findBroadcast(setup, 'session.exited')
    expect(exitedMsg?.payload).toMatchObject({ sessionId: id, code: 1 })
    expect(String(exitedMsg?.payload.reason)).toContain('code: 1')
    // 不应再广播 message.error（session.exited 取代了它）
    const errMsg = findBroadcast(setup, 'message.error')
    expect(errMsg).toBeUndefined()
  })

  it('on exit: session.exited reason includes stderr when provided', async () => {
    const { id } = await setup.seedSession()
    setup.triggerExit(id, 1, 'Error: Failed to load extension "bad-ext"')
    const exitedMsg = findBroadcast(setup, 'session.exited')
    expect(exitedMsg?.payload).toMatchObject({ sessionId: id, code: 1 })
    // reason 含 stderr 内容（诊断价值）
    expect(String(exitedMsg?.payload.reason)).toContain('Failed to load extension')
  })

  it('on exit: session.exited reason is concise when stderr is empty', async () => {
    const { id } = await setup.seedSession()
    setup.triggerExit(id, 0, '')
    const exitedMsg = findBroadcast(setup, 'session.exited')
    expect(exitedMsg?.payload).toMatchObject({ sessionId: id, code: 0 })
    expect(String(exitedMsg?.payload.reason)).toBe('Session process exited (code: 0)')
  })

  it('on exit: adapter.detach is invoked (W3: usage listener removed, EventAdapter sole listener)', async () => {
    // 用可观测的 adapter 工厂捕获 detach
    const detachSpy = vi.fn()
    const attachSpy = vi.fn()
    const localSetup = createSetup()
    // 替换 adapterFactory：直接 new 一个带 spy 的 service
    const localService = createServiceWithSpyAdapters(localSetup, attachSpy, detachSpy)
    // 防泄漏登记（notify-once review must-fix）：localService 的 replicated-state
    // 实例定时器需 afterEach 统一 dispose，否则撞 vitest worker teardown
    trackScalarStates(localService, () => localSetup.clientMap.keys())
    const piSid = 'pi-detach-1'
    const client = makeMockClient({
      // W2 收尾后 create 用 client.getState()，返回归一后的 state 对象
      getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>().mockResolvedValue({
        sessionId: piSid, sessionFile: `${FAKE_ROOT}/${piSid}.jsonl`,
      }),
    })
    stubNextCreatedClient(localSetup, client, { clientMapId: piSid })
    await localService.create(tmpdir(), 'l')
    expect(attachSpy).toHaveBeenCalledTimes(1)
    localSetup.triggerExit(piSid, 0)
    expect(detachSpy).toHaveBeenCalledTimes(1)
  })

  it('is a no-op when the exited session is unknown', async () => {
    setup.triggerExit('ghost', 0)
    // 不应该广播 session.exited（只有已知 session 才广播）
    const exitedMsg = findBroadcast(setup, 'session.exited')
    expect(exitedMsg).toBeUndefined()
  })
})

// ── wave:runtime-patch ipc-converge-a3 W2：业务持久化写迁移的安全检查回归 ──
// 背景：write-session-image / migrate-session-image / write-segments-metadata 三个 IPC handler
// 从 main 迁到 runtime session-service（WS：session.writeImage/migrateImage/writeSegments）时，
// 原 Electron 测试（apps/electron/main/test/privileged-handlers.test.ts，-476 行）未随迁，
// 安全检查（20MB 上限 / mimeType image/* / name sanitize 防目录穿越 / fromPath 白名单 /
// segments.json 原子写 + 损坏恢复）失去唯一回归保护。以下用例按 runtime 真实 API 签名
// （service 直接调用，非 IPC handler 形态）移植，断言强度与原用例一致（TC3 零削弱）。
//
// 真实文件 I/O：writeImage/migrateImage/writeSegmentsMetadata 写真实 attachments/tmpdir 文件，
// 测试读回校验后清理。不 mock node:fs/os/path——这些模块 mock 会破坏同文件其他用例。
// dataDir 由 vitest globalSetup 的 TAIJI_AGENT_DATA_DIR 指向 tmp 目录，不会污染用户数据。
describe('SessionService · 业务持久化写安全检查（W2 ipc-converge-a3 移植）', () => {
  let service: SessionService

  beforeEach(() => {
    vi.clearAllMocks()
    service = createSetup().service
  })

  const writtenPaths: string[] = []
  afterEach(() => {
    for (const p of writtenPaths.splice(0)) {
      try { rmSync(p) } catch { /* 忽略清理失败 */ }
    }
  })

  describe('writeImage（原 write-session-image IPC handler）', () => {
    // 隔离纪律（与下方 segments describe 同款）：落真实 fs 的用例一律用本 describe 专属
    // sessionId 命名空间，不裸用 's1' 这类全仓测试高频内存态 id——真实写入目标
    // <dataDir>/ext-sessions/<sid>/attachments 按 sid 分区，专属 id 结构性排除跨文件路径碰撞。
    const wiSid = 'sess-wi-shared'

    it('W3TC3: panel 态（sessionId 非空）→ 写 attachments/<sessionId>/ 返回 {path,fileName,displayName,id,persisted:true}', async () => {
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])
      const result = await service.writeImage('sess-panel-1', bytes.toString('base64'), 'image/png', 'shot.png')
      writtenPaths.push(result.path)
      // path 在 <dataDir>/attachments/sess-panel-1/ 下
      const expectedDir = getAttachmentsDir('sess-panel-1')
      expect(result.path.startsWith(expectedDir)).toBe(true)
      // 文件真实写入 + 内容 round-trip
      expect(existsSync(result.path)).toBe(true)
      expect(Array.from(readFileSync(result.path))).toEqual(Array.from(bytes))
      // fileName 是 uuid-shot.png 格式（含 uuid 前缀）
      expect(result.fileName).toMatch(/^[0-9a-f-]+-shot\.png$/)
      // displayName 用 sanitized basename（无 uuid 前缀），用户传 'shot.png' → 'shot.png'
      expect(result.displayName).toBe('shot.png')
      // id 是 uuid 格式
      expect(result.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      // M1：sessionId 非空 → 落 attachments → persisted=true（不需迁移）
      expect(result.persisted).toBe(true)
    })

    it('W3TC4: landing 降级（sessionId 为空）→ 写 tmpdir 返回 {path,fileName,displayName,id,persisted:false}', async () => {
      const bytes = Buffer.from([0x01])
      const result = await service.writeImage('', bytes.toString('base64'), 'image/png', 'x.png')
      writtenPaths.push(result.path)
      // path 在 tmpdir 下（降级路径）
      expect(result.path.startsWith(tmpdir())).toBe(true)
      expect(existsSync(result.path)).toBe(true)
      // id 是 uuid 格式
      expect(result.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      // M1：sessionId 空 → 落 tmpdir → persisted=false（session 创建后需迁移）
      expect(result.persisted).toBe(false)
    })

    it('W3TC5: 非 image/* mimeType → throw「mimeType must start with image/」（ERR1）', async () => {
      await expect(service.writeImage(wiSid, 'x', 'text/plain', 'x')).rejects.toThrow('mimeType must start with image/')
    })

    it('W3TC6: 超过 20MB → throw「图片过大...20MB」（ERR2 ATTACH_TOO_LARGE）不写文件', async () => {
      const targetBytes = 21 * 1024 * 1024
      const base64Len = Math.ceil((targetBytes * 4) / 3)
      await expect(service.writeImage(wiSid, 'A'.repeat(base64Len), 'image/png', 'big.png')).rejects.toThrow(/图片过大.*20MB/)
    })

    it('W3TC7: name 含路径分隔符 → sanitize 剥离，path 不逃逸 attachments 目录', async () => {
      const result = await service.writeImage(wiSid, Buffer.from([0x01]).toString('base64'), 'image/png', '../../etc/passwd.png')
      writtenPaths.push(result.path)
      // path 不含穿越片段
      expect(result.path).not.toContain('etc/passwd')
      // path 仍在 attachments/sess-wi-shared 下
      const expectedDir = getAttachmentsDir(wiSid)
      expect(result.path.startsWith(expectedDir)).toBe(true)
      expect(existsSync(result.path)).toBe(true)
    })

    it('W3TC8: 19MB（上限内）→ 正常写入不 throw', async () => {
      // 用 19MB（上限 20MB 内，留余量避开 base64 padding 估算误差）验证大图正常落地。
      const bytes = Buffer.alloc(19 * 1024 * 1024, 0x01)
      const result = await service.writeImage(wiSid, bytes.toString('base64'), 'image/png', 'big.png')
      writtenPaths.push(result.path)
      expect(existsSync(result.path)).toBe(true)
    })

    it('mimeType=image/jpeg → ext=jpg', async () => {
      const result = await service.writeImage(wiSid, Buffer.from([0x01]).toString('base64'), 'image/jpeg', 'pic')
      writtenPaths.push(result.path)
      expect(result.fileName.endsWith('.jpg')).toBe(true)
      expect(result.displayName.endsWith('.jpg')).toBe(true)
    })

    it('拖拽/+菜单（name 非空）→ displayName 用原 basename（sanitized + .ext）', async () => {
      const result = await service.writeImage(wiSid, Buffer.from([0x01]).toString('base64'), 'image/png', 'photo.png')
      writtenPaths.push(result.path)
      // displayName 用 sanitized basename，无 uuid 前缀
      expect(result.displayName).toBe('photo.png')
      // fileName 含 uuid 前缀
      expect(result.fileName).toMatch(/^[0-9a-f-]+-photo\.png$/)
    })

    it('粘贴截图（name 为空，sanitized 退化 image）→ displayName 形如 截图-YYYYMMDD-HHMM.png', async () => {
      const result = await service.writeImage(wiSid, Buffer.from([0x01]).toString('base64'), 'image/png', '')
      writtenPaths.push(result.path)
      // fileName 仍是 uuid-image.png 形式（uuid 前缀 + 占位 basename）
      expect(result.fileName).toMatch(/^[0-9a-f-]+-image\.png$/)
      // displayName 走截图-时间戳 分支（正则校验，不硬编码时间）
      expect(result.displayName).toMatch(/^截图-\d{8}-\d{4}\.png$/)
    })

    it('写入失败 → throw「write-session-image failed」+ console.error（超长文件名触发 ENAMETOOLONG）', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await expect(
        service.writeImage('s1', Buffer.from([0x01]).toString('base64'), 'image/png', 'a'.repeat(5000)),
      ).rejects.toThrow('write-session-image failed')
      expect(errSpy).toHaveBeenCalled()
      errSpy.mockRestore()
    })
  })

  describe('migrateImage（原 migrate-session-image IPC handler）', () => {
    // 真实文件 I/O：migrate 把 tmpdir 文件 move 到 attachments 目录。
    it('happy path: landing 写 tmpdir 后 migrate 到 attachments/<sessionId>/，原 tmpdir 文件已 move', async () => {
      // 1. landing 态先写 tmpdir（sessionId 为空）
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47])
      const writeResult = await service.writeImage('', bytes.toString('base64'), 'image/png', 'shot.png')
      writtenPaths.push(writeResult.path)
      const tmpPath = writeResult.path
      expect(existsSync(tmpPath)).toBe(true)
      // 2. session 创建后 migrate 到真实 sessionId
      const migrateResult = await service.migrateImage(tmpPath, 'sess-real-1', writeResult.fileName)
      writtenPaths.push(migrateResult.path)
      // 新 path 在 attachments 目录下
      const expectedDir = getAttachmentsDir('sess-real-1')
      expect(migrateResult.path.startsWith(expectedDir)).toBe(true)
      expect(migrateResult.path.endsWith(writeResult.fileName)).toBe(true)
      // 新文件存在 + 内容 round-trip
      expect(existsSync(migrateResult.path)).toBe(true)
      expect(Array.from(readFileSync(migrateResult.path))).toEqual(Array.from(bytes))
      // 原 tmpdir 文件已被 move（不存在）—— rename 是 move 不是 copy
      expect(existsSync(tmpPath)).toBe(false)
    })

    it('fromPath 不存在 → reject（throw），可被 catch 降级', async () => {
      const ghostPath = join(tmpdir(), 'definitely-not-exist-' + Date.now() + '.png')
      expect(existsSync(ghostPath)).toBe(false)
      await expect(service.migrateImage(ghostPath, 'sess-1', 'x.png')).rejects.toThrow(/source file not found/)
    })

    it('sessionId 为空 → throw requires non-empty sessionId', async () => {
      // 先写一个 tmpdir 文件让 fromPath 真实存在，验证空 sessionId 早于 fs 检查就 throw
      const writeResult = await service.writeImage('', Buffer.from([0x01]).toString('base64'), 'image/png', 'x.png')
      writtenPaths.push(writeResult.path)
      await expect(service.migrateImage(writeResult.path, '', writeResult.fileName)).rejects.toThrow(
        'migrate-session-image requires non-empty sessionId',
      )
    })

    it('B1: fromPath 在白名单外（home 目录）→ throw，不 move 文件（防任意文件移动）', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      // 白名单外 fixture：需同时满足「vitest fs-guard 可写区」与「migrateImage 白名单
      // （tmpdir ∪ attachments）之外」——差集 = dev 数据目录 ~/.taiji-dev（fs-guard
      // 白名单成员，不在 tmpdir 前缀内）。原 home 路径在 fs-guard 下不可写。
      const guardWritableDir = join(homedir(), '.taiji-dev')
      mkdirSync(guardWritableDir, { recursive: true })
      const evilFile = join(guardWritableDir, '.taiji-test-evil-' + Date.now() + '.txt')
      writeFileSync(evilFile, 'secret')
      writtenPaths.push(evilFile)
      expect(existsSync(evilFile)).toBe(true)
      await expect(service.migrateImage(evilFile, 'sess-b1', 'leaked.txt')).rejects.toThrow('migrate-session-image failed')
      // 原文件仍在原位（未被 move）
      expect(existsSync(evilFile)).toBe(true)
      // 目标 attachments 目录下没有 leaked.txt
      expect(existsSync(join(getAttachmentsDir('sess-b1'), 'leaked.txt'))).toBe(false)
      errSpy.mockRestore()
    })

    it('B1: fileName 含路径分隔符 → sanitize 剥离，newPath 落在 attachments/<sid>/ 下不穿越', async () => {
      // 先在 tmpdir 造一个 fromPath（合法来源）
      const bytes = Buffer.from([0x01, 0x02])
      const fromPath = join(tmpdir(), 'taiji-test-migrate-' + Date.now() + '.png')
      writeFileSync(fromPath, bytes)
      writtenPaths.push(fromPath)
      // fileName 含穿越片段
      const result = await service.migrateImage(fromPath, 'sess-sanitize', '../../../etc/foo.png')
      writtenPaths.push(result.path)
      // newPath 落在 attachments/sess-sanitize/ 下（starts with 守门，穿越后不会满足）
      const expectedDir = getAttachmentsDir('sess-sanitize')
      expect(result.path.startsWith(expectedDir)).toBe(true)
      // 路径分隔符被剥离——结果路径相对 expectedDir 只剩一个扁平文件名（不含任何 / 或 \ 段）
      const rel = relative(expectedDir, result.path)
      expect(rel).not.toMatch(/[\\/]/)
      // 文件已 move 到 newPath，内容 round-trip
      expect(existsSync(result.path)).toBe(true)
      expect(Array.from(readFileSync(result.path))).toEqual(Array.from(bytes))
      expect(existsSync(fromPath)).toBe(false)
    })

    it('B1: sessionId 含 ../ → throw（getAttachmentsDir 校验防路径穿越）', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      // 在 tmpdir 造合法来源文件（绕过 fromPath 白名单，专门测 sessionId 校验）
      const fromPath = join(tmpdir(), 'taiji-test-migrate-sid-' + Date.now() + '.png')
      writeFileSync(fromPath, Buffer.from([0x01]))
      writtenPaths.push(fromPath)
      await expect(service.migrateImage(fromPath, '../etc', 'x.png')).rejects.toThrow('migrate-session-image failed')
      // 原文件未被 move
      expect(existsSync(fromPath)).toBe(true)
      errSpy.mockRestore()
    })
  })

  describe('writeSegmentsMetadata（原 write-segments-metadata IPC handler）', () => {
    // 真实文件 I/O：复用 writeImage 测试的 tmpdir 清理模式（afterEach rmSync）。
    // 每个用例用独立 sessionId 子目录，互不干扰（getAttachmentsDir 按 sessionId 分区）。
    //
    // 注意：read-segments-metadata handler 已删除（W6），原 round-trip 校验改用 readFileSync
    // 直接读 segments.json 验证落地内容（不再经 IPC read）。
    const writtenDirs: string[] = []
    afterEach(() => {
      for (const d of writtenDirs.splice(0)) {
        try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) } catch { /* 忽略清理失败 */ }
      }
    })

    /** 构造一条测试用 segments entry（含 text/image/file 段，覆盖实际 user message 形态） */
    function makeEntry(clientUuid: string, timestamp = 1234567890): SegmentsMetadataEntry {
      return {
        clientUuid,
        segments: [
          { type: 'text', text: '看下这张图' },
          {
            type: 'image',
            id: 'img-id-1',
            path: '/tmp/foo.png',
            fileName: 'foo.png',
            displayName: 'foo.png',
          },
          { type: 'file', path: '/repo/src/index.ts', lineRange: [10, 20] },
        ],
        timestamp,
      }
    }

    /** 读 segments.json 并 parse（替代已删的 read-segments-metadata IPC，纯测试辅助） */
    function readSidecar(sessionId: string): SegmentsMetadataFile {
      const raw = readFileSync(join(getAttachmentsDir(sessionId), 'segments.json'), 'utf-8')
      return JSON.parse(raw) as SegmentsMetadataFile
    }

    it('write 单条 → 落地 segments.json 含该条（round-trip 保真）', async () => {
      const sessionId = 'seg-test-write-read-single'
      writtenDirs.push(getAttachmentsDir(sessionId))

      const entry = makeEntry('u-aaa')
      await service.writeSegmentsMetadata(sessionId, entry)

      const file = readSidecar(sessionId)
      expect(file.version).toBe(1)
      expect(file.entries).toHaveLength(1)
      expect(file.entries[0]).toEqual(entry)
    })

    it('write 多条（不同 clientUuid）→ 落地含全部', async () => {
      const sessionId = 'seg-test-write-multi'
      writtenDirs.push(getAttachmentsDir(sessionId))

      await service.writeSegmentsMetadata(sessionId, makeEntry('u-1', 1000))
      await service.writeSegmentsMetadata(sessionId, makeEntry('u-2', 2000))
      await service.writeSegmentsMetadata(sessionId, makeEntry('u-3', 3000))

      const file = readSidecar(sessionId)
      expect(file.entries).toHaveLength(3)
      expect(file.entries.map((e) => e.clientUuid).sort()).toEqual(['u-1', 'u-2', 'u-3'])
    })

    it('write 同 clientUuid 两次（editAndResend 场景）→ 后者覆盖前者，不重复', async () => {
      const sessionId = 'seg-test-edit-resend'
      writtenDirs.push(getAttachmentsDir(sessionId))

      const v1 = makeEntry('u-overwrite', 1000)
      const v2 = makeEntry('u-overwrite', 9999)
      // 改 v2 的 segments 内容，验证覆盖的是后者而非前者
      v2.segments = [{ type: 'text', text: 'edited' }]
      await service.writeSegmentsMetadata(sessionId, v1)
      await service.writeSegmentsMetadata(sessionId, v2)

      const file = readSidecar(sessionId)
      expect(file.entries).toHaveLength(1)
      expect(file.entries[0].timestamp).toBe(9999)
      expect(file.entries[0].segments).toEqual([{ type: 'text', text: 'edited' }])
    })

    it('write 时目录不存在 → 自动创建并写入', async () => {
      const sessionId = 'seg-test-mkdir-' + Date.now()
      const dir = getAttachmentsDir(sessionId)
      writtenDirs.push(dir)
      // 目录不存在
      expect(existsSync(dir)).toBe(false)

      await service.writeSegmentsMetadata(sessionId, makeEntry('u-mkdir'))
      // 目录 + segments.json 已创建
      expect(existsSync(dir)).toBe(true)
      expect(existsSync(join(dir, 'segments.json'))).toBe(true)
      const file = readSidecar(sessionId)
      expect(file.entries).toHaveLength(1)
    })

    it('write 到已损坏的 segments.json → 隔离现场后写入成功（D1c，best-effort，不阻断）', async () => {
      const sessionId = 'seg-test-write-corrupted-' + Date.now()
      const dir = getAttachmentsDir(sessionId)
      writtenDirs.push(dir)
      // 先构造半截 JSON（模拟写盘半途崩溃的磁盘残留）
      mkdirSync(dir, { recursive: true })
      const halfJson = '{"version": 1, "entries": [{"clientUuid": "u-lo'
      writeFileSync(join(dir, 'segments.json'), halfJson, 'utf-8')

      // fake timers 冻结时间戳 → .corrupt-<ts> 副本路径确定可断言（json-store.test.ts 同款）
      const FROZEN_ISO = '2026-01-01T00:00:00.000Z'
      vi.useFakeTimers()
      vi.setSystemTime(new Date(FROZEN_ISO))
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

      // write 不抛（隔离半截文件 → 以空文件基底写入成功）
      await service.writeSegmentsMetadata(sessionId, makeEntry('u-recover'))

      // error 日志含路径与恢复指引（断言在 mockRestore 前——restore 会清 mock.calls）
      expect(errorSpy).toHaveBeenCalledTimes(1)
      const logMsg = String(errorSpy.mock.calls[0]!.join(' '))
      expect(logMsg).toContain('segments.json malformed')
      expect(logMsg).toContain('恢复指引')
      errorSpy.mockRestore()
      vi.useRealTimers()

      // 原文隔离至 .corrupt-<ts> 副本且内容不变（取证现场），原位置是合法新文件
      const corruptPath = join(dir, `segments.json.corrupt-${FROZEN_ISO.replace(/[:.]/g, '')}`)
      expect(existsSync(corruptPath)).toBe(true)
      expect(readFileSync(corruptPath, 'utf-8')).toBe(halfJson)
      const file = readSidecar(sessionId)
      expect(file.entries).toHaveLength(1)
      expect(file.entries[0].clientUuid).toBe('u-recover')
    })

    it('write 空 sessionId → throw requires non-empty sessionId', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      await expect(service.writeSegmentsMetadata('', makeEntry('u-x'))).rejects.toThrow(
        'write-segments-metadata requires non-empty sessionId',
      )
      errSpy.mockRestore()
    })

    it('atomic 写：临时文件 .tmp 写完才 rename（写后 .tmp 不残留）', async () => {
      const sessionId = 'seg-test-atomic-' + Date.now()
      const dir = getAttachmentsDir(sessionId)
      writtenDirs.push(dir)

      await service.writeSegmentsMetadata(sessionId, makeEntry('u-atomic'))
      // segments.json 存在，.tmp 不残留（已 rename 走）
      expect(existsSync(join(dir, 'segments.json'))).toBe(true)
      expect(existsSync(join(dir, 'segments.json.tmp'))).toBe(false)
    })
  })
})

// ───────────────────────────────────────────────────────────────────
// revokeMessage facade（message-revoke D2/U4：七步编排经 RevokeOrchestrator 委派）
// ───────────────────────────────────────────────────────────────────

describe('SessionService · revokeMessage', () => {
  let setup: Setup
  beforeEach(() => {
    vi.clearAllMocks()
    resetMockState()
    autoId = 0
    setup = createSetup()
  })

  it('facade 委派编排全链可用：空树定位 miss → no-mapping（deps 窄注入经真实装配跑通）', async () => {
    const client = setup.mountClient('sid-r1')
    // 快路径前提 = 完整注册态 [switch-race-window]：ensureActive 对未注册活 client 会走恢复链
    await setup.service.initializeManagedSession('sid-r1', client as unknown as IPiEngine, tmpdir(), 'label')
    const reply = await setup.service.revokeMessage('sid-r1', 'u-missing-target')
    // mock client 默认空 entries（getEntries → {entries:[], leafId:null}）→ 通道 a/b 均
    // miss → no-mapping（六码之一；走完 hold/空闲/workflow 检查 + ensureActive + 读树）
    expect(reply).toEqual({ sessionId: 'sid-r1', revoked: false, error: 'no-mapping' })
  })
})
})

// ======================================================================
// ← U2 restoreSession 播种（置于文件末：本 describe 的 vi.doMock 注册不泄漏到其他源）
// ======================================================================

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `U2 restoreSession 播种（D2 设计，session-lifecycle 真模块图冷编译）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
  // 动态 import SessionLifecycle（避免 ESM 循环）
  let SessionLifecycle: typeof import('../session-lifecycle.js').SessionLifecycle
  let assertPiSessionFileMock: ReturnType<typeof vi.fn>
  let normalizeSessionFileInPlaceMock: ReturnType<typeof vi.fn>
  let tmpDir: string

  // transform 预热：session-lifecycle 模块图在 worker 内首载 = vite transform 冷编译
  // ~4s（单跑 verbose 实测首个接线用例 4326ms、后续用例 ~39ms），gate 全量满载下放大
  // 即顶满用例超时窗与 2s 慢用例门禁。beforeAll 预热付一次冷编译（hookTimeout 显式
  // 30s 留满载余量），beforeEach 的 resetModules 后 import 命中 transform 缓存。
  beforeAll(async () => {
    await import('../session-lifecycle.js')
  }, 30_000)

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'u2-seeding-'))

    vi.resetModules()
    // mock assertPiSessionFile（附着断言）
    assertPiSessionFileMock = vi.fn(async () => {})
    vi.doMock('../../../infra/pi/session-attach-assert.js', () => ({
      assertPiSessionFile: assertPiSessionFileMock,
    }))
    // mock normalizeSessionFileInPlace（归一化 noop）。[U8a W3/W4] persistModelBinding
    // 及其骨架转发已随写点退役移除——session-lifecycle / restore-seeding 对本模块的
    // 消费方只剩 cleanupMigrateResidues + normalizeSessionFileInPlace。
    normalizeSessionFileInPlaceMock = vi.fn()
    vi.doMock('../../../infra/pi/session-file-utils.js', () => ({
      normalizeSessionFileInPlace: normalizeSessionFileInPlaceMock,
      cleanupMigrateResidues: vi.fn(),
      persistCreatedOrigin: vi.fn(),
      clearSessionOutcomeFields: vi.fn(),
    }))
    // mock session-binding-fields（hydrateBindingMeta 实际行为——restore='none' 时 skip modelId/thinkingLevel）
    vi.doMock('../../../infra/pi/session-binding-fields.js', () => ({
      hydrateBindingMeta: vi.fn((session: Record<string, unknown>, meta: Record<string, unknown>, entry: string) => {
        // 模拟 restore='none'：modelId/thinkingLevel 不回填
        if (entry === 'restore') {
          // 只回填非 modelId/thinkingLevel 的字段
          if (meta.launchPresetId) session.launchPresetId = meta.launchPresetId
          if (meta.projectId) session.projectId = meta.projectId
          if (meta.spawnSource) session.spawnSource = meta.spawnSource
          if (meta.parentAgentSessionId) session.parentAgentSessionId = meta.parentAgentSessionId
          if (meta.handedOffTo) session.handedOffTo = meta.handedOffTo
          // modelId/thinkingLevel 不覆写——D1 裁决
        } else if (entry === 'create') {
          // create='options'：modelId 来自 presetClientOptions
          if (meta.modelId && !(session as Record<string, unknown>).modelId) {
            (session as Record<string, unknown>).modelId = meta.modelId
          }
        }
      }),
    }))

    const mod = await import('../session-lifecycle.js')
    SessionLifecycle = mod.SessionLifecycle
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  async function runRestore(
    clientStateData: Record<string, unknown> | Error | undefined,
    scannedOverrides: Record<string, unknown> = {},
    svcOverrides: Record<string, unknown> = {},
  ) {
    // 在 tmpDir 创建真实 session JSONL 文件（normalizeInactiveSessionFileIfNeeded 会 readFileSync）
    const sessionFilePath = join(tmpDir, 'test-session-id.jsonl')
    writeFileSync(sessionFilePath, '{"type":"session","cwd":"/test"}\n')

    const pm = makePm(clientStateData)
    const configStore = makeConfigStore()
    const sessionStore = makeSessionStore()
    const svc = makeSvc({
      findScannedSession: vi.fn(() => makeScannedSession({ filePath: sessionFilePath, ...scannedOverrides })),
      ...svcOverrides,
    })
    const workspaceService = { record: vi.fn() } as unknown as WorkspaceService
    const registerDeps = makeRegisterDeps()

    const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
    const summary = await lifecycle.restoreSession('test-session-id')

    // 从 sessions Map 取注册后的 session 记录
    const session = lifecycle.get('test-session-id')

    return { summary, session, pm, svc, registerDeps }
  }

  it('场景 1: get_state 读回成功 → metaOverride 播种真值', async () => {
    const { session } = await runRestore({
      sessionId: 'test-session-id',
      sessionFile: TEST_SESSION_FILE,
      model: { id: 'glm-5.3', provider: 'zai-coding-cn' },
      thinkingLevel: 'high',
    })

    expect(session).toBeDefined()
    expect(session!.modelId).toBe('zai-coding-cn/glm-5.3')
    expect(session!.thinkingLevel).toBe('high')
  })

  it('场景 2: get_state 读回失败 → 兜底扫描 meta 值', async () => {
    const { session } = await runRestore(
      new Error('get_state timeout'),
      // 扫描 meta 值（findScannedSession 返回的 modelId/thinkingLevel，反向读 JSONL 真值）
      { modelId: 'zai-coding-cn/glm-5.3-flash', thinkingLevel: 'max' },
    )

    expect(session).toBeDefined()
    expect(session!.modelId).toBe('zai-coding-cn/glm-5.3-flash')
    expect(session!.thinkingLevel).toBe('max')
  })

  it('场景 2a: 读回仅 thinkingLevel，modelId 回落扫描 meta 值（r3 校准按字段链）', async () => {
    // get_state 只返回 thinkingLevel（无 model/modelId 字段）→ modelId 走扫描 meta 值
    const { session } = await runRestore(
      { sessionId: 'test-session-id', sessionFile: TEST_SESSION_FILE, thinkingLevel: 'high' },
      { modelId: 'zai-coding-cn/glm-5.3-flash' },
    )

    expect(session).toBeDefined()
    expect(session!.modelId).toBe('zai-coding-cn/glm-5.3-flash')
    expect(session!.thinkingLevel).toBe('high')
  })

  it('场景 2b: 读回仅 modelId，thinkingLevel 两级全缺 → 播种空串占位（不再走全局默认）', async () => {
    // get_state 只返回 model（无 thinkingLevel），sidecar 无 thinkingLevel → '' 占位；
    // metaOverride 恒提供使 modelId 读回值正常播种，thinkingLevel='' 不受全局默认影响
    const { session } = await runRestore(
      {
        sessionId: 'test-session-id',
        sessionFile: TEST_SESSION_FILE,
        model: { id: 'glm-5.3', provider: 'zai-coding-cn' },
      },
      {},
    )

    expect(session).toBeDefined()
    expect(session!.modelId).toBe('zai-coding-cn/glm-5.3')
    expect(session!.thinkingLevel).toBe('')
  })

  it('场景 3: 双失败（get_state 失败 + sidecar 无值）→ 空字符串（不回落全局默认）', async () => {
    const sessionFilePath = join(tmpDir, 'test-session-id.jsonl')
    writeFileSync(sessionFilePath, '{"type":"session","cwd":"/test"}\n')

    const configStore = makeConfigStore({ provider: 'default-provider', modelId: 'default-model' })
    const pm = makePm(new Error('get_state timeout'))
    const sessionStore = makeSessionStore()
    const svc = makeSvc({
      findScannedSession: vi.fn(() => makeScannedSession({
        filePath: sessionFilePath,
        // 扫描 meta 无值（历史 session path 上无任何模型 entry）
        modelId: undefined,
        thinkingLevel: undefined,
      })),
    })
    const workspaceService = { record: vi.fn() } as unknown as WorkspaceService
    const registerDeps = makeRegisterDeps()

    const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
    await lifecycle.restoreSession('test-session-id')

    const session = lifecycle.get('test-session-id')
    expect(session).toBeDefined()
    // r3 校准：metaOverride 恒提供（含双失败路径），双无值字段播种 '' 占位——
    // configStore 的 default-model（'default-provider/default-model'）恰好不该出现：
    // 全局默认播种 = restore 窗口显示他 session 的假值（D2 不采用记录，违 G4「不知道显示占位」）
    expect(session!.modelId).toBe('')
    expect(session!.thinkingLevel).toBe('')
  })

  it('场景 4: hydrateBindingMeta restore=none 不覆写播种值（D1 生效验证）', async () => {
    // get_state 成功 → metaOverride 播种真值
    // hydrateBindingMeta restore='none' 跳过 modelId/thinkingLevel 回填
    const { session } = await runRestore({
      sessionId: 'test-session-id',
      sessionFile: TEST_SESSION_FILE,
      model: { id: 'glm-5.3', provider: 'zai-coding-cn' },
      thinkingLevel: 'max',
    })

    expect(session).toBeDefined()
    // 播种值保持不变（hydrateBindingMeta 不覆写）
    expect(session!.modelId).toBe('zai-coding-cn/glm-5.3')
    expect(session!.thinkingLevel).toBe('max')
  })

  it('registerSession metaOverride 优先级高于 modelOverride', async () => {
    const pm = makePm({
      sessionId: 'test-session-id',
      sessionFile: TEST_SESSION_FILE,
    })
    const configStore = makeConfigStore()
    const sessionStore = makeSessionStore()
    const svc = makeSvc()
    const workspaceService = { record: vi.fn() } as unknown as WorkspaceService
    const registerDeps = makeRegisterDeps()

    const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)

    // 直接调 registerSession，modelOverride='preset-model'，metaOverride={ modelId: 'real-model' }
    const client = await pm.createSession('test-session-id', '/test') as IPiEngine
    const session = await (lifecycle as unknown as { registerSession: Function }).registerSession(
      'test-session-id', client, '/test', 'test',
      TEST_SESSION_FILE,
      undefined, undefined,
      'preset-model',  // modelOverride (8th，W5 hidden 形参删除后左移一参)
      { modelId: 'real-model', thinkingLevel: 'low' },  // metaOverride (9th)
    )

    // metaOverride 优先级高于 modelOverride
    expect(session.modelId).toBe('real-model')
    expect(session.thinkingLevel).toBe('low')
  })

  it('registerSession 无 metaOverride 时 fallback 到 modelOverride', async () => {
    const pm = makePm({
      sessionId: 'test-session-id',
      sessionFile: TEST_SESSION_FILE,
    })
    const configStore = makeConfigStore()
    const sessionStore = makeSessionStore()
    const svc = makeSvc()
    const workspaceService = { record: vi.fn() } as unknown as WorkspaceService
    const registerDeps = makeRegisterDeps()

    const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)

    const client = await pm.createSession('test-session-id', '/test') as IPiEngine
    const session = await (lifecycle as unknown as { registerSession: Function }).registerSession(
      'test-session-id', client, '/test', 'test',
      TEST_SESSION_FILE,
      undefined, undefined,
      'preset-model',  // modelOverride（W5 hidden 形参删除后左移一参）
      undefined,  // metaOverride not provided
    )

    // fallback to modelOverride
    expect(session.modelId).toBe('preset-model')
  })

  it('registerSession 两者都无时 fallback 到全局默认', async () => {
    const pm = makePm({
      sessionId: 'test-session-id',
      sessionFile: TEST_SESSION_FILE,
    })
    const configStore = makeConfigStore({ provider: 'default-p', modelId: 'default-m' })
    const sessionStore = makeSessionStore()
    const svc = makeSvc()
    const workspaceService = { record: vi.fn() } as unknown as WorkspaceService
    const registerDeps = makeRegisterDeps()

    const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)

    const client = await pm.createSession('test-session-id', '/test') as IPiEngine
    const session = await (lifecycle as unknown as { registerSession: Function }).registerSession(
      'test-session-id', client, '/test', 'test',
      TEST_SESSION_FILE,
      undefined, undefined, undefined,
      undefined,  // modelOverride
      undefined,  // metaOverride
    )

    // fallback to global default
    expect(session.modelId).toBe('default-p/default-m')
  })

  it('[U8a W4] create 不再写 model sidecar（写点③退役）：磁盘零写入，读回生效值只进内存播种', async () => {
    const sessionFilePath = join(tmpDir, 'created-id.jsonl')
    writeFileSync(sessionFilePath, '{"type":"session","cwd":"/test"}\n')

    const pm = makePm({
      sessionId: 'created-id',
      sessionFile: sessionFilePath,
      model: { id: 'real-model', provider: 'real-p' },
      thinkingLevel: 'max',
    })
    const lifecycle = new SessionLifecycle(
      makeSvc(), pm, makeConfigStore(), makeSessionStore(),
      { record: vi.fn() } as unknown as WorkspaceService, makeRegisterDeps(),
    )
    // 请求值（Landing Chip override）与 pi 读回生效值不同——pattern 引擎静默换模场景，
    // 内存播种仍取读回真值（C-pi-13）
    await lifecycle.create(tmpDir, 'test', { modelOverride: 'requested/model', thinkingOverride: 'low' })

    // 持久层零写入：无 sidecar 产物（初始模型信息由 pi 对话落 JSONL + 扫描反向读提供）
    expect(existsSync(sessionFilePath + '.model.json')).toBe(false)
    expect(lifecycle.get('created-id')?.modelId).toBe('real-p/real-model')
  })

  it('[U8a W3] restore 读回成功不再覆写 .model.json（写点⑤退役）：播种只进内存 metaOverride', async () => {
    const sessionFilePath = join(tmpDir, 'test-session-id.jsonl')
    const sidecarPath = sessionFilePath + '.model.json'
    // 预置历史 sidecar（W6 中途态仍可能存在的旧文件）——restore 后必须原样保留
    writeFileSync(sidecarPath, JSON.stringify({ modelId: 'stale/model', thinkingLevel: 'stale-level', version: 1 }))

    const { session } = await runRestore({
      sessionId: 'test-session-id',
      sessionFile: sessionFilePath,
      model: { id: 'fresh', provider: 'fp' },
      thinkingLevel: 'high',
    })

    // 读回真值照常播种内存 metaOverride（D2 链路不回退）
    expect(session).toBeDefined()
    expect(session!.modelId).toBe('fp/fresh')
    expect(session!.thinkingLevel).toBe('high')
    // 持久层零写入：旧 sidecar 不被覆写（读回失败兜底已由扫描 meta 反向读承担）
    const data = JSON.parse(readFileSync(sidecarPath, 'utf-8'))
    expect(data.modelId).toBe('stale/model')
    expect(data.thinkingLevel).toBe('stale-level')
  })
})
