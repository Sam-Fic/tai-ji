/** @real-impl src/infra/pi/find-pi-executable.ts, src/infra/pi/message-converter.ts, src/infra/pi/pi-config-store.ts, src/infra/pi/pi-paths.ts, src/infra/pi/pi-provider-store.ts, src/infra/pi/pi-settings-store.ts, src/infra/pi/process-manager.ts, src/infra/pi/rpc-client.ts, src/infra/pi/session-file-utils.ts, src/infra/pi/session-store.ts, src/infra/pi/turn-index-scanner.ts, src/interfaces.ts, src/services/archive/archive-service.ts, src/services/auth/auth-storage.ts, src/services/auth/provider-credential-resolver.ts, src/services/config-service.ts, src/services/message-bus/message-bus.ts, src/services/plugin-service/api/agent-api.ts, src/services/plugin-service/api/commands-api.ts, src/services/plugin-service/api/config-api.ts, src/services/plugin-service/api/notify-api.ts, src/services/plugin-service/api/session-api.ts, src/services/plugin-service/api/session-data-api.ts, src/services/plugin-service/api/storage-api.ts, src/services/plugin-service/api/ui-api.ts, src/services/plugin-service/api/views-api.ts, src/services/plugin-service/api/workspace-api.ts, src/services/plugin-service/hook-api.ts, src/services/plugin-service/plugin-bootstrap.ts, src/services/plugin-service/plugin-host-actions.ts, src/services/plugin-service/plugin-rpc-server.ts, src/services/plugin-service/plugin-rpc-setup.ts, src/services/plugin-service/plugin-service.ts, src/services/plugin-service/plugin-types.ts, src/services/plugin-service/session-data-store.ts, src/services/plugin-service/tool-api.ts, src/services/plugin-service/validation.ts, src/services/ports/config.ts, src/services/ports/pi-engine.ts, src/services/ports/session.ts, src/services/reap-orphan-pi.ts, src/services/session/btw-service.ts, src/services/session/create-idempotency.ts, src/services/session/event-interpreter.ts, src/services/session/history-reader.ts, src/services/session/message-dispatcher.ts, src/services/session/session-fork.ts, src/services/session/session-internal.ts, src/services/session/session-lifecycle.ts, src/services/session/session-service.ts, src/services/session/turn-index-store.ts, src/services/session/types.ts, src/services/session/workflow-run-facts.ts, src/services/workspace/workspace-service.ts, src/transport/session-message-handler.ts, src/utils/jsonl.ts */
// 机械合并产物（跨目录合并，相对路径已重算）；源文件见各节横幅。
import { makeSessionLifecycleFixture, scannedEntry, trashMock } from '../../../../test/helpers/session-lifecycle-fixture.js'

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance, afterAll, beforeAll } from 'vitest'
import { mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join, basename } from 'node:path'
import { SessionService, type SubagentStreamStateSource } from '../session-service.js'
import { PiConfigStore } from '../../../infra/pi/pi-config-store.js'
import { PiSessionStore } from '../../../infra/pi/session-store.js'
import { SessionMessageHandler, type SessionHandlerContext } from '../../../transport/session-message-handler.js'
import type { IProcessManager, IPiEngine } from '../../ports/pi-engine.js'
import type { IExtensionService, ISessionService, IEventAdapter, IMessageBroker } from '../../../interfaces.js'
import type { WorkspaceService } from '../../workspace/workspace-service.js'
import { type ClientMessage, type SessionSummary, PLUGIN_NOTIFY_LIMITS, type SendPromptReason, ServerMessage, type ProviderId } from '@taiji/shared'
import { extractSessionName, extractSessionOutcome, parseSessionHeader } from '../../../infra/pi/session-file-utils.js'
import { deliverUiEventToPlugin, createPluginEventIdGenerator, openUrlInSystemBrowser, type UiEventDeliveryDeps } from '../../plugin-service/plugin-host-actions.js'
import { PLUGIN_UI_EVENT_NOTIFY } from '../../plugin-service/plugin-rpc-setup.js'
import type { IConfigStore } from '../../ports/config.js'
import type { ISessionStore } from '../../ports/session.js'
import { type ILifecycleSessionOps, ISessionRegisterDeps, type IDispatcherSessionOps } from '../session-internal.js'
import { SessionLifecycle, setMigrationGate } from '../session-lifecycle.js'
import { type IManagedSessionView, ScannedSession, type ForceQuitSource } from '../types.js'
import { READ_TAIL_BYTES, readTailEntries } from '../../../utils/jsonl.js'
import { PluginRpcServer, type WorkerPort } from '../../plugin-service/plugin-rpc-server.js'
import { registerCommandRpcHandlers, commandCompositeKey, COMMAND_RPC_METHODS, type CommandRegistration } from '../../plugin-service/api/commands-api.js'
import { SessionEventDispatch, SESSION_EVENT_METHODS, registerSessionRpcHandlers } from '../../plugin-service/api/session-api.js'
import { registerAgentRpcHandlers } from '../../plugin-service/api/agent-api.js'
import { registerConfigRpcHandlers } from '../../plugin-service/api/config-api.js'
import { registerStorageRpcHandlers } from '../../plugin-service/api/storage-api.js'
import { registerSessionDataRpcHandlers } from '../../plugin-service/api/session-data-api.js'
import { registerUiRpcHandlers } from '../../plugin-service/api/ui-api.js'
import { registerViewRpcHandlers } from '../../plugin-service/api/views-api.js'
import { registerWorkspaceRpcHandlers } from '../../plugin-service/api/workspace-api.js'
import { registerToolRpcHandlers } from '../../plugin-service/tool-api.js'
import { registerHookRpcHandlers } from '../../plugin-service/hook-api.js'
import { NotifyRateLimiter, registerNotifyRpcHandler } from '../../plugin-service/api/notify-api.js'
import { asBoundedString, asSafeKey, asString } from '../../plugin-service/validation.js'
import type { SessionInfo } from '../../plugin-service/plugin-types.js'
import { PluginService } from '../../plugin-service/plugin-service.js'
import { createAgentAPI } from '../../plugin-service/plugin-bootstrap.js'
import { getSessionArtifactsDir, encodeCwd, getSessionHistoryIndexFile, getSessionStoreDir } from '@taiji/shared/paths'
import { CREATE_IDEMPOTENCY_MAX_ENTRIES, CreateIdempotencyRegistry } from '../create-idempotency.js'
import { RunLogWriter, currentExecutionOwner } from '@zhushanwen/subagent-core/workflow'
import { countRunningWorkflowRuns, hasRunningWorkflowRun, listBlockingWorkflowRuns, listRunningWorkflowRuns } from '../workflow-run-facts.js'
import { useTmpDataDir } from './helpers/btw-harness.js'
import { SessionHistoryReader } from '../history-reader.js'
import { convertPiHistory } from '../../../infra/pi/message-converter.js'
import { scanTurnBoundariesForward, verifyTurnBoundaries } from '../../../infra/pi/turn-index-scanner.js'
import { TurnIndexStore } from '../turn-index-store.js'
import { BtwService, type BtwLineRecord, type BtwServiceDeps } from '../btw-service.js'
import { ArchiveService, type ArchiveServiceDeps } from '../../archive/archive-service.js'
import { readModels, refreshModels, setModelsPath } from '../../../infra/pi/pi-provider-store.js'
import { readSettings, setSettingsPath } from '../../../infra/pi/pi-settings-store.js'
import { ProcessManager } from '../../../infra/pi/process-manager.js'
import { AuthStorage } from '../../auth/auth-storage.js'
import { ProviderCredentialResolver } from '../../auth/provider-credential-resolver.js'
import { ConfigService } from '../../config-service.js'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import { reapOrphanPiProcesses, type ReapOrphanOptions } from '../../reap-orphan-pi.js'
import { userStoppedGate } from '../event-interpreter.js'
import { MessageDispatcher } from '../message-dispatcher.js'
import { createForkedSessionFile } from '../../../services/session/session-fork.js'

// ── 合并的 pi-paths mock（源 A getPiAgentDir + 源 D getSessionsDir）──
vi.mock('../../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-paths.js')>()
  return {
    ...actual,
    getPiAgentDir: () => paths.agentDir || actual.getPiAgentDir(),
    getSessionsDir: () => sessionsDirMock.value === '/mock/not-yet-initialized' ? actual.getSessionsDir() : sessionsDirMock.value,
  }
})

// ── 合并的 node:child_process mock（源 B 用 mockExecFile；其余源取真实 execFile/execSync）──
const childProcessMock = vi.hoisted(() => ({ real: true }))
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    execFile: (...args: unknown[]) => {
      if (childProcessMock.real) return (actual.execFile as (...a: unknown[]) => unknown)(...args)
      return mockExecFile(...args)
    },
  }
})

// ── 合并的 session-fork mock（源 B 需 stub mockResolvedValue；源 D 需真实 fork——按节切换 impl）──
const sessionForkMock = vi.hoisted(() => ({ actual: null as null | ((...args: unknown[]) => unknown) }))
vi.mock('../../../services/session/session-fork.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../services/session/session-fork.js')>()
  sessionForkMock.actual = actual.createForkedSessionFile as unknown as (...args: unknown[]) => unknown
  return {
    ...actual,
    createForkedSessionFile: vi.fn(async () => ({ filePath: '', sessionId: 'fork-1' })),
  }
})
// ======================================================================
// ← src/services/session/__tests__/session-service-subagent-stream-state.test.ts
// ======================================================================


// pi-paths 动态指向 tmp（构造期 BackgroundTaskService 域读取，同 bg-task 测试的 mock 理由）。
const paths = vi.hoisted(() => ({ agentDir: '' }))

// ======================================================================
// ← test/test-extra1.test.ts
// ======================================================================


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← plugin-host-actions.test.ts
// ======================================================================

const mockExecFile = vi.fn()

// ======================================================================
// ← src/services/session/__tests__/session-lifecycle.test.ts
// ======================================================================


// 收殓 mock（真实现 spawnSync ps——测试红线禁真子进程；lifecycle scanned 分支的 cascade
// 与 archive fixture 的 deps 都会经此收殓，统一 mock 掉）
vi.mock('../background-task-reaper.js', () => ({
  reapSessionBackgroundTasks: vi.fn(async () => undefined),
}))


// tombstone 登记钉成可观测 spy（session-lifecycle 内 clearRemovedSessionDataForDelete
// 与 archive purge 步骤 2 都经此模块；真实实现在 session-data-store，此处只验时序）
const sessionDataStore = vi.hoisted(() => ({ calls: [] as string[] }))

vi.mock('../../plugin-service/session-data-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../plugin-service/session-data-store.js')>()
  return {
    ...actual,
    clearRemovedSessionData: vi.fn((sessionId: string) => {
      sessionDataStore.calls.push(`tombstone:${sessionId}`)
    }),
  }
})

// ======================================================================
// ← test/session-lifecycle-attach.test.ts
// ======================================================================

const sessionsDirMock = vi.hoisted(() => ({ value: '/mock/not-yet-initialized' }))



/** 当前作为 findScannedSession 数据源的 session 文件（beforeEach 重置）。 */
const currentSourceFile = vi.hoisted(() => ({ value: '' }))


// ======================================================================
// ← test-extra7.test.ts
// ======================================================================

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← test/kill-path-logging.test.ts
// ======================================================================

// ── process-manager 部分的模块级 mock（rpc-client fake + 阻断 execSync/探针 spawn）──

/** 捕获 createSession 注册的 client.onExit 回调（K8 触发入口）。 */
const exitCallbacksRegistry = vi.hoisted(() => ({
  callbacks: [] as Array<(code: number | null, stderr: string) => void>,
}))



vi.mock('../../../infra/pi/rpc-client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/rpc-client.js')>()
  class FakeRpcClient {
    exited = false
    constructor(_opts: unknown) {}
    async start(): Promise<void> {}
    onExit(cb: (code: number | null, stderr: string) => void): void {
      exitCallbacksRegistry.callbacks.push(cb)
    }
    async kill(): Promise<void> {}
    async switchSession(_path: string): Promise<void> {}
  }
  // 保留 actual：测试本体 import 的 RpcTimeoutError 等符号须来自真实模块
  return { ...actual, RpcClient: FakeRpcClient }
})



vi.mock('../../../infra/pi/find-pi-executable.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/find-pi-executable.js')>()
  return { ...actual, findPiExecutable: vi.fn(() => '/fake/path/pi'), }
})



// ── K3 / K5：session-lifecycle（harness 同 session-lifecycle-attach.test.ts）──

const currentSourceFile_m2 = vi.hoisted(() => ({ value: '' }))

// ======================================================================
// ← src/services/session/__tests__/session-service-subagent-stream-state.test.ts
// ======================================================================
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-service-subagent-stream-state', () => {
beforeEach(() => {
  childProcessMock.real = true
})
/**
 * session.getSubagentStreamState RPC handler 测试（B2 subagent-stream-chunk §4.1，
 * u-runtime-rpc）：
 *
 * - 注册点：SessionMessageHandler routes 认领 session.getSubagentStreamState
 * - found true 分支：进行中子代理 → reply 原样透传 tee 三元组（found/msgSeq/lastDeltaSeq/lines）
 * - record 路由：record-a / record-b 交替请求各自返回，非本 record 请求不串；
 *   跨 sessionId 请求（subagentId 在管但归属不一致）→ found:false
 * - found false 分支：未知子代理（无在管 tee）→ 缺省形态 0/0/[]；
 *   已定稿子代理（source 报 found:false）→ 原样透传；
 *   数据源未注入（存量测试构造形态）→ found:false 且不抛
 *
 * 装置：真实 SessionService（桩集仿 session-service-background-task.test.ts createSetup
 * 最小集，构造期零 fs 触点）+ 真实 SessionMessageHandler 直调 handleSessionMessage
 * （mockContext 范式仿 transport/__tests__/session-message-handler-workflow-viz.test.ts）。
 * 数据源以假 source 替身注入（复刻组合根 index.ts 的闭包形态——control server 句柄归
 * 组合根，tee 存在性路由在 control server / subagent-tee 单测范围，此处覆盖 service/handler
 * 链的路由与分支语义）。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/session-service-subagent-stream-state.test.ts
 */


// ── fixtures ──────────────────────────────────────────────────────

const SID = 'sess-main'
const OTHER_SID = 'sess-other'

/** record-a：进行中、多行累积全文（found true 分支的代表性三元组）。 */
const STATE_A = { found: true, msgSeq: 1, lastDeltaSeq: 4, lines: ['# Title', 'body line', ''] }
/** record-b：另一 record 的进行中流（跨消息边界形态——msgSeq=2、零 delta）。 */
const STATE_B = { found: true, msgSeq: 2, lastDeltaSeq: -1, lines: [''] }
/** record-sealed：已定稿（tee 侧归一的 found false 形态，其余字段恒 0/0/[]）。 */
const STATE_SEALED = { found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] }

/** 假数据源：subagentId 路由 + sessionId 归属校验（复刻 registry 查询半的语义）。 */
const fakeSource: SubagentStreamStateSource = (sessionId, subagentId) => {
  if (sessionId !== SID) return undefined
  if (subagentId === 'rec-a') return STATE_A
  if (subagentId === 'rec-b') return STATE_B
  if (subagentId === 'rec-sealed') return STATE_SEALED
  return undefined
}

let agentDir: string

// ── SessionService 最小装置（桩集仿 session-service-background-task.test.ts）──

function createService(): SessionService {
  return new SessionService(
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
    undefined,
  )
}

// ── SessionMessageHandler 装置（mockContext 范式仿 workflow-viz 测试）──

function mockWs() {
  return { send: vi.fn(), readyState: 1 } as unknown as import('ws').WebSocket
}

function mockContext(sessionService: ISessionService): SessionHandlerContext {
  return {
    send: vi.fn(),
    sendError: vi.fn(),
    reply: vi.fn(),
    sessionService,
    nextPushId: vi.fn(() => 'push-1'),
    notifySessionChanged: vi.fn(),
    notifySessionRemoved: vi.fn(),
    notifySessionsRemoved: vi.fn(),
    broadcast: vi.fn(),
    invalidatePendingUiRequests: vi.fn(),
  }
}

function streamStateMsg(sessionId: string, subagentId: string, id = 'msg-1'): ClientMessage {
  return { type: 'session.getSubagentStreamState', payload: { sessionId, subagentId }, id } as unknown as ClientMessage
}

/** 经真实 handler 分发并取回 reply 的第四参（payload）。 */
async function replyPayloadOf(ctx: SessionHandlerContext, handler: SessionMessageHandler, sessionId: string, subagentId: string, id?: string): Promise<unknown> {
  const ws = mockWs()
  await handler.handleSessionMessage(streamStateMsg(sessionId, subagentId, id), ws)
  expect(ctx.sendError).not.toHaveBeenCalled()
  const calls = vi.mocked(ctx.reply).mock.calls
  const last = calls[calls.length - 1]
  expect(last[0]).toBe(ws)
  expect(last[1]).toBe(id ?? 'msg-1')
  expect(last[2]).toBe('session.getSubagentStreamState')
  return last[3]
}

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), 'stream-state-rpc-'))
  paths.agentDir = agentDir
  // 构造期 backgroundTasks 域启动 mtime 轮询 interval——fake timers 拦截（同 bg-task 测试）
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

// ── 注册点 ────────────────────────────────────────────────────────

describe('SessionMessageHandler.handles（subagent-stream-state 域）', () => {
  it('认领 session.getSubagentStreamState', () => {
    const handler = new SessionMessageHandler(mockContext(createService()))
    expect(handler.handles).toContain('session.getSubagentStreamState')
  })
})

// ── found true 分支 + 子代理路由 ─────────────────────────────────

describe('session.getSubagentStreamState：found true 与子代理路由', () => {
  it('进行中子代理 → tee 三元组原样透传（found true 分支）', async () => {
    const service = createService()
    service.setSubagentStreamStateSource(fakeSource)
    const ctx = mockContext(service)
    const handler = new SessionMessageHandler(ctx)

    const payload = await replyPayloadOf(ctx, handler, SID, 'rec-a')
    expect(payload).toEqual(STATE_A)
  })

  it('record-a / record-b 交替请求各自返回（非本子代理请求不串）', async () => {
    const service = createService()
    service.setSubagentStreamStateSource(fakeSource)
    const ctx = mockContext(service)
    const handler = new SessionMessageHandler(ctx)

    const first = await replyPayloadOf(ctx, handler, SID, 'rec-a', 'm1')
    expect(first).toEqual(STATE_A)
    const second = await replyPayloadOf(ctx, handler, SID, 'rec-b', 'm2')
    expect(second).toEqual(STATE_B)
    const third = await replyPayloadOf(ctx, handler, SID, 'rec-a', 'm3')
    expect(third).toEqual(STATE_A)
    expect(third).not.toEqual(STATE_B)
  })

  it('跨 sessionId 请求（subagentId 在管但归属不一致）→ found:false（不串到别的 session）', async () => {
    const service = createService()
    service.setSubagentStreamStateSource(fakeSource)
    const ctx = mockContext(service)
    const handler = new SessionMessageHandler(ctx)

    const payload = await replyPayloadOf(ctx, handler, OTHER_SID, 'rec-a')
    expect(payload).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
  })
})

// ── found false 分支 ──────────────────────────────────────────────

describe('session.getSubagentStreamState：found false', () => {
  it('未知子代理（无在管 tee，source undefined）→ 缺省形态 0/0/[]', async () => {
    const service = createService()
    service.setSubagentStreamStateSource(fakeSource)
    const ctx = mockContext(service)
    const handler = new SessionMessageHandler(ctx)

    const payload = await replyPayloadOf(ctx, handler, SID, 'rec-unknown')
    expect(payload).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
  })

  it('已定稿子代理（source 报 found:false）→ 原样透传不加工', async () => {
    const service = createService()
    service.setSubagentStreamStateSource(fakeSource)
    const ctx = mockContext(service)
    const handler = new SessionMessageHandler(ctx)

    const payload = await replyPayloadOf(ctx, handler, SID, 'rec-sealed')
    expect(payload).toEqual(STATE_SEALED)
  })

  it('数据源未注入（存量测试构造形态）→ found:false 且不抛', async () => {
    const service = createService()
    const ctx = mockContext(service)
    const handler = new SessionMessageHandler(ctx)

    const payload = await replyPayloadOf(ctx, handler, SID, 'rec-a')
    expect(payload).toEqual({ found: false, msgSeq: 0, lastDeltaSeq: 0, lines: [] })
  })
})
afterEach(() => {
  paths.agentDir = ''
})
})

// ======================================================================
// ← test/test-extra1.test.ts
// ======================================================================
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('test-extra1', () => {
beforeEach(() => {
  childProcessMock.real = false
  ;(createForkedSessionFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(async () => ({ filePath: '', sessionId: 'fork-1' }))
})

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('plugin-host-actions', () => {
describe('deliverUiEventToPlugin（D8 输入回传投递）', () => {
  let notify: UiEventDeliveryDeps['notify']
  let deps: UiEventDeliveryDeps

  beforeEach(() => {
    notify = vi.fn()
    deps = {
      getDescriptor: vi.fn(() => ({ pluginId: 'p1' } as never)),
      getWorkerHandle: vi.fn(() => ({ workerId: 'w-1' })),
      notify,
    }
  })

  it('插件不存在（已卸载/禁用）→ warn 丢弃，不触 notify', () => {
    deps.getDescriptor = vi.fn(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    deliverUiEventToPlugin(deps, 'p1', 'view', 'comp', 'change', 1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('plugin not found: p1'))
    expect(notify).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('worker 不可用 → warn 丢弃，不触 notify', () => {
    deps.getWorkerHandle = vi.fn(() => undefined)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    deliverUiEventToPlugin(deps, 'p1', 'view', 'comp', 'change', 1)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('worker not available: p1'))
    expect(notify).not.toHaveBeenCalled()
    warn.mockRestore()
  })

  it('正常路径 → notify(workerId, plugin.ui.event, { viewId, componentId, event, value })', () => {
    deliverUiEventToPlugin(deps, 'p1', 'view-1', 'comp-1', 'change', 'val')
    expect(deps.getDescriptor).toHaveBeenCalledWith('p1')
    expect(deps.getWorkerHandle).toHaveBeenCalledWith('p1')
    expect(notify).toHaveBeenCalledWith('w-1', PLUGIN_UI_EVENT_NOTIFY, {
      viewId: 'view-1',
      componentId: 'comp-1',
      event: 'change',
      value: 'val',
    })
  })
})
describe('createPluginEventIdGenerator（D9 广播 id）', () => {
  it('同实例单调递增，不同实例互不影响（无同毫秒碰撞）', () => {
    const gen = createPluginEventIdGenerator()
    expect(gen()).toBe('pe_1')
    expect(gen()).toBe('pe_2')
    expect(createPluginEventIdGenerator()()).toBe('pe_1')
  })
})
describe('openUrlInSystemBrowser（D9 宿主出口）', () => {
  beforeEach(() => {
    mockExecFile.mockReset()
  })

  it('execFile 数组参数直传（不经 shell）：平台命令 + [url]，env 走出站契约、10s 超时', () => {
    openUrlInSystemBrowser('https://example.com')
    expect(mockExecFile).toHaveBeenCalledTimes(1)
    const [command, args, opts, callback] = mockExecFile.mock.calls[0] as [string, string[], Record<string, unknown>, (e: Error | null) => void]
    expect(args).toEqual(['https://example.com'])
    expect(opts).toMatchObject({ timeout: 10_000 })
    expect(typeof callback).toBe('function')
    // 平台命令按当前进程平台取（darwin=open / win32=rundll32 / 其他=xdg-open）
    const expected = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32' : 'xdg-open'
    expect(command).toBe(expected)
  })

  it('fire-and-forget：execFile 失败仅 warn 留痕不抛', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    openUrlInSystemBrowser('https://example.com')
    const callback = mockExecFile.mock.calls[0][3] as (e: Error | null) => void
    expect(() => callback(new Error('spawn failed'))).not.toThrow()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('openExternal failed'), 'spawn failed')
    warn.mockRestore()
  })
})
});
// ── Mock 协作者 ────────────────────────────────────────────────────

/** lifecycle 实际消费的最小 client 形状（create 用 getState / fork 用 switchSession / 共用 setSessionName）。 */
interface MockClient { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
  getState: MockInstance<() => Promise<Record<string, unknown> | undefined>>
  switchSession: MockInstance<(sessionPath: string) => Promise<void>>
  setSessionName: MockInstance<(name: string) => Promise<unknown>>
}


function makeClient(overrides: Partial<MockClient> = {}): MockClient {
  return {
    getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>().mockResolvedValue({}),
    switchSession: vi.fn<(sessionPath: string) => Promise<void>>().mockResolvedValue(undefined),
    setSessionName: vi.fn<(name: string) => Promise<unknown>>().mockResolvedValue(undefined),
    ...overrides,
  }
}


/** 完整 IManagedSessionView 字面量（renameSession 会原地改 label，需真实对象）。 */
function makeSessionView(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
  return {
    id: 'sid-1',
    cwd: '/repo',
    label: '旧名',
    modelId: 'p/m',
    createdAt: 1,
    lastActiveAt: 1,
    tokenCount: 0,
    inputTokens: 0,
        bashRunToken: undefined,
    ...overrides,
  }
}


/** 测试装置：lifecycle + 各 mock 依赖 + 可手动挂载的 session/client Map。 */
function makeEnv() {
  // pm.getClient 的数据源（renameSession 活跃分支经 pm.getClient 查 client）
  const clientMap = new Map<string, MockClient>()
  // withEphemeralPi mock 交给 fn 的受控 client（断言组 4 断言其 RPC 调用）
  const ephemeralClient = makeClient()

  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => [] as string[]),
    getSkillPaths: vi.fn(() => [] as string[]),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    toSummary: vi.fn((s: IManagedSessionView): SessionSummary => ({
      id: s.id, label: s.label, cwd: s.cwd, status: 'active',
      lastActiveAt: 1,
    })),
    findScannedSession: vi.fn(() => undefined),
    fetchAndBroadcastContext: vi.fn(async () => {}),
    notifySessionCreated: vi.fn(),
    // S2 ISP 化：结构性满足 lifecycle 窄接口（10 方法 = 消费方实际用到的全部），无强转
    removeSessionEntry: vi.fn(),
    getActiveSummaries: vi.fn(() => []),
  }

  const pm = {
    createSession: vi.fn(async (id: string) => {
      const client = makeClient()
      clientMap.set(id, client)
      return client
    }),
    destroySession: vi.fn(async () => {}),
    getClient: vi.fn((id: string) => clientMap.get(id)),
    getSessionIdByClient: vi.fn(() => undefined),
    hasClient: vi.fn(() => false),
    rekey: vi.fn((oldId: string, newId: string) => {
      const c = clientMap.get(oldId)
      if (c) { clientMap.delete(oldId); clientMap.set(newId, c) }
    }),
    onSessionExit: vi.fn(() => {}),
    destroyAll: vi.fn(async () => {}),
    // W11：短命 pi 附着 mock——以受控 ephemeral client 执行 fn（可断言 RPC 调用）
    withEphemeralPi: vi.fn(async <T,>(_sessionFile: string, fn: (c: IPiEngine) => Promise<T>) =>
      fn(ephemeralClient as unknown as IPiEngine)),
  } as unknown as IProcessManager

  const configStore = {
    getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
  } as unknown as IConfigStore

  const sessionStore = {
    refreshAll: vi.fn(),
    invalidateScanCache: vi.fn(),
    persistPresetBinding: vi.fn(),
    persistProjectBinding: vi.fn(),
  } as unknown as ISessionStore

  const workspaceService = { record: vi.fn() } as unknown as WorkspaceService

  // S3 写点归位：注册走真 registerSession（svc.initializeManagedSession 已从接口移除），
  // 装配依赖注入 fake adapterFactory。
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }

  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)

  return {
    lifecycle, svc, pm, sessionStore, clientMap, ephemeralClient,
    /**
     * 手动挂载活跃 session + client（rename 用例直入活跃分支）。
     * S3 迁移：挂载从 svc.getSession stub 数据源随迁为真 registerSession（Map 所有者），
     * 返回注册记录供用例持有——renameSession 的内存 label 写发生在该对象上。
     */
    mountActive: async (id: string, client: MockClient, label = '旧名') => {
      clientMap.set(id, client)
      return lifecycle.registerSession(id, client as unknown as IPiEngine, '/repo', label)
    },
  }
}


