/**
 * SessionRecords 同被测对象多测试文件合并产物（P5 落盘）。
 * 来源：
 *   - src/__tests__/session-record-entries.test.ts（entry 派生缓存增量拉取 + readActivePiEntries + SessionService×MessageBus/thinking/model 并簇）
 *   - src/services/session/__tests__/session-records-reconcile.test.ts（送达水位对账 + U6d 撤回契约）
 *   - src/services/session/__tests__/workflow-member-running.test.ts（hasRunningWorkflowMember）
 *
 * 合并口径：pi-paths / @taiji/shared/paths 的 mock 统一到文件顶层，数据目录重定向仅在
 * reconcile 各 describe 作用域内生效（dir 为空时回落真实实现）；重名 helper 改名
 * （makeWorkflowMemberRecords）；其余用例名与断言逐字保留。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ServerMessage, Subagent } from '@taiji/shared'
import type { WorkflowRun } from '@zhushanwen/subagent-core/workflow'
import { SessionService } from '../session-service.js'
import { MessageBus } from '../../message-bus/message-bus.js'
import type { IMessageBroker } from '../../../interfaces.js'
import type { IMessageBus } from '../../message-bus/message-bus.js'
import type { IPiEngine, IProcessManager } from '../../ports/pi-engine.js'
import type { ISessionStore } from '../../ports/session.js'
import type { BusClient } from '../../message-bus/types.js'
import { SessionRecords, type RecordEntriesCache, type SessionRecordsDeps } from '../session-records.js'
import { readActivePiEntries } from '../session-pi-entries.js'
import { setLogReportSink } from '../log-report-router.js'
import { WorkflowNextProjection } from '../../workflow-next/run-projection.js'
import {
  InMemoryRunLogStore,
  RUN_ID_A,
  runCreated,
  runInterrupted,
  stepSettled,
  stepStarted,
} from '../../workflow-next/__tests__/helpers/in-memory-run-store.js'

/** record-entry 失效防抖窗口（ms）：与 session-records.invalidateRecordEntries 的防抖等值（该域防抖仍在，与标量快照无关）。 */
const RECORD_ENTRY_DEBOUNCE_MS = 300

/** reconcile 专属数据目录（hoisted：vi.mock 工厂内引用）——dir 为空时回落真实实现。 */
const dataDirRef = vi.hoisted(() => ({ dir: '' }))

vi.mock('../../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-paths.js')>()
  return {
    ...actual,
    getPiAgentDir: () => dataDirRef.dir || actual.getPiAgentDir(),
    // 投影事件源目录（recordsDir 第二参）与生产 getConfigDir 同源，一并重定向
    getConfigDir: () => dataDirRef.dir || actual.getConfigDir(),
  }
})

// session 存储树数据根（<dataDir>/ext-sessions/）同 ref 重定向——守卫锚与 fixture
// 树根一致的既有形态
vi.mock('@taiji/shared/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared/paths')>()
  return {
    ...actual,
    getDataDir: () => dataDirRef.dir || actual.getDataDir(),
  }
})

afterEach(() => {
  setLogReportSink(null)
  vi.restoreAllMocks()
})

// ======================================================================
// ← src/__tests__/session-record-entries.test.ts
// ======================================================================
/** 收集型 mock ws（BusClient 契约）。 */
function createMockWs(): BusClient & { sent: string[] } {
  const sent: string[] = []
  return { readyState: 1, send: (payload: string) => { sent.push(payload) }, sent }
}

/** get_entries RPC 返回形态（pi GetEntriesResponse：{entries, leafId}）。 */
type GetEntriesResult = { data?: { entries?: unknown[]; leafId?: string | null } }

/**
 * v2 subagent-record 注册条目（身份半边；mainSessionId 是派生视图的 session 归属键，
 * 必须等于被测 sessionId——派生视图按此过滤跨会话注册条目）。
 */
function subagentRegisteredEntry(sid: string, id: string, entryId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'custom',
    customType: 'subagent-record',
    id: entryId,
    parentId: null,
    timestamp: '2026-08-19T00:00:00Z',
    data: {
      v: 2,
      kind: 'registered',
      id,
      agent: 'worker',
      task: 'Do work',
      slug: 'work',
      origin: 'tool',
      mainSessionId: sid,
      depth: 0,
      startedAt: 1000,
      ...extra,
    },
  }
}

/** v2 subagent-record 终态条目（终局半边：status 归一 idle + stopReason + 统计）。 */
function subagentSettledEntry(id: string, entryId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'custom',
    customType: 'subagent-record',
    id: entryId,
    parentId: null,
    timestamp: '2026-08-19T00:00:01Z',
    data: {
      v: 2,
      kind: 'settled',
      id,
      status: 'idle',
      stopReason: 'completed',
      endedAt: 2000,
      turns: 1,
      totalTokens: 10,
      model: 'test-model',
      thinkingLevel: 'low',
      ...extra,
    },
  }
}

/** v2 workflow-record 注册条目（E28 后派生视图不再扫描该族——fixture 仅用于钉「entry 通道不产 workflow 帧」拒读在场断言）。 */
function workflowRegisteredEntry(runId: string, entryId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'custom',
    customType: 'workflow-record',
    id: entryId,
    parentId: null,
    timestamp: '2026-08-19T00:00:00Z',
    data: {
      v: 2,
      kind: 'registered',
      runId,
      workflowName: 'test-flow',
      scriptName: 'test-flow',
      slug: 'test-flow',
      startedAt: 1000,
      recordPath: `/tmp/workflow-state/${runId}.record.jsonl`,
      ...extra,
    },
  }
}

/** workflow run log run 域事件 fixture（与 session-projection-bundle 同形态，v1 信封——v!==1 被解析器拒）。 */
function wf2Event(fields: Record<string, unknown>): { type: string; ts: number; seq: number; v: number; [key: string]: unknown } {
  return { v: 1, ts: 1000, ...fields } as { type: string; ts: number; seq: number; v: number; [key: string]: unknown }
}

/**
 * 最小装置：真 MessageBus + mock client（getEntries / getState / getSessionStats /
 * getCommands 可编程）。SessionService 构造形态对齐 w12-owner-snapshot-publish。
 * sessionMeta：运行日志推送用例透传（ensureProjection 经 scanSessions 找 meta 才建
 * 带事件源的投影；缺省 [] = entry-only 降级形态）。
 */
function makeFixture(sessionMeta: Array<{ id: string; filePath: string }> = []) {
  const client = {
    getEntries: vi.fn(async (_since?: string) => ({ data: { entries: [], leafId: null } }) as GetEntriesResult),
    getState: vi.fn(async () => ({ sessionName: 'w18', thinkingLevel: 'low', model: { id: 'm', provider: 'p' }, pendingMessageCount: 0 }) as Record<string, unknown>),
    getSessionStats: vi.fn(async () => ({ contextUsage: { tokens: 1000, contextWindow: 128000, percent: 1 } }) as Record<string, unknown>),
    getCommands: vi.fn(async () => [] as unknown),
    setModel: vi.fn(async () => undefined),
  }
  const pm = {
    onSessionExit: vi.fn(),
    getClient: vi.fn(() => client as unknown as IPiEngine),
    getSessionIdByClient: vi.fn(() => 'fixture-sid'),
  } as unknown as IProcessManager
  const bus = new MessageBus()
  const svc = new SessionService(
    pm,
    { broadcast: vi.fn() } as unknown as IMessageBroker,
    () => ({ attach: vi.fn(), detach: vi.fn() }),
    '/test/project-root',
    {} as never, // extensionService：被测路径未消费
    { getDefaultModel: () => ({ provider: 'p', modelId: 'm' }) } as never, // configStore
    { scanSessions: vi.fn(() => sessionMeta), extractSessionOutcome: vi.fn(() => null), persistSessionEnd: vi.fn() } as never, // sessionStore
    { pruneStaleCache: vi.fn(), readGitInfo: vi.fn(() => undefined) } as never, // gitInfoReader
    {} as never, // workspaceService
    bus,
  )
  svc.setMessageBus(bus)
  return { svc, bus, client }
}

/** 订阅 ws 上指定 type 的已收消息列表。 */
function received(ws: { sent: string[] }, type: string): ServerMessage[] {
  return ws.sent.map((s) => JSON.parse(s) as ServerMessage).filter((m) => m.type === type)
}

