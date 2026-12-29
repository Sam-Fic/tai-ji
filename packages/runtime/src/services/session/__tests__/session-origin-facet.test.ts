/** @real-impl src/infra/pi/session-file-utils.ts */
/** trellis-case:case-a-origin-02 */
import { describe, expect, it, afterEach } from 'vitest'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import {
  _resetSessionMetaCacheForTest,
  ensureSessionOrigin,
  persistSessionEnd,
  scanPiSessions,
} from '../../../infra/pi/session-file-utils.js'
import { getSessionsDir } from '../../../infra/pi/pi-paths.js'
import { InvalidSessionOriginMetaError, readSessionOrigin, type LegacyOriginFacts } from '@zhushanwen/session-core'

const DIRS: string[] = []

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

const DIRECT: LegacyOriginFacts = { isSubagentSession: false }

afterEach(() => {
  _resetSessionMetaCacheForTest()
  while (DIRS.length > 0) {
    const dir = DIRS.pop()!
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  }
})

describe('case-a-origin-02: runtime 接入 / 惰性回填 / persistSessionEnd 读-合-写', () => {
  it('缺键回填一次后 source==="meta"，再次调用不重写；注入失效让下次扫描命中 meta', () => {
    const filePath = makeSessionFile({ parentSession: 's-source' })
    const legacy: LegacyOriginFacts = { isSubagentSession: false, parentSession: 's-source' }
    const first = ensureSessionOrigin(filePath, legacy)
    expect(first.source).toBe('meta')
    expect(first.origin).toEqual({ kind: 'fork', sourceSessionId: 's-source' })
    const metaPath = `${filePath}.meta.json`
    expect(existsSync(metaPath)).toBe(true)
    const raw1 = readFileSync(metaPath, 'utf-8')
    expect(JSON.parse(raw1).origin).toEqual({ version: 1, origin: { kind: 'fork', sourceSessionId: 's-source' } })

    const second = ensureSessionOrigin(filePath, legacy)
    expect(second.source).toBe('meta')
    expect(readFileSync(metaPath, 'utf-8')).toBe(raw1)

    // 扫描集成：buildScannedMeta 走 readSessionOrigin + 惰性回填；之后扫描命中 meta（缓存失效后重扫一致）
    const scanned = scanPiSessions({ force: true }).find((m) => m.filePath === filePath)
    expect(scanned).toBeDefined()
    const metaAfterScan = JSON.parse(readFileSync(metaPath, 'utf-8'))
    expect(metaAfterScan.origin).toEqual({ version: 1, origin: { kind: 'fork', sourceSessionId: 's-source' } })
    // 再次强制扫描（缓存失效后重读）仍一致，且 meta 文件不被重复改写
    _resetSessionMetaCacheForTest()
    scanPiSessions({ force: true })
    expect(readFileSync(metaPath, 'utf-8')).toBe(raw1)
  })

  it('扫描到缺键会话时惰性回填 origin（buildScannedMeta 接入）', () => {
    const filePath = makeSessionFile()
    const metaPath = `${filePath}.meta.json`
    expect(existsSync(metaPath)).toBe(false)
    scanPiSessions({ force: true })
    expect(existsSync(metaPath)).toBe(true)
    const meta = JSON.parse(readFileSync(metaPath, 'utf-8'))
    expect(meta.origin).toEqual({ version: 1, origin: { kind: 'direct' } })
    expect(readSessionOrigin(meta, DIRECT).source).toBe('meta')
  })

  it('已有 origin 不被覆盖；旧字段原样保留', () => {
    const filePath = makeSessionFile()
    const metaPath = `${filePath}.meta.json`
    writeFileSync(metaPath, JSON.stringify({ origin: { version: 1, origin: { kind: 'btw' } }, legacyNote: 'keep' }))
    const result = ensureSessionOrigin(filePath, { isSubagentSession: false, spawnSource: 'agent' })
    expect(result.origin).toEqual({ kind: 'btw' })
    expect(result.source).toBe('meta')
    const meta = JSON.parse(readFileSync(metaPath, 'utf-8'))
    expect(meta.origin).toEqual({ version: 1, origin: { kind: 'btw' } })
    expect(meta.legacyNote).toBe('keep')
  })

  it('meta.origin 非法 → 显式上抛 InvalidSessionOriginMetaError，不覆写', () => {
    const filePath = makeSessionFile()
    const metaPath = `${filePath}.meta.json`
    const raw = JSON.stringify({ origin: { version: 1, origin: { kind: 'bogus' } }, x: 1 })
    writeFileSync(metaPath, raw)
    expect(() => ensureSessionOrigin(filePath, DIRECT)).toThrow(InvalidSessionOriginMetaError)
    expect(readFileSync(metaPath, 'utf-8')).toBe(raw)
  })

  it('persistSessionEnd 读-合-写：写后 origin 与未知键仍在（PR-2 唯一写盘）', () => {
    const filePath = makeSessionFile()
    const metaPath = `${filePath}.meta.json`
    writeFileSync(
      metaPath,
      JSON.stringify({ origin: { version: 1, origin: { kind: 'agent' } }, unknownKey: { nested: true } }),
    )
    persistSessionEnd(filePath, 'done', 'ok')
    const meta = JSON.parse(readFileSync(metaPath, 'utf-8'))
    expect(meta.type).toBe('session_end')
    expect(meta.outcome).toBe('done')
    expect(meta.reason).toBe('ok')
    expect(typeof meta.timestamp).toBe('string')
    expect(meta.origin).toEqual({ version: 1, origin: { kind: 'agent' } })
    expect(meta.unknownKey).toEqual({ nested: true })
  })

  it('旧 meta 损坏仍能写终态（读失败按无旧值处理）', () => {
    const filePath = makeSessionFile()
    const metaPath = `${filePath}.meta.json`
    writeFileSync(metaPath, '{broken json')
    persistSessionEnd(filePath, 'stopped', 'abort')
    const meta = JSON.parse(readFileSync(metaPath, 'utf-8'))
    expect(meta.outcome).toBe('stopped')
    expect(meta.reason).toBe('abort')
  })

  it('JSONL 不存在：不建 meta sidecar（规则 #6）', () => {
    const filePath = join(getSessionsDir(), `missing-${randomUUID()}.jsonl`)
    const metaPath = `${filePath}.meta.json`
    const result = ensureSessionOrigin(filePath, DIRECT)
    expect(result.source).toBe('fallback')
    expect(existsSync(metaPath)).toBe(false)
    persistSessionEnd(filePath, 'done')
    expect(existsSync(metaPath)).toBe(false)
  })

  it('回填写失败显式上抛（目标路径不可写）', () => {
    const filePath = makeSessionFile()
    // 让 .meta.json 路径被同名目录占据 → atomicWrite 的 rename 失败
    const metaPath = `${filePath}.meta.json`
    mkdirSync(dirname(metaPath), { recursive: true })
    mkdirSync(metaPath)
    expect(() => ensureSessionOrigin(filePath, DIRECT)).toThrow()
  })

  it('扫描路径降级：非法 origin / 回填写失败 → 会话仍在 scan 结果内（originSource=fallback）', () => {
    const badOriginFile = makeSessionFile({ parentSession: 's-legacy' })
    writeFileSync(
      `${badOriginFile}.meta.json`,
      JSON.stringify({ origin: { version: 1, origin: { kind: 'bogus' } }, x: 1 }),
    )
    // 回填写失败：.meta.json 路径被同名目录占据（atomicWrite rename 失败）
    const backfillFailFile = makeSessionFile()
    mkdirSync(`${backfillFailFile}.meta.json`, { recursive: true })

    const all = scanPiSessions({ force: true })
    const bad = all.find((m) => m.filePath === badOriginFile)
    expect(bad).toBeDefined()
    // 降级为 legacy 推导（parentSession → fork），且不覆写非法 origin 现场
    expect(bad?.origin).toEqual({ kind: 'fork', sourceSessionId: 's-legacy' })
    expect(bad?.originSource).toBe('fallback')
    expect(JSON.parse(readFileSync(`${badOriginFile}.meta.json`, 'utf-8')).origin).toEqual({
      version: 1,
      origin: { kind: 'bogus' },
    })

    const failed = all.find((m) => m.filePath === backfillFailFile)
    expect(failed).toBeDefined()
    expect(failed?.origin).toEqual({ kind: 'direct' })
    expect(failed?.originSource).toBe('fallback')
  })
})
