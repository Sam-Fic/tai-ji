/**
 * shiki 高亮产物 LRU memo（跨调用渲染管线缓存层，chat-stream-flicker 修复）。
 *
 * 架构定位：高亮是纯函数——双主题配置固定 + tokenizeTimeLimit:0 消除时间相关非确定性
 * （见 shiki-highlight-core.highlightWithHighlighter 注释「tokenization 结果只由输入决定」）
 * + highlighter 单例语言注册固定 ⟹ 同 (code, lang) 产物恒同，跨渲染调用可安全复用。
 *
 * 解决的问题：虚拟滚动 item 反复进出视口（mount/unmount）每次重渲染都重新高亮同一批
 * fence——巨型会话冷打开时 shiki worker job 风暴 + 高亮前后高度二跳（未高亮 → 高亮 DOM
 * 替换）是对话流抖动环的驱动因素之一。工厂形态（高亮函数注入）使 worker 主路径与
 * 主线程降级路径消费同一 memo 实现，两路径产物仍逐字节一致（同一缓存条目）。
 *
 * 容量：条数 + 字符双预算 LRU（Map 迭代序 = 插入序，touch = delete+set，淘汰 = 首个 key）。
 * 单条超半字符预算不入缓存：巨型 fence 单条最贵，但一个条目占满预算会让整个 memo 对
 * 其他内容失效（净收益为负），放行不缓存。
 */
import type { HighlighterCore } from 'shiki/core'
/** memo 条目载体对外形状（type 别名非契约面——工厂返回结构命名，消费方只走 get；测试断言容量治理用） */
export type HighlightMemo = {
  /** 带 memo 的高亮入口：命中返回缓存产物（零计算），缺失高亮后入缓存 */
  get(hl: HighlighterCore, code: string, lang: string): string
  /** 清空（测试隔离用；运行时无需——LRU 自然轮换） */
  clear(): void
  /** 当前条目数（测试断言容量上限用） */
  size(): number
}

/** 容量参数（结构内联于工厂入参，无独立契约面） */
type HighlightMemoOptions = {
  /** 条数上限（默认 256：覆盖一次会话浏览往返的代码块量级） */
  maxEntries?: number
  /** 字符预算上限（html 串 length 粗算内存，默认 8M） */
  maxChars?: number
}

/** 默认条数上限：覆盖「一次会话浏览往返」的代码块量级（一屏十数 fence × 数屏回看） */
const DEFAULT_MAX_ENTRIES = 256
/** 默认字符预算（html 串 length 粗算内存）：防巨型代码块族把 memo 撑到不可控 */
const DEFAULT_MAX_CHARS = 8_000_000
/** 单条入缓存的体量上限 = 半预算：巨型 fence 单条最贵，但一个条目占满预算会让整个
 *  memo 对其他内容失效（净收益为负），放行不缓存 */
const HALF_BUDGET_DIVISOR = 2

export function createHighlightMemo(
  /** 被缓存的高亮纯函数（缺失路径调用；worker 与主线程降级路径传同一实现） */
  highlight: (hl: HighlighterCore, code: string, lang: string) => string,
  options?: HighlightMemoOptions,
): HighlightMemo {
  const maxEntries = options?.maxEntries ?? DEFAULT_MAX_ENTRIES
  const maxChars = options?.maxChars ?? DEFAULT_MAX_CHARS
  // @data-owner #58 —— chat 对话流渲染派生 memo ⑥（shiki 高亮产物 LRU，纯派生可丢弃重建 + 容量治理）
  const memo = new Map<string, string>()
  let memoChars = 0

  /** memo 键：lang + NUL + code（同代码不同 lang 产物不同，分别缓存）；与 markdown.ts
   *  fenceHighlightKey 同形——两处字面量独立存在（跨模块不共享常量），语义一致性由
   *  注释互指维护。 */
  function key(code: string, lang: string): string {
    return lang + '\u0000' + code
  }

  return {
    get(hl, code, lang) {
      const k = key(code, lang)
      const hit = memo.get(k)
      if (hit !== undefined) {
        // LRU touch：delete+set 把条目移到迭代序尾部
        memo.delete(k)
        memo.set(k, hit)
        return hit
      }
      const html = highlight(hl, code, lang)
      // 空串（解析失败降级）照常入缓存：失败是确定性的（未知语言已兜 typescript，几乎不达），
      // 缓存它省去同内容重试；空串体积极小不构成预算压力。
      if (html.length > maxChars / HALF_BUDGET_DIVISOR) return html
      memo.set(k, html)
      memoChars += html.length
      while (memoChars > maxChars || memo.size > maxEntries) {
        const oldest = memo.keys().next().value
        if (oldest === undefined) break
        memoChars -= memo.get(oldest)!.length
        memo.delete(oldest)
      }
      return html
    },
    clear() {
      memo.clear()
      memoChars = 0
    },
    size() {
      return memo.size
    },
  }
}
