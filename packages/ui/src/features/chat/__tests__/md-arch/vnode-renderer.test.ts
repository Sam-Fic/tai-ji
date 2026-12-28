// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { renderMarkdownDocTree } from '../../markdown-vnode'
import type { RenderDocTreeOptions } from '../../markdown-vnode'
import type {
  ExternalLink,
  FileRef,
  FileReferenceService,
  LinkTarget,
} from '../../links/types'
import type {
  BlockNode,
  InlineNode,
  LinkNode,
  MarkdownDocument,
  ParagraphNode,
} from '../../markdown-doc-types'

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