describe('W18：record entry 派生缓存——增量拉取编排（mock RPC 层）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('初始态全量：首次失效（cursor=null）→ getEntries() 无参全量 → 发布 session.subagents（旧 workflow 条目拒读钉）', async () => {
    const fx = makeFixture()
    const sid = 'w18-full'
    const ws = createMockWs()
    fx.bus.subscribe(sid, ws)
    await fx.svc.initializeManagedSession(sid, {} as unknown as IPiEngine, '/tmp', 'test')
    await vi.advanceTimersByTimeAsync(1)

    fx.client.getEntries.mockResolvedValueOnce({
      data: {
        entries: [
          subagentRegisteredEntry(sid, 'sa-1', 'e-1'),
          // workflow-record 条目在场（拒读钉）：E28 后派生视图不再扫描该族条目
          workflowRegisteredEntry('wf-1', 'e-2'),
        ],
        leafId: 'e-2',
      },
    } as GetEntriesResult)

    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS + 50)

    // 首次拉取全量：getEntries 无 since 参数
    expect(fx.client.getEntries).toHaveBeenCalledWith()
    const subMsgs = received(ws, 'session.subagents')
    expect(subMsgs).toHaveLength(1)
    expect(subMsgs[0]!.payload).toEqual({
      batchInProgress: true,
      sessionId: sid,
      subagents: [expect.objectContaining({ subagentId: 'sa-1', status: 'running' })],
    })
    // workflow 帧不随 entry 通道产出（E28 收口：workflow2 不写主会话 workflow-record
    // 条目，entry 扫描器族已拆——workflowUpdate 单源 = workflow run log 推送/冷读）。
    // workflow-record 条目在场也不产帧 = 拒读在场的正向钉。
    const wfMsgs = received(ws, 'session.workflowUpdate')
    expect(wfMsgs).toHaveLength(0)
    // stateSnapshot last-value（重连恢复语义）：subagents 帧入快照
    const late = fx.bus.subscribe(sid, createMockWs())
    expect(late.stateSnapshot.some((m: ServerMessage) => m.type === 'session.subagents')).toBe(true)
  })

  it('增量拉取：cursor 建立后失效 → getEntries(since=cursor)，merge 增量快照', async () => {
    const fx = makeFixture()
    const sid = 'w18-inc'
    const ws = createMockWs()
    fx.bus.subscribe(sid, ws)
    await fx.svc.initializeManagedSession(sid, {} as unknown as IPiEngine, '/tmp', 'test')
    await vi.advanceTimersByTimeAsync(1)

    // 首次全量：sa-1 running + leafId e-1
    fx.client.getEntries.mockResolvedValueOnce({
      data: { entries: [subagentRegisteredEntry(sid, 'sa-1', 'e-1')], leafId: 'e-1' },
    } as GetEntriesResult)
    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS + 50)
    expect(received(ws, 'session.subagents')).toHaveLength(1)

    // 第二次失效：增量窗口（since=e-1）只带终态条目
    fx.client.getEntries.mockResolvedValueOnce({
      data: { entries: [subagentSettledEntry('sa-1', 'e-2', { stopReason: 'failed', endedAt: 61000, error: 'boom' })], leafId: 'e-2' },
    } as GetEntriesResult)
    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS + 50)

    // 增量拉取带 since=上次 leafId
    expect(fx.client.getEntries).toHaveBeenCalledWith('e-1')
    const subMsgs = received(ws, 'session.subagents')
    expect(subMsgs).toHaveLength(2)
    // merge 后终态收敛（增量终态条目覆盖 running 基线，列表仍是全量派生）
    expect(subMsgs[1]!.payload).toEqual({
      batchInProgress: true,
      sessionId: sid,
      // v2 终态条目直定 idle + stopReason（v1 的 closed→idle 归一 + closedReason 派生位已随 v1 层删除）
      subagents: [expect.objectContaining({ subagentId: 'sa-1', status: 'idle', stopReason: 'failed' })],
    })
  })

  it('防抖合并 + 变化抑制：窗口内多次失效只拉一次；无变化的拉取不重复发布', async () => {
    const fx = makeFixture()
    const sid = 'w18-debounce'
    const ws = createMockWs()
    fx.bus.subscribe(sid, ws)
    await fx.svc.initializeManagedSession(sid, {} as unknown as IPiEngine, '/tmp', 'test')
    await vi.advanceTimersByTimeAsync(1)

    fx.client.getEntries.mockResolvedValue({
      data: { entries: [subagentRegisteredEntry(sid, 'sa-1', 'e-1')], leafId: 'e-1' },
    } as GetEntriesResult)

    // 窗口内连续三次失效（主信号 + 双兜底事件的真实形态）
    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS + 50)
    expect(fx.client.getEntries).toHaveBeenCalledTimes(1)
    expect(received(ws, 'session.subagents')).toHaveLength(1)

    // 窗口后再失效但权威无变化（同快照重新拉取）→ 不重复发布（diff 抑制）
    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS + 50)
    expect(fx.client.getEntries).toHaveBeenCalledTimes(2)
    expect(received(ws, 'session.subagents')).toHaveLength(1)
  })

  it('游标失效自愈：getEntries(since) 报 Entry not found → 丢 cursor → getEntries() 全量重建收敛', async () => {
    const fx = makeFixture()
    const sid = 'w18-heal'
    const ws = createMockWs()
    fx.bus.subscribe(sid, ws)
    await fx.svc.initializeManagedSession(sid, {} as unknown as IPiEngine, '/tmp', 'test')
    await vi.advanceTimersByTimeAsync(1)

    // 首次全量建立 cursor e-1
    fx.client.getEntries.mockResolvedValueOnce({
      data: { entries: [subagentRegisteredEntry(sid, 'sa-1', 'e-1')], leafId: 'e-1' },
    } as GetEntriesResult)
    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS + 50)

    // 增量拉取报 Entry not found（pi 文案 'Entry not found: <id>'，rpc-client 经 sendCommand reject Error）
    fx.client.getEntries.mockRejectedValueOnce(new Error('Entry not found: e-1'))
    // 自愈全量：新 entry 集合（旧 entry 已被外部改写消失，新基线 = sa-2 条目对）
    fx.client.getEntries.mockResolvedValueOnce({
      data: {
        entries: [subagentRegisteredEntry(sid, 'sa-2', 'e-9'), subagentSettledEntry('sa-2', 'e-10')],
        leafId: 'e-9',
      },
    } as GetEntriesResult)

    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS + 200)

    // 增量尝试（since=e-1）失败 → 全量重新拉取（无 since）
    const calls = fx.client.getEntries.mock.calls
    expect(calls[calls.length - 2]![0]).toBe('e-1')
    expect(calls[calls.length - 1]).toHaveLength(0)
    // 全量重建 = 新基线整体替换（sa-1 消失、sa-2 在位）
    const subMsgs = received(ws, 'session.subagents')
    expect(subMsgs[subMsgs.length - 1]!.payload).toEqual({
      batchInProgress: true,
      sessionId: sid,
      // v2 终态条目直定 idle + stopReason（v1 closed→idle 归一已随 v1 层删除）
      subagents: [expect.objectContaining({ subagentId: 'sa-2', status: 'idle', stopReason: 'completed' })],
    })
  })

  it('其他 RPC 错误：保留 cursor 不发布，下次失效仍走增量重试', async () => {
    const fx = makeFixture()
    const sid = 'w18-retry'
    const ws = createMockWs()
    fx.bus.subscribe(sid, ws)
    await fx.svc.initializeManagedSession(sid, {} as unknown as IPiEngine, '/tmp', 'test')
    await vi.advanceTimersByTimeAsync(1)

    fx.client.getEntries.mockResolvedValueOnce({
      data: { entries: [subagentRegisteredEntry(sid, 'sa-1', 'e-1')], leafId: 'e-1' },
    } as GetEntriesResult)
    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS + 50)
    expect(received(ws, 'session.subagents')).toHaveLength(1)

    // 超时类错误：不发布（快照未变）
    fx.client.getEntries.mockRejectedValueOnce(new Error('RPC timed out'))
    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS + 50)
    expect(received(ws, 'session.subagents')).toHaveLength(1)

    // 下次失效：仍走增量（cursor 未丢）
    fx.client.getEntries.mockResolvedValueOnce({
      data: { entries: [subagentSettledEntry('sa-1', 'e-2')], leafId: 'e-2' },
    } as GetEntriesResult)
    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS + 50)
    expect(fx.client.getEntries).toHaveBeenLastCalledWith('e-1')
    const subMsgs = received(ws, 'session.subagents')
    expect(subMsgs[subMsgs.length - 1]!.payload).toEqual({
      batchInProgress: true,
      sessionId: sid,
      // v2 终态条目直定 idle
      subagents: [expect.objectContaining({ subagentId: 'sa-1', status: 'idle' })],
    })
  })

  it('无效 customType 不触发拉取（检查）+ 未激活 session（无缓存条目）no-op', async () => {
    const fx = makeFixture()
    const sid = 'w18-guard'
    await fx.svc.initializeManagedSession(sid, {} as unknown as IPiEngine, '/tmp', 'test')
    await vi.advanceTimersByTimeAsync(1)

    fx.svc.invalidateRecordEntries(sid, 'some-other-custom-type')
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS + 50)
    expect(fx.client.getEntries).not.toHaveBeenCalled()

    fx.svc.invalidateRecordEntries('ghost-session', 'subagent-record')
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS + 50)
    expect(fx.client.getEntries).not.toHaveBeenCalled()
  })

  it('session 删除：removeSessionEntry 清防抖定时器与缓存条目（无泄漏 / 删除后失效 no-op）', async () => {
    const fx = makeFixture()
    const sid = 'w18-cleanup'
    await fx.svc.initializeManagedSession(sid, {} as unknown as IPiEngine, '/tmp', 'test')
    await vi.advanceTimersByTimeAsync(1)

    // 失效排定防抖后立即删除 session：定时器应被清（不触发拉取）
    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    fx.svc.removeSessionEntry(sid)
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS + 50)
    expect(fx.client.getEntries).not.toHaveBeenCalled()
  })
})

// ════════════════ 来源: session-pi-entries.test.ts（dev-merge 质量门并簇；readActivePiEntries
// 是 get_entries 拉取编排的上游读取层——本文件 mock 的 client.getEntries RPC 数据封包即由它归一）════════════════

function makeProcessManager(client: { exited: boolean; getEntries: ReturnType<typeof vi.fn> }): IProcessManager {
  return { getClient: () => client } as unknown as IProcessManager
}

describe('readActivePiEntries', () => {
  it('reads only the active client and normalizes the RPC data envelope', async () => {
    const getEntries = vi.fn(async () => ({ data: { entries: [{ id: 'e1' }], leafId: 'e1' } }))
    const result = await readActivePiEntries(makeProcessManager({ exited: false, getEntries }), 's1', 'e0')
    expect(getEntries).toHaveBeenCalledWith('e0')
    expect(result).toEqual({ entries: [{ id: 'e1' }], leafId: 'e1' })
  })

  it('does not activate an inactive session', async () => {
    const getEntries = vi.fn()
    const pm = { getClient: () => undefined } as unknown as IProcessManager
    expect(await readActivePiEntries(pm, 's1')).toBeUndefined()
    expect(getEntries).not.toHaveBeenCalled()
  })

  it('ignores an exited client', async () => {
    const getEntries = vi.fn()
    expect(await readActivePiEntries(makeProcessManager({ exited: true, getEntries }), 's1')).toBeUndefined()
    expect(getEntries).not.toHaveBeenCalled()
  })
})

