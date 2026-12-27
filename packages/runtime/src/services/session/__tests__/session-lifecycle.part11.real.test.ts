/** @real-impl src/infra/pi/entry-tree-builder.ts, src/infra/pi/event-adapter.ts, src/infra/pi/message-converter.ts, src/infra/pi/pi-config-store.ts, src/infra/pi/pi-paths.ts, src/infra/pi/pi-provider-store.ts, src/infra/pi/process-manager.ts, src/infra/pi/session-file-utils.ts, src/infra/pi/session-store.ts, src/infra/system/trash.ts, src/interfaces.ts, src/services/auth/auth-storage.ts, src/services/extension-service.ts, src/services/message-bus/message-bus.ts, src/services/plugin-service/plugin-service.ts, src/services/ports/git-info.ts, src/services/ports/pi-engine.ts, src/services/ports/session.ts, src/services/session-history.ts, src/services/session/background-task-reaper.ts, src/services/session/event-interpreter.ts, src/services/session/outbox-store.ts, src/services/session/runtime-checkpoint.ts, src/services/session/session-delivery-registry.ts, src/services/session/session-service.ts, src/services/session/warmup-pi-slot.ts, src/services/skill-registry.ts, src/services/startup-background-init.ts, src/services/startup-reattach.ts */
// 机械合并产物（跨目录合并，相对路径已重算）；源文件见各节横幅。
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MockInstance } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createEmptyOutboxState, type OutboxState, type OutboxStorage } from '@zhushanwen/session-delivery'
import type { CrashRunLogEvent, CrashLogWriter } from '@taiji/shared'
import { RUN_CHECKPOINT_FILENAME as CHECKPOINT_FILENAME } from '@taiji/shared/paths'
import type { IGitInfoReader } from '../../ports/git-info.js'
import type { IProcessManager, IPiEngine, PiEventListener } from '../../ports/pi-engine.js'
import type { IMessageBroker, IEventAdapter, IExtensionService } from '../../../interfaces.js'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import type { ScanSessionsOptions, ScannedSessionMeta } from '../../ports/session.js'
import { SessionService, userStoppedMarkStore } from '../session-service.js'
import { createSessionDeliveryRegistry } from '../session-delivery-registry.js'
import { WARMUP_SLOT_SESSION_ID } from '../warmup-pi-slot.js'
import { PiConfigStore } from '../../../infra/pi/pi-config-store.js'
import { PiSessionStore } from '../../../infra/pi/session-store.js'
import { flushDelivery } from '../../../../test/helpers/flush-delivery.js'
import { RuntimeCheckpointStore } from '../runtime-checkpoint.js'
import type { RuntimeCheckpointEntry } from '../runtime-checkpoint.js'
import {
  REATTACH_SKIP_RESTORE_FAILED,
  REATTACH_SKIP_STALENESS,
  runStartupReattach,
  type StartupReattachDeps,
  type StartupReattachOptions,
} from '../../startup-reattach.js'
import { runStartupBackgroundInit } from '../../startup-background-init.js'
import type { ExtensionService } from '../../extension-service.js'
import type { ProcessManager } from '../../../infra/pi/process-manager.js'
import type { SkillRegistry } from '../../skill-registry.js'
import type { PluginService } from '../../plugin-service/plugin-service.js'
import type { AuthStorage } from '../../auth/auth-storage.js'

const FAKE_ROOT = join(tmpdir(), 'taiji-sl-p11-fake')

// ── 合并的 hoisted mock 状态（三个 session-service 源文件各自的状态合一）──────────
const hoisted = vi.hoisted(() => ({
  scanned: [] as Array<{
    id: string
    filePath: string
    cwd: string
    name: string | null
    lastModified: number
    timestamp: string
    size: number
    outcome?: 'done' | 'error' | 'stopped' | null
    launchPresetId?: string
    projectId?: string
  }>,
  defaultModel: {
    value: { provider: 'test-provider', modelId: 'test-model' } as
      { provider: string; modelId: string } | null,
  },
  sessionsDir: null as string | null,
  piAgentDir: null as string | null,
  trashMock: vi.fn(),
  refreshAllMock: vi.fn(),
  convertPiHistoryMock: vi.fn((raw: unknown) => raw),
  reapOrphanPiProcesses: vi.fn(async () => ({ scanned: 0, reaped: [], failed: [], unsupported: false })),
}))

vi.mock('../../../../src/infra/pi/session-file-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/infra/pi/session-file-utils.js')>()
  return {
    ...actual,
    scanPiSessions: () => hoisted.scanned,
  }
})
vi.mock('../../../../src/infra/pi/pi-provider-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/infra/pi/pi-provider-store.js')>()
  return {
    ...actual,
    refreshAll: hoisted.refreshAllMock,
    getDefaultModel: () => hoisted.defaultModel.value,
    getSkillPaths: () => [],
    readModels: () => ({ providers: {} }),
    readSettings: () => ({}),
  }
})
vi.mock('../../../../src/infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/infra/pi/pi-paths.js')>()
  return {
    ...actual,
    getSessionsDir: () => hoisted.sessionsDir ?? actual.getSessionsDir(),
    getPiAgentDir: () => hoisted.piAgentDir ?? actual.getPiAgentDir(),
  }
})
vi.mock('../../../../src/infra/system/trash.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/infra/system/trash.js')>()
  return { ...actual, trash: hoisted.trashMock }
})
vi.mock('../../../../src/infra/pi/message-converter.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/infra/pi/message-converter.js')>()
  return { ...actual, convertPiHistory: hoisted.convertPiHistoryMock }
})
vi.mock('../../../../src/services/session-history.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/services/session-history.js')>()
  return {
    ...actual,
    getHistoryFromFile: vi.fn().mockResolvedValue([]),
    getHistoryFromFilePath: vi.fn().mockResolvedValue([]),
    getHistoryTailFromFile: vi.fn().mockResolvedValue({ messages: [], truncated: false }),
  }
})
vi.mock('../../../../src/infra/pi/entry-tree-builder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/infra/pi/entry-tree-builder.js')>()
  return {
    ...actual,
    rebuildHistoryFromEntries: (entries: unknown[]) => ({ messages: entries as unknown[], clientUuidMap: new Map<string, string>() }),
  }
})

const attachMock = vi.fn()
const detachMock = vi.fn()
vi.mock('../../../../src/infra/pi/event-adapter.js', () => ({
  EventAdapter: class MockEventAdapter {
    constructor(_sessionId: string, _send: (msg: unknown) => void) { void _sessionId; void _send }
    attach = attachMock
    detach = detachMock
  },
}))

const createSessionMock = vi.fn()
const getClientMock = vi.fn()
const onSessionExitMock = vi.fn()
vi.mock('../../../../src/infra/pi/process-manager.js', () => ({
  ProcessManager: class MockProcessManager {
    createSession = createSessionMock
    getClient = getClientMock
    hasClient = vi.fn().mockReturnValue(false)
    destroySession = vi.fn().mockResolvedValue(undefined)
    destroyAll = vi.fn().mockResolvedValue(undefined)
    onSessionExit = onSessionExitMock
    rekey = vi.fn()
    getSessionIdByClient = vi.fn()
    withEphemeralPi = vi.fn()
  },
}))

vi.mock('../../reap-orphan-pi.js', () => ({
  ORPHAN_REAP_DELAY_MS: 5_000,
  reapOrphanPiProcesses: hoisted.reapOrphanPiProcesses,
}))
vi.mock('../../migration/legacy-provider-migration.js', () => ({
  migrateProviderConfig: vi.fn(async () => ({
    catalog: { migrated: [], kept: [], skipped: [], failed: [], errors: [] },
    enabled: { migratedEnabled: false, fullDisabledWarn: false },
  })),
}))
vi.mock('../../rename-session-config.js', () => ({
  ensureAutoRenameDefault: vi.fn(),
}))
vi.mock('../../extension-startup-config.js', () => ({
  ensureDeclaredStartupConfigs: vi.fn(() => ({ ensured: 0, skipped: 0, failed: 0 })),
}))
vi.mock('../background-task-reaper.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../background-task-reaper.js')>()
  return {
    ...actual,
    reapAllSessionsBackgroundTasks: vi.fn(async () => undefined),
    reapSessionBackgroundTasks: vi.fn(async () => undefined),
  }
})

