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
 * 每条记录 = registered（身份）+ 可选 settled（终局），见 core subagent-entry.ts）——
 * 生产代码（invalidateRecordEntries → refreshRecordEntries → 派生视图 applyEntryBatch →
 * syncCacheFromProjection → 水位 diff → bus.publish）全部真实执行，不 mock。
 *
 * fake timers（项目规范）：RECORD_ENTRY_DEBOUNCE_MS 防抖由 advanceTimersByTimeAsync 推进。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import type { ServerMessage } from '@taiji/shared'
import { SessionService } from '../services/session/session-service.js'
import { MessageBus } from '../services/message-bus/message-bus.js'
import type { IMessageBroker } from '../interfaces.js'
import type { IPiEngine, IProcessManager } from '../services/ports/pi-engine.js'
import type { BusClient } from '../services/message-bus/types.js'
import { readActivePiEntries } from '../services/session/session-pi-entries.js'
// [event-push-channel] 运行日志推送喂入生产路径路由（SessionService 构造期注册 sink）——
// workflow 域派生信号唯一喂入源（E28 后 workflow2 不写主会话 workflow-record 条目）
import { routeLogReport } from '../services/session/log-report-router.js'

/** record-entry 失效防抖窗口（ms）：与 session-records.invalidateRecordEntries 的防抖等值（该域防抖仍在，与标量快照无关）。 */
const RECORD_ENTRY_DEBOUNCE_MS = 300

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

  it('workflow 状态变化才发增量信号（运行日志推送驱动：同水位事件不重发，终态发增量）', async () => {
    // E28 后 workflowUpdate 派生单源 = workflow run log（run 域推送喂入）；entry 通道
    // （get_entries 拉取）不再产出 workflow 帧（上一用例拒读钉）。本用例钉水位 diff
    // 语义在新源下的等价形态：状态变化才发，同水位事件重放不重发。
    const sid = 'w18-wf-diff'
    const ws = createMockWs()
    // scanSessions 透传 meta：ensureProjection 找到 meta 才建带事件源（run log 目录）
    // 的投影——运行日志推送的 run 域报告才被接受（entry-only 降级投影恒拒 run 域）。
    // filePath 为本进程唯一不存在的路径：冷扫描/冷读按缺席静默空读，零磁盘写。
    const fx = makeFixture([{ id: sid, filePath: `/nonexistent-session-record-entries-${process.pid}.jsonl` }])
    fx.bus.subscribe(sid, ws)
    await fx.svc.initializeManagedSession(sid, {} as unknown as IPiEngine, '/tmp', 'test')
    await vi.advanceTimersByTimeAsync(1)

    // run 注册：运行日志推送 run.created（seq 1）→ 新 run → 1 条信号（running）
    const push = (events: Array<{ type: string; ts: number; seq: number; [key: string]: unknown }>): void => {
      expect(routeLogReport(sid, { domain: 'run', fileKey: 'wf-1', events, sessionId: sid, emittedAt: 1000 })).toBe(true)
    }
    push([wf2Event({ type: 'run.created', seq: 1, runId: 'wf-1', mainSessionId: sid, workflowName: 'test-flow', displayScriptPath: '/tmp/test-flow.js', scriptSource: 'const x = 1', args: {} })])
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
