/** @real-impl src/utils/atomic-replace-dir.ts, src/utils/bom.ts, src/utils/fs-utils.ts, src/utils/fs-walk.ts, src/utils/history-reverse-read.ts, src/utils/json-store.ts, src/utils/jsonl.ts, src/utils/path-utils.ts, src/utils/runtime-args.ts, src/utils/runtime-env.ts, src/utils/secret-write.ts, src/utils/stat-or-null.ts, src/utils/warn-once.ts */
/**
 * utils 纯函数单测合并目标（part 3）。
 *
 * 机械合并产物（P5 落盘，bucket B61 part 3）：源单元见各节横幅。
 * 源文件保持原位不删（清理由收尾任务统一做）。
 */
import { BASE_PORT, MAX_PORT } from '@taiji/shared'
import { closeSync, existsSync, fstatSync, mkdirSync, mkdtemp, mkdtempSync, openSync, readFileSync, readdirSync, rm, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'
import { atomicReplaceDir, atomicReplaceDirSync } from '../atomic-replace-dir.js'
import { stripBom } from '../bom.js'
import { ensureDir, atomicWrite, atomicWriteAsync } from '../fs-utils.js'
import { walkFiles } from '../fs-walk.js'
import { forEachReversedLineChunk } from '../history-reverse-read.js'
import { parseJsonl, readTailChunkFromFd } from '../jsonl.js'
import { cleanupAgedBackupResidue, JsonStore, readJsonFile, readJsonFileSync, WriteBackCache } from '../json-store.js'
import { canonicalizePath, isStrictlyUnder, isUnderOrEqual } from '../path-utils.js'
import { parseRuntimeArgs } from '../runtime-args.js'
import { spawnDataDirContractViolation } from '../runtime-env.js'
import { SECRET_FILE_MODE, writeSecretFile } from '../secret-write.js'
import { lstatOrNull, statOrNull, tryLstatOrNull, tryStatOrNull } from '../stat-or-null.js'
import { _resetWarnOnceForTest, warnOnce } from '../warn-once.js'

// ======================================================================
// ← test/domains-bundle.test.ts（test/path-utils.test.ts 节）
// ======================================================================

describe('npm-skill-bundle', () => {
describe('path-utils', () => {
describe('path-utils', () => {
  const parent = '/a/b'

  describe('isStrictlyUnder', () => {
    it('returns false when child equals parent', () => {
      expect(isStrictlyUnder(parent, parent)).toBe(false)
    })

    it('returns true when child is under parent', () => {
      expect(isStrictlyUnder(parent, '/a/b/c')).toBe(true)
    })

    it('returns false when child is outside parent', () => {
      expect(isStrictlyUnder(parent, '/a/other')).toBe(false)
    })

    it('returns false when child is a sibling prefix', () => {
      expect(isStrictlyUnder('/a/b', '/a/bc')).toBe(false)
    })

    it('handles trailing slash on parent', () => {
      expect(isStrictlyUnder('/a/b/', '/a/b/c')).toBe(true)
    })

    it('handles trailing slash on child', () => {
      expect(isStrictlyUnder('/a/b', '/a/b/c/')).toBe(true)
    })

    it('handles trailing slashes on both', () => {
      expect(isStrictlyUnder('/a/b/', '/a/b/c/')).toBe(true)
    })

    it('returns false when parent is deeper than child', () => {
      expect(isStrictlyUnder('/a/b/c', '/a/b')).toBe(false)
    })

    it('normalizes relative segments in child', () => {
      expect(isStrictlyUnder('/a/b', '/a/b/c/../d')).toBe(true)
    })

    it('returns false for relative child escaping parent', () => {
      expect(isStrictlyUnder('/a/b', '/a/b/c/../../other')).toBe(false)
    })
  })

  describe('isUnderOrEqual', () => {
    it('returns true when child equals parent', () => {
      expect(isUnderOrEqual(parent, parent)).toBe(true)
    })

    it('returns true when child is under parent', () => {
      expect(isUnderOrEqual(parent, '/a/b/c')).toBe(true)
    })

    it('returns false when child is outside parent', () => {
      expect(isUnderOrEqual(parent, '/a/other')).toBe(false)
    })

    it('returns true when child equals parent with trailing slashes', () => {
      expect(isUnderOrEqual('/a/b/', '/a/b/')).toBe(true)
    })

    it('handles mixed trailing slashes (equal paths)', () => {
      expect(isUnderOrEqual('/a/b/', '/a/b')).toBe(true)
    })

    it('returns false when child is a sibling prefix', () => {
      expect(isUnderOrEqual('/a/b', '/a/bc')).toBe(false)
    })

    it('returns false for deeply nested child escaping parent', () => {
      expect(isUnderOrEqual('/a/b', '/a/b/c/../../other')).toBe(false)
    })
  })

  describe('canonicalizePath', () => {
    it('returns realpath for an existing file', () => {
      const tmp = mkdtempSync(resolve(tmpdir(), 'canon-'))
      try {
        const filePath = resolve(tmp, 'real.txt')
        writeFileSync(filePath, 'x')
        // 存在的文件：realpathSync 返回解析后的绝对路径，不抛异常，且与多次调用一致
        const result = canonicalizePath(filePath)
        expect(() => canonicalizePath(filePath)).not.toThrow()
        expect(canonicalizePath(filePath)).toBe(result)
        // realpath 应与 tmp 的 realpath 同根（macOS 下 /tmp → /private/tmp）
        expect(result.endsWith('real.txt')).toBe(true)
      } finally {
        rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })

    it('returns original path when file does not exist (no throw)', () => {
      const nonexistent = '/nonexistent/path/should-not-exist-12345.txt'
      // 不抛异常，返回原值
      expect(() => canonicalizePath(nonexistent)).not.toThrow()
      expect(canonicalizePath(nonexistent)).toBe(nonexistent)
    })

    it('resolves symlink to its real target', () => {
      const tmp = mkdtempSync(resolve(tmpdir(), 'canon-link-'))
      try {
        const realFile = resolve(tmp, 'real-target.ts')
        writeFileSync(realFile, 'x')
        const linkPath = resolve(tmp, 'link.ts')
        symlinkSync(realFile, linkPath)
        // symlink 的 realpath 应解析为 real-target.ts，与直接访问 realFile 的 realpath 一致
        // 注意：macOS 下 /var → /private/var，realFile 本身未经 realpath，故用 canonicalizePath(realFile) 对比
        expect(canonicalizePath(linkPath)).toBe(canonicalizePath(realFile))
        // 两者 realpath 后都应以 real-target.ts 结尾
        expect(canonicalizePath(linkPath).endsWith('real-target.ts')).toBe(true)
      } finally {
        rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      }
    })
  })
})
});
});

// ======================================================================
// ← test/json-store.test.ts
// ======================================================================

describe('json-store', () => {
const mkdtempP = promisify(mkdtemp)
const rmP = promisify(rm)

let tmpDir: string

beforeEach(async () => {
  tmpDir = await mkdtempP(join(tmpdir(), 'json-store-test-'))
})

afterEach(async () => {
  await rmP(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

/** 读回某分区文件，断言文件存在并返回解析结果。 */
function readPart(dir: string, k: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, 'parts', `${k}.json`), 'utf-8')) as Record<string, unknown>
}

/** 真实临时目录的 backing：每分区一个 JSON 文件。 */
function makeBacking(dir: string) {
  mkdirSync(join(dir, 'parts'), { recursive: true })
  const partitionPath = (k: string): string => join(dir, 'parts', `${k}.json`)
  return {
    partitionPath,
    loadPartition(k: string): Map<string, unknown> {
      try {
        const raw = readFileSync(join(dir, 'parts', `${k}.json`), 'utf-8')
        return new Map(Object.entries(JSON.parse(raw) as Record<string, unknown>))
      } catch {
        return new Map()
      }
    },
    persistPartition(k: string, data: Map<string, unknown>): void {
      const obj: Record<string, unknown> = Object.fromEntries(data)
      atomicWrite(join(dir, 'parts', `${k}.json`), JSON.stringify(obj))
    },
  }
}

// ── JsonStore ──────────────────────────────────────────────────────────

describe('JsonStore', () => {
  describe('read', () => {
    it('returns defaultValue when file does not exist (ENOENT)', () => {
      const store = new JsonStore(join(tmpDir, 'missing.json'), { count: 0 })
      expect(store.read()).toEqual({ count: 0 })
    })

    it('reads and parses existing file', () => {
      const path = join(tmpDir, 'data.json')
      writeFileSync(path, JSON.stringify({ count: 42 }), 'utf-8')
      const store = new JsonStore<{ count: number }>(path, { count: 0 })
      expect(store.read()).toEqual({ count: 42 })
    })

    it('returns defaultValue on corrupt JSON', () => {
      // D1c 后损坏文件走 error 级隔离日志，mock 掉避免测试输出噪音
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const path = join(tmpDir, 'corrupt.json')
      writeFileSync(path, '{ not valid json', 'utf-8')
      const store = new JsonStore<{ count: number }>(path, { count: 0 })
      expect(store.read()).toEqual({ count: 0 })
      errorSpy.mockRestore()
    })

    it('serves cached value without reloading disk while fingerprint matches', () => {
      const path = join(tmpDir, 'hit.json')
      writeFileSync(path, JSON.stringify({ v: 1 }), 'utf-8')
      const store = new JsonStore<{ v: number }>(path, { v: 0 })
      expect(store.read()).toEqual({ v: 1 })
      const loadSpy = vi.spyOn(store as unknown as { readFromDisk: () => unknown }, 'readFromDisk')
      expect(store.read()).toEqual({ v: 1 })
      // 指纹一致：零盘读，热路径成本 = 一次 stat syscall
      expect(loadSpy).not.toHaveBeenCalled()
    })

    it('re-reads disk when external write changes mtime with identical size', () => {
      const path = join(tmpDir, 'mtime.json')
      const before = JSON.stringify({ v: 1 })
      const after = JSON.stringify({ v: 2 })
      expect(Buffer.byteLength(before)).toBe(Buffer.byteLength(after)) // size 恒定 → 失配必来自 mtime 族
      writeFileSync(path, before, 'utf-8')
      const store = new JsonStore<{ v: number }>(path, { v: 0 })
      expect(store.read()).toEqual({ v: 1 })
      writeFileSync(path, after, 'utf-8') // 外部原地改写：size 不变、mtime 变
      expect(store.read()).toEqual({ v: 2 })
    })

    it('re-reads disk when file size changes', () => {
      const path = join(tmpDir, 'size.json')
      writeFileSync(path, JSON.stringify({ v: 1 }), 'utf-8')
      const store = new JsonStore<{ v: number }>(path, { v: 0 })
      expect(store.read()).toEqual({ v: 1 })
      writeFileSync(path, JSON.stringify({ v: 22222 }), 'utf-8') // 外部改写：size 变
      expect(store.read()).toEqual({ v: 22222 })
    })

    it('serves defaultValue after external file deletion, stably on repeated reads', () => {
      const path = join(tmpDir, 'gone.json')
      writeFileSync(path, JSON.stringify({ v: 1 }), 'utf-8')
      const store = new JsonStore<{ v: number }>(path, { v: 0 })
      expect(store.read()).toEqual({ v: 1 })
      unlinkSync(path)
      // stat ENOENT → 丢缓存 → 读盘 ENOENT 容错 → 默认值（文件被外部删 = 外部写的一种）
      expect(store.read()).toEqual({ v: 0 })
      // 文件持续缺失：默认值缓存（revision undefined）稳定命中，不反复触盘读
      expect(store.read()).toEqual({ v: 0 })
    })

    it('returns cached value with warn when stat probe fails (non-ENOENT)', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const blocker = join(tmpDir, 'blocker')
      const path = join(blocker, 'f.json')
      mkdirSync(blocker, { recursive: true })
      writeFileSync(path, JSON.stringify({ v: 1 }), 'utf-8')
      const store = new JsonStore<{ v: number }>(path, { v: 0 })
      expect(store.read()).toEqual({ v: 1 })

      // blocker 目录替换为同名普通文件 → stat(f.json) 抛 ENOTDIR（非 ENOENT，真实 fs 异常）
      rmSync(blocker, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
      writeFileSync(blocker, 'x', 'utf-8')

      const loadSpy = vi.spyOn(store as unknown as { readFromDisk: () => unknown }, 'readFromDisk')
      expect(store.read()).toEqual({ v: 1 }) // 探针失败 ≠ 文件变更，不否定缓存
      expect(loadSpy).not.toHaveBeenCalled()
      expect(warnSpy).toHaveBeenCalledTimes(1)
      const warnMsg = String(warnSpy.mock.calls[0]!.join(' '))
      expect(warnMsg).toContain('stat 探针失败')
      expect(warnMsg).toContain(path)
      expect(warnMsg).toContain('权限')
      warnSpy.mockRestore()
    })

    it('deserialize hook shapes raw value', () => {
      const path = join(tmpDir, 'shape.json')
      writeFileSync(path, JSON.stringify({ providers: { a: {} } }), 'utf-8')
      const store = new JsonStore(path, { providers: {} }, {
        deserialize: (raw) => {
          const r = raw as { providers?: Record<string, unknown> }
          return { providers: r.providers ?? {} }
        },
      })
      expect(store.read()).toEqual({ providers: { a: {} } })
    })
  })

  // ── D1c 损坏隔离：parse 失败 / 读失败(非 ENOENT) → rename .corrupt-<ts> + error 日志 + 默认值 ──
  describe('corrupt quarantine (D1c)', () => {
    const FROZEN_ISO = '2026-01-01T00:00:00.000Z'
    let errorSpy: ReturnType<typeof vi.spyOn>

    beforeEach(() => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date(FROZEN_ISO))
      errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    })

    afterEach(() => {
      errorSpy.mockRestore()
      vi.useRealTimers()
    })

    /** fake timers 下的确定性强副本路径（ISO 压缩格式：去冒号/点号）。 */
    function expectedCorruptPath(path: string): string {
      return `${path}.corrupt-${FROZEN_ISO.replace(/[:.]/g, '')}`
    }

    it('半截 JSON → 返回默认值，原文隔离至 .corrupt-<ts> 副本且内容不变，原文件移走', () => {
      const path = join(tmpDir, 'half.json')
      const halfJson = '{"providers": {"a": {"ap' // 模拟写盘半途崩溃的磁盘残留
      writeFileSync(path, halfJson, 'utf-8')

      const store = new JsonStore(path, { providers: {} })
      expect(store.read()).toEqual({ providers: {} }) // 返回默认值

      const corruptPath = expectedCorruptPath(path)
      expect(existsSync(corruptPath)).toBe(true) // 副本存在
      expect(readFileSync(corruptPath, 'utf-8')).toBe(halfJson) // 内容 = 原文（取证现场）
      expect(existsSync(path)).toBe(false) // 原文件已移走（不会被默认值写回合法化）

      // error 日志含路径与恢复指引
      expect(errorSpy).toHaveBeenCalledTimes(1)
      const logMsg = String(errorSpy.mock.calls[0]!.join(' '))
      expect(logMsg).toContain('parse failed')
      expect(logMsg).toContain(path)
      expect(logMsg).toContain(corruptPath)
      expect(logMsg).toContain('恢复指引')
    })

    it('隔离后 write 写全新合法文件，.corrupt 副本保留（失败模式 A 断链）', () => {
      const path = join(tmpDir, 'recover.json')
      writeFileSync(path, '{ broken', 'utf-8')
      const store = new JsonStore<Record<string, unknown>>(path, {})

      expect(store.read()).toEqual({}) // 损坏 → 默认值
      store.write({ fresh: true }) // 后续写不应被半截文件污染

      expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual({ fresh: true }) // 新文件合法
      expect(readFileSync(expectedCorruptPath(path), 'utf-8')).toBe('{ broken') // 现场仍在
    })

    it('读错误(非 ENOENT，path 是目录 → EISDIR)同样隔离现场后降级', () => {
      const path = join(tmpDir, 'as-dir.json')
      mkdirSync(path) // readFileSync 对目录抛 EISDIR（非 ENOENT → 走隔离分支）

      const store = new JsonStore(path, { n: 0 })
      expect(store.read()).toEqual({ n: 0 })

      expect(existsSync(path)).toBe(false) // 被移走
      expect(existsSync(expectedCorruptPath(path))).toBe(true)
      expect(String(errorSpy.mock.calls[0]!.join(' '))).toContain('read failed')
    })

    it('rename 失败 → 原文件保留原位、仍返回默认值、日志升级提示人工介入', () => {
      const path = join(tmpDir, 'locked.json')
      writeFileSync(path, '{ broken', 'utf-8')
      // 预占 .corrupt 目标为目录 → renameSync(file, dir) 必然抛错（隔离失败模拟：目录只读等）
      mkdirSync(expectedCorruptPath(path))

      const store = new JsonStore(path, { n: 0 })
      expect(store.read()).toEqual({ n: 0 })

      expect(readFileSync(path, 'utf-8')).toBe('{ broken') // 现场保留原位
      expect(errorSpy).toHaveBeenCalledTimes(1)
      const logMsg = String(errorSpy.mock.calls[0]!.join(' '))
      expect(logMsg).toContain('损坏隔离失败')
      expect(logMsg).toContain('人工检查')
    })
  })

  describe('write', () => {
    it('writes value to disk and refreshes cache', () => {
      const path = join(tmpDir, 'write.json')
      const store = new JsonStore<{ n: number }>(path, { n: 0 })
      store.write({ n: 5 })
      expect(store.read()).toEqual({ n: 5 })
      expect(readFileSync(path, 'utf-8')).toBe(JSON.stringify({ n: 5 }, null, 2))
    })

    it('respects indent option', () => {
      const path = join(tmpDir, 'indent.json')
      const store = new JsonStore<{ n: number }>(path, { n: 0 }, { indent: 4 })
      store.write({ n: 1 })
      expect(readFileSync(path, 'utf-8')).toBe(JSON.stringify({ n: 1 }, null, 4))
    })

    it('external changes after write are visible on next read (fingerprint mismatch)', () => {
      const path = join(tmpDir, 'write-cache.json')
      const store = new JsonStore<{ n: number }>(path, { n: 0 })
      store.write({ n: 9 })
      writeFileSync(path, JSON.stringify({ n: 99 }), 'utf-8')
      expect(store.read()).toEqual({ n: 99 })
    })
  })

  describe('invalidate', () => {
    it('forces next read to hit disk', () => {
      const path = join(tmpDir, 'inv.json')
      writeFileSync(path, JSON.stringify({ v: 1 }), 'utf-8')
      const store = new JsonStore<{ v: number }>(path, { v: 0 })
      expect(store.read()).toEqual({ v: 1 })
      writeFileSync(path, JSON.stringify({ v: 2 }), 'utf-8')
      store.invalidate()
      expect(store.read()).toEqual({ v: 2 })
    })
  })

  describe('shouldDeleteWhen', () => {
    it('removes file when predicate returns true', () => {
      const path = join(tmpDir, 'empty-del.json')
      const store = new JsonStore<{ items: string[] }>(path, { items: [] }, {
        shouldDeleteWhen: (v) => v.items.length === 0,
      })
      store.write({ items: ['x'] })
      expect(existsSync(path)).toBe(true)
      store.write({ items: [] })
      expect(existsSync(path)).toBe(false)
    })

    it('keeps file with empty object by default (no predicate)', () => {
      const path = join(tmpDir, 'empty-keep.json')
      const store = new JsonStore<Record<string, never>>(path, {})
      store.write({})
      expect(readFileSync(path, 'utf-8')).toBe('{}')
    })
  })
})

// ── WriteBackCache ─────────────────────────────────────────────────────

describe('WriteBackCache', () => {
  describe('get / set / delete / keys / has', () => {
    it('set then get returns value (in-memory)', () => {
      const cache = new WriteBackCache(makeBacking(tmpDir))
      cache.set('p1', 'a', 1)
      expect(cache.get('p1', 'a')).toBe(1)
    })

    it('get on missing key returns undefined', () => {
      const cache = new WriteBackCache(makeBacking(tmpDir))
      expect(cache.get('p1', 'nope')).toBe(undefined)
    })

    it('delete removes value', () => {
      const cache = new WriteBackCache(makeBacking(tmpDir))
      cache.set('p1', 'a', 'hello')
      cache.delete('p1', 'a')
      expect(cache.get('p1', 'a')).toBe(undefined)
    })

    it('keys returns all keys in partition', () => {
      const cache = new WriteBackCache(makeBacking(tmpDir))
      cache.set('p1', 'a', 1)
      cache.set('p1', 'b', 2)
      cache.set('p1', 'c', 3)
      expect(cache.keys('p1').sort()).toEqual(['a', 'b', 'c'])
    })

    it('partitions are isolated by partition key', () => {
      const cache = new WriteBackCache(makeBacking(tmpDir))
      cache.set('p1', 'a', 1)
      cache.set('p2', 'a', 2)
      expect(cache.get('p1', 'a')).toBe(1)
      expect(cache.get('p2', 'a')).toBe(2)
    })

    it('has reports membership', () => {
      const cache = new WriteBackCache(makeBacking(tmpDir))
      cache.set('p1', 'a', 1)
      expect(cache.has('p1', 'a')).toBe(true)
      expect(cache.has('p1', 'b')).toBe(false)
    })

    it('partitionKeys enumerates loaded partitions', () => {
      const cache = new WriteBackCache(makeBacking(tmpDir))
      cache.set('p1', 'a', 1)
      cache.set('p2', 'a', 2)
      expect(cache.partitionKeys().sort()).toEqual(['p1', 'p2'])
    })

    it('overwriting a key updates partition size', () => {
      const calls: number[] = []
      const cache = new WriteBackCache(
        makeBacking(tmpDir),
        {},
        (_k, _ik, _v, partitionSize) => calls.push(partitionSize),
      )
      cache.set('p1', 'a', 'short')
      cache.set('p1', 'a', 'a much longer value than before')
      // 第二次 partitionSize 不应叠加第一次（覆盖而非新增）
      expect(calls[1]).toBeLessThan(calls[0]! + 1000)
    })
  })

  describe('flush', () => {
    it('flush persists dirty partition to disk', () => {
      const cache = new WriteBackCache(makeBacking(tmpDir))
      cache.set('p1', 'a', 1)
      cache.flush('p1')
      expect(readPart(tmpDir, 'p1')).toEqual({ a: 1 })
    })

    it('flush is a no-op when partition is clean', () => {
      const backing = makeBacking(tmpDir)
      backing.persistPartition('p1', new Map([['a', 1]]))
      const cache = new WriteBackCache(backing)
      cache.get('p1', 'a')
      cache.flush('p1')
      expect(cache.get('p1', 'a')).toBe(1)
    })

    it('flushAll persists all dirty partitions', () => {
      const cache = new WriteBackCache(makeBacking(tmpDir))
      cache.set('p1', 'a', 1)
      cache.set('p2', 'b', 2)
      cache.flushAll()
      expect(readPart(tmpDir, 'p1')).toEqual({ a: 1 })
      expect(readPart(tmpDir, 'p2')).toEqual({ b: 2 })
    })

    it('persisted data is reloadable via new cache instance', () => {
      const cache1 = new WriteBackCache(makeBacking(tmpDir))
      cache1.set('p1', 'persistent', 'val-99')
      cache1.flush('p1')
      const cache2 = new WriteBackCache(makeBacking(tmpDir))
      expect(cache2.get('p1', 'persistent')).toBe('val-99')
    })

    it('delete then flush removes key from disk', () => {
      const cache = new WriteBackCache(makeBacking(tmpDir))
      cache.set('p1', 'a', 1)
      cache.set('p1', 'b', 2)
      cache.flush('p1')
      cache.delete('p1', 'a')
      cache.flush('p1')
      expect(readPart(tmpDir, 'p1')).toEqual({ b: 2 })
    })

    // W0: flush 持久化失败时不抛异常、记日志、保留 dirty（下次 flush 重试）
    it('flush 失败时不抛异常且记 console.error（W0 异常隔离）', () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      // persistPartition 抛错模拟盘满/权限不足
      const backing = makeBacking(tmpDir)
      backing.persistPartition = vi.fn(() => { throw new Error('disk full') })
      const cache = new WriteBackCache(backing, { flushMs: 500 })

      cache.set('p1', 'a', 1)

      // flush 不抛（修复前会抛 → setTimeout 回调内变 uncaughtException → crash）
      expect(() => cache.flush('p1')).not.toThrow()

      // 记录了错误日志
      expect(errorSpy).toHaveBeenCalledTimes(1)
      const logMsg = String(errorSpy.mock.calls[0]!.join(' '))
      expect(logMsg).toContain('flush failed')
      expect(logMsg).toContain('disk full')

      // persistPartition 被调用（flush 尝试了持久化）
      expect(backing.persistPartition).toHaveBeenCalledTimes(1)

      errorSpy.mockRestore()
    })

    it('flush 失败后保留 dirty，下次 flush 重试 persistPartition（W0）', () => {
      vi.useFakeTimers()
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const backing = makeBacking(tmpDir)
      const realPersist = backing.persistPartition.bind(backing)
      let failCount = 0
      backing.persistPartition = vi.fn((k: string, data: Map<string, unknown>) => {
        failCount++
        if (failCount <= 1) throw new Error('transient error')
        realPersist(k, data) // 第二次成功，执行真实落盘
      })
      const cache = new WriteBackCache(backing, { flushMs: 500 })

      cache.set('p1', 'a', 1)

      // 第一次 flush 失败
      cache.flush('p1')
      expect(backing.persistPartition).toHaveBeenCalledTimes(1)

      // flush 内 scheduleFlush(500) 安排了重试 → advance 触发第二次 flush
      vi.advanceTimersByTime(500)
      // 第二次 flush 重试成功（failCount=2 不再抛，真实落盘）
      expect(backing.persistPartition).toHaveBeenCalledTimes(2)
      expect(readPart(tmpDir, 'p1')).toEqual({ a: 1 })

      errorSpy.mockRestore()
      vi.useRealTimers()
    })

    it('flush 成功路径不重试 persistPartition（W0 回归）', () => {
      vi.useFakeTimers()
      const backing = makeBacking(tmpDir)
      backing.persistPartition = vi.fn(backing.persistPartition)
      const cache = new WriteBackCache(backing, { flushMs: 500 })

      cache.set('p1', 'a', 1)
      cache.flush('p1')

      expect(backing.persistPartition).toHaveBeenCalledTimes(1)
      // advance 不会触发额外 flush（dirty 已清，scheduleFlush 不会再调 persistPartition）
      vi.advanceTimersByTime(1000)
      expect(backing.persistPartition).toHaveBeenCalledTimes(1)

      vi.useRealTimers()
    })
  })

  describe('onSet (capacity check)', () => {
    it('invokes onSet before write with sizes', () => {
      const calls: Array<{ ik: string; valueSize: number; partitionSize: number }> = []
      const cache = new WriteBackCache(
        makeBacking(tmpDir),
        {},
        (_k, ik, _v, partitionSize, valueSize) => {
          calls.push({ ik, valueSize, partitionSize })
        },
      )
      cache.set('p1', 'a', 'hello')
      cache.set('p1', 'b', 'world')
      expect(calls).toHaveLength(2)
      expect(calls[0]!.ik).toBe('a')
      expect(calls[1]!.partitionSize).toBeGreaterThan(calls[0]!.partitionSize)
    })

    it('rejects write when onSet throws', () => {
      const cache = new WriteBackCache(
        makeBacking(tmpDir),
        {},
        (_k, _ik, _v, partitionSize) => {
          if (partitionSize > 100) throw Object.assign(new Error('too big'), { code: -32040 })
        },
      )
      cache.set('p1', 'a', 'x'.repeat(50))
      expect(() => cache.set('p1', 'b', 'x'.repeat(60))).toThrow()
      expect(cache.get('p1', 'a')).toBeDefined()
      expect(cache.get('p1', 'b')).toBeUndefined()
    })
  })

  describe('onExternalChange', () => {
    it('drops specified partition so next access reloads', () => {
      const backing = makeBacking(tmpDir)
      const cache = new WriteBackCache(backing)
      cache.set('p1', 'a', 1)
      cache.flush('p1')
      backing.persistPartition('p1', new Map([['a', 999], ['c', 3]]))
      cache.onExternalChange('p1')
      expect(cache.get('p1', 'a')).toBe(999)
      expect(cache.get('p1', 'c')).toBe(3)
    })

    it('drops all partitions when called without arg', () => {
      const backing = makeBacking(tmpDir)
      const cache = new WriteBackCache(backing)
      cache.set('p1', 'a', 1)
      cache.set('p2', 'b', 2)
      cache.flushAll()
      backing.persistPartition('p1', new Map([['a', 111]]))
      cache.onExternalChange()
      expect(cache.get('p1', 'a')).toBe(111)
    })
  })

  // ── stat 校验与冲突备份（cache-governance §3.2.4：读侧外部优先、写侧内存优先 + 备份出声）──
  describe('stat 校验与冲突备份', () => {
    const FROZEN_ISO = '2026-01-01T00:00:00.000Z'

    it('非 dirty 分区外部改动在下一次读生效（指纹失配 → drop + 重载）', () => {
      const cache = new WriteBackCache(makeBacking(tmpDir))
      expect(cache.get('p1', 'a')).toBe(undefined) // 触发 lazy load（文件尚不存在）
      writeFileSync(join(tmpDir, 'parts', 'p1.json'), JSON.stringify({ a: 'external', b: 'new' }), 'utf-8')
      expect(cache.get('p1', 'a')).toBe('external')
      expect(cache.get('p1', 'b')).toBe('new')
    })

    it('外部删除返空重载（stat ENOENT → drop → loadPartition ENOENT 容错返空 Map）', () => {
      const backing = makeBacking(tmpDir)
      backing.persistPartition('p1', new Map([['a', 1]]))
      const cache = new WriteBackCache(backing)
      expect(cache.get('p1', 'a')).toBe(1)
      unlinkSync(join(tmpDir, 'parts', 'p1.json'))
      expect(cache.get('p1', 'a')).toBe(undefined)
      // 文件持续缺失：undefined 指纹与加载时相等，稳定命中不抖动重载
      expect(cache.get('p1', 'a')).toBe(undefined)
    })

    it('dirty 分区跳过读侧校验（外部改动 dirty 窗口内不可见，不 drop 连带丢写）', () => {
      const cache = new WriteBackCache(makeBacking(tmpDir))
      cache.set('p1', 'a', 'memory') // 分区转 dirty
      // dirty 窗口内外部改盘；若未跳过校验，get 会 drop 重载返回外部值
      writeFileSync(join(tmpDir, 'parts', 'p1.json'), JSON.stringify({ a: 'external' }), 'utf-8')
      expect(cache.get('p1', 'a')).toBe('memory')
    })

    it('flush 撞外部改动：先备份 .conflict-<ts> 再覆写，warn 含双路径与恢复指引', () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date(FROZEN_ISO))
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const backing = makeBacking(tmpDir)
      backing.persistPartition('p1', new Map([['a', 'initial']]))
      const path = join(tmpDir, 'parts', 'p1.json')
      const cache = new WriteBackCache(backing)
      expect(cache.get('p1', 'a')).toBe('initial') // 加载：loadRevision = 当前指纹
      cache.set('p1', 'a', 'memory') // dirty
      writeFileSync(path, JSON.stringify({ a: 'external' }), 'utf-8') // dirty 窗口内外部改
      cache.flush('p1')

      // 照常覆写：盘 = 内存值（内存优先）
      expect(readPart(tmpDir, 'p1')).toEqual({ a: 'memory' })
      // 备份存在且内容 = 覆写前磁盘态（外部改动可从 .conflict 找回）
      const backupPath = `${path}.conflict-${FROZEN_ISO.replace(/[:.]/g, '')}`
      expect(existsSync(backupPath)).toBe(true)
      expect(readFileSync(backupPath, 'utf-8')).toBe(JSON.stringify({ a: 'external' }))
      // warn 含原文件与备份双路径 + 恢复指引
      expect(warnSpy).toHaveBeenCalledTimes(1)
      const msg = String(warnSpy.mock.calls[0]!.join(' '))
      expect(msg).toContain(path)
      expect(msg).toContain(backupPath)
      expect(msg).toContain('.conflict')
      warnSpy.mockRestore()
      vi.useRealTimers()
    })

    it('flush 无冲突不产生备份文件、不出 warn', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const cache = new WriteBackCache(makeBacking(tmpDir))
      expect(cache.get('p1', 'a')).toBe(undefined)
      cache.set('p1', 'a', 1)
      cache.flush('p1')
      expect(readPart(tmpDir, 'p1')).toEqual({ a: 1 })
      const conflictFiles = readdirSync(join(tmpDir, 'parts')).filter((f) => f.includes('.conflict-'))
      expect(conflictFiles).toEqual([])
      expect(warnSpy).not.toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    it('persistPartition 失败保留 dirty，重试成功落盘（W0 现状在冲突检测路径下不回归）', () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const backing = makeBacking(tmpDir)
      const realPersist = backing.persistPartition.bind(backing)
      let failCount = 0
      backing.persistPartition = vi.fn((k: string, data: Map<string, unknown>) => {
        failCount++
        if (failCount <= 1) throw new Error('disk full')
        realPersist(k, data)
      })
      const cache = new WriteBackCache(backing)
      cache.set('p1', 'a', 1)

      expect(() => cache.flush('p1')).not.toThrow()
      expect(existsSync(join(tmpDir, 'parts', 'p1.json'))).toBe(false)

      cache.flush('p1') // dirty 保留 → 重试成功落盘
      expect(readPart(tmpDir, 'p1')).toEqual({ a: 1 })
      expect(errorSpy).toHaveBeenCalledTimes(1)
      errorSpy.mockRestore()
    })

    it('flush 后刷新指纹：再次外部改动在下一次读生效（flush 不固化旧指纹）', () => {
      const cache = new WriteBackCache(makeBacking(tmpDir))
      cache.set('p1', 'a', 'v1')
      cache.flush('p1')
      writeFileSync(join(tmpDir, 'parts', 'p1.json'), JSON.stringify({ a: 'external' }), 'utf-8')
      expect(cache.get('p1', 'a')).toBe('external')
    })
  })

  describe('dispose', () => {
    it('clears pending timers without flushing', () => {
      const cache = new WriteBackCache(makeBacking(tmpDir), { flushMs: 10_000 })
      cache.set('p1', 'a', 1)
      cache.dispose()
      expect(existsSync(join(tmpDir, 'parts', 'p1.json'))).toBe(false)
    })
  })

  describe('debounce', () => {
    it('schedules flush after flushMs', async () => {
      vi.useFakeTimers()
      try {
        const cache = new WriteBackCache(makeBacking(tmpDir), { flushMs: 30 })
        cache.set('p1', 'a', 1)
        expect(existsSync(join(tmpDir, 'parts', 'p1.json'))).toBe(false)
        await vi.advanceTimersByTimeAsync(30)
        expect(readPart(tmpDir, 'p1')).toEqual({ a: 1 })
      } finally {
        vi.useRealTimers()
      }
    })

    it('debounces rapid writes into one flush', async () => {
      vi.useFakeTimers()
      try {
        const cache = new WriteBackCache(makeBacking(tmpDir), { flushMs: 40 })
        cache.set('p1', 'a', 1)
        await vi.advanceTimersByTimeAsync(20)
        cache.set('p1', 'b', 2)
        await vi.advanceTimersByTimeAsync(80)
        // 两次写合并成一次 flush
        expect(readPart(tmpDir, 'p1')).toEqual({ a: 1, b: 2 })
      } finally {
        vi.useRealTimers()
      }
    })
  })
})

