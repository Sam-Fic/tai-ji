// @vitest-environment node
/**
 * 终端字体栈 + cell 宽高实测单测（ADR-0200 等宽度量契约）。
 *
 * 本文件承载两节（原 terminal-cell-measure.test.ts 已并入，describe/it 原样搬运）：
 * - resolveXtermFontOptions：字体栈拼装与转义（家族名含引号/反斜杠防声明被破坏静默回落）
 * - measureTerminalCell：cell 宽高契约——① 无 canvas 环境回落 fontSize 派生估值
 *   （不抛错、不产 NaN）；② 正常环境宽 = canvas advance width（等宽字体字符步进），
 *   高 = fontSize × 1.2（xterm 默认 lineHeight）。jsdom/happy-dom 无 2d canvas 实现，
 *   走回落分支——fallback 契约由 ① 覆盖。
 */
import { describe, expect, it } from 'vitest'
import { DEFAULT_FONT_FAMILY, measureTerminalCell, resolveXtermFontOptions } from '../terminal-xterm-options'

describe('resolveXtermFontOptions 终端字体栈', () => {
  it('cfg.fontFamily 非空 → 用户家族 + DEFAULT_FONT_FAMILY 完整回落栈', () => {
    const options = resolveXtermFontOptions({ fontFamily: 'Maple Mono' })
    expect(options.fontFamily).toContain('Maple Mono')
    expect(options.fontFamily).toContain('Menlo')
    expect(options.fontFamily).toBe(`Maple Mono, ${DEFAULT_FONT_FAMILY}`)
  })

  it('cfg.fontFamily 空白 → 返回 DEFAULT_FONT_FAMILY 原值', () => {
    expect(resolveXtermFontOptions({ fontFamily: '' }).fontFamily).toBe(DEFAULT_FONT_FAMILY)
    expect(resolveXtermFontOptions({ fontFamily: '   ' }).fontFamily).toBe(DEFAULT_FONT_FAMILY)
    expect(resolveXtermFontOptions(undefined).fontFamily).toBe(DEFAULT_FONT_FAMILY)
  })

  it('家族名含双引号 → 按字符串转义包裹，防 font-family 声明被破坏静默回落', () => {
    const options = resolveXtermFontOptions({ fontFamily: 'My "Font" Pro' })
    expect(options.fontFamily).toBe(`"My \\"Font\\" Pro", ${DEFAULT_FONT_FAMILY}`)
  })

  it('家族名含反斜杠 → 转义包裹', () => {
    const options = resolveXtermFontOptions({ fontFamily: 'Foo\\Bar' })
    expect(options.fontFamily).toBe(`"Foo\\\\Bar", ${DEFAULT_FONT_FAMILY}`)
  })

  it('家族名不含引号/反斜杠 → 保持裸拼形态不变', () => {
    expect(resolveXtermFontOptions({ fontFamily: 'Maple Mono' }).fontFamily).toBe(
      `Maple Mono, ${DEFAULT_FONT_FAMILY}`,
    )
  })
})

describe('measureTerminalCell（ADR-0200）', () => {
  it('无 canvas 环境（jsdom）回落派生估值，不抛错不产 NaN', () => {
    const { cellWidth, cellHeight } = measureTerminalCell('"JetBrains Mono Variable", Menlo', 13)
    expect(cellWidth).toBe(Math.round(13 * 0.6))
    expect(cellHeight).toBe(Math.round(13 * 1.2))
    expect(Number.isFinite(cellWidth)).toBe(true)
    expect(Number.isFinite(cellHeight)).toBe(true)
  })

  it('cellHeight 恒 = fontSize × 1.2（与字体无关）', () => {
    expect(measureTerminalCell('Menlo', 13).cellHeight).toBe(16)
    expect(measureTerminalCell('Menlo', 20).cellHeight).toBe(24)
  })

  it('非法字体栈不产 NaN（advance 非正数回落估值）', () => {
    const { cellWidth } = measureTerminalCell('', 13)
    expect(cellWidth).toBeGreaterThan(0)
  })
})
