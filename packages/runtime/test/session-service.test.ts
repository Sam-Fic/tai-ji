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
import type { SyncOutboxStorage } from '../src/services/session/outbox-store.js'
import { createEmptyOutboxState, type OutboxState } from '@zhushanwen/session-delivery'

/** 有状态内存 outbox store 替身（SessionDeliveryDeps 必需项；save 后 load 回读同态）。 */
function memOutboxStore(): SyncOutboxStorage {
  const states = new Map<string, OutboxState>()
  return {
    load: (sid) => states.get(sid) ?? createEmptyOutboxState(),
    save: (sid, state) => {
      states.set(sid, state)
    },
  }
}

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { SESSION_NOT_FOUND } from '../src/utils/errors.js'
import type { Mock, MockInstance } from 'vitest'
import { tmpdir, homedir } from 'node:os'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import type { IGitInfoReader } from '../src/services/ports/git-info.js'

import type {
  IMessageBroker,
  IEventAdapter,
  IExtensionService,
} from '../src/interfaces.js'
import type { IMessageBus } from '../src/services/message-bus/message-bus.js'
import type { IProcessManager, IPiEngine, PiEventListener } from '../src/services/ports/pi-engine.js'
import type { SessionSummary, SessionGroup, Message, ServerMessage, ProviderId, SegmentsMetadataEntry, SegmentsMetadataFile } from '@taiji/shared'
import { decodeNewlineEscapes } from '@taiji/shared'
import { getAttachmentsDir } from '@taiji/shared/paths'
import { getSubagentMessageResultsDir } from '@zhushanwen/subagent-core'
import { getConfigDir } from '../src/infra/pi/pi-paths.js'
// 索引窗口读模型（turn-boundary-index）：getHistory 用例直 import infra 同源扫描器装配
// （services 层禁 value import infra 实装，测试侧同源装配是 port 注释钦定的恢复动作，
// turn-index-store.ts scanner fail-fast 提示语同款）
import { scanTurnBoundariesForward, verifyTurnBoundaries } from '../src/infra/pi/turn-index-scanner.js'
import type { ITurnIndexScanner } from '../src/services/ports/turn-index-scanner.js'
import { flushDelivery } from './helpers/flush-delivery.js'

// ── vi.hoisted：在 vi.mock 工厂执行前就绪的 mock 句柄 ───────────────

/** scanPiSessions mock 的行形状（pushScannedSession helper 与 hoisted 声明共用）。 */
interface MockScannedSession {
  id: string
  filePath: string
  cwd: string
  name: string | null
  lastModified: number
  timestamp: string
  size: number
  outcome: 'done' | 'error' | 'stopped' | null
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

const { mockScannedSessions } = mocks

// pi-config-bridge 已拆分：session 函数迁入 session-file-utils，model/settings 函数
// 归 pi-provider-store，配置目录归 pi-paths。按 session-store/pi-config-store 的实际
// import 来源分别 mock 各符号（其余实现保留原模块，importOriginal）。
vi.mock('../src/infra/pi/session-file-utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/infra/pi/session-file-utils.js')>()
  return {
    ...actual,
    scanPiSessions: () => mockScannedSessions,
  }
})
vi.mock('../src/infra/pi/pi-provider-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/infra/pi/pi-provider-store.js')>()
  return {
    ...actual,
    refreshAll: mocks.refreshAllMock,
    getDefaultModel: () => mocks.defaultModel.value,
    getSkillPaths: () => [],
    readModels: () => ({ providers: {} }),
    readSettings: () => ({}),
  }
})
/** 结果回执通道（subagent-composer 2026-10-18）读侧的 getPiAgentDir 重定向目标
 * （hoisted：vi.mock 工厂内引用；缺省维持原静态值，回执用例临时切 tmpdir 代理目录）。 */
const piAgentDirRef = vi.hoisted(() => ({ dir: '/mock/taiji/agent' }))

