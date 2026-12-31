/** @real-impl src/infra/pi/session-file-utils.ts, src/interfaces.ts, src/services/message-bus/message-bus.ts, src/services/ports/pi-engine.ts, src/services/ports/session.ts, src/services/session/crash-forensics-hooks.ts, src/services/session/event-interpreter.ts, src/services/session/events-projection.ts, src/services/session/gen-stats-service.ts, src/services/session/gen-stats-store.ts, src/services/session/runtime-checkpoint.ts, src/services/session/trace-sync.ts, src/services/session/types.ts, src/services/startup-reattach.ts */
/**
 * session-history.part6.real.test.ts（gated）— P5 落盘产物（机械合入）。
 *
 * 来源 units（源文件只读，内容并入本文件；四文件同目录）：
 * - src/services/session/__tests__/gen-stats-service-member-read.test.ts
 * - src/services/session/__tests__/trace-sync.test.ts
 * - src/services/session/__tests__/occupancy-checkpoint-edge.test.ts
 * - src/services/session/__tests__/events-projection-batch.test.ts
 *
 * 合并说明：
 * - gen-stats-service-member-read / occupancy-checkpoint-edge 的顶层 beforeEach/afterEach
 *   收进各自 describe 作用域（模型 env 与 runtime-checkpoint 单例初始化互不外溢）。
 * - gen-stats-service-member-read 的顶层 await import 常数与 events-projection-batch 的
 *   @zhushanwen/subagent-core 包装 mock 提升到模块级（vi.mock 须顶层；包装原语行为等价）。
 */

import { afterEach, beforeEach, describe, expect, it, vi, afterAll } from 'vitest'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, appendFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { READ_PRECHECK_MAX_BYTES, type ServerMessage, type CrashRunLogEvent, type CrashLogWriter } from '@taiji/shared'
import type { IProcessManager, IPiEngine } from '../../ports/pi-engine.js'
import type { ISessionService } from '../../../interfaces.js'
import { fileURLToPath } from 'node:url'
import { readFirstJsonlLine, readSessionEndMeta } from '../../../infra/pi/session-file-utils.js'
import { MessageBus } from '../../message-bus/message-bus.js'
import type { ISessionStore, ScannedSessionMeta } from '../../ports/session.js'
import { EventInterpreter, applySessionOccupancyTransition, IDLE_SESSION_OCCUPANCY } from '../event-interpreter.js'
import { TraceSync, buildTraceSnapshotFromFile, parseTraceHeaderLine } from '../trace-sync.js'
import type { IManagedSessionView, SessionOccupancy, SessionOccupancyStateStore } from '../types.js'
import { RUN_CHECKPOINT_FILENAME as CHECKPOINT_FILENAME } from '@taiji/shared/paths'
import { runStartupReattach, type StartupReattachDeps, type StartupReattachOptions } from '../../startup-reattach.js'
import { refreshCheckpointOnOccupancyEdge } from '../crash-forensics-hooks.js'
import { initRuntimeCheckpointStore, type RuntimeCheckpointStore } from '../runtime-checkpoint.js'
import * as subagentCore from '@zhushanwen/subagent-core'
import type { SubagentCreatedEvent, SubagentSettledEvent } from '@zhushanwen/subagent-core'
import type { SubagentLogReport, SubagentRunLogEvent } from '@zhushanwen/extension-protocol'
import { SessionEventProjection } from '../events-projection.js'

const { GenStatsService } = await import('../gen-stats-service.js')

const store = await import('../gen-stats-store.js')

// ── 合并 mock ────────────────────────────────────────────────────────────────

vi.mock('../gen-stats-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../gen-stats-store.js')>()
  return {
    ...actual,
    readDayRecords: vi.fn(() => ({})),
  }
})

vi.mock('@zhushanwen/subagent-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@zhushanwen/subagent-core')>()
  const tailCalls: Array<{ path: string; offset: number; events: number }> = []
  return {
    ...actual,
    readEventTail: (filePath: string, offset: number, parseLine: (line: string) => unknown) => {
      const chunk = actual.readEventTail(filePath, offset, parseLine as never)
      tailCalls.push({ path: filePath, offset, events: chunk.events.length })
      return chunk
    },
    __readEventTailCallsForTest: tailCalls,
  }
})

// ======================================================================
// ← src/services/session/__tests__/gen-stats-service-member-read.test.ts
// ======================================================================

describe('gen-stats-service-member-read', () => {
  // 存储模块 mock：readDayRecords 可编程抛错；聚合族/路径族/写族用真实实现（importOriginal 保底）

  const readDayRecordsMock = vi.mocked(store.readDayRecords)

  const NORMAL_SAMPLE = {
    outputTokens: 100,
    durationMs: 2000,
    ttftMs: null,
    model: 'faux-1',
    provider: 'faux',
    input: 500,
    cacheRead: 300,
    cacheWrite: 100,
  }

  function routeFixture(id: string, members: Array<[string, string]>) {
    return {
      id, name: id, modelId: id, enabled: true, mode: 'simple' as const,
      members: members.map(([providerId, modelId], i) => ({ id: `m${i}`, providerId, modelId, type: 'none' as const })),
      specials: [],
    }
  }

  let dataDir: string
  let prevDataDirEnv: string | undefined

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'taiji-gen-stats-member-read-'))
    prevDataDirEnv = process.env.TAIJI_AGENT_DATA_DIR
    process.env.TAIJI_AGENT_DATA_DIR = dataDir
    readDayRecordsMock.mockReset()
    readDayRecordsMock.mockReturnValue({})
  })

  afterEach(() => {
    if (prevDataDirEnv === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
    else process.env.TAIJI_AGENT_DATA_DIR = prevDataDirEnv
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    vi.restoreAllMocks()
  })

  function makeService(routes: ReturnType<typeof routeFixture>[]) {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const service = new GenStatsService({
      publish: (sid, msg) => published.push({ sid, msg }),
      pm: { getClient: vi.fn(() => undefined) } as unknown as IProcessManager,
      sessionService: { setOnSessionDestroyed: vi.fn(), getSession: vi.fn(() => undefined) } as unknown as ISessionService,
      readRoutes: () => routes,
    })
    return { service, published }
  }

  describe('readMemberUnion 单成员读抛错兜底（prune F2/card-04）', () => {
    it('非采样成员读抛错 → warn 后按空跳过：recordSample 不炸、广播帧仍可达、current 命中采样成员', () => {
      // 采样成员 faux-1 读正常（→ 落盘成功 → fresh 非空 → 广播发生）；非采样成员 faux-1-b 读抛错
      readDayRecordsMock.mockImplementation((filePath: string) => {
        if (filePath.includes('faux-1-b')) throw new Error('boom: member b unreadable')
        return {}
      })
      const { service, published } = makeService([routeFixture('route-b', [['faux', 'faux-1'], ['faux', 'faux-1-b']])])
      service.onModelSwitched('s1', 'aggregation/route-b')
      published.length = 0

      expect(() => {
        service.recordSample('s1', { ...NORMAL_SAMPLE })
      }).not.toThrow()

      // 坏成员按空跳过，帧仍推给路由会话；current 来自实际采样的成员（faux-1）
      const frames = published.filter((p) => p.sid === 's1')
      expect(frames).toHaveLength(1)
      const frame = frames[0]!.msg.payload as { model?: string; speed?: { current?: number | null } }
      expect(frame.model).toBe('aggregation/route-b')
      expect(frame.speed?.current).toBe(50)
    })

    it('全部成员读抛错 → onModelSwitched 的 frameFor 路径同样不炸（聚合全 null 帧）', () => {
      readDayRecordsMock.mockImplementation(() => {
        throw new Error('boom: storage layer exploded')
      })
      const { service, published } = makeService([routeFixture('route-a', [['faux', 'faux-1']])])

      expect(() => {
        service.onModelSwitched('s1', 'aggregation/route-a')
      }).not.toThrow()

      expect(published).toHaveLength(1)
      const frame = published[0]!.msg.payload as { model?: string; speed?: { current?: number | null } }
      expect(frame.model).toBe('aggregation/route-a')
      expect(frame.speed?.current).toBeNull() // 无本会话样本（切换帧），无回落
    })
  })
})

// ======================================================================
// ← src/services/session/__tests__/trace-sync.test.ts
// ======================================================================

