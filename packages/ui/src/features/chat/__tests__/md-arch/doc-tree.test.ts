// @vitest-environment jsdom
// 并簇降装载成本：vnode-renderer 一文件并入本文件（断言原样迁移）

import { describe, it, expect, vi } from 'vitest'
import MarkdownIt from 'markdown-it'
import markdownItKatex from 'markdown-it-katex'
import { mount } from '@vue/test-utils'
import { buildMarkdownDocTree } from '../../markdown-doc-tree'
import type { BuildDocTreeOptions } from '../../markdown-doc-tree'
import { renderMarkdownDocTree } from '../../markdown-vnode'
import type { RenderDocTreeOptions } from '../../markdown-vnode'
import type { ExternalLink, FileRef, FileReferenceService, LinkTarget } from '../../links/types'
import type {
  BlockNode,
  InlineNode,
  LinkNode,
  MarkdownDocument,
  ParagraphNode,
} from '../../markdown-doc-types'

const md = new MarkdownIt({ html: true, linkify: false }).use(markdownItKatex)

function tree(src: string, options?: BuildDocTreeOptions): MarkdownDocument {
  return buildMarkdownDocTree(md.parse(src, {}), options)
}

function firstBlock(doc: MarkdownDocument): BlockNode {
  const b = doc.children[0]
  if (!b) throw new Error('expected at least one block node')
  return b
}

function paragraphChildren(doc: MarkdownDocument): InlineNode[] {
  const b = firstBlock(doc)
  if (b.type !== 'paragraph') throw new Error(`expected paragraph, got ${b.type}`)
  return b.children
}

function collectLinks(nodes: readonly unknown[], out: LinkNode[] = []): LinkNode[] {
  for (const n of nodes) {
    if (!n || typeof n !== 'object') continue
    const node = n as {
      type?: unknown
      children?: unknown
      items?: unknown
      cells?: unknown
      head?: unknown
      rows?: unknown
    }
    if (node.type === 'link') out.push(n as LinkNode)
    if (Array.isArray(node.children)) collectLinks(node.children, out)
    if (Array.isArray(node.items)) collectLinks(node.items, out)
    if (Array.isArray(node.cells)) collectLinks(node.cells, out)
    if (node.head) collectLinks([node.head], out)
    if (Array.isArray(node.rows)) collectLinks(node.rows, out)
  }
  return out
}

