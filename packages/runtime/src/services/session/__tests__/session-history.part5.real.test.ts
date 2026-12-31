/** @real-impl src/infra/logger.ts, src/infra/pi/event-adapter.ts, src/infra/pi/pi-paths.ts, src/infra/pi/pi-protocol.ts, src/infra/pi/pi-provider-store.ts, src/infra/pi/process-manager.ts, src/infra/pi/session-store.ts, src/infra/pi/turn-index-scanner.ts, src/interfaces.ts, src/services/message-bus/message-bus.ts, src/services/ports/pi-engine.ts, src/services/ports/session.ts, src/services/session-history.ts, src/services/session/event-interpreter.ts, src/services/session/gen-stats-service.ts, src/services/session/gen-stats-store.ts, src/services/session/history-reader.ts, src/services/session/log-report-router.ts, src/services/session/outbox-store.ts, src/services/session/session-delivery-registry.ts, src/services/session/session-file-extraction.ts, src/services/session/session-records.ts, src/services/session/session-service.ts, src/services/session/session-state-projection.ts, src/services/session/skill-injector.ts, src/services/session/subagent-engine-history.ts, src/services/session/subagent-extractor.ts, src/services/session/types.ts, src/transport/session-manager-handler.ts, src/transport/session-message-handler.ts */
/**
 * session-history.part5.real.test.ts（gated）— P5 落盘产物（机械合入）。
 *
 * 来源 units（源文件只读，内容并入本文件）：
 * - src/services/session/__tests__/session-records-projection.test.ts
 * - test/subagent-extractor.test.ts
 * - src/__tests__/src-__tests__-extra1.test.ts
 * - src/services/session/__tests__/gen-stats-service.test.ts
 *
 * 合并说明：
 * - 跨目录来源（test/、src/__tests__/）的相对 import / vi.mock / 动态 import 已按本目录重算。
 * - src-__tests__-extra1 的文件级 mock（node:fs / node:os / node:child_process / @taiji/shared /
 *   @taiji/shared/paths / pi-paths / pi-provider-store / logger）与其余来源的真实模块行为互斥：
 *   统一 mock 工厂按 extra1Mode 分流（缺省透传 actual），extra1 段 describe 的
 *   beforeEach/afterEach 切换并复位；subagent-extractor 段的 getSubagentSessionDir 重定向
 *   仅在非 extra1Mode 生效。extra1 段的顶层 hook / helper 收进 describe 作用域（顶层 hook
 *   不再外溢到同文件其他来源的用例）。
 * - gen-stats-service 段的顶层 beforeEach/afterEach 收进其 describe 作用域（env 隔离不外溢）。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, utimesSync, appendFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { READ_PRECHECK_MAX_BYTES, type ServerMessage, type SubagentModelOverrideStatus, type Subagent, type SegmentsMetadataFile, type AggregationRoute, type GenStatsFrame } from '@taiji/shared'
import { getSessionStoreDir } from '@taiji/shared/paths'
import { SESSION_MANAGER_MARKER, type SubagentRunLogEvent, type SubagentLogReport, type SessionManagerAction } from '@zhushanwen/extension-protocol'
import { getSubagentRecordsDir, getSubagentMessageResultsDir, SUBAGENT_RECORD_CUSTOM_TYPE } from '@zhushanwen/subagent-core'
import { logger } from '../../../infra/logger.js'
import { EventAdapter, translate } from '../../../infra/pi/event-adapter.js'
import { MessageBus, type IMessageBus } from '../../message-bus/message-bus.js'
import { IProcessManager, type IPiEngine } from '../../ports/pi-engine.js'
import type { ISessionStore } from '../../ports/session.js'
import { EventInterpreter } from '../event-interpreter.js'
import { routeLogReport } from '../log-report-router.js'
import { SessionRecords, encodeDirectiveText, type SessionRecordsDeps } from '../session-records.js'
import type { SessionRegisteredSource } from '../session-state-projection.js'
import type { SkillInjector, SkillInjectionResult } from '../skill-injector.js'
import { readPiSessionLatestModelChange, DEFAULT_SUBAGENT_ENGINE, extractRecordEngine } from '../subagent-engine-history.js'
import { scanSubagentEntries } from '../subagent-extractor.js'
// 纯 entry 扫描器入口测试辅助（原生产 extractSubagentsFromSessionFile 预检骨架已随 32MB 阈值退役）：
// 本 describe 测的是 scanSubagentEntries 对各类历史 entry 形态的解析；>32MB 文件提取行为直接测生产流式扫描函数。
function extractSubagentsFromSessionFile(filePath: string): { records: ReturnType<typeof scanSubagentEntries>; oversize: boolean } {
  try {
    const content = readFileSync(filePath, 'utf-8')
    const entries: unknown[] = []
    for (const line of content.split('\n')) {
      if (!line.trim()) continue
      try { entries.push(JSON.parse(line)) } catch { /* 测试夹具坏行跳过 */ }
    }
    return { records: scanSubagentEntries(entries), oversize: false }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { records: [], oversize: false }
    throw e
  }
}
import { scanRecordFamilyEntriesFromSessionFile, scanRecordFamilyInSegments, type RecordFamilyScanResult } from '../session-file-extraction.js'
import { encodeCwd } from '../../../infra/pi/pi-paths.js'
import { createEmptyOutboxState, type OutboxState, type OutboxStorage } from '@zhushanwen/session-delivery'
import type { PiEvent, PiSessionEntry, PiTurnEndEvent } from '../../../infra/pi/pi-protocol.js'
import { ProcessManager } from '../../../infra/pi/process-manager.js'
import type { IMessageBroker, ISessionService } from '../../../interfaces.js'
import { createSessionDeliveryRegistry } from '../../../services/session/session-delivery-registry.js'
import { SessionManagerHandler } from '../../../transport/session-manager-handler.js'
import { SessionService } from '../session-service.js'
import { SessionMessageHandler } from '../../../transport/session-message-handler.js'
import type { PiTranslatedEvent } from '../types.js'
import { cacheRatioFilePath, localDayKey, speedFilePath, ttftFilePath, writeDayRecords, type TtftRecord } from '../gen-stats-store.js'
import { GenStatsService } from '../gen-stats-service.js'

const mockSubagentDir = { dir: '' }
const extra1Mode = vi.hoisted(() => ({ value: false }))

const loggerInfo = vi.mocked((await import('../../../infra/logger.js')).logger.info)

const loggerWarn = vi.mocked((await import('../../../infra/logger.js')).logger.warn)

// ── 合并 mock（extra1Mode 分流：缺省透传 actual，extra1 段生效）──────────────────

vi.mock('../../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-paths.js')>()
  return {
    ...actual,
    getSessionsDir: () => (extra1Mode.value ? '/mock/home/.taiji/sessions' : actual.getSessionsDir()),
    getPiAgentDir: () => (extra1Mode.value ? '/mock/home/.taiji/agent' : actual.getPiAgentDir()),
    getSubagentSessionDir: (...a: Parameters<typeof actual.getSubagentSessionDir>) => (extra1Mode.value ? actual.getSubagentSessionDir(...a) : mockSubagentDir.dir),
  }
})

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) =>
      extra1Mode.value ? (fakeProc as unknown as ReturnType<typeof actual.spawn>) : actual.spawn(...args),
    execSync: (...args: Parameters<typeof actual.execSync>) => {
      if (extra1Mode.value) throw new Error('execSync mocked: not found')
      return actual.execSync(...args)
    },
  }
})

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    existsSync: (p: Parameters<typeof actual.existsSync>[0]) => (extra1Mode.value ? false : actual.existsSync(p)),
    readdirSync: ((...a: unknown[]) =>
      extra1Mode.value ? [] : (actual.readdirSync as unknown as (...x: unknown[]) => unknown)(...a)) as unknown as typeof actual.readdirSync,
  }
})

vi.mock('@taiji/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared')>()
  return {
    ...actual,
    get ENV_WHITELIST_PREFIXES() {
      return extra1Mode.value ? ['PATH', 'HOME', 'USER', 'LANG', 'TERM'] : actual.ENV_WHITELIST_PREFIXES
    },
  }
})

vi.mock('@taiji/shared/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared/paths')>()
  return { ...actual, getDataDir: () => (extra1Mode.value ? '/mock/home/.taiji' : actual.getDataDir()) }
})

// W0 子开关派生快照（RpcClient.start 内 fail-visible 写 <dataDir>/extension-features.json）：
// extra1 段数据目录是 /mock/home 假路径，真写 mkdir 即 ENOENT，被 spawn 失败转译层误报成
// 「pi 未安装」（同 pi-rpc.part2/.real 修复家族）。快照文件语义有专属覆盖
// （extension-features-file.test.ts 真实现 + tmp 注入），本文件只锁进程/死亡通知装配面——
// extra1 模式置 no-op；非 extra1 模式保持真实现（数据目录由 global-setup 落 tmp 白名单）。
vi.mock('../../../infra/pi/extension-features-file.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/extension-features-file.js')>()
  return {
    ...actual,
    writeSpawnExtensionFeaturesFile: (...args: Parameters<typeof actual.writeSpawnExtensionFeaturesFile>) =>
      extra1Mode.value ? undefined : actual.writeSpawnExtensionFeaturesFile(...args),
  }
})

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>()
  return { ...actual, homedir: () => (extra1Mode.value ? '/mock/home' : actual.homedir()) }
})

vi.mock('../../../infra/pi/pi-provider-store.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-provider-store.js')>()
  return { ...actual, getDefaultModel: () => (extra1Mode.value ? null : actual.getDefaultModel()) }
})

vi.mock('../../../infra/logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/logger.js')>()
  return {
    ...actual,
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    createPiSessionLog: (...a: Parameters<typeof actual.createPiSessionLog>) =>
      extra1Mode.value ? { write: vi.fn(), end: vi.fn() } : actual.createPiSessionLog(...a),
    migratePiSessionLogTree: (...a: Parameters<typeof actual.migratePiSessionLogTree>) =>
      extra1Mode.value ? undefined : actual.migratePiSessionLogTree(...a),
    captureMemorySnapshot: () =>
      extra1Mode.value ? { rss: 1, heapUsed: 2, heapTotal: 3, external: 4 } : actual.captureMemorySnapshot(),
    isPiCrashLogEnabled: () => (extra1Mode.value ? false : actual.isPiCrashLogEnabled()),
    EPHEMERAL_SESSION_ID_PREFIX: 'ephemeral-',
    removeEphemeralSessionTree: (...a: Parameters<typeof actual.removeEphemeralSessionTree>) => {
      if (!extra1Mode.value) actual.removeEphemeralSessionTree(...a)
    },
  }
})

// ======================================================================
// ← src/services/session/__tests__/session-records-projection.test.ts
// ======================================================================

// [U3 D3] 同步预算/异步读入用例族：分片扫描器行为直测（软预算行边界停 + 字节级 carry）

/** record-entry 失效防抖窗口（ms）：与 session-records.invalidateRecordEntries 的防抖等值（该域防抖仍在，与标量快照无关）。 */
const RECORD_ENTRY_DEBOUNCE_MS = 300

describe('plan-state-first-entry-frame', () => {
/**
 * 全链锁定测试：新 session 的首个 plan-state entry → session.planState 帧及时发布
 *（plan-mode 状态带延迟 P1 排障，2026-09-24 真机会话 01a0d49f 的机器证据固化）。
 *
 * 链路形态对齐生产组合根（index.ts createAdapter + SessionRecords.subscribe）：
 *
 *   pi 广播 entry_appended(plan-state)
 *     → EventAdapter.handleEntryAppended（翻译 record-entry-appended）
 *     → EventInterpreter.handleConversationEvent → onRecordEntriesInvalidated
 *     → SessionRecords.invalidateRecordEntries（防抖 RECORD_ENTRY_DEBOUNCE_MS）
 *     → refreshRecordEntries（getEntries 全量，cursor=null 首次拉取）
 *     → applyRecordEntries → mergePlanState → publishRecordChanges
 *     → MessageBus.publish（state 类 typeKey='plan'：stateSnapshot 覆盖 + 定向推送订阅 ws）
 *
 * 真机证据锚点（排障会话已核实，此处以测试固化语义防回归）：
 * - pi stdout tee：/plan command handler 的 appendEntry 同步 _emit entry_appended
 *   （agent-session.js bindCore appendEntry：appendCustomEntry 后立即广播，无 turn 边界延迟）；
 * - W18 防抖 300ms 后的 getEntries 首次拉取返回全量 entries 含 plan-state（cursor 随 leafId 推进，
 *   后续对账路径全走增量——tee rpc_14→rpc_17 链（rpc 序号为真机证据链历史锚点，采集于 15s sweep 时期）。
 *
 * 两个用例分别锁定「实时路径」（订阅在发布前建立，帧经 broadcastText 直达）与
 * 「恢复路径」（发布早于订阅，帧经 subscribe 应答 stateSnapshot 回放——切走再切回/
 * 断连重连的恢复语义）。
 *
 * 第四用例锁定「丢弃且不补发机制」（2026-09-24 真机会话 01a0d509 形态 B 判定固化）：
 * publish 时无订阅者 → 水位照样推进（u0 校准：publish 调用完成即推进）→ 失效防抖与
 * agent_settled 边沿路径 diff 恒空不补发 → 帧仅经 subscribe stateSnapshot 恢复。该形态下
 * 黑洞持续 = 设计内（对账路径只覆盖「merge 已对、publish 跳丢」，丢弃靠快照兜底），
 * 恢复触发点全在消费侧（重连/切回的重订阅）——本用例把这一判定固定为，防止后续把
 * 水位语义改掉时无测试显形。
 *
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/plan-state-first-entry-frame.test.ts
 */
/** pi entry_appended 事件载荷形态（agent-session bindCore appendEntry 的 _emit 原文）。 */
function piEntryAppendedEvent(customType: string, data: Record<string, unknown>): Record<string, unknown> {
  return {
    type: 'entry_appended',
    entry: { type: 'custom', customType, data, id: 'e-plan-1', parentId: null, timestamp: '2026-09-24T18:13:41.942Z' },
  }
}

/** 首 plan-state entry 的 data（真机 fixture 派生视图：/plan 进入 planning 态）。 */
const PLAN_ENTRY_DATA: Record<string, unknown> = {
  isActive: true,
  planFilePath: '/tmp/taiji-plan/theme/plan.md',
  requirement: '给设置页加主题切换',
  templateName: '',
  skills: ['tech-design'],
  docs: [],
  state: 'planning',
}

/** get_entries 全量响应（cursor=null 首次拉取形态：entries + leafId）。 */
function getEntriesResponse(entries: unknown[], leafId: string): Record<string, unknown> {
  return { data: { entries, leafId } }
}

/**
 * 最小装置：真 EventAdapter + 真 EventInterpreter + 真 SessionRecords + 真 MessageBus，
 * 只 mock pi client（onEvent 分发 + getEntries RPC）与 ws 订阅者（send 收集）。
 * 装配顺序对齐生产：SessionRecords.subscribe 先注册（组合根装配期），session 注册
 * （fire）→ adapter 构造 + attach → 事件流入。
 */
function makePipeline(entriesForFirstPull: unknown[], leafId = 'leaf-1') {
  const bus: IMessageBus = new MessageBus()
  const received: ServerMessage[] = []
  const ws = { readyState: 1, send: (text: string) => { received.push(JSON.parse(text) as ServerMessage) } }

  const listeners: Array<(event: unknown) => void> = []
  const client = {
    onEvent: (listener: (event: unknown) => void) => {
      listeners.push(listener)
      return () => {
        const idx = listeners.indexOf(listener)
        if (idx >= 0) listeners.splice(idx, 1)
      }
    },
    // 按生产 cursor 三路径分流：无参（cursor=null 全量）返回 fixture；带 since（增量）
    // 返回空批——对账路径的稳态形态（真机空增量 rpc 同形；15s sweep 为历史锚点表述，该定时机制已随 ADR-0122 退役）。
    getEntries: vi.fn(async (since?: string) =>
      since === undefined ? getEntriesResponse(entriesForFirstPull, leafId) : { data: { entries: [], leafId } },
    ),
    prompt: vi.fn(async () => undefined),
  }

  const deps: SessionRecordsDeps = {
    pm: { getClient: vi.fn(() => client as unknown as IPiEngine) } as unknown as IProcessManager,
    sessionStore: { scanSessions: vi.fn(() => []) } as unknown as ISessionStore,
    hasSession: vi.fn(() => true),
    getMessageBus: () => bus,
  }
  const records = new SessionRecords(deps)

  // 组合根装配期订阅（生产：Facade 构造器先调 subscribe(lifecycle)）
  const registeredHandlers: Array<(sessionId: string) => void> = []
  records.subscribe({ onSessionRegistered: (h) => { registeredHandlers.push(h) } })

  // session 注册（生产：registerSession 的 emitSessionRegistered 同步直发 → ensureRecordEntriesCache）
  const fireRegistered = (sessionId: string) => { for (const h of registeredHandlers) h(sessionId) }

  // interpreter + adapter 装配（生产：createAdapter 闭包，registerSession 内 attach）
  const makeAdapter = (sessionId: string) => {
    const interpreter = new EventInterpreter(sessionId, {
      send: () => {},
      onRecordEntriesInvalidated: (sid, customType) => { records.invalidateRecordEntries(sid, customType) },
    })
    return new EventAdapter(sessionId, (events) => { interpreter.interpret(events) })
  }

  const emitPiEvent = (event: unknown) => { for (const l of [...listeners]) l(event) }

  return { bus, received, ws, client, records, fireRegistered, makeAdapter, emitPiEvent }
}

/** 从收到的帧里取 planState 帧。 */
function planStateFrames(frames: ServerMessage[]): ServerMessage[] {
  return frames.filter((m) => m.type === 'session.planState')
}

describe('全链：首个 plan-state entry → session.planState 帧及时发布', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('实时路径：订阅先建立，entry_appended → 防抖 → 全量拉取 → 帧经 ws 直达（isActive:true 首帧）', async () => {
    const entries = [
      { type: 'model_change', id: 'e0' },
      { type: 'thinking_level_change', id: 'e1' },
      { type: 'custom', customType: 'plan-state', data: PLAN_ENTRY_DATA, id: 'e-plan-1' },
    ]
    const p = makePipeline(entries)
    p.fireRegistered('s1')
    p.bus.subscribe('s1', p.ws)
    p.makeAdapter('s1').attach(p.client)

    // pi 广播（/plan command handler 的 appendEntry 同步 emit）
    p.emitPiEvent(piEntryAppendedEvent('plan-state', PLAN_ENTRY_DATA))

    // 帧未发布于防抖窗口内（300ms 削峰语义保持：提前到 299ms 仍零帧）
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS - 1)
    expect(planStateFrames(p.received)).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    const frames = planStateFrames(p.received)
    expect(frames).toHaveLength(1)
    expect((frames[0].payload as { planState: { isActive: boolean; state: string } }).planState)
      .toMatchObject({ isActive: true, state: 'planning' })
    // 拉取走全量（cursor=null 首次拉取，无 since 参数）
    expect(p.client.getEntries).toHaveBeenCalledWith()
  })

  it('恢复路径：帧发布早于订阅，subscribe 应答 stateSnapshot 含 plan 帧（切走再切回恢复语义）', async () => {
    const entries = [{ type: 'custom', customType: 'plan-state', data: PLAN_ENTRY_DATA, id: 'e-plan-1' }]
    const p = makePipeline(entries)
    p.fireRegistered('s1')
    p.makeAdapter('s1').attach(p.client)

    // 订阅尚未建立（renderer 激活竞态窗口）：帧照常发布
    p.emitPiEvent(piEntryAppendedEvent('plan-state', PLAN_ENTRY_DATA))
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS)
    expect(planStateFrames(p.received)).toHaveLength(0) // 无订阅者：无直推

    // 订阅建立（切回/重连）：stateSnapshot 回放恢复
    const sub = p.bus.subscribe('s1', p.ws)
    const snapshotFrames = planStateFrames(sub.stateSnapshot)
    expect(snapshotFrames).toHaveLength(1)
    expect((snapshotFrames[0].payload as { planState: { isActive: boolean } }).planState.isActive).toBe(true)
  })

  it('稳态零帧：同值 entry 再到达（防抖合并 + 水位 diff 恒等）不重复发布', async () => {
    const entries = [{ type: 'custom', customType: 'plan-state', data: PLAN_ENTRY_DATA, id: 'e-plan-1' }]
    const p = makePipeline(entries)
    p.fireRegistered('s1')
    p.bus.subscribe('s1', p.ws)
    p.makeAdapter('s1').attach(p.client)

    p.emitPiEvent(piEntryAppendedEvent('plan-state', PLAN_ENTRY_DATA))
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS)
    expect(planStateFrames(p.received)).toHaveLength(1)

    // 同值 entry（state 无变化不写新 entry 的探索期后首次重写同值）——水位 diff 恒等零帧
    p.emitPiEvent(piEntryAppendedEvent('plan-state', PLAN_ENTRY_DATA))
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS)
    expect(planStateFrames(p.received)).toHaveLength(1)
  })

  it('丢弃且不补发机制（真机 01a0d509 形态 B）：无订阅者 publish 后水位推进 → 定时/settled 两路径不补发，帧仅经 subscribe 快照恢复', async () => {
    const entries = [{ type: 'custom', customType: 'plan-state', data: PLAN_ENTRY_DATA, id: 'e-plan-1' }]
    const p = makePipeline(entries)
    p.fireRegistered('s1')
    p.makeAdapter('s1').attach(p.client)

    // renderer 订阅窗口（真机 20:09:35.89-20:18:24 订阅未建立）：publish 照常发生但丢弃
    p.emitPiEvent(piEntryAppendedEvent('plan-state', PLAN_ENTRY_DATA))
    await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS)
    expect(planStateFrames(p.received)).toHaveLength(0) // 无订阅者：无直推（真机 20:09:36.204）

    // agent_settled 路径同样不补（publish 调用已完成，水位已推进——对账路径只覆盖 publish 跳丢形态）
    p.records.reconcileRecordEntries('s1')
    await vi.advanceTimersByTimeAsync(0)
    expect(planStateFrames(p.received)).toHaveLength(0)

    // 恢复路径（真机 20:18:25.082 重连重订阅）：帧仅经 subscribe 应答 stateSnapshot 回放
    const sub = p.bus.subscribe('s1', p.ws)
    const snapshotFrames = planStateFrames(sub.stateSnapshot)
    expect(snapshotFrames).toHaveLength(1)
    expect((snapshotFrames[0].payload as { planState: { isActive: boolean } }).planState.isActive).toBe(true)
  })
})
})

describe('session-records-w0-observe', () => {
/**
 * SessionRecords W0 观测范围 + R11/6c3 从根源修复回归（pull-push-architecture W0 / D7）。
 *
 * 覆盖：
 * - 6c3 从根源修复回归：纯 plan session 首次拉取失败（pi client 不可得 / RPC 错误）后，修复前
 *   planState 恒 null 不在对账域、agent_settled 路径永久跳过 → 「全程零发布」持续态；
 *   修复后 awaitingFirstPull 纳入对账域，对账路径持续重试直至首轮拉取成功并补发 planState。
 * - 首次拉取未决解除语义：成功一轮（含空增量轮）清 awaitingFirstPull——纯聊天 session
 *   （缓存全空）回归既有域外语义（reconcile.test.ts 扫描域门用例的对偶面）。
 * - P-1 探针（cursor 管线与 WS 推送独立路径）：真实 MessageBus 无订阅者丢弃形态 / bus
 *   未注入形态下，cursor 照常推进（后续失效走增量 RPC）、派生缓存照常正确——推送路径
 *   完全缺席不伤缓存路径（pull-push §2 前提 P-1 的行为证据，W1 缓存优先的前置确认）。
 * - 断点显形 warn：失效无缓存（未注册/已销毁）、pi client 不可得、bus 未注入三处此前
 *   静默断点（R11「发布/订阅侧零日志」的排障盲点）落结构化 warn。
 * - 发布观测：水位门后有帧落 info（域键 frames + 触发路径 trigger + 耗时 elapsedMs）；
 *   稳态零帧零日志（S5「无噪声」锚）。
 *
 * 分层：mock 层 = deps（与 session-records.test.ts 同形态）+ vi.mock logger；fixture
 * 复制自 session-records-reconcile.test.ts（测试文件间不互相 import）。fake timers。
 */
// [合并] 原文件级 logger mock 已并入文件顶部统一 logger mock（logger 四方法恒为 vi.fn，供本段 loggerInfo/loggerWarn 断言）

/** get_entries RPC 返回形态（pi GetEntriesResponse：{entries, leafId}）。 */
type GetEntriesResult = { data?: { entries?: unknown[]; leafId?: string | null } }

/** plan-state entry fixture（data 平面四必填 + reviewState；复制自 reconcile.test.ts）。 */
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
    skills: ['tech-design'],
    docs: [],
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

/** 冲刷微任务（对账路径的 fire-and-forget 拉取落定）。 */
async function flushMicrotasks(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

function planFramesOf(publish: ReturnType<typeof vi.fn>): unknown[] {
  return publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.planState')
}

function framesPublishedEvents(): Array<[string, Record<string, unknown>]> {
  return loggerInfo.mock.calls.filter(
    ([m]) => m === '[session-records] record frames published',
  ) as unknown as Array<[string, Record<string, unknown>]>
}

function warnsOf(prefix: string): Array<unknown[]> {
  return loggerWarn.mock.calls.filter(([m]) => String(m).startsWith(prefix))
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.clearAllMocks()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('R11/6c3 从根源修复：首次拉取未决纳入对账域（awaitingFirstPull）', () => {
  it('首次拉取失败（pi client 不可得）→ 对账路径重试 → planState 补发（从根源修复回归主锚）', async () => {
    let piUp = false
    const { records, publish, client } = makeRecords({
      pm: { getClient: vi.fn(() => (piUp ? (client as unknown as IPiEngine) : null)) } as unknown as IProcessManager,
    })
    const fire = registerSession(records)
    fire('s1')

    // 首轮失效：pi 未就绪 → 拉取未执行、零发布（修复前此后永久断链）
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()
    expect(publish).not.toHaveBeenCalled()
    expect(warnsOf('[session-records] refresh skipped: pi client unavailable')).toHaveLength(1)

    // pi 就绪，无任何新失效信号——agent_settled 对账路径触发（修复前：域外 no-op）
    piUp = true
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e1')], leafId: 'e1' },
    })
    records.reconcileRecordEntries('s1')
    await flushMicrotasks()

    expect(client.getEntries).toHaveBeenCalledWith() // 全量首次拉取发生
    expect(planFramesOf(publish)).toHaveLength(1) // planState 补发（零发布持续态被打破）
    // 首次拉取成功后 awaitingFirstPull 清除：planState 已派生非 null → session 回归内容域
    // （对账照常触发走增量），但水位 diff 空 → 零新帧（未决重试语义不残留）
    client.getEntries.mockClear()
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'e1' } })
    const framesBefore = publish.mock.calls.length
    records.reconcileRecordEntries('s1')
    await flushMicrotasks()
    expect(client.getEntries).toHaveBeenCalledTimes(1) // 内容域内：增量对账正常
    expect(client.getEntries).toHaveBeenCalledWith('e1')
    expect(publish.mock.calls.length).toBe(framesBefore) // 水位 diff 空：零新帧
  })

  it('首次拉取失败（RPC 错误）→ 对账路径重试 → planState 补发', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    client.getEntries.mockRejectedValueOnce(new Error('rpc transport boom'))
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()
    expect(publish).not.toHaveBeenCalled()

    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e1')], leafId: 'e1' },
    })
    records.reconcileRecordEntries('s1')
    await flushMicrotasks()
    expect(planFramesOf(publish)).toHaveLength(1)
  })

  it('成功一轮（空增量轮）即解除未决：纯聊天 session 回归域外语义（无高频全量放大）', async () => {
    const { records, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    // 失效触发全量拉取：全集无 record entry（空轮成功，leafId 推进）
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'e1' } })
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()
    expect(client.getEntries).toHaveBeenCalledTimes(1)

    // 未决已清 + 缓存全空 → 对账域外：定时路径 sweep 亦不触发 RPC
    client.getEntries.mockClear()
    records.reconcileRecordEntries('s1')
    await flushMicrotasks()
    expect(client.getEntries).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(16_000)
    expect(client.getEntries).not.toHaveBeenCalled()
  })
})

describe('P-1 探针：cursor 管线与 WS 推送独立路径（pull-push §2 前提 P-1）', () => {
  it('丢弃形态（真实 MessageBus 无订阅者）：推送路径缺席，cursor 照常推进、派生照常发生', async () => {
    const realBus = new MessageBus() // 无订阅者：publish 即丢弃（6c3 类形态）
    const { records, client } = makeRecords({ getMessageBus: () => realBus })
    const fire = registerSession(records)
    fire('s1')

    // 轮 1：全量首次拉取（丢弃发生——不抛错、不阻断）
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e1')], leafId: 'e1' },
    })
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()

    // 轮 2：cursor 已推进 → 失效走增量 RPC（since='e1'）——缓存路径健康的行为证据
    client.getEntries.mockClear()
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'e1' } })
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()
    expect(client.getEntries).toHaveBeenCalledWith('e1')

    // 未决已清（首轮成功）+ planState 派生非空 → 对账域由内容承载（后续对账走增量）
    client.getEntries.mockClear()
    records.reconcileRecordEntries('s1')
    await flushMicrotasks()
    expect(client.getEntries).toHaveBeenCalledWith('e1')
  })

  it('bus 未注入形态：cursor 管线照常推进（推送路径完全缺失不伤缓存路径）', async () => {
    const { records, client } = makeRecords({ getMessageBus: () => null })
    const fire = registerSession(records)
    fire('s1')

    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e1')], leafId: 'e1' },
    })
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()

    client.getEntries.mockClear()
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'e1' } })
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()
    expect(client.getEntries).toHaveBeenCalledWith('e1') // cursor 推进证据（增量拉取）
  })
})

describe('断点显形 warn + 发布观测（W0 观测范围）', () => {
  it('失效无缓存（未注册 session）落结构化 warn（此前静默 no-op 零日志）', () => {
    const { records } = makeRecords()
    records.invalidateRecordEntries('s-unknown', 'plan-state')
    const hits = warnsOf('[session-records] invalidate dropped')
    expect(hits).toHaveLength(1)
    expect(hits[0]![1]).toMatchObject({ sessionId: 's-unknown', customType: 'plan-state' })
  })

  it('bus 未注入 publish 短路落结构化 warn；水位门后有帧落发布观测（域键+触发路径+耗时）', async () => {
    let bus: IMessageBus | null = null
    const { records, client } = makeRecords({ getMessageBus: () => bus })
    const fire = registerSession(records)
    fire('s1')

    // 轮 1：有内容但 bus 未注入 → publish 短路 warn + 零帧观测
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e1')], leafId: 'e1' },
    })
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()
    expect(warnsOf('[session-records] publish skipped: message bus not injected')).toHaveLength(1)

    // 轮 2：bus 注入 + 对账路径 → 补发帧 + 发布观测 info（trigger=reconcile-settled）
    bus = { publish: vi.fn() } as unknown as IMessageBus
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'e1' } })
    records.reconcileRecordEntries('s1')
    await flushMicrotasks()
    const pubEvents = loggerInfo.mock.calls.filter(([m]) => m === '[session-records] record frames published')
    expect(pubEvents).toHaveLength(1)
    const [, meta] = pubEvents[0]!
    expect(meta).toMatchObject({ sessionId: 's1', trigger: 'reconcile-settled' })
    expect(meta!.frames).toContain('session.planState')
    expect(meta!.elapsedMs).toBeGreaterThanOrEqual(0)
  })

  it('稳态零帧零日志：重复对账 diff 空 → 无发布观测行（S5 无噪声锚）', async () => {
    const { records, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e1')], leafId: 'e1' },
    })
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()
    loggerInfo.mockClear()

    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'e1' } })
    records.reconcileRecordEntries('s1')
    await flushMicrotasks()
    const pubEvents = loggerInfo.mock.calls.filter(([m]) => m === '[session-records] record frames published')
    expect(pubEvents).toHaveLength(0)
  })

  it('失效路径发布观测：trigger=invalidate', async () => {
    const { records, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e1')], leafId: 'e1' },
    })
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()
    const pubEvents = loggerInfo.mock.calls.filter(([m]) => m === '[session-records] record frames published')
    expect(pubEvents).toHaveLength(1)
    expect(pubEvents[0]![1]).toMatchObject({ sessionId: 's1', trigger: 'invalidate' })
  })
})

