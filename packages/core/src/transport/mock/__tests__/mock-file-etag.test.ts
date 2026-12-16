/**
 * mock file.read etag / notModified 契约单测（prune-attacks card07 P3-6）。
 *
 * mock 层此前只补了签名（_ifNoneMatch 未消费、恒回全量无 etag），VITE_MOCK 下 DetailPane
 * imageUrl `?v=<etag>` 与 notModified 短路永不可达。本测试锚定 mock 与 real FileService
 * 的 read 契约一致：恒回稳定 etag；ifNoneMatch 命中回 { notModified: true, content: '',
 * etag }（零内容重传）；未命中回全量内容 + etag。
 *
 * 运行：cd packages/core && npx vitest run src/transport/mock/__tests__/mock-file-etag.test.ts
 */
import { describe, expect, it, beforeEach, afterEach } from 'vitest'
import { file, setMockTiming, resetMockTiming } from '../index'

beforeEach(() => {
  setMockTiming({ ack: 1 })
})

afterEach(() => {
  resetMockTiming()
})

describe('mock file.read etag / notModified 契约', () => {
  it('恒回稳定 etag（同 path 同内容多次读取一致；不同内容 etag 不同）', async () => {
    const first = await file.read('src/a.ts', 's1')
    const second = await file.read('src/a.ts', 's1')
    expect(first.etag).toBeTruthy()
    expect(first.etag).toMatch(/^\d+-[0-9a-f]+$/)
    expect(second.etag).toBe(first.etag)
    expect(second.content).toBe(first.content)

    const other = await file.read('a.json', 's1')
    expect(other.etag).not.toBe(first.etag)
  })

  it('ifNoneMatch 命中 → notModified=true + content 空串 + etag 等于请求值', async () => {
    const full = await file.read('src/a.ts', 's1')
    const etag = full.etag!
    const hit = await file.read('src/a.ts', 's1', etag)
    expect(hit).toEqual({ content: '', truncated: false, etag, notModified: true })

    // 未命中的 ifNoneMatch → 回全量 + etag（不短路）
    const miss = await file.read('src/a.ts', 's1', 'stale-etag')
    expect(miss).toEqual({ content: full.content, truncated: false, etag })
    expect(miss.notModified).toBeUndefined()
  })
})
