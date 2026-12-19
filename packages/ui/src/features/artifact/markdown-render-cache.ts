/**
 * markdown 产物渲染缓存（A11/B5，artifact 基建性能优化第二批）。
 *
 * 按 (sessionId, providerId, artifactId, revision) 缓存 renderMarkdown 输出 HTML：
 * revision 是内容寻址（相同 revision = 相同内容），命中直接复用渲染结果，跳过全文档
 * markdown-it parse + 净化 + shiki 高亮；revision 变（内容变）= 新键必重渲染。
 *
 * 有界 LRU：预算 20MB（按 HTML 字符串长度估算字节数，UTF-16 单元数 ≤ UTF-8 字节数，
 * 估算偏保守只多不少）；超限从最旧端淘汰（Map 插入序 = LRU 序，命中重插刷新）。缓存
 * 挂 renderMarkdown 唯一出口的净化管线之后，命中不改变 DOM 结构与安全语义（缓存的是
 * 已净化 HTML，无绕过 renderMarkdown 的通道）。
 *
 * 会话删除清：模块级 registerSessionCleanup（useSidebar.deleteSession 统一编排，
 * useSessionTrace 先例），键以 sessionId 为前缀逐条清除。
 */
import { registerSessionCleanup } from '@taiji/core/foundation/use-session-scoped-state'

/** 缓存总预算（字节估算 = 字符串 length；B5 用户裁决值 20MB） */
const BYTES_PER_KB = 1024
const CACHE_BUDGET_MB = 20
const MAX_TOTAL_BYTES = CACHE_BUDGET_MB * BYTES_PER_KB * BYTES_PER_KB

// @data-owner #133 —— markdown 产物渲染缓存（派生缓存非第二写方，登记表 #133：
// 权威源 = 产物源文件 revision 内容寻址，写入口 = putCachedMarkdownHtml 单点）
const cache = new Map<string, string>()

function cacheKeyOf(sessionId: string, providerId: string, artifactId: string, revision: string): string {
  return `${sessionId}\u0000${providerId}\u0000${artifactId}\u0000${revision}`
}

export function getCachedMarkdownHtml(
  sessionId: string,
  providerId: string,
  artifactId: string,
  revision: string,
): string | undefined {
  const key = cacheKeyOf(sessionId, providerId, artifactId, revision)
  const html = cache.get(key)
  if (html === undefined) return undefined
  // LRU 触碰：重插到队尾（Map 插入序即新旧序）
  cache.delete(key)
  cache.set(key, html)
  return html
}

export function putCachedMarkdownHtml(
  sessionId: string,
  providerId: string,
  artifactId: string,
  revision: string,
  html: string,
): void {
  const key = cacheKeyOf(sessionId, providerId, artifactId, revision)
  cache.delete(key)
  cache.set(key, html)
  evictOverBudget()
}

function evictOverBudget(): void {
  let total = 0
  for (const html of cache.values()) total += html.length
  while (total > MAX_TOTAL_BYTES && cache.size > 0) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) return
    total -= cache.get(oldest)!.length
    cache.delete(oldest)
  }
}

/** 会话回收（A13 同族）：清该会话全部缓存条目，其它会话不受影响。 */
export function clearMarkdownRenderCacheForSession(sessionId: string): void {
  const prefix = `${sessionId}\u0000`
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key)
  }
}

// 模块级注册 session 删除清理（renderer useSidebar.deleteSession → triggerSessionCleanups
// 遍历调用；模块首次 import 即注册，注册前缓存必为空，无漏清窗口）
registerSessionCleanup(clearMarkdownRenderCacheForSession)

/** 测试复位（全清）。 */
export function _resetMarkdownRenderCacheForTest(): void {
  cache.clear()
}
