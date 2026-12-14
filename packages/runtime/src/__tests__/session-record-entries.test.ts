/**
 * W18 单测：record entry 派生缓存——get_entries 增量拉取编排（mock RPC 层）。
 *
 * 验收对照（w18-acceptance 通过命令 3 / plan W18 验收标准 4）：
 * - 增量拉取：cursor 建立后失效 → client.getEntries(since=cursor)
 * - 游标失效全量自愈："Entry not found" → 丢 cursor → getEntries() 全量重建
 * - RPC 编排链：本文件覆盖 get_entries 拉取编排（extractor 的 workflow legacy 分支
 *   已随 [ADR-0095] v1 读侧删除；subagent 派生侧见 subagent-extractor 层单测）
 *
 * mock 层级 = RPC（client.getEntries 可编程返回 entry 数组，entry 形态对齐 pi
 * appendCustomEntry 契约：{type:'custom', customType, data:{v:2, kind, ...}}——v2 条目对：
 * 每条记录 = registered（身份）+ 可选 settled（终局），见 core record-entry.ts）——
 * 生产代码（invalidateRecordEntries → refreshRecordEntries → 派生视图 applyEntryBatch →
 * syncCacheFromProjection → 水位 diff → bus.publish）全部真实执行，不 mock。
 *
 * fake timers（项目规范）：SCALAR_STATE_DEBOUNCE_MS 防抖由 advanceTimersByTimeAsync 推进。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ServerMessage } from '@taiji/shared'
import { SessionService } from '../services/session/session-service.js'
import { MessageBus } from '../services/message-bus/message-bus.js'
import { SCALAR_STATE_DEBOUNCE_MS } from '../services/session/replicated-states.config.js'
import type { IMessageBroker } from '../interfaces.js'
import type { IPiEngine, IProcessManager } from '../services/ports/pi-engine.js'
import type { BusClient } from '../services/message-bus/types.js'
import { readActivePiEntries } from '../services/session/session-pi-entries.js'
// [event-push-channel] journal 推送喂入生产路径路由（SessionService 构造期注册 sink）——
// workflow 域派生信号唯一喂入源（E28 后 workflow2 不写主会话 workflow-record 条目）
import { routeJournalReport } from '../services/session/journal-report-router.js'

/** 收集型 mock ws（BusClient 契约）。 */
function createMockWs(): BusClient & { sent: string[] } {
  const sent: string[] = []
  return { readyState: 1, send: (payload: string) => { sent.push(payload) }, sent }
}

/** get_entries RPC 返回形态（pi GetEntriesResponse：{entries, leafId}）。 */
type GetEntriesResult = { data?: { entries?: unknown[]; leafId?: string | null } }

/**
 * v2 subagent-record 注册条目（身份半边；rootSessionId 是派生视图的 session 归属键，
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
      rootSessionId: sid,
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

/** workflow2 journal run 域事件 fixture（与 session-projection-bundle 同形态，v1 信封——v!==1 被解析器拒）。 */
function wf2Event(fields: Record<string, unknown>): { type: string; ts: number; seq: number; v: number; [key: string]: unknown } {
  return { v: 1, ts: 1000, ...fields } as { type: string; ts: number; seq: number; v: number; [key: string]: unknown }
}