vi.mock('../src/infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/infra/pi/pi-paths.js')>()
  return {
    ...actual,
    getPiAgentDir: () => piAgentDirRef.dir,
  }
})

vi.mock('../src/infra/system/trash.js', () => ({ trash: mocks.trashMock }))
vi.mock('../src/infra/pi/message-converter.js', () => ({ convertPiHistory: mocks.convertPiHistoryMock }))
// importOriginal 形态（非整模块替换）：history-reader 索引窗口编排消费 session-history 的
// 转换复用出口（convertWindowEntries / filterObjectEntries / activePathEntriesOf）与尾读
// 兼容链（tailReadHistory）——这些走实装（真转换 + 真文件读，与 history-bundle 索引用例
// 同范式）；仅隔离 IO 包装（session-子代理的 fork 定位链消费 getHistoryFromFilePath）。
// getHistoryFromFile / getHistoryTailFromFile 已随全量通路退役（session-history.ts 无此
// 导出），不再提供。
vi.mock('../src/infra/pi/entry-tree-builder.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/infra/pi/entry-tree-builder.js')>()
  return {
    ...actual,
    rebuildHistoryFromEntries: mocks.rebuildHistoryFromEntriesMock,
  }
})
vi.mock('../src/services/session-history.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/session-history.js')>()
  return {
    ...actual,
    getHistoryFromFilePath: mocks.getHistoryFromFilePathMock,
  }
})

// [session-cold-switch-perf §3.3-2] restoreSession 经 acquireRestoreClient 消费预热槽：
// 槽空回退现状 spawn 链时会「顺带补位」——补位 spawn 经同一构造链再调一次 pm.createSession
//（后台 fire-and-forget），会吃掉 stubNextCreatedClient 的 mockResolvedValueOnce 槽位并
// 使 spawn 计数 +1。本文件钉的是 restore 主链语义；槽本体（三道检查/补位/让位）由
// src/__tests__/session-lifecycle-restore-seeding.test.ts（warmup-pi-slot 节）覆盖，此处 mock 为恒空槽（take 恒 empty、零补位）。
vi.mock('../src/services/session/warmup-pi-slot.js', () => {
  return {
    WARMUP_SLOT_SESSION_ID: 'warmup-pi-slot',
    WarmupPiSlot: class {
      take(): { kind: 'empty' } { return { kind: 'empty' } }
      warm(): void {}
    },
  }
})

// ── Mock 之后再 import 被测对象 ─────────────────────────────────────

import { SessionService } from '../src/services/session/session-service.js'
import { applySessionOccupancyTransition } from '../src/services/session/event-interpreter.js'
import {
  createSessionDeliveryRegistry,
} from '../src/services/session/session-delivery-registry.js'
import { encodeDirectiveText } from '../src/services/session/session-records.js'
import { PiConfigStore } from '../src/infra/pi/pi-config-store.js'
import { PiSessionStore } from '../src/infra/pi/session-store.js'

// ── Mock client / 依赖工厂 ─────────────────────────────────────────

// sendCommand 的完整签名（与 IPiEngine.sendCommand 对齐），复用于多处 mock。
type SendCommandFn = (type: string, params?: Record<string, unknown>, timeout?: number) => Promise<unknown>

/**
 * IPiEngine 的最小可断言 mock。
 * 每个方法用 MockInstance<具体签名>，保证 MockClient 可结构赋给 IPiEngine，
 * 同时允许测试直接访问 client.xxx.mock.calls。
 */
interface MockClient {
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
          sessionId: piSid, sessionFile: `/fake/${piSid}.jsonl`,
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

