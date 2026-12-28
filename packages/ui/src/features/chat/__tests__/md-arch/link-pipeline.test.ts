// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'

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