// ── 以下用例自独立测试文件并簇（test-growth files 棘轮；断言内容原样保留，仅包一层 describe 隔离顶层 hooks）──
describe("SessionService × MessageBus 总线语义（原 w07-bus 文件并簇）", () => {
/** mock ws（BusClient 契约：readyState + send），收集收到的原始 payload。 */
function createMockWs() {
  const sent: string[] = []
  return {
    readyState: 1 as const,
    sent,
    send: (payload: string) => { sent.push(payload) },
  }
}

function parseSent(ws: { sent: string[] }): ServerMessage[] {
  return ws.sent.map((s) => JSON.parse(s) as ServerMessage)
}

/** 从消息列表找指定 type。 */
function findMsg(msgs: ServerMessage[], type: string): ServerMessage | undefined {
  return msgs.find((m) => m.type === type)
}

/**
 * 构造真实 SessionService + 真实 MessageBus 的集成环境。
 * pm.onSessionExit 捕获 handler 供测试显式触发（模拟 pi 进程异常退出）。
 */
function makeEnv() {
  const broadcasts: ServerMessage[] = []
  const broker = { broadcast: vi.fn((m: ServerMessage) => { broadcasts.push(m) }) } as unknown as IMessageBroker

  let exitHandler: ((sessionId: string, code: number | null, stderr: string) => void) | null = null
  // W12：client 需供四实例播种 fetch（getState/getSessionStats）——usage 快照就位后
  // context.update 挂钩才有值可发（percent 3.90625 → 派生视图 round = 4，与旧 resolver 重算同值）
  const client = {
    getCommands: vi.fn(async () => []),
    getState: vi.fn(async () => ({
      sessionName: 'bus',
      thinkingLevel: 'low',
      model: { id: 'test-model', provider: 'test-provider' },
      pendingMessageCount: 0,
    })),
    getSessionStats: vi.fn(async () => ({
      contextUsage: { tokens: 5000, contextWindow: 128000, percent: 3.90625 },
    })),
  } as unknown as IPiEngine
  const pm = {
    onSessionExit: vi.fn((h: (sessionId: string, code: number | null, stderr: string) => void) => {
      exitHandler = h
    }),
    getClient: vi.fn(() => client),
  } as unknown as IProcessManager

  const bus = new MessageBus()
  const svc = new SessionService(
    pm,
    broker,
    () => ({ attach: vi.fn(), detach: vi.fn() }),
    '/test/project-root',
    {} as never, // extensionService：initializeManagedSession / 被测路径未消费
    { getDefaultModel: () => ({ provider: 'test-provider', modelId: 'test-model' }) } as never, // configStore：fallbackModelId 需 'provider/model' 形状，resolveContextWindow 才会经 resolver
    { scanSessions: vi.fn(() => []), extractSessionOutcome: vi.fn(() => null), persistSessionEnd: vi.fn() } as never, // sessionStore
    // readGitInfo：S3-W2 起 removeSessionEntry 内 toSummary（销毁通知 summary 富化）也会同步调用
    { pruneStaleCache: vi.fn(), readGitInfo: vi.fn(() => undefined) } as never, // gitInfoReader
    {} as never, // workspaceService：SessionLifecycle 构造存引用，被测路径未触发
    bus,
  )
  // 对齐组合根（index.ts）：构造参数的 bus 只喂给 dispatcher，SessionService 自身的
  // this.messageBus 靠 setMessageBus setter 注入（applyContextUpdate / onSessionExit 的 publish 用）。
  svc.setMessageBus(bus)
  return {
    svc, bus, broadcasts,
    triggerExit: (sid: string, code: number | null, stderr: string) => {
      if (!exitHandler) throw new Error('onSessionExit handler not registered')
      exitHandler(sid, code, stderr)
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
})
afterEach(() => {
  vi.useRealTimers()
})

describe('SessionService × MessageBus（wave:perf-w07）', () => {
  it('W07-3: applyContextUpdate 失效后 usage 快照应用发布 context.update（state）——重连订阅从 state 快照恢复，不入 ring', async () => {
    const { svc, bus, broadcasts } = makeEnv()
    await svc.initializeManagedSession('s-ctx', {} as unknown as IPiEngine, '/tmp', 'test')
    await vi.advanceTimersByTimeAsync(1) // flush 四实例播种 refetch（含挂钩发布的排程，label/queue 已撤销 PR #185）

    const online = createMockWs()
    bus.subscribe('s-ctx', online)

    // W12：事件只做失效（markDirty）——发布由 usage fetch 成功后的挂钩承担
    //（防抖 300ms + 快照 RPC + setTimeout 0 宏任务，advance 一并推进）
    svc.applyContextUpdate('s-ctx', 5000, 10000)
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS + 50)

    // 在线订阅者收到带 seq 的 context.update
    const ctxMsg = findMsg(parseSent(online), 'context.update')
    expect(ctxMsg).toBeDefined()
    expect(typeof ctxMsg!.seq).toBe('number')
    // payload = usage 实例快照派生视图（percent 3.90625 → round 4；与旧「事件值 + resolver 重算」
    // 的 round(5000 / 128000 * 100) = 4 同值——切换前后等价）
    expect(ctxMsg!.payload).toMatchObject({
      sessionId: 's-ctx',
      usagePercent: 4,
      inputTokens: 5000,
      contextLimit: 128000,
    })

    // 重连订阅者：stateSnapshot 含 context.update（state 快照恢复），ring 不含（state 不入 ring）
    const late = bus.subscribe('s-ctx', createMockWs())
    const ctxFromSnapshot = findMsg(late.stateSnapshot, 'context.update')
    expect(ctxFromSnapshot).toBeDefined()
    expect(ctxFromSnapshot!.payload).toMatchObject({ inputTokens: 5000, usagePercent: 4 })
    expect(findMsg(late.snapshot, 'context.update')).toBeUndefined()

    // wave:perf-w09（D1-2）：broadcast 路径已删——context.update 不再进 broker 盲广播
    expect(findMsg(broadcasts, 'context.update')).toBeUndefined()
  })

  it('W07-4: onSessionExit publish session.exited（stream）——订阅者在 bus.clearSession 之前收到', async () => {
    const { svc, bus, broadcasts, triggerExit } = makeEnv()
    await svc.initializeManagedSession('s-exit', {} as unknown as IPiEngine, '/tmp', 'test')

    const online = createMockWs()
    bus.subscribe('s-exit', online)

    triggerExit('s-exit', 1, 'boom stderr tail')

    // 订阅者收到带 seq 的 session.exited（publish 在 removeSessionEntry/clearSession 之前，
    // 若顺序错误 subscribers 已被清空，这里一条也收不到）
    const exited = findMsg(parseSent(online), 'session.exited')
    expect(exited).toBeDefined()
    expect(typeof exited!.seq).toBe('number')
    expect(exited!.payload).toMatchObject({ sessionId: 's-exit', code: 1 })
    expect((exited!.payload as { reason: string }).reason).toContain('boom stderr tail')

    // wave:perf-w09（D1-2）：session.exited 的 broadcast 路径已删；E 程序 M1：exit 收敛链
    // 的 config.sessions 直调已删——退出收敛改走 SessionSummaryPublisher 单会话 dead upsert
    //（[过渡] 整表广播由 publisher legacy 通道附带，本测试装配未注入 publisher = 零帧 no-op）。
    expect(findMsg(broadcasts, 'session.exited')).toBeUndefined()
    expect(findMsg(broadcasts, 'config.sessions')).toBeUndefined()

    // 退出后 bus 分区已清（clearSession）：新订阅拿到空 ring，无泄漏
    const late = bus.subscribe('s-exit', createMockWs())
    expect(late.snapshot).toHaveLength(0)
    expect(late.stateSnapshot).toHaveLength(0)
  })
})
})