describe('trace-sync', () => {
/**
 * TraceSync 模块直接测试（S4：trace 编排半截从 SessionService 迁出后的直接测试——
 * 设计明示编排层此前零覆盖，本文件即 G2 形态：stub client 直测，不构造 Facade 全家桶，
 * import 不含 session-service）。
 *
 * 内容三块：
 * - 纯函数：buildTraceSnapshotFromFile 用例（原 session-trace.test.ts 随迁）+
 *   parseTraceHeaderLine fork 血缘透传用例（u-S4 补覆盖）。
 * - 编排层：getTraceEntries（RPC 混合路由）/ syncTraceEntries（增量路径串行链）/
 *   fetchCurrentSystemPrompt（现取单次拉取）/ onSessionDisposed（销毁清理）——原经 Facade 的
 *   session-trace.test.ts 用例改由本文件直测模块（同一实现代码路径），并补充此前
 *   零覆盖的分支（Entry not found 基线失效、retry 全量重建等）。
 * - EventInterpreter 触发接线（A33 增量路径入口，原 session-trace.test.ts 随迁）：四类
 *   触发事件 → onTraceSync 回调（interpreter 是设计 §5 判定的不动健康样本，此处只守
 *   触发接线，不测 interpreter 内部）。
 *
 * mock 保真度（A31 mockFidelityNote 沿袭）：仅 mock RPC 传输边界——pi 的 get_entries 返回值
 * 来自本地 pi CLI 真实录制 fixture（__fixtures__/get-entries-*.json，录制脚本
 * scripts/record-get-entries-fixtures.mjs），文件读取走真实 infra 实现（readFirstJsonlLine /
 * readSessionEndMeta / readFileSync），不 mock pi 内部解析逻辑。
 *
 * 运行：cd packages/runtime && npx vitest run trace-sync
 */
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__')

/** 加载 RPC 录制 fixture（pi CLI 真实响应，含 meta 头 + response）。 */
function loadRecorded(name: string): { data: { entries: unknown[]; leafId: string | null } } {
  const raw = JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf-8')) as {
    response: { data: { entries: unknown[]; leafId: string | null } }
  }
  return raw.response
}

/** 读 fixture JSONL 首行 header 的 session id（scanSessions 假元数据要用真实 id 对上）。 */
function fixtureSessionId(name: string): string {
  const first = readFirstJsonlLine(join(FIXTURES, `${name}.jsonl`))
  if (!first) throw new Error(`fixture ${name}.jsonl has no first line`)
  return (JSON.parse(first) as { id: string }).id
}

/**
 * 假 ISessionStore：发现层（scanSessions）假，读取层（trace 三读）全部委托真实 infra
 * （readFirstJsonlLine / readFileSync / readSessionEndMeta）——保真度锚点：文件读取代码
 * 路径是生产实现，mock 只替换「在哪个目录找文件」。
 */
function makeSessionStore(metas: ScannedSessionMeta[]): ISessionStore {
  return {
    scanSessions: () => metas,
    invalidateScanCache: () => {},
    refreshAll: () => {},
    persistSessionEnd: () => {},
    persistPresetBinding: () => {},
    persistProjectBinding: () => {},
    persistAgentBinding: () => {},
    extractSessionOutcome: () => null,
    invalidateMetaCache: () => {},
    convertHistory: () => [],
    rebuildHistoryFromEntries: () => ({ messages: [], clientUuidMap: new Map(), orphanToolResults: [] }),
    parseSessionHeader: () => null,
    readSessionHeaderLine: (p: string) => readFirstJsonlLine(p),
    readSessionJsonlText: (p: string) => {
      try {
        return readFileSync(p, 'utf-8')
      } catch {
        return null
      }
    },
    readSessionEndMeta: (p: string) => readSessionEndMeta(p),
    // u4c（D5⑤）：ISessionStore 新增流式归一化成员（本文件不触达，no-op 满足类型）
    normalizeSessionFileStreaming: () => {},
    persistHandoffSidecar: () => {},
    trash: () => Promise.resolve(),
    // [session-store-layout-inversion D5] 目录级整树软删 port（本测试不触删除路径）
    trashDirectory: () => Promise.resolve(),
  }
}

function metaFor(name: string): ScannedSessionMeta {
  return {
    id: fixtureSessionId(name),
    filePath: join(FIXTURES, `${name}.jsonl`),
    cwd: '/tmp/trace-fixture',
    timestamp: '2026-08-20T00:00:00.000Z',
    name: null,
    lastModified: 0,
    size: 0,
    outcome: null,
    origin: { kind: 'direct' },
    originSource: 'meta',
  }
}

/** 最小 IManagedSessionView stub（TraceSync 只读 sessionFilePath / isGenerating / isCompacting）。 */
function makeSessionView(overrides: Partial<IManagedSessionView> = {}): IManagedSessionView {
  return {
    id: 'stub-sid',
    cwd: '/tmp',
    label: 'stub',
    modelId: 'm',
    createdAt: 0,
    lastActiveAt: 0,
    tokenCount: 0,
    inputTokens: 0,
    bashRunToken: undefined,
    ...overrides,
  }
}

/**
 * 构造 TraceSync 直测环境（G2：stub pm/client + 真实 MessageBus，不构造 Facade）。
 * active=false 时 pm.getClient 返回 undefined；sessionRecord 控制 getSession 返回的
 * busy 预检 / sessionFilePath 视图（undefined = sessions Map 无条目）。
 */
function makeEnv(opts: {
  metas?: ScannedSessionMeta[]
  active?: boolean
  sessionRecord?: IManagedSessionView
  /** Host Bridge 直发桩（system_prompt.get_current 桥接通道；注入后现取链走 bridge 优先） */
  callPiBridge?: IProcessManager['callPiBridge']
} = {}) {
  const client = {
    getEntries: vi.fn(async () => loadRecorded('get-entries-1-mixed-kinds')),
    prompt: vi.fn(async () => ({})),
  }
  const pm = {
    getClient: vi.fn(() => (opts.active === false ? undefined : (client as unknown as IPiEngine))),
    ...(opts.callPiBridge ? { callPiBridge: opts.callPiBridge } : {}),
  } as unknown as IProcessManager
  const bus = new MessageBus()
  const publishSpy = vi.spyOn(bus, 'publish')
  const traceSync = new TraceSync({
    pm,
    sessionStore: makeSessionStore(opts.metas ?? []),
    getSession: (sessionId: string) => (opts.sessionRecord ? { ...opts.sessionRecord, id: sessionId } : undefined),
    getMessageBus: () => bus,
  })
  return { traceSync, bus, publishSpy, client, pm }
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.useRealTimers()
})

// ── 纯函数（原 session-trace.test.ts 随迁）──

describe('纯函数：buildTraceSnapshotFromFile（路径 B 文件直读）', () => {
  it('损坏行容错：占位保留行号与原文，不静默丢失（design §3.1 失败路径）', () => {
    const store = makeSessionStore([metaFor('get-entries-1-mixed-kinds')])
    const snapshot = buildTraceSnapshotFromFile('a32-file-malformed', join(FIXTURES, 'file-path-malformed.jsonl'), store)
    expect(snapshot.malformed).toEqual([
      { lineNumber: 3, raw: 'this line is not json at all' },
      { lineNumber: 5, raw: '{"broken": ' },
    ])
  })

  it('JSONL + sidecar 合并：header 提取、entries 按文件行序、sessionEnd 来自 .meta.json', () => {
    const store = makeSessionStore([])
    const snapshot = buildTraceSnapshotFromFile('a32-file-malformed', join(FIXTURES, 'file-path-malformed.jsonl'), store)
    expect(snapshot.source).toBe('file')
    expect(snapshot.header?.id).toBe('a32-file-malformed')
    // 损坏行不进 entries（占位归 malformed），无 id 的 session_info 保留（真实文件侧支形态）
    expect(snapshot.entries.map((e) => (e as { type: string; id?: string }).type)).toEqual(['message', 'model_change', 'session_info'])
    expect(snapshot.sessionEnd).toEqual({ type: 'session_end', outcome: 'done', timestamp: '2026-08-20T01:00:00.000Z' })
    // 文件路径无 leaf 概念
    expect(snapshot.leafId).toBeUndefined()
  })

  it('路径未知（filePath=null）→ empty 空态，不读文件不抛错', () => {
    const snapshot = buildTraceSnapshotFromFile('sid-no-path', null, makeSessionStore([]))
    expect(snapshot).toEqual({ sessionId: 'sid-no-path', source: 'empty', entries: [], malformed: [] })
  })
})

// ── 纯函数：parseTraceHeaderLine（fork header parentSession 两形态透传，u-S4 补覆盖）──

describe('纯函数：parseTraceHeaderLine（header 首行 → SessionTraceHeaderPayload 纯透传）', () => {
  it('fork header：parentSession / forkEntryId 原样透传（真实录制首行，零改写零筛选）', () => {
    // fixture 首行是 pi 真实录制的 fork 产物 header（含血缘指针 parentSession/forkEntryId）；
    // 透传 = 解析结果与 JSON.parse 逐字段一致——TraceSync 不筛选/不改写 fork 血缘字段
    //（SessionTraceSnapshot.header 契约：parentSession 两形态原样透传）。
    const line = readFirstJsonlLine(join(FIXTURES, 'get-entries-3-fork-header.jsonl'))
    expect(line).toBeDefined()
    const header = parseTraceHeaderLine(line)
    expect(header).toEqual(JSON.parse(line as string))
    expect(header?.parentSession).toBe('s-fork-src')
    expect(header?.forkEntryId).toBe('a1')
  })

  it('普通 header（非 fork 产物）：无 parentSession / forkEntryId → 缺省透传，不注入字段', () => {
    const raw = { type: 'session', version: 3, id: 'plain-sid', timestamp: '2026-08-20T00:00:00.000Z', cwd: '/tmp' }
    const header = parseTraceHeaderLine(JSON.stringify(raw))
    expect(header).toEqual(raw)
    expect(header?.parentSession).toBeUndefined()
    expect('parentSession' in (header ?? {})).toBe(false)
    expect('forkEntryId' in (header ?? {})).toBe(false)
  })
})

