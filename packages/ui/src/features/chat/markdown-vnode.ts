/**
 * 文档树 → Vue VNode 渲染器（markdown 渲染链的最后一层）。
 *
 * 为什么不再输出整串 HTML：链接语义已由文档树一次分类（LinkTarget），点击路由直接读节点
 * 携带的目标（结构化回调），不再靠 DOM closest + data-path base64 反解；同时三类可信片段
 * （shiki 高亮 / KaTeX 公式 / 既有交互组件）各自走受控渲染点，用户原始 HTML 是唯一需要
 * DOMPurify 白名单的通道——安全边界由节点类型构造性划定，而非在整串输出上猜。
 *
 * 渲染路径只读 FileReferenceService.peek 的存在性缓存（渲染期零 I/O；异步 resolve 由宿主
 * 在文件列表变化/挂载后驱动重渲染）。
 */
import { defineComponent, h } from 'vue'
import type { VNode, VNodeChild } from 'vue'
import {
  rewriteRelativeImageSrc,
  sanitizeUserHtml,
} from './markdown-sanitize'
import { scanInlineLinks } from './links/scan'
import { classifyLinkTarget } from './links/classify'
import type {
  BlockNode,
  CodeBlockNode,
  CodeInlineNode,
  HeadingNode,
  HtmlBlockNode,
  HtmlInlineNode,
  ImageNode,
  InlineNode,
  LinkNode,
  ListNode,
  MarkdownDocument,
  MathBlockNode,
  MathInlineNode,
  StreamingFenceNode,
  TableCellNode,
  TableNode,
  TableRowNode,
} from './markdown-doc-types'
import type { FileReferenceService, LinkResolutionBase, LinkTarget } from './links/types'
import type { MarkdownSegment } from './markdown-types'
import MermaidRenderer from './MermaidRenderer.vue'
import HtmlPreviewInline from './HtmlPreviewInline.vue'
import StreamingFenceBlock from './StreamingFenceBlock.vue'

export interface RenderDocTreeOptions { // oe-exempt:20261221:framework:类型契约先行——渲染管线内部接口，单实现常态（consumed by doc-tree/vnode 渲染与测试）
  /** 链接解析基准（相对路径/资源基准） */
  linkBase?: LinkResolutionBase
  /** 异步存在性服务（渲染路径只读 peek 缓存，不发起 I/O） */
  fileReferenceService?: FileReferenceService
  /** 代码块复制按钮 title 文案（宿主壳注入） */
  copyLabel?: string
  /** 图片源同步查询（复用既有 remote-host-parity E15 桥梁） */
  imageSrcLookup?: (absPath: string) => string | undefined
  /** 本地文件点击（结构化路由，替代 DOM closest / data-path base64） */
  onFileClick?: (path: string) => void
  /** 文档链接点击（外链/锚点/产物/未知目标由宿主按 LinkTarget 分流） */
  onLinkClick?: (target: LinkTarget, event?: MouseEvent) => void
}

const MAX_HEADING_LEVEL = 6
const MIN_HEADING_LEVEL = 1

/**
 * 受控可信片段渲染点：shiki 高亮 HTML / KaTeX 产出是管线自产的受控片段（不经用户输入），
 * 在此唯一组件内以 innerHTML 挂载——用户内容永远走下方 sanitizeUserHtml，不共享本通道。
 */
const TrustedHtmlFragment = defineComponent({
  name: 'TrustedHtmlFragment',
  props: {
    html: { type: String, required: true },
    tag: { type: String, default: 'div' },
  },
  setup(props) {
    return () => h(props.tag, { innerHTML: props.html })
  },
})

/**
 * 用户 HTML 节点净化（markdown-sanitize.ts 单一入口，与 HTML 输出层 renderer rule 同源同
 * 配置）。返回 null = 环境缺 DOM API 或净化异常（调用方降级为文本节点，由 Vue 文本插值
 * 转义输出，不丢内容也不输出未净化串）。
 */
function renderUserHtml(html: string, tag: 'div' | 'span', options: RenderDocTreeOptions): VNode {
  const safe = sanitizeUserHtml(html, {
    resourceBaseDir: options.linkBase?.baseDir,
    imageSrcLookup: options.imageSrcLookup,
  })
  if (safe === null) return h(tag, html)
  return h(tag, { innerHTML: safe })
}

function renderImage(node: ImageNode, options: RenderDocTreeOptions): VNode {
  const attrs: Record<string, unknown> = { alt: node.alt, src: node.src }
  if (node.title !== undefined) attrs.title = node.title
  // 相对 src 重写与 HTML 输出层（净化 hook / image rule）共用 rewriteRelativeImageSrc 单一判定
  const rewritten = rewriteRelativeImageSrc(node.src, {
    resourceBaseDir: options.linkBase?.baseDir,
    imageSrcLookup: options.imageSrcLookup,
  })
  if (rewritten) {
    if (rewritten.src !== undefined) {
      attrs.src = rewritten.src
    } else {
      // 远程未命中不产 local-file src（跨机路径错位），交宿主 hydrate 通道补齐
      delete attrs.src
    }
    if (rewritten.remoteSrc !== undefined) attrs['data-remote-src'] = rewritten.remoteSrc
  }
  return h('img', attrs)
}