type Env = ReturnType<typeof makeEnv>

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-lifecycle-rename', () => {
// ── Tests ─────────────────────────────────────────────────────────

describe('SessionLifecycle · W1 label 链路切 pi set_session_name RPC', () => {
  let env: Env
  let tmpDir: string
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    vi.clearAllMocks()
    setMigrationGate(Promise.resolve())
    env = makeEnv()
    tmpDir = mkdtempSync(join(tmpdir(), 'w1-rename-'))
    // RPC 降级路径的 console.error 静音（防噪 + 可断言）
    consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
    setMigrationGate(Promise.resolve())
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  // ── 断言组 1：活跃 rename 走 RPC ─────────────────────────────────
  describe('断言组 1：活跃 session rename → set_session_name RPC（不直写）', () => {
    it('活跃 rename 调 client.setSessionName(newName)，不再调 persistSessionName', async () => {
      const client = makeClient()
      const session = await env.mountActive('sid-1', client, '旧名')

      await env.lifecycle.renameSession('sid-1', '重构计划')

      expect(client.setSessionName).toHaveBeenCalledTimes(1)
      expect(client.setSessionName).toHaveBeenCalledWith('重构计划')
      // 直写路径已随 W11 全删（persistSessionName 不存在），回归检查由 R1 承担
      // 内存 label 更新（label 只有内存态一份数据——label 实例已撤销，PR #185 MF1）
      expect(session.label).toBe('重构计划')
      // 列表缓存失效仍触发（侧栏立即显示新名）
      expect(env.sessionStore.invalidateScanCache).toHaveBeenCalled()
      expect(env.sessionStore.refreshAll).toHaveBeenCalled()
    })

    it('pi client 不可用（崩溃窗口）→ throw，不静默丢写、内存保留旧名', async () => {
      // S3 迁移：真 registerSession 注册（不挂 client：pm.getClient 返回 undefined）
      const session = await env.lifecycle.registerSession('sid-2', {} as unknown as IPiEngine, '/repo', '旧名')

      await expect(env.lifecycle.renameSession('sid-2', '新名')).rejects.toThrow('pi process is not available')

      // 先 RPC 后改内存：失败时旧名保留可重试
      expect(session.label).toBe('旧名')
    })

    it('RPC 失败（success:false / 超时 reject）→ throw 给上层 toast，内存保留旧名', async () => {
      const client = makeClient({
        setSessionName: vi.fn<(name: string) => Promise<unknown>>()
          .mockRejectedValue(new Error('RPC command "set_session_name" failed')),
      })
      const session = await env.mountActive('sid-3', client, '旧名')

      await expect(env.lifecycle.renameSession('sid-3', '新名')).rejects.toThrow('set_session_name')

      expect(session.label).toBe('旧名')
    })
  })

  // ── 断言组 2：create / fork 语义性 label 走 RPC（A' 分流）────────────
  describe('断言组 2：create / forkSession 语义性 label → set_session_name RPC（A\'）', () => {
    it("create(派生预览名，默认无 persistLabel) → setSessionName 不被调（A' display-only，防覆盖检查恢复）", async () => {
      const client = makeClient({
        getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>()
          .mockResolvedValue({ sessionId: 'pi-1', sessionFile: join(tmpDir, 'pi-1.jsonl') }),
      })
      vi.mocked(env.pm.createSession).mockResolvedValueOnce(client as unknown as IPiEngine)

      await env.lifecycle.create(tmpDir, '修复登录bu…')

      // A'（2026-08-24）：前端派生预览名不持久化——pi 内存 sessionName 保持空，
      // pi-session 改名子扩展防覆盖检查照常通过（W1 曾持久化预览名致 auto-rename 全量失效）
      // mock.calls 空数组结构断言：连调用参数维度一并锁（零调用且无半写形态）
      expect(client.setSessionName.mock.calls).toEqual([])
    })

    it('create(语义性 label + persistLabel=true) → client 就绪后调 setSessionName(label)', async () => {
      const client = makeClient({
        getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>()
          .mockResolvedValue({ sessionId: 'pi-1', sessionFile: join(tmpDir, 'pi-1.jsonl') }),
      })
      vi.mocked(env.pm.createSession).mockResolvedValueOnce(client as unknown as IPiEngine)

      await env.lifecycle.create(tmpDir, 'handoff from src', { persistLabel: true })

      expect(client.setSessionName).toHaveBeenCalledTimes(1)
      expect(client.setSessionName).toHaveBeenCalledWith('handoff from src')
    })

    it('create 语义性 label 的 RPC 失败不阻断 create（summary 正常返回 + console.error 上报）', async () => {
      const client = makeClient({
        getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>()
          .mockResolvedValue({ sessionId: 'pi-2', sessionFile: join(tmpDir, 'pi-2.jsonl') }),
        setSessionName: vi.fn<(name: string) => Promise<unknown>>()
          .mockRejectedValue(new Error('RPC command "set_session_name" timed out')),
      })
      vi.mocked(env.pm.createSession).mockResolvedValueOnce(client as unknown as IPiEngine)

      const summary = await env.lifecycle.create(tmpDir, 'handoff from src', { persistLabel: true })

      // 不阻断：session 正常创建，label 留内存显示
      expect(summary.id).toBe('pi-2')
      expect(summary.label).toBe('handoff from src')
      // 上报失败（恢复动作 = 手动 rename 重试）
      expect(consoleErrorSpy).toHaveBeenCalled()
    })

    it('forkSession(显式 label) → switchSession 成功后调 setSessionName(label)', async () => {
      const sourceFile = join(tmpDir, 'src.jsonl')
      writeFileSync(sourceFile, '{"type":"session","id":"src-1"}\n')
      const forkedFile = join(tmpDir, 'fork-1.jsonl')
      writeFileSync(forkedFile, '{"type":"session","id":"fork-1"}\n')

      vi.mocked(env.svc.findScannedSession).mockReturnValue({
        id: 'src-1', filePath: sourceFile, cwd: tmpDir, name: 'src',
        lastModified: Date.now(), timestamp: new Date().toISOString(), size: 0, outcome: null,
        origin: { kind: 'direct' }, originSource: 'meta',
      })
      const { createForkedSessionFile } = await import('../session-fork.js')
      vi.mocked(createForkedSessionFile).mockResolvedValue({ filePath: forkedFile, sessionId: 'fork-1', sourceFilePath: sourceFile })

      const client = makeClient()
      vi.mocked(env.pm.createSession).mockResolvedValueOnce(client as unknown as IPiEngine)

      await env.lifecycle.forkSession('src-1', 'e1', true, 'fork 显式名')

      expect(client.setSessionName).toHaveBeenCalledTimes(1)
      expect(client.setSessionName).toHaveBeenCalledWith('fork 显式名')
    })
  })

  // ── 断言组 3：派生 label 不触发 RPC ──────────────────────────────
  describe('断言组 3：派生 label（basename(cwd)）不触发 RPC、不持久化', () => {
    it('create 不传 label → 显示用 basename(cwd)，不调 setSessionName、不直写', async () => {
      const client = makeClient({
        getState: vi.fn<() => Promise<Record<string, unknown> | undefined>>()
          .mockResolvedValue({ sessionId: 'pi-3', sessionFile: join(tmpDir, 'pi-3.jsonl') }),
      })
      vi.mocked(env.pm.createSession).mockResolvedValueOnce(client as unknown as IPiEngine)

      await env.lifecycle.create(tmpDir)

      // 派生值仅作显示（registerSession 把 basename 落进内存 session.label），不进任何持久化路径。
      // S3 迁移：断言观察点从 svc.initializeManagedSession 传参随迁为真 registerSession 的
      // 注册结果（Map 记录字段），断言语义不变。
      const session = env.lifecycle.get('pi-3')
      expect(session?.cwd).toBe(tmpDir)
      expect(session?.label).toBe(basename(tmpDir))
      expect(session?.sessionFilePath).toBe(join(tmpDir, 'pi-3.jsonl'))
      // mock.calls 空数组结构断言（同上组 2 create 形态）
      expect(client.setSessionName.mock.calls).toEqual([])
    })

    it('forkSession 不传 label → 同样不调 setSessionName', async () => {
      const sourceFile = join(tmpDir, 'src2.jsonl')
      writeFileSync(sourceFile, '{"type":"session","id":"src-2"}\n')
      const forkedFile = join(tmpDir, 'fork-2.jsonl')
      writeFileSync(forkedFile, '{"type":"session","id":"fork-2"}\n')

      vi.mocked(env.svc.findScannedSession).mockReturnValue({
        id: 'src-2', filePath: sourceFile, cwd: tmpDir, name: 'src',
        lastModified: Date.now(), timestamp: new Date().toISOString(), size: 0, outcome: null,
        origin: { kind: 'direct' }, originSource: 'meta',
      })
      const { createForkedSessionFile } = await import('../session-fork.js')
      vi.mocked(createForkedSessionFile).mockResolvedValue({ filePath: forkedFile, sessionId: 'fork-2', sourceFilePath: sourceFile })

      const client = makeClient()
      vi.mocked(env.pm.createSession).mockResolvedValueOnce(client as unknown as IPiEngine)

      await env.lifecycle.forkSession('src-2', 'e1', true)

      // mock.calls 空数组结构断言：fork 派生 label（同 create）不进持久化通道，连参数维度一并锁
      expect(client.setSessionName.mock.calls).toEqual([])
    })
  })

  // ── 断言组 4：非活跃分支切短命 pi（W11）───────────────────────────
  describe('断言组 4：非活跃 rename → withEphemeralPi 附着 + set_session_name RPC（W11）', () => {
    it('非活跃 rename → withEphemeralPi(filePath, fn)，fn 内 setSessionName(newName)', async () => {
      const file = join(tmpDir, 'inactive.jsonl')
      writeFileSync(file, '{"type":"session","id":"scan-1"}\n')
      vi.mocked(env.svc.findScannedSession).mockReturnValue({
        id: 'scan-1', filePath: file, cwd: tmpDir, name: null,
        lastModified: Date.now(), timestamp: new Date().toISOString(), size: 0, outcome: null,
        origin: { kind: 'direct' }, originSource: 'meta',
      })

      await env.lifecycle.renameSession('scan-1', '短命 pi 改名')

      // 附着目标文件（短命 pi spawn → switchSession(file) → RPC → kill 由 pm 负责）
      expect(env.pm.withEphemeralPi).toHaveBeenCalledTimes(1)
      expect(env.pm.withEphemeralPi).toHaveBeenCalledWith(file, expect.any(Function))
      // fn 内经附着的 client 调 set_session_name（session JSONL 由 pi 写）
      expect(env.ephemeralClient.setSessionName).toHaveBeenCalledTimes(1)
      expect(env.ephemeralClient.setSessionName).toHaveBeenCalledWith('短命 pi 改名')
      expect(env.sessionStore.invalidateScanCache).toHaveBeenCalled()
      expect(env.sessionStore.refreshAll).toHaveBeenCalled()
    })

    it('withEphemeralPi 失败（spawn 失败 / 附着超时 / RPC 失败）→ throw，可重试', async () => {
      vi.mocked(env.svc.findScannedSession).mockReturnValue({
        id: 'scan-err', filePath: join(tmpDir, 'missing.jsonl'), cwd: tmpDir, name: null,
        lastModified: Date.now(), timestamp: new Date().toISOString(), size: 0, outcome: null,
        origin: { kind: 'direct' }, originSource: 'meta',
      })
      vi.mocked(env.pm.withEphemeralPi).mockRejectedValueOnce(
        new Error('Ephemeral pi attach timed out after 5000ms'))

      await expect(env.lifecycle.renameSession('scan-err', '新名'))
        .rejects.toThrow('Ephemeral pi attach timed out')
      // 失败不触发列表失效（无变更）
      expect(env.sessionStore.invalidateScanCache).not.toHaveBeenCalled()
    })

    it('扫描目标不存在 → throw 含 sessionId 与恢复指引，不附着（p1p4-closure W1 D3：旧静默 no-op 已判缺陷移除）', async () => {
      vi.mocked(env.svc.findScannedSession).mockReturnValue(undefined)

      await expect(env.lifecycle.renameSession('ghost', '新名'))
        .rejects.toThrow(/ghost/)
      await expect(env.lifecycle.renameSession('ghost', '新名'))
        .rejects.toThrow(/refresh the sidebar/)
      expect(env.pm.withEphemeralPi).not.toHaveBeenCalled()
    })
  })
})
});

// ======================================================================
// ← session-lifecycle-trash-error-chain.test.ts
// ======================================================================

function makeTmpSessionFile(): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'trash-error-chain-'))
  const file = join(dir, 'session-under-delete.jsonl')
  writeFileSync(file, '{}\n', 'utf-8')
  return { dir, file }
}


function trashFailure(): Error {
  return new Error(
    '移入废纸篓失败（Finder 未在 5s 内响应或命令失败）。文件已保留在原位置，未做任何删除：x。👉 稍后重试删除；或手动在访达中将该文件拖入废纸篓。',
  )
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-lifecycle-trash-error-chain', () => {
describe('G4/u-h4: trash 失败错误链路端到端（throw 必达调用方，永不静默成功）', () => {
  let tmpFile: string
  let tmpDir: string

  beforeEach(() => {
    trashMock.mockReset().mockRejectedValue(trashFailure())
    ;({ dir: tmpDir, file: tmpFile } = makeTmpSessionFile())
  })
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('① 中间层传播：PiSessionStore.trash 把 infra trash 的 rejection 原样上抛（不再吞成 unhandledRejection）', async () => {
    const { store } = makeSessionLifecycleFixture()
    await expect(store.trash(tmpFile)).rejects.toThrow('移入废纸篓失败')
  })

  it('② scanned 形态端到端：lifecycle.delete 上抛 + 文件保留在原位置（G4：要么废纸篓要么原地报错）', async () => {
    const { lifecycle, svc } = makeSessionLifecycleFixture()
    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue(scannedEntry('s-trash-1', tmpFile))

    await expect(lifecycle.delete('s-trash-1')).rejects.toThrow('移入废纸篓失败')
    // trash 失败 = 文件保留（存在性是用户可验证的恢复前提）
    expect(existsSync(tmpFile)).toBe(true)
  })

  it('③ active 形态端到端：会话已终止（detach/destroy/removeEntry）+ delete 上抛 + 文件保留（V4-1 active 新语义）', async () => {
    const { lifecycle, svc, pm } = makeSessionLifecycleFixture()
    // S3 迁移跟移：active 判定读 lifecycle 自持 Map（this.get），真 registerSession 注册
    // （sessionFilePath 指向 tmp 文件），不再 stub svc.getSession（接口已无此方法）
    await lifecycle.registerSession('s-active-1', {} as unknown as IPiEngine, '/p', 'label', tmpFile)

    await expect(lifecycle.delete('s-active-1')).rejects.toThrow('移入废纸篓失败')
    // 会话已终止 + 条目已移除（报错发生在清理之后，显式声明的 active 形态语义）
    expect(pm.destroySession).toHaveBeenCalledWith('s-active-1')
    expect(svc.removeSessionEntry).toHaveBeenCalledWith('s-active-1')
    expect(existsSync(tmpFile)).toBe(true)
  })

  it('④ deleteByCwd 聚合：trash 失败项进 failed[]（error 含恢复指引），不中断批量', async () => {
    const { lifecycle, svc, store } = makeSessionLifecycleFixture()
    ;(store.scanSessions as ReturnType<typeof vi.fn>).mockReturnValue([
      { id: 's-trash-1', cwd: '/p', filePath: tmpFile },
    ])
    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue(scannedEntry('s-trash-1', tmpFile))

    const result = await lifecycle.deleteByCwd('/p')
    expect(result.deleted).toEqual([])
    expect(result.failed).toHaveLength(1)
    expect(result.failed[0]?.sessionId).toBe('s-trash-1')
    expect(result.failed[0]?.error).toContain('移入废纸篓失败')
    expect(result.failed[0]?.error).toContain('稍后重试')
  })

  it('⑤ handler 层：session.delete 遇 trash 失败 → 错误上抛、绝不 reply session.deleted（sendError 归 server.ts 外层收尾）', async () => {
    const { lifecycle, svc } = makeSessionLifecycleFixture()
    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue(scannedEntry('s-trash-1', tmpFile))
    const ctx = {
      send: vi.fn(),
      reply: vi.fn(),
      sendError: vi.fn(),
      sessionService: { delete: lifecycle.delete.bind(lifecycle) },
      nextPushId: vi.fn().mockReturnValue('p1'),
      // 摘要增量通知 spy（ctx 现行必选成员；曾残留已退役的 broadcastSessionList: vi.fn() 死重）
      notifySessionChanged: vi.fn(),
      notifySessionRemoved: vi.fn(),
      notifySessionsRemoved: vi.fn(),
    }
    const handler = new SessionMessageHandler(ctx as unknown as ConstructorParameters<typeof SessionMessageHandler>[0])
    const msg = { type: 'session.delete', id: 'm1', payload: { sessionId: 's-trash-1' } } as unknown as ClientMessage

    // handler 不吞错误（真实链：lifecycle → store → infra trash 全真实，仅 trash 注入故障）
    await expect(handler.handleSessionMessage(msg, {} as never)).rejects.toThrow('移入废纸篓失败')
    // 关键：renderer 收不到 session.deleted 成功 reply（否则误判删除成功）
    expect(ctx.reply).not.toHaveBeenCalled()
  })
})
});
// ======================================================================
// ← test/contract-hardening.test.ts
// ======================================================================

/**
 * contract-hardening.test.ts — api-contract-hardening slice 单元验收
 * （S3-W1 + S3-W2 + S3-W3 窄校验 + S3-W4 限流/毒化隔离）
 *
 * 覆盖：
 * - 命令执行链复合键：插件 B 无法覆盖/注销插件 A 的同名命令（register/unregister
 *   按 `pluginId:commandId` 复合键隔离）；commandId 含 ':' 被拒；sandbox 通道
 *   身份覆写后伪冒 pluginId 不改变键归属
 * - tool/hook 注销归属隔离（MF-1，D7 同语义）：tools.unregister 校验 toolKey
 *   前缀 `${pluginId}:`、hooks.unregister 比对 entry.pluginId，跨插件注销 no-op；
 *   sandbox 通道身份覆写后伪冒 pluginId 无法跨插件注销
 * - runtime→Worker 发送段闭环：executeCommand 经 rpcServer.notify 发
 *   plugin.commands.invoke（mock Worker port 收到），Worker 经
 *   plugin.commands.invoke.result 回传结果/错误 → pending resolve/reject
 * - sessions 定向投递：registerCreate/registerDestroy 建注册表（handlerId →
 *   workerId），didCreate/didDestroy 只投递到注册 Worker；unregister /
 *   clearForPlugin 停止投递
 * - sessions 创建入口收敛：lifecycle create / restoreSession / forkSession 三处
 *   spawn 路径均触发 notifySessionCreated；销毁汇聚点 removeSessionEntry 触发
 *   onSessionDestroyed
 * - events 面：api.events.on 调用即抛 NOT_IMPLEMENTED（含 issue 指引）；emit 已接
 *   plugin.event 上报通道（真实往返用例在 plugin-provider-access-plugin-side.test.ts）
 * - CT-U1（S3-W3）：40+ RPC 方法 params 畸形输入（缺字段/错类型/越界键）返回
 *   INVALID_* 结构化错误（error.code）且零写副作用；asString/asSafeKey/
 *   asBoundedString 工具正反例
 * - CT-D3（S3-W4）：notify 每插件令牌桶（默认 20 条/s，超限丢弃记日志）；
 *   message >8KB 拒；常量可配置（构造参数覆盖 shared SSOT 默认值）
 *
 * 运行：cd packages/runtime && TAIJI_TEST_INTEGRATION=1 npx vitest run test/test-extra1.test.ts
 */

// 本节 import 增量（vitest / node:fs / node:path / node:os / SessionLifecycle /
// setMigrationGate / session-internal 类型 / 各 ports 类型 / WorkspaceService /
// SessionSummary / IManagedSessionView 等与文件头部集合重合，已去重；本节的
// session-fork 模块 mock 与文件头部既有注册逐字相同，沿用单次注册）。


// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('contract-hardening', () => {
// ══════════════════════════════════════════════════════════════════
// 共用测试基建
// ══════════════════════════════════════════════════════════════════

/** 记录 postMessage 收到的消息（plugin-rpc.test.ts 同款） */
function createMockPort(): WorkerPort & { messages: Array<Record<string, unknown>> } {
  const messages: Array<Record<string, unknown>> = []
  return {
    messages,
    postMessage(msg: unknown) {
      messages.push(msg as Record<string, unknown>)
    },
  }
}

function createMockBroker(): IMessageBroker {
  return { send: vi.fn(), broadcast: vi.fn(), sendError: vi.fn() }
}

/** 从 mock port 收到的消息中提取全部 rpc 通知（method + params） */
function notificationsOf(port: { messages: Array<Record<string, unknown>> }): Array<{ method: string; params: Record<string, unknown> }> {
  return port.messages
    .filter(m => m.type === 'rpc' && (m as { notification?: unknown }).notification)
    .map(m => {
      const n = (m as { notification: { method: string; params: Record<string, unknown> } }).notification
      return { method: n.method, params: n.params }
    })
}

/** 构造最小 lifecycle 环境（session-lifecycle-gate.test.ts 同款模式） */
function makeLifecycleEnv() {
  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => [] as string[]),
    getSkillPaths: vi.fn(() => [] as string[]),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    toSummary: vi.fn((s: IManagedSessionView): SessionSummary => ({
      id: s.id, label: `label-${s.id}`, cwd: '/tmp', status: 'active',
      lastActiveAt: Date.now(),
    })),
    findScannedSession: vi.fn((): ScannedSession | undefined => undefined),
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    // S3-W2 被测收敛点
    notifySessionCreated: vi.fn(),
    // S2 ISP 化：结构性满足 lifecycle 窄接口（10 方法 = 消费方实际用到的全部），无强转
    removeSessionEntry: vi.fn(),
    getActiveSummaries: vi.fn(() => []),
  }
  const client = {
    getState: vi.fn(async () => ({ sessionId: 'sess-1', sessionFile: undefined })),
    switchSession: vi.fn(async () => undefined),
  }
  const pm = {
    createSession: vi.fn(async () => client),
    rekey: vi.fn(),
    destroySession: vi.fn(async () => undefined),
    // D5② 短路预检读点（session-dead-structural-fixes）：undefined = 无 client → 不短路 → 全流程。
    getClient: vi.fn(() => undefined),
  } as unknown as IProcessManager
  const configStore = {
    getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
  } as unknown as IConfigStore
  const sessionStore = {
    refreshAll: vi.fn(),
    invalidateScanCache: vi.fn(),
    persistPresetBinding: vi.fn(),
    persistProjectBinding: vi.fn(),
  } as unknown as ISessionStore
  const workspaceService = { record: vi.fn() } as unknown as WorkspaceService

  // S3 写点归位：注册走真 registerSession（svc.initializeManagedSession 已从接口移除），
  // 装配依赖注入 fake adapterFactory。
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }

  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
  return { svc, pm, configStore, sessionStore, workspaceService, client, lifecycle }
}

// ══════════════════════════════════════════════════════════════════
// S3-W1 — 命令表复合键隔离
// ══════════════════════════════════════════════════════════════════

describe('命令表复合键隔离（pluginId:commandId）', () => {
  let rpc: PluginRpcServer
  let registry: Map<string, CommandRegistration>
  let port: ReturnType<typeof createMockPort>

  beforeEach(() => {
    rpc = new PluginRpcServer()
    registry = new Map()
    port = createMockPort()
    rpc.registerWorker('w1', port)
    registerCommandRpcHandlers(rpc, {
      registry,
      broadcastRegistered: vi.fn(),
      deliverInvokeResult: vi.fn(),
    })
  })

  function dispatchRegister(workerId: string, pluginId: string, commandId: string, handlerId: string): Promise<void> {
    return rpc.dispatch(workerId, {
      jsonrpc: '2.0',
      id: Math.floor(Math.random() * 100000),
      method: COMMAND_RPC_METHODS.register,
      params: { pluginId, command: { id: commandId }, handlerId },
    })
  }

  it('插件 A 与插件 B 注册同名命令 x：registry 两条共存，B 不覆盖 A', async () => {
    await dispatchRegister('w1', 'A', 'x', 'h-A')
    await dispatchRegister('w1', 'B', 'x', 'h-B')

    expect(registry.get(commandCompositeKey('A', 'x'))).toMatchObject({ pluginId: 'A', handlerId: 'h-A' })
    expect(registry.get(commandCompositeKey('B', 'x'))).toMatchObject({ pluginId: 'B', handlerId: 'h-B' })
    expect(registry.size).toBe(2)
  })

  it('插件 B 注销 x 只删自身（B:x），A:x 不受影响', async () => {
    await dispatchRegister('w1', 'A', 'x', 'h-A')
    await dispatchRegister('w1', 'B', 'x', 'h-B')

    await rpc.dispatch('w1', {
      jsonrpc: '2.0',
      id: 2,
      method: COMMAND_RPC_METHODS.unregister,
      params: { pluginId: 'B', commandId: 'x' },
    })

    expect(registry.has(commandCompositeKey('A', 'x'))).toBe(true)
    expect(registry.has(commandCompositeKey('B', 'x'))).toBe(false)
  })

  it('插件 B 传注入形态 commandId="A:x" 注销：键为 B:A:x（不存在），A:x 原样保留', async () => {
    await dispatchRegister('w1', 'A', 'x', 'h-A')

    await rpc.dispatch('w1', {
      jsonrpc: '2.0',
      id: 3,
      method: COMMAND_RPC_METHODS.unregister,
      params: { pluginId: 'B', commandId: 'A:x' },
    })

    expect(registry.has(commandCompositeKey('A', 'x'))).toBe(true)
    expect(registry.size).toBe(1)
  })

  it('register 拒绝含 ":" 的 commandId（复合键注入防护），注册失败返回错误响应', async () => {
    await dispatchRegister('w1', 'B', 'A:x', 'h-inject')

    expect(registry.size).toBe(0)
    const responses = port.messages.filter(m => m.type === 'rpc' && (m as { response?: unknown }).response)
    const last = responses[responses.length - 1] as { response: { error?: { message: string } } }
    expect(last.response.error?.message).toContain('INVALID_COMMAND_ID')
  })

  it('sandbox 通道身份覆写：插件 B 伪冒 pluginId="A" 注册，键仍按通道身份 B 隔离', async () => {
    // 宿主已注册的通道身份（security slice resolveIdentity 同款装配）
    rpc.registerIdentity('w1', { trustLevel: 'sandbox', pluginId: 'B' })
    await dispatchRegister('w1', 'A', 'x', 'h-spoof') // 消息体自报 pluginId='A'

    // dispatch 身份覆写后 params.pluginId 被强制改为 'B' → 键 B:x，A:x 未被伪造
    expect(registry.has(commandCompositeKey('A', 'x'))).toBe(false)
    expect(registry.get(commandCompositeKey('B', 'x'))).toMatchObject({ pluginId: 'B', handlerId: 'h-spoof' })
  })
})

// ──────────────────────────────────────────────────────────
// MF-1 — tool/hook 注销归属隔离（D7：与 commands 域复合键语义对齐）
// ──────────────────────────────────────────────────────────

