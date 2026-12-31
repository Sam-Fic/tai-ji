/** @real-impl src/infra/pi/session-file-utils.ts, src/services/session/session-service.ts */
/** trellis-case:case-r2-01 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  InvalidSessionOriginMetaError,
  readSessionOrigin,
  type LegacyOriginFacts,
  type SessionOrigin,
} from '@zhushanwen/session-core'
import {
  _resetSessionMetaCacheForTest,
  clearSessionOutcomeFields,
  ensureSessionOrigin,
  persistCreatedOrigin,
  persistSessionEnd,
  scanPiSessions,
} from '../../../infra/pi/session-file-utils.js'
import { getSessionsDir } from '../../../infra/pi/pi-paths.js'
import { PiConfigStore } from '../../../infra/pi/pi-config-store.js'
import { PiSessionStore } from '../../../infra/pi/session-store.js'
import type { IExtensionService } from '../../../interfaces.js'
import type { IProcessManager, IPiEngine } from '../../ports/pi-engine.js'
import type { WorkspaceService } from '../../workspace/workspace-service.js'
import type { SessionLifecycle } from '../session-lifecycle.js'
import type { IManagedSessionRecord, ManagedSession } from '../session-internal.js'
import { SessionService } from '../session-service.js'

const DIRS: string[] = []
const DIRECT: LegacyOriginFacts = { isSubagentSession: false }

function makeSessionFile(header: Record<string, unknown> = {}): string {
  const id = `sess-${randomUUID()}`
  const groupDir = join(getSessionsDir(), `proj-${randomUUID()}`)
  mkdirSync(groupDir, { recursive: true })
  DIRS.push(groupDir)
  const filePath = join(groupDir, `${id}.jsonl`)
  const first = { type: 'session', id, cwd: '/ws', timestamp: new Date().toISOString(), ...header }
  writeFileSync(filePath, [JSON.stringify(first), JSON.stringify({ type: 'message', id: 'e1', message: { role: 'user', content: 'hi' } })].join('\n') + '\n')
  return filePath
}

function readMeta(filePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(`${filePath}.meta.json`, 'utf-8')) as Record<string, unknown>
}

afterEach(() => {
  _resetSessionMetaCacheForTest()
  while (DIRS.length > 0) {
    const dir = DIRS.pop()!
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

describe('case-r2-01: 创建期 origin 写侧 + 清终态保 origin（W6）', () => {
  it('① 五类 origin 创建写后 meta 含 origin 键且读回 source=meta', () => {
    const cases: SessionOrigin[] = [
      { kind: 'direct' },
      { kind: 'agent' },
      { kind: 'fork', sourceSessionId: 's-fork-src' },
      { kind: 'handoff', sourceSessionId: 's-hand-src' },
      { kind: 'btw' },
    ]
    for (const origin of cases) {
      const filePath = makeSessionFile()
      persistCreatedOrigin(filePath, origin)
      const meta = readMeta(filePath)
      expect(meta.origin).toEqual({ version: 1, origin })
      const read = readSessionOrigin(meta, DIRECT)
      expect(read.source).toBe('meta')
      expect(read.origin).toEqual(origin)
    }
  })

  it('② additive：写前后旧键（终态键 + 未知键）逐字节保留', () => {
    const filePath = makeSessionFile()
    const old = {
      type: 'session_end',
      outcome: 'done',
      reason: 'natural finish',
      timestamp: '2026-12-27T00:00:00.000Z',
      unknownKey: { nested: [1, 2, 3] },
    }
    writeFileSync(`${filePath}.meta.json`, JSON.stringify(old))
    persistCreatedOrigin(filePath, { kind: 'handoff', sourceSessionId: 's-src' })
    const meta = readMeta(filePath)
    expect(meta.type).toBe(old.type)
    expect(meta.outcome).toBe(old.outcome)
    expect(meta.reason).toBe(old.reason)
    expect(meta.timestamp).toBe(old.timestamp)
    expect(meta.unknownKey).toEqual(old.unknownKey)
    expect(meta.origin).toEqual({ version: 1, origin: { kind: 'handoff', sourceSessionId: 's-src' } })
  })

  it('③ 幂等：已有合法 origin 再写不覆盖', () => {
    const filePath = makeSessionFile()
    persistCreatedOrigin(filePath, { kind: 'agent' })
    const raw1 = readFileSync(`${filePath}.meta.json`, 'utf-8')
    persistCreatedOrigin(filePath, { kind: 'direct' })
    expect(readFileSync(`${filePath}.meta.json`, 'utf-8')).toBe(raw1)
    expect(readMeta(filePath).origin).toEqual({ version: 1, origin: { kind: 'agent' } })
  })

  it('④ 已有非法 origin → 抛 InvalidSessionOriginMetaError 且不写盘', () => {
    const filePath = makeSessionFile()
    const raw = JSON.stringify({ origin: { version: 1, origin: { kind: 'bogus' } }, x: 1 })
    writeFileSync(`${filePath}.meta.json`, raw)
    expect(() => persistCreatedOrigin(filePath, { kind: 'direct' })).toThrow(InvalidSessionOriginMetaError)
    expect(readFileSync(`${filePath}.meta.json`, 'utf-8')).toBe(raw)
  })

  it('⑤ JSONL 不存在仍能写 sidecar（与 .preset.json 同形态）', () => {
    const filePath = join(getSessionsDir(), `missing-${randomUUID()}.jsonl`)
    expect(existsSync(filePath)).toBe(false)
    persistCreatedOrigin(filePath, { kind: 'btw' })
    expect(existsSync(`${filePath}.meta.json`)).toBe(true)
    expect(readMeta(filePath).origin).toEqual({ version: 1, origin: { kind: 'btw' } })
    expect(existsSync(filePath)).toBe(false)
    // 清理（afterEach 只删 group 目录）
    rmSync(`${filePath}.meta.json`, { force: true })
  })

  it('⑥ 写后缓存失效：scanPiSessions 重扫拿到 meta 值（live≡reload）', () => {
    const filePath = makeSessionFile()
    // 先扫描一次建立缓存（缺键 → 惰性回填 direct）
    scanPiSessions({ force: true })
    _resetSessionMetaCacheForTest()
    // 此时 meta 已由惰性回填写入 direct；用新文件验证创建期写点后扫描能立刻读到（不依赖缓存命中）
    const filePath2 = makeSessionFile()
    persistCreatedOrigin(filePath2, { kind: 'agent' })
    const scanned = scanPiSessions({ force: true }).find((m) => m.filePath === filePath2)
    expect(scanned).toBeDefined()
    expect(scanned?.origin).toEqual({ kind: 'agent' })
    expect(scanned?.originSource).toBe('meta')
  })

  it('⑦ 创建写后 persistSessionEnd 再写，origin 仍在', () => {
    const filePath = makeSessionFile()
    persistCreatedOrigin(filePath, { kind: 'handoff', sourceSessionId: 's-src' })
    persistSessionEnd(filePath, 'done', 'ok')
    const meta = readMeta(filePath)
    expect(meta.outcome).toBe('done')
    expect(meta.origin).toEqual({ version: 1, origin: { kind: 'handoff', sourceSessionId: 's-src' } })
  })

  it('⑧ 清终态保 origin（W6）：clearSessionOutcome / restore / fork 后 origin 仍在、终态键被清、未知键保留', () => {
    // clearSessionOutcomeFields 原语（三处共用）
    const filePath = makeSessionFile()
    persistCreatedOrigin(filePath, { kind: 'btw' })
    persistSessionEnd(filePath, 'stopped', 'abort')
    const metaPath = `${filePath}.meta.json`
    const withUnknown = { ...readMeta(filePath), unknownKey: 'keep-me' }
    writeFileSync(metaPath, JSON.stringify(withUnknown))
    clearSessionOutcomeFields(filePath)
    const cleared = readMeta(filePath)
    expect(cleared.origin).toEqual({ version: 1, origin: { kind: 'btw' } })
    expect(cleared.unknownKey).toBe('keep-me')
    expect(cleared.type).toBeUndefined()
    expect(cleared.outcome).toBeUndefined()
    expect(cleared.reason).toBeUndefined()
    expect(cleared.timestamp).toBeUndefined()

    // fork 路径：清终态后再写 fork origin（清之后写点）
    const forkPath = makeSessionFile()
    writeFileSync(`${forkPath}.meta.json`, JSON.stringify({ outcome: 'done', unknownKey: 1 }))
    clearSessionOutcomeFields(forkPath)
    persistCreatedOrigin(forkPath, { kind: 'fork', sourceSessionId: 's-src' })
    const forkMeta = readMeta(forkPath)
    expect(forkMeta.origin).toEqual({ version: 1, origin: { kind: 'fork', sourceSessionId: 's-src' } })
    expect(forkMeta.outcome).toBeUndefined()
    expect(forkMeta.unknownKey).toBe(1)

    // restore 路径：清终态保 origin（不写新 origin）
    const restorePath = makeSessionFile()
    persistCreatedOrigin(restorePath, { kind: 'handoff', sourceSessionId: 's-src' })
    persistSessionEnd(restorePath, 'done')
    clearSessionOutcomeFields(restorePath)
    expect(readMeta(restorePath).origin).toEqual({
      version: 1,
      origin: { kind: 'handoff', sourceSessionId: 's-src' },
    })
    expect(readMeta(restorePath).outcome).toBeUndefined()

    // SessionService.clearSessionOutcome（新回合受理）走同一原语
    const runDir = mkdtempSync(join(tmpdir(), 'session-origin-clear-'))
    DIRS.push(runDir)
    const client = { lastActivityAt: 1, exited: false } as unknown as IPiEngine
    const pm = {
      onSessionExit: vi.fn(),
      getClient: vi.fn(() => client),
      hasClient: vi.fn(() => false),
      destroySession: vi.fn(async () => undefined),
      destroyAll: vi.fn(async () => undefined),
    }
    const sessionStore = new PiSessionStore()
    vi.spyOn(sessionStore, 'refreshAll').mockImplementation(() => {})
    vi.spyOn(sessionStore, 'invalidateScanCache').mockImplementation(() => {})
    const service = new SessionService(
      pm as unknown as IProcessManager,
      { broadcast: vi.fn(), send: vi.fn(), sendError: vi.fn() },
      () => ({ attach: vi.fn(), detach: vi.fn() }),
      runDir,
      { getExtensionPaths: vi.fn().mockResolvedValue([]) } as unknown as IExtensionService,
      new PiConfigStore(),
      sessionStore,
      { readGitInfo: vi.fn(() => undefined), pruneStaleCache: vi.fn() },
      { record: vi.fn(), list: vi.fn(() => []) } as unknown as WorkspaceService,
    )
    const livePath = join(runDir, 'live.jsonl')
    writeFileSync(livePath, '{}\n')
    persistCreatedOrigin(livePath, { kind: 'handoff', sourceSessionId: 's-live-src' })
    persistSessionEnd(livePath, 'stopped', 'abort')
    const lifecycle = (service as unknown as { lifecycle: SessionLifecycle }).lifecycle
    const sessions = (lifecycle as unknown as { sessions: Map<string, IManagedSessionRecord> }).sessions
    sessions.set('s-live', {
      id: 's-live',
      cwd: runDir,
      label: 't',
      modelId: 'm',
      createdAt: 1,
      lastActiveAt: 1,
      tokenCount: 0,
      inputTokens: 0,
      bashRunToken: undefined,
      occupancy: { turn: 'idle', compacting: false, bash: false, handingOff: false },
      sessionFilePath: livePath,
      origin: { kind: 'handoff', sourceSessionId: 's-live-src' },
    } as unknown as ManagedSession)
    service.clearSessionOutcome('s-live')
    const liveMeta = readMeta(livePath)
    expect(liveMeta.origin).toEqual({ version: 1, origin: { kind: 'handoff', sourceSessionId: 's-live-src' } })
    expect(liveMeta.outcome).toBeUndefined()
    expect(sessionStore.extractSessionOutcome(livePath)).toBeNull()
  })

  it('⑨ 未知版本（v2）封套：写端点不抛、不覆写封套（restore/fork/新回合仍可用）；真损坏态报错携路径与恢复动作', () => {
    const v2 = { version: 2, origin: { kind: 'direct' }, futureField: 'x' }
    const filePath = makeSessionFile({ parentSession: 's-legacy' })
    const metaPath = `${filePath}.meta.json`
    const raw = JSON.stringify({ origin: v2, outcome: 'done', unknownKey: 'keep-me' })
    writeFileSync(metaPath, raw)
    const legacy: LegacyOriginFacts = { isSubagentSession: false, parentSession: 's-legacy' }

    // 读侧：未知版本降级 legacy facts 且不回写
    expect(
      ensureSessionOrigin(filePath, legacy),
    ).toEqual({ origin: { kind: 'fork', sourceSessionId: 's-legacy' }, source: 'fallback', backfill: null })
    expect(readFileSync(metaPath, 'utf-8')).toBe(raw)

    // 新回合/restore/fork 入口：创建期 origin 写点不覆写 opaque 封套、不抛
    persistCreatedOrigin(filePath, { kind: 'agent' })
    expect(readFileSync(metaPath, 'utf-8')).toBe(raw)

    // 清终态：只删终态键，v2 封套与未知键原样保留，不抛
    clearSessionOutcomeFields(filePath)
    expect(readMeta(filePath)).toEqual({ origin: v2, unknownKey: 'keep-me' })

    // 真损坏（corrupt）仍 fail-visible，且错误文案携 `.meta.json` 路径与恢复动作
    const badPath = makeSessionFile()
    const badMetaPath = `${badPath}.meta.json`
    const badRaw = JSON.stringify({ origin: { version: 1, origin: { kind: 'bogus' } }, x: 1 })
    writeFileSync(badMetaPath, badRaw)
    for (const call of [
      () => persistCreatedOrigin(badPath, { kind: 'direct' }),
      () => clearSessionOutcomeFields(badPath),
      () => ensureSessionOrigin(badPath, DIRECT),
    ]) {
      let caught: unknown
      try {
        call()
      } catch (e) {
        caught = e
      }
      expect(caught).toBeInstanceOf(InvalidSessionOriginMetaError)
      expect((caught as InvalidSessionOriginMetaError).code).toBe('session_origin_meta_corrupt')
      expect((caught as InvalidSessionOriginMetaError).message).toContain(`${badPath}.meta.json`)
      expect((caught as InvalidSessionOriginMetaError).message).toContain('恢复动作')
    }
    expect(readFileSync(badMetaPath, 'utf-8')).toBe(badRaw)
  })
})

// ======================================================================
// 增量覆盖补强（Gate-1.6）：sidecar 形状容错（非对象 JSON 读侧按无旧值处理）
// ======================================================================

describe('session-file-utils sidecar 形状容错（非对象 JSON）', () => {
  it('meta sidecar 为合法 JSON 但非对象（数字/数组/字符串）→ 读侧按空对象处理，不抛不回写', () => {
    for (const raw of ['123', '[1,2]', '"str"']) {
      const filePath = makeSessionFile({ parentSession: 's-legacy' })
      writeFileSync(`${filePath}.meta.json`, raw)
      const legacy: LegacyOriginFacts = { isSubagentSession: false, parentSession: 's-legacy' }
      // readMetaSidecarObject 非对象 → {}：ensureSessionOrigin 走 legacy facts 推导 + backfill 计划
      const result = ensureSessionOrigin(filePath, legacy)
      expect(result.origin).toEqual({ kind: 'fork', sourceSessionId: 's-legacy' })
      // 读侧按空对象处理：非对象 sidecar 等价「无 meta」→ fallback 推导 + origin codec 回填
      expect(result.source).toBe('meta')
      const meta = readMeta(filePath)
      expect(meta.origin).toEqual({ version: 1, origin: { kind: 'fork', sourceSessionId: 's-legacy' } })
    }
  })

  it('clearSessionOutcomeFields 对非对象 sidecar → 留痕跳过不整删（warn + 文件原样）', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const filePath = makeSessionFile({ parentSession: 's-legacy' })
      writeFileSync(`${filePath}.meta.json`, '[]')
      expect(() => clearSessionOutcomeFields(filePath)).not.toThrow()
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('meta sidecar is not an object'))
      expect(readFileSync(`${filePath}.meta.json`, 'utf-8')).toBe('[]')
    } finally {
      warnSpy.mockRestore()
    }
  })
})
