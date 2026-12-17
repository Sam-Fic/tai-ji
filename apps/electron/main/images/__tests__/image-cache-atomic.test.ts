/**
 * 图片缓存原子写与坏缓存校验重拉测试（remote-host-parity F20/E16/R13，IMG5 仓内承接）。
 *
 * 运行池：guarded（真实文件 IO，挂 fs-guard；夹具 mkdtempSync(tmpdir) 自建自删）。
 *
 * 覆盖：
 * - 原子写：written 后无 tmp 残留；文件内容 = base64 解码原值；同内容重写（坏文件删除后
 *   重拉路径）原子替换，无半文件可见窗口
 * - 坏缓存校验重拉（R13 修复锚定）：盘上文件被截断/写坏 → existsSync 命中不再无条件当
 *   cached → 内容哈希校验失败 → 删除 + 按 written 重新落盘（内容恢复一致）；同内容幂等
 *   重写后 cached 恢复
 * - cached 路径幂等：完好文件重写请求仍 cached（零新写入）
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { getImageCacheDir } from '@taiji/shared/paths'
import { writeImagesNewestFirst } from '../image-cache.js'

const SID = '11111111-2222-3333-4444-555555555555'

let root = ''

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'imgcache-atomic-'))
})

afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

const DATA = 'aW1hZ2UtYnl0ZXM=' // base64("image-bytes")
const IMAGE = { data: DATA, mimeType: 'image/png' }

function cacheDir(): string {
  return getImageCacheDir(SID, root)
}

function cachedFilePath(): string {
  const hash = createHash('sha256').update(DATA).digest('hex')
  return join(cacheDir(), `${hash}.png`)
}

describe('image-cache 原子写（F20/E16）', () => {
  it('written 后无 tmp 残留，内容与 base64 解码一致', () => {
    const result = writeImagesNewestFirst(SID, [IMAGE], { dataDir: root })
    expect(result.results).toHaveLength(1)
    expect(result.results[0]?.status).toBe('written')
    const filePath = cachedFilePath()
    expect(existsSync(filePath)).toBe(true)
    expect(readFileSync(filePath).toString()).toBe('image-bytes')
    const names = readdirSync(cacheDir())
    expect(names.every((n) => !n.includes('.tmp'))).toBe(true)
  })

  it('完好文件重写请求 → cached（幂等零重写，内容不变）', () => {
    const before = readFileSync(cachedFilePath())
    const result = writeImagesNewestFirst(SID, [IMAGE], { dataDir: root })
    expect(result.results[0]?.status).toBe('cached')
    expect(readFileSync(cachedFilePath())).toEqual(before)
  })
})

describe('image-cache 坏缓存校验重拉（R13/IMG5）', () => {
  it('截断文件（半写形态）→ 校验失败删除 + 重新 written（内容恢复一致，无 tmp 残留）', () => {
    // 预置半写文件（同名，内容截断——现状缺陷形态：existsSync 命中即当 cached）
    const filePath = cachedFilePath()
    writeFileSync(filePath, Buffer.from('image-')) // 截断：只留前 6 字节
    const result = writeImagesNewestFirst(SID, [IMAGE], { dataDir: root })
    expect(result.results[0]?.status).toBe('written')
    expect(readFileSync(filePath).toString()).toBe('image-bytes')
    expect(readdirSync(cacheDir()).every((n) => !n.includes('.tmp'))).toBe(true)
  })

  it('内容写坏（同长度异字节）→ 同样校验失败重拉', () => {
    const filePath = cachedFilePath()
    writeFileSync(filePath, Buffer.from('XXXXXX-bytes')) // 同长度坏内容
    const result = writeImagesNewestFirst(SID, [IMAGE], { dataDir: root })
    expect(result.results[0]?.status).toBe('written')
    expect(readFileSync(filePath).toString()).toBe('image-bytes')
  })

  it('重拉恢复后同内容再次请求 → cached（幂等回归）', () => {
    const result = writeImagesNewestFirst(SID, [IMAGE], { dataDir: root })
    expect(result.results[0]?.status).toBe('cached')
    expect(readFileSync(cachedFilePath()).toString()).toBe('image-bytes')
  })
})
