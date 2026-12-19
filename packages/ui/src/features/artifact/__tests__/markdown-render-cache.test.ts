// @vitest-environment node
/**
 * markdown 渲染缓存（A11/B5）单测：
 * - 键含 revision：同键命中复用，revision 变必 miss（内容寻址语义）
 * - LRU 预算：超限从最旧端淘汰（预算值小写注入不可行 → 用预算常量近似边界：条目长度
 *   按 MAX_TOTAL_BYTES 附近构造，检验最旧先出）
 * - 命中刷新 recency：最近命中的条目在淘汰窗口内存活
 * - 会话清理：只清该会话前缀，其它会话不受影响
 */
import { describe, it, expect, beforeEach } from 'vitest'
import {
  clearMarkdownRenderCacheForSession,
  getCachedMarkdownHtml,
  putCachedMarkdownHtml,
  _resetMarkdownRenderCacheForTest,
} from '../markdown-render-cache'

const SID = 'sid-md-cache'
const PROVIDER = 'file'
const AID = `${SID}/notes.md`
const REV = 'd1-abc'

function put(html: string, revision = REV, artifactId = AID, sessionId = SID): void {
  putCachedMarkdownHtml(sessionId, PROVIDER, artifactId, revision, html)
}
function get(revision = REV, artifactId = AID, sessionId = SID): string | undefined {
  return getCachedMarkdownHtml(sessionId, PROVIDER, artifactId, revision)
}

beforeEach(() => {
  _resetMarkdownRenderCacheForTest()
})

describe('markdown 渲染缓存（A11/B5）', () => {
  it('同键命中复用；revision / artifactId / sessionId 任一变化即 miss', () => {
    put('<p>v1</p>')
    expect(get()).toBe('<p>v1</p>')
    expect(get('d1-other')).toBeUndefined() // revision 变 = 新键必重渲染
    expect(get(REV, `${SID}/other.md`)).toBeUndefined()
    expect(get(REV, AID, 'sid-other')).toBeUndefined()
  })

  it('命中刷新 recency：超预算淘汰时最近命中的存活、最旧未命中的先出', () => {
    // 预算 20MB = 20 * 1024 * 1024 字符。构造 3 条各约 10MB：不触及时全在；
    // 命中第 1 条后放入第 3 条超预算 → 淘汰未触碰的第 2 条（最旧且未刷新）
    const unit = 10 * 1024 * 1024
    const pad = (n: number) => 'x'.repeat(n)
    put(pad(unit), 'r1', `${SID}/a.md`) // a（最旧）
    put(pad(unit), 'r2', `${SID}/b.md`) // b
    expect(get('r1', `${SID}/a.md`)).toBe(pad(unit)) // 触碰 a → a 最新
    put(pad(unit), 'r3', `${SID}/c.md`) // 总量 30MB > 20MB → 淘汰最旧未触碰的 b
    expect(get('r2', `${SID}/b.md`)).toBeUndefined()
    expect(get('r1', `${SID}/a.md`)).toBe(pad(unit))
    expect(get('r3', `${SID}/c.md`)).toBe(pad(unit))
  })

  it('超预算逐条淘汰直到回到预算内（不为单条大条目突破预算）', () => {
    const half = 11 * 1024 * 1024
    put('a'.repeat(half), 'r1', `${SID}/a.md`)
    put('b'.repeat(half), 'r2', `${SID}/b.md`) // 22MB > 20MB → 淘汰 a，剩 b = 11MB ≤ 20MB
    expect(get('r1', `${SID}/a.md`)).toBeUndefined()
    expect(get('r2', `${SID}/b.md`)).toBe('b'.repeat(half))
    put('c'.repeat(half), 'r3', `${SID}/c.md`) // 22MB → 淘汰 b，剩 c
    expect(get('r2', `${SID}/b.md`)).toBeUndefined()
    expect(get('r3', `${SID}/c.md`)).toBe('c'.repeat(half))
  })

  it('会话清理只清该会话前缀，其它会话条目保留', () => {
    put('<p>a</p>', REV, AID, 'sid-clean')
    put('<p>b</p>', REV, AID, 'sid-keep')
    clearMarkdownRenderCacheForSession('sid-clean')
    expect(get(REV, AID, 'sid-clean')).toBeUndefined()
    expect(get(REV, AID, 'sid-keep')).toBe('<p>b</p>')
  })
})
