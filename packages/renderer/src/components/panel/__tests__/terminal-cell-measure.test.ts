/**
 * 终端 cell 实测单测（ADR-0200 等宽度量契约）。
 *
 * 锁死 measureTerminalCell 的两条契约：① 无 canvas 环境回落 fontSize 派生估值
 * （不抛错、不产 NaN）；② 正常环境宽 = canvas advance width（等宽字体字符步进），
 * 高 = fontSize × 1.2（xterm 默认 lineHeight）。jsdom 无 2d canvas 实现，
 * 走回落分支——fallback 契约由 ① 覆盖。
 */
import { describe, it, expect } from 'vitest'
import { measureTerminalCell } from '../terminal-xterm-options'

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