describe('buildMarkdownDocTree：块级节点结构', () => {
  it('段落 + 强调 + 行内代码', () => {
    const doc = tree('hello **bold** `code` world')
    expect(doc.type).toBe('document')
    const children = paragraphChildren(doc)
    expect(children[0]).toEqual({ type: 'text', text: 'hello ' })
    const strong = children[1]
    expect(strong.type).toBe('strong')
    if (strong.type === 'strong') {
      expect(strong.children).toEqual([{ type: 'text', text: 'bold' }])
    }
    expect(children.find((c) => c.type === 'code_inline')).toEqual({
      type: 'code_inline',
      code: 'code',
    })
  })

  it('标题级别与文本', () => {
    const doc = tree('# Title\n\npara')
    const heading = doc.children[0]
    expect(heading.type).toBe('heading')
    if (heading.type === 'heading') {
      expect(heading.level).toBe(1)
      expect(heading.children).toEqual([{ type: 'text', text: 'Title' }])
    }
    expect(doc.children[1]?.type).toBe('paragraph')
  })

  it('无序列表与有序列表（含 start）', () => {
    const unordered = firstBlock(tree('- a\n- b'))
    expect(unordered.type).toBe('list')
    if (unordered.type === 'list') {
      expect(unordered.ordered).toBe(false)
      expect(unordered.items).toHaveLength(2)
      const first = unordered.items[0]
      const p = first.children[0]
      expect(p?.type).toBe('paragraph')
      if (p?.type === 'paragraph') expect(p.children).toEqual([{ type: 'text', text: 'a' }])
    }

    const ordered = firstBlock(tree('3. a\n4. b'))
    expect(ordered.type).toBe('list')
    if (ordered.type === 'list') {
      expect(ordered.ordered).toBe(true)
      expect(ordered.start).toBe(3)
      expect(ordered.items).toHaveLength(2)
    }
  })

  it('表格：alignments / head / rows / cell header 标记', () => {
    const block = firstBlock(tree('| a | b |\n| --- | ---: |\n| 1 | 2 |'))
    expect(block.type).toBe('table')
    if (block.type !== 'table') return
    expect(block.alignments).toEqual([null, 'right'])
    expect(block.head.cells).toHaveLength(2)
    expect(block.head.cells.every((c) => c.header)).toBe(true)
    expect(block.head.cells[0].children).toEqual([{ type: 'text', text: 'a' }])
    expect(block.head.cells[1].align).toBe('right')
    expect(block.rows).toHaveLength(1)
    expect(block.rows[0].cells).toHaveLength(2)
    expect(block.rows[0].cells.every((c) => !c.header)).toBe(true)
    expect(block.rows[0].cells[1].children).toEqual([{ type: 'text', text: '2' }])
  })

  it('引用块 / 分隔线 / 软换行', () => {
    const quote = firstBlock(tree('> quoted'))
    expect(quote.type).toBe('blockquote')
    if (quote.type === 'blockquote') expect(quote.children[0]?.type).toBe('paragraph')

    expect(firstBlock(tree('---')).type).toBe('thematic_break')

    const soft = paragraphChildren(tree('a\nb'))
    expect(soft.map((n) => n.type)).toEqual(['text', 'soft_break', 'text'])
  })

  it('围栏代码块：lang 归一与 code 原文', () => {
    const block = firstBlock(tree('```ts\nconst a = 1\n```'))
    expect(block.type).toBe('code_block')
    if (block.type === 'code_block') {
      expect(block.lang).toBe('ts')
      expect(block.code.trim()).toBe('const a = 1')
    }

    const plain = firstBlock(tree('```\nx\n```'))
    expect(plain.type).toBe('code_block')
    if (plain.type === 'code_block') expect(plain.lang).toBe('text')
  })

  it('mermaid / html-preview fence 归专用节点', () => {
    const mermaid = firstBlock(tree('```mermaid\ngraph LR\nA-->B\n```'))
    expect(mermaid.type).toBe('mermaid_block')
    if (mermaid.type === 'mermaid_block') expect(mermaid.source).toContain('graph LR')

    const preview = firstBlock(tree('```html-preview\n/tmp/a.html\n```'))
    expect(preview.type).toBe('html_preview')
    if (preview.type === 'html_preview') expect(preview.path.trim()).toBe('/tmp/a.html')
  })

  it('公式：math_block 与 math_inline', () => {
    const block = firstBlock(tree('$$\nx^2\n$$'))
    expect(block.type).toBe('math_block')
    if (block.type === 'math_block') expect(block.tex.trim()).toBe('x^2')

    const inline = paragraphChildren(tree('text $a+b$ more'))
    const math = inline.find((n) => n.type === 'math_inline')
    expect(math).toEqual({ type: 'math_inline', tex: 'a+b' })
  })

  it('用户 HTML：html_block 与 html_inline 独立节点', () => {
    const block = firstBlock(tree('<div class="x">hi</div>\n\n'))
    expect(block.type).toBe('html_block')
    if (block.type === 'html_block') expect(block.html).toContain('<div class="x">hi</div>')

    const inline = paragraphChildren(tree('a <span>s</span> b'))
    expect(inline.some((n) => n.type === 'html_inline')).toBe(true)
    const htmlNode = inline.find((n) => n.type === 'html_inline')
    if (htmlNode?.type === 'html_inline') expect(htmlNode.html).toBe('<span>')
  })
})