describe('subagent-model-detail', () => {
/**
 * subagent / workflow run 详情载荷模型字段侧测试（subagent-model-switch §7.1 入口层，
 * U1 详情载荷透传验收侧）。
 *
 * 覆盖（字段侧单测四项 + 出口接线）：
 * - 覆盖状态（modelOverride）：查询端口在场且有覆盖 → 载荷携带；无覆盖 / 端口缺席 →
 *   不造键；workflow origin 成员跳过 chat 域查询（覆盖作用域归 run 级）；
 * - 最近生效值（recentEffectiveModel）：pi 成员且有 model_change 尾条目 → 携带尾条目
 *   值；无条目 / 文件不存在 → 不造键；非 pi 成员不参与派生、不携带；
 * - 出口接线：getSubagents（读 RPC）与 publishRecordChanges（live 全量帧）两出口都
 *   增强（renderer store 分区整帧替换语义，单出口增强会被另一出口冲掉）；
 * - run 详情侧逐成员携带：projectSubagentModelDetailIntoRuns（run 级覆盖分发全部
 *   agentCall；成员生效值按 (parentRunId, stepIndex) 圈定透传；聚合范围不取单一值）。
 *
 * 测试框架：vitest（从子包目录运行）。
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/subagent-model-detail.test.ts
 */
// ── fixture ──────────────────────────────────────────────────

let tmpDir: string

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'subagent-model-detail-'))
})

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

/** pi session JSONL 行写入口（model_change 条目形态 = pi appendModelChange 落盘形态）。 */
function modelChangeLine(provider: string, modelId: string, timestamp = '2026-10-06T00:00:00Z'): string {
  return JSON.stringify({ type: 'model_change', id: 'mc-1', parentId: null, timestamp, provider, modelId })
}

/** 主 session JSONL 写入（subagent-record 条目族，与 pi appendCustomEntry 落盘形态同构）。 */
function writeMainSession(sessionId: string, entries: Array<Record<string, unknown>>): string {
  const filePath = join(tmpDir, `${sessionId}.jsonl`)
  writeFileSync(filePath, entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n')
  return filePath
}

function registeredEntry(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'custom',
    customType: 'subagent-record',
    id: `${id}-reg`,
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
      mainSessionId: 'main-1',
      depth: 0,
      startedAt: 1000,
      ...extra,
    },
  }
}

function settledEntry(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'custom',
    customType: 'subagent-record',
    id: `${id}-set`,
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
      model: 'p/old',
      thinkingLevel: undefined,
      sessionFile: undefined,
      ...extra,
    },
  }
}

/** 最小装置（与 session-records.test.ts 同手法：deps 全 mock + publish spy 收集）。 */
function makeRecords(depsOverrides: Partial<SessionRecordsDeps> = {}) {
  const publish = vi.fn()
  const client = {
    getEntries: vi.fn(async () => ({ data: { entries: [], leafId: null } })),
    prompt: vi.fn(async () => undefined),
  }
  const deps: SessionRecordsDeps = {
    pm: { getClient: vi.fn(() => client as unknown as IPiEngine) } as unknown as IProcessManager,
    sessionStore: { scanSessions: vi.fn(() => [] as Array<{ id: string; filePath: string }>) } as unknown as ISessionStore,
    hasSession: vi.fn(() => true),
    getMessageBus: () => ({ publish } as unknown as IMessageBus),
    ...depsOverrides,
  }
  const records = new SessionRecords(deps)
  return { records, publish, deps }
}

/** subscribe 后收集注册 handler，返回手动触发器（模拟 lifecycle 同步直发，激活派生缓存）。 */
function registerSession(records: SessionRecords): (sessionId: string) => void {
  const handlers: Array<(sessionId: string) => void> = []
  records.subscribe({ onSessionRegistered: (h) => { handlers.push(h) } })
  return (sessionId: string) => { for (const h of handlers) h(sessionId) }
}

// ── readPiSessionLatestModelChange（派生函数直测）────────────────

describe('readPiSessionLatestModelChange — model_change 尾条目派生', () => {
  it('文件不存在（pi 首次 flush 前延迟写入）→ undefined（按无值处理）', () => {
    expect(readPiSessionLatestModelChange(join(tmpDir, 'missing.jsonl'))).toBeUndefined()
  })

  it('无 model_change 条目（未发生热切）→ undefined', () => {
    const file = join(tmpDir, 'no-change.jsonl')
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'session', id: 's1', cwd: '/w' }),
        JSON.stringify({ type: 'message', message: { role: 'assistant', content: [] } }),
      ].join('\n') + '\n',
    )
    expect(readPiSessionLatestModelChange(file)).toBeUndefined()
  })

  it('多条 model_change → 尾条目胜出（最后生效值）', () => {
    const file = join(tmpDir, 'multi.jsonl')
    writeFileSync(
      file,
      [
        modelChangeLine('p-a', 'model-a', '2026-10-06T00:00:01Z'),
        modelChangeLine('p-b', 'model-b', '2026-10-06T00:00:02Z'),
        modelChangeLine('p-c', 'model-c', '2026-10-06T00:00:03Z'),
      ].join('\n') + '\n',
    )
    expect(readPiSessionLatestModelChange(file)).toEqual({ provider: 'p-c', modelId: 'model-c' })
  })

  it('尾部畸形行（半写行 / 非 JSON）跳过不炸，命中更早的合法条目', () => {
    const file = join(tmpDir, 'torn.jsonl')
    writeFileSync(
      file,
      [modelChangeLine('p', 'm'), '{"type":"model_change","provider":"tor'].join('\n') + '\n',
    )
    expect(readPiSessionLatestModelChange(file)).toEqual({ provider: 'p', modelId: 'm' })
  })

  it('字段畸形条目（provider 非串 / 空串）按无效处理', () => {
    const file = join(tmpDir, 'malformed.jsonl')
    writeFileSync(
      file,
      [
        JSON.stringify({ type: 'model_change', provider: 42, modelId: 'm' }),
        JSON.stringify({ type: 'model_change', provider: '', modelId: 'm' }),
      ].join('\n') + '\n',
    )
    expect(readPiSessionLatestModelChange(file)).toBeUndefined()
  })
})

// ── getSubagents / live 帧两出口的字段侧 ─────────────────────────

describe('详情载荷字段侧 — getSubagents 出口', () => {
  it('覆盖状态 + 最近生效值在场：载荷携带（chat 域成员）', async () => {
    const subFile = join(tmpDir, 'sub.jsonl')
    writeFileSync(subFile, modelChangeLine('p-new', 'm-new') + '\n')
    writeMainSession('main-1', [
      registeredEntry('sa-1'),
      settledEntry('sa-1', { sessionFile: subFile }),
    ])
    const override: SubagentModelOverrideStatus = { model: 'p-new/m-new', thinkingLevel: 'high' }
    const { records } = makeRecords({
      sessionStore: {
        scanSessions: vi.fn(() => [{ id: 'main-1', filePath: join(tmpDir, 'main-1.jsonl') }]),
      } as unknown as ISessionStore,
      modelOverrideQuery: {
        getRecordOverride: vi.fn((_sessionId: string, subagentId: string) => (subagentId === 'sa-1' ? override : undefined)),
      },
    })
    const fire = registerSession(records)
    fire('main-1')

    const { records: subagents } = await records.getSubagents('main-1')
    const record = subagents.find((s) => s.subagentId === 'sa-1')
    expect(record).toBeDefined()
    expect(record?.modelOverride).toEqual(override)
    expect(record?.recentEffectiveModel).toEqual({ provider: 'p-new', modelId: 'm-new' })
  })

  it('多子代理命中/未命中混合：逐条输出完整（未命中项不得丢子代理，命中项不得丢原字段）', async () => {
    const subFile = join(tmpDir, 'sub-multi.jsonl')
    writeFileSync(subFile, modelChangeLine('p-a', 'm-a') + '\n')
    writeMainSession('main-1', [
      // 索引 0：双命中（覆盖 + pi model_change 派生）
      registeredEntry('sa-a'),
      settledEntry('sa-a', { sessionFile: subFile }),
      // 索引 1：未命中（pi 但无 sessionFile → 不派生；查询无覆盖）
      registeredEntry('sa-b'),
      settledEntry('sa-b'),
      // 索引 2：仅覆盖命中（非 pi 引擎成员）
      registeredEntry('sa-c'),
      settledEntry('sa-c', { engine: 'zcode', engineHandle: { sessionRef: { sessionId: 'z1', dbPath: '/db.sqlite' }, poolKey: 'shared' } }),
      // 索引 3：未命中（同索引 1 形态）
      registeredEntry('sa-d'),
      settledEntry('sa-d'),
    ])
    const overrides: Record<string, SubagentModelOverrideStatus> = {
      'sa-a': { model: 'p-x/m-x', thinkingLevel: 'high' },
      'sa-c': { model: 'p-y/m-y' },
    }
    const { records } = makeRecords({
      sessionStore: {
        scanSessions: vi.fn(() => [{ id: 'main-1', filePath: join(tmpDir, 'main-1.jsonl') }]),
      } as unknown as ISessionStore,
      modelOverrideQuery: {
        getRecordOverride: vi.fn((_sessionId: string, subagentId: string) => overrides[subagentId]),
      },
    })
    const fire = registerSession(records)
    fire('main-1')

    const { records: subagents } = await records.getSubagents('main-1')
    // 输出完整性：4 条全在、逐条原字段保留（惰性拷贝越界读曾把首个命中项之后的
    // 子代理写成 undefined / 展开丢光原字段）
    expect(subagents).toHaveLength(4)
    for (const id of ['sa-a', 'sa-b', 'sa-c', 'sa-d']) {
      const record = subagents.find((s) => s.subagentId === id)
      expect(record, `record ${id} missing from payload`).toBeDefined()
      expect(record?.agent).toBe('worker')
      expect(record?.task).toBe('Do work')
      expect(record?.slug).toBe('work')
      expect(record?.model).toBe('p/old')
    }
    // 双命中项：两个增强字段在场
    const withBoth = subagents.find((s) => s.subagentId === 'sa-a')
    expect(withBoth?.modelOverride).toEqual({ model: 'p-x/m-x', thinkingLevel: 'high' })
    expect(withBoth?.recentEffectiveModel).toEqual({ provider: 'p-a', modelId: 'm-a' })
    // 仅覆盖命中项：覆盖在场、非 pi 不派生生效值
    const withOverride = subagents.find((s) => s.subagentId === 'sa-c')
    expect(withOverride?.modelOverride).toEqual({ model: 'p-y/m-y' })
    expect(withOverride?.recentEffectiveModel).toBeUndefined()
    // 未命中项：不造键
    for (const id of ['sa-b', 'sa-d']) {
      const plain = subagents.find((s) => s.subagentId === id)
      expect(plain?.modelOverride).toBeUndefined()
      expect(plain?.recentEffectiveModel).toBeUndefined()
    }
  })

  it('无覆盖 / 无 model_change / 查询端口缺席：字段不造键', async () => {
    writeMainSession('main-1', [registeredEntry('sa-1'), settledEntry('sa-1')])
    const { records } = makeRecords({
      sessionStore: {
        scanSessions: vi.fn(() => [{ id: 'main-1', filePath: join(tmpDir, 'main-1.jsonl') }]),
      } as unknown as ISessionStore,
      // 端口在场但查无覆盖 → 不造键
      modelOverrideQuery: {
        getRecordOverride: vi.fn(() => undefined),
      },
    })
    const fire = registerSession(records)
    fire('main-1')

    const { records: subagents } = await records.getSubagents('main-1')
    const record = subagents.find((s) => s.subagentId === 'sa-1')
    expect(record).toBeDefined()
    expect(record?.modelOverride).toBeUndefined()
    expect(record?.recentEffectiveModel).toBeUndefined()
  })

  it('非 pi 引擎成员：不参与派生、不携带 recentEffectiveModel（model_change 只属 pi session）', async () => {
    writeMainSession('main-1', [
      registeredEntry('sa-z'),
      settledEntry('sa-z', { engine: 'zcode', engineHandle: { sessionRef: { sessionId: 'z1', dbPath: '/db.sqlite' }, poolKey: 'shared' } }),
    ])
    const { records } = makeRecords({
      sessionStore: {
        scanSessions: vi.fn(() => [{ id: 'main-1', filePath: join(tmpDir, 'main-1.jsonl') }]),
      } as unknown as ISessionStore,
      modelOverrideQuery: {
        getRecordOverride: vi.fn(() => ({ model: 'p/m' })),
      },
    })
    const fire = registerSession(records)
    fire('main-1')

    const { records: subagents } = await records.getSubagents('main-1')
    const record = subagents.find((s) => s.subagentId === 'sa-z')
    expect(record).toBeDefined()
    expect(record?.engine).toBe('zcode')
    // 非 pi 成员覆盖状态照常携带（覆盖记账引擎无关），但最近生效值不派生
    expect(record?.modelOverride).toEqual({ model: 'p/m' })
    expect(record?.recentEffectiveModel).toBeUndefined()
  })

  it('workflow origin 成员跳过 chat 域覆盖查询（覆盖作用域归 run 级）', async () => {
    writeMainSession('main-1', [
      registeredEntry('sa-wf', { origin: 'workflow', parentRunId: 'wf-1', stepIndex: 0 }),
      settledEntry('sa-wf'),
    ])
    const getRecordOverride = vi.fn(() => ({ model: 'p/should-not-appear' }))
    const { records } = makeRecords({
      sessionStore: {
        scanSessions: vi.fn(() => [{ id: 'main-1', filePath: join(tmpDir, 'main-1.jsonl') }]),
      } as unknown as ISessionStore,
      modelOverrideQuery: { getRecordOverride },
    })
    const fire = registerSession(records)
    fire('main-1')

    const { records: subagents } = await records.getSubagents('main-1')
    const record = subagents.find((s) => s.subagentId === 'sa-wf')
    expect(record?.modelOverride).toBeUndefined()
    expect(getRecordOverride).not.toHaveBeenCalled()
  })
})

describe('详情载荷字段侧 — publishRecordChanges live 帧出口', () => {
  it('live 全量帧同样增强（整帧替换语义下两出口必须一致）', async () => {
    vi.useFakeTimers()
    try {
      const subFile = join(tmpDir, 'sub-live.jsonl')
      writeFileSync(subFile, modelChangeLine('p-live', 'm-live') + '\n')
      const mainEntries = [
        registeredEntry('sa-1'),
        settledEntry('sa-1', { sessionFile: subFile }),
      ]
      writeMainSession('main-1', mainEntries)
      const { records, publish } = makeRecords({
        sessionStore: {
          scanSessions: vi.fn(() => [{ id: 'main-1', filePath: join(tmpDir, 'main-1.jsonl') }]),
        } as unknown as ISessionStore,
        modelOverrideQuery: {
          getRecordOverride: vi.fn(() => ({ model: 'p-live/m-live' })),
          },
      })
      // get_entries 全量返回条目集（pi 内存 entries 与磁盘 JSONL 行同构；全量拉取
      // fullRebuild 先清派生视图再应用——entries 空会清掉冷读产物，故必须喂条目）。
      // makeRecords 的默认 client 被 depsOverrides 前置，这里经 deps.pm 直改不可行，
      // 改为构造后替换：refreshRecordEntries 每次经 pm.getClient 取 client。
      const recordsAny = records as unknown as { deps: SessionRecordsDeps }
      const pmGetClient = recordsAny.deps.pm.getClient as unknown as ReturnType<typeof vi.fn>
      pmGetClient.mockImplementation(() => ({
        getEntries: vi.fn(async () => ({ data: { entries: mainEntries, leafId: null } })),
        prompt: vi.fn(async () => undefined),
      }))
      const fire = registerSession(records)
      fire('main-1') // 激活派生缓存（未注册 session 的失效是 no-op）
      records.invalidateRecordEntries('main-1', 'subagent-record')
      await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS + 50)

      const subagentFrames = publish.mock.calls.filter(
        (call) => (call[1] as { type?: string }).type === 'session.subagents',
      )
      expect(subagentFrames.length).toBeGreaterThan(0)
      const payload = (subagentFrames[0]?.[1] as { payload: { subagents: Subagent[] } }).payload
      const record = payload.subagents.find((s) => s.subagentId === 'sa-1')
      expect(record?.modelOverride).toEqual({ model: 'p-live/m-live' })
      expect(record?.recentEffectiveModel).toEqual({ provider: 'p-live', modelId: 'm-live' })
    } finally {
      vi.useRealTimers()
    }
  })
})
})

// ── [U1 续读化 RL2] 事件目录独立核对（查询链路级）───────────────────────
// 主会话文件不动、只动事件目录的跨实例写盘形态：目录级单次 stat 检不出既有事件文件
// 被追加，核对粒度必须落到 readdir 逐文件 size/游标比对（D2）；readdir 真故障（EIO 等
// 非 ENOENT）不判删档（读错分通道负判定）——warn 留痕、fold 保留、下轮查询收敛。

/** 实例观察面（摸私有 cache——projection 实例标识与 fold 状态是零重建/删档断言的载体）。 */
function cacheProjectionOf(records: SessionRecords): {
  projection: { sources: { recordFolds: Map<string, unknown> } } | null
} | undefined {
  return (records as unknown as {
    recordEntriesCaches: Map<string, { projection: { sources: { recordFolds: Map<string, unknown> } } | null }>
  }).recordEntriesCaches.get('s1')
}

/** 最小装置（本 describe 本地版：外层 makeRecords 随来源节作用域下沉，顶层不可见）。 */
function makeReconcileRecords(scanSessions: () => unknown[]): SessionRecords {
  const deps: SessionRecordsDeps = {
    pm: { getClient: vi.fn(() => null) } as unknown as IProcessManager,
    sessionStore: { scanSessions: vi.fn(scanSessions) } as unknown as ISessionStore,
    hasSession: vi.fn(() => true),
    getMessageBus: () => null,
  }
  return new SessionRecords(deps)
}

describe('事件目录独立核对（U1 续读化 RL2）：readdir 逐文件 size/游标比对 + 分通道负判定', () => {
  let tempDir: string
  let worldDir: string
  let sessionFile: string
  let recordsDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'event-domain-reconcile-'))
    worldDir = tempDir
    sessionFile = join(tempDir, 's1.jsonl')
    // 子代理目录 = getSubagentRecordsDir('s1')（单参，与 SessionRecords 内部
    // getConfigDir() 推导同源——globalSetup 钉扎的 tmp 数据目录，fs-guard 白名单）
    recordsDir = getSubagentRecordsDir('s1')
    mkdirSync(recordsDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    // 树内 fixture 清理（globalSetup 钉扎的 tmp 数据目录内，fs-guard 白名单）
    rmSync(join(getSessionStoreDir(), 's1'), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function registeredEntry(id: string): Record<string, unknown> {
    return {
      type: 'custom', customType: 'subagent-record', id: 'e-r1', parentId: null,
      timestamp: '2026-11-01T00:00:00Z',
      data: {
        v: 2, kind: 'registered', id, agent: 'worker', task: 'Do work', slug: 'work',
        origin: 'tool', mainSessionId: 's1', depth: 0, startedAt: 1000,
      },
    }
  }

  function createdLine(id: string, seq = 1): string {
    return JSON.stringify({ type: 'subagent-events', id }) + '\n' + JSON.stringify({
      type: 'subagent-created', seq, ts: 1000 + seq, id, agent: 'worker', task: 'Do work',
      slug: 'work', origin: 'tool', mainSessionId: 's1', depth: 0, mode: 'bg', startedAt: 1000,
    }) + '\n'
  }

  it('既有事件文件行追加（主文件字节不动）→ 次查询捕获新事实且投影实例不重建', async () => {
    writeFileSync(join(recordsDir, 'sa-1.events'), createdLine('sa-1'))
    writeFileSync(sessionFile, JSON.stringify(registeredEntry('sa-1')) + '\n')
    const records = makeReconcileRecords(() => [{ id: 's1', filePath: sessionFile, cwd: tempDir }])
    const first = await records.getSubagents('s1')
    expect(first.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'running' })
    const projectionBefore = cacheProjectionOf(records)?.projection

    appendFileSync(join(recordsDir, 'sa-1.events'), JSON.stringify({
      type: 'subagent-settled', seq: 2, ts: 3000, stopReason: 'completed', endedAt: 3000, turns: 2, totalTokens: 500,
    }) + '\n')

    const second = await records.getSubagents('s1')
    expect(second.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'idle', stopReason: 'completed' })
    // 零重建：同一投影实例续读（补源 + 续读语义，无「丢弃实例 + 从头冷读」）
    expect(cacheProjectionOf(records)?.projection).toBe(projectionBefore)
  })

  it('readdir EIO（IO 真故障）不判删档：fold 保留、warn 留痕，下轮（清单无该文件）收敛为删档降级', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    writeFileSync(join(recordsDir, 'sa-1.events'), createdLine('sa-1'))
    writeFileSync(sessionFile, JSON.stringify(registeredEntry('sa-1')) + '\n')
    const records = makeReconcileRecords(() => [{ id: 's1', filePath: sessionFile, cwd: tempDir }])
    const first = await records.getSubagents('s1')
    expect(first.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'running' })

    const fs = await import('node:fs')
    const readdirSpy = vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
      const err = new Error('input/output error') as Error & { code: string }
      err.code = 'EIO'
      throw err
    })
    try {
      const duringFault = await records.getSubagents('s1')
      // 不判删档：派生态保留（running fold 值原样），warn 留痕
      expect(duringFault.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'running' })
      expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('readdir failed'))).toBe(true)
    } finally {
      readdirSpy.mockRestore()
    }

    // 下轮：readdir 恢复 + 清单无该文件（fixture 删除事件文件）→ 收敛为删档降级
    rmSync(join(recordsDir, 'sa-1.events'))
    const after = await records.getSubagents('s1')
    expect(after.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'running' }) // entry 末态（无 settled 条目）
    const cached = cacheProjectionOf(records)
    expect(cached?.projection?.sources.recordFolds.has('sa-1')).toBe(false)
    warnSpy.mockRestore()
  })
})

// ── [U3 D3] 同步预算 + 异步读入 + 原子切换（RL3/RL6/RL10）───────────────────────
// 查询通道核对段收进显式同步预算（deps.querySyncBudgetBytes 注入小阈值，fixture 用
// KB 级行构造超预算形态——单测缩数据量判据，不构造 MB 级文件）：预算内增量就地完成；
// 超预算增量与截断整建转异步执行——查询立即返回当前快照（AX1 分级契约第③级），
// 异步读入完成后原子批应用/原子切换并发一次变更信号（水位 diff 裁决帧数）。失败路径
// = 一条 warn 显形 + 零重试定时器（ADR-0122），下次查询的核对重新调度收敛。

describe('同步预算与异步读入（U3 D3）：快照应答 + 原子收敛 + 信号恰一次 + 失败显形', () => {
  /** 预算阈值注入值（B）：单条 fixture 行 ~300B，3 条即超预算。 */
  const BUDGET_BYTES = 400
  let tempDir: string
  let sessionFile: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'sync-budget-'))
    sessionFile = join(tempDir, 's1.jsonl')
    vi.useFakeTimers()
    loggerInfo.mockClear()
    loggerWarn.mockClear()
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    // 树内 fixture 清理（globalSetup 钉扎的 tmp 数据目录内，fs-guard 白名单）
    rmSync(join(getSessionStoreDir(), 's1'), { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function registeredEntry(id: string): Record<string, unknown> {
    return {
      type: 'custom', customType: 'subagent-record', id: 'e-r1', parentId: null,
      timestamp: '2026-11-01T00:00:00Z',
      data: {
        v: 2, kind: 'registered', id, agent: 'worker', task: 'Do work', slug: 'work',
        origin: 'tool', mainSessionId: 's1', depth: 0, startedAt: 1000,
      },
    }
  }

  /** v2 终态条目（pad 放大字节量构造超预算增量——~300B/条）。 */
  function bigSettledEntry(id: string, pad: string): Record<string, unknown> {
    return {
      type: 'custom', customType: 'subagent-record', id: `e-${id}`, parentId: null,
      timestamp: '2026-11-01T00:00:01Z',
      data: {
        v: 2, kind: 'settled', id, status: 'idle', stopReason: 'completed', endedAt: 2000,
        result: `result ${pad}`,
      },
    }
  }

  /** 在途任务观察面（cache.projectionAsyncRead——await 确定性完成信号用）。 */
  function cacheOf(records: SessionRecords): { projectionAsyncRead: Promise<void> | null } | undefined {
    return (records as unknown as {
      recordEntriesCaches: Map<string, { projectionAsyncRead: Promise<void> | null }>
    }).recordEntriesCaches.get('s1')
  }

  function makeBudgetRecords(): { records: SessionRecords; published: ServerMessage[] } {
    const published: ServerMessage[] = []
    const bus = {
      publish: vi.fn((_sessionId: string, message: ServerMessage) => {
        published.push(message)
      }),
    } as unknown as IMessageBus
    const deps: SessionRecordsDeps = {
      pm: { getClient: vi.fn(() => null) } as unknown as IProcessManager,
      sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath: sessionFile, cwd: tempDir }]) } as unknown as ISessionStore,
      hasSession: vi.fn(() => true),
      getMessageBus: () => bus,
      querySyncBudgetBytes: BUDGET_BYTES,
    }
    return { records: new SessionRecords(deps), published }
  }

  /** 超预算增量 fixture：3 条大 settled 条目（同 id 后到覆盖幂等，终态 idle）。 */
  function appendOversizeIncrement(): void {
    appendFileSync(
      sessionFile,
      [bigSettledEntry('sa-1', 'p1'), bigSettledEntry('sa-1', 'p2'), bigSettledEntry('sa-1', 'p3')]
        .map((e) => JSON.stringify(e)).join('\n') + '\n',
    )
  }

  it('超预算增量 → 快照应答（旧快照立即可读）→ 异步分片续读原子收敛，信号恰一次（RL3）', async () => {
    writeFileSync(sessionFile, JSON.stringify(registeredEntry('sa-1')) + '\n')
    const { records, published } = makeBudgetRecords()
    const first = await records.getSubagents('s1')
    expect(first.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'running' })
    const projectionBefore = cacheProjectionOf(records)?.projection

    appendOversizeIncrement()

    // 快照应答：查询立即返回旧快照（新事实在异步收敛前不可见——非半态，AX1 第③级）
    const during = await records.getSubagents('s1')
    expect(during.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'running' })
    expect(cacheProjectionOf(records)?.projection).toBe(projectionBefore) // 续读不换实例
    // 快照应答观测行（RL10 占比统计的采集载体）：kind/offset/size/budgetBytes 字段
    const snapshotRow = loggerInfo.mock.calls.find((args) => String(args[0]).includes('snapshot reply issued'))
    expect(snapshotRow).toBeDefined()
    expect(snapshotRow![1]).toMatchObject({ sessionId: 's1', kind: 'oversize-increment', budgetBytes: BUDGET_BYTES })
    expect((snapshotRow![1] as { size: number }).size).toBeGreaterThan((snapshotRow![1] as { offset: number }).offset ?? 0)

    // 等待在途分片任务（fs.promises 异步读盘）完成：一次性原子批应用 + 信号恰一次
    await cacheOf(records)?.projectionAsyncRead
    const frames = published.filter((m) => m.type === 'session.subagents')
    expect(frames).toHaveLength(1)
    expect((frames[0]!.payload as { subagents: Array<{ status: string }> }).subagents[0]!.status).toBe('idle')
    // 收敛完成观测行：convergeMs 字段（RL10 收敛延迟观测）
    const doneRow = loggerInfo.mock.calls.find((args) => String(args[0]).includes('resume completed'))
    expect(doneRow).toBeDefined()
    expect((doneRow![1] as { convergeMs: number }).convergeMs).toBeGreaterThanOrEqual(0)

    // 收敛后查询 = 新事实；水位已推进 → 再查询零新帧（无重复消息——检查点：发布链时序）
    expect((await records.getSubagents('s1')).records[0]).toMatchObject({ status: 'idle' })
    expect(published.filter((m) => m.type === 'session.subagents')).toHaveLength(1)
  })

  it('截断/重写（compaction）→ 快照应答 → 异步整建原子切换（换实例），信号恰一次（V4）', async () => {
    writeFileSync(sessionFile, JSON.stringify(registeredEntry('sa-1')) + '\n' + JSON.stringify(bigSettledEntry('sa-1', 'base')) + '\n')
    const { records, published } = makeBudgetRecords()
    const first = await records.getSubagents('s1')
    expect(first.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'idle' })
    const projectionBefore = cacheProjectionOf(records)?.projection

    // compaction 重写：更短内容、仅注册条目（新视图 = running 在途态）
    writeFileSync(sessionFile, JSON.stringify(registeredEntry('sa-1')) + '\n')

    // 快照应答：旧快照（idle）在在途窗口内持续可读，旧实例不 dispose
    const during = await records.getSubagents('s1')
    expect(during.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'idle' })
    expect(cacheProjectionOf(records)?.projection).toBe(projectionBefore)
    const row = loggerInfo.mock.calls.find((args) => String(args[0]).includes('snapshot reply issued'))
    expect(row![1]).toMatchObject({ kind: 'truncate-rebuild' })

    await cacheOf(records)?.projectionAsyncRead
    // 原子切换：投影实例更换（旁路构建完成接线）
    expect(cacheProjectionOf(records)?.projection).not.toBe(projectionBefore)
    const frames = published.filter((m) => m.type === 'session.subagents')
    expect(frames).toHaveLength(1)
    expect((frames[0]!.payload as { subagents: Array<{ status: string }> }).subagents[0]!.status).toBe('running')
    const doneRow = loggerInfo.mock.calls.find((args) => String(args[0]).includes('rebuild completed'))
    expect(doneRow).toBeDefined()
    expect((doneRow![1] as { convergeMs: number }).convergeMs).toBeGreaterThanOrEqual(0)
    expect((await records.getSubagents('s1')).records[0]).toMatchObject({ status: 'running' })
    expect(published.filter((m) => m.type === 'session.subagents')).toHaveLength(1)
  })

  it('预算内小增量就地续读：新事实立即可见、零快照应答行、零异步任务（RL10 占比判定的逻辑半边）', async () => {
    writeFileSync(sessionFile, JSON.stringify(registeredEntry('sa-1')) + '\n')
    const { records, published } = makeBudgetRecords()
    await records.getSubagents('s1')
    // 单条小 settled 条目（~250B < 预算 400B）
    appendFileSync(sessionFile, JSON.stringify(bigSettledEntry('sa-1', '')) + '\n')
    const second = await records.getSubagents('s1')
    expect(second.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'idle' })
    expect(loggerInfo.mock.calls.some((args) => String(args[0]).includes('snapshot reply issued'))).toBe(false)
    expect(cacheOf(records)?.projectionAsyncRead).toBeNull()
    expect(published).toHaveLength(0) // 查询通道不触发布链（V3 既有语义）
  })

  it('在途任务 + 重入查询：复用在途不重复调度，收敛一次信号一次（检查点：重入语义）', async () => {
    writeFileSync(sessionFile, JSON.stringify(registeredEntry('sa-1')) + '\n')
    const { records, published } = makeBudgetRecords()
    await records.getSubagents('s1')
    appendOversizeIncrement()

    await records.getSubagents('s1') // 调度（快照应答行 ×1）
    expect(cacheOf(records)?.projectionAsyncRead).not.toBeNull()
    await records.getSubagents('s1') // 重入：在途复用

    const rows = loggerInfo.mock.calls.filter((args) => String(args[0]).includes('snapshot reply issued'))
    expect(rows).toHaveLength(1)
    await cacheOf(records)?.projectionAsyncRead
    expect(published.filter((m) => m.type === 'session.subagents')).toHaveLength(1)
  })

  it('异步读入失败：一条 warn（含文件与恢复指引）+ 零重试定时器 + 下次查询触发收敛（V6/RL6）', async () => {
    writeFileSync(sessionFile, JSON.stringify(registeredEntry('sa-1')) + '\n')
    const { records } = makeBudgetRecords()
    await records.getSubagents('s1')
    appendOversizeIncrement()

    // 注入读错误（fixture 层）：分片任务执行期 fs.promises 的 FileHandle.read 抛 EIO
    const { open } = await import('node:fs/promises')
    const probe = await open(sessionFile, 'r')
    const fileHandleProto = Object.getPrototypeOf(probe) as { read: (...args: unknown[]) => Promise<unknown> }
    await probe.close()
    const readSpy = vi.spyOn(fileHandleProto, 'read').mockImplementation(() => {
      const err = new Error('input/output error') as Error & { code: string }
      err.code = 'EIO'
      return Promise.reject(err)
    })
    const during = await records.getSubagents('s1')
    expect(during.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'running' }) // 快照保留、不抛错
    await cacheOf(records)?.projectionAsyncRead
    readSpy.mockRestore()

    // 恰一条 warn（任务失败显形；零重试 → 无第二条）
    const warnRows = loggerWarn.mock.calls.filter((args) => String(args[0]).includes('async projection reconcile failed'))
    expect(warnRows).toHaveLength(1)
    expect(warnRows[0]![1]).toMatchObject({ sessionId: 's1', kind: 'oversize-increment', file: sessionFile })
    expect(String(warnRows[0]![0])).toContain('no retry timer')
    expect(String(warnRows[0]![0])).toContain('next query')
    // 零重试定时器：失败任务链结束后无任何残留 timer（ADR-0122）
    expect(vi.getTimerCount()).toBe(0)

    // 下次查询触发收敛：重新调度 → 读入成功 → 新事实可见
    const third = await records.getSubagents('s1')
    expect(third.records[0]).toMatchObject({ status: 'running' }) // 仍快照应答（任务重排在途）
    await cacheOf(records)?.projectionAsyncRead
    expect((await records.getSubagents('s1')).records[0]).toMatchObject({ status: 'idle' })
  })
})

