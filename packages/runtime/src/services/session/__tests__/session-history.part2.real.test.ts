/** @real-impl src/infra/pi/message-converter.ts, src/infra/pi/session-file-utils.ts, src/services/ports/session.ts, src/services/session/session-service.ts, src/services/session/subagent-status.ts */
// 机械合并产物（源文件见节横幅）；源 = test/domains-bundle.test.ts（subagent-service-engine-route / subagent-status / occupancy-runtime 节）。

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ScannedSessionMeta } from '../../../infra/pi/session-file-utils.js'
import { convertPiHistory } from '../../../infra/pi/message-converter.js'
import type { ISessionStore } from '../../ports/session.js'
import { SessionService } from '../session-service.js'
import { normalizeSubagentStatus } from '../subagent-status.js'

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

const MAIN_SESSION_ID = 'main-sess-id'

describe('subagent-service-engine-route', () => {
describe('SessionService.getSubagentHistory engine routing (P5)', () => {
  let tempDir: string
  let prevDataDir: string | undefined

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'sa-route-'))
    // session-service 的 getDataDir() 读 TAIJI_AGENT_DATA_DIR——隔离到 tempDir，
    // 运行日志前缀白名单按该 dataDir 推导
    prevDataDir = process.env.TAIJI_AGENT_DATA_DIR
    process.env.TAIJI_AGENT_DATA_DIR = tempDir
    writeFileSync(
      join(tempDir, 'main.jsonl'),
      `${JSON.stringify({ type: 'session', id: MAIN_SESSION_ID, cwd: '/proj' })}\n`,
    )
  })

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    if (prevDataDir === undefined) delete process.env.TAIJI_AGENT_DATA_DIR
    else process.env.TAIJI_AGENT_DATA_DIR = prevDataDir
  })

  it('routes zcode 子代理 to the engine chain (tier3 outcome-only)', async () => {
    writeFileSync(
      join(tempDir, 'main.jsonl'),
      `${subagentRegisteredEntry()}\n${subagentSettledEntry({
        engine: 'zcode',
        engineHandle: { poolKey: 'reviewer', sessionRef: {} },
      })}\n`,
      { flag: 'a' },
    )

    const { messages } = await createSvc(tempDir).getSubagentHistory(MAIN_SESSION_ID_m2, 'bg-route-1')

    expect(messages).toHaveLength(2)
    expect(messages[0]?.role).toBe('user')
    expect(messages[0]?.content).toBe('routed task')
    expect(messages[1]?.content).toBe('routed outcome')
  })

  it('keeps pi 子代理 on the existing JSONL chain (sessionFile missing → [])', async () => {
    // pi 子代理（无 engine 字段）：路由段落回现有链——sessionFile 为 null 时现有行为 = []
    // （v2 终态条目缺席 ⇒ engine/sessionFile 均缺省）
    writeFileSync(join(tempDir, 'main.jsonl'), `${subagentRegisteredEntry()}\n`, { flag: 'a' })

    const svc = createSvc(tempDir)
    // 现有链路读取了主 session 文件（派生视图冷启动流式扫描定位子代理）——路由前置
    // 数据范围真实经过了会话文件读取（子代理命中即文件已读，路由确实落在 pi 分支）
    const subagents = await svc.getSubagents(MAIN_SESSION_ID_m2)
    expect(subagents.records.map((r) => r.subagentId)).toEqual(['bg-route-1'])
    expect(subagents.records[0]?.engine).toBeUndefined()

    const { messages } = await svc.getSubagentHistory(MAIN_SESSION_ID_m2, 'bg-route-1')
    expect(messages).toEqual([])
  })
})
});
// ======================================================================
// ← test/subagent-status.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('subagent-status', () => {
afterEach(() => {
  vi.restoreAllMocks()
})
/**
 * [two-state-convergence U6/D5] 契约收窄后归一器：两态直出 + legacy 值展示位合成。
 * 断言锚 = D5 归一映射表（done→idle+stopReason:'completed' / failed|crashed→idle+
 * stopReason:'failed' / cancelled→idle+stopReason:'cancelled' / closed→idle+
 * closedReason 保留 + deriveClosedDisplay 派生 stopReason）+ 第五归一（running &&
 * resumable===true → idle，存量桥接形态）。
 */
