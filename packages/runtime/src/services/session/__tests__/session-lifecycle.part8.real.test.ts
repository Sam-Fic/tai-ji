/** @real-impl src/infra/pi/event-adapter.ts, src/infra/pi/pi-config-store.ts, src/infra/pi/pi-paths.ts, src/infra/pi/session-store.ts, src/interfaces.ts, src/services/message-bus/message-bus.ts, src/services/ports/pi-engine.ts, src/services/session/message-dispatcher.ts, src/services/session/outbox-store.ts, src/services/session/session-delivery-registry.ts, src/services/session/session-lifecycle.ts, src/services/session/session-service.ts, src/services/workspace/workspace-service.ts */
// 机械合并产物（跨目录合并，相对路径已重算）；源文件见各节横幅。
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ServerMessage } from '@taiji/shared'
import { createEmptyOutboxState, type OutboxState, type OutboxStorage } from '@zhushanwen/session-delivery'
import type { BackgroundTaskRegistryEntry } from '@zhushanwen/extension-protocol'
import { PiConfigStore } from '../../../infra/pi/pi-config-store.js'
import { PiSessionStore } from '../../../infra/pi/session-store.js'
import { EventAdapter } from '../../../infra/pi/event-adapter.js'
import type { IExtensionService } from '../../../interfaces.js'
import { createSessionDeliveryRegistry, type SessionDeliveryDeps } from '../session-delivery-registry.js'
import { SessionService } from '../session-service.js'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import type { IProcessManager } from '../../ports/pi-engine.js'
import type { WorkspaceService } from '../../workspace/workspace-service.js'
import { flushDelivery } from '../../../../test/helpers/flush-delivery.js'

// ======================================================================
// ← src/__tests__/engine-roots.test.ts（wiring-bundle 内嵌节）
// ======================================================================

function memOutboxStore(): OutboxStorage {
  const states = new Map<string, OutboxState>()
  return {
    load: (sid) => states.get(sid) ?? createEmptyOutboxState(),
    save: (sid, state) => {
      states.set(sid, state)
    },
  }
}

/**
 * [u2 投递所有权内核] 装配投递内核（dispatcher 只提交，出站交接在适配层）。
 * fixture 的 getSession/ensureActive/workspace.record与真实装配同源。
 */
function wireDeliveryKernel(deps: {
  getSession: (sid: string) => unknown
  ensureActive: unknown
  record: (cwd: string) => void
  bus: unknown
}): ReturnType<typeof createSessionDeliveryRegistry> {
  // [MF-1-7] 注册表实例返回给调用方，经 dispatcher 构造参数注入（活动槽已退役）
  return createSessionDeliveryRegistry({
    getSession: (sid) => deps.getSession(sid) as ReturnType<SessionDeliveryDeps['getSession']>,
    ensureActive: deps.ensureActive as SessionDeliveryDeps['ensureActive'],
    subscribeAgentSettled: () => () => {},
    recordWorkspace: deps.record,
    getMessageBus: () => deps.bus as ReturnType<SessionDeliveryDeps['getMessageBus']>,
    outboxStore: memOutboxStore(),
  })
}

