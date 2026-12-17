/**
 * html-cache 写盘与归属校验单测（remote-host-parity E9/F20，HP 静态驱动层承接）。
 *
 * 真实 fs（mkdtemp 自建自删——fs-guard 白名单 = os.tmpdir()）：
 * - 归属校验：树内 rel 放行；`..` 穿越 / 绝对路径 / 反斜杠 / NUL / 非法 sid 拒
 * - 原子写：写入可见、同 rel 覆盖替换、无 tmp 残留
 * - 大小上限判定
 *
 * 运行：cd apps/electron/main && npx vitest run test/html-cache.test.ts
 */
import { afterEach, describe, it, expect } from 'vitest'
import { mkdtempSync, readdirSync, readFileSync, rmSync, existsSync, mkdirSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolveHtmlCachePath, writeHtmlCacheEntry, isHtmlCacheBytesWithinLimit } from '../artifact/html-cache'

const SID = '11111111-2222-3333-4444-555555555555'

const tmpRoots: string[] = []
function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'html-cache-test-'))
  tmpRoots.push(root)
  return root
}

afterEach(() => {
  for (const root of tmpRoots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe('resolveHtmlCachePath（归属校验）', () => {
  it('树内 rel 放行且 canonical 化到 html-cache 根下', () => {
    const root = makeRoot()
    const r = resolveHtmlCachePath(SID, 'report.html', root)
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.absPath).toBe(join(root, 'ext-sessions', SID, 'html-cache', 'report.html'))
  })

  it('`..` 穿越 → invalid_path', () => {
    const root = makeRoot()
    expect(resolveHtmlCachePath(SID, '../image-cache/x.png', root)).toEqual({ ok: false, reason: 'invalid_path' })
  })

  it('绝对路径 / 盘符形态 / 反斜杠 / NUL → invalid_path', () => {
    const root = makeRoot()
    expect(resolveHtmlCachePath(SID, '/etc/passwd', root)).toEqual({ ok: false, reason: 'invalid_path' })
    expect(resolveHtmlCachePath(SID, 'C:x.html', root)).toEqual({ ok: false, reason: 'invalid_path' })
    expect(resolveHtmlCachePath(SID, 'a\\b.html', root)).toEqual({ ok: false, reason: 'invalid_path' })
    expect(resolveHtmlCachePath(SID, 'a\0b.html', root)).toEqual({ ok: false, reason: 'invalid_path' })
  })

  it('空 rel / 非法 sid → invalid_path / invalid_session（不触 fs）', () => {
    const root = makeRoot()
    expect(resolveHtmlCachePath(SID, '', root)).toEqual({ ok: false, reason: 'invalid_path' })
    expect(resolveHtmlCachePath('../escape', 'x.html', root)).toEqual({ ok: false, reason: 'invalid_session' })
  })

  it('缓存树内 symlink 指向树外 → invalid_path（realpath 逃逸检测）', () => {
    const root = makeRoot()
    const cacheDir = join(root, 'ext-sessions', SID, 'html-cache')
    const outside = mkdtempSync(join(tmpdir(), 'html-cache-outside-'))
    tmpRoots.push(outside)
    mkdirSync(cacheDir, { recursive: true })
    symlinkSync(outside, join(cacheDir, 'link'))
    expect(resolveHtmlCachePath(SID, 'link/x.html', root)).toEqual({ ok: false, reason: 'invalid_path' })
    rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
})

describe('writeHtmlCacheEntry（原子写）', () => {
  it('写入可见、可覆盖替换、无 tmp 残留', () => {
    const root = makeRoot()
    const w1 = writeHtmlCacheEntry(SID, 'report.html', Buffer.from('<html>v1</html>'), root)
    expect(w1.ok).toBe(true)
    const cacheFile = join(root, 'ext-sessions', SID, 'html-cache', 'report.html')
    expect(readFileSync(cacheFile, 'utf-8')).toBe('<html>v1</html>')
    const w2 = writeHtmlCacheEntry(SID, 'report.html', Buffer.from('<html>v2</html>'), root)
    expect(w2.ok).toBe(true)
    expect(readFileSync(cacheFile, 'utf-8')).toBe('<html>v2</html>')
    const dirEntries = readdirSync(join(root, 'ext-sessions', SID, 'html-cache'))
    expect(dirEntries.filter((e) => e.endsWith('.tmp'))).toEqual([])
  })

  it('嵌套子路径（多级父目录自动创建）', () => {
    const root = makeRoot()
    const w = writeHtmlCacheEntry(SID, 'assets/css/main.css', Buffer.from('body{}'), root)
    expect(w.ok).toBe(true)
    expect(readFileSync(join(root, 'ext-sessions', SID, 'html-cache', 'assets', 'css', 'main.css'), 'utf-8')).toBe('body{}')
  })

  it('越界 rel 拒写（归属校验先行，不落盘）', () => {
    const root = makeRoot()
    const w = writeHtmlCacheEntry(SID, '../escape.html', Buffer.from('x'), root)
    expect(w).toEqual({ ok: false, reason: 'invalid_path' })
    expect(existsSync(join(root, 'escape.html'))).toBe(false)
  })

  it('子路径 symlink 逃逸拒写', () => {
    const root = makeRoot()
    const cacheDir = join(root, 'ext-sessions', SID, 'html-cache')
    const outside = mkdtempSync(join(tmpdir(), 'html-cache-outside-'))
    tmpRoots.push(outside)
    mkdirSync(cacheDir, { recursive: true })
    symlinkSync(outside, join(cacheDir, 'link'))
    const w = writeHtmlCacheEntry(SID, 'link/x.html', Buffer.from('x'), root)
    expect(w).toEqual({ ok: false, reason: 'invalid_path' })
    expect(existsSync(join(outside, 'x.html'))).toBe(false)
  })
})

describe('isHtmlCacheBytesWithinLimit（大小上限）', () => {
  it('零字节与上限内放行；超 FILE_READ_BINARY_MAX_BYTES 拒', async () => {
    expect(isHtmlCacheBytesWithinLimit(Buffer.alloc(0))).toBe(true)
    const { FILE_READ_BINARY_MAX_BYTES } = await import('@taiji/shared')
    expect(isHtmlCacheBytesWithinLimit(Buffer.alloc(FILE_READ_BINARY_MAX_BYTES))).toBe(true)
    expect(isHtmlCacheBytesWithinLimit(Buffer.alloc(FILE_READ_BINARY_MAX_BYTES + 1))).toBe(false)
  })
})