describe('buildMarkdownDocTree：链接节点携带 LinkTarget', () => {
  it('显式外链：ExternalLink + rawDestination 保留', () => {
    const links = collectLinks([tree('[site](https://example.com/a)')])
    expect(links).toHaveLength(1)
    expect(links[0].rawDestination).toBe('https://example.com/a')
    expect(links[0].target).toMatchObject({
      kind: 'external',
      protocol: 'https:',
      destination: 'https://example.com/a',
    })
    expect(links[0].children).toEqual([{ type: 'text', text: 'site' }])
  })

  it('显式文件链接带行号：FileRef 携带 path 与 range', () => {
    const links = collectLinks([tree('[src](src/a.ts#L24-L30)')])
    expect(links).toHaveLength(1)
    expect(links[0].rawDestination).toBe('src/a.ts#L24-L30')
    expect(links[0].target).toMatchObject({
      kind: 'file',
      path: 'src/a.ts',
      pathKind: 'relative',
      range: { startLine: 24, endLine: 30 },
      origin: 'explicit',
    })
  })

  it('锚点链接：AnchorLink', () => {
    const links = collectLinks([tree('[top](#sec)')])
    expect(links).toHaveLength(1)
    expect(links[0].target).toEqual({ kind: 'anchor', anchor: 'sec' })
  })

  it('text token 内裸 URL 生成 ExternalLink 节点（linkify 关闭）', () => {
    const children = paragraphChildren(tree('见 https://example.com/b 完'))
    expect(children.map((n) => n.type)).toEqual(['text', 'link', 'text'])
    const link = children[1]
    if (link.type === 'link') {
      expect(link.target).toMatchObject({ kind: 'external', destination: 'https://example.com/b' })
      expect(link.children).toEqual([{ type: 'text', text: 'https://example.com/b' }])
    }
  })

  it('text token 内文件路径：白名单命中才生成 FileRef 节点', () => {
    const withWhitelist = tree('见 src/a.ts 完', {
      linkBase: { filePaths: new Set(['src/a.ts']) },
    })
    const links = collectLinks([withWhitelist])
    expect(links).toHaveLength(1)
    expect(links[0].target).toMatchObject({ kind: 'file', path: 'src/a.ts' })

    const withoutWhitelist = tree('见 src/a.ts 完')
    expect(collectLinks([withoutWhitelist])).toHaveLength(0)
  })
})

describe('buildMarkdownDocTree：解析期不做存在性查询', () => {
  it('同步返回文档树，FileRef 不携带存在性状态', () => {
    const result = tree('见 [src](src/a.ts#L24)', { linkBase: { baseDir: '/repo' } })
    expect(result).not.toBeInstanceOf(Promise)
    expect(result.type).toBe('document')

    const links = collectLinks([result])
    expect(links).toHaveLength(1)
    const target = links[0].target
    expect(target.kind).toBe('file')
    const keys = Object.keys(target)
    expect(keys).not.toContain('status')
    expect(keys).not.toContain('resolutionState')
    expect(keys).not.toContain('absolutePath')
  })
})

// merged from vnode-renderer.test.ts
function doc(children: BlockNode[]): MarkdownDocument {
  return { type: 'document', children }
}

function para(children: InlineNode[]): ParagraphNode {
  return { type: 'paragraph', children }
}

function linkNode(target: LinkTarget, text: string, rawDestination: string): LinkNode {
  return {
    type: 'link',
    target,
    rawDestination,
    children: [{ type: 'text', text }],
  }
}

function mountDoc(d: MarkdownDocument, options: RenderDocTreeOptions = {}) {
  return mount({ render: () => renderMarkdownDocTree(d, options) })
}

const fileTarget: FileRef = {
  kind: 'file',
  path: 'src/a.ts',
  rawPath: 'src/a.ts',
  pathKind: 'relative',
  range: { startLine: 24 },
  origin: 'explicit',
}

const externalTarget: ExternalLink = {
  kind: 'external',
  destination: 'https://example.com/a',
  protocol: 'https:',
  host: 'example.com',
  overlayBrowser: false,
}