describe('tool/hook 注销归属隔离（D7）', () => {
  let rpc: PluginRpcServer
  let toolRegistry: Map<string, unknown>
  let hookRegistry: Map<string, Array<{ pluginId: string; handlerId: string; priority: number }>>
  let port: ReturnType<typeof createMockPort>

  beforeEach(() => {
    rpc = new PluginRpcServer()
    toolRegistry = new Map()
    hookRegistry = new Map()
    port = createMockPort()
    rpc.registerWorker('w1', port)
    registerToolRpcHandlers(rpc, {
      toolRegistry: toolRegistry as never,
    })
    registerHookRpcHandlers(rpc, {
      hookRegistry: hookRegistry as never,
      getDescriptor: () => undefined,
    })
  })

  function seedTool(pluginId: string, name: string): void {
    toolRegistry.set(`${pluginId}:${name}`, {
      pluginId,
      handlerId: `${pluginId}:${name}`,
      schema: { name, description: '', parameters: {} },
    })
  }

  function seedHook(pluginId: string, handlerId: string, hookType = 'onPiEvent'): void {
    const entries = hookRegistry.get(hookType) ?? []
    entries.push({ pluginId, handlerId, priority: 200 })
    hookRegistry.set(hookType, entries)
  }

  it('tools.unregister：插件 B 传 A:xxx → no-op，A 的注册不受影响；B 注销自身前缀正常删除', async () => {
    seedTool('A', 'xxx')
    seedTool('B', 'yyy')

    // B 试图注销 A 的工具（裸 toolKey 无归属校验时会被删）
    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 1, method: 'plugin.tools.unregister',
      params: { pluginId: 'B', toolKey: 'A:xxx' },
    })
    expect(toolRegistry.has('A:xxx')).toBe(true)

    // B 注销自身工具 → 删除
    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 2, method: 'plugin.tools.unregister',
      params: { pluginId: 'B', toolKey: 'B:yyy' },
    })
    expect(toolRegistry.has('B:yyy')).toBe(false)
  })

  it('tools.unregister：sandbox 通道身份覆写后 B 伪冒 pluginId="A" 仍无法删 A 的工具', async () => {
    rpc.registerIdentity('w1', { trustLevel: 'sandbox', pluginId: 'B' })
    seedTool('A', 'xxx')

    // 消息体自报 pluginId='A'，dispatch 覆写为通道身份 'B' → 前缀不匹配 → no-op
    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 3, method: 'plugin.tools.unregister',
      params: { pluginId: 'A', toolKey: 'A:xxx' },
    })
    expect(toolRegistry.has('A:xxx')).toBe(true)
  })

  it('hooks.unregister：插件 B 传 hook_A_1 → no-op，A 的条目不受影响；B 注销自身正常删除', async () => {
    seedHook('A', 'hook_A_1')
    seedHook('B', 'hook_B_1')

    // B 试图注销 A 的 handler（handlerId 格式 hook_${pluginId}_${n} 可猜测）
    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 4, method: 'plugin.hooks.unregister',
      params: { pluginId: 'B', hookType: 'onPiEvent', handlerId: 'hook_A_1' },
    })
    expect(hookRegistry.get('onPiEvent')!.some(e => e.handlerId === 'hook_A_1')).toBe(true)

    // B 注销自身 handler → 条目被删（该类型仅剩 A 的条目，hookType 键保留）
    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 5, method: 'plugin.hooks.unregister',
      params: { pluginId: 'B', hookType: 'onPiEvent', handlerId: 'hook_B_1' },
    })
    const entries = hookRegistry.get('onPiEvent')!
    expect(entries.some(e => e.handlerId === 'hook_B_1')).toBe(false)
    expect(entries.some(e => e.handlerId === 'hook_A_1')).toBe(true)
  })

  it('hooks.unregister：sandbox 通道身份覆写后 B 伪冒 pluginId="A" 仍无法删 A 的 handler', async () => {
    rpc.registerIdentity('w1', { trustLevel: 'sandbox', pluginId: 'B' })
    seedHook('A', 'hook_A_1')

    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 6, method: 'plugin.hooks.unregister',
      params: { pluginId: 'A', hookType: 'onPiEvent', handlerId: 'hook_A_1' },
    })
    expect(hookRegistry.get('onPiEvent')!.some(e => e.handlerId === 'hook_A_1')).toBe(true)
  })
})

// ══════════════════════════════════════════════════════════════════
// S3-W1 — runtime→Worker 发送段闭环（executeCommand → invoke 通知 → result 回传）
// ══════════════════════════════════════════════════════════════════

describe('命令执行发送段闭环（executeCommand → plugin.commands.invoke → invoke.result）', () => {
  let tmpDir: string
  let service: PluginService
  let rpcServer: PluginRpcServer
  let port: ReturnType<typeof createMockPort>

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'contract-cmd-'))
    const registryMock = {
      getDescriptor: vi.fn(() => ({ pluginId: 'p1', pluginPath: '/tmp/p1' })),
      getAllDescriptors: () => [],
    }
    service = new PluginService(registryMock as never, createMockBroker(), { configDir: tmpDir })
    // 真实 RPC 方法注册（含 plugin.commands.invoke.result）
    ;(service as unknown as { registerRpcMethods(): void }).registerRpcMethods()
    rpcServer = (service as unknown as { rpcServer: PluginRpcServer }).rpcServer
    port = createMockPort()
    rpcServer.registerWorker('w1', port)
    // 预置命令注册表条目（register 链路由复合键用例覆盖；此处聚焦发送段）。
    // workerId='w1' 与回传 dispatch 来源一致（D2 回传归属校验比对基准）
    const commandRegistry = (service as unknown as { commandRegistry: Map<string, CommandRegistration> }).commandRegistry
    commandRegistry.set(commandCompositeKey('p1', 'cmd1'), {
      commandId: 'cmd1', pluginId: 'p1', handlerId: 'h1', workerId: 'w1', registeredAt: Date.now(),
    })
    // host 替换：getWorkerHandle 返回受控 workerId（PluginHost 真实装配归集成层）
    ;(service as unknown as {
      host: { getWorkerHandle: (pluginId: string) => { workerId: string } | undefined }
    }).host = { getWorkerHandle: () => ({ workerId: 'w1' }) }
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 模拟 Worker 侧 invoke.result 回传（经真实 dispatch → deliverInvokeResult → pending） */
  function workerReplies(handlerId: string, payload: { result?: unknown; error?: unknown }): Promise<void> {
    return rpcServer.dispatch('w1', {
      jsonrpc: '2.0',
      id: 99000 + Math.floor(Math.random() * 999),
      method: COMMAND_RPC_METHODS.invokeResult,
      params: { handlerId, ...payload },
    })
  }

  it('executeCommand 向 Worker 发 plugin.commands.invoke（handlerId+args）并经 result 回传拿到返回值', async () => {
    const pending = service.executeCommand('p1', 'cmd1', { x: 1 })
    // 发送段：Worker port 收到 invoke 通知（方法名常量 + 复合键对应的 handlerId）
    await vi.waitFor(() => {
      const invokes = notificationsOf(port).filter(n => n.method === COMMAND_RPC_METHODS.invoke)
      expect(invokes).toHaveLength(1)
      expect(invokes[0]!.params).toEqual({ handlerId: 'h1', args: { x: 1 } })
    }, { interval: 1 })

    await workerReplies('h1', { result: 'result-ok' })
    await expect(pending).resolves.toBe('result-ok')
  })

  it('Worker 回传 error 字段：executeCommand 以含错误信息的 Error reject', async () => {
    const pending = service.executeCommand('p1', 'cmd1', {})
    await vi.waitFor(() => {
      expect(notificationsOf(port).some(n => n.method === COMMAND_RPC_METHODS.invoke)).toBe(true)
    }, { interval: 1 })

    await workerReplies('h1', { error: 'handler blew up' })
    await expect(pending).rejects.toThrow('handler blew up')
  })

  it('executeCommand 查复合键：未注册的命令（B:x 未注册）报 Command not found 且不发通知', async () => {
    await expect(service.executeCommand('B', 'x', {})).rejects.toThrow('Command not found: B:x')
    expect(notificationsOf(port).some(n => n.method === COMMAND_RPC_METHODS.invoke)).toBe(false)
  })

  it('并发执行同一命令被拒绝（pending 登记表防覆盖）', async () => {
    const first = service.executeCommand('p1', 'cmd1', {})
    await expect(service.executeCommand('p1', 'cmd1', {})).rejects.toThrow('already executing')
    // 收尾：resolve 第一个，避免悬挂 timer
    await workerReplies('h1', { result: undefined })
    await expect(first).resolves.toBeUndefined()
  })
})

// ══════════════════════════════════════════════════════════════════
// D2 — invoke.result 回传归属校验（handlerId 必须属于来源通道）
// ══════════════════════════════════════════════════════════════════

describe('invoke.result 回传归属校验（D2 回传段：handlerId 必须属于来源通道）', () => {
  let tmpDir: string
  let service: PluginService
  let rpcServer: PluginRpcServer
  let portA: ReturnType<typeof createMockPort>
  let portB: ReturnType<typeof createMockPort>
  let warnSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'contract-cmdown-'))
    const registryMock = {
      getDescriptor: vi.fn(() => ({ pluginId: 'p1', pluginPath: '/tmp/p1' })),
      getAllDescriptors: () => [],
    }
    service = new PluginService(registryMock as never, createMockBroker(), { configDir: tmpDir })
    ;(service as unknown as { registerRpcMethods(): void }).registerRpcMethods()
    rpcServer = (service as unknown as { rpcServer: PluginRpcServer }).rpcServer
    portA = createMockPort()
    portB = createMockPort()
    rpcServer.registerWorker('wA', portA)
    rpcServer.registerWorker('wB', portB)
    // 命令 p1:cmd1 的执行 Worker 是通道 A（executeCommand 经它发 invoke 通知）
    ;(service as unknown as {
      host: { getWorkerHandle: (pluginId: string) => { workerId: string } | undefined }
    }).host = { getWorkerHandle: () => ({ workerId: 'wA' }) }
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 归属拒绝类 warn 的全部调用文案（滤除无关 warn，如 broadcastFn 缺失提示） */
  function ownershipWarnMessages(): string[] {
    return warnSpy.mock.calls
      .map((c: unknown[]) => String(c[0]))
      .filter((msg: string) => msg.includes('invoke result'))
  }

  /** 经真实 register dispatch 在通道 A 注册命令 p1:cmd1（registration.workerId 由 ctx 捕获为 'wA'） */
  function registerOnA(handlerId: string): Promise<void> {
    return rpcServer.dispatch('wA', {
      jsonrpc: '2.0',
      id: 880000 + Math.floor(Math.random() * 999),
      method: COMMAND_RPC_METHODS.register,
      params: { pluginId: 'p1', command: { id: 'cmd1' }, handlerId },
    })
  }

  /** 从指定通道回传 invoke.result（workerId 即来源通道，归属校验比对对象） */
  function replyFrom(workerId: string, handlerId: string, payload: { result?: unknown; error?: unknown }): Promise<void> {
    return rpcServer.dispatch(workerId, {
      jsonrpc: '2.0',
      id: 890000 + Math.floor(Math.random() * 999),
      method: COMMAND_RPC_METHODS.invokeResult,
      params: { handlerId, ...payload },
    })
  }

  it('register 从 ctx 捕获注册通道：registration.workerId = 来源 workerId（通道身份，非消息体自报）', async () => {
    await registerOnA('h-A')
    const commandRegistry = (service as unknown as { commandRegistry: Map<string, CommandRegistration> }).commandRegistry
    expect(commandRegistry.get(commandCompositeKey('p1', 'cmd1'))?.workerId).toBe('wA')
  })

  it('a) 通道 B 伪造通道 A 的 handlerId 回 result：pending 不被 resolve，合法通道回传仍可达', async () => {
    await registerOnA('h-A')
    const pending = service.executeCommand('p1', 'cmd1', {}) // 故意不 await：保持挂起观察
    // 发送段已到通道 A
    expect(notificationsOf(portA).some(n => n.method === COMMAND_RPC_METHODS.invoke)).toBe(true)

    // 通道 B（wB）伪造 h-A 的成功回传
    await replyFrom('wB', 'h-A', { result: 'forged' })

    // 拒绝投递落宿主日志：含 handlerId + 双方 workerId（可直接排查）
    const warns = ownershipWarnMessages()
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('h-A')
    expect(warns[0]).toContain('wA')
    expect(warns[0]).toContain('wB')

    // pending 保持挂起（未被 forged resolve；无墙钟——不超时 reject，挂到合法回传）。
    // 若归属校验缺失，pending 已被 resolve('forged')，此断言失败。
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)

    // 收尾：来源通道的合法回传仍可达（归属校验只拒伪造，不拒合法投递）
    await replyFrom('wA', 'h-A', { result: 'legit-late' })
    await expect(pending).resolves.toBe('legit-late')
  })

  it('b) 通道 A 自身回传（归属一致）：pending 正常 resolve，无归属拒绝日志', async () => {
    await registerOnA('h-A')
    const pending = service.executeCommand('p1', 'cmd1', {})

    await replyFrom('wA', 'h-A', { result: 'legit' })

    await expect(pending).resolves.toBe('legit')
    expect(ownershipWarnMessages()).toHaveLength(0)
  })

  it('c) handlerId 无对应 registration（执行中被注销）：即使归属通道正确也拒绝投递，pending 保持挂起', async () => {
    await registerOnA('h-A')
    const pending = service.executeCommand('p1', 'cmd1', {})

    // 执行期间命令被注销（registration 清除——插件禁用/crash 清理的对偶场景）
    await rpcServer.dispatch('wA', {
      jsonrpc: '2.0', id: 888001, method: COMMAND_RPC_METHODS.unregister,
      params: { pluginId: 'p1', commandId: 'cmd1' },
    })
    // 来源通道正确（wA），但注册表已无该 handlerId 条目 → fail-closed 拒绝
    await replyFrom('wA', 'h-A', { result: 'late' })

    const warns = ownershipWarnMessages()
    expect(warns).toHaveLength(1)
    expect(warns[0]).toContain('h-A')

    // pending 保持挂起（无墙钟——不超时 reject；等待挂到插件卸载 rejectAll）
    let settled = false
    void pending.then(() => { settled = true }, () => { settled = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)

    // 收尾：模拟插件卸载的 rejectAll（registration 已清，该 pending 无合法回传可达）
    const invokes = (service as unknown as { commandInvokes: { rejectAll: (e: Error) => void } }).commandInvokes
    invokes.rejectAll(new Error('plugin unloaded'))
    await expect(pending).rejects.toThrow('plugin unloaded')
  })
})

// ══════════════════════════════════════════════════════════════════
// S3-W2 — session 事件注册表定向投递
// ══════════════════════════════════════════════════════════════════

describe('session 事件注册表定向投递（registerCreate → didCreate）', () => {
  let rpc: PluginRpcServer
  let dispatchTable: SessionEventDispatch
  let portA: ReturnType<typeof createMockPort>
  let portB: ReturnType<typeof createMockPort>

  beforeEach(() => {
    rpc = new PluginRpcServer()
    dispatchTable = new SessionEventDispatch(rpc)
    portA = createMockPort()
    portB = createMockPort()
    rpc.registerWorker('wA', portA)
    rpc.registerWorker('wB', portB)
    registerSessionRpcHandlers(rpc, {
      listSessions: () => [],
      getSession: () => undefined,
      getActiveSession: () => undefined,
      sendMessage: async () => ({ blocked: false }),
      sessionEvents: dispatchTable,
    })
  })

  const session: SessionInfo = {
    id: 's1', label: 'L', cwd: '/tmp', status: 'active', createdAt: 0, lastActiveAt: 0,
  }

  /** 经真实 dispatch 注册一个 create/destroy handler（handler 内部从 ctx 取 workerId） */
  function registerHandler(kind: 0 | 1, workerId: string, handlerId: string, pluginId: string): Promise<void> {
    return rpc.dispatch(workerId, {
      jsonrpc: '2.0',
      id: 1000 + Math.floor(Math.random() * 999),
      method: SESSION_EVENT_METHODS[kind],
      params: { pluginId, handlerId },
    })
  }

  it('didCreate 只投递到注册 create 的 Worker（含 handlerId + session），其余 Worker 不收', async () => {
    await registerHandler(0, 'wA', 'hc-A', 'pluginA')

    dispatchTable.didCreate(session)

    const notes = notificationsOf(portA)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.method).toBe('plugin.sessions.didCreate')
    expect(notes[0]!.params).toEqual({ handlerId: 'hc-A', session })
    expect(notificationsOf(portB)).toHaveLength(0)
  })

  it('create 与 destroy 双表隔离：didDestroy 不触发 create 订阅者', async () => {
    await registerHandler(0, 'wA', 'hc-A', 'pluginA')
    await registerHandler(1, 'wB', 'hd-B', 'pluginB')

    dispatchTable.didDestroy(session)

    expect(notificationsOf(portA)).toHaveLength(0)
    const notes = notificationsOf(portB)
    expect(notes).toHaveLength(1)
    expect(notes[0]!.method).toBe('plugin.sessions.didDestroy')
    expect(notes[0]!.params).toEqual({ handlerId: 'hd-B', session })
  })

  it('unregisterCreate 后不再投递（Worker dispose 对偶）', async () => {
    await registerHandler(0, 'wA', 'hc-A', 'pluginA')
    await rpc.dispatch('wA', {
      jsonrpc: '2.0', id: 77, method: 'plugin.sessions.unregisterCreate', params: { handlerId: 'hc-A' },
    })

    dispatchTable.didCreate(session)

    expect(notificationsOf(portA)).toHaveLength(0)
  })

  it('clearForPlugin 清空该插件全部订阅（crash/disable/uninstall 对偶清理）', async () => {
    await registerHandler(0, 'wA', 'hc-A', 'pluginA')
    await registerHandler(1, 'wB', 'hd-B', 'pluginB')

    dispatchTable.clearForPlugin('pluginA')
    dispatchTable.didCreate(session)
    dispatchTable.didDestroy(session)

    expect(notificationsOf(portA)).toHaveLength(0)
    expect(notificationsOf(portB)).toHaveLength(1) // pluginB 的 destroy 订阅不受影响
  })
})

// ══════════════════════════════════════════════════════════════════
// S3-W2 — session 创建/销毁入口收敛触发
// ══════════════════════════════════════════════════════════════════

describe('session 创建入口收敛触发 notifySessionCreated', () => {
  let tmpDir: string

  beforeEach(() => {
    vi.clearAllMocks()
    setMigrationGate(Promise.resolve())
    tmpDir = mkdtempSync(join(tmpdir(), 'contract-sess-'))
  })

  afterEach(() => {
    setMigrationGate(Promise.resolve())
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('lifecycle.create 成功 → notifySessionCreated 恰好一次且 summary 为新 session', async () => {
    const { lifecycle, svc } = makeLifecycleEnv()
    const summary = await lifecycle.create('/tmp', 'test')

    expect(summary.id).toBe('sess-1')
    expect(svc.notifySessionCreated).toHaveBeenCalledTimes(1)
    expect(svc.notifySessionCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-1', status: 'active' }))
  })

  it('lifecycle.restoreSession 成功 → notifySessionCreated 触发（restore 也是创建入口）', async () => {
    const { lifecycle, svc } = makeLifecycleEnv()
    // 持久化 session 文件（restore 读取 JSONL strip；两行最小合法内容即可）
    const filePath = join(tmpDir, 'sess-9.jsonl')
    writeFileSync(filePath, '{"type":"session","id":"sess-9"}\n{"type":"message","id":"e1"}\n')
    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'sess-9', filePath, cwd: tmpDir, name: 'restored', launchPresetId: undefined, projectId: undefined,
    })

    const summary = await lifecycle.restoreSession('sess-9')

    expect(summary.id).toBe('sess-9')
    expect(svc.notifySessionCreated).toHaveBeenCalledTimes(1)
    expect(svc.notifySessionCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'sess-9' }))
  })

  it('lifecycle.forkSession 成功 → notifySessionCreated 触发（fork 也是创建入口）', async () => {
    const { lifecycle, svc } = makeLifecycleEnv()
    const sourceFile = join(tmpDir, 'sess-src.jsonl')
    writeFileSync(sourceFile, '{"type":"session","id":"sess-src"}\n{"type":"message","id":"e1"}\n')
    ;(svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'sess-src', filePath: sourceFile, cwd: tmpDir, name: 'src', launchPresetId: undefined, projectId: undefined,
    })
    // vi.mock 的 createForkedSessionFile 返回受控产物（filePath 指向真实 tmp 文件，
    // 供 fork 内部 readFileSync(strip) + switchSession 流程消费）
    const forkedFile = join(tmpDir, 'fork-1.jsonl')
    writeFileSync(forkedFile, '{"type":"session","id":"fork-1"}\n')
    const { createForkedSessionFile } = await import('../session-fork.js')
    ;(createForkedSessionFile as ReturnType<typeof vi.fn>).mockResolvedValue({ filePath: forkedFile, sessionId: 'fork-1' })

    const summary = await lifecycle.forkSession('sess-src', 'e1', true, 'forked')

    expect(summary.id).toBe('fork-1')
    expect(svc.notifySessionCreated).toHaveBeenCalledTimes(1)
    expect(svc.notifySessionCreated).toHaveBeenCalledWith(expect.objectContaining({ id: 'fork-1' }))
  })

  it('lifecycle.create 失败（pi 无 session id）→ notifySessionCreated 不触发', async () => {
    const { lifecycle, svc, pm } = makeLifecycleEnv()
    ;(pm.createSession as ReturnType<typeof vi.fn>).mockResolvedValue({
      getState: async () => ({ sessionId: '', sessionFile: undefined }),
    })

    await expect(lifecycle.create('/tmp')).rejects.toThrow('session ID')
    expect(svc.notifySessionCreated).not.toHaveBeenCalled()
  })
})

describe('session 销毁汇聚点触发 onSessionDestroyed', () => {
  it('removeSessionEntry 触发 setOnSessionDestroyed 注册的回调（fallback summary 带 sessionId）', () => {
    const pm = {
      onSessionExit: vi.fn(),
      getClient: vi.fn(() => undefined),
      destroySession: vi.fn(async () => {}),
      destroyAll: vi.fn(async () => {}),
    } as unknown as ConstructorParameters<typeof SessionService>[0]
    const broker = createMockBroker()
    const adapterFactory = vi.fn()
    const extensionService = {} as unknown as IExtensionService
    const configStore = {} as unknown as IConfigStore
    const sessionStore = {} as unknown as ISessionStore
    const gitInfoReader = {} as unknown as ConstructorParameters<typeof SessionService>[7]
    const workspaceService = {} as unknown as WorkspaceService

    const svc = new SessionService(
      pm, broker, adapterFactory, '/project-root', extensionService,
      configStore, sessionStore, gitInfoReader, workspaceService,
    )

    const destroyed: SessionSummary[] = []
    svc.setOnSessionDestroyed(summary => destroyed.push(summary))

    // 不进 Map 直接删（Map 无条目走最小 summary fallback——触发逻辑与富化分支同点）
    svc.removeSessionEntry('s-gone')

    expect(destroyed).toHaveLength(1)
    expect(destroyed[0]!.id).toBe('s-gone')
    expect(destroyed[0]!.status).toBe('dead')
  })
})

// ══════════════════════════════════════════════════════════════════
// S3-W2 — events 面：on 显式降级（NOT_IMPLEMENTED）；emit 接 plugin.event（⑥ 接线）
// ══════════════════════════════════════════════════════════════════

describe('events 面：on 显式降级（NOT_IMPLEMENTED）；emit 接入 plugin.event 通道', () => {
  it('api.events.on 调用即抛，错误含 NOT_IMPLEMENTED 与 issue 指引', () => {
    const api = createAgentAPI('p1')
    expect(() => api.events.on('some-event', () => {})).toThrow(/NOT_IMPLEMENTED/)
    expect(() => api.events.on('some-event', () => {})).toThrow(/zhushanwen321\/tai-ji\/issues/)
  })

  it('api.events.emit 不再抛 NOT_IMPLEMENTED：走 plugin.event request 路径（真实往返见 plugin-provider-access-plugin-side）', async () => {
    const api = createAgentAPI('p1')
    // 未 attach client：装配态以 rejection 呈现（同步 NOT_IMPLEMENTED 已随 ⑥ 接线退役）
    await expect(api.events.emit('some-event', { a: 1 })).rejects.toThrow(/RPC client not attached/)
  })
})

// ══════════════════════════════════════════════════════════════════
// S3-W3 — CT-U1 api 入口窄校验层（40+ 方法畸形输入 → INVALID_*）
// ══════════════════════════════════════════════════════════════════

