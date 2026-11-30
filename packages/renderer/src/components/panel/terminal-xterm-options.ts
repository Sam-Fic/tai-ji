/**
 * xterm 渲染选项解析（TerminalView 用，自组件 script setup 提取以收敛行数）。
 *
 * 配置未加载 / 字段为空时逐项回落默认值——「用户没配字体」与「配了空串」都走默认，
 * 不把空串当有效字体族传给 xterm（空 fontFamily 会让 canvas 回退浏览器默认非等宽字体）。
 */

/**
 * 终端默认等宽栈（ADR-0200 起与产品等宽默认对齐：JetBrains Mono Variable 优先）。
 * 历史注释记录的「与 style.css 构建期栈实测等价（均命中 Menlo）」前提随字体内置化消失——
 * 现产品默认等宽 = JetBrains Mono Variable（三系统一），终端栈同步以它打底，
 * 后接 Menlo/Monaco/Courier New 系统回落。xterm canvas 不吃 CSS var() 回落链，
 * 故此处必须把完整栈拼出来（style.css 的 --font-mono 对 canvas 不可见）。
 * 用户字体非空时拼在本栈前（resolveXtermFontOptions），原因同上。
 */
export const DEFAULT_FONT_FAMILY = '"JetBrains Mono Variable", Menlo, Monaco, "Courier New", monospace'
export const DEFAULT_FONT_SIZE = 13
export const DEFAULT_SCROLLBACK = 5000

/** settings store terminalConfig 的结构性子集（禁 any；只取本模块消费的四个字段）。 */
export interface TerminalFontConfigSource {
  fontFamily?: string
  fontSize?: number
  scrollback?: number
  cursorStyle?: 'bar' | 'block' | 'underline'
}

/**
 * 家族名按 CSS 字符串形态转义引用：家族名本身含 `"` 或 `\` 时裸拼会破坏 font-family
 * 声明，xterm canvas 解析失败静默回落默认字体（FileFontSource 导入的字体元数据家族名
 * 不受控，可含任意字符）。其余家族名保持裸拼（与 DEFAULT_FONT_FAMILY 中 `Menlo` 等既有形态一致）。
 */
function quoteCssFamily(family: string): string {
  return /["\\]/.test(family) ? `"${family.replace(/(["\\])/g, '\\$1')}"` : family
}

/** 从 settings store terminalConfig 解析 xterm 渲染选项；config 未加载时用默认值。 */
export function resolveXtermFontOptions(cfg: TerminalFontConfigSource | undefined): {
  fontFamily: string
  fontSize: number
  scrollback: number
  cursorStyle: 'bar' | 'block' | 'underline'
} {
  return {
    fontFamily: cfg?.fontFamily?.trim()
      ? `${quoteCssFamily(cfg.fontFamily.trim())}, ${DEFAULT_FONT_FAMILY}`
      : DEFAULT_FONT_FAMILY,
    fontSize: cfg?.fontSize ?? DEFAULT_FONT_SIZE,
    scrollback: cfg?.scrollback ?? DEFAULT_SCROLLBACK,
    cursorStyle: cfg?.cursorStyle ?? 'bar',
  }
}

/** xterm 默认行高倍率（cell 高 = fontSize × 本值）；与 xterm 内部默认 lineHeight 对齐。 */
const XTERM_LINE_HEIGHT_RATIO = 1.2
/** 无 canvas/advance 异常时的 cell 宽估值倍率（等宽字体典型步进 ≈ 0.6 em）。 */
const CELL_WIDTH_FALLBACK_RATIO = 0.6

/**
 * 实测终端 cell 尺寸（ADR-0200 等宽度量契约）：替换原硬编码 cell 16×8 估算。
 *
 * 原实现（useTerminalXterm 选区浮动按钮定位）写死 cellHeight=16 / cellWidth=8——
 * 用户换任何非默认等宽字体即错位（跨 OS 只是其一个切面）。现按实际字体实测：
 *   宽 = canvas measureText 的 advance width（等宽字体字符步进 = cell 宽）
 *   高 = fontSize × 1.2（xterm 默认 lineHeight）
 * 字体加载异步（webfont 首帧后 ready）——调用方在字体就绪后重测（document.fonts.ready
 * 或 xterm 首 render），本函数自身不持有缓存。
 *
 * SSR / 无 canvas 环境（测试）回落 fontSize 派生估值，不抛错。
 */
export function measureTerminalCell(
  fontFamily: string,
  fontSize: number,
): { cellWidth: number; cellHeight: number } {
  const cellHeight = Math.round(fontSize * XTERM_LINE_HEIGHT_RATIO)
  const fallbackWidth = Math.round(fontSize * CELL_WIDTH_FALLBACK_RATIO)
  if (typeof document === 'undefined') {
    return { cellWidth: fallbackWidth, cellHeight }
  }
  try {
    const ctx = document.createElement('canvas').getContext('2d')
    if (!ctx) return { cellWidth: fallbackWidth, cellHeight }
    ctx.font = `${fontSize}px ${fontFamily}`
    const advance = ctx.measureText('M').width
    // advance 非正数（字体栈非法/未加载）时回落估值，防 NaN 传播进定位计算
    const cellWidth = advance > 0 ? advance : fallbackWidth
    return { cellWidth, cellHeight }
  } catch {
    return { cellWidth: fallbackWidth, cellHeight }
  }
}