  // WorkspaceService 桩：子代理 no-op，list 返空（W2 构造注入）。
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
        sessionId: piSid, sessionFile: opts.sessionFile ?? `/fake/${piSid}.jsonl`,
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
        opts.sessionFile ?? `/fake/${piSid}.jsonl`, undefined, undefined, undefined, undefined, undefined, 'btw',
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
 * workspace 桩与 createSetup 同形（子代理 no-op / list 空）。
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
      const { id, client } = await setup.seedSession({ sessionFile: '/fake/x.jsonl' })
      await setup.service.renameSession(id, 'new name')
      // W1 接口契约：活跃分支唯一写入口 = setSessionName RPC（seedSession 的 create 显式
      // label 也走同一 RPC，故断言最后一次调用是 rename 的新名）
      expect(client.setSessionName).toHaveBeenLastCalledWith('new name')
      // 直写路径已随 W11 全删（persistSessionName 不存在），回归检查由 R1 检查承担
      expect(mocks.refreshAllMock).toHaveBeenCalled()
      expect(setup.service.getSummary(id)?.label).toBe('new name')
    })

    it('active session：pi client 不可用（崩溃窗口）时 throw，不静默丢写', async () => {
      const { id } = await setup.seedSession({ sessionFile: '/fake/x.jsonl' })
      // 模拟 pi 崩溃：clientMap 移除该 session 的 client（pm.getClient 返回 undefined）
      setup.clientMap.delete(id)
      await expect(setup.service.renameSession(id, 'new name')).rejects.toThrow('pi process is not available')
      // 未持久化、内存 label 也未变（先 RPC 后改内存，失败保留旧名可重试）
      expect(setup.service.getSummary(id)?.label).toBe('seed')
    })

    it('non-active session：短命 pi 附着后 set_session_name RPC（W11：直写全删）', async () => {
      pushScannedSession({ id: 'scan-ren', filePath: '/fake/scan-ren.jsonl', cwd: tmpdir() })
      const ephemeral = makeMockClient()
      vi.mocked(setup.pm.withEphemeralPi).mockImplementationOnce(async (_f, fn) =>
        fn(ephemeral as unknown as IPiEngine))
      await setup.service.renameSession('scan-ren', 'renamed')
      // 非活跃分支经短命 pi 附着目标文件后 RPC（taiji 不再直写 session JSONL）
      expect(setup.pm.withEphemeralPi).toHaveBeenCalledWith('/fake/scan-ren.jsonl', expect.any(Function))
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
      pushScannedSession({ id: 'persist-2', filePath: '/fake/p2.jsonl', cwd: tmpdir() })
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
      pushScannedSession({ id: 'a', filePath: '/fake/a.jsonl', cwd: '/proj', lastModified: 1, timestamp: '' })
      pushScannedSession({ id: 'b', filePath: '/fake/b.jsonl', cwd: '/proj', lastModified: 2, timestamp: '' })
      pushScannedSession({ id: 'c', filePath: '/fake/c.jsonl', cwd: '/other', lastModified: 3, timestamp: '' })
      const groups = setup.service.listPersistedSessions() as SessionGroup[]
      const projGroup = groups.find(g => g.cwd === '/proj')
      expect(projGroup?.sessions.map(s => s.id).sort()).toEqual(['a', 'b'])
      expect(groups.find(g => g.cwd === '/other')?.sessions.length).toBe(1)
    })

    it('includes active sessions and excludes their duplicate file entries', async () => {
      const { id } = await setup.seedSession({ sessionFile: '/fake/dup.jsonl', cwd: tmpdir() })
      pushScannedSession({ id, filePath: '/fake/dup.jsonl', cwd: tmpdir(), lastModified: 1, timestamp: '' })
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

  describe('workflowAction + subagentAction（扩展 slash command 转发）', () => {
    it('workflowAction 转发 /workflows <action> <runId> 到 pi prompt', async () => {
      const { id, client } = await setup.seedSession()
      vi.mocked(client.prompt).mockClear()
      await setup.service.workflowAction(id, 'abort', 'wf-run-1')
      expect(client.prompt).toHaveBeenCalledWith('/workflows abort wf-run-1')
    })

    it('workflowAction session 不活跃 → throw', async () => {
      await expect(setup.service.workflowAction('ghost', 'abort', 'wf-x')).rejects.toThrow('not active')
    })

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
        sessionId: piSid, sessionFile: `/fake/${piSid}.jsonl`,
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
