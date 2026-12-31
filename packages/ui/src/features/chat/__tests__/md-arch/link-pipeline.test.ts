// @vitest-environment jsdom
// 并簇降装载成本：link-scan / link-resolve / trunk-link-acceptance 三文件并入本文件（断言原样迁移）

import { describe, it, expect, vi } from 'vitest'
import { scanInlineLinks } from '../../links/scan'
import { classifyLinkTarget } from '../../links/classify'
import { parseFileReferenceSuffix, resolveFileReference } from '../../links/resolve'
import { createFileReferenceService } from '../../links/file-reference-service'
import type {
  ExternalLink,
  FileRef,
  FileReferenceHost,
  InlineLinkSpan,
  LineRange,
  LinkResolutionBase,
  LinkTarget,
  UnknownLink,
} from '../../links/types'

const fakeCodeToHtml = vi.fn((code: string) => `<pre class="shiki"><code>${code}</code></pre>`)
vi.mock('shiki/core', () => ({
  createHighlighterCore: vi.fn(() =>
    Promise.resolve({
      codeToHtml: fakeCodeToHtml,
      getLoadedLanguages: () => ['typescript', 'javascript', 'vue'],
    }),
  ),
}))

import { renderMarkdown } from '../../markdown'
import type { MarkdownEnv } from '../../markdown-types'

function parseHtml(html: string): HTMLElement {
  const el = document.createElement('div')
  el.innerHTML = html
  return el
}

function decodedHref(a: Element): string {
  const raw = a.getAttribute('href') ?? ''
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw
  }
}

function allAnchors(root: Element): Element[] {
  return Array.from(root.querySelectorAll('a'))
}

function anchorByText(root: Element, text: string): Element | null {
  return allAnchors(root).find((a) => a.textContent === text) ?? null
}

function requireAnchorByText(root: Element, text: string): Element {
  const a = anchorByText(root, text)
  if (!a) throw new Error(`expected an <a> with text ${JSON.stringify(text)}`)
  return a
}

async function render(src: string, env?: MarkdownEnv): Promise<HTMLElement> {
  return parseHtml(await renderMarkdown(src, env))
}

describe('link-pipeline：关闭 linkify 后的 text token 链接识别', () => {
  it('裸 URL 仍链接化，裸域名与文件名不误判', async () => {
    const root = await render('访问 https://example.com/a 结束')
    const a = requireAnchorByText(root, 'https://example.com/a')
    expect(decodedHref(a)).toBe('https://example.com/a')
    expect(root.textContent).toContain('访问')
    expect(root.textContent).toContain('结束')

    const noLink = await render('design.md 与 www.example.com 与 foo.io')
    expect(allAnchors(noLink)).toHaveLength(0)
    expect(noLink.textContent).toContain('design.md')
  })

  it('裸 URL 全角标点边界：逗号与全角括号不进入链接', async () => {
    const comma = await render('见 https://example.com/a，下一句')
    const a1 = requireAnchorByText(comma, 'https://example.com/a')
    expect(a1.nextSibling?.textContent).toBe('，下一句')

    const paren = await render('（https://example.com/a?b=1）')
    const a2 = requireAnchorByText(paren, 'https://example.com/a?b=1')
    expect(decodedHref(a2)).toBe('https://example.com/a?b=1')
    expect(paren.textContent).toBe('（https://example.com/a?b=1）')
  })
})

