/**
 * 文档树节点契约定型（token stream → 文档树 → Vue VNode 的中间层 SSOT）。
 *
 * 为什么要有文档树：markdown-it 产出扁平 token 流，渲染层无法只凭 token 组组件树；注入语义
 * 链接层后，链接节点直接携带 LinkTarget（结构化点击路由，替代 data-path base64 + DOM closest）；
 * shiki / KaTeX 仍产出 HTML 字符串，由 code_block / math 节点的对应字段承载、经受控可信组件渲染；
 * 用户原始 HTML 单独成节点，是唯一走 DOMPurify 白名单的通道。
 */
import type { LinkTarget } from './links/types'

export interface MarkdownDocument { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'document'
  children: BlockNode[]
}

export interface TextNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'text'
  text: string
}

export interface StrongNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'strong'
  children: InlineNode[]
}

export interface EmphasisNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'emphasis'
  children: InlineNode[]
}

export interface CodeInlineNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'code_inline'
  code: string
}

export interface LinkNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'link'
  /** 语义链接目标（一次分类；渲染与点击共用，不再重解析字符串） */
  target: LinkTarget
  /** 作者书写的原始 destination（显式链接不被裸 URL 裁剪规则改写） */
  rawDestination: string
  title?: string
  children: InlineNode[]
}

export interface ImageNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'image'
  src: string
  alt: string
  title?: string
}

export interface MathInlineNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'math_inline'
  tex: string
  /** KaTeX 产出 HTML（可信片段，经受控组件渲染；渲染失败时缺省） */
  renderedHtml?: string
}

export interface HtmlInlineNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'html_inline'
  /** 用户原始内联 HTML（唯一走 DOMPurify 白名单的通道） */
  html: string
}

export interface SoftBreakNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'soft_break'
}

export interface HardBreakNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'hard_break'
}

export type InlineNode =
  | TextNode
  | StrongNode
  | EmphasisNode
  | CodeInlineNode
  | LinkNode
  | ImageNode
  | MathInlineNode
  | HtmlInlineNode
  | SoftBreakNode
  | HardBreakNode

export interface ParagraphNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'paragraph'
  children: InlineNode[]
}

/** markdown-it heading_open 的 h1..h6 级别（数值 1 到 6） */
export type HeadingLevel = number

export interface HeadingNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'heading'
  level: HeadingLevel
  children: InlineNode[]
}

export interface BlockquoteNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'blockquote'
  children: BlockNode[]
}

export interface ListItemNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'list_item'
  children: BlockNode[]
}

export interface ListNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'list'
  ordered: boolean
  /** 有序列表起始序号（markdown start 属性）；缺省 = 1 */
  start?: number
  items: ListItemNode[]
}

export type TableAlignment = 'left' | 'center' | 'right' | null

export interface TableCellNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'table_cell'
  header: boolean
  align?: TableAlignment
  children: InlineNode[]
}

export interface TableRowNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'table_row'
  cells: TableCellNode[]
}

export interface TableNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'table'
  alignments: TableAlignment[]
  head: TableRowNode
  rows: TableRowNode[]
}

export interface ThematicBreakNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'thematic_break'
}

export interface CodeBlockNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'code_block'
  /** fence info 首词（空 info 归一为 'text'） */
  lang: string
  /** 代码原文（权威源：复制与测试都读它） */
  code: string
  /** shiki 高亮 HTML（受控可信片段）；未高亮时缺省，渲染层回退纯文本 pre>code */
  highlightedHtml?: string
  /** 复制按钮 title 文案（宿主壳注入；ui 不持文案副本） */
  copyLabel?: string
}

export interface MathBlockNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'math_block'
  tex: string
  renderedHtml?: string
}

export interface MermaidBlockNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'mermaid_block'
  source: string
}

export interface HtmlPreviewNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'html_preview'
  /** fence 载荷：被预览 HTML 文件路径（单行；合法性判定归消费组件） */
  path: string
}

export interface StreamingFenceNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'streaming_fence'
  /** fence 语言名（info 首词；空 info 归一为 'text'） */
  lang: string
  /** fence 内已到达源码 */
  code: string
  /** 是否 mermaid fence */
  mermaid: boolean
}

export interface HtmlBlockNode { // oe-exempt:20261221:framework:类型契约先行——文档树/链接语义层节点接口，VNode 渲染与点击路由的唯一消费契约（单实现常态）
  type: 'html_block'
  /** 用户原始块级 HTML（唯一走 DOMPurify 白名单的通道） */
  html: string
}

export type BlockNode =
  | ParagraphNode
  | HeadingNode
  | BlockquoteNode
  | ListNode
  | TableNode
  | ThematicBreakNode
  | CodeBlockNode
  | MathBlockNode
  | MermaidBlockNode
  | HtmlPreviewNode
  | StreamingFenceNode
  | HtmlBlockNode

export type MarkdownDocNode = MarkdownDocument | BlockNode | InlineNode
