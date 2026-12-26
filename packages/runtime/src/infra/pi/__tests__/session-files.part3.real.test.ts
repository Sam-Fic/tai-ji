/** @real-impl src/infra/pi/session-file-utils.ts */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import {
  _resetSessionMetaCacheForTest,
  cleanupTmpMigrateResidue,
  invalidateScanDirCache,
  projectSidecarPath,
  scanPiSessions,
} from '../session-file-utils.js';

/** 合法 JSONL 首行（type=session header），格式与现有 sidecar 测试夹具一致。 */
function sessionHeaderLine(id: string): string {
  return `{"type":"session","id":"${id}","cwd":"/tmp","timestamp":"2026-01-01"}\n`
}


/**
 * 创建隔离的数据目录夹具：TAIJI_AGENT_DATA_DIR 指向独立 tmpdir（getSessionsDir()
 * 经 <data>/agent/sessions 解析），模块级两层缓存清零。返回 createSessionFile 工厂与
 * cleanup（env 恢复 + 缓存清零 + rmSync，放 try/finally 保证断言失败也能清理）。
 */
function setupFixture(prefix: string): {
  createSessionFile: (sessionId: string) => string
  cleanup: () => void
} {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  const origDataDir = process.env.TAIJI_AGENT_DATA_DIR
  process.env.TAIJI_AGENT_DATA_DIR = dir
  const sessionsDir = join(dir, 'agent', 'sessions')

  return {
    // mkdir 放工厂内：不需要建文件的用例（暂无）也不会留空目录歧义
    createSessionFile(sessionId: string): string {
      mkdirSync(sessionsDir, { recursive: true })
      const fp = join(sessionsDir, `${sessionId}.jsonl`)
      writeFileSync(fp, sessionHeaderLine(sessionId))
      return fp
    },
    cleanup(): void {
      _resetSessionMetaCacheForTest()
      invalidateScanDirCache()
      if (origDataDir === undefined) {
        delete process.env.TAIJI_AGENT_DATA_DIR
      } else {
        process.env.TAIJI_AGENT_DATA_DIR = origDataDir
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    },
  }
}


/** 写一个最小文件（内容非本测试关注面），返回绝对路径。 */
function writeSidecarResidueFile(dir: string, name: string, content = '{}\n'): string {
  const filePath = join(dir, name)
  writeFileSync(filePath, content, 'utf-8')
  return filePath
}


/** 写一个合法 session JSONL（首行 session header），返回文件绝对路径。 */
function writeTmpMigrateSessionFile(dir: string, name: string, id: string, cwd: string): string {
  const filePath = join(dir, name)
  writeFileSync(
    filePath,
    JSON.stringify({ type: 'session', id, cwd, timestamp: '2026-08-19T00:00:00Z' }) + '\n',
    'utf-8',
  )
  return filePath
}


/** 把文件 mtime 回拨到 ageMs 之前（构造过期残留；atime 同步设置，utimesSync 必填）。 */
function ageFile(filePath: string, ageMs: number): void {
  const t = new Date(Date.now() - ageMs)
  utimesSync(filePath, t, t)
}

describe('session-file-utils', () => {
describe('冷启动对照', () => {
  it('新夹具首次无参扫描即发现 session 及预写 sidecar 的绑定字段', () => {
    const f = setupFixture('bcc-cold-')
    try {
      const fp = f.createSessionFile('sess-cold')
      // 预写 project sidecar（不经 helper，无缓存交互诉求——首窗为空，首扫必然读盘）
      writeFileSync(projectSidecarPath(fp), JSON.stringify({ projectId: 'proj-cold', version: 1 }))

      // 无任何预热（不 force、不预填）：目录层缓存为空 → 正常走磁盘扫描建立缓存
      const sessions = scanPiSessions()
      expect(sessions).toHaveLength(1)
      expect(sessions[0].id).toBe('sess-cold')
      expect(sessions[0].filePath).toBe(fp)
      expect(sessions[0].projectId).toBe('proj-cold')

      // 窗口内的第二次无参扫描同样稳定可见（快照复用语义）
      expect(scanPiSessions()).toHaveLength(1)
    } finally {
      f.cleanup()
    }
  })
})
describe('cleanupTmpMigrateResidue U9 家族（退役 .model.json sidecar 残留清扫）', () => {
  let dataDir: string
  let sessionsDir: string

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'u9-sidecar-residue-'))
    sessionsDir = join(dataDir, 'agent', 'sessions')
    mkdirSync(sessionsDir, { recursive: true })
  })

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('残留 .model.json 删除（根目录 + cwd 子目录两层），JSONL 主文件不受影响', () => {
    const subDir = join(sessionsDir, '--Users-x-proj--')
    const rootJsonl = writeSidecarResidueFile(sessionsDir, 'sess-root.jsonl', '{"type":"session","id":"sess-root"}\n')
    const rootSidecar = writeSidecarResidueFile(sessionsDir, 'sess-root.jsonl.model.json', '{"modelId":"a/b"}')
    mkdirSync(subDir, { recursive: true })
    const subJsonl = writeSidecarResidueFile(subDir, 'sess-sub.jsonl', '{"type":"session","id":"sess-sub"}\n')
    const subSidecar = writeSidecarResidueFile(subDir, 'sess-sub.jsonl.model.json', '{"modelId":"c/d"}')

    // 启动挂点的调用形态：默认 maxAgeMs（U9 家族不受该参数约束）
    const removed = cleanupTmpMigrateResidue(sessionsDir)

    expect(removed).toBe(2)
    expect(existsSync(rootSidecar)).toBe(false)
    expect(existsSync(subSidecar)).toBe(false)
    expect(existsSync(rootJsonl)).toBe(true)
    expect(existsSync(subJsonl)).toBe(true)
  })

  it('年龄无关全删：刚写入的 sidecar 残留也删（对比：新鲜 tmp 标记残留仍按龄保留）', () => {
    const freshSidecar = writeSidecarResidueFile(sessionsDir, 'sess-1.jsonl.model.json', '{"modelId":"a/b"}')
    const freshTmp = writeSidecarResidueFile(sessionsDir, 'sess-1.jsonl.tmp-import-999.jsonl')

    const removed = cleanupTmpMigrateResidue(sessionsDir)

    expect(removed).toBe(1)
    expect(existsSync(freshSidecar)).toBe(false)
    expect(existsSync(freshTmp)).toBe(true)
  })

  it('目录无残留时零操作不抛（无 sidecar / 目录不存在均返回 0）', () => {
    writeSidecarResidueFile(sessionsDir, 'sess-1.jsonl', '{"type":"session","id":"sess-1"}\n')

    expect(cleanupTmpMigrateResidue(sessionsDir)).toBe(0)
    expect(cleanupTmpMigrateResidue(join(dataDir, 'no-such-dir'))).toBe(0)
    expect(existsSync(sessionsDir)).toBe(true)
  })

  it('只删 *.jsonl.model.json 形态：现存 sidecar 与其他命名不误删', () => {
    const metaSidecar = writeSidecarResidueFile(sessionsDir, 'sess-1.jsonl.meta.json')
    const handoffSidecar = writeSidecarResidueFile(sessionsDir, 'sess-1.jsonl.handoff.json')
    const bareModel = writeSidecarResidueFile(sessionsDir, 'notes.model.json')
    const bakSuffix = writeSidecarResidueFile(sessionsDir, 'sess-1.jsonl.model.json.bak')
    const residue = writeSidecarResidueFile(sessionsDir, 'sess-2.jsonl.model.json', '{"modelId":"x/y"}')

    const removed = cleanupTmpMigrateResidue(sessionsDir)

    expect(removed).toBe(1)
    expect(existsSync(residue)).toBe(false)
    expect(existsSync(metaSidecar)).toBe(true)
    expect(existsSync(handoffSidecar)).toBe(true)
    expect(existsSync(bareModel)).toBe(true)
    expect(existsSync(bakSuffix)).toBe(true)
  })

  it('幂等：清扫后二次执行返回 0 不抛', () => {
    writeSidecarResidueFile(sessionsDir, 'sess-1.jsonl.model.json', '{"modelId":"a/b"}')
    expect(cleanupTmpMigrateResidue(sessionsDir)).toBe(1)

    expect(cleanupTmpMigrateResidue(sessionsDir)).toBe(0)
  })
})
describe('cleanupTmpMigrateResidue（W3 残留清理）', () => {
  let dataDir: string
  let sessionsDir: string

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'w3-tmp-migrate-'))
    process.env.TAIJI_AGENT_DATA_DIR = dataDir
    invalidateScanDirCache()
    sessionsDir = join(dataDir, 'agent', 'sessions')
  })

  afterEach(() => {
    delete process.env.TAIJI_AGENT_DATA_DIR
    invalidateScanDirCache()
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('过期残留删除（根目录 + cwd 分组子目录两层都清）', () => {
    const subDir = join(sessionsDir, 'proj-a')
    mkdirSync(subDir, { recursive: true })
    const residueRoot = writeTmpMigrateSessionFile(sessionsDir, 'sess-1.jsonl.tmp-migrate-1700000000000.jsonl', 'x', '/w')
    const residueSub = writeTmpMigrateSessionFile(subDir, 'sess-2.jsonl.tmp-migrate-1700000000001.jsonl', 'x', '/w')
    ageFile(residueRoot, 2 * 3_600_000)
    ageFile(residueSub, 2 * 3_600_000)

    const removed = cleanupTmpMigrateResidue(sessionsDir, 3_600_000)

    expect(removed).toBe(2)
    expect(existsSync(residueRoot)).toBe(false)
    expect(existsSync(residueSub)).toBe(false)
  })

  it('新鲜残留保留（mtime 晚于 now-maxAgeMs 不删，防并发误删进行中的归一化临时文件）', () => {
    mkdirSync(sessionsDir, { recursive: true })
    const fresh = writeTmpMigrateSessionFile(sessionsDir, 'sess-1.jsonl.tmp-migrate-9999999999999.jsonl', 'x', '/w')

    const removed = cleanupTmpMigrateResidue(sessionsDir, 3_600_000)

    expect(removed).toBe(0)
    expect(existsSync(fresh)).toBe(true)
  })

  it('目录不存在 no-op 安全（返回 0，不上抛）', () => {
    expect(cleanupTmpMigrateResidue(join(dataDir, 'no-such-dir'), 3_600_000)).toBe(0)
  })

  it('非匹配文件零触碰（正常 session / sidecar / 非 tmp-migrate 命名的 jsonl 均保留）', () => {
    mkdirSync(sessionsDir, { recursive: true })
    const normal = writeTmpMigrateSessionFile(sessionsDir, 'sess-1.jsonl', 'sess-1', '/w')
    const sidecar = join(sessionsDir, 'sess-1.jsonl.meta.json')
    writeFileSync(sidecar, '{}', 'utf-8')
    const otherJsonl = writeTmpMigrateSessionFile(sessionsDir, 'notes.jsonl', 'x', '/w')
    ageFile(normal, 2 * 3_600_000)
    ageFile(sidecar, 2 * 3_600_000)
    ageFile(otherJsonl, 2 * 3_600_000)

    const removed = cleanupTmpMigrateResidue(sessionsDir, 3_600_000)

    expect(removed).toBe(0)
    expect(existsSync(normal)).toBe(true)
    expect(existsSync(sidecar)).toBe(true)
    expect(existsSync(otherJsonl)).toBe(true)
  })

  it('端到端：同 id 正式文件 + 残留共存 → scanPiSessions 只收录正式文件；清理后目录只剩正式文件', () => {
    const subDir = join(sessionsDir, 'proj-a')
    mkdirSync(subDir, { recursive: true })
    const official = writeTmpMigrateSessionFile(subDir, 'sess-1.jsonl', 'sess-1', '/work/a')
    // 残留与正式文件同 id（内容是合法 session——正是 isScannableSessionFile 按名排除的动机）
    const residue = writeTmpMigrateSessionFile(subDir, 'sess-1.jsonl.tmp-migrate-1700000000000.jsonl', 'sess-1', '/work/a')
    ageFile(residue, 2 * 3_600_000)

    // 全链路：scanPiSessions（目录 TTL 缓存 + 文件名过滤 + header 解析）不收录残留
    const scanned = scanPiSessions()
    expect(scanned).toHaveLength(1)
    expect(scanned[0].id).toBe('sess-1')
    expect(scanned[0].filePath).toBe(official)

    // 清理后：目录只剩正式文件（残留被删、正式文件未动）
    const removed = cleanupTmpMigrateResidue(sessionsDir, 3_600_000)
    expect(removed).toBe(1)
    expect(existsSync(residue)).toBe(false)
    expect(existsSync(official)).toBe(true)
    // 清理后再扫仍一致（清理未破坏扫描视图）
    invalidateScanDirCache()
    expect(scanPiSessions()).toHaveLength(1)
  })
})
// ════════════════ 来源: session-scan-degraded.test.ts ════════════════