describe('test-extra2', () => {
describe('workspace-message-handler', () => {
describe('SessionLifecycle — 写入时机子代理', () => {
  it('T2.1: create 成功后record(sessionCwd) 被调', async () => {
    // client.getState() 返回 pi session 状态（sessionId/sessionFile）
    const { SessionLifecycle } = await import('../session-lifecycle.js')
    const workspaceRecord = vi.fn()
    const workspaceService = { record: workspaceRecord, list: vi.fn().mockReturnValue([]) }
    const mockClient = {
      getState: vi.fn().mockResolvedValue({ sessionId: 's1', sessionFile: join(tmpdir(), 'taiji-sl-p8-s1.jsonl') }),
      onEvent: vi.fn().mockReturnValue(() => {}),
    }
    const svc = {
      getExtensionPaths: vi.fn().mockResolvedValue([]),
      getSkillPaths: vi.fn().mockReturnValue([]),
      getReplaceSystemPrompt: vi.fn(() => undefined),
      initializeManagedSession: vi.fn().mockResolvedValue({ id: 's1', cwd: '/test', label: 'test' }),
      toSummary: vi.fn().mockReturnValue({ id: 's1', cwd: '/test', label: 'test' }),
      // S3-W2：创建入口收敛点
      notifySessionCreated: vi.fn(),
    }
    const pm = {
      createSession: vi.fn().mockResolvedValue(mockClient),
      destroySession: vi.fn().mockResolvedValue(undefined),
      rekey: vi.fn(),
    }
    const configStore = { getDefaultModel: vi.fn().mockReturnValue({ provider: 'p', modelId: 'm' }) }
    const sessionStore = { refreshAll: vi.fn() }

    // 当前 SessionLifecycle 只有 4 个构造参数，workspaceService 是本次 W2 新增的第 5 个。
    // 如果测试因"too many arguments"编译失败，说明实现尚未加参数——这是预期的 TDD 失败。
    // 实现后此行应正常编译。
    // S3 写点归位：新增第 6 参 registerDeps（真 registerSession 的装配依赖，fake adapterFactory）。
    const lifecycle = new SessionLifecycle(
      svc as unknown as ConstructorParameters<typeof SessionLifecycle>[0],
      pm as unknown as ConstructorParameters<typeof SessionLifecycle>[1],
      configStore as unknown as ConstructorParameters<typeof SessionLifecycle>[2],
      sessionStore as unknown as ConstructorParameters<typeof SessionLifecycle>[3],
      workspaceService as unknown as ConstructorParameters<typeof SessionLifecycle>[4],
      {
        adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }),
        getMessageBus: () => null,
        outboxStore: memOutboxStore(),
        broadcastGlobal: () => {},
      } as ConstructorParameters<typeof SessionLifecycle>[5],
    )

    await lifecycle.create(tmpdir(), 'test')

    expect(workspaceRecord).toHaveBeenCalledWith(tmpdir())
    expect(workspaceRecord).toHaveBeenCalledTimes(1)
  })

  it('T2.3: pi create 失败 → 子代理未被调', async () => {
    const { SessionLifecycle } = await import('../session-lifecycle.js')
    const workspaceRecord = vi.fn()
    const workspaceService = { record: workspaceRecord, list: vi.fn().mockReturnValue([]) }
    const svc = {
      getExtensionPaths: vi.fn().mockResolvedValue([]),
      getSkillPaths: vi.fn().mockReturnValue([]),
      getReplaceSystemPrompt: vi.fn(() => undefined),
      initializeManagedSession: vi.fn(),
      toSummary: vi.fn(),
    }
    const pm = {
      createSession: vi.fn().mockRejectedValue(new Error('pi spawn failed')),
      destroySession: vi.fn().mockResolvedValue(undefined),
      rekey: vi.fn(),
    }
    const configStore = { getDefaultModel: vi.fn().mockReturnValue({ provider: 'p', modelId: 'm' }) }
    const sessionStore = { refreshAll: vi.fn() }

    const lifecycle = new SessionLifecycle(
      svc as unknown as ConstructorParameters<typeof SessionLifecycle>[0],
      pm as unknown as ConstructorParameters<typeof SessionLifecycle>[1],
      configStore as unknown as ConstructorParameters<typeof SessionLifecycle>[2],
      sessionStore as unknown as ConstructorParameters<typeof SessionLifecycle>[3],
      workspaceService as unknown as ConstructorParameters<typeof SessionLifecycle>[4],
      {
        adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }),
        getMessageBus: () => null,
        outboxStore: memOutboxStore(),
        broadcastGlobal: () => {},
      } as ConstructorParameters<typeof SessionLifecycle>[5],
    )

    // F7（remote-host-parity）：不存在 cwd 先于 spawn 被 resolveCreateCwd 拒（cwd_not_found），
    // 零创建、workspace 子代理不触达
    await expect(lifecycle.create('/test')).rejects.toMatchObject({ code: 'cwd_not_found' })
    expect(workspaceRecord).not.toHaveBeenCalled()
  })
})
describe('MessageDispatcher — 写入时机子代理', () => {
  it('T2.2: sendPrompt 成功后record(activeSession.cwd) 被调', async () => {
    const { MessageDispatcher } = await import('../message-dispatcher.js')
    const workspaceRecord = vi.fn()
    const workspaceService = { record: workspaceRecord, list: vi.fn().mockReturnValue([]) }
    const mockClient = { prompt: vi.fn().mockResolvedValue(undefined), onEvent: vi.fn().mockReturnValue(() => {}) }
    const activeSession = { cwd: '/project', lastActiveAt: 0, isGenerating: false }
    const svc = {
      ensureActive: vi.fn().mockResolvedValue(mockClient),
      getSessionByClient: vi.fn().mockReturnValue(activeSession),
      // runAcceptance 受理成功路径清旧 outcome sidecar（dmg-r1-1）——本测试只关子代理
      // 时机，行为断言在 dispatcher 专项测试文件
      clearSessionOutcome: vi.fn(),
    }
    // getClient → undefined：无附着 client 形态（sendPrompt 入口 touch 的空检查分支）
    const pm = { getClient: vi.fn(() => undefined) }
    // wave:perf-w09（D1-2）：dispatcher 4 参（svc/pm/workspace/bus），broker 依赖已删
    const bus = { publish: vi.fn() } as unknown as ConstructorParameters<typeof MessageDispatcher>[3]
    const registry = wireDeliveryKernel({ getSession: () => activeSession, ensureActive: svc.ensureActive, record: workspaceRecord, bus })
    const dispatcher = new MessageDispatcher(
      svc as unknown as ConstructorParameters<typeof MessageDispatcher>[0],
      pm as unknown as ConstructorParameters<typeof MessageDispatcher>[1],
      workspaceService as unknown as ConstructorParameters<typeof MessageDispatcher>[2],
      bus,
    )
    dispatcher.setDeliveryRegistry(registry)

    const result = await dispatcher.sendMessage('s1', 'hello')
    await flushDelivery(30)

    expect(result.blocked).toBe(false)
    expect(workspaceRecord).toHaveBeenCalledWith('/project')
    expect(workspaceRecord).toHaveBeenCalledTimes(1)
  })


  it('T2.4: hook blocked → 子代理未被调', async () => {
    const { MessageDispatcher } = await import('../message-dispatcher.js')
    const workspaceRecord = vi.fn()
    const workspaceService = { record: workspaceRecord, list: vi.fn().mockReturnValue([]) }
    const svc = {
      ensureActive: vi.fn(),
      getSessionByClient: vi.fn(),
    }
    // getClient → undefined：无附着 client 形态（sendPrompt 入口 touch 的空检查分支）
    const pm = { getClient: vi.fn(() => undefined) }
    // wave:perf-w09（D1-2）：dispatcher 4 参（svc/pm/workspace/bus），broker 依赖已删
    const bus = { publish: vi.fn() } as unknown as ConstructorParameters<typeof MessageDispatcher>[3]
    // 内核 submit 受理门（消息域收敛）：viewOf(sid) 缺席即拒——补最小在册 view（本用例
    // 断言的是 ensureActive 失败后的副作用面，非受理拒绝面）
    const registry = wireDeliveryKernel({
      getSession: (sid: string) => ({ id: sid, cwd: '/tmp/fake-cwd', label: sid }),
      ensureActive: svc.ensureActive,
      record: workspaceRecord,
      bus,
    })
    const dispatcher = new MessageDispatcher(
      svc as unknown as ConstructorParameters<typeof MessageDispatcher>[0],
      pm as unknown as ConstructorParameters<typeof MessageDispatcher>[1],
      workspaceService as unknown as ConstructorParameters<typeof MessageDispatcher>[2],
      bus,
    )
    dispatcher.setDeliveryRegistry(registry)

    // 注册一个会 block 的 hook
    dispatcher.setSendMessageHook(vi.fn().mockResolvedValue({ blocked: true, reason: 'blocked by hook' }))

    const result = await dispatcher.sendMessage('s1', 'hello')
    await flushDelivery(30)

    expect(result.blocked).toBe(true)
    expect(workspaceRecord).not.toHaveBeenCalled()
  })

  it('T2.5: ensureActive 失败 → 子代理未被调', async () => {
    const { MessageDispatcher } = await import('../message-dispatcher.js')
    const workspaceRecord = vi.fn()
    const workspaceService = { record: workspaceRecord, list: vi.fn().mockReturnValue([]) }
    const svc = {
      ensureActive: vi.fn().mockRejectedValue(new Error('restore failed')),
      getSessionByClient: vi.fn(),
      // 同 T2.2：受理面新增的 svc 依赖，mock 补齐（行为断言在 dispatcher 专项测试文件）
      clearSessionOutcome: vi.fn(),
    }
    // getClient → undefined：无附着 client 形态（sendPrompt 入口 touch 的空检查分支）
    const pm = { getClient: vi.fn(() => undefined) }
    // wave:perf-w09（D1-2）：dispatcher 4 参（svc/pm/workspace/bus），broker 依赖已删
    const bus = { publish: vi.fn() } as unknown as ConstructorParameters<typeof MessageDispatcher>[3]
    // 内核 submit 受理门（消息域收敛）：viewOf(sid) 缺席即拒——补最小在册 view（本用例
    // 断言的是 ensureActive 失败后的副作用面，非受理拒绝面）
    const registry = wireDeliveryKernel({
      getSession: (sid: string) => ({ id: sid, cwd: '/tmp/fake-cwd', label: sid }),
      ensureActive: svc.ensureActive,
      record: workspaceRecord,
      bus,
    })
    const dispatcher = new MessageDispatcher(
      svc as unknown as ConstructorParameters<typeof MessageDispatcher>[0],
      pm as unknown as ConstructorParameters<typeof MessageDispatcher>[1],
      workspaceService as unknown as ConstructorParameters<typeof MessageDispatcher>[2],
      bus,
    )
    dispatcher.setDeliveryRegistry(registry)

    // [u2 受理口径 D9⑤] ensureActive 失败不再同步 reject：消息已受理入内核；消息域收敛
    // 后出站首败 = 承诺保留 outbox（lastError 落档）+ 启动校验同 id 重投，上报面 =
    // send RPC envelope，不走 message.error 广播——子代理（三副作用）不执行
    const result = await dispatcher.sendMessage('s1', 'hello')
    await flushDelivery(30)
    expect(result.blocked).toBe(false)
    expect(workspaceRecord).not.toHaveBeenCalled()
    const types = (bus as unknown as { publish: { mock: { calls: unknown[][] } } }).publish.mock.calls
      .map((c) => (c[1] as { type: string }).type)
    expect(types).not.toContain('message.error')
  })
})
})
})