// ── 以下用例自独立测试文件并簇（test-growth files 棘轮；断言内容原样保留，仅包一层 describe 隔离顶层 hooks）──
describe("SessionService thinking/model 生效值锁定（原独立文件并簇）", () => {
function makeEnv(getStateValue: () => unknown, withClient = true) {
  const broadcasts: ServerMessage[] = []
  const broker = { broadcast: vi.fn((m: ServerMessage) => { broadcasts.push(m) }) } as unknown as IMessageBroker
  const client = {
    setThinkingLevel: vi.fn(async () => undefined),
    setModel: vi.fn(async () => undefined),
    getState: vi.fn(async () => ({ thinkingLevel: getStateValue() })),
  } as unknown as IPiEngine
  const pm = {
    onSessionExit: vi.fn(),
    getClient: vi.fn(() => (withClient ? client : undefined)),
  } as unknown as IProcessManager

  const bus = new MessageBus()
  const svc = new SessionService(
    pm,
    broker,
    () => ({ attach: vi.fn(), detach: vi.fn() }),
    '/test/project-root',
    {} as never, // extensionService
    { getDefaultModel: () => ({ provider: 'p', modelId: 'm' }) } as never, // configStore
    { scanSessions: vi.fn(() => []), extractSessionOutcome: vi.fn(() => null), persistSessionEnd: vi.fn() } as never, // sessionStore
    { pruneStaleCache: vi.fn(), readGitInfo: vi.fn(() => undefined) } as never, // gitInfoReader
    {} as never, // workspaceService
    bus,
  )
  svc.setMessageBus(bus)
  return { svc, client, pm, broadcasts, bus }
}

/** 收集型 mock ws（BusClient 契约，w12-owner-snapshot-publish 同款）：收集原始 JSON 帧。 */
function createMockWs(): BusClient & { sent: string[] } {
  const sent: string[] = []
  return { readyState: 1, send: (payload: string) => { sent.push(payload) }, sent }
}

function findStateMsg(msgs: ServerMessage[], type: string): ServerMessage | undefined {
  return msgs.find((m) => m.type === type)
}

describe('SessionService.setThinkingLevel 返回 pi 生效值（P3）', () => {
  it('请求 max 被 pi 钳制为 high → 返回 high；pi 收到请求值 max；缓存（注册表记录双写）为 high 非请求值', async () => {
    const { svc, client } = makeEnv(() => 'high')
    await svc.initializeManagedSession('s1', client, '/tmp', 't')
    const returned = await svc.setThinkingLevel('s1', 'max')
    expect(returned).toBe('high')
    expect(client.setThinkingLevel).toHaveBeenCalledWith('max')
    expect(svc.getSession('s1')?.thinkingLevel).toBe('high')
  })

  it('生效值与请求值一致（无钳制）→ 返回请求值，行为同旧版', async () => {
    const { svc } = makeEnv(() => 'high')
    await svc.initializeManagedSession('s1', {} as unknown as IPiEngine, '/tmp', 't')
    const returned = await svc.setThinkingLevel('s1', 'high')
    expect(returned).toBe('high')
  })

  it('get_state 异常形态（thinkingLevel 缺失）→ 请求值兜底不炸', async () => {
    const { svc } = makeEnv(() => undefined)
    await svc.initializeManagedSession('s1', {} as unknown as IPiEngine, '/tmp', 't')
    const returned = await svc.setThinkingLevel('s1', 'low')
    expect(returned).toBe('low')
  })

  it('无活跃进程 → 走 ensureActive 拉活（U2/D7：不再「请求值兜底 + 内存直写」假成功）', async () => {
    // 无 client 的 session 不存在（本 env 未注册 s1）→ 激活阶段失败显性化：
    // SESSION_ACTIVATE_FAILED（无码错误包装）或既有码透传，且**不返回请求值**。
    const { svc } = makeEnv(() => 'high', false)
    await expect(svc.setThinkingLevel('s1', 'low')).rejects.toMatchObject({
      code: expect.stringMatching(/^(SESSION_ACTIVATE_FAILED|SESSION_NOT_FOUND)$/),
    })
  })
})

describe('SessionService.switchModel 返回 pi 生效模型（U6 回执普查）', () => {
  it('pi pattern 换模（get_state 读回 ≠ 请求值）→ 返回生效复合串；缓存（注册表记录双写）写生效值非请求值', async () => {
    // 请求 model-a，pi pattern 引擎实际切到同族 model-b（事故 A 形态）
    const { svc, client } = makeEnv(() => 'high')
    ;(client.getState as ReturnType<typeof vi.fn>).mockResolvedValue({
      thinkingLevel: 'high',
      model: { id: 'model-b', provider: 'p' },
    })
    await svc.initializeManagedSession('s1', client, '/tmp', 't')
    const returned = await svc.switchModel('s1', 'p' as never, 'model-a')
    expect(client.setModel).toHaveBeenCalledWith('p', 'model-a')
    expect(returned).toBe('p/model-b')
    expect(svc.getSession('s1')?.modelId).toBe('p/model-b')
  })

  it('get_state 读回与请求一致 → 返回请求复合串（常态路径）', async () => {
    const { svc } = makeEnv(() => 'high')
    await svc.initializeManagedSession('s1', {} as unknown as IPiEngine, '/tmp', 't')
    const returned = await svc.switchModel('s1', 'p' as never, 'model-a')
    expect(returned).toBe('p/model-a')
  })

  it('get_state 失败 → 请求值兜底不炸（读回是旁路，不反噬切模型主链路）', async () => {
    const { svc, client } = makeEnv(() => 'high')
    ;(client.getState as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('state unavailable'))
    await svc.initializeManagedSession('s1', client, '/tmp', 't')
    const returned = await svc.switchModel('s1', 'p' as never, 'model-a')
    expect(returned).toBe('p/model-a')
  })

  it('get_state 读回畸形 model（id 空串）→ 请求值兜底（U6 生效值 guard 分支）', async () => {
    const env = makeEnv(() => 'high')
    ;(env.client.getState as ReturnType<typeof vi.fn>).mockResolvedValue({
      thinkingLevel: 'high',
      model: { id: '', provider: 'p' },
    })
    await env.svc.initializeManagedSession('s1', env.client, '/tmp', 't')
    const returned = await env.svc.switchModel('s1', 'p' as never, 'model-a')
    expect(returned).toBe('p/model-a')
    // 缓存（注册表记录双写）同步兜底为请求值，不落畸形生效值
    expect(env.svc.getSession('s1')?.modelId).toBe('p/model-a')
  })

  it('get_state 读回畸形 model（provider 缺失）→ 请求值兜底（U6 生效值 guard 分支）', async () => {
    const env = makeEnv(() => 'high')
    ;(env.client.getState as ReturnType<typeof vi.fn>).mockResolvedValue({
      thinkingLevel: 'high',
      model: { id: 'model-b' },
    })
    await env.svc.initializeManagedSession('s1', env.client, '/tmp', 't')
    const returned = await env.svc.switchModel('s1', 'p' as never, 'model-a')
    expect(returned).toBe('p/model-a')
    expect(env.svc.getSession('s1')?.modelId).toBe('p/model-a')
  })

  it('pi pattern 换模 → state_changed 广播 payload 的 modelId 为生效值非请求值（markDirty 防抖收敛链）', async () => {
    vi.useFakeTimers()
    try {
      const env = makeEnv(() => 'high')
      // 播种权威值：model-a / high（防抖拉取成功，快照就绪）
      ;(env.client.getState as ReturnType<typeof vi.fn>).mockResolvedValue({
        thinkingLevel: 'high',
        model: { id: 'model-a', provider: 'p' },
      })
      await env.svc.initializeManagedSession('s1', env.client, '/tmp', 't')
      await vi.advanceTimersByTimeAsync(1)

      // pi pattern 引擎实际切到 model-b（事故 A 形态）：get_state 读回生效值 ≠ 请求值
      ;(env.client.getState as ReturnType<typeof vi.fn>).mockResolvedValue({
        thinkingLevel: 'high',
        model: { id: 'model-b', provider: 'p' },
      })
      const returned = await env.svc.switchModel('s1', 'p' as never, 'model-a')
      expect(returned).toBe('p/model-b')
      // switchModel RPC 成功响应 markDirty → 防抖重新拉取 → 快照挂钩发布 state_changed
      await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS + 50)

      const late = env.bus.subscribe('s1', createMockWs())
      const snapshotMsg = findStateMsg(late.stateSnapshot, 'session.state_changed')
      expect(snapshotMsg?.payload).toMatchObject({
        sessionId: 's1',
        modelId: 'p/model-b', // 生效值，非请求值 p/model-a
      })
      // 第三处消费点：缓存直写（session.modelId ← effectiveModelId）注册表记录 /
      // session 列表（toSummary），与 payload 的实例快照路径是两条独立数据链——都要是生效值
      expect(env.svc.getSession('s1')?.modelId).toBe('p/model-b')
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('SessionService.setModelCapabilityReconciler — 附着触发能力对账（U6-D2②）', () => {
  // D2② 在线对账回路的触发点在附着收敛路径（initializeManagedSession 末尾）：
  // reconciler 已注册 → fire-and-forget 以 session id 恰调一次；未注册 → false 臂跳过。
  // 现有用例全部跑在未注册态（false 臂），本 describe 锁 true 臂 + 吞错双保险语义。

  it('reconciler 已注册 → 附着以 session id 恰调 1 次，附着主链路返回值/状态不受影响', async () => {
    const { svc, client } = makeEnv(() => 'high')
    const reconciler = vi.fn(async () => [])
    svc.setModelCapabilityReconciler(reconciler)

    const session = await svc.initializeManagedSession('s1', client, '/tmp', 't')

    expect(reconciler).toHaveBeenCalledTimes(1)
    expect(reconciler).toHaveBeenCalledWith('s1')
    // 附着主链路无恙：返回视图 + summary 派生视图正常（对账是纯旁路诊断）
    expect(session).toBeTruthy()
    expect(svc.getSummary('s1')).toBeTruthy()
  })

  it('reconciler reject → 附着仍正常 resolve，无 unhandled rejection（降级绝不阻断附着）', async () => {
    const { svc, client } = makeEnv(() => 'high')
    const reconciler = vi.fn(async () => { throw new Error('reconcile boom') })
    svc.setModelCapabilityReconciler(reconciler)

    // 触发臂是 fire-and-forget（.catch 吞错）——若 catch 缺失，rejection 会在
    // 微任务排空后升级为 unhandledRejection，此处进程级监听即红灯。
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const session = await svc.initializeManagedSession('s1', client, '/tmp', 't')
      expect(reconciler).toHaveBeenCalledTimes(1)
      // 排空微任务（fire-and-forget promise 的 rejection 结算）
      await new Promise(r => setTimeout(r, 0))
      expect(session).toBeTruthy()
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
})

// ======================================================================
// ← src/services/session/__tests__/session-records-reconcile.test.ts
// ======================================================================

/**
 * v2 subagent-record 条目族的终局域键词表（[登记 §3.3] v1 全量快照兼容层已删，现行契约 =
 * 「注册 + 终态两条小条目」）——extra 里落终态条目的键，其余身份域键落注册条目。
 */
const SUBAGENT_SETTLED_KEYS: readonly string[] = [
  'stopReason', 'outcome', 'error', 'endedAt', 'turns', 'totalTokens',
  'model', 'thinkingLevel', 'engine', 'engineHandle', 'sessionFile', 'result',
]

/** custom entry 包裹（entryId/parentId/timestamp 对齐 pi appendCustomEntry 契约）。 */
function recordEntry(customType: string, entryId: string, data: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'custom',
    customType,
    id: entryId,
    parentId: null,
    timestamp: '2026-08-19T00:00:00Z',
    data,
  }
}

/**
 * v2 subagent-record 条目族（W1 [D1]：「注册 + 终态两条小条目」）。
 *
 * 注册条目恒在场（身份域：id/agent/task/slug/家族链/起点；mainSessionId 默认 's1' 供派生视图
 * 的会话归属过滤）；status 非 running 再补终态条目（终局域：停因/统计/引擎锚/结果全文）。
 * extra 按键域路由：终局域键 → settled，其余 → registered（生产写侧 toRegisteredEntryData /
 * toSettledEntryData 同形态）。返回整族由调用处 spread 进 entries 数组。
 */
function subagentRecordEntries(id: string, status: string, entryId: string, extra: Record<string, unknown> = {}): Array<Record<string, unknown>> {
  const registeredExtra: Record<string, unknown> = {}
  const settledExtra: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(extra)) {
    if (SUBAGENT_SETTLED_KEYS.includes(key)) settledExtra[key] = value
    else registeredExtra[key] = value
  }
  const family = [recordEntry('subagent-record', entryId, {
    v: 2,
    kind: 'registered',
    id,
    agent: 'worker',
    task: 'Do work',
    slug: 'work',
    origin: 'tool',
    mainSessionId: 's1',
    depth: 0,
    startedAt: 1000,
    ...registeredExtra,
  })]
  if (status !== 'running') {
    family.push(recordEntry('subagent-record', `${entryId}-settled`, {
      v: 2,
      kind: 'settled',
      id,
      status: 'idle',
      stopReason: 'completed',
      endedAt: 2000,
      turns: 1,
      totalTokens: 10,
      model: 'default',
      thinkingLevel: 'off',
      ...settledExtra,
    }))
  }
  return family
}

/** plan-state entry fixture（data 平铺四必填 + 三 optional）。 */
function planStateEntry(data: Record<string, unknown>, entryId: string): Record<string, unknown> {
  return {
    type: 'custom',
    customType: 'plan-state',
    id: entryId,
    parentId: null,
    timestamp: '2026-09-18T00:00:00Z',
    data,
  }
}

function fullPlanData(reviewState: 'awaiting' | 'revising'): Record<string, unknown> {
  return {
    isActive: true,
    planFilePath: '/tmp/taiji-plan/auth/plan.md',
    requirement: '重构 auth 模块',
    templateName: 'tech-design',
    skills: ['tech-design', 'dev-flow'],
    docs: [{ fileName: 'design.md', absPath: '/tmp/taiji-plan/auth/design.md', sourceSkill: 'tech-design', version: 1 }],
    reviewState,
  }
}

/** 最小装置：deps 全 mock（publish spy 收集 bus 发布；client 可编程）。 */
function makeRecords(depsOverrides: Partial<SessionRecordsDeps> = {}) {
  const publish = vi.fn()
  const client = {
    getEntries: vi.fn(async (_since?: string) => ({ data: { entries: [], leafId: null } }) as GetEntriesResult),
    prompt: vi.fn(async (_text: string) => undefined),
  }
  const deps: SessionRecordsDeps = {
    pm: { getClient: vi.fn(() => client as unknown as IPiEngine) } as unknown as IProcessManager,
    sessionStore: { scanSessions: vi.fn(() => [] as Array<{ id: string; filePath: string }>) } as unknown as ISessionStore,
    hasSession: vi.fn(() => true),
    getMessageBus: () => ({ publish } as unknown as IMessageBus),
    ...depsOverrides,
  }
  const records = new SessionRecords(deps)
  return { records, publish, client, deps }
}

/** subscribe 后收集注册 handler，返回手动触发器（模拟 lifecycle 同步直发）。 */
function registerSession(records: SessionRecords): (sessionId: string) => void {
  const handlers: Array<(sessionId: string) => void> = []
  records.subscribe({ onSessionRegistered: (h) => { handlers.push(h) } })
  return (sessionId: string) => { for (const h of handlers) h(sessionId) }
}

/** 推进防抖并等待在途拉取落定。 */
async function flushDebounce(): Promise<void> {
  await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS)
}

/** 按帧类型过滤 publish 调用（消息形状由调用处断言收窄，与 session-records.test.ts 同宽松度）。 */
function framesOf(publish: ReturnType<typeof vi.fn>, type: string): Array<[string, unknown]> {
  return publish.mock.calls.filter(([, m]) => (m as { type: string }).type === type) as Array<[string, unknown]>
}

/** 走一轮「失效 → 防抖 → 全量拉取」把派生缓存落上内容（发布与否随检查/bus 状态）。 */
async function seedRound(
  records: SessionRecords,
  fire: (sid: string) => void,
  client: { getEntries: ReturnType<typeof vi.fn> },
  entries: unknown[],
  leafId: string,
  sid = 's1',
): Promise<void> {
  fire(sid)
  client.getEntries.mockResolvedValue({ data: { entries, leafId } })
  records.invalidateRecordEntries(sid, 'subagent-record')
  await flushDebounce()
}

// ── 发布门换基线（D2：发布判定 = 派生快照 vs 已发布快照）────────────────────

describe('送达水位发布门', () => {
  beforeEach(() => { dataDirRef.dir = join(tmpdir(), `session-records-reconcile-void-${process.pid}`) })
  afterEach(() => { dataDirRef.dir = '' })
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('正常路径首发：两家族帧发布且内容等价（帧形态与水位门前逐一等价）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    await seedRound(records, fire, client, [
      ...subagentRecordEntries('sa-1', 'running', 'e1'),
      planStateEntry(fullPlanData('awaiting'), 'e3'),
    ], 'e3')

    expect(framesOf(publish, 'session.subagents')).toHaveLength(1)
    expect((framesOf(publish, 'session.subagents')[0][1] as { payload: { subagents: Array<{ subagentId: string }> } }).payload.subagents)
      .toEqual([expect.objectContaining({ subagentId: 'sa-1', status: 'running' })])
    expect(framesOf(publish, 'session.planState')).toHaveLength(1)
  })

  it('getSubagentModel：内存投影同步取 record.model（tee resolveModel 事实源）；未投影/缺失返 undefined', async () => {
    const { records, client } = makeRecords()
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'done', 'e1')], 'e1')

    expect(records.getSubagentModel('s1', 'sa-1')).toBe('default')
    expect(records.getSubagentModel('s1', 'no-such-sub')).toBeUndefined()
    expect(records.getSubagentModel('no-such-session', 'sa-1')).toBeUndefined()
  })

  it('稳态零帧：快照==水位 → 重复对账（agent_settled 路径）零帧', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')
    expect(publish).toHaveBeenCalledTimes(1)

    // 空增量：派生不变、水位已推进 → agent_settled 路径零帧
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'e1' } })
    records.reconcileRecordEntries('s1')
    await Promise.resolve()
    await Promise.resolve()
    expect(publish).toHaveBeenCalledTimes(1)
  })

  it('同值增量（新 entryId 同内容）不发布（水位 diff 恒空）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')
    expect(publish).toHaveBeenCalledTimes(1)

    client.getEntries.mockResolvedValue({ data: { entries: [...subagentRecordEntries('sa-1', 'running', 'e9')], leafId: 'e9' } })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(publish).toHaveBeenCalledTimes(1)
  })

  it('fullRebuild 内容不变零帧（cursor 自愈全量重新拉取旧形态发冗余帧——A5 已知差异锁定）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')
    expect(publish).toHaveBeenCalledTimes(1)

    // 游标失效自愈：丢 cursor → 全量重建，全集内容不变 → 水位存续 diff 空 → 零新帧
    client.getEntries.mockImplementation(async (since?: string) => {
      if (since !== undefined) throw new Error('Entry not found: e1')
      return { data: { entries: [...subagentRecordEntries('sa-1', 'running', 'e1')], leafId: 'e1' } } as GetEntriesResult
    })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(client.getEntries).toHaveBeenCalledWith() // 全量重建确已发生
    expect(publish).toHaveBeenCalledTimes(1) // 但零冗余帧
  })
})

