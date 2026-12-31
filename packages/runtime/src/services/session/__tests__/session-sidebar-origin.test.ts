/** @real-impl src/infra/pi/session-file-utils.ts, src/services/session/session-scanner.ts, src/services/session/session-summary.ts */
/** trellis-case:case-r2-02 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { SessionSummary } from '@taiji/shared'
import { encodeSessionOrigin, type SessionOrigin } from '@zhushanwen/session-core'
import {
  _resetSessionMetaCacheForTest,
  scanPiSessions,
} from '../../../infra/pi/session-file-utils.js'
import { getSessionsDir } from '../../../infra/pi/pi-paths.js'
import type { IGitInfoReader } from '../../ports/git-info.js'
import type { ISessionStore } from '../../ports/session.js'
import { SessionScanner } from '../session-scanner.js'
import { buildSessionSummary } from '../session-summary.js'
import type { IManagedSessionView } from '../types.js'

const DIRS: string[] = []

function makeSessionFile(opts: { meta?: Record<string, unknown>; agent?: Record<string, unknown> } = {}): string {
  const id = `sess-${randomUUID()}`
  const groupDir = join(getSessionsDir(), `proj-${randomUUID()}`)
  mkdirSync(groupDir, { recursive: true })
  DIRS.push(groupDir)
  const filePath = join(groupDir, `${id}.jsonl`)
  const first = { type: 'session', id, cwd: '/ws', timestamp: new Date().toISOString() }
  writeFileSync(filePath, [JSON.stringify(first), JSON.stringify({ type: 'message', id: 'e1', message: { role: 'user', content: 'hi' } })].join('\n') + '\n')
  if (opts.meta !== undefined) writeFileSync(`${filePath}.meta.json`, JSON.stringify(opts.meta))
  if (opts.agent !== undefined) writeFileSync(`${filePath}.agent.json`, JSON.stringify(opts.agent))
  return filePath
}

function makeScanner(active: SessionSummary[] = []): SessionScanner {
  const svc = {
    getActiveSummaries: () => active,
    getActiveFilePaths: () => new Set<string>(active.map((s) => s.sessionFile ?? '')),
    isSessionExited: () => false,
  }
  const sessionStore: ISessionStore = {
    scanSessions: () => scanPiSessions({ force: true }),
  } as unknown as ISessionStore
  const gitInfoReader: IGitInfoReader = {
    readGitInfo: vi.fn(() => undefined),
    pruneStaleCache: vi.fn(),
  } as unknown as IGitInfoReader
  return new SessionScanner(svc, sessionStore, gitInfoReader)
}

function metaWithOrigin(origin: SessionOrigin): Record<string, unknown> {
  return { origin: encodeSessionOrigin(origin) }
}

afterEach(() => {
  _resetSessionMetaCacheForTest()
  while (DIRS.length > 0) {
    const dir = DIRS.pop()!
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

describe('case-r2-02: 扫描与侧栏归属改 origin 单源', () => {
  it('① 磁盘扫描 summary 的 surface/spawnSource 由 origin 派生', () => {
    const scanner = makeScanner()
    const direct = makeSessionFile({ meta: metaWithOrigin({ kind: 'direct' }) })
    const fork = makeSessionFile({ meta: metaWithOrigin({ kind: 'fork', sourceSessionId: 's-p' }) })
    const handoff = makeSessionFile({ meta: metaWithOrigin({ kind: 'handoff', sourceSessionId: 's-h' }) })
    const agent = makeSessionFile({ meta: metaWithOrigin({ kind: 'agent' }) })
    const btw = makeSessionFile({ meta: metaWithOrigin({ kind: 'btw' }) })

    for (const file of [direct, fork, handoff]) {
      const scanned = scanPiSessions({ force: true }).find((m) => m.filePath === file)!
      const summary = scanner.summaryOf(scanned.id)!
      expect(summary.surface).toBe('sidebar')
      expect(summary.spawnSource).toBeUndefined()
    }
    const agentSummary = scanner.summaryOf(scanPiSessions({ force: true }).find((m) => m.filePath === agent)!.id)!
    expect(agentSummary.surface).toBe('sidebar')
    expect(agentSummary.spawnSource).toBe('agent')

    const btwSummary = scanner.summaryOf(scanPiSessions({ force: true }).find((m) => m.filePath === btw)!.id)!
    expect(btwSummary.surface).toBe('btw')
  })

  it('② meta.origin 落盘后旧字段不判型', () => {
    const scanner = makeScanner()
    // .agent.json 写 spawnSource:'agent' 但 meta.origin=direct → summary 仍非 agent
    const directWithAgentSidecar = makeSessionFile({
      meta: metaWithOrigin({ kind: 'direct' }),
      agent: { spawnSource: 'agent', parentAgentSessionId: 'p-1', version: 1 },
    })
    // meta.origin=agent 且无 .agent.json → spawnSource='agent'
    const agentWithoutSidecar = makeSessionFile({ meta: metaWithOrigin({ kind: 'agent' }) })

    const s1 = scanPiSessions({ force: true }).find((m) => m.filePath === directWithAgentSidecar)!
    const sum1 = scanner.summaryOf(s1.id)!
    expect(s1.origin).toEqual({ kind: 'direct' })
    expect(sum1.spawnSource).toBeUndefined()
    expect(sum1.surface).toBe('sidebar')

    const s2 = scanPiSessions({ force: true }).find((m) => m.filePath === agentWithoutSidecar)!
    const sum2 = scanner.summaryOf(s2.id)!
    expect(sum2.spawnSource).toBe('agent')
  })

  it('③ 侧栏列表过滤按 origin：{surface:sidebar} 查询不含 btw 条目', () => {
    const sidebarFile = makeSessionFile({ meta: metaWithOrigin({ kind: 'direct' }) })
    const btwFile = makeSessionFile({ meta: metaWithOrigin({ kind: 'btw' }) })
    const scanned = scanPiSessions({ force: true })
    const sidebarId = scanned.find((m) => m.filePath === sidebarFile)!.id
    const btwId = scanned.find((m) => m.filePath === btwFile)!.id
    const scanner = makeScanner()
    const listed = scanner.listPersistedSessions().flatMap((g) => g.sessions.map((s) => s.id))
    expect(listed).toContain(sidebarId)
    expect(listed).not.toContain(btwId)
  })

  it('④ subagents/sessions/*.jsonl 不在扫描结果、不属于侧栏（判据 1 结构性事实）', () => {
    const subDir = join(getSessionsDir(), 'proj-sub', 'subagents', 'sessions')
    mkdirSync(subDir, { recursive: true })
    DIRS.push(join(getSessionsDir(), 'proj-sub'))
    const subFile = join(subDir, `${randomUUID()}.jsonl`)
    writeFileSync(
      subFile,
      JSON.stringify({ type: 'session', id: 'sa-session-1', cwd: '/ws', timestamp: new Date().toISOString() }) + '\n',
    )
    const scanned = scanPiSessions({ force: true })
    expect(scanned.some((m) => m.filePath === subFile)).toBe(false)
    const scanner = makeScanner()
    const listed = scanner.listPersistedSessions().flatMap((g) => g.sessions.map((s) => s.id))
    expect(listed).not.toContain('sa-session-1')
  })

  it('⑤ 存量缺键 → fallback + 惰性回填后 origin 落盘、二次扫描不再回填', () => {
    const file = makeSessionFile() // 无 meta
    const metaPath = `${file}.meta.json`
    expect(existsSync(metaPath)).toBe(false)
    const first = scanPiSessions({ force: true }).find((m) => m.filePath === file)!
    expect(first.origin).toEqual({ kind: 'direct' })
    expect(existsSync(metaPath)).toBe(true)
    const raw1 = readFileSync(metaPath, 'utf-8')
    expect(JSON.parse(raw1).origin).toEqual({ version: 1, origin: { kind: 'direct' } })
    _resetSessionMetaCacheForTest()
    const second = scanPiSessions({ force: true }).find((m) => m.filePath === file)!
    expect(second.origin).toEqual({ kind: 'direct' })
    expect(second.originSource).toBe('meta')
    expect(readFileSync(metaPath, 'utf-8')).toBe(raw1)
  })

  it('⑥ active 路径（buildSessionSummary）与磁盘路径对同一意图给出同一 surface/spawnSource', () => {
    const gitInfoReader: IGitInfoReader = {
      readGitInfo: vi.fn(() => undefined),
      pruneStaleCache: vi.fn(),
    } as unknown as IGitInfoReader
    const scanner = makeScanner()
    for (const origin of [
      { kind: 'direct' },
      { kind: 'agent' },
      { kind: 'btw' },
    ] as SessionOrigin[]) {
      const file = makeSessionFile({ meta: metaWithOrigin(origin) })
      const scanned = scanPiSessions({ force: true }).find((m) => m.filePath === file)!
      const disk = scanner.summaryOf(scanned.id)!
      const view: IManagedSessionView = {
        id: scanned.id,
        cwd: '/ws',
        label: 'x',
        modelId: 'm',
        createdAt: 1,
        lastActiveAt: 1,
        tokenCount: 0,
        inputTokens: 0,
        bashRunToken: undefined,
        origin,
      } as unknown as IManagedSessionView
      const active = buildSessionSummary(view, gitInfoReader)
      expect(active.surface).toBe(disk.surface)
      expect(active.spawnSource).toBe(disk.spawnSource)
    }
  })
})