// 分片扫描器行为直测：异步读盘（fs.promises）不经定时器切片——显式切回真时钟，
// 不继承外层 describe 为防抖用例设置的 fake timers。
describe('scanRecordFamilyInSegments 分片节奏（U3）：软预算行边界停 + 字节级行界', () => {
  beforeEach(() => {
    vi.useRealTimers()
  })

  function registeredEntry(id: string): Record<string, unknown> {
    return {
      type: 'custom', customType: 'subagent-record', id: 'e-r1', parentId: null,
      timestamp: '2026-11-01T00:00:00Z',
      data: { v: 2, kind: 'registered', id, agent: 'worker', task: 'Do work', slug: 'work', origin: 'tool', mainSessionId: 's1', depth: 0, startedAt: 1000 },
    }
  }
  function settledEntry(id: string, pad: string): Record<string, unknown> {
    return {
      type: 'custom', customType: 'subagent-record', id: `e-${id}`, parentId: null,
      timestamp: '2026-11-01T00:00:01Z',
      data: { v: 2, kind: 'settled', id, status: 'idle', stopReason: 'completed', endedAt: 2000, result: `result ${pad}` },
    }
  }

  it('增量 > 片预算 → 多片迭代：行边界游标衔接、hasMore 语义、跨片并集 = 全量扫描', async () => {
    expect(vi.isFakeTimers()).toBe(false)
    const dir = mkdtempSync(join(tmpdir(), 'segments-'))
    try {
      const filePath = join(dir, 'main.jsonl')
      const lines = [JSON.stringify(registeredEntry('sa-0'))]
      for (let i = 1; i <= 6; i++) lines.push(JSON.stringify(settledEntry(`sa-${i}`, 'p'.repeat(80))))
      writeFileSync(filePath, lines.join('\n') + '\n')
      const whole = scanRecordFamilyEntriesFromSessionFile(filePath)!
      expect(whole.entries.length).toBe(7)

      const segments: RecordFamilyScanResult[] = []
      for await (const scan of scanRecordFamilyInSegments(filePath, 0, 500)) {
        if (scan === null) break
        segments.push(scan)
        if (!scan.hasMore) break
      }
      expect(segments.length).toBeGreaterThan(1)
      expect(segments[segments.length - 1]!.hasMore).toBeFalsy()
      expect(segments[0]!.nextOffset).toBeLessThan(statSync(filePath).size) // 中途片停在行边界
      const merged = segments.flatMap((s) => s.entries)
      expect(merged).toEqual(whole.entries) // 跨片内容并集与全量扫描逐条等价
      expect(segments[segments.length - 1]!.nextOffset).toBe(whole.nextOffset) // 游标链衔接闭合
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('多字节字符跨块边界不截断（字节级行界：0x0A 构造性行界安全）+ 软预算超支 ≤ 一行', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'segments-utf8-'))
    try {
      const filePath = join(dir, 'main.jsonl')
      // ~450KB 单行（跨 2 个 256KiB 读块），中文字符跨块边界
      const pad = '汉'.repeat(150_000)
      writeFileSync(filePath, JSON.stringify(settledEntry('sa-1', pad)) + '\n' + JSON.stringify(registeredEntry('sa-2')) + '\n')
      const scan = scanRecordFamilyEntriesFromSessionFile(filePath)!
      expect(scan.entries.length).toBe(2)
      expect((scan.entries[0] as { data: { result: string } }).data.result).toBe(`result ${pad}`)
      // 分片形态：单行超预算 → 软预算超支到行尾（1 片取全行，不截断字符）
      const seg = scanRecordFamilyEntriesFromSessionFile(filePath, 0, { maxBytes: 500 })!
      expect((seg.entries[0] as { data: { result: string } }).data.result).toBe(`result ${pad}`)
      // 异步分片路径（fs.promises 驱动）同语义：首片止于大行行尾（不截断多字节字符），次片取余下短行
      const segments: RecordFamilyScanResult[] = []
      for await (const segment of scanRecordFamilyInSegments(filePath, 0, 500)) {
        if (segment === null) break
        segments.push(segment)
        if (!segment.hasMore) break
      }
      expect(segments).toHaveLength(2)
      expect((segments[0]!.entries[0] as { data: { result: string } }).data.result).toBe(`result ${pad}`)
      expect(segments[1]!.entries).toHaveLength(1)
      expect(segments[1]!.nextOffset).toBe(statSync(filePath).size)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

})

// ======================================================================
// ← test/subagent-extractor.test.ts
// ======================================================================

describe('subagent-extractor', () => {
// mock getSubagentSessionDir 让回退查找测试用临时目录

describe('encodeCwd', () => {
  it('encodes Unix cwd path correctly', () => {
    expect(encodeCwd('/Users/x/proj')).toBe('--Users-x-proj--')
  })

  it('encodes Windows cwd path correctly', () => {
    // C:\Users\x\proj → 去首斜杠（首字符 C 不匹配）→ : 和 \ 都替换为 - → C--Users-x-proj
    expect(encodeCwd('C:\\Users\\x\\proj')).toBe('--C--Users-x-proj--')
  })

  it('encodes path with colon', () => {
    expect(encodeCwd('/a:b/c')).toBe('--a-b-c--')
  })
})

describe('scanSubagentEntries 文件条目解析', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'subagent-test-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('extracts background subagent with bg-notify status update', () => {
    const sessionFile = join(tempDir, 'bg-session.jsonl')
    const subagentSessionFile = '/data/subagents/sessions/bg1.jsonl'
    const bgSubagentId = 'bg-xxx-1-1234567890'

    const toolCallId = 'call_bg1'
    const entries = [
      { type: 'session', id: 'main-2', cwd: '/proj', timestamp: '2026-07-11T06:00:00Z' },
      {
        type: 'message',
        id: 'msg-1',
        timestamp: '2026-07-11T06:38:29Z',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: toolCallId,
              name: 'subagent',
              arguments: {
                action: 'start',
                startParam: {
                  agent: 'worker',
                  slug: 'modify-gate',
                  task: 'Modify gate.ts',
                },
              },
            },
          ],
        },
      },
      {
        type: 'message',
        id: 'msg-2',
        timestamp: '2026-07-11T06:38:30Z',
        message: {
          role: 'toolResult',
          toolCallId: toolCallId,
          toolName: 'subagent',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                action: 'start',
                subagentId: bgSubagentId,
                sessionFile: null,
                bgResponse: {
                  status: 'running',
                  message: 'detached, will notify on completion',
                },
              }),
            },
          ],
        },
      },
      // list response updates sessionFile + status
      {
        type: 'message',
        id: 'msg-3',
        timestamp: '2026-07-11T06:40:00Z',
        message: {
          role: 'toolResult',
          toolCallId: 'call_list1',
          toolName: 'subagent',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                action: 'list',
                subagentId: null,
                sessionFile: null,
                listResponse: {
                  running: 1,
                  items: [
                    {
                      subagentId: bgSubagentId,
                      agent: 'worker',
                      status: 'running',
                      sessionFile: subagentSessionFile,
                      model: 'mimo-router/mimo-v2.6-flash',
                      totalTokens: 567852,
                      duration: 86,
                    },
                  ],
                },
              }),
            },
          ],
        },
      },
      // bg-notify marks as done
      {
        type: 'custom_message',
        customType: 'subagent-bg-notify',
        content: 'Subagent "worker" completed.',
        details: {
          id: bgSubagentId,
          status: 'done',
          agent: 'worker',
          model: 'mimo-router/mimo-v2.6-flash',
          startedAt: 1783751909029,
          endedAt: 1783752218705,
        },
        timestamp: '2026-07-11T07:03:38Z',
      },
    ]

    writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join('\n'))

    const { records } = extractSubagentsFromSessionFile(sessionFile)

    expect(records).toHaveLength(1)
    const r = records[0]
    expect(r.subagentId).toBe(bgSubagentId)
    // [U6/D5] legacy done 归一为 idle + stopReason:'completed' 合成
    expect(r.status).toBe('idle')
    expect(r.stopReason).toBe('completed')
    expect(r.sessionFile).toBe(subagentSessionFile)
    expect(r.agent).toBe('worker')
    expect(r.slug).toBe('modify-gate')
    expect(r.task).toBe('Modify gate.ts')
    expect(r.totalTokens).toBe(567852)
    expect(r.elapsedSeconds).toBe(86)
    expect(r.startedAt).toBe(1783751909029)
    expect(r.endedAt).toBe(1783752218705)
  })

  it('slug 缺失时兜底空串（旧 session JSONL 兼容）', () => {
    const sessionFile = join(tempDir, 'no-slug.jsonl')
    const bgSubagentId = 'bg-noslug-1'
    const toolCallId = 'call_ns1'

    const entries = [
      { type: 'session', id: 'main-ns', cwd: '/proj', timestamp: '2026-07-11T06:00:00Z' },
      {
        type: 'message',
        id: 'msg-1',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: toolCallId,
              name: 'subagent',
              // 旧格式：startParam 无 slug
              arguments: { action: 'start', startParam: { agent: 'worker', task: 'Old task' } },
            },
          ],
        },
      },
      {
        type: 'message',
        id: 'msg-2',
        message: {
          role: 'toolResult',
          toolCallId,
          toolName: 'subagent',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                action: 'start',
                subagentId: bgSubagentId,
                sessionFile: null,
                bgResponse: { status: 'running', message: 'detached' },
              }),
            },
          ],
        },
      },
    ]

    writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join('\n'))

    const { records } = extractSubagentsFromSessionFile(sessionFile)
    expect(records).toHaveLength(1)
    expect(records[0].slug).toBe('')
    expect(records[0].task).toBe('Old task')
  })

  it('returns empty array for file with no subagent calls', () => {
    const sessionFile = join(tempDir, 'no-subagent.jsonl')
    const entries = [
      { type: 'session', id: 'main-3', cwd: '/proj', timestamp: '2026-07-10T10:00:00Z' },
      {
        type: 'message',
        id: 'msg-1',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Hello' }],
        },
      },
      {
        type: 'message',
        id: 'msg-2',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Hi there' }],
        },
      },
    ]

    writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join('\n'))

    const { records } = extractSubagentsFromSessionFile(sessionFile)
    expect(records).toHaveLength(0)
  })

  it('returns empty array for non-existent file', () => {
    const { records, oversize } = extractSubagentsFromSessionFile('/nonexistent/path/file.jsonl')
    expect(records).toHaveLength(0)
    // ENOENT 走原读路径（stat 预检失败不引入新抛错/新标记）——非降级形态
    expect(oversize).toBe(false)
  })

  it('废弃 32MB 阈值：>32MB 文件流式扫描不降级，完整提取首行合法 v2 注册条目', () => {
    const sessionFile = join(tempDir, 'oversize-session.jsonl')
    const recordLine = JSON.stringify({
      type: 'custom',
      customType: SUBAGENT_RECORD_CUSTOM_TYPE,
      id: 'e-oversize',
      parentId: null,
      timestamp: '2026-09-26T00:00:00Z',
      data: {
        v: 2,
        kind: 'registered',
        id: 'sub-oversize-guard',
        agent: 'worker',
        task: 'huge',
        slug: 'huge',
        origin: 'tool',
        mainSessionId: 's1',
        depth: 0,
        startedAt: 1000,
      },
    })
    // 写一行 33MB 合法 JSON 填充行（带换行符，预过滤不命中）使文件超旧 32MB 阈值
    const padLine = JSON.stringify({ type: 'message', id: 'pad', message: { role: 'user', content: 'x'.repeat(33 * 1024 * 1024) } })
    writeFileSync(sessionFile, recordLine + '\n' + padLine + '\n')

    const scan = scanRecordFamilyEntriesFromSessionFile(sessionFile)
    expect(scan).not.toBeNull()
    const records = scanSubagentEntries(scan.entries)
    expect(records).toHaveLength(1)
    expect(records[0].subagentId).toBe('sub-oversize-guard')
  })

  it('常规大小文件正常提取子代理', () => {
    const sessionFile = join(tempDir, 'normal-session.jsonl')
    const entries = [
      {
        type: 'custom',
        customType: SUBAGENT_RECORD_CUSTOM_TYPE,
        id: 'e-normal',
        parentId: null,
        timestamp: '2026-07-11T06:00:00Z',
        data: {
          v: 2,
          kind: 'registered',
          id: 'sub-normal',
          agent: 'worker',
          task: 't',
          slug: 't',
          origin: 'tool',
          mainSessionId: 's1',
          depth: 0,
          startedAt: 1000,
        },
      },
    ]
    writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join('\n'))

    const { records, oversize } = extractSubagentsFromSessionFile(sessionFile)

    expect(oversize).toBe(false)
    expect(records).toHaveLength(1)
    expect(records[0].subagentId).toBe('sub-normal')
  })

  it('handles failed background subagent (bg-notify status=failed)', () => {
    const sessionFile = join(tempDir, 'failed-bg.jsonl')
    const bgSubagentId = 'bg-fail-1-9999999999'
    const toolCallId = 'call_fail1'

    const entries = [
      { type: 'session', id: 'main-4', cwd: '/proj', timestamp: '2026-07-10T10:00:00Z' },
      {
        type: 'message',
        id: 'msg-1',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: toolCallId,
              name: 'subagent',
              arguments: {
                action: 'start',
                startParam: { agent: 'reviewer', slug: 'review-code', task: 'Review code' },
              },
            },
          ],
        },
      },
      {
        type: 'message',
        id: 'msg-2',
        message: {
          role: 'toolResult',
          toolCallId,
          toolName: 'subagent',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                action: 'start',
                subagentId: bgSubagentId,
                sessionFile: null,
                bgResponse: { status: 'running', message: 'detached' },
              }),
            },
          ],
        },
      },
      // bg-notify marks as failed
      {
        type: 'custom_message',
        customType: 'subagent-bg-notify',
        content: 'Subagent failed.',
        details: {
          id: bgSubagentId,
          status: 'failed',
          agent: 'reviewer',
          error: 'Model timeout',
          startedAt: 1783751909029,
          endedAt: 1783752218705,
        },
        timestamp: '2026-07-11T07:03:38Z',
      },
    ]

    writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join('\n'))

    const { records } = extractSubagentsFromSessionFile(sessionFile)
    expect(records).toHaveLength(1)
    // [U6/D5] legacy failed 归一为 idle + stopReason:'failed' 合成
    expect(records[0].status).toBe('idle')
    expect(records[0].stopReason).toBe('failed')
    expect(records[0].error).toBe('Model timeout')
    expect(records[0].slug).toBe('review-code')
  })

  // v4 B-1：closed 统一终态携带 closedReason，extractor 映射到 Subagent 供 renderer 派生展示
  it('v4 closed 终态 bg-notify（closedReason=gc + error）→ 映射出 status=closed + closedReason + error', () => {
    const sessionFile = join(tempDir, 'closed-bg.jsonl')
    const bgSubagentId = 'bg-closed-1-8888888888'
    const toolCallId = 'call_closed1'

    const entries = [
      { type: 'session', id: 'main-5', cwd: '/proj', timestamp: '2026-07-10T10:00:00Z' },
      {
        type: 'message',
        id: 'msg-1',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: toolCallId,
              name: 'subagent',
              arguments: {
                action: 'start',
                startParam: { agent: 'reviewer', slug: 'review-v4', task: 'Review code' },
              },
            },
          ],
        },
      },
      {
        type: 'message',
        id: 'msg-2',
        message: {
          role: 'toolResult',
          toolCallId,
          toolName: 'subagent',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                action: 'start',
                subagentId: bgSubagentId,
                sessionFile: null,
                bgResponse: { status: 'running', message: 'detached' },
              }),
            },
          ],
        },
      },
      {
        type: 'custom_message',
        customType: 'subagent-bg-notify',
        content: 'Subagent closed.',
        details: {
          id: bgSubagentId,
          status: 'closed',
          closedReason: 'gc',
          agent: 'reviewer',
          error: 'provider 429',
          startedAt: 1783751909029,
          endedAt: 1783752218705,
        },
        timestamp: '2026-07-11T07:03:38Z',
      },
    ]

    writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join('\n'))

    const { records } = extractSubagentsFromSessionFile(sessionFile)
    expect(records).toHaveLength(1)
    // [U6/D5] legacy closed 归一为 idle + closedReason 保留（诊断位）+ deriveClosedDisplay
    // 派生 stopReason（gc + error → failed）
    expect(records[0].status).toBe('idle')
    expect(records[0].closedReason).toBe('gc')
    expect(records[0].stopReason).toBe('failed')
    expect(records[0].error).toBe('provider 429')
  })

  // 与实时路径（event-interpreter handleSubagentBgNotify）同构检查：closedReason 仅
  // status === 'closed' 时派生视图。最后一条 notify 为 running（轮次完成通知）时：
  // 1) notify 自身异常携带的 closedReason 被丢弃；2) 不从早先 list item（closed）兜底。
  it('running 终态检查：最后 notify 为 running 时 closedReason 不映射（无 running + closedReason 脏组合）', () => {
    const sessionFile = join(tempDir, 'running-guard.jsonl')
    const bgSubagentId = 'bg-run-guard-1-7777777777'
    const toolCallId = 'call_runguard'
    const entries = [
      { type: 'session', id: 'main-rg', cwd: '/proj', timestamp: '2026-07-11T06:00:00Z' },
      {
        type: 'message',
        id: 'msg-1',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: toolCallId,
              name: 'subagent',
              arguments: {
                action: 'start',
                startParam: { agent: 'worker', slug: 'chat-loop', task: 'Chat task' },
              },
            },
          ],
        },
      },
      {
        type: 'message',
        id: 'msg-2',
        message: {
          role: 'toolResult',
          toolCallId,
          toolName: 'subagent',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                action: 'start',
                subagentId: bgSubagentId,
                sessionFile: null,
                bgResponse: { status: 'running', message: 'detached' },
              }),
            },
          ],
        },
      },
      // 早先 list：item 已 closed + closedReason（此后的轮次通知会覆盖为 running）
      {
        type: 'message',
        id: 'msg-3',
        message: {
          role: 'toolResult',
          toolCallId: 'call_list_rg',
          toolName: 'subagent',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                action: 'list',
                subagentId: null,
                sessionFile: null,
                listResponse: {
                  running: 0,
                  items: [
                    {
                      subagentId: bgSubagentId,
                      agent: 'worker',
                      status: 'closed',
                      closedReason: 'user-close',
                    },
                  ],
                },
              }),
            },
          ],
        },
      },
      // 最后一条 notify：status running（对话模式轮次完成通知），异常携带 closedReason 残留
      {
        type: 'custom_message',
        customType: 'subagent-bg-notify',
        details: { id: bgSubagentId, status: 'running', closedReason: 'gc', agent: 'worker', turn: 2, startedAt: 1783751909029 },
        timestamp: '2026-07-11T07:00:00Z',
      },
    ]

    writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join('\n'))

    const { records } = extractSubagentsFromSessionFile(sessionFile)
    expect(records).toHaveLength(1)
    expect(records[0].status).toBe('running')
    // 检查生效：notify 异常残留与 listItem 兜底都不进入输出
    expect(records[0].closedReason).toBeUndefined()
  })

  it('extracts multiple background subagents', () => {
    const sessionFile = join(tempDir, 'multi-bg.jsonl')

    const entries = [
      { type: 'session', id: 'main-5', cwd: '/proj', timestamp: '2026-07-10T10:00:00Z' },
      // first subagent
      {
        type: 'message',
        id: 'msg-1',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'call_a',
              name: 'subagent',
              arguments: {
                action: 'start',
                startParam: { agent: 'reviewer', slug: 'task-a', task: 'Task A' },
              },
            },
          ],
        },
      },
      {
        type: 'message',
        id: 'msg-2',
        message: {
          role: 'toolResult',
          toolCallId: 'call_a',
          toolName: 'subagent',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                action: 'start',
                subagentId: 'bg-a-1-111',
                sessionFile: '/data/a.jsonl',
                bgResponse: { status: 'running', message: 'detached' },
              }),
            },
          ],
        },
      },
      // second subagent
      {
        type: 'message',
        id: 'msg-3',
        message: {
          role: 'assistant',
          content: [
            {
              type: 'toolCall',
              id: 'call_b',
              name: 'subagent',
              arguments: {
                action: 'start',
                startParam: { agent: 'general-purpose', slug: 'task-b', task: 'Task B' },
              },
            },
          ],
        },
      },
      {
        type: 'message',
        id: 'msg-4',
        message: {
          role: 'toolResult',
          toolCallId: 'call_b',
          toolName: 'subagent',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                action: 'start',
                subagentId: 'bg-b-2-222',
                sessionFile: '/data/b.jsonl',
                bgResponse: { status: 'running', message: 'detached' },
              }),
            },
          ],
        },
      },
      // bg-notify for both
      {
        type: 'custom_message',
        customType: 'subagent-bg-notify',
        details: { id: 'bg-a-1-111', status: 'done', agent: 'reviewer', startedAt: 1783751000000, endedAt: 1783751060000 },
        timestamp: '2026-07-10T10:10:00Z',
      },
      {
        type: 'custom_message',
        customType: 'subagent-bg-notify',
        details: { id: 'bg-b-2-222', status: 'done', agent: 'general-purpose', startedAt: 1783751100000, endedAt: 1783751220000 },
        timestamp: '2026-07-10T10:20:00Z',
      },
    ]

    writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join('\n'))

    const { records } = extractSubagentsFromSessionFile(sessionFile)
    expect(records).toHaveLength(2)
    expect(records[0].subagentId).toBe('bg-a-1-111')
    expect(records[0].agent).toBe('reviewer')
    expect(records[0].slug).toBe('task-a')
    expect(records[1].subagentId).toBe('bg-b-2-222')
    expect(records[1].agent).toBe('general-purpose')
    expect(records[1].slug).toBe('task-b')
  })

  it('startParam.agent 缺失时 agent 兜底为 general-purpose（对齐 pi DEFAULT_AGENT_NAME）', () => {
    const sessionFile = join(tempDir, 'no-agent.jsonl')
    const subagentId = 'bg-noagent-1'
    const toolCallId = 'call-noagent'
    const entries = [
      { type: 'session', id: 'main', cwd: '/proj', timestamp: '2026-07-11T06:00:00Z' },
      {
        type: 'message', id: 'm1', timestamp: '2026-07-11T06:38:29Z',
        message: {
          role: 'assistant',
          content: [{
            type: 'toolCall', id: toolCallId, name: 'subagent',
            // startParam 不带 agent —— 模拟 LLM 省略 agent 参数（实测最常见情况）
            arguments: { action: 'start', startParam: { slug: 'task-x', task: 'Do X' } },
          }],
        },
      },
      {
        type: 'message', id: 'm2', timestamp: '2026-07-11T06:38:30Z',
        message: {
          role: 'toolResult', toolCallId, toolName: 'subagent',
          content: [{ type: 'text', text: JSON.stringify({
            action: 'start', subagentId, sessionFile: null,
            bgResponse: { status: 'running', message: 'detached' },
          }) }],
        },
      },
      {
        type: 'custom_message', customType: 'subagent-bg-notify',
        details: { id: subagentId, status: 'running', agent: 'general-purpose', startedAt: 1783751909029 },
        timestamp: '2026-07-11T06:38:31Z',
      },
    ]

    writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join('\n'))
    const { records } = extractSubagentsFromSessionFile(sessionFile)

    expect(records).toHaveLength(1)
    // 不再是 'unknown'，对齐 pi 的 DEFAULT_AGENT_NAME
    expect(records[0].agent).toBe('general-purpose')
  })

  it('batch 形态 bg-notify → 多个 subagent 终态都被更新（pi notifier 60s 合并窗口）', () => {
    const sessionFile = join(tempDir, 'batch-notify.jsonl')
    const idA = 'bg-batch-a'
    const idB = 'bg-batch-b'
    const entries = [
      { type: 'session', id: 'main', cwd: '/proj', timestamp: '2026-07-11T06:00:00Z' },
      // subagent A
      {
        type: 'message', id: 'm1', timestamp: '2026-07-11T06:38:29Z',
        message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call-a', name: 'subagent',
          arguments: { action: 'start', startParam: { agent: 'worker', slug: 'a', task: 'A' } } }] },
      },
      {
        type: 'message', id: 'm2', timestamp: '2026-07-11T06:38:30Z',
        message: { role: 'toolResult', toolCallId: 'call-a', toolName: 'subagent',
          content: [{ type: 'text', text: JSON.stringify({
            action: 'start', subagentId: idA, sessionFile: null,
            bgResponse: { status: 'running', message: 'detached' },
          }) }] },
      },
      // subagent B
      {
        type: 'message', id: 'm3', timestamp: '2026-07-11T06:38:31Z',
        message: { role: 'assistant', content: [{ type: 'toolCall', id: 'call-b', name: 'subagent',
          arguments: { action: 'start', startParam: { agent: 'researcher', slug: 'b', task: 'B' } } }] },
      },
      {
        type: 'message', id: 'm4', timestamp: '2026-07-11T06:38:32Z',
        message: { role: 'toolResult', toolCallId: 'call-b', toolName: 'subagent',
          content: [{ type: 'text', text: JSON.stringify({
            action: 'start', subagentId: idB, sessionFile: null,
            bgResponse: { status: 'running', message: 'detached' },
          }) }] },
      },
      // batch bg-notify —— 60s 内两个 subagent 完成合并成 {batch:true, items:[...]}
      {
        type: 'custom_message', customType: 'subagent-bg-notify',
        details: { batch: true, items: [
          { id: idA, status: 'done', agent: 'worker', startedAt: 1783751900000, endedAt: 1783752000000 },
          { id: idB, status: 'done', agent: 'researcher', startedAt: 1783751901000, endedAt: 1783752001000 },
        ] },
        timestamp: '2026-07-11T07:00:00Z',
      },
    ]

    writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join('\n'))
    const { records } = extractSubagentsFromSessionFile(sessionFile)

    expect(records).toHaveLength(2)
    const a = records.find((r) => r.subagentId === idA)
    const b = records.find((r) => r.subagentId === idB)
    // batch 形态下两个 subagent 都被更新为终态（不再整批丢弃）[U6/D5] done → idle
    expect(a?.status).toBe('idle')
    expect(a?.agent).toBe('worker')
    expect(a?.endedAt).toBe(1783752000000)
    expect(b?.status).toBe('idle')
    expect(b?.agent).toBe('researcher')
    expect(b?.endedAt).toBe(1783752001000)
  })

  it('bg-notify.agent 优先于 startParam.agent（pi 执行期回传覆盖 LLM 入参）', () => {
    const sessionFile = join(tempDir, 'agent-override.jsonl')
    const subagentId = 'bg-override-1'
    const toolCallId = 'call-override'
    const entries = [
      { type: 'session', id: 'main', cwd: '/proj', timestamp: '2026-07-11T06:00:00Z' },
      {
        type: 'message', id: 'm1', timestamp: '2026-07-11T06:38:29Z',
        message: { role: 'assistant', content: [{ type: 'toolCall', id: toolCallId, name: 'subagent',
          // LLM 声明 general-purpose
          arguments: { action: 'start', startParam: { agent: 'general-purpose', slug: 'x', task: 'X' } } }] },
      },
      {
        type: 'message', id: 'm2', timestamp: '2026-07-11T06:38:30Z',
        message: { role: 'toolResult', toolCallId, toolName: 'subagent',
          content: [{ type: 'text', text: JSON.stringify({
            action: 'start', subagentId, sessionFile: null,
            bgResponse: { status: 'running', message: 'detached' },
          }) }] },
      },
      {
        type: 'custom_message', customType: 'subagent-bg-notify',
        // pi 回传的真实 agent 是 'researcher'，覆盖 startParam 的 'general-purpose'
        details: { id: subagentId, status: 'done', agent: 'researcher', startedAt: 1783751900000, endedAt: 1783752000000 },
        timestamp: '2026-07-11T07:00:00Z',
      },
    ]

    writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join('\n'))
    const { records } = extractSubagentsFromSessionFile(sessionFile)

    expect(records).toHaveLength(1)
    // agent 是 notify.agent（真实值），不是 startParam.agent
    expect(records[0].agent).toBe('researcher')
  })
})

