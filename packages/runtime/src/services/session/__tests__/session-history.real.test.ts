/** @real-impl src/infra/pi/message-converter.ts, src/infra/pi/session-file-utils.ts, src/services/ports/session.ts, src/services/session/session-service.ts */
// 机械合并产物（源文件见节横幅）；源 = test/domains-bundle.test.ts（test/subagent-service.test.ts 节）。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ScannedSessionMeta } from '../../../infra/pi/session-file-utils.js'
import { convertPiHistory } from '../../../infra/pi/message-converter.js'
import type { ISessionStore } from '../../ports/session.js'
import { SessionService } from '../session-service.js'

// ======================================================================
// ← test/subagent-service.test.ts
// ======================================================================

/**
 * W3 测试：SessionService.getSubagents + getSubagentHistory
 *
 * [W1 / D6 读侧换源] subagent 列表数据源 = 运行日志派生视图的 entry 源（v2
 * subagent-record 注册 + 终态条目对），不再是 legacy toolCall/toolResult 配对。
 *
 * 用真实临时文件验证端到端链路：
 * 1. 构造主 session JSONL（含 v2 subagent-record 注册/终态条目对）
 * 2. 构造 subagent JSONL（含 user + assistant message）
 * 3. mock sessionStore.scanSessions 返回主 session 元信息
 * 4. 调 getSubagents → 验证 Subagent[]
 * 5. 调 getSubagentHistory → 验证 Message[]
 */

/** 主 session id（v2 注册条目的 mainSessionId 归属键须与之一致）。 */
const MAIN_SESSION_ID = 'main-sess-id'


function createMockSessionStore(mainSessionFile: string, mainSessionId: string, mainCwd: string): ISessionStore {
  const meta: ScannedSessionMeta = {
    id: mainSessionId,
    filePath: mainSessionFile,
    cwd: mainCwd,
    timestamp: new Date().toISOString(),
    name: null,
    lastModified: Date.now(),
    size: 0,
    outcome: null,
    origin: { kind: 'direct' },
    originSource: 'meta',
  }
  return {
    scanSessions: () => [meta],
    // W26（D9-1）：ISessionStore 接口新增目录 TTL 缓存失效成员
    invalidateScanCache: () => {},
    // u4c（D5⑤）：ISessionStore 新增流式归一化成员（本文件不触达，no-op 满足类型）
    normalizeSessionFileStreaming: () => {},
    refreshAll: () => {},
    persistSessionEnd: () => {},
    persistPresetBinding: () => {},
    persistProjectBinding: () => {},
    persistAgentBinding: () => {},
    extractSessionOutcome: () => null,
    invalidateMetaCache: () => {},
    convertHistory: (raw: unknown[]) => convertPiHistory(raw),
    rebuildHistoryFromEntries: () => ({ messages: [], clientUuidMap: new Map(), orphanToolResults: [] }),
    parseSessionHeader: () => null,
    // session-trace（A31/A32）：ISessionStore 接口新增 trace 读取成员（本测试不触达 trace 路径）
    readSessionHeaderLine: () => null,
    readSessionJsonlText: () => null,
    readSessionEndMeta: () => null,
    persistHandoffSidecar: () => {},
    // G4/u-h4：port trash 签名改 Promise<void>（失败保留文件并 reject），本测试不触删除路径
    trash: () => Promise.resolve(),
    // [session-store-layout-inversion D5] 目录级整树软删 port（本测试不触删除路径）
    trashDirectory: () => Promise.resolve(),
  }
}


/** Minimal pm mock — SessionService 构造函数需要 onSessionExit */
function createMockPm() {
  return {
    onSessionExit: () => {},
    getClient: () => undefined,
    hasClient: () => false,
  }
}


/**
 * v2 注册条目（W1 [D1] 身份域：id/agent/task/slug/origin/mainSessionId/depth/startedAt）。
 * 覆盖键经 overrides 传入（各用例身份不同）。
 */