describe('CT-U1 api 入口窄校验层（畸形输入 → INVALID_* 结构化错误且零写副作用）', () => {
  let rpc: PluginRpcServer
  let port: ReturnType<typeof createMockPort>
  /** 全部写通道副作用 mock：畸形输入必须零触达（不落盘/不建注册表/不广播） */
  let effects: {
    configSet: ReturnType<typeof vi.fn<(pluginId: string, key: string, value: unknown) => Promise<void>>>
    storageSet: ReturnType<typeof vi.fn<(pluginId: string, key: string, value: unknown, scope: 'global' | 'workspace') => void>>
    sessionDataSet: ReturnType<typeof vi.fn<(sessionId: string, key: string, value: unknown) => void>>
    messageSent: ReturnType<typeof vi.fn<(sessionId: string, role: string, content: string, requireCommand?: string) => Promise<{ blocked: boolean; reason?: SendPromptReason }>>>
    notifySent: ReturnType<typeof vi.fn<(pluginId: string, level: string, message: string) => void>>
    viewUpdated: ReturnType<typeof vi.fn<(pluginId: string, viewId: string, guiTree: unknown[]) => void>>
    setModel: ReturnType<typeof vi.fn<(model: string) => Promise<string>>>
    syncTools: ReturnType<typeof vi.fn<() => Promise<void>>>
  }
  let commandRegistry: Map<string, CommandRegistration>
  let toolRegistry: Map<string, unknown>
  let hookRegistry: Map<string, unknown[]>

  beforeEach(() => {
    rpc = new PluginRpcServer()
    port = createMockPort()
    rpc.registerWorker('w1', port)
    effects = {
      configSet: vi.fn<(pluginId: string, key: string, value: unknown) => Promise<void>>(),
      storageSet: vi.fn<(pluginId: string, key: string, value: unknown, scope: 'global' | 'workspace') => void>(),
      sessionDataSet: vi.fn<(sessionId: string, key: string, value: unknown) => void>(),
      messageSent: vi.fn<(sessionId: string, role: string, content: string, requireCommand?: string) => Promise<{ blocked: boolean; reason?: SendPromptReason }>>(),
      notifySent: vi.fn<(pluginId: string, level: string, message: string) => void>(),
      viewUpdated: vi.fn<(pluginId: string, viewId: string, guiTree: unknown[]) => void>(),
      setModel: vi.fn<(model: string) => Promise<string>>(),
      syncTools: vi.fn<() => Promise<void>>(),
    }
    commandRegistry = new Map()
    toolRegistry = new Map()
    hookRegistry = new Map()

    registerAgentRpcHandlers(rpc, {
      getModel: () => '',
      setModel: effects.setModel,
      getThinkingLevel: () => '',
      setThinkingLevel: vi.fn<(level: string) => Promise<string>>(),
      getActiveTools: () => [],
    })
    registerCommandRpcHandlers(rpc, {
      registry: commandRegistry,
      broadcastRegistered: vi.fn(),
      deliverInvokeResult: vi.fn(),
    })
    registerConfigRpcHandlers(rpc, {
      get: vi.fn<(pluginId: string, key: string) => Promise<unknown>>(),
      getAll: vi.fn<(pluginId: string) => Promise<Record<string, unknown>>>(),
      set: effects.configSet,
    })
    registerStorageRpcHandlers(rpc, {
      get: vi.fn<(pluginId: string, key: string, scope: 'global' | 'workspace') => unknown>(),
      set: effects.storageSet,
      delete: vi.fn<(pluginId: string, key: string, scope: 'global' | 'workspace') => void>(),
      keys: () => [],
    })
    registerSessionDataRpcHandlers(rpc, {
      get: vi.fn<(sessionId: string, key: string) => unknown>(),
      set: effects.sessionDataSet,
      delete: vi.fn<(sessionId: string, key: string) => void>(),
      keys: () => [],
    })
    registerNotifyRpcHandler(rpc, { notify: effects.notifySent })
    registerSessionRpcHandlers(rpc, {
      listSessions: () => [],
      getSession: () => undefined,
      getActiveSession: () => undefined,
      sendMessage: effects.messageSent,
      sessionEvents: new SessionEventDispatch(rpc),
    })
    registerUiRpcHandlers(rpc, {
      showSelect: vi.fn<(title: string, options: string[], pluginId: string) => Promise<string | undefined>>(),
      showConfirm: vi.fn<(title: string, message: string, pluginId: string) => Promise<boolean>>(),
      showInput: vi.fn<(title: string, defaultValue: string | undefined, pluginId: string) => Promise<string | undefined>>(),
      notify: vi.fn<(pluginId: string, level: string, message: string) => Promise<void>>(),
    })
    registerViewRpcHandlers(rpc, { handleViewUpdate: effects.viewUpdated as never, mountPoints: [], declaredViews: () => [] })
    registerWorkspaceRpcHandlers(rpc, {
      getRootPath: () => '/tmp',
      getName: () => 'test-ws',
      findFiles: vi.fn<(pattern: string) => Promise<string[]>>(),
    })
    registerToolRpcHandlers(rpc, {
      toolRegistry: toolRegistry as never,
    })
    registerHookRpcHandlers(rpc, {
      hookRegistry: hookRegistry as never,
      getDescriptor: () => undefined,
    })
  })

  let seq = 500000
  /** dispatch 一条畸形 params，断言返回结构化错误（error.code = INVALID_*）且 message 含字段名 */
  async function expectInvalid(method: string, params: Record<string, unknown>, code: string, fieldHint: string): Promise<void> {
    await rpc.dispatch('w1', { jsonrpc: '2.0', id: ++seq, method, params })
    const responses = port.messages.filter(m => m.type === 'rpc' && (m as { response?: unknown }).response)
    const last = responses[responses.length - 1] as { response: { error?: { code?: unknown; message?: string } } }
    expect(last.response.error, `${method} 畸形输入必须返回错误响应`).toBeDefined()
    expect(last.response.error?.code, `${method} 错误码`).toBe(code)
    expect(last.response.error?.message, `${method} 错误 message 含字段名（可指导插件作者修正）`).toContain(fieldHint)
  }

  it('CT-U1 工具函数 asString/asSafeKey/asBoundedString：正例收窄返回，反例抛 INVALID_* 错误码', () => {
    // asString：正例原样收窄；错类型抛 INVALID_F（code 在 err.code）
    expect(asString('x', 'f')).toBe('x')
    expect(() => asString(42, 'f')).toThrow(/Invalid f: expected a string/)
    try {
      asString(42, 'f')
      expect.unreachable('asString 应抛错')
    } catch (e) {
      expect((e as { code?: string }).code).toBe('INVALID_F')
    }

    // asSafeKey：白名单内放行；路径分隔符 / ':' / 超长 / 错类型全拒
    expect(asSafeKey('a.b_c-1', 'key')).toBe('a.b_c-1')
    for (const bad of ['../evil', 'a/b', 'a:b', 'a b', '', 'x'.repeat(129), 42, null]) {
      try {
        asSafeKey(bad, 'sessionId')
        expect.unreachable(`asSafeKey 应拒绝 ${String(bad)}`)
      } catch (e) {
        expect((e as { code?: string }).code).toBe('INVALID_SESSION_ID')
      }
    }

    // asBoundedString：上限内放行；按 UTF-8 字节数（非字符数）计长
    expect(asBoundedString('abc', 'message', 8)).toBe('abc')
    expect(asBoundedString('你'.repeat(2), 'message', 8)).toBe('你你') // 6 字节 ≤ 8
    for (const [value, maxBytes] of [['123456789', 8], ['你'.repeat(3), 8]] as const) {
      try {
        asBoundedString(value, 'message', maxBytes)
        expect.unreachable('asBoundedString 应抛错')
      } catch (e) {
        expect((e as { code?: string }).code).toBe('INVALID_MESSAGE')
      }
    }
  })

  it('CT-U1 标识符域（storage/config/sessionData/session/commands/hooks/tools）：越界键/错类型/缺字段全部 INVALID_*', async () => {
    await expectInvalid('plugin.storage.global.set', { pluginId: 'p', key: 'k/../..', value: 1 }, 'INVALID_KEY', 'key')
    await expectInvalid('plugin.storage.global.get', { pluginId: '../p', key: 'k' }, 'INVALID_PLUGIN_ID', 'pluginId')
    await expectInvalid('plugin.storage.workspace.get', { pluginId: 'p' }, 'INVALID_KEY', 'key')
    await expectInvalid('plugin.config.get', { pluginId: 'p', key: 'a:b' }, 'INVALID_KEY', 'key')
    await expectInvalid('plugin.config.getAll', { pluginId: {} }, 'INVALID_PLUGIN_ID', 'pluginId')
    await expectInvalid('plugin.config.set', { pluginId: 'p' }, 'INVALID_KEY', 'key')
    await expectInvalid('plugin.sessionData.set', { sessionId: '../x', key: 'k', value: 1 }, 'INVALID_SESSION_ID', 'sessionId')
    await expectInvalid('plugin.sessionData.keys', { sessionId: [] }, 'INVALID_SESSION_ID', 'sessionId')
    await expectInvalid('plugin.sessions.get', { sessionId: '../../etc' }, 'INVALID_SESSION_ID', 'sessionId')
    await expectInvalid('plugin.sessions.sendMessage', { sessionId: 's1', role: 'user', content: 42 }, 'INVALID_CONTENT', 'content')
    await expectInvalid(COMMAND_RPC_METHODS.register, { pluginId: '../evil', command: { id: 'x' }, handlerId: 'h' }, 'INVALID_PLUGIN_ID', 'pluginId')
    await expectInvalid(COMMAND_RPC_METHODS.register, { pluginId: 'p', command: 'not-object', handlerId: 'h' }, 'INVALID_COMMAND', 'command')
    await expectInvalid(COMMAND_RPC_METHODS.unregister, { pluginId: 'p' }, 'INVALID_COMMAND_ID', 'commandId')
    await expectInvalid(COMMAND_RPC_METHODS.invokeResult, { handlerId: 42 }, 'INVALID_HANDLER_ID', 'handlerId')
    await expectInvalid(SESSION_EVENT_METHODS[0], { pluginId: 'p' }, 'INVALID_HANDLER_ID', 'handlerId')
    await expectInvalid(SESSION_EVENT_METHODS[1], { pluginId: 'p', handlerId: 123 }, 'INVALID_HANDLER_ID', 'handlerId')
    await expectInvalid('plugin.sessions.unregisterCreate', {}, 'INVALID_HANDLER_ID', 'handlerId')
    await expectInvalid('plugin.sessions.unregisterDestroy', { handlerId: 'a/b' }, 'INVALID_HANDLER_ID', 'handlerId')
    await expectInvalid('plugin.hooks.register', { pluginId: 'p', handlerId: 'h' }, 'INVALID_HOOK_TYPE', 'hookType')
    await expectInvalid('plugin.hooks.unregister', { hookType: 'onPiEvent' }, 'INVALID_HANDLER_ID', 'handlerId')
    await expectInvalid('plugin.tools.register', { pluginId: 'p', name: 'x:y' }, 'INVALID_NAME', 'name')
    await expectInvalid('plugin.tools.register', { pluginId: 'p' }, 'INVALID_NAME', 'name')
    await expectInvalid('plugin.tools.unregister', { toolKey: 42 }, 'INVALID_TOOL_KEY', 'toolKey')
  })

  it('CT-U1 文本域（ui/notify/agent/workspace/views）：错类型/缺字段/超长全部 INVALID_*', async () => {
    await expectInvalid('plugin.ui.showSelect', { pluginId: 'p', title: 't', options: 'nope' }, 'INVALID_OPTIONS', 'options')
    await expectInvalid('plugin.ui.showSelect', { pluginId: 'p', title: 't', options: ['a', 42] }, 'INVALID_OPTIONS', 'options')
    await expectInvalid('plugin.ui.showConfirm', { pluginId: 'p', title: 't', message: [] }, 'INVALID_MESSAGE', 'message')
    await expectInvalid('plugin.ui.showInput', { pluginId: 'p' }, 'INVALID_TITLE', 'title')
    await expectInvalid('plugin.ui.notify', { pluginId: 'p', level: 'info', message: {} }, 'INVALID_MESSAGE', 'message')
    await expectInvalid('plugin.notify', { level: 'info', message: 'x' }, 'INVALID_PLUGIN_ID', 'pluginId')
    await expectInvalid('plugin.notify', { pluginId: 'p', level: 'info', message: {} }, 'INVALID_MESSAGE', 'message')
    await expectInvalid('plugin.agent.setModel', { model: {} }, 'INVALID_MODEL', 'model')
    await expectInvalid('plugin.agent.setThinkingLevel', {}, 'INVALID_LEVEL', 'level')
    await expectInvalid('plugin.workspace.findFiles', { pattern: 999 }, 'INVALID_PATTERN', 'pattern')
    await expectInvalid('plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', guiTree: 'not-array' }, 'INVALID_GUI_TREE', 'guiTree')
    await expectInvalid('plugin.views.update', { pluginId: 'p', guiTree: [] }, 'INVALID_VIEW_ID', 'viewId')
    // [U2] 归属二选一：sessionId / mountId 都缺（或都给）→ INVALID_VIEW_SCOPE，
    // 不再回落活跃会话猜测
    await expectInvalid('plugin.views.update', { pluginId: 'p', viewId: 'v', guiTree: [] }, 'INVALID_VIEW_SCOPE', 'sessionId')
    await expectInvalid('plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', mountId: 'provider.authorize', guiTree: [] }, 'INVALID_VIEW_SCOPE', 'mountId')
    // [composer-tray-protocol D7] meta 形状非法 → INVALID_VIEW_META（非对象 / 已知键类型错）
    await expectInvalid('plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', guiTree: [], meta: 'badge-text' }, 'INVALID_VIEW_META', 'meta')
    await expectInvalid('plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', guiTree: [], meta: { badge: 42 } }, 'INVALID_VIEW_META', 'badge')
    await expectInvalid('plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', guiTree: [], meta: { status: 'bogus' } }, 'INVALID_VIEW_META', 'status')
    await expectInvalid('plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', guiTree: [], meta: { progress: { current: 'x', total: 2 } } }, 'INVALID_VIEW_META', 'progress')
    // [composer-tray-protocol D6] 会话域存储资格：viewId 未命中本插件清单声明 → UNDECLARED_VIEW_ID
    //（declaredViews 端口在本 harness 返回空——无声明副本即拒；文案附补声明指引）
    await expectInvalid('plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', guiTree: [] }, 'UNDECLARED_VIEW_ID', 'contributes.views')
  })

  it('CT-U1 畸形输入零写副作用：全部写通道未被调用、注册表零条目（不落盘不毒化）', async () => {
    const malformed: Array<[string, Record<string, unknown>]> = [
      ['plugin.storage.global.set', { pluginId: 'p', key: '../k', value: 1 }],
      ['plugin.config.set', { pluginId: 'p', key: '../k', value: 1 }],
      ['plugin.sessionData.set', { sessionId: '../s', key: 'k', value: 1 }],
      ['plugin.sessions.sendMessage', { sessionId: '../s', role: 'user', content: 'x' }],
      ['plugin.sessions.sendMessage', {}],
      ['plugin.notify', { pluginId: 'p', level: 'info', message: 42 }],
      ['plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', guiTree: {} }],
      ['plugin.views.update', { pluginId: 'p', viewId: 'v', sessionId: 's1', guiTree: [], meta: { badge: 42 } }],
      ['plugin.agent.setModel', { model: 42 }],
      ['plugin.commands.register', { pluginId: 'p', command: { id: 'x' }, handlerId: 42 }],
      ['plugin.tools.register', { pluginId: 'p', name: {}}],
      ['plugin.hooks.register', { pluginId: 'p', hookType: 42, handlerId: 'h' }],
    ]
    for (const [method, params] of malformed) {
      await rpc.dispatch('w1', { jsonrpc: '2.0', id: ++seq, method, params })
    }

    expect(effects.storageSet).not.toHaveBeenCalled()
    expect(effects.configSet).not.toHaveBeenCalled()
    expect(effects.sessionDataSet).not.toHaveBeenCalled()
    expect(effects.messageSent).not.toHaveBeenCalled()
    expect(effects.notifySent).not.toHaveBeenCalled()
    expect(effects.viewUpdated).not.toHaveBeenCalled()
    expect(effects.setModel).not.toHaveBeenCalled()
    expect(effects.syncTools).not.toHaveBeenCalled()
    expect(commandRegistry.size).toBe(0)
    expect(toolRegistry.size).toBe(0)
    expect(hookRegistry.size).toBe(0)
  })
})

// ══════════════════════════════════════════════════════════════════
// S3-W4 — CT-D3 限流与大小上限
// ══════════════════════════════════════════════════════════════════

describe('CT-D3 限流与防毒化（notify 令牌桶 / 大小上限）', () => {
  it('CT-D3 NotifyRateLimiter 默认 20 条/s（shared SSOT）：瞬时突发 20 条放行、第 21 条拒、每插件独立分桶、1s 后配额恢复（nowMs 注入）', () => {
    const limiter = new NotifyRateLimiter()
    // 默认值来自 shared SSOT（可配置性：config 暴露且等于 PLUGIN_NOTIFY_LIMITS）
    expect(limiter.config.ratePerSec).toBe(PLUGIN_NOTIFY_LIMITS.NOTIFY_RATE_PER_SEC)
    expect(limiter.config.ratePerSec).toBe(20)

    const t0 = 1_000_000
    for (let i = 0; i < 20; i++) {
      expect(limiter.tryAcquire('p1', t0), `第 ${i + 1} 条应放行（容量=速率，可瞬时突发）`).toBe(true)
    }
    expect(limiter.tryAcquire('p1', t0), '第 21 条超限应丢弃').toBe(false)
    expect(limiter.tryAcquire('p2', t0), '每插件独立分桶：p1 超限不连坐 p2').toBe(true)
    // 半秒后按速率补充 0.5×20=10 个令牌：可再取 10 条，第 11 条拒
    for (let i = 0; i < 10; i++) {
      expect(limiter.tryAcquire('p1', t0 + 500)).toBe(true)
    }
    expect(limiter.tryAcquire('p1', t0 + 500), '补充的 10 个令牌耗尽后仍拒').toBe(false)
    expect(limiter.tryAcquire('p1', t0 + 1000), '再过半秒又补充 10 个令牌，恢复放行').toBe(true)
  })

  it('CT-D3 常量可配置：构造参数覆盖默认值（ratePerSec=5 时第 6 条拒）', () => {
    const limiter = new NotifyRateLimiter({ ratePerSec: 5 })
    expect(limiter.config.ratePerSec).toBe(5)
    for (let i = 0; i < 5; i++) expect(limiter.tryAcquire('p', 0)).toBe(true)
    expect(limiter.tryAcquire('p', 0)).toBe(false)
  })

  it('CT-D3 plugin.notify 超限丢弃并记日志（真实 dispatch 链路，20/s 打满后第 21 条丢弃 + warn）', async () => {
    // fake Date 固定时钟（toFake 精确限定 Date，不动 setTimeout）：guardNotifyParams
    // 默认 nowMs=Date.now()，令牌桶按真实 elapsed 墙钟补充令牌——满并行 + coverage
    // 插桩下 21 条 await dispatch 的墙上耗时可能 >1s，桶被补满后第 21 条意外放行
    // （gate-suite round 2 实测时序脆弱）。固定后放行/丢弃仅由条数决定，与调度快慢无关。
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const rpc = new PluginRpcServer()
      const port = createMockPort()
      rpc.registerWorker('w1', port)
      const notify = vi.fn()
      registerNotifyRpcHandler(rpc, { notify })

      const dispatchNotify = (i: number) =>
        rpc.dispatch('w1', {
          jsonrpc: '2.0',
          id: 700000 + i,
          method: 'plugin.notify',
          params: { pluginId: 'storm', level: 'info', message: `m${i}` },
        })

      for (let i = 0; i < 20; i++) await dispatchNotify(i)
      expect(notify).toHaveBeenCalledTimes(20)

      await dispatchNotify(20)
      expect(notify, '超限第 21 条被丢弃（notify 不再被调用）').toHaveBeenCalledTimes(20)
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('rate limit 20/s exceeded'))
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('storm'))

      warnSpy.mockRestore()
    } finally {
      vi.useRealTimers()
    }
  })

  it('CT-D3 notify message >8KB 拒（INVALID_MESSAGE），8KB 整放行', async () => {
    const rpc = new PluginRpcServer()
    const port = createMockPort()
    rpc.registerWorker('w1', port)
    const notify = vi.fn()
    registerNotifyRpcHandler(rpc, { notify })

    // 8KB 整（默认值 + 1 字节越界；边界值本体合法）
    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 710001, method: 'plugin.notify',
      params: { pluginId: 'p', level: 'info', message: 'x'.repeat(PLUGIN_NOTIFY_LIMITS.NOTIFY_MESSAGE_MAX_BYTES) },
    })
    expect(notify).toHaveBeenCalledTimes(1)

    await rpc.dispatch('w1', {
      jsonrpc: '2.0', id: 710002, method: 'plugin.notify',
      params: { pluginId: 'p', level: 'info', message: 'x'.repeat(PLUGIN_NOTIFY_LIMITS.NOTIFY_MESSAGE_MAX_BYTES + 1) },
    })
    expect(notify, '>8KB 条目被拒，不触达 notify').toHaveBeenCalledTimes(1)
    const responses = port.messages.filter(m => m.type === 'rpc' && (m as { response?: unknown }).response)
    const last = responses[responses.length - 1] as { response: { error?: { code?: unknown } } }
    expect(last.response.error?.code).toBe('INVALID_MESSAGE')
  })

})

});
})

// ======================================================================
// ← src/services/session/__tests__/session-lifecycle.test.ts
// ======================================================================
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-lifecycle', () => {
beforeEach(() => {
  childProcessMock.real = true
})
/**
 * session-lifecycle：同被测对象多测试文件合并产物（round5-g 测试提速整合）。
 * 来源（各来源节以基名 describe 包裹，节内顶层 hook/helper 随节下沉）：
 *   - session-lifecycle.test.ts
 *   - session-artifact-cascade.test.ts
 *   - session-lifecycle-rename-inactive.test.ts
 *   - session-lifecycle-thinking.test.ts
 *   - session-lifecycle-w11.test.ts
 * 运行：cd packages/runtime && TAIJI_SKIP_REAL_PI=1 npx vitest run src/services/session/__tests__/session-lifecycle.test.ts
 */




// ════════════════ 来源(主产物): session-lifecycle.test.ts ════════════════
/**
 * SessionLifecycle 合并测试（create 幂等 / label 持久化分流 / registerSession 三件套 /
 * surface 落地管道）。
 *
 * 来源（分节注释见内）：
 * - session-lifecycle-create-idempotency（create clientUuid 幂等 + CreateIdempotencyRegistry）
 * - session-lifecycle-create-label（create label 持久化分流 A'）
 * - session-lifecycle-register（registerSession 三件套 S3 写点归位）
 * - session-lifecycle-surface（W3 surface 落地 + §5-W3 完成判据④）
 *
 * 簇内其余成员（restore-seeding / item13-w5-behavior / deletebycwd / test 根
 * session-lifecycle）未并入：见 round5-g 执行报告复筛记录。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/session-lifecycle.test.ts
 */

beforeEach(() => {
  vi.clearAllMocks()
})

// ════════════════ 来源: session-lifecycle-create-idempotency.test.ts ════════════════

/** 构造最小 create 环境：每次 spawn 产唯一 pi session id（建号数经 id 集合断言）。 */
function makeIdempotencyCreateEnv(opts?: { failGetStateOnce?: boolean }) {
  let seq = 0
  let failNextGetState = opts?.failGetStateOnce ?? false
  const setSessionName = vi.fn(async (_name: string) => ({ success: true }))
  const pm = {
    createSession: vi.fn(async () => {
      seq += 1
      const sid = `pi-sid-${seq}`
      return {
        exited: false,
        getState: vi.fn(async () => {
          if (failNextGetState) {
            failNextGetState = false
            throw new Error('get_state boom')
          }
          return { sessionId: sid, sessionFile: join(tmpdir(), 'taiji-sl-p9-s.jsonl') }
        }),
        setSessionName,
      }
    }),
    rekey: vi.fn(),
    destroySession: vi.fn(async () => undefined),
    getClient: vi.fn(() => undefined),
  } as unknown as IProcessManager

  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => []),
    getSkillPaths: vi.fn(() => []),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    toSummary: vi.fn((s: { id: string; label: string; cwd: string }): SessionSummary => ({
      id: s.id, label: s.label, cwd: s.cwd, status: 'active' as const,
      lastActiveAt: 1,
    })),
    notifySessionCreated: vi.fn(),
    findScannedSession: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    removeSessionEntry: vi.fn(),
    getActiveSummaries: vi.fn(() => []),
  }

  const configStore = { getDefaultModel: vi.fn(() => 'prov/model') } as unknown as IConfigStore
  const sessionStore = {
    refreshAll: vi.fn(),
    invalidateScanCache: vi.fn(),
    persistPresetBinding: vi.fn(),
    persistProjectBinding: vi.fn(),
    persistAgentBinding: vi.fn(),
  } as unknown as ISessionStore
  const workspaceService = { record: vi.fn() } as unknown as WorkspaceService
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }

  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
  return { lifecycle, pm }
}

/** 供 registry 单元用的可辨识 summary。 */
function summaryOf(id: string): SessionSummary {
  return {
    id, label: 'L', cwd: '/w', status: 'idle',
    lastActiveAt: 1,
  }
}

describe('create clientUuid 幂等（发现 B，SessionLifecycle 集成）', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('① 顺序重试：同 uuid 两次 create → 同一 session，只 spawn 一次、只建一号', async () => {
    const { lifecycle, pm } = makeIdempotencyCreateEnv()
    const cwd = mkdtempSync(join(tmpdir(), 'cidem-seq-'))

    const s1 = await lifecycle.create(cwd, 'L', { clientUuid: 'u-seq-1' })
    const s2 = await lifecycle.create(cwd, 'L', { clientUuid: 'u-seq-1' })

    expect(pm.createSession).toHaveBeenCalledTimes(1)
    expect(s2.id).toBe(s1.id)
    // 只建一号：sessions Map 恰含唯一 id（无重复/幽灵条目）
    expect([...lifecycle.keys()]).toEqual([s1.id])
  })

  it('① 并发 in-flight：同 uuid 双发 → 共用同一在途创建，只 spawn 一次', async () => {
    const { lifecycle, pm } = makeIdempotencyCreateEnv()
    const cwd = mkdtempSync(join(tmpdir(), 'cidem-conc-'))

    const [a, b] = await Promise.all([
      lifecycle.create(cwd, 'L', { clientUuid: 'u-conc-1' }),
      lifecycle.create(cwd, 'L', { clientUuid: 'u-conc-1' }),
    ])

    expect(pm.createSession).toHaveBeenCalledTimes(1)
    expect(a.id).toBe(b.id)
    expect([...lifecycle.keys()]).toEqual([a.id])
  })

  it('② 不同 uuid / 无 uuid → 各自独立创建（回归：uuid 缺省行为与旧版一致）', async () => {
    const { lifecycle, pm } = makeIdempotencyCreateEnv()
    const cwd = mkdtempSync(join(tmpdir(), 'cidem-distinct-'))

    const a = await lifecycle.create(cwd, 'L', { clientUuid: 'u-a' })
    const b = await lifecycle.create(cwd, 'L', { clientUuid: 'u-b' })
    const c = await lifecycle.create(cwd, 'L')
    const d = await lifecycle.create(cwd, 'L')

    expect(pm.createSession).toHaveBeenCalledTimes(4)
    expect(new Set([a.id, b.id, c.id, d.id]).size).toBe(4)
    expect([...lifecycle.keys()]).toHaveLength(4)
  })

  it('③ 同 uuid 重试恒复用已落定结果（进程生命周期内有效）', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { lifecycle, pm } = makeIdempotencyCreateEnv()
    const cwd = mkdtempSync(join(tmpdir(), 'cidem-ttl-'))

    const s1 = await lifecycle.create(cwd, 'L', { clientUuid: 'u-ttl-1' })
    const reused = await lifecycle.create(cwd, 'L', { clientUuid: 'u-ttl-1' })
    expect(reused.id).toBe(s1.id)
    expect(pm.createSession).toHaveBeenCalledTimes(1)

    // 时间推进不失效（无 TTL——保留表只受容量上限约束）
    vi.setSystemTime(Date.now() + 10 * 60 * 1000)
    const again = await lifecycle.create(cwd, 'L', { clientUuid: 'u-ttl-1' })
    expect(again.id).toBe(s1.id)
    expect(pm.createSession).toHaveBeenCalledTimes(1)
  })

  it('补：create 失败即清登记——同 uuid 重试重新创建（失败不缓存）', async () => {
    const { lifecycle, pm } = makeIdempotencyCreateEnv({ failGetStateOnce: true })
    const cwd = mkdtempSync(join(tmpdir(), 'cidem-fail-'))

    await expect(lifecycle.create(cwd, 'L', { clientUuid: 'u-fail-1' })).rejects.toThrow(
      'Failed to get session state from pi',
    )
    // 失败分支 safeDestroy 清场（错误清理路径，M3/readBackCreateState 契约）
    expect(pm.destroySession).toHaveBeenCalledTimes(1)

    const s = await lifecycle.create(cwd, 'L', { clientUuid: 'u-fail-1' })
    expect(pm.createSession).toHaveBeenCalledTimes(2)
    expect(s.id).toBe('pi-sid-2')
    expect([...lifecycle.keys()]).toEqual(['pi-sid-2'])
  })
})

describe('CreateIdempotencyRegistry 回收策略（登记清单有界）', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('in-flight 共用同一 Promise（exec 恰一次），落定后重试复用', async () => {
    const registry = new CreateIdempotencyRegistry()
    let resolveExec!: (s: SessionSummary) => void
    const exec = vi.fn(
      () => new Promise<SessionSummary>((resolve) => { resolveExec = resolve }),
    )

    const p1 = registry.run('k1', exec)
    const p2 = registry.run('k1', exec)
    expect(exec).toHaveBeenCalledTimes(1)
    resolveExec(summaryOf('s1'))
    // 同一 Promise 实例（不只是等值结果）
    expect(p2).toBe(p1)
    await expect(p1).resolves.toEqual(summaryOf('s1'))
    expect(registry.size).toBe(1)
  })

  it('失败即清：reject 后登记移除，同 key 重试执行新创建', async () => {
    const registry = new CreateIdempotencyRegistry()
    const failing = vi.fn(() => Promise.reject(new Error('spawn boom')))

    await expect(registry.run('k2', failing)).rejects.toThrow('spawn boom')
    expect(registry.size).toBe(0)

    const ok = vi.fn(() => Promise.resolve(summaryOf('s2')))
    await expect(registry.run('k2', ok)).resolves.toEqual(summaryOf('s2'))
    expect(ok).toHaveBeenCalledTimes(1)
  })

  it('成功记录无时间过期：时间推进后同 key 重试仍命中缓存', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const registry = new CreateIdempotencyRegistry()
    const exec = vi.fn(() => Promise.resolve(summaryOf('s3')))

    await registry.run('k3', exec)
    expect(registry.size).toBe(1)

    vi.setSystemTime(Date.now() + 10 * 60 * 1000)
    await registry.run('k3', exec)
    expect(exec).toHaveBeenCalledTimes(1)
    expect(registry.size).toBe(1)
  })

  it('容量上限：超 MAX_ENTRIES 驱逐最老（Map 插入序），被驱逐 key 重试退化为新建', async () => {
    const registry = new CreateIdempotencyRegistry()
    const exec = vi.fn(() => Promise.resolve(summaryOf('s')))

    for (let i = 0; i < CREATE_IDEMPOTENCY_MAX_ENTRIES + 1; i++) {
      await registry.run(`k-${i}`, exec)
    }
    expect(registry.size).toBe(CREATE_IDEMPOTENCY_MAX_ENTRIES)

    // 最老（k-0）已被驱逐 → 重新执行；最新（k-MAX）仍在 → 命中缓存不再执行
    const callsBefore = exec.mock.calls.length
    await registry.run('k-0', exec)
    expect(exec.mock.calls.length).toBe(callsBefore + 1)
    await registry.run(`k-${CREATE_IDEMPOTENCY_MAX_ENTRIES}`, exec)
    expect(exec.mock.calls.length).toBe(callsBefore + 1)
  })
})

