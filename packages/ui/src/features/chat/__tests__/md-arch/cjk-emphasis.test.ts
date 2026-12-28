// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import MarkdownIt from 'markdown-it'
import markdownItKatex from 'markdown-it-katex'
import { cjkEmphasisPlugin } from '../../markdown-cjk-emphasis'
import type { CjkEmphasisOptions } from '../../markdown-cjk-emphasis'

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

function makeMd(options?: CjkEmphasisOptions): MarkdownIt {
  const md = new MarkdownIt({ html: true, linkify: false })
  md.use(cjkEmphasisPlugin, options)
  return md
}

function parseHtml(html: string): HTMLElement {
  const el = document.createElement('div')
  el.innerHTML = html
  return el
}

describe('cjkEmphasisPlugin：全角/CJK 标点前闭合', () => {
  it('**注意：**内容 → strong 闭合', () => {
    expect(makeMd().render('**注意：**内容').trim()).toBe('<p><strong>注意：</strong>内容</p>')
  })

  it('**事件中间件（waterfall）**实现 → strong 闭合', () => {
    expect(makeMd().render('**事件中间件（waterfall）**实现').trim()).toBe(
      '<p><strong>事件中间件（waterfall）</strong>实现</p>',
    )
  })

  it('**句号。**后续 → strong 闭合', () => {
    expect(makeMd().render('**句号。**后续').trim()).toBe('<p><strong>句号。</strong>后续</p>')
  })

  it('同段多个 CJK 强调均闭合', () => {
    const html = makeMd().render('**第一：**甲 **第二：**乙')
    expect(html).toContain('<strong>第一：</strong>')
    expect(html).toContain('<strong>第二：</strong>')
  })
})

describe('cjkEmphasisPlugin：ASCII 标点不误触发', () => {
  it('**Warning!**继续 → 不闭合（保持字面）', () => {
    const html = makeMd().render('**Warning!**继续')
    expect(html).not.toContain('<strong>')
    expect(html).toContain('**Warning!**继续')
  })

  it('**warning.**继续 → 不闭合（ASCII 句号不在集合）', () => {
    expect(makeMd().render('**warning.**继续')).not.toContain('<strong>')
  })

  it('自定义 closingPrecedingPunctuation 可解除该约束', () => {
    const md = makeMd({ closingPrecedingPunctuation: new Set(['!']) })
    expect(md.render('**Warning!**继续')).toContain('<strong>Warning!</strong>')
  })
})

describe('cjkEmphasisPlugin：代码 / 转义 / 数学内不误触发', () => {
  it('行内代码内保持字面', () => {
    const html = makeMd().render('`**注意：**内容`')
    expect(html).not.toContain('<strong>')
    expect(html).toContain('<code>**注意：**内容</code>')
  })

  it('转义定界符保持字面', () => {
    expect(makeMd().render('\\*\\*注意：\\*\\*内容')).not.toContain('<strong>')
  })

  it('数学块与行内公式内不触发强调', () => {
    const md = new MarkdownIt({ html: true, linkify: false }).use(markdownItKatex)
    md.use(cjkEmphasisPlugin)
    expect(md.render('$a **注意：** b$')).not.toContain('<strong>')
    expect(md.render('$$\n**注意：**\n$$')).not.toContain('<strong>')
  })
})

describe('cjkEmphasisPlugin：普通强调与链接边界不回归', () => {
  it('**url**（说明）→ strong + 全角括号在 strong 外', () => {
    const html = makeMd().render('**https://example.com/a**（说明）').trim()
    expect(html).toBe('<p><strong>https://example.com/a</strong>（说明）</p>')
  })

  it('普通 ASCII 边界强调（**bold**text）仍正常', () => {
    expect(makeMd().render('**bold**text')).toContain('<strong>bold</strong>')
  })
})

describe('markdown.ts 注册 CJK 强调后的端到端渲染', () => {
  it('**注意：**内容 → strong 闭合', async () => {
    expect(await renderMarkdown('**注意：**内容')).toContain('<strong>注意：</strong>内容')
  })

  it('CJK 强调与裸 URL 链接共存', async () => {
    const root = parseHtml(await renderMarkdown('见 **注意：**内容 与 https://example.com/a'))
    const strong = root.querySelector('strong')
    expect(strong?.textContent).toBe('注意：')
    const a = root.querySelector('a')
    expect(a?.textContent).toBe('https://example.com/a')
  })

  it('**https://example.com/a**（说明）→ strong 内链接，全角括号在外', async () => {
    const root = parseHtml(await renderMarkdown('**https://example.com/a**（说明）'))
    const strong = root.querySelector('strong')
    expect(strong?.querySelector('a')?.textContent).toBe('https://example.com/a')
    expect(strong?.nextSibling?.textContent).toBe('（说明）')
  })

  it('**事件中间件（waterfall）**实现 → strong 闭合', async () => {
    const root = parseHtml(await renderMarkdown('**事件中间件（waterfall）**实现'))
    const strong = root.querySelector('strong')
    expect(strong?.textContent).toBe('事件中间件（waterfall）')
    expect(strong?.nextSibling?.textContent).toBe('实现')
  })
})