describe('renderMarkdownDocTree：基础节点渲染', () => {
  it('标题 / 段落 / 强调 / 行内代码 / 列表 / 表格 / 图片', () => {
    const d = doc([
      { type: 'heading', level: 2, children: [{ type: 'text', text: '标题' }] },
      para([
        { type: 'text', text: 'hello ' },
        { type: 'strong', children: [{ type: 'text', text: 'bold' }] },
        { type: 'text', text: ' ' },
        { type: 'code_inline', code: 'x = 1' },
      ]),
      {
        type: 'list',
        ordered: false,
        items: [
          { type: 'list_item', children: [para([{ type: 'text', text: 'item-1' }])] },
          { type: 'list_item', children: [para([{ type: 'text', text: 'item-2' }])] },
        ],
      },
      {
        type: 'table',
        alignments: [null, 'right'],
        head: {
          type: 'table_row',
          cells: [
            { type: 'table_cell', header: true, align: null, children: [{ type: 'text', text: 'h1' }] },
            { type: 'table_cell', header: true, align: 'right', children: [{ type: 'text', text: 'h2' }] },
          ],
        },
        rows: [
          {
            type: 'table_row',
            cells: [
              { type: 'table_cell', header: false, align: null, children: [{ type: 'text', text: 'c1' }] },
              { type: 'table_cell', header: false, align: 'right', children: [{ type: 'text', text: 'c2' }] },
            ],
          },
        ],
      },
      para([{ type: 'image', src: 'https://example.com/a.png', alt: 'pic' }]),
    ])

    const wrapper = mountDoc(d)
    expect(wrapper.find('h2').text()).toBe('标题')
    expect(wrapper.find('strong').text()).toBe('bold')
    expect(wrapper.find('code').text()).toBe('x = 1')
    expect(wrapper.findAll('ul > li')).toHaveLength(2)
    expect(wrapper.find('table').exists()).toBe(true)
    expect(wrapper.find('th').text()).toBe('h1')
    expect(wrapper.find('td').text()).toBe('c1')
    const img = wrapper.find('img')
    expect(img.attributes('alt')).toBe('pic')
    expect(img.attributes('src')).toContain('a.png')
  })
})