// ════════════════ 来源: session-lifecycle-create-label.test.ts ════════════════

/** 构造最小 create 环境：pi client 只需 getState/setSessionName，svc mock 全链路。 */
function makeLabelCreateEnv() {
  const setSessionName = vi.fn(async (_name: string) => ({ success: true }))
  const client = {
    getState: vi.fn(async () => ({ sessionId: 'pi-sid-1', sessionFile: join(tmpdir(), 'taiji-sl-p9-s.jsonl') })),
    setSessionName,
  }
  const pm = {
    createSession: vi.fn(async () => client),
    rekey: vi.fn(),
    destroySession: vi.fn(async () => undefined),
    getClient: vi.fn(() => client),
  } as unknown as IProcessManager

  // S2 ISP 化：结构性满足 lifecycle 窄接口，无强转；getExtensionPaths 改 async /
  // toSummary 补必填字段系消强转后暴露的形状修复。S3 写点归位：注册走真
  // registerSession（svc.initializeManagedSession 已从接口移除）。
  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => []),
    getSkillPaths: vi.fn(() => []),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    toSummary: vi.fn(() => ({
      id: 'pi-sid-1', label: 'L', cwd: '/w', status: 'active' as const,
      lastActiveAt: 1, modelId: 'prov/model', tokenCount: 0,
    })),
    notifySessionCreated: vi.fn(),
    findScannedSession: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    removeSessionEntry: vi.fn(),
    getActiveSummaries: vi.fn(() => []),
  }

  const configStore = { getDefaultModel: vi.fn(() => 'prov/model') } as unknown as IConfigStore
  const sessionStore = {
    refreshAll: vi.fn(),
    invalidateScanCache: vi.fn(),
    persistPresetBinding: vi.fn(),
    persistProjectBinding: vi.fn(),
    persistAgentBinding: vi.fn(),
  } as unknown as ISessionStore
  const workspaceService = { record: vi.fn() } as unknown as WorkspaceService

  // S3 写点归位：注册走真 registerSession（svc.initializeManagedSession 已从接口移除），
  // 装配依赖注入 fake adapterFactory。
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }

  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
  return { lifecycle, setSessionName }
}

describe('SessionLifecycle.create label 持久化分流（A\')', () => {
  it('A\' 核心：默认（前端派生预览名）不调 setSessionName，预览名只进内存 label（display-only）', async () => {
    const { lifecycle, setSessionName } = makeLabelCreateEnv()
    const cwd = mkdtempSync(join(tmpdir(), 'aprime-create-'))

    await lifecycle.create(cwd, '修复登录bu…')

    // 持久化零调用——pi 内存 sessionName 保持空，auto-rename 防覆盖检查照常通过
    expect(setSessionName).not.toHaveBeenCalled()
    // display 不回归：内存 session.label 仍是预览名（侧栏当前会话显示不变）。
    // S3 迁移：断言观察点从 svc.initializeManagedSession 传参随迁为真 registerSession
    // 的注册结果（Map 记录字段），断言语义不变。
    const session = lifecycle.get('pi-sid-1')
    expect(session?.label).toBe('修复登录bu…')
    expect(session?.cwd).toBe(cwd)
    expect(session?.sessionFilePath).toBe(join(tmpdir(), 'taiji-sl-p9-s.jsonl'))
  })

  it('persistLabel=true（handoff/agent-managed 语义名）→ setSessionName(label) 恰调一次', async () => {
    const { lifecycle, setSessionName } = makeLabelCreateEnv()
    const cwd = mkdtempSync(join(tmpdir(), 'aprime-persist-'))

    await lifecycle.create(cwd, 'handoff from src', { persistLabel: true })

    expect(setSessionName).toHaveBeenCalledTimes(1)
    expect(setSessionName).toHaveBeenCalledWith('handoff from src')
  })

  it('persistLabel=true 但 label undefined → no-op（agent 未传 label 的 managed session）', async () => {
    const { lifecycle, setSessionName } = makeLabelCreateEnv()
    const cwd = mkdtempSync(join(tmpdir(), 'aprime-nolabel-'))

    await lifecycle.create(cwd, undefined, { persistLabel: true })

    expect(setSessionName).not.toHaveBeenCalled()
  })

  it('setSessionName RPC reject → 不阻断 create（best-effort 降级，label 留内存显示）', async () => {
    const { lifecycle, setSessionName } = makeLabelCreateEnv()
    setSessionName.mockRejectedValueOnce(new Error('rpc down'))
    const cwd = mkdtempSync(join(tmpdir(), 'aprime-rpcfail-'))

    const summary = await lifecycle.create(cwd, 'handoff from src', { persistLabel: true })

    expect(setSessionName).toHaveBeenCalledTimes(1)
    expect(summary).toMatchObject({ id: 'pi-sid-1' })
  })
})

// ════════════════ 来源: session-lifecycle-register.test.ts ════════════════

function makeRegisterTestEnv() {
  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => []),
    getSkillPaths: vi.fn(() => []),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    toSummary: vi.fn(),
    notifySessionCreated: vi.fn(),
    findScannedSession: vi.fn(() => undefined),
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    removeSessionEntry: vi.fn(),
    getActiveSummaries: vi.fn(() => []),
  }
  const pm = {} as unknown as IProcessManager
  const configStore = {
    getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
  } as unknown as IConfigStore
  const sessionStore = {} as unknown as ISessionStore
  const workspaceService = {} as unknown as WorkspaceService

  const attach = vi.fn()
  const detach = vi.fn()
  let capturedSend: ((msg: ServerMessage) => void) | undefined
  const adapterFactory = vi.fn((_id: string, send: (msg: ServerMessage) => void) => {
    capturedSend = send
    return { attach, detach } as unknown as IEventAdapter
  })
  const busPublish = vi.fn()
  const broadcastGlobal = vi.fn()
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory,
    getMessageBus: () => ({ publish: busPublish }) as never,
    broadcastGlobal,
  }

  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
  return {
    lifecycle, svc, configStore, attach, detach, adapterFactory,
    busPublish, broadcastGlobal,
    getSend: () => capturedSend,
    client: {} as unknown as IPiEngine,
  }
}

describe('SessionLifecycle.registerSession（S3 写点归位）', () => {
  it('注册成功：构造完整 session 记录（含 adapter 句柄 + modelOverride 优先）并返回', async () => {
    const env = makeRegisterTestEnv()
    const session = await env.lifecycle.registerSession(
      's1', env.client, '/repo', '测试', '/repo/s1.jsonl', 'parent-1', 'entry-9', 'ov/m1',
    )
    expect(session).toMatchObject({
      id: 's1', cwd: '/repo', label: '测试', modelId: 'ov/m1',
      sessionFilePath: '/repo/s1.jsonl', surface: 'sidebar',
      parentSession: 'parent-1', forkEntryId: 'entry-9',
    })
    expect(session.adapter).toBeDefined()
    // adapter 经 adapterFactory 装配并 attach（#8 G1：cwd 透传工厂）
    expect(env.adapterFactory).toHaveBeenCalledWith('s1', expect.any(Function), '/repo')
    expect(env.attach).toHaveBeenCalledWith(env.client)
  })

  it('注册成功：无 modelOverride 时 fallback configStore 默认模型', async () => {
    const env = makeRegisterTestEnv()
    const session = await env.lifecycle.registerSession('s2', env.client, '/repo', 't')
    expect(session.modelId).toBe('p/m')
  })

  it('Map 写入：ISessionRegistry 只读侧（get/has/keys/values）可见新条目', async () => {
    const env = makeRegisterTestEnv()
    await env.lifecycle.registerSession('s3', env.client, '/repo', 't')
    expect(env.lifecycle.has('s3')).toBe(true)
    expect(env.lifecycle.get('s3')?.id).toBe('s3')
    expect(Array.from(env.lifecycle.keys())).toEqual(['s3'])
    expect(Array.from(env.lifecycle.values()).map((s) => s.id)).toEqual(['s3'])
  })

  it('onSessionRegistered 同步直发：sessions.set 先于扇出，无 microtask 延迟', async () => {
    const env = makeRegisterTestEnv()
    let visibleDuringEmit: boolean | undefined
    env.lifecycle.onSessionRegistered((id) => {
      // 订阅者执行时 Map 条目已写入（set → emit 顺序）且未延迟到微任务
      visibleDuringEmit = env.lifecycle.has(id)
    })
    // 刻意不 await：同步直发 = registerSession 返回的 promise 落定前扇出已完成
    const pending = env.lifecycle.registerSession('s4', env.client, '/repo', 't')
    expect(visibleDuringEmit).toBe(true)
    await pending
  })

  it('onSessionRegistered 多订阅者按注册顺序扇出', async () => {
    const env = makeRegisterTestEnv()
    const order: string[] = []
    env.lifecycle.onSessionRegistered(() => { order.push('first') })
    env.lifecycle.onSessionRegistered(() => { order.push('second') })
    await env.lifecycle.registerSession('s5', env.client, '/repo', 't')
    expect(order).toEqual(['first', 'second'])
  })

  it('扇出异常直接传播：订阅者 throw → registerSession reject，中断后续订阅者，Map 条目已写入', async () => {
    const env = makeRegisterTestEnv()
    env.lifecycle.onSessionRegistered(() => { throw new Error('subscriber boom') })
    const after = vi.fn()
    env.lifecycle.onSessionRegistered(after)

    await expect(env.lifecycle.registerSession('s6', env.client, '/repo', 't')).rejects.toThrow('subscriber boom')

    // 不设异常隔离：第一个订阅者异常中断后续（顺序调用语义，与迁移前 Facade 体内
    // registerReplicatedStates → ensureRecordEntriesCache 顺序调用等价）
    expect(after).not.toHaveBeenCalled()
    // sessions.set 先于扇出（迁移前行为：内联注册序列抛错时 Map 已写入）
    expect(env.lifecycle.has('s6')).toBe(true)
  })

  it('send 闭包窄依赖：带 sid payload 走 bus publish，无 sid 走 broadcastGlobal 兜底', async () => {
    const env = makeRegisterTestEnv()
    await env.lifecycle.registerSession('s7', env.client, '/repo', 't')
    const send = env.getSend()
    expect(send).toBeDefined()

    const withSid: ServerMessage = { type: 'message.delta', payload: { sessionId: 's7' } } as unknown as ServerMessage
    send!(withSid)
    expect(env.busPublish).toHaveBeenCalledWith('s7', withSid)
    // send 闭包自身不触达 broadcastGlobal（带 sid 走 publish）。注：registerSession 汇聚点
    // 原 session.surfaces 全局广播（W4a 判别器通道）已随 W4b 收编按协议收缩删除——
    // 抑制类判别改读 session.list {surface:'btw'} 拉取缓存（设计 §5-W4b 四步之③）。
    expect(env.broadcastGlobal.mock.calls).toEqual([])

    const noSid: ServerMessage = { type: 'message.delta', payload: {} } as unknown as ServerMessage
    send!(noSid)
    expect(env.broadcastGlobal).toHaveBeenCalledWith(noSid)
  })

  it('removeEntry 纯删除：Map 条目消失，不触发任何订阅/通知', async () => {
    const env = makeRegisterTestEnv()
    const registered = vi.fn()
    env.lifecycle.onSessionRegistered(registered)
    await env.lifecycle.registerSession('s9', env.client, '/repo', 't')
    registered.mockClear()

    env.lifecycle.removeEntry('s9')

    expect(env.lifecycle.has('s9')).toBe(false)
    expect(env.svc.removeSessionEntry).not.toHaveBeenCalled() // 销毁 9 步编排不经此处
    expect(registered).not.toHaveBeenCalled() // 纯删除不发事件（设计 D2② 第 ② 步）
  })

  it('clear 纯清空（destroyAll shutdown 路径）：不触发订阅、不触发 dispose 通知', async () => {
    const env = makeRegisterTestEnv()
    const registered = vi.fn()
    env.lifecycle.onSessionRegistered(registered)
    await env.lifecycle.registerSession('s10', env.client, '/repo', 't')
    await env.lifecycle.registerSession('s11', env.client, '/repo', 't')
    registered.mockClear()

    env.lifecycle.clear()

    expect(Array.from(env.lifecycle.keys())).toEqual([])
    expect(registered).not.toHaveBeenCalled()
  })
})

// ════════════════ 来源: session-lifecycle-surface.test.ts ════════════════

function makeSurfaceRegisterEnv() {
  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => []),
    getSkillPaths: vi.fn(() => []),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    toSummary: vi.fn(),
    notifySessionCreated: vi.fn(),
    findScannedSession: vi.fn(() => undefined),
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    removeSessionEntry: vi.fn(),
    getActiveSummaries: vi.fn(() => []),
  }
  const configStore = {
    getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
  } as unknown as IConfigStore
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }
  const lifecycle = new SessionLifecycle(
    svc, {} as unknown as IProcessManager, configStore,
    {} as unknown as ISessionStore, {} as unknown as WorkspaceService, registerDeps,
  )
  return { lifecycle, client: {} as unknown as import('../../ports/pi-engine.js').IPiEngine }
}

/** create 链路环境（全协作者 mock + 真 registerSession 编排；fs 落点 = mkdtemp tmp）。 */
function makeSurfaceCreateEnv() {
  let seq = 0
  const setSessionName = vi.fn(async (_name: string) => ({ success: true }))
  const pm = {
    createSession: vi.fn(async () => {
      seq += 1
      const sid = `pi-sid-${seq}`
      return {
        exited: false,
        getState: vi.fn(async () => ({ sessionId: sid, sessionFile: join(tmpdir(), 'taiji-sl-p9-s.jsonl') })),
        setSessionName,
      }
    }),
    rekey: vi.fn(),
    destroySession: vi.fn(async () => undefined),
    getClient: vi.fn(() => undefined),
  } as unknown as IProcessManager
  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => []),
    getSkillPaths: vi.fn(() => []),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    toSummary: vi.fn((s: { id: string; label: string; cwd: string }): SessionSummary => ({
      id: s.id, label: s.label, cwd: s.cwd, status: 'active' as const, lastActiveAt: 1,
    })),
    notifySessionCreated: vi.fn(),
    findScannedSession: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    removeSessionEntry: vi.fn(),
    getActiveSummaries: vi.fn(() => []),
  }
  const configStore = { getDefaultModel: vi.fn(() => 'prov/model') } as unknown as IConfigStore
  const sessionStore = {
    refreshAll: vi.fn(),
    invalidateScanCache: vi.fn(),
    persistPresetBinding: vi.fn(),
    persistProjectBinding: vi.fn(),
    persistAgentBinding: vi.fn(),
  } as unknown as ISessionStore
  const workspaceService = { record: vi.fn() } as unknown as WorkspaceService
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }
  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
  return { lifecycle, workspaceService }
}

describe('W3 surface 落地：registerSession 尾部参数（不动既有位置参数顺序）', () => {
  it('缺省 surface → 记录 surface=sidebar（主会话默认态）', async () => {
    const { lifecycle, client } = makeSurfaceRegisterEnv()
    const session = await lifecycle.registerSession('s-default', client, '/repo', 't')
    expect(session.surface).toBe('sidebar')
    // ISessionRegistry 只读侧回读（W5 :649 判据切换后的取数形态预演）
    expect(lifecycle.get('s-default')?.surface).toBe('sidebar')
  })

  it('显式传 btw → 记录 surface=btw', async () => {
    const { lifecycle, client } = makeSurfaceRegisterEnv()
    const session = await lifecycle.registerSession(
      'line-1', client, '/repo', 't', '/repo/line-1.jsonl',
      undefined, undefined, undefined, undefined, undefined, 'btw',
    )
    expect(session.surface).toBe('btw')
    expect(lifecycle.get('line-1')).toMatchObject({ surface: 'btw' })
  })

  it('既有 10 位置参数调用形态不受影响（W5 hidden 形参删除后尾部缺省 = sidebar）', async () => {
    const { lifecycle, client } = makeSurfaceRegisterEnv()
    const session = await lifecycle.registerSession(
      's-legacy', client, '/repo', 't', '/repo/s.jsonl',
      'parent-1', 'entry-9', 'ov/m1', { modelId: 'x/y', thinkingLevel: 'high' }, ['/ext/a.js'],
    )
    expect(session).toMatchObject({
      id: 's-legacy', parentSession: 'parent-1', forkEntryId: 'entry-9',
      modelId: 'x/y', thinkingLevel: 'high', surface: 'sidebar',
    })
  })
})

describe('W3 create 链路 surface 管道（§5-W3 完成判据④）', () => {
  it('createNew(cwd, label)（生产主路径不传 surface）→ 注册表记录 surface=sidebar', async () => {
    const { lifecycle } = makeSurfaceCreateEnv()
    const cwd = mkdtempSync(join(tmpdir(), 'w3-surface-create-'))

    const summary = await lifecycle.create(cwd, 't')

    expect(summary.id).toMatch(/^pi-sid-/)
    // §5-W3 ④：runtime 层 create 后回读注册表记录断言 surface === 'sidebar'
    expect(lifecycle.get(summary.id)?.surface).toBe('sidebar')
  })

  it('createNew(cwd, label, { surface: "btw" }) → 管道透传到注册表记录（W5 :649 取数来源）', async () => {
    const { lifecycle } = makeSurfaceCreateEnv()
    const cwd = mkdtempSync(join(tmpdir(), 'w3-surface-btw-'))

    const summary = await lifecycle.create(cwd, 't', { surface: 'btw' })

    expect(lifecycle.get(summary.id)?.surface).toBe('btw')
  })

  it('验收项 13 三态：createNew 工作区历史判据（:649 切 surface === "sidebar" 后）', async () => {
    const { lifecycle, workspaceService } = makeSurfaceCreateEnv()
    const cwd = mkdtempSync(join(tmpdir(), 'w5-workspace-history-'))

    // ① surface:'btw' → 不记录工作区历史（btw 线 cwd = 主会话 cwd，记录会污染最近工作区列表）
    await lifecycle.create(cwd, 't', { surface: 'btw' })
    expect(workspaceService.record).not.toHaveBeenCalled()

    // ② surface:'sidebar' → 记录
    await lifecycle.create(cwd, 't2', { surface: 'sidebar' })
    expect(workspaceService.record).toHaveBeenCalledWith(cwd)

    // ③ 不传 surface（生产主路径）→ 仍记录（防「谓词改读 options 后生产路径静默停记」）
    vi.mocked(workspaceService.record).mockClear()
    await lifecycle.create(cwd, 't3')
    expect(workspaceService.record).toHaveBeenCalledWith(cwd)
  })

  it('判据取数来源 = 注册后记录（lifecycle.get(id).surface），不读 options', async () => {
    const { lifecycle, workspaceService } = makeSurfaceCreateEnv()
    const cwd = mkdtempSync(join(tmpdir(), 'w5-workspace-source-'))

    // 注册后记录由 registerSession 管道保证有值：create 缺省 'sidebar' → 记录工作区历史。
    // 若误改为读 options?.surface，本用例（生产主路径不传 options.surface）会静默停记。
    const summary = await lifecycle.create(cwd, 't')
    expect(lifecycle.get(summary.id)?.surface).toBe('sidebar')
    expect(workspaceService.record).toHaveBeenCalledWith(cwd)
  })
})

// ════════════════ 来源: session-artifact-cascade.test.ts ════════════════
describe('session-artifact-cascade', () => {
  /**
   * 删会话产物目录随整树回收单测（chat-html-support §6.7 D7 回收① / §8.2 S8⑥）。
   *
   * 锁定：`SessionLifecycle.delete`（scanned 分支）删除后，产物目录
   * `<root>/<sessionId>/artifacts/`（session 存储树域 2，shared `getSessionArtifactsDir`
   * 公式推导）随整树软删（trashSessionTree）不再存在于数据目录；重复删除幂等不抛。
   *
   * 形态对齐 `src/__tests__/session-file-utils-sidecar.test.ts` 的 delete 驱动 harness
   * （trash mock，真实驱动生命周期删链）。产物目录经 shared 公式推导落在 globalSetup
   * 固定的 tmp 数据目录内（仓规测试红线：禁触碰真实数据目录）。
   *
   * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/session-artifact-cascade.test.ts
   */

  /** 唯一 sessionId（文件名形态 `<sid>.jsonl`，解析值 = 全名 → 产物目录名可预期）。 */
  function uniqueSid(): string {
    return 'artifactcascade' + Math.random().toString(36).slice(2, 10)
  }

  function makeLifecycle(sid: string, filePath: string, cwd: string): SessionLifecycle {
    const svc = {
      findScannedSession: vi.fn(() => ({
        id: sid,
        filePath,
        cwd,
        timestamp: new Date().toISOString(),
        name: 'test',
        outcome: null,
        lastModified: Date.now(),
        size: 100,
      })),
      removeSessionEntry: vi.fn(),
    } as unknown as ILifecycleSessionOps
    const sessionStore = {
      trash: vi.fn(async () => {}),
      // 整树软删 port（D5）：mock 以 rmSync 模拟「目录移入废纸篓」的盘上终态——本测试锚定
      // 「删会话后产物目录不在盘上」；trash 落点语义（废纸篓可恢复）归 infra trash 通道自身覆盖。
      trashDirectory: vi.fn(async (dirPath: string) => {
        rmSync(dirPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }),
      invalidateMetaCache: vi.fn(),
      invalidateScanCache: vi.fn(),
      refreshAll: vi.fn(),
    } as unknown as ISessionStore
    const registerDeps = {
      adapterFactory: vi.fn(),
      getMessageBus: vi.fn(() => null),
      broadcastGlobal: vi.fn(),
    } as unknown as ISessionRegisterDeps
    return new SessionLifecycle(
      svc,
      {} as unknown as IProcessManager,
      {} as unknown as IConfigStore,
      sessionStore,
      {} as unknown as WorkspaceService,
      registerDeps,
    )
  }

  /**
   * 级联删除用例骨架：建 tmp 会话文件 + （seedArtifactDir 时）产物目录树 → 断言种子在位 →
   * 驱动 `SessionLifecycle.delete` → 用例断言 → finally 双清理（workDir + 产物目录）。
   * 产物目录经 shared 公式推导（globalSetup 固定的 tmp 数据目录内，不触真实数据目录）。
   */
  async function withCascadeFixture(
    seedArtifactDir: boolean,
    run: (ctx: { sid: string; filePath: string; artifactDir: string; lifecycle: SessionLifecycle }) => Promise<void>,
  ): Promise<void> {
    const sid = uniqueSid()
    const workDir = mkdtempSync(join(tmpdir(), 'taiji-artifact-cascade-'))
    const filePath = join(workDir, `${sid}.jsonl`)
    writeFileSync(filePath, '{"type":"session"}\n')
    const artifactDir = getSessionArtifactsDir(sid)
    if (seedArtifactDir) {
      mkdirSync(join(artifactDir, 'assets'), { recursive: true })
      writeFileSync(join(artifactDir, 'report.html'), '<html/>')
      writeFileSync(join(artifactDir, 'assets', 'app.js'), 'console.log(1)')
      expect(existsSync(artifactDir)).toBe(true)
    }

    try {
      const lifecycle = makeLifecycle(sid, filePath, workDir)
      await run({ sid, filePath, artifactDir, lifecycle })
    } finally {
      rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      rmSync(artifactDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  }

  describe('SessionLifecycle.delete —— 产物目录随整树回收', () => {
    it('删会话 → 存储树内 `<root>/<sid>/artifacts/` 消失（随整树软删）', async () => {
      await withCascadeFixture(true, async ({ sid, artifactDir, lifecycle }) => {
        await lifecycle.delete(sid)
        expect(existsSync(artifactDir)).toBe(false)
      })
    })

    it('重复删除幂等：产物目录已不存在时 delete 不抛', async () => {
      await withCascadeFixture(false, async ({ sid, artifactDir, lifecycle }) => {
        await lifecycle.delete(sid) // 首次：目录本就不存在（幂等 no-op）
        await lifecycle.delete(sid) // 再次：仍不抛
        expect(existsSync(artifactDir)).toBe(false)
      })
    })
  })
});

// ════════════════ 来源: session-lifecycle-rename-inactive.test.ts ════════════════
describe('session-lifecycle-rename-inactive', () => {
  /**
   * SessionLifecycle.renameSession 非活跃分支（p1p4-closure W1：D3 未命中 throw +
   * findings #4 死 cwd 降级）测试。
   *
   * Mock 策略沿用 session-lifecycle-gate.test.ts 的 makeEnv 形态：svc/pm/sessionStore
   * 全 mock，直接 new SessionLifecycle。pm.withEphemeralPi mock 在「附着瞬间」（fn 执行前）
   * 读目标文件——归一化（若有）必须已发生在附着前，据此断言附着时看到的文件状态。
   * 真实 spawn/RPC 行为归 process-manager-ephemeral.test.ts 与 P1 行为级验收，此处锁
   * renameSession 的编排契约：
   * - 未命中（findScannedSession undefined）→ reject，错误含 sessionId 与恢复指引（D3）
   * - 死 cwd fixture → 附着前归一化：header cwd → homedir、session_end strip、路径不变
   * - 正常 fixture（cwd 活、无 session_end）→ 零变换：附着时字节与 mtime 不变
   *
   * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/session-lifecycle-rename-inactive.test.ts
   */

  /**
   * 构造最小 lifecycle 环境（renameSession 非活跃分支路径）：svc 只需
   * findScannedSession；pm 只需 withEphemeralPi（附着瞬间读文件供断言）。
   */
  function makeEnv(scanned?: ScannedSession) {
    // S2 ISP 化：结构性满足 lifecycle 窄接口（10 方法 = 实际消费方），无强转。
    // 本测试路径只真实消费 findScannedSession，其余空 vi.fn 仅为满足接口侧
    const svc: ILifecycleSessionOps = {
      findScannedSession: vi.fn(() => scanned ?? undefined),
      toSummary: vi.fn(),
      getSkillPaths: vi.fn(),
      getExtensionPaths: vi.fn(),
      getReplaceSystemPrompt: vi.fn(),
      getLaunchPresetOptions: vi.fn(),
      fetchAndBroadcastContext: vi.fn(),
      removeSessionEntry: vi.fn(),
      notifySessionCreated: vi.fn(),
      getActiveSummaries: vi.fn(),
    }
    const setSessionName = vi.fn(async (_name: string) => ({ success: true }))
    let attachedContent: string | null = null
    const withEphemeralPi = vi.fn(async (sessionFile: string, fn: (client: unknown) => Promise<unknown>) => {
      // 附着瞬间快照：归一化（若发生）必须已落盘，此处看到的即 pi 将附着的文件状态
      attachedContent = readFileSync(sessionFile, 'utf-8')
      return fn({ setSessionName })
    })
    const pm = { withEphemeralPi } as unknown as IProcessManager
    const configStore = {} as unknown as IConfigStore
    const sessionStore = {
      refreshAll: vi.fn(),
      invalidateScanCache: vi.fn(),
    } as unknown as ISessionStore
    const workspaceService = {} as unknown as WorkspaceService

    // S3 写点归位：注册走真 registerSession（svc.initializeManagedSession 已从接口移除），
    // 装配依赖注入 fake adapterFactory。
    const registerDeps: ISessionRegisterDeps = {
      adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
      getMessageBus: () => null,
      broadcastGlobal: () => {},
    }

    const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
    return { svc, lifecycle, withEphemeralPi, setSessionName, getAttachedContent: () => attachedContent }
  }

  /** 写最小 session JSONL fixture（header + 一条 user message，可选尾部 session_end 行）。 */
  function writeFixture(dir: string, cwd: string, opts?: { sessionEnd?: boolean }): string {
    const filePath = join(dir, 's-rename.jsonl')
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id: 's-rename', timestamp: '2026-08-19T01:00:00.000Z', cwd }),
      JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-08-19T01:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }),
    ]
    if (opts?.sessionEnd) {
      lines.push(JSON.stringify({ type: 'session_end', timestamp: '2026-08-19T01:00:02.000Z' }))
    }
    writeFileSync(filePath, lines.join('\n') + '\n', 'utf-8')
    return filePath
  }

  function makeScanned(cwd: string, filePath: string): ScannedSession {
    return { id: 's-rename', cwd, filePath, name: null, launchPresetId: undefined } as ScannedSession
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('SessionLifecycle.renameSession 非活跃分支（p1p4-closure W1）', () => {
    it('D3：findScannedSession 未命中 → reject，错误含 sessionId 字面值与恢复指引，不附着', async () => {
      const { lifecycle, withEphemeralPi } = makeEnv()

      await expect(lifecycle.renameSession('s-missing', 'new-name'))
        .rejects.toThrow(/s-missing/)
      await expect(lifecycle.renameSession('s-missing', 'new-name'))
        .rejects.toThrow(/refresh the sidebar and verify the session still exists/)
      expect(withEphemeralPi).not.toHaveBeenCalled()
    })

    it('findings #4：死 cwd fixture → 附着前归一化（header cwd → homedir、session_end strip），附着原路径且无新文件，setSessionName 被调', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'w1-rename-deadcwd-'))
      // 死 cwd：不 mkdir 的子路径（模拟 worktree 清理后残留 header）
      const deadCwd = join(dir, 'gone-worktree')
      const filePath = writeFixture(dir, deadCwd, { sessionEnd: true })
      const beforeFiles = readdirSync(dir).sort()
      const { lifecycle, withEphemeralPi, setSessionName, getAttachedContent } = makeEnv(makeScanned(deadCwd, filePath))

      await lifecycle.renameSession('s-rename', 'renamed-name')

      // 附着瞬间（归一化后）文件状态：header cwd 归一化为 homedir、session_end 已剔除、正文保留
      const attached = getAttachedContent()
      expect(attached).not.toBeNull()
      const header = JSON.parse((attached as string).split('\n')[0])
      expect(header.cwd).toBe(homedir())
      expect(attached).not.toContain('session_end')
      expect(attached).toContain('"u1"')
      // 附着目标 = 原文件路径；目录内无新文件产生（tmp-migrate 临时名已被 rename-over 消费）
      expect(withEphemeralPi).toHaveBeenCalledTimes(1)
      expect(withEphemeralPi.mock.calls[0][0]).toBe(filePath)
      expect(readdirSync(dir).sort()).toEqual(beforeFiles)
      // mock 链路等价断言：RPC 以新名在附着的 client 上执行
      expect(setSessionName).toHaveBeenCalledTimes(1)
      expect(setSessionName).toHaveBeenCalledWith('renamed-name')
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it('正常 fixture（cwd 活、无 session_end）→ 零变换：附着时与完成后文件字节、mtime 均不变', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'w1-rename-normal-'))
      const filePath = writeFixture(dir, dir)
      const before = readFileSync(filePath)
      const beforeMtime = statSync(filePath).mtimeMs
      const { lifecycle, setSessionName, getAttachedContent } = makeEnv(makeScanned(dir, filePath))

      await lifecycle.renameSession('s-rename', 'renamed-name')

      // 附着瞬间零变换：pi 将附着的文件与 fixture 字节一致
      expect(getAttachedContent()).toBe(before.toString('utf-8'))
      // 完成后仍未被改写（无归一化写盘、mock 链路不写文件）
      expect(readFileSync(filePath).equals(before)).toBe(true)
      expect(statSync(filePath).mtimeMs).toBe(beforeMtime)
      expect(setSessionName).toHaveBeenCalledTimes(1)
      expect(setSessionName).toHaveBeenCalledWith('renamed-name')
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })
  })
});

