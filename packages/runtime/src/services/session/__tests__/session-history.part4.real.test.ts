/** @real-impl src/infra/crash-log.ts, src/infra/logger.ts, src/infra/pi/message-converter.ts, src/infra/pi/pi-paths.ts, src/infra/pi/pi-protocol.ts, src/infra/pi/session-binding-fields.ts, src/infra/pi/session-file-locator.ts, src/infra/pi/session-file-utils.ts, src/infra/pi/session-store.ts, src/infra/pi/turn-index-scanner.ts, src/infra/pi/turn-index-types.ts, src/interfaces.ts, src/services/message-bus/message-bus.ts, src/services/message-bus/types.ts, src/services/ports/config.ts, src/services/ports/git-info.ts, src/services/ports/pi-engine.ts, src/services/ports/session.ts, src/services/session-history.ts, src/services/session/background-task-reaper.ts, src/services/session/btw-service.ts, src/services/session/event-interpreter.ts, src/services/session/events-projection-last-turn.ts, src/services/session/events-projection.ts, src/services/session/history-reader.ts, src/services/session/log-report-router.ts, src/services/session/outbox-store.ts, src/services/session/projection-bus-view.ts, src/services/session/replicated-state.ts, src/services/session/replicated-states.config.ts, src/services/session/runtime-checkpoint.ts, src/services/session/session-content-cascade.ts, src/services/session/session-delivery-registry.ts, src/services/session/session-entry-removal.ts, src/services/session/session-file-extraction.ts, src/services/session/session-fork.ts, src/services/session/session-internal.ts, src/services/session/session-lifecycle.ts, src/services/session/session-message-count.ts, src/services/session/session-records.ts, src/services/session/session-rename-fanout.ts, src/services/session/session-scanner.ts, src/services/session/session-service.ts, src/services/session/session-state-projection.ts, src/services/session/session-state-query.ts, src/services/session/skill-injector.ts, src/services/session/subagent-extractor.ts, src/services/session/trace-sync.ts, src/services/session/types.ts, src/services/workspace/workspace-service.ts, src/transport/session-message-handler.ts, src/utils/warn-once.ts */
// 机械合并产物（跨目录合并，相对路径已重算）；源文件见各节横幅。

import { encodeCwd, getPiAgentDir } from '../../../infra/pi/pi-paths.js'
import { PiSessionBranchSummaryEntry, PiSessionCompactionEntry, PiSessionCustomMessageEntry, PiSessionEntry, PiSessionMessageEntry, type PiHistoryMessage, type PiHistoryToolResult } from '../../../infra/pi/pi-protocol.js'
import { BINDING_FIELDS } from '../../../infra/pi/session-binding-fields.js'
import { _resetSessionMetaCacheForTest, _resetSidecarWarnDedupForTest, agentSidecarPath, extractHandedOff, extractHandedOff as extractHandedOffInfra, extractSessionOutcome, invalidateScanDirCache, parseSessionHeader, persistAgentBinding, persistHandoffSidecar as persistHandoffInfra, readAgentBinding, readSessionEndMeta, scanPiSessions, type ScannedSessionMeta as ScannedSessionMetaInfra, readFirstJsonlLine, sessionScanDirCount } from '../../../infra/pi/session-file-utils.js'
import { PiSessionStore } from '../../../infra/pi/session-store.js'
import type { IMessageBroker } from '../../../interfaces.js'
import { MessageBus, type IMessageBus } from '../../message-bus/message-bus.js'
import type { IConfigStore } from '../../ports/config.js'
import type { IGitInfoReader } from '../../ports/git-info.js'
import type { IProcessManager, IPiEngine } from '../../ports/pi-engine.js'
import { ScannedSessionMeta as ScannedSessionMetaPort, type ISessionStore } from '../../ports/session.js'
import { getHistoryFromFilePath, tailReadHistory } from '../../session-history.js'
import { BtwError, BtwService } from '../btw-service.js'
import { EventInterpreter } from '../event-interpreter.js'
import { createForkedSessionFile } from '../session-fork.js'
import { ISessionRegisterDeps, type ILifecycleSessionOps, type IScannerSessionOps } from '../session-internal.js'
import { type SessionLifecycle, setBtwCascadeOps } from '../session-lifecycle.js'
import { SessionRecords, type SessionRecordsDeps, encodeDirectiveText } from '../session-records.js'
import { createSessionRenamedHandler } from '../session-rename-fanout.js'
import { SessionScanner } from '../session-scanner.js'
import { SessionService } from '../session-service.js'
import type { WorkspaceService } from '../../workspace/workspace-service.js'
import { SessionMessageHandler } from '../../../transport/session-message-handler.js'
import { HISTORY_BUDGET, OUTBOUND_FRAME_TRUNCATE_BYTES, READ_PRECHECK_MAX_BYTES, type SessionSummary, type ClientMessage, type Message, type ServerMessage, markerLiteral, type CrashRunLogEvent, type PlanStateView } from '@taiji/shared'
import * as fs from 'node:fs'
import * as nodeFs from 'node:fs'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, readdirSync, utimesSync, renameSync, truncateSync } from 'node:fs'
import * as os from 'node:os'
import { tmpdir } from 'node:os'
import path, { dirname, join } from 'node:path'
import lockfile from 'proper-lockfile'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, beforeAll, type MockInstance } from 'vitest'
import { createOutboxStore } from '../outbox-store.js'
import { createEmptyOutboxState, type OutboxState, type OutboxStorage } from '@zhushanwen/session-delivery'
import { logger } from '../../../infra/logger.js'
import { findBtwLineFileByLayout, findBtwLineFileByPiSessionId, findCachedSessionFileById, findScannedSessionFileById, type MainSessionScanLocateResult } from '../../../infra/pi/session-file-locator.js'
import { _resetWarnOnceForTest } from '../../../utils/warn-once.js'
import type { BusClient } from '../../message-bus/types.js'
import { resolveSubagentLastTurn } from '../events-projection-last-turn.js'
import { SessionEventProjection, initialEventProjectionSources, mergeEventProjection, projectV2Subagent, scanV2RecordEntries } from '../events-projection.js'
import { SessionHistoryReader, selectIndexWindow } from '../history-reader.js'
import { scanTurnBoundariesForward, verifyTurnBoundaries } from '../../../infra/pi/turn-index-scanner.js'
import { createProjectionBusView } from '../projection-bus-view.js'
import type { ReplicatedState } from '../replicated-state.js'
import type { SessionScalarsSnapshot } from '../replicated-states.config.js'
import { getRuntimeCheckpointStore, initRuntimeCheckpointStore } from '../runtime-checkpoint.js'
import { cascadeDeleteSessionContent, type SessionContentCascadeDeps } from '../session-content-cascade.js'
import { createSessionDeliveryRegistry, type SessionDeliveryDeps } from '../session-delivery-registry.js'
import { scanRecordFamilyEntriesFromSessionFile } from '../session-file-extraction.js'
import { SessionStateProjection, type SessionStateProjectionDeps } from '../session-state-projection.js'
import { SessionNotFoundError, SessionStateQuery, _resetSessionStateQueryForTest, getSessionStateQuery, type SessionStateColdReadTrace, type SessionStateLiveStates } from '../session-state-query.js'
import { scanSubagentEntries } from '../subagent-extractor.js'
import { buildTraceSnapshotFromFile } from '../trace-sync.js'
import type { IManagedSessionView } from '../types.js'
import { cleanupDir, makeHarness as makeHarness_z2, makeTmpDir, type BtwHarness, useTmpDataDir } from './helpers/btw-harness.js'
import { createSetup } from './helpers/session-service-setup.js'
import { getAttachmentsDir } from '@taiji/shared/paths'
import { SubagentRunLogEvent, type SubagentLogReport } from '@zhushanwen/extension-protocol'
import { type SubagentCreatedEvent, type SubagentEvent, type SubagentEventFoldState, type SubagentSettledEvent, createZcodeEngine, registerZcodeEngine, routeEngine, getSubagentRecordsDir, getSubagentMessageResultsDir } from '@zhushanwen/subagent-core'
import { fileURLToPath } from 'node:url'
import { SessionEntryRemovalOrchestrator, type SessionEntryRemovalDeps } from '../session-entry-removal.js'
import { countSessionMessagesInFile } from '../session-message-count.js'
import type { TurnIndexSnapshot } from '../../../infra/pi/turn-index-types.js'
import { convertPiHistory } from '../../../infra/pi/message-converter.js'
import { CONTROL_ENV_MAIN_SESSION_ID, CONTROL_ENV_SOCKET } from '@zhushanwen/subagent-engine-sdk'
import { routeLogReport } from '../log-report-router.js'
import type { SkillInjector, SkillInjectionResult } from '../skill-injector.js'

// ── 合并的 pi-paths mock（源 H 的 ref 重定向 + 默认回退 actual，供源 E/F/G 使用真实 temp 路径）──
vi.mock('../../../infra/pi/pi-paths.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/pi/pi-paths.js')>()
  return {
    ...actual,
    getPiAgentDir: () => piAgentDirRef.dir || actual.getPiAgentDir(),
    getConfigDir: () => piAgentDirRef.dir || actual.getConfigDir(),
  }
})

// ── 合并的 @taiji/shared/paths mock（源 H 的 getDataDir 重定向；空 ref 回退 actual）──
vi.mock('@taiji/shared/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/shared/paths')>()
  return {
    ...actual,
    getDataDir: () => piAgentDirRef.dir || actual.getDataDir(),
  }
})

// 合并文件内的 env 隔离基线（源 E 的 afterEach 会 delete TAIJI_AGENT_DATA_DIR，原独立文件互不影响；
// 合并后每节 beforeEach 复位到本基线，恢复文件级隔离语义）
const INITIAL_DATA_DIR = process.env.TAIJI_AGENT_DATA_DIR
// ======================================================================
// ← src/services/session/__tests__/history-bundle.test.ts
// ======================================================================


// ======================================================================
// ← src/services/session/__tests__/session-entry-removal.test.ts
// ======================================================================

// ── Mocks（路径相对本测试文件，解析后与被测模块的 import 同一文件）──

const runLogAppends: CrashRunLogEvent[] = []


vi.mock('../../../infra/crash-log.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../infra/crash-log.js')>()
  return { ...actual, getCrashLog: () => ({ append: (e: CrashRunLogEvent) => { runLogAppends.push(e) } }), }
})



vi.mock('../background-task-reaper.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../background-task-reaper.js')>()
  return {
    ...actual,
    reapSessionBackgroundTasks: vi.fn(async () => undefined),
  }
})

// ======================================================================
// ← src/services/session/__tests__/session-records.test.ts
// ======================================================================


/** 引擎配置组的 getPiAgentDir 重定向目标（hoisted：vi.mock 工厂内引用）。 */
const piAgentDirRef = vi.hoisted(() => ({ dir: '' }))


// 流式扫描入口 spy（替代原全文读预检骨架 spy——该骨架已随 32MB 阈值一并退役）：
// 验证 getSubagents 走流式扫描投影路径、不再存在任何全文件 readFileSync 预检分支。
vi.mock('../session-file-extraction.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../session-file-extraction.js')>()
  return {
    ...actual,
    scanRecordFamilyEntriesFromSessionFile: vi.fn(actual.scanRecordFamilyEntriesFromSessionFile),
  }
})

// ======================================================================
// ← src/__tests__/session-history-engine-bundle.test.ts
// ======================================================================
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-history-engine-bundle', () => {
beforeEach(() => {
  if (INITIAL_DATA_DIR === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = INITIAL_DATA_DIR
})


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← session-history-bundle.test.ts
// ======================================================================

// ======================================================================
// ← src/__tests__/session-file-utils-sidecar.test.ts
// ======================================================================

function makeTmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}


// ======================================================================
// ← src/__tests__/session-rename-fanout.test.ts
// ======================================================================

/** 组合根注入形态的 deps 桩（sessionService.setLabelCache / getSessionCwd / summaryPublisher notify）。 */
function makeDeps(cwd = '/tmp/proj-x') {
  return {
    setLabelCache: vi.fn(),
    getSessionCwd: vi.fn((): string | undefined => cwd),
    notifySummaryUpsert: vi.fn(),
  }
}


// ======================================================================
// ← src/__tests__/session-scanner-sidebar-set.test.ts
// ======================================================================

/** 写一个合法 session JSONL（首行 session header），返回文件绝对路径。 */
function writeSessionFile(sessionsDir: string, sub: string, id: string, cwd: string): string {
  const subDir = join(sessionsDir, sub)
  mkdirSync(subDir, { recursive: true })
  const filePath = join(subDir, `${id}.jsonl`)
  writeFileSync(
    filePath,
    JSON.stringify({ type: 'session', id, cwd, timestamp: '2026-10-24T00:00:00Z' }) + '\n',
    'utf-8',
  )
  return filePath
}


// ======================================================================
// ← src/__tests__/session-scanner-source.test.ts
// ======================================================================

/** 写一个合法 session JSONL（首行 session header），返回文件绝对路径。 */
function writeSessionFile_m2(sessionsDir: string, sub: string, id: string, cwd: string): string {
  const subDir = join(sessionsDir, sub)
  mkdirSync(subDir, { recursive: true })
  const filePath = join(subDir, `${id}.jsonl`)
  writeFileSync(
    filePath,
    JSON.stringify({ type: 'session', id, cwd, timestamp: '2026-08-19T00:00:00Z' }) + '\n',
    'utf-8',
  )
  return filePath
}


// ======================================================================
// ← src/__tests__/session-message-handler-subscribe.test.ts
// ======================================================================

interface Captured {
  replies: { id: string | undefined; type: string; payload: Record<string, unknown> }[]
  errors: { id: string | undefined; code: string; message: string }[]
}


interface MakeHandlerOpts {  // oe-exempt:20261027:test:
  messageBus?: MessageBus | undefined
}


function makeHandler(opts: MakeHandlerOpts = {}) {
  const cap: Captured = { replies: [], errors: [] }
  const ctx = {
    send: vi.fn(),
    reply: vi.fn((_ws: unknown, id: string | undefined, type: string, payload: Record<string, unknown>) => {
      cap.replies.push({ id, type, payload })
    }),
    sendError: vi.fn((_ws: unknown, code: string, message: string, id?: string) => {
      cap.errors.push({ id, code, message })
    }),
    sessionService: { ensureActive: vi.fn().mockResolvedValue(undefined) },
    messageBus: opts.messageBus,
  }
  const handler = new SessionMessageHandler(ctx as unknown as ConstructorParameters<typeof SessionMessageHandler>[0])
  return { cap, handler }
}


function msg(type: string, payload: Record<string, unknown>, id = 'req-1'): ClientMessage {
  return { type, id, payload } as unknown as ClientMessage
}


function pushMsg(type: string, payload: Record<string, unknown>): ServerMessage {
  return { type, payload } as ServerMessage
}


// ws 需满足 BusClient 契约（subscribe 会把 handler 收到的 ws 注册为订阅者）。
const WS = { readyState: 1, send: vi.fn() } as never

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-history-bundle', () => {
// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← src/__tests__/session-history.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-history', () => {
// ════════════════ 来源: session-history.test.ts ════════════════
describe('session-history', () => {
  /**
   * session-history 文件路径接入测试（converter M3）。
   *
   * 覆盖 design.json TC1-TC3：
   * - TC1：文件路径换 mapper 后历史含 compaction/branch/custom_message（与 RPC 路径一致，关键规则 9）
   * - TC2：port 签名 convertHistory(raw, entryIds?) 透传（MF5）
   * - TC3：删 __entryId 后 fork 定位（piEntryId 从平行 entryIds）
   *
   * 测试框架：vitest（从 vitest 导入），运行：npx vitest run，禁止 node:test。
   */

  // ── factories（复用 mapper 测试的 entry 构造风格）──────────────────

  function msgEntry(id: string, role: 'user' | 'assistant' = 'user', text = `msg-${id}`): PiSessionMessageEntry {
    const historyMsg: PiHistoryMessage = {
      role,
      content: [{ type: 'text', text }],
      timestamp: 1000,
    }
    return { type: 'message', id, parentId: null, timestamp: '2026-01-01T00:00:00Z', message: historyMsg }
  }

  function compactionEntry(id: string, summary = `compact-${id}`, tokensBefore = 5000): PiSessionCompactionEntry {
    return { type: 'compaction', id, parentId: null, timestamp: '2026-01-01T00:00:00Z', summary, firstKeptEntryId: 'k1', tokensBefore }
  }

  function branchSummaryEntry(id: string, fromId = 'f1', summary = `branch-${id}`): PiSessionBranchSummaryEntry {
    return { type: 'branch_summary', id, parentId: null, timestamp: '2026-01-01T00:00:00Z', fromId, summary }
  }

  function customMessageEntry(
    id: string,
    customType: string,
    opts: { content?: string; display?: boolean; details?: Record<string, unknown> } = {},
  ): PiSessionCustomMessageEntry {
    return {
      type: 'custom_message',
      id,
      parentId: null,
      timestamp: '2026-01-01T00:00:00Z',
      customType,
      content: opts.content ?? `content-${id}`,
      ...(opts.display !== undefined && { display: opts.display }),
      ...(opts.details !== undefined && { details: opts.details }),
    }
  }

  // ── 临时 JSONL 文件管理 ────────────────────────────────────────────

  let tmpDir: string
  // [round6 慢用例治理] 删除推迟 afterAll：每例 mkdtempSync 独占目录（隔离不变；
  // 用例内 chmod 0o700 恢复权限的约定同样满足——afterAll 删除晚于用例体）。
  const histTestDirs: string[] = []

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'session-history-test-'))
    histTestDirs.push(tmpDir)
  })

  afterAll(() => {
    for (const d of histTestDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 把 entries 序列化成 JSONL 文件，返回文件路径。 */
  function writeJsonl(entries: PiSessionEntry[], headerLine?: string): string {
    const filePath = join(tmpDir, 'test.jsonl')
    // header 以 raw 行前置（真实 pi 文件形态：首行恒为 session header，有 id 无 parentId——
    // 不剥会与真根 entry 一起把 computeActivePathEntries 单根检查顶成多根降级，U6d 发现的
    // U6a 缺陷）。header 形态不在 PiSessionEntry 联合内，故走 raw 行不进类型化数组。
    const lines = headerLine ? [headerLine, ...entries.map((e) => JSON.stringify(e))] : entries.map((e) => JSON.stringify(e))
    writeFileSync(filePath, lines.join('\n'), 'utf-8')
    return filePath
  }

  /** 真实 pi 文件首行 session header（0.84.4：type='session'，必有 id，无 parentId）。 */
  const HEADER_LINE = JSON.stringify({ type: 'session', id: 'sess-header', cwd: '/tmp', timestamp: '2026-01-01T00:00:00Z' })

  // 真实 PiSessionStore（convertHistory → convertPiHistory，端到端验证 mapper + converter）
  const realStore: ISessionStore = new PiSessionStore()

  // ════════════════════════════════════════════════════════════════════
  // TC1：文件路径换 mapper 后含 compaction/branch/custom_message
  // ════════════════════════════════════════════════════════════════════
  // 背景：M3 把 getHistoryFromFilePath/tailReadHistory 的「放行四类 + 伪消息映射」
  // 整体替换为共享 mapSessionEntries。换 mapper 前后这三类记录都该还原（关键规则 9），
  // 本组验证 mapper 接入后行为不回归，且与 RPC 路径（rebuildHistoryFromEntries）一致。

  describe('TC1 文件路径换 mapper 后含 compaction/branch/custom_message', () => {
    it('getHistoryFromFilePath: 三类记录都还原为 system 消息（与 RPC 路径一致，关键规则 9）', async () => {
      const filePath = writeJsonl([
        msgEntry('e1', 'user', '问题'),
        compactionEntry('e2', '上下文已压缩', 8000),
        branchSummaryEntry('e3', 'msg-old', '分支摘要'),
        customMessageEntry('e4', 'subagent-bg-notify', { content: '完成' }),
        msgEntry('e5', 'assistant', '回答'),
      ])

      const { messages } = await getHistoryFromFilePath(filePath, realStore)

      // user + system(compaction) + system(branch) + system(custom) + assistant
      expect(messages).toHaveLength(5)
      expect(messages.map((m) => m.role)).toEqual(['user', 'system', 'system', 'system', 'assistant'])
      expect(messages[1].compactionSummary).toMatchObject({ summary: '上下文已压缩', tokensBefore: 8000 })
      expect(messages[2].branchSummary).toMatchObject({ summary: '分支摘要', fromId: 'msg-old' })
      expect(messages[3].customType).toBe('subagent-bg-notify')
      // 完成通知类 custom_message display 覆写 false（方案 Z，shared COMPLETE_NOTIFY_CUSTOM_TYPES SSOT）
      expect(messages[3].display).toBe(false)
    })

    it('tailReadHistory: 窗口内三类记录还原（窗口筛选在前，mapper 处理筛后 entry 集，CQ1）', async () => {
      const filePath = writeJsonl([
        msgEntry('t1-e1', 'user', 'turn1 问题'),
        compactionEntry('t1-e2', '压缩1', 1000),
        msgEntry('t2-e1', 'user', 'turn2 问题'),
        branchSummaryEntry('t2-e2', 'fromX', '分支2'),
        customMessageEntry('t2-e3', 'subagent-bg-notify', { content: '通知' }),
      ])

      const { messages, truncated } = await tailReadHistory(filePath, realStore, 20)

      // convertPiHistory: user + system(compaction) + user + system(branch) + system(custom)
      expect(messages.map((m) => m.role)).toEqual(['user', 'system', 'user', 'system', 'system'])
      expect(messages[1].compactionSummary).toBeDefined()
      expect(messages[3].branchSummary).toBeDefined()
      expect(messages[4].customType).toBe('subagent-bg-notify')
      // 文件小（全量读），turn 数 2 <= maxTurns 20 → truncated false
      expect(truncated).toBe(false)
    })
  })

  // ════════════════════════════════════════════════════════════════════
  // TC2：port 签名 convertHistory(raw, entryIds?) 透传（MF5）
  // ════════════════════════════════════════════════════════════════════

  describe('TC2 port convertHistory(raw, entryIds?) 透传', () => {
    it('getHistoryFromFilePath: convertHistory 收到平行 entryIds（第二参数，MF5）', async () => {
      // vi.fn 带参数类型签名，使 mock.calls[0] 解构能正确推断 [raw, entryIds]
      const convertHistory = vi.fn<(raw: unknown[], entryIds?: string[]) => Message[]>(() => [])
      const mockStore = { convertHistory } as unknown as ISessionStore

      const filePath = writeJsonl([
        msgEntry('e1', 'user', '问题'),
        compactionEntry('e2', '压缩', 100),
        msgEntry('e3', 'assistant', '回复'),
      ])

      await getHistoryFromFilePath(filePath, mockStore)

      expect(convertHistory).toHaveBeenCalledTimes(1)
      const [raw, entryIds] = convertHistory.mock.calls[0]!
      // raw 是伪消息数组（user + compactionSummary + assistant，mapSessionEntries 产出）
      expect(raw).toHaveLength(3)
      expect((raw[0] as { role: string }).role).toBe('user')
      expect((raw[1] as { role: string }).role).toBe('compactionSummary')
      expect((raw[2] as { role: string }).role).toBe('assistant')
      // ★ entryIds 与 raw 平行对齐（mapSessionEntries 产出，含伪消息位置的 entry id）
      expect(entryIds).toEqual(['e1', 'e2', 'e3'])
    })

    it('tailReadHistory: convertHistory 收到窗口内 entry 的平行 entryIds', async () => {
      const convertHistory = vi.fn<(raw: unknown[], entryIds?: string[]) => Message[]>(() => [])
      const mockStore = { convertHistory } as unknown as ISessionStore

      const filePath = writeJsonl([
        msgEntry('e1', 'user', '问题'),
        compactionEntry('e2', '压缩', 100),
      ])

      await tailReadHistory(filePath, mockStore, 20)

      expect(convertHistory).toHaveBeenCalledTimes(1)
      const [raw, entryIds] = convertHistory.mock.calls[0]!
      expect(raw).toHaveLength(2)
      expect(entryIds).toEqual(['e1', 'e2'])
    })
  })

  // ════════════════════════════════════════════════════════════════════
  // TC3：删 __entryId 后 fork 定位（piEntryId 从平行 entryIds）
  // ════════════════════════════════════════════════════════════════════

  describe('TC3 删 __entryId 后 fork 定位', () => {
    it('user/assistant piEntryId 从平行 entryIds 填充（不依赖 __entryId，M3）', async () => {
      const filePath = writeJsonl([
        msgEntry('fork-e1', 'user', '第一句'),
        compactionEntry('fork-e2', '压缩', 100),
        msgEntry('fork-e3', 'assistant', '回复'),
      ])

      const { messages } = await getHistoryFromFilePath(filePath, realStore)

      // user + system(compaction) + assistant
      expect(messages.map((m) => m.role)).toEqual(['user', 'system', 'assistant'])
      // ★ user/assistant piEntryId 从平行 entryIds 取（fork 定位截断点用）
      expect(messages[0].piEntryId).toBe('fork-e1')
      expect(messages[2].piEntryId).toBe('fork-e3')
      // 伪消息（compaction system 消息）无 piEntryId（convertPiHistory 只给 user/assistant 填）
      expect(messages[1].piEntryId).toBeUndefined()
    })

    it('message 体不再含 __entryId 字段（M3 删注入，改平行 entryIds 通道）', async () => {
      const convertHistory = vi.fn<(raw: unknown[], entryIds?: string[]) => Message[]>(() => [])
      const mockStore = { convertHistory } as unknown as ISessionStore

      const filePath = writeJsonl([msgEntry('e1', 'user', '问题')])

      await getHistoryFromFilePath(filePath, mockStore)

      const [raw] = convertHistory.mock.calls[0]!
      const userMsg = raw[0] as Record<string, unknown>
      // ★ message 体透传，不含 __entryId（M3 删注入；message-converter __entryId 回退保留作防御但不产生）
      expect('__entryId' in userMsg).toBe(false)
    })
  })

  // ════════════════════════════════════════════════════════════════════
  // 边界用例：文件不存在 / 非 object entry 过滤（防回归）
  // ════════════════════════════════════════════════════════════════════

  describe('边界用例', () => {
    it('getHistoryFromFilePath: 文件不存在返回空数组（规则 #6 pi 延迟写入）', async () => {
      const { messages } = await getHistoryFromFilePath(join(tmpDir, 'nonexistent.jsonl'), realStore)
      expect(messages).toEqual([])
    })

    it('getHistoryFromFilePath: 非 object entry（裸数字/字符串）被过滤，不抛错', async () => {
      // 手写 JSONL：含非 object 行（裸数字、字符串）+ 正常 entry
      const filePath = join(tmpDir, 'mixed.jsonl')
      const lines = [
        JSON.stringify(msgEntry('e1', 'user', '正常')),
        '12345', // 裸数字（parseJsonl 成功，但非 object）
        '"a string"', // 裸字符串
        JSON.stringify(msgEntry('e2', 'assistant', '回复')),
      ]
      writeFileSync(filePath, lines.join('\n'), 'utf-8')

      const { messages } = await getHistoryFromFilePath(filePath, realStore)
      // 非 object 被 filterObjectEntries 过滤，只处理 2 个 message entry
      expect(messages).toHaveLength(2)
      expect(messages.map((m) => m.role)).toEqual(['user', 'assistant'])
    })

    it('tailReadHistory: 文件不存在返回空数组 + truncated false', async () => {
      const { messages, truncated } = await tailReadHistory(join(tmpDir, 'nonexistent.jsonl'), realStore)
      expect(messages).toEqual([])
      expect(truncated).toBe(false)
    })

    it('tailReadHistory: statSync 非 ENOENT 失败（EACCES）原样上抛，不压成空页（RT-5#4）', async () => {
      // EACCES 被压成 emptyPage 会把「读不了」伪装成「历史为空」假成功——与
      // getHistoryFromFilePath 的 statSync 预检分级对齐：仅 ENOENT 返空页。
      // 真实权限构造（chmod 000 去目录 search 权限 → statSync 抛 EACCES），非 mock
      const lockedDir = join(tmpDir, 'locked')
      mkdirSync(lockedDir)
      const target = join(lockedDir, 'session.jsonl')
      writeFileSync(target, `${JSON.stringify(msgEntry('e1', 'user', 'x'))}\n`, 'utf-8')
      chmodSync(lockedDir, 0o000)
      try {
        await expect(tailReadHistory(target, realStore)).rejects.toMatchObject({ code: 'EACCES' })
      } finally {
        chmodSync(lockedDir, 0o700) // 恢复权限，afterEach 的 tmpDir 清理才可行
      }
    })

    it('tailReadHistory: 空文件返回空数组 + truncated false', async () => {
      const filePath = join(tmpDir, 'empty.jsonl')
      writeFileSync(filePath, '', 'utf-8')

      const { messages, truncated } = await tailReadHistory(filePath, realStore)
      expect(messages).toEqual([])
      expect(truncated).toBe(false)
    })
  })

  // ════════════════════════════════════════════════════════════════════
  // 活跃路径裁剪（message-revoke U6a）：文件源路径（全量文件读 / 离线尾读）
  // ════════════════════════════════════════════════════════════════════
  // 文件路径无 RPC leafId，convertWindowEntries 以窗口/文件末条 entry 为 leafId（pi 树重放
  // 规则：文件尾 = 活跃叶子）；被撤子树按文件序先于 label 锚，经 parentId 回溯滤除。

  describe('活跃路径裁剪（message-revoke U6a 文件源路径）', () => {
    /** 有分支链式 fixture（真实撤回形态）：root → a1 → [m(被撤) → am] / [label(锚) → n]。 */
    function branchedFile(opts: { withHeader?: boolean } = {}): string {
      const label = {
        type: 'label',
        id: 'lbl',
        parentId: 'a1',
        timestamp: '2026-01-01T00:00:00Z',
        label: 'taiji:revoked',
        targetId: 'm',
      } as PiSessionEntry
      const entries: PiSessionEntry[] = [
        { ...msgEntry('q', 'user', '问题'), parentId: null },
        { ...msgEntry('a1', 'assistant', '回答'), parentId: 'q' },
        { ...msgEntry('m', 'user', '发错的消息'), parentId: 'a1' },
        { ...msgEntry('am', 'assistant', '对发错的回复'), parentId: 'm' },
        label,
        { ...msgEntry('n', 'user', '撤回后新消息'), parentId: 'lbl' },
      ]
      return writeJsonl(entries, opts.withHeader ? HEADER_LINE : undefined)
    }

    it('getHistoryFromFilePath: 有分支文件 → 旧分支（发错的消息及其回复）不渲染', async () => {
      const { messages } = await getHistoryFromFilePath(branchedFile(), realStore)
      expect(messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user'])
      expect(messages.map((m) => m.piEntryId)).toEqual(['q', 'a1', 'n'])
    })

    it('tailReadHistory: 有分支文件 → 离线尾读窗口同样滤除旧分支条目', async () => {
      const { messages } = await tailReadHistory(branchedFile(), realStore, 20)
      expect(messages.map((m) => m.piEntryId)).toEqual(['q', 'a1', 'n'])
      expect(messages.some((m) => m.piEntryId === 'm' || m.piEntryId === 'am')).toBe(false)
    })

    it('真实文件形态（首行 session header）→ 两条路径裁剪仍生效（header 不顶翻单根检查）', async () => {
      const filePath = branchedFile({ withHeader: true })
      const full = await getHistoryFromFilePath(filePath, realStore)
      expect(full.messages.map((m) => m.piEntryId)).toEqual(['q', 'a1', 'n'])
      const tail = await tailReadHistory(filePath, realStore, 20)
      expect(tail.messages.map((m) => m.piEntryId)).toEqual(['q', 'a1', 'n'])
      expect(tail.messages.some((m) => m.piEntryId === 'm' || m.piEntryId === 'am')).toBe(false)
    })

    it('撤回尾巴 + 未附着尾读：活跃路径裁剪——被撤子树 user 不出现在结果里', async () => {
      // 撤回最后一条 user 消息后未发新消息：文件尾 = label 锚，被撤子树（m）按文件序先于
      // label。判定喂数为活跃路径裁剪后 entries——从尾向前落在 a1（assistant 终稿）上，
      // 健康会话不被误标（若读裁剪前窗口，label 被跳过后落在被撤 user entry 上 → 误标 true）。
      const label = {
        type: 'label',
        id: 'lbl',
        parentId: 'a1',
        timestamp: '2026-01-01T00:00:00Z',
        label: 'taiji:revoked',
        targetId: 'm',
      } as PiSessionEntry
      const entries: PiSessionEntry[] = [
        { ...msgEntry('q', 'user', '问题'), parentId: null },
        { ...msgEntry('a1', 'assistant', '回答'), parentId: 'q' },
        { ...msgEntry('m', 'user', '发错的消息'), parentId: 'a1' },
        label,
      ]
      const tail = await tailReadHistory(writeJsonl(entries), realStore, 20)
      expect(tail.messages.map((m) => m.piEntryId)).toEqual(['q', 'a1'])
    })
  })
});
// ════════════════ 来源: session-history-reverse-window.test.ts ════════════════
describe('session-history-reverse-window', () => {
  /**
   * ①档预检逆序窗口 + ②档尾读分块扩窗测试（u4b-history-budget，crash-resilience §3.3 D5）。
   *
   * 必测断言（impl-plan u4b 验收）：
   * - ⑤ ①档大文件逆序窗口：>32MB fixture（tmpdir 自建自删、真实 JSONL 行形态）→
   *   statSync 预检超 READ_PRECHECK_MAX_BYTES → 逆序分块读返回最近预算窗口 + truncated
   *   标记（不拒绝）；消费方语义：[u6] 游标翻页文件读 / getSubagentHistory 同链路（①档底座）
   * - ⑥ ②档分块扩窗：尾部凑够 20 turns 不触全量（结果只有 20 turns 即为证据——全量读
   *   会返回全部 turns）；凑不够到 32MB 上限返回部分 + truncated
   * - ⑦ 行边界对齐由 history-reverse-read.test.ts 单元覆盖（此处端到端复验）
   *
   * fixture 构造对齐 A11 声明：首行 type:'session' header + 真实 entry 形态拼接 +
   * 尾部 turn 密度（保证「凑 20 turns」路径被真实触发而非 truncated 短路）。
   * 测试框架：vitest；大文件写入 tmpdir（fs-guard 白名单）自建自删。
   * 运行：cd packages/runtime && npx vitest run src/__tests__/session-history-reverse-window.test.ts
   */

  let tmpDir: string
  const realStore: ISessionStore = new PiSessionStore()
  // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
  const revWindowDirs: string[] = []

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'session-history-reverse-window-'))
    revWindowDirs.push(tmpDir)
  })

  afterAll(() => {
    for (const d of revWindowDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  // ── fixture 构造（真实 JSONL 行形态，A11 同型）────────────────────

  function headerLine(sessionId: string): string {
    return JSON.stringify({ type: 'session', id: sessionId, cwd: '/proj', timestamp: '2026-01-01T00:00:00Z' })
  }

  function msgLine(id: string, role: 'user' | 'assistant', text: string): string {
    return JSON.stringify({
      type: 'message', id, parentId: null, timestamp: '2026-01-01T00:00:00Z',
      message: { role, content: [{ type: 'text', text }], timestamp: 1000 },
    })
  }

  function turnLines(startIdx: number, padBytes = 64): string[] {
    return [
      msgLine(`e${startIdx}`, 'user', `question-${startIdx}`),
      // assistant 行带 padding（真实 entry 的工具输出/回复体量形态）
      msgLine(`e${startIdx + 1}`, 'assistant', `answer-${startIdx}-` + 'x'.repeat(padBytes)),
    ]
  }

  /** 小 session（预算内）：首行 header + n 个 turn。 */
  function writeSmallSession(name: string, turns: number): string {
    const lines = [headerLine('sid-small')]
    for (let i = 0; i < turns; i++) lines.push(...turnLines(i * 2))
    const filePath = join(tmpDir, name)
    writeFileSync(filePath, lines.join('\n') + '\n', 'utf-8')
    return filePath
  }

  /**
   * 大 session：header + preTurns 个大 turn（每 turn 约 bigPadBytes 字节）+ tailTurns 个
   * 小 turn（尾部密度）。返回 { filePath, fileSize, tailUserIds }。
   */
  function writeBigSession(opts: { sessionId: string; preTurns: number; bigPadBytes: number; tailTurns: number }): {
    filePath: string
    fileSize: number
  } {
    const lines = [headerLine(opts.sessionId)]
    for (let i = 0; i < opts.preTurns; i++) lines.push(...turnLines(i * 2, opts.bigPadBytes))
    const base = opts.preTurns * 2
    for (let i = 0; i < opts.tailTurns; i++) lines.push(...turnLines(base + i * 2, 64))
    const filePath = join(tmpDir, `${opts.sessionId}.jsonl`)
    writeFileSync(filePath, lines.join('\n') + '\n', 'utf-8')
    return { filePath, fileSize: statSync(filePath).size }
  }

  // ════════════════════════════════════════════════════════════════════
  // ①档：getHistoryFromFilePath statSync 预检 + 逆序窗口（断言⑤）
  // ════════════════════════════════════════════════════════════════════

  describe('①档预检回归：<32MB 行为与现状一致', () => {
    it('小文件全量返回、truncated:false', async () => {
      const filePath = writeSmallSession('small-1.jsonl', 5)
      const { messages, truncated } = await getHistoryFromFilePath(filePath, realStore)
      expect(truncated).toBe(false)
      expect(messages).toHaveLength(10) // 5 turn × (user + assistant)
      expect(messages[0]).toMatchObject({ role: 'user' })
    })
  })

  describe('①档超预检阈值：逆序窗口（断言⑤）', () => {
    it('>32MB fixture：返回最近 20 turns 预算窗口 + truncated:true（不拒绝）', async () => {
      // 30 个大 turn（各 ~1.2MB，总 ≈ 36MB > 32MB）+ 尾部 25 个小 turn
      const { filePath, fileSize } = writeBigSession({ sessionId: 'big-1', preTurns: 30, bigPadBytes: 1150 * 1024, tailTurns: 25 })
      expect(fileSize).toBeGreaterThan(READ_PRECHECK_MAX_BYTES)

      const { messages, truncated } = await getHistoryFromFilePath(filePath, realStore)

      // 不拒绝：给出最近预算窗口（尾部 25 个小 turn 中的最近 20 个）
      expect(truncated).toBe(true)
      expect(messages).toHaveLength(20 * 2)
      expect(messages[0]).toMatchObject({ role: 'user' })
      // 窗口是尾部（最新）turn：包含最后一个小 turn，不含头部大 turn 内容
      expect(messages.at(-1)).toMatchObject({ role: 'assistant', content: expect.stringContaining('answer-') })
      for (const m of messages) {
        expect((m.content as string).length).toBeLessThan(2000) // 大 turn 未被读入
      }
    })

    it('>32MB fixture 凑不够 20 turns：读满 32MB 上限返回已凑部分 + truncated', async () => {
      // 6 个 turn 各 ~8MB（总 48MB > 32MB）：读满上限也只有 ~4 个 turn
      const { filePath } = writeBigSession({ sessionId: 'big-2', preTurns: 6, bigPadBytes: 7800 * 1024, tailTurns: 0 })

      const { messages, truncated } = await getHistoryFromFilePath(filePath, realStore)

      expect(truncated).toBe(true)
      // 已凑部分：至少 1 个完整 turn（>32MB/8MB），且窗口起点对齐 turn 边界（entry 原子性）
      expect(messages.length).toBeGreaterThanOrEqual(2)
      expect(messages[0]).toMatchObject({ role: 'user' })
      // 读取量受 32MB 上限：未返回全部 6 个 turn
      expect(messages.length).toBeLessThan(12)
    })

    it('>32MB 且尾部 turn 超 MAX_BYTES 字节帽：窗口在 turn 边界受帽截断（首 turn 豁免）+ truncated', async () => {
      // 17 个 turn 各 ~2MB（总 ~34MB > 32MB 触发①档），单 turn ~2MB > 640KB 字节帽：
      // 首 turn 豁免完整入窗，第 2 个 turn 边界处超帽 → 停止。无字节帽时读满 32MB
      // 可凑 ~4 turns（对齐上一用例 big-2 行为）——有帽时仅 1 turn 即为受帽截断的行为证据
      const { filePath, fileSize } = writeBigSession({ sessionId: 'big-cap', preTurns: 17, bigPadBytes: 2048 * 1024, tailTurns: 0 })
      expect(fileSize).toBeGreaterThan(READ_PRECHECK_MAX_BYTES)

      // ①档返回形状 HistoryFileReadResult（messages + truncated）
      const { messages, truncated } = await getHistoryFromFilePath(filePath, realStore)

      expect(messages).toHaveLength(2) // 首 turn 豁免入窗（1 turn = 2 条），后续超帽不入窗
      expect(messages[0]).toMatchObject({ role: 'user' })
      expect(messages[1]).toMatchObject({ role: 'assistant' })
      // 窗口是尾部（最新）turn，且内容完整未被帽切断（单行字节完整交付）
      expect(String(messages[1].content)).toContain('answer-32')
      expect(truncated).toBe(true)
    })
  })

  // ════════════════════════════════════════════════════════════════════
  // ②档：tailReadHistory 分块扩窗（断言⑥）
  // ════════════════════════════════════════════════════════════════════

  describe('②档分块扩窗（断言⑥）', () => {
    it('尾部凑不够 20 turns 触发扩窗：第二块凑够即停（不触全量——全量读会返回 64 条）', async () => {
      // 尾部 12 个小 turn（不足 20）+ 20 个大 turn（各 ~120KB，每 turn 2 行）：
      // 第一块 1MB 只能凑到 ~16 turns → 必须向前扩第二块才凑够（扩窗路径真实触发）
      const { filePath } = writeBigSession({ sessionId: 'expand-1', preTurns: 20, bigPadBytes: 120 * 1024, tailTurns: 12 })

      const { messages, truncated, loadedTurns, totalTurnsEstimate } = await tailReadHistory(filePath, realStore)

      // 「不触全量」的行为证据：全文件 32 turns × 2 = 64 条，窗口只有 20 turns × 2
      expect(messages).toHaveLength(20 * 2)
      expect(truncated).toBe(true)
      expect(loadedTurns).toBe(20)
      // 未读到文件头：totalTurnsEstimate 是诚实下界（= loadedTurns）
      expect(totalTurnsEstimate).toBe(20)
      // 窗口 = 尾部最近 turns（最新 turn 在尾部）
      expect(messages[0]).toMatchObject({ role: 'user' })
      expect(messages.at(-1)).toMatchObject({ role: 'assistant' })
    })

    it('小文件（≤一块）：读到文件头，turn ≤ 20 → truncated:false（现状回归）', async () => {
      const filePath = writeSmallSession('expand-2.jsonl', 5)
      const { messages, truncated, loadedTurns, totalTurnsEstimate } = await tailReadHistory(filePath, realStore)
      expect(truncated).toBe(false)
      expect(loadedTurns).toBe(5)
      expect(totalTurnsEstimate).toBe(5) // 读到头 = 精确总量
      expect(messages).toHaveLength(10)
    })

    it('凑不够 20 turns 到 32MB 上限：返回已凑部分 + truncated + 窗口起点对齐 turn 边界', async () => {
      // 6 个 turn 各 ~8MB（48MB）：32MB 上限内凑不满 20 turns
      const { filePath } = writeBigSession({ sessionId: 'expand-3', preTurns: 6, bigPadBytes: 7800 * 1024, tailTurns: 0 })

      const { messages, truncated } = await tailReadHistory(filePath, realStore)

      expect(truncated).toBe(true)
      expect(messages.length).toBeGreaterThanOrEqual(2)
      expect(messages[0]).toMatchObject({ role: 'user' }) // 残 turn 段被对齐丢弃（entry 原子性）
      expect(messages.length).toBeLessThan(12) // 未凑满 20 turns
    })
  })
});
// ════════════════ 来源: tail-read-history.test.ts ════════════════
describe('tail-read-history', () => {
  /**
   * W1 红灯测试：tailReadHistory 尾读 + turn 边界截断。
   *
   * 对应 FR-3（tailReadHistory）+ AC-5/6/12/13。
   *
   * turn 定义（D11）：user message 到下一个 user message 之前（含其间的 assistant + tool_call + toolResult）。
   * tailReadHistory 从文件尾部倒扫，收集最近 maxTurns=20 个完整 turn，保证 assistant↔toolResult 配对完整。
   *
   * 核心防的 bug：
   * - AC-5：尾读返回的消息里 toolResult 必须能配对到 assistant（不能有孤立 toolResult）
   * - AC-6：文件不存在返回空数组不抛（pi 延迟写入）
   * - AC-12：文件末行损坏（JSON 不完整）不抛（复用 INVAR-tail-3 残行丢弃）
   * - turn 边界：不能截断在 turn 中间（如取到 toolResult 但丢了对应 assistant tool_call）
   *
   * [红灯说明] tailReadHistory 尚未实现，import 会 fail（模块导出不存在）。
   *
   * 运行：cd packages/runtime && npx vitest run test/tail-read-history.test.ts
   */


  /**
   * mock sessionStore：convertHistory 透传 piMessages（不合并 toolResult），
   * 让测试能验证 tailReadHistory 的 turn 边界 + 配对完整性（转换前的原始数据）。
   */
  function makePassthroughStore(): ISessionStore {
    return {
      scanSessions: () => [],
      convertHistory: (piMessages: unknown[]) => piMessages as never,
    } as unknown as ISessionStore
  }

  describe('W1 tailReadHistory 尾读 + turn 边界截断', () => {
    let tmpDir: string
    let store: ISessionStore
    // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
    const tailReadDirs: string[] = []

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), 'tail-read-'))
      tailReadDirs.push(tmpDir)
      store = makePassthroughStore()
    })

    afterAll(() => {
      for (const d of tailReadDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    /** 构造一个 pi JSONL session 文件 */
    function writeSessionFile(lines: string[]): string {
      const filePath = join(tmpDir, 'session.jsonl')
      writeFileSync(filePath, lines.join('\n') + '\n', 'utf-8')
      return filePath
    }

    /** 造一个 user turn（user message + assistant with tool_call + toolResult） */
    function makeTurn(turnIdx: number): string[] {
      return [
        JSON.stringify({ type: 'message', id: `u-${turnIdx}`, message: { role: 'user', content: `user-${turnIdx}` } }),
        JSON.stringify({ type: 'message', id: `a-${turnIdx}`, message: { role: 'assistant', content: `assistant-${turnIdx}`, toolCalls: [{ id: `tc-${turnIdx}`, toolName: 'read', input: {} }] } }),
        JSON.stringify({ type: 'message', id: `tr-${turnIdx}`, message: { role: 'toolResult', toolCallId: `tc-${turnIdx}`, content: `result-${turnIdx}` } }),
      ]
    }

    it('AC-5: 加载最近 turn，toolResult 都能配对到 assistant（无孤立 toolResult）', async () => {
      // 造 25 个 turn（超过 maxTurns=20）
      const lines: string[] = [
        JSON.stringify({ type: 'session', id: 's1', cwd: '/proj', timestamp: '2025-01-01T00:00:00Z' }),
      ]
      for (let i = 0; i < 25; i++) {
        lines.push(...makeTurn(i))
      }
      const filePath = writeSessionFile(lines)

      const { messages } = await tailReadHistory(filePath, store, 20)

      // 应加载最近 20 turn（每个 turn 3 条 message = 60 条）
      expect(messages.length).toBe(60)

      // AC-5 核心：每条 toolResult 都能配对到 assistant
      const assistantToolCallIds = new Set<string>()
      for (const msg of messages) {
        const m = msg as { role?: string; toolCalls?: { id: string }[] }
        if (m.role === 'assistant' && m.toolCalls) {
          for (const tc of m.toolCalls) assistantToolCallIds.add(tc.id)
        }
      }
      for (const msg of messages) {
        const m = msg as { role?: string; toolCallId?: string }
        if (m.role === 'toolResult') {
          expect(assistantToolCallIds.has(m.toolCallId!)).toBe(true)
        }
      }
    })

    it('AC-5 边界：加载的 turn 数不超过 maxTurns', async () => {
      const lines: string[] = [
        JSON.stringify({ type: 'session', id: 's1', cwd: '/proj', timestamp: '2025-01-01T00:00:00Z' }),
      ]
      for (let i = 0; i < 30; i++) {
        lines.push(...makeTurn(i))
      }
      const filePath = writeSessionFile(lines)

      const { messages: messages5 } = await tailReadHistory(filePath, store, 5)
      // 5 turn × 3 message = 15 条（不含 session header）
      expect(messages5.length).toBeLessThanOrEqual(15)
    })

    it('N1: truncated 标志——文件 turn 数 > maxTurns 时 truncated=true', async () => {
      const lines: string[] = [
        JSON.stringify({ type: 'session', id: 's1', cwd: '/proj', timestamp: '2025-01-01T00:00:00Z' }),
      ]
      for (let i = 0; i < 25; i++) {
        lines.push(...makeTurn(i))
      }
      const filePath = writeSessionFile(lines)

      // 25 turn 文件取 20 turn → truncated=true
      const result20 = await tailReadHistory(filePath, store, 20)
      expect(result20.truncated).toBe(true)

      // 25 turn 文件取 30 turn（> 文件总量）→ truncated=false
      const result30 = await tailReadHistory(filePath, store, 30)
      expect(result30.truncated).toBe(false)
    })

    it('AC-6: 文件不存在返回空数组不抛', async () => {
      const noExist = join(tmpDir, 'never-exists.jsonl')
      await expect(tailReadHistory(noExist, store, 20)).resolves.toEqual({ messages: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
    })

    it('AC-12: 文件末行损坏（JSON 不完整）不抛异常', async () => {
      const lines: string[] = [
        JSON.stringify({ type: 'session', id: 's1', cwd: '/proj', timestamp: '2025-01-01T00:00:00Z' }),
        ...makeTurn(0),
      ]
      // 末行追加一个损坏的 JSON 片段（被切断）
      const filePath = join(tmpDir, 'session.jsonl')
      writeFileSync(filePath, lines.join('\n') + '\n' + '{"type":"message","id":"broken","message":{', 'utf-8')

      const { messages } = await tailReadHistory(filePath, store, 20)
      // 损坏行被跳过，正常 turn 的消息仍加载
      expect(messages.length).toBeGreaterThan(0)
    })

    it('turn 边界对齐：不截断在 turn 中间（取到 toolResult 不丢 assistant）', async () => {
      // 构造 22 个 turn，验证尾部第一个 turn 的 assistant 也被加载（不只有 toolResult）
      const lines: string[] = [
        JSON.stringify({ type: 'session', id: 's1', cwd: '/proj', timestamp: '2025-01-01T00:00:00Z' }),
      ]
      for (let i = 0; i < 22; i++) {
        lines.push(...makeTurn(i))
      }
      const filePath = writeSessionFile(lines)

      const { messages } = await tailReadHistory(filePath, store, 20)
      // 验证 turn 2（第 3 个 turn，索引从 0 计：0..21，取尾部 2..21）的 assistant 在结果里
      const hasTurn2Assistant = messages.some(
        (m) => (m as { role?: string; content?: string }).role === 'assistant' && (m as { content?: string }).content === 'assistant-2',
      )
      expect(hasTurn2Assistant).toBe(true)
      // turn 1（被截掉的）的 assistant 不应在结果里
      const hasTurn1Assistant = messages.some(
        (m) => (m as { role?: string; content?: string }).role === 'assistant' && (m as { content?: string }).content === 'assistant-1',
      )
      expect(hasTurn1Assistant).toBe(false)
    })

    it('小文件（< 20 turn）加载全部', async () => {
      const lines: string[] = [
        JSON.stringify({ type: 'session', id: 's1', cwd: '/proj', timestamp: '2025-01-01T00:00:00Z' }),
        ...makeTurn(0),
        ...makeTurn(1),
      ]
      const filePath = writeSessionFile(lines)

      const { messages } = await tailReadHistory(filePath, store, 20)
      // 2 turn × 3 message = 6 条
      expect(messages.length).toBe(6)
    })

    it('compaction/custom_message entry 也被保留（AGENTS.md 关键规则 9 可重开恢复）', async () => {
      const lines: string[] = [
        JSON.stringify({ type: 'session', id: 's1', cwd: '/proj', timestamp: '2025-01-01T00:00:00Z' }),
        JSON.stringify({ type: 'compaction', summary: '压缩摘要', tokensBefore: 10000, timestamp: '2025-01-01T00:00:01Z' }),
        JSON.stringify({ type: 'custom_message', customType: 'subagent-bg-notify', content: '通知内容', timestamp: '2025-01-01T00:00:02Z' }),
        ...makeTurn(0),
      ]
      const filePath = writeSessionFile(lines)

      const { messages } = await tailReadHistory(filePath, store, 20)
      // compaction + custom_message + 1 turn(3条) = 5 条
      expect(messages.length).toBe(5)
      const types = messages.map((m) => (m as { role?: string }).role)
      expect(types).toContain('compactionSummary')
      expect(types).toContain('custom')
    })

    it('W-Runtime2: 大文件（fileSize > TAIL_WINDOW）尾窗口含足够 turn 时 truncated=true（didFullRead=false 保守判定）', async () => {
      // maxTurns=20 → TAIL_WINDOW = max(256KB, 20*32KB) = 640KB。要触发尾读-only 路径（不走 fallback 全量读），
      // 需 fileSize > 640KB 且尾窗口（640KB）内 >= 20 个 turn（否则会 fallback 全量读 → didFullRead=true）。
      // 构造：25 个 turn，每个 turn 用大 payload 撑大文件（user content 塞 ~30KB 文本），
      // 总大小 ≈ 25 * 30KB = 750KB > 640KB。尾 640KB 窗口含尾部约 21 turn > 20 → 不 fallback。
      const padding = 'x'.repeat(30 * 1024) // 30KB padding per user message
      const lines: string[] = [
        JSON.stringify({ type: 'session', id: 's1', cwd: '/proj', timestamp: '2025-01-01T00:00:00Z' }),
      ]
      for (let i = 0; i < 25; i++) {
        // 自定义 turn：user message 带 padding（撑大文件），后跟 assistant + toolResult
        lines.push(
          JSON.stringify({ type: 'message', id: `u-${i}`, message: { role: 'user', content: `user-${i}-${padding}` } }),
          JSON.stringify({ type: 'message', id: `a-${i}`, message: { role: 'assistant', content: `assistant-${i}`, toolCalls: [{ id: `tc-${i}`, toolName: 'read', input: {} }] } }),
          JSON.stringify({ type: 'message', id: `tr-${i}`, message: { role: 'toolResult', toolCallId: `tc-${i}`, content: `result-${i}` } }),
        )
      }
      const filePath = writeSessionFile(lines)

      const result = await tailReadHistory(filePath, store, 20)
      // W-Runtime2 核心：尾窗口只读了文件尾部（didFullRead=false），窗口外 turn 数未知，
      // 即使尾窗口内 turn 数 >= maxTurns 也保守认定 truncated=true（宁可多显示「加载更多」也别漏）。
      expect(result.truncated).toBe(true)
      // 尾窗口含足够 turn，应加载 maxTurns 个 turn（每个 3 条 = 60 条）
      expect(result.messages.length).toBe(60)
    })
  })

  /**
   * 离线尾读字节预算 + truncated 精确判定（crash-resilience §3.3 D4 / A6 一致性审查修复）。
   *
   * 修复的两个缺陷：
   * 1. 离线尾读缺字节预算：doGetHistory 离线 fallback 原样透传 query（maxBytes=undefined）
   *    → 仅按 turn 数截取，20 个大 turn（合计 >32MB）的 session.history reply 被
   *    payload_too_large 拒绝且 truncated 未置位（「加载更早」入口不存在）——历史打不开。
   *    修复后离线路径传 maxBytes 缺省 HISTORY_BUDGET.MAX_BYTES（与游标分支同源），且
   *    collectRecentTurnEntriesFromTail 的预算语义与索引窗口选择（history-reader
   *    selectIndexWindow）对齐：首个 turn 豁免、后续 turn 超界不入窗（窗口总字节 ≤ 预算）。
   * 2. 恰好 maxTurns turns 的文件 truncated 误报：原实现凑够 turn 数即停 → stopped=true →
   *    truncated=true，而文件实无更早历史（A6 要求无截断提示）。修复后凑够 turn 数只停止
   *    收集，继续向前确认是否真有更早 turn 边界：扫到文件头仍无 → false；发现边界或
   *    32MB 上限截停无法确认 → true。
   */
  describe('D4 离线尾读字节预算 + A6 truncated 精确判定', () => {
    let tmpDir: string
    let store: ISessionStore
    // [round6 慢用例治理] 删除推迟 afterAll（每例 mkdtempSync 独占目录，隔离不变）。
    const tailBudgetDirs: string[] = []

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), 'tail-read-budget-'))
      tailBudgetDirs.push(tmpDir)
      store = makePassthroughStore()
    })

    afterAll(() => {
      for (const d of tailBudgetDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    })

    function writeSessionFile(lines: string[]): string {
      const filePath = join(tmpDir, 'session-budget.jsonl')
      writeFileSync(filePath, lines.join('\n') + '\n', 'utf-8')
      return filePath
    }

    /** 与上方 W1 describe 同款的小 turn（3 行：user + assistant(tool_call) + toolResult） */
    function makeTurn(turnIdx: number): string[] {
      return [
        JSON.stringify({ type: 'message', id: `u-${turnIdx}`, message: { role: 'user', content: `user-${turnIdx}` } }),
        JSON.stringify({ type: 'message', id: `a-${turnIdx}`, message: { role: 'assistant', content: `assistant-${turnIdx}`, toolCalls: [{ id: `tc-${turnIdx}`, toolName: 'read', input: {} }] } }),
        JSON.stringify({ type: 'message', id: `tr-${turnIdx}`, message: { role: 'toolResult', toolCallId: `tc-${turnIdx}`, content: `result-${turnIdx}` } }),
      ]
    }

    /** 带 padding 的 turn（user message 塞大 payload 撑体积，assistant + toolResult 同 makeTurn 形态） */
    function makePaddedTurn(turnIdx: number, padding: string): string[] {
      return [
        JSON.stringify({ type: 'message', id: `u-${turnIdx}`, message: { role: 'user', content: `user-${turnIdx}-${padding}` } }),
        JSON.stringify({ type: 'message', id: `a-${turnIdx}`, message: { role: 'assistant', content: `assistant-${turnIdx}` } }),
        JSON.stringify({ type: 'message', id: `tr-${turnIdx}`, message: { role: 'toolResult', toolCallId: `tc-${turnIdx}`, content: `result-${turnIdx}` } }),
      ]
    }

    function makeHeader(): string {
      return JSON.stringify({ type: 'session', id: 's1', cwd: '/proj', timestamp: '2025-01-01T00:00:00Z' })
    }

    function responseBytes(messages: unknown[]): number {
      return messages.reduce<number>((sum, m) => sum + Buffer.byteLength(JSON.stringify(m), 'utf-8'), 0)
    }

    it('D4: 20 个大 turn（fixture 合计 >32MB）→ truncated=true 且窗口字节 ≤ 预算+首 turn 豁免（远低于 32MB，非 payload_too_large）', async () => {
      // 每个 turn ≈ 1.7MB（user content padding 主导），20 turn 合计 ≈ 34MB > 32MB 出站帧截断档：
      // 无字节预算时整个文件会被收集进 reply → payload_too_large 拒绝且 truncated 未置位。
      const padding = 'x'.repeat(1700 * 1024)
      const lines: string[] = [makeHeader()]
      for (let i = 0; i < 20; i++) lines.push(...makePaddedTurn(i, padding))
      const filePath = writeSessionFile(lines)

      const result = await tailReadHistory(filePath, store, HISTORY_BUDGET.RECENT_TURNS, { maxBytes: HISTORY_BUDGET.MAX_BYTES })

      // 首 turn（最新）超预算仍完整放行（首 turn 豁免），预算在其后的 turn 边界处停止
      expect(result.truncated).toBe(true)
      expect(result.loadedTurns).toBe(1)
      // 窗口字节 ≤ 预算 + 首 turn 原始行体积（mapper 重建的 message 不新增大字段，同量级）
      const firstTurnRawBytes = lines.slice(1, 4).reduce((s, l) => s + Buffer.byteLength(l, 'utf-8') + 1, 0)
      const totalBytes = responseBytes(result.messages)
      expect(totalBytes).toBeLessThanOrEqual(HISTORY_BUDGET.MAX_BYTES + firstTurnRawBytes)
      // 非 payload_too_large：窗口 reply 远低于 32MB 出站帧截断档（未修复时 ≈34MB 必然越限）
      expect(totalBytes).toBeLessThan(OUTBOUND_FRAME_TRUNCATE_BYTES)
    })

    it('D4 语义对齐: 超界 turn 不入窗（与索引窗口选择 history-reader selectIndexWindow 一致，窗口总字节 ≤ 预算）', async () => {
      // 6 turns × ~200KB，maxBytes=640KB：最近 3 turns（~600KB）入窗后，第 4 新的 turn
      // 会使累计超预算 → 不入窗（回退该 turn 行）。旧实现会把超界 turn 完整放行（窗口
      // ~800KB > 预算），与索引窗口选择「accBytes + turnBytes > maxBytes 即截取」不一致。
      const padding = 'x'.repeat(200 * 1024)
      const lines: string[] = [makeHeader()]
      for (let i = 0; i < 6; i++) lines.push(...makePaddedTurn(i, padding))
      const filePath = writeSessionFile(lines)

      const result = await tailReadHistory(filePath, store, HISTORY_BUDGET.RECENT_TURNS, { maxBytes: HISTORY_BUDGET.MAX_BYTES })

      expect(result.truncated).toBe(true)
      expect(result.loadedTurns).toBe(3)
      expect(responseBytes(result.messages)).toBeLessThanOrEqual(HISTORY_BUDGET.MAX_BYTES)
    })

    it('D4 回退后窗口完整性：窗口首消息为 user（turn 边界）且 entry parentId 链前驱在窗内可追溯', async () => {
      // 与「D4 语义对齐」同款预算场景（6 turns × ~200KB，640KB 预算在第 4 新 turn 边界
      // 超界 → 回退该 turn）：fixture 额外带真实 pi 文件形态的 id/parentId 线性链
      // （每条 entry 的 parentId = 前一条 entry 的 id），验证回退的 turn 原子性——
      // 窗口是链的连续段（无中途截断），链上断点只允许出现在窗口首 entry（其父在窗外）。
      const padding = 'x'.repeat(200 * 1024)
      const lines: string[] = [makeHeader()]
      const parentById = new Map<string, string | null>()
      let prevId: string | null = null
      for (let i = 0; i < 6; i++) {
        const turnDefs: Array<{ id: string; role: string; content: string }> = [
          { id: `u-${i}`, role: 'user', content: `user-${i}-${padding}` },
          { id: `a-${i}`, role: 'assistant', content: `assistant-${i}` },
          { id: `tr-${i}`, role: 'toolResult', content: `result-${i}` },
        ]
        for (const def of turnDefs) {
          parentById.set(def.id, prevId)
          prevId = def.id
          lines.push(
            JSON.stringify({
              type: 'message',
              id: def.id,
              parentId: parentById.get(def.id),
              timestamp: '2025-01-01T00:00:00Z',
              message: { role: def.role, content: def.content },
            }),
          )
        }
      }
      const filePath = writeSessionFile(lines)

      // store 桩捕获 mapper 产出的平行 entryIds（message 体不带 entry 身份，链断言经此透出）
      const seenEntryIds: string[][] = []
      const capturingStore: ISessionStore = {
        scanSessions: () => [],
        convertHistory: (piMessages: unknown[], entryIds?: string[]) => {
          seenEntryIds.push(entryIds ? [...entryIds] : [])
          return piMessages as never
        },
      } as unknown as ISessionStore

      const result = await tailReadHistory(filePath, capturingStore, HISTORY_BUDGET.RECENT_TURNS, {
        maxBytes: HISTORY_BUDGET.MAX_BYTES,
      })

      // budget 停止回退已发生（回退第 4 新 turn，窗口 = 最近 3 turns）
      expect(result.truncated).toBe(true)
      expect(result.loadedTurns).toBe(3)
      // 断言 1：窗口首消息为 user（turn 边界）——回退不切在 turn 中间
      expect((result.messages[0] as { role?: string }).role).toBe('user')
      // 断言 2：parentId 链前驱可追溯——除窗口首 entry（其父在窗外）外，每条 entry 的
      // parentId 恰为窗口内前一条 entry 的 id（链段连续，turn 原子性未被回退破坏）
      const windowIds = seenEntryIds[seenEntryIds.length - 1]!
      expect(windowIds).toHaveLength(result.messages.length)
      expect(windowIds[0]).toBe('u-3')
      for (let i = 1; i < windowIds.length; i++) {
        expect(parentById.get(windowIds[i]!)).toBe(windowIds[i - 1])
      }
    })

    it('A6: 恰好 20 turns 的小文件 → truncated=false（实无更早历史，不误报「加载更早」）', async () => {
      const lines: string[] = [makeHeader()]
      for (let i = 0; i < 20; i++) lines.push(...makeTurn(i))
      const filePath = writeSessionFile(lines)

      const result = await tailReadHistory(filePath, store, 20)

      // 修复前：凑够 20 turns 即停 → stopped=true → truncated=true（误报）
      // 修复后：停止收集后继续确认扫描，扫到文件头无更早 turn 边界 → false
      expect(result.truncated).toBe(false)
      expect(result.messages.length).toBe(60)
      expect(result.totalTurnsEstimate).toBe(20)
    })

    it('A6: 40 turns 文件取 20 → truncated=true（确认扫描发现更早 turn 边界）', async () => {
      const lines: string[] = [makeHeader()]
      for (let i = 0; i < 40; i++) lines.push(...makeTurn(i))
      const filePath = writeSessionFile(lines)

      const result = await tailReadHistory(filePath, store, 20)

      expect(result.truncated).toBe(true)
      expect(result.messages.length).toBe(60)
    })
  })
});
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-file-utils-sidecar', () => {
describe('persistAgentBinding', () => {
  it('A3: 规则 #6 检查——session JSONL 不存在时不创建 sidecar', () => {
    const dir = makeTmpDir('u7-a3-')
    try {
      const nonExistentFile = join(dir, 'nonexistent.jsonl')
      // 确保文件确实不存在
      expect(existsSync(nonExistentFile)).toBe(false)

      // 记录 sidecar 目录下的文件数量（应为 0）
      const sidecarPath = agentSidecarPath(nonExistentFile)
      const sidecarDir = join(dir, 'sidecar-check')
      mkdirSync(sidecarDir, { recursive: true })
      const filesBefore = existsSync(sidecarPath) ? 1 : 0

      // 调用 persistAgentBinding，文件不存在应静默跳过
      persistAgentBinding(nonExistentFile, 'agent', 'parent-123')

      // 验证 sidecar 未被创建
      const filesAfter = existsSync(sidecarPath) ? 1 : 0
      expect(filesAfter).toBe(filesBefore)
      expect(existsSync(sidecarPath)).toBe(false)

      // 验证 sidecar 目录下没有新增文件（确保没有创建其他文件）
      const { readdirSync } = require('node:fs')
      const sidecarFiles = readdirSync(dir).filter((f: string) => f.includes('.agent.json'))
      expect(sidecarFiles.length).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('A1-positive: 文件存在时 sidecar 被正确创建且 readAgentBinding 回读一致（正向对照）', () => {
    const dir = makeTmpDir('u7-a1-pos-')
    try {
      const fp = join(dir, 'test.jsonl')
      writeFileSync(fp, '{"type":"session","id":"s1","cwd":"/tmp","timestamp":"2026-01-01"}\n')

      // 确保 sidecar 不存在
      const sidecarPath = agentSidecarPath(fp)
      expect(existsSync(sidecarPath)).toBe(false)

      // 调用 persistAgentBinding，文件存在应创建 sidecar
      persistAgentBinding(fp, 'agent', 'parent-123')

      // 验证 sidecar 被创建
      expect(existsSync(sidecarPath)).toBe(true)

      // 验证 sidecar 内容
      const { readFileSync } = require('node:fs')
      const data = JSON.parse(readFileSync(sidecarPath, 'utf-8'))
      expect(data.spawnSource).toBe('agent')
      expect(data.parentAgentSessionId).toBe('parent-123')
      expect(data.version).toBe(1)

      // readAgentBinding 回读验证
      const result = readAgentBinding(fp)
      expect(result).toBeDefined()
      expect(result!.spawnSource).toBe('agent')
      expect(result!.parentAgentSessionId).toBe('parent-123')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
describe('A3b: 缓存失效集成', () => {
  it('A2: scanSessionMeta 合并 agent binding——persistAgentBinding 写入后 sessionMetaCache 失效，scanPiSessions({ force: false }) 能立即读到 binding', () => {
    const dir = makeTmpDir('u7-a3b-')
    try {
      // 设置临时数据目录
      const origDataDir = process.env.TAIJI_AGENT_DATA_DIR
      process.env.TAIJI_AGENT_DATA_DIR = dir

      // 重置缓存
      _resetSessionMetaCacheForTest()
      invalidateScanDirCache()

      // 创建 session 文件
      const sessionsDir = join(dir, 'agent', 'sessions')
      mkdirSync(sessionsDir, { recursive: true })
      const fp = join(sessionsDir, 'test.jsonl')
      writeFileSync(fp, '{"type":"session","id":"s1","cwd":"/tmp","timestamp":"2026-01-01"}\n')

      // 先扫描一次，填充缓存
      let sessions = scanPiSessions({ force: true })
      expect(sessions.length).toBe(1)
      expect(sessions[0].spawnSource).toBeUndefined()

      // 写入 agent binding
      persistAgentBinding(fp, 'agent', 'parent-123')

      // 再次扫描（force:false 走正常缓存路径），应该能读到 binding（缓存已失效）
      sessions = scanPiSessions({ force: false })
      expect(sessions.length).toBe(1)
      expect(sessions[0].spawnSource).toBe('agent')
      expect(sessions[0].parentAgentSessionId).toBe('parent-123')

      // 恢复环境变量
      if (origDataDir !== undefined) {
        process.env.TAIJI_AGENT_DATA_DIR = origDataDir
      } else {
        delete process.env.TAIJI_AGENT_DATA_DIR
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
describe('readAgentBinding', () => {
  it('A4 case1: sidecar 不存在返回 undefined', () => {
    const dir = makeTmpDir('u7-a4-1-')
    try {
      const fp = join(dir, 'test.jsonl')
      writeFileSync(fp, '{"type":"session","id":"s1","cwd":"/tmp","timestamp":"2026-01-01"}\n')

      // 无 sidecar 文件
      const result = readAgentBinding(fp)
      expect(result).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('A4 case2: JSON 损坏返回 undefined', () => {
    const dir = makeTmpDir('u7-a4-2-')
    try {
      const fp = join(dir, 'test.jsonl')
      writeFileSync(fp, '{"type":"session","id":"s1","cwd":"/tmp","timestamp":"2026-01-01"}\n')

      // 写入损坏的 JSON
      const sidecarPath = agentSidecarPath(fp)
      writeFileSync(sidecarPath, 'not valid json {{{')

      const result = readAgentBinding(fp)
      expect(result).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('A4 case3: spawnSource 非法返回 undefined', () => {
    const dir = makeTmpDir('u7-a4-3-')
    try {
      const fp = join(dir, 'test.jsonl')
      writeFileSync(fp, '{"type":"session","id":"s1","cwd":"/tmp","timestamp":"2026-01-01"}\n')

      // 写入 spawnSource 非字符串的 sidecar
      const sidecarPath = agentSidecarPath(fp)
      writeFileSync(sidecarPath, JSON.stringify({ spawnSource: 123, parentAgentSessionId: 'parent-123', version: 1 }))

      const result = readAgentBinding(fp)
      expect(result).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('A4 case4: parentAgentSessionId 非法 → 仅该字段 undefined，spawnSource 保留（#15 语义）', () => {
    const dir = makeTmpDir('u7-a4-4-')
    try {
      const fp = join(dir, 'test.jsonl')
      writeFileSync(fp, '{"type":"session","id":"s1","cwd":"/tmp","timestamp":"2026-01-01"}\n')

      // 写入 parentAgentSessionId 非字符串的 sidecar
      const sidecarPath = agentSidecarPath(fp)
      writeFileSync(sidecarPath, JSON.stringify({ spawnSource: 'agent', parentAgentSessionId: null, version: 1 }))

      const result = readAgentBinding(fp)
      expect(result?.spawnSource).toBe('agent')
      expect(result?.parentAgentSessionId).toBeUndefined()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
// ── RT-3#3 读侧显形：sidecar 存在但内容非法 JSON → warn 一次 + 降级兜底 ──

describe('sidecar 损坏 warn 分支（RT-3#3 非 ENOENT 出声）', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>
  let dir: string

  beforeEach(() => {
    _resetSidecarWarnDedupForTest()
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    dir = makeTmpDir('rt3-warn-')
  })
  afterEach(() => {
    warnSpy.mockRestore()
    _resetSidecarWarnDedupForTest()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function writeSessionWithMalformedSidecar(fp: string, sidecarPath: string): void {
    writeFileSync(fp, [
      JSON.stringify({ type: 'session', id: 's1', cwd: '/tmp', timestamp: '2026-01-01' }),
      JSON.stringify({ type: 'session_end', outcome: 'stopped', timestamp: '2026-01-02' }),
      JSON.stringify({ type: 'handoff_marker', handedOffTo: 'legacy-target', timestamp: '2026-01-03' }),
    ].join('\n') + '\n')
    writeFileSync(sidecarPath, 'not valid json {{{')
  }

  it('readSessionEndMeta：meta sidecar 非法 JSON → warn 一次（reason 含 sidecar 路径），返回 null', () => {
    const fp = join(dir, 's1.jsonl')
    const sidecarPath = fp + '.meta.json'
    writeSessionWithMalformedSidecar(fp, sidecarPath)

    expect(readSessionEndMeta(fp)).toBeNull()
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const msg = String(warnSpy.mock.calls[0]?.[0])
    expect(msg).toContain('meta sidecar read/parse failed')
    expect(msg).toContain(sidecarPath)
  })

  it('extractSessionOutcome：meta sidecar 非法 JSON → warn 一次 + 走 JSONL 兜底取回终态', () => {
    const fp = join(dir, 's2.jsonl')
    const sidecarPath = fp + '.meta.json'
    writeSessionWithMalformedSidecar(fp, sidecarPath)

    expect(extractSessionOutcome(fp)).toBe('stopped')
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const msg = String(warnSpy.mock.calls[0]?.[0])
    expect(msg).toContain('meta sidecar read failed, falling back to JSONL')
    expect(msg).toContain(sidecarPath)
  })

  it('extractHandedOff：handoff sidecar 非法 JSON → warn 一次 + 走 JSONL 尾读兜底取回交接目标', () => {
    const fp = join(dir, 's3.jsonl')
    const sidecarPath = fp + '.handoff.json'
    writeSessionWithMalformedSidecar(fp, sidecarPath)

    expect(extractHandedOff(fp)).toBe('legacy-target')
    expect(warnSpy).toHaveBeenCalledTimes(1)
    const msg = String(warnSpy.mock.calls[0]?.[0])
    expect(msg).toContain('handoff sidecar read failed, falling back to tail read')
    expect(msg).toContain(sidecarPath)
  })

  it('ENOENT（sidecar 从未写入）→ 保持安静不 warn（正常态不出声）', () => {
    const fp = join(dir, 's4.jsonl')
    writeFileSync(fp, JSON.stringify({ type: 'session', id: 's4', cwd: '/tmp', timestamp: '2026-01-01' }) + '\n')

    expect(extractSessionOutcome(fp)).toBeNull()
    expect(extractHandedOff(fp)).toBeUndefined()
    expect(readSessionEndMeta(fp)).toBeNull()
    expect(warnSpy).not.toHaveBeenCalled()
  })
})
// ── Model binding sidecar 测试 ─────────────────────────────────

describe('M1: BINDING_FIELDS 矩阵检查', () => {
  it('modelId 四列 = create:options / handoff:options / restore:none / fork:options', () => {
    expect(BINDING_FIELDS.modelId.entries.create).toBe('options')
    expect(BINDING_FIELDS.modelId.entries.handoff).toBe('options')
    expect(BINDING_FIELDS.modelId.entries.restore).toBe('none')
    expect(BINDING_FIELDS.modelId.entries.fork).toBe('options')
  })

  it('thinkingLevel 四列 = create:options / handoff:options / restore:none / fork:options', () => {
    expect(BINDING_FIELDS.thinkingLevel.entries.create).toBe('options')
    expect(BINDING_FIELDS.thinkingLevel.entries.handoff).toBe('options')
    expect(BINDING_FIELDS.thinkingLevel.entries.restore).toBe('none')
    expect(BINDING_FIELDS.thinkingLevel.entries.fork).toBe('options')
  })
})
describe('M2d: [U7 反向读] JSONL append model entry 后 scanPiSessions 重扫可见', () => {
  it('外部 pi append 无显式失效，(mtimeMs,size) 变化致 meta 重扫', () => {
    const dir = makeTmpDir('model-cache-')
    try {
      const origDataDir = process.env.TAIJI_AGENT_DATA_DIR
      process.env.TAIJI_AGENT_DATA_DIR = dir
      _resetSessionMetaCacheForTest()
      invalidateScanDirCache()

      const sessionsDir = join(dir, 'agent', 'sessions')
      mkdirSync(sessionsDir, { recursive: true })
      const fp = join(sessionsDir, 'test.jsonl')
      writeFileSync(fp, '{"type":"session","id":"s1","cwd":"/tmp","timestamp":"2026-01-01"}\n')

      let sessions = scanPiSessions({ force: true })
      expect(sessions.length).toBe(1)
      expect(sessions[0].modelId).toBeUndefined()

      // [U8a] 持久层唯一写方 = pi：模型信息经 JSONL append 落盘（真实 pi setModel 行为）。
      // pi 是外部进程不调 taiji 的显式失效——可见性 = 下次真实重扫（force 绕过 1s dir
      // TTL；(mtimeMs,size) 因 append 变化致 meta 缓存 miss 重扫，反向读命中新值）。
      // 原「persistModelBinding 后 force:false 立即可见」随写点退役消失（sidecar 写的
      // 双层失效对 model 字段不再有可观察消费方）。
      appendFileSync(fp, JSON.stringify({ type: 'model_change', provider: 'provider', modelId: 'model1' }) + '\n', 'utf8')
      appendFileSync(fp, JSON.stringify({ type: 'thinking_level_change', thinkingLevel: 'medium' }) + '\n', 'utf8')

      sessions = scanPiSessions({ force: true })
      expect(sessions.length).toBe(1)
      expect(sessions[0].modelId).toBe('provider/model1')
      expect(sessions[0].thinkingLevel).toBe('medium')

      if (origDataDir !== undefined) {
        process.env.TAIJI_AGENT_DATA_DIR = origDataDir
      } else {
        delete process.env.TAIJI_AGENT_DATA_DIR
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
// [缓存治理 U7] 原 readModelBinding describe（M3a-M3d：sidecar 缺失/损坏/非法字段容错）
// 随读侧切 JSONL 反向读整块退役——断言对象（sidecar 内容驱动返回值）已不存在，等价语义
// （损坏行跳过 / 非法字段跳过 / 无模型信息 → undefined / sidecar 不再是读取来源）由
// src/infra/pi/__tests__/session-model-reverse-read.test.ts 权威覆盖。

describe('M4: purge 清单含 .model.json', () => {
  it('delete（scanned 分支）驱动 purgeSessionSidecars，.model.json 与其他 sidecar 后缀一并清理', async () => {
    const dir = makeTmpDir('model-purge-')
    try {
      const fp = join(dir, 'test.jsonl')
      writeFileSync(fp, '{"type":"session","id":"s1","cwd":"/tmp","timestamp":"2026-01-01"}\n')
      const suffixes = ['.meta.json', '.preset.json', '.project.json', '.handoff.json', '.agent.json', '.model.json']
      for (const suffix of suffixes) {
        writeFileSync(fp + suffix, '{}')
        expect(existsSync(fp + suffix)).toBe(true)
      }

      // 真实驱动 SessionLifecycle.delete（scanned 分支 → purgeSessionSidecars）：
      // trash 用 mock（主文件留原地，只验 sidecar unlink），其余 store 方法 mock。
      const { SessionLifecycle: LC } = await import('../session-lifecycle.js') as {
        SessionLifecycle: typeof SessionLifecycle
      }
      const svc = {
        findScannedSession: vi.fn(() => ({
          id: 's1', filePath: fp, cwd: dir, timestamp: new Date().toISOString(),
          name: 'test', outcome: null, lastModified: Date.now(), size: 100,
        })),
      } as unknown as ILifecycleSessionOps
      const sessionStore = {
        trash: vi.fn(async () => {}),
        // D5 整树软删通道（ISessionStore.trashDirectory）：本文件断言面 = sidecar 清理
        // 家族，树删 no-op 即可（落盘效果由 cascade 测试族真跑覆盖）。
        trashDirectory: vi.fn(async () => {}),
        invalidateMetaCache: vi.fn(),
        invalidateScanCache: vi.fn(),
        refreshAll: vi.fn(),
      } as unknown as ISessionStore
      const lifecycle = new LC(
        svc, {} as unknown as IProcessManager, {} as unknown as IConfigStore,
        sessionStore, {} as unknown as WorkspaceService,
        { adapterFactory: vi.fn(), getMessageBus: vi.fn(() => null), broadcastGlobal: vi.fn(), notifySessionComplete: vi.fn() } as unknown as ISessionRegisterDeps,
      )
      await lifecycle.delete('s1')

      // trash 被 mock → 主文件仍在原地；全部 sidecar 必须被真实 unlink。
      // 若 purgeSessionSidecars 清单漏掉 .model.json，此处 existsSync 断言变红。
      expect(existsSync(fp)).toBe(true)
      for (const suffix of suffixes) {
        expect(existsSync(fp + suffix)).toBe(false)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
});
// ======================================================================
// ← src/__tests__/session-fork-fields.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-fork-fields', () => {
describe('W1 fork 字段透传', () => {
  let dir: string

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'w1-fork-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })

  // ── U1：SessionSummary 含 4 个新可选字段 ─────────────────────────

  // [2026-09 测试舰队审查 r2-20] U1 运行时空绿占位断言已裁（类型契约由 tsc 承担）。

  // ── U2：parseSessionHeader 解析 parentSession + forkEntryId ──────────

  it('U2: parseSessionHeader 返回 header 中的 parentSession + forkEntryId', () => {
    const filePath = join(dir, 'forked.jsonl')
    writeFileSync(
      filePath,
      JSON.stringify({
        type: 'session',
        id: 'forked-1',
        cwd: '/test',
        timestamp: '2026-07-07T01:00:00.000Z',
        parentSession: '/path/to/parent.jsonl',
        forkEntryId: 'entry-123',
      }) + '\n',
    )
    const header = parseSessionHeader(filePath)
    expect(header).not.toBeNull()
    expect(header?.parentSession).toBe('/path/to/parent.jsonl')
    expect(header?.forkEntryId).toBe('entry-123')
  })

  // ── U3：persistHandoffSidecar 写 sidecar + extractHandedOff 读取（W11 迁移）──

  it('U3: persistHandoffSidecar 写 .handoff.json sidecar（JSONL 零写），extractHandedOff 读回目标 sessionId', () => {
    const filePath = join(dir, 'session.jsonl')
    const original = JSON.stringify({ type: 'session', id: 'src-1', cwd: '/test', timestamp: '2026-07-07T01:00:00.000Z' }) + '\n'
    writeFileSync(filePath, original)

    persistHandoffInfra(filePath, 'new-session-id')

    // sidecar 出现且内容正确（taiji 自有文件，不触碰 pi 的 JSONL）
    const sidecarPath = filePath + '.handoff.json'
    expect(existsSync(sidecarPath)).toBe(true)
    const marker = JSON.parse(readFileSync(sidecarPath, 'utf-8'))
    expect(marker.handedOffTo).toBe('new-session-id')
    expect(marker.type).toBe('handoff_marker')

    // JSONL 本体字节不变（绝对写规则：session JSONL 唯一写方是 pi）
    expect(readFileSync(filePath, 'utf-8')).toBe(original)

    // extractHandedOff 优先读 sidecar，返回被交接的目标 sessionId
    expect(extractHandedOffInfra(filePath)).toBe('new-session-id')
  })

  it('U3b: JSONL 不存在时跳过（规则 #6——绝不创建 sidecar，pi openSync("wx") 竞态防护）', () => {
    const filePath = join(dir, 'never-flushed.jsonl')
    expect(() => persistHandoffInfra(filePath, 'target-id')).not.toThrow()
    expect(existsSync(filePath + '.handoff.json')).toBe(false)
  })

  it('U3c: 存量旧 session 兼容——无 sidecar、JSONL 尾部含旧 handoff_marker entry 时 fallback 尾读', () => {
    const filePath = join(dir, 'legacy.jsonl')
    writeFileSync(
      filePath,
      [
        JSON.stringify({ type: 'session', id: 'src-2', cwd: '/test', timestamp: '2026-07-07T01:00:00.000Z' }),
        JSON.stringify({ type: 'handoff_marker', handedOffTo: 'legacy-target', timestamp: '2026-08-01T00:00:00.000Z' }),
      ].join('\n') + '\n',
    )
    // 无 sidecar → fallback 尾读旧 marker（W11 前写入的存量形态）
    expect(extractHandedOffInfra(filePath)).toBe('legacy-target')
  })

  it('U3d: sidecar 优先于旧 JSONL marker（两者并存时新值胜出）', () => {
    const filePath = join(dir, 'both.jsonl')
    writeFileSync(
      filePath,
      [
        JSON.stringify({ type: 'session', id: 'src-3', cwd: '/test', timestamp: '2026-07-07T01:00:00.000Z' }),
        JSON.stringify({ type: 'handoff_marker', handedOffTo: 'old-target', timestamp: '2026-08-01T00:00:00.000Z' }),
      ].join('\n') + '\n',
    )
    persistHandoffInfra(filePath, 'new-target')
    expect(extractHandedOffInfra(filePath)).toBe('new-target')
  })

  it('U3e: 无 sidecar 且无 marker → undefined（未交接）', () => {
    const filePath = join(dir, 'clean.jsonl')
    writeFileSync(
      filePath,
      JSON.stringify({ type: 'session', id: 'src-4', cwd: '/test', timestamp: '2026-07-07T01:00:00.000Z' }) + '\n',
    )
    expect(extractHandedOffInfra(filePath)).toBeUndefined()
  })

  it('U3f: 损坏 sidecar（handedOffTo 非字符串）→ fallthrough 尾读 JSONL 兜底', () => {
    const filePath = join(dir, 'corrupt.jsonl')
    writeFileSync(
      filePath,
      [
        JSON.stringify({ type: 'session', id: 'src-5', cwd: '/test', timestamp: '2026-07-07T01:00:00.000Z' }),
        JSON.stringify({ type: 'handoff_marker', handedOffTo: 'jsonl-target', timestamp: '2026-08-01T00:00:00.000Z' }),
      ].join('\n') + '\n',
    )
    writeFileSync(filePath + '.handoff.json', JSON.stringify({ handedOffTo: 123 }))
    expect(extractHandedOffInfra(filePath)).toBe('jsonl-target')
  })

  // ── U4：createForkedSessionFile 写入 forkEntryId 到 newHeader ───────

  it('U4: createForkedSessionFile 写入 forkEntryId 到新 session 的 header', async () => {
    const sourceFile = join(dir, 'source.jsonl')
    writeFileSync(
      sourceFile,
      [
        { type: 'session', version: 3, id: 'src-session-id', timestamp: '2026-07-07T01:00:00.000Z', cwd: '/test' },
        { type: 'message', id: 'u1', parentId: null, timestamp: '2026-07-07T01:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
        { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-07-07T01:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } },
      ].map((l) => JSON.stringify(l)).join('\n') + '\n',
    )

    // 传入 forkEntryId（fork 点的 pi entryId），期望新文件 header 记录该字段
    const { filePath } = await createForkedSessionFile(
      sourceFile,
      'a1',          // forkEntryId（截断点）
      true,          // includeFrom
      dir,           // targetDir
      'a1',          // forkEntryId 字段（写入新 header，供后续 merge 定位 fork 点）
    )

    const firstLine = readFileSync(filePath, 'utf-8').split('\n')[0]
    const header = JSON.parse(firstLine)
    expect(header.forkEntryId).toBe('a1')
  })

  // ── U15：fork 产物写入 encodeCwd 子目录（方案 B 布局对齐 pi）───────

  it('U15: createForkedSessionFile 产物写入 <targetDir>/<encodeCwd(header.cwd)>/ 子目录（与 import-service 写入形态对齐）', async () => {
    const sourceFile = join(dir, 'source-subdir.jsonl')
    writeFileSync(
      sourceFile,
      [
        { type: 'session', version: 3, id: 'src-subdir', timestamp: '2026-07-07T01:00:00.000Z', cwd: '/test' },
        { type: 'message', id: 'u1', parentId: null, timestamp: '2026-07-07T01:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
        { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-07-07T01:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] } },
      ].map((l) => JSON.stringify(l)).join('\n') + '\n',
    )

    const { filePath } = await createForkedSessionFile(sourceFile, 'a1', true, dir)

    // 产物落在 encodeCwd 子目录内——写平铺根会被 pi 原生 listAll（只枚举子目录）漏掉
    expect(dirname(filePath)).toBe(join(dir, encodeCwd('/test')))
    // 子目录由 mkdir(recursive) 自动创建（首个该 cwd 的 fork 产物不 ENOENT）
    expect(existsSync(filePath)).toBe(true)
    // 产物 header 完整可读（用户可见后果：fork session 合法落盘）
    const header = JSON.parse(readFileSync(filePath, 'utf-8').split('\n')[0])
    expect(header.type).toBe('session')
    expect(header.id).not.toBe('src-subdir')
  })

  // ── U5：parentSession fallback（源 session 未落盘时用源 sessionId）──

  it('U5: 源 session sessionFilePath 缺失时，parentSession fallback 到源 sessionId', async () => {
    // createForkedSessionFile 在源 header 已有 parentSession 时透传；
    // 若源 sessionFile 尚未落盘（sessionFilePath=undefined），forkSession/
    // initializeManagedSession 应把 parentSession 写成源 sessionId 而非 undefined。
    //
    // 本用例通过 createForkedSessionFile 的 parentSession fallback 参数覆盖：
    // 传入 fallbackParentId，期望新 header.parentSession 在源 header 无 parentSession 时
    // 取 fallbackParentId（源 sessionId），形成可追溯的父子链。
    const sourceFile = join(dir, 'source-noparent.jsonl')
    writeFileSync(
      sourceFile,
      [
        // 源 session header 无 parentSession（顶层 session，非 fork 产物）
        { type: 'session', version: 3, id: 'top-level-session', timestamp: '2026-07-07T01:00:00.000Z', cwd: '/test' },
        { type: 'message', id: 'u1', parentId: null, timestamp: '2026-07-07T01:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
      ].map((l) => JSON.stringify(l)).join('\n') + '\n',
    )

    const { filePath } = await createForkedSessionFile(
      sourceFile,
      'u1',
      true,
      dir,
      undefined,        // forkEntryId 字段（本用例不关心）
      'top-level-session', // fallbackParentId：源 session 尚未落盘时用源 sessionId
    )

    const firstLine = readFileSync(filePath, 'utf-8').split('\n')[0]
    const header = JSON.parse(firstLine)
    // fallback 生效：parentSession 不是源文件路径（源未落盘），而是源 sessionId
    expect(header.parentSession).toBe('top-level-session')
  })

  // ── U6：ScannedSessionMeta 两处定义字段对齐 ────────────────────────

  // [2026-09 测试舰队审查 r2-20] U6 运行时空绿占位断言已裁（类型契约由 tsc 承担）。
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-rename-fanout', () => {
describe('createSessionRenamedHandler（D4 扇出）', () => {
  it('TC1: 得名事件 → setLabelCache(sid, name) + notifySummaryUpsert 各一次，先写后发', () => {
    const deps = makeDeps()
    const handler = createSessionRenamedHandler(deps)

    handler('s1', '重构配置加载')

    expect(deps.setLabelCache).toHaveBeenCalledTimes(1)
    expect(deps.setLabelCache).toHaveBeenCalledWith('s1', '重构配置加载')
    expect(deps.notifySummaryUpsert).toHaveBeenCalledTimes(1)
    // 顺序契约：label 先落内存，upsert 后现算（toSummary 直读 session.label）
    expect(deps.setLabelCache.mock.invocationCallOrder[0])
      .toBeLessThan(deps.notifySummaryUpsert.mock.invocationCallOrder[0])
  })

  it('TC2: 清名事件（name undefined）→ label 回落 basename(cwd) 派生而非空串', () => {
    const deps = makeDeps('/tmp/feat-rename-session-mode')
    const handler = createSessionRenamedHandler(deps)

    handler('s1', undefined)

    expect(deps.getSessionCwd).toHaveBeenCalledWith('s1')
    expect(deps.setLabelCache).toHaveBeenCalledTimes(1)
    expect(deps.setLabelCache).toHaveBeenCalledWith('s1', 'feat-rename-session-mode')
    // 显式负断言（V9 回归钉）：不写空串
    expect(deps.setLabelCache.mock.calls[0][1]).not.toBe('')
    expect(deps.notifySummaryUpsert).toHaveBeenCalledTimes(1)
  })

  it('TC2b: 空串 name（≠ undefined）原样透传——回落只针对清名事件形态，不静默改写', () => {
    const deps = makeDeps()
    const handler = createSessionRenamedHandler(deps)

    handler('s1', '')

    // '' ?? basename(...) === ''：pi trim 归一后本不该出现，但若出现不做译码改写
    expect(deps.setLabelCache).toHaveBeenCalledWith('s1', '')
  })

  it('TC2c: cwd 缺失（session 已不在内存 Map）→ 不抛错（setLabelCache 侧自身 no-op）', () => {
    const deps = makeDeps()
    deps.getSessionCwd = vi.fn(() => undefined)
    const handler = createSessionRenamedHandler(deps)

    expect(() => handler('s-gone', undefined)).not.toThrow()
    expect(deps.notifySummaryUpsert).toHaveBeenCalledTimes(1)
  })
})
describe('session-renamed 接线（interpreter + handler，组合根 index.ts 同形态）', () => {
  it('TC3: session-renamed 事件 → onSessionRenamed 回调触发单会话 upsert', () => {
    const deps = makeDeps()
    const handler = createSessionRenamedHandler(deps)
    const sent: ServerMessage[] = []
    const interp = new EventInterpreter('s1', { send: (m) => { sent.push(m) }, onSessionRenamed: handler })

    interp.interpret([{ kind: 'session-renamed', name: 'agent 起的名字' }])

    expect(deps.setLabelCache).toHaveBeenCalledWith('s1', 'agent 起的名字')
    expect(deps.notifySummaryUpsert).toHaveBeenCalledTimes(1)
  })

  it('TC4 (P3 单测级): notifySummaryUpsert 抛错 → interpret 批次继续，后续事件照常处理', () => {
    const deps = makeDeps()
    deps.notifySummaryUpsert = vi.fn(() => { throw new Error('ws send exploded') })
    const handler = createSessionRenamedHandler(deps)
    const sent: ServerMessage[] = []
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const interp = new EventInterpreter('s1', { send: (m) => { sent.push(m) }, onSessionRenamed: handler })

      expect(() => interp.interpret([
        { kind: 'session-renamed', name: 'n' },
        { kind: 'message', message: { type: 'message.text_delta', payload: { sessionId: 's1', delta: 'x' } } },
      ])).not.toThrow()

      // 后续事件未被广播失败吞掉（W1 per-event 隔离：隔离日志留痕，批次继续）
      expect(sent.some((m) => m.type === 'message.text_delta')).toBe(true)
      expect(errorSpy).toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-scanner-sidebar-set', () => {
describe('W3 侧栏条目集合等价（验收项 10①：btw 不得出现且非 btw 会话必须在集合内）', () => {
  let dataDir: string
  let sessionsDir: string

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'w3-sidebar-set-'))
    process.env.TAIJI_AGENT_DATA_DIR = dataDir
    invalidateScanDirCache()
    sessionsDir = join(dataDir, 'agent', 'sessions')
  })

  afterEach(() => {
    delete process.env.TAIJI_AGENT_DATA_DIR
    invalidateScanDirCache()
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function makeScanner(active: SessionSummary[], activeFilePaths: Set<string>): SessionScanner {
    const svc: IScannerSessionOps = {
      getActiveSummaries: () => active,
      getActiveFilePaths: () => activeFilePaths,
    }
    const gitInfoReader = {
      readGitInfo: () => undefined,
      pruneStaleCache: () => {},
    } as unknown as IGitInfoReader
    return new SessionScanner(svc, new PiSessionStore(), gitInfoReader)
  }

  it('活跃 btw 线 + 磁盘主会话：集合 = 全部非 btw 会话（负面 + 正向合取）', () => {
    // 磁盘：两个主会话（冷会话）
    writeSessionFile(sessionsDir, 'proj-a', 'cold-1', '/work/a')
    writeSessionFile(sessionsDir, 'proj-b', 'cold-2', '/work/b')
    // 活跃：一条 btw 线（surface:'btw'）+ 一个主会话
    const btwLine: SessionSummary = {
      id: 'line-live', label: '线', cwd: '/work/a', status: 'active', lastActiveAt: 3,
      surface: 'btw',
    }
    const liveMain: SessionSummary = {
      id: 'live-main', label: '主', cwd: '/work/a', status: 'active', lastActiveAt: 2,
      surface: 'sidebar',
    }

    const groups = makeScanner([btwLine, liveMain], new Set()).listPersistedSessions()
    const ids = groups.flatMap((g) => g.sessions).map((s) => s.id).sort()

    // 集合等价：btw 线不得出现 **且** 全部非 btw 会话必须在集合内
    expect(ids).toEqual(['cold-1', 'cold-2', 'live-main'])
    expect(ids).not.toContain('line-live')
  })

  it('磁盘条目 surface 显式缺省 sidebar（漏缺省 = 冷会话整批从侧栏消失的失效形态）', () => {
    writeSessionFile(sessionsDir, 'proj-a', 'cold-only', '/work/a')

    const groups = makeScanner([], new Set()).listPersistedSessions()
    const all = groups.flatMap((g) => g.sessions)

    // 正向断言：冷会话必须在集合内（surface 缺省值正确才进得了 W5 的正向谓词）
    expect(all.map((s) => s.id)).toEqual(['cold-only'])
    expect(all[0].surface).toBe('sidebar')
  })

  it('btw 线独占列表（无其他会话）→ 集合为空但不 vacuously 通过（磁盘正向锚点兜底）', () => {
    // 无磁盘条目、活跃只有 btw 线 → 列表为空；同文件用磁盘锚点证明「空」是过滤结果
    // 而非集合口径失效（锚点在上一用例；此处断言空集合 + btw 侧 surface 透传）。
    const btwLine: SessionSummary = {
      id: 'only-line', label: '线', cwd: '/work/a', status: 'active', lastActiveAt: 3,
      surface: 'btw',
    }

    const groups = makeScanner([btwLine], new Set()).listPersistedSessions()

    expect(groups.flatMap((g) => g.sessions)).toHaveLength(0)
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-scanner-source', () => {
describe('SessionScanner W15 磁盘占位值来源标记', () => {
  let dataDir: string
  let sessionsDir: string

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'w15-scanner-'))
    process.env.TAIJI_AGENT_DATA_DIR = dataDir
    // 目录列举 TTL 缓存跨测试隔离（缓存键含 dir，但显式重置防同 dir 内旧窗口泄漏）
    invalidateScanDirCache()
    sessionsDir = join(dataDir, 'agent', 'sessions')
  })

  afterEach(() => {
    delete process.env.TAIJI_AGENT_DATA_DIR
    invalidateScanDirCache()
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** 窄 mock：结构性满足 scanner 窄接口（2 方法 = 消费方实际用到的全部，S2 ISP 化无强转）。 */
  function makeScanner(active: SessionSummary[], activeFilePaths: Set<string>): SessionScanner {
    const svc: IScannerSessionOps = {
      getActiveSummaries: () => active,
      getActiveFilePaths: () => activeFilePaths,
    }
    const gitInfoReader = {
      readGitInfo: () => undefined,
      pruneStaleCache: () => {},
    } as unknown as IGitInfoReader
    return new SessionScanner(svc, new PiSessionStore(), gitInfoReader)
  }

  it('扫描条目带 source:"scan" 标记 + surface 显式缺省 "sidebar"（W3 磁盘条目缺省）', () => {
    writeSessionFile_m2(sessionsDir, 'proj-a', 'sess-1', '/work/a')

    const groups = makeScanner([], new Set()).listPersistedSessions()

    expect(groups).toHaveLength(1)
    const scanned = groups[0].sessions[0]
    expect(scanned.id).toBe('sess-1')
    // 来源标记：'scan' = 磁盘扫描条目（owner 来源不标）
    expect(scanned.source).toBe('scan')
    // W3 surface 落地：磁盘条目显式缺省 'sidebar'（W5 正向谓词 surface === 'sidebar' 的
    // 取数来源；undefined 会让全部冷会话从侧栏消失）
    expect(scanned.surface).toBe('sidebar')
    // W3 三状态字段删除：扫描条目不再携带 modelId/thinkingLevel/tokenCount
    expect(scanned).not.toHaveProperty('modelId')
    expect(scanned).not.toHaveProperty('thinkingLevel')
    expect(scanned).not.toHaveProperty('tokenCount')
  })

  it('活跃实例条目不标 source（缺省 = owner 权威，D1b 正常覆盖路径）', () => {
    writeSessionFile_m2(sessionsDir, 'proj-a', 'sess-1', '/work/a')
    const active: SessionSummary = {
      id: 'sess-live',
      label: '活跃',
      cwd: '/work/a',
      status: 'idle',
      lastActiveAt: 1,
      // W3：活跃条目透传注册表 surface（buildSessionSummary 透传；registerSession 缺省 'sidebar'）
      surface: 'sidebar',
    }

    const groups = makeScanner([active], new Set()).listPersistedSessions()

    const all = groups.flatMap((g) => g.sessions)
    const live = all.find((s) => s.id === 'sess-live')
    expect(live?.source).toBeUndefined()
    expect(live?.surface).toBe('sidebar')
    const scanned = all.find((s) => s.id === 'sess-1')
    expect(scanned?.source).toBe('scan')
    expect(scanned?.surface).toBe('sidebar')
  })

  it('回归：扫描全量条目数与 sessions 目录 .jsonl 文件数一致（不丢条目；活跃 filePath 去重）', () => {
    writeSessionFile_m2(sessionsDir, 'proj-a', 'f1', '/work/a')
    writeSessionFile_m2(sessionsDir, 'proj-a', 'f2', '/work/a')
    writeSessionFile_m2(sessionsDir, 'proj-b', 'f3', '/work/b')
    writeSessionFile_m2(sessionsDir, 'proj-b', 'f4', '/work/b')
    writeSessionFile_m2(sessionsDir, 'proj-b', 'f5', '/work/b')
    // f5 同文件被活跃实例持有 → 持久化副本去重，活跃真值版本进列表
    const livePath = writeSessionFile_m2(sessionsDir, 'proj-c', 'f6', '/work/c')
    const active: SessionSummary = {
      id: 'f6',
      label: '活跃 f6',
      cwd: '/work/c',
      status: 'active',
      lastActiveAt: 2,
      surface: 'sidebar',
      sessionFile: livePath,
    }

    const groups = makeScanner([active], new Set([livePath])).listPersistedSessions()
    const all = groups.flatMap((g) => g.sessions)

    // 目录 6 个文件；f6 活跃去重后总条目数 = 5 个扫描 + 1 个活跃（不重复计入）
    expect(all).toHaveLength(6)
    expect(all.filter((s) => s.source === 'scan')).toHaveLength(5)
    // 活跃去重的 f6 走实例版本（owner 来源不标 source；surface 透传注册表值）
    const f6 = all.find((s) => s.id === 'f6')
    expect(f6?.surface).toBe('sidebar')
    expect(f6?.source).toBeUndefined()
  })

  // ── W1 F1 修复：.tmp-migrate- 崩溃残留按文件名排除 ─────────────────
  // restore-time 归一化（normalizeSessionFileInPlace）在写临时名与 rename 之间崩溃时，
  // sessions 目录残留 <原名>.tmp-migrate-<ts>.jsonl。scanner 按内容（首行 header）识别
  // session 不按文件名——残留内容是合法 session（同 sessionId），不过滤会产生同 id
  // 双条目且残留 mtime 更新排序在前，findScannedSession 命中残留 → restore 附着错位
  // 文件（verifier F1 实锤探针场景）。isScannableSessionFile 把排除变成机制保证。
  it('W1 F1: .tmp-migrate- 崩溃残留不进扫描列表，findScannedSession 数据源不命中（同 sessionId 唯一指向原文件）', () => {
    // 原文件（cwd 子目录形态）
    const origPath = writeSessionFile_m2(sessionsDir, 'proj-a', 'sess-dup', '/work/a')
    // 残留 1（子目录内）：内容为合法 session 且同 sessionId——模拟 write 完成、rename 前崩溃
    //（残留写入晚于原文件 → mtime 更新，未过滤时排序在前，正是 verifier 探针命中的形态）
    const leftoverSub = join(sessionsDir, 'proj-a', 'sess-dup.jsonl.tmp-migrate-1755561600000.jsonl')
    writeFileSync(
      leftoverSub,
      JSON.stringify({ type: 'session', id: 'sess-dup', cwd: '/work/a', timestamp: '2026-08-19T00:00:01Z' }) + '\n',
      'utf-8',
    )
    // 残留 2（sessions 目录顶层）：覆盖顶层 .jsonl 枚举分支
    const leftoverTop = join(sessionsDir, 'top.jsonl.tmp-migrate-1755561600999.jsonl')
    writeFileSync(
      leftoverTop,
      JSON.stringify({ type: 'session', id: 'sess-top-leftover', cwd: '/work/a', timestamp: '2026-08-19T00:00:02Z' }) + '\n',
      'utf-8',
    )

    // 列表侧：残留不进扫描列表，sess-dup 唯一且指向原文件
    const groups = makeScanner([], new Set()).listPersistedSessions()
    const all = groups.flatMap((g) => g.sessions)
    expect(all.find((s) => s.sessionFile === leftoverSub)).toBeUndefined()
    expect(all.find((s) => s.sessionFile === leftoverTop)).toBeUndefined()
    expect(all.find((s) => s.sessionFile === origPath)).toBeDefined()
    const dupEntries = all.filter((s) => s.id === 'sess-dup')
    expect(dupEntries).toHaveLength(1)
    expect(dupEntries[0].sessionFile).toBe(origPath)

    // findScannedSession 数据源侧（其实现 = sessionStore.scanSessions({force}).find，
    // session-service.ts:1189）：数组不含残留路径 → 按 id 查找只命中原文件
    const scanned = new PiSessionStore().scanSessions({ force: true })
    expect(scanned.find(s => s.filePath === leftoverSub)).toBeUndefined()
    expect(scanned.find(s => s.filePath === leftoverTop)).toBeUndefined()
    const found = scanned.find(s => s.id === 'sess-dup')
    expect(found?.filePath).toBe(origPath)
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-message-handler-subscribe', () => {
describe('SessionMessageHandler —— session.subscribe gap 判定（D5-3/R-03）', () => {
  // TC1: R-03 探针——state+stream 混合 session 正常订阅不误报 gap
  it('TC1: mixed session (4 state topics + 3 stream) — gap=false, stream-only snapshot, complete stateSnapshot', async () => {
    const bus = new MessageBus()
    const sid = 's1'
    bus.publish(sid, pushMsg('session.commands', { sessionId: sid, commands: [] })) // seq 1 state
    bus.publish(sid, pushMsg('message.message_start', { sessionId: sid, n: 1 })) // seq 2 stream
    bus.publish(sid, pushMsg('context.update', { sessionId: sid, usagePercent: 50 })) // seq 3 state
    bus.publish(sid, pushMsg('message.tool_call_start', { sessionId: sid, n: 2 })) // seq 4 stream
    bus.publish(sid, pushMsg('session.subagents', { sessionId: sid, subagents: [] })) // seq 5 state
    bus.publish(sid, pushMsg('message.complete', { sessionId: sid, n: 3 })) // seq 6 stream
    bus.publish(sid, pushMsg('session.state_changed', { sessionId: sid, modelId: 'm1' })) // seq 7 state
    bus.publish(sid, pushMsg('session.state_changed', { sessionId: sid, modelId: 'm1' })) // seq 8 state

    const { cap, handler } = makeHandler({ messageBus: bus })
    await handler.handleSessionMessage(msg('session.subscribe', { sessionId: sid }), WS)

    expect(cap.errors).toHaveLength(0)
    expect(cap.replies).toHaveLength(1)
    const reply = cap.replies[0]
    expect(reply.type).toBe('session.subscribe')
    const { snapshot, stateSnapshot, lastSeq, gap } = reply.payload as {
      snapshot: ServerMessage[]
      stateSnapshot: ServerMessage[]
      lastSeq: number
      gap: boolean
    }
    // 旧死 gauge（seqCounter > ring.length = 8 > 3 恒真）会误报；R-03 后 gap 只在
    // fromSeq 早于 ring 最旧 seq 时为 true——本用例无 fromSeq，恒 false。
    expect(gap).toBe(false)
    // snapshot 只含 stream 类（state 不入 ring），按 seq 顺序
    expect(snapshot.map((m) => m.seq)).toEqual([2, 4, 6])
    // stateSnapshot 是 4 个 state topic 的 last-value（同 topic 多次 publish 只留最新一帧）
    expect(stateSnapshot).toHaveLength(4)
    expect(stateSnapshot.map((m) => m.type).sort()).toEqual([
      'context.update',
      'session.commands',
      'session.state_changed',
      'session.subagents',
    ])
    const stateChangedFrames = stateSnapshot.filter((m) => m.type === 'session.state_changed')
    expect(stateChangedFrames).toHaveLength(1)
    expect(stateChangedFrames[0]!.seq).toBe(8)
    expect(lastSeq).toBe(8)
  })

  // TC2: ring 溢出 + fromSeq 早于最旧 seq → gap=true，snapshot 全量不过滤
  it('TC2: ring overflow (cap 3, 4 stream) + fromSeq=1 → gap=true with full snapshot (no incremental filter)', async () => {
    const bus = new MessageBus(3)
    const sid = 's1'
    for (let i = 1; i <= 4; i++) {
      bus.publish(sid, pushMsg('message.status', { sessionId: sid, n: i })) // seq 1..4，seq1 被覆盖淘汰
    }

    const { cap, handler } = makeHandler({ messageBus: bus })
    await handler.handleSessionMessage(
      msg('session.subscribe', { sessionId: sid, fromSeq: 1 }),
      WS,
    )

    expect(cap.errors).toHaveLength(0)
    const reply = cap.replies[0].payload as {
      snapshot: ServerMessage[]
      lastSeq: number
      gap: boolean
    }
    // fromSeq=1 < ring 最旧 seq=2 → 溢出缺口，gap=true
    expect(reply.gap).toBe(true)
    // 全量回放路径：snapshot 未被 fromSeq 过滤（renderer 拿全量后自行全量重新拉取）
    expect(reply.snapshot.map((m) => m.seq)).toEqual([2, 3, 4])
    expect(reply.lastSeq).toBe(4)
  })

  // TC3: fromSeq 落在 ring 覆盖范围内 → gap=false，增量过滤
  it('TC3: fromSeq within ring coverage → gap=false with incremental snapshot (seq > fromSeq)', async () => {
    const bus = new MessageBus(3)
    const sid = 's1'
    for (let i = 1; i <= 4; i++) {
      bus.publish(sid, pushMsg('message.status', { sessionId: sid, n: i }))
    }

    const { cap, handler } = makeHandler({ messageBus: bus })
    await handler.handleSessionMessage(
      msg('session.subscribe', { sessionId: sid, fromSeq: 2 }),
      WS,
    )

    expect(cap.errors).toHaveLength(0)
    const reply = cap.replies[0].payload as {
      snapshot: ServerMessage[]
      gap: boolean
    }
    // fromSeq=2 等于 ring 最旧 seq → 无缺口，增量模式
    expect(reply.gap).toBe(false)
    expect(reply.snapshot.map((m) => m.seq)).toEqual([3, 4])
  })

  // TC4: messageBus 未注入 → sendError('subscribe_unsupported')
  it('TC4: messageBus not injected → sendError(subscribe_unsupported)', async () => {
    const { cap, handler } = makeHandler({ messageBus: undefined })
    await handler.handleSessionMessage(
      msg('session.subscribe', { sessionId: 's1' }),
      WS,
    )
    expect(cap.replies).toHaveLength(0)
    expect(cap.errors).toHaveLength(1)
    expect(cap.errors[0].code).toBe('subscribe_unsupported')
  })
})
});
});

// ======================================================================
// ← session-service-engine-bundle.test.ts
// ======================================================================

const PREV_DATA_DIR = process.env['TAIJI_AGENT_DATA_DIR']


let tmpDataRoot: string


let zcodeRealPath: string


let zcodeCopyPath: string


interface RecordsExtOverride {  // oe-exempt:20261027:test:
  discoverEngines?: () => string[]
  zcodeModelListPaths?: { realProviderConfigPath: string; syncedCopyPath: string; builtinCatalogPath?: string }
}


function makeRecords(extOverride?: RecordsExtOverride): SessionRecords {
  return new SessionRecords({
    pm: {} as never,
    sessionStore: { scanSessions: vi.fn(() => []) } as never,
    hasSession: () => false,
    getMessageBus: () => null,
    // [W8] getExtensionPaths 死键已随 deps 面删除（W4 登记的保留期结束）
    // D5：zcode 模型清单派生源指向 tmp（隔离真实 ~/.zcode/v2/provider_config.json 与
    // 内建目录 account 直通枚举——[engine-ref-translation D3] 副本注入缺省项）
    zcodeModelListPaths: {
      realProviderConfigPath: zcodeRealPath,
      syncedCopyPath: zcodeCopyPath,
      builtinCatalogPath: path.join(tmpDataRoot, 'absent-builtin-catalog.json'),
    },
    ...extOverride,
  })
}


function writeJson(rel: string, v: unknown): void {
  const p = path.join(tmpDataRoot, 'agent/subagents', rel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, JSON.stringify(v, null, 2))
}


function readConfigJson(): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(tmpDataRoot, 'agent/subagents/config.json'), 'utf8'),
  ) as Record<string, unknown>
}


function configPath(): string {
  return path.join(tmpDataRoot, 'agent/subagents/config.json')
}


/** provider_config.json 个人条目 fixture（对齐 u1 测试的写盘形态）。 */
function writeProviderConfig(
  absPath: string,
  rules: ReadonlyArray<{ providerId: string; models: string[]; apiKey?: string; providerName?: string }>,
): void {
  fs.mkdirSync(path.dirname(absPath), { recursive: true })
  fs.writeFileSync(
    absPath,
    JSON.stringify(
      {
        config: {
          providerConfigRules: {
            providerRules: rules.map((r) => ({
              providerId: r.providerId,
              ...(r.providerName !== undefined ? { providerName: r.providerName } : {}),
              config: {
                access: { apiKey: r.apiKey ?? 'sk-test' },
                modelOrder: r.models,
              },
            })),
          },
        },
      },
      null,
      2,
    ),
  )
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-service-engine-bundle', () => {
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-service-engine-config', () => {
beforeEach(() => {
  tmpDataRoot = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'engine-config-'))
  zcodeRealPath = path.join(tmpDataRoot, 'zcode-home', 'v2', 'provider_config.json')
  zcodeCopyPath = path.join(tmpDataRoot, 'agent', 'engines', 'zcode', 'pi-synced-provider-config.json')
  process.env['TAIJI_AGENT_DATA_DIR'] = tmpDataRoot
})
afterEach(() => {
  if (PREV_DATA_DIR === undefined) delete process.env['TAIJI_AGENT_DATA_DIR']
  else process.env['TAIJI_AGENT_DATA_DIR'] = PREV_DATA_DIR
  fs.rmSync(tmpDataRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('getSubagentEngineConfig', () => {
  it('engines.json + config.json 合成视图', async () => {
    writeJson('engines.json', { v: 1, engines: ['pi', 'zcode'], updatedAt: 1 })
    writeJson('config.json', { version: 1, maxConcurrent: 6, defaultEngine: 'zcode' })
    const view = await makeRecords().getSubagentEngineConfig()
    // D5 扩展键恒带：无派生源时 zcode 清单空表、无偏好时空对象
    expect(view).toEqual({
      engines: ['pi', 'zcode'],
      defaultEngine: 'zcode',
      engineModels: { zcode: [] },
      engineDefaults: {},
    })
  })

  it('[W4] engines.json 缺失/损坏 → runtime 自身发现回退（deps.discoverEngines 注入点）', async () => {
    writeJson('config.json', { version: 1, maxConcurrent: 6 })
    // 回退源 = runtime 自身发现结果（§3.4 派生视图表「冷启动回退源单源化」）
    const discovered = await makeRecords({ discoverEngines: () => ['zcode', 'foo'] }).getSubagentEngineConfig()
    expect(discovered).toEqual({ engines: ['zcode', 'foo'], defaultEngine: 'pi', engineModels: { zcode: [] }, engineDefaults: {} })
    // engines.json 损坏同走发现回退
    writeJson('engines.json', '{ torn')
    const torn = await makeRecords({ discoverEngines: () => ['zcode'] }).getSubagentEngineConfig()
    expect(torn).toEqual({ engines: ['zcode'], defaultEngine: 'pi', engineModels: { zcode: [] }, engineDefaults: {} })
  })

  it('[W4] 零命中 → 空清单（无静态 JSON 兜底）', async () => {
    // 静态声明兜底已删：零命中返回空清单（静态声明列出的 id 无 bin 可执行，
    // 「能选不能跑」与「不可用引擎不进清单」派生视图规则冲突，§3.4 派生视图表）
    writeJson('config.json', { version: 1, maxConcurrent: 6 })
    const svc = makeRecords({ discoverEngines: () => [] })
    await expect(svc.getSubagentEngineConfig()).resolves.toEqual({
      engines: [],
      defaultEngine: 'pi',
      engineModels: { zcode: [] },
      engineDefaults: {},
    })
  })

  it('[W4] 发现回退失败 → 空清单（不阻塞配置视图）；defaultEngine 仍独立读 config.json', async () => {
    const svc = makeRecords({
      discoverEngines: () => {
        throw new Error('discovery exploded')
      },
    })
    writeJson('config.json', { version: 1, defaultEngine: 'zcode' })
    await expect(svc.getSubagentEngineConfig()).resolves.toEqual({
      engines: [],
      defaultEngine: 'zcode',
      engineModels: { zcode: [] },
      engineDefaults: {},
    })
  })

  it('[D5] engineModels：真实 ∪ 副本 id 级聚合（真实优先）+ name 派生', async () => {
    writeJson('engines.json', { v: 1, engines: ['pi', 'zcode'], updatedAt: 1 })
    // 真实源同名条目（stepfun）必须胜出——副本 stepfun 的 step-stale 不进清单
    writeProviderConfig(zcodeRealPath, [
      { providerId: 'stepfun', models: ['step-1v'], providerName: 'StepFun' },
      { providerId: 'nokey', models: ['dead'], apiKey: '' },
    ])
    writeProviderConfig(zcodeCopyPath, [
      { providerId: 'stepfun', models: ['step-stale'] },
      { providerId: 'openrouter', models: ['m1', 'm2'] },
    ])
    const view = await makeRecords().getSubagentEngineConfig()
    expect(view.engineModels).toEqual({
      zcode: [
        { id: 'stepfun/step-1v', name: 'StepFun · step-1v' },
        { id: 'openrouter/m1' },
        { id: 'openrouter/m2' },
      ],
    })
  })

  it('[D5] engineModels：双源回落——真实源缺失时副本派生照常（纯 pi provider 用户形态）', async () => {
    writeJson('engines.json', { v: 1, engines: ['pi', 'zcode'], updatedAt: 1 })
    writeProviderConfig(zcodeCopyPath, [{ providerId: 'openrouter', models: ['m1'] }])
    const view = await makeRecords().getSubagentEngineConfig()
    expect(view.engineModels).toEqual({ zcode: [{ id: 'openrouter/m1' }] })
  })

  it('[D5] engineDefaults：读取经 u5 sanitize——手编脏条目剔除不连坐合法偏好', async () => {
    writeJson('engines.json', { v: 1, engines: ['pi', 'zcode'], updatedAt: 1 })
    writeJson('config.json', {
      version: 1,
      engineDefaults: { zcode: 'stepfun/step-1v', pi: '', bad: 42, '  ': 'x/y' },
    })
    const view = await makeRecords().getSubagentEngineConfig()
    expect(view.engineDefaults).toEqual({ zcode: 'stepfun/step-1v' })
  })

  it('[D5] config.json 缺失 → defaultEngine pi + engineDefaults 空表（absent 态）', async () => {
    const view = await makeRecords({ discoverEngines: () => ['pi'] }).getSubagentEngineConfig()
    expect(view).toEqual({ engines: ['pi'], defaultEngine: 'pi', engineModels: { zcode: [] }, engineDefaults: {} })
  })
})
describe('setSubagentDefaultEngine', () => {
  it('合法引擎：读改写 config.json（保留其他字段）+ 原子写', async () => {
    writeJson('engines.json', { v: 1, engines: ['pi', 'zcode'], updatedAt: 1 })
    writeJson('config.json', { version: 1, maxConcurrent: 3, futureKey: { keep: true } })
    const svc = makeRecords()
    await svc.setSubagentDefaultEngine('zcode')
    const conf = readConfigJson()
    expect(conf['defaultEngine']).toBe('zcode')
    expect(conf['maxConcurrent']).toBe(3)
    expect(conf['futureKey']).toEqual({ keep: true }) // 未知键原样保留（向前兼容）
    // 读回视图一致
    expect(await svc.getSubagentEngineConfig()).toEqual({
      engines: ['pi', 'zcode'],
      defaultEngine: 'zcode',
      engineModels: { zcode: [] },
      engineDefaults: {},
    })
  })

  it('未知引擎 → throw（防写坏配置）', async () => {
    writeJson('engines.json', { v: 1, engines: ['pi'], updatedAt: 1 })
    await expect(makeRecords().setSubagentDefaultEngine('ghost')).rejects.toThrow(/unknown subagent engine/)
  })

  it('值未变 → 幂等零写（mtime 不动）', async () => {
    writeJson('engines.json', { v: 1, engines: ['pi', 'zcode'], updatedAt: 1 })
    writeJson('config.json', { version: 1, maxConcurrent: 6, defaultEngine: 'zcode' })
    const p = configPath()
    const statBefore = fs.statSync(p)
    await makeRecords().setSubagentDefaultEngine('zcode')
    expect(fs.statSync(p).mtimeMs).toBe(statBefore.mtimeMs)
  })

  it('RMW 持跨进程锁：他方持同锁期间写入 fail-fast（ELOCKED），锁释放后重试成功且其他字段不被覆盖回滚', async () => {
    // review round1 MUST_FIX：config.json 是多写方共享文件（runtime RMW / agent bash /
    // 用户手编），RMW 必须持 withFileLockSync（lockfile = <config.json>.lock）。
    // 锁冲突 fail-fast：断言语义 = 他方持锁 → 立即 ELOCKED 且零写入（无重试无等待）。
    writeJson('engines.json', { v: 1, engines: ['pi', 'zcode'], updatedAt: 1 })
    writeJson('config.json', { version: 1, maxConcurrent: 5, futureKey: { keep: true } })
    const p = configPath()
    // 他方（遵守锁协议的另一写方）持同一把锁
    const release = lockfile.lockSync(p, { realpath: false })
    const pending = makeRecords().setSubagentDefaultEngine('zcode')
    await expect(pending).rejects.toThrow(/写锁获取失败：锁被占用.*恢复指引：稍后重试/)
    // 锁竞争失败零写入（不是降级无锁写）：defaultEngine 未落盘，其他字段原样
    const confDuring = JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, unknown>
    expect(confDuring['defaultEngine']).toBeUndefined()
    expect(confDuring['maxConcurrent']).toBe(5)
    release()
    // 锁释放后重试成功：defaultEngine 写入，未知键 / maxConcurrent 不被 RMW 覆盖回滚
    await makeRecords().setSubagentDefaultEngine('zcode')
    const confAfter = JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, unknown>
    expect(confAfter['defaultEngine']).toBe('zcode')
    expect(confAfter['maxConcurrent']).toBe(5)
    expect(confAfter['futureKey']).toEqual({ keep: true })
  })
})
describe('[D5] setSubagentEngineDefaultModel', () => {
  it('合法 ref（真实源派生）：写入 engineDefaults，保留其他字段（defaultEngine/未知键）', async () => {
    writeJson('engines.json', { v: 1, engines: ['pi', 'zcode'], updatedAt: 1 })
    writeJson('config.json', { version: 1, maxConcurrent: 3, defaultEngine: 'zcode', futureKey: { keep: true } })
    writeProviderConfig(zcodeRealPath, [{ providerId: 'stepfun', models: ['step-1v', 'step-2'] }])
    const svc = makeRecords()
    await svc.setSubagentEngineDefaultModel('zcode', 'stepfun/step-1v')
    const conf = readConfigJson()
    expect(conf['engineDefaults']).toEqual({ zcode: 'stepfun/step-1v' })
    expect(conf['maxConcurrent']).toBe(3)
    expect(conf['defaultEngine']).toBe('zcode')
    expect(conf['futureKey']).toEqual({ keep: true })
    // 读回视图一致（reply engineDefaults 反映写入值）
    expect((await svc.getSubagentEngineConfig()).engineDefaults).toEqual({ zcode: 'stepfun/step-1v' })
  })

  it('合法 ref（副本派生）：双源回落下副本条目可写入（纯 pi provider 用户形态）', async () => {
    writeJson('engines.json', { v: 1, engines: ['pi', 'zcode'], updatedAt: 1 })
    writeJson('config.json', { version: 1 })
    writeProviderConfig(zcodeCopyPath, [{ providerId: 'openrouter', models: ['m1'] }])
    await makeRecords().setSubagentEngineDefaultModel('zcode', 'openrouter/m1')
    expect(readConfigJson()['engineDefaults']).toEqual({ zcode: 'openrouter/m1' })
  })

  it('非法 ref → throw（带 taiji settings 恢复指引），config.json 不落脏值', async () => {
    writeJson('engines.json', { v: 1, engines: ['pi', 'zcode'], updatedAt: 1 })
    writeJson('config.json', { version: 1, maxConcurrent: 5 })
    writeProviderConfig(zcodeRealPath, [{ providerId: 'stepfun', models: ['step-1v'] }])
    await expect(
      makeRecords().setSubagentEngineDefaultModel('zcode', 'ghost/model'),
    ).rejects.toThrow(/unknown model 'ghost\/model' for engine 'zcode'.*taiji settings/)
    // 拒绝后 config.json 原样（无 engineDefaults 键，其他字段不被动）
    const conf = readConfigJson()
    expect(conf['engineDefaults']).toBeUndefined()
    expect(conf['maxConcurrent']).toBe(5)
  })

  it('无清单引擎（pi）→ throw（per-engine 默认模型仅覆盖有清单的引擎）', async () => {
    writeJson('engines.json', { v: 1, engines: ['pi', 'zcode'], updatedAt: 1 })
    writeJson('config.json', { version: 1 })
    writeProviderConfig(zcodeRealPath, [{ providerId: 'stepfun', models: ['step-1v'] }])
    await expect(
      makeRecords().setSubagentEngineDefaultModel('pi', 'stepfun/step-1v'),
    ).rejects.toThrow(/no selectable model list/)
    expect(readConfigJson()['engineDefaults']).toBeUndefined()
  })

  it('既有偏好脏条目经 sanitize 剔除（不连坐合法偏好），合法既有条目保留', async () => {
    writeJson('engines.json', { v: 1, engines: ['pi', 'zcode'], updatedAt: 1 })
    writeJson('config.json', {
      version: 1,
      engineDefaults: { pi: '', bad: 42 },
    })
    writeProviderConfig(zcodeRealPath, [{ providerId: 'stepfun', models: ['step-1v'] }])
    await makeRecords().setSubagentEngineDefaultModel('zcode', 'stepfun/step-1v')
    expect(readConfigJson()['engineDefaults']).toEqual({ zcode: 'stepfun/step-1v' })
  })

  it('值未变 → 幂等零写（mtime 不动）', async () => {
    writeJson('engines.json', { v: 1, engines: ['pi', 'zcode'], updatedAt: 1 })
    writeJson('config.json', { version: 1, engineDefaults: { zcode: 'stepfun/step-1v' } })
    writeProviderConfig(zcodeRealPath, [{ providerId: 'stepfun', models: ['step-1v'] }])
    const p = configPath()
    const statBefore = fs.statSync(p)
    await makeRecords().setSubagentEngineDefaultModel('zcode', 'stepfun/step-1v')
    expect(fs.statSync(p).mtimeMs).toBe(statBefore.mtimeMs)
  })

  it('RMW 持跨进程锁（与 setSubagentDefaultEngine 同锁）：他方持锁期间 fail-fast（ELOCKED）零写入，释放后重试成功', async () => {
    // 同上一锁用例：锁冲突 fail-fast，断言对象是「他方持锁 → 立即 ELOCKED 零写入」
    writeJson('engines.json', { v: 1, engines: ['pi', 'zcode'], updatedAt: 1 })
    writeJson('config.json', { version: 1, maxConcurrent: 5 })
    writeProviderConfig(zcodeRealPath, [{ providerId: 'stepfun', models: ['step-1v'] }])
    const p = configPath()
    const release = lockfile.lockSync(p, { realpath: false })
    const pending = makeRecords().setSubagentEngineDefaultModel('zcode', 'stepfun/step-1v')
    await expect(pending).rejects.toThrow(/写锁获取失败：锁被占用.*恢复指引：稍后重试/)
    // 锁竞争失败零写入：engineDefaults 未落盘，其他字段原样
    const confDuring = JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, unknown>
    expect(confDuring['engineDefaults']).toBeUndefined()
    expect(confDuring['maxConcurrent']).toBe(5)
    release()
    await makeRecords().setSubagentEngineDefaultModel('zcode', 'stepfun/step-1v')
    const confAfter = JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, unknown>
    expect(confAfter['engineDefaults']).toEqual({ zcode: 'stepfun/step-1v' })
    expect(confAfter['maxConcurrent']).toBe(5)
  })

  it('坏 JSON config.json（parse 抛错 / 非对象形态）→ 新建最小配置（与 setSubagentDefaultEngine 同款取舍）', async () => {
    writeJson('engines.json', { v: 1, engines: ['pi', 'zcode'], updatedAt: 1 })
    writeProviderConfig(zcodeRealPath, [{ providerId: 'stepfun', models: ['step-1v'] }])
    // 形态一：真坏 JSON 文本（JSON.parse 抛错）
    const p = configPath()
    fs.mkdirSync(path.dirname(p), { recursive: true })
    fs.writeFileSync(p, '{ torn')
    await makeRecords().setSubagentEngineDefaultModel('zcode', 'stepfun/step-1v')
    expect(readConfigJson()['engineDefaults']).toEqual({ zcode: 'stepfun/step-1v' })
    // 形态二：合法 JSON 但非对象（parse 成功、属性赋值会炸的形态）——归 {} 新建基底
    fs.writeFileSync(p, '"a scalar string"')
    await makeRecords().setSubagentEngineDefaultModel('zcode', 'stepfun/step-1v')
    expect(readConfigJson()['engineDefaults']).toEqual({ zcode: 'stepfun/step-1v' })
  })
})
});
// ======================================================================
// ← src/__tests__/session-service-ensure-active.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-service-ensure-active', () => {
describe('session-service-ensure-active', () => {
/**
 * ensureActive exited 防御 + 恢复窗口注册态测试（fix-respawn-pi Wave 2 + switch-race-window）。
 *
 * 锁定语义：
 * - 快路径前提 = 完整注册态（client 存活 + sessions Map 条目在）[switch-race-window]：
 *   恢复窗口内（spawn 已登记 client、registerSession 未落 Map）直返半成品 client 会让
 *   调用方随后的 getSummary 等派生读点落空（「切换失败但实际能进」竞态根因）——条目缺失
 *   一律经 ensureRestored join 在途恢复或走内核自愈，不直返；
 * - 死 client（exited=true，processes Map 竞态残留）视同无 client 走 restore 内核，
 *   返回 restore 后的新活 client（纵深防御——上游清理竞态时消费端不把死 client 交给 prompt）；
 * - 并发 restore join（crash-resilience D7-③，u8 改造）：同 sessionId 的并发 ensureActive
 *   等待同一 in-flight restore Promise（不报错不双跑，只 restore 一次）——[HISTORICAL]
 *   原为第二个调用被 already being restored 拒绝（throw），随 D7-③ 改造同步更新；
 * - restoreSession 找不到持久化 session 时错误文案含恢复指引「请新建会话」（§6.9/§7.3，
 *   白盒表「SESSION_NOT_FOUND 恢复指引文案」断言项）。
 *
 * restore 内核 mock 策略 [switch-race-window]：恢复执行内核 = RespawnDeps.restore 直连
 * lifecycle.restoreSession（facade.restoreSession 只是 join 包装）——门控恢复执行须 spy
 * lifecycle（spyRestoreKernel helper，private 字段经类型收窄访问）；spy facade 只能拦截
 * 手动 restore 入口自身，拦不到 ensureActive 的恢复链。快路径用例经 initializeManagedSession
 * （registerSession 汇聚点的公开测试通道）播种注册态，不触碰 spawn 链 / 真实文件系统。
 *
 * 运行：cd packages/runtime && npx vitest run src/__tests__/session-service-ensure-active.test.ts
 */
/** 最小假 client：ensureActive 只消费身份 + exited 标志。 */
function makeClient_m2_m2(exited: boolean): IPiEngine {
  return { exited } as unknown as IPiEngine
}

/** restore 执行内核 spy 挂点（lifecycle 为 private，类型收窄访问；理由见文件头 mock 策略）。 */
function spyRestoreKernel(svc: SessionService) {
  const lc = svc as unknown as { lifecycle: { restoreSession: (sessionId: string) => Promise<SessionSummary> } }
  return vi.spyOn(lc.lifecycle, 'restoreSession')
}

/**
 * 构造真实 SessionService + 可编程 pm.getClient（session-record-entries.test.ts makeEnv_m3_m3
 * 同款轻量模式：mock pm/broker/adapterFactory，构造参数中未被测路径消费的依赖给最小桩）。
 */
function makeEnv_m3_m3(getClientImpl: (sessionId: string) => IPiEngine | undefined) {
  const broker = { broadcast: vi.fn((_: ServerMessage) => {}) } as unknown as IMessageBroker
  const pm = {
    onSessionExit: vi.fn(() => () => {}),
    getClient: vi.fn(getClientImpl),
  } as unknown as IProcessManager
  const svc = new SessionService(
    pm,
    broker,
    () => ({ attach: vi.fn(), detach: vi.fn() }),
    '/test/project-root',
    {} as never, // extensionService：被测路径未消费
    { getDefaultModel: () => ({ provider: 'test-provider', modelId: 'test-model' }) } as never, // configStore
    { scanSessions: vi.fn(() => []), extractSessionOutcome: vi.fn(() => null), persistSessionEnd: vi.fn() } as never, // sessionStore
    { readGitInfo: vi.fn(() => undefined) } as never, // gitInfoReader
    {} as never, // workspaceService：SessionLifecycle 构造存引用，被测路径未触发
  )
  return { svc, pm }
}

describe('SessionService.ensureActive（exited 防御 + 恢复窗口注册态）', () => {
  it('完整注册态（client 存活 + Map 条目在）快路径直返，不触发 restore 内核', async () => {
    const live = makeClient_m2_m2(false)
    const { svc } = makeEnv_m3_m3(() => live)
    await svc.initializeManagedSession('sid-live', live, '/test/cwd', 'label')
    const kernelSpy = spyRestoreKernel(svc)

    const got = await svc.ensureActive('sid-live')

    expect(got).toBe(live)
    expect(kernelSpy).not.toHaveBeenCalled()
    kernelSpy.mockRestore()
  })

  it('恢复窗口半成品（client 存活但 Map 条目缺失）不直返：经恢复内核补全注册态（switch-race-window）', async () => {
    const orphan = makeClient_m2_m2(false)
    const { svc } = makeEnv_m3_m3(() => orphan)
    // 不注册播种 → 活 client 也必须走恢复内核（join 在途或自愈），不得快路径直返半成品
    const kernelSpy = spyRestoreKernel(svc).mockResolvedValue({ id: 'sid-orphan' } as SessionSummary)
    // facade 尾部核对 summary（filelog-runtime 加固）：stub 内核返回的 summary 即恢复产物
    const getSummarySpy = vi.spyOn(svc as unknown as { getSummary: (sid: string) => unknown }, 'getSummary')
      .mockReturnValue({ id: 'sid-orphan' } as never)

    const got = await svc.ensureActive('sid-orphan')
    getSummarySpy.mockRestore()

    expect(kernelSpy).toHaveBeenCalledTimes(1)
    // 内核替身未重开进程：恢复完成后 getClient 仍返回原 client
    expect(got).toBe(orphan)
    kernelSpy.mockRestore()
  })

  it('死 client（exited=true）视同无 client 走 restore 内核，返回 restore 后的新活 client', async () => {
    const dead = makeClient_m2_m2(true)
    const fresh = makeClient_m2_m2(false)
    // 第一次 getClient：processes Map 竞态残留的死 client；restore 完成后的第二次：新活 client
    let getCalls = 0
    const { svc } = makeEnv_m3_m3(() => {
      getCalls++
      return getCalls === 1 ? dead : fresh
    })
    const kernelSpy = spyRestoreKernel(svc).mockResolvedValue({ id: 'sid-dead' } as SessionSummary)
    // facade 尾部核对 summary（filelog-runtime 加固）：stub 内核返回的 summary 即恢复产物
    const getSummarySpy = vi.spyOn(svc as unknown as { getSummary: (sid: string) => unknown }, 'getSummary')
      .mockReturnValue({ id: 'sid-dead' } as never)

    const got = await svc.ensureActive('sid-dead')
    getSummarySpy.mockRestore()

    // 关键断言：死 client 不直通 prompt，restore 后拿到的是新活 client
    expect(got).not.toBe(dead)
    expect(got).toBe(fresh)
    expect(kernelSpy).toHaveBeenCalledTimes(1)
    expect(kernelSpy).toHaveBeenCalledWith('sid-dead')
    kernelSpy.mockRestore()
  })

  it('并发 ensureActive 同一 sessionId：join 语义——等待同一 in-flight restore，不报错不双跑（crash-resilience D7-③）', async () => {
    // [HISTORICAL] 本用例原断言第二个并发调用被 already being restored 拒绝（throw 语义）；
    // u8（crash-resilience D7-③）把 throw 改为 join：自动恢复落地后恢复窗口内用户发消息
    // 是常态路径，第二个调用必须等待同一 in-flight Promise 完成后继续。
    const { svc } = makeEnv_m3_m3(() => undefined)
    // 让 restore 内核挂起，模拟并发 restore 窗口
    let resolveRestore!: (v: SessionSummary) => void
    const pending = new Promise<SessionSummary>((r) => { resolveRestore = r })
    const kernelSpy = spyRestoreKernel(svc).mockReturnValueOnce(pending)

    const first = svc.ensureActive('sid-dedup')
    const second = svc.ensureActive('sid-dedup')
    // join：restore 内核只进入一次（没有第二路并发 restore）
    expect(kernelSpy).toHaveBeenCalledTimes(1)
    resolveRestore({} as SessionSummary)
    // 双方都等恢复完成后继续；随后都因 getClient 无 client 而 reject（符合无进程的真实场景，
    // 同一失败 = join 透传）
    await expect(first).rejects.toThrow(/client not available|summary unavailable/)
    await expect(second).rejects.toThrow(/client not available|summary unavailable/)
    expect(kernelSpy).toHaveBeenCalledTimes(1)
    kernelSpy.mockRestore()
  })

  it('seat 缺省（未注入）时 restore 内核同步进入：ensureActive() 调用零微任务让步（idle-pi-reclamation u2 回归锁定）', async () => {
    // u2（idle-pi-reclamation D6-2）曾把 seat 等待写成无条件 `await awaitReclaimSeatRelease`：
    // async 函数即使 seat 缺省同步 return，await 也让 restore 入口晚一个微任务，破坏
    // 「seat 缺省 = 行为不变」契约（同步断言 spy 次数得 0；respawn ③b 的 deferred 注册
    // 窗口失效 → 5s 超时）。现实现为同步短路检查：seat 未命中不产生任何微任务——
    // 本用例在首个 await 之前同步断言 restore 已进入，锁定零让步属性。
    const { svc } = makeEnv_m3_m3(() => undefined)
    const kernelSpy = spyRestoreKernel(svc).mockResolvedValue({} as SessionSummary)

    const active = svc.ensureActive('sid-sync-entry')

    // 同步断言（位于任何 await 之前）：restore 内核在 ensureActive() 调用的同步执行段内已进入
    expect(kernelSpy).toHaveBeenCalledTimes(1)

    // 收尾消费 rejection（restore 完成后 getClient 无 client，符合无进程场景），防 unhandled
    await expect(active).rejects.toThrow(/client not available|summary unavailable/)
    kernelSpy.mockRestore()
  })

  it('restoreSession 找不到持久化 session 时错误文案含恢复指引（§6.9/§7.3）', async () => {
    // 真 restoreSession 的 not-found 分支：scanSessions 恒 [] → findScannedSession 落空，
    // 在任何磁盘读/spawn 之前 throw，无 IO。错误经 ensureRestored join 注册表原样透传 facade。
    const { svc } = makeEnv_m3_m3(() => undefined)

    await expect(svc.restoreSession('nope-session')).rejects.toThrow(
      'Persisted session nope-session not found — 该会话无已保存内容（进程在首次保存前退出），请新建会话',
    )
    await expect(svc.restoreSession('nope-session')).rejects.toThrow('请新建会话')
  })
})
})
describe('btw-ensure-branch', () => {
/**
 * ensureActive 的 btw 分支（btw-question B3 裁决，M2-b）——回收后续问的附着入口。
 *
 * 锁定语义：
 * - btw 线 session id + 已注入 BtwService → 转 ensureProcess（自建附着编排：alive → markActivity
 *   直返 / 回收死亡 → spawn→switch→附着断言 reattach，D1⑥/V5），分支先于既有
 *   pm.getClient / restore 链（restore 路径 findScannedSession 只扫 sessions/，对 btw 线
 *   构造性失败——V5 核实结论）；
 * - 非 btw sid + 已注入 → 分支不命中，既有链零变更；
 * - btw 线 session id + 未注入 BtwService（存量测试构造）→ fall through 零变更；
 * - 附着失败 BtwError 原样上抛（code 保留）——message.send 路径由
 *   dispatcher.ensureActiveOrBroadcast 统一处理 message.error（错误文案带恢复指引）。
 *
 * 构造模式：session-service-ensure-active.test.ts 的 makeEnv_m3_m3 轻量桩（mock pm/broker/
 * adapterFactory，未被测路径的依赖给最小桩）。
 *
 * 运行：cd packages/runtime && npx vitest run src/__tests__/btw-ensure-branch.test.ts
 */
/** btw 线 session id（W4a 键统一后 = pi 真实会话 id，与生产同形态）。 */
const LINE_ID = 'thread-para'

/** 最小假 client：ensureActive 分支只消费身份。 */
function makeClient_m2_m2(exited: boolean): IPiEngine {
  return { exited } as unknown as IPiEngine
}

function makeEnv_m3_m3(getClientImpl: (sessionId: string) => IPiEngine | undefined) {
  const broker = { broadcast: vi.fn((_: ServerMessage) => {}) } as unknown as IMessageBroker
  const getClient = vi.fn(getClientImpl)
  const pm = {
    onSessionExit: vi.fn(() => () => {}),
    getClient,
  } as unknown as IProcessManager
  const svc = new SessionService(
    pm,
    broker,
    () => ({ attach: vi.fn(), detach: vi.fn() }),
    '/test/project-root',
    {} as never, // extensionService：被测路径未消费
    { getDefaultModel: () => ({ provider: 'test-provider', modelId: 'test-model' }) } as never, // configStore
    { scanSessions: vi.fn(() => []), extractSessionOutcome: vi.fn(() => null), persistSessionEnd: vi.fn() } as never, // sessionStore
    { readGitInfo: vi.fn(() => undefined) } as never, // gitInfoReader
    {} as never, // workspaceService
  )
  return { svc, pm, getClient }
}

describe('SessionService.ensureActive · btw 分支（B3 裁决，M2-b）', () => {
  it('btw 线 session id + 已注入 BtwService → 转 ensureProcess，不进 pm.getClient / restore 链', async () => {
    const attached = makeClient_m2_m2(false)
    const ensureProcess = vi.fn(async () => attached)
    const { svc, getClient } = makeEnv_m3_m3(() => {
      throw new Error('pm.getClient 不应被调用（btw 分支先于既有链）')
    })
    // W4a 判别器 = registry 成员查询（getLine 注入；旧 isBtwVirtualId 前缀判别已删）
    svc.setBtwService({ ensureProcess, getLine: ((id: string) => (id === LINE_ID ? { mainSid: 'main-x' } : undefined)) as never })
    const restoreSpy = vi.spyOn(svc, 'restoreSession')

    const got = await svc.ensureActive(LINE_ID)

    expect(got).toBe(attached)
    expect(ensureProcess).toHaveBeenCalledTimes(1)
    expect(ensureProcess).toHaveBeenCalledWith(LINE_ID)
    expect(getClient).not.toHaveBeenCalled()
    expect(restoreSpy).not.toHaveBeenCalled()
    restoreSpy.mockRestore()
  })

  it('非 btw sid + 已注入 BtwService → 分支不命中，既有链零变更', async () => {
    const live = makeClient_m2_m2(false)
    const ensureProcess = vi.fn()
    const { svc, getClient } = makeEnv_m3_m3(() => live)
    svc.setBtwService({ ensureProcess })
    // 快路径前提 = 完整注册态 [switch-race-window]：活 client + Map 缺条目 = 恢复窗口
    // 半成品，会走恢复内核而非快路径——initializeManagedSession 播种注册态
    await svc.initializeManagedSession('plain-session', live, '/test/cwd', 'label')

    const got = await svc.ensureActive('plain-session')

    expect(got).toBe(live)
    expect(ensureProcess).not.toHaveBeenCalled()
    expect(getClient).toHaveBeenCalledWith('plain-session')
  })

  it('btw 线 session id + 未注入 BtwService → fall through 既有链（存量构造零变更）', async () => {
    const live = makeClient_m2_m2(false)
    const { svc, getClient } = makeEnv_m3_m3(() => live)
    // 快路径前提 = 完整注册态 [switch-race-window]（同上）
    await svc.initializeManagedSession(LINE_ID, live, '/test/cwd', 'label')

    const got = await svc.ensureActive(LINE_ID)

    expect(got).toBe(live)
    expect(getClient).toHaveBeenCalledWith(LINE_ID)
  })

  it('附着失败：BtwError 原样上抛且 code 保留（message.error 收尾链的输入契约）', async () => {
    const ensureProcess = vi.fn(async () => {
      throw new BtwError('thread_file_missing', `[btw] thread session file missing (line had never flushed): /x/${LINE_ID}`)
    })
    const { svc } = makeEnv_m3_m3(() => undefined)
    // getLine 注入命中 = btw 线分支（W4a 判别器）
    svc.setBtwService({ ensureProcess, getLine: ((id: string) => (id === LINE_ID ? { mainSid: 'main-x' } : undefined)) as never })

    await expect(svc.ensureActive(LINE_ID)).rejects.toMatchObject({
      name: 'BtwError',
      code: 'thread_file_missing',
      message: expect.stringContaining('line had never flushed'),
    })
  })
})
})
describe('w09-single-channel-v1', () => {
/**
 * W09 单通道确定性验收（02 文档 §4 V1 的脚本化断言，wave:perf-w09 D1-2）。
 *
 * V1 原文：「同一 session 级消息在 send/bus 层只被 JSON.stringify 一次（ws 层打点计数 = 1）、
 * 只推给订阅该 sid 的连接」。本文件把两条都做成确定性断言（不依赖真实 ws / 真实 pi）：
 *
 * - TC-V1a（bus 层）：publish 一条 stream 消息 → JSON.stringify 恰好 1 次；
 *   订阅该 sid 的 ws 收到 1 条、订阅其它 sid 的 ws / 未订阅 ws 均 0 条。
 * - TC-V1b（send 层集成）：SessionService 的 send 回调（EventAdapter 透传路径）转发
 *   session 级消息 → 全程 JSON.stringify 恰好 1 次（只有 bus 的定向推送一次），
 *   broker.broadcast 0 次（盲广播路径已删）。
 * - TC-V1c（transient）：delta 类不占 seq，同一窗口 stringify 仍恰好 1 次。
 *
 * 运行：cd packages/runtime && npx vitest run src/__tests__/w09-single-channel-v1.test.ts
 */
/** mock ws（BusClient 契约：readyState + send），收集收到的原始 payload 字符串。 */
function createMockWs() {
  const sent: string[] = []
  return {
    readyState: 1 as const,
    sent,
    send: (payload: string) => { sent.push(payload) },
  }
}

/**
 * 构造真实 SessionService + 真实 MessageBus（对齐 session-record-entries.test.ts 的 makeEnv_m3_m3），
 * sendCb 捕获 initializeManagedSession 注入 adapterFactory 的 send 回调。
 */
function makeEnv_m3_m3() {
  const broadcasts: ServerMessage[] = []
  const broker = { broadcast: vi.fn((m: ServerMessage) => { broadcasts.push(m) }) } as unknown as IMessageBroker

  const client = { getCommands: vi.fn(async () => []) } as unknown as IPiEngine
  const pm = {
    onSessionExit: vi.fn(),
    getClient: vi.fn(() => client),
  } as unknown as IProcessManager

  let sendCb: ((msg: ServerMessage) => void) | null = null
  const captureAdapterFactory = (_sid: string, send: (msg: ServerMessage) => void) => {
    sendCb = send
    return { attach: vi.fn(), detach: vi.fn() }
  }

  const bus = new MessageBus()
  const svc = new SessionService(
    pm,
    broker,
    captureAdapterFactory,
    '/test/project-root',
    {} as never, // extensionService：被测路径未消费
    { getDefaultModel: () => ({ provider: 'test-provider', modelId: 'test-model' }) } as never,
    { scanSessions: vi.fn(() => []), extractSessionOutcome: vi.fn(() => null), persistSessionEnd: vi.fn() } as never,
    { pruneStaleCache: vi.fn() } as never,
    {} as never, // workspaceService
    bus,
  )
  svc.setMessageBus(bus)
  return { svc, bus, broker, broadcasts, getSendCb: () => sendCb! }
}

describe('W09 单通道确定性验收（02 §4 V1）', () => {
  let stringifySpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    stringifySpy = vi.spyOn(JSON, 'stringify')
  })
  afterEach(() => {
    stringifySpy.mockRestore()
  })

  it('TC-V1a: bus.publish 一条 stream 消息 → JSON.stringify 恰好 1 次 + 只推订阅该 sid 的连接', () => {
    const bus = new MessageBus()
    const wsA = createMockWs() // 订阅 sid-1（目标 session）
    const wsB = createMockWs() // 订阅 sid-2（其它 session）
    const wsC = createMockWs() // 未订阅任何 session
    bus.subscribe('sid-1', wsA)
    bus.subscribe('sid-2', wsB)

    stringifySpy.mockClear()
    bus.publish('sid-1', { type: 'message.status', payload: { sessionId: 'sid-1', status: 'thinking' } })

    // 只序列化一次（三个连接总共一次 stringify——序列化与订阅者数解耦）
    expect(stringifySpy).toHaveBeenCalledTimes(1)
    // 只有订阅 sid-1 的连接收到，恰好 1 条
    expect(wsA.sent).toHaveLength(1)
    expect(JSON.parse(wsA.sent[0]!)).toMatchObject({ type: 'message.status', seq: 1 })
    // 订阅其它 sid 的连接、未订阅连接均未收到（V1：每个 panel 只收到自己 session 的消息）
    expect(wsB.sent).toHaveLength(0)
    expect(wsC.sent).toHaveLength(0)
  })

  it('TC-V1b: send 层（SessionService send 回调）转发 session 级消息 → 全程 stringify 恰好 1 次、broadcast 0 次', async () => {
    const { svc, bus, broker, broadcasts, getSendCb } = makeEnv_m3_m3()
    await svc.initializeManagedSession('s-v1', {} as unknown as IPiEngine, '/tmp', 'test')
    const send = getSendCb()

    const online = createMockWs()
    bus.subscribe('s-v1', online)

    stringifySpy.mockClear()
    send({ type: 'message.status', payload: { sessionId: 's-v1', status: 'thinking' } })

    // 单次序列化：send 回调 → bus.publish（seq + ring + 定向推送）是唯一出口，
    // broker.broadcast 路径已删（D1-2），全程 stringify 计数 = 1。
    // 注：registerSession 汇聚点原 session.surfaces 全局广播（W4a 判别器通道）已随 W4b
    // 收编按协议收缩删除——本断言的对象是 send 层转发路径，全局注册事实帧不在单通道管辖范围。
    expect(stringifySpy).toHaveBeenCalledTimes(1)
    expect(broadcasts).toHaveLength(0)
    // 订阅者收到 1 条带 seq 的消息
    expect(online.sent).toHaveLength(1)
    const parsed = JSON.parse(online.sent[0]!) as ServerMessage & { seq?: number }
    expect(parsed.type).toBe('message.status')
    expect(typeof parsed.seq).toBe('number')
  })

  it('TC-V1c: transient 帧不占 seq，同窗口 stringify 仍恰好 1 次', async () => {
    const { svc, bus, getSendCb } = makeEnv_m3_m3()
    await svc.initializeManagedSession('s-v1', {} as unknown as IPiEngine, '/tmp', 'test')
    const send = getSendCb()

    const online = createMockWs()
    bus.subscribe('s-v1', online)

    stringifySpy.mockClear()
    // 载体 = tool_call_update（transient 且非 delta——message.text_delta 已随 U9 恒折算进
    // delta_batch 批、异步拍尾出站，不再作「transient 直传」的同步断言载体）
    send({ type: 'message.tool_call_update', payload: { sessionId: 's-v1', toolCallId: 't1', output: 'hi' } })

    expect(stringifySpy).toHaveBeenCalledTimes(1)
    expect(online.sent).toHaveLength(1)
    // transient 类不分配 seq（D5-1）
    const parsed = JSON.parse(online.sent[0]!) as { type: string; seq?: number }
    expect(parsed.type).toBe('message.tool_call_update')
    expect(parsed.seq).toBeUndefined()
  })
})
})
});
});
afterEach(() => {
  _resetSessionMetaCacheForTest()
  invalidateScanDirCache()
})
})

// ======================================================================
// ← src/services/session/__tests__/session-projection-bundle.test.ts
// ======================================================================
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-projection-bundle', () => {
beforeEach(() => {
  if (INITIAL_DATA_DIR === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = INITIAL_DATA_DIR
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

// ======================================================================
// ← src-services-session-__tests__-extra1.test.ts
// ======================================================================



const CWD = '/Users/x/proj'


let checkpointDir: string


let restoreDataDir: () => void


let fx: string


let h: BtwHarness


let svc: BtwService


// ======================================================================
// ← src/services/session/__tests__/history-rebuild-btw-offline.test.ts
// ======================================================================

let dir: string


/** pi session message entry（jsonl 行）：type:'message' + message 体（turn 边界 = role:'user'）。 */
function messageEntry(id: string, role: 'user' | 'assistant', text: string): string {
  return JSON.stringify({
    type: 'message',
    id,
    parentId: null,
    timestamp: '2026-09-23T00:00:00.000Z',
    message: { role, content: [{ type: 'text', text }], timestamp: Date.now() },
  })
}


/**
 * fake convertHistory：entry.message 体 → Message（text parts 拼接为 content，供断言
 * 「文件里的内容被回放」）。透传 role，逐条编 id。
 */
function fakeConvertHistory(raw: unknown[]): Message[] {
  return raw.map((m, i) => {
    const body = m as { role?: string; content?: unknown }
    const text = Array.isArray(body.content)
      ? body.content
          .map((c) => (typeof c === 'object' && c !== null && (c as { text?: unknown }).text != null ? String((c as { text: unknown }).text) : ''))
          .join('')
      : String(body.content ?? '')
    return { id: `m-${i}`, role: body.role, content: text, status: 'complete', timestamp: 1 } as Message
  })
}


function makeOfflineReader(resolveBtwThreadFile?: (sessionId: string) => string | undefined) {
  const resolve = vi.fn(resolveBtwThreadFile)
  const sessionStore = {
    // 非 btw 线（主会话）路径走通用定位 scanSessions → 索引窗口/兼容链
    scanSessions: vi.fn(() => [] as Array<{ id: string; filePath: string }>),
    convertHistory: vi.fn((raw: unknown[]) => fakeConvertHistory(raw)),
  } as unknown as ISessionStore
  const reader = new SessionHistoryReader({
    pm: { getClient: vi.fn(() => undefined) } as unknown as IProcessManager,
    sessionStore,
    resolveBtwThreadFile: resolve,
    scanner: { scanTurnBoundariesForward, verifyTurnBoundaries },
  })
  return { reader, resolve, sessionStore }
}


/** 写线会话文件并返回解析器 fake（按线 session id 查注册表 → 文件路径）。 */
function seedThreadFile(name: string, lines: string[]): { registry: (sessionId: string) => string | undefined } {
  const file = join(dir, name)
  writeFileSync(file, lines.length > 0 ? lines.join('\n') + '\n' : '', 'utf-8')
  return { registry: (sessionId) => (sessionId === name ? file : undefined) }
}


// ======================================================================
// ← src/services/session/__tests__/session-content-cascade-archive.test.ts
// ======================================================================

const SID = 'main-purge01'


const SA_ID = 'sa-ref1'


const registeredLine = (id: string): string =>
  JSON.stringify({ type: 'custom', customType: 'subagent-record', data: { v: 2, kind: 'registered', id, mainSessionId: 'root-x', depth: 0, startedAt: 1 } })


const settledLine = (id: string, sessionFile: string): string =>
  JSON.stringify({ type: 'custom', customType: 'subagent-record', data: { v: 2, kind: 'settled', id, status: 'idle', stopReason: 'end_turn', endedAt: 2, turns: 1, totalTokens: 10, sessionFile } })


interface Pool { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
  root: string
  storeRoot: string
  agentDir: string
  sessionsRoot: string
  subagentsDir: string
  treeDir: string
  /** 存活会话 B 的主文件（sessions 池——引用并集扫描对象）。 */
  bMain: string
  /** A 的归档明文（引用枚举源）。 */
  aArchivePlain: string
  deps: SessionContentCascadeDeps
  warnings: string[]
}


const cleanupDirs: string[] = []


function makePool(aPlainLines: string[], bLines: string[]): Pool {
  const root = mkdtempSync(join(tmpdir(), 'taiji-cascade-archive-'))
  cleanupDirs.push(root)
  const storeRoot = join(root, 'ext-sessions')
  const agentDir = join(root, 'agent')
  const sessionsRoot = join(agentDir, 'sessions')
  const bucket = join(sessionsRoot, '--proj-cascade-a--')
  const archiveBucket = join(agentDir, 'archive', '--proj-cascade-a--')
  mkdirSync(bucket, { recursive: true })
  mkdirSync(archiveBucket, { recursive: true })
  mkdirSync(storeRoot, { recursive: true })

  const subagentsDir = join(storeRoot, SID, 'subagents', 'sessions')
  mkdirSync(subagentsDir, { recursive: true })
  const saFile = join(subagentsDir, `2026-01-01T00-00-00-000Z_${SA_ID}.jsonl`)
  writeFileSync(saFile, '{"type":"session"}\n')

  const bMain = join(bucket, '2026-10-19T00-00-00-000Z_sess-bbbb.jsonl')
  writeFileSync(bMain, `${bLines.join('\n')}\n`)
  const aArchivePlain = join(archiveBucket, '2026-10-20T00-00-00-000Z_main-purge01.jsonl')
  writeFileSync(aArchivePlain, `${aPlainLines.join('\n')}\n`)

  const warnings: string[] = []
  return {
    root, storeRoot, agentDir, sessionsRoot,
    subagentsDir: join(storeRoot, SID, 'subagents'),
    treeDir: join(storeRoot, SID),
    bMain, aArchivePlain, warnings,
    deps: {
      trash: async () => { void 0 },
      trashSessionTree: async (dir) => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) },
      purgeMainSidecars: () => { void 0 },
      reapBackgroundTasks: async () => { void 0 },
      // 段 ⑤ scheduler 分片清点：purge 形态断言只关心 keep-all 分支，删点返回 absent（无分片）
      purgeSchedulerShard: () => 'absent',
      warn: (m) => { warnings.push(m) },
    },
  }
}


/** purge 形态输入：主文件恒不在 sessions/（scanned 语义）+ 归档目录内枚举源。 */
function purgeInput(p: Pool, enumerationSource?: string) {
  return {
    sessionId: SID,
    sessionFilePath: join(p.sessionsRoot, '--proj-cascade-a--', '2026-10-20T00-00-00-000Z_main-purge01.jsonl'),
    agentDir: p.agentDir,
    sessionsRoot: p.sessionsRoot,
    sessionStoreRoot: p.storeRoot,
    cwd: p.root,
    skipIfMainFileMissing: false,
    ...(enumerationSource !== undefined ? { referenceEnumerationSource: enumerationSource } : {}),
  }
}


// ======================================================================
// ← 并入自投递记录崩溃恢复用例（真 registry + 真磁盘 store，波 4）
// ======================================================================

const TEXT_A = 'undelivered crash msg'
const TEXT_B = 'already delivered msg'
const TEXT_C = 'revoke after restart msg'


/** MockPiClient：registry 消费的 IPiEngine 窄接口替身（prompt / onEvent / getEntries / getCommands / clearQueue）。 */
class MockPiClient {
  eventListener: ((event: unknown) => void) | undefined
  transcriptEntries: unknown[] = []
  cleared: { steering: string[]; followUp: string[] } = { steering: [], followUp: [] }
  promptCalls: Array<{ text: string; behavior?: string }> = []

  async prompt(text: string, _images?: unknown, streamingBehavior?: 'steer' | 'followUp'): Promise<unknown> {
    this.promptCalls.push({ text, ...(streamingBehavior !== undefined ? { behavior: streamingBehavior } : {}) })
    return { data: {} }
  }

  async getEntries(): Promise<unknown> {
    return { data: { entries: this.transcriptEntries } }
  }

  async getCommands(): Promise<unknown[]> {
    return []
  }

  onEvent(listener: (event: unknown) => void): () => void {
    this.eventListener = listener
    return () => {}
  }

  async clearQueue(): Promise<{ steering: string[]; followUp: string[] }> {
    return this.cleared
  }

  /** 派 user message_end（送达回执：文本命中裸标记 → delivered 终局）。 */
  emitMessageEnd(text: string): void {
    this.eventListener?.({
      type: 'message_end',
      message: { role: 'user', content: [{ type: 'text', text }] },
    })
  }
}


/** registry 内存 view（holdReason/lane 判定宿主；occupancy 缺省 = idle）。 */
function makeView(id: string): IManagedSessionView {
  return {
    id,
    cwd: '/tmp/fake-cwd',
    label: id,
    modelId: 'test-model',
    createdAt: Date.now(),
    lastActiveAt: Date.now(),
    tokenCount: 0,
    inputTokens: 0,
    bashRunToken: undefined,
  }
}


/** 装配套件：mkdtemp 投递记录目录 + 可换装的 client 表 + 真 store 工厂。 */
function makeHarness() {
  const outboxStore = memOutboxStore()
  const dir = mkdtempSync(join(tmpdir(), 'delivery-crash-outbox-'))
  const clients = new Map<string, MockPiClient>()
  const views = new Map<string, IManagedSessionView>()
  const deps: SessionDeliveryDeps = {
    getSession: (sid) => views.get(sid),
    ensureActive: async (sid) => {
      const client = clients.get(sid)
      if (!client) throw new Error(`mock client missing for ${sid}`)
      return client as unknown as IPiEngine
    },
    subscribeAgentSettled: () => () => {},
    recordWorkspace: () => {},
    getMessageBus: () => null,
    outboxStore,
  }
  const viewOf = (sid: string): IManagedSessionView => {
    let view = views.get(sid)
    if (!view) {
      view = makeView(sid)
      views.set(sid, view)
    }
    return view
  }
  return {
    dir,
    deps,
    outboxStore,
    clients,
    viewOf,
    /** transcript user entry 构造（已送达证据：文本 + 尾附裸标记，与出站形态同构）。 */
    userEntry(text: string): unknown {
      return { type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } }
    },
  }
}


type Harness = ReturnType<typeof makeHarness>


// ======================================================================
// ← src/services/session/__tests__/extractor-warn.test.ts
// ======================================================================

let dir_m2: string


let warnSpy: MockInstance<typeof console.warn>

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('src-services-session-__tests__-extra1', () => {
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('btw-persist-reload', () => {
beforeAll(() => {
  checkpointDir = mkdtempSync(join(tmpdir(), 'btw-persist-checkpoint-'))
  initRuntimeCheckpointStore({ dir: checkpointDir })
})
afterAll(() => {
  rmSync(checkpointDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
beforeEach(() => {
  restoreDataDir = useTmpDataDir()
  fx = makeTmpDir()
  h = makeHarness_z2()
  svc = new BtwService(h.deps)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => {
  setBtwCascadeOps(null)
  svc.dispose()
  cleanupDir(fx)
  restoreDataDir()
  vi.restoreAllMocks()
})
describe('checkpoint 豁免（P-persist 重启半边：不为 btw 建档 → 重启不误 reattach）', () => {
  it('registerSession(btw 线) 后 checkpoint 无该条目；普通 session 照常入档（订阅者其余保留）', async () => {
    const { service } = createSetup()
    const lineSid = `linepi-ckpt-${Date.now()}`
    const mainSid = `main-ckpt-${Date.now()}`
    // W4a：checkpoint 豁免判别器 = registry 成员查询（btwCascadeOps.getLine，键 = 线
    // session id = piId）——线先经 BtwService.createLine 入册，再走 registerSession。
    setBtwCascadeOps(svc)
    h.deps.resolveMainSessionFile = vi.fn(() => undefined)
    h.state = { sessionId: lineSid, sessionFile: join(fx, `${lineSid}.jsonl`) }
    const line = await svc.createLine({ mainSid: 'main-ckpt-owner', cwd: CWD })

    await service.initializeManagedSession(line.sessionId, {} as IPiEngine, CWD, 'line', undefined, undefined, undefined, undefined, undefined, undefined, 'btw')
    await service.initializeManagedSession(mainSid, {} as IPiEngine, CWD, 'main')

    const ids = getRuntimeCheckpointStore().read()?.sessions.map(s => s.piSessionId) ?? []
    expect(ids).not.toContain(line.sessionId) // 豁免生效：reattach 编排结构上看不见 btw 线
    expect(ids).toContain(mainSid) // 对照：主会话建档不受影响（D3 语义保持）

    // 卸载清理（避免条目跨用例累积噪音）
    getRuntimeCheckpointStore().removeSession(mainSid)
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('history-rebuild-btw-offline', () => {
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'btw-offline-tail-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('btw 线历史读取（线 sessionId 独立索引；W4a 判别器 = 注册表成员查询）', () => {
  it('注册表命中 + 文件在场：entries 经索引窗口链回放（2 turns）', async () => {
    const { registry } = seedThreadFile('line-a', [
      messageEntry('e1', 'user', 'turn 1 q'),
      messageEntry('e2', 'assistant', 'turn 1 a'),
      messageEntry('e3', 'user', 'turn 2 q'),
      messageEntry('e4', 'assistant', 'turn 2 a'),
    ])
    const { reader, resolve } = makeOfflineReader(registry)
    const result = await reader.getHistory('line-a')
    expect(resolve).toHaveBeenCalledWith('line-a') // 判别器即成员查询（W4a）
    expect(result.messages.map((m) => m.content)).toEqual(['turn 1 q', 'turn 1 a', 'turn 2 q', 'turn 2 a'])
    expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(result.truncated).toBe(false)
    expect(result.loadedTurns).toBe(2)
    expect(result.totalTurnsEstimate).toBe(2)
  })

  it('注册表命中但文件缺失：空页 + warn（含线 session id 与期望路径），不建索引', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const missing = join(dir, 'never-flushed.jsonl') // 故意不写盘
      const { reader } = makeOfflineReader(() => missing)
      const result = await reader.getHistory('never-flushed')
      expect(result).toEqual({ messages: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
      const btwWarns = warnSpy.mock.calls.map((args) => args.join(' ')).filter((s) => s.includes('btw line session file missing'))
      expect(btwWarns).toHaveLength(1)
      expect(btwWarns[0]).toContain('never-flushed')
      expect(btwWarns[0]).toContain(missing)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('判别器未命中（未注入解析 / 无条目）：走主会话定位链空页，不炸（W4a 后与主会话不可区分）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { reader, resolve, sessionStore } = makeOfflineReader(undefined)
      const result = await reader.getHistory('unknown-line')
      expect(result.messages).toEqual([])
      // 判别器即成员查询（索引编排单次判别：命中走线文件，miss 走主会话 scanSessions 定位）
      expect(resolve).toHaveBeenCalledTimes(1)
      expect(sessionStore.scanSessions).toHaveBeenCalledWith({ force: true }) // 落主会话定位链
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('合法空线（文件在场 0 字节）：零 turn 兼容分支空页且不触发 btw 文件缺失 warn（与异常态区分）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { registry } = seedThreadFile('empty-line', [])
      const { reader } = makeOfflineReader(registry)
      const result = await reader.getHistory('empty-line')
      expect(result).toEqual({ messages: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
      expect(warnSpy.mock.calls.map((args) => args.join(' ')).some((s) => s.includes('btw line session file missing'))).toBe(false)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('cursor 游标翻页（索引路径 btw 线）：同一解析路径，返回锚点前最近窗口', async () => {
    const { registry } = seedThreadFile('line-cursor', [
      messageEntry('e1', 'user', 'turn 1'),
      messageEntry('e2', 'assistant', 'reply 1'),
      messageEntry('e3', 'user', 'turn 2'),
      messageEntry('e4', 'assistant', 'reply 2'),
    ])
    const { reader } = makeOfflineReader(registry)
    const page = await reader.getHistory('line-cursor', { cursor: 'e3', limitTurns: 2 })
    // e3 是最新 turn 起点：锚前窗口 = 第 1 个 turn（e1+e2），锚所在 turn 只进校验集合不返回
    expect(page.messages.map((m) => m.content)).toEqual(['turn 1', 'reply 1'])
    expect(page.loadedTurns).toBe(1)
    expect(page.truncated).toBe(false)
  })
})
describe('非 btw 线回归路径（原行为不变）', () => {
  it('普通 sid：判别器未命中即走主会话定位链（scanSessions miss → 静默空）', async () => {
    // 生产注入语义：非线 id 查注册表 miss → undefined → 主会话定位链（索引编排单次判别）
    const { reader, resolve, sessionStore } = makeOfflineReader(() => undefined)
    const result = await reader.getHistory('plain-session-id')
    expect(resolve).toHaveBeenCalledTimes(1)
    expect(sessionStore.scanSessions).toHaveBeenCalledWith({ force: true })
    expect(result).toEqual({ messages: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
  })

  it('subagent 三段式虚拟 id 同样不走 btw 解析路径（判别器 miss → 主会话定位链）', async () => {
    const { reader, sessionStore } = makeOfflineReader(() => undefined)
    await reader.getHistory('subagent:main-1:sub-1')
    expect(sessionStore.scanSessions).toHaveBeenCalledWith({ force: true })
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-content-cascade-archive', () => {
afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})
describe('① 缺省形态：delete scanned 分支现状语义回归锚', () => {
  it('不传 referenceEnumerationSource + 主文件缺失 → 段 2 跳过、referenceScan=skipped（引用保护不进入）', async () => {
    const p = makePool([registeredLine(SA_ID)], [settledLine(SA_ID, '/abs/sa.jsonl')])

    const result = await cascadeDeleteSessionContent(purgeInput(p), p.deps)

    // 现状语义（session-content-cascade.ts:203 guard 原样）：主文件缺失 + 缺省形态 →
    // 段 2 跳过（不枚举、不并集、不 keep-all），树照删。
    expect(result.referenceScan).toBe('skipped')
    expect(result.subagentFamiliesResidual).toBe(0)
    expect(existsSync(p.treeDir)).toBe(false)
  })
})
describe('② 显式枚举源不可读：无条件进段 2 → 读失败 → keep-all 整域保留', () => {
  it('哨兵缺失路径（sha256 校验不过的 purge 形态）→ failed → subagents 整域暂存回迁保留', async () => {
    const p = makePool([registeredLine(SA_ID)], [settledLine(SA_ID, '/abs/sa.jsonl')])
    const sentinel = join(p.agentDir, 'archive', '--proj-cascade-a--', 'nonexistent.missing')

    const result = await cascadeDeleteSessionContent(purgeInput(p, sentinel), p.deps)

    // 显式形态红线：不得因源不存在而预检跳过段 2——枚举器 readFileSync 失败承载
    // failed → keep-all（planKeepWholeSubagentsDir 整域保留 → 树删后回迁）。
    expect(result.referenceScan).toBe('failed')
    expect(result.subagentFamiliesResidual).toBe(1)
    expect(result.failures.length).toBeGreaterThan(0)
    // 整域保留的残树：subagents 目录被暂存回迁重建（树已整树软删 + 族拷回）。
    expect(existsSync(join(p.subagentsDir, 'sessions', `2026-01-01T00-00-00-000Z_${SA_ID}.jsonl`))).toBe(true)
  })

  it('显式源存在且可读 → 正常引用保护：被 B 引用的族保留、未引用族随树回收', async () => {
    const p = makePool(['{"type":"session"}'], ['{"type":"session"}'])
    // 真实绝对路径写入两侧（B 的引用锚与 A 归档明文的锚一致——settled.sessionFile）。
    const absSa = join(p.subagentsDir, 'sessions', `2026-01-01T00-00-00-000Z_${SA_ID}.jsonl`)
    writeFileSync(p.aArchivePlain, `${[registeredLine(SA_ID), settledLine(SA_ID, absSa)].join('\n')}\n`)
    writeFileSync(p.bMain, `${settledLine(SA_ID, absSa)}\n`)

    const result = await cascadeDeleteSessionContent(purgeInput(p, p.aArchivePlain), p.deps)

    expect(result.referenceScan).toBe('ok')
    // 被 B 引用 → 族保留 A 树残留（fork 回退暂存回迁），B 的绝对路径引用保持可解析。
    expect(result.subagentFamiliesResidual).toBe(1)
    expect(existsSync(absSa)).toBe(true)
  })
})
describe('③ purge 重试中间态：幂等零报错 + keep-all 对已删残树为安全 no-op', () => {
  it('显式源缺失 + 残树含被引用族 → 重试幂等达终态（族保留、不抛、树删后回迁）', async () => {
    // 中间态构造：第一次 purge 的 keep-all 已回迁被引用族（残树只剩该族），簿记仍在、
    // 压缩体已移除（重试时枚举源 = 哨兵缺失路径）。
    const p = makePool([registeredLine(SA_ID)], [settledLine(SA_ID, '/abs/sa.jsonl')])
    const sentinel = join(p.agentDir, 'archive', '--proj-cascade-a--', 'nonexistent.missing')

    const first = await cascadeDeleteSessionContent(purgeInput(p, sentinel), p.deps)
    expect(first.referenceScan).toBe('failed')
    expect(existsSync(p.subagentsDir)).toBe(true) // keep-all 回迁残树

    // 重试（同输入——幂等）：再次 keep-all 对「只剩被引用族的残树」照常回迁，零报错不抛。
    const second = await cascadeDeleteSessionContent(purgeInput(p, sentinel), p.deps)
    expect(second.referenceScan).toBe('failed')
    expect(existsSync(join(p.subagentsDir, 'sessions', `2026-01-01T00-00-00-000Z_${SA_ID}.jsonl`))).toBe(true)
  })

  it('keep-all 对不存在的残树为安全 no-op（planKeepWholeSubagentsDir 返回 null = 零动作，不抛）', async () => {
    const p = makePool([registeredLine(SA_ID)], [settledLine(SA_ID, '/abs/sa.jsonl')])
    const sentinel = join(p.agentDir, 'archive', '--proj-cascade-a--', 'nonexistent.missing')
    // 预删残树（第一次 purge 已把树清干净、第二次重试形态）。
    rmSync(p.treeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })

    const result = await cascadeDeleteSessionContent(purgeInput(p, sentinel), p.deps)

    // 树不在 + 枚举失败 → keep-all 计划对不存在目录返回 null = 零动作（无暂存目录
    // 残留、不抛）；sessionTreeTrashed=false（无树可删）。
    expect(result.referenceScan).toBe('failed')
    expect(result.sessionTreeTrashed).toBe(false)
    expect(result.subagentFamiliesResidual).toBe(0)
    expect(existsSync(p.treeDir)).toBe(false)
    // 暂存目录不残留（planKeepWholeSubagentsDir null → stageFamilies 未建目录）。
    const stagingLeftovers = existsSync(p.storeRoot)
      ? readdirSync(p.storeRoot).filter((n) => n.startsWith('.deletion-staging-'))
      : []
    expect(stagingLeftovers).toEqual([])
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('delivery-records-crash-recovery', () => {
describe('outbox 崩溃恢复（波 4，mock 全链；消息域收敛口径）', () => {
  // 持久权威 = outbox store（submit 受理即写盘的耐久承诺；内存 Map 跨 registry 实例共享 =
  // 「磁盘留存」崩溃语义，对齐 delivery-resync-crash-retry.test.ts 同款替身）。消息身份
  // （messageId）= runtime 签发、submit 返回值捕获（前端不再持 clientUuid 发号）；已送达
  // 证据 = transcript 尾附裸标记（message_end 回执与启动校验探测同一判据）。
  const harnesses: Harness[] = []
  function harness(): Harness {
    const h = makeHarness()
    harnesses.push(h)
    return h
  }
  afterEach(() => {
    for (const h of harnesses.splice(0)) rmSync(h.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('场景 1 崩溃恢复：受理即写 outbox → 重启 → 未送达重新入队、已送达只清账不重投', async () => {
    const h = harness()
    h.viewOf('s1')
    const client1 = new MockPiClient()
    h.clients.set('s1', client1)
    const r1 = createSessionDeliveryRegistry(h.deps)

    // 受理即落盘（耐久承诺在 submit 同步段，非异步 flush 后才可见）
    const a = r1.submit('s1', { content: TEXT_A })
    const b = r1.submit('s1', { content: TEXT_B })
    expect(h.outboxStore.load('s1').pending.map((m) => m.messageId)).toEqual([a.messageId, b.messageId])
    // 两条都受理出站（on-accept：mock prompt 立即受理 → in-flight，未送达即「崩溃」）
    await r1.flushOutbox('s1')
    expect(r1.entries('s1')?.active.filter((e) => e.attempted === true).length).toBe(2)
    expect(client1.promptCalls.length).toBe(2)
    r1.disposeAll()

    // 「重启」：新 registry + 新 pi 进程（outbox store 共享 = 磁盘留存）；transcript：A 未进（未送达）、B 已进（已送达）
    const client2 = new MockPiClient()
    client2.transcriptEntries = [h.userEntry(`${TEXT_B}\n${markerLiteral(b.messageId)}`)]
    h.clients.set('s1', client2)
    const r2 = createSessionDeliveryRegistry(h.deps)
    r2.getOrCreateDelivery('s1') // = reattach 包装的 ensureDeliveryRuntime
    // r1 派发期 markDispatchingIfIdle 留下的 turn='dispatching' 会让启动校验走 busy deferred
    // 早退（无 agent_settled 边沿的 mock 链永不复位）——崩溃恢复语义 = 回到 idle 再对账
    h.viewOf('s1').occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false } as IManagedSessionView['occupancy']
    await r2.verifyOutboxOnStartup('s1') // restore 后启动校验对账 → 同 id 重发计划落盘 + 重发（含出站落定）
    // A：未送达 → 重新入队（on-accept 立即出站 → in-flight）
    expect(r2.entries('s1')?.active.some((e) => e.id === a.messageId && e.attempted === true)).toBe(true)
    // B：已送达 → 清账不重投（kernel active 无 B、outbox pending 只剩 A）
    expect(r2.entries('s1')?.active.some((e) => e.id === b.messageId)).toBe(false)
    expect(h.outboxStore.load('s1').pending.map((m) => m.messageId)).toEqual([a.messageId])
    // 重投证据：重启后 prompt 恰 1 次且为 A 文本（B 零投递）
    expect(client2.promptCalls.length).toBe(1)
    expect(client2.promptCalls[0]?.text).toContain(TEXT_A)
  })

  it('场景 2 message_end 送达回执 → delivered 清账（pending 移除），重启不复活', async () => {
    const h = harness()
    h.viewOf('s1')
    const client1 = new MockPiClient()
    h.clients.set('s1', client1)
    const r1 = createSessionDeliveryRegistry(h.deps)
    const a = r1.submit('s1', { content: TEXT_A })
    await r1.flushOutbox('s1')
    expect(r1.entries('s1')?.active.some((e) => e.id === a.messageId && e.attempted === true)).toBe(true)

    // 送达回执：message_end(user) 命中裸标记 → delivered 清账（outbox pending 移除 + kernel 确认）
    client1.emitMessageEnd(`${TEXT_A}\n${markerLiteral(a.messageId)}`)
    expect(r1.entries('s1')?.active.some((e) => e.id === a.messageId)).toBe(false)
    expect(h.outboxStore.load('s1').pending).toEqual([])

    // 重启语义：共享 outbox store 读同一「磁盘」态——已清账条目不复活、零重投
    const client2 = new MockPiClient()
    h.clients.set('s1', client2)
    const r2 = createSessionDeliveryRegistry(h.deps)
    r2.getOrCreateDelivery('s1')
    await r2.verifyOutboxOnStartup('s1')
    expect(client2.promptCalls.some((c) => c.text.includes(TEXT_A))).toBe(false)
  })

  it('场景 3 撤销跨重启 + segments 回填：outbox 留存的 segments 随撤销全文返回', async () => {
    const h = harness()
    h.viewOf('s1')
    const client1 = new MockPiClient()
    h.clients.set('s1', client1)
    const r1 = createSessionDeliveryRegistry(h.deps)
    const c = r1.submit('s1', { content: TEXT_C })
    await r1.flushOutbox('s1')
    expect(r1.entries('s1')?.active.some((e) => e.id === c.messageId && e.attempted === true)).toBe(true)
    // segments 快照补记（outbox record meta 跨重启存活）
    const segments = [
      { type: 'text', text: 'seg-alpha' },
      { type: 'image', id: 'img-1', path: '/tmp/seg.png', fileName: 'seg.png', displayName: 'seg' },
    ] as const
    r1.attachSegments('s1', c.messageId, segments)
    expect(h.outboxStore.load('s1').pending.find((m) => m.messageId === c.messageId)?.segments).toEqual([...segments])
    // 不撤销直接「崩溃」（in-flight 留 outbox）
    r1.disposeAll()

    // 重启：transcript 空（未送达）→ 启动校验同 id 重发重入队
    const client2 = new MockPiClient()
    h.clients.set('s1', client2)
    const r2 = createSessionDeliveryRegistry(h.deps)
    r2.getOrCreateDelivery('s1')
    // 同场景 1：清掉 r1 派发期遗留的 dispatching 占用（mock 链无 settled 边沿复位）
    h.viewOf('s1').occupancy = { turn: 'idle', compacting: false, bash: false, handingOff: false } as IManagedSessionView['occupancy']
    await r2.verifyOutboxOnStartup('s1')
    expect(r2.entries('s1')?.active.some((e) => e.id === c.messageId && e.attempted === true)).toBe(true)

    // 重启后撤销：clear_queue 收回路径（steering 命中标记）→ cancelled + segments 回填
    client2.cleared = { steering: [`${TEXT_C}\n${markerLiteral(c.messageId)}`], followUp: [] }
    const outcome = await r2.cancel('s1', c.messageId)
    expect(outcome.cancelled).toBe(true)
    // 消息域收敛：回执 content = 原文（裸标记只在出站段附加，不入库）；segments 从 outbox 记录回填
    expect(outcome.content).toBe(TEXT_C)
    expect(outcome.segments).toEqual([...segments])
    // 撤销折叠：pending 移除——再次重启零重投（撤销意图随 outbox 终态持久化）
    expect(h.outboxStore.load('s1').pending.map((m) => m.messageId)).toEqual([])
    const client3 = new MockPiClient()
    h.clients.set('s1', client3)
    const r3 = createSessionDeliveryRegistry(h.deps)
    r3.getOrCreateDelivery('s1')
    await r3.verifyOutboxOnStartup('s1')
    expect(client3.promptCalls.some((c2) => c2.text.includes(TEXT_C))).toBe(false)
  })

  it('场景 4 outbox 持久层损坏容错：损坏文件 → 空态隔离，内核构造/启动校验不炸零补投', async () => {
    // 真磁盘 store 集成缝（内核 × 损坏持久层）；存储层逐形态健壮性归 outbox-store.test.ts，
    // 本场景锁「损坏态下内核照常装配、零出站」的组合行为。旧 disk delivery store 的逐行
    // 挽救 + .corrupt 归档语义已随该通道退役——新契约 = 整文件隔离 + 空态（fail-safe）。
    const h = harness()
    mkdirSync(join(h.dir, 'ext-sessions', 'sid-1'), { recursive: true })
    writeFileSync(join(h.dir, 'ext-sessions', 'sid-1', 'outbox.json'), '{"pending":[{"messageId":"trunca')
    const realStore = createOutboxStore({ dataDir: h.dir })
    expect(realStore.load('sid-1').pending).toEqual([])

    const deps: SessionDeliveryDeps = { ...h.deps, outboxStore: realStore }
    const client = new MockPiClient()
    h.clients.set('sid-1', client)
    const r1 = createSessionDeliveryRegistry(deps)
    // 内核构造（outbox 播种）不炸
    expect(() => r1.getOrCreateDelivery('sid-1')).not.toThrow()
    await expect(r1.verifyOutboxOnStartup('sid-1')).resolves.toBeUndefined()
    expect(client.promptCalls).toEqual([])
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('extractor-warn', () => {
beforeEach(() => {
  dir_m2 = mkdtempSync(join(tmpdir(), 'extractor-warn-rt5-'))
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  _resetWarnOnceForTest()
})
afterEach(() => {
  warnSpy.mockRestore()
  rmSync(dir_m2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('history-reader：segments.json sidecar 降级 warn（RT-5#6）', () => {
  it('sidecar 结构损坏（entries 非数组）→ 回填降级前 warn（含路径），读取不炸仍返回文件内容', async () => {
    const sessionId = 'warn-rt5-s1'
    // getAttachmentsDir(sessionId) 落在测试固定为的 tmp dataDir（白名单内），mkdtemp 额外
    // 证据目录由 fixture 语义自持：直接写坏 sidecar
    const sidecarDir = getAttachmentsDir(sessionId)
    mkdirSync(sidecarDir, { recursive: true })
    const sidecarPath = join(sidecarDir, 'segments.json')
    writeFileSync(sidecarPath, JSON.stringify({ entries: 'not-an-array' }), 'utf-8')
    // 主会话文件定位（终态经 scanSessions）：真实文件 + 1 个 user turn（索引路径读到窗口转换）
    const sessionFile = join(dir_m2, 'warn-rt5-s1.jsonl')
    writeFileSync(sessionFile, messageEntry('e1', 'user', 'hello') + '\n', 'utf-8')

    const sessionStore = {
      scanSessions: vi.fn(() => [{ id: sessionId, filePath: sessionFile }]),
      convertHistory: vi.fn((raw: unknown[]) => fakeConvertHistory(raw)),
    } as unknown as ISessionStore
    const reader = new SessionHistoryReader({
      pm: { getClient: vi.fn(() => undefined) } as unknown as IProcessManager,
      sessionStore,
      scanner: { scanTurnBoundariesForward, verifyTurnBoundaries },
    })

    const result = await reader.getHistory(sessionId)
    expect(result.messages.map((m) => m.content)).toEqual(['hello']) // sidecar 降级不炸读取（占位降级 = 不回填结构化 segments）
    const msg = warnSpy.mock.calls.map((c) => String(c[0])).find((m) => m.includes('segments.json sidecar'))
    expect(msg).toBeDefined()
    expect(msg).toContain('结构损坏')
    expect(msg).toContain(sidecarPath)
  })
})
describe('subagent-extractor：session 目录读失败 warn（RT-5#6）', () => {
  it('subagent session 目录不可读（EACCES）→ warn 含目录，历史条目仍产出（sessionFile 为 null）', () => {
    const mainCwd = join(dir_m2, 'main-cwd')
    // 预置 <piAgentDir>/subagents/--<encoded>--/sessions 目录并锁权限 → readdirSync EACCES
    const encoded = '--' + mainCwd.replace(/^\//, '').replace(/[/\\:]/g, '-') + '--'
    const sessionsDir = join(getPiAgentDir(), 'subagents', encoded, 'sessions')
    mkdirSync(sessionsDir, { recursive: true })
    chmodSync(sessionsDir, 0o000)

    // legacy entries 最小链：session(cwd) + assistant(subagent toolCall) + toolResult(bgResponse)
    const entries: Array<Record<string, unknown>> = [
      { type: 'session', cwd: mainCwd },
      {
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'toolCall', name: 'subagent', id: 'tc-1', arguments: { action: 'start', startParam: { task: 't' } } },
          ],
        },
      },
      {
        type: 'message',
        message: {
          role: 'toolResult',
          toolName: 'subagent',
          toolCallId: 'tc-1',
          content: [{ type: 'text', text: JSON.stringify({ bgResponse: { status: 'completed' }, subagentId: 'sub-1' }) }],
        },
      },
    ]

    try {
      const records = scanSubagentEntries(entries)
      expect(records).toHaveLength(1) // 降级不炸提取
      expect(records[0]!.sessionFile).toBe(null)
      const msg = warnSpy.mock.calls.map((c) => String(c[0])).find((m) => m.includes('subagent session dir unreadable'))
      expect(msg).toBeDefined()
      expect(msg).toContain(sessionsDir)
    } finally {
      chmodSync(sessionsDir, 0o755) // 恢复权限；目录在测试 dataDir 下由 guard 管辖，恢复后可清理
    }
  })
})
})

// ======================================================================
// ← projection-bundle.test.ts
// ======================================================================

/**
 * 事件派生视图直测（W1 [D6] runtime 读侧换源）：双源单点合并仲裁（事件源胜出 /
 * 窗外条目兜底 / v1 冻结定界）+ 会话文件流式扫描（冷启动 entry 源）+ 有状态派生视图
 * （tail 目录 watcher 冷启动/增量/dispose）。
 *
 * fixture 全部落 mkdtemp 临时目录（mkdtempSync 自建自删，rmSync 全参数）；
 * 子代理事件文件/run log 形态对齐 u0 契约（subagent-events.ts 六类词表 +
 * 首行头行 / run-events.ts 七类词表）。测试框架：vitest + fake timers（tailer
 * 周期复查注入短值驱动确定性增量）。
 * 运行：cd packages/runtime && npx vitest run src/services/session/__tests__/events-projection.test.ts
 */


// ── fixture 构造（u0 契约形态）────────────────────────────────

function recordEventLine(event: SubagentEvent): string {
  return JSON.stringify(event)
}


function recordRunLogLines(id: string, events: SubagentEvent[]): string[] {
  return [JSON.stringify({ type: 'subagent-events', id }), ...events.map(recordEventLine)]
}


/** 空 fold 基座（M1 组身份用例用：identity 单帧替换，其余域空态；initial fold 同形）。 */
function emptyFold(): SubagentEventFoldState {
  return {
    identity: undefined,
    anchor: undefined,
    turn: undefined,
    reopenGeneration: undefined,
    turnReceipt: undefined,
    settled: undefined,
    reopened: undefined,
    modelOverride: undefined,
    status: 'running',
    lastSeq: 1,
    lastEvent: undefined,
  }
}

function createdEvent(id: string, seq = 1, over: Partial<SubagentCreatedEvent> = {}): SubagentCreatedEvent {
  return {
    type: 'subagent-created',
    seq,
    ts: 1000 + seq,
    id,
    agent: 'worker',
    task: 'Do work',
    slug: 'work',
    origin: 'workflow',
    parentRunId: 'wf-1',
    stepIndex: 0,
    mainSessionId: 's1',
    depth: 0,
    startedAt: 1000,
    ...over,
  }
}


function settledSubagentEvent(over: Partial<SubagentSettledEvent> = {}): SubagentSettledEvent {
  return {
    type: 'subagent-settled',
    seq: 3,
    ts: 3000,
    stopReason: 'completed',
    endedAt: 3000,
    turns: 2,
    totalTokens: 500,
    ...over,
  }
}


/** v2 subagent 注册条目 entry（W1 D1 契约形态）。 */
function subagentRegisteredEntry(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'custom',
    customType: 'subagent-record',
    id: 'e-1',
    parentId: null,
    timestamp: '2026-09-26T00:00:00Z',
    data: {
      v: 2,
      kind: 'registered',
      id,
      agent: 'worker',
      task: 'Do work',
      slug: 'work',
      origin: 'workflow',
      parentRunId: 'wf-1',
      stepIndex: 0,
      mainSessionId: 's1',
      depth: 0,
      startedAt: 1000,
      ...over,
    },
  }
}


/** v2 subagent 终态条目 entry。 */
function subagentSettledEntry(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'custom',
    customType: 'subagent-record',
    id: 'e-2',
    parentId: null,
    timestamp: '2026-09-26T00:00:01Z',
    data: {
      v: 2,
      kind: 'settled',
      id,
      status: 'idle',
      stopReason: 'interrupted',
      endedAt: 3000,
      turns: 9,
      totalTokens: 999,
      model: 'p/m',
      thinkingLevel: 'low',
      result: 'full result text',
      ...over,
    },
  }
}


/** v2 workflow 注册条目 entry。 */

/** v2 workflow 终态条目 entry。 */

// ── 有状态派生视图（推送喂入 + 冷读集成）─────────────────────────

/** 运行日志推送报告构造（event-push-channel 契约形态；emittedAt 诊断范围固定值）。 */
function runLogReport(
  domain: 'run' | 'record',
  fileKey: string,
  events: ReadonlyArray<SubagentCreatedEvent | SubagentEvent | SubagentSettledEvent | Record<string, unknown>>,
): { domain: 'run' | 'record'; fileKey: string; events: SubagentRunLogEvent[]; sessionId: string; emittedAt: number } {
  return { domain, fileKey, events: events as SubagentRunLogEvent[], sessionId: 's1', emittedAt: 42 }
}


// ======================================================================
// ← src/services/session/__tests__/projection-bus-view.test.ts
// ======================================================================

const SID_m2 = 'sess-1'


const MODEL_ID = 'xiaomi-token-plan-cn/mimo-v2.6-flash'


interface FakeBus {  // oe-exempt:20261027:test:
  publish: ReturnType<typeof vi.fn>
  subscribe: ReturnType<typeof vi.fn>
  unsubscribe: ReturnType<typeof vi.fn>
  unsubscribeAll: ReturnType<typeof vi.fn>
  clearSession: ReturnType<typeof vi.fn>
}


function makeFakeBus(): FakeBus {
  return {
    publish: vi.fn(),
    subscribe: vi.fn(() => ({ snapshot: [], stateSnapshot: [], lastSeq: 0 })),
    unsubscribe: vi.fn(),
    unsubscribeAll: vi.fn(),
    clearSession: vi.fn(),
  }
}


/** state_changed 合法载荷（对齐 shared protocol ServerMessageMap 契约）。 */
function stateChangedMessage(modelId: string, thinkingLevel?: string): ServerMessage {
  const payload: { sessionId: string; modelId: string; thinkingLevel?: string } = { sessionId: SID_m2, modelId }
  if (thinkingLevel !== undefined) payload.thinkingLevel = thinkingLevel
  return { type: 'session.state_changed', id: 'push_test', payload }
}


/** 运行时脏数据形态构造（检查分支的被测对象；协议类型上不合法，故意 as）。 */
function dirtyMessage(type: string, payload?: unknown): ServerMessage {
  return { type, id: 'push_test', payload } as unknown as ServerMessage
}


// ======================================================================
// ← src/services/session/__tests__/session-state-projection-query-wiring.test.ts
// ======================================================================

function makeDeps(pm: IProcessManager): SessionStateProjectionDeps {
  return {
    pm,
    getSession: () => undefined,
    hasSession: () => false,
    getMessageBus: () => new MessageBus(),
    fetchContext: vi.fn(async () => null),
    persistSessionOutcome: vi.fn(),
    tryPersistProjectBinding: vi.fn(),
  }
}


// ======================================================================
// ← src/services/session/__tests__/session-state-query.test.ts
// ======================================================================

// ── fixture 构造（pi session JSONL 的最小真实形态）──────────────────────────

/** session header 行（pi 落盘首行；trimFileEntriesToActivePath 会剥掉它） */
function headerLine(id: string, cwd: string): string {
  return JSON.stringify({ type: 'session', id, cwd, timestamp: '2026-10-24T00:00:00.000Z', version: 1 })
}


type EntryOpts = {
  id: string
  parentId?: string
}


function entryLine(type: string, opts: EntryOpts, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ type, id: opts.id, ...(opts.parentId !== undefined ? { parentId: opts.parentId } : {}), ...extra })
}


/** 用户消息 entry（revoke 的定位目标形态：type='message' 且 role='user'） */
function userMessageLine(opts: EntryOpts, text = 'hello'): string {
  return entryLine('message', opts, { message: { role: 'user', content: text }, timestamp: '2026-10-24T00:00:01.000Z' })
}


/** assistant 消息 entry（冷读的模型来源之一：message.provider + message.model） */
function assistantMessageLine(opts: EntryOpts, provider: string, model: string): string {
  return entryLine('message', opts, {
    message: { role: 'assistant', provider, model, content: 'ok' },
    timestamp: '2026-10-24T00:00:02.000Z',
  })
}


/** model_change entry（pi 唯一显式 setModel 写点；provider/modelId 平铺在 entry 顶级） */
function modelChangeLine(opts: EntryOpts, provider: string, modelId: string): string {
  return entryLine('model_change', opts, { provider, modelId, timestamp: '2026-10-24T00:00:03.000Z' })
}


/** thinking_level_change entry（冷读的档位来源） */
function thinkingLevelLine(opts: EntryOpts, thinkingLevel: string): string {
  return entryLine('thinking_level_change', opts, { thinkingLevel, timestamp: '2026-10-24T00:00:04.000Z' })
}


/** label entry（撤回后 appendLabelChange 的产物：parentId = 当前 leafId） */
function labelLine(opts: EntryOpts, targetId: string, label: string): string {
  return entryLine('label', opts, { targetId, label, timestamp: '2026-10-24T00:00:05.000Z' })
}


/** 写 JSONL 文件（父目录自建） */
function writeJsonl(filePath: string, lines: string[]): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8')
}


// ── §10.1 六步序列的离线等价物 ────────────────────────────────────────────

/**
 * 主会话 + btw 线的一对 fixture（§10.1 步骤 1-5 的离线等价构造）。
 *
 * 主会话文件（`<dataDir>/agent/sessions/<cwdGroup>/<mainSid>.jsonl`）：
 *   s1    session_info（根）
 *   mcA   model_change A          ← 步骤 1 前「主会话在模型 A」
 *   tlA   thinking_level_change high（A 侧 trunk）
 *   u1    user message
 *   a1    assistant（provider/model = A）
 *   mcB   model_change B          ← 步骤 2「切到 B」
 *   L     label taiji:revoked     ← 步骤 3 撤回 u1：leaf = u1.parentId = tlA，label 挂成新叶
 *   mcD   model_change D          ← 步骤 5「主会话再切 D」（只在主文件，不进线文件）
 *
 * 线文件（`<dataDir>/ext-sessions/<mainSid>/btw/<fileTimestamp>_<linePiId>.jsonl`）= 步骤 4
 * fork 的**逐字节复制源文件全部非 header entry**（保留 id/parentId，只换 header），故线文件 =
 * 上面 s1..L 七条（不含 mcD）。文件名采 **pi forkFrom 实盘命名**（session-manager.js：
 * `${fileTimestamp}_${newSessionId}.jsonl`，fileTimestamp = ISO 时间戳的 `:`/`.`→`-`）——
 * 布局定位寻址必须命中该形态（精确名 `<linePiId>.jsonl` 是历史形态，同样须命中）。
 *
 * 关键形态（设计 §10.1「为何这步是门的判定器」）：线文件的物理尾是 L，而 L 的 parentId
 * 是 tlA——**活跃路径 = [s1, mcA, tlA, L] 命中 A/high，被撤 B 分支（mcB，parentId=a1）在
 * 物理尾方向但不在活跃路径上**。物理尾逆读会命中 mcB 得 B（错值），活跃路径逆读命中
 * mcA 得 A（对值）——两种读法在此 fixture 上结果不同，门因此有判别力。
 *
 * 为何 A 与 thinking 都要落在 trunk 上（而不是只靠 assistant entry 携带）：撤回的 pi 实装
 * 语义是 `newLeafId = targetEntry.parentId`（agent-session.js:3265-3268）+ label 挂到该
 * leaf（session-manager.js:1034-1046）——**user 消息被撤后，作为它子节点的 assistant 条目
 * 一并离开活跃路径**。若 A/high 只由 assistant / 其子树条目携带，活跃路径上再无任何模型
 * 或档位记录，冷读只能返回显式未知，「打开线显示 A」在该序列下不可满足。trunk 上的
 * `model_change A` + `thinking_level_change high` 是「主会话在模型 A、档位 high」的
 * 文件级记录，也是该断言成立的唯一支撑点。
 */
function seedForkFixture(dataDir: string): { mainSid: string; linePiId: string; mainFile: string; lineFile: string } {
  const mainSid = '11111111-1111-4111-8111-111111111111'
  const linePiId = '22222222-2222-4222-8222-222222222222'
  // W4a 键统一：线 id = pi 真实会话 id（旧 `btw:<piId>` 两段式已退役）
  const cwdGroup = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2' // encodeCwd('/tmp/proj')
  const mainFile = join(dataDir, 'agent', 'sessions', cwdGroup, `${mainSid}.jsonl`)
  // pi forkFrom 实盘命名：`<fileTimestamp>_<piSessionId>.jsonl`（fileTimestamp = ISO 时间戳
  // 的 `:`/`.` 替换为 `-`；实证文件名如 2026-10-24T13-00-44-583Z_<uuid>.jsonl）
  const lineFile = join(dataDir, 'ext-sessions', mainSid, 'btw', `2026-10-24T13-00-44-583Z_${linePiId}.jsonl`)

  const trunk = [
    headerLine(mainSid, '/tmp/proj'),
    entryLine('session_info', { id: 's1' }),
    modelChangeLine({ id: 'mcA', parentId: 's1' }, 'prov-a', 'model-a'),
    thinkingLevelLine({ id: 'tlA', parentId: 'mcA' }, 'high'),
    userMessageLine({ id: 'u1', parentId: 'tlA' }),
    assistantMessageLine({ id: 'a1', parentId: 'u1' }, 'prov-a', 'model-a'),
    modelChangeLine({ id: 'mcB', parentId: 'a1' }, 'prov-b', 'model-b'),
    labelLine({ id: 'L', parentId: 'tlA' }, 'u1', 'taiji:revoked'),
  ]
  writeJsonl(mainFile, [...trunk, modelChangeLine({ id: 'mcD', parentId: 'L' }, 'prov-d', 'model-d')])
  // fork：复制全部非 header entry，只换 header
  writeJsonl(lineFile, [headerLine(linePiId, '/tmp/proj'), ...trunk.slice(1)])

  return { mainSid, linePiId, mainFile, lineFile }
}


// ── deps fake（进程表 / 实例快照）────────────────────────────────────────

/** 进程表 fake：任何 spawn 形态调用都炸（零 spawn 断言的载体） */
function makeProcessTable(liveSessionIds: readonly string[] = []): IProcessManager & { spawnCalls: string[]; getClient: ReturnType<typeof vi.fn> } {
  const spawnCalls: string[] = []
  const live = new Set(liveSessionIds)
  const boom = (name: string) => (): never => {
    spawnCalls.push(name)
    throw new Error(`spawn risk point violated: ${name} must not be called by getState`)
  }
  return {
    spawnCalls,
    getClient: vi.fn((sessionId: string) => (live.has(sessionId) ? ({ id: sessionId } as unknown as IPiEngine) : undefined)),
    hasClient: (sessionId: string) => live.has(sessionId),
    createSession: boom('createSession'),
    restoreSession: boom('restoreSession'),
    ensureProcess: boom('ensureProcess'),
    withEphemeralPi: boom('withEphemeralPi'),
    rekey: boom('rekey'),
    destroySession: boom('destroySession'),
  } as unknown as IProcessManager & { spawnCalls: string[]; getClient: ReturnType<typeof vi.fn> }
}


/** 标量实例 fake（ReplicatedState 的只读窄面） */
function scalarStub<T>(value: T | undefined): ReplicatedState<T> {
  return { get: () => value } as unknown as ReplicatedState<T>
}


function liveStatesStub(modelId: string | undefined, thinkingLevel: string | undefined): SessionStateLiveStates {
  // message-domain 单快照改造：两标量合成一个 scalars 快照（undefined = 快照未就绪）
  const snapshot = modelId === undefined && thinkingLevel === undefined
    ? undefined
    : {
        ...(modelId === undefined ? {} : { modelId }),
        ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
      }
  return { scalars: scalarStub(snapshot) }
}


/** 查询服务 deps 组装（默认 = 冷路径：无 client、无实例快照） */
function makeQuery(opts: {
  pm?: IProcessManager
  live?: SessionStateLiveStates | undefined
  now?: () => number
  /** 段 2 定位缝覆盖（默认 = 真实 findScannedSessionFileById） */
  diskLocate?: (sid: string) => MainSessionScanLocateResult
} = {}) {
  const traces: SessionStateColdReadTrace[] = []
  // 布局兜底调用留痕（判别顺序断言：注册表命中时不得枚举存储树）
  const layoutCalls: string[] = []
  const query = new SessionStateQuery({
    getClient: (sid) => opts.pm?.getClient(sid),
    getReplicatedStates: () => opts.live,
    locateMainSessionFileFromCache: (sid) => findCachedSessionFileById(sid),
    locateMainSessionFileFromDisk: opts.diskLocate ?? ((sid) => findScannedSessionFileById(sid)),
    // 生产投影注入的两步：注册表判别（btwRegistry Map 模拟 lifecycle 记录）→ 布局兜底
    locateBtwLineFile: (sessionId) => btwRegistry.get(sessionId),
    locateBtwLineFileByLayout: (sessionId) => {
      layoutCalls.push(sessionId)
      return findBtwLineFileByLayout(sessionId)
    },
    onColdRead: (t) => traces.push(t),
    now: opts.now,
  })
  return { query, traces, layoutCalls }
}


/**
 * btw 线注册表记录 Map（模拟生产投影注入的注册表判别：lifecycle.get(sessionId) 的
 * surface==='btw' 记录）。测试经本 Map 模拟「线已注册」的一路；未填 = 重启后的线
 * （lifecycle.sessions 无记录）→ 走主会话两段后的存储树布局兜底。
 */
const btwRegistry = new Map<string, string>()


// ======================================================================
// ← src/services/session/__tests__/trace-parity.test.ts
// ======================================================================

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '__fixtures__')


/** 录制清单（与 scripts/record-get-entries-fixtures.mjs 的 SESSIONS 同步——改清单两处一起改）。 */
const RECORDED_SESSIONS = [
  { name: 'get-entries-1-mixed-kinds', note: '真实 session：custom×44/custom_message/model_change/id-less session_info 侧支' },
  { name: 'get-entries-2-compaction-single', note: 'compaction 语义（firstKeptEntryId + model_change）' },
  { name: 'get-entries-3-fork-header', note: 'fork header parentSession=源 sessionId fallback 形态' },
]


/** 读取层全部走真实 infra（与生产路径 B 同代码），仅发现层指向 fixture 目录。 */
const store: ISessionStore = {
  scanSessions: () => [],
  // u4c（D5⑤）：ISessionStore 新增流式归一化成员（本文件不触达，no-op 满足类型）
  normalizeSessionFileStreaming: () => {},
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
  persistHandoffSidecar: () => {},
  trash: () => Promise.resolve(),
  // [session-store-layout-inversion D5] 目录级整树软删 port（本测试不触删除路径）
  trashDirectory: () => Promise.resolve(),
}


/** 逐条 diff 结果：完全一致返回空数组，否则返回差异描述（index + 双方摘要）。 */
function diffEntries(rpcEntries: unknown[], fileEntries: unknown[]): string[] {
  const diffs: string[] = []
  const n = Math.max(rpcEntries.length, fileEntries.length)
  for (let i = 0; i < n; i++) {
    const a = rpcEntries[i]
    const b = fileEntries[i]
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      diffs.push(`entry[${i}] differs:\n  rpc : ${JSON.stringify(a)?.slice(0, 200)}\n  file: ${JSON.stringify(b)?.slice(0, 200)}`)
    }
  }
  return diffs
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('projection-bundle', () => {
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('events-projection', () => {
// ── run log 行解析与 fold ─────────────────────────────────

describe('scanV2RecordEntries', () => {
  it('registered/settled 分类收集；v1 与 future-v 跳过；workflow-record 条目不再扫描（[E28 收口] 条目通道消费面退役）', () => {
    const scan = scanV2RecordEntries([
      subagentRegisteredEntry('sa-1'),
      subagentSettledEntry('sa-1'),
      { type: 'custom', customType: 'workflow-record', data: { v: 2, kind: 'registered', runId: 'wf-1' } },
      { type: 'custom', customType: 'subagent-record', data: { v: 1, id: 'x', status: 'running' } },
      { type: 'custom', customType: 'subagent-record', data: { v: 9, kind: 'registered', id: 'y' } },
    ])
    expect([...scan.subagentRegistered.keys()]).toEqual(['sa-1'])
    expect([...scan.subagentSettled.keys()]).toEqual(['sa-1'])
    expect('workflowRegistered' in scan).toBe(false)
  })
})
// ── 合并仲裁纯函数 ────────────────────────────────────────────

describe('projectV2Subagent（事件源胜出 / 窗外兜底）', () => {
  const registered = {
    v: 2 as const,
    kind: 'registered' as const,
    id: 'sa-1',
    agent: 'worker',
    task: 'Do work',
    slug: 'work',
    origin: 'workflow' as const,
    parentRunId: 'wf-1',
    stepIndex: 0,
    mainSessionId: 's1',
    depth: 0,
    startedAt: 1000,
  }
  const settledEntry = {
    v: 2 as const,
    kind: 'settled' as const,
    id: 'sa-1',
    status: 'idle' as const,
    stopReason: 'interrupted' as const,
    endedAt: 3000,
    turns: 9,
    totalTokens: 999,
    model: 'p/m',
    thinkingLevel: undefined,
    engine: undefined,
    engineHandle: undefined,
    sessionFile: undefined,
    result: 'full result text',
  }

  it('事件 fold 在场：状态/统计由 fold 裁决（胜出），条目补 model/result 全文', () => {
    // 事件源：created + bound + settled(completed)；条目：settled(interrupted)——冲突下 事件源胜出
    const fold = {
      identity: createdEvent('sa-1'),
      anchor: {
        sessionFile: '/sub/sa-1.jsonl',
        engine: 'pi',
        engineHandle: { sessionRef: {} },
      },
      turn: undefined,
      reopenGeneration: 0,
      turnReceipt: undefined,
      settled: settledSubagentEvent(),
      reopened: undefined,
      modelOverride: undefined,
      status: 'idle' as const,
      lastSeq: 3,
      lastEvent: undefined,
    }
    const record = projectV2Subagent(registered, settledEntry, fold)!
    expect(record.status).toBe('idle')
    expect(record.stopReason).toBe('completed') // 事件源胜出（条目是 interrupted）
    expect(record.turns).toBe(2)
    expect(record.totalTokens).toBe(500)
    expect(record.model).toBe('p/m') // 条目独有字段仍填充
    expect(record.result).toBe('full result text')
    expect(record.sessionFile).toBe('/sub/sa-1.jsonl') // bound 事件
    expect("poolKey" in (record.engineHandle ?? {})).toBe(false) /* [Batch C-8] poolKey 删除 */
  })

  it('事件 fold 缺席（窗外终态实体）：终态条目兜底成派生视图', () => {
    const record = projectV2Subagent(registered, settledEntry, undefined)!
    expect(record.status).toBe('idle')
    expect(record.stopReason).toBe('interrupted')
    expect(record.turns).toBe(9)
    expect(record.sessionFile).toBeNull()
  })

  it('仅有注册条目：running 派生视图（身份域齐备）', () => {
    const record = projectV2Subagent(registered, undefined, undefined)!
    expect(record.status).toBe('running')
    expect(record.agent).toBe('worker')
    expect(record.parentRunId).toBe('wf-1')
    expect(record.stepIndex).toBe(0)
  })

  it('M1 组身份：fold created 帧带 groupId → 派生视图透出；旧帧/entry-only 兔底 → undefined', () => {
    const withGroup = projectV2Subagent(registered, undefined, {
      ...emptyFold(),
      identity: createdEvent('sa-1', 1, { groupId: 'review-round-1' }),
    })!
    expect(withGroup.groupId).toBe('review-round-1')
    // 旧帧（无 groupId 键）：undefined = 不成组，不报错
    const legacyFrame = createdEvent('sa-1')
    expect('groupId' in legacyFrame).toBe(false)
    const withoutGroup = projectV2Subagent(registered, undefined, {
      ...emptyFold(),
      identity: legacyFrame,
    })!
    expect(withoutGroup.groupId).toBeUndefined()
    // entry-only 兜底路径（fold 缺席）：同 undefined
    const entryOnly = projectV2Subagent(registered, undefined, undefined)!
    expect(entryOnly.groupId).toBeUndefined()
  })

  it('两源皆缺 → null', () => {
    expect(projectV2Subagent(undefined, undefined, undefined)).toBeNull()
  })

  // ── [subagent-detail-model-info] modelSource 派生视图 + running 期模型（created 帧回落）──

  it('running 期模型回落 created 帧留痕（settled 条目缺席）+ modelSource 随身份域映射', () => {
    const fold = {
      identity: createdEvent('sa-1', 1, { model: 'zai-coding-plan/GLM-5.3', modelSource: 'explicit' }),
      anchor: undefined,
      turn: undefined,
      reopenGeneration: 0,
      turnReceipt: undefined,
      settled: undefined,
      reopened: undefined,
      modelOverride: undefined,
      status: 'running' as const,
      lastSeq: 1,
      lastEvent: undefined,
    }
    const record = projectV2Subagent(registered, undefined, fold)!
    expect(record.status).toBe('running')
    // running 期实际模型可见（不再等 settled 才透传）
    expect(record.model).toBe('zai-coding-plan/GLM-5.3')
    expect(record.modelSource).toBe('explicit')
  })

  it('modelSource 三源取先：settled 条目 > fold 身份域 > registered 条目；全缺 = undefined', () => {
    // settled 条目在场 → 条目值胜出
    const settledWins = projectV2Subagent(
      registered,
      { ...settledEntry, modelSource: 'preference' },
      {
        identity: createdEvent('sa-1', 1, { model: 'p/m', modelSource: 'explicit' }),
        anchor: undefined,
        turn: undefined,
        reopenGeneration: 0,
        turnReceipt: undefined,
        settled: undefined,
        reopened: undefined,
        modelOverride: undefined,
        status: 'running' as const,
        lastSeq: 1,
        lastEvent: undefined,
      },
    )!
    expect(settledWins.modelSource).toBe('preference')

    // settled 缺席 → fold 身份域
    const foldWins = projectV2Subagent(
      registered,
      undefined,
      {
        identity: createdEvent('sa-1', 1, { modelSource: 'frontmatter' }),
        anchor: undefined,
        turn: undefined,
        reopenGeneration: 0,
        turnReceipt: undefined,
        settled: undefined,
        reopened: undefined,
        modelOverride: undefined,
        status: 'running' as const,
        lastSeq: 1,
        lastEvent: undefined,
      },
    )!
    expect(foldWins.modelSource).toBe('frontmatter')

    // fold 缺席（窗外）→ registered 条目兜底
    const registeredWins = projectV2Subagent(
      { ...registered, modelSource: 'preference' },
      undefined,
      undefined,
    )!
    expect(registeredWins.modelSource).toBe('preference')

    // 全缺（存量子代理形态）→ undefined
    const none = projectV2Subagent(registered, settledEntry, undefined)!
    expect(none.modelSource).toBeUndefined()
  })

  it('running 期思考档位回落 created 帧留痕（settled 条目缺席）+ model 行为不变', () => {
    const fold = {
      ...emptyFold(),
      identity: createdEvent('sa-1', 1, {
        model: 'zai-coding-plan/GLM-5.3',
        modelSource: 'explicit',
        thinkingLevel: 'high',
      }),
    }
    const record = projectV2Subagent(registered, undefined, fold)!
    expect(record.thinkingLevel).toBe('high')
    expect(record.model).toBe('zai-coding-plan/GLM-5.3')
    expect(record.modelSource).toBe('explicit')
  })

  it('思考档位 settled 条目优先（含 undefined 值时回落 created 帧）', () => {
    // settled 条目携带值 → 条目胜出（即使 created 帧不同）
    const settledWins = projectV2Subagent(
      registered,
      { ...settledEntry, thinkingLevel: 'low' },
      { ...emptyFold(), identity: createdEvent('sa-1', 1, { thinkingLevel: 'high' }) },
    )!
    expect(settledWins.thinkingLevel).toBe('low')
    // settled 条目的 thinkingLevel 为 undefined → 回落 created 帧
    const fallback = projectV2Subagent(
      registered,
      { ...settledEntry, thinkingLevel: undefined },
      { ...emptyFold(), identity: createdEvent('sa-1', 1, { thinkingLevel: 'high' }) },
    )!
    expect(fallback.thinkingLevel).toBe('high')
    // 两源皆缺（仅注册条目 / fold 缺席）→ undefined
    expect(projectV2Subagent(registered, undefined, undefined)!.thinkingLevel).toBeUndefined()
  })

  // [F1-38 轮终形态] v1 语义：轮终翻边写 idle（写侧 settleTurn 落 idle + v1
  // 权威词同源）——v2 派生视图须延续（轮终等待续聊的子代理不得显示 running，否则
  // running + stopReason 矛盾组合且可能被用户误 cancel）。
  it('轮终形态：round-idle 在场、settled 缺席 → idle + turnReceipt 统计透传', () => {
    const fold = {
      identity: createdEvent('sa-1'),
      anchor: undefined,
     turn: 1,
      reopenGeneration: 0,
      turnReceipt: {
        type: 'subagent-turn-ended' as const,
        turn: 1,
        seq: 3,
        ts: 2500,
        stopReason: 'completed' as const,
        turns: 2,
        totalTokens: 500,
      },
      settled: undefined,
      reopened: undefined,
      modelOverride: undefined,
      status: 'idle' as const,
      lastSeq: 3,
      lastEvent: {
        type: 'subagent-turn-ended' as const,
        turn: 1,
        seq: 3,
        ts: 2500,
        stopReason: 'completed' as const,
        turns: 2,
        totalTokens: 500,
      },
    }
    const record = projectV2Subagent(registered, undefined, fold)!
    expect(record.status).toBe('idle')
    expect(record.stopReason).toBe('completed')
    expect(record.turns).toBe(2)
    expect(record.totalTokens).toBe(500)
  })

  it('续跑第二轮：round-started 在 round-idle 后 → running（turnReceipt 在场不作 idle 判据）', () => {
    const turnReceipt = {
      type: 'subagent-turn-ended' as const,
      turn: 2,
      seq: 3,
      ts: 2500,
      stopReason: 'completed' as const,
      turns: 2,
      totalTokens: 500,
    }
    const fold = {
      identity: createdEvent('sa-1'),
      anchor: undefined,
     turn: 2,
      reopenGeneration: 0,
      turnReceipt,
      settled: undefined,
      reopened: undefined,
      modelOverride: undefined,
      status: 'running' as const,
      lastSeq: 4,
      lastEvent: { type: 'subagent-turn-started' as const, seq: 4, ts: 3000, turn: 2, reopenGeneration: 0 },
    }
    const record = projectV2Subagent(registered, undefined, fold)!
    expect(record.status).toBe('running')
    // [F2-1] 轮始清点：上轮停因不透传（v1 startTurnImpl 清点对齐——running +
    // 「completed」停因矛盾组合不得出现）
    expect(record.stopReason).toBeUndefined()
  })

  it('在途 + 旧 v2 终态条目在场：stopReason 不透传条目停因（事件源胜出——窗外兜底仅限无 fold）', () => {
    // 场景：已终态（v2 终态条目已写）→ reopened → round-started——在途期 turnReceipt
    // 与条目停因都不得泄漏（v1 轮始清点后 stopReason=undefined）
    const fold = {
      identity: createdEvent('sa-1'),
      anchor: undefined,
     turn: 1,
      reopenGeneration: 1,
      turnReceipt: {
        type: 'subagent-turn-ended' as const,
        turn: 1,
        seq: 3,
        ts: 2500,
        stopReason: 'completed' as const,
        turns: 2,
        totalTokens: 500,
      },
      settled: undefined,
      reopened: undefined,
      modelOverride: undefined,
      status: 'running' as const,
      lastSeq: 5,
      lastEvent: { type: 'subagent-turn-started' as const, seq: 5, ts: 3500, turn: 1, reopenGeneration: 1 },
    }
    const record = projectV2Subagent(registered, settledEntry, fold)!
    expect(record.status).toBe('running')
    expect(record.stopReason).toBeUndefined()
  })

  it('reopened 窗口（重开完成、新轮未始）→ idle（markReopened CAS 只接受 idle、不翻 running）', () => {
    const fold = {
      identity: createdEvent('sa-1'),
      anchor: undefined,
     turn: 0,
      reopenGeneration: 1,
      turnReceipt: {
        type: 'subagent-turn-ended' as const,
        turn: 1,
        seq: 3,
        ts: 2500,
        stopReason: 'completed' as const,
        turns: 2,
        totalTokens: 500,
      },
      settled: undefined,
      reopened: { type: 'subagent-reopened' as const, seq: 4, ts: 3000, reopenGeneration: 1, turn: 0 },
      modelOverride: undefined,
      status: 'idle' as const,
      lastSeq: 4,
      lastEvent: { type: 'subagent-reopened' as const, seq: 4, ts: 3000, reopenGeneration: 1, turn: 0 },
    }
    const record = projectV2Subagent(registered, undefined, fold)!
    expect(record.status).toBe('idle')
    // [F2-1] v1 markReopenedImpl 写 stopReason='reopened'——派生视图同词映射，
    // 不透传更旧轮的轮终停因
    expect(record.stopReason).toBe('reopened')
  })

  // [domain-model r4 轮终期语义] Subagent.result 只取 v2 终态条目全文；200 字轮终摘要
  // 不再冒充 result（摘要只经 lastTurn.result 透出）。轮终未 settled 时 result = undefined。
  it('轮终摘要不冒充 result：round-idle.resultSummary 在场（无终态条目）→ result=undefined，lastTurn.result=摘要', () => {
    const turnReceipt = {
      type: 'subagent-turn-ended' as const,
      turn: 1,
      seq: 3,
      ts: 2500,
      stopReason: 'completed' as const,
      turns: 2,
      totalTokens: 500,
      resultSummary: '本轮正文摘要',
    }
    const fold = {
      identity: createdEvent('sa-1'),
      anchor: undefined,
     turn: 1,
      reopenGeneration: 0,
      turnReceipt,
      settled: undefined,
      reopened: undefined,
      modelOverride: undefined,
      status: 'idle' as const,
      lastSeq: 3,
      lastEvent: turnReceipt,
    }
    const record = projectV2Subagent(registered, undefined, fold)!
    expect(record.result).toBeUndefined()
    expect(record.lastTurn?.result).toBe('本轮正文摘要')
  })

  it('reopened 续跑：result 仍取终态条目全文（摘要经 lastTurn.result 透出）', () => {
    const turnReceipt = {
      type: 'subagent-turn-ended' as const,
      turn: 2,
      seq: 6,
      ts: 6000,
      stopReason: 'completed' as const,
      turns: 4,
      totalTokens: 900,
      resultSummary: 'new round summary',
    }
    const fold = {
      identity: createdEvent('sa-1'),
      anchor: undefined,
     turn: 2,
      reopenGeneration: 1,
      turnReceipt,
      settled: undefined, // reopened / round-started 已清除 settled
      reopened: undefined,
      modelOverride: undefined,
      lastSeq: 6,
      lastEvent: turnReceipt,
      status: 'idle' as const,
    }
    const record = projectV2Subagent(registered, settledEntry, fold)!
    expect(record.result).toBe('full result text')
    expect(record.lastTurn?.result).toBe('new round summary')
  })

  it('终局条目是 result 唯一全文落点：无条目 result=undefined；条目在场 result=全文', () => {
    const fold = {
      identity: createdEvent('sa-1'),
      anchor: undefined,
     turn: 1,
      reopenGeneration: 0,
      turnReceipt: {
        type: 'subagent-turn-ended' as const,
        turn: 1,
        seq: 2,
        ts: 2500,
        stopReason: 'completed' as const,
        turns: 2,
        totalTokens: 500,
        resultSummary: 'stale round summary',
      },
      settled: settledSubagentEvent({ seq: 3, resultSummary: 'settled summary' }),
      reopened: undefined,
      modelOverride: undefined,
      lastSeq: 3,
      lastEvent: undefined,
      status: 'idle' as const,
    }
    // 无条目：settled 摘要锚不再充当 result（摘要只在 lastTurn.result 通道）
    expect(projectV2Subagent(registered, undefined, fold)!.result).toBeUndefined()
    expect(projectV2Subagent(registered, undefined, fold)!.lastTurn?.result).toBe('stale round summary')
    // 条目全文在场：全文优先（D1 唯一全文落点）
    expect(projectV2Subagent(registered, settledEntry, fold)!.result).toBe('full result text')
  })

  // [W1 / F2-2 轮终 error] subagent-turn-ended.error 失败原因原文供源（词表裁决）：
  // 供源分流与 stopReason 同构——settled 终局优先 → 最新轮终失败回执 → 条目范围兜底；
  // round-started 后旧失败原文随轮始清点语义不透传（对齐 v1 startTurnImpl
  // 清残留死因，F2-1 同族红线）。
  it('轮终失败：round-idle.error 在场（无终局）→ error 取失败原因原文', () => {
    const turnReceipt = {
      type: 'subagent-turn-ended' as const,
      turn: 1,
      seq: 4,
      ts: 3000,
      stopReason: 'failed' as const,
      turns: 2,
      totalTokens: 600,
      resultSummary: 'round did not complete: engine crashed',
      error: 'engine crashed',
    }
    const fold = {
      identity: createdEvent('sa-1'),
      anchor: undefined,
     turn: 1,
      reopenGeneration: 0,
      turnReceipt,
      settled: undefined,
      reopened: undefined,
      modelOverride: undefined,
      lastSeq: 4,
      lastEvent: turnReceipt,
      status: 'idle' as const,
    }
    expect(projectV2Subagent(registered, undefined, fold)!.error).toBe('engine crashed')
  })

  it('第二轮在途：round-started 在 round-idle 后 → 上轮失败原文不透传（轮始清点语义）', () => {
    const turnReceipt = {
      type: 'subagent-turn-ended' as const,
      turn: 2,
      seq: 4,
      ts: 3000,
      stopReason: 'failed' as const,
      turns: 2,
      totalTokens: 600,
      error: 'engine crashed',
    }
    const fold = {
      identity: createdEvent('sa-1'),
      anchor: undefined,
     turn: 2,
      reopenGeneration: 0,
      turnReceipt,
      settled: undefined,
      reopened: undefined,
      modelOverride: undefined,
      lastSeq: 5,
      lastEvent: { type: 'subagent-turn-started' as const, seq: 5, ts: 4000, turn: 2, reopenGeneration: 0 },
      status: 'running' as const,
    }
    expect(projectV2Subagent(registered, undefined, fold)!.error).toBeUndefined()
  })

  it('终局优先：settled 在场 → error 取终局原文（晚于轮终回执时不受 turnReceipt 影响）', () => {
    const turnReceipt = {
      type: 'subagent-turn-ended' as const,
      turn: 1,
      seq: 2,
      ts: 2500,
      stopReason: 'failed' as const,
      turns: 2,
      totalTokens: 500,
      error: 'round-level failure',
    }
    const fold = {
      identity: createdEvent('sa-1'),
      anchor: undefined,
     turn: 1,
      reopenGeneration: 0,
      turnReceipt,
      settled: settledSubagentEvent({ seq: 3, resultSummary: 'settled summary', error: 'settled failure' }),
      reopened: undefined,
      modelOverride: undefined,
      lastSeq: 3,
      lastEvent: undefined,
      status: 'idle' as const,
    }
    expect(projectV2Subagent(registered, undefined, fold)!.error).toBe('settled failure')
  })
})
})
describe('mergeEventProjection（单点合并）', () => {
  it('[§3.3 仲裁反转] 事件 fold 是实体唯一来源：注册条目缺席时按 fold 推算（无 v1 遮蔽通道）', () => {
    const sources = initialEventProjectionSources()
    const fold = {
      identity: createdEvent('sa-1'),
      anchor: undefined, turn: undefined, reopenGeneration: undefined, turnReceipt: undefined,
      settled: undefined, reopened: undefined, modelOverride: undefined, lastSeq: 1, lastEvent: undefined,
      status: 'running' as const,
    }
    sources.recordFolds.set('sa-1', fold)
    const merged = mergeEventProjection(sources, 's1')
    // fold 的 subagent-created 身份（agent=worker）直接进派生视图——v1 冻结层删除后不存在
    // 「同 id 快照遮蔽事件流」的方向性缺陷。
    expect(merged.subagents.get('sa-1')?.agent).toBe('worker')
  })

  it('mainSessionId 非本会话的子代理 fold 被排除（子代理目录按 cwd 共享）', () => {
    const sources = initialEventProjectionSources()
    const foreign = createdEvent('sa-foreign')
    foreign.mainSessionId = 's-other'
    sources.recordFolds.set('sa-foreign', {
      identity: foreign, anchor: undefined, turn: undefined, reopenGeneration: undefined,
      turnReceipt: undefined, settled: undefined, reopened: undefined, modelOverride: undefined, lastSeq: 1, lastEvent: undefined,
      status: 'running' as const,
    })
    const merged = mergeEventProjection(sources, 's1')
    expect(merged.subagents.has('sa-foreign')).toBe(false)
  })

})
// ── 会话文件流式扫描 ─────────────────────────────────────────

describe('scanRecordFamilyEntriesFromSessionFile（冷启动流式 entry 源）', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'jp-scan-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })

  it('对话行不进结果；v1/v2/legacy/session 行命中收集；跨块长行完整拼接', async () => {
    const { truncateSync, statSync } = await import('node:fs')
    const filePath = join(dir, 'session.jsonl')
    const filler = 'x'.repeat(300 * 1024) // 跨块的填充行（预过滤排除，不进结果）
    const lines = [
      JSON.stringify({ type: 'session', id: 's1', cwd: '/proj' }),
      JSON.stringify({ type: 'message', id: 'm0', message: { role: 'user', content: '聊天内容' } }),
      JSON.stringify({ type: 'message', id: 'm1', message: { role: 'user', content: filler } }),
      JSON.stringify(subagentRegisteredEntry('sa-1')),
      JSON.stringify(subagentSettledEntry('sa-1')),
      JSON.stringify({ type: 'message', id: 'm2', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'subagent', arguments: { action: 'start', startParam: { task: 't', slug: 's' } } }] } }),
    ]
    writeFileSync(filePath, lines.join('\n') + '\n')
    const scan = scanRecordFamilyEntriesFromSessionFile(filePath)!
    const entries = scan.entries
    const types = entries.map((e) => (e as { type?: string }).type)
    // 命中：session + 2 个子代理族条目（对话行 m0 不含线索被排除；m1 填充行同；
    // workflow-record 行不再收集——[E28 收口] 行预过滤 hints 摘除该族）
    expect(types.filter((t) => t === 'message')).toHaveLength(1)
    expect(types.filter((t) => t === 'session')).toHaveLength(1)
    expect(types.filter((t) => t === 'custom')).toHaveLength(2)
    expect(statSync(filePath).size).toBeGreaterThan(300 * 1024) // 填充确实跨块
    // [U1 续读化] 游标登记 = 读到文件尾（下轮续读起点）
    expect(scan.truncated).toBe(false)
    expect(scan.nextOffset).toBe(statSync(filePath).size)

    void truncateSync
  })

  it('文件缺失 → 空数组（延迟写入合法窗口）；超 32MB 无上限不再返回 null，完整流式扫描产出 entry', async () => {
    expect(scanRecordFamilyEntriesFromSessionFile(join(dir, 'missing.jsonl'))).toEqual({ entries: [], nextOffset: 0, truncated: false })
    const big = join(dir, 'big.jsonl')
    const validEntry = subagentRegisteredEntry('sa-huge')
    const padLine = JSON.stringify({ type: 'message', id: 'pad1', message: { role: 'user', content: 'x'.repeat(33 * 1024 * 1024) } })
    writeFileSync(big, JSON.stringify(validEntry) + '\n' + padLine + '\n')
    const scan = scanRecordFamilyEntriesFromSessionFile(big)
    expect(scan.truncated).toBe(false)
    expect(scan.nextOffset).toBe(statSync(big).size)
    expect(scan.entries.some((e) => JSON.stringify(e).includes('sa-huge'))).toBe(true)
  })
})

// ── [U1 续读化] 起点参数化续读（entry 源字节游标）──────────────────────

describe('scanRecordFamilyEntriesFromSessionFile 续读（startOffset 参数化）', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'jp-scan-resume-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) })

  function sessionLine(payload: Record<string, unknown>): string {
    return JSON.stringify(payload) + '\n'
  }

  it('从游标续读只收集增量段；无关对话行追加后增量段无子代理族行（零重算形态）', async () => {
    const { statSync } = await import('node:fs')
    const filePath = join(dir, 'session.jsonl')
    const first = [
      sessionLine({ type: 'session', id: 's1', cwd: '/proj' }),
      sessionLine(subagentRegisteredEntry('sa-1')),
    ].join('')
    writeFileSync(filePath, first)
    const firstScan = scanRecordFamilyEntriesFromSessionFile(filePath)!
    // session 头行 + 注册条目均命中行预过滤线索
    expect(firstScan.entries.map((e) => (e as { type?: string }).type)).toEqual(['session', 'custom'])
    expect(firstScan.nextOffset).toBe(first.length)

    // 增量段 = 无关对话行（mtime/size 必变，派生内容不变）→ 续读零命中
    const delta = sessionLine({ type: 'message', id: 'm1', message: { role: 'user', content: '普通对话' } })
    appendFileSync(filePath, delta)
    const resume = scanRecordFamilyEntriesFromSessionFile(filePath, firstScan.nextOffset)!
    expect(resume.truncated).toBe(false)
    expect(resume.entries).toHaveLength(0)
    // 游标是字节偏移：以 stat size 为准（中文内容 UTF-8 字节数 ≠ 字符串 length）
    expect(resume.nextOffset).toBe(statSync(filePath).size)

    // 增量段 = 子代理族条目 → 续读收集
    appendFileSync(filePath, sessionLine(subagentSettledEntry('sa-1')))
    const resume2 = scanRecordFamilyEntriesFromSessionFile(filePath, resume.nextOffset)!
    expect(resume2.entries).toHaveLength(1)
    expect((resume2.entries[0] as { data?: { kind?: string } }).data?.kind).toBe('settled')
    expect(resume2.nextOffset).toBe(statSync(filePath).size)
  })

  it('size 小于 startOffset → truncated 判定（截断/重写唯一整体重建形态）', () => {
    const filePath = join(dir, 'session.jsonl')
    const body = [sessionLine({ type: 'session', id: 's1', cwd: '/proj' }), sessionLine(subagentRegisteredEntry('sa-1'))].join('')
    writeFileSync(filePath, body)
    const first = scanRecordFamilyEntriesFromSessionFile(filePath)!
    // 重写为更短内容（compaction / pi 版本迁移重写形态）
    writeFileSync(filePath, sessionLine({ type: 'session', id: 's1', cwd: '/proj' }))
    const rescanned = scanRecordFamilyEntriesFromSessionFile(filePath, first.nextOffset)!
    expect(rescanned.truncated).toBe(true)
    expect(rescanned.entries).toHaveLength(0)
  })

  it('EOF 无尾随换行的完整末行：可整体解析即消费，游标推进到 EOF（零重算稳定态）', async () => {
    const { statSync } = await import('node:fs')
    const filePath = join(dir, 'session.jsonl')
    const fullLine = JSON.stringify(subagentRegisteredEntry('sa-1')) + '\n'
    const tailLine = JSON.stringify(subagentSettledEntry('sa-1')) // 恰无尾随换行的完整行
    writeFileSync(filePath, fullLine + tailLine)
    const scan = scanRecordFamilyEntriesFromSessionFile(filePath)!
    expect(scan.entries).toHaveLength(2)
    expect((scan.entries[1] as { data?: { kind?: string } }).data?.kind).toBe('settled')
    expect(scan.nextOffset).toBe(statSync(filePath).size)
  })

  it('EOF 半行（写者并发观测窗口）：不消费、游标停残行起点（恒行边界）；追加完成后下轮续读拼齐收全', async () => {
    const { statSync } = await import('node:fs')
    const filePath = join(dir, 'session.jsonl')
    const fullLine = JSON.stringify(subagentRegisteredEntry('sa-1')) + '\n'
    // 字节级截半（截断点可能落在多字节字符中间——toString 往返会吞字节，直接持 Buffer 追加）
    const tailBytes = Buffer.from(JSON.stringify(subagentSettledEntry('sa-1')) + '\n', 'utf8')
    const half = tailBytes.subarray(0, Math.floor(tailBytes.length / 2))
    writeFileSync(filePath, fullLine)
    appendFileSync(filePath, half)
    const scan = scanRecordFamilyEntriesFromSessionFile(filePath)!
    expect(scan.entries).toHaveLength(1) // 半行不计入（等拼齐）
    expect(scan.nextOffset).toBe(fullLine.length) // 游标停残行起点 = 上一行边界，恒行边界
    // 写者补完剩余字节 → 续读从残行起点拼齐整行收全
    appendFileSync(filePath, tailBytes.subarray(half.length))
    const resume = scanRecordFamilyEntriesFromSessionFile(filePath, scan.nextOffset)!
    expect(resume.entries).toHaveLength(1)
    expect((resume.entries[0] as { data?: { kind?: string } }).data?.kind).toBe('settled')
    expect(resume.nextOffset).toBe(statSync(filePath).size)
  })

  it('续读窗口文件缺失 → 空条目且游标原地不动（不归零——重写后文件不得被当增量续读）', () => {
    const filePath = join(dir, 'session.jsonl')
    writeFileSync(filePath, sessionLine(subagentRegisteredEntry('sa-1')))
    const first = scanRecordFamilyEntriesFromSessionFile(filePath)!
    rmSync(filePath)
    expect(scanRecordFamilyEntriesFromSessionFile(filePath, first.nextOffset)).toEqual({
      entries: [],
      nextOffset: first.nextOffset,
      truncated: false,
    })
  })
})
describe('SessionEventProjection（冷启动 + 推送增量 + dispose）', () => {
  let dir: string
  let recordsDir: string
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'jp-proj-'))
    recordsDir = join(dir, 'records')
    mkdirSync(recordsDir, { recursive: true })
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('冷启动：attach 全量读事件流 → 合并快照（entry 批先行喂 v2 条目）', () => {
    writeFileSync(join(recordsDir, 'sa-1.events'), recordRunLogLines('sa-1', [createdEvent('sa-1')]).join('\n') + '\n')
    const projection = new SessionEventProjection({
      sessionId: 's1',
      recordsDir,
      onProjectionChange: () => {},
    })
    try {
      projection.applyEntryBatch([subagentRegisteredEntry('sa-1')])
      projection.attach()
      expect(projection.subagents.get('sa-1')).toMatchObject({ subagentId: 'sa-1', status: 'running' })
    } finally {
      projection.dispose()
    }
  })

  it('推送增量：applyLogReport 喂入追加事件 → fold 推进 → onChange 驱动', () => {
    writeFileSync(join(recordsDir, 'sa-1.events'), recordRunLogLines('sa-1', [createdEvent('sa-1')]).join('\n') + '\n')
    const onChange = vi.fn()
    const projection = new SessionEventProjection({
      sessionId: 's1',
      recordsDir,
      onProjectionChange: onChange,
    })
    try {
      projection.applyEntryBatch([subagentRegisteredEntry('sa-1')])
      projection.attach()
      expect(projection.subagents.get('sa-1')?.status).toBe('running')
      onChange.mockClear()
      appendFileSync(join(recordsDir, 'sa-1.events'), `${recordEventLine(settledSubagentEvent())}\n`)
      expect(projection.applyLogReport(runLogReport('record', 'sa-1', [settledSubagentEvent()]))).toBe(true)
      expect(projection.subagents.get('sa-1')?.status).toBe('idle')
      expect(projection.subagents.get('sa-1')?.stopReason).toBe('completed')
      expect(onChange).toHaveBeenCalled()
    } finally {
      projection.dispose()
    }
  })

  it('dispose 后停增量（推送喂入不复活派生视图）', () => {
    const projection = new SessionEventProjection({
      sessionId: 's1',
      recordsDir,
      onProjectionChange: () => {},
    })
    projection.dispose()
    expect(projection.applyLogReport(runLogReport('record', 'sa-1', [createdEvent('sa-1')]))).toBe(false)
  })

  it('核对正向：文件追加事件后续读捕获', () => {
    writeFileSync(join(recordsDir, 'sa-1.events'), recordRunLogLines('sa-1', [createdEvent('sa-1')]).join('\n') + '\n')
    const projection = new SessionEventProjection({
      sessionId: 's1',
      recordsDir,
      onProjectionChange: () => {},
    })
    try {
      projection.applyEntryBatch([subagentRegisteredEntry('sa-1')])
      projection.attach()
      expect(projection.subagents.get('sa-1')?.status).toBe('running')
      appendFileSync(join(recordsDir, 'sa-1.events'), `${recordEventLine(settledSubagentEvent())}\n`)
      projection.reconcileEventSources()
      expect(projection.subagents.get('sa-1')?.status).toBe('idle')
    } finally {
      projection.dispose()
    }
  })

  it('核对反向（删档降级）：事件文件被删除 → 记录保留按 entry 末态呈现，fold/游标失效清理无滞留', () => {
    writeFileSync(join(recordsDir, 'sa-1.events'), recordRunLogLines('sa-1', [createdEvent('sa-1')]).join('\n') + '\n')
    const projection = new SessionEventProjection({
      sessionId: 's1',
      recordsDir,
      onProjectionChange: () => {},
    })
    try {
      projection.applyEntryBatch([subagentRegisteredEntry('sa-1')])
      projection.attach()
      rmSync(join(recordsDir, 'sa-1.events'))
      projection.reconcileEventSources()
      expect(projection.sources.recordFolds.has('sa-1')).toBe(false)
      expect(projection.subagents.get('sa-1')).toMatchObject({ subagentId: 'sa-1', status: 'running' })
    } finally {
      projection.dispose()
    }
  })

  it('核对反向（readdir EIO 分通道负判定）：IO 真故障不判删档（fold 保留）+ warn 留痕', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    writeFileSync(join(recordsDir, 'sa-1.events'), recordRunLogLines('sa-1', [createdEvent('sa-1')]).join('\n') + '\n')
    const projection = new SessionEventProjection({
      sessionId: 's1',
      recordsDir,
      onProjectionChange: () => {},
    })
    try {
      projection.applyEntryBatch([subagentRegisteredEntry('sa-1')])
      projection.attach()
      const fs = await import('node:fs')
      const readdirSpy = vi.spyOn(fs, 'readdirSync').mockImplementation(() => {
        const err = new Error('input/output error') as Error & { code: string }
        err.code = 'EIO'
        throw err
      })
      try {
        projection.reconcileEventSources()
      } finally {
        readdirSpy.mockRestore()
      }
      expect(projection.sources.recordFolds.has('sa-1')).toBe(true)
      expect(warnSpy.mock.calls.some((args) => String(args[0]).includes('readdir failed'))).toBe(true)
    } finally {
      warnSpy.mockRestore()
      projection.dispose()
    }
  })

  it('降级投影升级走「补源 + 续读」：attachEventSources 原位接线（同实例，V8 无丢弃重建形态）', () => {
    const projection = new SessionEventProjection({
      sessionId: 's1',
      recordsDir: undefined,
      onProjectionChange: () => {},
    })
    try {
      projection.applyEntryBatch([subagentRegisteredEntry('sa-1')])
      expect(projection.hasEventSources()).toBe(false)
      writeFileSync(join(recordsDir, 'sa-1.events'), recordRunLogLines('sa-1', [createdEvent('sa-1')]).join('\n') + '\n')
      projection.attachEventSources({ recordsDir })
      expect(projection.hasEventSources()).toBe(true)
      expect(projection.subagents.get('sa-1')).toMatchObject({ subagentId: 'sa-1', status: 'running' })
      expect(projection.sources.recordFolds.has('sa-1')).toBe(true)
    } finally {
      projection.dispose()
    }
  })
})

// ── [subagent-observability u3 F4] resolveSubagentLastTurn 直测（wire 产出单点）──
// 锚定 turnReceipt 回执帧 → Subagent.lastTurn 的 8 字段条件展开（投影输入含
// lastTurn 变化能否到达 wire 的第一环——展开漏字段/缺字段产键都是红点判据失真）。

describe('resolveSubagentLastTurn（turnReceipt → lastTurn 条件展开）', () => {
  it('turnReceipt 缺席 → undefined（从未收尾/存量旧流——wire 不产空对象）', () => {
    expect(resolveSubagentLastTurn(undefined)).toBeUndefined()
  })

  it('8 字段条件展开：在场事实字段逐一透出（resultSummary 映射为 result）', () => {
    const lastTurn = resolveSubagentLastTurn({
      type: 'subagent-turn-ended',
      seq: 4,
      ts: 4000,
      turn: 2,
      stopReason: 'stop',
      engineStopReason: 'stop',
      failure: { class: 'provider', kind: 'rate_limited', retryable: 'conditional', retryAfterMs: 1200, raw: '429' },
      promptDisposition: 'handled',
      resultSummary: 'round reply',
      turns: 3,
      totalTokens: 500,
      usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, total: 4 },
      retryAttempts: 2,
      observations: ['structured output was not invoked'],
    })
    expect(lastTurn).toEqual({
      engineStopReason: 'stop',
      failure: { class: 'provider', kind: 'rate_limited', retryable: 'conditional', retryAfterMs: 1200, raw: '429' },
      promptDisposition: 'handled',
      result: 'round reply',
      turns: 3,
      usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, total: 4 },
      retryAttempts: 2,
      observations: ['structured output was not invoked'],
    })
  })

  it('缺席字段不产键（条件展开——最小回执帧只透出在场事实，无 undefined 值键）', () => {
    const lastTurn = resolveSubagentLastTurn({
      type: 'subagent-turn-ended',
      seq: 1,
      ts: 1000,
      turn: 1,
      turns: 1,
      totalTokens: 0,
    })
    // turns 是帧必填事实 → 透出；其余 7 字段缺席 → 不产键（含 undefined 值键）。
    expect(lastTurn).toEqual({ turns: 1 })
    expect(Object.keys(lastTurn!)).toEqual(['turns'])
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('projection-bus-view', () => {
describe('createProjectionBusView：state_changed 拦截 tap（D4 写 2 挂接点）', () => {
  it('state_changed + 合法 modelId：tap 触发 (sessionId, modelId)，帧序先 publish 后 tap（MF9）', () => {
    const bus = makeFakeBus()
    const order: string[] = []
    bus.publish.mockImplementation(() => order.push('publish'))
    const onStateChanged = vi.fn(() => order.push('tap'))
    const view = createProjectionBusView(bus as unknown as IMessageBus, onStateChanged)

    view.publish(SID_m2, stateChangedMessage(MODEL_ID))

    expect(bus.publish).toHaveBeenCalledTimes(1)
    expect(bus.publish).toHaveBeenCalledWith(SID_m2, stateChangedMessage(MODEL_ID))
    expect(onStateChanged).toHaveBeenCalledTimes(1)
    expect(onStateChanged).toHaveBeenCalledWith(SID_m2, MODEL_ID)
    expect(order).toEqual(['publish', 'tap']) // 固定帧序：原序发布先于后置 tap
  })

  it('非 state_changed 类型（session.thinkingLevelSet）：publish 透传但不触发 tap', () => {
    const bus = makeFakeBus()
    const onStateChanged = vi.fn()
    const view = createProjectionBusView(bus as unknown as IMessageBus, onStateChanged)

    const msg = dirtyMessage('session.thinkingLevelSet', { sessionId: SID_m2, level: 'high' })
    view.publish(SID_m2, msg)

    expect(bus.publish).toHaveBeenCalledTimes(1)
    expect(bus.publish).toHaveBeenCalledWith(SID_m2, msg)
    expect(onStateChanged).not.toHaveBeenCalled()
  })

  it('modelId 检查：payload 缺失 / 非 string / 空串 → 不触发 tap（publish 仍透传）', () => {
    const bus = makeFakeBus()
    const onStateChanged = vi.fn()
    const view = createProjectionBusView(bus as unknown as IMessageBus, onStateChanged)

    const dirtyPayloads: unknown[] = [undefined, {}, { modelId: '' }, { modelId: 42 }, { modelId: null }]
    for (const payload of dirtyPayloads) {
      view.publish(SID_m2, dirtyMessage('session.state_changed', payload))
    }

    expect(bus.publish).toHaveBeenCalledTimes(dirtyPayloads.length)
    expect(onStateChanged).not.toHaveBeenCalled()
  })
})
describe('createProjectionBusView：其余 IMessageBus 方法透传', () => {
  it('subscribe/unsubscribe/unsubscribeAll/clearSession 逐项委托底层 bus，subscribe 返回值原样透传', () => {
    const bus = makeFakeBus()
    const view = createProjectionBusView(bus as unknown as IMessageBus, vi.fn())
    const ws: BusClient = { readyState: 1, send: vi.fn() }

    const subResult = view.subscribe(SID_m2, ws)
    view.unsubscribe(SID_m2, ws)
    view.unsubscribeAll(ws)
    view.clearSession(SID_m2)

    expect(bus.subscribe).toHaveBeenCalledWith(SID_m2, ws)
    expect(bus.unsubscribe).toHaveBeenCalledWith(SID_m2, ws)
    expect(bus.unsubscribeAll).toHaveBeenCalledWith(ws)
    expect(bus.clearSession).toHaveBeenCalledWith(SID_m2)
    expect(subResult).toEqual({ snapshot: [], stateSnapshot: [], lastSeq: 0 })
  })

  it('wrapped 对象不依赖 Facade 状态：同参数多次 publish 各自透传（memoize 归 Facade，此处只验视图无状态）', () => {
    const bus = makeFakeBus()
    const onStateChanged = vi.fn()
    const view = createProjectionBusView(bus as unknown as IMessageBus, onStateChanged)

    view.publish(SID_m2, stateChangedMessage(MODEL_ID))
    view.publish(SID_m2, stateChangedMessage('another/model'))

    expect(bus.publish).toHaveBeenCalledTimes(2)
    expect(onStateChanged).toHaveBeenCalledTimes(2)
    expect(onStateChanged).toHaveBeenNthCalledWith(2, SID_m2, 'another/model')
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-state-projection-query-wiring', () => {
afterEach(() => {
  _resetSessionStateQueryForTest()
})
describe('SessionStateProjection 持有 SessionStateQuery（W2 接线）', () => {
  it('构造期创建查询服务并绑定为进程实例（模块槽返回同一实例）', () => {
    const pm = { getClient: vi.fn(() => undefined) } as unknown as IProcessManager
    const projection = new SessionStateProjection(makeDeps(pm))

    expect(projection.stateQuery).toBeDefined()
    expect(getSessionStateQuery()).toBe(projection.stateQuery)
  })

  it('查询的活跃判定走注入的 pm.getClient（spawn 风险点 1：禁 ensureActive）', async () => {
    const client = { id: 'c1' } as unknown as IPiEngine
    const getClient = vi.fn(() => client)
    const ensureActive = vi.fn()
    const pm = { getClient, ensureActive } as unknown as IProcessManager
    const projection = new SessionStateProjection(makeDeps(pm))

    // 有 client 但投影实例表未注册该 session → live 分支的第二条件不满足，落冷读分叉
    await expect(projection.stateQuery.getState('s1')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' })

    expect(getClient).toHaveBeenCalledWith('s1')
    expect(ensureActive).not.toHaveBeenCalled()
  })

  it('解绑后 getSessionStateQuery 返回 undefined（handler 走 unsupported 防御分支）', () => {
    const pm = { getClient: vi.fn(() => undefined) } as unknown as IProcessManager
    new SessionStateProjection(makeDeps(pm))
    expect(getSessionStateQuery()).toBeDefined()
    _resetSessionStateQueryForTest()
    expect(getSessionStateQuery()).toBeUndefined()
  })

  it('冷路径埋点接 runtime logger（设计 §3.1「可观测」栏：单次耗时 + 扫描目录数）', async () => {
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {})
    const pm = { getClient: vi.fn(() => undefined) } as unknown as IProcessManager
    const projection = new SessionStateProjection(makeDeps(pm))

    await expect(projection.stateQuery.getState('no-such-session')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' })

    expect(debugSpy).toHaveBeenCalledTimes(1)
    expect(debugSpy).toHaveBeenCalledWith('[session-state-query] cold read', {
      sessionId: 'no-such-session',
      source: 'disk-scan',
      durationMs: expect.any(Number),
      scannedDirCount: expect.any(Number),
      found: false,
    })
    debugSpy.mockRestore()
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-state-query', () => {
// ── 测试体 ─────────────────────────────────────────────────────────────

describe('SessionStateQuery.getState', () => {
  let dataDir: string
  let origDataDir: string | undefined

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'u-w2-getstate-'))
    origDataDir = process.env.TAIJI_AGENT_DATA_DIR
    process.env.TAIJI_AGENT_DATA_DIR = dataDir
    _resetSessionMetaCacheForTest()
    invalidateScanDirCache()
    btwRegistry.clear()
  })

  afterEach(() => {
    if (origDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
    else process.env.TAIJI_AGENT_DATA_DIR = origDataDir
    _resetSessionMetaCacheForTest()
    btwRegistry.clear()
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  // ── §7 验收项 1：fork 混合分支文件冷读 ──

  it('项1-a 打开冷线显示创建时模型 A（活跃路径逆读，非物理尾 B）', async () => {
    const fx = seedForkFixture(dataDir)
    btwRegistry.set(fx.linePiId, fx.lineFile)
    const pm = makeProcessTable()
    const { query } = makeQuery({ pm })

    const state = await query.getState(fx.linePiId)

    expect(state).toEqual({ sessionId: fx.linePiId, modelId: 'prov-a/model-a', thinkingLevel: 'high' })
    // 判别力自证：物理尾逆序第一条模型记录是 mcB（被撤分支）——本用例读到的不是它
    expect(state.modelId).not.toBe('prov-b/model-b')
    // 零 spawn（进程表断言）
    expect(pm.spawnCalls).toEqual([])
  })

  it('项1-b 重启后（注册表无记录 + 缓存清空 + 全新查询实例）再开线仍显示 A', async () => {
    const fx = seedForkFixture(dataDir)
    // 不填 btwRegistry = 重启后的线：BtwService.rebuildFromDisk() 只重建自己的 registry，
    // 不注册进 lifecycle.sessions，故注册表记录一路结构性缺席，走存储树布局定位。
    const first = makeQuery({ pm: makeProcessTable() })
    expect((await first.query.getState(fx.linePiId)).modelId).toBe('prov-a/model-a')

    // 「重启」的离线等价物：metaCache 清空（缓存不跨进程持久）+ 目录 TTL 缓存清空 +
    // 全新 SessionStateQuery 实例（无任何内存态继承）
    _resetSessionMetaCacheForTest()
    invalidateScanDirCache()
    const afterRestart = makeQuery({ pm: makeProcessTable() })
    const state = await afterRestart.query.getState(fx.linePiId)

    expect(state).toEqual({ sessionId: fx.linePiId, modelId: 'prov-a/model-a', thinkingLevel: 'high' })
  })

  it('项1-c 主会话再切 D 后线仍显示 A（线读自己的文件，不是主会话当前值）', async () => {
    const fx = seedForkFixture(dataDir)
    btwRegistry.set(fx.linePiId, fx.lineFile)
    const { query } = makeQuery({ pm: makeProcessTable() })
    expect((await query.getState(fx.linePiId)).modelId).toBe('prov-a/model-a')

    // 主会话之后又换过模型（追加到主文件）——线文件的活跃路径不变
    appendFileSync(fx.mainFile, `${modelChangeLine({ id: 'mcE', parentId: 'mcD' }, 'prov-e', 'model-e')}\n`)
    _resetSessionMetaCacheForTest()
    invalidateScanDirCache()

    // 主会话自身冷读反映最新值（对照：证明 fixture 真的在动）
    const mainState = await query.getState(fx.mainSid)
    expect(mainState.modelId).toBe('prov-e/model-e')
    // 线不受影响
    expect((await query.getState(fx.linePiId)).modelId).toBe('prov-a/model-a')
  })

  it('项1-d 门有判别力：fixture 的物理尾方向带 B 记录、末条是挂在 A 侧的 label', async () => {
    const fx = seedForkFixture(dataDir)
    const tail = readFileSync(fx.lineFile, 'utf8')
    // 被撤分支的 model_change B 在文件里（物理尾逆读会命中它 = 错值）
    expect(tail).toContain('model-b')
    // 末条 entry 是 label（父 = tlA，A 侧 trunk）——混合分支形态的结构证据
    const lastLine = tail.trimEnd().split('\n').at(-1) as string
    expect(JSON.parse(lastLine)).toMatchObject({ type: 'label', parentId: 'tlA' })
  })

  // ── §7 验收项 6：零 spawn ──

  it('项6-a 冷读不产生 pi 子进程（进程表断言：spawn 形态调用零次）', async () => {
    const fx = seedForkFixture(dataDir)
    btwRegistry.set(fx.linePiId, fx.lineFile)
    const pm = makeProcessTable()

    const { query } = makeQuery({ pm })
    const state = await query.getState(fx.linePiId)

    expect(state.modelId).toBe('prov-a/model-a')
    // 进程表：createSession / restoreSession / ensureProcess / withEphemeralPi / rekey 全部零调用
    expect(pm.spawnCalls).toEqual([])
    // 活跃判定走的是 getClient（风险点 1 的唯一合法入口），不是 ensureActive
    expect(pm.getClient).toHaveBeenCalledWith(fx.linePiId)
  })

  it('项6-b 活会话快照未就绪：无 restore/spawn + 应答字段缺省返回', async () => {
    const liveSid = '33333333-3333-4333-8333-333333333333'
    const pm = makeProcessTable([liveSid])
    // 活会话（有 client）但两实例快照都未就绪（.get() = undefined）
    const { query } = makeQuery({ pm, live: liveStatesStub(undefined, undefined) })

    const state = await query.getState(liveSid)

    // 字段缺省 = 未就绪（显式未知），不编码为 0/空串、不回退猜测
    expect(state).toEqual({ sessionId: liveSid })
    expect(state.modelId).toBeUndefined()
    expect(state.thinkingLevel).toBeUndefined()
    // 未就绪不得触发 restore（进程表断言）
    expect(pm.spawnCalls).toEqual([])
    // 未就绪不得回落到冷读（否则会把「活会话暂无快照」误报成文件值）
    expect(pm.getClient).toHaveBeenCalledWith(liveSid)
  })

  it('项6-c 活会话快照就绪：读实例快照，与 state_changed 同一数据源', async () => {
    const liveSid = '33333333-3333-4333-8333-333333333333'
    const pm = makeProcessTable([liveSid])
    const { query } = makeQuery({ pm, live: liveStatesStub('prov-live/model-live', 'medium') })

    const state = await query.getState(liveSid)

    expect(state).toEqual({ sessionId: liveSid, modelId: 'prov-live/model-live', thinkingLevel: 'medium' })
    expect(pm.spawnCalls).toEqual([])
  })

  it('项6-d 活会话只就绪一个维度：另一维缺省（字段级，不打包兜底）', async () => {
    const liveSid = '33333333-3333-4333-8333-333333333333'
    const pm = makeProcessTable([liveSid])
    const { query } = makeQuery({ pm, live: liveStatesStub('prov-live/model-live', undefined) })
    const state = await query.getState(liveSid)
    expect(state).toEqual({ sessionId: liveSid, modelId: 'prov-live/model-live' })
  })

  it('项6-e 已注册但进程已退出（getClient undefined）：回落冷读文件，不 restore', async () => {
    const fx = seedForkFixture(dataDir)
    const pm = makeProcessTable() // liveSids 空 = 进程已退出
    // 实例快照仍在（registered 过），但 client 没了 → 必须走冷读
    const { query } = makeQuery({ pm, live: liveStatesStub('prov-stale/model-stale', 'low') })

    const state = await query.getState(fx.mainSid)

    expect(state).toEqual({ sessionId: fx.mainSid, modelId: 'prov-d/model-d', thinkingLevel: 'high' })
    expect(pm.spawnCalls).toEqual([])
  })

  // ── 会话不存在 / 主会话冷读分叉 ──

  it('会话不存在：两段扫描 + btw 注册表都未命中 → SESSION_NOT_FOUND 结构化错误', async () => {
    const { query } = makeQuery({ pm: makeProcessTable() })
    await expect(query.getState('44444444-4444-4444-8444-444444444444')).rejects.toBeInstanceOf(SessionNotFoundError)
    await expect(query.getState('55555555-5555-4555-8555-555555555555')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' })
  })

  it('主会话冷读：段 1 缓存未命中 → 段 2 全扫命中', async () => {
    const fx = seedForkFixture(dataDir)
    // 预填 sessionMetaCache 后清空，确保段 1 miss（段 2 才被走到）
    expect(scanPiSessions({ force: true }).length).toBe(1)
    _resetSessionMetaCacheForTest()
    invalidateScanDirCache()

    const { query, traces } = makeQuery({ pm: makeProcessTable() })
    const state = await query.getState(fx.mainSid)

    expect(state).toEqual({ sessionId: fx.mainSid, modelId: 'prov-d/model-d', thinkingLevel: 'high' })
    expect(traces).toHaveLength(1)
    expect(traces[0]).toMatchObject({ sessionId: fx.mainSid, source: 'disk-scan', found: true })
    // 扫描目录数 = 该轮枚举的 cwd 分组目录数（fixture 只有 1 个 cwd 分组）
    expect(traces[0].scannedDirCount).toBe(1)
    expect(sessionScanDirCount.last).toBe(1)
  })

  it('主会话冷读：段 1 缓存命中 → 不发生磁盘扫描（埋点 source=meta-cache、目录数 0）', async () => {
    const fx = seedForkFixture(dataDir)
    // 段 1 前置：先跑一次全扫把 meta 填进 sessionMetaCache
    expect(scanPiSessions({ force: true }).length).toBe(1)
    expect(findCachedSessionFileById(fx.mainSid)).toBe(fx.mainFile)

    const { query, traces } = makeQuery({ pm: makeProcessTable() })
    const state = await query.getState(fx.mainSid)

    expect(state).toEqual({ sessionId: fx.mainSid, modelId: 'prov-d/model-d', thinkingLevel: 'high' })
    expect(traces[0]).toMatchObject({ source: 'meta-cache', scannedDirCount: 0, found: true })
  })

  it('文件在但无模型记录：显式未知（字段缺省），不猜、不报错', async () => {
    const sid = '66666666-6666-4666-8666-666666666666'
    const cwdGroup = 'b1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2'
    writeJsonl(join(dataDir, 'agent', 'sessions', cwdGroup, `${sid}.jsonl`), [
      headerLine(sid, '/tmp/proj'),
      entryLine('session_info', { id: 's1' }),
    ])
    invalidateScanDirCache()

    const { query } = makeQuery({ pm: makeProcessTable() })
    const state = await query.getState(sid)

    expect(state).toEqual({ sessionId: sid })
    expect(state.modelId).toBeUndefined()
  })

  // ── 冷路径埋点 ──

  it('埋点：单次耗时 + 扫描目录数 + 定位来源三字段齐录', async () => {
    const fx = seedForkFixture(dataDir)
    btwRegistry.set(fx.linePiId, fx.lineFile)
    let clock = 1000
    const { query, traces } = makeQuery({ pm: makeProcessTable(), now: () => (clock += 7) })

    await query.getState(fx.linePiId)

    expect(traces).toHaveLength(1)
    expect(traces[0]).toMatchObject({ sessionId: fx.linePiId, source: 'btw-registry', scannedDirCount: 0, found: true })
    // 耗时 = 注入时钟的增量（确定性，不依赖真实挂钟）
    expect(traces[0].durationMs).toBe(7)
  })

  it('埋点：未命中也留痕（found=false，供「SESSION_NOT_FOUND 频度」归因）', async () => {
    const { query, traces } = makeQuery({ pm: makeProcessTable() })
    await expect(query.getState('44444444-4444-4444-8444-444444444444')).rejects.toBeInstanceOf(SessionNotFoundError)
    expect(traces).toEqual([expect.objectContaining({ source: 'disk-scan', found: false, scannedDirCount: 0 })])
  })

  it('埋点回调缺省时不抛（生产未注入 logger 的形态）', async () => {
    const fx = seedForkFixture(dataDir)
    btwRegistry.set(fx.linePiId, fx.lineFile)
    const query = new SessionStateQuery({
      getClient: () => undefined,
      getReplicatedStates: () => undefined,
      locateMainSessionFileFromCache: (sid) => findCachedSessionFileById(sid),
      locateMainSessionFileFromDisk: (sid) => findScannedSessionFileById(sid),
      locateBtwLineFile: (sessionId) => btwRegistry.get(sessionId),
      locateBtwLineFileByLayout: (sessionId) => findBtwLineFileByLayout(sessionId),
    })
    await expect(query.getState(fx.linePiId)).resolves.toMatchObject({ modelId: 'prov-a/model-a' })
  })

  // ── 判别顺序（dmg-r1-3：surface 判别 → 段 1 → 段 2 → btw 布局兜底）──

  it('判别顺序：主会话段 2 命中即止，不枚举 btw 存储树（布局兜底沉到最后）', async () => {
    const fx = seedForkFixture(dataDir)
    // 段 1 miss（缓存空）→ 段 2 全扫命中主会话
    const { query, traces, layoutCalls } = makeQuery({ pm: makeProcessTable() })

    const state = await query.getState(fx.mainSid)

    expect(state.modelId).toBe('prov-d/model-d')
    // 布局兜底只在两段均未命中后调：主会话段 2 已命中，存储树零枚举
    expect(layoutCalls).toEqual([])
    expect(traces[0]).toMatchObject({ source: 'disk-scan', found: true })
    // 埋点只含段 2 全扫的 cwd 分组目录数（fixture 1 个分组）
    expect(traces[0].scannedDirCount).toBe(1)
  })

  it('埋点计数经段 2 注入缝返回值取得（不反向探 infra 模块级 sessionScanDirCount）', async () => {
    const fx = seedForkFixture(dataDir)
    // 段 2 缝注入带计数桩（计数 7 = fixture 不可能出现的值）：埋点 scannedDirCount 来自
    // 注入缝返回值而非 infra 全局——services → infra 只走 deps 注入缝单向流动，与
    // locateBtwLineFileByLayout 的 { filePath, scannedDirCount } 同构
    const globalCountBefore = sessionScanDirCount.last
    const { query, traces, layoutCalls } = makeQuery({
      pm: makeProcessTable(),
      diskLocate: () => ({ filePath: fx.mainFile, scannedDirCount: 7 }),
    })

    const state = await query.getState(fx.mainSid)

    expect(state).toEqual({ sessionId: fx.mainSid, modelId: 'prov-d/model-d', thinkingLevel: 'high' })
    expect(traces[0]).toMatchObject({ source: 'disk-scan', found: true, scannedDirCount: 7 })
    // 本轮未发生真实扫描：infra 全局计数器未被触碰（计数来源 = 注入缝返回值）
    expect(sessionScanDirCount.last).toBe(globalCountBefore)
    expect(layoutCalls).toEqual([])
  })

  it('判别顺序：btw 线重启后（注册表无记录）段 1/段 2 miss 后才走布局兜底，埋点计入布局枚举目录数', async () => {
    const fx = seedForkFixture(dataDir)
    // 不填 btwRegistry = 重启后的线：注册表判别 miss → 段 1 miss → 段 2 全扫 miss
    // （线文件构造性不在 scanPiSessions 范围）→ 布局兜底命中
    const { query, traces, layoutCalls } = makeQuery({ pm: makeProcessTable() })

    const state = await query.getState(fx.linePiId)

    expect(state).toEqual({ sessionId: fx.linePiId, modelId: 'prov-a/model-a', thinkingLevel: 'high' })
    // 布局兜底确实被走到（两段 miss 之后），且只走一次
    expect(layoutCalls).toEqual([fx.linePiId])
    expect(traces[0]).toMatchObject({ sessionId: fx.linePiId, source: 'btw-registry', found: true })
    // 埋点 scannedDirCount = 段 2 全扫的 cwd 分组目录数（1）+ 布局兜底枚举的 mainSid
    // 会话目录数（1）——布局枚举成本必须可观测（设计 §3.1 四要素重审取数来源）
    expect(traces[0].scannedDirCount).toBe(2)
  })

  // ── btw 线定位的两级（注册表记录 / 存储树布局）──

  it('btw 线：注册表记录命中（lifecycle.get(sessionId).sessionFilePath）即用，不碰布局定位', async () => {
    const fx = seedForkFixture(dataDir)
    btwRegistry.set(fx.linePiId, fx.lineFile)
    const { query, layoutCalls } = makeQuery({ pm: makeProcessTable() })

    expect((await query.getState(fx.linePiId)).modelId).toBe('prov-a/model-a')
    // 注册表判别是冷读第一步（廉价内存读）：命中即止，不得枚举存储树（dmg-r1-3 判别顺序）
    expect(layoutCalls).toEqual([])
    // 布局定位读的是同一个文件（两级寻址等价性的直接证据）
    expect(findBtwLineFileByLayout(fx.linePiId).filePath).toBe(fx.lineFile)
  })

  it('btw 线：注册表无记录（重启后 rebuildFromDisk 不注册进 lifecycle）→ 存储树布局定位兜底', async () => {
    const fx = seedForkFixture(dataDir)
    // 不填 btwRegistry = 重启后的线（BtwService.registry 有、lifecycle.sessions 无）
    const { query } = makeQuery({ pm: makeProcessTable() })

    const state = await query.getState(fx.linePiId)

    expect(state).toEqual({ sessionId: fx.linePiId, modelId: 'prov-a/model-a', thinkingLevel: 'high' })
  })

  it('btw 线：两级都未命中（线文件不在磁盘）→ SESSION_NOT_FOUND，不猜路径', async () => {
    const { query } = makeQuery({ pm: makeProcessTable() })
    await expect(query.getState('55555555-5555-4555-8555-555555555555')).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' })
  })
})
// ── findBtwLineFileByPiSessionId 命名形态直测（重启后布局兜底寻址）──────────────────
//
// 覆盖 pi forkFrom 实盘命名修复：定位器须同时命中两种文件名形态，防「重启后线寻址
// 结构性失败 → session.getState(线) 恒 SESSION_NOT_FOUND」回归（D3 真机验收 A11 缺陷 1）。

describe('findBtwLineFileByPiSessionId 命名形态', () => {
  let dataDir: string
  let origDataDir: string | undefined

  /** 在 `<dataDir>/ext-sessions/<mainSid>/btw/` 下写一个（可为空的）线文件并返回路径 */
  function writeLineFile(mainSid: string, fileName: string): string {
    const file = join(dataDir, 'ext-sessions', mainSid, 'btw', fileName)
    writeJsonl(file, [headerLine('77777777-7777-4777-8777-777777777777', '/tmp/proj')])
    return file
  }

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'u-w2-btw-locate-'))
    origDataDir = process.env.TAIJI_AGENT_DATA_DIR
    process.env.TAIJI_AGENT_DATA_DIR = dataDir
  })

  afterEach(() => {
    if (origDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
    else process.env.TAIJI_AGENT_DATA_DIR = origDataDir
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('时间戳前缀命名（pi forkFrom 实盘形态）命中', () => {
    const linePiId = '22222222-2222-4222-8222-222222222222'
    const file = writeLineFile('11111111-1111-4111-8111-111111111111', `2026-10-24T13-00-44-583Z_${linePiId}.jsonl`)

    expect(findBtwLineFileByPiSessionId(linePiId)).toBe(file)
  })

  it('精确命名（历史形态 <piSessionId>.jsonl）同样命中（双形态兼容）', () => {
    const linePiId = '22222222-2222-4222-8222-222222222222'
    const file = writeLineFile('11111111-1111-4111-8111-111111111111', `${linePiId}.jsonl`)

    expect(findBtwLineFileByPiSessionId(linePiId)).toBe(file)
  })

  it('同 id 多条命中（精确名 + 时间戳前缀）取最新 mtime 的文件', () => {
    const linePiId = '22222222-2222-4222-8222-222222222222'
    const old = writeLineFile('11111111-1111-4111-8111-111111111111', `${linePiId}.jsonl`)
    const fresh = writeLineFile('11111111-1111-4111-8111-111111111111', `2026-10-24T13-00-44-583Z_${linePiId}.jsonl`)
    // mtime 造差：old 置为过去，fresh 保持刚落盘的 now
    const past = new Date(Date.now() - 60_000)
    utimesSync(old, past, past)

    expect(findBtwLineFileByPiSessionId(linePiId)).toBe(fresh)
  })

  it('反向后缀形态（<piSessionId>_其他.jsonl）不命中（只认「前缀_」方向）', () => {
    const linePiId = '22222222-2222-4222-8222-222222222222'
    writeLineFile('11111111-1111-4111-8111-111111111111', `${linePiId}_2026-10-24T13-00-44-583Z.jsonl`)

    expect(findBtwLineFileByPiSessionId(linePiId)).toBeUndefined()
  })

  it('线文件不存在 → undefined（不猜路径、不抛）', () => {
    expect(findBtwLineFileByPiSessionId('22222222-2222-4222-8222-222222222222')).toBeUndefined()
  })
})
});
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('trace-parity', () => {
describe('A24 探针 P1：RPC 录制产物 vs 文件直读产物 SessionEntry 序列逐条 diff 为空', () => {
  // [2026-09 测试舰队审查 r2-23] 「录制 fixture 清单完整」恒真用例已删（清单写死 3 断言 3，
  // 不具备防漂移能力——真正的 fixture 漂移防护由 it.each 读文件失败翻红承担）。

  it.each(RECORDED_SESSIONS)('%s —— parity diff 为空（$note）', ({ name }) => {
    const raw = JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf-8')) as {
      response: { data: { entries: unknown[]; leafId: string | null } }
    }
    const rpcEntries = raw.response.data.entries
    expect(rpcEntries.length).toBeGreaterThan(0) // 录制产物非空（防静默录到 boot session）

    const snapshot = buildTraceSnapshotFromFile(name, join(FIXTURES, `${name}.jsonl`), store)

    // 1. 核心 parity：entry 序列逐条 deep-equal（顺序 + 内容全等）
    expect(snapshot.entries).toHaveLength(rpcEntries.length)
    const diffs = diffEntries(rpcEntries, snapshot.entries)
    expect(diffs, `parity diff 非空（A1 决策需重审）:\n${diffs.join('\n')}`).toEqual([])

    // 2. 录制文件无坏行（RPC 路径 pi 静默跳过坏行会造成假 parity——文件侧必须确认无坏行）
    expect(snapshot.malformed).toEqual([])

    // 3. header 一致性：文件首行 header 的 id 与 entries 的链根对应（RPC 不含 header，
    //    路径 A 由端口补读——此断言锁定补读来源与 RPC 同一文件）
    expect(snapshot.header?.id).toBeDefined()

    // 4. leafId 不变量：pi 返回的 leafId = 文件末条带 id entry 的 id（线性链语义）
    const lastWithId = [...snapshot.entries].reverse().find((e) => typeof (e as { id?: unknown }).id === 'string') as { id: string } | undefined
    expect(raw.response.data.leafId).toBe(lastWithId?.id)
  })

  it('覆盖范围：三个 session 合计 entry 数 ≥ 100（防 fixture 退化为玩具样本）', () => {
    let total = 0
    for (const { name } of RECORDED_SESSIONS) {
      const raw = JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf-8')) as {
        response: { data: { entries: unknown[] } }
      }
      total += raw.response.data.entries.length
    }
    expect(total).toBeGreaterThanOrEqual(100)
  })
})
});
});
afterEach(() => {
  _resetSessionMetaCacheForTest()
  invalidateScanDirCache()
})
})

// ======================================================================
// ← src/services/session/__tests__/history-bundle.test.ts
// ======================================================================
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('history-bundle', () => {
beforeEach(() => {
  if (INITIAL_DATA_DIR === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = INITIAL_DATA_DIR
})


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。


// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← src/services/session/__tests__/history-budget-window.test.ts
//   （turn-boundary-index 重写：预算窗口语义改在索引快照上断言——退役纯函数
//   applyHistoryBudgetWindow 的语义由 history-reader selectIndexWindow 承载，
//   快照 turns 手工构造，逐条对应原断言①-④与病态兜底）
// ======================================================================

// ── fixture 工厂（索引窗口纯函数段：turn 记录手工构造）──────────────

let seq = 0

/** 一条索引 turn 记录（entryId/偏移/预算字节按测试语义给定）。 */
function turnRecord(entryId: string, budgetBytes: number): { entryId: string; byteOffset: number; byteLength: number; budgetBytes: number } {
  seq += 1
  return { entryId, byteOffset: seq * 1000, byteLength: budgetBytes + 1, budgetBytes }
}

/** 手工索引快照（只含窗口选择消费的字段：turns）。 */
function snapshotOf(turns: Array<ReturnType<typeof turnRecord>>): TurnIndexSnapshot {
  return { fileSize: 0, mtimeMs: 0, scannedOffset: 0, turns }
}

/** 波浪线口径对齐断言辅助：窗口内 budgetBytes 合计。 */
function windowBytes(turns: Array<ReturnType<typeof turnRecord>>, start: number, end: number): number {
  return turns.slice(start, end).reduce((acc, t) => acc + t.budgetBytes, 0)
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('history-budget-window（索引窗口选择语义）', () => {
describe('断言①：预算内不截断（truncated:false，A6 回归）', () => {
  it('5 turns 全部入窗（<20 turns 且 <640KB）→ 窗口含全部、loadedTurns=5、truncated=false', () => {
    const turns = Array.from({ length: 5 }, (_, i) => turnRecord(`t${i}`, 100))

    const selected = selectIndexWindow(snapshotOf(turns), undefined)

    expect(selected.truncated).toBe(false)
    expect(selected.windowTurns).toEqual(turns) // 全量入选（窗口 = turns.slice(0)）
    expect(selected.loadedTurns).toBe(5)
  })

  it('恰好 20 turns 且字节未超 → 仍不截断（边界内）', () => {
    const turns = Array.from({ length: HISTORY_BUDGET.RECENT_TURNS }, (_, i) => turnRecord(`t${i}`, 100))

    const selected = selectIndexWindow(snapshotOf(turns), undefined)

    expect(selected.truncated).toBe(false)
    expect(selected.windowTurns).toHaveLength(HISTORY_BUDGET.RECENT_TURNS)
    expect(selected.loadedTurns).toBe(HISTORY_BUDGET.RECENT_TURNS)
  })
})
describe('断言②：超预算截断（truncated:true + loadedTurns 正确）', () => {
  it('30 turns（turn 数超 20）→ 最近 20 turns、truncated:true（窗口起点 = 从尾数第 20 个边界）', () => {
    const turns = Array.from({ length: 30 }, (_, i) => turnRecord(`t${i}`, 100))

    const selected = selectIndexWindow(snapshotOf(turns), undefined)

    expect(selected.truncated).toBe(true)
    expect(selected.loadedTurns).toBe(20)
    // 窗口 = 最新 20 个 turn（t10..t29），恒含最新 turn（尾部不丢）
    expect(selected.windowTurns[0].entryId).toBe('t10')
    expect(selected.windowTurns.at(-1)?.entryId).toBe('t29')
  })

  it('字节预算截断：12 turns 每条 ~100KB → 只放最近 6 turns（640KB 帽）', () => {
    const big = 100 * 1024
    const turns = Array.from({ length: 12 }, (_, i) => turnRecord(`big-${i}`, big))

    const selected = selectIndexWindow(snapshotOf(turns), undefined)

    expect(selected.truncated).toBe(true)
    // 从新到旧累加：每 turn ≈ 100KB，640KB 帽容纳 6 个 turn（第 7 个超）
    expect(selected.loadedTurns).toBe(6)
    // 窗口字节 ≤ 预算（实现精确逐 turn 计入 budgetBytes）
    expect(windowBytes(turns, turns.length - selected.loadedTurns, turns.length)).toBeLessThanOrEqual(HISTORY_BUDGET.MAX_BYTES)
    // 窗口 = 最新 6 个 turn（big-6..big-11）
    expect(selected.windowTurns[0].entryId).toBe('big-6')
  })

  it('40 turns → loadedTurns=20（窗口选择恒从尾向前）', () => {
    const turns = Array.from({ length: 40 }, (_, i) => turnRecord(`t${i}`, 100))
    const selected = selectIndexWindow(snapshotOf(turns), undefined)
    expect(selected.loadedTurns).toBe(20)
    expect(selected.truncated).toBe(true)
  })
})
describe('断言③：单 turn 超预算完整放行', () => {
  it('唯一 turn 自身超 640KB → 完整放行、truncated:false（首 turn 豁免）', () => {
    const turn = [turnRecord('huge', 700 * 1024)]

    const selected = selectIndexWindow(snapshotOf(turn), undefined)

    expect(selected.windowTurns).toEqual(turn)
    expect(selected.truncated).toBe(false)
    expect(selected.loadedTurns).toBe(1)
  })

  it('最新 turn 超预算 + 更早 2 个小 turn → 窗口只含大 turn、truncated:true（字节如实超出）', () => {
    const turns = [turnRecord('old-1', 100), turnRecord('old-2', 100), turnRecord('huge', 700 * 1024)]

    const selected = selectIndexWindow(snapshotOf(turns), undefined)

    expect(selected.truncated).toBe(true)
    expect(selected.loadedTurns).toBe(1)
    expect(selected.windowTurns.map((t) => t.entryId)).toEqual(['huge'])
    // 字节统计如实反映超出：窗口 budgetBytes > 预算（首 turn 豁免）
    expect(windowBytes(turns, turns.length - selected.loadedTurns, turns.length)).toBeGreaterThan(HISTORY_BUDGET.MAX_BYTES)
  })
})
describe('断言④：窗口起点恒在 turn 边界（entry 原子性）', () => {
  it('窗口 = 完整 turn 记录切片：字节读区间由边界偏移围成（含首条 turn 时从 byte 0 读前导段）', () => {
    const turns = Array.from({ length: 25 }, (_, i) => turnRecord(`t${i}`, 100))

    const selected = selectIndexWindow(snapshotOf(turns), undefined)

    expect(selected.truncated).toBe(true)
    expect(selected.windowTurns).toHaveLength(20)
    // 窗口起点 = turn 边界记录（非 turn 中间切片）；首条 turn 窗口才从 byte 0 读
    expect(selected.startByte).toBe(turns[5].byteOffset)
    // cursor 窗口：endByte = cursor turn 起点（cursor turn 只进校验集合）
    const cursorSelected = selectIndexWindow(snapshotOf(turns), 10, { limitTurns: 2 })
    expect(cursorSelected.windowTurns.map((t) => t.entryId)).toEqual(['t8', 't9'])
    expect(cursorSelected.cursorTurn?.entryId).toBe('t10')
    expect(cursorSelected.endByte).toBe(turns[10].byteOffset)
    expect(cursorSelected.truncated).toBe(true)
  })

  it('cursor 为最早 turn → 锚前无 turn（loadedTurns=0，调用方按翻页到头返回空页）', () => {
    const turns = [turnRecord('t0', 100), turnRecord('t1', 100)]
    const selected = selectIndexWindow(snapshotOf(turns), 0, { limitTurns: 2 })
    expect(selected.loadedTurns).toBe(0)
    expect(selected.windowTurns).toEqual([])
    expect(selected.truncated).toBe(false)
  })
})
describe('病态输入兜底', () => {
  it('空 turns → 全零结果（零 turn 走尾读兼容分支的索引侧形态）', () => {
    const selected = selectIndexWindow(snapshotOf([]), undefined)
    expect(selected.windowTurns).toEqual([])
    expect(selected.truncated).toBe(false)
    expect(selected.loadedTurns).toBe(0)
  })
})
});

// ======================================================================
// ← src/services/session/__tests__/history-rebuild.test.ts
//   （turn-boundary-index 重写：旧三分支重建/缓存/后台任务测试随 D4 退役；本段改载
//   SessionHistoryReader 索引窗口编排测试——真实 JSONL fixture 驱动，索引落共享 tmp
//   dataDir 的 history-index 域（fs-guard 白名单内），sessionId 每用例唯一防 store
//   内存态跨用例污染）
// ======================================================================



/** pi message entry JSONL 行（turn 边界 = role:'user'）。 */
function entryLine(id: string, role: 'user' | 'assistant' | 'toolResult', text: string): string {
  const message = role === 'toolResult'
    ? { role, toolCallId: `tc-${id}`, toolName: 'bash', content: [{ type: 'text', text }] }
    : { role, content: [{ type: 'text', text }] }
  return JSON.stringify({ type: 'message', id, parentId: null, timestamp: '2026-11-03T00:00:00.000Z', message })
}

function headerLine(sid: string): string {
  return JSON.stringify({ type: 'session', id: sid, version: 3 })
}

/** 测试用 fake convertHistory：entry.message 体 → Message（text 拼接），供内容断言。 */
function fakeConvertHistory(raw: unknown[]): Message[] {
  return raw.map((m, i) => {
    const body = m as { role?: string; content?: unknown }
    const text = Array.isArray(body.content)
      ? body.content
          .map((c) => (typeof c === 'object' && c !== null && (c as { text?: unknown }).text != null ? String((c as { text: unknown }).text) : ''))
          .join('')
      : String(body.content ?? '')
    return { id: `m-${i}`, role: body.role, content: text, status: 'complete', timestamp: 1 } as Message
  })
}

let fixtureSeq = 0

/** 唯一 sessionId（防共享 tmp dataDir 上 store 内存态/磁盘索引的跨用例污染）。 */
function uniqueSid(prefix: string): string {
  return `${prefix}-${++fixtureSeq}`
}

/**
 * 索引编排直构环境：主会话文件经 scanSessions mock 定位（同生产定位语义），sessionStore
 * 带 fake convertHistory（entry 内容断言）。TurnIndexStore 由 reader 构造时自持（组合接线
 * 裁定），索引落盘走缺省推导（getSessionHistoryIndexFile → vitest 固定 tmp dataDir）。
 */
function makeIndexReader(files: Record<string, string>, opts?: { clientPresent?: boolean; realConvert?: boolean }) {
  const sessionStore = {
    scanSessions: vi.fn(() => Object.entries(files).map(([id, filePath]) => ({ id, filePath }))),
    // realConvert = 走真实转换链（convertPiHistory：replayEntries fold + toolCall/toolResult
    // 配对），供跨窗口配对与消息形状对齐断言；缺省 fake（纯文本翻译，轻量编排断言用）
    convertHistory: opts?.realConvert
      ? vi.fn((raw: unknown[], entryIds?: string[], orphanToolResults?: unknown[]) =>
          convertPiHistory(raw, entryIds, orphanToolResults as PiHistoryToolResult[] | undefined))
      : vi.fn((raw: unknown[]) => fakeConvertHistory(raw)),
  } as unknown as ISessionStore
  const client = { getEntries: vi.fn(async () => { throw new Error('get_entries must not be called in index orchestration') }) }
  const pm = {
    getClient: vi.fn(() => (opts?.clientPresent ? client : undefined)),
  } as unknown as IProcessManager
  const reader = new SessionHistoryReader({ pm, sessionStore, scanner: { scanTurnBoundariesForward, verifyTurnBoundaries } })
  return { reader, sessionStore, client }
}

/** 写会话 JSONL（header + 各 turn 的 user/assistant 行）。 */
const readerFixtureDirs: string[] = []

function writeSessionFile(lines: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'history-reader-'))
  readerFixtureDirs.push(dir)
  const filePath = join(dir, 'session.jsonl')
  writeFileSync(filePath, lines.join('\n') + '\n', 'utf-8')
  return filePath
}

/** 标准 fixture：3 turns（每 turn = user + assistant），返回行集合。 */
function threeTurnLines(sid: string): string[] {
  return [
    headerLine(sid),
    entryLine('u1', 'user', 'q1'),
    entryLine('a1', 'assistant', 'r1'),
    entryLine('u2', 'user', 'q2'),
    entryLine('a2', 'assistant', 'r2'),
    entryLine('u3', 'user', 'q3'),
    entryLine('a3', 'assistant', 'r3'),
  ]
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('history-reader 索引窗口编排', () => {
afterEach(() => {
  while (readerFixtureDirs.length > 0) {
    const dir = readerFixtureDirs.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})
describe('索引就绪读取（单一数据路径，AX4）', () => {
  it('首次读取建索引并返回最近窗口（20 turn 预算内全量），totalTurnsEstimate=完整索引 turn 总数', async () => {
    const sid = uniqueSid('idx')
    const filePath = writeSessionFile(threeTurnLines(sid))
    const { reader, client } = makeIndexReader({ [sid]: filePath }, { clientPresent: true })

    const result = await reader.getHistory(sid)

    // 单一数据路径：pi client 在场也零 RPC（读取分派与进程解耦，AX4；验收③ get_entries 零引用）
    expect(client.getEntries).not.toHaveBeenCalled()
    expect(result.messages.map((m) => m.content)).toEqual(['q1', 'r1', 'q2', 'r2', 'q3', 'r3'])
    expect(result.truncated).toBe(false)
    expect(result.loadedTurns).toBe(3)
    expect(result.totalTurnsEstimate).toBe(3)
    // 第二次读取：索引就绪后直接按偏移读窗（内容一致 = stat 线索命中复用）
    const again = await reader.getHistory(sid)
    expect(again.messages.map((m) => m.content)).toEqual(['q1', 'r1', 'q2', 'r2', 'q3', 'r3'])
  })

  it('turn 数超预算：窗口只含最近 20 turns，truncated=true（窗口起点 = turn 边界）', async () => {
    const sid = uniqueSid('budget')
    const lines: string[] = [headerLine(sid)]
    const turns = 25
    for (let i = 1; i <= turns; i++) {
      lines.push(entryLine(`u${i}`, 'user', `q${i}`))
      lines.push(entryLine(`a${i}`, 'assistant', `r${i}`))
    }
    const filePath = writeSessionFile(lines)
    const { reader } = makeIndexReader({ [sid]: filePath })

    const result = await reader.getHistory(sid)

    expect(result.truncated).toBe(true)
    expect(result.loadedTurns).toBe(20)
    expect(result.totalTurnsEstimate).toBe(turns)
    // 窗口起点 = 从尾数第 20 个 turn 边界（q6），窗口内每 turn 的 user/assistant 相邻完整
    expect(result.messages[0].content).toBe('q6')
    expect(result.messages).toHaveLength(40)
    expect(result.messages.at(-1)?.content).toBe('r25')
  })

  it('字节预算截断：大 turn 后超预算的更早 turn 不入窗（单 turn 超限自身完整放行）', async () => {
    const sid = uniqueSid('bytes')
    const big = 'x'.repeat(700 * 1024) // 单 turn ~700KB > 640KB 预算（首 turn 豁免）
    const lines = [
      headerLine(sid),
      entryLine('u1', 'user', 'old'),
      entryLine('a1', 'assistant', 'old-reply'),
      entryLine('u2', 'user', big),
      entryLine('a2', 'assistant', 'big-reply'),
    ]
    const filePath = writeSessionFile(lines)
    const { reader } = makeIndexReader({ [sid]: filePath })

    const result = await reader.getHistory(sid)

    expect(result.truncated).toBe(true)
    expect(result.loadedTurns).toBe(1)
    expect(result.messages.map((m) => m.content)).toEqual([big, 'big-reply'])
    expect(result.totalTurnsEstimate).toBe(2)
  })

  it('主会话文件未被 scanSessions 定位（含 subagent 虚拟 id）：静默空页（现状语义）', async () => {
    const { reader } = makeIndexReader({})
    const result = await reader.getHistory('subagent:main-1:sub-1')
    expect(result).toEqual({ messages: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
  })
})

describe('cursor 游标翻页（索引路径）', () => {
  it('cursor 命中：返回锚点前最近 limitTurns turns，cursor turn 只进校验集合不返回', async () => {
    const sid = uniqueSid('cursor')
    const filePath = writeSessionFile(threeTurnLines(sid))
    const { reader } = makeIndexReader({ [sid]: filePath })

    const page = await reader.getHistory(sid, { cursor: 'u3', limitTurns: 2 })

    // 锚点（u3 所在 turn 3）之前最近 2 turns = turn1+turn2；锚所在 turn 不返回
    expect(page.messages.map((m) => m.content)).toEqual(['q1', 'r1', 'q2', 'r2'])
    expect(page.truncated).toBe(false) // 锚前窗口含首条 turn（无更早历史）
    expect(page.loadedTurns).toBe(2)
    expect(page.totalTurnsEstimate).toBe(3) // 完整索引精确总数（不再随窗口退化为前缀计数）
  })

  it('cursor 为最早 turn → 空页 + truncated=false（翻页到头，D4 空游标边界）', async () => {
    const sid = uniqueSid('cursor-head')
    const filePath = writeSessionFile(threeTurnLines(sid))
    const { reader } = makeIndexReader({ [sid]: filePath })

    const page = await reader.getHistory(sid, { cursor: 'u1' })

    expect(page.messages).toEqual([])
    expect(page.truncated).toBe(false)
    expect(page.loadedTurns).toBe(0)
  })

  it('cursor 未命中 turns → 尾读 cursor 兼容链：真正未知 cursor 返回空页 truncated=false', async () => {
    const sid = uniqueSid('cursor-miss')
    const filePath = writeSessionFile(threeTurnLines(sid))
    const { reader } = makeIndexReader({ [sid]: filePath })
    await reader.getHistory(sid) // 先建索引

    // 未知 cursor（不在索引也不在文件）：兼容链定位失败 → 空页（不报错）
    const page = await reader.getHistory(sid, { cursor: 'gone-entry' })
    expect(page.messages).toEqual([])
    expect(page.truncated).toBe(false)
  })

  it('cursor 为合法非边界 entryId（assistant 行）→ 尾读 cursor 兼容链定位（现状行级语义）', async () => {
    const sid = uniqueSid('cursor-mid')
    const filePath = writeSessionFile(threeTurnLines(sid))
    const { reader } = makeIndexReader({ [sid]: filePath })
    await reader.getHistory(sid) // 先建索引

    // 'a2' 是 turn 2 内的非边界 entryId：索引未命中 → 兼容链按行定位。现状语义（AS4：正常
    // 翻页 cursor 恒为 turn 边界，非边界形态是防御路径）= 丢弃锚行及其更新侧，返回锚行之前
    // 的全部行（含锚所在 turn 的边界行 u2——兼容链不做「所在 turn 整体回退」）。
    const page = await reader.getHistory(sid, { cursor: 'a2', limitTurns: 2 })
    expect(page.messages.map((m) => m.content)).toEqual(['q1', 'r1', 'q2'])
    expect(page.truncated).toBe(false)
    expect(page.loadedTurns).toBe(2)
  })
})

describe('跨窗口 toolCall/toolResult 配对补读（设计 §4.4/§5）', () => {
  /** 链式 parentId 的 message entry 行（真实 pi 树形态：leaf 裁剪与 fold 配对正常工作）。 */
  function chainLine(id: string, parentId: string | null, message: Record<string, unknown>): string {
    return JSON.stringify({ type: 'message', id, parentId, timestamp: '2026-11-03T00:00:00.000Z', message })
  }

  let warnMessages: string[] = []
  let warnSpy: { mockRestore: () => void } | undefined

  beforeEach(() => {
    warnMessages = []
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnMessages.push(String(args[0]))
    })
    warnSpy = spy
  })
  afterEach(() => {
    warnSpy?.mockRestore()
    // warn-once 去重集跨用例复位（本段断言 warn 出场与否，须防前序用例占 key）
    _resetWarnOnceForTest()
  })

  it('窗口首 turn 的孤儿 toolResult（toolCall 在前一 turn）→ 按索引向前扩一个 turn 段重 fold，消息形状与全量重建路径一致', async () => {
    const sid = uniqueSid('orphan-pair')
    const lines = [
      headerLine(sid),
      // turn 1：assistant 带 toolCall tc-x（配对目标在窗口外更早 turn 段）
      chainLine('u1', null, { role: 'user', content: [{ type: 'text', text: 'q1' }], timestamp: 1 }),
      chainLine('a1', 'u1', { role: 'assistant', content: [{ type: 'text', text: 'r1' }, { type: 'toolCall', id: 'tc-x', name: 'bash', arguments: { command: 'ls' } }], timestamp: 2 }),
      // turn 2：首条 entry 即 toolResult（其 toolCall 在 turn 1 —— 窗口边界孤儿形态）
      chainLine('u2', 'a1', { role: 'user', content: [{ type: 'text', text: 'q2' }], timestamp: 3 }),
      chainLine('tr2', 'u2', { role: 'toolResult', toolCallId: 'tc-x', toolName: 'bash', content: [{ type: 'text', text: 'out-x' }], timestamp: 4 }),
      chainLine('a2', 'tr2', { role: 'assistant', content: [{ type: 'text', text: 'r2' }], timestamp: 5 }),
      // turn 3
      chainLine('u3', 'a2', { role: 'user', content: [{ type: 'text', text: 'q3' }], timestamp: 6 }),
      chainLine('a3', 'u3', { role: 'assistant', content: [{ type: 'text', text: 'r3' }], timestamp: 7 }),
    ]
    const filePath = writeSessionFile(lines)
    const { reader, client } = makeIndexReader({ [sid]: filePath }, { clientPresent: true, realConvert: true })

    // 窗口 = 最近 2 turns（turn2+turn3）：tr2 在窗口内 fold 成孤儿（窗口内无带 toolCalls 的
    // assistant）→ 向前扩 turn1 段重读重 fold → a1 入窗、tr2 配对回填
    const result = await reader.getHistory(sid, { limitTurns: 2 })

    // 对照全量重建路径（getHistoryFromFilePath <32MB 全量读，同一 convertWindowEntries 链）
    const full = await getHistoryFromFilePath(filePath, {
      scanSessions: vi.fn(() => []),
      convertHistory: (raw: unknown[], entryIds?: string[], orphans?: unknown[]) =>
        convertPiHistory(raw, entryIds, orphans as PiHistoryToolResult[] | undefined),
    } as unknown as ISessionStore)
    expect(result.messages).toEqual(full.messages)
    // 配对形状实质断言：a1 的 toolCall 已回填 output/endTime（全量重建同值）
    const a1 = result.messages.find((m) => m.content === 'r1')
    expect(a1?.toolCalls).toHaveLength(1)
    expect(a1?.toolCalls?.[0]).toMatchObject({ id: 'tc-x', toolName: 'bash', output: 'out-x', endTime: 4 })
    // 扩段计入窗口口径：3 turns（2 + 1 扩展）、扩到 turn 0 → truncated=false
    expect(result.loadedTurns).toBe(3)
    expect(result.truncated).toBe(false)
    expect(result.totalTurnsEstimate).toBe(3)
    // 配对成功：reader 层孤儿观测不出声；零 RPC（补读走文件偏移，不经 pi）
    expect(warnMessages.some((w) => w.includes('窗口向前扩段'))).toBe(false)
    expect(client.getEntries).not.toHaveBeenCalled()
  })

  it('连续孤儿链（toolCall 在 2 段之外）→ 有界扩段耗尽后按现状丢弃并计数观测，不退化为全量读', async () => {
    const sid = uniqueSid('orphan-bound')
    const lines: string[] = [headerLine(sid)]
    // turn 1：assistant 带 toolCall tc-far（距窗口 5 段 —— 有界 2 次扩展内不可达）
    lines.push(chainLine('u1', null, { role: 'user', content: [{ type: 'text', text: 'q1' }], timestamp: 1 }))
    lines.push(chainLine('a1', 'u1', { role: 'assistant', content: [{ type: 'text', text: 'r1' }, { type: 'toolCall', id: 'tc-far', name: 'bash', arguments: {} }], timestamp: 2 }))
    // turn 2..5：普通 turn（无 toolCall/toolResult），链式挂在上一 turn 的 assistant
    for (let i = 2; i <= 5; i++) {
      lines.push(chainLine(`u${i}`, `a${i - 1}`, { role: 'user', content: [{ type: 'text', text: `q${i}` }], timestamp: i * 10 }))
      lines.push(chainLine(`a${i}`, `u${i}`, { role: 'assistant', content: [{ type: 'text', text: `r${i}` }], timestamp: i * 10 + 1 }))
    }
    // turn 6：首条 entry 即孤儿 toolResult（toolCall tc-far 在 turn 1）
    lines.push(chainLine('u6', 'a5', { role: 'user', content: [{ type: 'text', text: 'q6' }], timestamp: 61 }))
    lines.push(chainLine('tr6', 'u6', { role: 'toolResult', toolCallId: 'tc-far', toolName: 'bash', content: [{ type: 'text', text: 'far-out' }], timestamp: 62 }))
    lines.push(chainLine('a6', 'tr6', { role: 'assistant', content: [{ type: 'text', text: 'r6' }], timestamp: 63 }))

    const filePath = writeSessionFile(lines)
    const { reader } = makeIndexReader({ [sid]: filePath }, { realConvert: true })

    // 窗口 = 最近 2 turns（turn5+turn6）：tr6 孤儿 → 扩 turn4 → 仍孤儿 → 扩 turn3 → 有界耗尽丢弃
    const result = await reader.getHistory(sid, { limitTurns: 2 })

    // 有界口径：2 原始 + 2 扩展 = 4 turns；窗口外仍有更早 turn → truncated=true
    expect(result.loadedTurns).toBe(4)
    expect(result.truncated).toBe(true)
    // 窗口消息 = turn3..turn6（a1 不在窗口，未退化为全量读）；user content 是 Segment[]
    // 形态，assistant 是拼接文本——统一按文本提取断言
    const textOf = (m: Message) =>
      typeof m.content === 'string' ? m.content : m.content.map((s) => (s as { text?: string }).text ?? '').join('')
    expect(result.messages.map(textOf)).toEqual(['q3', 'r3', 'q4', 'r4', 'q5', 'r5', 'q6', 'r6'])
    // 观测出场：reader 层计数 warn（含丢弃数）+ reducer 层逐条孤儿 warn
    expect(warnMessages.some((w) => w.includes('[history-reader] 窗口向前扩段 2 次后仍有 1 条孤儿 toolResult 未配对'))).toBe(true)
    expect(warnMessages.some((w) => w.includes('toolResult has no matching toolCall in window'))).toBe(true)
  })
});

describe('索引窗口畸形行观测（RT-8#13 与尾读/全量读同款归因）', () => {
  it('窗口内半截 JSON 行（崩溃残留形态）→ 读取成功 + warn-once 归因（不静默丢弃）', async () => {
    const sid = uniqueSid('malformed')
    const lines = threeTurnLines(sid)
    // turn1 与 turn2 之间夹一行半截 JSON（无换行内截断的完整行位，但内容非法 JSON）
    lines.splice(3, 0, '{"type":"message","id":"half",')
    const filePath = writeSessionFile(lines)
    const { reader } = makeIndexReader({ [sid]: filePath })

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const result = await reader.getHistory(sid)

      // 半截行被滤除，其余消息照常返回（entry 级丢失只影响该行）
      expect(result.messages.map((m) => m.content)).toEqual(['q1', 'r1', 'q2', 'r2', 'q3', 'r3'])
      expect(result.loadedTurns).toBe(3)
      // 归因出场：与尾读/全量读同款 warn-once（含路径与丢弃计数）
      const warned = warnSpy.mock.calls.map((c) => String(c[0]))
      expect(warned.some((w) => w.includes('session 文件含 1 行畸形 JSON') && w.includes(filePath))).toBe(true)
      // 第二次读取（索引就绪复用路径）：同文件 warn-once 不重复出声
      warnSpy.mockClear()
      await reader.getHistory(sid)
      expect(warnSpy.mock.calls.map((c) => String(c[0])).some((w) => w.includes('畸形 JSON'))).toBe(false)
    } finally {
      warnSpy.mockRestore()
      _resetWarnOnceForTest()
    }
  })
});

describe('零 turn 兼容分支与重写失配重建', () => {
  it('无 user turn 的文件（纯 assistant 行）→ 零 turn 索引走尾读兼容分支（保持现有计数 0）', async () => {
    const sid = uniqueSid('zero')
    const filePath = writeSessionFile([headerLine(sid), entryLine('a1', 'assistant', 'only-reply')])
    const { reader } = makeIndexReader({ [sid]: filePath })

    const result = await reader.getHistory(sid)

    // 兼容分支 = 现有 tailReadHistory 语义：无 user turn 文件的计数保持现状（0，不视作 1 turn）
    expect(result.messages.map((m) => m.content)).toEqual(['only-reply'])
    expect(result.truncated).toBe(false)
    expect(result.loadedTurns).toBe(0)
    expect(result.totalTurnsEstimate).toBe(0)
  })

  it('同尺寸重写且保留 mtime（V4 攻击形态）→ 边界不变时读窗如实反映新内容（无旧拼接）', async () => {
    const sid = uniqueSid('rewrite')
    const oldLines = threeTurnLines(sid)
    const filePath = writeSessionFile(oldLines)
    const { reader } = makeIndexReader({ [sid]: filePath })
    await reader.getHistory(sid) // 建索引（旧内容）
    // stat 伪装：等长替换 turn 正文 + 恢复原 mtime（stat 线索完全不变 → 复用旧索引快照）
    const newLines = threeTurnLines(sid).map((l) => l.replaceAll('"r1"', '"z1"').replaceAll('"r2"', '"z2"'))
    expect(Buffer.byteLength(newLines.join('\n') + '\n')).toBe(Buffer.byteLength(oldLines.join('\n') + '\n')) // 同尺寸前提成立
    const prevMtime = fs.statSync(filePath).mtime
    writeFileSync(filePath, newLines.join('\n') + '\n', 'utf-8')
    fs.utimesSync(filePath, prevMtime, prevMtime)

    const result = await reader.getHistory(sid)

    // 边界 entryId 未变 → 校验通过 → 读出的窗口 = 当前文件字节（不出现旧正文残留）
    expect(result.messages.map((m) => m.content)).toEqual(['q1', 'z1', 'q2', 'z2', 'q3', 'r3'])
    expect(result.truncated).toBe(false)
  })

  it('同尺寸重写且换掉边界 entryId → 校验失配 → 重建后返回新内容（不静默拼接旧历史）', async () => {
    const sid = uniqueSid('rewrite-id')
    const oldLines = threeTurnLines(sid)
    const filePath = writeSessionFile(oldLines)
    const { reader } = makeIndexReader({ [sid]: filePath })
    await reader.getHistory(sid)
    const newLines = threeTurnLines(sid).map((l) => l.replaceAll('"u1"', '"X1"').replaceAll('"u2"', '"X2"').replaceAll('"u3"', '"X3"'))
    expect(Buffer.byteLength(newLines.join('\n') + '\n')).toBe(Buffer.byteLength(oldLines.join('\n') + '\n'))
    const prevMtime = fs.statSync(filePath).mtime
    writeFileSync(filePath, newLines.join('\n') + '\n', 'utf-8')
    fs.utimesSync(filePath, prevMtime, prevMtime)

    const result = await reader.getHistory(sid)

    // 旧索引的 entryId（u1..）在新文件中不存在 → verify 失配 → 全量重建 → 新边界内容
    expect(result.messages.map((m) => m.content)).toEqual(['q1', 'r1', 'q2', 'r2', 'q3', 'r3'])
    expect(result.truncated).toBe(false)
    // 失配重建后 cursor 按新索引解析：新 entryId X3 = 最新 turn 边界，锚前最近 1 turn = turn 2
    const page = await reader.getHistory(sid, { cursor: 'X3', limitTurns: 1 })
    expect(page.messages.map((m) => m.content)).toEqual(['q2', 'r2'])
  })

  it('追加新 turn → 索引续扫纳入（S 之后追加不进本次读取，下一次请求可见）', async () => {
    const sid = uniqueSid('append')
    const filePath = writeSessionFile(threeTurnLines(sid))
    const { reader } = makeIndexReader({ [sid]: filePath })
    const first = await reader.getHistory(sid)
    expect(first.totalTurnsEstimate).toBe(3)
    // 真实追加（pi append 形态：文件尾补一行）
    fs.appendFileSync(filePath, entryLine('u4', 'user', 'q4') + '\n')
    fs.appendFileSync(filePath, entryLine('a4', 'assistant', 'r4') + '\n')

    const second = await reader.getHistory(sid)

    expect(second.messages.map((m) => m.content)).toEqual(['q1', 'r1', 'q2', 'r2', 'q3', 'r3', 'q4', 'r4'])
    expect(second.totalTurnsEstimate).toBe(4)
    expect(second.truncated).toBe(false)
  })
})

describe('inflight 合并与生命周期挂点', () => {
  it('并发 getHistory 同 session 共享同一 promise（W20 Fix-5 保留）；完成后 inflight 清槽', async () => {
    const sid = uniqueSid('inflight')
    const filePath = writeSessionFile(threeTurnLines(sid))
    const { reader, sessionStore } = makeIndexReader({ [sid]: filePath })
    // 并发两调：第二个在第一个的同步段（定位 + ensureFresh 启动）后命中 inflight——
    // scanSessions 定位只执行 1 次（分派合并），两结果一致（无交错写）
    const [r1, r2] = await Promise.all([reader.getHistory(sid), reader.getHistory(sid)])
    expect(r1).toEqual(r2)
    expect(sessionStore.scanSessions).toHaveBeenCalledTimes(1)
    // inflight 完成后清槽：第三次调用重新走完整分派
    const third = await reader.getHistory(sid)
    expect(third.messages.map((m) => m.content)).toEqual(['q1', 'r1', 'q2', 'r2', 'q3', 'r3'])
    expect(sessionStore.scanSessions).toHaveBeenCalledTimes(2)
  })

  it('onSessionDisposed：只清内存索引（幂等 no-op），不取消文件读取——后续读取仍正常', async () => {
    const sid = uniqueSid('disposed')
    const filePath = writeSessionFile(threeTurnLines(sid))
    const { reader } = makeIndexReader({ [sid]: filePath })
    await reader.getHistory(sid)
    expect(() => reader.onSessionDisposed(sid)).not.toThrow()
    expect(() => reader.onSessionDisposed('s-none')).not.toThrow() // 未缓存 session 幂等
    const again = await reader.getHistory(sid) // 文件读取不被取消：内容照常返回
    expect(again.messages.map((m) => m.content)).toEqual(['q1', 'r1', 'q2', 'r2', 'q3', 'r3'])
  })

  it('onSessionDeleted（真删除专属转发）：后续读取按 ENOENT 空页语义收尾（挂点转发到自持 store）', async () => {
    const sid = uniqueSid('deleted')
    const filePath = writeSessionFile(threeTurnLines(sid))
    const { reader } = makeIndexReader({ [sid]: filePath })
    await reader.getHistory(sid)
    reader.onSessionDeleted(sid)
    // 真删除后读取：取消标记 → ensureFresh null → 空页（被取消请求语义，D5）
    const result = await reader.getHistory(sid)
    expect(result).toEqual({ messages: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
  })

  it('主会话文件被删（ENOENT）→ 空页（现有空页语义，非 ENOENT IO 错误显式上抛由 store 分级）', async () => {
    const sid = uniqueSid('enoent')
    const filePath = writeSessionFile(threeTurnLines(sid))
    const { reader } = makeIndexReader({ [sid]: filePath })
    await reader.getHistory(sid) // 建索引
    fs.rmSync(filePath, { force: true })
    const result = await reader.getHistory(sid)
    expect(result).toEqual({ messages: [], truncated: false, loadedTurns: 0, totalTurnsEstimate: 0 })
  })
})
});

// ======================================================================
// ← src/services/session/__tests__/session-message-count.test.ts
// ======================================================================

let base: string | null = null


function fixturePath(name: string): string {
  if (!base) base = mkdtempSync(join(tmpdir(), 'taiji-session-message-count-'))
  return join(base, name)
}


/** pi 1.0 FileEntry 形态的最小 JSONL 行构造（SessionHeader / SessionEntry 联合各成员） */
const lines = {
  header: { type: 'session', version: 3, id: 'sess-1', timestamp: '2026-10-12T00:00:00Z', cwd: '/p' },
  userMessage: { type: 'message', id: 'e1', parentId: null, timestamp: 't', message: { role: 'user', content: '你好', timestamp: 1 } },
  assistantMessage: { type: 'message', id: 'e2', parentId: 'e1', timestamp: 't', message: { role: 'assistant', content: [{ type: 'text', text: '回复' }], model: 'm', provider: 'p', usage: {}, timestamp: 2 } },
  toolResultMessage: { type: 'message', id: 'e3', parentId: 'e2', timestamp: 't', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 3 } },
  systemMessage: { type: 'message', id: 'e4', parentId: 'e2', timestamp: 't', message: { role: 'system', content: 'sys', timestamp: 4 } },
  thinkingLevelChange: { type: 'thinking_level_change', id: 'e5', parentId: 'e2', timestamp: 't', thinkingLevel: 'high' },
  modelChange: { type: 'model_change', id: 'e6', parentId: 'e2', timestamp: 't', provider: 'p', modelId: 'm2' },
  usage: { type: 'usage', id: 'e7', parentId: 'e2', timestamp: 't', kind: 'cache_warm', provider: 'p', model: 'm', usage: {} },
  compaction: { type: 'compaction', id: 'e8', parentId: 'e2', timestamp: 't', summary: '摘要', firstKeptEntryId: 'e1', tokensBefore: 100 },
  sessionInfo: { type: 'session_info', id: 'e9', parentId: null, timestamp: 't', name: '我的会话' },
  custom: { type: 'custom', id: 'e10', parentId: 'e2', timestamp: 't', customType: 'x', data: {} },
  customMessage: { type: 'custom_message', id: 'e11', parentId: 'e2', timestamp: 't', customType: 'x', content: 'ctx', display: false },
  contextEdit: { type: 'context_edit', id: 'e12', parentId: 'e2', timestamp: 't', targetId: 'e1', replacement: null },
  label: { type: 'label', id: 'e13', parentId: null, timestamp: 't', targetId: 'e1', label: '书签' },
} as const


function jsonlOf(...entries: unknown[]): string {
  return entries.map((e) => JSON.stringify(e)).join('\n') + '\n'
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-message-count', () => {
afterEach(() => {
  if (base) {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    base = null
  }
})
describe('countSessionMessagesInFile 计数口径', () => {
  it('混合条目：只计 user/assistant message entry（header/toolResult/system/其余 entry 类型不计）', async () => {
    const file = fixturePath('mixed.jsonl')
    writeFileSync(file, jsonlOf(
      lines.header,
      lines.userMessage,
      lines.assistantMessage,
      lines.toolResultMessage,
      lines.systemMessage,
      lines.thinkingLevelChange,
      lines.modelChange,
      lines.usage,
      lines.compaction,
      lines.sessionInfo,
      lines.custom,
      lines.customMessage,
      lines.contextEdit,
      lines.label,
    ))

    await expect(countSessionMessagesInFile(file)).resolves.toBe(2)
  })

  it('多轮交替消息：每条 user/assistant 各计 1', async () => {
    const file = fixturePath('turns.jsonl')
    writeFileSync(file, jsonlOf(
      lines.header,
      lines.userMessage,
      lines.toolResultMessage,
      lines.assistantMessage,
      lines.userMessage,
      lines.assistantMessage,
    ))

    await expect(countSessionMessagesInFile(file)).resolves.toBe(4)
  })

  it('损坏行（非法 JSON / 半写尾行）跳过不中断计数', async () => {
    const file = fixturePath('corrupted.jsonl')
    writeFileSync(file, jsonlOf(lines.header, lines.userMessage) + '{"type":"message","id":"half",\n' + jsonlOf(lines.assistantMessage))

    await expect(countSessionMessagesInFile(file)).resolves.toBe(2)
  })

  it('空行与空白行不计（合法 JSONL 形态容忍）', async () => {
    const file = fixturePath('blank-lines.jsonl')
    writeFileSync(file, '\n' + JSON.stringify(lines.userMessage) + '\n\n   \n' + JSON.stringify(lines.assistantMessage) + '\n')

    await expect(countSessionMessagesInFile(file)).resolves.toBe(2)
  })

  it('纯 header 文件（pi 延迟写入后未产生消息的合法形态）→ 0', async () => {
    const file = fixturePath('header-only.jsonl')
    writeFileSync(file, jsonlOf(lines.header))

    await expect(countSessionMessagesInFile(file)).resolves.toBe(0)
  })
})
describe('countSessionMessagesInFile 失败语义', () => {
  it('文件不存在（pi 延迟写入窗口）→ 0 不报错', async () => {
    const file = fixturePath('not-exist.jsonl')
    rmSync(file, { force: true }) // 确保不存在

    await expect(countSessionMessagesInFile(file)).resolves.toBe(0)
  })

  it('目录路径（EISDIR 读失败）→ 上抛（错误回传 renderer 占位，非 ENOENT 归 0）', async () => {
    const dir = fixturePath('a-dir.jsonl')
    mkdirSync(dir, { recursive: true })

    await expect(countSessionMessagesInFile(dir)).rejects.toThrow()
  })
})
describe('countSessionMessagesInFile 大文件流式读', () => {
  it('多行 fixture（6000 entry）流式计数正确（实现侧 createReadStream+readline 恒定内存）', async () => {
    const file = fixturePath('large.jsonl')
    const parts: string[] = [JSON.stringify(lines.header)]
    // 2000 轮对话 = 4000 条计数消息 + 2000 条 toolResult（不计）+ header
    for (let i = 0; i < 2000; i++) {
      parts.push(JSON.stringify(lines.userMessage))
      parts.push(JSON.stringify(lines.toolResultMessage))
      parts.push(JSON.stringify(lines.assistantMessage))
    }
    writeFileSync(file, parts.join('\n') + '\n')

    await expect(countSessionMessagesInFile(file)).resolves.toBe(4000)
  })
})
});


function makeSession(id: string): IManagedSessionView {
  return {
    id,
    cwd: '/test',
    label: id,
    modelId: 'm1',
    createdAt: 1,
    lastActiveAt: 1,
    tokenCount: 0,
    isGenerating: false,
    isCompacting: false,
    isBashRunning: false,
  } as unknown as IManagedSessionView
}


function makeDeps(overrides: Partial<SessionEntryRemovalDeps> = {}): SessionEntryRemovalDeps & {
  calls: string[]
  destroyedHandler: ReturnType<typeof vi.fn>
} {
  const sessions = new Map<string, IManagedSessionView>([
    ['s1', makeSession('s1')],
    ['s2', makeSession('s2')],
  ])
  const calls: string[] = []
  const destroyedHandler = vi.fn((summary: SessionSummary) => { calls.push(`destroyed:${summary.id}`) })
  const deps: SessionEntryRemovalDeps = {
    getSession: (id) => sessions.get(id),
    removeEntry: (id) => { sessions.delete(id); calls.push(`removeEntry:${id}`) },
    toSummary: (session) => { calls.push(`toSummary:${session.id}`); return { id: session.id } as unknown as SessionSummary },
    cancelRespawn: (id) => { calls.push(`cancelRespawn:${id}`) },
    clearSessionViewed: (id) => { calls.push(`clearViewed:${id}`) },
    fireOnSessionDelete: (id) => { calls.push(`onDelete:${id}`) },
    getOnSessionDestroyedHandlers: () => [destroyedHandler],
    unwatchBackgroundTasks: (id) => { calls.push(`unwatch:${id}`) },
    disposeHistoryReader: (id) => { calls.push(`disposeHistory:${id}`) },
    disposeTraceSync: (id) => { calls.push(`disposeTrace:${id}`) },
    disposeProjection: (id) => { calls.push(`disposeProjection:${id}`) },
    disposeRecords: (id) => { calls.push(`disposeRecords:${id}`) },
    clearMessageBusSession: (id) => { calls.push(`clearBus:${id}`) },
    ...overrides,
  }
  return { ...deps, calls, destroyedHandler }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-entry-removal', () => {
describe('SessionEntryRemovalOrchestrator 销毁链单步隔离（RT-4#1）', () => {
  beforeEach(() => {
    runLogAppends.length = 0
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  it('mock 门禁：reaper 必须被 vi.mock 拦截（hermetic 前提，防路径写错静默失效）', async () => {
    const reaperModule = await import('../background-task-reaper.js')
    expect(vi.isMockFunction(reaperModule.reapSessionBackgroundTasks)).toBe(true)
  })

  it('dispose 抛错：该步降级日志+运行日志，后续步骤继续收敛（removeEntry / 其余 dispose / bus 清理必达）', () => {
    const deps = makeDeps({
      disposeProjection: () => { throw new Error('projection dispose exploded') },
    })
    const orchestrator = new SessionEntryRemovalOrchestrator(deps)

    expect(() => orchestrator.remove('s1')).not.toThrow()

    // 抛错步之前的步骤全部完成
    expect(deps.calls).toContain('toSummary:s1')
    expect(deps.calls).toContain('removeEntry:s1')
    // 抛错步之后的步骤不被打断（终态必达）
    expect(deps.calls).toContain('disposeRecords:s1')
    expect(deps.calls).toContain('clearBus:s1')
    expect(deps.destroyedHandler).toHaveBeenCalledWith(expect.objectContaining({ id: 's1' }))
    // 失败落 crash log（RT-4#1：失败记运行日志）
    expect(runLogAppends).toContainEqual(expect.objectContaining({
      layer: 'runtime',
      event: 'crash',
      reason: 'destroy-chain-step-failed',
      sessionId: 's1',
    }))
  })

  it('其余 session 不受累：s1 链抛错后，s2 的 remove 全链正常完成', () => {
    const s2Trace: string[] = []
    const deps = makeDeps({
      disposeTraceSync: (id) => {
        if (id === 's1') throw new Error('trace dispose exploded for s1')
        s2Trace.push(id)
      },
    })
    const orchestrator = new SessionEntryRemovalOrchestrator(deps)

    orchestrator.remove('s1')
    orchestrator.remove('s2')

    // s2 全链完成（含抛错步之后的全部步骤）
    expect(s2Trace).toEqual(['s2'])
    expect(deps.calls).toContain('disposeProjection:s2')
    expect(deps.calls).toContain('disposeRecords:s2')
    expect(deps.calls).toContain('clearBus:s2')
    expect(deps.calls).toContain('removeEntry:s2')
    expect(deps.destroyedHandler).toHaveBeenCalledWith(expect.objectContaining({ id: 's2' }))
  })

  it('toSummary 抛错：destroyedSummary 降级最小形状，条目删除与销毁扇出不被打断', () => {
    const deps = makeDeps({
      toSummary: () => { throw new Error('git reader exploded') },
    })
    const orchestrator = new SessionEntryRemovalOrchestrator(deps)

    expect(() => orchestrator.remove('s1')).not.toThrow()

    expect(deps.calls).toContain('removeEntry:s1')
    // 销毁通知仍发出（最小形状：id + dead 兜底字段，宁发少知不发错）
    expect(deps.destroyedHandler).toHaveBeenCalledWith(expect.objectContaining({
      id: 's1',
      status: 'dead',
      label: 's1',
    }))
    expect(runLogAppends).toContainEqual(expect.objectContaining({
      reason: 'destroy-chain-step-failed',
      sessionId: 's1',
    }))
  })

  it('全链无异常：零隔离运行日志行（deleted 运行日志照常，隔离路径不产生噪音事件）', () => {
    const orchestrator = new SessionEntryRemovalOrchestrator(makeDeps())
    orchestrator.remove('s1')
    // 第 1 步 deleted 运行日志行恒在（D1 唯一挂点）；无任何 destroy-chain-step-failed 行
    expect(runLogAppends).toEqual([
      expect.objectContaining({ layer: 'pi', event: 'deleted', sessionId: 's1' }),
    ])
  })
})
});

// ======================================================================
// ← src/services/session/__tests__/d8-compat.test.ts
// ======================================================================

const FIXTURE_CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-engine-cli.mjs')


let tmpDir: string

let dataDir: string

const savedEnv = new Map<string, string | undefined>()


function setEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key])
  if (value === undefined) delete process.env[key]
  else process.env[key] = value
}


/** fake CLI 直跑（协议往返真实；envEcho 白名单回显供透传断言）。 */
function fakeCliEnvEcho(opts: {
  cliPath?: string
  processEnv?: Record<string, string | undefined>
  engineDataDir: string
}): Promise<Record<string, string | undefined>> {
  const cliPath = opts.cliPath ?? FIXTURE_CLI
  const engine = createZcodeEngine({
    engineDataDir: () => opts.engineDataDir,
    ...(opts.cliPath !== undefined ? { cliPath } : {}),
    ...(opts.processEnv !== undefined ? { processEnv: opts.processEnv } : {}),
  })
  // RemoteEngine.read 的应答是 SessionView 结构断言——fixture 在 read 应答里附
  // envEcho 白名单摘要（initialize 应答与 read 应答共享同一进程 env）。
  // read 前置 ensureConnected → initialize；此处直接取 view 上的 envEcho 附加字段。
  return engine
    .read({ data: { v: 1, engineId: 'zcode', sessionRef: { sessionId: 's-d8' }, adapterVersion: 'd8-test' } })
    .then((view) => (view as unknown as { envEcho?: Record<string, string | undefined> }).envEcho ?? {})
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('d8-compat', () => {
afterEach(() => {
  setEnv('FAKE_READ_MODE', 'ok')
})
// [密闭化] 宿主注入的引擎执行器/发现根（打包态 TaiJi 会话 env：TAIJI_AGENT_ENGINE_NODE
// 指向 Electron 主二进制）会把 hostKindOf 嗅探到 pi-extension 分支——用主二进制当
// node 执行器 spawn fake CLI，进程立即 exit 0 → engine_crashed。测试恒用 standalone
// 语义（PATH node），剥这两个 env（afterAll 经 savedEnv 恢复）。
// 托管态隔离：TaiJi 托管 env（runtime 注入的 control env）下跑测会让协议客户端误选
// runtime transport——引擎改由外层 runtime spawn，L0 注入发生在 runtime 进程（其自身
// 数据根），deps.engineDataDir 的显式值到不了子进程 env，envEcho 断言必失败。本套件
// 锚定本地 spawn 语义（fake 引擎由测试进程直启），剥除 control env（键名 = SDK 单源
// 常量）；standalone 态剥除为 no-op。
beforeAll(() => {
  setEnv('TAIJI_AGENT_ENGINE_NODE', undefined)
  setEnv('TAIJI_AGENT_ENGINE_ROOTS', undefined)
  setEnv(CONTROL_ENV_SOCKET, undefined)
  setEnv(CONTROL_ENV_MAIN_SESSION_ID, undefined)
})
// cliPath 直接以文件形态被 EngineClient spawn——需要可执行位（运行时自愈，
// 不改 repo 内文件 mode；协议测试文件的拷贝路径已单独 chmod）。
beforeAll(() => {
  fs.chmodSync(FIXTURE_CLI, 0o755)
})
afterAll(async () => {
  for (const [key, value] of savedEnv) setEnv(key, value)
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('W8 D8 兼容公共部分薄壳', () => {
  it('createZcodeEngine 返回 RemoteEngine(zcode)：read 走协议（cliPath 指向 fake CLI）', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8-d8-compat-'))
    dataDir = path.join(tmpDir, 'data')
    fs.mkdirSync(dataDir, { recursive: true })
    setEnv('TAIJI_AGENT_DATA_DIR', dataDir)
    const engine = createZcodeEngine({ engineDataDir: () => dataDir, cliPath: FIXTURE_CLI })
    expect(engine.id).toBe('zcode')
    const view = await engine.read({
      data: { v: 1, engineId: 'zcode', sessionRef: { sessionId: 's-1' }, adapterVersion: 'd8-test' },
    })
    expect(view.turns[0]?.text).toBe('fake turn') // 协议 read 生效（非 inproc / 非降级）
    expect(view.source).toBe('native')
  }, 20_000)

  it('registerZcodeEngine 薄壳：确保 zcode descriptor 注册（routeEngine 行为范围断言）', async () => {
    tmpDir = tmpDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'w8-d8-compat-'))
    dataDir = dataDir ?? path.join(tmpDir, 'data')
    fs.mkdirSync(dataDir, { recursive: true })
    setEnv('TAIJI_AGENT_DATA_DIR', dataDir)
    registerZcodeEngine()
    // routeEngine 注入 probe stub（注册断言只看 has 校验与 get 装配，不 spawn）。
    const result = await routeEngine({
      routing: { callEngine: 'zcode' },
      probe: async () => ({ ok: true, engineVersion: 'stub', checks: [] }),
    })
    expect(result.engineId).toBe('zcode')
  }, 20_000)

  it('deps.sources 不跨进程：传入被忽略不抛（协议不变量 5）', () => {
    const engine = createZcodeEngine({
      engineDataDir: () => '/tmp/w8-d8-sources',
      cliPath: FIXTURE_CLI,
      sources: { configPath: '/should/not/cross' } as unknown as never,
    })
    expect(engine.id).toBe('zcode')
  })

  it('createZcodeEngine 携带部署形态翻译面：vendored manifest modelTranslation → translateModelRef 查表改写', () => {
    // 不传 cliPath：走 vendored 相对定位读 packages/zcode-subagent-cli/package.json
    // （manifest 声明 modelTranslation）；构造同步不 spawn，翻译面为纯查表。
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8-d8-translation-'))
    try {
      const engine = createZcodeEngine({ engineDataDir: () => dir })
      expect(typeof engine.translateModelRef).toBe('function')
      // vendored 包声明的目标段（ADR-0142 D1 已发布形态）
      expect(engine.translateModelRef!('zai-coding-cn/glm-5.3-flash')).toBe(
        'account:bigmodel-individual-coding-plan/glm-5.3-flash',
      )
      // 表外 provider / 无 provider 段 → 恒等透传（幂等）
      expect(engine.translateModelRef!('deepseek/deepseek-chat')).toBe('deepseek/deepseek-chat')
      expect(engine.translateModelRef!('glm-5.3-flash')).toBe('glm-5.3-flash')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
describe('W8 D8 引擎子进程 L0 env 注入', () => {
  it('数据根经 L0 显式注入（deps.engineDataDir → TAIJI_AGENT_DATA_DIR）', async () => {
    tmpDir = tmpDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'w8-d8-compat-'))
    dataDir = dataDir ?? path.join(tmpDir, 'data')
    fs.mkdirSync(dataDir, { recursive: true })
    setEnv('TAIJI_AGENT_DATA_DIR', dataDir)
    const envEcho = await fakeCliEnvEcho({ engineDataDir: dataDir, cliPath: FIXTURE_CLI })
    expect(envEcho['TAIJI_AGENT_DATA_DIR']).toBe(dataDir)
  }, 20_000)
})
});
afterEach(() => {
  _resetSessionMetaCacheForTest()
  invalidateScanDirCache()
})
})

// ======================================================================
// ← src/services/session/__tests__/session-records.test.ts
// ======================================================================
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('session-records', () => {
beforeEach(() => {
  if (INITIAL_DATA_DIR === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
  else process.env.TAIJI_AGENT_DATA_DIR = INITIAL_DATA_DIR
})
/**
 * SessionRecords 直测（S6 迁出批 1）：subagent/workflow 记录域——派生缓存族（订阅注册/
 * 防抖失效/增量拉取/游标自愈/销毁清理）+ 动作命令转发 + 引擎配置读写。
 *
 * 分层（G2：import 无 session-service，stub 面 = deps 4 方法）：
 * - mock 层 = deps（pm/sessionStore/hasSession/getMessageBus），entry
 *   形态对齐 pi appendCustomEntry 契约（沿用 session-record-entries.test.ts 的 fixture
 *   形态）；scanSubagentEntries/scanWorkflowEntries 等 extractor 生产代码真实执行。
 * - fake timers（项目规范）：RECORD_ENTRY_DEBOUNCE_MS 防抖由 advanceTimersByTimeAsync 推进。
 * - 引擎配置组：vi.mock pi-paths 的 getPiAgentDir 指向 per-test 临时目录（其余导出
 *   importOriginal 保留），withFileLockSync/atomicWrite 真实执行。
 *
 * 覆盖族（projection-consistency 交付）：磁盘读侧（extractor 真实执行 + oversize 分流）、
 * plan-state 派生（live 派生 + [U5 D6] getPlanState 冷路径归一续读链：冷热同源、缺省
 * View、EISDIR 读错误契约）、[W1 D6] 读侧换源（磁盘 entry-only 派生视图 / v2 读派生
 * 视图 / 全文路径不调用）、查询真理通道（未激活会话投影 size/游标续读核对、mtime-only
 * 变化不重建、事件目录反向删档分支）。
 */

// [event-push-channel] 运行日志推送喂入生产路径路由（SessionRecords 构造期注册 sink）

// [subagent-composer 结果回执通道] 回执目录单源（mainSessionId 分区键，读侧与生产同式）


/** record-entry 失效防抖窗口（ms）：与 session-records.invalidateRecordEntries 的防抖等值（该域防抖仍在，与标量快照无关）。 */
const RECORD_ENTRY_DEBOUNCE_MS = 300

const streamScanMock = vi.mocked(scanRecordFamilyEntriesFromSessionFile)

/** get_entries RPC 返回形态（pi GetEntriesResponse：{entries, leafId}）。 */
type GetEntriesResult = { data?: { entries?: unknown[]; leafId?: string | null } }

/**
 * v2 subagent-record 终态条目承载的字段词表（设计 D1 终态列）。
 *
 * 非词表键（身份域：origin / parentRunId / stepIndex / mainSessionId / depth /
 * startedAt…，以及旧 v1 残留键 chatMode 等）归注册条目——派生视图层只认字段词表，
 * 残留键天然被忽略（「legacy 键容忍」用例的 v2 等价形态）。
 */
const SUBAGENT_SETTLED_KEYS: ReadonlySet<string> = new Set([
  'stopReason', 'outcome', 'error', 'endedAt', 'turns', 'totalTokens',
  'model', 'thinkingLevel', 'engine', 'engineHandle', 'sessionFile', 'result',
])

/**
 * 自描述 subagent-record entry 族（W1 v2：注册条目恒有 + 非 running 时终态条目）。
 *
 * 返回数组供调用方展开进 entries 列表（v2 事实源 = 主 session 的两条小条目；
 * 运行态数据在子代理事件文件 / run log，不在条目内）。
 * status='running' → 仅注册条目；其他状态（done/…）→ 追加终态条目（status:'idle'，
 * stopReason 由 v1 状态词映射，终态字段经 extra 注入）。
 */
function subagentRecordEntry(
  id: string,
  status: string,
  entryId: string,
  extra: Record<string, unknown> = {},
): Array<Record<string, unknown>> {
  const identity: Record<string, unknown> = {}
  const settled: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(extra)) {
    if (SUBAGENT_SETTLED_KEYS.has(key)) settled[key] = value
    else identity[key] = value
  }
  const registered: Record<string, unknown> = {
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
      mainSessionId: 's1',
      depth: 0,
      startedAt: 1000,
      ...identity,
    },
  }
  if (status === 'running') return [registered]
  return [
    registered,
    {
      type: 'custom',
      customType: 'subagent-record',
      id: `${entryId}-settled`,
      parentId: null,
      timestamp: '2026-08-19T00:00:01Z',
      data: {
        v: 2,
        kind: 'settled',
        id,
        status: 'idle',
        stopReason: status === 'done' ? 'completed' : status,
        endedAt: 2000,
        turns: 1,
        totalTokens: 1,
        model: undefined,
        thinkingLevel: undefined,
        ...settled,
      },
    },
  ]
}

/**
 * 自描述 workflow-子代理 entry 族（W1 v2：注册条目恒有 + 非 running 时终态条目）。
 *
 * [E28 收口] 该 customType 条目已无任何读侧消费面（workflow 域持久化收敛新域 run log
 * 单文件运行日志，条目扫描随旧读臂拆除退役）——本 helper 现役用途 = 退役锁锚：
 * 条目在场不产生 workflow 记录的断言（见 [W1] 组用例）。
 * 需要步骤断言的用例自建 `<runsDir>/<runId>.jsonl`（wf2RunCreated helper）。
 */
function workflowRecordEntry(
  runId: string,
  status: 'running' | 'done' | 'interrupted',
  entryId: string,
  reason?: string,
  recordPath = '',
): Array<Record<string, unknown>> {
  const registered: Record<string, unknown> = {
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
      slug: 'tf',
      startedAt: 1000,
      recordPath,
    },
  }
  if (status === 'running') return [registered]
  return [
    registered,
    {
      type: 'custom',
      customType: 'workflow-record',
      id: `${entryId}-settled`,
      parentId: null,
      timestamp: '2026-08-19T00:00:01Z',
      data: {
        v: 2,
        kind: 'settled',
        runId,
        status,
        ...(reason !== undefined ? { reason } : {}),
        settledAt: 2000,
        callCount: 0,
        usedTokens: 1,
      },
    },
  ]
}

/** entry 族数组 → JSONL 文本（磁盘 fixture 写入口，与 pi appendCustomEntry 落盘形态同构）。 */
function jsonlLines(entries: Array<Record<string, unknown>>): string {
  return entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n'
}

// ── workflow run log 事件 fixture（[E28 收口] workflow 状态单源 = workflow/runs/<runId>.jsonl）──
//
// 旧词表（run-created / agent-started 无 v 信封、*.record.jsonl 文件名）已被域行解析器
// 与文件名守卫一刀切拒读（裁决 2=A）——run 域 fixture 恒用 v:1 信封 9 类事件 + wf2- 词表 runId。

/** 新格式 runId 词表形态（wf2-<毫秒时戳>-<12 hex>，isWorkflowRunId 白名单）。 */
const WF2_RUN_ID = 'wf2-1765500000000-abcdefabcdef'

/** workflow run log 事件 fixture（v:1 信封——v!==1 被域行解析器拒；形态对齐 session-record-entries 同族迁移）。 */
function wf2Event(fields: Record<string, unknown>): { type: string; ts: number; seq: number; v: number; [key: string]: unknown } {
  return { v: 1, ts: 1000, ...fields } as { type: string; ts: number; seq: number; v: number; [key: string]: unknown }
}

/** run.created 首帧（首帧冻结运行规格；scriptSource 占位——本文件断言面不涉骨架解析）。 */
function wf2RunCreated(overrides: Record<string, unknown> = {}): { type: string; ts: number; seq: number; v: number; [key: string]: unknown } {
  return wf2Event({
    type: 'run.created', seq: 1, runId: WF2_RUN_ID, mainSessionId: 's1', workflowName: 'test-flow',
    displayScriptPath: '/tmp/test-flow.js', scriptSource: 'const x = 1', args: {},
    ...overrides,
  })
}

/** 最小装置：deps 全 mock（publish spy 收集 bus 发布；client 可编程）。 */
function makeRecords(depsOverrides: Partial<SessionRecordsDeps> = {}, injector?: SkillInjector) {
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
  const records = new SessionRecords(deps, injector)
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

// ── subagent-composer 结果回执通道装置（2026-10-18 契约）────────────────
//
// cancel/message 转发带 --req=<uuid>，runtime 在 prompt resolve 后读请求作用域回执
// 文件（getSubagentMessageResultsDir(sessionId, dataDir)/<reqId>.json，读后即删；缺失 =
// 通道失败 throw）。装置 = ① 临时 agentDir 挂 piAgentDirRef（getPiAgentDir/getConfigDir
// 已 mock 指向该 ref——回执 dataDir 与生产 getConfigDir 同源）+ 会话 cwd 经
// deps.getSessionCwd 注入；② prompt mock 按命令内
// --req=<id> 同步写 {"scope":"ok"} 回执（extension 写侧时序：handler 落盘先于
// prompt resolve）。

/** 从命令文本解析 --req=<id> 并写成功回执（目录经生产同源单源函数推导，mainSessionId 分区键）。 */
function writeOkReceiptFromCommand(sid: string, dataDir: string, text: string): void {
  const req = /--req=([\w-]+)/.exec(text)?.[1]
  if (req === undefined) return
  const resultsFile = join(getSubagentMessageResultsDir(sid, dataDir), `${req}.json`)
  mkdirSync(dirname(resultsFile), { recursive: true })
  writeFileSync(resultsFile, JSON.stringify({ scope: 'ok' }))
}

/** 回执通道装置：cwd 注入 deps.getSessionCwd，测试 finally 调 dispose 清理。 */
function armReceiptChannel(): { agentDir: string; cwd: string; dispose: () => void } {
  const agentDir = mkdtempSync(join(tmpdir(), 'session-records-receipt-'))
  piAgentDirRef.dir = agentDir
  return {
    agentDir,
    cwd: join(agentDir, 'proj'),
    dispose: () => {
      piAgentDirRef.dir = ''
      rmSync(agentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    },
  }
}

describe('订阅与缓存注册', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('subscribe 注册 handler：触发后缓存就位，失效可拉取', async () => {
    const { records, client } = makeRecords()
    const fire = registerSession(records)
    client.getEntries.mockResolvedValue({ data: { entries: [...subagentRecordEntry('sa-1', 'running', 'e1')], leafId: 'e1' } })
    fire('s1')
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(client.getEntries).toHaveBeenCalledTimes(1)
  })

  it('未注册 session 的失效 no-op（冷启动走磁盘路径）', async () => {
    const { records, client } = makeRecords()
    records.invalidateRecordEntries('s-unknown', 'subagent-record')
    await flushDebounce()
    expect(client.getEntries).not.toHaveBeenCalled()
  })
})

describe('invalidateRecordEntries：防抖', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('防抖窗口内多次失效合并为一次拉取', async () => {
    const { records, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    records.invalidateRecordEntries('s1', 'subagent-record')
    records.invalidateRecordEntries('s1', 'workflow-record')
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(client.getEntries).toHaveBeenCalledTimes(1)
  })

  it('非子代理 customType 忽略（entry_appended 主信号的其他 custom entry）', async () => {
    const { records, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    records.invalidateRecordEntries('s1', 'other-custom-type')
    await flushDebounce()
    expect(client.getEntries).not.toHaveBeenCalled()
  })
})

describe('refreshRecordEntries：拉取与发布', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  // 「全量路径：有变化才发布」用例已并入 session-子代理-reconcile.test.ts「送达水位发布门」
  // （严格超集：三家族帧 + 内容等价），此处不重复。

// 「同值重复 entry 不重复发布」用例与 session-子代理-reconcile.test.ts
  // 「同值增量（新 entryId 同内容）不发布」场景相同，此处不重复。

  it('派生视图未就绪时报告到达 → 就地建派生视图后应用并发布（D3 顺带发现 5：不再丢报等待轮边界冷读）', async () => {
    // 场景：session 注册了但从无订阅拉取（recordEntriesCaches 无该 session 缓存），
    // 子代理域运行日志事件报告先到——修复前返回 false（写侧折叠，事件要等下次
    // ensureProjection 触发点才冷读收敛，托盘「进行中」轮内全程停留旧态）。
    const dir = mkdtempSync(join(tmpdir(), 'session-records-early-report-'))
    // 记录事件文件：subagent-created（round-started 前置身份帧）+ round-started（running 态事实）
    // 目录锚 = getSubagentRecordsDir(sessionId)（session 存储树根会话分区——与生产
    // 同源；分区键即会话 id s1）
    const recordsDir = getSubagentRecordsDir('s1', dir)
    mkdirSync(recordsDir, { recursive: true })
    const eventsPath = join(recordsDir, 'sa-early.events')
    const created = { type: 'subagent-events', id: 'sa-early', ver: 1 }
    const createdFrame = { type: 'subagent-created', seq: 1, ts: 1000, id: 'sa-early', agent: 'worker', task: 't', slug: 's', origin: 'tool', mainSessionId: 's1', depth: 0, mode: 'background', startedAt: 1000 }
    const turnStarted = { type: 'subagent-turn-started', seq: 2, ts: 1100, id: 'sa-early', turn: 1 }
    writeFileSync(eventsPath, [created, createdFrame, turnStarted].map((l) => JSON.stringify(l)).join('\n') + '\n')
    try {
      piAgentDirRef.dir = dir
      const { records, publish } = makeRecords({
        sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath: join(dir, 's1.jsonl'), cwd: dir }]) } as unknown as ISessionStore,
      })
      registerSession(records) // 只注册生命周期（不触发任何拉取/订阅链——缓存与派生视图均未建）
      writeFileSync(join(dir, 's1.jsonl'), '{}\n')

      const acked = routeLogReport('s1', {
        domain: 'record',
        fileKey: 'sa-early',
        events: [createdFrame, turnStarted],
        sessionId: 's1',
        emittedAt: Date.now(),
      })
      // 修复前 false（派生视图未建丢报）；修复后就地建派生视图 + 应用成功 + 回 ack
      expect(acked).toBe(true)
      const subMsgs = publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.subagents')
      expect(subMsgs.length).toBeGreaterThanOrEqual(1)
      // 派生视图内的成员是 running 态（round-started 折叠产物——托盘「进行中」计数的数据源）
      const payload = subMsgs[0]![1] as { payload: { subagents: Array<{ subagentId: string; status: string }> } }
      const member = (payload.payload.subagents ?? []).find((r) => r.subagentId === 'sa-early')
      expect(member?.status).toBe('running')
    } finally {
      piAgentDirRef.dir = ''
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('轮终翻转维度（终态条目注册→idle / result 写入 / model 写入）触发 publish；legacy 残留键容忍不触发', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    client.getEntries.mockResolvedValue({ data: { entries: [...subagentRecordEntry('sa-1', 'running', 'e1')], leafId: 'e1' } })
    fire('s1')
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(publish).toHaveBeenCalledTimes(1)

    // 逐维度翻转：去重层若缺比对会把「轮终」的显示信号静默吞掉（不 publish）
    // ① 终态条目落盘（status running→idle + result 写入）；② 终态字段 model 再翻
    for (const [entryId, extra] of [
      ['e-result', { result: 'round output' }],
      ['e-model', { result: 'round output', model: 'p/m' }],
    ] as Array<[string, Record<string, unknown>]>) {
      client.getEntries.mockResolvedValue({
        data: { entries: [...subagentRecordEntry('sa-1', 'done', entryId, extra)], leafId: 'e-x' },
      })
      records.invalidateRecordEntries('s1', 'subagent-record')
      await flushDebounce()
    }
    expect(publish).toHaveBeenCalledTimes(3)

    // legacy 残留键（chatMode 等 v1 字段）不进 v2 派生视图词表：叠加在前一形态之上仅新增
    // 该键，其余字段全同 → 派生视图值不变，不构成 publish 信号。
    client.getEntries.mockResolvedValue({
      data: { entries: [...subagentRecordEntry('sa-1', 'done', 'e-chatmode-legacy', { result: 'round output', model: 'p/m', chatMode: false })], leafId: 'e-x' },
    })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(publish).toHaveBeenCalledTimes(3)
  })

  it('lastTurn 比对位：仅 lastTurn 变化的投影也触发 publish（漏比对 = wire 永不下发新轮回执）', async () => {
    // [subagent-observability u3 F4] 构造「除 lastTurn 外全字段相等」的两轮投影：
    // 第二轮回执与前轮同 stopReason/turns/totalTokens/resultSummary，仅多
    // promptDisposition——发布去重层缺 lastTurn 比对位时判全等 → 不发布 → 红点
    // 判据失真。事件驱动链（report → fold → 投影 → 发布门）全真，不经 entry 面。
    const dir = mkdtempSync(join(tmpdir(), 'session-records-lastround-'))
    const recordsDir = getSubagentRecordsDir('s1', dir)
    mkdirSync(recordsDir, { recursive: true })
    const eventsPath = join(recordsDir, 'sa-lr.events')
    const header = { type: 'subagent-events', id: 'sa-lr' }
    const created = { type: 'subagent-created', seq: 1, ts: 1000, id: 'sa-lr', agent: 'worker', task: 't', slug: 's', origin: 'tool', mainSessionId: 's1', depth: 0, mode: 'background', startedAt: 1000 }
    // 两轮回执事实字段刻意同值（stopReason/turns/totalTokens/resultSummary）——
    // 第二轮仅多 promptDisposition（lastTurn 的键）。
    const roundIdle1 = { type: 'subagent-turn-ended', seq: 2, ts: 2000, turn: 1, stopReason: 'stop', turns: 2, totalTokens: 500, resultSummary: 'round reply' }
    const reopened = { type: 'subagent-reopened', seq: 3, ts: 3000, reopenGeneration: 2, turn: 0 }
    const turnStarted = { type: 'subagent-turn-started', seq: 4, ts: 3100, turn: 2, reopenGeneration: 2 }
    const roundIdle2 = { type: 'subagent-turn-ended', seq: 5, ts: 4000, turn: 2, stopReason: 'stop', turns: 2, totalTokens: 500, resultSummary: 'round reply', promptDisposition: 'queued' }
    writeFileSync(eventsPath, [header, created, roundIdle1].map((l) => JSON.stringify(l)).join('\n') + '\n')
    interface WireMember { // oe-exempt:20261224:test:测试内 fixture 形态类型（单实现为当前测试形态，非生产扩展点）
      subagentId: string
      status: string
      turns?: number
      lastTurn?: { turns?: number; result?: string; promptDisposition?: string }
    }
    const membersOf = (frame: unknown): WireMember =>
      ((frame as { payload: { subagents: WireMember[] } }).payload.subagents ?? []).find((r) => r.subagentId === 'sa-lr')!
    try {
      piAgentDirRef.dir = dir
      const { records, publish } = makeRecords({
        sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath: join(dir, 's1.jsonl'), cwd: dir }]) } as unknown as ISessionStore,
      })
      registerSession(records)
      writeFileSync(join(dir, 's1.jsonl'), '{}\n')

      expect(routeLogReport('s1', {
        domain: 'record',
        fileKey: 'sa-lr',
        events: [created, roundIdle1],
        sessionId: 's1',
        emittedAt: Date.now(),
      })).toBe(true)
      const subMsgs = () => publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.subagents')
      expect(subMsgs().length).toBeGreaterThanOrEqual(1)
      const first = membersOf(subMsgs()[0]![1])
      expect(first.lastTurn).toEqual({ turns: 2, result: 'round reply' })

      // 第二轮：仅 lastTurn.promptDisposition 新增（其余投影字段全等）→ 必须发布
      writeFileSync(eventsPath, [reopened, turnStarted, roundIdle2].map((l) => JSON.stringify(l)).join('\n') + '\n', { flag: 'a' })
      expect(routeLogReport('s1', {
        domain: 'record',
        fileKey: 'sa-lr',
        events: [reopened, turnStarted, roundIdle2],
        sessionId: 's1',
        emittedAt: Date.now(),
      })).toBe(true)
      const frameCount = subMsgs().length
      const second = membersOf(subMsgs()[frameCount - 1]![1])
      // 「仅 lastTurn 变化」的构造前提钉住（其余字段与首轮逐项相等）
      expect(second.status).toBe(first.status)
      expect(second.turns).toBe(first.turns)
      expect(second.lastTurn).toEqual({ turns: 2, result: 'round reply', promptDisposition: 'queued' })
      // 发布锚：比对位删除（漏比对）时本断言红——wire 永不下发新轮回执
      expect(frameCount).toBeGreaterThanOrEqual(2)
    } finally {
      piAgentDirRef.dir = ''
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('engine 域同值新引用不重复发布（字段级浅比较——引用比较会把每轮重解析误判为变化）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    // engine 锚齐备的 zcode 子代理形态（终态条目承载 engine/engineHandle；
    // sessionRef 键序 = sessionId 在前）
    client.getEntries.mockResolvedValue({
      data: {
        entries: [...subagentRecordEntry('sa-1', 'done', 'e1', {
          engine: 'zcode',
          engineHandle: {
            sessionRef: { sessionId: 'z-1', dbPath: '/engines/zcode/session-db/db.sqlite' },
            poolKey: 'shared',
          },
        })],
        leafId: 'e1',
      },
    })
    fire('s1')
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(publish).toHaveBeenCalledTimes(1)

    // 增量窗口返回同值新 entry：extractor 重新解析产生全新对象引用（applyRecordEntries
    // 每轮重扫），且 sessionRef 刻意换键序（dbPath 在前）——字段级浅比较判相等不发布
    client.getEntries.mockResolvedValue({
      data: {
        entries: [...subagentRecordEntry('sa-1', 'done', 'e9', {
          engine: 'zcode',
          engineHandle: {
            sessionRef: { dbPath: '/engines/zcode/session-db/db.sqlite', sessionId: 'z-1' },
            poolKey: 'shared',
          },
        })],
        leafId: 'e9',
      },
    })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(publish).toHaveBeenCalledTimes(1)
  })

  it('zcode 续聊换锚：engineHandle.sessionRef.sessionId 变化是真值变化必须 publish', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    client.getEntries.mockResolvedValue({
      data: {
        entries: [...subagentRecordEntry('sa-1', 'done', 'e1', {
          engine: 'zcode',
          engineHandle: {
            sessionRef: { sessionId: 'z-1', dbPath: '/engines/zcode/session-db/db.sqlite' },
            poolKey: 'shared',
          },
        })],
        leafId: 'e1',
      },
    })
    fire('s1')
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(publish).toHaveBeenCalledTimes(1)

    // 续聊后每轮换新 session（子代理锚已换新）——sessionRef.sessionId 真变化触发 publish
    client.getEntries.mockResolvedValue({
      data: {
        entries: [...subagentRecordEntry('sa-1', 'done', 'e2', {
          engine: 'zcode',
          engineHandle: {
            sessionRef: { sessionId: 'z-2', dbPath: '/engines/zcode/session-db/db.sqlite' },
            poolKey: 'shared',
          },
        })],
        leafId: 'e2',
      },
    })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(publish).toHaveBeenCalledTimes(2)
  })

  it('增量路径：cursor 建立后失效走 getEntries(since)', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    client.getEntries.mockResolvedValue({ data: { entries: [...subagentRecordEntry('sa-1', 'running', 'e1')], leafId: 'e1' } })
    fire('s1')
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()

    client.getEntries.mockClear()
    client.getEntries.mockResolvedValue({ data: { entries: [...subagentRecordEntry('sa-1', 'done', 'e2')], leafId: 'e2' } })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(client.getEntries).toHaveBeenCalledWith('e1')
    const subagentsMsgs = publish.mock.calls.filter(([, msg]) => (msg as { type: string }).type === 'session.subagents')
    expect(subagentsMsgs).toHaveLength(2) // 第一轮全量 + 增量变化各一帧
    expect((subagentsMsgs.at(-1)![1] as { payload: { subagents: Array<{ status: string }> } }).payload.subagents[0].status).toBe('idle') // [U6/D5] legacy done 归一 idle
  })

  it('游标失效自愈：Entry not found → 丢 cursor 第二轮全量重建', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    client.getEntries.mockResolvedValue({ data: { entries: [...subagentRecordEntry('sa-1', 'running', 'e1')], leafId: 'e1' } })
    fire('s1')
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()

    // since 拉取报 Entry not found → 同一次 refresh 内丢 cursor 全量重新拉取
    client.getEntries.mockImplementation(async (since?: string) => {
      if (since !== undefined) throw new Error('Entry not found: e1')
      return { data: { entries: [...subagentRecordEntry('sa-1', 'done', 'e5')], leafId: 'e5' } } as GetEntriesResult
    })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(client.getEntries).toHaveBeenCalledWith('e1')
    expect(client.getEntries).toHaveBeenCalledWith()
    // 自愈重建后的状态经发布可见（取最后一帧——第一轮全量已发过 running 帧）
    const subagentsMsgs = publish.mock.calls.filter(([, msg]) => (msg as { type: string }).type === 'session.subagents')
    expect((subagentsMsgs.at(-1)![1] as { payload: { subagents: Array<{ status: string }> } }).payload.subagents[0].status).toBe('idle') // [U6/D5] legacy done 归一 idle
  })

  it('其他 RPC 错误：不发布、cursor 保留（下次重试仍走增量）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    client.getEntries.mockResolvedValue({ data: { entries: [...subagentRecordEntry('sa-1', 'running', 'e1')], leafId: 'e1' } })
    fire('s1')
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    publish.mockClear()

    client.getEntries.mockRejectedValue(new Error('rpc timeout'))
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(publish).not.toHaveBeenCalled()

    // 恢复后重试：仍带原 cursor（未被丢弃）
    client.getEntries.mockResolvedValue({ data: { entries: [], leafId: 'e1' } })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(client.getEntries).toHaveBeenCalledWith('e1')
  })

  it('inflight 共享：拉取在途时的新失效复用同一 promise', async () => {
    const { records, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    let release!: (v: GetEntriesResult) => void
    client.getEntries.mockImplementation(async () => new Promise<GetEntriesResult>((resolve) => { release = resolve }))
    records.invalidateRecordEntries('s1', 'subagent-record')
    // 同步推进：防抖到期 → refresh 同步段启动（inflight 已设，getEntries 挂起）
    vi.advanceTimersByTime(RECORD_ENTRY_DEBOUNCE_MS)
    // 拉取在途：新失效 → 新防抖 → 到期后 refresh 复用 inflight（不重复 RPC）
    records.invalidateRecordEntries('s1', 'subagent-record')
    vi.advanceTimersByTime(RECORD_ENTRY_DEBOUNCE_MS)
    release({ data: { entries: [...subagentRecordEntry('sa-1', 'running', 'e1')], leafId: 'e1' } })
    await Promise.resolve()
    await Promise.resolve()
    expect(client.getEntries).toHaveBeenCalledTimes(1)
  })

  it('session 已销毁检查：hasSession false 时 merge 但不 publish', async () => {
    const { records, publish, client } = makeRecords({ hasSession: vi.fn(() => false) })
    const fire = registerSession(records)
    client.getEntries.mockResolvedValue({ data: { entries: [...subagentRecordEntry('sa-1', 'running', 'e1')], leafId: 'e1' } })
    fire('s1')
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(publish).not.toHaveBeenCalled()
  })

  it('client 不存在（session 已死）：getClient 命中后 warn 显形，拉取冻结 no-op', async () => {
    const getClient = vi.fn(() => undefined)
    const { records, client } = makeRecords({ pm: { getClient } as unknown as IProcessManager })
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {})
    const fire = registerSession(records)
    fire('s1')
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    // 生产代码真实消费的是 getClient('s1') 的 undefined 返回——断言打在 deps spy 上
    expect(getClient).toHaveBeenCalledWith('s1')
    expect(client.getEntries).not.toHaveBeenCalled()
    // [pull-push W0] 断点显形：warn 落「refresh skipped: pi client unavailable」恢复语义文案
    expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('refresh skipped: pi client unavailable'))).toBe(true)
    warnSpy.mockRestore()
  })
})


describe('onSessionDisposed', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('清缓存并停防抖定时器（pending 防抖到期后不拉取）', async () => {
    const { records, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    records.invalidateRecordEntries('s1', 'subagent-record')
    records.onSessionDisposed('s1')
    await flushDebounce()
    expect(client.getEntries).not.toHaveBeenCalled()
    // 缓存条目已删：后续失效 no-op
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(client.getEntries).not.toHaveBeenCalled()
  })

  it('未注册 session 的 dispose 幂等 no-op', () => {
    const { records } = makeRecords()
    expect(() => records.onSessionDisposed('s-none')).not.toThrow()
  })
})

describe('[RT-4#9] invalidateRecordEntries 未知 customType 早退门 warn 显形', () => {
  it('非白名单 customType 早退 + warn（按类型去重一次），白名单不受影响', async () => {
    vi.useFakeTimers()
    const { records, client } = makeRecords()
    const fire = registerSession(records)
    fire('s1')
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // 同一未知类型两次：warn 只落一次（去重）
      records.invalidateRecordEntries('s1', 'future-record-kind')
      records.invalidateRecordEntries('s1', 'future-record-kind')
      // 文案子串随 D5 放宽后的双形态指引更新（旧形态 "unknown customType ... dropped" 已退役）
      const warns = warnSpy.mock.calls.filter((c) => String(c[0]).includes("non-record customType 'future-record-kind' reached the gate"))
      expect(warns).toHaveLength(1)

      // 白名单类型不受影响：正常调度防抖拉取
      records.invalidateRecordEntries('s1', 'subagent-record')
      await vi.advanceTimersByTimeAsync(RECORD_ENTRY_DEBOUNCE_MS)
      expect(client.getEntries).toHaveBeenCalled()
    } finally {
      warnSpy.mockRestore()
      vi.useRealTimers()
    }
  })
})

describe('磁盘读侧（scanSessions → extractor 真实执行）', () => {
  it('getSubagents：定位 session 文件后经 extractor 提取子代理列表', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-records-test-'))
    const filePath = join(dir, 'session.jsonl')
    writeFileSync(filePath, jsonlLines(subagentRecordEntry('sa-1', 'running', 'e1')))
    const { records } = makeRecords({
      sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath }]) } as unknown as ISessionStore,
    })
    const result = await records.getSubagents('s1')
    expect(result.records).toHaveLength(1)
    expect('oversize' in result).toBe(false)
    expect(result.records[0]).toEqual(expect.objectContaining({ subagentId: 'sa-1', status: 'running' }))
  })

  it('getSubagents：session 不在扫描结果返回 []', async () => {
    const { records } = makeRecords()
    // [待裁决项 4] 无扫描命中 = 空列表 + found:false（与「在册但真空」分形）
    expect(await records.getSubagents('s-none')).toEqual({ records: [], found: false, batchInProgress: false })
  })

it('废弃 32MB 阈值：文件 >32MB 时 getSubagents 仍完整返回子代理列表（不降级空列表、无 oversize 字段）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-records-oversize-'))
    const filePath = join(dir, 'huge-session.jsonl')
    try {
      // 首行合法 v2 子代理条目（mainSessionId 与查询 sid 一致）+ 一行 33MB 对话填充行（带换行符）撑过旧 32MB 阈值
      const reg = subagentRecordEntry('sa-big', 'done', 'e-big', { mainSessionId: 's-big' })
      const padLine = JSON.stringify({ type: 'message', id: 'pad-big', parentId: 'e-big', timestamp: '2026-12-31T00:00:00Z', message: { role: 'user', content: 'y'.repeat(33 * 1024 * 1024) } })
      writeFileSync(filePath, jsonlLines([{ type: 'session', id: 's-big', cwd: '/tmp/big', timestamp: '2026-12-31T00:00:00Z' }, ...reg]) + padLine + '\n')
      expect(statSync(filePath).size).toBeGreaterThan(32 * 1024 * 1024)
      const { records } = makeRecords({
        sessionStore: { scanSessions: vi.fn(() => [{ id: 's-big', filePath, cwd: '/tmp/big' }]) } as unknown as ISessionStore,
      })
      const first = await records.getSubagents('s-big')
      expect(first.found).toBe(true)
      expect('oversize' in first).toBe(false)
      expect(first.records.some((r) => r.subagentId === 'sa-big')).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  // ── [U2 路径解析单点直查 D5]：查询定位走登记表 + 单文件直查，稳态零扫描；miss 回退
  // 不静默 found=false；同路径换 id 防御。fixture 首行为真 session header（header 惰性读
  // 校验的对象）──
  //
  // [U2 验收条款③·header 惰性读成本实测记录] 2026-11-01，darwin arm64，Node v24：
  // 实测对象 = 未激活会话单文件直查的 header 校验读（resolveQuerySessionRef 一/二级的
  // parseSessionHeader 首行读）。fixture = 200 个 100KB 兄弟会话目录 + 目标文件三档
  // 尺寸（64KB / 8MB / 32MB，32MB = oversize 阈值），warmup 200 次、计时 1000 次取中位：
  //   64KB median 0.012ms（p95 0.017ms）；8MB 0.012ms（p95 0.015ms）；32MB 0.011ms（p95 0.015ms）
  // 结论：单次直查 ~10-17µs，与文件尺寸（首行读不触尾部）及目录会话数（只开目标一个
  // 文件）解耦；对照退役形态 readFileSync 全量读 32MB = median 9.413ms（约 800 倍）。
  // 复测方式：按本节 fixture 形态写临时 vitest 用例（parseSessionHeader 计时 +
  // readFileSync 对照），`cd packages/runtime && npx vitest run <该临时文件>`，跑完即删。
  // 对照 M1 resolveSessionContext 先例：M1 实体不在本基线（btw 域在途），按同形态自测记录。
  const U2_SESSION_HEADER: Record<string, unknown> = {
    type: 'session', id: 's1', cwd: '/tmp/proj', timestamp: '2026-11-01T00:00:00Z',
  }

  function writeU2SessionFile(filePath: string, entries: Array<Record<string, unknown>>): void {
    writeFileSync(filePath, jsonlLines([U2_SESSION_HEADER, ...entries]))
  }

  it('[U2 D5] 稳态查询零扫描（登记表 + 单文件直查）；文件移动后回退扫描重建定位，不静默 found=false', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-records-u2-'))
    try {
      const filePathV1 = join(dir, '2026-11-01T00-00-00-000Z_s1.jsonl')
      writeU2SessionFile(filePathV1, subagentRecordEntry('sa-1', 'running', 'e1'))
      const scanSessions = vi.fn(() => [{ id: 's1', filePath: filePathV1, cwd: '/tmp/proj' }])
      const { records } = makeRecords({
        sessionStore: { scanSessions } as unknown as ISessionStore,
      })
      // 首查：三级直查全 miss（登记表空 + meta 缓存空）→ 回退 force 扫描命中 → 登记
      const first = await records.getSubagents('s1')
      expect(first.found).toBe(true)
      expect(first.records.map((r) => r.subagentId)).toEqual(['sa-1'])
      expect(scanSessions).toHaveBeenCalledTimes(1)
      // 稳态二查：登记表命中（header 校验读首行）→ 零扫描调用——查询成本与全目录会话数解耦
      const second = await records.getSubagents('s1')
      expect(second.found).toBe(true)
      expect(scanSessions).toHaveBeenCalledTimes(1)
      // 归档/移动形态：文件搬走（旧路径消失）→ 登记条目 header 校验失败 → 回退扫描
      // （侧栏扫描管线已同步新位置）重建定位——回退路径不静默返回 found=false
      const filePathV2 = join(dir, 'moved_s1.jsonl')
      renameSync(filePathV1, filePathV2)
      writeU2SessionFile(filePathV2, subagentRecordEntry('sa-1', 'running', 'e1'))
      scanSessions.mockReturnValue([{ id: 's1', filePath: filePathV2, cwd: '/tmp/proj' }])
      const third = await records.getSubagents('s1')
      expect(third.found).toBe(true)
      expect(third.records.map((r) => r.subagentId)).toEqual(['sa-1'])
      expect(scanSessions).toHaveBeenCalledTimes(2) // 回退确实扫了（非静默 miss）
      // 新登记后稳态复归零扫描
      await records.getSubagents('s1')
      expect(scanSessions).toHaveBeenCalledTimes(2)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('[U2 D5] 同路径换 id（外部整文件替换）：登记条目 header 校验失败 → 删条目回退扫描，不拿旧条目错答', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-records-u2-swap-'))
    try {
      const filePath = join(dir, 'session.jsonl')
      writeU2SessionFile(filePath, subagentRecordEntry('sa-1', 'running', 'e1'))
      const scanSessions = vi.fn(() => [{ id: 's1', filePath, cwd: '/tmp/proj' }])
      const { records } = makeRecords({
        sessionStore: { scanSessions } as unknown as ISessionStore,
      })
      await records.getSubagents('s1') // 首查登记（回退扫描）
      expect(scanSessions).toHaveBeenCalledTimes(1)
      // 外部替换：同路径文件换成另一 id 的会话（header.id = s-other）
      writeFileSync(filePath, jsonlLines([
        { type: 'session', id: 's-other', cwd: '/tmp/other', timestamp: '2026-11-01T00:00:00Z' },
        ...subagentRecordEntry('sa-9', 'running', 'e9'),
      ]))
      // 二查：登记条目 header 校验失败（id 不符）→ 删条目 → 回退扫描（mock 仍回 s1 meta）
      const result = await records.getSubagents('s1')
      expect(scanSessions).toHaveBeenCalledTimes(2) // 校验失败未静默吞掉，回退重扫
      expect(result.found).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('[U1 检查点·同 id 复活布防] 导入落地失效（invalidateProjectionAfterImport）：整文件替换后下轮查询全量重建，不漏读新文件头部', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-records-import-land-'))
    try {
      const filePath = join(dir, 'session.jsonl')
      // V1：原会话（header + sa-1 注册行）——首查建投影、游标登记到 V1 文件尾
      writeU2SessionFile(filePath, subagentRecordEntry('sa-1', 'running', 'e1'))
      const { records } = makeRecords({
        sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath, cwd: '/tmp/proj' }]) } as unknown as ISessionStore,
      })
      const first = await records.getSubagents('s1')
      expect(first.records.map((r) => r.subagentId)).toEqual(['sa-1'])
      // 外部删除 + 同 id 导入复活：同路径整文件替换（新文件 size ≥ 旧游标，头部为全新内容）
      writeU2SessionFile(filePath, [
        ...subagentRecordEntry('sa-2', 'running', 'e2'),
        ...subagentRecordEntry('sa-3', 'running', 'e3'),
      ])
      // 布防形态对照：不失效时 size/游标核对把新文件误判为增量，从旧游标续读漏掉 sa-2
      const unguarded = await records.getSubagents('s1')
      expect(unguarded.records.some((r) => r.subagentId === 'sa-2')).toBe(false)
      // 导入落地失效：派生缓存与游标按会话 id 失效（旧投影 dispose + 游标清零）
      records.invalidateProjectionAfterImport('s1')
      // 下轮查询走 buildProjection 首建全量重建——新文件头部 entry 全量可见（AX1 真值）
      const after = await records.getSubagents('s1')
      expect(after.found).toBe(true)
      expect(after.records.map((r) => r.subagentId).sort()).toEqual(['sa-2', 'sa-3'])
      // 无缓存条目的会话：no-op（缓存不存在即无失效对象，不抛错）
      expect(() => records.invalidateProjectionAfterImport('s-never-queried')).not.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

describe('getSubagentHistory：负路径检查', () => {
  beforeEach(() => { piAgentDirRef.dir = mkdtempSync(join(tmpdir(), 'session-records-piagent-')) })
  afterEach(() => { piAgentDirRef.dir = '' })

  it('子代理不存在返回 []', async () => {
    const { records } = makeRecords()
    expect(await records.getSubagentHistory('s1', 'sa-none')).toEqual({ messages: [], truncated: false })
  })

  it('路径穿越检查：sessionFile 逃出 piAgentDir 的子代理历史返回 []', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-records-test-'))
    const filePath = join(dir, 'session.jsonl')
    // sessionFile 在 v2 契约里归终态条目（注册条目身份域无该字段）——用终态形态承载逃逸路径
    writeFileSync(filePath, jsonlLines(subagentRecordEntry('sa-1', 'done', 'e1', { sessionFile: '/etc/passwd' })))
    const { records } = makeRecords({
      sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath }]) } as unknown as ISessionStore,
    })
    // 前置断言：逃逸路径确实进了子代理（防「sessionFile 未派生视图 → 空值假绿」）
    expect((await records.getSubagents('s1')).records[0]!.sessionFile).toBe('/etc/passwd')
    expect(await records.getSubagentHistory('s1', 'sa-1')).toEqual({ messages: [], truncated: false })
  })
})

describe('getSubagentHistory：新布局守卫（A9 修复）', () => {
  beforeEach(() => { piAgentDirRef.dir = mkdtempSync(join(tmpdir(), 'session-records-exttree-')) })
  afterEach(() => {
    rmSync(piAgentDirRef.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    piAgentDirRef.dir = ''
  })

  /** 主 session fixture（终态条目承载 sessionFile，与既有逃逸用例同形态）。 */
  function recordsWithSessionFile(sessionFile: string) {
    const dir = mkdtempSync(join(tmpdir(), 'session-records-test-'))
    const filePath = join(dir, 'session.jsonl')
    writeFileSync(filePath, jsonlLines(subagentRecordEntry('sa-1', 'done', 'e1', { sessionFile })))
    return {
      records: makeRecords({
        // convertHistory 透传 stub：getHistoryFromFilePath 转换链尾段 port（TC2 契约，
        // session-history.test.ts 同款 stub 形态）
        sessionStore: {
          scanSessions: vi.fn(() => [{ id: 's1', filePath }]),
          convertHistory: (messages: unknown[]) => messages,
        } as unknown as ISessionStore,
      }).records,
      cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }),
    }
  }

  it('新布局路径过守卫：ext-sessions 会话树内的 subagent JSONL 返回真实历史', async () => {
    // [session-store-layout-inversion] 新布局：subagent 会话 jsonl =
    // <dataDir>/ext-sessions/<rootSid>/subagents/sessions/*.jsonl——修复前守卫锚旧
    // <dataDir>/agent/ 布局恒拒（执行记录结构性恒空），修复后放行并真实读取。
    const subFile = join(piAgentDirRef.dir, 'ext-sessions', 's1', 'subagents', 'sessions', 'sa-1.jsonl')
    mkdirSync(dirname(subFile), { recursive: true })
    writeFileSync(subFile, [
      JSON.stringify({ type: 'message', id: 'm0', message: { role: 'user', content: '子代理任务输入' } }),
      JSON.stringify({ type: 'message', id: 'm1', message: { role: 'assistant', content: [{ type: 'text', text: '子代理执行输出' }] } }),
    ].join('\n') + '\n')
    const { records, cleanup } = recordsWithSessionFile(subFile)
    try {
      // 前置断言：sessionFile 确实进了子代理（防「未派生视图 → 空值假绿」）
      expect((await records.getSubagents('s1')).records[0]!.sessionFile).toBe(subFile)
      const history = await records.getSubagentHistory('s1', 'sa-1')
      expect(history.messages.length).toBeGreaterThan(0)
      expect(history.truncated).toBe(false)
    } finally {
      cleanup()
    }
  })

  it('树外路径仍被拒：dataDir 内但 ext-sessions 树外不读（穿越防线不随锚迁移放松）', async () => {
    // dataDir 内、session 存储树外（旧布局落点 <dataDir>/agent/ 形态）：守卫锚迁到
    // ext-sessions 树根后仍必须拒——防锚迁移放大读面（数据根下任意文件不可借道读出）
    const outside = join(piAgentDirRef.dir, 'agent', 'sessions', 'evil.jsonl')
    mkdirSync(dirname(outside), { recursive: true })
    writeFileSync(outside, JSON.stringify({ type: 'message', id: 'm0', message: { role: 'user', content: 'secret' } }) + '\n')
    const { records, cleanup } = recordsWithSessionFile(outside)
    try {
      expect((await records.getSubagents('s1')).records[0]!.sessionFile).toBe(outside)
      expect(await records.getSubagentHistory('s1', 'sa-1')).toEqual({ messages: [], truncated: false })
    } finally {
      cleanup()
    }
  })
})

describe('subagentAction：命令转发', () => {
  it('subagentAction cancel 转发 /subagents cancel <subagentId> --req=<uuid> 并消费回执（结果回执契约 2026-10-18）', async () => {
    const channel = armReceiptChannel()
    const { records , client } = makeRecords({ getSessionCwd: () => channel.cwd })
    ;(client.prompt as ReturnType<typeof vi.fn>).mockImplementation(async (text: string) => {
      writeOkReceiptFromCommand('s1', channel.agentDir, text)
    })
    try {
      await records.subagentAction('s1', 'cancel', { subagentId: 'sa-1' })
      // --req=<uuid> 请求作用域参数（uuid 段锚形态不锚值，randomUUID 运行期生成）
      expect(client.prompt).toHaveBeenCalledWith(
        expect.stringMatching(/^\/subagents cancel sa-1 --req=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
      )
      // 读后即删（请求作用域生命周期）：回执消费后目录不残留
      expect(readdirSync(getSubagentMessageResultsDir('s1', channel.agentDir))).toEqual([])
    } finally {
      channel.dispose()
    }
  })

  it('subagentAction message：--req=<uuid> 之后 text 经 encodeDirectiveText 编码保持命令单行', async () => {
    const channel = armReceiptChannel()
    const { records , client } = makeRecords({ getSessionCwd: () => channel.cwd })
    ;(client.prompt as ReturnType<typeof vi.fn>).mockImplementation(async (text: string) => {
      writeOkReceiptFromCommand('s1', channel.agentDir, text)
    })
    try {
      await records.subagentAction('s1', 'message', { subagentId: 'sa-1', text: 'line1\nline2\\end' })
      const sent = (client.prompt as unknown as { mock: { calls: string[][] } }).mock.calls[0][0] as string
      const parsed = /^\/subagents message sa-1 --req=([\w-]+) (.*)$/.exec(sent)
      // --req=<uuid> 夹在 subagentId 与 text 之间；uuid 锚形态，text 锚 encode 产物
      expect(parsed).not.toBeNull()
      expect(parsed![1]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      expect(parsed![2]).toBe(encodeDirectiveText('line1\nline2\\end'))
      expect(sent.includes('\n')).toBe(false)
    } finally {
      channel.dispose()
    }
  })

  it('subagentAction start 转发 /subagents start <slug> <task>', async () => {
    const { records , client } = makeRecords()
    await records.subagentAction('s1', 'start', { slug: 'worker', task: 'Do work' })
    expect(client.prompt).toHaveBeenCalledWith('/subagents start worker Do work')
  })

  it.each([
    ['cancel 缺 subagentId', 'cancel', {} as Record<string, string>, 'subagentId is required'],
    ['message 缺 text', 'message', { subagentId: 'sa-1' }, 'subagentId and text are required'],
    ['start 缺 slug', 'start', { task: 't' }, 'slug and task are required'],
  ])('协议错误 fail-fast：%s', async (_label, action, params, expected) => {
    const { records } = makeRecords()
    await expect(records.subagentAction('s1', action as 'cancel', params)).rejects.toThrow(expected)
  })

  it('subagentAction：session 不活跃 throw', async () => {
    const { records } = makeRecords({ pm: { getClient: vi.fn(() => undefined) } as unknown as IProcessManager })
    await expect(records.subagentAction('s1', 'cancel', { subagentId: 'sa-1' })).rejects.toThrow('Session s1 not active')
  })
})

describe('引擎配置（getPiAgentDir 重定向临时目录，锁与原子写真实执行）', () => {
  beforeEach(() => {
    piAgentDirRef.dir = mkdtempSync(join(tmpdir(), 'session-子代理-engines-'))
    mkdirSync(join(piAgentDirRef.dir, 'subagents'), { recursive: true })
  })
  afterEach(() => { piAgentDirRef.dir = '' })

  it('engines.json + config.json 读取：返回动态清单与默认引擎', async () => {
    writeFileSync(join(piAgentDirRef.dir, 'subagents', 'engines.json'), JSON.stringify({ engines: ['pi', 'codex'] }))
    writeFileSync(join(piAgentDirRef.dir, 'subagents', 'config.json'), JSON.stringify({ defaultEngine: 'codex' }))
    const { records } = makeRecords()
    // u7 扩展（engine-provider-unification D5）：reply 恒带 engineModels（zcode 键 =
    // deriveZcodeEngineModels 双源派生，测试环境读宿主真实 ~/.zcode——不锚内容只锚形态）
    // 与 engineDefaults（config.json absent → {}）
    const view = await records.getSubagentEngineConfig()
    expect(view).toEqual(expect.objectContaining({ engines: ['pi', 'codex'], defaultEngine: 'codex', engineDefaults: {} }))
    expect(Array.isArray(view.engineModels?.zcode)).toBe(true)
  })

  it('[W4] engines.json 缺失：runtime 自身发现回退（回退源单源化，静态 JSON 兜底已删）', async () => {
    const discoverEngines = vi.fn(() => ['zcode', 'custom'])
    const { records } = makeRecords({ discoverEngines })
    const view2 = await records.getSubagentEngineConfig()
    expect(view2).toEqual(expect.objectContaining({ engines: ['zcode', 'custom'], defaultEngine: 'pi', engineDefaults: {} }))
    expect(Array.isArray(view2.engineModels?.zcode)).toBe(true)
    expect(discoverEngines).toHaveBeenCalledOnce()
  })

  it('[W4] 发现零命中/失败：空清单（不再 [pi] 兜底——静态声明列出的 id 无 bin 可执行）', async () => {
    const zero = makeRecords({ discoverEngines: vi.fn(() => []) })
    expect(await zero.records.getSubagentEngineConfig()).toEqual(expect.objectContaining({ engines: [], defaultEngine: 'pi', engineDefaults: {} }))
    const failed = makeRecords({ discoverEngines: vi.fn(() => { throw new Error('discovery down') }) })
    expect(await failed.records.getSubagentEngineConfig()).toEqual(expect.objectContaining({ engines: [], defaultEngine: 'pi', engineDefaults: {} }))
  })

  it('setSubagentDefaultEngine：未知引擎 throw（GUI 端防呆）', async () => {
    writeFileSync(join(piAgentDirRef.dir, 'subagents', 'engines.json'), JSON.stringify({ engines: ['pi'] }))
    const { records } = makeRecords()
    await expect(records.setSubagentDefaultEngine('unknown-engine')).rejects.toThrow("unknown subagent engine 'unknown-engine'")
  })

  it('setSubagentDefaultEngine：清单内引擎写入 config.json 且保留其他字段', async () => {
    writeFileSync(join(piAgentDirRef.dir, 'subagents', 'engines.json'), JSON.stringify({ engines: ['pi', 'codex'] }))
    writeFileSync(join(piAgentDirRef.dir, 'subagents', 'config.json'), JSON.stringify({ defaultEngine: 'pi', other: 'kept' }))
    const { records } = makeRecords()
    await records.setSubagentDefaultEngine('codex')
    const written = JSON.parse(readFileSync(join(piAgentDirRef.dir, 'subagents', 'config.json'), 'utf8')) as Record<string, unknown>
    expect(written.defaultEngine).toBe('codex')
    expect(written.other).toBe('kept')
  })
})

// ─── A2（adversarial-review-fixes MF-B）：subagentAction 定向文本挂注入 ───
//
// 锁定三件事：① message/start 分支在 encodeDirectiveText 之前经 injector.inject
// （标记在原始文本上匹配）；② notice 在 client.prompt 成功之后发布（时机契约
// 与 dispatcher 同款）；③ cancel / workflows 内部命令不经注入器。

describe('subagentAction：skill 注入挂载（A2 MF-B）', () => {
  /** spy 注入器：记录调用文本，返回可辨识的改写产物 + 可编程 notices。 */
  function makeSpyInjector(result?: Partial<SkillInjectionResult>): {
    injector: SkillInjector
    inject: ReturnType<typeof vi.fn>
  } {
    const inject = vi.fn(async (_client: unknown, text: string): Promise<SkillInjectionResult> => ({
      text: `<<injected:${text}>>`,
      notices: [],
      ...result,
    }))
    return { injector: { inject } as unknown as SkillInjector, inject }
  }

  it('message：encode 之前注入原始 text，prompt 收到 encode(注入产物)，notice 在 prompt 之后', async () => {
    const notices = [{ reason: 'skill_missing' as const, skills: ['ghost'] }]
    const { injector, inject } = makeSpyInjector({ notices })
    const channel = armReceiptChannel()
    const { records, publish, client } = makeRecords({ getSessionCwd: () => channel.cwd }, injector)
    const calls: string[] = []
    ;(client.prompt as ReturnType<typeof vi.fn>).mockImplementation(async (text: string) => {
      calls.push(`prompt:${text}`)
      writeOkReceiptFromCommand('s1', channel.agentDir, text)
    })
    publish.mockImplementation((sid: string, msg: { type: string }) => {
      calls.push(`publish:${msg.type}`)
    })

    try {
      await records.subagentAction('s1', 'message', { subagentId: 'sa-1', text: '原始文本' })

      // ① 注入收到原始 text（encode 之前）
      expect(inject).toHaveBeenCalledTimes(1)
      expect(inject.mock.calls[0][1]).toBe('原始文本')
      // ② prompt 收到 encode(注入产物)；--req=<uuid> 请求作用域参数（结果回执契约 2026-10-18）
      const promptText = calls[0]!.slice('prompt:'.length)
      const parsed = /^\/subagents message sa-1 --req=([\w-]+) (.*)$/.exec(promptText)
      expect(parsed).not.toBeNull()
      expect(parsed![1]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      expect(parsed![2]).toBe(encodeDirectiveText('<<injected:原始文本>>'))
      // ③ 顺序：prompt 先于 notice（发送成功后才发布）
      // [chat-log T-b2] 双发：session.skillNotice 帧 + message.notice{kind:'skill'} 记录帧
      expect(calls).toHaveLength(3)
      expect(calls[0]).toBe(`prompt:/subagents message sa-1 --req=${parsed![1]} ${encodeDirectiveText('<<injected:原始文本>>')}`)
      expect(calls[1]).toBe('publish:session.skillNotice')
      expect(calls[2]).toBe('publish:message.notice')
      const noticeMsg = publish.mock.calls.find(([, msg]) => (msg as { type: string }).type === 'session.skillNotice')
      expect(noticeMsg).toBeDefined()
      expect(noticeMsg![0]).toBe('s1')
      expect((noticeMsg![1] as { payload: { reason: string; skills: string[] } }).payload)
        .toEqual({ sessionId: 's1', reason: 'skill_missing', skills: ['ghost'] })
      const recordMsg = publish.mock.calls.find(([, msg]) => (msg as { type: string }).type === 'message.notice')
      expect(recordMsg![0]).toBe('s1')
      expect((recordMsg![1] as { payload: Record<string, unknown> }).payload).toMatchObject({
        sessionId: 's1', kind: 'skill', details: { reason: 'skill_missing', skills: ['ghost'] },
      })
    } finally {
      channel.dispose()
    }
  })

  it('start：task 同款注入（encode 之前）+ notice', async () => {
    const { injector, inject } = makeSpyInjector()
    const { records, client } = makeRecords({}, injector)
    await records.subagentAction('s1', 'start', { slug: 'worker', task: '干点活' })
    expect(inject).toHaveBeenCalledTimes(1)
    expect(inject.mock.calls[0][1]).toBe('干点活')
    expect(client.prompt).toHaveBeenCalledWith(`/subagents start worker ${encodeDirectiveText('<<injected:干点活>>')}`)
  })

  it('prompt 失败：notice 不发布（发送成功后时机契约的否定用例）', async () => {
    const { injector } = makeSpyInjector({ notices: [{ reason: 'skill_missing', skills: ['ghost'] }] })
    const { records, publish, client } = makeRecords({}, injector)
    ;(client.prompt as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('pi reject'))
    await expect(records.subagentAction('s1', 'message', { subagentId: 'sa-1', text: 't' })).rejects.toThrow('pi reject')
    expect(publish).not.toHaveBeenCalled()
  })

  it('notices 为空：不发布任何 bus 消息（no-op 零噪音）', async () => {
    const { injector } = makeSpyInjector()
    const channel = armReceiptChannel()
    const { records, publish, client } = makeRecords({ getSessionCwd: () => channel.cwd }, injector)
    ;(client.prompt as ReturnType<typeof vi.fn>).mockImplementation(async (text: string) => {
      writeOkReceiptFromCommand('s1', channel.agentDir, text)
    })
    try {
      await records.subagentAction('s1', 'message', { subagentId: 'sa-1', text: 't' })
      expect(publish).not.toHaveBeenCalled()
    } finally {
      channel.dispose()
    }
  })

  it('cancel：不经注入器（内部命令显式跳过）', async () => {
    const { injector, inject } = makeSpyInjector()
    const channel = armReceiptChannel()
    const { records, client } = makeRecords({ getSessionCwd: () => channel.cwd }, injector)
    ;(client.prompt as ReturnType<typeof vi.fn>).mockImplementation(async (text: string) => {
      writeOkReceiptFromCommand('s1', channel.agentDir, text)
    })
    try {
      await records.subagentAction('s1', 'cancel', { subagentId: 'sa-1' })
      expect(inject).not.toHaveBeenCalled()
    } finally {
      channel.dispose()
    }
  })

  it('真注入器 + 纯文本：no-op 原文通过（mock client 无 getCommands 也不发起 RPC）', async () => {
    // 无标记文本在 parseSkillMarkers 短路返回前不触碰任何 client 方法——
    // mock client 只有 getEntries/prompt 两方法，注入若发起 RPC 即 TypeError 翻红
    const channel = armReceiptChannel()
    const { records, client } = makeRecords({ getSessionCwd: () => channel.cwd })
    ;(client.prompt as ReturnType<typeof vi.fn>).mockImplementation(async (text: string) => {
      writeOkReceiptFromCommand('s1', channel.agentDir, text)
    })
    try {
      await records.subagentAction('s1', 'message', { subagentId: 'sa-1', text: '纯文本' })
      // --req=<uuid> 之后的 text 为原文（no-op 注入不改写）
      expect(client.prompt).toHaveBeenCalledWith(
        expect.stringMatching(/^\/subagents message sa-1 --req=[\w-]+ 纯文本$/),
      )
    } finally {
      channel.dispose()
    }
  })
})

// ── plan-state 派生视图（plan 模式重设计 D1③④）─────────────────────────────

/** plan-state entry fixture（data 平铺四必填 + 三 optional，无 v 字段——D4 否决版本轴）。 */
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

/** 新七字段形态（扩展三 optional 齐全）。 */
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

describe('plan-state 派生视图（D1③④）', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('第二道门扩容：plan-state 不被早退（失效 → 防抖拉取真发生）', async () => {
    const { records, client } = makeRecords()
    const fire = registerSession(records)
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e1')], leafId: 'e1' },
    })
    fire('s1')
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()
    expect(client.getEntries).toHaveBeenCalledTimes(1)
  })

  it('派生 publish：payload = { sessionId, planState }（与 shared 协议对齐，docs/skills 透传）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e1')], leafId: 'e1' },
    })
    fire('s1')
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()

    const planMsgs = publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.planState')
    expect(planMsgs).toHaveLength(1)
    expect(planMsgs[0]![0]).toBe('s1')
    const payload = (planMsgs[0]![1] as { payload: { sessionId: string; planState: Record<string, unknown> } }).payload
    expect(payload.sessionId).toBe('s1')
    expect(payload.planState).toEqual(expect.objectContaining({
      isActive: true,
      skills: ['tech-design', 'dev-flow'],
      state: 'reviewing',
      docs: [expect.objectContaining({ fileName: 'design.md', version: 1 })],
    }))
    // D2 归一：旧字段不透出（entry reviewState:'awaiting' 归一为 state:'reviewing'）
    expect(payload.planState).not.toHaveProperty('reviewState')
    expect(payload.planState).not.toHaveProperty('reviewStateSource')
  })

  it('无 plan entry 不 publish（派生 null 且基线 null = 无变化，GUI 缺省即未激活）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    client.getEntries.mockResolvedValue({ data: { entries: [{ type: 'message', id: 'm1' }], leafId: 'm1' } })
    fire('s1')
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.planState')).toHaveLength(0)
  })

  it('同值重复 entry 不重复 publish（planStateEquals diff 基线）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e1')], leafId: 'e1' },
    })
    fire('s1')
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()
    expect(publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.planState')).toHaveLength(1)

    // 增量窗口返回同值新 entry（仅 entryId 变，快照未变）——不发布
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e9')], leafId: 'e9' },
    })
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()
    expect(publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.planState')).toHaveLength(1)
  })

  it('内容变化才 publish：reviewState 翻转 / docs version bump 各触发一次', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e1')], leafId: 'e1' },
    })
    fire('s1')
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()

    // revise：entry reviewState awaiting → revising（第二帧；D2 归一后派生 state reviewing → revising）
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('revising'), 'e2')], leafId: 'e2' },
    })
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()

    // 修订完成重登记：version bump（第三帧）
    const bumped = fullPlanData('awaiting')
    bumped.docs = [{ fileName: 'design.md', absPath: '/tmp/taiji-plan/auth/design.md', sourceSkill: 'tech-design', version: 2 }]
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(bumped, 'e3')], leafId: 'e3' },
    })
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()

    const planMsgs = publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.planState')
    expect(planMsgs).toHaveLength(3)
    expect((planMsgs[1]![1] as { payload: { planState: { state: string } } }).payload.planState.state).toBe('revising')
    expect((planMsgs[2]![1] as { payload: { planState: { docs: Array<{ version: number }> } } }).payload.planState.docs[0]!.version).toBe(2)
  })

  // §3.4 四触点第 3 层（发布水位）：仅 reviewStateSource 变化（D2 归一为 resumeHint，
  // 其余比对维度全等）必须 publish——漏比对会把 resumeHint 变化判「无变化」而抑制
  // session.planState 广播，renderer live 更新唯一通道是 WS 帧，帧被抑制即恒渲染旧降级
  // 文案（第 3 轮审查 P1）。
  it('仅 reviewStateSource→resumeHint 归一维度变化（其余维度全等）→ 恰好 publish 一帧 session.planState', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    // 首次拉取基线：awaiting 且无 source（旧 entry 形态，undefined 缺省）
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e1')], leafId: 'e1' },
    })
    fire('s1')
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()
    expect(publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.planState')).toHaveLength(1)

    // 同值新 entry 仅追加 reviewStateSource（resubmit 分支落盘后的重放形态；'explain'
    // 存量值在 extractor 归无值，白名单只认 'resubmit'——plan-state-extractor 裁决）
    const sourced = { ...fullPlanData('awaiting'), reviewStateSource: 'resubmit' }
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(sourced, 'e2')], leafId: 'e2' },
    })
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()

    const planMsgs = publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.planState')
    expect(planMsgs).toHaveLength(2)
    expect((planMsgs[1]![1] as { payload: { planState: { resumeHint?: string } } }).payload.planState.resumeHint).toBe('resubmit')
  })

  it('reset entry：isActive=false 且 docs 保留仍 publish（产物 tab 回看驱动，与 isActive 解耦）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e1')], leafId: 'e1' },
    })
    fire('s1')
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()

    const resetData = {
      isActive: false,
      planFilePath: '/tmp/taiji-plan/auth/plan.md',
      requirement: '',
      templateName: '',
      docs: [{ fileName: 'design.md', absPath: '/tmp/taiji-plan/auth/design.md', sourceSkill: 'tech-design', version: 1 }],
    }
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(resetData, 'e2')], leafId: 'e2' },
    })
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()

    const planMsgs = publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.planState')
    expect(planMsgs).toHaveLength(2)
    const last = (planMsgs[1]![1] as { payload: { planState: Record<string, unknown> } }).payload.planState
    expect(last.isActive).toBe(false)
    expect(last.docs).toEqual([expect.objectContaining({ fileName: 'design.md' })])
  })

  // ── [U5 plan 冷路径归一 D6] 冷路径读侧换源：getPlanState 与 getSubagents
  // 同一统一续读链（直查定位 → oversize 分流 → ensureProjection size/游标核对与续读），
  // plan 派生读 cache.planState（与 live planState 同一数据源、同一派生落点 mergePlanState），
  // 独立全文解析（extractPlanStateFromSessionFile）退役。验收对照：V7（冷启动 ≡ live）/
  // 无全文件 readFileSync / oversize 降级形态保持；RL7 = 冷热对拍断言（A7 行承接）。──

  it('[U5 D6] 冷路径 getPlanState：走统一续读链派生（与 getSubagents 同一读路径）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-records-plan-'))
    const filePath = join(dir, 'session.jsonl')
    writeFileSync(filePath, [
      JSON.stringify({ type: 'message', id: 'm1' }),
      JSON.stringify(planStateEntry(fullPlanData('awaiting'), 'e1')),
    ].join('\n'))
    try {
      const { records } = makeRecords({
        sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath }]) } as unknown as ISessionStore,
      })
      const view = await records.getPlanState('s1')
      expect(view.isActive).toBe(true)
      expect(view.state).toBe('reviewing')
      expect('reviewState' in view).toBe(false)
      expect(view.docs).toEqual([expect.objectContaining({ fileName: 'design.md', version: 1 })])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('[RL7 / U5 D6] 冷热对拍：冷启动 getPlanState 与激活会话后 cache.planState 派生结果一致', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-records-rl7-'))
    const filePath = join(dir, 'session.jsonl')
    // 磁盘腿与 live 腿同值 entry 集（plan entry + 子代理族混入——多族产出共存的续读链）
    const diskPlanEntry = planStateEntry(fullPlanData('awaiting'), 'e1')
    writeFileSync(filePath, [
      JSON.stringify({ type: 'message', id: 'm1' }),
      JSON.stringify(diskPlanEntry),
      ...subagentRecordEntry('sa-1', 'running', 'e2').map((e) => JSON.stringify(e)),
    ].join('\n') + '\n')
    try {
      const { records, client } = makeRecords({
        sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath, cwd: '/tmp/proj' }]) } as unknown as ISessionStore,
      })
      // 冷启动腿：无 live 数据——续读链首建扫描 + plan 派生（mergePlanState 全量语义）
      const cold = await records.getPlanState('s1')
      // live 腿：激活会话 → get_entries 全量轮返回同值 entry 集 → 同一派生函数落 cache.planState
      const fire = registerSession(records)
      client.getEntries.mockResolvedValue({
        data: { entries: [structuredClone(diskPlanEntry)], leafId: 'e1' },
      })
      fire('s1')
      records.invalidateRecordEntries('s1', 'plan-state')
      await flushDebounce()
      const cache = planStateCacheOf(records, 's1')
      expect(cache?.planState).not.toBeNull()
      expect(cold).toEqual(cache?.planState)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('[U5 D6] 冷启动后续读增量推进：追加 plan entry 后再次查询返回新值（同一游标链，非二次冷读）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-records-plan-incr-'))
    const filePath = join(dir, 'session.jsonl')
    writeFileSync(filePath, [
      JSON.stringify({ type: 'message', id: 'm1' }),
      JSON.stringify(planStateEntry(fullPlanData('awaiting'), 'e1')),
    ].join('\n') + '\n')
    try {
      const { records } = makeRecords({
        sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath }]) } as unknown as ISessionStore,
      })
      const first = await records.getPlanState('s1')
      expect(first.state).toBe('reviewing')
      // 跨实例追加（dc801b73d 陈旧缺陷回归形态的 plan 版）：磁盘新事实经下次查询续读可见
      const resetEntry = planStateEntry({
        isActive: false,
        planFilePath: '/tmp/taiji-plan/auth/plan.md',
        requirement: '',
        templateName: '',
      }, 'e2')
      appendFileSync(filePath, JSON.stringify(resetEntry) + '\n')
      const second = await records.getPlanState('s1')
      expect(second.isActive).toBe(false)
      // reset entry（isActive:false）无 state 字段 → readLifecycleState 按 isActive 映射 'idle'
      expect(second.state).toBe('idle')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('[U5 D6 / V7] 冷启动查询无全文件 readFileSync（全文解析退役，读侧 = 流式扫描 + 字节原语）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-records-plan-nofull-'))
    const filePath = join(dir, 'session.jsonl')
    writeFileSync(filePath, [
      JSON.stringify({ type: 'message', id: 'm1' }),
      JSON.stringify(planStateEntry(fullPlanData('awaiting'), 'e1')),
    ].join('\n') + '\n')
    try {
      const { records } = makeRecords({
        sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath }]) } as unknown as ISessionStore,
      })
      const readSpy = vi.spyOn(nodeFs, 'readFileSync')
      try {
        // 两次查询：首建（冷扫描）+ 稳态核对（零重算）——全程无 readFileSync 触达
        await records.getPlanState('s1')
        await records.getPlanState('s1')
        expect(readSpy).not.toHaveBeenCalled()
      } finally {
        readSpy.mockRestore()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('[U5 D6 / V7③] 废弃 32MB 阈值：文件 >32MB 时 getPlanState 走统一投影读取而非降级', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-records-plan-oversize-'))
    const filePath = join(dir, 'huge-session.jsonl')
    try {
      writeFileSync(filePath, '{\"type\":\"session\",\"id\":\"s-big\"}\n')
      const padLine = JSON.stringify({ type: 'custom', customType: 'pad', id: 'pad', data: { blob: 'x'.repeat(1024 * 1024) } })
      appendFileSync(filePath, Array.from({ length: 33 }, () => padLine).join('\n') + '\n' + JSON.stringify(planStateEntry(fullPlanData('awaiting'), 'plan-1')) + '\n')
      expect(statSync(filePath).size).toBeGreaterThan(32 * 1024 * 1024)
      const { records } = makeRecords({
        sessionStore: { scanSessions: vi.fn(() => [{ id: 's-big-plan', filePath, cwd: '/tmp/big' }]) } as unknown as ISessionStore,
      })
      streamScanMock.mockClear()
      const view = await records.getPlanState('s-big-plan')
      expect(view).toMatchObject({
        isActive: true,
        state: 'reviewing',
        planFilePath: '/tmp/taiji-plan/auth/plan.md',
      })
      expect(streamScanMock).toHaveBeenCalledWith(filePath)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('[U5 D6] 冷路径 getPlanState：session 不在扫描结果返回未激活缺省 View（RPC reply 无 null 域）', async () => {
    const { records } = makeRecords()
    const view = await records.getPlanState('s-none')
    expect(view).toEqual({
      isActive: false,
      planFilePath: null,
      requirement: null,
      templateName: null,
    })
  })

  // 读错误契约（原 extractPlanStateFromSessionFile 的 EISDIR/ENAMETOOLONG 两用例随函数
  // 退役删除；归一后 getPlanState 与列表族共享同一条续读链，本契约属三查询共享路径的
  // 契约面）：非 ENOENT 读错误不吞、不与「从未进过 plan」缺省 View 混淆——
  // RPC 层据此走错误 envelope，renderer 不把读失败误判为 plan 未激活。
  it('[U5 D6] 冷路径 getPlanState：文件形态为目录（EISDIR）→ 读错误原样上抛，与缺省 View 可区分', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-records-plan-eisdir-'))
    const dirAsFile = join(dir, 'not-a-file')
    mkdirSync(dirAsFile)
    try {
      const { records } = makeRecords({
        sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath: dirAsFile }]) } as unknown as ISessionStore,
      })
      await expect(records.getPlanState('s1')).rejects.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  // [MF-1 回归] JSONL append-only 下 entry 不会消失，增量批（cursor delta）的
  // 「无 plan-state entry」= 本批无 plan 新信息，非「entry 被清空」——误判会把活跃 plan
  // 的 GUI（PlanModeBar/产物面板）被无关 subagent/workflow 子代理增量重新拉取静默打回未激活。
  it('增量批无 plan-state entry：保持基线不 publish（非全量路径收敛语义不适用）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    // 首次拉取（全量）：发布 awaiting 基线
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e1')], leafId: 'e1' },
    })
    fire('s1')
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()
    expect(publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.planState')).toHaveLength(1)

    // 增量 delta 只含 subagent-record（plan 实际仍活跃）——不 publish
    client.getEntries.mockClear()
    client.getEntries.mockResolvedValue({
      data: { entries: [...subagentRecordEntry('sa-1', 'running', 'e2')], leafId: 'e2' },
    })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(client.getEntries).toHaveBeenCalledWith('e1') // 确认走的是增量路径（非全量重建）
    expect(publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.planState')).toHaveLength(1)

    // 第三拉：同值 plan entry 重现——若基线曾被误清为 null，此处会多 publish 一次；
    // 恰 1 帧 = 基线保持（planStateEquals diff 基线未被增量批破坏的间接证伪）
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e3')], leafId: 'e3' },
    })
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()
    expect(publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.planState')).toHaveLength(1)
  })

  it('全量重建 entry 消失：恰发布一次 session.planState 且为未激活缺省 View（收敛语义收归全量路径）', async () => {
    const { records, publish, client } = makeRecords()
    const fire = registerSession(records)
    // 首次拉取（全量）：发布 awaiting 基线
    client.getEntries.mockResolvedValue({
      data: { entries: [planStateEntry(fullPlanData('awaiting'), 'e1')], leafId: 'e1' },
    })
    fire('s1')
    records.invalidateRecordEntries('s1', 'plan-state')
    await flushDebounce()

    // 游标失效自愈（session 文件被外部改写）：丢 cursor 全量重新拉取，全集中 plan-state entry 已消失
    client.getEntries.mockImplementation(async (since?: string) => {
      if (since !== undefined) throw new Error('Entry not found: e1')
      return { data: { entries: [...subagentRecordEntry('sa-1', 'done', 'e2')], leafId: 'e2' } } as GetEntriesResult
    })
    records.invalidateRecordEntries('s1', 'subagent-record')
    await flushDebounce()
    expect(client.getEntries).toHaveBeenCalledWith('e1') // 第 1 轮增量（Entry not found）
    expect(client.getEntries).toHaveBeenCalledWith() // 第 2 轮丢 cursor 全量重建

    const planMsgs = publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.planState')
    expect(planMsgs).toHaveLength(2) // awaiting 基线帧 + 收敛帧，恰一次收敛
    expect((planMsgs[1]![1] as { payload: { planState: Record<string, unknown> } }).payload.planState)
      .toEqual({ isActive: false, planFilePath: null, requirement: null, templateName: null })
  })
})

// ── [W1 / D6] 事件派生视图读侧换源 ────────────────────────────
//
// 验收对照：① 磁盘 v2 会话 entry-only 降级读派生视图（无 事件源时 getSubagents/
// 派生视图直接读 v2 注册/终态条目）；② v2 会话读派生视图（事件源胜出仲裁
// + 条目摘要合并 + fold 供步骤骨架）；③ 全文读路径不调用断言（正常体量走派生视图，
// oversize 分流才触达兼容路径）；④ 派生视图驱动信号（事件流 事件 → tail 复查 → 派生视图
// 变更 → publish）。

/** v2 subagent-record 注册条目 entry（W1 D1 契约；parentRunId 缺省为子代理域孤立值，涉 workflow overlay 的用例传运行日志 runId）。 */
function subagentRegisteredV2(id: string, parentRunId = 'wf-1'): Record<string, unknown> {
  return {
    type: 'custom', customType: 'subagent-record', id: 'e-r1', parentId: null,
    timestamp: '2026-09-26T00:00:00Z',
    data: {
      v: 2, kind: 'registered', id, agent: 'worker', task: 'Do work', slug: 'work',
      origin: 'workflow', parentRunId, stepIndex: 0, mainSessionId: 's1',
      depth: 0, startedAt: 1000,
    },
  }
}

/** v2 subagent-record 终态条目 entry（载荷与 事件流 冲突——断言 事件源胜出）。 */
function subagentSettledV2(id: string): Record<string, unknown> {
  return {
    type: 'custom', customType: 'subagent-record', id: 'e-s1', parentId: null,
    timestamp: '2026-09-26T00:00:01Z',
    data: {
      v: 2, kind: 'settled', id, status: 'idle', stopReason: 'interrupted',
      endedAt: 3000, turns: 9, totalTokens: 999, model: 'p/m', thinkingLevel: 'low',
      result: 'full result text',
    },
  }
}

/** v2 workflow-子代理注册条目 entry。 */
function workflowRegisteredV2(runId: string, recordPath: string): Record<string, unknown> {
  return {
    type: 'custom', customType: 'workflow-record', id: 'e-w1', parentId: null,
    timestamp: '2026-09-26T00:00:00Z',
    data: {
      v: 2, kind: 'registered', runId, workflowName: 'test-flow', scriptName: 'test-flow',
      slug: 'tf', startedAt: 1000, recordPath,
    },
  }
}

/** v2 会话世界 fixture：agentDir（子代理目录）+ 会话文件（v2 条目）+ run log 目录。 */
function makeV2World(cwd: string): {
  worldDir: string
  agentDir: string
  sessionFile: string
  recordsDir: string
} {
  const worldDir = mkdtempSync(join(tmpdir(), 'session-records-w1-'))
  const agentDir = join(worldDir, 'agent')
  const sessionFile = join(worldDir, 's1.jsonl')
  // [session-store-layout-inversion D2] 子代理目录 = getSubagentRecordsDir(sessionId)
  // （mainSessionId 树内分区，分区键即会话 id s1；dataDir = worldDir 与 mock getConfigDir 对齐）
  const recordsDir = getSubagentRecordsDir('s1', worldDir)
  mkdirSync(recordsDir, { recursive: true })
  return { worldDir, agentDir, sessionFile, recordsDir }
}

describe('[W1] 读侧换源：磁盘 entry-only 派生视图 / v2 读派生视图 / 全文路径不调用 / 派生视图驱动信号', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    streamScanMock.mockClear()
  })

  it('[事故回归] 推送丢失 turn-ended 致内存停在 running：事件源核对收敛 runningSubagents → 0', () => {
    const world = makeV2World('/tmp/w1')
    piAgentDirRef.dir = world.worldDir
    const saId = 'sa-push-lost-1'
    writeFileSync(world.sessionFile, jsonlLines([
      { type: 'session', id: 's1', cwd: '/tmp/w1', timestamp: '2026-12-31T00:00:00Z' },
      ...subagentRecordEntry(saId, 'running', 'e-reg'),
    ]))
    const eventsFile = join(world.recordsDir, `${saId}.events`)
    writeFileSync(eventsFile, `${JSON.stringify({ type: 'subagent-events', v: 1, id: saId })}\n`)
    const evs = [
      { ts: 1000, type: 'subagent-created', id: saId, mainSessionId: 's1', agent: 'worker', task: 't', slug: 't', origin: 'tool', startedAt: 1000, seq: 1 },
      { ts: 1001, type: 'subagent-turn-started', turn: 0, reopenGeneration: 0, seq: 2 },
      { ts: 1002, type: 'subagent-turn-ended', turn: 0, stopReason: 'stop', engineStopReason: 'stop', turns: 1, totalTokens: 10, seq: 3 },
    ]
    for (const e of evs) appendFileSync(eventsFile, `${JSON.stringify(e)}\n`)

    const { records } = makeRecords({
      sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath: world.sessionFile, cwd: '/tmp/w1' }]) } as unknown as ISessionStore,
    })
    const cache = records['ensureRecordEntriesCache']('s1')
    // 投影带正确 recordsDir 但不冷读 attach（模拟运行期只收增量推送、尚未做磁盘核对的内存态）
    const proj = new SessionEventProjection({ sessionId: 's1', recordsDir: world.recordsDir, onProjectionChange: () => { records['syncCacheFromProjection'](cache, proj) } })
    proj.applyEntryBatch([{ type: 'custom', customType: 'subagent-record', data: { v: 2, kind: 'registered', id: saId, agent: 'worker', task: 't', slug: 't', origin: 'tool', mainSessionId: 's1', startedAt: 1000 } }])
    cache.projection = proj
    // 只收到前半截推送（turn-started），turn-ended 推送丢失（写侧未 ack 弃缓冲不重推）
    expect(records['applyLogReport']('s1', { domain: 'record', fileKey: saId, emittedAt: 1002, events: evs.slice(0, 2) })).toBe(true)
    expect(records.getRunningCounts('s1').runningSubagents).toBe(1)

    // 查询通道核对（getSubagents 内部 ensureProjection → reconcileProjectionOnQuery → reconcileEventSources）
    // 从磁盘 .events 补读漏掉的 turn-ended → 假 running 收敛
    proj.reconcileEventSources()
    expect(records.getRunningCounts('s1').runningSubagents).toBe(0)
    proj.dispose()
  })

  it('磁盘 v2 会话：subagent 域 entry 驱动（workflow-子代理条目不再产生 workflow 记录）', async () => {
    const cwd = '/tmp/w1-v2disk'
    const world = makeV2World(cwd)
    piAgentDirRef.dir = world.worldDir
    try {
      writeFileSync(world.sessionFile, jsonlLines([
        ...subagentRecordEntry('sa-1', 'running', 'e1', { origin: 'workflow', parentRunId: WF2_RUN_ID, stepIndex: 0 }),
        ...workflowRecordEntry('run-legacy', 'running', 'e2'),
      ]))
      const { records } = makeRecords({
        sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath: world.sessionFile, cwd }]) } as unknown as ISessionStore,
      })
      const subagents = await records.getSubagents('s1')
      expect(subagents.records).toHaveLength(1)
      expect(subagents.records[0]).toMatchObject({
        subagentId: 'sa-1',
        status: 'running',
        origin: 'workflow',
        parentRunId: WF2_RUN_ID,
        stepIndex: 0,
      })
    } finally {
      rmSync(world.worldDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('读侧定档：面板只显示当前会话树内子代理（mainSessionId 树内分区，验收③）', async () => {
    // [session-store-layout-inversion D2] 子代理目录 = <root>/<sid>/subagents/子代理：
    // 会话 A 的面板只冷读 A 自己的树；B 树的子代理（即使 mainSessionId 错标 A）也不可见。
    const cwd = '/tmp/w1-proj'
    const worldA = makeV2World(cwd)
    piAgentDirRef.dir = worldA.worldDir
    try {
      // A 树：sa-mine（归属 A）
      writeFileSync(join(worldA.recordsDir, 'sa-mine.events'), [
        JSON.stringify({ type: 'subagent-events', id: 'sa-mine' }),
        JSON.stringify({ type: 'subagent-created', seq: 1, ts: 1000, id: 'sa-mine', agent: 'worker', task: 'mine', slug: 'm', origin: 'tool', mainSessionId: 's1', depth: 0, mode: 'bg', startedAt: 1000 }),
      ].join('\n') + '\n')
      // B 树：sa-other（归属 B，与 A 同 cwd——旧布局共享目录场景的对照）
      const recordsDirB = getSubagentRecordsDir('s2', worldA.worldDir)
      mkdirSync(recordsDirB, { recursive: true })
      writeFileSync(join(recordsDirB, 'sa-other.events'), [
        JSON.stringify({ type: 'subagent-events', id: 'sa-other' }),
        JSON.stringify({ type: 'subagent-created', seq: 1, ts: 1000, id: 'sa-other', agent: 'worker', task: 'other', slug: 'o', origin: 'tool', mainSessionId: 's2', depth: 0, mode: 'bg', startedAt: 1000 }),
      ].join('\n') + '\n')
      writeFileSync(worldA.sessionFile, JSON.stringify({ type: 'session', id: 's1', cwd }) + '\n')

      const { records } = makeRecords({
        sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath: worldA.sessionFile, cwd }]) } as unknown as ISessionStore,
      })
      const subagents = await records.getSubagents('s1')
      const ids = subagents.records.map((r) => r.subagentId)
      expect(ids).toContain('sa-mine')
      expect(ids).not.toContain('sa-other')
    } finally {
      rmSync(worldA.worldDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('v2 读投影：事件 fold 胜出条目冲突（status/stopReason），条目独有字段（model/result）照常填充', async () => {
    const cwd = '/tmp/w1-proj'
    const world = makeV2World(cwd)
    piAgentDirRef.dir = world.worldDir
    try {
      // 事件源：created（无 settled）→ running；条目：settled(interrupted) → 事件源胜出显示 running
      writeFileSync(join(world.recordsDir, 'sa-1.events'), [
        JSON.stringify({ type: 'subagent-events', id: 'sa-1' }),
        JSON.stringify({ type: 'subagent-created', seq: 1, ts: 1000, id: 'sa-1', agent: 'worker', task: 'Do work', slug: 'work', origin: 'workflow', parentRunId: WF2_RUN_ID, stepIndex: 0, mainSessionId: 's1', depth: 0, mode: 'bg', startedAt: 1000 }),
      ].join('\n') + '\n')
      writeFileSync(world.sessionFile, [
        JSON.stringify({ type: 'session', id: 's1', cwd }),
        JSON.stringify(subagentRegisteredV2('sa-1', WF2_RUN_ID)),
        JSON.stringify(subagentSettledV2('sa-1')),
      ].join('\n') + '\n')
      const { records } = makeRecords({
        sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath: world.sessionFile, cwd }]) } as unknown as ISessionStore,
      })
      const subagents = await records.getSubagents('s1')
      expect(subagents.records).toHaveLength(1)
      expect(subagents.records[0]).toMatchObject({
        subagentId: 'sa-1',
        status: 'running', // 事件源胜出（条目 settled idle 不生效）
        model: 'p/m', // 条目独有字段
        result: 'full result text',
        parentRunId: WF2_RUN_ID,
        stepIndex: 0,
      })
      // 验收③：正常体量会话走流式扫描路径
      expect(streamScanMock).toHaveBeenCalled()
    } finally {
      rmSync(world.worldDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('派生视图驱动信号：事件文件追加终态事件 → 运行日志推送喂入 → 派生视图变更 publish（subagents 帧）', async () => {
    const cwd = '/tmp/w1-signal'
    const world = makeV2World(cwd)
    piAgentDirRef.dir = world.worldDir
    try {
      writeFileSync(join(world.recordsDir, 'sa-1.events'), [
        JSON.stringify({ type: 'subagent-events', id: 'sa-1' }),
        JSON.stringify({ type: 'subagent-created', seq: 1, ts: 1000, id: 'sa-1', agent: 'worker', task: 'Do work', slug: 'work', origin: 'workflow', parentRunId: WF2_RUN_ID, stepIndex: 0, mainSessionId: 's1', depth: 0, mode: 'bg', startedAt: 1000 }),
      ].join('\n') + '\n')
      writeFileSync(world.sessionFile, [
        JSON.stringify(subagentRegisteredV2('sa-1', WF2_RUN_ID)),
      ].join('\n') + '\n')
      const { records, publish } = makeRecords({
        sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath: world.sessionFile, cwd }]) } as unknown as ISessionStore,
      })
      const fire = registerSession(records)
      fire('s1')

      // 冷启动首帧（attach 折叠 → onChange → publish：subagents 帧恰一）
      await records.getSubagents('s1')
      let subFrames = publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.subagents')
      expect(subFrames).toHaveLength(1)
      expect((subFrames[0]![1] as { payload: { subagents: Array<{ status: string }> } }).payload.subagents[0]!.status).toBe('running')

      // 事件文件追加 subagent-settled（completed）→ 运行日志推送报告喂入 → 派生视图变更 publish
      //（[event-push-channel] 实时路径 = 推送，写侧落盘提交点推报告经生产路由到达派生视图）
      publish.mockClear()
      const settled = { type: 'subagent-settled', seq: 2, ts: 3000, stopReason: 'completed', endedAt: 3000, turns: 2, totalTokens: 500 }
      writeFileSync(join(world.recordsDir, 'sa-1.events'), [
        JSON.stringify(settled),
      ].join('\n') + '\n', { flag: 'a' })
      expect(routeLogReport('s1', {
        domain: 'record',
        fileKey: 'sa-1',
        events: [settled],
        sessionId: 's1',
        emittedAt: Date.now(),
      })).toBe(true)

      subFrames = publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.subagents')
      expect(subFrames).toHaveLength(1)
      expect((subFrames[0]![1] as { payload: { subagents: Array<{ status: string; stopReason: string }> } }).payload.subagents[0])
        .toMatchObject({ status: 'idle', stopReason: 'completed' })

    } finally {
      rmSync(world.worldDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  // [W1 双形态] v2 混沌收敛（原 w18-record-entry-chaos 双形态断言的领地内落点）：
  // entry 通道整体空转（无 entry_appended 信号 + get_entries 恒空——比「信号被拦截」
  // 更强的混沌）下，唯一驱动 = bg-notify 兜底失效链（invalidateRecordEntries 即
  // event-interpreter 经组合根注入的同一入口）→ 派生视图冷启动 → 子代理事件文件 fold
  // （事实源）独立重建，收敛值与信号在位时等价。
  it('[W1 双形态] v2 混沌：entry 通道整体空转 → 兜底失效触发派生视图冷启动，事件 fold 独立收敛', async () => {
    const cwd = '/tmp/w1-chaos'
    const world = makeV2World(cwd)
    piAgentDirRef.dir = world.worldDir
    try {
      // 事件源：created + settled(completed) 已落盘；会话文件仅注册条目（终态条目缺席）
      writeFileSync(join(world.recordsDir, 'sa-1.events'), [
        JSON.stringify({ type: 'subagent-events', id: 'sa-1' }),
        JSON.stringify({ type: 'subagent-created', seq: 1, ts: 1000, id: 'sa-1', agent: 'worker', task: 'Do work', slug: 'work', origin: 'workflow', parentRunId: 'wf-1', stepIndex: 0, mainSessionId: 's1', depth: 0, mode: 'background', startedAt: 1000 }),
        JSON.stringify({ type: 'subagent-settled', seq: 2, ts: 3000, stopReason: 'completed', endedAt: 3000, turns: 2, totalTokens: 500 }),
      ].join('\n') + '\n')
      writeFileSync(world.sessionFile, `${JSON.stringify(subagentRegisteredV2('sa-1'))}\n`)
      // 混沌注入：get_entries 恒空（entry 源两代都不产出）——派生视图只能来自 事件源
      const { records, publish, client } = makeRecords({
        sessionStore: { scanSessions: vi.fn(() => [{ id: 's1', filePath: world.sessionFile, cwd }]) } as unknown as ISessionStore,
      })
      client.getEntries.mockResolvedValue({ data: { entries: [], leafId: null } })
      const fire = registerSession(records)
      fire('s1')

      // 唯一驱动：bg-notify 兜底失效信号（interpreter 经组合根到达的同一入口）
      records.invalidateRecordEntries('s1', 'subagent-record')
      await flushDebounce()
      expect(client.getEntries).toHaveBeenCalledTimes(1)

      // 收敛断言：事件 fold 独立重建（entry 通道空）——帧内容 = 事件文件的权威值
      const subFrames = publish.mock.calls.filter(([, m]) => (m as { type: string }).type === 'session.subagents')
      expect(subFrames).toHaveLength(1)
      expect((subFrames[0]![1] as { payload: { subagents: Array<{ subagentId: string; status: string; stopReason: string }> } }).payload.subagents)
        .toEqual([expect.objectContaining({ subagentId: 'sa-1', status: 'idle', stopReason: 'completed' })])
      // RPC 读侧同源：getSubagents 与已发布帧一致（读请求唯一数据源 = 派生视图）
      const rpc = await records.getSubagents('s1')
      expect(rpc.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'idle', stopReason: 'completed' })
    } finally {
      rmSync(world.worldDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

// ── 查询真理通道：未激活会话投影 size/游标续读核对（F1-51/F1-17，U1 续读化改写）───
//
// 验收对照（D1/D2，ADR-0097）：未激活会话（无运行日志推送、无 entry 游标增量）首次读
// 建投影后，磁盘事实补写在激活前的可见性由「主文件 size/游标核对 + 事件域 readdir 逐
// 文件核对」承载——append-only 前提下 size 是精确信号：size 不变零重算；size 增大续读
// 增量段；size 小于游标截断/重写 = 唯一整体重建场景（U3 D3 后台化：快照应答 +
// 异步整建 + 原子切换）。mtime
// 对账整建已退役（mtime 是粗粒度信号：追加任意 entry 必变，与派生内容变化无蕴涵关系）。
// dc801b73d 陈旧缺陷回归断言（磁盘新事实经查询可见）零丢失，改写为续读语义。

/** 续读核对用例的实例观察面（摸私有 cache——projection 实例标识是「零重建」断言的载体）。 */
function projectionOf(records: SessionRecords, sessionId: string): SessionEventProjection | null {
  const caches = (records as unknown as { recordEntriesCaches: Map<string, { projection: SessionEventProjection | null }> }).recordEntriesCaches
  return caches.get(sessionId)?.projection ?? null
}

/** [RL7] 冷热对拍的 live 腿观察面（摸私有 cache——cache.planState 是 live 链的派生落点，
 * 与 getPlanState 读路径归一后的返回值同源）。 */
function planStateCacheOf(records: SessionRecords, sessionId: string): { planState: PlanStateView | null } | undefined {
  const caches = (records as unknown as { recordEntriesCaches: Map<string, { planState: PlanStateView | null }> }).recordEntriesCaches
  return caches.get(sessionId)
}

describe('查询真理通道：未激活会话投影 size/游标续读核对（F1-51/F1-17）', () => {
  function makeUnactivatedWorld(): {
    world: ReturnType<typeof makeV2World>
    records: SessionRecords
    publish: ReturnType<typeof vi.fn>
    rewriteSessionFile: (entries: Array<Record<string, unknown>>) => void
    appendSessionFile: (entries: Array<Record<string, unknown>>) => void
  } {
    const cwd = '/tmp/resume-proj'
    const world = makeV2World(cwd)
    piAgentDirRef.dir = world.worldDir
    const rewriteSessionFile = (entries: Array<Record<string, unknown>>): void => {
      writeFileSync(world.sessionFile, entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
    }
    const appendSessionFile = (entries: Array<Record<string, unknown>>): void => {
      writeFileSync(world.sessionFile, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', { flag: 'a' })
    }
    rewriteSessionFile([
      { type: 'session', id: 's1', cwd },
      subagentRegisteredV2('sa-1'),
    ])
    const { records, publish } = makeRecords({
      sessionStore: {
        scanSessions: vi.fn(() => [{
          id: 's1',
          filePath: world.sessionFile,
          cwd,
          lastModified: statSync(world.sessionFile).mtimeMs,
        }]),
      } as unknown as ISessionStore,
    })
    return { world, records, publish, rewriteSessionFile, appendSessionFile }
  }

  it('主文件追加新事实（size 增大）→ 次查询续读可见，实例存续不重建（dc801b73d 回归断言零丢失）', async () => {
    const { world, records, appendSessionFile } = makeUnactivatedWorld()
    try {
      // 首读建事件投影：会话文件只有注册条目 → running 在途态（陈旧快照原缺陷形态）
      const first = await records.getSubagents('s1')
      expect(first.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'running' })
      const projectionBefore = projectionOf(records, 's1')
      expect(projectionBefore).not.toBeNull()

      // 磁盘事实补写（清点落定形态：settled 条目追加，append-only）
      appendSessionFile([subagentSettledV2('sa-1')])

      // 次查询：size/游标核对命中增长 → 续读增量段 → 新事实可见；同一实例续读（无整建）
      const second = await records.getSubagents('s1')
      expect(second.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'idle' })
      expect(projectionOf(records, 's1')).toBe(projectionBefore)
    } finally {
      rmSync(world.worldDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('追加无关 entry（size 变、增量段无子代理族行）→ 零重算零重建零信号（RL1/V3）', async () => {
    const { world, records, publish, appendSessionFile } = makeUnactivatedWorld()
    try {
      const first = await records.getSubagents('s1')
      expect(first.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'running' })
      const projectionBefore = projectionOf(records, 's1')

      // 连续追加普通对话 entry（与派生视图无关；mtime 必变、size 必变——现状 mtime 对账
      // 每条触发一次整建，续读核对零重算）
      appendSessionFile([{ type: 'message', id: 'm1', message: { role: 'user', content: '普通对话一' } }])
      expect((await records.getSubagents('s1')).records[0]).toMatchObject({ subagentId: 'sa-1', status: 'running' })
      appendSessionFile([{ type: 'message', id: 'm2', message: { role: 'assistant', content: [] } }])
      const third = await records.getSubagents('s1')
      expect(third.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'running' })

      // 派生视图实例不 dispose 不重建；查询通道不触发布链（发布零帧）
      expect(projectionOf(records, 's1')).toBe(projectionBefore)
      expect(publish).not.toHaveBeenCalled()
    } finally {
      rmSync(world.worldDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('只动事件目录不动主文件 → 事件域 readdir 逐文件 size/游标核对捕获（RL2 补建项，目录级单 stat 检不出的形态）', async () => {
    const { world, records } = makeUnactivatedWorld()
    try {
      // 事件源：subagent-created 已落盘（running）；会话文件仅注册条目
      writeFileSync(join(world.recordsDir, 'sa-1.events'), [
        JSON.stringify({ type: 'subagent-events', id: 'sa-1' }),
        JSON.stringify({ type: 'subagent-created', seq: 1, ts: 1000, id: 'sa-1', agent: 'worker', task: 'Do work', slug: 'work', origin: 'workflow', parentRunId: 'wf-1', stepIndex: 0, mainSessionId: 's1', depth: 0, mode: 'bg', startedAt: 1000 }),
      ].join('\n') + '\n')
      const first = await records.getSubagents('s1')
      expect(first.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'running' })

      // 另一写者只向事件文件追加 subagent-settled 行（主文件字节不动）
      appendFileSync(join(world.recordsDir, 'sa-1.events'),
        JSON.stringify({ type: 'subagent-settled', seq: 2, ts: 3000, stopReason: 'completed', endedAt: 3000, turns: 2, totalTokens: 500 }) + '\n')

      // 次查询：主文件零重算 + 事件域独立核对续读到新事实（事件源胜出仲裁）
      const second = await records.getSubagents('s1')
      expect(second.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'idle', stopReason: 'completed' })
    } finally {
      rmSync(world.worldDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('size 小于游标（截断/重写）→ 快照应答 + 异步整建原子切换换实例（U3 D3 后台化；唯一保留 dispose 的场景）', async () => {
    const { world, records, rewriteSessionFile } = makeUnactivatedWorld()
    try {
      // 首建：主文件含终态条目（idle），游标登记到文件尾
      rewriteSessionFile([
        { type: 'session', id: 's1', cwd: '/tmp/resume-proj' },
        subagentRegisteredV2('sa-1'),
        subagentSettledV2('sa-1'),
      ])
      const first = await records.getSubagents('s1')
      expect(first.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'idle' })
      const projectionBefore = projectionOf(records, 's1')

      // 重写为更短内容（compaction 重写形态：终态条目被重写裁掉）：size < 游标 → 截断判定
      rewriteSessionFile([
        { type: 'session', id: 's1', cwd: '/tmp/resume-proj' },
        subagentRegisteredV2('sa-1'),
      ])

      // [U3 D3] 截断整建后台化：查询先返回旧快照（在途窗口旧实例可读、不换实例）
      const second = await records.getSubagents('s1')
      expect(second.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'idle' })
      expect(projectionOf(records, 's1')).toBe(projectionBefore)
      // await 在途整建任务（确定性完成信号）→ 原子切换换实例 → 新视图可见
      const caches = (records as unknown as { recordEntriesCaches: Map<string, { projectionAsyncRead: Promise<void> | null }> }).recordEntriesCaches
      await caches.get('s1')!.projectionAsyncRead
      expect(projectionOf(records, 's1')).not.toBe(projectionBefore)
      const third = await records.getSubagents('s1')
      expect(third.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'running' })
    } finally {
      rmSync(world.worldDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('[U5 D6] 截断重写后的 plan 派生：buildInSegments planEntries 上浮喂数，旧基线作废、整建后收敛到重写文件新值', async () => {
    const { world, records, rewriteSessionFile } = makeUnactivatedWorld()
    try {
      // 首建：主文件含活跃 plan entry（awaiting）+ 子代理族（多族产出共存）——游标登记到文件尾
      rewriteSessionFile([
        { type: 'session', id: 's1', cwd: '/tmp/resume-proj' },
        planStateEntry(fullPlanData('awaiting'), 'e-p1'),
        subagentRegisteredV2('sa-1'),
        subagentSettledV2('sa-1'),
      ])
      const first = await records.getPlanState('s1')
      expect(first.isActive).toBe(true)
      expect(first.state).toBe('reviewing')

      // 重写为更短内容且 plan entry 翻转（compaction 重写保留内存条目的形态变体）：
      // size < 游标 → 截断判定 → 异步整建（planEntries 收集 = 整建扫描产出的 plan-state 条目）
      rewriteSessionFile([
        { type: 'session', id: 's1', cwd: '/tmp/resume-proj' },
        planStateEntry(fullPlanData('revising'), 'e-p2'),
        subagentRegisteredV2('sa-1'),
      ])
      const second = await records.getPlanState('s1')
      expect(second.state).toBe('reviewing') // 快照应答：在途窗口旧基线可读
      const caches = (records as unknown as { recordEntriesCaches: Map<string, { projectionAsyncRead: Promise<void> | null }> }).recordEntriesCaches
      await caches.get('s1')!.projectionAsyncRead // await 在途整建（确定性完成信号）→ 原子切换
      const converged = await records.getPlanState('s1')
      expect(converged.state).toBe('revising')
    } finally {
      rmSync(world.worldDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('删档反向分支（V9④/检查点）：事件文件被删 → 记录保留按 entry 末态最小行呈现，fold/游标随同一轮核对失效清理', async () => {
    const { world, records, appendSessionFile } = makeUnactivatedWorld()
    try {
      // 主文件补终态条目（删档 fixture 语义：主文件注册与终态条目在册、事件文件缺席）
      appendSessionFile([subagentSettledV2('sa-1')])
      writeFileSync(join(world.recordsDir, 'sa-1.events'), [
        JSON.stringify({ type: 'subagent-events', id: 'sa-1' }),
        JSON.stringify({ type: 'subagent-created', seq: 1, ts: 1000, id: 'sa-1', agent: 'worker', task: 'Do work', slug: 'work', origin: 'workflow', parentRunId: 'wf-1', stepIndex: 0, mainSessionId: 's1', depth: 0, mode: 'bg', startedAt: 1000 }),
        JSON.stringify({ type: 'subagent-settled', seq: 2, ts: 3000, stopReason: 'completed', endedAt: 3000, turns: 2, totalTokens: 500 }),
      ].join('\n') + '\n')
      // 首查询：fold 值胜出（stopReason completed）
      const first = await records.getSubagents('s1')
      expect(first.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'idle', stopReason: 'completed' })

      // fixture 直接删除事件文件（「主文件在册 ∧ 事件文件缺席」磁盘态——保留维护轮/
      // 级联删除编排中途崩溃窗口/btw 线删除线 jsonl 在册形态共用该 fixture）
      rmSync(join(world.recordsDir, 'sa-1.events'))

      // 次查询：删档降级 entry-source-only——记录仍在列（主文件注册与终态条目在册），
      // 状态 = entry 末态且与 fold 列表一致；fold/游标随同一轮核对失效清理（无滞留）
      const second = await records.getSubagents('s1')
      expect(second.records).toHaveLength(1)
      expect(second.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'idle', stopReason: 'interrupted' })
      expect(projectionOf(records, 's1')?.sources.recordFolds.has('sa-1')).toBe(false)
    } finally {
      rmSync(world.worldDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('原地重写布防（检查点）：同 id 二次注册（会话重开/重新附着）→ 派生缓存与游标失效，重写后内容全量重建可见', async () => {
    const { world, records, rewriteSessionFile, appendSessionFile } = makeUnactivatedWorld()
    try {
      const fire = registerSession(records)
      fire('s1')
      const first = await records.getSubagents('s1')
      expect(first.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'running' })
      const projectionBefore = projectionOf(records, 's1')

      // 写侧追加普通 entry（游标落后于文件尾）后原地重写整个文件（pi 版本迁移重写形态
      // ——行字节变短、新 size ≥ 旧游标的错位形态：持旧游标续读会从错位字节流起读、
      // 漏掉文件头部的新条目）
      appendSessionFile([{ type: 'message', id: 'm1', message: { role: 'user', content: '追加' } }])
      rewriteSessionFile([
        { type: 'session', id: 's1', cwd: '/tmp/resume-proj' },
        subagentRegisteredV2('sa-1'),
        { ...subagentSettledV2('sa-1'), id: 'e-s1-rewritten' },
      ])

      // 同 id 二次注册 = 附着/激活边界：派生缓存与游标失效 → 查询全量重建读到重写后内容
      fire('s1')
      const second = await records.getSubagents('s1')
      expect(second.records[0]).toMatchObject({ subagentId: 'sa-1', status: 'idle', result: 'full result text' })
      expect(projectionOf(records, 's1')).not.toBe(projectionBefore)
    } finally {
      rmSync(world.worldDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
afterEach(() => {
  _resetSessionMetaCacheForTest()
  invalidateScanDirCache()
})
})