describe('renderMarkdownDocTree：链接节点结构化点击', () => {
  it('外链点击 → onLinkClick 收到 ExternalLink target', async () => {
    const onLinkClick = vi.fn()
    const onFileClick = vi.fn()
    const wrapper = mountDoc(doc([para([linkNode(externalTarget, 'site', 'https://example.com/a')])]), {
      onLinkClick,
      onFileClick,
    })
    const a = wrapper.find('a')
    expect(a.exists()).toBe(true)
    expect(a.text()).toBe('site')
    await a.trigger('click')
    expect(onLinkClick).toHaveBeenCalledTimes(1)
    expect(onLinkClick.mock.calls[0][0]).toMatchObject({
      kind: 'external',
      destination: 'https://example.com/a',
    })
    expect(onFileClick).not.toHaveBeenCalled()
  })

  it('文件链接点击 → onFileClick 收到路径（不依赖 data-path base64）', async () => {
    const onFileClick = vi.fn()
    const onLinkClick = vi.fn()
    const wrapper = mountDoc(doc([para([linkNode(fileTarget, 'src/a.ts', 'src/a.ts#L24')])]), {
      onFileClick,
      onLinkClick,
    })
    const a = wrapper.find('a')
    expect(a.exists()).toBe(true)
    expect(a.text()).toBe('src/a.ts')
    expect(a.attributes('data-path')).toBeUndefined()
    await a.trigger('click')
    expect(onFileClick).toHaveBeenCalledWith('src/a.ts')
    expect(onLinkClick).not.toHaveBeenCalled()
  })

  it('锚点点击 → onLinkClick 收到 AnchorLink', async () => {
    const onLinkClick = vi.fn()
    const anchorTarget: LinkTarget = { kind: 'anchor', anchor: 'sec' }
    const wrapper = mountDoc(doc([para([linkNode(anchorTarget, '跳到', '#sec')])]), { onLinkClick })
    await wrapper.find('a').trigger('click')
    expect(onLinkClick.mock.calls[0][0]).toEqual({ kind: 'anchor', anchor: 'sec' })
  })

  it('unknown 目标不产出可点击的 javascript: 外链', () => {
    const unknown: LinkTarget = {
      kind: 'unknown',
      destination: 'javascript:alert(1)',
      scheme: 'javascript',
      reason: 'scheme not allowed',
    }
    const wrapper = mountDoc(doc([para([linkNode(unknown, 'x', 'javascript:alert(1)')])]))
    expect(wrapper.text()).toContain('x')
    expect(wrapper.find('a[href^="javascript"]').exists()).toBe(false)
  })

  it('歧义文件引用呈现歧义状态（不随便选一个）', () => {
    const service: FileReferenceService = {
      peek: vi.fn(() => ({
        status: 'ambiguous' as const,
        candidates: ['/repo/a/x.ts', '/repo/b/x.ts'],
      })),
      resolve: vi.fn(),
      resolveMany: vi.fn(),
      invalidate: vi.fn(),
    }
    const wrapper = mountDoc(doc([para([linkNode(fileTarget, 'src/a.ts', 'src/a.ts#L24')])]), {
      linkBase: { baseDir: '/repo' },
      fileReferenceService: service,
    })
    expect(wrapper.find('[data-file-status="ambiguous"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('src/a.ts')
  })
})

describe('renderMarkdownDocTree：用户 HTML 节点经 DOMPurify', () => {
  it('html_block：危险标签与属性被剥除', () => {
    const d = doc([
      {
        type: 'html_block',
        html: '<div class="x" onclick="evil()">hi<script>alert(1)</script><img src="x" onerror="evil()"></div>',
      },
    ])
    const wrapper = mountDoc(d)
    expect(wrapper.find('script').exists()).toBe(false)
    expect(wrapper.find('.x').exists()).toBe(false)
    expect(wrapper.find('[onclick]').exists()).toBe(false)
    expect(wrapper.find('[onerror]').exists()).toBe(false)
    expect(wrapper.text()).toContain('hi')
  })

  it('html_inline：保留安全标签、剥除事件属性', () => {
    const d = doc([para([{ type: 'html_inline', html: '<span onclick="evil()">safe</span>' }])])
    const wrapper = mountDoc(d)
    const span = wrapper.find('span')
    expect(span.exists()).toBe(true)
    expect(span.attributes('onclick')).toBeUndefined()
    expect(span.text()).toBe('safe')
  })
})

describe('renderMarkdownDocTree：可信片段经受控组件', () => {
  it('代码块：高亮 HTML + 语言标签 + 复制按钮', () => {
    const d = doc([
      {
        type: 'code_block',
        lang: 'ts',
        code: 'const a = 1',
        highlightedHtml: '<pre class="shiki"><code>const a = 1</code></pre>',
        copyLabel: 'Copy',
      },
    ])
    const wrapper = mountDoc(d)
    expect(wrapper.find('button').exists()).toBe(true)
    expect(wrapper.text()).toContain('ts')
    expect(wrapper.html()).toContain('shiki')
    expect(wrapper.text()).toContain('const a = 1')
  })

  it('代码块无高亮产物时回退纯文本代码', () => {
    const d = doc([{ type: 'code_block', lang: 'text', code: 'plain code' }])
    const wrapper = mountDoc(d)
    expect(wrapper.text()).toContain('plain code')
  })

  it('数学块与行内公式渲染受控 KaTeX 片段', () => {
    const d = doc([
      { type: 'math_block', tex: 'x^2', renderedHtml: '<span class="katex">BLOCK-MATH</span>' },
      para([
        { type: 'math_inline', tex: 'a+b', renderedHtml: '<span class="katex">INLINE-MATH</span>' },
      ]),
    ])
    const wrapper = mountDoc(d)
    expect(wrapper.find('.katex').exists()).toBe(true)
    expect(wrapper.text()).toContain('BLOCK-MATH')
    expect(wrapper.text()).toContain('INLINE-MATH')
  })
})

describe('renderMarkdownDocTree：渲染路径只读存在性缓存（不发起 I/O）', () => {
  it('fileReferenceService 只被 peek，resolve 不被调用', () => {
    const resolve = vi.fn(() => {
      throw new Error('render must not resolve file references')
    })
    const resolveMany = vi.fn(() => {
      throw new Error('render must not resolve file references')
    })
    const service: FileReferenceService = {
      peek: vi.fn(() => ({ status: 'exists' as const, absolutePath: '/repo/src/a.ts' })),
      resolve,
      resolveMany,
      invalidate: vi.fn(),
    }
    const wrapper = mountDoc(doc([para([linkNode(fileTarget, 'src/a.ts', 'src/a.ts#L24')])]), {
      linkBase: { baseDir: '/repo' },
      fileReferenceService: service,
    })
    expect(wrapper.text()).toContain('src/a.ts')
    expect(resolve).not.toHaveBeenCalled()
    expect(resolveMany).not.toHaveBeenCalled()
  })
})