// ════════════════ 来源: session-lifecycle-thinking.test.ts ════════════════
describe('session-lifecycle-thinking', () => {
  /**
   * SessionLifecycle thinking 值域校验测试（W2 值域 SSOT 派生，A-03 回归）。
   *
   * 锁定三条语义：
   * - VALID_THINKING_LEVELS = shared PI_THINKING_LEVELS 全集（7 值含 'max'）——
   *   'max' 必须通过校验并透传到 spawn 参数（A-03：曾缺 max 被 silent drop，
   *   composer 最高档实际永不生效）。
   * - 全集任一值经 create → pm.createSession options.thinkingLevel 原样透传。
   * - 非法值 warn 后丢弃（不透传 thinkingLevel 字段）——pi 对非法 --thinking 不报错
   *   （仅 warning diagnostic 后照常以缺省档启动），非法档位必须在宿主入口层拦下。
   *
   * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/session-lifecycle-thinking.test.ts
   */

  function makeSummary(id: string): SessionSummary {
    return { id, label: 'test', cwd: '/tmp', status: 'idle', lastActiveAt: Date.now() }
  }

  function makeEnv() {
    // S2 ISP 化：结构性满足 lifecycle 窄接口（10 方法 = 实际消费方），无强转
    const svc: ILifecycleSessionOps = {
      getExtensionPaths: vi.fn(async () => []),
      getSkillPaths: vi.fn(() => []),
      getReplaceSystemPrompt: vi.fn(() => undefined),
      getLaunchPresetOptions: vi.fn(async () => undefined),
      toSummary: vi.fn((s: IManagedSessionView) => makeSummary(s.id)),
      notifySessionCreated: vi.fn(),
      findScannedSession: vi.fn(() => undefined),
      removeSessionEntry: vi.fn(),
      fetchAndBroadcastContext: vi.fn(async () => undefined),
      getActiveSummaries: vi.fn(() => []),
    }
    const client = {
      getState: vi.fn(async () => ({ sessionId: 'sess-1', sessionFile: undefined })),
      setSessionName: vi.fn(async () => undefined),
    }
    // 独立持有 createSession 的 vi.fn 引用：pm 整体 cast 成 IProcessManager 后 .mock 属性
    // 类型不可见，断言需经此引用读取 spawn 参数。
    const createSession = vi.fn(async (_id: string, _cwd: string, _opts?: unknown) => client)
    const pm = {
      createSession,
      rekey: vi.fn(),
      destroySession: vi.fn(async () => undefined),
    } as unknown as IProcessManager
    const configStore = {
      getDefaultModel: vi.fn(() => ({ provider: 'test-provider', modelId: 'test-model' })),
    } as unknown as IConfigStore
    const sessionStore = {
      refreshAll: vi.fn(),
      invalidateScanCache: vi.fn(),
      persistPresetBinding: vi.fn(),
      persistProjectBinding: vi.fn(),
    } as unknown as ISessionStore
    const workspaceService = { record: vi.fn() } as unknown as WorkspaceService
    // S3 写点归位：注册走真 registerSession（svc.initializeManagedSession 已从接口移除），
    // 装配依赖注入 fake adapterFactory。
    const registerDeps: ISessionRegisterDeps = {
      adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
      getMessageBus: () => null,
      broadcastGlobal: () => {},
    }

    const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
    return { svc, createSession, lifecycle }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    setMigrationGate(Promise.resolve())
  })

  afterEach(() => {
    setMigrationGate(Promise.resolve())
  })

  describe('thinking 值域校验（W2 A-03：max 全通）', () => {
    it('create + thinkingOverride="max" → spawn 参数 thinkingLevel === "max"（核心回归）', async () => {
      const { lifecycle, createSession } = makeEnv()
      const cwd = mkdtempSync(join(tmpdir(), 'w2-think-max-'))
      await lifecycle.create(cwd, 't', { thinkingOverride: 'max' })
      const options = createSession.mock.calls[0][2] as { thinkingLevel?: string }
      expect(options.thinkingLevel).toBe('max')
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it.each(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])(
      '全集值 "%s" 都透传（VALID_THINKING_LEVELS = shared PI_THINKING_LEVELS）',
      async (level) => {
        const { lifecycle, createSession } = makeEnv()
        const cwd = mkdtempSync(join(tmpdir(), `w2-think-${level}-`))
        await lifecycle.create(cwd, 't', { thinkingOverride: level })
        const options = createSession.mock.calls[0][2] as { thinkingLevel?: string }
        expect(options.thinkingLevel).toBe(level)
        rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      },
    )

    it('preset resolution.thinkingLevel="max"（无 override）也透传', async () => {
      const { lifecycle, createSession, svc } = makeEnv()
      svc.getLaunchPresetOptions = vi.fn(async () => ({
        toolArgs: {}, flags: {}, thinkingLevel: 'max',
      })) as never
      const cwd = mkdtempSync(join(tmpdir(), 'w2-think-preset-'))
      await lifecycle.create(cwd, 't', { presetId: 'builtin:full' })
      const options = createSession.mock.calls[0][2] as { thinkingLevel?: string }
      expect(options.thinkingLevel).toBe('max')
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    it('非法值 warn 后丢弃（spawn 参数无 thinkingLevel 字段；pi 不报错故必须在宿主拦）', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      try {
        const { lifecycle, createSession } = makeEnv()
        const cwd = mkdtempSync(join(tmpdir(), 'w2-think-bogus-'))
        await lifecycle.create(cwd, 't', { thinkingOverride: 'ultra' })
        const options = createSession.mock.calls[0][2] as { thinkingLevel?: string }
        expect(options.thinkingLevel).toBeUndefined()
        expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('ultra'))
        rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      } finally {
        warnSpy.mockRestore()
      }
    })

    it('Landing override 优先于 preset 字段（C-RL-6）：override=max preset=high → max', async () => {
      const { lifecycle, createSession, svc } = makeEnv()
      svc.getLaunchPresetOptions = vi.fn(async () => ({
        toolArgs: {}, flags: {}, thinkingLevel: 'high',
      })) as never
      const cwd = mkdtempSync(join(tmpdir(), 'w2-think-prio-'))
      await lifecycle.create(cwd, 't', { presetId: 'builtin:full', thinkingOverride: 'max' })
      const options = createSession.mock.calls[0][2] as { thinkingLevel?: string }
      expect(options.thinkingLevel).toBe('max')
      rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })
  })
});

// ════════════════ 来源: session-lifecycle-w11.test.ts ════════════════
describe('session-lifecycle-w11', () => {
  /**
   * SessionLifecycle.restoreSession 的 cwd fallback 落点测试（W11 引入，W1 语义变更）。
   *
   * [W1 语义变更：直附着正式文件]（restore-fork-attach-fix）：原「读源文件 → strip →
   * 对 tmp 首行 header 应用 fallback → 写 $TMPDIR → switchSession(tmp) → unlink tmp」
   * 管线已整体删除——pi switch_session 永久重绑读写目标（pi-mono session-manager.ts
   * setSessionFile），附着 tmp 后每轮写按路径重建的 tmp 孤儿文件，原会话文件永不更新。
   *
   * 现行语义（F2/F3 分流）：
   * - cwd 活 + 无 session_end 行（F2）：switchSession 直接收 target.filePath，源文件零写
   * - cwd 死路径（F3）：spawn cwd 降级 homedir + 原文件被原地归一化——首行 header.cwd
   *   持久化为 homedir（W11「源文件 header 永久保持旧 cwd」声明已被 W1 取代）
   * - cwd 死 + 含 session_end 行（F3）：strip 与 cwd fallback 两种变换都发生在原文件上
   *
   * 运行：cd packages/runtime && npx vitest run test/session-lifecycle-w11.test.ts
   */


  function makeSummary(id: string): SessionSummary {
    return { id, label: 'test', cwd: '/tmp', status: 'idle', lastActiveAt: Date.now() }
  }

  /** switchSession mock：记录 pi 实际收到的附着路径（W1 后 = 原文件路径本身）。 */
  function makeEnv() {
    const switchCalls: string[] = []
    const client = {
      getState: vi.fn(async () => ({ sessionId: 's-1' })),
      switchSession: vi.fn(async (sessionPath: string) => {
        switchCalls.push(sessionPath)
      }),
    }
    // S3 写点归位：注册走真 registerSession（svc.initializeManagedSession 已从接口移除），
    // 装配依赖注入 fake adapterFactory。
    const svc: ILifecycleSessionOps = {
      getExtensionPaths: vi.fn(async () => [] as string[]),
      getSkillPaths: vi.fn(() => [] as string[]),
      getReplaceSystemPrompt: vi.fn(() => undefined),
      getLaunchPresetOptions: vi.fn(async () => undefined),
      toSummary: vi.fn(() => makeSummary('s-restore')),
      findScannedSession: vi.fn(() => undefined),
      removeSessionEntry: vi.fn(),
      fetchAndBroadcastContext: vi.fn(async () => undefined),
      notifySessionCreated: vi.fn(),
      // S2 ISP 化：结构性满足 lifecycle 窄接口（S3 后 10 方法 = 消费方实际用到的全部），无强转
      getActiveSummaries: vi.fn(() => []),
    }
    const pm = {
      createSession: vi.fn(async () => client),
      destroySession: vi.fn(async () => undefined),
      // D5② 短路预检读点（session-dead-structural-fixes）：undefined = 无 client → 不短路 → 全流程。
      getClient: vi.fn(() => undefined),
    } as unknown as IProcessManager
    const configStore = {
      getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
    } as unknown as IConfigStore
    const sessionStore = {
      refreshAll: vi.fn(),
      invalidateScanCache: vi.fn(),
    } as unknown as ISessionStore
    const workspaceService = { record: vi.fn() } as unknown as WorkspaceService
    const registerDeps: ISessionRegisterDeps = {
      adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
      getMessageBus: () => null,
      broadcastGlobal: () => {},
    }

    const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
    return { lifecycle, svc, pm, switchCalls }
  }

  /** 构造一个含 session header + 消息 entry 的 JSONL 文本。 */
  function makeJsonl(cwd: string, opts: { sessionEnd?: boolean } = {}): string {
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id: 's-restore', timestamp: '2026-08-16T01:00:00.000Z', cwd }),
      JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-08-16T01:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }),
    ]
    if (opts.sessionEnd) {
      lines.push(JSON.stringify({ type: 'session_end', outcome: 'done', timestamp: '2026-08-16T01:00:02.000Z' }))
    }
    return lines.join('\n') + '\n'
  }

  describe('restoreSession cwd fallback 落点（W11 → W1 直附着正式文件）', () => {
    let dir: string
    let env: ReturnType<typeof makeEnv>
    let filePath: string

    beforeEach(() => {
      vi.clearAllMocks()
      setMigrationGate(Promise.resolve())
      env = makeEnv()
      dir = mkdtempSync(join(tmpdir(), 'w11-restore-'))
      filePath = join(dir, 'session.jsonl')
    })

    afterEach(() => {
      setMigrationGate(Promise.resolve())
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    function mountTarget(cwd: string): void {
      const target: ScannedSession = {
        id: 's-restore', cwd, filePath, name: 'restored', launchPresetId: undefined,
      } as ScannedSession
      ;(env.svc.findScannedSession as ReturnType<typeof vi.fn>).mockReturnValue(target)
    }

    it('死路径 cwd（F3）：spawn cwd 降级 homedir，原文件 header.cwd 被归一化为 homedir', async () => {
      const deadCwd = join(dir, 'deleted-worktree')
      writeFileSync(filePath, makeJsonl(deadCwd))
      mountTarget(deadCwd)

      await env.lifecycle.restoreSession('s-restore')

      // spawn cwd 降级 homedir（C8：cwdFellBack 时 spawn cwd = homedir）
      expect(env.pm.createSession).toHaveBeenCalledWith('s-restore', homedir(), expect.anything())
      // pi 附着原路径（W1 语义变更：不再附着 $TMPDIR tmp 文件）
      expect(env.switchCalls).toEqual([filePath])
      // [W1 语义变更] 原文件被 F3 归一化原地覆盖：header.cwd 持久化为 homedir
      const after = readFileSync(filePath, 'utf-8')
      const header = JSON.parse(after.split('\n')[0]!)
      expect(header.cwd).toBe(homedir())
      // 消息 entry 保留
      expect(after).toContain('"u1"')
      // 目录无 .tmp-migrate- 临时名残留（rename 已原子完成）
      expect(readdirSync(dir).filter(f => f.includes('.tmp-migrate-'))).toEqual([])
    })

    it('活路径 cwd（F2）：header.cwd 保持原值，源文件零写（与迁移前一致）', async () => {
      const liveCwd = dir
      const original = makeJsonl(liveCwd)
      writeFileSync(filePath, original)
      mountTarget(liveCwd)

      await env.lifecycle.restoreSession('s-restore')

      expect(env.pm.createSession).toHaveBeenCalledWith('s-restore', liveCwd, expect.anything())
      expect(env.switchCalls).toEqual([filePath])
      expect(readFileSync(filePath, 'utf-8')).toBe(original)
    })

    it('死路径 cwd + 历史含 session_end 行（F3）：strip 与 cwd fallback 组合生效', async () => {
      const deadCwd = join(dir, 'another-deleted')
      writeFileSync(filePath, makeJsonl(deadCwd, { sessionEnd: true }))
      mountTarget(deadCwd)

      await env.lifecycle.restoreSession('s-restore')

      const after = readFileSync(filePath, 'utf-8')
      // session_end 行被 strip（防 pi _buildIndex 树索引污染，W9 动机经 W1 复核保留）
      expect(after).not.toContain('session_end')
      // 首行 header cwd 已降级并持久化在原文件
      const header = JSON.parse(after.split('\n')[0]!)
      expect(header.cwd).toBe(homedir())
      // 消息 entry 保留
      expect(after).toContain('"u1"')
      expect(env.switchCalls).toEqual([filePath])
    })
  })
});

// ======================================================================
// ← src/services/session/__tests__/session-delete-index-race.test.ts
// ======================================================================

/**
 * session 真删除挂点三入口竞态测试（turn-boundary-index RL5 / 设计 D5，u-lifecycle）。
 *
 * 覆盖（任务书验收①②③④）：lifecycle.delete / btw closeLine / archive purgeArchive
 * 三条真删除路径各自——
 * - 在途首次构建被取消（挂点在整树删除原语之前转发，提交段复检必然晚于标记：删除入口
 *   的挂点调用点先于本次构建第一个 IO 完成回调——同步段直接到达（delete / closeLine）
 *   或经 serialize 首个微任务到达（purgeArchive），均构造性先于 IO 回调）；
 * - 被取消的 session.history 请求按现有 ENOENT 空页语义收尾并记录警告；
 * - 删除后无 history-index 写回（取消标记拒绝无 await 提交段 + 整树 trash 回收）；
 * - 内存 LRU 清理（A 段 store 直测钉行为；三入口用例经挂点转发放大同一方法链）；
 *   purgeArchive 一例专门验证不经 removeSessionEntry（销毁链 onSessionDisposed 不触发）
 *   时内存索引也由该挂点清理。
 * 对照（验收③）：pi 进程退出（onSessionDisposed）只清内存索引，读取不取消、结果完整。
 *
 * 隔离纪律：索引与线树写删目标全部落在 useTmpDataDir 注入的 $TAIJI_AGENT_DATA_DIR
 * （fs-guard 白名单）内的 mkdtemp 目录，自建自删；reader 自持 store 经生产推导
 * getSessionHistoryIndexFile 落在隔离 dataDir（转发链真实形态——不注入 indexFileOf）。
 * 背景任务收殓 mock（真实现含 spawnSync ps，禁子进程红线）。
 */

// 本节 import 增量（其余与文件头部 import 集合重合，已去重）


// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-delete-index-race', () => {
let root = ''
let restoreDataDir: () => void
let warnSpy: MockInstance

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'session-delete-index-race-'))
  restoreDataDir = useTmpDataDir()
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  warnSpy.mockRestore()
  restoreDataDir()
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

// ── 共享 fixture ─────────────────────────────────────────────────────────────

const LINE_ID = 'line-race-0001'

/**
 * 扫描 port 生产同源装配（组合根 index.ts 同款同名函数简写——store 索引构建与 reader
 * 窗口校验经构造注入，测试直 import infra 装配同源行为）。
 */
const scanner = { scanTurnBoundariesForward, verifyTurnBoundaries }

function userJson(id: string, content: string): string {
  return JSON.stringify({ type: 'message', id, message: { role: 'user', content } })
}

function assistantJson(content: string): string {
  return JSON.stringify({ type: 'message', message: { role: 'assistant', content } })
}

/** 建一个含两个 user turn 的线 JSONL（btw 线路径的读取目标；内容合法可解析）。 */
function writeLineJsonl(dir: string): string {
  const file = join(dir, `${LINE_ID}.jsonl`)
  writeFileSync(file, [
    JSON.stringify({ type: 'session', id: LINE_ID, cwd: '/proj/race', timestamp: '2026-01-01T00:00:00.000Z' }),
    userJson('u1', 'first'),
    assistantJson('reply-a'),
    userJson('u2', 'second'),
    assistantJson('reply-b'),
  ].join('\n') + '\n')
  return file
}

/**
 * 构造走 btw 线路径的 reader（主会话定位恒 miss——三入口用例的读取目标全部是线文件，
 * reader 自持 store 的索引落 $TAIJI_AGENT_DATA_DIR 推导路径 = 隔离目录内）。
 */
function makeReader(lineFile: string): SessionHistoryReader {
  return new SessionHistoryReader({
    pm: { getClient: () => undefined } as unknown as IProcessManager,
    // convertHistory 委托 infra 真实现（对照例走完整转换链，消息断言才有内容意义）
    sessionStore: {
      scanSessions: () => [],
      convertHistory: (raw: unknown[], entryIds?: string[]) => convertPiHistory(raw, entryIds),
    } as unknown as ISessionStore,
    resolveBtwThreadFile: (sessionId) => (sessionId === LINE_ID ? lineFile : undefined),
    scanner,
  })
}

/** 索引文件落点（生产推导 = 隔离 dataDir/ext-sessions/<sid>/history-index/turns.json）。 */
const indexFileOf = (sessionId: string): string => getSessionHistoryIndexFile(sessionId)

describe('A. TurnIndexStore 挂点行为单点（LRU 清理与竞态收尾）', () => {
  let store: TurnIndexStore
  let lineFile: string

  beforeEach(() => {
    // store 直测注入 indexFileOf（落本用例 mkdtemp 根）；与 reader 段的生产推导隔离互补
    store = new TurnIndexStore({ indexFileOf: (sid) => join(root, 'idx', sid, 'history-index', 'turns.json'), scanner })
    lineFile = writeLineJsonl(root)
  })

  it('onSessionDeleted 清理内存 LRU（挂点行为单点直断言）', async () => {
    await store.ensureFresh(LINE_ID, lineFile)
    expect(store.hasMemoryIndex(LINE_ID)).toBe(true)
    store.onSessionDeleted(LINE_ID)
    expect(store.hasMemoryIndex(LINE_ID)).toBe(false)
  })

  it('竞态收尾：删除标记先设、构建后完成——内存条目不复活、无写回、请求 warn 空页', async () => {
    const pending = store.ensureFresh(LINE_ID, lineFile)
    // 同步落标记：提交段复检在 await 链之后执行，必然晚于本调用（构造性时序）
    store.onSessionDeleted(LINE_ID)
    expect(await pending).toBeNull()
    // touchMemory 不感知标记——竞态收尾清理必须回收构建后完成复活的内存条目
    expect(store.hasMemoryIndex(LINE_ID)).toBe(false)
    expect(existsSync(join(root, 'idx', LINE_ID, 'history-index', 'turns.json'))).toBe(false)
    expect(existsSync(join(root, 'idx', LINE_ID, 'history-index', 'turns.json.tmp'))).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('已真删除'))
  })
})

describe('B. SessionHistoryReader 挂点委托（转发链端到端）+ 普通销毁对照', () => {
  it('在途首次构建被取消：请求按 ENOENT 空页并 warn，无 history-index 写回', async () => {
    const lineFile = writeLineJsonl(root)
    const reader = makeReader(lineFile)
    const pending = reader.getHistory(LINE_ID)
    // 挂点转发：doGetHistory 同步段让出在首个 IO await——标记必然先于提交段复检
    reader.onSessionDeleted(LINE_ID)
    const result = await pending
    expect(result.messages).toEqual([])
    expect(result.truncated).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('已真删除'))
    expect(existsSync(indexFileOf(LINE_ID))).toBe(false)
    expect(existsSync(indexFileOf(LINE_ID) + '.tmp')).toBe(false)
    // 删除后再请求：标记命中直接空页（不复活索引、不残留 LRU 条目的可观察形态）
    const again = await reader.getHistory(LINE_ID)
    expect(again.messages).toEqual([])
  })

  it('对照（验收③保留断言）：onSessionDisposed（pi 进程退出）不取消读取，结果完整返回', async () => {
    const lineFile = writeLineJsonl(root)
    const reader = makeReader(lineFile)
    const pending = reader.getHistory(LINE_ID)
    reader.onSessionDisposed(LINE_ID)
    const result = await pending
    // 构建照常完成：两个 user turn 的消息窗口完整返回（含索引落盘——普通销毁不拒提交）
    expect(result.messages.length).toBeGreaterThan(0)
    expect(existsSync(indexFileOf(LINE_ID))).toBe(true)
  })
})

// ── C 段：lifecycle.delete 挂点接线 ─────────────────────────────────────────