describe('link-pipeline：显式 destination 分类与保留', () => {
  it('显式外链：destination 保留 + target/rel 安全属性', async () => {
    const root = await render('[site](https://example.com/x)')
    const a = requireAnchorByText(root, 'site')
    expect(decodedHref(a)).toBe('https://example.com/x')
    expect(a.getAttribute('target')).toBe('_blank')
    expect(a.getAttribute('rel') ?? '').toContain('noopener')
  })

  it('显式 destination 不被裸 URL 裁剪规则改写（全角括号保留）', async () => {
    const dest = 'https://zh.wikipedia.org/wiki/中文（消歧义）'
    const root = await render(`[wiki](${dest})`)
    expect(decodedHref(requireAnchorByText(root, 'wiki'))).toBe(dest)
  })

  it('显式文件链接带行号：渲染为可点击链接节点，不残留字面 markdown 语法', async () => {
    const root = await render('[src/a.ts](src/a.ts#L24-L30)', { filePaths: new Set(['src/a.ts']) })
    expect(anchorByText(root, 'src/a.ts')).not.toBeNull()
    expect(root.textContent).not.toContain('](src/a.ts')
  })

  it('锚点链接保留 # 锚', async () => {
    const root = await render('[跳到](#section)')
    const a = requireAnchorByText(root, '跳到')
    expect(a.getAttribute('href')).toBe('#section')
  })

  it('javascript: / data: 协议不产出可点击链接', async () => {
    for (const dest of ['javascript:alert(1)', 'data:text/html,<script>alert(1)</script>']) {
      const root = await render(`[x](${dest})`)
      const scheme = dest.slice(0, dest.indexOf(':')).toLowerCase()
      const bad = allAnchors(root).filter((a) =>
        (a.getAttribute('href') ?? '').toLowerCase().startsWith(`${scheme}:`),
      )
      expect(bad, dest).toHaveLength(0)
    }
  })
})

describe('link-pipeline：旧 filepathCoreRule / code_inline 白名单行为迁移', () => {
  it('含 / 路径与裸 basename 命中白名单才链接化，未命中保持纯文本', async () => {
    const env: MarkdownEnv = {
      filePaths: new Set(['src/a.ts']),
      localFiles: new Set(['design.md']),
    }
    const root = await render('改动在 src/a.ts 与 design.md 中，但 src/b.ts 不在', env)
    expect(anchorByText(root, 'src/a.ts')).not.toBeNull()
    expect(anchorByText(root, 'design.md')).not.toBeNull()
    expect(anchorByText(root, 'src/b.ts')).toBeNull()
    expect(root.textContent).toContain('src/b.ts')

    const noWhitelist = await render('改动在 src/a.ts 与 design.md 中')
    expect(allAnchors(noWhitelist)).toHaveLength(0)
  })

  it('反引号内路径自动链接仍工作（命中白名单才链接）', async () => {
    const withWhitelist = await render('见 `src/a.ts` 处', { filePaths: new Set(['src/a.ts']) })
    const code = withWhitelist.querySelector('code')
    expect(code?.textContent).toBe('src/a.ts')
    expect(code?.querySelector('a')?.textContent).toBe('src/a.ts')

    const withoutWhitelist = await render('见 `src/a.ts` 处')
    expect(withoutWhitelist.querySelector('code')?.textContent).toBe('src/a.ts')
    expect(withoutWhitelist.querySelector('code a')).toBeNull()
  })
})

describe('link-pipeline：代码 / 公式内不误识别', () => {
  it('围栏代码块与行内代码内不识别 URL', async () => {
    const fenced = await render('```ts\nconst u = "https://example.com/x"\n```')
    expect(allAnchors(fenced)).toHaveLength(0)
    expect(fenced.textContent).toContain('https://example.com/x')

    const inline = await render('`https://example.com/code`')
    expect(allAnchors(inline)).toHaveLength(0)
    expect(inline.querySelector('code')?.textContent).toBe('https://example.com/code')
  })

  it('数学块内不识别 URL', async () => {
    const root = await render('$$\nhttps://example.com/m\n$$')
    expect(allAnchors(root)).toHaveLength(0)
  })

  it('图片语法不产出外链锚点', async () => {
    const root = await render('![pic](https://example.com/a.png)')
    expect(root.querySelector('img')).not.toBeNull()
    expect(allAnchors(root)).toHaveLength(0)
  })
})

// merged from link-scan.test.ts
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

// merged from link-resolve.test.ts
function requireFile(target: LinkTarget): FileRef {
  if (target.kind !== 'file') throw new Error(`expected file target, got ${target.kind}`)
  return target
}