// ── getTraceEntries 编排（全量拉取混合路由）──

describe('getTraceEntries 编排（RPC → 文件降级 → empty 混合路由）', () => {
  it('活跃路径 RPC：entries/leafId 来自 pi 录制响应 + header 由文件首行补读（getEntries 不含 header）+ malformed 补齐', async () => {
    const recorded = loadRecorded('get-entries-1-mixed-kinds')
    const { traceSync, client } = makeEnv({ metas: [metaFor('get-entries-1-mixed-kinds')], active: true })
    const sid = fixtureSessionId('get-entries-1-mixed-kinds')

    const snapshot = await traceSync.getTraceEntries(sid)

    expect(client.getEntries).toHaveBeenCalledWith() // 全量拉取（无 since）
    expect(snapshot.source).toBe('rpc')
    expect(snapshot.entries).toEqual(recorded.data.entries)
    expect(snapshot.leafId).toBe(recorded.data.leafId)
    expect(snapshot.header).toBeDefined()
    expect(snapshot.header?.id).toBe(sid)
    // fixture 无坏行 → malformed 空（RPC 路径补齐机制见下例）
    expect(snapshot.malformed).toEqual([])
  })

  it('RPC 路径补齐文件坏行（G1 损坏行占位可见）：pi get_entries 静默跳过的坏行由文件解析占位', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'trace-rpc-malformed-'))
    const sid = 'rpc-tail-malformed-session'
    const okEntries = [
      { type: 'message', id: 'm1', parentId: null, message: { role: 'user', content: 'hello' } },
      { type: 'session_info', name: 'repro' },
    ]
    writeFileSync(
      join(tmp, 's.jsonl'),
      `${JSON.stringify({ type: 'session', version: 3, id: sid, cwd: tmp })}\n${JSON.stringify(okEntries[0])}\n${JSON.stringify(okEntries[1])}\n{invalid json!!!\n`,
    )
    const { traceSync, client } = makeEnv({
      metas: [{ ...metaFor('get-entries-1-mixed-kinds'), id: sid, filePath: join(tmp, 's.jsonl') }],
      active: true,
    })
    client.getEntries.mockResolvedValue({ data: { entries: okEntries, leafId: 'm1' } })

    const snapshot = await traceSync.getTraceEntries(sid)

    expect(snapshot.source).toBe('rpc')
    // entries 仍是 RPC 权威解析（pi 语义：跳坏行）
    expect(snapshot.entries).toEqual(okEntries)
    // 坏行由文件直读补齐（行号锚点供 renderer 归并穿插）
    expect(snapshot.malformed).toEqual([{ lineNumber: 4, raw: '{invalid json!!!' }])
  })

  it('RPC 失败（pi 进程异常）降级路径 B 文件直读（design §3.1 失败路径：source=file）', async () => {
    const { traceSync, client } = makeEnv({ metas: [metaFor('get-entries-1-mixed-kinds')], active: true })
    client.getEntries.mockRejectedValue(new Error('pi process dead'))
    const sid = fixtureSessionId('get-entries-1-mixed-kinds')

    const snapshot = await traceSync.getTraceEntries(sid)
    expect(snapshot.source).toBe('file')
    // 文件直读 entries 与录制 RPC entries 逐条一致（parity 前提，A24 全量断言见 trace-parity.test.ts）
    const recorded = loadRecorded('get-entries-1-mixed-kinds')
    expect(snapshot.entries).toEqual(recorded.data.entries)
  })

  it('非活跃 + 未落盘 → source=empty 空态，不抛不创建文件', async () => {
    // 场景 1：扫描不到该 session（全新 session，文件从未存在）
    const env1 = makeEnv({ metas: [], active: false })
    const s1 = await env1.traceSync.getTraceEntries('never-flushed-sid')
    expect(s1.source).toBe('empty')
    expect(s1.entries).toEqual([])

    // 场景 2：扫描到路径但文件不存在（延迟写入窗口：scanner 元数据 vs 实际落盘竞态）
    const env2 = makeEnv({
      metas: [{ ...metaFor('get-entries-1-mixed-kinds'), id: 'pending-flush', filePath: '/nonexistent/dir/pending.jsonl' }],
      active: false,
    })
    const s2 = await env2.traceSync.getTraceEntries('pending-flush')
    expect(s2.source).toBe('empty')
    expect(s2.entries).toEqual([])
    expect(s2.header).toBeUndefined()
  })

  it('活跃 session 文件路径优先内存 sessionFilePath（getSession 视图，免扫描）', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'trace-mem-path-'))
    const sid = 'mem-path-session'
    writeFileSync(join(tmp, 's.jsonl'), `${JSON.stringify({ type: 'session', version: 3, id: sid, cwd: tmp })}\n${JSON.stringify({ type: 'message', id: 'm1', parentId: null, message: { role: 'user', content: 'hi' } })}\n`)
    // metas 为空（scanSessions 扫不到）——路径只能来自 getSession 视图的 sessionFilePath
    const { traceSync, client } = makeEnv({
      metas: [],
      active: true,
      sessionRecord: makeSessionView({ id: sid, sessionFilePath: join(tmp, 's.jsonl') }),
    })
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: null } })

    const snapshot = await traceSync.getTraceEntries(sid)
    expect(snapshot.source).toBe('rpc')
    expect(snapshot.filePath).toBe(join(tmp, 's.jsonl'))
    expect(snapshot.header?.id).toBe(sid)
  })
})

// ── syncTraceEntries 编排（增量路径）──