describe('extractSubagentsFromSessionFile — background sessionFile 回退查找', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'subagent-fallback-'))
    mockSubagentDir.dir = join(tempDir, 'subagents-sessions')
    mkdirSync(mockSubagentDir.dir, { recursive: true })
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    mockSubagentDir.dir = ''
  })

  it('sessionFile=null 时用 startedAt 时间戳匹配 subagent JSONL 文件', () => {
    const sessionFile = join(tempDir, 'bg-no-sessionfile.jsonl')
    const subagentJsonl = join(mockSubagentDir.dir, '2026-07-12T17-09-01-293Z_019f574d-c0ed.jsonl')
    writeFileSync(subagentJsonl, JSON.stringify({ type: 'session', id: 'sub-1', cwd: '/proj', timestamp: '2026-07-12T17:09:01Z' }) + '\n')

    const bgSubagentId = 'bg-fallback-1-1783876141075'
    const toolCallId = 'call_fb1'
    const entries = [
      { type: 'session', id: 'main-fb', cwd: '/proj', timestamp: '2026-07-12T17:08:53Z' },
      {
        type: 'message',
        id: 'msg-1',
        message: {
          role: 'assistant',
          content: [{
            type: 'toolCall', id: toolCallId, name: 'subagent',
            arguments: { action: 'start', startParam: { agent: 'general-purpose', slug: 'scan-dir', task: 'Scan directory' } },
          }],
        },
      },
      {
        type: 'message',
        id: 'msg-2',
        message: {
          role: 'toolResult', toolCallId, toolName: 'subagent',
          content: [{ type: 'text', text: JSON.stringify({
            action: 'start', subagentId: bgSubagentId, sessionFile: null,
            bgResponse: { status: 'running', message: 'detached' },
          }) }],
        },
      },
      {
        type: 'custom_message',
        customType: 'subagent-bg-notify',
        content: 'Subagent completed.',
        details: {
          id: bgSubagentId, status: 'done', agent: 'general-purpose',
          model: 'test/model', startedAt: 1783876141075, endedAt: 1783876149814,
        },
        timestamp: '2026-07-12T17:09:09Z',
      },
    ]

    writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join('\n'))

    const { records } = extractSubagentsFromSessionFile(sessionFile)
    expect(records).toHaveLength(1)
    expect(records[0].sessionFile).not.toBeNull()
    expect(records[0].sessionFile).toBe(subagentJsonl)
    expect(records[0].status).toBe('idle')
    expect(records[0].slug).toBe('scan-dir')
  })

  // [W1 / D3] 子代理事件文件族（<sa-id>.events，无 .jsonl 后缀）结构性忽略断言：
  // 后缀白名单天然排除；显式断言防未来通配规则回归把事件行当 session 行误读。
  it('[W1] 目录内 *.events 文件族被结构性忽略（匹配不命中事件文件；纯 .events 目录 → null）', () => {
    // 共存形态：jsonl 与 .events 同目录（子代理目录与本目录同 cwd 树相邻）——匹配只落 jsonl
    writeFileSync(join(mockSubagentDir.dir, 'sa-9.events'), '{"type":"record-run-log","id":"sa-9"}\n')
    const subagentJsonl = join(mockSubagentDir.dir, '2026-07-12T17-09-01-293Z_019f574d-c0ed.jsonl')
    writeFileSync(subagentJsonl, JSON.stringify({ type: 'session', id: 'sub-1', cwd: '/proj', timestamp: '2026-07-12T17:09:01Z' }) + '\n')
    const sessionFile = join(tempDir, 'events-coexist.jsonl')
    writeFileSync(sessionFile, [
      JSON.stringify({ type: 'session', id: 'main-ev', cwd: '/proj', timestamp: '2026-07-12T17:08:53Z' }),
      JSON.stringify({
        type: 'message', id: 'msg-1',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'call_ev', name: 'subagent', arguments: { action: 'start', startParam: { agent: 'worker', slug: 's', task: 't' } } }],
        },
      }),
      JSON.stringify({
        type: 'message', id: 'msg-2',
        message: {
          role: 'toolResult', toolCallId: 'call_ev', toolName: 'subagent',
          content: [{ type: 'text', text: JSON.stringify({ action: 'start', subagentId: 'bg-ev-1-1783876141075', sessionFile: null, bgResponse: { status: 'running' } }) }],
        },
      }),
    ].join('\n'))

    const { records } = extractSubagentsFromSessionFile(sessionFile)
    expect(records).toHaveLength(1)
    expect(records[0].sessionFile).toBe(subagentJsonl)

    // 纯 .events 目录：无 jsonl 可匹配 → null（事件文件不被时间戳匹配捡起）
    rmSync(subagentJsonl, { force: true, maxRetries: 5, retryDelay: 20 })
    const after = extractSubagentsFromSessionFile(sessionFile)
    expect(after.records[0].sessionFile).toBeNull()
  })

  it('目录不存在时 sessionFile 保持 null', () => {
    const sessionFile = join(tempDir, 'no-dir.jsonl')
    mockSubagentDir.dir = join(tempDir, 'nonexistent-dir')

    const bgSubagentId = 'bg-nodir-1'
    const toolCallId = 'call_nd1'
    const entries = [
      { type: 'session', id: 'main-nd', cwd: '/proj', timestamp: '2026-07-12T17:08:53Z' },
      {
        type: 'message',
        id: 'msg-1',
        message: {
          role: 'assistant',
          content: [{
            type: 'toolCall', id: toolCallId, name: 'subagent',
            arguments: { action: 'start', startParam: { agent: 'worker', slug: 'do-stuff', task: 'Do stuff' } },
          }],
        },
      },
      {
        type: 'message',
        id: 'msg-2',
        message: {
          role: 'toolResult', toolCallId, toolName: 'subagent',
          content: [{ type: 'text', text: JSON.stringify({
            action: 'start', subagentId: bgSubagentId, sessionFile: null,
            bgResponse: { status: 'running', message: 'detached' },
          }) }],
        },
      },
    ]

    writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join('\n'))

    const { records } = extractSubagentsFromSessionFile(sessionFile)
    expect(records).toHaveLength(1)
    expect(records[0].sessionFile).toBeNull()
  })
})

// ── scanSubagentEntries（entry 扫描器：v2 自描述优先 + legacy 兜底）─────────────
describe('scanSubagentEntries（entry 扫描器：v2 自描述优先 + legacy 兜底）', () => {
  /** v2 注册条目 entry（身份域定身份；data 覆写供透传用例） */
  function registeredEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      type: 'custom',
      customType: SUBAGENT_RECORD_CUSTOM_TYPE,
      id: 'e-1',
      parentId: null,
      timestamp: '2026-08-19T00:00:00Z',
      data: {
        v: 2,
        kind: 'registered',
        id: 'sa-1',
        agent: 'worker',
        task: 'Do work',
        slug: 'work',
        origin: 'tool',
        mainSessionId: 's1',
        depth: 0,
        startedAt: 1000,
        ...overrides,
      },
    }
  }

  /** v2 终态条目 entry（终局域；终态条目在场即 idle，条目 status 值不参与判据） */
  function settledEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      type: 'custom',
      customType: SUBAGENT_RECORD_CUSTOM_TYPE,
      id: 'e-2',
      parentId: null,
      timestamp: '2026-08-19T00:00:01Z',
      data: {
        v: 2,
        kind: 'settled',
        id: 'sa-1',
        status: 'idle',
        stopReason: 'interrupted',
        endedAt: 61000,
        turns: 9,
        totalTokens: 1234,
        model: 'p/m',
        thinkingLevel: 'low',
        sessionFile: '/data/sa-1.jsonl',
        result: 'full result text',
        ...overrides,
      },
    }
  }

  it('自描述命中：v2 条目对 → Subagent 全字段派生视图（身份 / 终局 / 统计 / 引擎锚）', () => {
    const engineHandle = { sessionRef: { sessionId: 'z-1', dbPath: '/db/z.sqlite' }, poolKey: 'shared' }
    const records = scanSubagentEntries([
      { type: 'session', id: 's', cwd: '/proj', timestamp: '2026-08-19T00:00:00Z' },
      registeredEntry({ origin: 'workflow', parentRunId: 'run-1', stepIndex: 2 }),
      settledEntry({ stopReason: 'completed', error: 'boom', engine: 'zcode', engineHandle }),
    ])

    // toEqual 忽略显式 undefined 键；v1 专有字段（closedReason 等）
    // 在 v2 条目无载体——不在本断言内
    expect(records).toEqual([{
      subagentId: 'sa-1',
      sessionFile: '/data/sa-1.jsonl',
      agent: 'worker',
      slug: 'work',
      task: 'Do work',
      status: 'idle',
      stopReason: 'completed',
      turns: 9,
      totalTokens: 1234,
      model: 'p/m',
      thinkingLevel: 'low',
      startedAt: 1000,
      endedAt: 61000,
      // elapsedSeconds 派生：条目无 duration 字段，从 startedAt/endedAt 差值（60s）
      elapsedSeconds: 60,
      error: 'boom',
      result: 'full result text',
      origin: 'workflow',
      parentRunId: 'run-1',
      stepIndex: 2,
      engine: 'zcode',
      engineHandle,
    }])
  })

  it('同 id 后到覆盖：同族条目各取最后一条（注册定身份 / 终态定终局），仅有注册条目 → running', () => {
    const records = scanSubagentEntries([
      registeredEntry({ agent: 'w1' }),
      registeredEntry({ agent: 'w2' }),
      settledEntry({ stopReason: 'interrupted' }),
      settledEntry({ stopReason: 'completed' }),
      registeredEntry({ id: 'sa-running', agent: 'w3' }),
    ])

    expect(records).toHaveLength(2)
    const settled = records.find((r) => r.subagentId === 'sa-1')
    expect(settled?.agent).toBe('w2') // 后到的注册条目定身份
    expect(settled?.stopReason).toBe('completed') // 后到的终态条目定终局
    expect(settled?.status).toBe('idle')

    const running = records.find((r) => r.subagentId === 'sa-running')
    expect(running?.status).toBe('running')
    expect(running?.stopReason).toBeUndefined()
    expect(running?.endedAt).toBeUndefined()
    expect(running?.sessionFile).toBeNull()
  })

  it('两态派生视图：终态条目在场 → idle + stopReason 原样下行；无终态条目 → running 且终局字段全空', () => {
    const idle = scanSubagentEntries([
      registeredEntry({ id: 'sa-idle' }),
      settledEntry({ id: 'sa-idle', stopReason: 'interrupted-by-restart' }),
    ])
    expect(idle[0]!.status).toBe('idle')
    expect(idle[0]!.stopReason).toBe('interrupted-by-restart')

    const running = scanSubagentEntries([registeredEntry({ id: 'sa-running' })])
    expect(running[0]!.status).toBe('running')
    expect(running[0]!.stopReason).toBeUndefined()
    expect(running[0]!.error).toBeUndefined()
    expect(running[0]!.result).toBeUndefined()
  })

  it('stopReason 来源单一（仅终态条目）：注册条目上的 stopReason 不读；终态值 string 宽透传不派生/不收窄', () => {
    // W4 死亡纳管态（running + stopReason）在 v2 无载体：running 判据 = 无终态条目，
    // 故「running + stopReason」脏组合读侧构造性不可达
    const running = scanSubagentEntries([registeredEntry({ id: 'sa-rf', stopReason: 'failed' })])
    expect(running[0]!.status).toBe('running')
    expect(running[0]!.stopReason).toBeUndefined()

    // 词表外/新增展示值 string 宽透传（shared 契约不因收窄丢字段）
    const settled = scanSubagentEntries([
      registeredEntry({ id: 'sa-s' }),
      settledEntry({ id: 'sa-s', stopReason: 'some-future-reason' }),
    ])
    expect(settled[0]!.status).toBe('idle')
    expect(settled[0]!.stopReason).toBe('some-future-reason')
  })

  it('不认识的版本/形态 entry 跳过（v1 已删快照 → future-v；v2 无 kind → unknown-kind）→ 全部无效落 legacy 兜底', () => {
    const legacyEntries = [
      {
        type: 'message', id: 'm-0', timestamp: '2026-07-11T06:38:28Z',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'call-1', name: 'subagent', arguments: { action: 'start', startParam: { agent: 'worker', slug: 's', task: 't' } } }],
        },
      },
      {
        type: 'message', id: 'm-1', timestamp: '2026-07-11T06:38:29Z',
        message: {
          role: 'toolResult', toolCallId: 'call-1', toolName: 'subagent',
          content: [{ type: 'text', text: JSON.stringify({ action: 'start', subagentId: 'bg-legacy-1', sessionFile: null, bgResponse: { status: 'running' } }) }],
        },
      },
    ]
    // warn 留证（版本漂移可观测）——静音输出，形状断言归 guards 文件
    const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined)
    try {
      const records = scanSubagentEntries([
        // v1 全量快照形态（已删）：按版本判别跳过而非猜测
        { type: 'custom', customType: SUBAGENT_RECORD_CUSTOM_TYPE, data: { v: 1, id: 'sa-v1', status: 'running' } },
        // 当前版本但 kind 不在词表（半写/形态损坏）
        { type: 'custom', customType: SUBAGENT_RECORD_CUSTOM_TYPE, data: { v: 2, id: 'sa-no-kind' } },
        ...legacyEntries,
      ])

      // 自描述无命中 → legacy 兜底产出（数据滞后但可用）
      expect(records).toHaveLength(1)
      expect(records[0]!.subagentId).toBe('bg-legacy-1')
      expect(records[0]!.status).toBe('running')
    } finally {
      warn.mockRestore()
    }
  })

  it('无自描述 entry 的旧 session → legacy 解析（toolCall/toolResult 配对路径，D4 降级表现）', () => {
    const records = scanSubagentEntries([
      {
        type: 'message', id: 'm-0', timestamp: '2026-07-11T06:38:29Z',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'call-1', name: 'subagent', arguments: { action: 'start', startParam: { agent: 'worker', slug: 's', task: 't' } } }],
        },
      },
      {
        type: 'message', id: 'm-1', timestamp: '2026-07-11T06:38:30Z',
        message: {
          role: 'toolResult', toolCallId: 'call-1', toolName: 'subagent',
          content: [{ type: 'text', text: JSON.stringify({ action: 'start', subagentId: 'bg-legacy-2', sessionFile: null, bgResponse: { status: 'running' } }) }],
        },
      },
    ])

    expect(records).toHaveLength(1)
    expect(records[0]!.subagentId).toBe('bg-legacy-2')
    expect(records[0]!.agent).toBe('worker')
  })

  it('混合时自描述优先（同批 legacy 配对存在但有 v2 自描述命中即不走 legacy）', () => {
    const records = scanSubagentEntries([
      registeredEntry({ id: 'sa-self' }),
      // 完整 legacy 配对（toolCall + toolResult）——若走 legacy 兜底会产出 bg-legacy-3
      {
        type: 'message', id: 'm-0', timestamp: '2026-07-11T06:38:29Z',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'call-1', name: 'subagent', arguments: { action: 'start', startParam: { agent: 'worker', slug: 's', task: 't' } } }],
        },
      },
      {
        type: 'message', id: 'm-1', timestamp: '2026-07-11T06:38:30Z',
        message: {
          role: 'toolResult', toolCallId: 'call-1', toolName: 'subagent',
          content: [{ type: 'text', text: JSON.stringify({ action: 'start', subagentId: 'bg-legacy-3', sessionFile: null, bgResponse: { status: 'running' } }) }],
        },
      },
    ])

    expect(records.map((r) => r.subagentId)).toEqual(['sa-self'])
  })

  it('空 entry 列表返回空数组（两条路径都不产出）', () => {
    expect(scanSubagentEntries([])).toEqual([])
  })
})
})

describe('subagent-extractor-guards', () => {
/**
 * subagent-extractor 畸形输入 / 派生视图检查定向测试（CRAP 检查清单：collectV2SubagentPair /
 * projectV2Subagent / parseLegacyToolCallBlock / projectSubagentStartArgs /
 * projectLegacyToolResultData / buildLegacySubagent）。
 *
 * [登记 §3.3] v1 全量快照派生视图（projectSelfDescribedSubagent）与 v1 entry 扫描已随
 * 兼容层整体删除（项目未上线、无 v1 数据）——自描述派生视图用例改用现行 v2「注册 + 终态」
 * 条目对播种，断言收敛到幸存派生视图：身份域透传（origin 字面量检查 / parentRunId /
 * stepIndex）、缺省可选字段 → undefined / null（不发明默认值）、elapsedSeconds 派生、
 * engine/engineHandle 透传、同 id 后到覆盖。
 *
 * 已有 subagent-extractor.test.ts 覆盖正常路径（条目对派生视图 / bg-notify 终态 /
 * sessionFile 回退扫描）；本文件专测形状检查族——输入源是 LLM 生成的 toolCall
 * arguments / toolResult 文本 JSON.parse 产物 / extension 写入的 entry data（全部
 * 不可信），畸形值不得以谎报类型直达 Subagent（下游 readFileSync 对非 string
 * sessionFile 会 throw）。
 *
 * 运行：cd packages/runtime && npx vitest run test/subagent-extractor-guards.test.ts
 */
/** v2 注册条目 entry 构造（type:'custom' 是 pi JSONL 持久化层形态；身份域基线）。 */
function registeredEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'custom',
    customType: SUBAGENT_RECORD_CUSTOM_TYPE,
    id: 'e-registered',
    parentId: null,
    timestamp: '2026-09-26T00:00:00Z',
    data: {
      v: 2,
      kind: 'registered',
      id: 'sub-1',
      agent: 'worker',
      task: 'do',
      slug: 'w1',
      origin: 'tool',
      mainSessionId: 's1',
      depth: 0,
      startedAt: 1000,
      ...overrides,
    },
  }
}

/** v2 终态条目 entry 构造（终局域基线，畸形字段逐个覆写）。 */
function settledEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'custom',
    customType: SUBAGENT_RECORD_CUSTOM_TYPE,
    id: 'e-settled',
    parentId: null,
    timestamp: '2026-09-26T00:00:01Z',
    data: {
      v: 2,
      kind: 'settled',
      id: 'sub-1',
      status: 'idle',
      stopReason: 'completed',
      endedAt: 61000,
      turns: 3,
      totalTokens: 100,
      model: 'p/m',
      thinkingLevel: 'low',
      ...overrides,
    },
  }
}

/** v1 专有字段在 v2 派生视图上无载体：键不出现（不是「键在场值为 undefined」）。 */
function expectAbsentKey(record: Subagent, key: string): void {
  expect(Object.prototype.hasOwnProperty.call(record, key)).toBe(false)
}

/** [legacy] assistant toolCall block 构造。 */
function toolCallBlock(args: unknown, id = 'tc-1'): Record<string, unknown> {
  return { type: 'toolCall', name: 'subagent', id, arguments: args }
}

/** [legacy] toolResult message entry 构造（content[0].text = JSON 字符串）。 */
function toolResultEntry(toolCallId: string, text: string): Record<string, unknown> {
  return {
    type: 'message',
    message: { role: 'toolResult', toolName: 'subagent', toolCallId, content: [{ type: 'text', text }] },
  }
}

const find = (records: Subagent[], id: string): Subagent | undefined =>
  records.find((r) => r.subagentId === id)

/** [legacy] assistant start toolCall block（module 级共享 fixture）。 */
const startBlock = toolCallBlock({ action: 'start', startParam: { agent: 'worker', task: 't' } })

/** [legacy] toolCall × toolResult 配对 entries（module 级共享 fixture）。 */
function pair(toolResultText: string, block: Record<string, unknown> = startBlock): Array<Record<string, unknown>> {
  return [
    { type: 'message', message: { role: 'assistant', content: [block] } },
    toolResultEntry('tc-1', toolResultText),
  ]
}

describe('v2 subagent-record 条目派生视图检查（collectV2SubagentPair / projectV2Subagent）', () => {
  it('注册条目 id 非字符串 → 该条目跳过，同批其余合法注册条目照常产出（在途态）', () => {
    const records = scanSubagentEntries([
      registeredEntry({ id: 123 }), // id 畸形：number
      registeredEntry({ id: 'sub-ok' }),
    ])
    expect(records.map((r) => r.subagentId)).toEqual(['sub-ok'])
    // 无终态条目 → 两态判据落 running
    expect(records[0].status).toBe('running')
  })

  it('缺注册条目的终态条目不成实体（身份无所出）→ 无自描述命中（同批无 legacy 配对时空数组）', () => {
    expect(scanSubagentEntries([settledEntry({ id: 'sub-orphan' })])).toEqual([])
  })

  it('缺省可选字段 → undefined / null（不发明默认值），身份字段恒取注册条目原值', () => {
    const records = scanSubagentEntries([registeredEntry({ origin: 'bogus' })]) // 无终态条目
    const r = records[0]
    expect(r.status).toBe('running')
    expect(r.sessionFile).toBeNull() // 无终态条目 → null（不猜路径）
    expect(r.stopReason).toBeUndefined()
    expect(r.turns).toBeUndefined()
    expect(r.totalTokens).toBeUndefined()
    expect(r.model).toBeUndefined()
    expect(r.thinkingLevel).toBeUndefined()
    expect(r.endedAt).toBeUndefined()
    expect(r.elapsedSeconds).toBeUndefined()
    expect(r.error).toBeUndefined()
    expect(r.result).toBeUndefined()
    expect(r.parentRunId).toBeUndefined()
    expect(r.stepIndex).toBeUndefined()
    // origin 字面量检查：非法值 → undefined（= tool 语义，不发明出处）
    expect(r.origin).toBeUndefined()
    // v1 派生视图的 agent/slug/task 兜底（general-purpose / 空串）已随兼容层删除：
    // v2 身份域原样透传注册条目值
    expect(r.agent).toBe('worker')
    expect(r.slug).toBe('w1')
    expect(r.task).toBe('do')
    expect(r.startedAt).toBe(1000)
  })

  it('v1 专有字段无 v2 载体：closedReason/eventLog/displayItems/batchFinalized/worktree/round/patchFile/resumable/chatMode 键不出现', () => {
    const v1OnlyFields = {
      closedReason: 'gc',
      eventLog: [{ type: 'subagent-created' }],
      displayItems: ['x'],
      batchFinalized: true,
      worktree: true,
      turn: 2,
      patchFile: '/tmp/x.patch',
      resumable: true,
      chatMode: 'chat',
    }
    const records = scanSubagentEntries([
      registeredEntry(v1OnlyFields),
      settledEntry(v1OnlyFields),
    ])
    expect(records).toHaveLength(1)
    for (const key of Object.keys(v1OnlyFields)) expectAbsentKey(records[0], key)
    // 终态条目在场 → idle；stopReason 原样下行（不派生展示值）
    expect(records[0].status).toBe('idle')
    expect(records[0].stopReason).toBe('completed')
  })

  it('elapsedSeconds 派生：endedAt ≥ startedAt 按差值取整秒；负时长/缺任一端不派生', () => {
    const ok = scanSubagentEntries([
      registeredEntry({ startedAt: 1000 }),
      settledEntry({ endedAt: 61000 }),
    ])
    expect(ok[0].elapsedSeconds).toBe(60) // 60000ms → 60s

    // 负时长是脏数据 → 不派生
    const dirty = scanSubagentEntries([
      registeredEntry({ startedAt: 61000 }),
      settledEntry({ endedAt: 1000 }),
    ])
    expect(dirty[0].elapsedSeconds).toBeUndefined()

    // 无终态条目（无 endedAt）→ 不派生
    const running = scanSubagentEntries([registeredEntry({ startedAt: 1000 })])
    expect(running[0].elapsedSeconds).toBeUndefined()
  })

  // R3-1（H2 阶段 3 一致性审查修复）：origin 透传断言——此前派生视图白名单漏 origin，
  // renderer 过滤面（badge 计数 / hasRunning / 列表桶）origin 恒 undefined，workflow
  // 子代理运行期虚亮。检查语义对齐 core readEntryOriginFields：仅认 'tool'|'workflow'
  // 字面量，非法值/缺省 → undefined（= tool 语义，存量子代理零迁移）。
  it('身份域透传：origin 字面量检查 + parentRunId/stepIndex 透传（renderer 过滤面 / run 视图数据源契约）', () => {
    const projected = scanSubagentEntries([
      registeredEntry({ id: 'sub-wf', origin: 'workflow', parentRunId: 'run-1', stepIndex: 2 }),
      registeredEntry({ id: 'sub-tool', origin: 'tool' }),
      registeredEntry({ id: 'sub-bogus', origin: 'bogus' }), // 非法字面量
      registeredEntry({ id: 'sub-absent', origin: undefined }), // 缺省（契约外存量）
    ])
    const byId = (id: string): Subagent | undefined => projected.find((r) => r.subagentId === id)
    expect(byId('sub-wf')?.origin).toBe('workflow')
    expect(byId('sub-wf')?.parentRunId).toBe('run-1')
    expect(byId('sub-wf')?.stepIndex).toBe(2)
    expect(byId('sub-tool')?.origin).toBe('tool')
    expect(byId('sub-tool')?.parentRunId).toBeUndefined()
    expect(byId('sub-tool')?.stepIndex).toBeUndefined()
    expect(byId('sub-bogus')?.origin).toBeUndefined()
    expect(byId('sub-absent')?.origin).toBeUndefined()
  })

  it('engine/engineHandle 透传：终态条目携带则原样派生视图，缺省则键不出现（不填默认值）', () => {
    const engineHandle = {
      sessionRef: { sessionId: 'z-1', dbPath: '/db/z.sqlite' },
      poolKey: 'shared',
    }
    const withEngine = scanSubagentEntries([
      registeredEntry(),
      settledEntry({ engine: 'zcode', engineHandle }),
    ])
    expect(withEngine[0].engine).toBe('zcode')
    expect(withEngine[0].engineHandle).toEqual(engineHandle)

    const withoutEngine = scanSubagentEntries([registeredEntry(), settledEntry()])
    expectAbsentKey(withoutEngine[0], 'engine')
    expectAbsentKey(withoutEngine[0], 'engineHandle')
  })

  it('版本/形态不认识的 entry 跳过并 warn 留证（v1 已删形态 → future-v；v2 无 kind → unknown-kind）', () => {
    const warn = vi.spyOn(console, 'warn').mockReturnValue(undefined)
    try {
      const records = scanSubagentEntries([
        { type: 'custom', customType: SUBAGENT_RECORD_CUSTOM_TYPE, data: { v: 1, id: 'sub-old', status: 'running' } },
        { type: 'custom', customType: SUBAGENT_RECORD_CUSTOM_TYPE, data: { v: 2, id: 'sub-no-kind' } },
      ])
      expect(records).toEqual([])
      expect(warn).toHaveBeenCalledTimes(2)
      expect(String(warn.mock.calls[0][0])).toContain('future-v')
      expect(String(warn.mock.calls[1][0])).toContain('unknown-kind')
    } finally {
      warn.mockRestore()
    }
  })
})

describe('legacy toolCall arguments 检查（parseLegacyToolCallBlock + projectSubagentStartArgs）', () => {
  const startArgs = { action: 'start', startParam: { agent: 'worker', slug: 'w', task: 't' } }
  const bgResult = JSON.stringify({ action: 'start', subagentId: 'sub-bg', sessionFile: null, bgResponse: { status: 'running' } })

  it('action 非 start（list/status 等）→ 跳过该 block 不产出记录', () => {
    const entries = [
      { type: 'message', message: { role: 'assistant', content: [toolCallBlock({ action: 'list' }, 'tc-1')] } },
    ]
    expect(scanSubagentEntries(entries)).toEqual([])
  })

  it('startParam 非对象（string / array / null / 缺失）→ 跳过（LLM 畸形参数不进派生视图）', () => {
    for (const bad of ['just-a-string', ['array'], null, undefined]) {
      const entries = [
        { type: 'message', message: { role: 'assistant', content: [toolCallBlock({ action: 'start', startParam: bad })] } },
        // 有 bgResponse 的配对 toolResult（无 toolCall 配对则本就无记录——需成对验证检查拆散配对）
        { type: 'message', message: { role: 'toolResult', toolName: 'subagent', toolCallId: 'tc-1', content: [{ type: 'text', text: bgResult }] } },
      ]
      expect(scanSubagentEntries(entries)).toEqual([])
    }
  })

  it('startParam 字段畸形（agent 非字符串）→ 字段缺省兜底（agent 兜底 general-purpose）', () => {
    const entries = [
      { type: 'message', message: { role: 'assistant', content: [toolCallBlock({ action: 'start', startParam: { agent: 99, slug: ['x'], task: null } })] } },
      { type: 'message', message: { role: 'toolResult', toolName: 'subagent', toolCallId: 'tc-1', content: [{ type: 'text', text: bgResult }] } },
    ]
    const records = scanSubagentEntries(entries)
    expect(records).toHaveLength(1)
    expect(records[0].agent).toBe('general-purpose') // 畸形 agent 缺省 → DEFAULT_AGENT_NAME 兜底
    expect(records[0].slug).toBe('')
    expect(records[0].task).toBe('')
  })
})

describe('legacy toolResult 文本 JSON 检查（projectLegacyToolResultData）', () => {
  function withToolResult(text: string): Array<Record<string, unknown>> {
    return pair(text)
  }

  it('JSON.parse 产物非 plain object（string / number / array / null）→ 整条丢弃不产出', () => {
    // 任意合法 JSON 都能 parse 成功——parse 成功 ≠ 形状正确，检查在此
    expect(scanSubagentEntries(withToolResult('"just a string"'))).toEqual([])
    expect(scanSubagentEntries(withToolResult('42'))).toEqual([])
    expect(scanSubagentEntries(withToolResult('[1,2,3]'))).toEqual([])
    expect(scanSubagentEntries(withToolResult('null'))).toEqual([])
  })

  it('bgResponse.status / message 畸形 → status 兜底空串、message 缺省（不透传谎报类型）', () => {
    const records = scanSubagentEntries(withToolResult(JSON.stringify({
      action: 'start',
      subagentId: 'sub-bg',
      sessionFile: 123, // 畸形：number（裸断言会让 readFileSync 对非 string throw）
      bgResponse: { status: 7, message: ['nope'] },
    })))
    expect(records).toHaveLength(1)
    // 配对成立（bgResponse 存在即产出记录），畸形字段归检查缺省
    expect(records[0].subagentId).toBe('sub-bg')
    expect(records[0].sessionFile).toBeNull() // 畸形 sessionFile → null（不透传 number）
  })

  it('listResponse 畸形族：items 非数组 / running 非数字 / 元素级畸形——全部检查不崩，配对 bgResponse 时合法 item 照常映射', () => {
    // items 非数组 + running 畸形：parse 映射为 { running: 0, items: [] }，不崩不产记录
    expect(scanSubagentEntries(pair(JSON.stringify({
      action: 'list',
      listResponse: { running: 'many', items: 'not-an-array' },
    })))).toEqual([])

    // items 元素级畸形（'garbage-item' 字符串 / 无 subagentId 的坏 item）：过滤后合法
    // sub-a 照常映射（bgResponse 配对成立 → 记录产出，listItem 状态/sessionFile 生效）
    const records = scanSubagentEntries(pair(JSON.stringify({
      action: 'start',
      subagentId: 'sub-x',
      sessionFile: null,
      bgResponse: { status: 'running' },
      listResponse: {
        running: 1,
        items: [
          { subagentId: 'sub-a', status: 'running', sessionFile: '/sub-a.jsonl', totalTokens: 100, duration: 5 },
          'garbage-item',
          { status: 'closed' }, // 无 subagentId：合并时被 subagentId 空串键跳过（listItems 只收非空 id）
        ],
      },
    })))
    expect(records).toHaveLength(1)
    expect(records[0].subagentId).toBe('sub-x')
    // sub-x 自身无 listItem（sub-a 是别人的）→ 状态回落 bgResponse.status='running' 归一
    expect(records[0].status).toBe('running')
    expect(records[0].sessionFile).toBeNull()
  })
})

describe('legacy 子代理构造检查（buildLegacySubagent：sessionFile 三级回退链）', () => {
  it('sessionFile 回退链：listItem.sessionFile 优先于 toolResult.sessionFile', () => {
    const records = scanSubagentEntries(pair(JSON.stringify({
      action: 'start',
      subagentId: 'sub-x',
      sessionFile: '/from-toolResult.jsonl',
      bgResponse: { status: 'running' },
      listResponse: { running: 1, items: [{ subagentId: 'sub-x', status: 'running', sessionFile: '/from-listItem.jsonl' }] },
    })))
    expect(records[0].sessionFile).toBe('/from-listItem.jsonl')
  })

  it('两级都缺（null）且无 mainCwd → 保持 null（不猜路径）', () => {
    const records = scanSubagentEntries(pair(JSON.stringify({
      action: 'start',
      subagentId: 'sub-y',
      sessionFile: null,
      bgResponse: { status: 'running' },
    })))
    expect(records[0].sessionFile).toBeNull()
  })

  it('同 subagentId 的重复配对去重（首个配对胜出，不产重复记录）', () => {
    const entries = [
      { type: 'message', message: { role: 'assistant', content: [startBlock, toolCallBlock({ action: 'start', startParam: { agent: 'w', task: 't2' } }, 'tc-2')] } },
      toolResultEntry('tc-1', JSON.stringify({ action: 'start', subagentId: 'sub-dup', sessionFile: null, bgResponse: { status: 'running' } })),
      toolResultEntry('tc-2', JSON.stringify({ action: 'start', subagentId: 'sub-dup', sessionFile: null, bgResponse: { status: 'running' } })),
    ]
    const records = scanSubagentEntries(entries)
    expect(records).toHaveLength(1)
    expect(find(records, 'sub-dup')).toBeDefined()
  })
})
})