function requireExternal(target: LinkTarget): ExternalLink {
  if (target.kind !== 'external') throw new Error(`expected external target, got ${target.kind}`)
  return target
}

function requireUnknown(target: LinkTarget): UnknownLink {
  if (target.kind !== 'unknown') throw new Error(`expected unknown target, got ${target.kind}`)
  return target
}

describe('classifyLinkTarget：协议白名单', () => {
  it('https 外链：协议 / host / 非浮层 / destination 原样', () => {
    const t = classifyLinkTarget('https://example.com/a')
    expect(requireExternal(t)).toMatchObject({
      kind: 'external',
      protocol: 'https:',
      host: 'example.com',
      overlayBrowser: false,
      destination: 'https://example.com/a',
    })
  })

  it('localhost / 127.0.0.1 命中浮层浏览器，LAN IP 不命中', () => {
    expect(requireExternal(classifyLinkTarget('http://localhost:3000/x')).overlayBrowser).toBe(true)
    expect(requireExternal(classifyLinkTarget('http://127.0.0.1:8091/')).overlayBrowser).toBe(true)
    expect(requireExternal(classifyLinkTarget('http://192.168.1.202:8091/')).overlayBrowser).toBe(false)
  })

  it('mailto 归 external 且无 host', () => {
    const t = requireExternal(classifyLinkTarget('mailto:a@example.com'))
    expect(t.protocol).toBe('mailto:')
    expect(t.host).toBeUndefined()
    expect(t.overlayBrowser).toBe(false)
  })

  it('javascript: / data: / vbscript: 拒绝为 unknown（带 scheme 与 reason）', () => {
    for (const dest of [
      'javascript:alert(1)',
      'data:text/html;base64,PHNjcmlwdD4=',
      'vbscript:msgbox(1)',
    ]) {
      const t = requireUnknown(classifyLinkTarget(dest))
      expect(t.destination).toBe(dest)
      expect(t.scheme).toBe(dest.slice(0, dest.indexOf(':')))
      expect(t.reason).toBe(`scheme ${dest.slice(0, dest.indexOf(':'))}: is not allowed`)
    }
  })

  it('空 destination 归 unknown（带 reason）', () => {
    const t = requireUnknown(classifyLinkTarget(''))
    expect(t.reason).toBe('empty destination')
  })

  it('#anchor 归 AnchorLink（去掉前导 #）', () => {
    expect(classifyLinkTarget('#section-1')).toEqual({ kind: 'anchor', anchor: 'section-1' })
  })

  it('artifact 上下文归 ArtifactRef（不走协议/路径白名单）', () => {
    expect(classifyLinkTarget('/tmp/artifacts/a.html', { artifact: true })).toEqual({
      kind: 'artifact',
      path: '/tmp/artifacts/a.html',
    })
  })

  it('显式 destination 不被裸 URL 裁剪规则改写（全角括号保留）', () => {
    const dest = 'https://zh.wikipedia.org/wiki/中文（消歧义）'
    expect(requireExternal(classifyLinkTarget(dest)).destination).toBe(dest)
  })
})

describe('classifyLinkTarget：文件引用分类', () => {
  it('相对路径带行号区间', () => {
    const t = requireFile(classifyLinkTarget('src/a.ts#L24-L30'))
    expect(t).toMatchObject({
      kind: 'file',
      path: 'src/a.ts',
      rawPath: 'src/a.ts',
      pathKind: 'relative',
      range: { startLine: 24, endLine: 30 },
      origin: 'explicit',
    })
  })

  it('pathKind：absolute / home / windows-absolute', () => {
    expect(requireFile(classifyLinkTarget('/etc/hosts')).pathKind).toBe('absolute')
    expect(requireFile(classifyLinkTarget('~/notes/a.md')).pathKind).toBe('home')
    const win = requireFile(classifyLinkTarget('D:\\repo\\.github\\a.md'))
    expect(win.pathKind).toBe('windows-absolute')
    expect(win.path).toBe('D:/repo/.github/a.md')
  })

  it('origin 透传：bare / inline-code', () => {
    expect(requireFile(classifyLinkTarget('src/a.ts', { origin: 'bare' })).origin).toBe('bare')
    expect(requireFile(classifyLinkTarget('src/a.ts', { origin: 'inline-code' })).origin).toBe(
      'inline-code',
    )
  })

  it('%20 百分号解码进归一化路径', () => {
    expect(requireFile(classifyLinkTarget('src/my%20file.md')).path).toBe('src/my file.md')
  })
})