// ── A3：检查/发布门跳静默丢自愈（注入单测）──────────────────────────────────

describe('A3 检查/发布门跳自愈（注入单测）', () => {
  beforeEach(() => { dataDirRef.dir = join(tmpdir(), `session-records-reconcile-void-${process.pid}`) })
  afterEach(() => { dataDirRef.dir = '' })
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('A3a hasSession 瞬态 false：publish 未发生 → 水位滞留 → 对账触发补发（fetch 空增量）', async () => {
    let alive = false // 瞬态 false：session 未销毁（如 bus 重建窗口），检查拦发布
    const { records, publish, client } = makeRecords({ hasSession: vi.fn(() => alive) })
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')
    // merge 已完成（cache 有子代理）但 publish 未发生 → 水位滞留
    expect(publish).not.toHaveBeenCalled()

    // 检查恢复 + pi 侧无新增（fetch 空增量）——merge 信号基线下无帧可发，水位门必须补发
    alive = true
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'e1' } })
    records.reconcileRecordEntries('s1')
    await Promise.resolve()
    await Promise.resolve()
    expect(client.getEntries).toHaveBeenCalledWith('e1') // 增量拉取（空 delta）
    const subFrames = framesOf(publish, 'session.subagents')
    expect(subFrames).toHaveLength(1)
    expect((subFrames[0][1] as { payload: { subagents: Array<{ subagentId: string; status: string }> } }).payload.subagents)
      .toEqual([expect.objectContaining({ subagentId: 'sa-1', status: 'running' })])

    // 补发后快照==水位==权威：重复对账零帧
    records.reconcileRecordEntries('s1')
    await Promise.resolve()
    await Promise.resolve()
    expect(framesOf(publish, 'session.subagents')).toHaveLength(1)
  })

  it('A3b bus 未注入窗口：publish 短路（水位滞留）→ bus 注入后对账补发', async () => {
    let bus: IMessageBus | null = null
    const { records, publish, client } = makeRecords({ getMessageBus: () => bus })
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')
    expect(publish).not.toHaveBeenCalled() // getMessageBus() 短路：无帧、水位未推进

    bus = { publish } as unknown as IMessageBus
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'e1' } })
    records.reconcileRecordEntries('s1')
    await Promise.resolve()
    await Promise.resolve()
    expect(framesOf(publish, 'session.subagents')).toHaveLength(1)
  })

  it('A3c 断连丢弃行为锁定：publish 完成（零订阅者形态）→ 水位推进 → 重连后 diff 空', async () => {
    // runtime 侧不可观测订阅者——fake bus 的 publish 恒完成 = 断连丢弃形态的可达注入。
    // 行为锁定：publish 完成即推进（回放覆盖该形态，水位结构性不触发补发）
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')
    expect(publish).toHaveBeenCalledTimes(1)

    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'e1' } })
    records.reconcileRecordEntries('s1')
    await Promise.resolve()
    await Promise.resolve()
    expect(publish).toHaveBeenCalledTimes(1) // diff 恒空：零补发帧
  })
})

// ── agent_settled 路径（reconcileRecordEntries 入口）──────────────────────────

describe('agent_settled 路径（reconcileRecordEntries）', () => {
  beforeEach(() => { dataDirRef.dir = join(tmpdir(), `session-records-reconcile-void-${process.pid}`) })
  afterEach(() => { dataDirRef.dir = '' })
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('扫描域门：纯聊天 session（缓存为空、从未派生子代理）对账 no-op', async () => {
    const { records, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1') // 注册即缓存就位，但从未有子代理 → 域外
    records.reconcileRecordEntries('s1')
    await Promise.resolve()
    await Promise.resolve()
    expect(client.getEntries).not.toHaveBeenCalled()
  })

  it('未注册 session 对账 no-op', () => {
    const { records, client } = makeRecords()
    records.reconcileRecordEntries('s-unknown')
    expect(client.getEntries).not.toHaveBeenCalled()
  })

  it('与在途防抖拉取经 inflight 合并（对账撞在途不重复 RPC）', async () => {
    const { records, client } = makeRecords()
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')

    let release!: (v: GetEntriesResult) => void
    client.getEntries.mockImplementation(async () => new Promise<GetEntriesResult>((resolve) => { release = resolve }))
    records.reconcileRecordEntries('s1') // 路径 A：拉取挂起（inflight 已设）
    await Promise.resolve()
    records.reconcileRecordEntries('s1') // 路径 B：对账撞在途 → 复用 inflight
    await Promise.resolve()
    release({ data: { entries: [], leafId: 'e1' } })
    await Promise.resolve()
    await Promise.resolve()
    expect(client.getEntries).toHaveBeenCalledTimes(2) // seedRound 1 次 + 对账 1 次（无第三次）
  })
})

// ── 重注册空水位（D3 ②：重注册即重建 + 空水位首发布）───────────────────────

describe('重注册空水位', () => {
  beforeEach(() => { dataDirRef.dir = join(tmpdir(), `session-records-reconcile-void-${process.pid}`) })
  afterEach(() => { dataDirRef.dir = '' })
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('销毁后重注册：新缓存空水位 → 首次拉取 diff 全量非空 → 全量首发布', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')
    expect(framesOf(publish, 'session.subagents')).toHaveLength(1)

    // 销毁（水位随 cache 同批清理）→ 重注册 → 首失效全量重新拉取（cursor=null）
    records.onSessionDisposed('s1')
    await seedRound(records, fire, client, [...subagentRecordEntries('sa-1', 'running', 'e1')], 'e1')
    const subFrames = framesOf(publish, 'session.subagents')
    expect(subFrames).toHaveLength(2) // 空水位 vs 快照 diff 全量非空 → 重新发布
    expect(client.getEntries).toHaveBeenCalledWith() // 全量路径
  })
})