describe('syncTraceEntries 编排（触发 → get_entries(since) → traceEntryAppended 广播）', () => {
  it('基线 + delta → 广播 session.traceEntryAppended（含 sessionId + delta + 新 leafId）+ 基线滚动（下次 since 用新 leaf）', async () => {
    const recorded = loadRecorded('get-entries-1-mixed-kinds')
    const { traceSync, publishSpy, client } = makeEnv({ metas: [metaFor('get-entries-1-mixed-kinds')], active: true })
    const sid = fixtureSessionId('get-entries-1-mixed-kinds')

    // 打开 trace 视图（建立 since 基线）
    await traceSync.getTraceEntries(sid)
    publishSpy.mockClear()

    const deltaEntry = { type: 'message', id: 'delta-1', parentId: recorded.data.leafId, message: { role: 'assistant', content: 'new' } }
    client.getEntries.mockImplementation(async (since?: string) => {
      if (since === undefined) return recorded
      if (since === recorded.data.leafId) return { data: { entries: [deltaEntry], leafId: 'delta-1' } }
      return { data: { entries: [], leafId: 'delta-1' } }
    })
    await traceSync.syncTraceEntries(sid, 'message_end')

    expect(publishSpy).toHaveBeenCalledTimes(1)
    const [pubSid, msg] = publishSpy.mock.calls[0] as [string, ServerMessage]
    expect(pubSid).toBe(sid)
    expect(msg.type).toBe('session.traceEntryAppended')
    // 规则 7：增量推送必带 sessionId
    expect((msg.payload as { sessionId?: string }).sessionId).toBe(sid)
    expect((msg.payload as { entries: unknown[] }).entries).toEqual([deltaEntry])
    expect((msg.payload as { leafId: string }).leafId).toBe('delta-1')
    // since 用的是基线 leafId（非 undefined 全量）
    expect(client.getEntries).toHaveBeenLastCalledWith(recorded.data.leafId)

    // 基线滚动：下次触发用新 leafId；空 delta 不广播（追赶式拉取的正常稳态）
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'delta-1' } })
    await traceSync.syncTraceEntries(sid, 'agent_settled')
    expect(client.getEntries).toHaveBeenLastCalledWith('delta-1')
    expect(publishSpy).toHaveBeenCalledTimes(1)
  })

  it('无基线（trace 视图未打开过）→ 增量路径 no-op，不发 RPC 不广播', async () => {
    const { traceSync, publishSpy, client } = makeEnv({ metas: [metaFor('get-entries-1-mixed-kinds')], active: true })
    await traceSync.syncTraceEntries(fixtureSessionId('get-entries-1-mixed-kinds'), 'message_end')
    expect(client.getEntries).not.toHaveBeenCalled()
    expect(publishSpy).not.toHaveBeenCalled()
  })

  it('空 session 基线哨兵（review round1 MUST_FIX）：leafId=null 也建立基线——sync 无参全量拉不抛错；首条 entry 后 sync 全量拉并广播 + 基线推进真实 leaf', async () => {
    const { traceSync, publishSpy, client } = makeEnv({ active: true })
    const sid = 'empty-baseline-session'

    // 打开 trace 视图：空 session（无落盘文件、无 entry），pi 返回 leafId=null
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: null } })
    const snapshot = await traceSync.getTraceEntries(sid)
    expect(snapshot.source).toBe('rpc')
    expect(snapshot.leafId).toBeNull()

    // 空 session 的 sync：'' 哨兵基线 → 无参全量拉（'' 不下传 pi 当 since），delta 空 =
    // 正常稳态——不抛错、不广播
    client.getEntries.mockClear()
    await traceSync.syncTraceEntries(sid, 'message_end')
    expect(client.getEntries).toHaveBeenCalledTimes(1)
    expect(client.getEntries).toHaveBeenLastCalledWith()
    expect(publishSpy).not.toHaveBeenCalled()

    // session 写入首条 entry 后：sync 无参全量拉 → delta 即全部 entry → 广播 + 基线推进
    const firstEntry = { type: 'message', id: 'first-1', parentId: null, message: { role: 'user', content: 'hello' } }
    client.getEntries.mockImplementation(async (since?: string) => {
      if (since === undefined) return { data: { entries: [firstEntry], leafId: 'first-1' } }
      return { data: { entries: [], leafId: 'first-1' } }
    })
    await traceSync.syncTraceEntries(sid, 'message_end')
    expect(publishSpy).toHaveBeenCalledTimes(1)
    const [pubSid, msg] = publishSpy.mock.calls[0] as [string, ServerMessage]
    expect(pubSid).toBe(sid)
    expect(msg.type).toBe('session.traceEntryAppended')
    // 规则 7：增量推送必带 sessionId；delta = 全部 entry（消费端按 entry.id 去重）
    expect((msg.payload as { sessionId?: string }).sessionId).toBe(sid)
    expect((msg.payload as { entries: unknown[] }).entries).toEqual([firstEntry])
    expect((msg.payload as { leafId: string }).leafId).toBe('first-1')

    // 基线已推进为真实 leaf：下次触发走 since 增量（不再无参全量）
    await traceSync.syncTraceEntries(sid, 'agent_settled')
    expect(client.getEntries).toHaveBeenLastCalledWith('first-1')
    expect(publishSpy).toHaveBeenCalledTimes(1) // 空 delta 不重复广播
  })

  it('burst 合并：连发两个触发 → 串行链第二次 since 已是新 leaf → 空 delta 只广播一次', async () => {
    const recorded = loadRecorded('get-entries-1-mixed-kinds')
    const { traceSync, publishSpy, client } = makeEnv({ metas: [metaFor('get-entries-1-mixed-kinds')], active: true })
    const sid = fixtureSessionId('get-entries-1-mixed-kinds')
    await traceSync.getTraceEntries(sid)
    publishSpy.mockClear()

    const deltaEntry = { type: 'message', id: 'd-1', parentId: recorded.data.leafId, message: { role: 'assistant', content: 'x' } }
    client.getEntries.mockImplementation(async (since?: string) => {
      if (since === undefined) return recorded
      if (since === recorded.data.leafId) return { data: { entries: [deltaEntry], leafId: 'd-1' } }
      return { data: { entries: [], leafId: 'd-1' } }
    })
    // message_end 与 agent_settled 几乎同时到达（pi 常态时序）：返回的链尾 promise 覆盖前段 + 本段
    void traceSync.syncTraceEntries(sid, 'message_end')
    await traceSync.syncTraceEntries(sid, 'agent_settled')

    expect(client.getEntries).toHaveBeenCalledTimes(3) // 1 全量 + 2 增量
    expect(publishSpy).toHaveBeenCalledTimes(1) // 第二次空 delta 不重复广播
  })

  it('基线失效（Entry not found，缓存跨 pi 进程存活）→ 清基线 + 不广播（下次 getTraceEntries 重建）', async () => {
    const { traceSync, publishSpy, client } = makeEnv({ active: true })
    const sid = 'stale-baseline-session'

    // 建立基线
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'leaf-old' } })
    await traceSync.getTraceEntries(sid)
    publishSpy.mockClear()

    // pi 重启后 since 指向的 entry 不在新进程集合 → Entry not found
    client.getEntries.mockImplementation(async (since?: string) => {
      if (since === undefined) return { data: { entries: [], leafId: 'leaf-new' } }
      throw new Error(`Entry not found: ${since}`)
    })
    await traceSync.syncTraceEntries(sid, 'message_end')
    // 不广播错序数据；基线已清 → 后续 sync no-op（无 RPC）
    expect(publishSpy).not.toHaveBeenCalled()
    client.getEntries.mockClear()
    await traceSync.syncTraceEntries(sid, 'agent_settled')
    expect(client.getEntries).not.toHaveBeenCalled()
  })

  it('session 无活跃 client（进程退出窗口）→ no-op 不抛错（文件路径无 leaf 概念）', async () => {
    const { traceSync, client } = makeEnv({ active: false })
    // 先经活跃环境建基线不可行——本用例验证有基线但 client 消失：直接换 pm 状态
    const recorded = loadRecorded('get-entries-1-mixed-kinds')
    const client2 = { getEntries: vi.fn(async () => recorded) }
    const pmLive = { getClient: vi.fn(() => client2 as unknown as IPiEngine) } as unknown as IProcessManager
    const bus = new MessageBus()
    const sync = new TraceSync({
      pm: pmLive,
      sessionStore: makeSessionStore([]),
      getSession: () => undefined,
      getMessageBus: () => bus,
    })
    await sync.getTraceEntries('sid-dying')
    pmLive.getClient = vi.fn(() => undefined)
    await sync.syncTraceEntries('sid-dying', 'message_end')
    expect(client2.getEntries).toHaveBeenCalledTimes(1) // 只有建基线的全量拉
    void client
  })
})

// ── fetchCurrentSystemPrompt 编排（现取单次拉取）──