describe('parseFileReferenceSuffix', () => {
  it('行号 / 列号后缀矩阵', () => {
    const cases: ReadonlyArray<readonly [string, string, { startLine: number; endLine?: number; startColumn?: number }]> = [
      ['src/a.ts:24', 'src/a.ts', { startLine: 24 }],
      ['src/a.ts:24-30', 'src/a.ts', { startLine: 24, endLine: 30 }],
      ['src/a.ts#L24', 'src/a.ts', { startLine: 24 }],
      ['src/a.ts#L24-L30', 'src/a.ts', { startLine: 24, endLine: 30 }],
      ['src/a.ts:24:5', 'src/a.ts', { startLine: 24, startColumn: 5 }],
    ]
    for (const [raw, path, range] of cases) {
      const parsed = parseFileReferenceSuffix(raw)
      expect(parsed.path, raw).toBe(path)
      expect(parsed.range, raw).toEqual(range)
    }
  })

  it('无后缀：path 原样，range 缺省', () => {
    const parsed = parseFileReferenceSuffix('src/a.ts')
    expect(parsed.path).toBe('src/a.ts')
    expect(parsed.range).toBeUndefined()
  })

  it('Windows 反斜杠归一化为正斜杠，盘符冒号不当作行号后缀', () => {
    const parsed = parseFileReferenceSuffix('D:\\repo\\.github\\a.md')
    expect(parsed.path).toBe('D:/repo/.github/a.md')
    expect(parsed.rawPath).toBe('D:\\repo\\.github\\a.md')
    expect(parsed.range).toBeUndefined()
  })

  it('成对引号 / 尖括号包裹被剥除', () => {
    expect(parseFileReferenceSuffix('"src/my file.md"').path).toBe('src/my file.md')
    expect(parseFileReferenceSuffix("'src/a.ts'").path).toBe('src/a.ts')
    expect(parseFileReferenceSuffix('<D:\\My Files\\a.md>').path).toBe('D:/My Files/a.md')
  })

  it('%20 百分号编码解码', () => {
    expect(parseFileReferenceSuffix('src/my%20file.md').path).toBe('src/my file.md')
  })
})

describe('resolveFileReference：基准解析', () => {
  const base: LinkResolutionBase = { baseDir: '/repo/project' }

  it('相对路径按 baseDir 归一化，携带行号区间', () => {
    const ref = requireFile(classifyLinkTarget('src/a.ts#L24-L30'))
    expect(resolveFileReference(ref, base)).toMatchObject({
      path: 'src/a.ts',
      rawPath: 'src/a.ts',
      pathKind: 'relative',
      absolutePath: '/repo/project/src/a.ts',
      range: { startLine: 24, endLine: 30 },
    })
  })

  it('路径内 .. 归一化（留在 baseDir 内）', () => {
    const inside = requireFile(classifyLinkTarget('sub/../lib/x.ts'))
    expect(resolveFileReference(inside, base).absolutePath).toBe('/repo/project/lib/x.ts')

    const parent = requireFile(classifyLinkTarget('../lib/x.ts'))
    expect(resolveFileReference(parent, { baseDir: '/repo/project/sub' }).absolutePath).toBe(
      '/repo/project/lib/x.ts',
    )
  })

  it('无 baseDir 时相对路径不产绝对路径', () => {
    const ref = requireFile(classifyLinkTarget('src/a.ts'))
    expect(resolveFileReference(ref, {}).absolutePath).toBeUndefined()
  })

  it('绝对路径忽略 baseDir', () => {
    const ref = requireFile(classifyLinkTarget('/opt/x/a.ts'))
    expect(resolveFileReference(ref, base).absolutePath).toBe('/opt/x/a.ts')
  })

  it('Windows 绝对路径：归一化路径与 pathKind 保留', () => {
    const ref = requireFile(classifyLinkTarget('D:\\repo\\a.md'))
    const resolved = resolveFileReference(ref, base)
    expect(resolved.path).toBe('D:/repo/a.md')
    expect(resolved.pathKind).toBe('windows-absolute')
  })
})