// ── A5 反向：无 reload 回归验证（消费端最终视图等价 + 帧序列为改动前子集）──────

describe('A5 反向：无 reload 演进序列', () => {
  beforeEach(() => { dataDirRef.dir = join(tmpdir(), `session-records-reconcile-void-${process.pid}`) })
  afterEach(() => { dataDirRef.dir = '' })
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('帧只在真实内容变化时发；最终帧 == 派生终态（消费端视图等价）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)

    // 轮 1：subagent 起跑（entry）
    await seedRound(records, fire, client, [
      ...subagentRecordEntries('sa-1', 'running', 'e1'),
    ], 'e1')
    expect(publish).toHaveBeenCalledTimes(1) // subagents 全量帧

    // 轮 2（增量）：subagent 轮终（result 写入，entry）+ plan 进入（entry）
    client.getEntries.mockResolvedValue({
      data: { entries: [
        ...subagentRecordEntries('sa-1', 'idle', 'e3', { result: 'round output' }),
        planStateEntry(fullPlanData('awaiting'), 'e5'),
      ], leafId: 'e5' },
    })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(publish).toHaveBeenCalledTimes(3) // +subagents +planState 各一

    // 轮 3（增量）：同值重复 entry（新 entryId 同内容）→ 零帧
    client.getEntries.mockResolvedValue({
      data: { entries: [
        ...subagentRecordEntries('sa-1', 'idle', 'e6', { result: 'round output' }),
        planStateEntry(fullPlanData('awaiting'), 'e8'),
      ], leafId: 'e8' },
    })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(publish).toHaveBeenCalledTimes(3)

    // 消费端最终视图等价：各家族最后帧 == 派生终态
    const lastSubagents = (framesOf(publish, 'session.subagents').at(-1)![1] as { payload: { subagents: Array<{ subagentId: string; status: string; result?: string }> } }).payload.subagents
    expect(lastSubagents).toEqual([expect.objectContaining({ subagentId: 'sa-1', status: 'idle', result: 'round output' })])
    const lastPlan = (framesOf(publish, 'session.planState').at(-1)![1] as { payload: { planState: { state: string } } }).payload.planState
    expect(lastPlan.state).toBe('reviewing')
  })
})

// ── profiling 门①·单测半场：对账轮同值增量最重形态零帧（fake timers）──────────
// 性能水位断言（单轮 ≤100ms）在集成门控文件 session-records.real.test.ts 中——单测只测逻辑正确性。

describe('对账轮同值增量全量比对零帧（profiling 门①·单测半场）', () => {
  beforeEach(() => { dataDirRef.dir = join(tmpdir(), `session-records-reconcile-void-${process.pid}`) })
  afterEach(() => { dataDirRef.dir = '' })
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('faux 规模（50 subagent×2KB + 20 workflow + plan）同值增量对账：增量路径确认 + 全量比对后 diff 空（零帧）', async () => {
    // workflow 域换运行日志推送驱动（E28）：20 个 run 注册走推送，entry 通道只携 subagent + plan。
    const bigTask = 'x'.repeat(2048)
    const subEntries = Array.from({ length: 50 }, (_, i) => subagentRecordEntries(`sa-${i}`, 'idle', `e-sub-${i}`, { task: bigTask, result: bigTask })).flat()
    const entries = [...subEntries, planStateEntry(fullPlanData('awaiting'), 'e-plan')]

    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)

    // 轮 1：全量拉取 + 首发布（建立水位）
    await seedRound(records, fire, client, entries, 'e-plan')
    expect(publish).toHaveBeenCalled()

    // 轮 2（对账，agent_settled 路径）：增量批返回全部同值 entry（新 entryId 同内容）——
    // merge 全量 + 水位全量比对 = 单轮对账最重形态（稳态 diff 路径全走、无 publish 兜底）
    const sameValueDelta = [...entries.map((e) => ({ ...(e as Record<string, unknown>), id: `${(e as { id: string }).id}-r2` }))]
    client.getEntries.mockResolvedValue({ data: { entries: sameValueDelta, leafId: 'e-plan-r2' } })
    const framesBefore = publish.mock.calls.length
    records.reconcileRecordEntries('s1')
    await Promise.resolve()
    await Promise.resolve()

    expect(client.getEntries).toHaveBeenCalledWith('e-plan') // 增量路径确认
    expect(publish.mock.calls.length).toBe(framesBefore) // 全量比对后 diff 空（零帧）
  })
})

// ════════════════════════════════════════════════════════════════════
// 撤回派生态失效契约（message-revoke U6d）：丢 cursor 强制全量重建——plan 路径
// 全量扫描接 leafId 活跃路径裁剪（被撤子树 plan-state 不进派生态）、subagent/workflow
// 路径照实不裁（run 真实执行过）、三水位字段刻意存续（照实族内容不变零冗余帧）
// ════════════════════════════════════════════════════════════════════

/** [U6d] 树链 fixture 包装：覆写 parentId（上方 helper 钉 null，分支 fixture 需要链）。 */
function withParent(entry: Record<string, unknown>, parentId: string): Record<string, unknown> {
  return { ...entry, parentId }
}

function messageTreeEntry(id: string, parentId: string | null): Record<string, unknown> {
  return { type: 'message', id, parentId, timestamp: '2026-09-24T00:00:00Z', message: { role: 'user', content: 'x' } }
}

function planTreeEntry(id: string, parentId: string, requirement: string): Record<string, unknown> {
  return { ...planStateEntry({ ...fullPlanData('awaiting'), requirement }, id), parentId }
}

function labelTreeEntry(id: string, parentId: string, targetId: string): Record<string, unknown> {
  return { type: 'label', id, parentId, timestamp: '2026-09-24T00:00:00Z', label: 'taiji:revoked', targetId }
}

/**
 * 撤回前线性链：q → p1（活跃 plan）→ sa1 → m → p2（将撤 plan）→ sa2（将撤 run）。
 * 撤回后形态 = 追加 label 锚（parent = e-sa1 = 撤回点父节点），leafId = label。
 */
function preRevokeEntries(): unknown[] {
  return [
    messageTreeEntry('e-q', null),
    planTreeEntry('e-p1', 'e-q', '活跃路径 plan'),
    ...subagentRecordEntries('sa-1', 'idle', 'e-sa1').map((e) => withParent(e, 'e-p1')),
    messageTreeEntry('e-m', 'e-sa1'),
    planTreeEntry('e-p2', 'e-m', '被撤子树 plan'),
    ...subagentRecordEntries('sa-2', 'idle', 'e-sa2').map((e) => withParent(e, 'e-p2')),
  ]
}

function postRevokeEntries(): unknown[] {
  return [...preRevokeEntries(), labelTreeEntry('e-lbl', 'e-sa1', 'e-m')]
}

/** 末帧 plan requirement（publish 序列的最新派生态）。 */
function lastPlanRequirement(publish: ReturnType<typeof vi.fn>): string | null {
  const frames = framesOf(publish, 'session.planState')
  return (frames.at(-1)![1] as { payload: { planState: { requirement: string | null } } }).payload.planState.requirement
}

/** fire-and-forget 拉取落定（invalidateDerivedState 直触路径无防抖可推进，微任务冲刷）。 */
async function settleRefresh(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0)
  await Promise.resolve()
  await Promise.resolve()
}

describe('U6d 全量重建 plan 路径的活跃路径裁剪', () => {
  beforeEach(() => { dataDirRef.dir = join(tmpdir(), `session-records-reconcile-void-${process.pid}`) })
  afterEach(() => { dataDirRef.dir = '' })
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('首次拉取（cursor=null 全量）+ 分支 leafId：plan 派生 = 活跃路径值；subagent 照实保留被撤分支 run', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    client.getEntries.mockResolvedValue({ data: { entries: postRevokeEntries(), leafId: 'e-lbl' } })
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()

    expect(framesOf(publish, 'session.planState')).toHaveLength(1)
    expect(lastPlanRequirement(publish)).toBe('活跃路径 plan') // p2（被撤子树）不进派生

    const subFrame = framesOf(publish, 'session.subagents')[0]![1] as { payload: { subagents: Array<{ subagentId: string }> } }
    expect(subFrame.payload.subagents.map((s) => s.subagentId)).toEqual(['sa-1', 'sa-2']) // 照实：不裁
  })

  it('增量轮不裁剪（契约范围）：delta 内 plan-state entry 无 leafId 回溯，原样进派生基线', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    client.getEntries.mockResolvedValue({ data: { entries: preRevokeEntries(), leafId: 'e-sa2' } })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    client.getEntries.mockClear()

    // delta：窗口内链断裂形态（d2 parent 指向集合外）——若增量被误接 leafId 裁剪，
    // d2 的回溯链断裂会把 d1 误滤（U6a 调用点契约同款 canary）
    client.getEntries.mockResolvedValue({ data: { entries: [
      planTreeEntry('e-d1', 'e-sa2', '增量 plan'),
      planTreeEntry('e-d2', 'e-missing', '增量 plan 2'),
    ], leafId: 'e-d2' } })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()

    expect(lastPlanRequirement(publish)).toBe('增量 plan 2')
  })
})