describe('C. lifecycle.delete 挂点（scanned 分支，整树 trash 之前）', () => {
  function makeLifecycleHarness(lineFile: string, reader: SessionHistoryReader): { lifecycle: SessionLifecycle; calls: string[] } {
    const calls: string[] = []
    const svc = {
      findScannedSession: (sid: string) =>
        sid === LINE_ID ? { id: LINE_ID, filePath: lineFile, cwd: '/proj/race', name: 'race', timestamp: '2026-01-01T00:00:00.000Z', size: 1, lastModified: 1 } : undefined,
      // 生产链路同构：svc 可选成员 → SessionService.onSessionDeleted → historyReader 转发。
      // 测试内直接转发 reader.onSessionDeleted（同一条 reader→自持 store 链）。
      onSessionDeleted: (sid: string) => {
        calls.push(`deleted:${sid}`)
        reader.onSessionDeleted(sid)
      },
    } as unknown as ILifecycleSessionOps
    const sessionStore = {
      trash: async (p: string) => {
        calls.push(`trash:${p}`)
        rmSync(p, { force: true, maxRetries: 5, retryDelay: 20 })
      },
      trashDirectory: async (d: string) => {
        calls.push(`treeTrash:${d}`)
        rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      },
      invalidateMetaCache: () => {},
      invalidateScanCache: () => {
        calls.push('invalidateScan')
      },
      refreshAll: () => {},
    } as unknown as ISessionStore
    const registerDeps = {
      adapterFactory: vi.fn(),
      getMessageBus: () => null,
      broadcastGlobal: vi.fn(),
    } as unknown as ISessionRegisterDeps
    const lifecycle = new SessionLifecycle(svc, {} as never, {} as never, sessionStore, {} as never, registerDeps)
    return { lifecycle, calls }
  }

  it('在途构建 × delete 并发：挂点在整树 trash 前转发取消，请求空页 + warn + 无写回 + 树内无索引残留', async () => {
    const lineFile = writeLineJsonl(root)
    const reader = makeReader(lineFile)
    const { lifecycle, calls } = makeLifecycleHarness(lineFile, reader)
    // 线树目录（索引落点所在树 = getSessionStoreDir()/<sid>，即 cascade 的整树 trash 对象）
    const lineTree = join(getSessionStoreDir(), LINE_ID)
    mkdirSync(join(lineTree, 'attachments'), { recursive: true })
    writeFileSync(join(lineTree, 'attachments', 'paste-1.png'), 'png')

    const pending = reader.getHistory(LINE_ID)
    // delete 开头到挂点行全同步（生成中门 → userStopped 清理 → 死亡处置 → btw 判别 miss
    // → 挂点）——标记先于在途构建的提交段复检（构造性时序）
    await lifecycle.delete(LINE_ID)
    const result = await pending

    // 挂点在整树 trash 之前被调用（calls 序）
    expect(calls.indexOf(`deleted:${LINE_ID}`)).toBeGreaterThanOrEqual(0)
    expect(calls.indexOf(`deleted:${LINE_ID}`)).toBeLessThan(calls.findIndex((c) => c.startsWith('treeTrash:')))
    // 取消生效：空页 + warn
    expect(result.messages).toEqual([])
    expect(result.truncated).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('已真删除'))
    // 无写回 + 整树回收（索引目录随线树消失，无 history-index 残留）
    expect(existsSync(indexFileOf(LINE_ID))).toBe(false)
    expect(existsSync(lineTree)).toBe(false)
  })
})

// ── D 段：btw closeLine 挂点接线 ────────────────────────────────────────────

describe('D. btw closeLine 挂点（线树 trashDirectory 之前）', () => {
  function makeBtwHarness(lineFile: string, reader: SessionHistoryReader): { svc: BtwService; calls: string[] } {
    const calls: string[] = []
    const svc = new BtwService({
      processes: {
        createSession: vi.fn(),
        destroySession: vi.fn(async () => undefined),
        rekey: vi.fn(),
        getClient: () => undefined,
      },
      buildLineSpawnOptions: vi.fn(async () => ({ env: {} })),
      registerSession: vi.fn(async () => undefined),
      resolveMainSessionFile: () => undefined,
      trashDirectory: async (d: string) => {
        calls.push(`treeTrash:${d}`)
        rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      },
      resolvePiCommand: () => 'pi',
      // 生产链路同构：BtwServiceDeps 可选成员（组合根注入闭包）→ SessionService → reader 转发
      onSessionDeleted: (sid: string) => {
        calls.push(`deleted:${sid}`)
        reader.onSessionDeleted(sid)
      },
    } as unknown as BtwServiceDeps)
    // 预置注册表条目（closeLine 消费面：进程已亡、线文件 = 在途构建的读取目标）
    const rec: BtwLineRecord = {
      piSessionId: LINE_ID,
      mainSid: 'main-race-0001',
      cwd: '/proj/race',
      label: 'race-line',
      threadDir: root,
      sessionFilePath: lineFile,
      snapshotKind: 'forked',
      surface: 'btw',
      createdAt: 0,
      pendingInteraction: false,
      contractRounds: 1,
      client: undefined,
    }
    ;(svc as unknown as { registry: Map<string, BtwLineRecord> }).registry.set(LINE_ID, rec)
    return { svc, calls }
  }

  it('在途构建 × closeLine 并发：挂点在线树 trash 前转发取消，请求空页 + warn + 线树整删', async () => {
    const lineFile = writeLineJsonl(root)
    const reader = makeReader(lineFile)
    const { svc, calls } = makeBtwHarness(lineFile, reader)
    const lineTree = join(getSessionStoreDir(), LINE_ID)
    mkdirSync(lineTree, { recursive: true })

    const pending = reader.getHistory(LINE_ID)
    // closeLine 到挂点行全同步（registry 命中 → 条目摘除 → client 无 → 终结扇出 → 文件段
    // 跳过 → resolveLineTreeDir → 挂点）——标记先于提交段复检（构造性时序）
    await svc.closeLine(LINE_ID)
    const result = await pending

    expect(calls.indexOf(`deleted:${LINE_ID}`)).toBeGreaterThanOrEqual(0)
    expect(calls.indexOf(`deleted:${LINE_ID}`)).toBeLessThan(calls.findIndex((c) => c.startsWith('treeTrash:')))
    expect(result.messages).toEqual([])
    expect(result.truncated).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('已真删除'))
    expect(existsSync(indexFileOf(LINE_ID))).toBe(false)
    expect(existsSync(lineTree)).toBe(false)
    expect(await svc.closeLine(LINE_ID)).toBe(false) // 并发双删幂等形态
  })
})

// ── E 段：archive purgeArchive 挂点接线（不经 removeSessionEntry 的 LRU 专门验证）──

describe('E. purgeArchive 挂点（tombstone 同段次序、cascade 之前；LRU 由挂点清理的专门验证）', () => {
  /** staging 态归档单元 fixture（簿记 + 明文枚举源；cascade 正常链可达整树 trash）。 */
  function seedStagingLedger(dataDir: string, lineFile: string): { archiveRoot: string; unitDir: string } {
    const archiveRoot = join(dataDir, 'agent', 'archive')
    const cwd = '/proj/race'
    const unitDir = join(archiveRoot, encodeCwd(cwd))
    mkdirSync(unitDir, { recursive: true })
    const originalFile = `2026-10-20T00-00-00-000Z_${LINE_ID}.jsonl`
    writeFileSync(join(unitDir, originalFile), readLineFile(lineFile))
    const ledger = {
      sessionId: LINE_ID,
      name: `会话-${LINE_ID}`,
      originalFile,
      cwd,
      archivedAt: '2026-10-20T00:00:00.000Z',
      rawBytes: 1,
      status: 'staging',
      summary: null,
    }
    writeFileSync(join(unitDir, `${originalFile}.archive.json`), `${JSON.stringify(ledger, null, 2)}\n`)
    return { archiveRoot, unitDir }
  }

  function readLineFile(lineFile: string): string {
    return readFileSync(lineFile, 'utf-8')
  }

  it('在途构建 × purgeArchive 并发：挂点在 tombstone 后 cascade 前转发取消；不经 removeSessionEntry 时 LRU 也由挂点清理', async () => {
    const lineFile = writeLineJsonl(root)
    const reader = makeReader(lineFile)
    const dataDir = process.env.TAIJI_AGENT_DATA_DIR
    if (dataDir === undefined) throw new Error('useTmpDataDir must have set TAIJI_AGENT_DATA_DIR')
    const { archiveRoot } = seedStagingLedger(dataDir, lineFile)
    const calls: string[] = []
    const removeSessionEntry = vi.fn()
    const service = new ArchiveService({
      isHeld: () => false,
      isGenerating: () => false,
      getActiveSession: () => undefined,
      findScannedSession: () => undefined,
      disposeUserStopped: () => {
        calls.push('userStopped')
      },
      fireArchiveDisposition: () => {
        calls.push('archiveDisp')
      },
      closeAllBtwLines: async () => [],
      detachSession: () => {},
      destroyPiSession: async () => {},
      removeSessionEntry: (sid: string) => {
        removeSessionEntry(sid)
      },
      reapBackgroundTasks: async () => undefined,
      clearRemovedSessionData: () => {
        calls.push(`tombstone:${LINE_ID}`)
      },
      // 生产链路同构：ArchiveServiceDeps 可选成员（组合根注入闭包）→ SessionService → reader
      onSessionDeleted: (sid: string) => {
        calls.push(`deleted:${sid}`)
        reader.onSessionDeleted(sid)
      },
      unbindCanvas: () => {},
      trash: async (p: string) => {
        calls.push(`trash:${p}`)
        rmSync(p, { force: true, maxRetries: 5, retryDelay: 20 })
      },
      trashDirectory: async (d: string) => {
        calls.push(`treeTrash:${d}`)
        rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      },
      invalidateScanCache: () => {},
      notifySessionRemoved: () => {},
      notifySessionChanged: () => {},
      notifyArchivesMeta: () => {},
      getSessionSummary: () => undefined,
      warn: () => {},
    }, {
      dataDir,
      archiveRoot,
      agentDir: join(dataDir, 'agent'),
      sessionsRoot: join(dataDir, 'agent', 'sessions'),
    })

    // 非活跃形态：purge 前先让索引建立并有在途构建——pending 挂在首个 IO await 上。
    // 线树目录预置（cascade 段 3 有 existsSync 门——目录不在场时整树软删按目标态达成
    // 跳过，时序断言会失去 treeTrash 锚点）。
    const lineTree = join(getSessionStoreDir(), LINE_ID)
    mkdirSync(lineTree, { recursive: true })
    const pending = reader.getHistory(LINE_ID)
    // purgeArchive 经 serialize 首个微任务执行 runPurge：步骤 1 簿记门 → 步骤 2 tombstone
    // → 步骤 2.5 挂点（转发取消标记）——微任务先于在途构建的 IO 完成回调（构造性时序）
    const purge = service.purgeArchive(LINE_ID)
    const [result, purgeReply] = await Promise.all([pending, purge])

    // purge 链不经销毁链：removeSessionEntry 未被调用——内存索引 LRU 只能由挂点清理
    expect(removeSessionEntry).not.toHaveBeenCalled()
    // 挂点被调恰一次且次序 = tombstone 之后、整树 trash 之前（与步骤 2 同段次序）
    expect(calls.filter((c) => c === `deleted:${LINE_ID}`)).toHaveLength(1)
    expect(calls.indexOf(`tombstone:${LINE_ID}`)).toBeLessThan(calls.indexOf(`deleted:${LINE_ID}`))
    expect(calls.indexOf(`deleted:${LINE_ID}`)).toBeLessThan(calls.findIndex((c) => c.startsWith('treeTrash:')))
    // 取消生效：请求空页 + warn
    expect(result.messages).toEqual([])
    expect(result.truncated).toBe(false)
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('已真删除'))
    // 无写回 + 整树回收（storeRoot = dataDir/ext-sessions，索引目录随会话树消失）
    expect(existsSync(indexFileOf(LINE_ID))).toBe(false)
    expect(existsSync(lineTree)).toBe(false)
    // purge reply 终态（无 keep-all 保守保留）
    expect(purgeReply.keptSubagentsDir).toBeUndefined()
    expect(archiveRoot.length).toBeGreaterThan(0)
  })
})

describe('workflow-run-facts（新域 run log 事实源 + owner 活性）', () => {
  it('只计 status=running 且过滤非法 runId；删除拦截仅排除 owner dead 的 running', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wf-run-facts-'))
    try {
      const sid = 'owner-sid-1'
      const runsDir = join(dir, 'ext-sessions', sid, 'workflow', 'runs')
      mkdirSync(runsDir, { recursive: true })
      const aliveId = 'wf-17000000-0000-4000-8000-000000000001'
      const deadId = 'wf-17000000-0000-4000-8000-000000000002'
      const stoppedId = 'wf-17000000-0000-4000-8000-000000000003'

      const seed = (runId: string, extra: Array<{ type: 'run.interrupted'; reason: 'user_stop' } | { type: 'run.settled'; outcome: 'completed' }>, owner = currentExecutionOwner()) => {
        const writer = new RunLogWriter(join(runsDir, `${runId}.jsonl`), 1)
        writer.append({ type: 'run.created', runId, mainSessionId: sid, owner, spec: { scriptSource: 'return 1', args: {}, workspace: '/tmp' } })
        for (const ev of extra) writer.append(ev)
        writer.close()
      }
      seed(aliveId, [])
      seed(deadId, [], { pid: 99999999, pidStartTimeSec: 1 })
      seed(stoppedId, [{ type: 'run.interrupted', reason: 'user_stop' }])
      // 旧格式 wf2- runId 与非 jsonl 文件均不入枚举
      writeFileSync(join(runsDir, 'wf2-legacy.jsonl'), '{}\n')
      writeFileSync(join(runsDir, `${aliveId}.lock`), '')

      // P1-7：撤回/计数与删除门同口径排除 ownerAlive==='dead' 残留（deadId 不计入）
      expect(hasRunningWorkflowRun(sid, dir)).toBe(true)
      expect(countRunningWorkflowRuns(sid, dir)).toBe(1)
      expect(listBlockingWorkflowRuns(sid, dir).map((f) => f.runId)).toEqual([aliveId])

      // 仅 owner dead 的 running 残留时：hasRunningWorkflowRun 为 false、计数为 0（listRunningWorkflowRuns 原始磁盘 running 仍含它）
      const deadOnlySid = 'owner-sid-dead-only'
      const deadOnlyRunsDir = join(dir, 'ext-sessions', deadOnlySid, 'workflow', 'runs')
      mkdirSync(deadOnlyRunsDir, { recursive: true })
      const writer = new RunLogWriter(join(deadOnlyRunsDir, `${deadId}.jsonl`), 1)
      writer.append({ type: 'run.created', runId: deadId, mainSessionId: deadOnlySid, owner: { pid: 99999999, pidStartTimeSec: 1 }, spec: { scriptSource: 'return 1', args: {}, workspace: '/tmp' } })
      writer.close()
      expect(hasRunningWorkflowRun(deadOnlySid, dir)).toBe(false)
      expect(countRunningWorkflowRuns(deadOnlySid, dir)).toBe(0)
      expect(listRunningWorkflowRuns(deadOnlySid, dir).map((f) => f.runId)).toEqual([deadId])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('P1-8：裸跑无 TAIJI_AGENT_DATA_DIR 时缺省回落 getDataDir() 而非抛 core_host_not_configured', () => {
    const prev = process.env.TAIJI_AGENT_DATA_DIR
    try {
      delete process.env.TAIJI_AGENT_DATA_DIR
      const sid = `nonexistent-p18-sid-${process.pid}`
      // 缺省目录下该随机 sid 无 runs 目录 → ENOENT 归 [] 而不抛 host_not_configured
      expect(listRunningWorkflowRuns(sid)).toEqual([])
      expect(countRunningWorkflowRuns(sid)).toBe(0)
      expect(hasRunningWorkflowRun(sid)).toBe(false)
    } finally {
      if (prev !== undefined) process.env.TAIJI_AGENT_DATA_DIR = prev
      else delete process.env.TAIJI_AGENT_DATA_DIR
    }
  })
})
});
})

// ======================================================================
// ← test/session-lifecycle-attach.test.ts
// ======================================================================
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-lifecycle-attach', () => {
beforeEach(() => {
  childProcessMock.real = true
  paths.agentDir = ''
  ;(createForkedSessionFile as unknown as ReturnType<typeof vi.fn>).mockImplementation(sessionForkMock.actual as (...args: unknown[]) => unknown)
})



function makeSummary(id: string): SessionSummary {
  return { id, label: 'test', cwd: '/tmp', status: 'idle', lastActiveAt: Date.now() }
}


/**
 * 测试环境：mock svc/pm/configStore/sessionStore，client 记录 switchSession 收到的路径。
 * findScannedSession 用真实 parseSessionHeader 从 filePath 动态派生 target（C6 幂等语义）。
 */
function makeEnv(opts: {
  switchSessionImpl?: (path: string) => Promise<void>
  /** D4 restore-abort 失败链用例：覆盖 client.abort（默认成功 no-op） */
  abortImpl?: () => Promise<void>
  /** D4 restore-abort 失败链用例：注入 forceQuitFallback（构造第 7 参，组合根 = dispatcher.forceQuit） */
  forceQuitFallback?: (sessionId: string) => Promise<void>
} = {}) {
  const switchCalls: string[] = []
  const client = {
    getState: vi.fn(async () => ({ sessionId: 's-1' })),
    switchSession: vi.fn(async (sessionPath: string) => {
      switchCalls.push(sessionPath)
      await opts.switchSessionImpl?.(sessionPath)
    }),
    setSessionName: vi.fn(async () => undefined),
    abort: vi.fn(opts.abortImpl ?? (async () => undefined)),
  }
  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => [] as string[]),
    getSkillPaths: vi.fn(() => [] as string[]),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    toSummary: vi.fn(() => makeSummary('s-x')),
    // restore/fork 共用：target 从文件真实解析（模拟 scanner 重扫）
    findScannedSession: vi.fn((id: string): ScannedSession | undefined => {
      const filePath = currentSourceFile.value
      const header = parseSessionHeader(filePath)
      if (!header || header.id !== id) return undefined
      return {
        id, filePath, cwd: header.cwd, name: 'target',
        lastModified: Date.now(), timestamp: header.timestamp, size: 0,
      } as ScannedSession
    }),
    removeSessionEntry: vi.fn(),
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    notifySessionCreated: vi.fn(),
    // S2 ISP 化：结构性满足 lifecycle 窄接口（10 方法 = 消费方实际用到的全部），无强转
    getActiveSummaries: vi.fn(() => []),
  }
  const pm = {
    createSession: vi.fn(async () => client),
    destroySession: vi.fn(async () => undefined),
    // D5② 短路预检读点（session-dead-structural-fixes）：restoreSession 开头查活跃 client；
    // undefined = 无 client → 不短路 → 走全流程直附着（本组用例的目标路径）。
    getClient: vi.fn(() => undefined),
  } as unknown as IProcessManager
  const configStore = {
    getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
  } as unknown as IConfigStore
  const sessionStore = {
    refreshAll: vi.fn(),
    invalidateScanCache: vi.fn(),
    persistPresetBinding: vi.fn(),
    persistProjectBinding: vi.fn(),
    // delete 链（S6 清扫用例）：trash 走 mock（文件本体不真删，清扫断言不依赖它）
    trash: vi.fn(async () => undefined),
    invalidateMetaCache: vi.fn(),
  } as unknown as ISessionStore
  const workspaceService = { record: vi.fn() } as unknown as WorkspaceService

  // S3 写点归位：注册走真 registerSession（svc.initializeManagedSession 已从接口移除），
  // 装配依赖注入 fake adapterFactory。
  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }

  const lifecycle = new SessionLifecycle(
    svc, pm, configStore, sessionStore, workspaceService, registerDeps,
    // 构造参形如 { forceQuitFallback }（对象包装，非裸函数）
    opts.forceQuitFallback ? { forceQuitFallback: opts.forceQuitFallback } : undefined,
  )
  return { lifecycle, svc, pm, client, switchCalls, sessionStore }
}