interface HostSpy { // oe-exempt:20261221:test:验收测试内部 spy 装配类型，仅本文件消费
  host: FileReferenceHost
  exists: ReturnType<typeof vi.fn>
  candidatesOf: ReturnType<typeof vi.fn>
}

function makeHost(existing: readonly string[], candidates: Record<string, readonly string[]> = {}): HostSpy {
  const exists = vi.fn(async (p: string) => existing.includes(p))
  const candidatesOf = vi.fn(async (b: string) => candidates[b] ?? [])
  return { host: { exists, candidatesOf }, exists, candidatesOf }
}

describe('createFileReferenceService：异步存在性与缓存', () => {
  const base: LinkResolutionBase = { baseDir: '/repo' }

  it('peek 未解析返回 undefined；resolve 后命中缓存并回填', async () => {
    const { host, exists } = makeHost(['/repo/src/a.ts'])
    const service = createFileReferenceService(host)
    const ref = requireFile(classifyLinkTarget('src/a.ts#L24'))

    expect(service.peek(ref, base)).toBeUndefined()
    const state = await service.resolve(ref, base)
    expect(state).toMatchObject({
      status: 'exists',
      absolutePath: '/repo/src/a.ts',
      resolvedPath: 'src/a.ts',
      range: { startLine: 24 },
    })
    expect(exists).toHaveBeenCalledWith('/repo/src/a.ts')
    expect(service.peek(ref, base)).toMatchObject({ status: 'exists' })

    const again = await service.resolve(ref, base)
    expect(again.status).toBe('exists')
    expect(exists).toHaveBeenCalledTimes(1)
  })

  it('missing：宿主回答不存在', async () => {
    const { host, exists } = makeHost(['/repo/src/a.ts'])
    const service = createFileReferenceService(host)
    const state = await service.resolve(requireFile(classifyLinkTarget('src/missing.ts')), base)
    expect(state.status).toBe('missing')
    expect(state.absolutePath).toBe('/repo/src/missing.ts')
    expect(exists).toHaveBeenCalledWith('/repo/src/missing.ts')
  })

  it('相对路径无 baseDir → unavailable（带 reason）', async () => {
    const { host, exists } = makeHost([])
    const service = createFileReferenceService(host)
    const state = await service.resolve(requireFile(classifyLinkTarget('src/a.ts')), {})
    expect(state.status).toBe('unavailable')
    expect(state.reason).toBeTruthy()
    expect(exists).not.toHaveBeenCalled()
  })

  it('裸 basename：多候选 → ambiguous（candidates 全量），单候选 → exists，无候选 → missing', async () => {
    const { host, candidatesOf } = makeHost([], {
      'a.ts': ['/repo/src/a.ts', '/repo/other/a.ts'],
      'unique.ts': ['/repo/src/unique.ts'],
      'nope.ts': [],
    })
    const service = createFileReferenceService(host)

    const ambiguous = await service.resolve(requireFile(classifyLinkTarget('a.ts')), base)
    expect(ambiguous.status).toBe('ambiguous')
    expect(ambiguous.candidates).toEqual(expect.arrayContaining(['/repo/src/a.ts', '/repo/other/a.ts']))
    expect(ambiguous.candidates).toHaveLength(2)

    const unique = await service.resolve(requireFile(classifyLinkTarget('unique.ts')), base)
    expect(unique.status).toBe('exists')
    expect(unique.absolutePath).toBe('/repo/src/unique.ts')

    const none = await service.resolve(requireFile(classifyLinkTarget('nope.ts')), base)
    expect(none.status).toBe('missing')
    expect(candidatesOf).toHaveBeenCalledWith('a.ts')
  })

  it('invalidate 失效存在性缓存：peek 清空且下次 resolve 重新查询宿主', async () => {
    const { host, exists } = makeHost(['/repo/src/a.ts'])
    const service = createFileReferenceService(host)
    const ref = requireFile(classifyLinkTarget('src/a.ts'))

    await service.resolve(ref, base)
    expect(exists).toHaveBeenCalledTimes(1)

    service.invalidate()
    expect(service.peek(ref, base)).toBeUndefined()

    await service.resolve(ref, base)
    expect(exists).toHaveBeenCalledTimes(2)
  })

  it('resolveMany：按入参顺序返回批量结果', async () => {
    const { host } = makeHost(['/repo/src/a.ts'])
    const service = createFileReferenceService(host)
    const refs = [
      requireFile(classifyLinkTarget('src/a.ts')),
      requireFile(classifyLinkTarget('src/missing.ts')),
    ]
    const states = await service.resolveMany(refs, base)
    expect(states.map((s) => s.status)).toEqual(['exists', 'missing'])
  })
})