const mockReap = hoisted

// ======================================================================
// ← test/session-service-w3.test.ts
// ======================================================================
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

type SendCommandFn = (type: string, params?: Record<string, unknown>, timeout?: number) => Promise<unknown>

interface MockClient { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
  prompt: MockInstance<(content: string) => Promise<unknown>>
  abort: MockInstance<() => Promise<unknown>>
  steer: MockInstance<(content: string) => Promise<unknown>>
  followUp: MockInstance<(content: string) => Promise<unknown>>
  setModel: MockInstance<(provider: string, modelId: string) => Promise<unknown>>
  setThinkingLevel: MockInstance<(level: string) => Promise<unknown>>
  /** set_session_name RPC mock（W1：create 显式 label / 活跃 rename 经此持久化）。 */
  setSessionName: MockInstance<(name: string) => Promise<unknown>>
  compact: MockInstance<() => Promise<unknown>>
  clear: MockInstance<() => Promise<unknown>>
  getHistory: MockInstance<() => Promise<unknown>>
  sendCommand: MockInstance<SendCommandFn>
  /** 切换 pi session 文件（W2 收尾：替代 sendCommand('switch_session')）。 */
  switchSession: MockInstance<(sessionPath: string) => Promise<void>>
  /** 查询 pi get_state（W2 收尾：替代 readPiState/sendCommand('get_state')）。 */
  getState: MockInstance<() => Promise<Record<string, unknown> | undefined>>
  getCommands: MockInstance<() => Promise<unknown>>
  getSessionStats: MockInstance<() => Promise<unknown>>
  onEvent: MockInstance<(listener: PiEventListener) => () => void>
  onExit: MockInstance<(callback: (code: number | null) => void) => void>
  kill: MockInstance<() => Promise<void>>
  start: MockInstance<() => Promise<void>>
  /** touchActivity：sendPrompt 入口同步 touch（idle-pi-reclamation D6-1）。 */
  touchActivity: MockInstance<() => void>
  eventListeners: PiEventListener[]
}

function makeMockClient(overrides: Partial<MockClient> = {}): MockClient {
  const eventListeners: PiEventListener[] = []
  return {
    prompt: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
    steer: vi.fn().mockResolvedValue(undefined),
    followUp: vi.fn().mockResolvedValue(undefined),
    setModel: vi.fn().mockResolvedValue(undefined),
    setThinkingLevel: vi.fn().mockResolvedValue(undefined),
    setSessionName: vi.fn<(name: string) => Promise<unknown>>().mockResolvedValue(undefined),
    compact: vi.fn().mockResolvedValue(undefined),
    clear: vi.fn().mockResolvedValue(undefined),
    getHistory: vi.fn().mockResolvedValue({ data: { messages: [] } }),
    sendCommand: vi.fn<SendCommandFn>().mockResolvedValue({ data: {} }),
    switchSession: vi.fn<(sessionPath: string) => Promise<void>>().mockResolvedValue(undefined),
    getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>().mockResolvedValue({}),
    getCommands: vi.fn().mockResolvedValue([]),
    getSessionStats: vi.fn().mockResolvedValue({}),
    onEvent: vi.fn<(listener: PiEventListener) => () => void>((listener) => {
      eventListeners.push(listener)
      return () => {}
    }),
    onExit: vi.fn(),
    kill: vi.fn().mockResolvedValue(undefined),
    start: vi.fn().mockResolvedValue(undefined),
    // touchActivity：sendPrompt 入口同步 touch（idle-pi-reclamation D6-1）经 pm.getClient
    // 到达 fake client——fake 须补齐该接口成员
    touchActivity: vi.fn(),
    eventListeners,
    ...overrides,
  }
}

let autoId = 0

