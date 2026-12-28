import { describe, it, expect } from 'vitest'
import MarkdownIt from 'markdown-it'
import markdownItKatex from 'markdown-it-katex'
import { buildMarkdownDocTree } from '../../markdown-doc-tree'
import type { BuildDocTreeOptions } from '../../markdown-doc-tree'
import type {
  BlockNode,
  InlineNode,
  LinkNode,
  MarkdownDocument,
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