describe('normalizeSubagentStatus（[U6] 两态直出 + legacy 展示位合成）', () => {
  it('done / completed / success → idle + stopReason:completed + one-shot 形态位合成（§3.4 第 9 行「绿」的判据承载）', () => {
    for (const raw of ['done', 'completed', 'success']) {
      expect(normalizeSubagentStatus(raw), raw).toEqual({
        status: 'idle',
        derivedStopReason: 'completed',
      })
    }
  })

  it('failed / error / crashed → idle + stopReason:failed（crashed 同异常语义，D5 映射）', () => {
    for (const raw of ['failed', 'error', 'crashed']) {
      expect(normalizeSubagentStatus(raw), raw).toEqual({
        status: 'idle',
        derivedStopReason: 'failed',
      })
    }
  })

  it('cancelled / canceled → idle + stopReason:cancelled（interrupted 族灰点判据词）', () => {
    for (const raw of ['cancelled', 'canceled']) {
      expect(normalizeSubagentStatus(raw), raw).toEqual({
        status: 'idle',
        derivedStopReason: 'cancelled',
      })
    }
  })

  it('closed → idle + closedReason 保留 + deriveClosedDisplay 派生 stopReason（cancelled→cancelled）', () => {
    expect(
      normalizeSubagentStatus('closed', { closedReason: 'cancelled', error: 'aborted' }),
    ).toEqual({
      status: 'idle',
      derivedStopReason: 'cancelled',
      derivedClosedReason: 'cancelled',
    })
  })

  it('closed（gc + error）→ 派生 failed（deriveClosedDisplay gc+error → failed 映射，红点等价）', () => {
    expect(
      normalizeSubagentStatus('closed', { closedReason: 'gc', error: 'Model timeout' }),
    ).toEqual({
      status: 'idle',
      derivedStopReason: 'failed',
      derivedClosedReason: 'gc',
    })
  })

  it('closed（级联关闭，无 error）→ 派生 completed + one-shot 形态位（deriveClosedDisplay done → 绿点等价）', () => {
    expect(
      normalizeSubagentStatus('closed', { closedReason: 'parent-fork', error: 'closed due to parent-fork' }),
    ).toEqual({
      status: 'idle',
      derivedStopReason: 'completed',
      derivedClosedReason: 'parent-fork',
    })
  })

  it('running / pending / active → running（无 resumable 上下文）', () => {
    for (const raw of ['running', 'pending', 'active']) {
      expect(normalizeSubagentStatus(raw), raw).toEqual({ status: 'running' })
    }
  })

  it('[U6/D5 第五归一] running + resumable=true → idle（存量桥接形态——§3.4 第 2-5 行，不设 result 条件）', () => {
    expect(normalizeSubagentStatus('running', { resumable: true })).toEqual({ status: 'idle' })
    expect(normalizeSubagentStatus('pending', { resumable: true })).toEqual({ status: 'idle' })
    // resumable 非 true（含缺省 / U5 后新 entry 无此字段）不触发归一
    expect(normalizeSubagentStatus('running', { resumable: false })).toEqual({ status: 'running' })
    expect(normalizeSubagentStatus('running', {})).toEqual({ status: 'running' })
  })

  it('idle → idle（两态新词直投：无任务在途可续聊）', () => {
    expect(normalizeSubagentStatus('idle')).toEqual({ status: 'idle' })
  })

  it('undefined / 空串 → running（无状态信息，保持初始运行态）', () => {
    expect(normalizeSubagentStatus(undefined)).toEqual({ status: 'running' })
    expect(normalizeSubagentStatus('')).toEqual({ status: 'running' })
  })

  it('未知值 → idle（非占用方向兜底，不把已结束记录翻回运行中；[U6] 兜底词随收窄改 idle）', () => {
    expect(normalizeSubagentStatus('unknown')).toEqual({ status: 'idle' })
    expect(normalizeSubagentStatus('whatever')).toEqual({ status: 'idle' })
  })

  it('未知状态触发 console.warn 兜底告警（idle 属已知两态词，不触发）', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    normalizeSubagentStatus('future-status')
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[normalizeSubagentStatus] unknown status'),
    )
    // 已知状态不触发 warn
    warnSpy.mockClear()
    normalizeSubagentStatus('done')
    normalizeSubagentStatus('idle')
    expect(warnSpy).not.toHaveBeenCalled()
  })
})
});