function createSetup() {
  const clientMap = new Map<string, MockClient>()
  let exitCb: ((sessionId: string, code: number | null, stderr: string) => void) | null = null

  const pm: IProcessManager = {
    createSession: vi.fn(async () => {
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
    rekey: vi.fn(),
    onSessionExit: vi.fn((cb) => { exitCb = cb }),
    destroyAll: vi.fn(async () => { clientMap.clear() }),
  } as unknown as IProcessManager

  const broker: IMessageBroker = {
    send: vi.fn(),
    broadcast: vi.fn(),
    sendError: vi.fn(),
  } as unknown as IMessageBroker

  const extensionService: IExtensionService = {
    getExtensionPaths: vi.fn().mockResolvedValue([]),
  } as unknown as IExtensionService

  const adapterFactory = (_sid: string, _send: unknown): IEventAdapter => ({
    attach: vi.fn(),
    detach: vi.fn(),
  })

  const gitInfoReader: IGitInfoReader = {
    readGitInfo: vi.fn(() => undefined),
    pruneStaleCache: vi.fn(),
  }

  const workspaceService = { record: vi.fn(), list: vi.fn().mockReturnValue([]) }

  const service = new SessionService(
    pm, broker, adapterFactory, '/tmp', extensionService,
    new PiConfigStore(), new PiSessionStore(), gitInfoReader,
    workspaceService as unknown as ConstructorParameters<typeof SessionService>[8],
  )

  // [u2 投递所有权内核] 出站交接经内核适配层（dispatcher 只提交；交接异步在注册表适配层）——
  // fixture 按真实组合根装配接内核（session 视图 / ensureActive / workspace.record 同源）。
  const deliveryRegistry = createSessionDeliveryRegistry({
    getSession: (sid) => service.getSession(sid),
    ensureActive: (sid) => service.ensureActive(sid),
    subscribeAgentSettled: () => () => {},
    recordWorkspace: (cwd) => workspaceService.record(cwd),
    getMessageBus: () => null, // 本文件装置不注入 bus（dispatcher 侧 null-safety 同款）
    outboxStore: memOutboxStore(),
  })
  // [MF-1-7] 注册表后置注入 SessionService（活动槽已退役）
  service.setDeliveryRegistry(deliveryRegistry)

  const seedSession = async (opts: { label?: string; sessionFile?: string } = {}) => {
    const piSid = `pi-seed-${++autoId}`
    const client = makeMockClient({
      // W2 收尾后 create 用 client.getState()（返回归一后的 state 对象）
      getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>().mockResolvedValue({
        sessionId: piSid, sessionFile: opts.sessionFile ?? `${FAKE_ROOT}/${piSid}.jsonl`,
      }),
    })
    vi.mocked(pm.createSession).mockResolvedValueOnce(client as unknown as IPiEngine)
    clientMap.set(piSid, client)
    await service.create(tmpdir(), opts.label ?? 'seed')
    return { id: piSid, client }
  }

  return {
    service, pm, broker, clientMap,
    seedSession, deliveryRegistry,
    triggerExit: (sid: string, code: number | null, stderr = '') => exitCb?.(sid, code, stderr),
  }
}

interface Setup {
  service: SessionService
  pm: IProcessManager
  broker: IMessageBroker
  clientMap: Map<string, MockClient>
  seedSession: (opts?: { label?: string; sessionFile?: string }) => Promise<{ id: string; client: MockClient }>
  /** [u2] 投递所有权内核注册表（dispatcher 只提交，出站交接在适配层）。 */
  deliveryRegistry: ReturnType<typeof createSessionDeliveryRegistry>
  triggerExit: (sid: string, code: number | null, stderr?: string) => void
}

function resetMockState(): void {
  hoisted.scanned.length = 0
  hoisted.defaultModel.value = { provider: 'test-provider', modelId: 'test-model' }
}

describe('SessionService · W3 副作用迁移（U7）', () => {
  let setup: Setup
  beforeEach(() => {
    vi.clearAllMocks()
    resetMockState()
    autoId = 0
    setup = createSetup()
  })
  afterEach(() => {
    // [u2] 释放投递内核 timer（30s watchdog；持有期轮询已事件化，无轮询 timer）
    setup?.deliveryRegistry.disposeAll()
  })

  // ── handleTurnUsageSideEffects（turn_end：label 兜底直写已随 W1 机制删除）──
  describe('handleTurnUsageSideEffects（turn_end → label 不再直写）', () => {
    it('session 文件已存在时也不直写 session_info（W1：label 持久化唯一路径 = set_session_name RPC）', async () => {
      // 用真实临时文件让 existsSync 返回 true——即便文件存在也不再写（回归检查：
      // 直写与 pi rename-session 扩展构成 last-write-wins，会覆盖用户手动命名）
      const dir = mkdtempSync(join(tmpdir(), 'w3-tu-'))
      try {
        const filePath = join(dir, 's.jsonl')
        writeFileSync(filePath, '{}')
        const { id } = await setup.seedSession({ label: 'my-label', sessionFile: filePath })
        const before = readFileSync(filePath, 'utf-8')

        setup.service.handleTurnUsageSideEffects(id)

        // W11 后 taiji 已无任何直写 session JSONL 的代码路径（R1 无条件检查），文件字节不变
        expect(readFileSync(filePath, 'utf-8')).toBe(before)
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('未知 session 不抛错（静默 no-op）', () => {
      expect(() => setup.service.handleTurnUsageSideEffects('ghost')).not.toThrow()
    })
  })

  // ── handleTurnEndSideEffects（agent_end：isGenerating 复位；label 兜底直写已删）──
  describe('handleTurnEndSideEffects（agent_end → isGenerating 复位；label 不再直写）', () => {
    it('复位 isGenerating=false（不迁移则 session 永远 busy，下条消息被拒）', async () => {
      const { id } = await setup.seedSession()
      // 先标记为生成中（模拟 sendPrompt 后的状态；u2 起三副作用在适配层受理之后置位）
      await setup.service.sendMessage(id, 'hi')
      await flushDelivery()
      expect(setup.service.getSummary(id)?.status).toBe('active')

      setup.service.handleTurnEndSideEffects(id)

      // isGenerating 复位
      expect(setup.service.getSummary(id)?.status).toBe('idle')
    })

    it('agent_end 也不直写 session_info（W1：兜底直写机制已整体删除）', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'w3-te-'))
      try {
        const filePath = join(dir, 's.jsonl')
        writeFileSync(filePath, '{}')
        const { id } = await setup.seedSession({ label: 'fallback-label', sessionFile: filePath })
        const before = readFileSync(filePath, 'utf-8')

        setup.service.handleTurnEndSideEffects(id)

        expect(readFileSync(filePath, 'utf-8')).toBe(before)
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('未知 session 不抛错', () => {
      expect(() => setup.service.handleTurnEndSideEffects('ghost')).not.toThrow()
    })
  })

  // ── applyContextUpdate 接收 totalTokens（W10：用量改由 usage 实例快照派生）──
  // [W3] SessionSummary.tokenCount 已删（三状态字段退役）——派生读点收敛到
  // getInputTokens（同一 usage 实例快照，tokenCount 旧派生与之同源同值），断言同迁。
  describe('applyContextUpdate 接收 totalTokens（W10：inputTokens 派生自 usage 快照）', () => {
    it('inputTokens 不再被事件直写，派生自 usage 实例快照（事件链路 totalTokens 与 inputTokens 同值）', async () => {
      const { id, client } = await setup.seedSession()
      // 初始 inputTokens=null（快照未播种；null = 无快照，非 0）
      expect(setup.service.getInputTokens(id)).toBeNull()

      // 事件到达：只失效，不直写
      setup.service.applyContextUpdate(id, 25000, 30000)
      expect(setup.service.getInputTokens(id)).toBeNull()

      // 快照播种（fetch get_session_stats 唯一数据写路径）后派生
      client.getSessionStats.mockResolvedValue({
        contextUsage: { tokens: 25000, contextWindow: 100000, percent: 25 },
      })
      setup.service.getScalarReplicatedStates(id)?.usage.refetch()
      await new Promise<void>(r => setTimeout(r, 0))
      expect(setup.service.getInputTokens(id)).toBe(25000)
    })

    it('inputTokens=0 时 applyContextUpdate 早退（不广播），快照派生值保持', async () => {
      const { id, client } = await setup.seedSession()
      client.getSessionStats.mockResolvedValue({
        contextUsage: { tokens: 18000, contextWindow: 100000, percent: 18 },
      })
      setup.service.getScalarReplicatedStates(id)?.usage.refetch()
      await new Promise<void>(r => setTimeout(r, 0))
      setup.service.applyContextUpdate(id, 0, 0)
      // inputTokens=0 检查早退；快照派生值保持
      expect(setup.service.getInputTokens(id)).toBe(18000)
    })
  })
})

// ════════════════════════════════════════════════════════════════════
// E2：完整 pi 事件流集成（mock RpcClient 发完整事件序列，
//     经 EventAdapter→Interpreter→SessionService 全链路，断言终态）
// ════════════════════════════════════════════════════════════════════
describe('SessionService · W3 E2：完整 pi 事件流集成', () => {
  let setup: Setup
  beforeEach(() => {
    vi.clearAllMocks()
    resetMockState()
    autoId = 0
    setup = createSetup()
  })

  it('全链路：message_start→text_delta→tool_execution_*→turn_end→agent_end → 终态 isGenerating=false + inputTokens>0', async () => {
    // 用真实的 createAdapter 组合根装配（不走 mock adapterFactory）
    // 重新构造 service，注入真实 EventAdapter + EventInterpreter + 回调连线
    const { EventAdapter } = await vi.importActual<typeof import('../../../../src/infra/pi/event-adapter.js')>('../../../../src/infra/pi/event-adapter.js')
    const { EventInterpreter } = await import('../../../../src/services/session/event-interpreter.js')

    const clientMap = new Map<string, MockClient>()
    let exitCb: ((sessionId: string, code: number | null, stderr: string) => void) | null = null
    const pm: IProcessManager = {
      createSession: vi.fn(async () => {
        const piSid = `pi-e2-${++autoId}`
        const client = makeMockClient({
          // W2 收尾后 create 用 client.getState()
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
      rekey: vi.fn(),
      onSessionExit: vi.fn((cb) => { exitCb = cb }),
      destroyAll: vi.fn(async () => { clientMap.clear() }),
    } as unknown as IProcessManager
    const broker: IMessageBroker = {
      send: vi.fn(), broadcast: vi.fn(), sendError: vi.fn(),
    } as unknown as IMessageBroker

    // 前向引用：createAdapter 闭包需引用 service（在构造后才赋值），
    // 用 holder 变量使闭包读到构造后的实例（组合根同样靠闭包捕获，sessionService 在 adapterFactory 之后赋值）。
    const holder: {
      service: SessionService
      /** [u2] 本用例独立构造的投递内核注册表（用例尾 dispose，防 timer 泄漏）。 */
      deliveryRegistry?: ReturnType<typeof createSessionDeliveryRegistry>
    } = { service: null as unknown as SessionService }
    const createAdapter = (sessionId: string, send: (msg: import('@taiji/shared').ServerMessage) => void) => {
      const interpreter = new EventInterpreter(sessionId, {
        send,
        onContextUpdate: (sid, ctxData) => {
          holder.service.applyContextUpdate(sid, ctxData.inputTokens, ctxData.totalTokens)
        },
        onTurnUsage: (sid) => holder.service.handleTurnUsageSideEffects(sid),
        onTurnFinalize: (sid) => holder.service.handleTurnEndSideEffects(sid),
      })
      return new EventAdapter(sessionId, (events) => interpreter.interpret(events))
    }
    // 用真实 createAdapter 组合根装配（EventAdapter → Interpreter → SessionService 全链路）
    // wave:perf-w09（D1-2）：session 级消息单通道走 bus（构造参数注入喂 dispatcher + send 回调）
    const bus = { publish: vi.fn() } as unknown as IMessageBus
    const service2 = new SessionService(
      pm, broker, createAdapter, '/tmp',
      { getExtensionPaths: vi.fn().mockResolvedValue([]) } as unknown as IExtensionService,
      new PiConfigStore(), new PiSessionStore(),
      { readGitInfo: vi.fn(() => undefined), pruneStaleCache: vi.fn() } as unknown as IGitInfoReader,
      { record: vi.fn(), list: vi.fn().mockReturnValue([]) } as unknown as ConstructorParameters<typeof SessionService>[8],
      bus,
    )
    service2.setMessageBus(bus)
    holder.service = service2
    // [u2 投递所有权内核] 本用例独立构造 service2 → 按真实组合根接内核（sendMessage 经
    // dispatcher → 注册表 submit → 适配层出站交接）
    const deliveryRegistry2 = createSessionDeliveryRegistry({
      getSession: (sid) => service2.getSession(sid),
      ensureActive: (sid) => service2.ensureActive(sid),
      subscribeAgentSettled: () => () => {},
      recordWorkspace: () => {},
      getMessageBus: () => bus,
      outboxStore: memOutboxStore(),
    })
    service2.setDeliveryRegistry(deliveryRegistry2)
    holder.deliveryRegistry = deliveryRegistry2

    const piSid = `pi-e2-final-${++autoId}`
    const eventListeners: PiEventListener[] = []
    const client = makeMockClient({
      // W2 收尾后 create 用 client.getState()
      getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>().mockResolvedValue({
        sessionId: piSid, sessionFile: `${FAKE_ROOT}/${piSid}.jsonl`,
      }),
      // W10：get_session_stats 是 usage 唯一数据源——E2 断言的 inputTokens
      // 派生自 usage 实例快照（agent_end 事件 usage 与此快照口径同源，tokens 一致）。
      getSessionStats: vi.fn<() => Promise<unknown>>().mockResolvedValue({
        contextUsage: { tokens: 163500, contextWindow: 200000, percent: 81.75 },
      }),
      onEvent: vi.fn<(listener: PiEventListener) => () => void>((listener) => {
        eventListeners.push(listener)
        return () => {}
      }),
    })
    vi.mocked(pm.createSession).mockResolvedValueOnce(client as unknown as IPiEngine)
    clientMap.set(piSid, client)

    const summary = await service2.create(tmpdir(), 'e2-label')
    expect(summary.id).toBe(piSid)

    // 标记生成中（模拟 sendPrompt；u2 起三副作用在适配层受理之后置位，D-18）
    await service2.sendMessage(piSid, 'do something')
    await flushDelivery()
    expect(service2.getSummary(piSid)?.status).toBe('active')

    // 派发完整 pi 事件序列到 EventAdapter 注册的 listener
    const dispatch = (ev: Record<string, unknown>) => {
      eventListeners.forEach((fn) => fn(ev))
    }
    dispatch({ type: 'message_start', message: undefined }) // assistant turn 开始
    dispatch({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'hello' } })
    dispatch({
      type: 'tool_execution_start', toolCallId: 'tc1', toolName: 'bash', args: { command: 'ls' },
    })
    dispatch({
      type: 'tool_execution_end', toolCallId: 'tc1', toolName: 'bash',
      result: { content: [{ type: 'text', text: 'file.txt' }] },
    })
    // turn_end：单 turn 用量（onTurnUsage + onContextUpdate）
    dispatch({
      type: 'turn_end',
      message: { role: 'assistant', usage: { input: 163418, output: 82, totalTokens: 163500 } },
    })
    // agent_end：整循环结束（onTurnFinalize + onContextUpdate）
    dispatch({
      type: 'agent_end',
      messages: [{
        stopReason: 'stop',
        usage: { input: 163418, output: 82, totalTokens: 163500 },
      }],
    })
    // flush 异步 hook（tool-call-* 是 void this.handle...）——微任务排空至落定
    await flushDelivery()

    // W10：事件只失效——usage 实例 markDirty 后防抖（真 timers 300ms）未到点，显式 refetch
    // 让快照收敛权威值（模拟防抖到点的拉取），再断言派生读点。
    service2.getScalarReplicatedStates(piSid)?.usage.refetch()
    await flushDelivery()

    // ── 断言终态（3 个副作用全迁移后应满足）──
    const finalSummary = service2.getSummary(piSid)
    expect(finalSummary).toBeDefined()
    // 1. isGenerating 复位（agent_end onTurnFinalize → handleTurnEndSideEffects）
    expect(finalSummary!.status).toBe('idle')
    // 2. inputTokens 派生（>0，usage 实例快照读点；W3 起 tokenCount 已随三状态字段
    //    删除退役，本断言是同一快照的存活读点）
    expect(service2.getInputTokens(piSid)).toBeGreaterThan(0)

    // 附带验证：message.complete 已发布（EventAdapter handleAgentEnd → interpreter 转发；
    // wave:perf-w09 后 session 级消息走 bus.publish，不再经 broker.broadcast）
    const published = vi.mocked(bus.publish).mock.calls.map(c => c[1].type)
    expect(published).toContain('message.complete')

    // [u2] 本用例独立注册表收尾（释放 timer）
    holder.deliveryRegistry?.disposeAll()
  })
})


// ======================================================================
// ← test/session-service-fork-scan-count.test.ts
// ======================================================================
/** 计数 store：统计 scanSessions 调用次数（find 合并验收探针）。 */
class CountingStore extends PiSessionStore {
  scanCount = 0
  override scanSessions(opts?: ScanSessionsOptions): ScannedSessionMeta[] {
    this.scanCount++
    return super.scanSessions(opts)
  }
}

describe('fork handler 单次 scanSessions（W26 微项 12 find 合并）', () => {
  let sessionsDir: string
  let sourceFile: string
  let service: SessionService
  let countingStore: CountingStore

  beforeEach(() => {
    sessionsDir = mkdtempSync(join(tmpdir(), 'fork-scan-'))
    hoisted.sessionsDir = sessionsDir
    hoisted.piAgentDir = '/mock/taiji/agent'

    // 源 session 文件（真实 pi 格式 JSONL，含 fork 锚点 entry m2）
    sourceFile = join(sessionsDir, 'src-session.jsonl')
    const content = [
      JSON.stringify({ type: 'session', version: 3, id: 'src-1', timestamp: '2025-01-01T00:00:00Z', cwd: '/proj' }),
      JSON.stringify({ type: 'message', id: 'm1', parentId: null, timestamp: '2025-01-01T00:00:01Z', message: { role: 'user', content: [{ type: 'text', text: 'first' }] } }),
      JSON.stringify({ type: 'message', id: 'm2', parentId: 'm1', timestamp: '2025-01-01T00:00:02Z', message: { role: 'user', content: [{ type: 'text', text: 'second' }] } }),
    ].join('\n') + '\n'
    writeFileSync(sourceFile, content, 'utf-8')

    hoisted.scanned.length = 0
    hoisted.scanned.push({
      id: 'src-1',
      filePath: sourceFile,
      cwd: '/proj',
      name: 'source',
      lastModified: Date.now(),
      timestamp: '2025-01-01T00:00:00Z',
      size: content.length,
      outcome: null,
    })
    hoisted.defaultModel.value = { provider: 'test-provider', modelId: 'test-model' }

    // ── SessionService 构造（基建同 session-service.test.ts createSetup 精简版）──
    const pm = {
      createSession: vi.fn(async (_id: string, _cwd: string) => ({
        getState: vi.fn(async () => ({ sessionId: `pi-fork-1`, sessionFile: `${FAKE_ROOT}/pi-fork-1.jsonl` })),
        switchSession: vi.fn(async () => {}),
        prompt: vi.fn(async () => ({})),
      })),
      destroySession: vi.fn(async () => {}),
      getClient: vi.fn(() => undefined),
      getSessionIdByClient: vi.fn(() => undefined),
      hasClient: vi.fn(() => false),
      rekey: vi.fn(),
      onSessionExit: vi.fn(),
      destroyAll: vi.fn(async () => {}),
    } as unknown as IProcessManager
    const broker = { send: vi.fn(), broadcast: vi.fn(), sendError: vi.fn() }
    const adapterFactory = (_sid: string, _interceptor: unknown) => ({
      attach: vi.fn(),
      detach: vi.fn(),
    })
    const extensionService = { getExtensionPaths: vi.fn().mockResolvedValue([]) }
    const gitInfoReader: IGitInfoReader = { readGitInfo: vi.fn(() => undefined), pruneStaleCache: vi.fn() }
    const workspaceService = { record: vi.fn(), list: vi.fn().mockReturnValue([]) }
    const messageBus = { publish: vi.fn(), subscribe: vi.fn(), unsubscribe: vi.fn(), unsubscribeAll: vi.fn(), clearSession: vi.fn() }

    countingStore = new CountingStore()
    service = new SessionService(
      pm,
      broker as never,
      adapterFactory as never,
      '/tmp',
      extensionService as never,
      new PiConfigStore(),
      countingStore,
      gitInfoReader,
      workspaceService as never,
      messageBus as never,
    )
    service.setMessageBus(messageBus as never)
  })

  afterEach(() => {
    hoisted.sessionsDir = null
    rmSync(sessionsDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('fork 全链路 scanSessions 计数 = 1（facade 单次解析贯穿 lifecycle）', async () => {
    const result = await service.forkSession('src-1', 'm2', false, 'forked')
    expect(countingStore.scanCount).toBe(1)
    expect(result.id).toBeDefined()
  })

  it('行为等价：fork 产物文件写出且 parentSession 指回源文件', async () => {
    const result = await service.forkSession('src-1', 'm2', true, 'forked')
    expect(countingStore.scanCount).toBe(1)

    // 新文件在源 header cwd（/proj）的 encodeCwd 子目录（方案 B 布局，buildForkTarget
    // 与 import-service 写入形态对齐；pi 命名 <ISO_timestamp>_<uuid>.jsonl）
    const { readdirSync, existsSync, readFileSync } = await import('node:fs')
    const encodedDir = join(sessionsDir, '--proj--')
    const forkedFiles = readdirSync(encodedDir).filter((f) => f.endsWith('.jsonl'))
    expect(forkedFiles).toHaveLength(1)
    const forkedFilePath = join(encodedDir, forkedFiles[0])
    expect(existsSync(forkedFilePath)).toBe(true)
    const lines = readFileSync(forkedFilePath, 'utf-8').trim().split('\n')
    const header = JSON.parse(lines[0])
    expect(header.id).toBe(result.id)
    // FR-20：源 session 不在内存 active Map（历史 session fork 常态）→ fallbackParentId 用
    // 源 sessionId 作血缘键（parentSession 指回可追溯的源，而非可能失效的文件路径）
    expect(header.parentSession).toBe('src-1')
    // includeFrom=true：保留 m2（header + m1 + m2）
    expect(lines).toHaveLength(3)
  })

  it('源 session 不存在时抛错且不扫描（force 路径检查）', async () => {
    await expect(service.forkSession('no-such', 'm2', false, 'x')).rejects.toThrow('source session not found')
    expect(countingStore.scanCount).toBe(1)
  })

  it('fromPiEntryId 缺失走 resolveEntryIdByTimestamp（同 source 复用，不二次扫描）', async () => {
    const result = await service.forkSession('src-1', undefined, false, 'forked', {
      fromMessageTimestamp: Date.parse('2025-01-01T00:00:02Z'),
      fromMessageRole: 'user',
    })
    expect(countingStore.scanCount).toBe(1)
    expect(result.id).toBeDefined()
  })
})


// ======================================================================
// ← test/session-restore-shortcircuit.test.ts
// ======================================================================
const noopGitInfoReader: IGitInfoReader = { readGitInfo: () => undefined, pruneStaleCache: () => {} }

let tmpRoot = ''

function addScannedSession(id: string, cwd = tmpdir()) {
  const filePath = join(tmpRoot, `${id}.jsonl`)
  writeFileSync(filePath, JSON.stringify({ type: 'session', id, cwd, timestamp: new Date().toISOString() }))
  const entry = { id, filePath, cwd, name: null, lastModified: Date.now(), timestamp: new Date().toISOString(), size: 0 }
  hoisted.scanned.push(entry)
  return entry
}

/** Minimal RpcClient-like mock（exited 字段驱动 D5② 短路判定）。 */
function makeShortcircuitMockClient(overrides: Partial<{ exited: boolean }> = {}): IPiEngine & { exited: boolean } {
  return {
    exited: overrides.exited ?? false,
    onEvent: vi.fn().mockReturnValue(vi.fn()),
    switchSession: vi.fn().mockResolvedValue(undefined),
    getState: vi.fn().mockResolvedValue({}),
    prompt: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
    kill: vi.fn().mockResolvedValue(undefined),
  } as unknown as IPiEngine & { exited: boolean }
}

function createShortcircuitService(): SessionService {
  const noopBroker: IMessageBroker = {
    send: vi.fn(),
    broadcast: vi.fn(),
    sendError: vi.fn(),
  }
  const adapterFactory = (_sessionId: string, _interceptor: unknown): IEventAdapter => ({
    attach: attachMock,
    detach: detachMock,
  })
  const mockPm = {
    createSession: createSessionMock,
    getClient: getClientMock,
    hasClient: vi.fn().mockReturnValue(false),
    destroySession: vi.fn().mockResolvedValue(undefined),
    destroyAll: vi.fn().mockResolvedValue(undefined),
    onSessionExit: onSessionExitMock,
    rekey: vi.fn(),
    getSessionIdByClient: vi.fn(),
  }
  return new SessionService(
    mockPm as never,
    noopBroker,
    adapterFactory,
    '/tmp',
    { getExtensionPaths: vi.fn().mockResolvedValue([]) } as never,
    new PiConfigStore(),
    new PiSessionStore(),
    noopGitInfoReader,
    {} as never,
  )
}

describe('D5②：session.restore 幂等短路复用', () => {
  let service: SessionService

  beforeEach(() => {
    vi.clearAllMocks()
    hoisted.sessionsDir = '/mock/sessions'
    hoisted.piAgentDir = '/mock/taiji/agent'
    hoisted.defaultModel.value = { provider: 'test', modelId: 'provider-model' }
    hoisted.scanned.length = 0
    tmpRoot = mkdtempSync(join(tmpdir(), 'restore-shortcircuit-'))
    service = createShortcircuitService()
    userStoppedMarkStore.clearAllUserStoppedMarks()
  })

  afterEach(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    userStoppedMarkStore.clearAllUserStoppedMarks()
  })

  it('client 已活跃且未退出：短路复用现有 summary，不清场（零 detach/destroy）不重开（零 createSession）', async () => {
    const id = 'shortcircuit-id'
    const activeClient = makeShortcircuitMockClient({ exited: false })
    await service.initializeManagedSession(id, activeClient, '/repo', 'label')
    attachMock.mockClear()
    detachMock.mockClear()
    getClientMock.mockReturnValue(activeClient) // ensureActive 同款判定：existing && !exited

    const summary = await service.restoreSession(id)

    expect(summary.id).toBe(id)
    expect(createSessionMock).not.toHaveBeenCalled() // 不重开
    expect(detachMock).not.toHaveBeenCalled() // 不清场
  })

  it('client exited（死进程纵深防御形态）：不命中短路，走全流程清场重开', async () => {
    const id = 'exited-client-id'
    const deadClient = makeShortcircuitMockClient({ exited: true })
    await service.initializeManagedSession(id, deadClient, '/repo', 'label')
    const freshClient = makeShortcircuitMockClient()
    createSessionMock.mockResolvedValue(freshClient)
    addScannedSession(id, '/repo')
    getClientMock.mockReturnValue(deadClient)

    const summary = await service.restoreSession(id)

    expect(summary.id).toBe(id)
    // 全流程重开（目标会话恰 1 次）+ 槽空消费触发的补位 spawn（WARMUP_SLOT_SESSION_ID，
    // §3.3-2 消费驱动补位，fire-and-forget 不阻塞 restore 返回值）
    const callsBySession = createSessionMock.mock.calls.map((c) => c[0])
    expect(callsBySession.filter((s) => s === id)).toHaveLength(1)
    expect(callsBySession).toContain(WARMUP_SLOT_SESSION_ID)
    expect(freshClient.switchSession).toHaveBeenCalledWith(hoisted.scanned[0].filePath)
  })

  it('client 不在进程表（forceQuit 后 dead session 点击场景）：不命中短路，全流程 restore', async () => {
    const id = 'dead-session-id'
    getClientMock.mockReturnValue(undefined) // 进程表中无 client
    const freshClient = makeShortcircuitMockClient()
    createSessionMock.mockResolvedValue(freshClient)
    addScannedSession(id, '/repo')

    const summary = await service.restoreSession(id)
    expect(summary.id).toBe(id)
    const callsBySession = createSessionMock.mock.calls.map((c) => c[0])
    expect(callsBySession.filter((s) => s === id)).toHaveLength(1) // 目标会话恰 1 次（补位 spawn 另计）
    expect(callsBySession).toContain(WARMUP_SLOT_SESSION_ID) // 槽空消费 → 补位 spawn（§3.3-2）
  })
})

describe('warmup slot 附着失败回退（session-cold-switch-perf §3.1 失败路径）', () => {
  let service: SessionService

  beforeEach(() => {
    vi.clearAllMocks()
    hoisted.sessionsDir = '/mock/sessions'
    hoisted.piAgentDir = '/mock/taiji/agent'
    hoisted.defaultModel.value = { provider: 'test', modelId: 'provider-model' }
    hoisted.scanned.length = 0
    tmpRoot = mkdtempSync(join(tmpdir(), 'restore-attach-fallback-'))
    service = createShortcircuitService()
    userStoppedMarkStore.clearAllUserStoppedMarks()
  })

  afterEach(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    userStoppedMarkStore.clearAllUserStoppedMarks()
  })

  it('槽命中（探活通过）但 switch_session 附着失败 → 回退现状 spawn 链完成 restore（最坏 = 现状）', async () => {
    // ① 首次 restore：槽空 → 现状 spawn（firstClient）+ 消费驱动补位（slotClient 落槽）
    const id1 = 'warm-attach-seed-id'
    const id2 = 'warm-attach-target-id'
    addScannedSession(id1, tmpRoot) // cwd 用真实存在的 tmpRoot：两次消费参数签名一致（§3.3-5 presetId+cwd）
    addScannedSession(id2, tmpRoot)
    getClientMock.mockReturnValue(undefined)
    const firstClient = makeShortcircuitMockClient()
    const slotClient = makeShortcircuitMockClient()
    // 槽进程半死形态：探活通过（exited=false + pid 可收信号；借测试进程自身 pid）但
    // switch_session 抛错
    ;(slotClient as unknown as { pid: number }).pid = process.pid
    slotClient.switchSession = vi.fn().mockRejectedValue(new Error('attach failed on warmup slot process'))
    createSessionMock.mockImplementation(async (sessionId: string) =>
      sessionId === WARMUP_SLOT_SESSION_ID ? slotClient : firstClient)
    await service.restoreSession(id1)
    // 等补位 spawn 落槽（fire-and-forget；落定信号 = 槽 id 的 createSession 调用已发生）
    await vi.waitFor(() => expect(createSessionMock).toHaveBeenCalledWith(WARMUP_SLOT_SESSION_ID, expect.anything(), expect.anything()), { interval: 1 })

    // ② 同签名会话冷切：槽命中 → 附着失败 → 回退 spawn 链（respawnClient）完成附着
    const respawnClient = makeShortcircuitMockClient()
    createSessionMock.mockClear()
    createSessionMock.mockImplementation(async (sessionId: string) =>
      sessionId === WARMUP_SLOT_SESSION_ID ? slotClient : respawnClient)
    const summary = await service.restoreSession(id2)

    expect(summary.id).toBe(id2) // 切换成功（回退链兜住，不更糟）
    expect(slotClient.switchSession).toHaveBeenCalledTimes(1) // 槽进程附着尝试过（失败）
    expect(respawnClient.switchSession).toHaveBeenCalledWith(hoisted.scanned[1].filePath) // 回退 spawn 完成附着
    const callsBySession = createSessionMock.mock.calls.map((c) => c[0])
    expect(callsBySession.filter((s) => s === id2)).toHaveLength(1) // 回退 spawn 恰一次
  })
})

describe('D4：restore-abort（标记检测）', () => {
  let service: SessionService

  beforeEach(() => {
    vi.clearAllMocks()
    hoisted.sessionsDir = '/mock/sessions'
    hoisted.piAgentDir = '/mock/taiji/agent'
    hoisted.defaultModel.value = { provider: 'test', modelId: 'provider-model' }
    hoisted.scanned.length = 0
    tmpRoot = mkdtempSync(join(tmpdir(), 'restore-abort-'))
    service = createShortcircuitService()
    userStoppedMarkStore.clearAllUserStoppedMarks()
  })

  afterEach(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    userStoppedMarkStore.clearAllUserStoppedMarks()
  })

  it('forceQuit 置标记后 restore：返回前 client.abort 被调用，标记保留（无自动收敛，待显式投递消费）', async () => {
    const id = 'restore-abort-id'
    // ① K1 置标记（client 在进程表 → forceQuit 完整收敛链）
    const dyingClient = makeShortcircuitMockClient()
    getClientMock.mockReturnValue(dyingClient)
    await service.forceQuit(id)
    expect(userStoppedMarkStore.hasUserStoppedMark(id)).toBe(true)

    // ② 用户点击 dead session：client 不在进程表 → 全流程 restore
    getClientMock.mockReturnValue(undefined)
    const freshClient = makeShortcircuitMockClient()
    createSessionMock.mockResolvedValue(freshClient)
    addScannedSession(id, '/repo')

    await service.restoreSession(id)

    // D4 核心：restore 返回前 abort（掐 session_start 钩子补投的 replay turn）
    expect(freshClient.abort).toHaveBeenCalledTimes(1)
    // 标记保留：拦截存续到用户下一次显式投递（ADR-0122 事件顺序契约，原静默窗自动
    // 收敛已删）
    expect(userStoppedMarkStore.hasUserStoppedMark(id)).toBe(true)
  })

  it('无标记的普通 restore（pi 崩溃等非用户意图）：不 abort（notify replay 照常补投）', async () => {
    const id = 'no-mark-id'
    getClientMock.mockReturnValue(undefined)
    const freshClient = makeShortcircuitMockClient()
    createSessionMock.mockResolvedValue(freshClient)
    addScannedSession(id, '/repo')

    await service.restoreSession(id)
    expect(freshClient.abort).not.toHaveBeenCalled()
    expect(userStoppedMarkStore.hasUserStoppedMark(id)).toBe(false)
  })

  it('restore-abort 失败（RPC 断链）：fallback forceQuit 强杀收敛，标记不视为已消费', async () => {
    const id = 'abort-fail-id'
    userStoppedMarkStore.markUserStopped(id, 'user_force_quit')

    getClientMock.mockReturnValue(undefined)
    const failingClient = {
      ...makeShortcircuitMockClient(),
      switchSession: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockRejectedValue(new Error('EPIPE')),
    }
    createSessionMock.mockResolvedValue(failingClient)
    addScannedSession(id, '/repo')

    await service.restoreSession(id)

    expect(failingClient.abort).toHaveBeenCalledTimes(1)
    // fallback = dispatcher.forceQuit：client 不在进程表 → 幂等成功返回（进程已死无需杀），
    // 标记保留（收敛环未完成，下次 restore 重试）
    expect(userStoppedMarkStore.hasUserStoppedMark(id)).toBe(true)
  })
})

describe('D4：delete 清理 userStopped 标记', () => {
  let service: SessionService

  beforeEach(() => {
    vi.clearAllMocks()
    hoisted.sessionsDir = '/mock/sessions'
    hoisted.piAgentDir = '/mock/taiji/agent'
    hoisted.defaultModel.value = { provider: 'test', modelId: 'provider-model' }
    hoisted.scanned.length = 0
    tmpRoot = mkdtempSync(join(tmpdir(), 'delete-mark-'))
    service = createShortcircuitService()
    userStoppedMarkStore.clearAllUserStoppedMarks()
  })

  afterEach(() => {
    if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    userStoppedMarkStore.clearAllUserStoppedMarks()
  })

  it('delete（非 active 分支）→ 标记随 session 一起清理', async () => {
    const id = 'delete-mark-id'
    const entry = addScannedSession(id, '/repo')
    userStoppedMarkStore.markUserStopped(id, 'user_force_quit')

    await service.delete(id)

    expect(userStoppedMarkStore.hasUserStoppedMark(id)).toBe(false)
    void entry
  })

  it('destroyAll → 全量清理（shutdown 路径）', async () => {
    userStoppedMarkStore.markUserStopped('a', 'user_force_quit')
    userStoppedMarkStore.markUserStopped('b', 'user_force_quit')
    await service.destroyAll()
    expect(userStoppedMarkStore.hasUserStoppedMark('a')).toBe(false)
    expect(userStoppedMarkStore.hasUserStoppedMark('b')).toBe(false)
  })
})


// ======================================================================
// ← src/services/__tests__/startup-reattach.test.ts
// ======================================================================
/** 恒定可控时钟（checkpoint store 落盘时间戳）。 */
const T0 = 1_700_000_000_000

const createdDirs: string[] = []
let runDir: string

beforeEach(() => {
  runDir = mkdtempSync(join(tmpdir(), 'startup-reattach-'))
  createdDirs.push(runDir)
  // 收殓 mock 调用计数按用例隔离（收割交付用例断言 toHaveBeenCalledTimes）
  hoisted.reapOrphanPiProcesses.mockClear()
})

afterAll(() => {
  // maxRetries + retryDelay（教训 d9ad39cb8）：teardown 递归删除瞬态重试
  for (const dir of createdDirs) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

/** 构造 checkpoint 条目（缺省形态：无时间戳、无占用标记）。 */
function entry(overrides: Partial<RuntimeCheckpointEntry>): RuntimeCheckpointEntry {
  return {
    piSessionId: 's1',
    filePath: join(runDir, 's1.jsonl'),
    lastActivityAt: null,
    lastViewedAt: null,
    occupancy: 'idle',
    backgroundTasks: false,
    relayChildren: false,
    ...overrides,
  }
}

interface Harness {
  store: RuntimeCheckpointStore
  events: CrashRunLogEvent[]
  runLog: CrashLogWriter
  /** restore spy（vi.fn 实例，断言 toHaveBeenCalled* 直接可用）。 */
  restore: (sessionId: string) => Promise<unknown>
  checkpointPath: string
  /** A3 时序控制柄：resolve 收割 promise。 */
  settleHarvest: () => void
  harvestPromise: Promise<void>
}

function makeHarness(): Harness {
  const events: CrashRunLogEvent[] = []
  const runLog: CrashLogWriter = { append: (e) => { events.push(e) } }
  const store = new RuntimeCheckpointStore({ dir: runDir, now: () => T0, runLog })
  let settleHarvest: () => void = () => {}
  const harvestPromise = new Promise<void>((resolve) => { settleHarvest = resolve })
  const restore = vi.fn(async (_sessionId: string) => undefined)
  return {
    store,
    events,
    runLog,
    restore,
    checkpointPath: join(runDir, CHECKPOINT_FILENAME),
    settleHarvest,
    harvestPromise,
  }
}

/** 编排依赖：缺省 restore=spy、收割=pending（settleHarvest 手动放行）。 */
function makeDeps(h: Harness, overrides: Partial<StartupReattachDeps> = {}): StartupReattachDeps {
  return {
    restore: (sid) => h.restore(sid),
    waitForOrphanReap: () => h.harvestPromise,
    ...overrides,
  }
}

/** 编排选项基线：运行日志/checkpoint 注入 + 文件存在性恒真（非 staleness 用例的探针免建真实文件）。 */
function makeOptions(h: Harness, overrides: Partial<StartupReattachOptions> = {}): StartupReattachOptions {
  return {
    runLog: h.runLog,
    checkpoint: h.store,
    fileExists: () => true,
    ...overrides,
  }
}

/** 写入候选并落盘 checkpoint（store.upsertSession 即落盘）。 */
function seed(h: Harness, entries: RuntimeCheckpointEntry[]): void {
  for (const e of entries) {
    h.store.upsertSession({
      sessionId: e.piSessionId,
      filePath: e.filePath,
      activityAt: e.lastActivityAt ?? undefined,
      viewedAt: e.lastViewedAt ?? undefined,
      occupancy: e.occupancy,
      backgroundTasks: e.backgroundTasks,
      relayChildren: e.relayChildren,
    })
  }
}

function skipEvents(events: CrashRunLogEvent[]): CrashRunLogEvent[] {
  return events.filter((e) => e.event === 'reattach-skipped')
}

describe('holder startup reattach', () => {
  it('prepares a held instance before restore and falls back when absent', async () => {
    const h = makeHarness()
    seed(h, [entry({ piSessionId: 'held' })])
    h.settleHarvest()
    const prepareHolderResume = vi.fn(async (sessionId: string) => sessionId === 'held')
    const report = await runStartupReattach(makeDeps(h, { prepareHolderResume }), makeOptions(h))
    expect(prepareHolderResume).toHaveBeenCalledWith('held')
    expect(h.restore).toHaveBeenCalledWith('held')
    expect(report.restored).toEqual(['held'])
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// A3 收割等待（P9 消灭双持；事实判定无时间上界）
// ─────────────────────────────────────────────────────────────────────────────

describe('A3 收割等待（P9 消灭双持）', () => {
  it('收割 promise 未 resolve 时编排不启动 restore；resolve 后恢复执行', async () => {
    const h = makeHarness()
    seed(h, [entry({ piSessionId: 'live' })])
    const pending = runStartupReattach(makeDeps(h), makeOptions(h))
    // 让编排跑到收割 await：收割未完成 → 零 spawn
    await new Promise((r) => setTimeout(r, 0))
    expect(h.restore).not.toHaveBeenCalled()

    h.settleHarvest()
    const report = await pending
    expect(h.restore).toHaveBeenCalledTimes(1)
    expect(h.restore).toHaveBeenCalledWith('live')
    expect(report.restored).toEqual(['live'])
    expect(report.checkpointDeleted).toBe(true)
  })

  it('收割 promise 意外 reject（契约违背的防御机制侧）→ 全部候选跳过 + 删 checkpoint（宁 lazy 不双持）', async () => {
    const h = makeHarness()
    seed(h, [entry({ piSessionId: 'a' })])
    const report = await runStartupReattach(
      makeDeps(h, { waitForOrphanReap: () => Promise.reject(new Error('harvest boom')) }),
      makeOptions(h),
    )
    expect(h.restore).not.toHaveBeenCalled()
    expect(report.skipped.map((s) => s.reason)).toEqual([REATTACH_SKIP_RESTORE_FAILED])
    expect(report.checkpointDeleted).toBe(true)
    expect(existsSync(h.checkpointPath)).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// A5 reattach-skipped 逐 session 运行日志记录
// ─────────────────────────────────────────────────────────────────────────────

describe('A5 reattach-skipped 事件（逐 session 一条）', () => {
  it('staleness 命中：filePath=null 与文件缺失各自产生一条（reason=file-missing），不 spawn', async () => {
    const h = makeHarness()
    const missingPath = join(runDir, 'deleted-by-user.jsonl')
    const healthyPath = join(runDir, 'healthy.jsonl')
    seed(h, [
      entry({ piSessionId: 'unknown-path', filePath: null }), // pi 延迟写入窗口
      entry({ piSessionId: 'user-deleted', filePath: missingPath }), // 用户已删除
      entry({ piSessionId: 'healthy', filePath: healthyPath }),
    ])
    writeFileSync(healthyPath, '', 'utf8')
    h.settleHarvest()
    // 本用例走真实 fs 存在性查询（tmp 白名单内），校验 guard 默认实现形态
    const report = await runStartupReattach(makeDeps(h), makeOptions(h, { fileExists: (p) => existsSync(p) }))
    // 只有 healthy 尝试 spawn（staleness guard 先于 restore）
    expect(h.restore).toHaveBeenCalledTimes(1)
    expect(h.restore).toHaveBeenCalledWith('healthy')
    expect(report.restored).toEqual(['healthy'])
    expect(report.skipped).toEqual([
      { sessionId: 'unknown-path', reason: REATTACH_SKIP_STALENESS },
      { sessionId: 'user-deleted', reason: REATTACH_SKIP_STALENESS },
    ])
    const skips = skipEvents(h.events)
    expect(skips).toHaveLength(2)
    expect(skips[0]).toMatchObject({ layer: 'runtime', event: 'reattach-skipped', sessionId: 'unknown-path', reason: 'file-missing' })
    expect(String(skips[0]?.detailDigest)).toContain('delayed-write')
    expect(skips[1]).toMatchObject({ sessionId: 'user-deleted', reason: 'file-missing' })
    expect(String(skips[1]?.detailDigest)).toContain(missingPath)
  })

  it('restore 失败：逐 session 记 restore-failed（detailDigest 含错误），批次内其余继续（并发 2 容错）', async () => {
    const h = makeHarness()
    seed(h, [
      entry({ piSessionId: 'boom' }),
      entry({ piSessionId: 'fine' }),
    ])
    h.settleHarvest()
    const restore = vi.fn(async (sid: string) => {
      if (sid === 'boom') throw new Error('pi spawn failed')
      return undefined
    })
    const report = await runStartupReattach(makeDeps(h, { restore }), makeOptions(h))
    expect(restore).toHaveBeenCalledTimes(2) // 失败不阻断批次
    expect(report.restored).toEqual(['fine'])
    expect(report.skipped).toEqual([{ sessionId: 'boom', reason: REATTACH_SKIP_RESTORE_FAILED }])
    const skips = skipEvents(h.events)
    expect(skips).toHaveLength(1)
    expect(skips[0]).toMatchObject({ sessionId: 'boom', reason: 'restore-failed' })
    expect(String(skips[0]?.detailDigest)).toContain('pi spawn failed')
  })

  it('分批并发 2：三候选按 2+1 两批逐批执行，单 session 失败不阻断下一批', async () => {
    const h = makeHarness()
    seed(h, [
      entry({ piSessionId: 'a' }),
      entry({ piSessionId: 'b' }),
      entry({ piSessionId: 'c' }),
    ])
    h.settleHarvest()
    const restore = vi.fn(async (sid: string) => {
      if (sid === 'b') throw new Error('b failed')
      return undefined
    })
    const report = await runStartupReattach(makeDeps(h, { restore }), makeOptions(h))
    expect(restore).toHaveBeenCalledTimes(3)
    expect(report.restored.sort()).toEqual(['a', 'c'])
    expect(report.skipped).toEqual([{ sessionId: 'b', reason: REATTACH_SKIP_RESTORE_FAILED }])
    expect(report.checkpointDeleted).toBe(true)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// A6 checkpoint 删除属主（D3 契约 1 第二路）
// ─────────────────────────────────────────────────────────────────────────────

describe('A6 checkpoint 删除（全部尝试完后无条件删）', () => {
  it('全部 restore 成功 → 文件被删', async () => {
    const h = makeHarness()
    seed(h, [entry({ piSessionId: 'a' })])
    h.settleHarvest()
    await runStartupReattach(makeDeps(h), makeOptions(h))
    expect(existsSync(h.checkpointPath)).toBe(false)
  })

  it('中途全跳过（staleness 全命中）→ 文件仍被删（A6「全跳过也删」）', async () => {
    const h = makeHarness()
    seed(h, [entry({ piSessionId: 'ghost', filePath: null })])
    h.settleHarvest()
    const report = await runStartupReattach(makeDeps(h), makeOptions(h))
    expect(h.restore).not.toHaveBeenCalled()
    expect(report.skipped).toHaveLength(1)
    expect(existsSync(h.checkpointPath)).toBe(false)
    expect(report.checkpointDeleted).toBe(true)
  })

  it('checkpoint sessions 空（零候选）→ 零尝试仍删', async () => {
    const h = makeHarness()
    h.store.upsertSession({ sessionId: 'tmp-seed', filePath: join(runDir, 'tmp.jsonl') })
    // 直接构造空 sessions 快照：绕过 seed 写入（store 无清空 API，经 checkpointPath 覆写）
    writeFileSync(h.checkpointPath, JSON.stringify({ sessions: [] }), 'utf8')
    h.settleHarvest()
    const report = await runStartupReattach(makeDeps(h), makeOptions(h))
    expect(report.candidates).toEqual([])
    expect(h.restore).not.toHaveBeenCalled()
    expect(existsSync(h.checkpointPath)).toBe(false)
    expect(report.checkpointDeleted).toBe(true)
  })

  it('无 checkpoint（clean exit / 首次启动）→ 零动作零 spawn（A3b 冷启动维持 lazy）', async () => {
    const h = makeHarness()
    let harvestAwaited = false
    const report = await runStartupReattach(
      makeDeps(h, { waitForOrphanReap: () => { harvestAwaited = true; return h.harvestPromise } }),
      makeOptions(h),
    )
    expect(report.checkpointFound).toBe(false)
    expect(report.candidates).toEqual([])
    expect(h.restore).not.toHaveBeenCalled()
    // 零动作形态下不应等待收割（无 spawn 风险情形）
    expect(harvestAwaited).toBe(false)
    expect(report.checkpointDeleted).toBe(false)
  })

  it('默认删除路径（无注入）：真实 tmp 文件被 unlink（D3 删除属主第二路走 store.checkpointPath）', async () => {
    const h = makeHarness()
    seed(h, [entry({ piSessionId: 'a' })])
    h.settleHarvest()
    const report = await runStartupReattach(makeDeps(h), makeOptions(h))
    expect(report.checkpointDeleted).toBe(true)
    expect(existsSync(h.checkpointPath)).toBe(false)
  })
})

// ─────────────────────────────────────────────────────────────────────────────
// 组合根挂点（D3「listen 后」硬约束）+ 收割 promise 交付（startup-background-init 消费方）
// ─────────────────────────────────────────────────────────────────────────────

describe('组合根挂点与收割 promise 交付', () => {
  it('index.ts 源码顺序断言：runStartupReattach 调用点位于 await server.start() 之后', () => {
    const candidates = [
      join(process.cwd(), 'src/index.ts'),
      join(process.cwd(), 'packages/runtime/src/index.ts'),
    ]
    const srcFile = candidates.find((p) => existsSync(p))
    if (!srcFile) throw new Error(`index.ts not found from cwd=${process.cwd()}`)
    const src = readFileSync(srcFile, 'utf-8')
    const listenAt = src.indexOf('await server.start()')
    const reattachAt = src.indexOf('runStartupReattach(')
    expect(listenAt).toBeGreaterThan(-1)
    expect(reattachAt).toBeGreaterThan(-1)
    expect(reattachAt).toBeGreaterThan(listenAt)
  })

  it('onOrphanReapChainScheduled：调度后同步交付完成 promise，5s 定时器触发且收殓链 settle 后 resolve', async () => {
    vi.useFakeTimers()
    try {
      const delivered: Promise<void>[] = []
      await runStartupBackgroundInit(makeBgDeps((p) => { delivered.push(p) }))
      // 调度即交付（同步段内回调），reattach 编排 await 的就是这份 promise
      expect(delivered).toHaveLength(1)
      let settled = false
      void delivered[0]!.then(() => { settled = true })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(mockReap.reapOrphanPiProcesses).toHaveBeenCalledTimes(1)
      expect(settled).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('未传 onOrphanReapChainScheduled 时零行为变化（既有 fire-and-forget 形态不破）', async () => {
    vi.useFakeTimers()
    try {
      await expect(runStartupBackgroundInit(makeBgDeps(undefined))).resolves.toBeUndefined()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(mockReap.reapOrphanPiProcesses).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

// ── runStartupBackgroundInit 测试装配（收割交付用例专用）─────────────────────

/** runStartupBackgroundInit 最小依赖组（除收殓链外全部 spy/常量对象）。 */
function makeBgDeps(onOrphanReapChainScheduled?: (completion: Promise<void>) => void) {
  // u17 判据 v2：readSpawnMarkers 现为必填 dep（本用例不触发收殓清单消费，null = 清单缺席 fail-safe）
  const readSpawnMarkers = vi.fn(() => null)
  const extensionService = {
    migrateBuiltinExtensions: vi.fn(async () => undefined),
    checkAndAutoUpgrade: vi.fn(async () => []),
    getExtensionPaths: vi.fn(async () => []),
  } as unknown as ExtensionService
  const pm = {
    getPiVersion: vi.fn(async () => '9.9.9'),
  } as unknown as ProcessManager
  const skillRegistry = {
    initGlobal: vi.fn(async () => undefined),
    getGlobalSkills: vi.fn(() => []),
  } as unknown as SkillRegistry
  const pluginService = {
    initialize: vi.fn(async () => undefined),
  } as unknown as PluginService
  return {
    readSpawnMarkers,
    configStore: {} as PiConfigStore,
    authStorage: {} as AuthStorage,
    credentialWriter: { saveCredential: vi.fn() },
    extensionService,
    pm,
    appInfo: { appVersion: '1.2.3', piVersion: 'unknown' },
    broadcastAppInfo: vi.fn(),
    skillRegistry,
    pluginService,
    ...(onOrphanReapChainScheduled ? { onOrphanReapChainScheduled } : {}),
  }
}