/**
 * 最小装置：真 MessageBus + mock client（getEntries / getState / getSessionStats /
 * getCommands 可编程）。SessionService 构造形态对齐 w12-owner-snapshot-publish。
 * sessionMeta：journal 推送用例透传（ensureProjection 经 scanSessions 找 meta 才建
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

  it('初始态全量：首次失效（cursor=null）→ getEntries() 无参全量 → 发布 session.subagents（workflowUpdate 不随 entry 通道，拒读钉）', async () => {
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
    await vi.advanceTimersByTimeAsync(SCALAR_STATE_DEBOUNCE_MS + 50)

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
    // 条目，entry 扫描器族已拆——workflowUpdate 单源 = workflow2 journal 推送/冷读）。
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
    await vi.advanceTimersByTimeAsync(SCALAR_STATE_DEBOUNCE_MS + 50)
    expect(received(ws, 'session.subagents')).toHaveLength(1)

    // 第二次失效：增量窗口（since=e-1）只带终态条目
    fx.client.getEntries.mockResolvedValueOnce({
      data: { entries: [subagentSettledEntry('sa-1', 'e-2', { stopReason: 'failed', endedAt: 61000, error: 'boom' })], leafId: 'e-2' },
    } as GetEntriesResult)
    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    await vi.advanceTimersByTimeAsync(SCALAR_STATE_DEBOUNCE_MS + 50)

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
    await vi.advanceTimersByTimeAsync(SCALAR_STATE_DEBOUNCE_MS + 50)
    expect(fx.client.getEntries).toHaveBeenCalledTimes(1)
    expect(received(ws, 'session.subagents')).toHaveLength(1)

    // 窗口后再失效但权威无变化（同快照重新拉取）→ 不重复发布（diff 抑制）
    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    await vi.advanceTimersByTimeAsync(SCALAR_STATE_DEBOUNCE_MS + 50)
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
    await vi.advanceTimersByTimeAsync(SCALAR_STATE_DEBOUNCE_MS + 50)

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
    await vi.advanceTimersByTimeAsync(SCALAR_STATE_DEBOUNCE_MS + 200)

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
    await vi.advanceTimersByTimeAsync(SCALAR_STATE_DEBOUNCE_MS + 50)
    expect(received(ws, 'session.subagents')).toHaveLength(1)

    // 超时类错误：不发布（快照未变）
    fx.client.getEntries.mockRejectedValueOnce(new Error('RPC timed out'))
    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    await vi.advanceTimersByTimeAsync(SCALAR_STATE_DEBOUNCE_MS + 50)
    expect(received(ws, 'session.subagents')).toHaveLength(1)

    // 下次失效：仍走增量（cursor 未丢）
    fx.client.getEntries.mockResolvedValueOnce({
      data: { entries: [subagentSettledEntry('sa-1', 'e-2')], leafId: 'e-2' },
    } as GetEntriesResult)
    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    await vi.advanceTimersByTimeAsync(SCALAR_STATE_DEBOUNCE_MS + 50)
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
    await vi.advanceTimersByTimeAsync(SCALAR_STATE_DEBOUNCE_MS + 50)
    expect(fx.client.getEntries).not.toHaveBeenCalled()

    fx.svc.invalidateRecordEntries('ghost-session', 'subagent-record')
    await vi.advanceTimersByTimeAsync(SCALAR_STATE_DEBOUNCE_MS + 50)
    expect(fx.client.getEntries).not.toHaveBeenCalled()
  })

  it('workflow 状态变化才发增量信号（journal 推送驱动：同水位事件不重发，终态发增量）', async () => {
    // E28 后 workflowUpdate 派生单源 = workflow2 journal（run 域推送喂入）；entry 通道
    // （get_entries 拉取）不再产出 workflow 帧（上一用例拒读钉）。本用例钉水位 diff
    // 语义在新源下的等价形态：状态变化才发，同水位事件重放不重发。
    const sid = 'w18-wf-diff'
    const ws = createMockWs()
    // scanSessions 透传 meta：ensureProjection 找到 meta 才建带事件源（run journal 目录）
    // 的投影——journal 推送的 run 域报告才被接受（entry-only 降级投影恒拒 run 域）。
    // filePath 为本进程唯一不存在的路径：冷扫描/冷读按缺席静默空读，零磁盘写。
    const fx = makeFixture([{ id: sid, filePath: `/nonexistent-session-record-entries-${process.pid}.jsonl` }])
    fx.bus.subscribe(sid, ws)
    await fx.svc.initializeManagedSession(sid, {} as unknown as IPiEngine, '/tmp', 'test')
    await vi.advanceTimersByTimeAsync(1)

    // run 注册：journal 推送 run.created（seq 1）→ 新 run → 1 条信号（running）
    const push = (events: Array<{ type: string; ts: number; seq: number; [key: string]: unknown }>): void => {
      expect(routeJournalReport(sid, { domain: 'run', fileKey: 'wf-1', events, sessionId: sid, emittedAt: 1000 })).toBe(true)
    }
    push([wf2Event({ type: 'run.created', seq: 1, runId: 'wf-1', rootSessionId: sid, workflowName: 'test-flow', displayScriptPath: '/tmp/test-flow.js', scriptSource: 'const x = 1', args: {} })])
    let wfMsgs = received(ws, 'session.workflowUpdate')
    expect(wfMsgs).toHaveLength(1)
    expect(wfMsgs[0]!.payload).toEqual({ sessionId: sid, update: { runId: 'wf-1', status: 'running', reason: undefined } })

    // 同水位事件重放（run.logged 推进 seq，五个水位维度全不变）：不重发 workflowUpdate
    push([wf2Event({ type: 'run.logged', seq: 2, level: 'log', message: 'step ping' })])
    expect(received(ws, 'session.workflowUpdate')).toHaveLength(1)

    // 终态（run.settled done → 契约 reason 'completed'）：发增量信号
    push([wf2Event({ type: 'run.settled', seq: 3, outcome: 'done' })])
    wfMsgs = received(ws, 'session.workflowUpdate')
    expect(wfMsgs).toHaveLength(2)
    expect(wfMsgs[1]!.payload).toEqual({ sessionId: sid, update: { runId: 'wf-1', status: 'done', reason: 'completed' } })
  })

  it('session 删除：removeSessionEntry 清防抖定时器与缓存条目（无泄漏 / 删除后失效 no-op）', async () => {
    const fx = makeFixture()
    const sid = 'w18-cleanup'
    await fx.svc.initializeManagedSession(sid, {} as unknown as IPiEngine, '/tmp', 'test')
    await vi.advanceTimersByTimeAsync(1)

    // 失效排定防抖后立即删除 session：定时器应被清（不触发拉取）
    fx.svc.invalidateRecordEntries(sid, 'subagent-record')
    fx.svc.removeSessionEntry(sid)
    await vi.advanceTimersByTimeAsync(SCALAR_STATE_DEBOUNCE_MS + 50)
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