function renderMathInline(node: MathInlineNode): VNode {
  if (node.renderedHtml === undefined) {
    return h('span', { class: 'md-math-inline' }, node.tex)
  }
  return h(TrustedHtmlFragment, { html: node.renderedHtml, tag: 'span' })
}

/**
 * 行内代码：白名单命中（filePaths/localBasenames，origin inline-code）的路径在 code 内
 * 拆出可点击 md-filepath 锚（与 HTML 输出层 code_inline renderer 同一 links 语义层同参，
 * 两侧行为一致）；未命中/无白名单 = 纯文本 code。渲染期纯字符串扫描，零 I/O。
 */
function renderCodeInline(node: CodeInlineNode, options: RenderDocTreeOptions): VNode {
  const base = options.linkBase
  if (!base?.filePaths?.size && !base?.localBasenames?.size) return h('code', node.code)
  const spans = scanInlineLinks(node.code, {
    filePaths: base.filePaths,
    localBasenames: base.localBasenames,
    recognizeUrls: false,
  })
  const children: VNodeChild[] = []
  let last = 0
  for (const span of spans) {
    const target = classifyLinkTarget(span.destination, { origin: 'inline-code' })
    if (target.kind !== 'file') continue
    if (span.start > last) children.push(node.code.slice(last, span.start))
    children.push(
      h(
        'a',
        {
          href: span.raw,
          class: 'md-filepath',
          onClick: (event: MouseEvent) => {
            event.preventDefault()
            options.onFileClick?.(target.path)
          },
        },
        span.raw,
      ),
    )
    last = span.end
  }
  if (children.length === 0) return h('code', node.code)
  if (last < node.code.length) children.push(node.code.slice(last))
  return h('code', children)
}

function renderMathBlock(node: MathBlockNode): VNode {
  if (node.renderedHtml === undefined) {
    return h('div', { class: 'md-math-block' }, node.tex)
  }
  return h(TrustedHtmlFragment, { html: node.renderedHtml, tag: 'div' })
}

function copyText(text: string): void {
  const clipboard = navigator.clipboard
  if (!clipboard) return
  // 复制失败静默：非关键路径，不假报成功（对齐 useCopy 的失败语义）
  void clipboard.writeText(text).catch(() => undefined)
}

function renderCodeBlock(node: CodeBlockNode, options: RenderDocTreeOptions): VNode {
  const label = node.copyLabel ?? options.copyLabel
  const buttonAttrs: Record<string, unknown> = {
    type: 'button',
    class: 'md-codeblock__copy',
    onClick: () => copyText(node.code),
  }
  if (label !== undefined) {
    buttonAttrs.title = label
    buttonAttrs['aria-label'] = label
  }
  const body =
    node.highlightedHtml === undefined
      ? h('pre', { class: 'shiki' }, [h('code', node.code)])
      : h(TrustedHtmlFragment, { html: node.highlightedHtml, tag: 'div' })
  return h('div', { class: 'md-codeblock' }, [
    h('div', { class: 'md-codeblock__header' }, [
      h('span', { class: 'md-codeblock__lang' }, node.lang),
      h('button', buttonAttrs),
    ]),
    body,
  ])
}

function renderStreamingFence(node: StreamingFenceNode): VNode {
  if (node.lang === 'html-preview') {
    return h(
      'div',
      {
        'data-testid': 'md-streaming-fence',
        class: 'my-2.5 flex items-center gap-1.5 rounded border border-border bg-surface-2 px-2.5 py-1.5',
      },
      [
        h(
          'span',
          {
            'data-testid': 'md-streaming-fence-lang',
            class: 'font-mono text-[length:var(--text-2xs)] font-semibold lowercase tracking-[0.08em] text-neutral-dim',
          },
          node.lang,
        ),
      ],
    )
  }
  const seg: MarkdownSegment = {
    type: 'streaming-fence',
    content: node.code,
    lang: node.lang,
    mermaid: node.mermaid,
  }
  return h(StreamingFenceBlock, { seg })
}

function renderHeading(node: HeadingNode, options: RenderDocTreeOptions): VNode {
  const level = Math.min(MAX_HEADING_LEVEL, Math.max(MIN_HEADING_LEVEL, Math.trunc(node.level)))
  return h(`h${level}`, renderInlines(node.children, options))
}

function renderTableRow(row: TableRowNode, options: RenderDocTreeOptions): VNode {
  return h(
    'tr',
    row.cells.map((cell: TableCellNode) =>
      h(cell.header ? 'th' : 'td', { align: cell.align ?? undefined }, renderInlines(cell.children, options)),
    ),
  )
}

function renderTable(node: TableNode, options: RenderDocTreeOptions): VNode {
  return h('table', [
    h('thead', [renderTableRow(node.head, options)]),
    h('tbody', node.rows.map((row) => renderTableRow(row, options))),
  ])
}

