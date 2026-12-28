import { describe, it, expect } from 'vitest'
import { scanInlineLinks } from '../../links/scan'
import type { InlineLinkSpan, LineRange } from '../../links/types'

function expectSpanInvariant(text: string, spans: InlineLinkSpan[]): void {
  for (const s of spans) {
    expect(text.slice(s.start, s.end)).toBe(s.raw)
    expect(s.start).toBeGreaterThanOrEqual(0)
    expect(s.end).toBeGreaterThan(s.start)
  }
}

function expectSingleUrl(text: string, expected: string): InlineLinkSpan {
  const spans = scanInlineLinks(text)
  expect(spans, `spans of ${JSON.stringify(text)}`).toHaveLength(1)
  const s = spans[0]
  expect(s.kind).toBe('url')
  expect(s.destination).toBe(expected)
  expect(s.raw).toBe(expected)
  expectSpanInvariant(text, spans)
  return s
}

describe('scanInlineLinks：裸 URL 边界', () => {
  it('基本命中：位置、raw 与 destination 一致', () => {
    const text = '访问 https://example.com/a 结束'
    const spans = scanInlineLinks(text)
    expect(spans).toHaveLength(1)
    const s = spans[0]
    const start = text.indexOf('https://')
    expect(s.kind).toBe('url')
    expect(s.start).toBe(start)
    expect(s.end).toBe(start + 'https://example.com/a'.length)
    expect(s.raw).toBe('https://example.com/a')
    expect(s.destination).toBe('https://example.com/a')
    expectSpanInvariant(text, spans)
  })

  it('text token 不含语法符号：** 不被当作 URL 内容', () => {
    const text = '**https://example.com/a**'
    const spans = scanInlineLinks(text)
    expect(spans).toHaveLength(1)
    expect(spans[0].start).toBe(2)
    expect(spans[0].raw).toBe('https://example.com/a')
    expectSpanInvariant(text, spans)
  })

  it('空白 / < / > 终止', () => {
    expectSingleUrl('https://example.com/a 后续', 'https://example.com/a')
    expectSingleUrl('<https://example.com/a>', 'https://example.com/a')
    expectSingleUrl('https://example.com/a>tail', 'https://example.com/a')
  })

  it('Unicode 标点与 emoji 终止', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['https://example.com/a，下一句', 'https://example.com/a'],
      ['https://example.com/a。下一句', 'https://example.com/a'],
      ['https://example.com/a、下一句', 'https://example.com/a'],
      ['https://example.com/a；下一句', 'https://example.com/a'],
      ['https://example.com/a「引用」', 'https://example.com/a'],
      ['https://example.com/a😀下一句', 'https://example.com/a'],
    ]
    for (const [text, expected] of cases) expectSingleUrl(text, expected)
  })

  it('ASCII 括号平衡：成对括号保留在 URL 内，外层不配对括号不进入 URL', () => {
    const balanced = 'https://en.wikipedia.org/wiki/Foo_(bar)'
    expectSingleUrl(balanced, balanced)
    expectSingleUrl(`（见 ${balanced}）`, balanced)
    expectSingleUrl('(https://example.com/a)', 'https://example.com/a')
  })

  it('尾部标点裁剪：. , *', () => {
    for (const [text, expected] of [
      ['https://example.com/a.', 'https://example.com/a'],
      ['https://example.com/a,', 'https://example.com/a'],
      ['https://example.com/a*', 'https://example.com/a'],
      ['https://example.com/a, 下一句', 'https://example.com/a'],
    ] as ReadonlyArray<readonly [string, string]>) {
      expectSingleUrl(text, expected)
    }
  })

  it('中文路径允许保留，中文排版标点终止', () => {
    expectSingleUrl('https://zh.wikipedia.org/wiki/中文页面', 'https://zh.wikipedia.org/wiki/中文页面')
    expectSingleUrl('https://zh.wikipedia.org/wiki/中文（消歧义）', 'https://zh.wikipedia.org/wiki/中文')
  })

  it('无 scheme 的裸域名与文件名不识别为 URL', () => {
    expect(scanInlineLinks('www.example.com/a')).toEqual([])
    expect(scanInlineLinks('design.md 与 foo.io')).toEqual([])
  })
})