describe('scanPiSessions · 降级计数 + 轮末汇总（RT-3#2）', () => {
  let dir: string
  let warnSpy: MockInstance<typeof console.warn>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'scan-degraded-rt3-2-'))
    process.env.TAIJI_AGENT_DATA_DIR = dir
    _resetSessionMetaCacheForTest()
    invalidateScanDirCache()
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    warnSpy.mockRestore()
    delete process.env.TAIJI_AGENT_DATA_DIR
    _resetSessionMetaCacheForTest()
    invalidateScanDirCache()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  /** sessions 目录（getSessionsDir = <dataDir>/agent/sessions）。 */
  function sessionsDir(): string {
    return join(dir, 'agent', 'sessions')
  }

  function writeSession(name: string, id: string): string {
    const p = join(sessionsDir(), name)
    writeFileSync(p, `{"type":"session","version":3,"id":"${id}","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/tmp"}\n`, 'utf-8')
    return p
  }

  it('非 session 首行的 .jsonl → 不收录 + 汇总 warn 含 noHeader 计数与样例路径', () => {
    mkdirSync(sessionsDir(), { recursive: true })
    const bad = join(sessionsDir(), 'not-a-session.jsonl')
    writeFileSync(bad, '{"type":"label","label":"x"}\n', 'utf-8')

    const results = scanPiSessions({ force: true })

    expect(results).toHaveLength(0)
    const summary = warnSpy.mock.calls.map(c => String(c[0])).find(m => m.includes('scanPiSessions degraded'))
    expect(summary).toBeDefined()
    expect(summary).toContain('noHeader=1')
    expect(summary).toContain(bad)
  })

  it('坏 header（type=session 缺 cwd）→ badHeader 计入汇总；正常会话仍收录', () => {
    mkdirSync(sessionsDir(), { recursive: true })
    writeSession('good.jsonl', 'good-id')
    const badHeader = join(sessionsDir(), 'bad-header.jsonl')
    writeFileSync(badHeader, '{"type":"session","version":3,"id":"x","timestamp":"2026-01-01T00:00:00.000Z"}\n', 'utf-8')

    const results = scanPiSessions({ force: true })

    expect(results.map(r => r.id)).toEqual(['good-id'])
    const summary = warnSpy.mock.calls.map(c => String(c[0])).find(m => m.includes('scanPiSessions degraded'))
    expect(summary).toBeDefined()
    expect(summary).toContain('badHeader=1')
    expect(summary).toContain(badHeader)
  })

  it('cwd 子目录不可读（EACCES）→ dirFail 计入汇总', () => {
    mkdirSync(sessionsDir(), { recursive: true })
    writeSession('root-level.jsonl', 'root-id')
    const sub = join(sessionsDir(), 'group-a')
    mkdirSync(sub, { recursive: true })
    writeFileSync(join(sub, 'inner.jsonl'), '{"type":"session","version":3,"id":"inner-id","timestamp":"2026-01-01T00:00:00.000Z","cwd":"/tmp"}\n', 'utf-8')
    chmodSync(sub, 0o000)

    try {
      const results = scanPiSessions({ force: true })
      // 子目录整体未收录（只有根层正常条目）
      expect(results.map(r => r.id)).toEqual(['root-id'])
      const summary = warnSpy.mock.calls.map(c => String(c[0])).find(m => m.includes('scanPiSessions degraded'))
      expect(summary).toBeDefined()
      expect(summary).toContain('dirFail=1')
      expect(summary).toContain(sub)
    } finally {
      chmodSync(sub, 0o755)
    }
  })

  it('零降级 → 无汇总 warn（正常态安静）', () => {
    mkdirSync(sessionsDir(), { recursive: true })
    writeSession('only.jsonl', 'only-id')
    const results = scanPiSessions({ force: true })
    expect(results).toHaveLength(1)
    expect(warnSpy).not.toHaveBeenCalled()
  })
})
// ════════════════ 来源: session-end-entry.test.ts ════════════════

})