function renderList(node: ListNode, options: RenderDocTreeOptions): VNode {
  const items = node.items.map((item) => h('li', renderBlocks(item.children, options)))
  if (node.ordered) {
    return h('ol', { start: node.start }, items)
  }
  return h('ul', items)
}

function renderLink(node: LinkNode, options: RenderDocTreeOptions): VNode {
  const children = renderInlines(node.children, options)
  const target = node.target
  switch (target.kind) {
    case 'external':
      // 不 preventDefault：宿主在 onLinkClick 里分流（白名单主机 → openBrowser 浮层时自行
      // 拦截默认导航），普通外链放行默认 href 行为（target=_blank + setWindowOpenHandler）
      return h(
        'a',
        {
          href: target.destination,
          target: '_blank',
          rel: 'noopener noreferrer',
          title: node.title,
          onClick: (event: MouseEvent) => {
            options.onLinkClick?.(target, event)
          },
        },
        children,
      )
    case 'file': {
      // 存在性只读缓存（peek）；异步解析由宿主驱动重渲染，渲染期绝不发起 I/O
      const state = options.fileReferenceService?.peek(target, options.linkBase ?? {})
      return h(
        'a',
        {
          href: node.rawDestination,
          title: node.title,
          class: 'md-filepath',
          'data-file-status': state?.status,
          onClick: (event: MouseEvent) => {
            // 相对路径 href 不能放行默认导航（离开应用/404），结构化回调接管
            event.preventDefault()
            options.onFileClick?.(target.path)
          },
        },
        children,
      )
    }
    case 'artifact':
      return h(
        'a',
        {
          href: target.path,
          title: node.title,
          onClick: (event: MouseEvent) => {
            event.preventDefault()
            options.onLinkClick?.(target, event)
          },
        },
        children,
      )
    case 'anchor':
      return h(
        'a',
        {
          href: `#${target.anchor}`,
          title: node.title,
          onClick: (event: MouseEvent) => {
            if (!options.onLinkClick) return
            event.preventDefault()
            options.onLinkClick(target, event)
          },
        },
        children,
      )
    case 'unknown':
      // 非白名单协议（如 javascript:）不产出可点击链接，只保留展示文本
      return h('span', { class: 'md-link-unknown', title: node.title }, children)
  }
}

function renderInline(node: InlineNode, options: RenderDocTreeOptions): VNodeChild {
  switch (node.type) {
    case 'text':
      return node.text
    case 'strong':
      return h('strong', renderInlines(node.children, options))
    case 'emphasis':
      return h('em', renderInlines(node.children, options))
    case 'code_inline':
      return renderCodeInline(node, options)
    case 'link':
      return renderLink(node, options)
    case 'image':
      return renderImage(node, options)
    case 'math_inline':
      return renderMathInline(node)
    case 'html_inline':
      return renderUserHtml((node as HtmlInlineNode).html, 'span', options)
    case 'soft_break':
      return '\n'
    case 'hard_break':
      return h('br')
  }
}

function renderInlines(nodes: readonly InlineNode[], options: RenderDocTreeOptions): VNodeChild[] {
  return nodes.map((node) => renderInline(node, options))
}

function renderBlock(node: BlockNode, options: RenderDocTreeOptions): VNodeChild {
  switch (node.type) {
    case 'paragraph':
      return h('p', renderInlines(node.children, options))
    case 'heading':
      return renderHeading(node, options)
    case 'blockquote':
      return h('blockquote', renderBlocks(node.children, options))
    case 'list':
      return renderList(node, options)
    case 'table':
      return renderTable(node, options)
    case 'thematic_break':
      return h('hr')
    case 'code_block':
      return renderCodeBlock(node, options)
    case 'math_block':
      return renderMathBlock(node)
    case 'mermaid_block':
      return h(MermaidRenderer, { source: node.source })
    case 'html_preview':
      return h(HtmlPreviewInline, {
        path: node.path,
        sessionId: options.linkBase?.sessionId,
        resourceBaseDir: options.linkBase?.baseDir,
      })
    case 'streaming_fence':
      return renderStreamingFence(node)
    case 'html_block':
      return renderUserHtml((node as HtmlBlockNode).html, 'div', options)
  }
}

function renderBlocks(nodes: readonly BlockNode[], options: RenderDocTreeOptions): VNodeChild[] {
  return nodes.map((node) => renderBlock(node, options))
}

/**
 * 文档树 → Vue VNode（shiki/KaTeX 经受控可信组件；DOMPurify 只用于用户 HTML 节点）。
 * 根容器用 md-render-seg（非 md-render）：宿主组件根已有 .md-render，段容器不再携带同名
 * 类——避免 `.md-render > div` 型段级选择器把段内 div.md-codeblock 也命中成段（双重计数）。
 */
export function renderMarkdownDocTree(
  doc: MarkdownDocument,
  options: RenderDocTreeOptions = {},
): VNode {
  return h('div', { class: 'md-render-seg' }, renderBlocks(doc.children, options))
}
