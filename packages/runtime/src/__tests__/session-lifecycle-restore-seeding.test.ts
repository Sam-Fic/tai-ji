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
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll } from 'vitest'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../test-guard/integration-gate.ts'
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { SessionSummary } from '@taiji/shared'
import type { IPiEngine, IProcessManager } from '../services/ports/pi-engine.js'
import type { IConfigStore } from '../services/ports/config.js'
import type { ISessionStore } from '../services/ports/session.js'
import type { WorkspaceService } from '../services/workspace/workspace-service.js'
import type { ILifecycleSessionOps, ISessionRegisterDeps } from '../services/session/session-internal.js'
import type { IEventAdapter } from '../interfaces.js'
// applyHeaderCwdFallback 自 session-lifecycle 迁出（max-lines 行数合规），权威源在本文件同目录。
import { applyHeaderCwdFallback } from '../services/session/restore-seeding.js'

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
import {
  WarmupPiSlot,
  WARMUP_SLOT_SESSION_ID,
  isPiProcessAlive,
  type WarmupSlotSpawned,
  type WarmupSlotTarget,
} from '../services/session/warmup-pi-slot.js'

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('warmup-pi-slot', () => {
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
  let SessionLifecycle: typeof import('../services/session/session-lifecycle.js').SessionLifecycle
  let tmpDir: string

  // transform 预热：session-lifecycle 模块图在 worker 内首载 = vite transform 冷编译
  // ~4s（单跑 verbose 实测首个接线用例 4381ms、后续用例 ~40ms），gate 全量满载下放大
  // 即顶满用例超时窗与 2s 慢用例门禁。beforeAll 预热付一次冷编译（hookTimeout 显式
  // 30s 留满载余量），beforeEach 的 resetModules 后 import 命中 transform 缓存。
  beforeAll(async () => {
    await import('../services/session/session-lifecycle.js')
  }, 30_000)

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'warmup-slot-wiring-'))
    vi.resetModules()
    const mod = await import('../services/session/session-lifecycle.js')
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
    filePath: '/test/sessions/test-session-id.jsonl',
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
      return clientStateData ?? { sessionId: 'test-session-id', sessionFile: '/test/sessions/test-session-id.jsonl' }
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
describe.skipIf(!INTEGRATION_TESTS_ENABLED)(
  `U2 restoreSession 播种（D2 设计，session-lifecycle 真模块图冷编译）${INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''}`,
  () => {
  // 动态 import SessionLifecycle（避免 ESM 循环）
  let SessionLifecycle: typeof import('../services/session/session-lifecycle.js').SessionLifecycle
  let assertPiSessionFileMock: ReturnType<typeof vi.fn>
  let normalizeSessionFileInPlaceMock: ReturnType<typeof vi.fn>
  let tmpDir: string

  // transform 预热：session-lifecycle 模块图在 worker 内首载 = vite transform 冷编译
  // ~4s（单跑 verbose 实测首个接线用例 4326ms、后续用例 ~39ms），gate 全量满载下放大
  // 即顶满用例超时窗与 2s 慢用例门禁。beforeAll 预热付一次冷编译（hookTimeout 显式
  // 30s 留满载余量），beforeEach 的 resetModules 后 import 命中 transform 缓存。
  beforeAll(async () => {
    await import('../services/session/session-lifecycle.js')
  }, 30_000)

  beforeEach(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'u2-seeding-'))

    vi.resetModules()
    // mock assertPiSessionFile（附着断言）
    assertPiSessionFileMock = vi.fn(async () => {})
    vi.doMock('../infra/pi/session-attach-assert.js', () => ({
      assertPiSessionFile: assertPiSessionFileMock,
    }))
    // mock normalizeSessionFileInPlace（归一化 noop）。[U8a W3/W4] persistModelBinding
    // 及其骨架转发已随写点退役移除——session-lifecycle / restore-seeding 对本模块的
    // 消费方只剩 cleanupMigrateResidues + normalizeSessionFileInPlace。
    normalizeSessionFileInPlaceMock = vi.fn()
    vi.doMock('../infra/pi/session-file-utils.js', () => ({
      normalizeSessionFileInPlace: normalizeSessionFileInPlaceMock,
      cleanupMigrateResidues: vi.fn(),
    }))
    // mock session-binding-fields（hydrateBindingMeta 实际行为——restore='none' 时 skip modelId/thinkingLevel）
    vi.doMock('../infra/pi/session-binding-fields.js', () => ({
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

    const mod = await import('../services/session/session-lifecycle.js')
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
      sessionFile: '/test/sessions/test-session-id.jsonl',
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
      { sessionId: 'test-session-id', sessionFile: '/test/sessions/test-session-id.jsonl', thinkingLevel: 'high' },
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
        sessionFile: '/test/sessions/test-session-id.jsonl',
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
      sessionFile: '/test/sessions/test-session-id.jsonl',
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
      sessionFile: '/test/sessions/test-session-id.jsonl',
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
      '/test/sessions/test-session-id.jsonl',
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
      sessionFile: '/test/sessions/test-session-id.jsonl',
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
      '/test/sessions/test-session-id.jsonl',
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
      sessionFile: '/test/sessions/test-session-id.jsonl',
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
      '/test/sessions/test-session-id.jsonl',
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