describe('fetchCurrentSystemPrompt 编排（常驻扩展现取通道）', () => {
  const SID = 'sid-fetch-prompt'

  /** 现取命令产出的 custom entry（常驻扩展 handler 写入形态）。 */
  function currentPromptEntry(fullText: string): { type: string; id: string; customType: string; data: Record<string, unknown> } {
    return {
      type: 'custom',
      id: 'csp1',
      customType: 'taiji:current-system-prompt',
      data: { fullText, charCount: fullText.length, fetchedAt: '2026-08-20T10:00:00.000Z' },
    }
  }

  /** getEntries 按调用序分流：全量（无参，建基线 leaf0），since=leaf0 命中现取 entry。 */
  function mockPromptFlow(client: { getEntries: ReturnType<typeof vi.fn> }) {
    client.getEntries.mockImplementation(async (since?: string) => {
      if (since === undefined) {
        return { data: { entries: [{ type: 'message', id: 'e0', message: { role: 'user', content: 'q' } }], leafId: 'leaf0' } }
      }
      if (since === 'leaf0') {
        return { data: { entries: [currentPromptEntry('PROMPT-BODY')], leafId: 'leaf1' } }
      }
      return { data: { entries: [], leafId: since } }
    })
  }

  it('非活跃 session（无 pi 进程）→ throw code=session_not_active', async () => {
    const { traceSync } = makeEnv({ active: false })
    await expect(traceSync.fetchCurrentSystemPrompt(SID)).rejects.toMatchObject({ code: 'session_not_active' })
  })

  it('busy 预检：turn generating → throw code=session_busy（命令会排队，预检拒绝更诚实）', async () => {
    const { traceSync } = makeEnv({ active: true, sessionRecord: makeSessionView({ occupancy: { turn: 'generating', compacting: false, bash: false, handingOff: false } }) })
    await expect(traceSync.fetchCurrentSystemPrompt(SID)).rejects.toMatchObject({ code: 'session_busy' })
  })

  it('busy 预检：compacting → 同拒（sendPrompt 预检互斥口径）', async () => {
    const { traceSync } = makeEnv({ active: true, sessionRecord: makeSessionView({ occupancy: { turn: 'idle', compacting: true, bash: false, handingOff: false } }) })
    await expect(traceSync.fetchCurrentSystemPrompt(SID)).rejects.toMatchObject({ code: 'session_busy' })
  })

  it('成功路径：发命令 → ensurePromptBaseline 全量建基线 → 单次 since 拉取命中 custom entry → 返回值 + 运行日志增量广播 + 基线滚动', async () => {
    const { traceSync, client, publishSpy } = makeEnv({ active: true })
    mockPromptFlow(client)

    const result = await traceSync.fetchCurrentSystemPrompt(SID)

    // 命令发出（双下划线内部命令，不经 LLM）
    expect(client.prompt).toHaveBeenCalledWith('/__taiji_get_system_prompt__')
    // 增量拉取以全量建的基线为 since；基线滚动（后续 trace 增量从 leaf1 起）
    expect(client.getEntries).toHaveBeenCalledWith('leaf0')
    // 返回值 = entry data 提取
    expect(result).toEqual({
      sessionId: SID,
      fullText: 'PROMPT-BODY',
      charCount: 11,
      fetchedAt: '2026-08-20T10:00:00.000Z',
    })
    // 运行日志增量：traceEntryAppended 广播（含 sessionId，规则 7）带现取 entry
    const push = publishSpy.mock.calls.find(([, m]) => (m as ServerMessage).type === 'session.traceEntryAppended')
    expect(push).toBeDefined()
    const payload = (push?.[1] as { payload: { sessionId: string; entries: unknown[]; leafId: string | null } }).payload
    expect(payload.sessionId).toBe(SID)
    expect(payload.leafId).toBe('leaf1')
    expect((payload.entries[0] as { customType?: string }).customType).toBe('taiji:current-system-prompt')
  })

  it('ensurePromptBaseline 缓存命中：trace 视图已建基线时不再全量拉（现取是用户显式动作，免重复 RPC）', async () => {
    const { traceSync, client } = makeEnv({ active: true })
    // 打开 trace 视图建基线（leaf0）
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'leaf0' } })
    await traceSync.getTraceEntries(SID)
    client.getEntries.mockClear()
    mockPromptFlow(client)

    await traceSync.fetchCurrentSystemPrompt(SID)

    // 全部 getEntries 调用都带 since=leaf0（无全量拉）——calls 元组形状按运行时实参断言
    const calls = client.getEntries.mock.calls as unknown as [string | undefined][]
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) {
      expect(call[0]).toBe('leaf0')
    }
  })

  it('基线跨 pi 进程失效（Entry not found）→ retry：清缓存基线后全量重建拉一次命中', async () => {
    const { traceSync, client, publishSpy } = makeEnv({ active: true })
    // 建立旧基线
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'leaf-stale' } })
    await traceSync.getTraceEntries(SID)

    // pi 重启：since=leaf-stale 抛 Entry not found；retry 后全量（无参）返回带现取 entry 的集合
    client.getEntries.mockImplementation(async (since?: string) => {
      if (since === 'leaf-stale') throw new Error('Entry not found: leaf-stale')
      if (since === undefined) {
        return { data: { entries: [currentPromptEntry('RETRY-BODY')], leafId: 'leaf-fresh' } }
      }
      return { data: { entries: [], leafId: 'leaf-fresh' } }
    })

    const result = await traceSync.fetchCurrentSystemPrompt(SID)

    expect(result.fullText).toBe('RETRY-BODY')
    expect(client.getEntries).toHaveBeenCalledWith('leaf-stale')
    expect(client.getEntries).toHaveBeenCalledWith()
    // 命中广播（全量 delta 含现取 entry）
    const push = publishSpy.mock.calls.find(([, m]) => (m as ServerMessage).type === 'session.traceEntryAppended')
    expect((push?.[1] as { payload: { leafId: string | null } }).payload.leafId).toBe('leaf-fresh')
  })

  it('命令后单次拉取未命中（命令未产出 entry）→ warn + throw code=fetch_current_prompt_failed', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { traceSync, client } = makeEnv({ active: true })
    // 增量恒空（命令未产出）
    client.getEntries.mockImplementation(async (since?: string) =>
      since === undefined
        ? { data: { entries: [], leafId: 'leaf0' } }
        : { data: { entries: [], leafId: 'leaf0' } })
    await expect(traceSync.fetchCurrentSystemPrompt(SID)).rejects.toMatchObject({ code: 'fetch_current_prompt_failed' })
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('entry not found after command'))
    warnSpy.mockRestore()
  })
})

// ── onSessionDisposed（销毁清理）──

// ======================================================================
// 增量覆盖补强（Gate-1.6）：fetchCurrentSystemPrompt 的 Host Bridge 直发通道
// （MF-7：bridge 命中免命令往返；bridge 失败降级 legacy 命令链）
// ======================================================================

describe('fetchCurrentSystemPrompt Host Bridge 直发（system_prompt.get_current）', () => {
  const SID = 'sid-fetch-prompt'

  it('bridge ok:true → 现取应答直取桥接值（fullText/charCount 收窄），零命令往返零 getEntries', async () => {
    const { traceSync, client, pm } = makeEnv({
      active: true,
      callPiBridge: vi.fn(async () => ({ ok: true as const, value: { fullText: 'BRIDGE-PROMPT', charCount: 13 } })),
    })
    const bridgeSpy = pm.callPiBridge as ReturnType<typeof vi.fn>
    const result = await traceSync.fetchCurrentSystemPrompt(SID)
    expect(bridgeSpy).toHaveBeenCalledWith(SID, 'system_prompt.get_current', {})
    expect(result).toMatchObject({ sessionId: SID, fullText: 'BRIDGE-PROMPT', charCount: 13 })
    // bridge 命中：命令链（prompt）与基线拉取（getEntries）都不触发
    expect(client.prompt).not.toHaveBeenCalled()
    expect(client.getEntries).not.toHaveBeenCalled()
  })

  it('bridge value 形状不符（fullText 非字符串）→ 回退 legacy 命令链（不虚构桥接值）', async () => {
    const { traceSync, client, pm } = makeEnv({
      active: true,
      callPiBridge: vi.fn(async () => ({ ok: true as const, value: { fullText: 42 } })),
    })
    const bridgeSpy = pm.callPiBridge as ReturnType<typeof vi.fn>
    // legacy 链走通：全量建基线 → since 增量命中现取 entry（与命令链生产形态一致）
    ;(client.getEntries as ReturnType<typeof vi.fn>).mockImplementation(async (since?: string) => {
      if (since === undefined) {
        return { data: { entries: [{ type: 'message', id: 'e0', message: { role: 'user', content: 'q' } }], leafId: 'leaf0' } }
      }
      return { data: { entries: [{ type: 'custom', id: 'csp1', customType: 'taiji:current-system-prompt', data: { fullText: 'LEGACY-PROMPT', charCount: 12, fetchedAt: '2026-08-20T10:00:00.000Z' } }], leafId: 'leaf1' } }
    })
    const result = await traceSync.fetchCurrentSystemPrompt(SID)
    expect(bridgeSpy).toHaveBeenCalledTimes(1)
    // legacy 链可观察事实：现取命令已发出，结果来自命令链的现取 entry（非桥接值）
    expect(client.prompt).toHaveBeenCalledWith('/__taiji_get_system_prompt__')
    expect(result).toMatchObject({ sessionId: SID, fullText: 'LEGACY-PROMPT', charCount: 12 })
  })

  it('bridge 抛错（端口在但通道失败）→ callBridgeSystemPrompt 吞错降级 legacy（不向调用方上抛）', async () => {
    const { traceSync, client, pm } = makeEnv({
      active: true,
      callPiBridge: vi.fn(async () => {
        throw new Error('bridge socket gone')
      }),
    })
    const bridgeSpy = pm.callPiBridge as ReturnType<typeof vi.fn>
    ;(client.getEntries as ReturnType<typeof vi.fn>).mockImplementation(async (since?: string) => {
      if (since === undefined) {
        return { data: { entries: [{ type: 'message', id: 'e0', message: { role: 'user', content: 'q' } }], leafId: 'leaf0' } }
      }
      return { data: { entries: [{ type: 'custom', id: 'csp1', customType: 'taiji:current-system-prompt', data: { fullText: 'AFTER-BRIDGE-FAIL', charCount: 17, fetchedAt: '2026-08-20T10:00:00.000Z' } }], leafId: 'leaf1' } }
    })
    const result = await traceSync.fetchCurrentSystemPrompt(SID)
    expect(bridgeSpy).toHaveBeenCalledTimes(1)
    expect(client.prompt).toHaveBeenCalledWith('/__taiji_get_system_prompt__')
    expect(result).toMatchObject({ sessionId: SID, fullText: 'AFTER-BRIDGE-FAIL' })
  })
})