describe('U6d invalidateDerivedState 撤回失效契约', () => {
  beforeEach(() => { dataDirRef.dir = join(tmpdir(), `session-records-reconcile-void-${process.pid}`) })
  afterEach(() => { dataDirRef.dir = '' })
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('丢 cursor 强制全量重建：撤回后 plan 收敛活跃路径值；subagent 内容不变零冗余帧（水位存续）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    client.getEntries.mockResolvedValue({ data: { entries: preRevokeEntries(), leafId: 'e-sa2' } })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    // 基线：plan = p2（撤回前的当前态——线性链上物理最后一条）
    expect(lastPlanRequirement(publish)).toBe('被撤子树 plan')
    expect(framesOf(publish, 'session.subagents')).toHaveLength(1)
    client.getEntries.mockClear()

    // 撤回：文件尾多 label 锚，leafId = label
    client.getEntries.mockResolvedValue({ data: { entries: postRevokeEntries(), leafId: 'e-lbl' } })
    records.invalidateDerivedState('s1')
    await settleRefresh()

    // 全量重新拉取（无 since 参——cursor 已丢）+ plan 收敛 + subagent 水位 diff 恒空零帧
    expect(client.getEntries).toHaveBeenCalledWith()
    expect(framesOf(publish, 'session.planState')).toHaveLength(2)
    expect(lastPlanRequirement(publish)).toBe('活跃路径 plan')
    expect(framesOf(publish, 'session.subagents')).toHaveLength(1)
  })

  it('失效落在增量轮在途：cursor 回写不采用，作废本轮重跑全量（forceFullRebuild 竞态安全）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    client.getEntries.mockResolvedValue({ data: { entries: preRevokeEntries(), leafId: 'e-sa2' } })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    client.getEntries.mockClear()

    // 在途增量轮：deferred promise 挂起（失效防抖 + agent_settled 边沿与撤回并发的真实竞态形态）
    let releaseInc!: (v: GetEntriesResult) => void
    client.getEntries.mockImplementation(async (since?: string) => {
      if (since !== undefined) {
        return new Promise<GetEntriesResult>((resolve) => { releaseInc = resolve })
      }
      return { data: { entries: postRevokeEntries(), leafId: 'e-lbl' } } as GetEntriesResult
    })
    records.invalidateRecordEntries('s1', 'subagent-record')
    vi.advanceTimersByTime(RECORD_ENTRY_DEBOUNCE_MS) // 同步触发防抖（拉取挂起在途）

    // 撤回失效落在增量轮在途
    records.invalidateDerivedState('s1')
    releaseInc({ data: { entries: [planTreeEntry('e-d1', 'e-sa2', '增量残影 plan')], leafId: 'e-d1' } })
    await settleRefresh()

    // 增量批的 cursor 回写（e-d1）与 plan 残影均被作废：发生全量拉取，plan = 活跃路径值
    expect(client.getEntries).toHaveBeenCalledWith()
    expect(lastPlanRequirement(publish)).toBe('活跃路径 plan')
  })

  it('撤回带走唯一 plan entry（活跃路径空）→ 全量重建收敛发布「未激活」帧，残影清零', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    // 撤回前：唯一 plan entry 在将撤子树上（q → m → p2）
    client.getEntries.mockResolvedValue({ data: { entries: [
      messageTreeEntry('e-q', null),
      messageTreeEntry('e-m', 'e-q'),
      planTreeEntry('e-p2', 'e-m', '被撤子树 plan'),
    ], leafId: 'e-p2' } })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(lastPlanRequirement(publish)).toBe('被撤子树 plan')

    // 撤回：label 锚 parent = q，活跃路径（lbl → q）无任何 plan entry
    client.getEntries.mockResolvedValue({ data: { entries: [
      messageTreeEntry('e-q', null),
      messageTreeEntry('e-m', 'e-q'),
      planTreeEntry('e-p2', 'e-m', '被撤子树 plan'),
      labelTreeEntry('e-lbl', 'e-q', 'e-m'),
    ], leafId: 'e-lbl' } })
    records.invalidateDerivedState('s1')
    await settleRefresh()

    const frames = framesOf(publish, 'session.planState')
    expect(frames).toHaveLength(2)
    const lastPlan = (frames[1]![1] as { payload: { planState: { isActive: boolean; requirement: string | null } } }).payload.planState
    expect(lastPlan.isActive).toBe(false) // 收敛为「未激活」缺省 View——面板不残影
    expect(lastPlan.requirement).toBeNull()
  })

  it('未激活 session（无缓存条目）→ no-op：不抛错、零 RPC', () => {
    const { records, client } = makeRecords()
    expect(() => records.invalidateDerivedState('s-none')).not.toThrow()
    expect(client.getEntries).not.toHaveBeenCalled()
  })
})

// ── E 程序 N1（摘要投影 G1）：派生视图发布后同拍计数回调 ────────────────────
//
// publishRecordChanges 尾部在 session.subagents 帧命中后调 notifyCountsChanged
// （UR-3 置零：计数读口与帧同一派生视图实例，无窗口）。生产 = Facade 闭包转发
// SessionSummaryPublisher.notifySessionChanged('counts')（publisher 逐字段 diff，无
// 变化零帧）。纯 mock 装置（本文件既有形态）。
describe('E 程序 N1：派生视图发布后同拍计数回调', () => {
  beforeEach(() => { dataDirRef.dir = join(tmpdir(), `session-records-reconcile-void-${process.pid}`) })
  afterEach(() => { dataDirRef.dir = '' })
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('subagents 帧发布轮 → notifyCountsChanged 恰好一次（携 sessionId）', async () => {
    const notifyCountsChanged = vi.fn()
    const { records, publish, client } = makeRecords({ notifyCountsChanged })
    const fire = registerSession(records)
    await seedRound(records, fire, client, [
      ...subagentRecordEntries('sa-1', 'running', 'e1'),
    ], 'e1')

    expect(framesOf(publish, 'session.subagents')).toHaveLength(1)
    expect(notifyCountsChanged).toHaveBeenCalledTimes(1)
    expect(notifyCountsChanged).toHaveBeenCalledWith('s1')
  })

  it('planState-only 帧（无 subagent/workflow 帧）→ notifyCountsChanged 不触发', async () => {
    const notifyCountsChanged = vi.fn()
    const { records, publish, client } = makeRecords({ notifyCountsChanged })
    const fire = registerSession(records)
    await seedRound(records, fire, client, [
      planStateEntry(fullPlanData('awaiting'), 'e3'),
    ], 'e3')

    expect(framesOf(publish, 'session.planState')).toHaveLength(1)
    expect(notifyCountsChanged).not.toHaveBeenCalled()
  })

  it('零帧轮（稳态快照 == 水位）→ notifyCountsChanged 不触发', async () => {
    const notifyCountsChanged = vi.fn()
    const { records, client } = makeRecords({ notifyCountsChanged })
    const fire = registerSession(records)
    const entries = [...subagentRecordEntries('sa-1', 'running', 'e1')]
    await seedRound(records, fire, client, entries, 'e1')
    expect(notifyCountsChanged).toHaveBeenCalledTimes(1)
    // 第二轮同内容（cursor 前进、派生快照不变）→ 零帧 → 计数回调不触发
    await seedRound(records, fire, client, entries, 'e1')
    expect(notifyCountsChanged).toHaveBeenCalledTimes(1)
  })
})

// ======================================================================
// ← src/services/session/__tests__/workflow-member-running.test.ts
// ======================================================================

// ── workflow-member-running（hasRunningSubagentIds / frontierReleased 联动）──

const SESSION = 'sess-member-1'

afterEach(() => {
  setLogReportSink(null)
  vi.restoreAllMocks()
})

function makeMemberRecords(): { records: SessionRecords; put: (sub: Subagent) => void } {
  const deps: SessionRecordsDeps = {
    pm: { getClient: vi.fn(() => undefined) } as unknown as IProcessManager,
    sessionStore: { scanSessions: vi.fn(() => []) } as unknown as ISessionStore,
    hasSession: () => true,
    getMessageBus: () => ({ publish: vi.fn() } as unknown as IMessageBus),
  }
  const records = new SessionRecords(deps)
  const ensureCache = (records as unknown as { ensureRecordEntriesCache(sid: string): RecordEntriesCache }).ensureRecordEntriesCache.bind(records)
  const cache = ensureCache(SESSION)
  return {
    records,
    put: (sub) => { cache.subagents.set(sub.subagentId, sub) },
  }
}

function memberSubagent(overrides: Partial<Subagent>): Subagent {
  return {
    subagentId: 'sub-1',
    sessionFile: null,
    agent: 'general-purpose',
    slug: 'step-5',
    task: 'do step 5',
    status: 'running',
    origin: 'workflow',
    parentRunId: RUN_ID_A,
    stepIndex: 0,
    ...overrides,
  }
}

/** 构造 0..4 已落定、step 5 在跑后 interrupted 的 run 事件流（step 5 name = 'step-5'）。 */
function frontierAtStep5Events(): ReturnType<typeof runCreated>[] {
  const events: Array<ReturnType<typeof runCreated>> = [runCreated(1, RUN_ID_A, SESSION)]
  let seq = 2
  for (let i = 0; i <= 4; i++) {
    events.push(stepStarted(seq++, i, 1000 + seq))
    events.push(stepSettled(seq++, i, 1000 + seq))
  }
  events.push(stepStarted(seq++, 5, 1050))
  events.push(runInterrupted(seq, 1060))
  return events
}

function makeProjection(store: InMemoryRunLogStore, records: SessionRecords): WorkflowNextProjection {
  const projection = new WorkflowNextProjection({
    io: store,
    hasRunningSubagentIds: (sid, ids) => records.hasRunningSubagentIds(sid, ids),
    hasRunningWorkflowSlugs: (sid, runId, slugs) => records.hasRunningWorkflowSlugs(sid, runId, slugs),
  })
  return projection
}

function patchFrontierStepSubagentId(projection: WorkflowNextProjection, subagentId: string | undefined): void {
  const sessions = (projection as unknown as { sessions: Map<string, Map<string, { run: WorkflowRun }>> }).sessions
  const state = sessions.get(SESSION)?.get(RUN_ID_A)
  if (!state) throw new Error('run not cached')
  const step = state.run.steps[5]
  if (!step) throw new Error('frontier step missing')
  if (subagentId === undefined) delete step.subagentId
  else step.subagentId = subagentId
}

describe('SessionRecords.hasRunningSubagentIds / hasRunningWorkflowSlugs', () => {
  it('hasRunningSubagentIds：按 subagentId 精确判 isSubagentRunning，不看 slug / agent / stepIndex', () => {
    const { records, put } = makeMemberRecords()
    expect(records.hasRunningSubagentIds(SESSION, ['sub-5'])).toBe(false)

    // 记录 slug 截断且与 step.name 不同、stepIndex=0 旧值，只要 subagentId 命中且在跑即 true
    put(memberSubagent({ subagentId: 'sub-5', slug: 'step-5-a-very-long-description-label-trunc', stepIndex: 0 }))
    expect(records.hasRunningSubagentIds(SESSION, ['other-id', 'sub-5'])).toBe(true)
    expect(records.hasRunningSubagentIds(SESSION, ['sub-1'])).toBe(false)

    // 已停（idle / 带 stopReason 的 running）不算在跑
    put(memberSubagent({ subagentId: 'sub-5', status: 'idle' }))
    expect(records.hasRunningSubagentIds(SESSION, ['sub-5'])).toBe(false)
    put(memberSubagent({ subagentId: 'sub-5', status: 'running', stopReason: 'interrupted' }))
    expect(records.hasRunningSubagentIds(SESSION, ['sub-5'])).toBe(false)

    // 无缓存分区的会话返回 false 不抛
    expect(records.hasRunningSubagentIds('sess-no-cache', ['sub-5'])).toBe(false)
  })

  it('hasRunningWorkflowSlugs：只匹配 parentRunId + 精确 slug，不匹配 agent 类型名；空列表恒 false', () => {
    const { records, put } = makeMemberRecords()
    put(memberSubagent({ subagentId: 'sub-2', slug: 'reviewer-label', agent: 'reviewer', stepIndex: 2 }))

    expect(records.hasRunningWorkflowSlugs(SESSION, RUN_ID_A, [])).toBe(false)
    expect(records.hasRunningWorkflowSlugs(SESSION, RUN_ID_A, ['reviewer'])).toBe(false)
    expect(records.hasRunningWorkflowSlugs(SESSION, RUN_ID_A, ['reviewer-label'])).toBe(true)
    expect(records.hasRunningWorkflowSlugs(SESSION, 'wf-other', ['reviewer-label'])).toBe(false)
    expect(records.hasRunningWorkflowSlugs('sess-no-cache', RUN_ID_A, ['reviewer-label'])).toBe(false)
  })
})