// merged from trunk-link-acceptance.test.ts
function requireAnchor(root: Element): Element {
  const a = root.querySelector('a')
  if (!a) throw new Error('expected an <a> element in rendered html')
  return a
}

function requireStrong(root: Element): Element {
  const s = root.querySelector('strong')
  if (!s) throw new Error('expected a <strong> element in rendered html')
  return s
}

describe('trunk：原句 bug 场景', () => {
  it('**http://192.168.1.202:8091/**（NUC5 控制台）→ strong 内链接，全角括号与后文完整在链接外', async () => {
    const src =
      '> 浏览器打开 **http://192.168.1.202:8091/**（NUC5 控制台）→「扫码登录 QQ 音乐」→ 手机 QQ 扫码'
    const html = await renderMarkdown(src)
    expect(html).not.toContain('**<a')

    const root = parseHtml(html)
    expect(root.querySelector('blockquote')).not.toBeNull()

    const strong = requireStrong(root)
    const a = requireAnchor(strong)
    const href = a.getAttribute('href') ?? ''
    expect(href).not.toContain('**')
    expect(href).not.toContain('（')
    expect(href).not.toContain('%EF%BC%88')
    expect(decodedHref(a)).toBe('http://192.168.1.202:8091/')
    expect(a.textContent).toBe('http://192.168.1.202:8091/')
    expect(strong.textContent).toBe('http://192.168.1.202:8091/')

    expect(strong.nextSibling?.textContent).toBe('（NUC5 控制台）→「扫码登录 QQ 音乐」→ 手机 QQ 扫码')
    expect(root.textContent).toContain('（NUC5 控制台）')
  })
})

describe('trunk：强调边界与 URL 链接化', () => {
  it('**https://example.com/a**后 → strong 内链接，后 在 strong 外', async () => {
    const root = parseHtml(await renderMarkdown('**https://example.com/a**后'))
    const strong = requireStrong(root)
    const a = requireAnchor(strong)
    expect(decodedHref(a)).toBe('https://example.com/a')
    expect(a.textContent).toBe('https://example.com/a')
    expect(strong.nextSibling?.textContent).toBe('后')
  })

  it('**https://example.com/a**。后 → strong + 句号在 strong 外', async () => {
    const root = parseHtml(await renderMarkdown('**https://example.com/a**。后'))
    const strong = requireStrong(root)
    expect(decodedHref(requireAnchor(strong))).toBe('https://example.com/a')
    expect(strong.nextSibling?.textContent).toBe('。后')
  })

  it('**https://example.com/a/**后 → 尾斜杠 URL 边界不被吞（后 不在链接内）', async () => {
    const root = parseHtml(await renderMarkdown('**https://example.com/a/**后'))
    const a = requireAnchor(root)
    expect(a.textContent).toBe('https://example.com/a/')
    expect(decodedHref(a)).toBe('https://example.com/a/')
    expect(root.textContent).toContain('后')
  })
})