// ======================================================================
// ← src/services/session/__tests__/session-service-background-task.test.ts
// ======================================================================

const paths = vi.hoisted(() => ({ agentDir: '' }))
vi.mock('../../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-paths.js')>()
  return {
    ...actual,
    getPiAgentDir: () => paths.agentDir || actual.getPiAgentDir(),
  }
})

describe('session-service-background-task', () => {
// ── fixtures ──────────────────────────────────────────────────────

const SID_A = 'sess-a'
const SID_B = 'sess-b'
const TASK_ID = 'bt-1789-test'
const TASK_PID = 53241
const OWNER_PID = 40001
const STARTED_AT = 1_700_000_000_000
const BASE_MTIME = 1_700_000_100_000

/** mtime 计数器：显式 utimesSync 递增，规避同毫秒重写 mtime 不变导致变更检测漏拍。 */
let mtimeTick = 0

let dataDir: string
let agentDir: string

// [session-store-layout-inversion 域 5] registry 布局 = <dataDir>/ext-sessions/<sid>/
// background-tasks/registry.json；agentDir（pi agentDir，mock getPiAgentDir 返回值）=
// <dataDir>/agent——service 经 getSessionRegistryPath 剥一层得 dataDir，与 fixture 同源。
function registryPath(sessionId: string): string {
  return join(dataDir, 'ext-sessions', sessionId, 'background-tasks', 'registry.json')
}

function makeEntry(sessionId: string, overrides: Partial<BackgroundTaskRegistryEntry> = {}): BackgroundTaskRegistryEntry {
  return {
    taskId: TASK_ID,
    pid: TASK_PID,
    command: `pnpm test (${sessionId})`,
    outputFile: join(dataDir, 'ext-sessions', sessionId, 'background-tasks', `${TASK_ID}.log`),
    startedAt: STARTED_AT,
    state: 'running',
    ownerPiPid: OWNER_PID,
    sessionId,
    ...overrides,
  }
}

/** 按契约形状写 registry 并强制递增 mtime（tmp 自建自删）。 */
function writeRegistry(entries: BackgroundTaskRegistryEntry[], sessionId: string): void {
  mkdirSync(dirname(registryPath(sessionId)), { recursive: true })
  writeFileSync(registryPath(sessionId), `${JSON.stringify({ version: 1, entries }, null, 2)}\n`, 'utf8')
  utimesSync(registryPath(sessionId), new Date(BASE_MTIME + ++mtimeTick * 1_000), new Date(BASE_MTIME + mtimeTick * 1_000))
}

/** 写非法 JSON registry（模拟损坏）并强制递增 mtime（触发 last-seen 变更判定）。 */
function writeBrokenRegistry(sessionId: string): void {
  mkdirSync(dirname(registryPath(sessionId)), { recursive: true })
  writeFileSync(registryPath(sessionId), '{ broken json', 'utf8')
  utimesSync(registryPath(sessionId), new Date(BASE_MTIME + ++mtimeTick * 1_000), new Date(BASE_MTIME + mtimeTick * 1_000))
}

// ── SessionService 最小装置 ───────────────────────────────────────

interface Setup {
  service: SessionService
  messageBus: IMessageBus
}

function createSetup(withBus: boolean = true): Setup {
  const messageBus: IMessageBus = {
    publish: vi.fn(),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
    unsubscribeAll: vi.fn(),
    clearSession: vi.fn(),
  } as unknown as IMessageBus

  const service = new SessionService(
    // pm：构造期只注册 onSessionExit 回调（其余 IProcessManager 成员本域不触达，桩收窄）
    { onSessionExit: vi.fn(), getClient: vi.fn(), hasClient: vi.fn(() => false), destroyAll: vi.fn() } as unknown as IProcessManager,
    // broker
    { send: vi.fn(), broadcast: vi.fn(), sendError: vi.fn() },
    // adapterFactory：桩（本域不附着 session）
    () => ({ attach: vi.fn(), detach: vi.fn() }),
    tmpdir(),
    { getExtensionPaths: vi.fn().mockResolvedValue([]) } as unknown as IExtensionService,
    // configStore / sessionStore：真实实例（构造期零 IO，同既有 session-service 测试范式）
    new PiConfigStore(),
    new PiSessionStore(),
    { readGitInfo: vi.fn(() => undefined), pruneStaleCache: vi.fn() },
    { record: vi.fn(), list: vi.fn(() => []) } as unknown as WorkspaceService,
    withBus ? messageBus : undefined,
  )
  if (withBus) service.setMessageBus(messageBus)
  return { service, messageBus }
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'bg-task-wiring-'))
  agentDir = join(dataDir, 'agent')
  paths.agentDir = agentDir
  mtimeTick = 0
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

// ── 组装 ─────────────────────────────────────────────────────────

describe('SessionService.backgroundTasks 组装', () => {
  it('构造即创建 backgroundTasks 域并启动轮询（fake timers 拦截 interval）；registry 缺失读为静默空表', () => {
    vi.useFakeTimers()
    const { service } = createSetup()
    expect(service.backgroundTasks).toBeDefined()
    expect(service.backgroundTasks.listTasks('any-sid')).toEqual({ entries: [], corrupted: false })
  })

  it('bus 未注入（nullable 构造）→ 变更广播 no-op 不抛', () => {
    vi.useFakeTimers()
    const { service } = createSetup(false)
    writeRegistry([makeEntry(SID_A)], SID_A)
    service.backgroundTasks.markWatched(SID_A)
    writeRegistry([makeEntry(SID_A, { state: 'exited', exitCode: 0 })], SID_A)
    expect(() => service.backgroundTasks.checkForChanges()).not.toThrow()
  })
})

// ── D3 广播组装 ──────────────────────────────────────────────────

describe('backgroundTask:updated 广播（D3）', () => {
  it('markWatched 基线不广播；registry 变更后 → publish(sessionId, 单 payload 对象，sessionId 必带)', () => {
    vi.useFakeTimers()
    const { service, messageBus } = createSetup()
    writeRegistry([makeEntry(SID_A)], SID_A)
    service.backgroundTasks.markWatched(SID_A)

    // 基线：markWatched 后 mtime 未变，变更检测不广播
    service.backgroundTasks.checkForChanges()
    expect(messageBus.publish).not.toHaveBeenCalled()

    // 状态迁移（running → exited）：watched 命中 → 组装广播
    writeRegistry([makeEntry(SID_A, { state: 'exited', exitCode: 1, reason: 'natural' })], SID_A)
    service.backgroundTasks.checkForChanges()

    expect(messageBus.publish).toHaveBeenCalledTimes(1)
    const [sid, msg] = vi.mocked(messageBus.publish).mock.calls[0]
    expect(sid).toBe(SID_A)
    expect(msg.type).toBe('backgroundTask:updated')
    const payload = msg.payload as ServerMessage<'backgroundTask:updated'>['payload']
    expect(payload.sessionId).toBe(SID_A)
    expect(payload.tasks).toHaveLength(1)
    expect(payload.tasks[0]).toMatchObject({ taskId: TASK_ID, state: 'exited', exitCode: 1 })
    // 正常拍显式 corrupted:false（审查修复：S7 错误条需要区分真空表与损坏空表）
    expect(payload.corrupted).toBe(false)
    // mtime 未再变：轮询重复 tick 不重播（D2 单广播源）
    service.backgroundTasks.checkForChanges()
    expect(messageBus.publish).toHaveBeenCalledTimes(1)
  })

  it('损坏拍广播 corrupted=true（.corrupt 隔离）；自愈后恢复拍 corrupted=false（审查修复验收②③）', () => {
    vi.useFakeTimers()
    const { service, messageBus } = createSetup()
    writeRegistry([makeEntry(SID_A)], SID_A)
    service.backgroundTasks.markWatched(SID_A)

    // 损坏：registry 被覆写为非法 JSON → mtime 变化 → 检测 → 广播 corrupted=true 空表
    writeBrokenRegistry(SID_A)
    service.backgroundTasks.checkForChanges()
    const calls = vi.mocked(messageBus.publish).mock.calls.filter(([, m]) => m.type === 'backgroundTask:updated')
    expect(calls).toHaveLength(1)
    const corruptPayload = calls[0][1].payload as ServerMessage<'backgroundTask:updated'>['payload']
    expect(corruptPayload.sessionId).toBe(SID_A)
    expect(corruptPayload.corrupted).toBe(true)
    expect(corruptPayload.tasks).toHaveLength(0)

    // 单广播源不破坏（验收③）：corrupted=true 广播恰一次——parse 失败仅在首拍隔离一次，
    // 共享 last-seen 判定不受透传影响（损坏拍后 .corrupt rename 引起的文件消失是另一拍
    // 合法变化，发 corrupted:false 空表，不重复损坏广播）
    service.backgroundTasks.checkForChanges()
    const callsAfter = vi.mocked(messageBus.publish).mock.calls.filter(([, m]) => m.type === 'backgroundTask:updated')
    expect(callsAfter.filter(([, m]) => (m.payload as { corrupted?: boolean }).corrupted === true)).toHaveLength(1)

    // 自愈：合法 registry 重新落盘 → 后续拍 corrupted=false + 条目恢复（S7 错误条消失依据）
    vi.mocked(messageBus.publish).mockClear()
    writeRegistry([makeEntry(SID_A)], SID_A)
    service.backgroundTasks.checkForChanges()
    const healedCalls = vi.mocked(messageBus.publish).mock.calls.filter(([, m]) => m.type === 'backgroundTask:updated')
    expect(healedCalls).toHaveLength(1)
    const healedPayload = healedCalls[0][1].payload as ServerMessage<'backgroundTask:updated'>['payload']
    expect(healedPayload.corrupted).toBe(false)
    expect(healedPayload.tasks).toHaveLength(1)
  })
})

// ── P6 双 session 分区 ───────────────────────────────────────────

describe('P6：双 session 广播分区', () => {
  it('A/B 双 watched：A 变更只 publish A（恰一次），payload 不串 B 的任务', () => {
    vi.useFakeTimers()
    const { service, messageBus } = createSetup()
    writeRegistry([makeEntry(SID_A)], SID_A)
    writeRegistry([makeEntry(SID_B, { command: 'pnpm dev (B)' })], SID_B)
    service.backgroundTasks.markWatched(SID_A)
    service.backgroundTasks.markWatched(SID_B)

    // 只 A 迁移
    writeRegistry([makeEntry(SID_A, { state: 'exited', exitCode: 0 })], SID_A)
    service.backgroundTasks.checkForChanges()

    expect(messageBus.publish).toHaveBeenCalledTimes(1)
    const [sid, msg] = vi.mocked(messageBus.publish).mock.calls[0]
    expect(sid).toBe(SID_A)
    const payload = msg.payload as ServerMessage<'backgroundTask:updated'>['payload']
    expect(payload.sessionId).toBe(SID_A)
    // 分区断言：payload 只含 A 的任务，B 的条目不出现
    expect(payload.tasks).toHaveLength(1)
    expect(payload.tasks.every((t) => t.sessionId === SID_A)).toBe(true)

    // 反向：只 B 迁移 → 只 publish B
    vi.mocked(messageBus.publish).mockClear()
    writeRegistry([makeEntry(SID_B, { command: 'pnpm dev (B)', state: 'killing' })], SID_B)
    service.backgroundTasks.checkForChanges()
    expect(messageBus.publish).toHaveBeenCalledTimes(1)
    const [sidB, msgB] = vi.mocked(messageBus.publish).mock.calls[0]
    expect(sidB).toBe(SID_B)
    expect((msgB.payload as ServerMessage<'backgroundTask:updated'>['payload']).sessionId).toBe(SID_B)
  })
})

// ── D8③ session 销毁退订 ─────────────────────────────────────────

describe('removeSessionEntry watched 退订（D8③）', () => {
  it('销毁后该 sid 的 registry 变更不再广播（bus.clearSession 同汇聚点触发）', () => {
    vi.useFakeTimers()
    const { service, messageBus } = createSetup()
    writeRegistry([makeEntry(SID_A)], SID_A)
    service.backgroundTasks.markWatched(SID_A)

    service.removeSessionEntry(SID_A)
    expect(messageBus.clearSession).toHaveBeenCalledWith(SID_A)

    // 销毁后变更：watched 已移出，变更检测不广播
    writeRegistry([makeEntry(SID_A, { state: 'exited', exitCode: 0 })], SID_A)
    service.backgroundTasks.checkForChanges()
    const updatedCalls = vi.mocked(messageBus.publish).mock.calls.filter(([, m]) => m.type === 'backgroundTask:updated')
    expect(updatedCalls).toHaveLength(0)
  })
})

// ── D2 触发点②组合根接线（index.ts adapterFactory 第三参）────────

describe('事件钩子 → checkForChanges 接线（D2 触发点②）', () => {
  it('bash 工具结束事件 → 组合根闭包触发 checkForChanges → watched 变更广播', () => {
    vi.useFakeTimers()
    const { service, messageBus } = createSetup()
    writeRegistry([makeEntry(SID_A)], SID_A)
    service.backgroundTasks.markWatched(SID_A)

    // 复刻 index.ts createAdapter 第三参的闭包形态：事件旁路 → 端口 checkForChanges
    // （回调不消费 sid——checkForChanges 对整个 watched 集合跑检测，D2 定向性豁免语义）
    const checkForChangesSpy = vi.spyOn(service.backgroundTasks, 'checkForChanges')
    const onBackgroundTaskActivity = (_sid: string) => service.backgroundTasks?.checkForChanges()

    // 真实 EventAdapter：attach 后注入 bash 工具结束事件（spawn 路径旁路触发源）
    const adapter = new EventAdapter(SID_A, vi.fn(), onBackgroundTaskActivity)
    let listener: (event: unknown) => void = () => {}
    adapter.attach({ onEvent: (l) => { listener = l as typeof listener; return () => {} } })

    // 非旁路事件不触发；bash 工具结束触发恰一次
    listener({ type: 'agent_start' })
    expect(checkForChangesSpy).not.toHaveBeenCalled()
    listener({ type: 'tool_execution_end', toolCallId: 'tc-1', toolName: 'bash', result: { content: [] }, isError: false })
    expect(checkForChangesSpy).toHaveBeenCalledTimes(1)

    // 端到端：registry 变更落盘后事件触发 → 变更检测经共享 last-seen 判定 → 广播发出
    writeRegistry([makeEntry(SID_A, { state: 'exited', exitCode: 0 })], SID_A)
    listener({ type: 'tool_execution_end', toolCallId: 'tc-2', toolName: 'bash', result: { content: [] }, isError: false })
    const updatedCalls = vi.mocked(messageBus.publish).mock.calls.filter(([, m]) => m.type === 'backgroundTask:updated')
    expect(updatedCalls).toHaveLength(1)
    expect(updatedCalls[0][0]).toBe(SID_A)
  })
})
})