describe('onSessionDisposed（Facade removeSessionEntry 第 12 步直调）', () => {
  it('清基线与串行链：dispose 后 sync no-op（不发 RPC）', async () => {
    const { traceSync, client } = makeEnv({ active: true })
    const sid = 'sid-disposed'
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'leaf0' } })
    await traceSync.getTraceEntries(sid) // 建基线

    traceSync.onSessionDisposed(sid)
    client.getEntries.mockClear()

    await traceSync.syncTraceEntries(sid, 'message_end')
    expect(client.getEntries).not.toHaveBeenCalled() // 基线已清 → no-op
  })

  it('其他 session 的基线不受影响（per-session 隔离）', async () => {
    const { traceSync, client, publishSpy } = makeEnv({ active: true })
    const sidA = 'sid-a'
    const sidB = 'sid-b'
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'leaf0' } })
    await traceSync.getTraceEntries(sidA)
    await traceSync.getTraceEntries(sidB)

    traceSync.onSessionDisposed(sidA)
    client.getEntries.mockClear()
    client.getEntries.mockImplementation(async (since?: string) => {
      if (since === undefined) return { data: { entries: [], leafId: 'leaf0' } }
      return { data: { entries: [{ type: 'message', id: 'b-1' }], leafId: 'b-1' } }
    })

    await traceSync.syncTraceEntries(sidB, 'message_end')
    expect(client.getEntries).toHaveBeenCalledWith('leaf0')
    expect(publishSpy).toHaveBeenCalledTimes(1)
  })
})

// ── EventInterpreter 触发接线（A33 增量路径入口，原 session-trace.test.ts 随迁）──

describe('EventInterpreter 触发接线（A33：四类触发事件 → onTraceSync）', () => {
  it('EventInterpreter：message_end / agent_settled / entry_appended 三类触发事件 → onTraceSync(trigger)', () => {
    const onTraceSync = vi.fn()
    const send = vi.fn()
    const interpreter = new EventInterpreter('s-trig', { send, onTraceSync })

    for (const trigger of ['message_end', 'agent_settled', 'entry_appended'] as const) {
      interpreter.interpret([{ kind: 'trace-trigger', trigger }])
    }
    expect(onTraceSync).toHaveBeenCalledTimes(3)
    expect(onTraceSync).toHaveBeenNthCalledWith(1, 's-trig', 'message_end')
    expect(onTraceSync).toHaveBeenNthCalledWith(2, 's-trig', 'agent_settled')
    expect(onTraceSync).toHaveBeenNthCalledWith(3, 's-trig', 'entry_appended')
  })

  it('EventInterpreter：compaction_end（第四类触发）→ onTraceSync(compaction_end)', () => {
    const onTraceSync = vi.fn()
    const interpreter = new EventInterpreter('s-comp', { send: vi.fn(), onTraceSync })
    interpreter.interpret([{ kind: 'compaction-end', reason: 'manual', aborted: false }])
    expect(onTraceSync).toHaveBeenCalledWith('s-comp', 'compaction_end')
  })
})
})

describe('trace-sync-oversize', () => {
/**
 * D5④ trace-sync oversize 降级态测试（u4c-read-paths，crash-resilience §3.3 D5④ +
 * 错误规格表「历史文件超 32MB」行）。
 *
 * 必测断言（impl-plan u4c 验收）：
 * - buildTraceSnapshotFromFile 遇 oversize 标记 → source='oversize' 降级快照：
 *   oversizeMessage 文案含体积（MB）与源文件**绝对路径**，entries/malformed 恒空，
 *   与 source='empty'（文件缺失空态）显式区分（设计明令不混淆）
 * - getTraceEntries RPC 路径遇 oversize：权威 entries 照常返回（RPC 通路不受文件预算
 *   影响），malformed 补齐降级为空数组（不为增强项绕过读取预算）
 * - 既有契约回归：文本 null → 'empty'、正常文本 → 'file'
 *
 * store 用窄 stub（本文件只消费 readSessionJsonlText / readSessionEndMeta /
 * readSessionHeaderLine / scanSessions 四读，oversize 形态的真文件行为由
 * session-store-oversize.test.ts 覆盖）。
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/trace-sync-oversize.test.ts
 */
/** 窄 store stub：三读可注入（未注入的方法返回空值，本文件不消费）。 */
function makeStore(overrides: Partial<Pick<ISessionStore, 'readSessionJsonlText' | 'readSessionEndMeta' | 'readSessionHeaderLine' | 'scanSessions'>>): ISessionStore {
  return {
    scanSessions: () => [],
    invalidateScanCache: () => {},
    refreshAll: () => {},
    persistSessionEnd: () => {},
    persistPresetBinding: () => {},
    persistProjectBinding: () => {},
    persistAgentBinding: () => {},
    extractSessionOutcome: () => null,
    invalidateMetaCache: () => {},
    convertHistory: () => [],
    rebuildHistoryFromEntries: () => ({ messages: [], clientUuidMap: new Map(), orphanToolResults: [] }),
    parseSessionHeader: () => null,
    readSessionHeaderLine: () => null,
    readSessionJsonlText: () => null,
    readSessionEndMeta: () => null,
    // u4c（D5⑤）：ISessionStore 新增流式归一化成员（本文件不触达，no-op 满足类型）
    normalizeSessionFileStreaming: () => {},
    persistHandoffSidecar: () => {},
    trash: () => Promise.resolve(),
    // [session-store-layout-inversion D5] 目录级整树软删 port（本测试不触删除路径）
    trashDirectory: () => Promise.resolve(),
    ...overrides,
  }
}

describe('D5④ buildTraceSnapshotFromFile oversize 降级态', () => {
  it('oversize 标记 → source=oversize + 文案含体积与绝对路径 + entries 恒空（非空态混淆）', () => {
    const filePath = join('/tmp', 'trace-oversize-fixture', '20260909_abc_session.jsonl')
    const bytes = READ_PRECHECK_MAX_BYTES + 4096
    const store = makeStore({ readSessionJsonlText: () => ({ oversize: true, bytes, maxBytes: READ_PRECHECK_MAX_BYTES }) })

    const snap = buildTraceSnapshotFromFile('sid-1', filePath, store)

    expect(snap.source).toBe('oversize')
    expect(snap.entries).toEqual([])
    expect(snap.malformed).toEqual([])
    expect(snap.filePath).toBe(filePath)
    expect(snap.oversizeMessage).toBeDefined()
    // 文案规格（crash-resilience D5④ 定版）：体积 MB + 源文件绝对路径
    expect(snap.oversizeMessage).toContain(`${(bytes / (1024 * 1024)).toFixed(1)} MB`)
    expect(snap.oversizeMessage).toContain(filePath)
  })

  it('文本 null → source=empty（既有空态契约回归；与 oversize 显式区分）', () => {
    const store = makeStore({ readSessionJsonlText: () => null })

    const snap = buildTraceSnapshotFromFile('sid-1', join('/tmp', 'x.jsonl'), store)

    expect(snap.source).toBe('empty')
    expect('oversizeMessage' in snap).toBe(false)
  })

  it('正常文本 → source=file（既有契约回归）', () => {
    const store = makeStore({
      readSessionJsonlText: () => '{"type":"session","id":"s1"}\n{"type":"assistant","id":"e1"}\n',
    })

    const snap = buildTraceSnapshotFromFile('sid-1', join('/tmp', 'ok.jsonl'), store)

    expect(snap.source).toBe('file')
    expect(snap.entries).toHaveLength(1)
    expect('oversizeMessage' in snap).toBe(false)
  })
})

describe('D5④ getTraceEntries RPC 路径遇 oversize 文件', () => {
  it('权威 entries 照常返回，malformed 补齐降级空数组（不绕过读取预算）', async () => {
    const filePath = '/tmp/rpc-oversize/big.jsonl'
    const entries = [{ type: 'assistant', id: 'e1' }]
    const client = { getEntries: async () => ({ data: { entries, leafId: 'e1' } }) }
    const pm = { getClient: () => client, destroySession: async () => {} } as unknown as IProcessManager
    const store = makeStore({
      scanSessions: () => [{ id: 'sid-1', filePath, cwd: '/tmp', timestamp: '', name: null, lastModified: 0, size: 0, outcome: null, origin: { kind: 'direct' }, originSource: 'meta' }],
      readSessionHeaderLine: () => '{"type":"session","id":"s1"}',
      readSessionJsonlText: () => ({ oversize: true, bytes: READ_PRECHECK_MAX_BYTES + 1, maxBytes: READ_PRECHECK_MAX_BYTES }),
    })
    const sync = new TraceSync({
      pm,
      sessionStore: store,
      getSession: (): IManagedSessionView | undefined => undefined,
      getMessageBus: () => null,
    })

    const snap = await sync.getTraceEntries('sid-1')

    expect(snap.source).toBe('rpc')
    expect(snap.entries).toEqual(entries) // RPC 权威通路不受文件预算影响
    expect(snap.malformed).toEqual([]) // oversize 下 malformed 补齐降级
  })
})
})

// ======================================================================
// ← src/services/session/__tests__/occupancy-checkpoint-edge.test.ts
// ======================================================================

