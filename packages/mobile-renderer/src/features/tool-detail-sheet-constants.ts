// tool-detail-sheet-constants.ts —— 工具详情 Sheet 常量（mobile-v3 P0 枝 2）。
//
// 折叠阈值不开放配置（api.md「配置：不适用」——题目未提及、无用户可见需求；代码单源）。

/** 输出折叠阈值（UTF-16 code unit）：超阈值先渲染前 8KB + 「展开全部」——一次 64KB 输出
 *  一次性挂载全部文本节点在手机上卡顿数秒（spec §21.1 风险「工具输出过大」）。截断按
 *  code unit 数切，不切坏代理对（emoji 等增补平面字符成对保留）。 */
export const OUTPUT_FOLD_CHARS = 8192

/** UTF-16 高代理项码点区间（代理对低半区 = 截断位命中即回退一位） */
const SURROGATE_HIGH_MIN = 0xd800
const SURROGATE_HIGH_MAX = 0xdbff

/**
 * 折叠截断（UTF-16 code unit 上限）：≤ 上限原样返回；超上限截到上限且不切坏代理对——
 * 若第上限位落在代理对（surrogate pair）的低半区，回退一位从高半区前截断，文本不含
 * U+FFFD 也不出现孤立代理项。
 */
export function foldOutputText(text: string, maxChars = OUTPUT_FOLD_CHARS): { text: string; folded: boolean } {
  if (text.length <= maxChars) return { text, folded: false }
  let cut = maxChars
  const last = text.charCodeAt(cut - 1)
  // 高代理项（0xD800–0xDBFF）落在截断位末尾 = 把成对字符拦腰截断，回退一位保对完整
  if (last >= SURROGATE_HIGH_MIN && last <= SURROGATE_HIGH_MAX) cut -= 1
  return { text: text.slice(0, cut), folded: true }
}