function v2RegisteredEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'custom',
    customType: 'subagent-record',
    id: 'e-reg',
    parentId: null,
    timestamp: '2026-07-10T10:00:00Z',
    data: {
      v: 2,
      kind: 'registered',
      id: 'bg-test-1-111',
      agent: 'reviewer',
      task: 'Review code',
      slug: 'review-code',
      origin: 'tool',
      mainSessionId: MAIN_SESSION_ID,
      depth: 0,
      startedAt: 1756000000000,
      ...overrides,
    },
  }
}


/**
 * v2 终态条目（W1 [D1] 终局域）：sessionFile/result/stopReason 的 v2 落点
 * （v2 注册条目只定身份，不承载会话文件锚点）。
 */
function v2SettledEntry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'custom',
    customType: 'subagent-record',
    id: 'e-settled',
    parentId: null,
    timestamp: '2026-07-10T10:01:00Z',
    data: {
      v: 2,
      kind: 'settled',
      id: 'bg-test-1-111',
      status: 'idle',
      stopReason: 'completed',
      endedAt: 1756000005000,
      turns: 2,
      totalTokens: 20,
      result: 'Review complete.',
      ...overrides,
    },
  }
}


// ======================================================================
// ← test/subagent-service-engine-route.test.ts
// ======================================================================

const MAIN_SESSION_ID_m2 = 'main-sess-id'


function createMockSessionStore_m2(mainSessionFile: string, mainSessionId: string): ISessionStore {
  const meta: ScannedSessionMeta = {
    id: mainSessionId,
    filePath: mainSessionFile,
    cwd: '/proj',
    timestamp: new Date().toISOString(),
    name: null,
    lastModified: Date.now(),
    size: 0,
    outcome: null,
    origin: { kind: 'direct' },
    originSource: 'meta',
  }
  return {
    scanSessions: () => [meta],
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
    convertHistory: (raw: unknown[]) => convertPiHistory(raw),
    rebuildHistoryFromEntries: () => ({ messages: [], clientUuidMap: new Map(), orphanToolResults: [] }),
    parseSessionHeader: () => null,
    readSessionHeaderLine: () => null,
    readSessionJsonlText: () => null,
    readSessionEndMeta: () => null,
    persistHandoffSidecar: () => {},
    // G4/u-h4：port trash 签名改 Promise<void>（失败保留文件并 reject），本测试不触删除路径
    trash: () => Promise.resolve(),
    // [session-store-layout-inversion D5] 目录级整树软删 port（本测试不触删除路径）
    trashDirectory: () => Promise.resolve(),
  }
}


function createSvc(tempDir: string): SessionService {
  return new SessionService(
    { onSessionExit: () => {}, getClient: () => undefined, hasClient: () => false } as never,
    {} as never, // broker
    {} as never, // adapterFactory
    '/tmp',
    {} as never, // extensionService
    {} as never, // configStore
    createMockSessionStore_m2(join(tempDir, 'main.jsonl'), MAIN_SESSION_ID_m2),
    {} as never, // gitInfoReader
    {} as never, // workspaceService
  )
}


/**
 * v2 注册条目 JSONL 行（W1 [D1] 身份域；mainSessionId 是派生视图摄入侧的会话归属键）。
 * engine/engineHandle 不在本条目——v2 契约把它们放在终态条目（settled 行）。
 */
function subagentRegisteredEntry(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'custom',
    customType: 'subagent-record',
    id: 'e-reg',
    parentId: null,
    timestamp: '2026-08-19T00:00:00Z',
    data: {
      v: 2,
      kind: 'registered',
      id: 'bg-route-1',
      agent: 'reviewer',
      task: 'routed task',
      slug: 'rev',
      origin: 'tool',
      mainSessionId: MAIN_SESSION_ID_m2,
      depth: 0,
      startedAt: 1756000000000,
      ...extra,
    },
  })
}