describe('trunk：裸 URL 与全角标点 / emoji 边界', () => {
  it('https://example.com/a，下一句 → 逗号不进链接', async () => {
    const root = parseHtml(await renderMarkdown('https://example.com/a，下一句'))
    const a = requireAnchor(root)
    expect(a.textContent).toBe('https://example.com/a')
    expect(decodedHref(a)).toBe('https://example.com/a')
    expect(a.nextSibling?.textContent).toBe('，下一句')
  })

  it('（https://example.com/a?b=1）→ 全角括号不进链接', async () => {
    const root = parseHtml(await renderMarkdown('（https://example.com/a?b=1）'))
    const a = requireAnchor(root)
    expect(a.textContent).toBe('https://example.com/a?b=1')
    expect(decodedHref(a)).toBe('https://example.com/a?b=1')
    expect(root.textContent).toBe('（https://example.com/a?b=1）')
  })

  it('https://example.com/a😀下一句 → emoji 终止链接', async () => {
    const root = parseHtml(await renderMarkdown('https://example.com/a😀下一句'))
    const a = requireAnchor(root)
    expect(a.textContent).toBe('https://example.com/a')
    expect(a.nextSibling?.textContent).toBe('😀下一句')
  })

  it('https://zh.wikipedia.org/wiki/中文（消歧义）→ 中文路径保留在链接内，全角括号在链接外', async () => {
    const root = parseHtml(await renderMarkdown('https://zh.wikipedia.org/wiki/中文（消歧义）'))
    const a = requireAnchor(root)
    expect(a.textContent).toBe('https://zh.wikipedia.org/wiki/中文')
    expect(decodedHref(a)).toBe('https://zh.wikipedia.org/wiki/中文')
    expect(a.nextSibling?.textContent).toBe('（消歧义）')
  })

  it('https://zh.wikipedia.org/wiki/中文页面 → 中文路径完整保留', async () => {
    const root = parseHtml(await renderMarkdown('https://zh.wikipedia.org/wiki/中文页面'))
    const a = requireAnchor(root)
    expect(a.textContent).toBe('https://zh.wikipedia.org/wiki/中文页面')
  })
})

describe('trunk：显式 destination 不被裸 URL 裁剪规则改写', () => {
  it('[wiki](https://zh.wikipedia.org/wiki/中文（消歧义）) → destination 原样保留', async () => {
    const dest = 'https://zh.wikipedia.org/wiki/中文（消歧义）'
    const root = parseHtml(await renderMarkdown(`[wiki](${dest})`))
    const a = requireAnchor(root)
    expect(a.textContent).toBe('wiki')
    expect(decodedHref(a)).toBe(dest)
  })
})

describe('trunk：代码与公式内不误识别链接', () => {
  it('行内代码里的 ** 与 URL 保持代码原样', async () => {
    const root = parseHtml(await renderMarkdown('`**https://example.com/code**（`'))
    const code = root.querySelector('code')
    expect(code?.textContent).toBe('**https://example.com/code**（')
    expect(root.querySelector('a')).toBeNull()
  })

  it('围栏代码块内不识别链接', async () => {
    const root = parseHtml(await renderMarkdown('```\nhttps://example.com/fenced\n```'))
    expect(root.querySelector('a')).toBeNull()
    expect(root.querySelector('pre')?.textContent).toContain('https://example.com/fenced')
  })

  it('数学块内不识别链接', async () => {
    const root = parseHtml(await renderMarkdown('$$\nhttps://example.com/m\n$$'))
    expect(root.querySelector('a')).toBeNull()
    expect(root.querySelector('.katex, .katex-display')).not.toBeNull()
  })
})
