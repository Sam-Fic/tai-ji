import type MarkdownIt from 'markdown-it'
import type StateInline from 'markdown-it/lib/rules_inline/state_inline.mjs'

export interface CjkEmphasisOptions { // oe-exempt:20261221:framework:类型契约先行——渲染管线内部接口，单实现常态（consumed by doc-tree/vnode 渲染与测试）
  /** 允许紧贴闭合定界符前的全角/CJK 标点集合（缺省 = 标准 CJK 标点表） */
  closingPrecedingPunctuation?: ReadonlySet<string>
}

/**
 * 缺省闭合前标点表（全角/CJK 标点，按字形用途分组）：
 * 句读 。，、．：；！？・ · 引号 「」『』“”‘’ · 括号 （）［］｛｝《》〈〉【】〔〕 ·
 * 省略/破折/波浪 …‥—–―～〜
 *
 * 只收全角/CJK 字形，不含 ASCII 标点：`**Warning!**继续` 这类英文习惯（ASCII 标点后
 * 直接接文字）保持 CommonMark 的不配对判读；需要放开时由调用方经 options 显式传入
 * （例：Set(['!']) 使 `**Warning!**继续` 可配对）。
 */
const DEFAULT_CLOSING_PRECEDING_PUNCTUATION: ReadonlySet<string> = new Set(
  '。，、．：；！？・' +
    '「」『』“”‘’' +
    '（）［］｛｝《》〈〉【】〔〕' +
    '…‥—–―～〜',
)

/** markdown-it emphasis 的 marker 码点（rules_inline/emphasis.mjs 同款） */
const ASTERISK = 0x2a // *
const UNDERSCORE = 0x5f // _

/** UTF-16 代理对码位：高代理 D800–DBFF、低代理 DC00–DFFF；破损对折叠为 U+FFFD */
const HIGH_SURROGATE_FIRST = 0xd800
const HIGH_SURROGATE_LAST = 0xdbff
const LOW_SURROGATE_FIRST = 0xdc00
const LOW_SURROGATE_LAST = 0xdfff
const BROKEN_SURROGATE_REPLACEMENT = 0xfffd
/** 一个完整码点占 2 个 UTF-16 码元（surrogate pair）；组合公式 0x10000 + 高差×0x400 + 低差 */
const SURROGATE_PAIR_UNITS = 2
const ASTRAL_BASE = 0x10000
const ASTRAL_SHIFT = 0x400

/**
 * 定界 run 前一个字符（完整码点字符串；run 在行首时返回 null）。
 * 代理对处理与 StateInline#scanDelims 同构：低代理与前一位高代理组合成完整码点，
 * 破损代理对折叠为 U+FFFD（不会命中标点集合，等价于「不放开」）。
 */
function precedingChar(src: string, start: number): string | null {
  if (start <= 0) return null
  let code = src.charCodeAt(start - 1)
  if (code >= LOW_SURROGATE_FIRST && code <= LOW_SURROGATE_LAST && start >= SURROGATE_PAIR_UNITS) {
    const high = src.charCodeAt(start - SURROGATE_PAIR_UNITS)
    code = high >= HIGH_SURROGATE_FIRST && high <= HIGH_SURROGATE_LAST
      ? ASTRAL_BASE + (high - HIGH_SURROGATE_FIRST) * ASTRAL_SHIFT + (code - LOW_SURROGATE_FIRST)
      : BROKEN_SURROGATE_REPLACEMENT
  } else if (code >= HIGH_SURROGATE_FIRST && code <= HIGH_SURROGATE_LAST) {
    code = BROKEN_SURROGATE_REPLACEMENT
  }
  return String.fromCodePoint(code)
}

/**
 * 构造带 CJK 闭合调整的 emphasis tokenize（与 markdown-it rules_inline/emphasis.mjs
 * 同构，唯一语义差异见下方 canClose 翻转；ruler2 的配对与 postProcess 沿用原实现）。
 */
function makeCjkEmphasisTokenize(closingPrecedingPunctuation: ReadonlySet<string>) {
  return function emphasisTokenize(state: StateInline, silent: boolean): boolean {
    const start = state.pos
    const marker = state.src.charCodeAt(start)

    if (silent) return false
    if (marker !== ASTERISK && marker !== UNDERSCORE) return false

    const scanned = state.scanDelims(state.pos, marker === ASTERISK)

    // CJK 闭合调整（本插件唯一语义差异）：scanDelims 的 right_flanking 要求
    // 「run 前一字符非标点，或 run 后一字符是空白/标点」。全角标点紧贴闭合 `**` 且
    // 后接文字（如 `**注意：**内容`）时两条都不成立 → can_close=false → 永不配对，
    // `**` 以字面量漏进正文。前一字符命中标点集合时翻转为可闭合；open 判定、
    // rule of 3（依赖 length）与配对顺序不受影响，ASCII 标点因不在集合内保持原判读。
    let canClose = scanned.can_close
    if (!canClose) {
      const prev = precedingChar(state.src, start)
      if (prev !== null && closingPrecedingPunctuation.has(prev)) canClose = true
    }

    for (let i = 0; i < scanned.length; i++) {
      const token = state.push('text', '', 0)
      token.content = String.fromCharCode(marker)
      state.delimiters.push({
        marker,
        length: scanned.length,
        token: state.tokens.length - 1,
        end: -1,
        open: scanned.can_open,
        close: canClose,
      })
    }

    state.pos += scanned.length
    return true
  }
}

/**
 * markdown-it 插件：闭合 `**` 前为全角/CJK 标点时仍允许配对（如 `**注意：**内容`）。
 * 与链接层无关（CommonMark 强调配对的独立边界），单独小步交付。
 */
export function cjkEmphasisPlugin(md: MarkdownIt, options?: CjkEmphasisOptions): void {
  const closingPrecedingPunctuation =
    options?.closingPrecedingPunctuation ?? DEFAULT_CLOSING_PRECEDING_PUNCTUATION
  // 就地替换 inline ruler 的 'emphasis' tokenize（位置不变；balance_pairs /
  // emphasis_post_process 两个 ruler2 规则零改动，配对与渲染管线保持 markdown-it 原语义）
  md.inline.ruler.at('emphasis', makeCjkEmphasisTokenize(closingPrecedingPunctuation))
}