describe('subagent-extractor-engine', () => {
/**
 * subagent-extractor engine 字段派生视图（v2 条目对：engine/engineHandle 只在终态条目上）。
 *
 * 背景（v1 全量快照条目兼容层已随「项目未上线、无 v1 数据」删除）：scanSubagentEntries
 * 只认 v2 条目对——每个 id = 一条 registered（身份）+ 可选一条 settled（终局）。
 * engine / engineHandle 是终态条目的字段（v2 schema 见 core subagent-entry.ts），派生视图层
 * 逐字透传（不做形状/值检查）。缺省=pi 由读侧 extractRecordEngine 映射，派生视图层不填默认值。
 *
 * 锁定：
 * - 终态条目 engine/engineHandle 逐项映射（sessionRef 键不枚举整体透传）
 * - 仅注册条目（未终态）→ engine/engineHandle 均 undefined，status=running
 * - 派生视图产物喂读侧 extractRecordEngine：缺省/空串 → 'pi'，非空透传（读写两侧对齐）
 *
 * 运行：cd packages/runtime && npx vitest run src/__tests__/subagent-extractor-engine.test.ts
 */
/** v2 注册条目（身份；engine 系字段不在此条目上——v2 schema 归属终态条目）。 */
function registeredEntry(id: string, data: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'custom',
    customType: 'subagent-record',
    id: `e-${id}-reg`,
    parentId: null,
    timestamp: '2026-08-25T00:00:00Z',
    data: {
      v: 2,
      kind: 'registered',
      id,
      agent: 'worker',
      task: 'Do work',
      slug: 'work',
      origin: 'tool',
      mainSessionId: 'root-1',
      depth: 0,
      startedAt: 1000,
      ...data,
    },
  }
}

/** v2 终态条目（终局 + 摘要 + 引擎绑定；engine/engineHandle 的唯一载体）。 */
function settledEntry(id: string, data: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'custom',
    customType: 'subagent-record',
    id: `e-${id}-set`,
    parentId: null,
    timestamp: '2026-08-25T00:01:00Z',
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
      ...data,
    },
  }
}

describe('scanSubagentEntries · engine/engineHandle 派生视图（v2：终态条目承载）', () => {
  it('终态条目完整形态 → engine/engineHandle 逐项映射（sessionRef 键不枚举整体透传）', () => {
    const records = scanSubagentEntries([
      registeredEntry('sa-1'),
      settledEntry('sa-1', {
        engine: 'zcode',
        engineHandle: {
          sessionRef: { sessionId: 's-1', dbPath: 'pool/zcode.db' },
          poolKey: 'p1',
        },
      }),
    ])
    expect(records).toHaveLength(1)
    expect(records[0].engine).toBe('zcode')
    expect(records[0].engineHandle).toEqual({
      sessionRef: { sessionId: 's-1', dbPath: 'pool/zcode.db' },
      poolKey: 'p1',
    })
  })

  it('终态条目 engineHandle 仅 sessionRef → 映射逐字透传', () => {
    const records = scanSubagentEntries([
      registeredEntry('sa-2'),
      settledEntry('sa-2', {
        engine: 'zcode',
        engineHandle: { sessionRef: { sessionId: 's-2' }, poolKey: 'p2' },
      }),
    ])
    expect(records[0].engineHandle).toEqual({ sessionRef: { sessionId: 's-2' }, poolKey: 'p2' })
  })

  it('仅注册条目（未终态）→ engine/engineHandle 均 undefined（绑定只随终态条目落盘）', () => {
    const records = scanSubagentEntries([registeredEntry('sa-3')])
    expect(records).toHaveLength(1)
    expect(records[0].status).toBe('running')
    expect(records[0].engine).toBeUndefined()
    expect(records[0].engineHandle).toBeUndefined()
  })

  it('终态条目无 engine 系字段 → engine/engineHandle 均 undefined（派生视图层不填默认值）', () => {
    const records = scanSubagentEntries([registeredEntry('sa-4'), settledEntry('sa-4')])
    expect(records).toHaveLength(1)
    expect(records[0].status).toBe('idle')
    expect(records[0].engine).toBeUndefined()
    expect(records[0].engineHandle).toBeUndefined()
  })
})

describe('派生视图产物 ↔ 读侧 extractRecordEngine 对齐（subagent-engine-history 兼容）', () => {
  it('无终态条目（无 engine）派生视图 → 读侧缺省映射 pi', () => {
    const [record] = scanSubagentEntries([registeredEntry('sa-20')])
    expect(extractRecordEngine(record)).toBe('pi')
  })

  it('终态条目 engine 空串（派生视图逐字透传）→ 读侧归一 pi（缺省判定在读侧）', () => {
    const [record] = scanSubagentEntries([
      registeredEntry('sa-21'),
      settledEntry('sa-21', { engine: '' }),
    ])
    expect(record.engine).toBe('')
    expect(extractRecordEngine(record)).toBe('pi')
  })

  it('非空 engine 派生视图 → 读侧透传（zcode 路由可达）', () => {
    const [record] = scanSubagentEntries([
      registeredEntry('sa-22'),
      settledEntry('sa-22', { engine: 'zcode' }),
    ])
    expect(extractRecordEngine(record)).toBe('zcode')
  })
})
})

describe('subagent-extractor-legacy-malformed', () => {
/**
 * subagent-extractor legacy 路径畸形输入测试（R2-TC S4）。
 *
 * 锁定 legacy 兜底解析（extractSubagentsFromEntriesLegacy）对不可信输入的逐层 shape 检查：
 * 1. toolCall block action!=='start'（如 list）→ projectSubagentStartArgs 返回 null，块跳过
 * 2. toolResult content[0].text 非 JSON（如错误消息纯文本）→ parse 失败 null，条目跳过
 * 3. assistant content / 顶层 entries 含非 object 元素 → parseLegacyToolCallBlock null，不抛错
 *
 * 三例均不抛异常、坏输入静默跳过、同批好输入正常产出（坏块不污染好块）。
 *
 * 运行：cd packages/runtime && npx vitest run src/__tests__/subagent-extractor-legacy-malformed.test.ts
 */
/** assistant message entry（content blocks 自由拼装） */
function assistantEntry(content: unknown[]): Record<string, unknown> {
  return { type: 'message', message: { role: 'assistant', content } }
}

/** subagent toolResult message entry（text 为 JSON 字符串） */
function toolResultEntry(toolCallId: string, text: string): Record<string, unknown> {
  return {
    type: 'message',
    message: { role: 'toolResult', toolName: 'subagent', toolCallId, content: [{ type: 'text', text }] },
  }
}

/** 合法 start toolCall block */
function startBlock(id: string, startParam: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: 'toolCall', name: 'subagent', id, arguments: { action: 'start', startParam } }
}

/** 合法 background start toolResult 文本 */
const BG_START_RESULT = JSON.stringify({
  action: 'start',
  subagentId: 'bg-ok-1',
  sessionFile: null,
  bgResponse: { status: 'running', message: 'detached' },
})

describe('scanSubagentEntries · legacy 路径畸形输入（R2-TC S4）', () => {
  it('toolCall block action!==start（list）→ 跳过该块，不产出 record；同批合法 start 块正常配对', () => {
    const records = scanSubagentEntries([
      assistantEntry([
        // action: 'list' 的 subagent toolCall——非 start，须被 projectSubagentStartArgs 丢弃。
        // 故意带合法 startParam + bgResponse toolResult：若 action 检查缺失，该块会通过
        // startParam 形状检查（重叠防护穿透）凭空产出 ghost record——此构造使 action 检查独立可观测。
        {
          type: 'toolCall',
          name: 'subagent',
          id: 'tc-list',
          arguments: { action: 'list', startParam: { agent: 'worker', task: 'List tasks', slug: 'ls' } },
        },
        startBlock('tc-ok', { agent: 'worker', task: 'Do work', slug: 'work' }),
      ]),
      // tc-list 的 toolResult 带 bgResponse（若 toolCall 未被丢弃即可配对成子代理）
      toolResultEntry('tc-list', JSON.stringify({ action: 'list', subagentId: 'bg-ghost', sessionFile: null, bgResponse: { status: 'running', message: 'detached' } })),
      toolResultEntry('tc-ok', BG_START_RESULT),
    ])

    // 只产出合法 start 配对的 1 条；list 块被跳过（无 bg-ghost）
    expect(records).toHaveLength(1)
    expect(records[0].subagentId).toBe('bg-ok-1')
    expect(records[0].task).toBe('Do work')
    expect(records.some((r) => r.subagentId === 'bg-ghost')).toBe(false)
  })

  it('toolResult text 非 JSON（错误消息纯文本）/ 空 content / 无 text block → 条目跳过，不抛错', () => {
    const records = scanSubagentEntries([
      assistantEntry([startBlock('tc-1', { task: 'T1' })]),
      // 非 JSON：pi 工具错误消息（如 "startParam is required"），JSON.parse 抛 → null
      toolResultEntry('tc-1', 'startParam is required'),
      // 空 content 数组 → null
      { type: 'message', message: { role: 'toolResult', toolName: 'subagent', toolCallId: 'tc-1', content: [] } },
      // 首块非 text → null
      {
        type: 'message',
        message: { role: 'toolResult', toolName: 'subagent', toolCallId: 'tc-1', content: [{ type: 'image', url: 'x' }] },
      },
    ])

    expect(records).toEqual([])
  })

  it('toolResult text 合法 JSON 但非 object（string/array）→ 整条丢弃；不产出 record', () => {
    // JSON.parse 成功 ≠ 形状正确：'"just a string"' / '[1,2]' 都是合法 JSON
    const records = scanSubagentEntries([
      assistantEntry([startBlock('tc-s', { task: 'S' })]),
      toolResultEntry('tc-s', '"just a string"'),
      assistantEntry([startBlock('tc-a', { task: 'A' })]),
      toolResultEntry('tc-a', '[1,2,3]'),
    ])

    expect(records).toEqual([])
  })

  it('assistant content / 顶层 entries 含非 object 元素（string/number/null/数组 arguments）→ 不抛错，全跳过', () => {
    const records = scanSubagentEntries([
      // 顶层非 object entry
      42,
      'not-an-entry',
      null,
      // content 混入非 object block + arguments 非 plain object（string/数组）
      assistantEntry([
        'plain string block',
        42,
        null,
        { type: 'toolCall', name: 'subagent', id: 'tc-args-str', arguments: 'not-an-object' },
        { type: 'toolCall', name: 'subagent', id: 'tc-args-arr', arguments: ['action', 'start'] },
        { type: 'text', text: 'assistant 说的话' },
      ]),
    ])

    expect(records).toEqual([])
  })
})
})

describe('subagent-extractor-result', () => {
/**
 * subagent-extractor 终局 result 派生视图（v2 条目对）。
 *
 * 锁定：result 是 v2 终态条目（settled）的字段——终局结果全文一次性写（事件文件只存
 * 摘要锚，本条目是全文唯一落点），派生视图层逐字透传（subagent-core subagent-entry.ts
 * SubagentSettledEntryData.result）。终态条目在场即 status 归一 idle（两态词表：
 * 终局收敛 idle + stopReason 表达「为什么停」）；无 result 字段 → undefined
 * （settled 条目未携带 / 未终态）。
 *
 * 运行：cd packages/runtime && npx vitest run src/__tests__/subagent-extractor-result.test.ts
 */
/** v2 注册条目（身份）。 */
function registeredEntry(id: string): Record<string, unknown> {
  return {
    type: 'custom',
    customType: 'subagent-record',
    id: `e-${id}-reg`,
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
      mainSessionId: 'root-1',
      depth: 0,
      startedAt: 1000,
    },
  }
}

/** v2 终态条目（result 的唯一载体；同 id 多次补写时后到覆盖）。 */
function settledEntry(id: string, data: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'custom',
    customType: 'subagent-record',
    id: `e-${id}-set`,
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
      ...data,
    },
  }
}

describe('scanSubagentEntries · 终局 result 派生视图（v2 终态条目）', () => {
  it('终态条目 result 有值 → Subagent.result 派生视图（status 归一 idle）', () => {
    const records = scanSubagentEntries([
      registeredEntry('bg-1'),
      settledEntry('bg-1', { result: '本轮产出正文' }),
    ])
    expect(records).toHaveLength(1)
    expect(records[0].status).toBe('idle')
    expect(records[0].result).toBe('本轮产出正文')
  })

  it('同 id 后到的终态条目覆盖先到的：result 以最后一条为准（收编幂等补写语义）', () => {
    const records = scanSubagentEntries([
      registeredEntry('bg-1'),
      settledEntry('bg-1', { result: '(no output this round)' }),
      settledEntry('bg-1', { result: '补写的终局正文' }),
    ])
    expect(records).toHaveLength(1)
    expect(records[0].result).toBe('补写的终局正文')
  })

  it('无 result 字段 → undefined（未终态 / 终态条目未携带全文）', () => {
    const records = scanSubagentEntries([
      registeredEntry('bg-2'),
      registeredEntry('bg-3'),
      settledEntry('bg-3'),
    ])
    expect(records).toHaveLength(2)
    expect(records.find((r) => r.subagentId === 'bg-2')?.result).toBeUndefined()
    expect(records.find((r) => r.subagentId === 'bg-3')?.result).toBeUndefined()
  })
})
})

const procExitHandlers: Array<(code: number | null) => void> = []

const fakeProc = {
  on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
    if (event === 'exit') procExitHandlers.push(handler as (code: number | null) => void)
    return fakeProc
  }),
  off: vi.fn(),
  removeListener: vi.fn(),
  once: vi.fn(),
  stdout: { on: vi.fn(), resume: vi.fn(), destroy: vi.fn() },
  stderr: { on: vi.fn() },
  stdin: {
    write: vi.fn(() => true),
    once: vi.fn(),
    // RT-2#1 起 rpc-client 在源头接线 stdin 流错误（stdin.on('error')），mock 面同步补齐
    on: vi.fn(),
  },
  // 模拟真实进程：收到 SIGTERM/SIGKILL 后异步死亡（信号致死 → exit code null）。
  // 让 destroySession 的 kill() 快速收尾（不必等 2s SIGKILL 兜底超时）。
  kill: vi.fn((signal?: string) => {
    if (signal === 'SIGTERM' || signal === 'SIGKILL') {
      queueMicrotask(() => {
        for (const h of [...procExitHandlers]) h(null)
      })
    }
    return true
  }),
  pid: 12345,
}

const { SessionHistoryReader } = await import('../../../services/session/history-reader.js')

const { PiSessionStore } = await import('../../../infra/pi/session-store.js')

const { scanTurnBoundariesForward, verifyTurnBoundaries } = await import('../../../infra/pi/turn-index-scanner.js')

const fsExtra = await import('node:fs')

const osExtra = await import('node:os')

const fsPath = await import('node:path')

const fs4 = await import('node:fs')

const os4 = await import('node:os')

const path4 = await import('node:path')

const { tailReadHistory: tailReadHistoryReal } = await import('../../../services/session-history.js')

const { getAttachmentsDir: getAttachmentsDir4 } = await import('@taiji/shared/paths')

const { HISTORY_BUDGET: HISTORY_BUDGET4 } = await import('@taiji/shared')

// ======================================================================
// ← src/__tests__/src-__tests__-extra1.test.ts
// ======================================================================

