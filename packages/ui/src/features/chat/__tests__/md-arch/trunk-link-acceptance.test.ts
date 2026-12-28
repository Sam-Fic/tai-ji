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