// ======================================================================
// 增量覆盖补强（Gate-1.6）：创建期 origin 一次写死的硬失败语义（PR-R2-2）
// ======================================================================

describe('SessionLifecycle — 创建期 origin 写失败收尸（PR-R2-2 硬失败）', () => {
  it('显式 origin 非法（handoff 空 sourceSessionId）→ 写 sidecar 抛错 → safeDestroy + 原样上抛', async () => {
    const { SessionLifecycle } = await import('../session-lifecycle.js')
    const workspaceService = { record: vi.fn(), list: vi.fn().mockReturnValue([]) }
    const mockClient = {
      getState: vi.fn().mockResolvedValue({ sessionId: 's-origin-fail', sessionFile: join(tmpdir(), 'taiji-sl-p8-origin.jsonl') }),
      onEvent: vi.fn().mockReturnValue(() => {}),
    }
    const svc = {
      getExtensionPaths: vi.fn().mockResolvedValue([]),
      getSkillPaths: vi.fn().mockReturnValue([]),
      getReplaceSystemPrompt: vi.fn(() => undefined),
      initializeManagedSession: vi.fn(),
      toSummary: vi.fn(),
      notifySessionCreated: vi.fn(),
    }
    const pm = {
      createSession: vi.fn().mockResolvedValue(mockClient),
      destroySession: vi.fn().mockResolvedValue(undefined),
      rekey: vi.fn(),
    }
    const configStore = { getDefaultModel: vi.fn().mockReturnValue({ provider: 'p', modelId: 'm' }) }
    const sessionStore = { refreshAll: vi.fn() }
    const lifecycle = new SessionLifecycle(
      svc as unknown as ConstructorParameters<typeof SessionLifecycle>[0],
      pm as unknown as ConstructorParameters<typeof SessionLifecycle>[1],
      configStore as unknown as ConstructorParameters<typeof SessionLifecycle>[2],
      sessionStore as unknown as ConstructorParameters<typeof SessionLifecycle>[3],
      workspaceService as unknown as ConstructorParameters<typeof SessionLifecycle>[4],
      {
        adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }),
        getMessageBus: () => null,
        outboxStore: memOutboxStore(),
        broadcastGlobal: () => {},
      } as ConstructorParameters<typeof SessionLifecycle>[5],
    )
    // handoff 空 sourceSessionId：createOriginOf 直通显式 origin → persistCreatedOrigin
    // 写前 codec 校验抛 invalidOriginMetaError → persistCreateOriginSafely catch →
    // safeDestroy（进程收尸）+ 原样上抛（不落半创建态）
    await expect(lifecycle.create(tmpdir(), 'test', { origin: { kind: 'handoff', sourceSessionId: '' } }))
      .rejects.toThrow(/origin is invalid/)
    // 收尸：pi 进程已销毁、会话未登记
    expect(pm.destroySession).toHaveBeenCalled()
    expect(svc.initializeManagedSession).not.toHaveBeenCalled()
    expect(workspaceService.record).not.toHaveBeenCalled()
  })
})