describe('src-__tests__-extra1', () => {
  beforeEach(() => {
    extra1Mode.value = true
  })
  afterEach(() => {
    extra1Mode.value = false
  })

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

  // 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

  // 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

  // ======================================================================
  // ← src/__tests__/process-manager-exit.test.ts
  // ======================================================================

  // ── Mocks（与 rpc-client-bash.test.ts 同构）──────────────────────

  // ── Helpers ──────────────────────────────────────────────────────

  /** 模拟 pi 进程异常死亡：OS 发出 exit 事件（kill -9 → code null） */
  function emitProcExit(code: number | null = null): void {
    for (const h of [...procExitHandlers]) h(code)
  }

  // wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
  describe('process-manager-exit', () => {
  // ── Tests ────────────────────────────────────────────────────────

  describe('ProcessManager onExit 死亡通知', () => {
    let pm: ProcessManager

    beforeEach(async () => {
      // R3 隔离：本测试的 hermetic 前提是 findPiExecutable 走 'pi' fallback，但该函数
      // 先读 process.env.TAIJI_AGENT_PACKAGED 判打包分支（find-pi-executable.ts:26），
      // 打包版太极的 agent 会话内执行 vitest 时该变量泄入测试进程（P1 同款机制）→
      // findPackagedPi throw。显式压平为非打包态，维持设计意图。
      vi.stubEnv('TAIJI_AGENT_PACKAGED', '')
      procExitHandlers.length = 0
      fakeProc.kill.mockClear()
      pm = new ProcessManager('/mock/project-root')
    })

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('rekey 后进程异常退出：清理两个 Map，onSessionExit 收到 rekey 后的 id（非 tempId）', async () => {
      const exitEvents: Array<{ sessionId: string; code: number | null; stderr: string }> = []
      pm.onSessionExit((sessionId, code, stderr) => exitEvents.push({ sessionId, code, stderr }))

      // create 路径：tempId spawn → pi 返回真实 sessionId 后 rekey 改键
      await pm.createSession('temp-id-1', '/project')
      pm.rekey('temp-id-1', 'pi-session-id-real')
      expect(pm.hasClient('pi-session-id-real')).toBe(true)

      emitProcExit(null) // 模拟 kill -9

      // Map 清理：按当前 id（rekey 后）删除，无残留
      expect(pm.getClient('pi-session-id-real')).toBeUndefined()
      expect(pm.hasClient('pi-session-id-real')).toBe(false)
      expect(pm.getClient('temp-id-1')).toBeUndefined()
      expect(pm.size).toBe(0)

      // 死亡通知必须带真实 id——闭包捕获的 tempId 正是僵尸 session 根因
      expect(exitEvents).toEqual([{ sessionId: 'pi-session-id-real', code: null, stderr: '' }])
    })

    it('intentional destroy：destroySession 后的 exit 事件不触发 onSessionExit', async () => {
      const exitEvents: Array<{ sessionId: string; code: number | null; stderr: string }> = []
      pm.onSessionExit((sessionId, code, stderr) => exitEvents.push({ sessionId, code, stderr }))

      await pm.createSession('s1', '/project')
      expect(pm.hasClient('s1')).toBe(true)

      // destroySession：先删 Map 再 kill（kill mock 异步触发 exit，属主动清理路径）
      await pm.destroySession('s1')
      expect(pm.hasClient('s1')).toBe(false)

      // 主动 kill 的 exit（异步已触发）+ 迟到的重复 exit 均不得通知上层
      await Promise.resolve() // 排空 kill mock 的 queueMicrotask
      emitProcExit(null)
      emitProcExit(1)

      expect(exitEvents).toEqual([])
    })

    it('exit 回调逐个隔离：单 listener 抛错不阻断其余 listener（code-harden RT-4#1）', async () => {
      const received: string[] = []

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        // 上层多播：listener A 抛错（模拟收敛链异常）不得连坐 listener B 的死亡通知
        pm.onSessionExit(() => { throw new Error('listener A exploded') })
        pm.onSessionExit((sessionId) => { received.push(sessionId) })

        await pm.createSession('s1', '/project')
        emitProcExit(null)

        expect(received).toEqual(['s1'])
        expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('exit callback failed'), expect.any(String))
      } finally {
        errorSpy.mockRestore()
      }
    })
  })
  });
  // ← src/__tests__/session-history-incremental.test.ts
  //   （turn-boundary-index 重写：缓存容量帽/增量合并/后台全量任务/reclaim 驱逐随 D4
  //   一次退役；本段改载 SessionHistoryReader 索引路径集成——真实 JSONL fixture +
  //   PiSessionStore 真实 convertHistory 转换链，定位经 scanSessions mock 指向 fixture）
  // ======================================================================

  /** 唯一 sessionId（防共享 tmp dataDir 上磁盘索引/内存态的跨用例污染）。 */
  let idxSeq = 0
  function uniqueIdxSid(prefix: string): string {
    return `${prefix}-idx-${++idxSeq}`
  }

  /** 写会话 JSONL 行（pi message entry 形态，message 体透传）。 */
  function idxEntryLine(id: string, message: unknown): string {
    return JSON.stringify({ type: 'message', id, parentId: null, timestamp: '2026-11-03T00:00:00.000Z', message })
  }

  /**
   * 索引路径集成直构环境：定位经 scanSessions mock 指向 mkdtemp fixture（fs-guard 白名单
   * 内），转换链 = PiSessionStore.convertHistory 真实实装（消息语义断言不落 mock）。
   */
  function makeIdxReader(sessionId: string, filePath: string) {
    const realStore = new PiSessionStore()
    const sessionStore = {
      scanSessions: vi.fn(() => [{ id: sessionId, filePath }]),
      convertHistory: realStore.convertHistory.bind(realStore),
    } as unknown as ISessionStore
    const reader = new SessionHistoryReader({
      pm: { getClient: vi.fn(() => undefined) } as unknown as IProcessManager,
      sessionStore,
      scanner: { scanTurnBoundariesForward, verifyTurnBoundaries },
    })
    return { reader, sessionStore }
  }

  // wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
  describe('session-history-reader-index（索引路径集成，真实转换链）', () => {
  const fixtureDirs: string[] = []
  afterEach(() => {
    while (fixtureDirs.length > 0) {
      const dir = fixtureDirs.pop()
      if (dir !== undefined) fsExtra.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('全类型窗口回放：user/assistant(toolCall)/toolResult/compaction/custom 经索引窗口 + 真实 convertHistory 还原（原 Fix-1/Fix-7 转换语义的文件链等价覆盖）', async () => {
    const sessionId = uniqueIdxSid('types')
    const dir = fsExtra.mkdtempSync(fsPath.join(osExtra.tmpdir(), 'history-reader-idx-'))
    fixtureDirs.push(dir)
    const filePath = fsPath.join(dir, `${sessionId}.jsonl`)
    const lines = [
      JSON.stringify({ type: 'session', id: sessionId, version: 3 }),
      idxEntryLine('u1', { role: 'user', content: [{ type: 'text', text: 'question' }], timestamp: 1 }),
      idxEntryLine('c1', { type: 'custom', customType: 'taiji.client-msg-id', data: { clientUuid: 'u-1', userEntryId: 'u1' } }),
      idxEntryLine('e2', { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'ls' } }], timestamp: 2 }),
      idxEntryLine('e3', { role: 'toolResult', toolCallId: 't1', toolName: 'bash', content: [{ type: 'text', text: 'RESULT-OUTPUT' }], timestamp: 3 }),
      idxEntryLine('e4', { role: 'assistant', content: [{ type: 'text', text: 'done' }], timestamp: 4 }),
      idxEntryLine('e5', { role: 'user', content: [{ type: 'text', text: 'second' }], timestamp: 5 }),
      JSON.stringify({ type: 'compaction', id: 'e6', parentId: 'e5', timestamp: '2026-11-03T00:00:01.000Z', summary: 'compacted-history', tokensBefore: 1000 }),
    ]
    fsExtra.writeFileSync(filePath, lines.join('\n') + '\n', 'utf-8')
    const { reader } = makeIdxReader(sessionId, filePath)

    const result = await reader.getHistory(sessionId)

    // 窗口从 user 边界开始（AX5：正常 assistant 与对应 toolResult 同 turn，无需跨窗口补读）
    expect(result.truncated).toBe(false)
    expect(result.loadedTurns).toBe(2)
    expect(result.totalTurnsEstimate).toBe(2)
    // 工具配对：toolCall 输出回填（同 turn 内 toolResult，无孤儿）
    const assistant = result.messages.find((m) => m.toolCalls?.length)
    expect(assistant?.toolCalls?.[0]).toMatchObject({ id: 't1', output: 'RESULT-OUTPUT' })
    // compaction entry 并入：system 消息语义保持（原 Fix-7 的文件链形态）
    const compactionMsg = result.messages.find((m) => m.compactionSummary !== undefined)
    expect(compactionMsg?.role).toBe('system')
    expect(compactionMsg?.content).toBe('compacted-history')
    expect(compactionMsg?.compactionSummary?.tokensBefore).toBe(1000)
  })

  it('cursor 翻页：锚前窗口 + cursor turn 只进校验集合；锚为最早 turn → 空页（翻页到头）', async () => {
    const sessionId = uniqueIdxSid('cursor')
    const dir = fsExtra.mkdtempSync(fsPath.join(osExtra.tmpdir(), 'history-reader-idx-'))
    fixtureDirs.push(dir)
    const filePath = fsPath.join(dir, `${sessionId}.jsonl`)
    const lines = [
      JSON.stringify({ type: 'session', id: sessionId, version: 3 }),
      idxEntryLine('u1', { role: 'user', content: [{ type: 'text', text: 'q1' }], timestamp: 1 }),
      idxEntryLine('e2', { role: 'assistant', content: [{ type: 'text', text: 'r1' }], timestamp: 2 }),
      idxEntryLine('u2', { role: 'user', content: [{ type: 'text', text: 'q2' }], timestamp: 3 }),
      idxEntryLine('e4', { role: 'assistant', content: [{ type: 'text', text: 'r2' }], timestamp: 4 }),
    ]
    fsExtra.writeFileSync(filePath, lines.join('\n') + '\n', 'utf-8')
    const { reader } = makeIdxReader(sessionId, filePath)
    await reader.getHistory(sessionId) // 先建索引

    const page = await reader.getHistory(sessionId, { cursor: 'u2', limitTurns: 2 })
    // 真实 convertHistory 保留结构化 content（不拼接 text parts），按 text part 提取断言
    const textOf = (m: { content: unknown }): string =>
      Array.isArray(m.content) ? m.content.map((c) => (typeof c === 'object' && c !== null && 'text' in c ? String((c as { text: unknown }).text) : '')).join('') : String(m.content)
    expect(page.messages.map(textOf)).toEqual(['q1', 'r1'])
    expect(page.truncated).toBe(false)
    expect(page.loadedTurns).toBe(1)
    expect(page.totalTurnsEstimate).toBe(2) // 索引精确总数（不再随窗口退化为前缀计数）

    const head = await reader.getHistory(sessionId, { cursor: 'u1' })
    expect(head.messages).toEqual([])
    expect(head.truncated).toBe(false)
  })
  });

  // ======================================================================
  // ← src/__tests__/session-manager-e2e-probe.test.ts
  // ======================================================================

  /** pi stdout JSONL 行的边界解析形态（与 rpc-client 的行解析边界一致，窄化到本探针实际用到的子集） */
  interface UiResponseWireLine {  // oe-exempt:20261027:test:
    type: string
    id: string
    value?: string
    cancelled?: boolean
  }

  /**
   * 模拟 pi 子进程 IO 层。stdinLines 是 runtime 回写 pi stdin 的 JSONL 行缓冲；
   * sendExtensionUiResponse 的 wire 映射与真实 rpc-client（rpc-client.ts）一致——
   * 本探针只覆盖 handler 会走到的两个分支：null → cancelled / select → value。
   */
  class FakePiProcessIo {
    readonly stdinLines: string[] = []

    sendExtensionUiResponse(id: string, response: unknown, _method?: string): void {
      const payload: UiResponseWireLine = response === null
        ? { type: 'extension_ui_response', id, cancelled: true }
        : { type: 'extension_ui_response', id, value: String(response) }
      this.stdinLines.push(JSON.stringify(payload))
    }
  }

  function makeSummary(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: 's1',
      label: 'fake-session',
      cwd: '/test/cwd',
      status: 'active',
      lastActiveAt: 1_755_000_000_000,
      // 归属校验默认材料：发起方一律 'sid-parent'，目标 s1 默认是其 managed child
      spawnSource: 'agent',
      parentAgentSessionId: 'sid-parent',
      ...overrides,
    }
  }

  /** fake pi client：delivery port.send 的终点（ensureActive 返回值）。sendCustomMessage = custom 直投受理桥（v13.1 fail-closed：缺桥时拒绝 text fallback，fake 必须提供以走通 send 全链路）。 */
  function makeFakeClient(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      prompt: vi.fn().mockResolvedValue({}),
      sendCustomMessage: vi.fn().mockResolvedValue({}),
      ...overrides,
    }
  }

  /** fake session 运行时视图：delivery isIdle 判定 + D7 置位副作用的落点 */
  function makeFakeSessionView(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: 's1',
      cwd: '/test/cwd',
      isGenerating: false,
      isCompacting: false,
      isBashRunning: false,
      lastActiveAt: 1_755_000_000_000,
      // W3：handler 的 modelId 读点从 summary 改到注册表记录（IManagedSessionView.modelId
      // 双写缓存），fake 记录带同值缓存。
      modelId: 'openai/gpt-4',
      ...overrides,
    }
  }

  /** SessionService 数据层 fake：管理 action 服务方法的默认返回值（形状对齐
   * ISessionService 契约；create 为裸 vi.fn() 无默认返回，由用例侧 mockReturnValue 提供） */
  function makeFakeSessionService(overrides: Partial<ISessionService> = {}): ISessionService {
    return {
      create: vi.fn(),
      sendMessage: vi.fn().mockResolvedValue({ blocked: false, rejected: false }),
      ensureActive: vi.fn().mockResolvedValue(makeFakeClient()),
      getSession: vi.fn().mockReturnValue(makeFakeSessionView()),
      getHistory: vi.fn().mockResolvedValue({
        messages: [
          { role: 'user', content: 'hello' },
          { role: 'assistant', content: 'hi' },
        ],
        truncated: false,
      }),
      getSummary: vi.fn().mockReturnValue(makeSummary()),
      listPersistedSessions: vi.fn().mockReturnValue([
        { cwd: '/test/cwd', sessions: [makeSummary({ id: 'agent-1', spawnSource: 'agent', parentAgentSessionId: 'sid-parent' }), makeSummary({ id: 'user-1', spawnSource: 'user' })] },
      ]),
      abort: vi.fn().mockResolvedValue(undefined),
      // 受理成功后清旧终态 sidecar（session-manager-send-sidecar-stale）
      clearSessionOutcome: vi.fn(),
      getRpcClient: vi.fn(),
      getActiveSessionIds: vi.fn().mockReturnValue([]),
      ...overrides,
    } as unknown as ISessionService
  }

  /** 构造 pi stdout 上的 extension_ui_request JSONL 行（session-manager extension 的序列化形态） */
  function buildUiRequestLine(requestId: string, action: string, params: Record<string, unknown>): string {
    return JSON.stringify({
      type: 'extension_ui_request',
      id: requestId,
      method: 'select',
      title: SESSION_MANAGER_MARKER,
      options: [JSON.stringify({ action, params })],
    })
  }

  /** 构造 malformed 请求行：options[0] 不是合法 JSON（U4-E3 场景） */
  function buildMalformedUiRequestLine(requestId: string): string {
    return JSON.stringify({
      type: 'extension_ui_request',
      id: requestId,
      method: 'select',
      title: SESSION_MANAGER_MARKER,
      options: ['invalid json'],
    })
  }

  interface E2ePipeline {  // oe-exempt:20261027:test:
    pi: FakePiProcessIo
    /** dispatch 单条 pi stdout JSONL 行：解析 → 真实 translate → 真实 interpret → 等 handler 完成 */
    dispatch(piStdoutLine: string): Promise<void>
    /** 前端 UI 超时注册入口（session-manager 路径不应触发——「不弹前端对话框」断言用） */
    onExtensionUIRequest: ReturnType<typeof vi.fn>
  }

  /**
   * 组装 e2e 链路。接线与组合根一致（server.ts 的 SessionManagerHandler 构造 +
   * handleSessionManagerRequest fire-and-forget 委托 + EventInterpreter opts 注入），
   * 只把 pi 子进程 IO 与 SessionService 换成 fake。sd-u5 起 delivery 用真实 registry
   * 装配（fake sessionService 提供 getSession/ensureActive 材料层）。
   */
  function makeE2ePipeline(sessionService: ISessionService): E2ePipeline {
    const pi = new FakePiProcessIo()
    const onExtensionUIRequest = vi.fn()
    const delivery = createSessionDeliveryRegistry({
      getSession: (sid) => sessionService.getSession(sid),
      ensureActive: (sid) => sessionService.ensureActive(sid),
      subscribeAgentSettled: () => () => {},
      recordWorkspace: vi.fn(),
      getMessageBus: () => null,
      outboxStore: memOutboxStore(),
    })
    const handler = new SessionManagerHandler({
      sessionService,
      delivery,
      sendExtensionUiResponse: (sessionId, requestId, response, method) =>
        pi.sendExtensionUiResponse(requestId, response, method),
      notifySessionChanged: () => {},
    })
    let handling: Promise<void> = Promise.resolve()
    const interpreter = new EventInterpreter('sid-parent', {
      send: () => {},
      onExtensionUIRequest,
      onSessionManagerRequest: (requestId, sessionId, action, params) => {
        // fire-and-forget 委托（与 server.handleSessionManagerRequest 一致）；promise 暴露给测试 await
        handling = handler.handle(requestId, sessionId, action as SessionManagerAction | '__malformed__', params)
      },
    })
    return {
      pi,
      onExtensionUIRequest,
      async dispatch(piStdoutLine: string): Promise<void> {
        const event = JSON.parse(piStdoutLine) as PiEvent
        interpreter.interpret(translate(event, 'sid-parent'))
        await handling
      },
    }
  }

  /** 读取 runtime 回写的唯一一条 extension_ui_response 行并解析（多于一条即 fail） */
  function readSingleResponse(pi: FakePiProcessIo): UiResponseWireLine {
    expect(pi.stdinLines, `expected exactly 1 response line, got: ${JSON.stringify(pi.stdinLines)}`).toHaveLength(1)
    const parsed = JSON.parse(pi.stdinLines[0]) as UiResponseWireLine
    expect(parsed.type).toBe('extension_ui_response')
    return parsed
  }

  // wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
  describe('session-manager-e2e-probe', () => {
  describe('U4-E1 create e2e probe', () => {
    it('create 全链路：marker request → 真实 handler 创建 session + 直投初始 prompt + 回写 sessionId', async () => {
      const client = makeFakeClient()
      const sessionService = makeFakeSessionService({
        create: vi.fn().mockResolvedValue(makeSummary({ id: 'child-1', spawnSource: 'agent' })),
        ensureActive: vi.fn().mockResolvedValue(client),
      })
      const pipeline = makeE2ePipeline(sessionService)

      await pipeline.dispatch(buildUiRequestLine('req-create', 'create', {
        cwd: '/test/cwd', label: 'E2E 测试执行', prompt: 'run the suite',
      }))

      // create 以 spawnSource='agent' + parentAgentSessionId=父 session 调用（服务端注入，不信任请求侧）
      expect(sessionService.create).toHaveBeenCalledWith('/test/cwd', 'E2E 测试执行', expect.objectContaining({
        spawnSource: 'agent',
        parentAgentSessionId: 'sid-parent',
      }))
      // 初始 prompt 直投到新 session（sd-u5：delivery.sendDirect → ensureActive + prompt，不走内核队列）
      expect(sessionService.ensureActive).toHaveBeenCalledWith('child-1')
      expect(client.prompt).toHaveBeenCalledWith('run the suite', undefined, undefined)
      // 回写 select value 通道，结果 JSON 含 sessionId/status
      const resp = readSingleResponse(pipeline.pi)
      expect(resp.cancelled).toBeUndefined()
      expect(JSON.parse(resp.value as string)).toEqual(expect.objectContaining({ sessionId: 'child-1', status: 'created' }))
      // 不触发前端 UI（不经 renderer 对话框）
      expect(pipeline.onExtensionUIRequest).not.toHaveBeenCalled()
    })
  })
  describe('U4-E2 manage e2e probe', () => {
    it('marker 翻译：select+SESSION_MANAGER_MARKER → session-manager-ui kind（强类型 action/params）', () => {
      const events = translate(
        JSON.parse(buildUiRequestLine('req-send', 'send', { sessionId: 's1', prompt: 'hello' })) as PiEvent,
        'sid-parent',
      )
      const uiEvent = events.find((e) => e.kind === 'session-manager-ui')
      expect(uiEvent).toBeDefined()
      if (uiEvent?.kind !== 'session-manager-ui') return
      expect(uiEvent.action).toBe('send')
      expect(uiEvent.params).toEqual({ sessionId: 's1', prompt: 'hello' })
      // 不发前端广播：session-manager 请求由 handler 内部消化，extension.ui_request 广播
      // 会被前端 CompanionBand 渲染成无 options 的空壳对话框（2026-08-22 修复回归锁）
      expect(events.some((e) => e.kind === 'message')).toBe(false)
    })

    it.each([
      {
        action: 'send',
        params: { sessionId: 's1', prompt: 'hello' },
        // sd-u5：send 走 delivery.sendChecked——idle 直投受理即回，busy 入队也回 queued；
        // notify-once：probe 未带 notifyId → willNotify:false
        expected: { queued: true, willNotify: false },
      },
      {
        action: 'history',
        params: { sessionId: 's1' },
        expected: {
          messages: [
            { role: 'user', content: 'hello' },
            { role: 'assistant', content: 'hi' },
          ],
          truncated: false,
        },
      },
      {
        action: 'status',
        params: { sessionId: 's1' },
        expected: { status: 'active', modelId: 'openai/gpt-4', undeliveredResults: 0 },
      },
      {
        action: 'list',
        params: {},
        // session-free-interconnect：list 列全部会话（不再过滤 spawnSource）+ 分页字段——
        // 两条替身条目 lastActiveAt 并列，按 id 码元序升序；total/hasMore 为分页口径字段。
        expected: {
          sessions: [
            {
              id: 'agent-1',
              label: 'fake-session',
              cwd: '/test/cwd',
              status: 'active',
              lastActiveAt: 1_755_000_000_000,
              spawnSource: 'agent',
              parentAgentSessionId: 'sid-parent',
            },
            {
              id: 'user-1',
              label: 'fake-session',
              cwd: '/test/cwd',
              status: 'active',
              lastActiveAt: 1_755_000_000_000,
              spawnSource: 'user',
              parentAgentSessionId: 'sid-parent',
            },
          ],
          total: 2,
          hasMore: false,
          undeliveredResults: 0,
        },
      },
      {
        action: 'abort',
        params: { sessionId: 's1' },
        expected: { success: true },
      },
    ] as const)('$action 全链路：pi stdout 行 → 真实 handler → extension_ui_response 回写 pi stdin', async ({ action, params, expected }) => {
      const sessionService = makeFakeSessionService()
      const pipeline = makeE2ePipeline(sessionService)

      await pipeline.dispatch(buildUiRequestLine(`req-${action}`, action, params))

      // 1. 回写唯一一条 response，value 是 action 结果 JSON（真实 handler 的 respond 序列化）
      const resp = readSingleResponse(pipeline.pi)
      expect(resp.id).toBe(`req-${action}`)
      expect(resp.cancelled).toBeUndefined()
      expect(JSON.parse(resp.value ?? 'null')).toEqual(expected)

      // 2. 路由正确：走 onSessionManagerRequest（handler 直接回写），不注册前端 UI 超时
      expect(pipeline.onExtensionUIRequest).not.toHaveBeenCalled()
    })

    it('history tailTurns 截断：只保留最后一个 user turn 起的消息（真实 handler 逻辑）', async () => {
      const messages = [
        { role: 'user', content: 'msg1' },
        { role: 'assistant', content: 'reply1' },
        { role: 'user', content: 'msg2' },
        { role: 'assistant', content: 'reply2' },
      ]
      const pipeline = makeE2ePipeline(makeFakeSessionService({
        getHistory: vi.fn().mockResolvedValue({ messages, truncated: false }),
      }))

      await pipeline.dispatch(buildUiRequestLine('req-history-tail', 'history', { sessionId: 's1', tailTurns: 1 }))

      const resp = readSingleResponse(pipeline.pi)
      expect(JSON.parse(resp.value ?? 'null')).toEqual({
        messages: [
          { role: 'user', content: 'msg2' },
          { role: 'assistant', content: 'reply2' },
        ],
        truncated: true,
      })
    })
  })
  describe('U4-E3 malformed e2e probe', () => {
    it('options[0] 非法 JSON → translate 标记 __malformed__ → handler 回 cancelled，不走正常 switch', async () => {
      const sessionService = makeFakeSessionService()
      const pipeline = makeE2ePipeline(sessionService)

      await pipeline.dispatch(buildMalformedUiRequestLine('req-malformed'))

      // 1. 回写 cancelled（真实 handler malformed 兜底：sendExtensionUiResponse(null, 'select')）
      const resp = readSingleResponse(pipeline.pi)
      expect(resp.id).toBe('req-malformed')
      expect(resp.cancelled).toBe(true)
      expect(resp.value).toBeUndefined()

      // 2. 不触发任何 SessionService 调用（malformed 在 switch 之前兜底返回）
      expect(sessionService.sendMessage).not.toHaveBeenCalled()
      expect(sessionService.getHistory).not.toHaveBeenCalled()
      expect(sessionService.getSummary).not.toHaveBeenCalled()
      expect(sessionService.listPersistedSessions).not.toHaveBeenCalled()
      expect(sessionService.abort).not.toHaveBeenCalled()

      // 3. 不弹前端 UI（onSessionManagerRequest 直接消化，不注册前端超时）
      expect(pipeline.onExtensionUIRequest).not.toHaveBeenCalled()
    })

    it('marker 翻译：options[0] 非法 JSON 时 action 仍为 __malformed__（不 fall-through 普通分支）', () => {
      const events = translate(JSON.parse(buildMalformedUiRequestLine('req-m')) as PiEvent, 'sid-parent')
      const uiEvent = events.find((e) => e.kind === 'session-manager-ui')
      expect(uiEvent).toBeDefined()
      if (uiEvent?.kind !== 'session-manager-ui') return
      expect(uiEvent.action).toBe('__malformed__')
      expect(uiEvent.params).toEqual({})
    })

    it('marker 翻译：action 不在 SESSION_MANAGER_ACTIONS 枚举 → 折叠 __malformed__ 哨兵（枚举检查）', () => {
      // JSON 合法但 action 是非枚举值——与上一条（JSON 解析失败）不同的 malformed 输入维度
      const events = translate(JSON.parse(buildUiRequestLine('req-enum-guard', 'evil', {})) as PiEvent, 'sid-parent')
      const uiEvent = events.find((e) => e.kind === 'session-manager-ui')
      expect(uiEvent).toBeDefined()
      if (uiEvent?.kind !== 'session-manager-ui') return
      expect(uiEvent.action).toBe('__malformed__')
      expect(uiEvent.params).toEqual({})
    })
  })
  });

  // ======================================================================
  // ← src/__tests__/session-history-four-state.test.ts
  //   （turn-boundary-index 重写：四态分派/后台全量任务/缓存就绪通知帧/快照对账
  //   随 D4 一次退役；验收② fixture 对拍改载「索引窗口读取 vs 尾读兼容链」逐条一致
  //   ——两条链共用 convertWindowEntries + segments sidecar 回填，对照防任一侧漏注入）
  // ======================================================================

  describe('SessionHistoryReader —— 验收② fixture 对拍（索引窗口 vs 尾读兼容链）', () => {
    it('索引窗口读取（含 segments sidecar 回填）与尾读链逐条一致，图片/技能 badge 不丢', async () => {
      const dir = fs4.mkdtempSync(path4.join(os4.tmpdir(), 'taiji-u1-fixture-'))
      const sessionId = 'fixture-session-01'
      // sidecar 落共享 tmp dataDir（readSegmentsMetadataFile 缺省推导 = getAttachmentsDir(sessionId)，
      // vitest 防线固定 tmp、fs-guard 白名单内）；session 文件在 mkdtemp fixture 目录
      const sidecarPath = path4.join(getAttachmentsDir4(sessionId), 'segments.json')
      let existsSpy: ReturnType<typeof vi.spyOn> | undefined
      try {
        // ── 组装 fixture：user(+image sidecar) → assistant → user(+skill sidecar) → assistant(toolCall) → toolResult ──
        const userMsg = (text: string) => ({ role: 'user', content: [{ type: 'text', text }], timestamp: 1 })
        const assistantMsg = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }], timestamp: 2 })
        const mkEntry = (id: string, parentId: string | null, message: unknown) =>
          ({ type: 'message', id, parentId, timestamp: '2026-10-29T00:00:00.000Z', message }) as unknown as PiSessionEntry
        const mkCustom = (id: string, parentId: string | null, clientUuid: string, userEntryId: string) =>
          ({ type: 'custom', id, parentId, timestamp: '2026-10-29T00:00:01.000Z', customType: 'taiji.client-msg-id', data: { clientUuid, userEntryId } }) as unknown as PiSessionEntry

        // parentId 链 = 线性 append 链（pi 真实树形：每条 entry 的 parent = 前一条，
        // custom entry 嵌在链中间）——活跃路径单链回溯（computeActivePathEntries）才能
        // 保住 custom entry（clientUuid 映射源）；分叉形态会被裁剪滤掉致回填失效。
        // 消息域收敛：出站文本尾附单形态裸标记（<!--taiji:msg:<uuid>-->，空格分隔）——
        // segments 回填键 = 文本标记提取的 messageId（sidecar 新键同源）；旧 client-msg-id
        // custom entry 映射已退役（mkCustom 行保留 = 活跃路径裁剪链覆盖的惰性遗留行）
        const MARK_A = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f'
        const MARK_B = '9a8b7c6d-5e4f-4a3b-8c9d-0e1f2a3b4c5d'
        const entries: PiSessionEntry[] = [
          mkEntry('e1', null, userMsg(`hello with image <!--taiji:msg:${MARK_A}-->`)),
          mkCustom('c1', 'e1', 'u-fix-1', 'e1'),
          mkEntry('e2', 'c1', assistantMsg('reply one')),
          mkEntry('e3', 'e2', userMsg(`second with skill <!--taiji:msg:${MARK_B}-->`)),
          mkCustom('c2', 'e3', 'u-fix-2', 'e3'),
          mkEntry('e4', 'c2', { role: 'assistant', content: [{ type: 'toolCall', id: 't1', name: 'bash', arguments: { command: 'ls' } }], timestamp: 3 }),
          mkEntry('e5', 'e4', { role: 'toolResult', toolCallId: 't1', toolName: 'bash', content: [{ type: 'text', text: 'OUT' }], timestamp: 4 }),
        ]
        const lines = [
          JSON.stringify({ type: 'session', id: sessionId, version: 1 }), // session header（转换链剥除）
          ...entries.map((e) => JSON.stringify(e)),
        ]
        const filePath = path4.join(dir, `${sessionId}.jsonl`)
        fs4.writeFileSync(filePath, lines.join('\n') + '\n')

        const segments = {
          version: 1,
          entries: [
            { messageId: MARK_A, segments: [{ type: 'text', text: 'hello ' }, { type: 'image', id: 'img-1', path: '/tmp/shot.png', fileName: 'shot.png', displayName: '截图.png' }], timestamp: 1 },
            { messageId: MARK_B, segments: [{ type: 'text', text: 'second ' }, { type: 'skill', name: 'review' }], timestamp: 2 },
          ],
        }
        fs4.mkdirSync(getAttachmentsDir4(sessionId), { recursive: true })
        fs4.writeFileSync(sidecarPath, JSON.stringify(segments))
        const metadata = JSON.parse(fs4.readFileSync(sidecarPath, 'utf-8')) as SegmentsMetadataFile
        // 本文件 process-manager-exit 段注入的文件级 vi.mock('node:fs') 把 existsSync 钉成
        // 恒 false——reader 的 sidecar 存在性检查会被拦（旧对拍两侧手动传 metadata 绕开，
        // 新对拍走 reader 内部读取）。用例内恢复真实 existsSync，finally 复原不影响他段。
        const realFs = await vi.importActual<typeof import('node:fs')>('node:fs')
        existsSpy = vi.spyOn(fs4, 'existsSync').mockImplementation(realFs.existsSync)

        // ── 侧 1：索引窗口读取（真实 PiSessionStore.convertHistory + scanSessions mock 指向 fixture）──
        const { PiSessionStore } = await import('../../../infra/pi/session-store.js')
        const realStore = new PiSessionStore()
        const reader = new SessionHistoryReader({
          pm: { getClient: vi.fn(() => undefined) } as unknown as IProcessManager,
          sessionStore: {
            scanSessions: vi.fn(() => [{ id: sessionId, filePath }]),
            convertHistory: realStore.convertHistory.bind(realStore),
          } as unknown as ISessionStore,
          scanner: { scanTurnBoundariesForward, verifyTurnBoundaries },
        })
        const viaIndex = await reader.getHistory(sessionId)

        // ── 侧 2：尾读兼容链（真实 tailReadHistory + 同一 sidecar 回填）──
        const viaTail = await tailReadHistoryReal(
          filePath, realStore, HISTORY_BUDGET4.RECENT_TURNS, undefined, { segmentsMetadata: metadata },
        )

        // 逐条一致（含 segments 回填后的结构化 content——两条链同一转换出口的构造性对照）
        expect(viaIndex.messages).toEqual(viaTail.messages)
        // 回填生效的正面断言（防「双方同错」的空等价）：图片/技能 badge 从 sidecar 还原
        const user1 = viaIndex.messages.find((m) => m.piEntryId === 'e1')
        expect(user1?.content).toEqual(segments.entries[0]?.segments)
        const user2 = viaIndex.messages.find((m) => m.piEntryId === 'e3')
        expect(user2?.content).toEqual(segments.entries[1]?.segments)
      } finally {
        existsSpy?.mockRestore()
        fs4.rmSync(dir, { recursive: true, force: true })
        fs4.rmSync(sidecarPath, { force: true })
      }
    })
  });
})

// ======================================================================
// ← src/services/session/__tests__/gen-stats-service.test.ts
// ======================================================================

