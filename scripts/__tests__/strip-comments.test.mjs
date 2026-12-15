// scripts/__tests__/strip-comments.test.mjs
//
// scripts/lib/strip-comments.mjs 逐字节等价锁（check-summary-channel.mjs
// stripComments 与 check-session-predicate-single-source.mjs
// stripCommentsAndStrings 收编单源后的行为锚）。
//
// 为什么对拍而不是只写期望值：两道防线的判定输入是「判据字面在剥离后文本中的行位置」，
// walker 输出逐字节漂移会让防线静默误判（漏报/误报）。本文件内嵌两份原始实现
// （从收编前版本逐字保留），断言新实现与原实现在一组边界输入（含未闭合块注释 /
// 未闭合字符串 / 转义对 / 模板字符串嵌套 / 三引号混排）上输出完全一致——原始实现
// 就是行为权威，任何一方的语义漂移都在此红。
import { describe, expect, it } from 'vitest'
import { stripComments, stripCommentsAndStrings } from '../lib/strip-comments.mjs'

/** 原实现 A：check-session-predicate-single-source.mjs stripCommentsAndStrings（收编前逐字保留）。 */
function legacyStripCommentsAndStrings(src) {
  let out = ''
  let i = 0
  let inBlock = false
  let inLine = false
  let quote = null
  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]
    if (inBlock) {
      if (ch === '*' && next === '/') { inBlock = false; i += 2; out += ' ' } else i += 1
      continue
    }
    if (inLine) {
      if (ch === '\n') { inLine = false; out += ch }
      i += 1
      continue
    }
    if (quote !== null) {
      if (ch === '\\') { i += 2; continue }
      if (ch === quote) quote = null
      out += ' '
      i += 1
      continue
    }
    if (ch === '/' && next === '*') { inBlock = true; i += 2; out += ' '; continue }
    if (ch === '/' && next === '/') { inLine = true; i += 2; continue }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; i += 1; continue }
    out += ch
    i += 1
  }
  return out
}

/** 原实现 B：check-summary-channel.mjs stripComments（收编前逐字保留）。 */
function legacyStripComments(src) {
  let out = ''
  let i = 0
  let inBlock = false
  let inLine = false
  let quote = null
  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]
    if (inBlock) {
      if (ch === '*' && next === '/') { inBlock = false; i += 2; out += ' ' } else i += 1
      continue
    }
    if (inLine) {
      if (ch === '\n') { inLine = false; out += ch }
      i += 1
      continue
    }
    if (quote !== null) {
      if (ch === '\\') { i += 2; continue }
      if (ch === quote) quote = null
      out += ch
      i += 1
      continue
    }
    if (ch === '/' && next === '*') { inBlock = true; i += 2; out += ' '; continue }
    if (ch === '/' && next === '/') { inLine = true; i += 2; continue }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch
    out += ch
    i += 1
  }
  return out
}

// 边界输入全集：空输入 / 行注释尾无换行 / 未闭合块注释 / 未闭合字符串 /
// 转义对（\\ + 后一字符，两种 keepStrings 态都零输出）/ 模板字符串 ${} 不解析 /
// 嵌套模板 / 除号与正则斜杠 / 多行块注释 / 三引号混排。
const CASES = [
  '',
  'const a = 1;',
  '// line comment\nconst b = 2;\n// another',
  '// no newline at end',
  '/* block */ const c = 3;',
  '/* unterminated block',
  'const s = "hello world";',
  "const s = 'it\\'s';",
  'const t = `template ${x} string`;',
  'const u = "unterminated',
  'const esc = "a\\nb\\tc";',
  'const re = /regex\\//; const after = 1;',
  'a / b; c / d;',
  '/* multi\nline\nblock */ x',
  '"str" /* c1 */ // l1\n\'str2\' /* c2 */',
  '`${`${nested}`}`',
  'const mixed = "quote\'inside";',
  "backtick with 'single' and \"double\"",
  '\\ backslash outside',
  '/**/x',
  '/**/',
  'foo("\\\\", bar)',
  'http://example.com // not a comment start in string',
]

describe('strip-comments walker（两防线单源）', () => {
  it('stripCommentsAndStrings 与原实现逐字节等价（边界输入全集）', () => {
    for (const src of CASES) {
      expect(stripCommentsAndStrings(src)).toBe(legacyStripCommentsAndStrings(src))
    }
  })

  it('stripComments 与原实现逐字节等价（边界输入全集）', () => {
    for (const src of CASES) {
      expect(stripComments(src)).toBe(legacyStripComments(src))
    }
  })

  it('两态语义分形：字符串内容 strip 态压平、keep 态保留', () => {
    const src = 'const s = "abc";'
    expect(stripCommentsAndStrings(src)).not.toBe(stripComments(src))
    expect(stripComments(src)).toContain('"abc"')
    expect(stripCommentsAndStrings(src)).not.toContain('abc')
  })

  it('非恒绿证明：块注释闭合补位（进入/闭合各一空格）与未闭合吞段', () => {
    expect(stripCommentsAndStrings('/*x*/y')).toBe('  y')
    expect(stripCommentsAndStrings('/*never closed')).toBe(' ')
    expect(stripCommentsAndStrings('a /*x*/ b')).toBe('a    b') // 原空格 + 进入补位 + 闭合补位 + 原空格
  })
})