describe('WorkflowNextProjection frontierReleased 按 subagentId 精确判定联动', () => {
  it('step.subagentId 在跑即拦截 resume（哪怕 slug 截断/与 step.name 不一致）；落定后放行', () => {
    const { records, put } = makeMemberRecords()
    put(memberSubagent({ subagentId: 'sub-5', slug: 'truncated-other-slug-label', status: 'running' }))

    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, frontierAtStep5Events())
    const projection = makeProjection(store, records)
    projection.listViews(SESSION) // 首次冷读入缓存
    patchFrontierStepSubagentId(projection, 'sub-5')

    const blocked = projection.listViews(SESSION)[0]!
    expect(blocked.steps.find((s) => s.stepIndex === 5)?.status).toBe('interrupted')
    expect(blocked.resumable).toEqual({ resumable: false, code: 'run_already_running', reason: 'frontier_active' })
    expect(blocked.ops.resume.allowed).toBe(false)

    put(memberSubagent({ subagentId: 'sub-5', slug: 'truncated-other-slug-label', status: 'idle' }))
    expect(projection.listViews(SESSION)[0]!.resumable).toEqual({ resumable: true })
  })

  it('无绑定 subagentId 时短 slug 兜底精确比 slug（不匹配 agent 类型名）；长 slug >35 字不误锁同名类型成员', () => {
    const { records, put } = makeMemberRecords()
    put(memberSubagent({ subagentId: 'sub-2', slug: 'reviewer-label', agent: 'reviewer', status: 'running' }))

    const store = new InMemoryRunLogStore()
    store.seed(SESSION, RUN_ID_A, frontierAtStep5Events())
    const projection = makeProjection(store, records)
    projection.listViews(SESSION)
    patchFrontierStepSubagentId(projection, undefined)
    const sessions = (projection as unknown as { sessions: Map<string, Map<string, { run: WorkflowRun }>> }).sessions

    // 成员 agent 类型名 = 'reviewer' 但 slug = 'reviewer-label'：step.name='reviewer' 不再因 agent 类型名相等误锁
    sessions.get(SESSION)!.get(RUN_ID_A)!.run.steps[5]!.name = 'reviewer'
    expect(projection.listViews(SESSION)[0]!.resumable).toEqual({ resumable: true })

    // 成员的 slug 恰好等于 'reviewer'：精确 slug 兜底命中（短 name 且未绑 subagentId）
    put(memberSubagent({ subagentId: 'sub-2', slug: 'reviewer', agent: 'reviewer', status: 'running' }))
    expect(projection.listViews(SESSION)[0]!.resumable).toMatchObject({ code: 'run_already_running', reason: 'frontier_active' })

    // 长 name > 35 字（slug 会被截断）且 subagentId 缺失：即便存在同前缀 slug / agent 类型名成员也不据此误锁，交引擎预检
    const longName = 'a-very-long-workflow-agent-description-that-exceeds-35-chars'
    put(memberSubagent({ subagentId: 'sub-3', slug: longName.slice(0, 35), agent: longName, status: 'running' }))
    sessions.get(SESSION)!.get(RUN_ID_A)!.run.steps[5]!.name = longName
    delete sessions.get(SESSION)!.get(RUN_ID_A)!.run.steps[5]!.subagentId
    expect(projection.listViews(SESSION)[0]!.resumable).toEqual({ resumable: true })
  })
})

// ════════════════ output-stall-guard 接线（registerSession 检测器挂载 + 判卡全链） ════════════════

describe('session-lifecycle output-stall-guard 接线', () => {
  it('client.onEvent 在场时检测器挂载；连续 3 慢桶驱动 Facade.abortForOutputStall 全链（abort + notice + 引导 prompt）', async () => {
    vi.useFakeTimers()
    try {
      const fx = makeFixture()
      const client = fx.client as unknown as Record<string, unknown> & { onEvent: ReturnType<typeof vi.fn>; abort: ReturnType<typeof vi.fn>; prompt: ReturnType<typeof vi.fn> }
      client.onEvent = vi.fn(() => () => {})
      client.abort = vi.fn(async () => ({}))
      client.prompt = vi.fn(async () => ({}))
      await fx.svc.initializeManagedSession('stall-sid', fx.client as never, '/tmp', 'test')
      const ws = createMockWs()
      fx.bus.subscribe('stall-sid', ws)

      // 检测器已挂（onEvent 恰一次注册：adapter 之外本 guard 是唯一另一订阅方——
      // adapter.attach 被 fixture mock 为 no-op，故 calls 长度 1 即本 guard）。
      expect(client.onEvent).toHaveBeenCalledTimes(1)
      const listener = client.onEvent.mock.calls[0][0] as (raw: unknown) => void

      // 驱动连续 3 个慢桶（每桶窗宽 60s，桶内字符量远低于 30 chars/s 阈值）。
      const delta = () => listener({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'x' } })
      for (let bucket = 0; bucket < 3; bucket += 1) {
        delta()
        await vi.advanceTimersByTime(60_000)
        delta()
      }
      await vi.advanceTimersByTimeAsync(1)

      // 全链到达：判卡 → Facade 转发 dispatcher → abort（fixture 会话无 generating turn →
      // 型 3 no-op，不写终态不广播 complete）→ 判卡注入引导 prompt → notice 事实化文案。
      expect(client.prompt).toHaveBeenCalledTimes(1)
      expect(String(client.prompt.mock.calls[0][0])).toContain('分片')
      // notice 走真实 MessageBus → 订阅 ws 捕获（fixture bus 非 mock）。
      const notices = received(ws, 'message.notice') as Array<{ payload: { kind: string; text?: string } }>
      expect(notices.some((m) => m.payload.kind === 'stream-warn' && (m.payload.text ?? '').includes('分片'))).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('plan docs artifactId 变更触发发布（planDocListEquals 补比 artifactId）', () => {
  beforeEach(() => { dataDirRef.dir = join(tmpdir(), `session-records-reconcile-void-${process.pid}`) })
  afterEach(() => { dataDirRef.dir = '' })
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('docs 仅 artifactId 不同 → 发布新 planState 帧；同值零帧', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    const base = fullPlanData('awaiting')
    const doc = { fileName: 'design.md', absPath: '/tmp/taiji-plan/auth/design.md', sourceSkill: 'tech-design', version: 1 }
    await seedRound(records, fire, client, [
      planStateEntry({ ...base, docs: [{ ...doc, artifactId: 's1/plan/auth/design.md' }] }, 'e1'),
    ], 'e1')
    expect(framesOf(publish, 'session.planState')).toHaveLength(1)

    await seedRound(records, fire, client, [
      planStateEntry({ ...base, docs: [{ ...doc, artifactId: 's1/plan/auth/design.md' }] }, 'e2'),
    ], 'e2')
    expect(framesOf(publish, 'session.planState')).toHaveLength(1)

    await seedRound(records, fire, client, [
      planStateEntry({ ...base, docs: [{ ...doc, artifactId: 's1/plan/other/design.md' }] }, 'e3'),
    ], 'e3')
    expect(framesOf(publish, 'session.planState')).toHaveLength(2)
  })
})



function makeBareRecords(): SessionRecords {
  const deps: SessionRecordsDeps = {
    pm: { getClient: vi.fn(() => undefined) } as unknown as SessionRecordsDeps['pm'],
    sessionStore: { scanSessions: vi.fn(() => []) } as unknown as SessionRecordsDeps['sessionStore'],
    hasSession: () => true,
    getMessageBus: () => null,
  }
  return new SessionRecords(deps)
}

function seedCache(
  records: SessionRecords,
  sessionId: string,
  subagent: Subagent,
  foldOverride?: { ref: { provider: string; modelId: string } },
): void {
  const recordFolds = new Map()
  if (foldOverride !== undefined) recordFolds.set(subagent.subagentId, { modelOverride: foldOverride })
  const caches = Reflect.get(records, 'recordEntriesCaches') as Map<string, unknown>
  caches.set(sessionId, {
    subagents: new Map([[subagent.subagentId, subagent]]),
    projection: { sources: { recordFolds } },
  })
}

const baseSubagent: Subagent = {
  subagentId: 'sa-1',
  sessionFile: null,
  agent: 'worker',
  slug: 'w',
  task: 't',
  status: 'idle',
  model: 'prov-init/m-initial',
}

describe('SessionRecords.getSubagentModel modelOverride 同步读取（零 IO）', () => {
  it('fold.modelOverride.ref 存在时返回 override 的 provider/modelId，否则返回投影初始 model', () => {
    const records = makeBareRecords()
    seedCache(records, 's1', baseSubagent)
    expect(records.getSubagentModel('s1', 'sa-1')).toBe('prov-init/m-initial')

    seedCache(records, 's1', baseSubagent, { ref: { provider: 'prov-ov', modelId: 'm-ov' } })
    expect(records.getSubagentModel('s1', 'sa-1')).toBe('prov-ov/m-ov')

    // 无 override（fold 字段 undefined）回到初始 model
    seedCache(records, 's1', baseSubagent, undefined)
    expect(records.getSubagentModel('s1', 'sa-1')).toBe('prov-init/m-initial')
  })

  it('record 携带 SubagentModelOverrideStatus（model 已是 canonical ref）时亦返回 override model；缺记录/缺会话返回 undefined', () => {
    const records = makeBareRecords()
    seedCache(records, 's1', { ...baseSubagent, modelOverride: { model: 'prov-ov2/m-ov2' } })
    expect(records.getSubagentModel('s1', 'sa-1')).toBe('prov-ov2/m-ov2')
    expect(records.getSubagentModel('s1', 'missing')).toBeUndefined()
    expect(records.getSubagentModel('missing-session', 'sa-1')).toBeUndefined()
  })
})