describe('occupancy-checkpoint-edge', () => {
  const HOUR = 3_600_000
  /** 受控时钟基准（attach 时刻）。 */
  const T0 = 1_700_000_000_000
  /** occupancy 翻转边沿时刻（Date.now() 经 fake timers 钉在此值）。 */
  const T1 = T0 + 10_000

  const createdDirs: string[] = []
  let runDir: string
  let store: RuntimeCheckpointStore

  beforeEach(() => {
    vi.useFakeTimers({ now: T0 })
    runDir = mkdtempSync(join(tmpdir(), 'occupancy-checkpoint-edge-'))
    createdDirs.push(runDir)
    const events: CrashRunLogEvent[] = []
    const runLog: CrashLogWriter = { append: (e) => { events.push(e) } }
    store = initRuntimeCheckpointStore({ dir: runDir, now: () => T0, runLog })
    // 跨用例隔离：清内存清单 + 删磁盘主文件（reset 不动磁盘——磁盘残留会让 read() 读到上一用例清单）
    store.reset()
    rmSync(join(runDir, CHECKPOINT_FILENAME), { force: true })
  })

  afterEach(() => {
    store.reset()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  afterAll(() => {
    // 递归删除带 maxRetries+retryDelay（pre-commit flake 卫生检查要求）
    for (const dir of createdDirs) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  /** attach 挂点形态的初始条目（registerSession 注册时刻：占用恒 idle，活动时刻 T0）。 */
  function seedAttachedSession(sessionId: string, filePath: string | null = null): void {
    store.upsertSession({ sessionId, filePath, activityAt: T0 })
  }

  /** 最小 session view（applySessionOccupancyTransition 的结构入参）。 */
  function makeSession(sessionId: string): SessionOccupancyStateStore {
    return { id: sessionId }
  }

  function entryOf(sessionId: string) {
    const found = store.listEntries().find((e) => e.piSessionId === sessionId)
    expect(found).toBeDefined()
    return found!
  }

  describe('occupancy 转移边沿 → checkpoint 占用快照刷新（fix-chat-flow-stuck A-6）', () => {
    it('idle→dispatching 边沿：occupancy 翻 occupied + lastActivityAt 推进到边沿时刻', () => {
      seedAttachedSession('s1')
      expect(entryOf('s1').occupancy).toBe('idle')

      vi.setSystemTime(T1)
      const session = makeSession('s1')
      applySessionOccupancyTransition(session, null, 'dispatching')

      expect(session.occupancy?.turn).toBe('dispatching')
      expect(entryOf('s1').occupancy).toBe('occupied')
      expect(entryOf('s1').lastActivityAt).toBe(T1)
    })

    it('turn 内相位推进（dispatching→generating）归并值不变 → 不刷新（refreshSessions 不被调）', () => {
      seedAttachedSession('s1')
      const session = makeSession('s1')
      applySessionOccupancyTransition(session, null, 'dispatching')
      const afterRise = { ...entryOf('s1') }

      const refreshSpy = vi.spyOn(store, 'refreshSessions')
      applySessionOccupancyTransition(session, null, 'generating')

      expect(session.occupancy?.turn).toBe('generating')
      expect(refreshSpy).not.toHaveBeenCalled()
      // 条目字段零变化（无多余落盘）
      expect(entryOf('s1')).toEqual(afterRise)
    })

    it('settling→idle 边沿：occupancy 回落 idle + lastActivityAt 更新为退出占用时刻', () => {
      seedAttachedSession('s1')
      const session = makeSession('s1')
      applySessionOccupancyTransition(session, null, 'dispatching')

      applySessionOccupancyTransition(session, null, 'settling')
      applySessionOccupancyTransition(session, null, 'settling') // 幂等（值未变短路，不触发刷新）
      vi.setSystemTime(T1 + HOUR)
      applySessionOccupancyTransition(session, null, 'idle')

      expect(session.occupancy?.turn).toBe('idle')
      expect(entryOf('s1').occupancy).toBe('idle')
      expect(entryOf('s1').lastActivityAt).toBe(T1 + HOUR)
    })

    it('布尔维参与三维投影：idle turn 下 compacting-start → occupied，compacting-end 回落', () => {
      seedAttachedSession('s1')
      const session = makeSession('s1')

      applySessionOccupancyTransition(session, null, 'compacting-start')

      expect(entryOf('s1').occupancy).toBe('occupied')
      // compacting-end 回落 idle（turn 恒 idle 的纯压缩窗口）
      applySessionOccupancyTransition(session, null, 'compacting-end')
      expect(entryOf('s1').occupancy).toBe('idle')
    })

    it('handingOff 不参与快照投影：handingOff-start 单独置位不翻转 checkpoint 占用值', () => {
      seedAttachedSession('s1')
      const session = makeSession('s1')

      const refreshSpy = vi.spyOn(store, 'refreshSessions')
      applySessionOccupancyTransition(session, null, 'handingOff-start')

      expect(session.occupancy?.handingOff).toBe(true)
      expect(refreshSpy).not.toHaveBeenCalled()
      expect(entryOf('s1').occupancy).toBe('idle')
    })

    it('未附着 session（checkpoint 无条目）的转移边沿 no-op：不新增不复活条目', () => {
      expect(store.hasSession('ghost')).toBe(false)

      const nextOccupancy: SessionOccupancy = { ...IDLE_SESSION_OCCUPANCY, turn: 'generating' }
      refreshCheckpointOnOccupancyEdge('ghost', IDLE_SESSION_OCCUPANCY, nextOccupancy)

      expect(store.hasSession('ghost')).toBe(false)
      expect(existsSync(join(runDir, CHECKPOINT_FILENAME))).toBe(false)
    })

    it('刷新异常不外抛：occupancy 写回主链不受影响（best-effort 旁路隔离）', () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      seedAttachedSession('s1')
      vi.spyOn(store, 'refreshSessions').mockImplementation(() => {
        throw new Error('checkpoint boom')
      })
      const session = makeSession('s1')

      expect(() => applySessionOccupancyTransition(session, null, 'dispatching')).not.toThrow()
      // occupancy 写回与广播主链已完成（旁路故障只降级日志）
      expect(session.occupancy?.turn).toBe('dispatching')
      expect(errSpy).toHaveBeenCalledOnce()
    })

    it('端到端：占用中「崩溃」的磁盘快照经 runStartupReattach 自动恢复命中（安静长 turn）', async () => {
      const sessionId = 'busy-s1'
      const sessionFile = join(runDir, 'busy-s1.jsonl')
      seedAttachedSession(sessionId, sessionFile)
      // 进入占用（边沿刷新落盘）；此后长 turn 持续 3h（占用中 runtime 崩溃——磁盘快照停留本形态）
      vi.setSystemTime(T1)
      applySessionOccupancyTransition(makeSession(sessionId), null, 'dispatching')
      vi.setSystemTime(T1 + 3 * HOUR)

      const restore = vi.fn(async (_sid: string) => undefined)
      const deps: StartupReattachDeps = { restore, waitForOrphanReap: async () => {} }
      const options: StartupReattachOptions = {
        checkpoint: store,
        runLog: { append: () => {} },
        fileExists: () => true,
      }
      const report = await runStartupReattach(deps, options)

      expect(report.candidates).toEqual([sessionId])
      expect(report.restored).toEqual([sessionId])
      expect(restore).toHaveBeenCalledWith(sessionId)
    })
  })
})

// ======================================================================
// ← src/services/session/__tests__/events-projection-batch.test.ts
// ======================================================================

// readEventTail 调用观测（D4「未变化零内容读」的断言面）：包装原语记录每次调用的
// offset 与返回事件数，不改变行为。文件级 mock 对本文件全部用例生效。

/** readEventTail 观测序列（经 mock 模块命名空间侧通道取）。 */
function tailCalls(): Array<{ path: string; offset: number; events: number }> {
  const mod = subagentCore as unknown as { __readEventTailCallsForTest?: Array<{ path: string; offset: number; events: number }> }
  return mod.__readEventTailCallsForTest ?? []
}

const SID = 's1'

function createdEvent(id: string, seq = 1, over: Partial<SubagentCreatedEvent> = {}): SubagentCreatedEvent {
  return {
    type: 'subagent-created',
    seq,
    ts: 1000 + seq,
    id,
    agent: 'worker',
    task: 'Do work',
    slug: 'work',
    origin: 'tool',
    mainSessionId: SID,
    depth: 0,
    startedAt: 1000,
    ...over,
  }
}

function settledSubagentEvent(seq = 2, over: Partial<SubagentSettledEvent> = {}): SubagentSettledEvent {
  return {
    type: 'subagent-settled',
    seq,
    ts: 3000,
    stopReason: 'completed',
    endedAt: 3000,
    turns: 1,
    totalTokens: 100,
    ...over,
  }
}

function runLogReport(
  fileKey: string,
  events: ReadonlyArray<Record<string, unknown>>,
): SubagentLogReport {
  return {
    domain: 'record',
    fileKey,
    events: events as SubagentRunLogEvent[],
    sessionId: SID,
    emittedAt: 42,
  }
}

/** 写一个子代理事件文件（首行 header + 一条 created 事件，u0 契约形态）。 */
function writeRecordFile(recordsDir: string, id: string, events: ReadonlyArray<SubagentCreatedEvent | SubagentSettledEvent>): void {
  const lines = [
    JSON.stringify({ type: 'subagent-events', id }),
    ...events.map((e) => JSON.stringify(e)),
  ]
  writeFileSync(join(recordsDir, `${id}.events`), lines.join('\n') + '\n')
}

describe('SessionEventProjection 批加载（U1-lite / RL5）', () => {
  let dir: string
  let recordsDir: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'u1lite-batch-'))
    recordsDir = join(dir, 'records')
    mkdirSync(recordsDir, { recursive: true })
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function makeProjection(onChange: () => void): SessionEventProjection {
    return new SessionEventProjection({
      sessionId: SID,
      recordsDir,
      onProjectionChange: onChange,
    })
  }

  it('冷读批末一次：N 个事件文件冷读，onProjectionChange 恰好 1 次（推送帧数 = 1）', () => {
    const N = 12
    for (let i = 0; i < N; i++) writeRecordFile(recordsDir, `sa-${i}`, [createdEvent(`sa-${i}`)])
    const onChange = vi.fn()
    const projection = makeProjection(onChange)
    try {
      expect(projection.isBatchLoading()).toBe(false) // 批外恒 false
      projection.applyEntryBatch([])
      expect(onChange).not.toHaveBeenCalled() // entry 批路径发布归调用方（既有语义不变）
      projection.attach()
      expect(projection.subagents.size).toBe(N)
      expect(onChange).toHaveBeenCalledTimes(1) // RL5：批末一次（改前形态 = N 次）
    } finally {
      projection.dispose()
    }
  })

  it('未变化零内容读（D4 最小检测）：重复 attach 零新发布，未变化文件 events 恒空', () => {
    writeRecordFile(recordsDir, 'sa-x', [createdEvent('sa-x')])
    const onChange = vi.fn()
    const projection = makeProjection(onChange)
    try {
      projection.attach()
      expect(onChange).toHaveBeenCalledTimes(1)
      onChange.mockClear()
      tailCalls().length = 0

      projection.attach() // 二次冷读：全部文件未变化
      expect(projection.subagents.size).toBe(1)
      expect(onChange).not.toHaveBeenCalled() // 零变化 = 零发布
      // readEventTail stat 快路径：未变化文件仍被逐个 stat（读到 size === offset 早退），
      // 返回 events 恒空（零内容读）
      const calls = tailCalls()
      expect(calls.length).toBe(1)
      expect(calls.every((c) => c.events === 0)).toBe(true)
    } finally {
      projection.dispose()
    }
  })

  it('只补 size 变化文件：单文件追加后 attach，仅该文件产生非零事件读', () => {
    writeRecordFile(recordsDir, 'sa-a', [createdEvent('sa-a')])
    writeRecordFile(recordsDir, 'sa-b', [createdEvent('sa-b')])
    const onChange = vi.fn()
    const projection = makeProjection(onChange)
    try {
      projection.attach()
      onChange.mockClear()
      tailCalls().length = 0

      // 仅 sa-a 追加终态事件（size 变化）；sa-b 未变
      appendFileSync(join(recordsDir, 'sa-a.events'), `${JSON.stringify(settledSubagentEvent())}\n`)
      projection.attach()

      expect(onChange).toHaveBeenCalledTimes(1) // 有变化 → 批末一次
      expect(projection.subagents.get('sa-a')?.status).toBe('idle')
      const nonEmpty = tailCalls().filter((c) => c.events > 0)
      expect(nonEmpty).toHaveLength(1)
      expect(nonEmpty[0]?.path).toContain('sa-a')
    } finally {
      projection.dispose()
    }
  })

  it('增量补读合批（D10）：缺口补读发布一次（readFromOffset 补读链内不逐帧发布）', () => {
    writeRecordFile(recordsDir, 'sa-c', [createdEvent('sa-c', 1)])
    const onChange = vi.fn()
    const projection = makeProjection(onChange)
    try {
      projection.applyEntryBatch([])
      projection.attach()
      expect(onChange).toHaveBeenCalledTimes(1)
      onChange.mockClear()

      // 落盘追加 seq 2、3，报告只带 seq 3（seq 2 缺口）→ 缺口补读从字节偏移读到尾
      appendFileSync(join(recordsDir, 'sa-c.events'), `${JSON.stringify(settledSubagentEvent(2))}\n`)
      const ev3 = { type: 'subagent-turn-ended', seq: 3, ts: 3500, stopReason: 'completed', turns: 1 }
      appendFileSync(join(recordsDir, 'sa-c.events'), `${JSON.stringify(ev3)}\n`)
      const applied = projection.applyLogReport(runLogReport('sa-c', [ev3]))
      expect(applied).toBe(true)
      expect(projection.subagents.get('sa-c')?.status).toBe('idle')
      expect(onChange).toHaveBeenCalledTimes(1) // 补读批末一次（缺口分支整体一批）
    } finally {
      projection.dispose()
    }
  })

  it('空目录冷读：零发布（空批不补发）', () => {
    const onChange = vi.fn()
    const projection = makeProjection(onChange)
    try {
      projection.attach()
      expect(onChange).not.toHaveBeenCalled()
      expect(projection.subagents.size).toBe(0)
    } finally {
      projection.dispose()
    }
  })

  it('[v13.1 波 7 改名兼容] 旧名 record-round-* 帧磁盘文件投影正常（解析层归一，读侧只见新词）', () => {
    // 磁盘存量文件直接写旧名帧（零改写）——投影经 core 行解析器归一后折叠。
    const lines = [
      JSON.stringify({ type: 'subagent-events', id: 'sa-legacy' }),
      JSON.stringify({ type: 'subagent-created', seq: 1, ts: 1000, id: 'sa-legacy', agent: 'a', task: 't', slug: 's', origin: 'tool', mainSessionId: SID, depth: 0, mode: 'background', startedAt: 1000 }),
      JSON.stringify({ type: 'record-round-started', seq: 2, ts: 2000, turn: 1, reopenGeneration: 0 }),
      JSON.stringify({ type: 'record-round-idle', seq: 3, ts: 3000, turn: 1, stopReason: 'completed', turns: 1, totalTokens: 10 }),
    ]
    writeFileSync(join(recordsDir, 'sa-legacy.events'), lines.join('\n') + '\n')
    const onChange = vi.fn()
    const projection = makeProjection(onChange)
    try {
      projection.applyEntryBatch([])
      projection.attach()
      const projected = projection.subagents.get('sa-legacy')
      expect(projected).toBeDefined()
      // 旧名轮终帧归一为 subagent-turn-ended 后按 idle 判定（投影比较面只见新词）。
      expect(projected?.status).toBe('idle')
      expect(projected?.stopReason).toBe('completed')
    } finally {
      projection.dispose()
    }
  })

  it('批内标志：attach 完成后 isBatchLoading=false（批外读点恒 false 语义）', () => {
    writeRecordFile(recordsDir, 'sa-d', [createdEvent('sa-d')])
    const seenDuringChange: boolean[] = []
    const projection = new SessionEventProjection({
      sessionId: SID,
      recordsDir,
      onProjectionChange: () => {
        // 批末补发的发布回调在 endBatch 置位之后到达——读点恒批外
        seenDuringChange.push(projection.isBatchLoading())
      },
    })
    try {
      projection.attach()
      expect(seenDuringChange).toEqual([false])
      expect(projection.isBatchLoading()).toBe(false)
    } finally {
      projection.dispose()
    }
  })
})

describe('V1 对照计时（U1-lite：冷读批末一次形态的毫秒级读）', () => {
  it('91 个事件文件冷读（批末一次发布）为毫秒级（设计 P1 锚点：抑制形态 21ms；不抑制形态 11-12s）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'u1lite-v1-'))
    const recordsDir = join(dir, 'records')
    mkdirSync(recordsDir, { recursive: true })
    try {
      // 91 个事件文件（设计 P1 实测的同量级），每文件 created + settled 两条事件
      for (let i = 0; i < 91; i++) {
        writeRecordFile(recordsDir, `sa-${i}`, [createdEvent(`sa-${i}`, 1), settledSubagentEvent(2, { endedAt: 3000 })])
      }
      const onChange = vi.fn()
      const projection = new SessionEventProjection({
        sessionId: SID,
        recordsDir,
          onProjectionChange: onChange,
      })
      try {
        const t0 = performance.now()
        projection.attach()
        const elapsedMs = performance.now() - t0
        expect(projection.subagents.size).toBe(91)
        expect(onChange).toHaveBeenCalledTimes(1)
        // 实测值打 stdout（对照记录；断言阈值 = 毫秒级上界 × 两个数量级余量，拦
        // 「不抑制的 11-12s 形态回潮」——该形态的量级特征是秒级）
        console.info(`[v1-timing] 91 files cold attach (batch end single publish): ${elapsedMs.toFixed(1)}ms`)
        expect(elapsedMs).toBeLessThan(1000)
      } finally {
        projection.dispose()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