describe('scanInlineLinks：文件路径候选（白名单门禁）', () => {
  it('filePaths 命中才产出 file-path span', () => {
    const options = { filePaths: new Set(['src/a.ts']) }
    const text = '见 src/a.ts 的改动'
    const spans = scanInlineLinks(text, options)
    expect(spans).toHaveLength(1)
    expect(spans[0].kind).toBe('file-path')
    expect(spans[0].start).toBe(text.indexOf('src/a.ts'))
    expect(spans[0].raw).toBe('src/a.ts')
    expect(spans[0].destination).toBe('src/a.ts')
    expect(spans[0].range).toBeUndefined()
    expectSpanInvariant(text, spans)
  })

  it('白名单缺省或未命中 → 不产出文件路径 span', () => {
    expect(scanInlineLinks('见 src/a.ts 的改动')).toEqual([])
    expect(scanInlineLinks('见 src/a.ts 的改动', { filePaths: new Set(['src/b.ts']) })).toEqual([])
  })

  it('行号后缀：:24 / :24-30 / #L24 / #L24-L30 / :24:5', () => {
    const options = { filePaths: new Set(['src/a.ts']) }
    const cases: ReadonlyArray<readonly [string, string, LineRange]> = [
      ['src/a.ts:24', 'src/a.ts', { startLine: 24 }],
      ['src/a.ts:24-30', 'src/a.ts', { startLine: 24, endLine: 30 }],
      ['src/a.ts#L24', 'src/a.ts', { startLine: 24 }],
      ['src/a.ts#L24-L30', 'src/a.ts', { startLine: 24, endLine: 30 }],
      ['src/a.ts:24:5', 'src/a.ts', { startLine: 24, startColumn: 5 }],
    ]
    for (const [text, destination, range] of cases) {
      const spans = scanInlineLinks(text, options)
      expect(spans, text).toHaveLength(1)
      expect(spans[0].kind).toBe('file-path')
      expect(spans[0].destination).toBe(destination)
      expect(spans[0].range).toEqual(range)
      expectSpanInvariant(text, spans)
    }
  })

  it('行号后缀后紧跟中文标点：标点不进入 span', () => {
    const options = { filePaths: new Set(['src/a.ts']) }
    const text = '见 src/a.ts:24。后续'
    const spans = scanInlineLinks(text, options)
    expect(spans).toHaveLength(1)
    expect(spans[0].raw).toBe('src/a.ts:24')
    expect(spans[0].destination).toBe('src/a.ts')
    expect(spans[0].range).toEqual({ startLine: 24 })
    expectSpanInvariant(text, spans)
  })

  it('裸 basename：localBasenames 命中才产出 basename span', () => {
    const options = { localBasenames: new Set(['design.md']) }
    const text = '见 design.md 说明'
    const spans = scanInlineLinks(text, options)
    expect(spans).toHaveLength(1)
    expect(spans[0].kind).toBe('basename')
    expect(spans[0].raw).toBe('design.md')
    expect(spans[0].destination).toBe('design.md')
    expect(spans[0].start).toBe(text.indexOf('design.md'))
    expectSpanInvariant(text, spans)

    expect(scanInlineLinks('见 design.md 说明')).toEqual([])
    expect(scanInlineLinks('见 design.md 说明', { localBasenames: new Set(['other.md']) })).toEqual([])
  })

  it('basename 行号后缀：design.md:12', () => {
    const text = '见 design.md:12 说明'
    const spans = scanInlineLinks(text, { localBasenames: new Set(['design.md']) })
    expect(spans).toHaveLength(1)
    expect(spans[0].kind).toBe('basename')
    expect(spans[0].destination).toBe('design.md')
    expect(spans[0].range).toEqual({ startLine: 12 })
  })

  it('recognizeUrls:false 关闭 URL 通道，文件路径通道仍工作', () => {
    const text = 'https://example.com/a 与 src/a.ts'
    const spans = scanInlineLinks(text, {
      recognizeUrls: false,
      filePaths: new Set(['src/a.ts']),
    })
    expect(spans).toHaveLength(1)
    expect(spans[0].kind).toBe('file-path')
    expect(spans[0].destination).toBe('src/a.ts')
  })

  it('多命中按位置升序', () => {
    const text = 'https://example.com/a 与 src/a.ts 与 design.md'
    const spans = scanInlineLinks(text, {
      filePaths: new Set(['src/a.ts']),
      localBasenames: new Set(['design.md']),
    })
    expect(spans.map((s) => s.kind)).toEqual(['url', 'file-path', 'basename'])
    for (let i = 1; i < spans.length; i++) expect(spans[i].start).toBeGreaterThan(spans[i - 1].end)
    expectSpanInvariant(text, spans)
  })
})