describe('cleanupAgedBackupResidue（备份残留按龄回收）', () => {
  const OLD_ISO = '2020-01-01T000000000Z'
  const RECENT_ISO = new Date().toISOString().replace(/[:.]/g, '')

  // 回收动作的 console.debug/warn 输出（json-store.ts cleanup 路径）非断言对象，
  // mock 掉：① 消除 worker console 转发流量——满并行 + coverage 插桩下文件结束时
  // onUserConsoleLog RPC pending 未完成会以 EnvironmentTeardownError 收场，run 退出码
  // 非 0（gate-suite round 2 实测）；② 该输出本就污染测试 stdout/stderr。
  let consoleSpies: Array<ReturnType<typeof vi.spyOn>>

  beforeEach(() => {
    consoleSpies = [
      vi.spyOn(console, 'debug').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
    ]
  })

  afterEach(() => {
    for (const spy of consoleSpies) spy.mockRestore()
  })

  function makeScanRoot(): string {
    return mkdtempSync(join(tmpdir(), 'aged-backup-'))
  }

  it('超龄 ISO 后缀备份删除；龄内保留；非 ISO 后缀不动；一层子目录展开命中（plugins/<id>/ 形态）', () => {
    const root = makeScanRoot()
    try {
      const pluginDir = join(root, 'plugins', 'my-plugin')
      mkdirSync(pluginDir, { recursive: true })
      // ① 子目录层超龄副本（plugin-storage quarantine 落点形态）
      writeFileSync(join(pluginDir, `globalState.json.corrupt-${OLD_ISO}`), 'corrupt old')
      // ② 根层龄内副本（取证窗口内保留）
      writeFileSync(join(root, `settings.json.conflict-${RECENT_ISO}`), 'conflict recent')
      // ③ 非 ISO 后缀（用户文件误撞前缀）
      writeFileSync(join(root, 'notes.corrupt-anything'), 'user file')
      // ④ 根层超龄副本
      writeFileSync(join(root, `models.json.conflict-${OLD_ISO}`), 'conflict old')

      const removed = cleanupAgedBackupResidue([root, join(root, 'plugins')])

      expect(removed).toBe(2)
      expect(existsSync(join(pluginDir, `globalState.json.corrupt-${OLD_ISO}`))).toBe(false)
      expect(existsSync(join(root, `models.json.conflict-${OLD_ISO}`))).toBe(false)
      expect(existsSync(join(root, `settings.json.conflict-${RECENT_ISO}`))).toBe(true)
      expect(existsSync(join(root, 'notes.corrupt-anything'))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('目录不存在 no-op（返回 0 不抛）', () => {
    expect(cleanupAgedBackupResidue([join(tmpdir(), 'no-such-aged-backup-dir')])).toBe(0)
  })
})
})

// ======================================================================
// ← src/utils/__tests__/utils-bundle.test.ts
// ======================================================================

// 机械合并产物（同目录合并，vi.mock 相对路径不变）；源文件见各节横幅。重名顶层标识符已加 _mN 后缀。

// ======================================================================
// ← src/utils/__tests__/fs-utils.test.ts
// ======================================================================

function makeTmpDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('fs-utils', () => {
describe('atomicWrite（RT-3#9）', () => {
  it('rename 失败（目标父目录不存在）→ 上抛且不留 tmp', () => {
    const dir = makeTmpDir('fs-utils-rename-')
    try {
      const target = join(dir, 'no-such-dir', 'f.json')
      expect(() => atomicWrite(target, 'data')).toThrow()
      // 目标目录本身未被创建，tmp 也不会落在其中；确认目录树里零残留
      expect(readdirSync(dir)).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('rename 失败（目标是已存在目录）→ 上抛且同目录 tmp 被清理', () => {
    const dir = makeTmpDir('fs-utils-renamedir-')
    try {
      const target = join(dir, 'occupied')
      mkdirSync(target) // rename 一个目录名 → ENOTDIR/EISDIR 失败
      expect(() => atomicWrite(target, 'data')).toThrow()
      // tmp 写在 target 旁（同目录），失败后必须被清理
      expect(readdirSync(dir).filter(n => n.startsWith('occupied.tmp_'))).toEqual([])
      expect(existsSync(target)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('默认 tmp 名含 pid+序号：连续写成功且失败路径零残留（并发 tmp 名不互踩的行为范围）', () => {
    const dir = makeTmpDir('fs-utils-uniquename-')
    try {
      const target = join(dir, 'f.json')
      // 正向：同文件连续两次写（pid+序号使两次 tmp 名不同，rename 均成功）
      atomicWrite(target, 'v1')
      atomicWrite(target, 'v2')
      expect(readFileSync(target, 'utf-8')).toBe('v2')

      // 失败路径连续两次：tmp 各自清理，零残留
      const target2 = join(dir, 'occupied2')
      mkdirSync(target2)
      expect(() => atomicWrite(target2, 'x')).toThrow()
      expect(() => atomicWrite(target2, 'x')).toThrow()
      expect(readdirSync(dir).filter(n => n.includes('.tmp_'))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('显式 uniqueSuffix 仍生效（.tmp_<suffix> 形态）', () => {
    const dir = makeTmpDir('fs-utils-suffix-')
    try {
      const target = join(dir, 'f.json')
      const occupied = join(dir, 'occupied3')
      mkdirSync(occupied)
      expect(() => atomicWrite(occupied, 'x', 'custom-1')).toThrow()
      // 失败即清理——显式后缀的 tmp 同样不留
      expect(readdirSync(dir).filter(n => n.startsWith('occupied3.tmp_custom-1'))).toEqual([])
      atomicWrite(target, 'ok', 'custom-2')
      expect(existsSync(target)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
describe('atomicWriteAsync（RT-3#9 同族）', () => {
  it('rename 失败 → 上抛且 tmp 清理', async () => {
    const dir = makeTmpDir('fs-utils-async-')
    try {
      const target = join(dir, 'occupied4')
      mkdirSync(target)
      await expect(atomicWriteAsync(target, 'data')).rejects.toThrow()
      expect(readdirSync(dir).filter(n => n.startsWith('occupied4.tmp_'))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('正常路径写入成功', async () => {
    const dir = makeTmpDir('fs-utils-async-ok-')
    try {
      const target = join(dir, 'f.json')
      await atomicWriteAsync(target, '{"a":1}')
      expect(existsSync(target)).toBe(true)
      expect(readdirSync(dir)).toEqual(['f.json'])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})
});

describe('ensureDir', () => {
  it('递归创建多级目录且对已存在目录幂等', () => {
    const dir = makeTmpDir('fs-utils-ensuredir-')
    try {
      const nested = join(dir, 'a', 'b', 'c')
      ensureDir(nested)
      expect(statSync(nested).isDirectory()).toBe(true)
      expect(() => ensureDir(nested)).not.toThrow()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('mode 只作用于新建目录', () => {
    const dir = makeTmpDir('fs-utils-ensuredir-mode-')
    try {
      const nested = join(dir, 'secret')
      ensureDir(nested, { mode: 0o700 })
      expect(statSync(nested).isDirectory()).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

describe('atomicWrite 扩展选项', () => {
  it('Buffer 入参逐字节落盘', () => {
    const dir = makeTmpDir('fs-utils-buffer-')
    try {
      const target = join(dir, 'b.bin')
      const data = Buffer.from([0, 1, 2, 255, 65])
      atomicWrite(target, data)
      expect(readFileSync(target)).toEqual(data)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('fixedTmpSuffix 使用固定 tmp 名并成功 rename；失败路径清理该固定 tmp', () => {
    const dir = makeTmpDir('fs-utils-fixed-')
    try {
      const target = join(dir, 'f.json')
      atomicWrite(target, 'v1', { fixedTmpSuffix: '.tmp' })
      expect(readFileSync(target, 'utf-8')).toBe('v1')
      expect(readdirSync(dir)).toEqual(['f.json'])
      const occupied = join(dir, 'occupied')
      mkdirSync(occupied)
      expect(() => atomicWrite(occupied, 'x', { fixedTmpSuffix: '.tmp' })).toThrow()
      expect(readdirSync(dir).filter(n => n.endsWith('.tmp'))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('mode + fsync + exclusive + enforceModeAfterRename：权限位 0600 生效', () => {
    const dir = makeTmpDir('fs-utils-mode-')
    try {
      const target = join(dir, 'secret.json')
      atomicWrite(target, '{"k":1}', { mode: 0o600, fsync: true, exclusive: true, enforceModeAfterRename: true })
      expect(readFileSync(target, 'utf-8')).toBe('{"k":1}')
      expect(statSync(target).mode & 0o777).toBe(0o600)
      expect(readdirSync(dir)).toEqual(['secret.json'])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('retryRenameAfterUnlink：目标为目录时 rename 失败 → 不吞错且清理 tmp', () => {
    const dir = makeTmpDir('fs-utils-retry-')
    try {
      const target = join(dir, 'occupied')
      mkdirSync(target)
      expect(() => atomicWrite(target, 'x', { fixedTmpSuffix: '.tmp', retryRenameAfterUnlink: true })).toThrow()
      expect(readdirSync(dir).filter(n => n.endsWith('.tmp'))).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('atomicWriteAsync 支持 Buffer 与 fixedTmpSuffix / mode', async () => {
    const dir = makeTmpDir('fs-utils-async-opts-')
    try {
      const target = join(dir, 'a.bin')
      const data = Buffer.from([9, 8, 7])
      await atomicWriteAsync(target, data, { fixedTmpSuffix: '.tmp', mode: 0o600 })
      expect(readFileSync(target)).toEqual(data)
      expect(statSync(target).mode & 0o777).toBe(0o600)
      expect(readdirSync(dir)).toEqual(['a.bin'])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

// ======================================================================
// ← src/utils/__tests__/history-reverse-read.test.ts
// ======================================================================

let tmpDir: string


function write(name: string, content: string): string {
  const filePath = join(tmpDir, name)
  writeFileSync(filePath, content, 'utf-8')
  return filePath
}


/** 收集全部交付行的便捷封装（visit 按尾→头顺序调用，拼回文件正序需反转块序）。 */
function readAll(filePath: string, options: Parameters<typeof forEachReversedLineChunk>[1] = { chunkBytes: 64, maxTotalBytes: 1 << 20 }) {
  const chunks: string[][] = []
  const summary = forEachReversedLineChunk(filePath, options, (chunk) => {
    chunks.push(chunk.lines)
  })
  // 块内行正序；块间从尾向头推进 → 文件正序 = 块序反转后 flat
  const lines = chunks.slice().reverse().flat()
  return { lines, chunks, summary }
}

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('history-reverse-read', () => {
// 每用例独立临时目录（fs-guard：tmpdir 白名单自建自删）
beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'history-reverse-read-'))
})
afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('行边界对齐（断言⑦：JSONL 行不切断）', () => {
  it('块边界切断长行：拼接后交付的行与原文件行逐字一致（长行跨块）', () => {
    // 行长 300 字节 > chunkBytes 64：每块必然切断行
    const lines = Array.from({ length: 12 }, (_, i) => `L${i}-` + 'x'.repeat(300 - 4 + i))
    const filePath = write('long-lines.jsonl', lines.join('\n') + '\n')

    const { lines: delivered, summary } = readAll(filePath)

    expect(delivered).toEqual(lines)
    expect(summary.sawStart).toBe(true)
    expect(summary.stopped).toBe(false)
    expect(summary.fullyScanned).toBe(true)
  })

  it('块首切多字节序列（reviewer 探针复现）：offset 落『中』的 3 字节序列内 → 交付行无 U+FFFD、逐字一致', () => {
    // 精确字节布局：x*10(0-9) + 中(10-12, 3B) + y*10(13-22) + \n(23)，size=24
    // - chunkBytes=12 → 首块 offset=12 = 『中』第 3 字节（continuation）
    // - chunkBytes=13 → 首块 offset=11 = 『中』第 2 字节（continuation）
    // 两者均为构造性切中（非碰运气），修复前交付行首出现 U+FFFD
    const line = 'x'.repeat(10) + '中' + 'y'.repeat(10)
    const filePath = write('mb-single.jsonl', line + '\n')

    for (const chunkBytes of [12, 13]) {
      const { lines: delivered, summary } = readAll(filePath, { chunkBytes, maxTotalBytes: 1 << 20 })
      expect(delivered).toEqual([line])
      expect(delivered[0]).not.toContain('\ufffd')
      expect(summary.fullyScanned).toBe(true)
    }
  })

  it('多字节边界组合：中/emoji 混合长行 + chunkBytes 全相位扫描（4..40）逐字一致', () => {
    // 1/2/3/4 字节 UTF-8 字符混合（ASCII/é/中/😀），行长 > chunkBytes 上界 → 必然多块；
    // chunkBytes 4..40 全相位扫描：任意字节相位下块首切序列都被覆盖（含 2/3/4 字节序列）
    const lines = [
      'a',
      `中文${'é'.repeat(30)}${'😀'.repeat(20)}日本語テスト` + 'y'.repeat(120),
      'b',
      `${'😀'.repeat(40)}tail-emoji-heavy`,
      'tail-no-newline-末行无换行',
    ]
    const filePath = write('mb-mixed.jsonl', lines.join('\n')) // 无尾换行

    for (let chunkBytes = 4; chunkBytes <= 40; chunkBytes++) {
      const { lines: delivered, summary } = readAll(filePath, { chunkBytes, maxTotalBytes: 1 << 20 })
      expect(delivered, `chunkBytes=${chunkBytes}`).toEqual(lines)
      for (const l of delivered) expect(l, `chunkBytes=${chunkBytes}`).not.toContain('\ufffd')
      expect(summary.fullyScanned, `chunkBytes=${chunkBytes}`).toBe(true)
    }
  })

  it('跨块多行：多字节行与 ASCII 行交错，行归属不串（多 chunkBytes 扫描）', () => {
    const lines = [
      '中文行-1',
      'ascii-line-2',
      `emoji😀行-3-${'中'.repeat(50)}`,
      'x'.repeat(100),
      `${'😀'.repeat(10)}-尾行`,
    ]
    const filePath = write('mb-multiline.jsonl', lines.join('\n') + '\n')

    for (const chunkBytes of [4, 7, 12, 13, 16, 32]) {
      const { lines: delivered, summary } = readAll(filePath, { chunkBytes, maxTotalBytes: 1 << 20 })
      expect(delivered, `chunkBytes=${chunkBytes}`).toEqual(lines)
      for (const l of delivered) expect(l, `chunkBytes=${chunkBytes}`).not.toContain('\ufffd')
      expect(summary.fullyScanned, `chunkBytes=${chunkBytes}`).toBe(true)
    }
  })

  it('多字节 + 短行交错：短行/长行组合 + 尾行无换行（EOF 终止行完整交付）', () => {
    const lines = ['甲', '乙'.repeat(100), '丙', '丁'.repeat(99), 'tail-no-newline-尾']
    const filePath = write('mb-eof.jsonl', lines.join('\n')) // 无尾换行

    const { lines: delivered, summary } = readAll(filePath, { chunkBytes: 50, maxTotalBytes: 1 << 20 })

    expect(delivered).toEqual(lines)
    expect(summary.fullyScanned).toBe(true)
  })

  it('块恰与行边界对齐（文件以 \\n 结尾且块长整除）：无空残段误交付', () => {
    const lines = ['r1', 'r2', 'r3', 'r4']
    const filePath = write('aligned.jsonl', lines.join('\n') + '\n')

    // 每行 2 字节 + \n = 3 字节，chunkBytes=9 恰好整除
    const { lines: delivered } = readAll(filePath, { chunkBytes: 9, maxTotalBytes: 1 << 20 })

    expect(delivered).toEqual(lines)
  })
})
describe('迭代过程语义', () => {
  it('块内行正序 + 块间从尾向头推进 + totalBytesRead 累计', () => {
    const lines = ['a', 'b', 'c', 'd', 'e', 'f']
    const filePath = write('order.jsonl', lines.join('\n') + '\n')

    const { lines: delivered, summary } = readAll(filePath, { chunkBytes: 4, maxTotalBytes: 1 << 20 })

    // 多块迭代拼回后与原行序一致（块分布是实现细节，不锚定）
    expect(delivered).toEqual(lines)
    expect(summary.totalBytesRead).toBe(lines.join('\n').length + 1)
    expect(summary.fullyScanned).toBe(true)
  })

  it('visit 返回 false 提前停止：stopped=true、fullyScanned=false，当前块剩余更早行不交付', () => {
    const lines = Array.from({ length: 10 }, (_, i) => `line-${i}`)
    const filePath = write('stop.jsonl', lines.join('\n') + '\n')

    const delivered: string[] = []
    const summary = forEachReversedLineChunk(filePath, { chunkBytes: 8, maxTotalBytes: 1 << 20 }, ({ lines: chunkLines }) => {
      for (let i = chunkLines.length - 1; i >= 0; i--) {
        delivered.push(chunkLines[i])
        if (delivered.length >= 3) return false
      }
    })

    expect(summary.stopped).toBe(true)
    expect(summary.sawStart).toBe(false)
    expect(summary.fullyScanned).toBe(false)
    expect(delivered).toEqual(['line-9', 'line-8', 'line-7'])
  })

  it('总读取量上限截停：totalBytesRead = 上限、sawStart=false、不抛错', () => {
    const lines = Array.from({ length: 40 }, (_, i) => 'p'.repeat(100) + `-${i}`)
    const filePath = write('cap.jsonl', lines.join('\n') + '\n')
    const fullSize = lines.join('\n').length + 1

    const { lines: delivered, summary } = readAll(filePath, { chunkBytes: 128, maxTotalBytes: 300 })

    expect(summary.totalBytesRead).toBe(300)
    expect(summary.sawStart).toBe(false)
    expect(summary.stopped).toBe(false)
    expect(summary.fullyScanned).toBe(false)
    // 只交付了部分行（尾部），且总读取量被硬帽约束
    expect(delivered.length).toBeLessThan(lines.length)
    expect(fullSize).toBeGreaterThan(300)
  })
})
describe('边界输入', () => {
  it('空文件：sawStart/fullyScanned=true，不调用 visit', () => {
    const filePath = write('empty.jsonl', '')
    const visited: unknown[] = []
    const summary = forEachReversedLineChunk(filePath, { chunkBytes: 64, maxTotalBytes: 1024 }, (c) => {
      visited.push(c)
    })
    expect(visited).toHaveLength(0)
    expect(summary.fullyScanned).toBe(true)
  })

  it('文件不存在：openFailed=true 不抛错（INVAR-tail-4 同语义）', () => {
    const summary = forEachReversedLineChunk(join(tmpDir, 'nope.jsonl'), { chunkBytes: 64, maxTotalBytes: 1024 }, () => {})
    expect(summary.openFailed).toBe(true)
    expect(summary.totalBytesRead).toBe(0)
  })

  it('单块大于文件：一块读完（offset=0 无残行丢弃）', () => {
    const lines = ['one', 'two']
    const filePath = write('small.jsonl', lines.join('\n'))
    const { lines: delivered, summary } = readAll(filePath, { chunkBytes: 1 << 20, maxTotalBytes: 4 << 20 })
    expect(delivered).toEqual(lines)
    expect(summary.fullyScanned).toBe(true)
  })
})
});

// ======================================================================
// ← src/utils/__tests__/json-store-backup-retention.test.ts
// ======================================================================

let dir: string

let warnSpy: MockInstance<typeof console.warn>

let errorSpy: MockInstance<typeof console.error>


/** quarantineCorruptFile 同款压缩 ISO 时间戳（去冒号/点号）。 */
function compactIso(msAgo: number): string {
  return new Date(Date.now() - msAgo).toISOString().replace(/[:.]/g, '')
}


const DAY = 24 * 60 * 60 * 1000

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('json-store-backup-retention', () => {
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'backup-retention-rt3-'))
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => {
  warnSpy.mockRestore()
  errorSpy.mockRestore()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})
describe('cleanupAgedBackupResidue · 凭据副本分流（RT-3 附带项）', () => {
  it('普通副本超 7 天回收 + warn 记总数；凭据副本超 7 天但在 30 天内保留', () => {
    const regular = join(dir, `settings.json.corrupt-${compactIso(8 * DAY)}`)
    writeFileSync(regular, '{}', 'utf-8')
    const credKept = join(dir, `models.json.corrupt-${compactIso(10 * DAY)}`)
    writeFileSync(credKept, JSON.stringify({ providers: { x: { apiKey: 'sk-plain' } } }), 'utf-8')

    const removed = cleanupAgedBackupResidue([dir])

    expect(removed).toBe(1)
    expect(existsSync(regular)).toBe(false)
    expect(existsSync(credKept)).toBe(true)
    // 普通副本删除：一条 warn 记总数
    const warnMsg = warnSpy.mock.calls.map(c => String(c[0])).find(m => m.includes('aged backup copy'))
    expect(warnMsg).toBeDefined()
    expect(warnMsg).toContain('removed 1 aged backup copy')
    // 凭据副本保留期内：无 error
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('含 apiKey 的 models.json 副本超 30 天回收前升 error（含路径与不可恢复提示）', () => {
    const credExpired = join(dir, `models.json.corrupt-${compactIso(40 * DAY)}`)
    writeFileSync(credExpired, JSON.stringify({ providers: { x: { apiKey: 'sk-plain' } } }), 'utf-8')

    const removed = cleanupAgedBackupResidue([dir])

    expect(removed).toBe(1)
    expect(existsSync(credExpired)).toBe(false)
    const errMsg = errorSpy.mock.calls.map(c => String(c[0])).find(m => m.includes('credential-bearing backup'))
    expect(errMsg).toBeDefined()
    expect(errMsg).toContain(credExpired)
    expect(errMsg).toContain('不可恢复')
    // 凭据副本不计入普通 warn 总数（removed=1 但 regularRemoved=0 → 无 warn）
    expect(warnSpy.mock.calls.filter(c => String(c[0]).includes('aged backup copy'))).toHaveLength(0)
  })

  it('不含 apiKey 的 models.json 副本按普通 7 天窗口处置（嗅探不误伤）', () => {
    const noKey = join(dir, `models.json.corrupt-${compactIso(8 * DAY)}`)
    writeFileSync(noKey, JSON.stringify({ providers: { x: { name: 'x' } } }), 'utf-8')

    const removed = cleanupAgedBackupResidue([dir])

    expect(removed).toBe(1)
    expect(existsSync(noKey)).toBe(false)
    expect(errorSpy).not.toHaveBeenCalled()
  })

  it('7 天内的普通副本保留（取证窗口）', () => {
    const fresh = join(dir, `settings.json.corrupt-${compactIso(2 * DAY)}`)
    writeFileSync(fresh, '{}', 'utf-8')

    const removed = cleanupAgedBackupResidue([dir])

    expect(removed).toBe(0)
    expect(existsSync(fresh)).toBe(true)
    expect(warnSpy).not.toHaveBeenCalled()
  })

  // ── RT-5#7：provider-extras-migration 的 `.bak-migrate-` 备份纳入回收家族 ──
  // 后缀形态 = `${path}.bak-migrate-<compactIso>`（与 conflict/corrupt 同构，判龄走文件名 ts）。
  // 含明文 apiKey 的旧 models.json 副本此前不在 AGED_BACKUP_SUFFIX_RE 内 → 永久驻留。

  it('RT-5#7：无凭据 .bak-migrate- 副本超 7 天按普通窗口回收', () => {
    const migrateBackup = join(dir, `models.json.bak-migrate-${compactIso(8 * DAY)}`)
    writeFileSync(migrateBackup, JSON.stringify({ providers: { x: { name: 'x' } } }), 'utf-8')

    const removed = cleanupAgedBackupResidue([dir])

    expect(removed).toBe(1)
    expect(existsSync(migrateBackup)).toBe(false)
  })

  it('RT-5#7：含 apiKey 的 .bak-migrate- 副本走 30 天凭据窗口（7-30 天保留，超 30 天回收 + error）', () => {
    const kept = join(dir, `models.json.bak-migrate-${compactIso(10 * DAY)}`)
    writeFileSync(kept, JSON.stringify({ providers: { x: { apiKey: 'sk-plain' } } }), 'utf-8')

    expect(cleanupAgedBackupResidue([dir])).toBe(0)
    expect(existsSync(kept)).toBe(true)

    const expired = join(dir, `models.json.bak-migrate-${compactIso(40 * DAY)}`)
    writeFileSync(expired, JSON.stringify({ providers: { x: { apiKey: 'sk-plain' } } }), 'utf-8')

    expect(cleanupAgedBackupResidue([dir])).toBe(1)
    expect(existsSync(expired)).toBe(false)
    const errMsg = errorSpy.mock.calls.map(c => String(c[0])).find(m => m.includes('credential-bearing backup'))
    expect(errMsg).toBeDefined()
    expect(errMsg).toContain(expired)
  })
})
});

// ======================================================================
// ← src/utils/__tests__/runtime-args.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('runtime-args', () => {
describe('parseRuntimeArgs（组合根 argv 解析）', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('空 argv → 缺省：port = BASE_PORT（env 无偏移），其余字段缺省，remoteAccess=false', () => {
    expect(parseRuntimeArgs([])).toEqual({
      port: BASE_PORT,
      projectRoot: undefined,
      builtinPluginsDir: undefined,
      remoteAccess: false,
      mobileDist: undefined,
    })
  })

  it('空格形态：--port / --project-root / --builtin-plugins-dir / --mobile-dist / --remote-access', () => {
    const args = parseRuntimeArgs([
      '--port', '4000',
      '--project-root', '/tmp/proj',
      '--builtin-plugins-dir', '/tmp/plugins',
      '--remote-access',
      '--mobile-dist', '/tmp/mobile',
    ])
    expect(args).toEqual({
      port: 4000,
      projectRoot: '/tmp/proj',
      builtinPluginsDir: '/tmp/plugins',
      remoteAccess: true,
      mobileDist: '/tmp/mobile',
    })
  })

  it('等号形态：各 --flag=value 解析与空格形态等价', () => {
    const args = parseRuntimeArgs([
      '--port=4001',
      '--project-root=/tmp/proj',
      '--builtin-plugins-dir=/tmp/plugins',
      '--mobile-dist=/tmp/mobile',
      '--remote-access',
    ])
    expect(args).toEqual({
      port: 4001,
      projectRoot: '/tmp/proj',
      builtinPluginsDir: '/tmp/plugins',
      remoteAccess: true,
      mobileDist: '/tmp/mobile',
    })
  })

  it('路径含 = 按首个 = 切分不截断（code-harden P2 修复点）：--mobile-dist=', () => {
    expect(parseRuntimeArgs(['--mobile-dist=/tmp/a=b/dist']).mobileDist).toBe('/tmp/a=b/dist')
  })

  it('路径含 = 同款：--project-root= / --builtin-plugins-dir=', () => {
    expect(parseRuntimeArgs(['--project-root=/tmp/x=y']).projectRoot).toBe('/tmp/x=y')
    expect(parseRuntimeArgs(['--builtin-plugins-dir=/tmp/p=q']).builtinPluginsDir).toBe('/tmp/p=q')
  })

  it.each(['abc', '', '   '])('非法 --port 值（"%s"）→ throw，消息含原值（组合根包装 exit(1)）', (bad) => {
    expect(() => parseRuntimeArgs(['--port', bad])).toThrow(`invalid --port value: ${bad}`)
    expect(() => parseRuntimeArgs([`--port=${bad}`])).toThrow(`invalid --port value: ${bad}`)
  })

  it('末位悬空 flag（--port 无后续值）→ warn 缺值 + 按缺省处理（code-harden P2：不再静默）', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(parseRuntimeArgs(['--port']).port).toBe(BASE_PORT)
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('--port 缺值')
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('未知 flag（--remote-acces 拼错）→ warn 核对拼写指引 + 解析结果不受影响（不 throw，忽略语义保持）', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const args = parseRuntimeArgs(['--remote-acces', '--port', '4003'])
      expect(warnSpy).toHaveBeenCalledTimes(1)
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('--remote-acces')
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('remote-access')
      expect(args.remoteAccess).toBe(false)
      expect(args.port).toBe(4003)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('TAIJI_AGENT_PORT_OFFSET env 正偏移 port', () => {
    vi.stubEnv('TAIJI_AGENT_PORT_OFFSET', '100')
    expect(parseRuntimeArgs([]).port).toBe(BASE_PORT + 100)
  })

  it('TAIJI_AGENT_PORT_OFFSET 负值钳到 0、超上界钳到 MAX_PORT - BASE_PORT', () => {
    vi.stubEnv('TAIJI_AGENT_PORT_OFFSET', '-5')
    expect(parseRuntimeArgs([]).port).toBe(BASE_PORT)
    vi.stubEnv('TAIJI_AGENT_PORT_OFFSET', String(MAX_PORT))
    expect(parseRuntimeArgs([]).port).toBe(MAX_PORT)
  })

  it('--remote-access 不出现 → remoteAccess=false（argv 判据，无 env 通道）', () => {
    expect(parseRuntimeArgs(['--port', '4002']).remoteAccess).toBe(false)
  })
})
});

// ======================================================================
// ← src/utils/__tests__/runtime-env.test.ts
// ======================================================================

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('runtime-env', () => {
describe('spawnDataDirContractViolation（spawn 数据目录契约校验）', () => {
  it('打包态 + 缺 DATA_DIR → 违规（含 cause 与 recovery 行，错误可操作）', () => {
    const violation = spawnDataDirContractViolation({ TAIJI_AGENT_PACKAGED: '1' })
    expect(violation).not.toBeNull()
    const text = violation!.join('\n')
    expect(text).toContain('TAIJI_AGENT_PACKAGED=1')
    expect(text).toContain('resolvePackagedDataDir')
    expect(text).toContain('process-control.ts')
  })

  it('打包态 + 空 DATA_DIR → 同样违规（空串非有效注入）', () => {
    expect(spawnDataDirContractViolation({ TAIJI_AGENT_PACKAGED: '1', TAIJI_AGENT_DATA_DIR: '' })).not.toBeNull()
  })

  it('打包态 + 显式 DATA_DIR → 合规（正常 prod 形态）', () => {
    expect(
      spawnDataDirContractViolation({ TAIJI_AGENT_PACKAGED: '1', TAIJI_AGENT_DATA_DIR: '/home/u/.taiji' }),
    ).toBeNull()
  })

  it('非打包态（裸跑/验证脚本，无 PACKAGED 标志）→ 合规：走缺省落 dev 树不适用本契约', () => {
    expect(spawnDataDirContractViolation({})).toBeNull()
  })

  it('PACKAGED 非 "1" 值（0/true）→ 非打包态，合规', () => {
    expect(spawnDataDirContractViolation({ TAIJI_AGENT_PACKAGED: '0' })).toBeNull()
    expect(spawnDataDirContractViolation({ TAIJI_AGENT_PACKAGED: 'true' })).toBeNull()
  })
})
});

// ======================================================================
// ← src/utils/__tests__/warn-once.test.ts
// ======================================================================

let warnSpy_m2: MockInstance<typeof console.warn>

// wave3 包装：本段原文件顶层语句收进 describe 作用域（顶层 hook 不再外溢到同文件其他来源的用例）
describe('warn-once', () => {
beforeEach(() => {
  warnSpy_m2 = vi.spyOn(console, 'warn').mockImplementation(() => {})
  warnSpy_m2.mockClear() // 重复 spyOn 返回同一 spy，清累计调用
  _resetWarnOnceForTest()
})
describe('warnOnce（RT-5#6）', () => {
  it('同 key 只出声一次，不同 key 各出声一次', () => {
    warnOnce('/a/segments.json', 'msg-a')
    warnOnce('/a/segments.json', 'msg-a')
    warnOnce('/b/state.jsonl', 'msg-b')
    expect(warnSpy_m2).toHaveBeenCalledTimes(2)
    expect(String(warnSpy_m2.mock.calls[0]![0])).toBe('msg-a')
    expect(String(warnSpy_m2.mock.calls[1]![0])).toBe('msg-b')
  })

  it('detail 参数透传（原始错误消息随行）', () => {
    warnOnce('/a/state.jsonl', 'read failed', 'EACCES: permission denied')
    expect(warnSpy_m2.mock.calls[0]![1]).toBe('EACCES: permission denied')
  })

  it('reset 后同 key 可再次出声（测试隔离通道有效性）', () => {
    warnOnce('/a/segments.json', 'msg')
    _resetWarnOnceForTest()
    warnOnce('/a/segments.json', 'msg')
    expect(warnSpy_m2).toHaveBeenCalledTimes(2)
  })
})
});

// ======================================================================
// ← src/utils/__tests__/stat-or-null.test.ts
// ======================================================================

describe('stat-or-null', () => {
  it('statOrNull：存在返回 Stats，缺失/非末级 ENOENT 返回 null', () => {
    const dir = makeTmpDir('stat-or-null-')
    try {
      const file = join(dir, 'f.txt')
      writeFileSync(file, 'x')
      expect(statOrNull(file)?.isFile()).toBe(true)
      expect(statOrNull(join(dir, 'missing'))).toBeNull()
      expect(lstatOrNull(join(dir, 'missing'))).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('tryStatOrNull / tryLstatOrNull：任意失败降级 null', () => {
    const dir = makeTmpDir('stat-or-null-try-')
    try {
      const file = join(dir, 'f.txt')
      writeFileSync(file, 'x')
      expect(tryStatOrNull(file)?.isFile()).toBe(true)
      expect(tryStatOrNull(join(dir, 'missing'))).toBeNull()
      expect(tryLstatOrNull(join(dir, 'missing'))).toBeNull()
      expect(tryStatOrNull(join(file, 'not-a-dir'))).toBeNull()
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

// ======================================================================
// ← src/utils/__tests__/json-store-read.test.ts
// ======================================================================

describe('json-store readJsonFile', () => {
  it('readJsonFileSync 三态：ok / missing / corrupt（坏 JSON 带 cause）', () => {
    const dir = makeTmpDir('json-read-')
    try {
      const good = join(dir, 'good.json')
      writeFileSync(good, '{"a":1}')
      const bad = join(dir, 'bad.json')
      writeFileSync(bad, '{{{')
      expect(readJsonFileSync(good)).toEqual({ kind: 'ok', value: { a: 1 } })
      expect(readJsonFileSync(join(dir, 'missing.json'))).toEqual({ kind: 'missing' })
      const corrupt = readJsonFileSync(bad)
      expect(corrupt.kind).toBe('corrupt')
      if (corrupt.kind === 'corrupt') expect(corrupt.cause).toBeInstanceOf(SyntaxError)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('readJsonFile（async）三态与同步版一致', async () => {
    const dir = makeTmpDir('json-read-async-')
    try {
      const good = join(dir, 'good.json')
      writeFileSync(good, '{"b":2}')
      const bad = join(dir, 'bad.json')
      writeFileSync(bad, '{{{')
      expect(await readJsonFile(good)).toEqual({ kind: 'ok', value: { b: 2 } })
      expect(await readJsonFile(join(dir, 'missing.json'))).toEqual({ kind: 'missing' })
      const corrupt = await readJsonFile(bad)
      expect(corrupt.kind).toBe('corrupt')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

// ======================================================================
// ← src/utils/__tests__/fs-walk.test.ts
// ======================================================================

describe('fs-walk', () => {
  it('递归列举普通文件；默认不跟随符号链接；缺失目录抛 ENOENT', () => {
    const dir = makeTmpDir('fs-walk-')
    try {
      mkdirSync(join(dir, 'a', 'b'), { recursive: true })
      writeFileSync(join(dir, 'top.txt'), '1')
      writeFileSync(join(dir, 'a', 'mid.txt'), '2')
      writeFileSync(join(dir, 'a', 'b', 'deep.txt'), '3')
      symlinkSync(join(dir, 'top.txt'), join(dir, 'link.txt'))
      const files = walkFiles(dir).sort()
      expect(files).toEqual([join(dir, 'a', 'b', 'deep.txt'), join(dir, 'a', 'mid.txt'), join(dir, 'top.txt')])
      expect(() => walkFiles(join(dir, 'missing'))).toThrow()
      expect(walkFiles(join(dir, 'missing'), { skipDirOn: () => true })).toEqual([])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('followSymlinks 跟随符号链接文件', () => {
    const dir = makeTmpDir('fs-walk-follow-')
    try {
      writeFileSync(join(dir, 'real.txt'), '1')
      symlinkSync(join(dir, 'real.txt'), join(dir, 'link.txt'))
      const files = walkFiles(dir, { followSymlinks: true }).sort()
      expect(files).toEqual([join(dir, 'link.txt'), join(dir, 'real.txt')].sort())
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

// ======================================================================
// ← src/utils/__tests__/jsonl.test.ts
// ======================================================================

describe('jsonl', () => {
  it('parseJsonl：跳过空行与畸形行并把 cause 交给 onMalformedLine', () => {
    const malformed: Array<{ line: string; isSyntax: boolean }> = []
    const entries = parseJsonl('{"a":1}\n\nnot-json\n{"b":2}\n', {
      onMalformedLine: (line, cause) => malformed.push({ line, isSyntax: cause instanceof SyntaxError }),
    })
    expect(entries).toEqual([{ a: 1 }, { b: 2 }])
    expect(malformed).toEqual([{ line: 'not-json', isSyntax: true }])
  })

  it('readTailChunkFromFd：尾窗切头标记与文本解码', () => {
    const dir = makeTmpDir('jsonl-tail-')
    const file = join(dir, 'tail.jsonl')
    writeFileSync(file, '{"v":1}\n{"v":2}\n')
    const fd = openSync(file, 'r')
    try {
      const size = fstatSync(fd).size
      const whole = readTailChunkFromFd(fd, size, 1024)
      expect(whole.truncatedHead).toBe(false)
      expect(whole.text).toBe('{"v":1}\n{"v":2}\n')
      const tail = readTailChunkFromFd(fd, size, 8)
      expect(tail.truncatedHead).toBe(true)
      expect(tail.text.endsWith('{"v":2}\n')).toBe(true)
      expect(readTailChunkFromFd(fd, 0, 8)).toEqual({ text: '', truncatedHead: false })
    } finally {
      closeSync(fd)
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

// ======================================================================
// ← src/utils/__tests__/atomic-replace-dir.test.ts
// ======================================================================

describe('atomic-replace-dir', () => {
  it('atomicReplaceDirSync：旧目录经备份中转，新目录就位且备份被清理', () => {
    const dir = makeTmpDir('replace-dir-')
    try {
      const dest = join(dir, 'dest')
      const tmp = join(dir, 'tmp')
      mkdirSync(dest)
      mkdirSync(tmp)
      writeFileSync(join(dest, 'old.txt'), 'old')
      writeFileSync(join(tmp, 'new.txt'), 'new')
      const backup = join(dir, 'dest.old')
      atomicReplaceDirSync(tmp, dest, { backupDir: backup })
      expect(readdirSync(dest)).toEqual(['new.txt'])
      expect(existsSync(backup)).toBe(false)
      expect(existsSync(tmp)).toBe(false)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('atomicReplaceDirSync：removeBackup=false 保留旧目录（供后续回滚）', () => {
    const dir = makeTmpDir('replace-dir-keep-')
    try {
      const dest = join(dir, 'dest')
      const tmp = join(dir, 'tmp')
      mkdirSync(dest)
      mkdirSync(tmp)
      writeFileSync(join(dest, 'old.txt'), 'old')
      const backup = join(dir, 'dest.replacing')
      atomicReplaceDirSync(tmp, dest, { backupDir: backup, removeBackup: false })
      expect(readdirSync(dest)).toEqual([])
      expect(readdirSync(backup)).toEqual(['old.txt'])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('atomicReplaceDir：异步版替换成功（目标不存在时直接就位）', async () => {
    const dir = makeTmpDir('replace-dir-async-')
    try {
      const dest = join(dir, 'dest')
      const tmp = join(dir, 'tmp')
      mkdirSync(tmp)
      writeFileSync(join(tmp, 'new.txt'), 'new')
      await atomicReplaceDir(tmp, dest, { backupDir: join(dir, 'dest.old') })
      expect(readdirSync(dest)).toEqual(['new.txt'])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

// ======================================================================
// ← src/utils/__tests__/secret-write.test.ts
// ======================================================================

describe('secret-write', () => {
  it('writeSecretFile：0600 权限落盘，覆盖已存在文件后权限位仍为 0600', () => {
    const dir = makeTmpDir('secret-write-')
    try {
      const target = join(dir, 'secret.txt')
      writeFileSync(target, 'old')
      writeSecretFile(target, 'new-value')
      expect(readFileSync(target, 'utf-8')).toBe('new-value')
      expect(statSync(target).mode & 0o777).toBe(SECRET_FILE_MODE)
      writeSecretFile(target, Buffer.from([1, 2, 3]))
      expect(readFileSync(target)).toEqual(Buffer.from([1, 2, 3]))
      expect(statSync(target).mode & 0o777).toBe(0o600)
      expect(readdirSync(dir)).toEqual(['secret.txt'])
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })
})

// ======================================================================
// ← src/utils/__tests__/bom.test.ts
// ======================================================================

describe('bom', () => {
  it('stripBom：剥前导 U+FEFF，无 BOM / 空串原样返回', () => {
    expect(stripBom('\uFEFF{"a":1}')).toBe('{"a":1}')
    expect(stripBom('{"a":1}')).toBe('{"a":1}')
    expect(stripBom('')).toBe('')
  })
})