/** v2 终态条目 JSONL 行（W1 [D1] 终局域：engine/engineHandle/result 的 v2 落点）。 */
function subagentSettledEntry(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: 'custom',
    customType: 'subagent-record',
    id: 'e-settled',
    parentId: null,
    timestamp: '2026-08-19T00:01:00Z',
    data: {
      v: 2,
      kind: 'settled',
      id: 'bg-route-1',
      status: 'idle',
      stopReason: 'completed',
      endedAt: 1756000005000,
      turns: 1,
      totalTokens: 10,
      result: 'routed outcome',
      ...extra,
    },
  })
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('subagent-service', () => {
describe('SessionService.getSubagents', () => {
  let tempDir: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'subagent-svc-'))
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('extracts subagent list from main session JSONL', async () => {
    const mainSessionFile = join(tempDir, 'main.jsonl')
    const subagentFile = join(tempDir, 'sub1.jsonl')

    // 主 session JSONL（含一个 background subagent 的 v2 条目对）
    const mainEntries = [
      { type: 'session', id: MAIN_SESSION_ID, cwd: '/proj', timestamp: '2026-07-10T10:00:00Z' },
      v2RegisteredEntry(),
      v2SettledEntry({ sessionFile: subagentFile }),
    ]
    writeFileSync(mainSessionFile, mainEntries.map((e) => JSON.stringify(e)).join('\n'))

    // subagent JSONL
    const subEntries = [
      { type: 'session', id: 'sub-sess-id', cwd: '/proj', timestamp: '2026-07-10T10:01:00Z' },
      {
        type: 'message',
        id: 'sub-msg-1',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Review this code' }],
          timestamp: Date.now(),
        },
      },
      {
        type: 'message',
        id: 'sub-msg-2',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'I have reviewed the code.' }],
          timestamp: Date.now(),
        },
      },
    ]
    writeFileSync(subagentFile, subEntries.map((e) => JSON.stringify(e)).join('\n'))

    const sessionStore = createMockSessionStore(mainSessionFile, MAIN_SESSION_ID, '/proj')
    const svc = new SessionService(
      createMockPm() as never, // pm
      {} as never, // broker
      {} as never, // adapterFactory
      '/tmp',      // projectRoot
      {} as never, // extensionService
      {} as never, // configStore
      sessionStore,
      {} as never, // gitInfoReader
      {} as never, // workspaceService
    )

    const subagents = await svc.getSubagents(MAIN_SESSION_ID)
    expect(subagents.records).toHaveLength(1)
    expect('oversize' in subagents).toBe(false)
    // [待裁决项 4] 会话在册 → found=true（正常路径，含空列表时的真实空语义）
    expect(subagents.found).toBe(true)
    expect(subagents.records[0].subagentId).toBe('bg-test-1-111')
    expect(subagents.records[0].agent).toBe('reviewer')
    expect(subagents.records[0].slug).toBe('review-code')
    // 终态条目在场 → status 收敛 idle（v2 两态：占用判据 = 终态条目缺席）
    expect(subagents.records[0].status).toBe('idle')
    expect(subagents.records[0].stopReason).toBe('completed')
    expect(subagents.records[0].result).toBe('Review complete.')
    expect(subagents.records[0].sessionFile).toBe(subagentFile)
  })

  it('returns empty array for unknown session', async () => {
    const sessionStore = createMockSessionStore('/nonexistent', 'unknown', '/proj')
    const svc = new SessionService(
      createMockPm() as never, {} as never, {} as never, '/tmp', {} as never, {} as never,
      sessionStore, {} as never, {} as never,
    )

    const subagents = await svc.getSubagents('nonexistent-id')
    expect(subagents.records).toHaveLength(0)
    // [待裁决项 4] 会话不在册（延迟落盘窗口 / 扫描竞态）→ found=false 显式分形，
    // 不与「会话存在但真空列表」共用同一空返回（renderer 据此保留分区不覆盖）
    expect(subagents.found).toBe(false)
  })
})
describe('SessionService.getSubagentHistory', () => {
  let tempDir: string
  let prevDataDir: string | undefined

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'subagent-hist-'))
    // 隔离数据目录到 tempDir，使守卫锚 getSessionStoreDir(getDataDir()) 落在 tempDir 内
    //（getSubagentHistory 路径穿越校验），又不污染真实 ~/.taiji。
    prevDataDir = process.env.TAIJI_AGENT_DATA_DIR
    process.env.TAIJI_AGENT_DATA_DIR = tempDir
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    if (prevDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
    else process.env.TAIJI_AGENT_DATA_DIR = prevDataDir
  })

  it('reads subagent JSONL and converts to Message[]', async () => {
    const mainSessionFile = join(tempDir, 'main.jsonl')
    // subagent JSONL 必须落在 session 存储树（<dataDir>/ext-sessions/）下（getSubagentHistory
    // 路径穿越校验锚，[session-store-layout-inversion] 后合法根 = 会话存储树）。
    // 真实 subagent 文件由 pi 写入 <ext-sessions>/<rootSid>/subagents/sessions/。
    const subagentDir = join(tempDir, 'ext-sessions', MAIN_SESSION_ID, 'subagents', 'sessions', 'mock-subagent-hist')
    mkdirSync(subagentDir, { recursive: true })
    const subagentFile = join(subagentDir, 'subagent.jsonl')

    // 主 session JSONL（v2 条目对：注册条目定身份，终态条目承载 sessionFile 锚点）
    const mainEntries = [
      { type: 'session', id: MAIN_SESSION_ID, cwd: '/proj', timestamp: '2026-07-10T10:00:00Z' },
      v2RegisteredEntry({ id: 'bg-hist-1-222', slug: 'review-hist', task: 'Review' }),
      v2SettledEntry({ id: 'bg-hist-1-222', sessionFile: subagentFile }),
    ]
    writeFileSync(mainSessionFile, mainEntries.map((e) => JSON.stringify(e)).join('\n'))

    // subagent JSONL（含 user + assistant 消息）
    const subEntries = [
      { type: 'session', id: 'sub-sess-id', cwd: '/proj', timestamp: '2026-07-10T10:01:00Z' },
      {
        type: 'message',
        id: 'sub-1',
        message: {
          role: 'user',
          content: [{ type: 'text', text: 'Please review this code file.' }],
          timestamp: Date.now(),
        },
      },
      {
        type: 'message',
        id: 'sub-2',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'The code looks good. No issues found.' }],
          timestamp: Date.now(),
        },
      },
    ]
    writeFileSync(subagentFile, subEntries.map((e) => JSON.stringify(e)).join('\n'))

    const sessionStore = createMockSessionStore(mainSessionFile, MAIN_SESSION_ID, '/proj')
    const svc = new SessionService(
      createMockPm() as never, {} as never, {} as never, '/tmp', {} as never, {} as never,
      sessionStore, {} as never, {} as never,
    )

    const { messages } = await svc.getSubagentHistory(MAIN_SESSION_ID, 'bg-hist-1-222')

    expect(messages.length).toBeGreaterThanOrEqual(2)
    expect(messages.some((m) => m.role === 'user')).toBe(true)
    expect(messages.some((m) => m.role === 'assistant')).toBe(true)
  })

  it('returns empty array for unknown subagentId', async () => {
    const mainSessionFile = join(tempDir, 'main.jsonl')
    writeFileSync(mainSessionFile, JSON.stringify({ type: 'session', id: MAIN_SESSION_ID, cwd: '/proj', timestamp: '2026-07-10T10:00:00Z' }) + '\n')

    const sessionStore = createMockSessionStore(mainSessionFile, MAIN_SESSION_ID, '/proj')
    const svc = new SessionService(
      createMockPm() as never, {} as never, {} as never, '/tmp', {} as never, {} as never,
      sessionStore, {} as never, {} as never,
    )

    const { messages } = await svc.getSubagentHistory(MAIN_SESSION_ID, 'nonexistent-subagent')
    expect(messages).toHaveLength(0)
  })
})
});