/** 会话文件固定行集：header + u1 + a1（+ 可选 session_end）。 */
function makeLines(cwd: string, opts: { sessionEnd?: boolean } = {}): string[] {
  const lines = [
    JSON.stringify({ type: 'session', version: 3, id: 'sess-w1', timestamp: '2026-08-19T00:00:00.000Z', cwd }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-08-19T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }),
    JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-08-19T00:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } }),
  ]
  if (opts.sessionEnd) {
    lines.push(JSON.stringify({ type: 'session_end', outcome: 'done', timestamp: '2026-08-19T00:00:03.000Z' }))
  }
  return lines
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-lifecycle-attach', () => {
describe('W1 restore/fork 直附着正式文件（F1/F2/F3）', () => {
  let dir: string
  let env: ReturnType<typeof makeEnv>
  let filePath: string

  beforeEach(() => {
    vi.clearAllMocks()
    setMigrationGate(Promise.resolve())
    env = makeEnv()
    dir = mkdtempSync(join(tmpdir(), 'w1-attach-'))
    filePath = join(dir, '2026-08-19T00-00-00-000Z_sess-w1.jsonl')
    currentSourceFile.value = filePath
    sessionsDirMock.value = dir
  })

  afterEach(() => {
    setMigrationGate(Promise.resolve())
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 目录内 .tmp-migrate- 残留清单（C3/C6：应恒为空）。 */
  function tmpMigrateLeftovers(): string[] {
    return readdirSync(dir).filter(f => f.includes('.tmp-migrate-'))
  }

  // ── C2：F2 直附着零改写 ──────────────────────────────────────

  it('C2: cwd 活 + 无 session_end → switchSession 收 target.filePath，文件内容与 mtime 均不变', async () => {
    const content = makeLines(dir).join('\n') + '\n'
    writeFileSync(filePath, content, 'utf-8')
    const mtimeBefore = statSync(filePath).mtimeMs

    await env.lifecycle.restoreSession('sess-w1')

    expect(env.switchCalls).toEqual([filePath])
    // 零改写：内容逐字节不变 + mtime 不变（无任何写操作触碰文件）
    expect(readFileSync(filePath, 'utf-8')).toBe(content)
    expect(statSync(filePath).mtimeMs).toBe(mtimeBefore)
    expect(tmpMigrateLeftovers()).toEqual([])
  })

  // ── C3：F3 归一化（session_end，cwd 活）───────────────────────

  it('C3: 含 session_end（cwd 活）→ strip 后落回同一路径，header cwd 不动，其余行逐字节保留', async () => {
    const lines = makeLines(dir, { sessionEnd: true })
    writeFileSync(filePath, lines.join('\n') + '\n', 'utf-8')

    await env.lifecycle.restoreSession('sess-w1')

    // 附着的是原路径（非新文件）
    expect(env.switchCalls).toEqual([filePath])
    // 目录无 .tmp-migrate- 残留（rename 原子完成）
    expect(tmpMigrateLeftovers()).toEqual([])
    // 行级 diff：header / u1 / a1 逐字节保留，仅 session_end 行消失，末尾换行保留
    const after = readFileSync(filePath, 'utf-8')
    const kept = [lines[0]!, lines[1]!, lines[2]!]
    expect(after).toBe(kept.join('\n') + '\n')
    // header cwd 不动（cwd 活不做 fallback）
    expect(JSON.parse(after.split('\n')[0]!).cwd).toBe(dir)
  })

  // ── C4：F3 归一化（cwd 死，无 session_end）────────────────────

  it('C4: cwd 死路径（无 session_end）→ 仅 header 首行 cwd 变 homedir，其余行原样', async () => {
    const deadCwd = join(dir, 'deleted-worktree')
    const lines = makeLines(deadCwd)
    writeFileSync(filePath, lines.join('\n') + '\n', 'utf-8')

    await env.lifecycle.restoreSession('sess-w1')

    expect(env.switchCalls).toEqual([filePath])
    expect(tmpMigrateLeftovers()).toEqual([])
    const after = readFileSync(filePath, 'utf-8')
    const afterLines = after.split('\n')
    // 首行：仅 cwd 字段变为 homedir（其余字段与原行等值）
    const headerAfter = JSON.parse(afterLines[0]!)
    const headerBefore = JSON.parse(lines[0]!)
    expect(headerAfter.cwd).toBe(homedir())
    expect(headerAfter.id).toBe(headerBefore.id)
    expect(headerAfter.timestamp).toBe(headerBefore.timestamp)
    expect(headerAfter.version).toBe(headerBefore.version)
    // 其余行逐字节原样（C8：cwdFellBack 时 spawn cwd = homedir）
    expect(afterLines[1]).toBe(lines[1])
    expect(afterLines[2]).toBe(lines[2])
    expect(env.pm.createSession).toHaveBeenCalledWith('sess-w1', homedir(), expect.anything())
  })

  // ── C5：双条件（session_end + cwd 死）────────────────────────

  it('C5: session_end + cwd 死 → strip 与 cwd fallback 两种变换都发生', async () => {
    const deadCwd = join(dir, 'gone-worktree')
    const lines = makeLines(deadCwd, { sessionEnd: true })
    writeFileSync(filePath, lines.join('\n') + '\n', 'utf-8')

    await env.lifecycle.restoreSession('sess-w1')

    expect(env.switchCalls).toEqual([filePath])
    expect(tmpMigrateLeftovers()).toEqual([])
    const after = readFileSync(filePath, 'utf-8')
    expect(after).not.toContain('session_end')
    expect(JSON.parse(after.split('\n')[0]!).cwd).toBe(homedir())
    expect(after).toContain('"u1"')
    expect(after).toContain('"a1"')
  })

  // ── C6：幂等收敛 ─────────────────────────────────────────────

  it('C6: 归一化产物再次 restore → 走 F2 直附着（文件零写、无第二次归一化）', async () => {
    const deadCwd = join(dir, 'idempotent-worktree')
    const lines = makeLines(deadCwd, { sessionEnd: true })
    writeFileSync(filePath, lines.join('\n') + '\n', 'utf-8')

    // 第一次 restore：F3 归一化（session_end 被 strip + cwd 落 homedir）
    await env.lifecycle.restoreSession('sess-w1')
    const normalized = readFileSync(filePath, 'utf-8')
    const mtimeAfterNormalize = statSync(filePath).mtimeMs
    expect(normalized).not.toContain('session_end')

    // 第二次 restore：findScannedSession 经真实 parseSessionHeader 重读 header
    //（模拟 scanner 重扫）→ cwd 已是 homedir（活）且无 session_end → F2 直附着
    await env.lifecycle.restoreSession('sess-w1')

    expect(env.switchCalls).toEqual([filePath, filePath])
    // 文件零写：内容与 mtime 均不变（第二次未进 F3）
    expect(readFileSync(filePath, 'utf-8')).toBe(normalized)
    expect(statSync(filePath).mtimeMs).toBe(mtimeAfterNormalize)
    expect(tmpMigrateLeftovers()).toEqual([])
  })

  // ── C8：sidecar unlink 顺序 / safeDestroy ────────────────────

  it('C8: .meta.json 在 switchSession 成功后才 unlink（失败时保留旧终态）+ catch safeDestroy', async () => {
    const metaPath = filePath + '.meta.json'
    writeFileSync(filePath, makeLines(dir).join('\n') + '\n', 'utf-8')
    writeFileSync(metaPath, JSON.stringify({ type: 'session_end', outcome: 'done' }), 'utf-8')

    // 失败分支：switchSession 抛错 → .meta.json 保留 + pi 进程被 safeDestroy
    const failEnv = makeEnv({
      switchSessionImpl: async () => { throw new Error('switch failed') },
    })
    currentSourceFile.value = filePath
    await expect(failEnv.lifecycle.restoreSession('sess-w1')).rejects.toThrow('switch failed')
    expect(existsSync(metaPath)).toBe(true)
    expect(failEnv.pm.destroySession).toHaveBeenCalledWith('sess-w1')

    // 成功分支：switchSession 执行瞬间 .meta.json 仍存在（unlink 在成功之后）
    let metaExistedDuringSwitch = false
    const okEnv = makeEnv({
      switchSessionImpl: async () => { metaExistedDuringSwitch = existsSync(metaPath) },
    })
    currentSourceFile.value = filePath
    await okEnv.lifecycle.restoreSession('sess-w1')
    expect(metaExistedDuringSwitch).toBe(true)
    expect(existsSync(metaPath)).toBe(false)
  })

  // ── C1：fork 直附着 ──────────────────────────────────────────

  it('C1: forkSession → switchSession 收到的路径 === sessions 目录内的 forkedFilePath（直附着）', async () => {
    const sourceFile = join(dir, 'src.jsonl')
    writeFileSync(sourceFile, makeLines(dir).join('\n') + '\n', 'utf-8')
    currentSourceFile.value = sourceFile

    await env.lifecycle.forkSession('sess-w1', 'a1', true, 'fork-label')

    // fork 产物真实落在 sessions 目录（getSessionsDir 指向 dir）
    expect(env.switchCalls).toHaveLength(1)
    const attachedPath = env.switchCalls[0]!
    expect(attachedPath.startsWith(dir + '/')).toBe(true)
    expect(attachedPath.endsWith('.jsonl')).toBe(true)
    // 附着路径 = createForkedSessionFile 的产物文件（sessions 目录内正式文件，
    // 非旧 tmp 管线的 taiji-fork- 命名形态）
    expect(attachedPath).not.toContain('taiji-fork-')
    // 产物文件存在且直附着零改写（fork 后文件内容 = fork 时写出的内容）
    expect(existsSync(attachedPath)).toBe(true)
    const forkedContent = readFileSync(attachedPath, 'utf-8')
    expect(forkedContent).toContain('"u1"')
    expect(forkedContent).toContain('"a1"')
    // 显式 label 经 RPC 持久化（fork 流程不受直附着改造影响）
    expect(env.client.setSessionName).toHaveBeenCalledWith('fork-label')
  })

  // ── C7：fork cwd 兜底（集成路径）─────────────────────────────

  it('C7: 源 header cwd 死路径 → fork 产物 header cwd 为 homedir（createForkedSessionFile 生成时兜底）', async () => {
    const deadCwd = join(dir, 'dead-source-worktree')
    const sourceFile = join(dir, 'src-dead-cwd.jsonl')
    writeFileSync(sourceFile, makeLines(deadCwd).join('\n') + '\n', 'utf-8')
    currentSourceFile.value = sourceFile

    await env.lifecycle.forkSession('sess-w1', 'a1', true)

    const attachedPath = env.switchCalls[0]!
    const forkedHeader = JSON.parse(readFileSync(attachedPath, 'utf-8').split('\n')[0]!)
    expect(forkedHeader.cwd).toBe(homedir())
    expect(forkedHeader.cwd).not.toBe(deadCwd)
  })
})
describe('S6 归一化残留清理（差距复审 suggestion 6）', () => {
  let dir: string
  let env: ReturnType<typeof makeEnv>
  let filePath: string

  beforeEach(() => {
    vi.clearAllMocks()
    setMigrationGate(Promise.resolve())
    env = makeEnv()
    dir = mkdtempSync(join(tmpdir(), 's6-attach-'))
    filePath = join(dir, '2026-08-19T00-00-00-000Z_sess-s6.jsonl')
    currentSourceFile.value = filePath
    sessionsDirMock.value = dir
  })

  afterEach(() => {
    setMigrationGate(Promise.resolve())
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function tmpMigrateLeftovers(): string[] {
    return readdirSync(dir).filter(f => f.includes('.tmp-migrate-'))
  }

  /** 会话文件行集（id 固定 sess-s6，makeLines 本文件上方已有 sess-w1 版本，此处自备）。 */
  function s6Lines(cwd: string, opts: { sessionEnd?: boolean } = {}): string[] {
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-s6', timestamp: '2026-08-19T00:00:00.000Z', cwd }),
      JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-08-19T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }),
    ]
    if (opts.sessionEnd) {
      lines.push(JSON.stringify({ type: 'session_end', outcome: 'done', timestamp: '2026-08-19T00:00:03.000Z' }))
    }
    return lines
  }

  it('S6-1: F2 直附着前清扫——正常文件 + 预置崩溃残留 → restore 后残留消失、文件零改写', async () => {
    const content = s6Lines(dir).join('\n') + '\n'
    writeFileSync(filePath, content, 'utf-8')
    // 模拟上次进程在 write 与 rename 之间崩溃留下的残留（合法 session 内容、同 basename）
    const residue = `${filePath}.tmp-migrate-1787139239905.jsonl`
    writeFileSync(residue, content, 'utf-8')
    expect(tmpMigrateLeftovers().length).toBe(1)

    await env.lifecycle.restoreSession('sess-s6')

    expect(tmpMigrateLeftovers()).toEqual([])
    expect(readFileSync(filePath, 'utf-8')).toBe(content)
    expect(env.switchCalls).toEqual([filePath])
  })

  it('S6-2: F3 归一化前清扫——legacy 文件 + 预置旧残留 → 归一化成功且新旧残留都不剩', async () => {
    writeFileSync(filePath, s6Lines(dir, { sessionEnd: true }).join('\n') + '\n', 'utf-8')
    writeFileSync(`${filePath}.tmp-migrate-1111111111111.jsonl`, 'stale\n', 'utf-8')

    await env.lifecycle.restoreSession('sess-s6')

    // 旧残留被清扫 + 本次归一化的临时文件被 rename 消费 → 目录零残留
    expect(tmpMigrateLeftovers()).toEqual([])
    // 归一化本身仍正确：session_end 被 strip
    expect(readFileSync(filePath, 'utf-8')).not.toContain('session_end')
    expect(env.switchCalls).toEqual([filePath])
  })

  it('S6-3: delete 链清扫——session 删除时残留与 sidecar 一并清走', async () => {
    writeFileSync(filePath, s6Lines(dir).join('\n') + '\n', 'utf-8')
    writeFileSync(`${filePath}.tmp-migrate-2222222222222.jsonl`, 'stale\n', 'utf-8')
    writeFileSync(`${filePath}.meta.json`, '{"outcome":"done"}', 'utf-8')
    // 另一个 session 的残留：不被误删（basename 前缀精确匹配）
    const otherResidue = join(dir, '2026-08-19T00-00-00-000Z_sess-other.jsonl.tmp-migrate-3333333333333.jsonl')
    writeFileSync(otherResidue, 'other\n', 'utf-8')

    await env.lifecycle.delete('sess-s6')

    expect(env.sessionStore.trash).toHaveBeenCalledWith(filePath)
    expect(readdirSync(dir)).not.toContain('2026-08-19T00-00-00-000Z_sess-s6.jsonl.tmp-migrate-2222222222222.jsonl')
    expect(readdirSync(dir)).not.toContain('2026-08-19T00-00-00-000Z_sess-s6.jsonl.meta.json')
    expect(readdirSync(dir)).toContain('2026-08-19T00-00-00-000Z_sess-other.jsonl.tmp-migrate-3333333333333.jsonl')
  })
})
// ── D4 restore-abort 失败链（R3 S-3 补测：forceQuitFallback 也失败 → 吞错 + 标记保留 + 环不启动）──
//
// applyRestoreAbortConvergence 的 fallbackErr catch 此前零覆盖：abort RPC 超时 → fallback
// 走 forceQuitSession 完整链，其自身也失败（极端）→ 标记保留 + 环不启动，restore 主体不回滚。
describe('D4 restore-abort 失败链：fallback 也失败吞错（R3 S-3）', () => {
  let dir: string
  let env: ReturnType<typeof makeEnv>
  let filePath: string
  let warnSpy: ReturnType<typeof vi.spyOn>
  const markStore = {
    marks: new Map<string, { source: ForceQuitSource }>(),
    markUserStopped: vi.fn((id: string, source: ForceQuitSource) => { markStore.marks.set(id, { source }) }),
    hasUserStoppedMark: vi.fn((id: string) => markStore.marks.has(id)),
    clearUserStoppedMark: vi.fn((id: string) => { markStore.marks.delete(id) }),
    clearAllUserStoppedMarks: vi.fn(() => markStore.marks.clear()),
  }

  beforeEach(() => {
    vi.clearAllMocks()
    setMigrationGate(Promise.resolve())
    dir = mkdtempSync(join(tmpdir(), 'w1-restore-abort-'))
    filePath = join(dir, '2026-08-19T00-00-00-000Z_sess-w1.jsonl')
    currentSourceFile.value = filePath
    sessionsDirMock.value = dir
    writeFileSync(filePath, makeLines(dir).join('\n') + '\n', 'utf-8')
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    markStore.marks.clear()
    markStore.markUserStopped('sess-w1', 'user_force_quit')
    userStoppedGate.configure({ marks: markStore, abortSession: vi.fn(async () => undefined) })
  })

  afterEach(() => {
    userStoppedGate.resetForTest()
    warnSpy.mockRestore()
    setMigrationGate(Promise.resolve())
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('abort 抛错 → fallback 也抛错 → 两段 warn 出声、标记保留、环不启动、restore 照常返回（不向上传播）', async () => {
    const fallback = vi.fn(async () => { throw new Error('force-quit also exploded') })
    env = makeEnv({ abortImpl: vi.fn(async () => { throw new Error('abort rpc timeout') }), forceQuitFallback: fallback })

    // 失败链吞错：restore 主体不可回滚（session 已复活进 Map），收敛细节不泄漏成 restore 失败
    await expect(env.lifecycle.restoreSession('sess-w1')).resolves.toBeDefined()

    expect(env.client.abort).toHaveBeenCalledTimes(1)
    expect(fallback).toHaveBeenCalledWith('sess-w1')
    const warns = warnSpy.mock.calls.map(String).join(' ')
    expect(warns).toContain('restore-abort failed for sess-w1')
    expect(warns).toContain('force-quit fallback also failed for sess-w1')
    // 标记保留（不视为已消费，下次 restore 重试；环未启动 → 无清理发生）
    expect(userStoppedGate.hasUserStoppedMark('sess-w1')).toBe(true)
  })

  it('abort 成功主路径（对照）：启动收敛环，收敛链路无 warn', async () => {
    env = makeEnv()
    await expect(env.lifecycle.restoreSession('sess-w1')).resolves.toBeDefined()
    expect(env.client.abort).toHaveBeenCalledTimes(1)
    // assertPiSessionFile 对无 sessionFile 的 mock client 会 warn（与本链路无关）——只断言收敛链路自身不出声
    expect(warnSpy.mock.calls.map(String).join(' ')).not.toContain('restore-abort failed for')
    // abort 成功 → 环启动、标记存活待收敛（窗满由 UserStoppedGate 状态机清理，见
    // user-stopped-convergence.test.ts 状态机组）
    expect(userStoppedGate.hasUserStoppedMark('sess-w1')).toBe(true)
  })
})
});


// ── session-lifecycle 部分原自带同形 pi-paths mock：与文件头部 attach 节的同模块 mock
// 双注册 last-wins（后注册者胜、前节变量不被读取 → C1/C7 fork 写入 not-yet-initialized 路径
// 被 fs-guard 拦截）。此处删除重复注册，两节共用文件头部的 sessionsDirMock（各节 hook
// 先赋值自己节再跑本节用例，顺序执行无竞争）。──


// 模块 mock 声明完毕后再 import 被测对象
type WarnSpy = ReturnType<typeof vi.spyOn>


/** 断言辅助：warn 序列中存在含指定 kill_source 的日志行，返回该行。 */
function findKillLog(spy: WarnSpy, source: string): string | undefined {
  return spy.mock.calls
    .map((c: unknown[]) => (typeof c[0] === 'string' ? c[0] : ''))
    .find((line: string) => line.includes(`kill_source=${source}`))
}


// ── K1 / K2：message-dispatcher（harness 同 silent-abort-destroy.test.ts）──

function makeMockSession(): IManagedSessionView {
  return {
    id: 's1',
    cwd: '/test',
    label: 'test',
    modelId: 'm1',
    createdAt: 1,
    lastActiveAt: 1,
    tokenCount: 0,
    inputTokens: 0,
        bashRunToken: undefined,
  }
}


function makeDispatcherMocks(_opts: { abortError?: Error } = {}) {
  const session = makeMockSession()
  const client = {
    abort: vi.fn(async () => {
      if (_opts.abortError) throw _opts.abortError
    }),
  } as unknown as IPiEngine

  const bus = {
    publish: vi.fn((_sid: string, _m: ServerMessage) => {}),
  } as unknown as IMessageBus

  const svc: IDispatcherSessionOps = {
    getSessionByClient: vi.fn(() => session),
    detachSession: vi.fn(),
    persistSessionOutcome: vi.fn(),
    clearSessionOutcome: vi.fn(),
    removeSessionEntry: vi.fn(),
    ensureActive: vi.fn(),
    getSession: vi.fn(() => undefined),
  }

  const pm = {
    getClient: vi.fn(() => client),
    destroySession: vi.fn(async () => {}),
  } as unknown as IProcessManager

  const workspace = { record: vi.fn() } as unknown as WorkspaceService
  const dispatcher = new MessageDispatcher(svc, pm, workspace, bus)
  return { dispatcher, svc, pm }
}


/** 与 attach 测试同款：target 经真实 parseSessionHeader 从 tmp 文件派生。 */
function makeLifecycleEnv() {
  const client = {
    getState: vi.fn(async () => ({ sessionId: 's-1' })),
    switchSession: vi.fn(async (_sessionPath: string) => {}),
    setSessionName: vi.fn(async () => undefined),
  }
  const svc: ILifecycleSessionOps = {
    getExtensionPaths: vi.fn(async () => [] as string[]),
    getSkillPaths: vi.fn(() => [] as string[]),
    getReplaceSystemPrompt: vi.fn(() => undefined),
    getLaunchPresetOptions: vi.fn(async () => undefined),
    toSummary: vi.fn((s: IManagedSessionView): SessionSummary => ({
      id: s.id, label: s.label, cwd: s.cwd, status: 'active',
      lastActiveAt: 1,
    })),
    findScannedSession: vi.fn((id: string): ScannedSession | undefined => {
      const filePath = currentSourceFile_m2.value
      const header = parseSessionHeader(filePath)
      if (!header || header.id !== id) return undefined
      return {
        id, filePath, cwd: header.cwd, name: 'target',
        lastModified: Date.now(), timestamp: header.timestamp, size: 0,
      } as ScannedSession
    }),
    removeSessionEntry: vi.fn(),
    fetchAndBroadcastContext: vi.fn(async () => undefined),
    notifySessionCreated: vi.fn(),
    getActiveSummaries: vi.fn(() => []),
  }
  const pm = {
    createSession: vi.fn(async () => client),
    destroySession: vi.fn(async () => undefined),
    // D5② 短路预检读点（session-dead-structural-fixes）：restoreSession 开头查活跃 client；
    // undefined = 无 client → 不短路 → 走全流程 K3 清场（本组用例的目标路径）。
    getClient: vi.fn(() => undefined),
  } as unknown as IProcessManager
  const configStore = {
    getDefaultModel: vi.fn(() => ({ provider: 'p', modelId: 'm' })),
  } as unknown as IConfigStore
  const sessionStore = {
    refreshAll: vi.fn(),
    invalidateScanCache: vi.fn(),
    persistPresetBinding: vi.fn(),
    persistProjectBinding: vi.fn(),
    trash: vi.fn(async () => undefined),
    invalidateMetaCache: vi.fn(),
  } as unknown as ISessionStore
  const workspaceService = { record: vi.fn() } as unknown as WorkspaceService

  const registerDeps: ISessionRegisterDeps = {
    adapterFactory: () => ({ attach: vi.fn(), detach: vi.fn() }) as unknown as IEventAdapter,
    getMessageBus: () => null,
    broadcastGlobal: () => {},
  }

  const lifecycle = new SessionLifecycle(svc, pm, configStore, sessionStore, workspaceService, registerDeps)
  return { lifecycle, pm }
}


// ── K7：reap-orphan-pi（全依赖注入，零真实进程/等待）──

const REAP_SESSIONS_DIR = '/data/sessions-kill-log-test'


// 判据 v2（四条合取）的清单值 fixture：孤儿 argv 的 --extension 值须 ∈ 注入清单
const MARKER = '/data/staged-pi-spawn-marker'


function orphanRow(pid: number): string {
  // ps 单行：ppid=1（reparent 证据）+ 判据 v2 同形 argv（rpc + no-extensions + 清单值 --extension）
  return `  ${pid}     1 /usr/bin/node /pi/cli.js --mode rpc --no-extensions --approve --extension ${MARKER}`
}


// ======================================================================
// ← test/e1-e3-real-verify.test.ts
// ======================================================================

let fixtureDir: string


let fixtureConfigService: ConfigService


/** E1 的「反向 api」构造：保证新值与当前展示值必不相同（否则断言可能恒真）。 */
function oppositeApi(current: string | undefined): string {
  return current === 'anthropic-messages' ? 'openai-completions' : 'anthropic-messages'
}


/**
 * E1 分体系断言单点（设计 D1③）——始终做真实落盘读取（readModels，绕过缓存）：
 * - custom：provider 级 api 是 custom 的定义权威 → 新值落到 listProviders 与 models.json；
 * - catalog：provider 级 `type` 被忽略（协议是模型级属性）→ 盘上 api 键保持原状（无键仍无键 /
 *   有旧值仍为旧值），派生展示（listProviders().api）保持原状且不等于新传入值。
 */
function assertApiTypeByKind(service: ConfigService, kind: 'custom' | 'catalog', providerId: string): void {
  const before = service.listProviders().find(p => p.id === providerId)
  if (!before) throw new Error(`被测 ${kind} provider 不在 listProviders() 结果中：${providerId}`)
  const newApi = oppositeApi(before.api)
  const rawBefore = readModels().providers[providerId]?.api

  // 无 await 分支（本用例不传 apiKey/models/authMethod）时 setProvider 同步执行到底，
  // 调用后即可读到落盘结果——依赖 setProvider 的同步前缀时序契约（见其实现注释）。
  service.setProvider(providerId, { type: newApi })

  const after = service.listProviders().find(p => p.id === providerId)!
  const rawAfter = readModels().providers[providerId]?.api

  if (kind === 'custom') {
    expect(after.api).toBe(newApi)
    expect(rawAfter).toBe(newApi)
  } else {
    expect(after.api).toBe(before.api)
    expect(after.api).not.toBe(newApi)
    expect(rawAfter).toBe(rawBefore)
    expect(rawAfter).not.toBe(newApi)
  }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('test-extra7', () => {
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('kill-path-logging', () => {
describe('D5① K1/K2：message-dispatcher kill 日志（kill_source 结构化字段）', () => {
  let warnSpy: WarnSpy

  beforeEach(() => {
    vi.clearAllMocks()
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('K1: forceQuit（用户强制退出）→ warn 含 kill_source=user_force_quit 与信号链', async () => {
    const { dispatcher } = makeDispatcherMocks()

    await dispatcher.forceQuit('s1')

    const line = findKillLog(warnSpy, 'user_force_quit')
    expect(line).toBeDefined()
    // 信号链要素：谁发起（用户经 session.forceQuit RPC）+ 收敛链
    expect(line).toContain('session s1')
    expect(line).toContain('forceQuit')
  })

})
describe('D5① K3/K5：session-lifecycle kill 日志（kill_source 结构化字段）', () => {
  let warnSpy: WarnSpy
  let dir: string
  let filePath: string

  beforeEach(() => {
    vi.clearAllMocks()
    setMigrationGate(Promise.resolve())
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    dir = mkdtempSync(join(tmpdir(), 'kill-path-logging-'))
    filePath = join(dir, '2026-08-19T00-00-00-000Z_sess-kill-log.jsonl')
    currentSourceFile_m2.value = filePath
    sessionsDirMock.value = dir
    writeFileSync(
      filePath,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'sess-kill-log', timestamp: '2026-08-19T00:00:00.000Z', cwd: dir }),
        JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-08-19T00:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }),
      ].join('\n') + '\n',
      'utf-8',
    )
  })

  afterEach(() => {
    warnSpy.mockRestore()
    setMigrationGate(Promise.resolve())
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('K3: restoreSession 清场杀活跃旧 pi → warn 含 kill_source=restore_clear 与信号链', async () => {
    const { lifecycle, pm } = makeLifecycleEnv()

    // 第一次 restore 注册 session 进 Map；第二次 restore 命中 existing → 清场杀旧 pi 分支
    await lifecycle.restoreSession('sess-kill-log')
    await lifecycle.restoreSession('sess-kill-log')

    const line = findKillLog(warnSpy, 'restore_clear')
    expect(line).toBeDefined()
    expect(line).toContain('sess-kill-log')
    // 信号链要素：清场 → 重开
    expect(line).toContain('safeDestroy')
    // 物理销毁被调：旧 pi 确实被销毁
    expect(pm.destroySession).toHaveBeenCalled()
  })

  it('K5: delete 活跃 session → warn 含 kill_source=delete 与信号链', async () => {
    const { lifecycle, pm } = makeLifecycleEnv()

    // 先 restore 使 session 进 Map（active 分支才有 kill 对象）
    await lifecycle.restoreSession('sess-kill-log')
    warnSpy.mockClear()

    await lifecycle.delete('sess-kill-log')

    const line = findKillLog(warnSpy, 'delete')
    expect(line).toBeDefined()
    expect(line).toContain('sess-kill-log')
    // 物理销毁被调：活跃 pi 确实被销毁
    expect(pm.destroySession).toHaveBeenCalledWith('sess-kill-log')
  })
})
// ── K6 / K8：process-manager（rpc-client 模块已文件级 mock）──

describe('D5① K6/K8：process-manager kill 日志（kill_source 结构化字段）', () => {
  let warnSpy: WarnSpy
  let pm: ProcessManager

  beforeEach(() => {
    vi.clearAllMocks()
    exitCallbacksRegistry.callbacks.length = 0
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    pm = new ProcessManager('/fake-project-root')
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('K6: destroyAll 批量销毁 → warn 含 kill_source=destroy_all 与会话清单', async () => {
    // cwd 仅被存入 ManagedProcess（fake rpc-client 不 spawn），无存在性要求
    await pm.createSession('sess-a', '/tmp/kill-path-logging-fake-cwd')
    await pm.createSession('sess-b', '/tmp/kill-path-logging-fake-cwd')

    await pm.destroyAll()

    const line = findKillLog(warnSpy, 'destroy_all')
    expect(line).toBeDefined()
    // 信号链要素：批量扇出 + 会话清单可追溯
    expect(line).toContain('sess-a')
    expect(line).toContain('sess-b')
    expect(pm.size).toBe(0)
  })

  it('K6 空表：无进程时 destroyAll 不打 kill 日志（零 kill 零日志）', async () => {
    await pm.destroyAll()
    expect(findKillLog(warnSpy, 'destroy_all')).toBeUndefined()
  })

  it('K8: client 异常退出回调（非 intentional destroy）→ warn 含 kill_source=exit_converge', async () => {
    await pm.createSession('sess-crash', '/tmp/kill-path-logging-fake-cwd')
    expect(exitCallbacksRegistry.callbacks.length).toBe(1)

    // 模拟 pi 进程自发退出（crash / 外部 kill，exit 143 形态）
    exitCallbacksRegistry.callbacks[0]!(143, 'terminated')

    const line = findKillLog(warnSpy, 'exit_converge')
    expect(line).toBeDefined()
    expect(line).toContain('sess-crash')
    expect(line).toContain('143')
  })
})
describe('D5① K7：reap-orphan-pi 收殓日志（kill_source 结构化字段）', () => {
  let warnSpy: WarnSpy

  beforeEach(() => {
    vi.clearAllMocks()
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
  })

  it('K7: 启动孤儿收殓命中孤儿 → warn 含 kill_source=reap_orphan 与信号链', async () => {
    const signalCalls: Array<{ pid: number; signal: 'SIGKILL' }> = []
    const options: ReapOrphanOptions = {
      dataDir: REAP_SESSIONS_DIR,
      ownPid: 999,
      listProcesses: () => Promise.resolve(orphanRow(4242)),
      readSpawnMarkers: () => [MARKER],
      signal: (pid, signal) => {
        signalCalls.push({ pid, signal })
      },
    }

    const result = await reapOrphanPiProcesses(options)

    expect(result.reaped).toEqual([4242])
    const line = findKillLog(warnSpy, 'reap_orphan')
    expect(line).toBeDefined()
    // 信号链要素：孤儿判定 + SIGKILL 直杀
    expect(line).toContain('SIGKILL')
    expect(signalCalls[0]).toEqual({ pid: 4242, signal: 'SIGKILL' })
  })

  it('K7 无孤儿：零收殓不打 kill 日志', async () => {
    const options: ReapOrphanOptions = {
      dataDir: REAP_SESSIONS_DIR,
      ownPid: 999,
      listProcesses: () => Promise.resolve(''),
      readSpawnMarkers: () => [MARKER],
      signal: () => {},
    }
    const result = await reapOrphanPiProcesses(options)
    expect(result.reaped).toEqual([])
    expect(findKillLog(warnSpy, 'reap_orphan')).toBeUndefined()
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('e1-e3-real-verify', () => {
/**
 * 自建 fixture（不依赖真实数据目录）：覆盖 E1 的 custom + catalog 两分支与 E3 的默认模型落盘。
 *
 * mkdtemp 自建 models.json（custom 1 个 + catalog 2 个变体）保证两分支可执行证据完整：
 * catalog「无 api 键」与「有旧 api 键」两种落盘形态都断言。写删全部落在 mkdtemp
 * 临时目录内（fs-guard 白名单），不碰真实数据目录。
 */
describe('E1/E3 分体系 real 层持久化（自建 fixture）', () => {
  beforeAll(() => {
    fixtureDir = mkdtempSync(join(tmpdir(), 'e1-kind-fixture-'))
    const piAgentDir = join(fixtureDir, 'agent')
    mkdirSync(piAgentDir, { recursive: true })
    const providers = {
      // catalog（id 命中内置快照），override 无 provider 级 api 键
      anthropic: { name: 'Anthropic', baseUrl: 'https://api.anthropic.com', models: [] },
      // catalog + 既有 provider 级 api 键（历史冻结值形态）
      openai: { name: 'OpenAI', api: 'openai-completions', baseUrl: 'https://api.openai.com/v1', models: [] },
      // custom（id 不在内置快照）：provider 级 api 是定义权威
      'fixture-custom': {
        name: 'Fixture Custom',
        api: 'openai-completions',
        baseUrl: 'https://example.invalid/v1',
        apiKey: 'sk-fixture',
        models: [{ id: 'fixture-model', name: 'Fixture Model' }],
      },
    }
    writeFileSync(join(piAgentDir, 'models.json'), JSON.stringify({ providers }, null, 2))
    writeFileSync(join(piAgentDir, 'settings.json'), '{}')

    setModelsPath(join(piAgentDir, 'models.json'))
    setSettingsPath(join(piAgentDir, 'settings.json'))
    refreshModels()
    const fixtureStore = new PiConfigStore()
    fixtureConfigService = new ConfigService(
      fixtureDir,
      fixtureStore,
      undefined,
      undefined,
      undefined,
      // M2fg 恒注入形态：凭据判定经 resolver 批量 sync 版（auth.json 路径指向临时目录，
      // 恒 miss；models.json 路径经真 PiConfigStore 读 fixture）
      new ProviderCredentialResolver({
        authService: { getCredential: async () => undefined },
        authStorage: new AuthStorage(join(piAgentDir, 'auth.json')),
        configStore: fixtureStore,
      }),
    )

    // fixture 前提自检：kind 判定符合构造意图，否则下面的分体系断言无意义
    const kinds = new Map(fixtureConfigService.listProviders().map(p => [p.id as string, p.kind]))
    expect(kinds.get('anthropic')).toBe('catalog')
    expect(kinds.get('openai')).toBe('catalog')
    expect(kinds.get('fixture-custom')).toBe('custom')
  })

  afterAll(() => {
    if (fixtureDir && existsSync(fixtureDir)) rmSync(fixtureDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('E1-fixture/custom: provider 级 api 是 custom 的定义权威 → models.json 落盘新值', () => {
    assertApiTypeByKind(fixtureConfigService, 'custom', 'fixture-custom')
  })

  it('E1-fixture/catalog: provider 级 type 被忽略 → 盘上 api 键保持原状（无键仍无键 / 旧值仍旧值）', () => {
    // 变体一：无 api 键 → 落盘后仍无该键
    assertApiTypeByKind(fixtureConfigService, 'catalog', 'anthropic')
    expect((readModels().providers.anthropic ?? {}) as Record<string, unknown>).not.toHaveProperty('api')

    // 变体二：既有 api 键 → 保持旧值，不被新传入的 type 覆盖
    assertApiTypeByKind(fixtureConfigService, 'catalog', 'openai')
    expect(readModels().providers.openai?.api).toBe('openai-completions')
  })

  it('E3-fixture: setDefaultModel → settings.json 落盘 defaultProvider/defaultModel', () => {
    fixtureConfigService.setDefaultModel('fixture-custom' as ProviderId, 'fixture-model')

    // 直接读盘验证（绕过缓存）：defaultProvider/defaultModel 双键落盘
    const settings = readSettings()
    expect(settings.defaultProvider).toBe('fixture-custom')
    expect(settings.defaultModel).toBe('fixture-model')
  })
})
});
});
afterEach(() => {
  sessionsDirMock.value = '/mock/not-yet-initialized'
})
})