describe('gen-stats-service', () => {
  // ── fixture：mkdtemp + TAIJI_AGENT_DATA_DIR 注入（store 测试同款模式，文件级 env 隔离）──────

  let dataDir: string
  let prevDataDirEnv: string | undefined

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'taiji-gen-stats-'))
    prevDataDirEnv = process.env.TAIJI_AGENT_DATA_DIR
    process.env.TAIJI_AGENT_DATA_DIR = dataDir
  })

  afterEach(() => {
    if (prevDataDirEnv === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
    else process.env.TAIJI_AGENT_DATA_DIR = prevDataDirEnv
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  // ── 服务构造 fixture：窄依赖 mock（deps 面 = 消费方）────────────────────────────────────

  interface Fixture {
    service: GenStatsService
    published: Array<{ sid: string; msg: ServerMessage }>
    getClient: ReturnType<typeof vi.fn>
    getState: ReturnType<typeof vi.fn>
    setOnSessionDestroyed: ReturnType<typeof vi.fn>
    /** [W3] 降级链③读点：lifecycle 注册表记录（IManagedSessionView.modelId 双写缓存）。 */
    getSession: ReturnType<typeof vi.fn>
    /** 模型路由配置快照读取（provider-aggregation 适配：虚拟 key → 成员物理 key 集展开源）。 */
    readRoutes: ReturnType<typeof vi.fn>
  }

  function makeService(getStateImpl?: () => Promise<unknown>, routes: AggregationRoute[] = []): Fixture {
    const published: Array<{ sid: string; msg: ServerMessage }> = []
    const getState = vi.fn(getStateImpl ?? (async () => undefined))
    const getClient = vi.fn(() => (getStateImpl === null ? undefined : ({ getState } as unknown)))
    const setOnSessionDestroyed = vi.fn()
    // W3：SessionSummary.modelId 已删（三状态字段退役），降级链③读点从 getSummary
    // 改到 getSession（注册表记录的同名双写缓存字段）。
    const getSession = vi.fn(() => undefined)
    const readRoutes = vi.fn(() => routes)
    const service = new GenStatsService({
      publish: (sid, msg) => published.push({ sid, msg }),
      pm: { getClient } as unknown as IProcessManager,
      sessionService: { setOnSessionDestroyed, getSession } as unknown as ISessionService,
      readRoutes,
    })
    return { service, published, getClient, getState, setOnSessionDestroyed, getSession, readRoutes }
  }

  /** 无活跃 pi 进程（降级链①不可用）形态 */
  function makeOfflineService(): Fixture {
    const f = makeService(undefined)
    f.getClient.mockReturnValue(undefined)
    return f
  }

  /** 直读落盘文件内容（真实存储位置断言） */
  function readJson(p: string): unknown {
    expect(existsSync(p)).toBe(true)
    return JSON.parse(readFileSync(p, 'utf-8'))
  }

  const NORMAL_SAMPLE = {
    outputTokens: 100,
    durationMs: 2000,
    ttftMs: null,
    model: 'mdl',
    provider: 'prov',
    input: 500,
    cacheRead: 300,
    cacheWrite: 100,
  }

  /** 分布全 null 形态（无样本窗口值；断言可读性辅助——五字段全 null 一字排开太长） */
  const NULL_DIST = { avg: null, p50: null, p99: null, max: null, min: null }

  /** 单样本分布（单条样本五量全等该值，round 取整） */
  function distOfOne(v: number): { avg: number; p50: number; p99: number; max: number; min: number } {
    return { avg: v, p50: v, p99: v, max: v, min: v }
  }

  /** 已知样本分布（显式写出，避免测试内再算一遍聚合逻辑） */
  function dist(avg: number, p50: number, p99: number, max: number, min: number) {
    return { avg, p50, p99, max, min }
  }

  describe('GenStatsService.recordSample（写 1 + bogus guard + 落盘）', () => {
    it('正常样本：speed/cache-ratio 两文件各落一条 + 映射写 1 + 向采样 session 发帧', () => {
      const { service, published } = makeService()
      service.recordSample('s1', { ...NORMAL_SAMPLE })

      expect(readJson(speedFilePath('prov', 'mdl'))).toEqual({ [localDayKey()]: [[100, 2000]] })
      // promptTotal = input + cacheRead + cacheWrite = 900（不含 output，D6 口径）
      expect(readJson(cacheRatioFilePath('prov', 'mdl'))).toEqual({ [localDayKey()]: [[300, 900]] })
      expect(service.sessionsOfModel('prov/mdl')).toEqual(['s1'])
      // 扩展广播：采样 session 自身在映射 → 收到 1 帧
      expect(published).toHaveLength(1)
      expect(published[0]!.sid).toBe('s1')
    })

    it('bogus（output>50 && duration<100）：速度样本丢弃不落盘，命中率样本照常（D7①）', () => {
      const { service } = makeService()
      service.recordSample('s1', { ...NORMAL_SAMPLE, outputTokens: 1000, durationMs: 50 })

      expect(existsSync(speedFilePath('prov', 'mdl'))).toBe(false)
      expect(readJson(cacheRatioFilePath('prov', 'mdl'))).toEqual({ [localDayKey()]: [[300, 900]] })
    })

    it('bogus 阈值边界：output=50 或 duration=100 非 bogus（严格不等，store 谓词语义）', () => {
      const { service } = makeService()
      service.recordSample('s1', { ...NORMAL_SAMPLE, outputTokens: 50, durationMs: 50 })
      service.recordSample('s2', { ...NORMAL_SAMPLE, outputTokens: 1000, durationMs: 100 })
      const speed = readJson(speedFilePath('prov', 'mdl')) as Record<string, unknown[]>
      expect(speed[localDayKey()]).toHaveLength(2)
    })

    it('durationMs=null（无配对 turn-start，D2）：速度样本跳过，命中率样本照常（§3.5）', () => {
      const { service } = makeService()
      service.recordSample('s1', { ...NORMAL_SAMPLE, durationMs: null, outputTokens: 100 })

      expect(existsSync(speedFilePath('prov', 'mdl'))).toBe(false)
      expect(readJson(cacheRatioFilePath('prov', 'mdl'))).toEqual({ [localDayKey()]: [[300, 900]] })
    })

    it('双丢弃（bogus + promptTotal≤0）：无落盘无广播；映射写 1 仍登记（D7②③）', () => {
      const { service, published } = makeService()
      service.recordSample('s1', {
        outputTokens: 1000, durationMs: 50, ttftMs: null, model: 'mdl', provider: 'prov',
        input: 0, cacheRead: null, cacheWrite: null,
      })

      expect(existsSync(speedFilePath('prov', 'mdl'))).toBe(false)
      expect(existsSync(cacheRatioFilePath('prov', 'mdl'))).toBe(false)
      expect(published).toHaveLength(0)
      // 映射写 1 仍然登记（当前归属语义，与写 2/写 3 一致）
      expect(service.sessionsOfModel('prov/mdl')).toEqual(['s1'])
    })

    it('promptTotal≤0 但速度样本合法：仅速度落盘 + 广播（命中率字段保持旧值）', () => {
      const { service, published } = makeService()
      service.recordSample('s1', {
        outputTokens: 80, durationMs: 1500, ttftMs: null, model: 'mdl', provider: 'prov',
        input: 0, cacheRead: null, cacheWrite: null,
      })

      expect(readJson(speedFilePath('prov', 'mdl'))).toEqual({ [localDayKey()]: [[80, 1500]] })
      expect(existsSync(cacheRatioFilePath('prov', 'mdl'))).toBe(false)
      expect(published).toHaveLength(1)
    })

    it('model/provider 缺失：样本整体跳过（防御分支，不抛不落盘）', () => {
      const { service, published } = makeService()
      service.recordSample('s1', { ...NORMAL_SAMPLE, model: null, provider: null })
      expect(published).toHaveLength(0)
      expect(service.sessionsOfModel('prov/mdl')).toEqual([])
    })
  })

  describe('GenStatsService.recordSample ttft（composer-genstats-ttft §3.3 逐字段独立判定）', () => {
    it('ttftMs 非 null：ttft 文件落单元素组 + 广播帧 ttft.current/day = 原值', () => {
      const { service, published } = makeService()
      service.recordSample('s1', { ...NORMAL_SAMPLE, ttftMs: 820 })

      expect(readJson(ttftFilePath('prov', 'mdl'))).toEqual({ [localDayKey()]: [[820]] })
      const frame = published[0]!.msg.payload as GenStatsFrame
      expect(frame.ttft).toEqual({ current: 820, day: distOfOne(820), d7: distOfOne(820), d30: distOfOne(820) })
    })

    it('逐字段独立：durationMs=null 不阻 ttft 落盘（speed 跳过 / ttft+cache 照常）', () => {
      const { service } = makeService()
      service.recordSample('s1', { ...NORMAL_SAMPLE, durationMs: null, ttftMs: 820 })

      expect(existsSync(speedFilePath('prov', 'mdl'))).toBe(false)
      expect(readJson(ttftFilePath('prov', 'mdl'))).toEqual({ [localDayKey()]: [[820]] })
      expect(readJson(cacheRatioFilePath('prov', 'mdl'))).toEqual({ [localDayKey()]: [[300, 900]] })
    })

    it('逐字段独立：ttftMs=null 不写 ttft 文件（speed/cache 判定不受扰，S7 service 侧：无 0 值污染）', () => {
      const { service } = makeService()
      service.recordSample('s1', { ...NORMAL_SAMPLE }) // ttftMs: null

      expect(existsSync(ttftFilePath('prov', 'mdl'))).toBe(false)
      expect(readJson(speedFilePath('prov', 'mdl'))).toEqual({ [localDayKey()]: [[100, 2000]] })
      expect(readJson(cacheRatioFilePath('prov', 'mdl'))).toEqual({ [localDayKey()]: [[300, 900]] })
    })

    it('ttftMs=0 是合法真实测量：落盘 + current 0（无值纪律：0 非 null 充数）', () => {
      const { service } = makeService()
      service.recordSample('s1', { ...NORMAL_SAMPLE, ttftMs: 0 })
      expect(readJson(ttftFilePath('prov', 'mdl'))).toEqual({ [localDayKey()]: [[0]] })
      expect(service.frameFor('s1', 'prov/mdl').ttft.current).toBe(0)
    })

    it('仅 ttft 合法（speed bogus + promptTotal≤0 + ttftMs 有值）：ttft 仍落盘仍广播（三侧全解耦）', () => {
      const { service, published } = makeService()
      service.recordSample('s1', {
        outputTokens: 1000, durationMs: 50, ttftMs: 900, model: 'mdl', provider: 'prov',
        input: 0, cacheRead: null, cacheWrite: null,
      })

      expect(existsSync(speedFilePath('prov', 'mdl'))).toBe(false)
      expect(existsSync(cacheRatioFilePath('prov', 'mdl'))).toBe(false)
      expect(readJson(ttftFilePath('prov', 'mdl'))).toEqual({ [localDayKey()]: [[900]] })
      expect(published).toHaveLength(1)
    })
  })

  describe('GenStatsService 映射三写一清 + 扩展广播（D4）', () => {
    it('扩展广播：同模型多 session，采样后逐 sid 各发一帧（聚合共享、current 各取本会话槽）', () => {
      const { service, published } = makeOfflineService()
      service.recordSample('sA', { ...NORMAL_SAMPLE })
      expect(published).toHaveLength(1)

      // sB 经写 3 形态登记（直接以写 2 代入：同模型重登记）后，sA 再采样 → 双 session 各一帧
      service.onModelSwitched('sB', 'prov/mdl')
      service.recordSample('sA', { ...NORMAL_SAMPLE })

      expect(published).toHaveLength(4) // sA 首采样 1 帧 + sB 切模型快照 1 帧 + sA 二次采样广播 2 帧
      const lastTwo = published.slice(-2)
      expect(lastTwo.map((p) => p.sid).sort()).toEqual(['sA', 'sB'])
      const bySid = new Map(lastTwo.map((p) => [p.sid, p.msg.payload as GenStatsFrame]))
      for (const p of lastTwo) {
        expect(p.msg.type).toBe('session.stats_update')
        const payload = p.msg.payload as GenStatsFrame
        expect(payload.sessionId).toBe(p.sid)
        expect(payload.model).toBe('prov/mdl')
        // 聚合共享：两次样本各 50 t/s → 分布五量同值 50
        expect(payload.speed.day).toEqual(distOfOne(50))
        expect(payload.cacheRatio.day).toBe(33)
      }
      // current 会话隔离：sA 取本会话样本；sB 无本会话样本 → null（无回落，读不到 sA 的值）
      expect(bySid.get('sA')!.speed.current).toBe(50)
      expect(bySid.get('sB')!.speed.current).toBeNull()
      expect(bySid.get('sB')!.cacheRatio.current).toBeNull()
    })

    it('会话隔离：他 session 采样不覆盖本会话 current，聚合仍共享更新', () => {
      const { service, published } = makeOfflineService()
      service.recordSample('sA', { ...NORMAL_SAMPLE })
      service.onModelSwitched('sB', 'prov/mdl')
      service.recordSample('sB', { ...NORMAL_SAMPLE, outputTokens: 400, durationMs: 4000 })

      const frames = published.map((p) => p.msg.payload as GenStatsFrame)
      const lastForA = [...frames].reverse().find((f) => f.sessionId === 'sA')!
      const lastForB = [...frames].reverse().find((f) => f.sessionId === 'sB')!
      expect(lastForA.speed.current).toBe(50) // sA 自己的样本未被 sB 覆盖
      expect(lastForB.speed.current).toBe(100) // sB 自己的样本
      // 聚合共享：sB 采样后两 session 的 day 同步更新（逐样本 50 / 100 t/s → avg=75 / p50=75 / max=100）
      expect(lastForA.speed.day).toEqual(dist(75, 75, 100, 100, 50))
      expect(lastForB.speed.day).toEqual(dist(75, 75, 100, 100, 50))
    })

    it('模型切换来回：切到无本会话样本模型 current=null；切回恢复本会话旧样本', () => {
      const { service, published } = makeOfflineService()
      service.recordSample('s1', { ...NORMAL_SAMPLE })
      service.onModelSwitched('s1', 'prov/mdl2')

      const switched = published[1]!.msg.payload as GenStatsFrame
      expect(switched.model).toBe('prov/mdl2')
      expect(switched.speed.current).toBeNull()

      service.onModelSwitched('s1', 'prov/mdl')
      const back = published[2]!.msg.payload as GenStatsFrame
      expect(back.speed.current).toBe(50)
      expect(back.cacheRatio.current).toBe(33)
    })

    it('迟到旧模型样本：只进该 sid 的旧模型槽，不污染新模型 current', () => {
      const { service } = makeOfflineService()
      service.recordSample('s1', { ...NORMAL_SAMPLE })
      service.onModelSwitched('s1', 'prov/mdl2')
      service.recordSample('s1', { ...NORMAL_SAMPLE }) // turn 中切模型后迟到的旧模型 usage

      expect(service.frameFor('s1', 'prov/mdl2').speed.current).toBeNull()
      expect(service.frameFor('s1', 'prov/mdl').speed.current).toBe(50)
    })

    it('写 2 onModelSwitched：重登记（旧模型清出）+ 推新模型快照帧（无记录 → 全 null + model 恒回填 MF8）', () => {
      const { service, published } = makeOfflineService()
      service.recordSample('s1', { ...NORMAL_SAMPLE })
      // 写 2 正式入口：切到无任何记录的模型 mdl2 → 仍必须推帧（MF8：无记录全 null 帧
      // + model 恒回填，否则场景 4⑥「切模型立即显新模型快照/—」分支不可达）
      service.onModelSwitched('s1', 'prov/mdl2')

      expect(service.sessionsOfModel('prov/mdl')).toEqual([])
      expect(service.sessionsOfModel('prov/mdl2')).toEqual(['s1'])

      const frame = published[1]!.msg.payload as GenStatsFrame
      expect(published[1]!.sid).toBe('s1')
      expect(frame.model).toBe('prov/mdl2')
      expect(frame.speed).toEqual({ current: null, day: NULL_DIST, d7: NULL_DIST, d30: NULL_DIST })
      expect(frame.cacheRatio).toEqual({ current: null, day: null })
    })

    it('写 3 onSnapshotResolved：恢复路径解析回填后 live 帧可达（sessionsOfModel 含该 sid）', () => {
      const { service } = makeOfflineService()
      service.onSnapshotResolved('s9', 'prov/mdl')
      expect(service.sessionsOfModel('prov/mdl')).toEqual(['s9'])
    })

    it('D4 条件回写：切模型后迟到的旧模型 usage 不回写映射（样本仍落盘自带 model 名下）', () => {
      const { service } = makeOfflineService()
      service.recordSample('s1', { ...NORMAL_SAMPLE }) // 旧模型 prov/mdl 采样登记
      service.onModelSwitched('s1', 'prov/mdl2') // turn 中切模型（写 2 重登记）

      // 切模型后迟到的 usage 事件自带旧模型名（prov/mdl）——只落盘，不回写映射
      service.recordSample('s1', { ...NORMAL_SAMPLE })

      // 映射保持新模型：s1 不回旧模型广播集合，新模型广播可达该 sid
      expect(service.sessionsOfModel('prov/mdl')).toEqual([])
      expect(service.sessionsOfModel('prov/mdl2')).toEqual(['s1'])
      // 样本归属仍正确：落盘到自带 model（旧模型）名下，速度/命中率各两条
      expect(readJson(speedFilePath('prov', 'mdl'))).toEqual({ [localDayKey()]: [[100, 2000], [100, 2000]] })
      expect(readJson(cacheRatioFilePath('prov', 'mdl'))).toEqual({ [localDayKey()]: [[300, 900], [300, 900]] })
      expect(existsSync(speedFilePath('prov', 'mdl2'))).toBe(false) // 新模型无落盘
    })

    it('D4 条件回写：未登记（新 sid）与同 key 重复样本均正常回写', () => {
      const { service } = makeOfflineService()
      // 新 sid：未登记 → 回写
      service.recordSample('s-new', { ...NORMAL_SAMPLE })
      expect(service.sessionsOfModel('prov/mdl')).toEqual(['s-new'])
      // 同 key 重复采样：回写幂等，映射不漂移
      service.recordSample('s-new', { ...NORMAL_SAMPLE })
      expect(service.sessionsOfModel('prov/mdl')).toEqual(['s-new'])
    })

    it('清：registerSessionCleanup 挂销毁回调，触发后该 sid 全部条目删除', () => {
      const { service, setOnSessionDestroyed } = makeOfflineService()
      service.registerSessionCleanup()
      expect(setOnSessionDestroyed).toHaveBeenCalledTimes(1)
      const handler = setOnSessionDestroyed.mock.calls[0]![0] as (s: { id: string }) => void

      service.recordSample('s1', { ...NORMAL_SAMPLE })
      expect(service.sessionsOfModel('prov/mdl')).toEqual(['s1'])
      expect(service.frameFor('s1', 'prov/mdl').speed.current).toBe(50)
      handler({ id: 's1' })
      expect(service.sessionsOfModel('prov/mdl')).toEqual([])
      // per-session current 槽同清（无界增长封口；残留会让已删 session 重进时显脏值）
      expect(service.frameFor('s1', 'prov/mdl').speed.current).toBeNull()
    })
  })

  // ── 帧归属：openrouter 系复合 key 完整性（A4/S18 归属上移的 runtime 权威锚）──────────────
  // S18 误杀修复（plan-mode-audit-remediation A4）：Model.id 自含 '/'（openrouter 系
  // "vendor/model"）时，帧 model 字段必须原样携带完整复合 key `${provider}/${Model.id}`，
  // 不被尾段截取——renderer 已删除消费侧 model 比对（纯显示），本侧归属判定是唯一权威，
  // 三条推帧路径的 key 完整性在此锚定。对照组 = Model.id 不含 '/' 的常规系行为不变。

  describe('GenStatsService 帧归属：openrouter 系复合 key 完整性（A4/S18）', () => {
    /** openrouter 系样本：Model.id 自含 '/'（"vendor/model" 形态） */
    const OPENROUTER_SAMPLE = { ...NORMAL_SAMPLE, provider: 'openrouter', model: 'anthropic/claude-3' }

    it('误杀修复（写 1 扩展广播）：openrouter 系采样帧 model = 完整复合 key，广播 sid 正确；对照组常规系不变', () => {
      const { service, published } = makeOfflineService()

      // openrouter 系：modelKey = 'openrouter/anthropic/claude-3'（含两个 '/'，尾段截取只余
      // 'claude-3'——曾因此形态歧义在 renderer 侧被误杀丢弃，修复后 runtime 权威携带完整 key）
      service.recordSample('s1', { ...OPENROUTER_SAMPLE })
      expect(service.sessionsOfModel('openrouter/anthropic/claude-3')).toEqual(['s1'])
      const frame = published[0]!.msg.payload as GenStatsFrame
      expect(published[0]!.sid).toBe('s1')
      expect(frame.sessionId).toBe('s1')
      expect(frame.model).toBe('openrouter/anthropic/claude-3')
      expect(frame.speed.current).toBe(50)
      // 落盘路径按 (provider, model) 切分且 model 段含 '/' 时逆可展（splitModelKey 首个 '/'
      // 切分契约）：读回聚合不串档
      expect(readJson(speedFilePath('openrouter', 'anthropic/claude-3'))).toEqual({
        [localDayKey()]: [[100, 2000]],
      })

      // 对照组（非 openrouter 帧归属不变）：Model.id 不含 '/' 的常规系同场景行为不变
      service.recordSample('s2', { ...NORMAL_SAMPLE })
      const plain = published[1]!.msg.payload as GenStatsFrame
      expect(plain.model).toBe('prov/mdl')
      expect(plain.speed.current).toBe(50)
    })

    it('误杀修复（写 2 onModelSwitched）：openrouter 系 key 重登记 + 快照帧 model 完整回填（无记录全 null 帧 MF8）', () => {
      const { service, published } = makeOfflineService()
      service.onModelSwitched('s1', 'openrouter/anthropic/claude-3')

      expect(service.sessionsOfModel('openrouter/anthropic/claude-3')).toEqual(['s1'])
      const frame = published[0]!.msg.payload as GenStatsFrame
      expect(frame.model).toBe('openrouter/anthropic/claude-3')
      expect(frame.speed).toEqual({ current: null, day: NULL_DIST, d7: NULL_DIST, d30: NULL_DIST })
    })

    it('误杀修复（恢复路径降级链①）：get_state 的 Model.id 自含 / → 复合解析完整 key + 写 3 回填', async () => {
      const { service, getClient, getState } = makeService(async () => ({
        model: { id: 'anthropic/claude-3', provider: 'openrouter' },
      }))
      const frame = await service.getSnapshotForSession('sLive')
      expect(getClient).toHaveBeenCalledWith('sLive')
      expect(getState).toHaveBeenCalled()
      expect(frame.model).toBe('openrouter/anthropic/claude-3')
      // 写 3：完整 openrouter 系 key 登记，live 帧此后可达（归属判定以本侧映射为权威）
      expect(service.sessionsOfModel('openrouter/anthropic/claude-3')).toContain('sLive')
    })
  })

  describe('GenStatsService.frameFor（混合视角：current 会话槽 + 聚合模型全局 + MF8 model 恒回填）', () => {
    it('本会话样本驱动 current；day/d7/d30=窗口加权聚合；model 恒回填', () => {
      const { service } = makeOfflineService()
      service.recordSample('s1', { ...NORMAL_SAMPLE })
      service.recordSample('s1', { ...NORMAL_SAMPLE, outputTokens: 300, durationMs: 3000 })

      const snap = service.frameFor('s1', 'prov/mdl')
      expect(snap.model).toBe('prov/mdl')
      // current = 本会话末条 300/3s = 100 t/s；窗口 = 逐样本 50 / 100 t/s 的分布
      // （avg=75 / p50=75 / p99=100 / max=100 / min=50；[HISTORICAL] 旧加权口径此处为 80）
      expect(snap.speed).toEqual({
        current: 100,
        day: dist(75, 75, 100, 100, 50),
        d7: dist(75, 75, 100, 100, 50),
        d30: dist(75, 75, 100, 100, 50),
      })
      // 命中率：本会话末条 300/900 = 33%；day 加权同值（两样本相同）
      expect(snap.cacheRatio.current).toBe(33)
      expect(snap.cacheRatio.day).toBe(33)
      // 他会话视角：聚合同值、current 不共享（会话隔离）
      const other = service.frameFor('s-other', 'prov/mdl')
      expect(other.speed).toEqual({
        current: null,
        day: dist(75, 75, 100, 100, 50),
        d7: dist(75, 75, 100, 100, 50),
        d30: dist(75, 75, 100, 100, 50),
      })
    })

    it('无回落钉：磁盘有该模型样本但本会话无槽（重启 / 他会话存量）→ current null，聚合照常', () => {
      const { service } = makeOfflineService()
      // 直写文件模拟「聚合存量」（重启后 runtime 内存槽清零，或样本来自其他会话）
      writeDayRecords(speedFilePath('prov', 'mdl'), { [localDayKey()]: [[100, 2000]] })
      writeDayRecords(cacheRatioFilePath('prov', 'mdl'), { [localDayKey()]: [[300, 900]] })

      const snap = service.frameFor('s-fresh', 'prov/mdl')
      expect(snap.speed.current).toBeNull()
      expect(snap.cacheRatio.current).toBeNull()
      expect(snap.speed.day).toEqual(distOfOne(50))
      expect(snap.cacheRatio.day).toBe(33)
    })

    it('无记录模型：全 null 帧 + model 恒回填（MF8，场景 4⑥「无记录则—」分支可达）', () => {
      const { service } = makeOfflineService()
      const snap = service.frameFor('s1', 'other/model-x')
      expect(snap.model).toBe('other/model-x')
      expect(snap.speed).toEqual({ current: null, day: NULL_DIST, d7: NULL_DIST, d30: NULL_DIST })
      expect(snap.cacheRatio).toEqual({ current: null, day: null })
    })

    it('modelKey=null（降级链④走尽）：全 null 且 model 缺省', () => {
      const { service } = makeOfflineService()
      const snap = service.frameFor('s1', null)
      expect(snap.model).toBeUndefined()
      expect(snap.speed).toEqual({ current: null, day: NULL_DIST, d7: NULL_DIST, d30: NULL_DIST })
      expect(snap.cacheRatio).toEqual({ current: null, day: null })
    })

    it('d7/d30 滚动窗口：窗口外日键不参与聚合（day 键直接构造写入）', () => {
      const { service } = makeOfflineService()
      const now = new Date()
      const daysAgo = (n: number): string => localDayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - n))
      // 今日 100/2s + 8 天前 300/3s：d7 不含 8 天前样本，d30 含
      writeDayRecords(speedFilePath('prov', 'mdl'), {
        [daysAgo(8)]: [[300, 3000]],
        [daysAgo(0)]: [[100, 2000]],
      })

      const snap = service.frameFor('s1', 'prov/mdl')
      expect(snap.speed.current).toBeNull() // 直写文件无本会话槽 → 无回落
      expect(snap.speed.day).toEqual(distOfOne(50))
      expect(snap.speed.d7).toEqual(distOfOne(50))
      // d30 含 8 天前 300/3s=100 t/s：逐样本 [50, 100] → avg=75 / max=100 / min=50
      expect(snap.speed.d30).toEqual(dist(75, 75, 100, 100, 50))
    })
  })

  // ── 缓存命中率归因降噪（2026-09-19 D-A）────────────────────────────────────────────────
  // 展示 0% 的样本在已知成因下附 currentMiss，UI 不再渲染裸 0%（shared GenStatsCacheMiss）。
  // 时间控制用 Date.now spy（不用 fake timers：localDayKey 走 new Date()，日键保持真实值）；
  // 测试状态文件级隔离，afterEach 统一 restoreAllMocks。

  /** 展示 0%（read=0，promptTotal=1000） */
  const ZERO_SAMPLE = { ...NORMAL_SAMPLE, input: 1000, cacheRead: 0, cacheWrite: 0 }
  /** 展示 90%（read=900，promptTotal=1000） */
  const HIT_SAMPLE_90 = { ...NORMAL_SAMPLE, input: 100, cacheRead: 900, cacheWrite: 0 }

  describe('GenStatsService 归因降噪（cacheRatio.currentMiss）', () => {
    it('cold-start：本会话首条样本展示 0% → 归因（帧内下发，广播帧同源出口同带）', () => {
      const { service, published } = makeOfflineService()
      service.recordSample('s1', ZERO_SAMPLE)

      const frame = service.frameFor('s1', 'prov/mdl')
      expect(frame.cacheRatio.current).toBe(0)
      expect(frame.cacheRatio.currentMiss).toEqual({ reason: 'cold-start' })
      const broadcast = published.at(-1)!.msg.payload as GenStatsFrame
      expect(broadcast.cacheRatio.currentMiss).toEqual({ reason: 'cold-start' })
    })

    it('命中样本不带归因；随后的新 0% 样本会整槽替换旧注解', () => {
      const { service } = makeOfflineService()
      service.recordSample('s1', ZERO_SAMPLE) // 首条 0% → cold-start
      service.recordSample('s1', HIT_SAMPLE_90)
      // 命中样本：无归因（currentMiss 与「刺眼的 0」严格同域）
      expect(service.frameFor('s1', 'prov/mdl').cacheRatio.currentMiss).toBeUndefined()

      // 非空闲、无 compaction 的 0%：未知成因 → 保留裸 0%（不降噪，清掉旧 cold-start 注解）
      service.recordSample('s1', ZERO_SAMPLE)
      const frame = service.frameFor('s1', 'prov/mdl')
      expect(frame.cacheRatio.current).toBe(0)
      expect(frame.cacheRatio.currentMiss).toBeUndefined()
    })

    it('idle-expiry：距上一次请求空闲 > 5min 的首个 0% → 归因 + 实际 idleMs', () => {
      const now = vi.spyOn(Date, 'now')
      now.mockReturnValue(1_000_000)
      const { service } = makeOfflineService()
      service.recordSample('s1', HIT_SAMPLE_90)

      now.mockReturnValue(1_000_000 + 6 * 60_000) // 6 分钟
      service.recordSample('s1', ZERO_SAMPLE)

      expect(service.frameFor('s1', 'prov/mdl').cacheRatio.currentMiss).toEqual({
        reason: 'idle-expiry',
        idleMs: 6 * 60_000,
      })
    })

    it('idle 边界：空闲恰好 5min → 不归因；超 TTL 1ms → 归因（严格大于，基准 = 上一次请求）', () => {
      const now = vi.spyOn(Date, 'now')
      now.mockReturnValue(1_000_000)
      const { service } = makeOfflineService()
      service.recordSample('s1', HIT_SAMPLE_90)

      now.mockReturnValue(1_000_000 + 5 * 60_000) // 恰好 TTL：不归因（严格大于）
      service.recordSample('s1', ZERO_SAMPLE)
      expect(service.frameFor('s1', 'prov/mdl').cacheRatio.currentMiss).toBeUndefined()

      now.mockReturnValue(1_000_000 + 2 * 5 * 60_000 + 1) // 距上一次请求 TTL+1ms → 归因
      service.recordSample('s1', ZERO_SAMPLE)
      expect(service.frameFor('s1', 'prov/mdl').cacheRatio.currentMiss).toEqual({
        reason: 'idle-expiry',
        idleMs: 5 * 60_000 + 1,
      })
    })

    it('context-rewrite：markContextRewritten 后首个 0% → 归因；优先级高于空闲超时', () => {
      const now = vi.spyOn(Date, 'now')
      now.mockReturnValue(1_000_000)
      const { service } = makeOfflineService()
      service.recordSample('s1', HIT_SAMPLE_90)
      service.markContextRewritten('s1')

      now.mockReturnValue(2_600_000) // 同时空闲超 TTL（1h）——前缀重写是结构性成因，优先
      service.recordSample('s1', ZERO_SAMPLE)

      expect(service.frameFor('s1', 'prov/mdl').cacheRatio.currentMiss).toEqual({ reason: 'context-rewrite' })
    })

    it('context-rewrite 一次性：标记被紧随其后的样本消费（命中即消费），下一条 0% 不再归因', () => {
      const { service } = makeOfflineService()
      service.recordSample('s1', HIT_SAMPLE_90)
      service.markContextRewritten('s1')
      service.recordSample('s1', HIT_SAMPLE_90) // 标记被本条消费（非 0%，无注解可附）
      service.recordSample('s1', ZERO_SAMPLE)

      expect(service.frameFor('s1', 'prov/mdl').cacheRatio.currentMiss).toBeUndefined()
    })

    it('provider 未上报 cache 字段（两字段全缺省）→ 不落盘不变槽（显示保留上一条，非 0%）', () => {
      const { service, published } = makeOfflineService()
      service.recordSample('s1', HIT_SAMPLE_90) // 首条：速度 + 命中率双落盘 + 广播
      service.recordSample('s1', { ...HIT_SAMPLE_90, input: 5000, cacheRead: null, cacheWrite: null })

      // 命中率文件不再写（无计量 ≠ 0% miss）；本条仍有合法速度样本 → 速度落盘 + 广播一帧
      expect(readJson(cacheRatioFilePath('prov', 'mdl'))).toEqual({ [localDayKey()]: [[900, 1000]] })
      const broadcast = published.at(-1)!.msg.payload as GenStatsFrame
      expect(broadcast.cacheRatio.current).toBe(90) // 槽未被 null-null 样本改写
      expect(broadcast.cacheRatio.currentMiss).toBeUndefined()
    })

    it('会话隔离：sA 的 idle 归因不污染 sB（sB 首条仍为 cold-start，idle 基准各自独立）', () => {
      const now = vi.spyOn(Date, 'now')
      now.mockReturnValue(1_000_000)
      const { service } = makeOfflineService()
      service.recordSample('sA', HIT_SAMPLE_90)

      now.mockReturnValue(1_000_000 + 10 * 60_000) // 10 分钟后：sA 的 miss 返归因，sB 首条回 cold-start
      service.recordSample('sA', ZERO_SAMPLE)
      service.recordSample('sB', ZERO_SAMPLE)

      expect(service.frameFor('sA', 'prov/mdl').cacheRatio.currentMiss).toEqual({
        reason: 'idle-expiry',
        idleMs: 10 * 60_000,
      })
      expect(service.frameFor('sB', 'prov/mdl').cacheRatio.currentMiss).toEqual({ reason: 'cold-start' })
    })

    it('恢复路径保留归因：getSnapshotForSession（RPC 帧）与 live 帧同带 currentMiss', async () => {
      const { service } = makeOfflineService()
      service.recordSample('s1', ZERO_SAMPLE)

      const frame = await service.getSnapshotForSession('s1')
      expect(frame.model).toBe('prov/mdl')
      expect(frame.cacheRatio.currentMiss).toEqual({ reason: 'cold-start' })
    })

    it('销毁清理：session 销毁后归因状态同清（frameFor 全空，无残留注解）', () => {
      const { service, setOnSessionDestroyed } = makeOfflineService()
      service.registerSessionCleanup()
      const handler = setOnSessionDestroyed.mock.calls[0]![0] as (s: { id: string }) => void
      service.recordSample('s1', ZERO_SAMPLE)

      handler({ id: 's1' })
      const frame = service.frameFor('s1', 'prov/mdl')
      expect(frame.cacheRatio.current).toBeNull()
      expect(frame.cacheRatio.currentMiss).toBeUndefined()
    })
  })

  describe('GenStatsService.frameFor ttft（composeFrame 真实聚合 + current 槽 modelKey 校验 + S4 恢复路径）', () => {
    it('composeFrame ttft 真实聚合（D1 占位覆写核验：非全 null）：current=本会话末条原值、day/d7/d30=p50', () => {
      const { service } = makeOfflineService()
      service.recordSample('s1', { ...NORMAL_SAMPLE, ttftMs: 300 })
      service.recordSample('s1', { ...NORMAL_SAMPLE, ttftMs: 100 })
      service.recordSample('s1', { ...NORMAL_SAMPLE, ttftMs: 200 })

      const snap = service.frameFor('s1', 'prov/mdl')
      // 分布 [100,200,300]：avg/p50=200 / p99=max=300 / min=100；current = 末条 200 原值
      const expected = dist(200, 200, 300, 300, 100)
      expect(snap.ttft).toEqual({ current: 200, day: expected, d7: expected, d30: expected })
      expect(snap.ttft.day.p50).not.toBeNull() // 覆写核验：U3 已把 D1 全 null 占位换为真实聚合
    })

    it('偶数样本 p50 取整：820/1000 → (820+1000)/2 = 910；current=末条原值', () => {
      const { service } = makeOfflineService()
      service.recordSample('s1', { ...NORMAL_SAMPLE, ttftMs: 820 })
      service.recordSample('s1', { ...NORMAL_SAMPLE, ttftMs: 1000 })
      // [820,1000]：avg=910 / p50=910 / p99=max=1000 / min=820
      const expected = dist(910, 910, 1000, 1000, 820)
      expect(service.frameFor('s1', 'prov/mdl').ttft).toEqual({
        current: 1000,
        day: expected,
        d7: expected,
        d30: expected,
      })
    })

    it('current 槽 modelKey 校验同 speed 槽：切模型 → 新模型 current null（无回落），旧模型槽保留', () => {
      const { service } = makeOfflineService()
      service.recordSample('s1', { ...NORMAL_SAMPLE, ttftMs: 820 })
      service.onModelSwitched('s1', 'prov/mdl2')

      expect(service.frameFor('s1', 'prov/mdl2').ttft.current).toBeNull()
      expect(service.frameFor('s1', 'prov/mdl').ttft.current).toBe(820)
    })

    it('迟到旧模型样本只进旧模型 ttft 槽，不污染新模型 current（S7 异模型残留）', () => {
      const { service } = makeOfflineService()
      service.recordSample('s1', { ...NORMAL_SAMPLE, ttftMs: 820 })
      service.onModelSwitched('s1', 'prov/mdl2')
      service.recordSample('s1', { ...NORMAL_SAMPLE, ttftMs: 700 }) // 迟到旧模型 usage

      expect(service.frameFor('s1', 'prov/mdl2').ttft.current).toBeNull()
      expect(service.frameFor('s1', 'prov/mdl').ttft.current).toBe(700)
    })

    it('本会话无 ttft 样本但磁盘有存量 → current null（无回落）+ 聚合照常', () => {
      const { service } = makeOfflineService()
      writeDayRecords<TtftRecord>(ttftFilePath('prov', 'mdl'), { [localDayKey()]: [[820]] })

      const snap = service.frameFor('s-fresh', 'prov/mdl')
      expect(snap.ttft.current).toBeNull()
      expect(snap.ttft.day).toEqual(distOfOne(820))
    })

    it('恢复路径回填（S4）：重启形态（磁盘存量 + 内存槽清零）经 getSnapshotForSession 回填一致', async () => {
      const { service } = makeService(async () => ({ model: { id: 'mdl', provider: 'prov' } }))
      const now = new Date()
      const daysAgo = (n: number): string =>
        localDayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - n))
      writeDayRecords<TtftRecord>(ttftFilePath('prov', 'mdl'), {
        [daysAgo(0)]: [[820]],
        [daysAgo(8)]: [[9000]], // d7 窗口外、d30 窗口内（重尾不拉飞近期 p50）
      })

      const frame = await service.getSnapshotForSession('s-fresh')
      expect(frame.model).toBe('prov/mdl')
      expect(frame.ttft.current).toBeNull() // 重启后本会话槽清零 →「—」；day/d7/d30 从磁盘回填
      expect(frame.ttft.day).toEqual(distOfOne(820))
      expect(frame.ttft.d7).toEqual(distOfOne(820))
      // d30 = [820, 9000]：avg=4910 / p50=(820+9000)/2=4910 / p99=max=9000
      expect(frame.ttft.d30).toEqual(dist(4910, 4910, 9000, 9000, 820))
    })
  })

  describe('GenStatsService.getSnapshotForSession（恢复路径降级链，D4）', () => {
    it('① get_state 成功：解析 provider/id 复合 key + 写 3 回填 + 帧 current=本会话样本', async () => {
      const { service, getClient } = makeService(async () => ({ model: { id: 'mdl', provider: 'prov' } }))
      service.recordSample('sOther', { ...NORMAL_SAMPLE }) // prov/mdl 已有样本（sOther 的）

      const frame = await service.getSnapshotForSession('sLive')
      expect(getClient).toHaveBeenCalledWith('sLive')
      expect(frame.sessionId).toBe('sLive')
      expect(frame.model).toBe('prov/mdl')
      expect(frame.speed.current).toBeNull() // sLive 无本会话样本 → 无回落（sOther 的值不共享）
      expect(frame.speed.day).toEqual(distOfOne(50)) // 聚合全局可见
      // 写 3：解析成功即登记，live 帧此后可达
      expect(service.sessionsOfModel('prov/mdl')).toContain('sLive')
    })

    it('② get_state 失败 → 内存映射命中（该 session 采样过）', async () => {
      const { service } = makeService(async () => { throw new Error('pi offline') })
      service.recordSample('s1', { ...NORMAL_SAMPLE })

      const frame = await service.getSnapshotForSession('s1')
      expect(frame.model).toBe('prov/mdl')
      expect(frame.speed.current).toBe(50)
    })

    it('③ get_state 失败 + 无映射 → 注册表记录缓存值（getSession 的 modelId 双写缓存）', async () => {
      const { service, getSession } = makeService(async () => { throw new Error('pi offline') })
      getSession.mockReturnValue({ id: 's1', modelId: 'prov/mdl-cached' })

      const frame = await service.getSnapshotForSession('s1')
      expect(getSession).toHaveBeenCalledWith('s1')
      expect(frame.model).toBe('prov/mdl-cached')
      expect(frame.speed).toEqual({ current: null, day: NULL_DIST, d7: NULL_DIST, d30: NULL_DIST })
    })

    it('④ 全部未命中：全 null 帧 + model 缺省（不卡加载）', async () => {
      const { service } = makeOfflineService()
      const frame = await service.getSnapshotForSession('sUnknown')
      expect(frame).toEqual({
        sessionId: 'sUnknown',
        speed: { current: null, day: NULL_DIST, d7: NULL_DIST, d30: NULL_DIST },
        cacheRatio: { current: null, day: null },
        ttft: { current: null, day: NULL_DIST, d7: NULL_DIST, d30: NULL_DIST },
      })
      expect(frame.model).toBeUndefined()
    })
  })

  // ── interpreter 接线（u3 验收①：turn-usage → onGenStats 回调）────────────────────────

  function makeInterpreter(onGenStats: ReturnType<typeof vi.fn>): EventInterpreter {
    return new EventInterpreter('s1', { send: () => {}, onGenStats: onGenStats as never })
  }

  const TURN_USAGE_EVENT: PiTranslatedEvent = {
    kind: 'turn-usage',
    sessionId: 's1',
    inputTokens: 30,
    totalTokens: 30,
    outputTokens: 100,
    cacheRead: 300,
    cacheWrite: 100,
    input: 500,
    model: 'mdl',
    provider: 'prov',
  }

  /** assistant message_end 帧（照抄 event-adapter 翻译形态：{sessionId, entry: PiMessageEntry}；构造范式同 event-interpreter.test.ts D3 矩阵）。 */
  function makeAssistantMessageEnd(): ServerMessage {
    return {
      type: 'message.message_end',
      payload: {
        sessionId: 's1',
        entry: { type: 'message', timestamp: new Date().toISOString(), message: { role: 'assistant' } },
      },
    }
  }

  describe('EventInterpreter gen-stats 接线（D1/D2）', () => {
    it('turn-start → message_end(assistant) → turn-usage：onGenStats 携带扩展字段 + durationMs=LLM 窗口差', () => {
      vi.useFakeTimers()
      const onGenStats = vi.fn()
      const interp = makeInterpreter(onGenStats)
      const T0 = 1_000_000
      vi.setSystemTime(T0)
      interp.interpret([{ kind: 'turn-start', messageId: 'm1' }])
      vi.setSystemTime(T0 + 5_000)
      interp.interpret([{ kind: 'message', message: makeAssistantMessageEnd() }]) // message_end 结算窗口 t1-t0=5000
      vi.setSystemTime(T0 + 35_000) // end → usage 之间的墙钟（工具执行等）不得计入窗口
      interp.interpret([TURN_USAGE_EVENT])

      expect(onGenStats).toHaveBeenCalledTimes(1)
      expect(onGenStats).toHaveBeenCalledWith('s1', {
        outputTokens: 100,
        durationMs: 5_000,
        ttftMs: null,
        model: 'mdl',
        provider: 'prov',
        input: 500,
        cacheRead: 300,
        cacheWrite: 100,
      })
    })

    it('无配对 turn-start（runtime 中途启动/事件丢失）：durationMs=null（D2）', () => {
      const onGenStats = vi.fn()
      const interp = makeInterpreter(onGenStats)
      interp.interpret([TURN_USAGE_EVENT])
      expect(onGenStats).toHaveBeenCalledWith('s1', expect.objectContaining({ durationMs: null }))
    })

    it('消费后置空：缺配对结束的下一个 turn-usage 不得复用上一窗口（§3.5 一致性）', () => {
      vi.useFakeTimers()
      const onGenStats = vi.fn()
      const interp = makeInterpreter(onGenStats)
      const T0 = 2_000_000
      vi.setSystemTime(T0)
      interp.interpret([{ kind: 'turn-start', messageId: 'm1' }])
      vi.setSystemTime(T0 + 5_000)
      interp.interpret([{ kind: 'message', message: makeAssistantMessageEnd() }])
      interp.interpret([TURN_USAGE_EVENT])
      // 第二个 turn-usage 缺配对结束（真未结束：pi 崩溃/断连）：窗口消费后置 null + 重锚
      // 清除不变量——若旧窗口未清会复用 5_000 产出「旧窗口 × 新 token」脏样本（系统性
      // 失真），必须为 null（§3.5：速度样本跳过而非脏样本）
      vi.setSystemTime(T0 + 10_000)
      interp.interpret([TURN_USAGE_EVENT])

      expect(onGenStats).toHaveBeenCalledTimes(2)
      expect(onGenStats).toHaveBeenNthCalledWith(1, 's1', expect.objectContaining({ durationMs: 5_000 }))
      expect(onGenStats).toHaveBeenNthCalledWith(2, 's1', expect.objectContaining({ durationMs: null }))
    })

    it('context.update 链路不受影响：onContextUpdate 照常触发（既有行为回归钉）', () => {
      const onGenStats = vi.fn()
      const onContextUpdate = vi.fn()
      const interp = new EventInterpreter('s1', {
        send: () => {},
        onGenStats: onGenStats as never,
        onContextUpdate,
      })
      interp.interpret([TURN_USAGE_EVENT])
      expect(onContextUpdate).toHaveBeenCalledWith('s1', { inputTokens: 30, totalTokens: 30 })
    })

    it('compaction 成功 → onCompactionContextRewritten（归因降噪接线：上下文重写标记）', () => {
      const onCompactionContextRewritten = vi.fn()
      const interp = new EventInterpreter('s1', { send: () => {}, onCompactionContextRewritten })
      interp.interpret([{ kind: 'compaction-end', reason: 'manual', aborted: false, result: { summary: 'S' } }])

      expect(onCompactionContextRewritten).toHaveBeenCalledTimes(1)
      expect(onCompactionContextRewritten).toHaveBeenCalledWith('s1')
    })

    it('compaction aborted（无 result）/ failed（errorMessage 真值）→ 不标记（上下文未变，不得误标）', () => {
      const onCompactionContextRewritten = vi.fn()
      const interp = new EventInterpreter('s1', { send: () => {}, onCompactionContextRewritten })
      interp.interpret([
        { kind: 'compaction-end', reason: 'threshold', aborted: true },
        { kind: 'compaction-end', reason: 'manual', aborted: false, errorMessage: 'summarize failed' },
      ])

      expect(onCompactionContextRewritten).not.toHaveBeenCalled()
    })
  })

  // ── Gate A ②：event-adapter handleTurnEndPi 扩展字段提取（D1，无人认领防线）────────────

  describe('event-adapter handleTurnEndPi 扩展字段提取（D1）', () => {
    function turnEndEvent(message: Record<string, unknown>): PiTurnEndEvent {
      return { type: 'turn_end', turnIndex: 0, message, toolResults: [] } as unknown as PiTurnEndEvent
    }

    it('完整 usage + model/provider → turn-usage 携带全部扩展字段', () => {
      const events = translate(turnEndEvent({
        role: 'assistant',
        content: [],
        usage: { input: 100, output: 200, totalTokens: 500, cacheRead: 300, cacheWrite: 50 },
        model: 'mimo-v2.6-flash',
        provider: 'xiaomi-token-plan-cn',
      }), 's1')

      expect(events.find((e) => e.kind === 'turn-usage')).toEqual({
        kind: 'turn-usage',
        sessionId: 's1',
        inputTokens: 500,
        totalTokens: 500,
        outputTokens: 200,
        cacheRead: 300,
        cacheWrite: 50,
        input: 100,
        model: 'mimo-v2.6-flash',
        provider: 'xiaomi-token-plan-cn',
      })
    })

    it('字段缺省 → null 编码（禁 ?? 0）；无 totalTokens → 空（既有早退门控不变）', () => {
      const events = translate(turnEndEvent({ role: 'assistant', content: [], usage: { totalTokens: 10 } }), 's1')
      expect(events.find((e) => e.kind === 'turn-usage')).toEqual({
        kind: 'turn-usage',
        sessionId: 's1',
        inputTokens: 10,
        totalTokens: 10,
        outputTokens: null,
        cacheRead: null,
        cacheWrite: null,
        input: null,
        model: null,
        provider: null,
      })

      const none = translate(turnEndEvent({ role: 'assistant', content: [] }), 's1')
      expect(none.filter((e) => e.kind === 'turn-usage')).toHaveLength(0)
    })
  })

  // ── Gate A ③：session-service 写 2 tap 机制（state_changed 后置 tap / 帧序 / bus 替换 memoize）──

  describe('SessionService 写 2 tap（setGenStatsModelSwitchTap / 映射 bus 视图）', () => {
    beforeEach(() => {
      vi.useFakeTimers()
    })

    /** d1-usage-protocol-invariants 同款最小 fixture：真实 bus + fake pi client + 全 mock 依赖。 */
    function makeSvcFixture() {
      const state: Record<string, unknown> = {
        sessionName: 'tap', thinkingLevel: 'low', model: { id: 'model-a', provider: 'p' }, pendingMessageCount: 0,
      }
      const client = {
        getState: vi.fn(async () => state),
        getSessionStats: vi.fn(async () => ({ contextUsage: { tokens: 100, contextWindow: 128000, percent: 1 } })),
        getCommands: vi.fn(async () => []),
        setModel: vi.fn(async () => undefined),
      }
      const pm = {
        onSessionExit: vi.fn(),
        getClient: vi.fn(() => client as unknown as IPiEngine),
      } as unknown as IProcessManager
      const bus = new MessageBus()
      const publishSpy1 = vi.spyOn(bus, 'publish')
      const svc = new SessionService(
        pm,
        { broadcast: vi.fn() } as unknown as IMessageBroker,
        () => ({ attach: vi.fn(), detach: vi.fn() }),
        '/test/project-root',
        {} as never,
        { getDefaultModel: () => ({ provider: 'p', modelId: 'model-a' }) } as never,
        { scanSessions: vi.fn(() => []), extractSessionOutcome: vi.fn(() => null), persistSessionEnd: vi.fn() } as never,
        { pruneStaleCache: vi.fn(), readGitInfo: vi.fn(() => undefined) } as never,
        {} as never,
        bus,
      )
      svc.setMessageBus(bus)
      return { svc, bus, client, publishSpy1 }
    }

    it('state_changed 发布后 tap 被调且帧序构造性成立（ws 先收到 state_changed，tap 后执行，MF9）', async () => {
      const { svc, bus } = makeSvcFixture()
      const order: string[] = []
      const ws = { readyState: 1, send: (p: string) => { if (p.includes('"session.state_changed"')) order.push('ws:state_changed') } }
      bus.subscribe('s-tap', ws as never)
      const tapCalls: Array<[string, string]> = []
      svc.setGenStatsModelSwitchTap((sid, mk) => { tapCalls.push([sid, mk]); order.push('tap') })

      await svc.initializeManagedSession('s-tap', {} as unknown as IPiEngine, '/tmp', 'w1')
      await vi.advanceTimersByTimeAsync(500)

      expect(tapCalls.length).toBeGreaterThanOrEqual(1)
      expect(tapCalls[0]![0]).toBe('s-tap')
      expect(tapCalls[0]![1]).toBe('p/model-a')
      expect(order[0]).toBe('ws:state_changed')
      expect(order[1]).toBe('tap')
    })

    it('publish 非 state_changed 类型不触发 tap', () => {
      const { svc, bus } = makeSvcFixture()
      const tap = vi.fn()
      svc.setGenStatsModelSwitchTap(tap)
      bus.publish('s-x', { type: 'message.message_start', payload: { sessionId: 's-x' } } as never)
      bus.publish('s-x', { type: 'context.update', payload: { sessionId: 's-x' } } as never)
      expect(tap).not.toHaveBeenCalled()
    })

    it('bus 替换后 memoize 重建：state_changed 落新 bus、tap 继续被调、旧 bus 不再收新帧', async () => {
      const { svc, client, publishSpy1 } = makeSvcFixture()
      const tap = vi.fn()
      svc.setGenStatsModelSwitchTap(tap)
      await svc.initializeManagedSession('s-r', {} as unknown as IPiEngine, '/tmp', 'w1')
      await vi.advanceTimersByTimeAsync(500)
      const stateFramesOnBus1 = publishSpy1.mock.calls.filter(([, m]) => m.type === 'session.state_changed').length
      expect(stateFramesOnBus1).toBeGreaterThanOrEqual(1)

      const bus2 = new MessageBus()
      const publishSpy2 = vi.spyOn(bus2, 'publish')
      svc.setMessageBus(bus2)
      client.getState.mockResolvedValue({
        sessionName: 'tap', thinkingLevel: 'low', model: { id: 'model-b', provider: 'p' }, pendingMessageCount: 0,
      })
      await svc.switchModel('s-r', 'p' as never, 'model-b')
      await vi.advanceTimersByTimeAsync(1000)

      expect(publishSpy2.mock.calls.filter(([, m]) => m.type === 'session.state_changed').length).toBeGreaterThanOrEqual(1)
      expect(tap).toHaveBeenCalledWith('s-r', 'p/model-b')
      // 旧 bus 视图随 memoize 失效：替换后无新增 state_changed
      expect(publishSpy1.mock.calls.filter(([, m]) => m.type === 'session.state_changed').length).toBe(stateFramesOnBus1)
    })
  })

  // ── Gate A ④：session-message-handler getGenStats case（D4 恢复路径路由）────────────────

  describe('SessionMessageHandler session.getGenStats case', () => {
    const MSG = { type: 'session.getGenStats', id: 'req-1', payload: { sessionId: 's9' } } as never
    const WS = {} as never

    function makeHandler(genStats?: { getSnapshotForSession: (sid: string) => Promise<GenStatsFrame> }) {
      const replies: Array<{ id: string | undefined; type: string; payload: unknown }> = []
      const errors: Array<{ code: string }> = []
      const ctx = {
        send: vi.fn(),
        reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: unknown) => {
          replies.push({ id, type, payload })
        }),
        sendError: vi.fn((_ws: unknown, code: string) => { errors.push({ code }) }),
        sessionService: {},
        genStatsService: genStats,
      }
      const handler = new SessionMessageHandler(ctx as unknown as ConstructorParameters<typeof SessionMessageHandler>[0])
      return { handler, replies, errors }
    }

    it('未注入 genStatsService → sendError gen_stats_unsupported（importService 同款防御）', async () => {
      const { handler, errors, replies } = makeHandler()
      await handler.handleSessionMessage(MSG, WS)
      expect(errors).toEqual([{ code: 'gen_stats_unsupported' }])
      expect(replies).toHaveLength(0)
    })

    it('注入 → reply session.stats_update，payload = 降级链快照帧（handler 只透传）', async () => {
      const frame: GenStatsFrame = {
        sessionId: 's9',
        speed: { current: 50, day: distOfOne(50), d7: NULL_DIST, d30: NULL_DIST },
        cacheRatio: { current: null, day: null },
        ttft: { current: null, day: NULL_DIST, d7: NULL_DIST, d30: NULL_DIST },
        model: 'prov/mdl',
      }
      const getSnapshotForSession = vi.fn(async () => frame)
      const { handler, replies, errors } = makeHandler({ getSnapshotForSession })

      await handler.handleSessionMessage(MSG, WS)

      expect(errors).toHaveLength(0)
      expect(getSnapshotForSession).toHaveBeenCalledWith('s9')
      expect(replies).toEqual([{ id: 'req-1', type: 'session.stats_update', payload: frame }])
    })
  })

  // ── 模型路由适配（provider-aggregation × gen-stats 命名空间展开层）────────────────────
  //
  // 失配形态（prod 实机证据，fact-check A20/A21）：pi 只让本次请求用物理模型、会话状态留
  // 虚拟 `aggregation/<routeId>`（agent-session.js isVirtualModel 分支）→ 采样按物理 key
  // 落盘正确，而 current 匹配 / 窗口聚合 / 广播反向寻址三处按字符串全等 → 路由会话帧值全 null。
  // 修法 = 读侧展开层（gen-stats-model-keys.ts）：虚拟 key → 成员物理 key 集。

  /** 测试用路由 fixture（形状 SSOT = extension-protocol aggregation.ts） */
  function routeFixture(id: string, members: Array<[string, string]>): AggregationRoute {
    return {
      id, name: id, modelId: id, enabled: true, mode: 'simple',
      members: members.map(([providerId, modelId], i) => ({ id: `m${i}`, providerId, modelId, type: 'none' as const })),
      specials: [],
    }
  }

  const ROUTE_A: AggregationRoute[] = [routeFixture('route-a', [['faux', 'faux-1']])]
  const ROUTE_AB: AggregationRoute[] = [routeFixture('route-a', [['faux', 'faux-1'], ['faux', 'faux-1-b']])]

  describe('GenStatsService 模型路由适配（虚拟 key 展开层）', () => {
    it('路由会话采样：帧 model = 虚拟 key、current 三槽非 null、磁盘只落物理文件、采样 sid 收到帧', () => {
      const { service, published } = makeService(undefined, ROUTE_A)
      // 会话权威 key = 虚拟路由（state_changed 登记，写 2 同形态）
      service.onModelSwitched('s1', 'aggregation/route-a')
      published.length = 0
      // turn 采样：pi 以物理模型完成本次请求，usage 样本自带物理 provider/model
      service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'faux-1', provider: 'faux', ttftMs: 120 })

      expect(published).toHaveLength(1)
      const frame = published[0]!.msg.payload as GenStatsFrame
      expect(frame.model).toBe('aggregation/route-a')
      expect(frame.speed.current).toBe(50) // 100 tok / 2000ms = 50 t/s
      expect(frame.cacheRatio.current).toBe(33) // 300/900 → 加权命中率百分比制（round(33.33)）
      expect(frame.ttft.current).toBe(120)
      // 磁盘仍只落物理模型文件（零存储格式变更：无 aggregation__*.json）
      expect(existsSync(speedFilePath('faux', 'faux-1'))).toBe(true)
      expect(existsSync(speedFilePath('aggregation', 'route-a'))).toBe(false)
    })

    it('同路由另一会话（未采样）经反向寻址收到帧：frame.model = 其自身虚拟 key', () => {
      const { service, published } = makeService(undefined, ROUTE_A)
      service.onModelSwitched('s1', 'aggregation/route-a')
      service.onModelSwitched('s2', 'aggregation/route-a')
      published.length = 0

      service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'faux-1', provider: 'faux' })

      const sids = published.map((p) => p.sid).sort()
      expect(sids).toEqual(['s1', 's2'])
      for (const p of published) {
        expect((p.msg.payload as GenStatsFrame).model).toBe('aggregation/route-a')
      }
      // s2 无本会话样本 → current null（无回落纪律），但帧可达（修复前 s2 完全收不到帧）
      const s2Frame = published.find((p) => p.sid === 's2')!.msg.payload as GenStatsFrame
      expect(s2Frame.speed.current).toBeNull()
      const s1Frame = published.find((p) => p.sid === 's1')!.msg.payload as GenStatsFrame
      expect(s1Frame.speed.current).toBe(50)
    })

    it('混合场景：路由会话与物理直连会话各收到自己权威 key 的帧', () => {
      const { service, published } = makeService(undefined, ROUTE_A)
      service.onModelSwitched('s-route', 'aggregation/route-a')
      service.onModelSwitched('s-direct', 'faux/faux-1')
      published.length = 0

      service.recordSample('s-route', { ...NORMAL_SAMPLE, model: 'faux-1', provider: 'faux' })

      const bySid = new Map(published.map((p) => [p.sid, p.msg.payload as GenStatsFrame]))
      expect([...bySid.keys()].sort()).toEqual(['s-direct', 's-route'])
      expect(bySid.get('s-route')!.model).toBe('aggregation/route-a')
      expect(bySid.get('s-direct')!.model).toBe('faux/faux-1')
      // 两会话窗口聚合此时都读同一物理文件（聚合层共享），current 各自独立——
      // s-direct 本会话无样本 → current null（无回落纪律）；s-route 有样本 → 50
      expect(bySid.get('s-direct')!.speed.current).toBeNull()
      expect(bySid.get('s-route')!.speed.current).toBe(50)
    })

    it('current 匹配按展开集成员：切到本会话无样本的成员 → current null（无回落）', () => {
      const { service, published } = makeService(undefined, ROUTE_AB)
      service.onModelSwitched('s1', 'aggregation/route-a')
      service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'faux-1', provider: 'faux' })
      // 槽内物理 key = faux/faux-1；会话权威 key 换成非成员路由 → 展开集不含槽 key
      service.onModelSwitched('s1', 'aggregation/route-gone')
      const frame = published.at(-1)!.msg.payload as GenStatsFrame
      expect(frame.model).toBe('aggregation/route-gone')
      expect(frame.speed.current).toBeNull()
    })

    it('路由缺失（readRoutes → []）：退化为修复前行为（虚拟 key 恒等，采样 sid 收不到广播帧、不抛错）', () => {
      const { service, published, readRoutes } = makeService(undefined, [])
      service.onModelSwitched('s1', 'aggregation/route-a')
      published.length = 0
      service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'faux-1', provider: 'faux' })

      expect(readRoutes).toHaveBeenCalled()
      // 恒等退化后反向寻址按字符串全等（修复前同形态）：注册 key = 虚拟、采样 key = 物理 → 不匹配
      expect(published).toHaveLength(0)
      // 恢复路径帧仍可构造（model = 虚拟 key），current 不匹配 → null（修复前逐字一致）
    })

    it('恢复路径（getSnapshotForSession）：get_state 返回虚拟模型 → 帧 model = 虚拟 key + current 非 null', async () => {
      const getState = async () => ({ model: { id: 'route-a', provider: 'aggregation' } })
      const { service } = makeService(getState, ROUTE_A)
      service.onModelSwitched('s1', 'aggregation/route-a')
      service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'faux-1', provider: 'faux' })

      const frame = await service.getSnapshotForSession('s1')
      expect(frame.model).toBe('aggregation/route-a')
      expect(frame.speed.current).toBe(50)
    })

    it('每操作只读一次路由快照（不建缓存/watcher；recordSample 广播一次、onModelSwitched 一次）', () => {
      const { service, readRoutes } = makeService(undefined, ROUTE_A)
      service.onModelSwitched('s1', 'aggregation/route-a')
      expect(readRoutes).toHaveBeenCalledTimes(1)
      service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'faux-1', provider: 'faux' })
      expect(readRoutes).toHaveBeenCalledTimes(2)
    })

    it('物理直连零回归（B2 单测锚点）：帧值/磁盘/寻址与无路由时逐字一致', () => {
      // 注意取**采样帧**（published.at(-1)）：onModelSwitched 先推的帧无样本无窗口，不是比对对象
      const withRoutes = makeService(undefined, ROUTE_A)
      withRoutes.service.onModelSwitched('s1', 'faux/faux-1')
      withRoutes.service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'faux-1', provider: 'faux' })

      const withoutRoutes = makeService(undefined, [])
      withoutRoutes.service.onModelSwitched('s1', 'faux/faux-1')
      withoutRoutes.service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'faux-1', provider: 'faux' })

      // 两服务共享同一数据目录（模块级 fixture）：第二个服务的采样追加到同一物理文件，
      // 两条样本逐值相同（NORMAL_SAMPLE 常量）→ 窗口聚合值相等，帧体应逐字一致
      const fA = withRoutes.published.at(-1)!.msg.payload as GenStatsFrame
      const fB = withoutRoutes.published.at(-1)!.msg.payload as GenStatsFrame
      expect(fA).toEqual(fB)
      expect(fA.model).toBe('faux/faux-1')
      expect(fA.speed.current).toBe(50)
      expect(fA.speed.day).toEqual(distOfOne(50))
    })
  })

  describe('GenStatsService 路由窗口聚合并集（window-aggregate）', () => {
    it('B1 锚点：两成员路由的 day 窗口 = 成员样本并集（speed 分布 / cache 加权 / ttft 分布）', async () => {
      const { service } = makeService(undefined, ROUTE_AB)
      // 预置两成员各自当日样本（直接写盘，绕过采样入口）
      writeDayRecords(speedFilePath('faux', 'faux-1'), { [localDayKey()]: [[100, 2000], [200, 2000]] })
      writeDayRecords(speedFilePath('faux', 'faux-1-b'), { [localDayKey()]: [[300, 2000], [400, 2000]] })
      writeDayRecords(cacheRatioFilePath('faux', 'faux-1'), { [localDayKey()]: [[300, 900]] })
      writeDayRecords(cacheRatioFilePath('faux', 'faux-1-b'), { [localDayKey()]: [[900, 900]] })
      writeDayRecords(ttftFilePath('faux', 'faux-1'), { [localDayKey()]: [[100]] })
      writeDayRecords(ttftFilePath('faux', 'faux-1-b'), { [localDayKey()]: [[400]] })
      service.onModelSwitched('s1', 'aggregation/route-a')

      const frame = await service.getSnapshotForSession('s1')

      // 并集速度样本 [50,100,150,200] t/s → avg/p50=125, min=50, max=200, p99=200（最近秩）
      expect(frame.speed.day).toEqual(dist(125, 125, 200, 200, 50))
      expect(frame.speed.d7).toEqual(dist(125, 125, 200, 200, 50))
      expect(frame.speed.d30).toEqual(dist(125, 125, 200, 200, 50))
      // 并集加权命中率 (300+900)/(900+900) = 67%
      expect(frame.cacheRatio.day).toBe(67)
      // 并集 ttft [100,400] → p50 = 双中位均值 250
      expect(frame.ttft.day).toEqual(dist(250, 250, 400, 400, 100))
      // 本会话无样本 → current 三槽 null（无回落纪律）
      expect(frame.speed.current).toBeNull()
      expect(frame.model).toBe('aggregation/route-a')
    })

    it('B3 锚点：只命中一个端点时，窗口仍覆盖未命中成员（max=200 只有 faux-1-b 种子能产出）', async () => {
      const { service, published } = makeService(undefined, ROUTE_AB)
      writeDayRecords(speedFilePath('faux', 'faux-1'), { [localDayKey()]: [[100, 2000], [200, 2000]] })
      writeDayRecords(speedFilePath('faux', 'faux-1-b'), { [localDayKey()]: [[300, 2000], [400, 2000]] })
      service.onModelSwitched('s1', 'aggregation/route-a')
      published.length = 0

      // live 采样只落在 faux-1（路由命中端点 1）
      service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'faux-1', provider: 'faux' })

      const frame = published.at(-1)!.msg.payload as GenStatsFrame
      expect(frame.speed.current).toBe(50) // current 来自实际命中成员
      // 窗口并集含未命中成员 faux-1-b 的 200 t/s 种子（单成员窗口 max 至多 100 + live）
      expect(frame.speed.day?.max).toBe(200)
      expect(frame.speed.day?.min).toBeLessThanOrEqual(50)
    })

    it('fresh 只并入其归属成员（live 样本落在 faux-1 时，faux-1-b 仍纯读盘）', async () => {
      const { service, published } = makeService(undefined, ROUTE_AB)
      writeDayRecords(speedFilePath('faux', 'faux-1-b'), { [localDayKey()]: [[400, 2000]] })
      service.onModelSwitched('s1', 'aggregation/route-a')
      published.length = 0

      service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'faux-1', provider: 'faux' })

      // 窗口 = faux-1 fresh（50）+ faux-1-b 读盘（200）→ [50,200] avg=125 p50=125
      const frame = published.at(-1)!.msg.payload as GenStatsFrame
      expect(frame.speed.day).toEqual(dist(125, 125, 200, 200, 50))
    })

    it('成员文件缺失/悬空端点：并集自然忽略（readDayRecords 不存在文件返回 {}），不抛错', async () => {
      const dangling = [routeFixture('route-d', [['faux', 'faux-1'], ['gone', 'ghost']])]
      const { service } = makeService(undefined, dangling)
      writeDayRecords(speedFilePath('faux', 'faux-1'), { [localDayKey()]: [[100, 2000]] })
      service.onModelSwitched('s1', 'aggregation/route-d')

      const frame = await service.getSnapshotForSession('s1')
      expect(frame.speed.day).toEqual(distOfOne(50)) // 仅存在的成员计入
      expect(frame.model).toBe('aggregation/route-d')
    })

    it('窗口并集不影响物理直连：单成员展开时逐字读该模型文件（含 fresh 复用）', async () => {
      const { service, published } = makeService(undefined, ROUTE_AB)
      service.onModelSwitched('s1', 'faux/faux-1')
      published.length = 0
      service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'faux-1', provider: 'faux' })
      const frame = published.at(-1)!.msg.payload as GenStatsFrame
      expect(frame.speed.day).toEqual(distOfOne(50))
      expect(frame.speed.current).toBe(50)
    })
  })

  describe('GenStatsService 路由适配边界（leaf：异常/兜底/存量形态）', () => {
    it('存量会话路由被删除：快照帧 model 仍回填虚拟 key、current/窗口回落 null（不抛错）', async () => {
      // 会话曾注册到 route-a，随后路由被删除（readRoutes 快照不再含它）
      const { service, published } = makeService(undefined, [])
      service.onModelSwitched('s1', 'aggregation/route-a')
      service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'faux-1', provider: 'faux' })
      // 退化后 live 广播不到该 sid（恒等全等，修复前同形态）；恢复路径仍可构造帧
      expect(published.filter((p) => p.sid === 's1')).toHaveLength(1) // 仅 onModelSwitched 那一帧

      const frame = await service.getSnapshotForSession('s1')
      expect(frame.model).toBe('aggregation/route-a') // model 恒回填（MF8），前端校验不拦截
      expect(frame.speed.current).toBeNull() // 槽物理 key 不在恒等展开集 → null（无回落）
      expect(frame.speed.day).toEqual(NULL_DIST)
    })

    it('readRoutes 抛错（配置读取异常）：兜底恒等退化，recordSample 热路径不炸', () => {
      const f = makeService(undefined, ROUTE_A)
      f.readRoutes.mockImplementation(() => { throw new Error('providers.json read exploded') })
      f.service.onModelSwitched('s1', 'aggregation/route-a')
      expect(() => {
        f.service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'faux-1', provider: 'faux' })
      }).not.toThrow()
      // 兜底后广播寻址按恒等全等：虚拟注册 key 收不到物理采样帧（与修复前逐字一致）
      expect(f.published.filter((p) => p.sid === 's1')).toHaveLength(1) // 仅 onModelSwitched 帧
    })

    it('共享成员两路由：route-a 会话收到落在共享成员上的采样帧（成员级归属正确）', () => {
      const shared = [
        routeFixture('route-a', [['faux', 'faux-1']]),
        routeFixture('route-c', [['faux', 'faux-1'], ['faux', 'faux-1-b']]),
      ]
      const { service, published } = makeService(undefined, shared)
      service.onModelSwitched('s-a', 'aggregation/route-a')
      service.onModelSwitched('s-c', 'aggregation/route-c')
      published.length = 0

      service.recordSample('s-c', { ...NORMAL_SAMPLE, model: 'faux-1', provider: 'faux' })

      const sids = published.map((p) => p.sid).sort()
      expect(sids).toEqual(['s-a', 's-c']) // 共享成员 faux-1 的采样两路由会话都可达
    })
  })

  describe('GenStatsService 恢复路径异步竞态（prune C02-2/C02-3 锁死）', () => {
    const ROUTE_TWO = [
      routeFixture('route-a', [['faux', 'faux-1']]),
      routeFixture('route-b', [['faux', 'faux-2']]),
    ]

    it('C02-2：get_state 迟到回包（旧模型）不覆写 await 期间的写 2（新模型）——live 帧不丢失', async () => {
      let release: (v: unknown) => void = () => {}
      const getState = () => new Promise((res) => { release = res })
      const { service, published } = makeService(getState, ROUTE_TWO)
      service.onModelSwitched('s1', 'aggregation/route-a')
      const pending = service.getSnapshotForSession('s1') // await 悬空（get_state 往返窗）
      service.onModelSwitched('s1', 'aggregation/route-b') // await 期间并发写 2（更新的注册）
      release({ model: { id: 'route-a', provider: 'aggregation' } }) // 迟到回包（旧模型）
      await pending
      published.length = 0

      // 新模型成员的采样必须可达（修复前：写 3 无条件覆写 → 注册被钉回 route-a → 0 帧）
      service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'faux-2', provider: 'faux' })
      const frames = published.filter((p) => p.sid === 's1')
      expect(frames).toHaveLength(1)
      expect((frames[0]!.msg.payload as GenStatsFrame).model).toBe('aggregation/route-b')
      expect((frames[0]!.msg.payload as GenStatsFrame).speed.current).toBe(50)
    })

    it('C02-2 补：未登记 session 的写 3 缺口覆盖仍在（新 session 恢复路径登记）', async () => {
      const getState = async () => ({ model: { id: 'route-a', provider: 'aggregation' } })
      const { service } = makeService(getState, ROUTE_TWO)
      // 未经 onModelSwitched/recordSample：映射未登记
      expect(service.sessionsOfModel('aggregation/route-a')).toEqual([])

      const frame = await service.getSnapshotForSession('s-new')
      expect(frame.model).toBe('aggregation/route-a')
      expect(service.sessionsOfModel('aggregation/route-a')).toEqual(['s-new']) // 写 3 生效
    })

    it('C02-3：await 期间采样落在回包路由之外 → 恢复帧 current null（混合时序，现状锁死防恶化）', async () => {
      let release: (v: unknown) => void = () => {}
      const getState = () => new Promise((res) => { release = res })
      const { service } = makeService(getState, ROUTE_TWO)
      service.onModelSwitched('s1', 'aggregation/route-a')
      const pending = service.getSnapshotForSession('s1')
      // await 期间采样落在 route-b 成员（回包将是 route-a，其展开集不含 faux-2）
      service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'faux-2', provider: 'faux' })
      release({ model: { id: 'route-a', provider: 'aggregation' } })

      const frame = await pending
      expect(frame.model).toBe('aggregation/route-a')
      expect(frame.speed.current).toBeNull() // 槽 key faux/faux-2 ∉ expand(route-a)，无回落
    })
  })

  describe('GenStatsService 文件名别名与首 turn 残差窗（dev-merge 1.7 MF-1 / S-1）', () => {
    it('MF-1 集成锁：两成员别名同一文件（safeModelFileName raw 碰撞）→ 端到端值正确不炸', async () => {
      // ('faux','x__y') 与 ('faux__x','y') 的 raw 串均为 'faux__x__y' → 同一 safeModelFileName
      const alias = [routeFixture('route-alias', [['faux', 'x__y'], ['faux__x', 'y']])]
      const { service } = makeService(undefined, alias)
      // 只向别名文件写一份当日样本（两条不同值：双算会让 max/p99 直接见证）
      writeDayRecords(speedFilePath('faux', 'x__y'), { [localDayKey()]: [[100, 2000], [400, 2000]] })
      service.onModelSwitched('s1', 'aggregation/route-alias')

      const frame = await service.getSnapshotForSession('s1')

      // 注：分布口径对精确翻倍不敏感（avg/p50/p99/max/min 均不变），帧 API 无法见证双算——
      // 去重的真鉴别力在 planMemberReads 纯函数单测（见 gen-stats-model-keys.test.ts）；
      // 本锁只保端到端集成路径值正确、不炸、model 归属正确。
      expect(frame.speed.day).toEqual(dist(125, 125, 200, 200, 50))
      expect(frame.model).toBe('aggregation/route-alias')
    })

    it('MF-1 集成锁：fresh 样本经别名成员的 live 广播帧值正确', () => {
      const alias = [routeFixture('route-alias', [['faux', 'x__y'], ['faux__x', 'y']])]
      const { service, published } = makeService(undefined, alias)
      service.onModelSwitched('s1', 'aggregation/route-alias')
      published.length = 0

      service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'x__y', provider: 'faux' })

      const frame = published.at(-1)!.msg.payload as GenStatsFrame
      expect(frame.speed.current).toBe(50)
      expect(frame.speed.day).toEqual(distOfOne(50))
      // fresh 只并入归属成员（别名成员经计划去重跳过，不从磁盘读回同一刚落盘记录）；
      // 翻倍同样帧上不可观测，去重判据的鉴别力在 planMemberReads 单测
    })

    it('S-1：首 turn 采样先于写 2 落定——物理 key 暂代权威 key（有界残差窗，锁存防恶化）', () => {
      const { service, published } = makeService(undefined, ROUTE_A)
      // 不调 onModelSwitched：模拟 usage 事件早于首次 state_changed 发布（投影播种未落定）
      service.recordSample('s1', { ...NORMAL_SAMPLE, model: 'faux-1', provider: 'faux' })

      const frame = published.at(-1)!.msg.payload as GenStatsFrame
      expect(frame.model).toBe('faux/faux-1') // 写 1 把物理成员 key 暂登记为权威 key
      expect(frame.speed.current).toBe(50) // 数值真实（无假值），仅归属短暂失真

      // 写 2 落定后收敛为虚拟 key + 路由并集语义
      service.onModelSwitched('s1', 'aggregation/route-a')
      const frame2 = published.at(-1)!.msg.payload as GenStatsFrame
      expect(frame2.model).toBe('aggregation/route-a')
    })
  })
})
