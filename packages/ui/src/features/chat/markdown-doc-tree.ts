import type Token from 'markdown-it/lib/token.mjs'
import { classifyLinkTarget } from './links/classify'
import { scanInlineLinks } from './links/scan'
import type { FileRef, InlineLinkSpan, LinkResolutionBase, LinkTarget } from './links/types'
import type {
  BlockNode,
  ImageNode,
  InlineNode,
  LinkNode,
  ListNode,
  ListItemNode,
  MarkdownDocument,
  StreamingFenceNode,
  TableAlignment,
  TableCellNode,
  TableNode,
  TableRowNode,
} from './markdown-doc-types'

export interface BuildDocTreeOptions { // oe-exempt:20261221:framework:类型契约先行——渲染管线内部接口，单实现常态（consumed by doc-tree/vnode 渲染与测试）
  /** 链接解析基准（白名单/基准目录）：只影响文本节点内的链接识别产物，不触发存在性查询 */
  linkBase?: LinkResolutionBase
}

/** 顶层块节点与其 token 区间（buildMarkdownDocTreeWithSpans 产物；切段用） */
export interface DocTreeSpan { // oe-exempt:20261221:framework:类型契约先行——渲染管线内部接口，单实现常态（consumed by doc-tree/vnode 渲染与测试）
  node: BlockNode
  /** 该块消耗的顶层 token 区间 [start, end)（appendBlock 推进量，含开/闭 token） */
  start: number
  end: number
}

export interface DocTreeWithSpans { // oe-exempt:20261221:framework:类型契约先行——渲染管线内部接口，单实现常态（consumed by doc-tree/vnode 渲染与测试）
  document: MarkdownDocument
  /** 顶层块序（与 document.children 同序同引用）+ 各块 token 区间 */
  spans: DocTreeSpan[]
}

const HEADING_MAX_LEVEL = 6

interface BlockParseResult { // oe-exempt:20261221:framework:类型契约先行——渲染管线内部接口，单实现常态（consumed by doc-tree/vnode 渲染与测试）
  nodes: BlockNode[]
  next: number
}

interface InlineParseResult { // oe-exempt:20261221:framework:类型契约先行——渲染管线内部接口，单实现常态（consumed by doc-tree/vnode 渲染与测试）
  nodes: InlineNode[]
  next: number
}

/** fence info 首词（空 info 归一为空串；markdown.ts 的 fence 规则与高亮预解析共用同一判定） */
export function firstWord(info: string): string {
  const trimmed = info.trim()
  if (trimmed === '') return ''
  return trimmed.split(/\s+/)[0] ?? ''
}

function headingLevelOf(tag: string): number {
  const parsed = Number(tag.slice(1))
  return Number.isFinite(parsed) && parsed >= 1 && parsed <= HEADING_MAX_LEVEL ? parsed : 1
}

function alignmentOf(token: Token): TableAlignment {
  const style = token.attrGet('style')
  if (!style) return null
  const match = /text-align\s*:\s*(left|center|right)/.exec(style)
  const value = match?.[1]
  if (value === 'left' || value === 'center' || value === 'right') return value
  return null
}

function fenceNode(token: Token): BlockNode {
  const lang = firstWord(token.info)
  const lower = lang.toLowerCase()
  if (lower === 'mermaid') return { type: 'mermaid_block', source: token.content }
  if (lower === 'html-preview') return { type: 'html_preview', path: token.content }
  return { type: 'code_block', lang: lang === '' ? 'text' : lang, code: token.content }
}

function streamingFenceNode(token: Token): StreamingFenceNode {
  const lang = firstWord(token.info)
  const normalized = lang === '' ? 'text' : lang
  return {
    type: 'streaming_fence',
    lang: normalized,
    code: token.content,
    mermaid: normalized.toLowerCase() === 'mermaid',
  }
}

function buildBareLinkNode(span: InlineLinkSpan): LinkNode {
  const target = classifyLinkTarget(span.destination, { origin: 'bare' })
  const withRange: LinkTarget =
    span.range && target.kind === 'file' && !target.range
      ? { ...target, range: span.range }
      : target
  return {
    type: 'link',
    target: withRange,
    rawDestination: span.raw,
    children: [{ type: 'text', text: span.raw }],
  }
}

function buildTextNodes(
  text: string,
  options: BuildDocTreeOptions,
  insideLink: boolean,
): InlineNode[] {
  if (text === '') return []
  if (insideLink) return [{ type: 'text', text }]
  const linkBase = options.linkBase
  const spans = scanInlineLinks(text, {
    filePaths: linkBase?.filePaths,
    localBasenames: linkBase?.localBasenames,
  })
  if (spans.length === 0) return [{ type: 'text', text }]
  const nodes: InlineNode[] = []
  let last = 0
  for (const span of spans) {
    if (span.start > last) {
      nodes.push({ type: 'text', text: text.slice(last, span.start) })
    }
    nodes.push(buildBareLinkNode(span))
    last = span.end
  }
  if (last < text.length) {
    nodes.push({ type: 'text', text: text.slice(last) })
  }
  return nodes
}

/** inline 单 token 处理器上下文（index = 当前 token 下标；tokens 供复合 span 递归消费）。 */
interface InlineTokenScope {
  tokens: readonly Token[]
  token: Token
  index: number
  options: BuildDocTreeOptions
  insideLink: boolean
}

type InlineTokenHandler = (scope: InlineTokenScope) => InlineParseResult

/** 复合 span（strong/em/link）的子序列解析（闭 token 停止，next 越过闭 token）。 */
function parseSpanUntil(scope: InlineTokenScope, closeType: string, insideLink: boolean): InlineParseResult {
  return parseInlineTokens(scope.tokens, scope.index + 1, closeType, scope.options, insideLink)
}

function strongTokenHandler(scope: InlineTokenScope): InlineParseResult {
  const inner = parseSpanUntil(scope, 'strong_close', scope.insideLink)
  return { nodes: [{ type: 'strong', children: inner.nodes }], next: inner.next }
}

function emphasisTokenHandler(scope: InlineTokenScope): InlineParseResult {
  const inner = parseSpanUntil(scope, 'em_close', scope.insideLink)
  return { nodes: [{ type: 'emphasis', children: inner.nodes }], next: inner.next }
}

function linkTokenHandler(scope: InlineTokenScope): InlineParseResult {
  const href = scope.token.attrGet('href') ?? ''
  const title = scope.token.attrGet('title')
  const inner = parseSpanUntil(scope, 'link_close', true)
  const node: LinkNode = {
    type: 'link',
    target: classifyLinkTarget(href, { origin: 'explicit' }),
    rawDestination: href,
    children: inner.nodes,
  }
  if (title !== null) node.title = title
  return { nodes: [node], next: inner.next }
}

/** markdown.ts 装配实例的 linksCoreRule 产物（裸路径命中白名单后替换成的单 token）。
 *  裸 md 实例（doc-tree.test）不产此 token——text token 由 buildTextNodes 扫描，两路
 *  产物同构（LinkNode）。content = 归一化路径（去后缀），meta.label = 原文（含行号
 *  后缀）——target 用 label 原文重新分类（classify 内部剥后缀 → path + range 全保留）。 */
function trustedInlineTokenHandler(scope: InlineTokenScope): InlineParseResult {
  const label = readFileLinkLabel(scope.token)
  return {
    nodes: [{
      type: 'link',
      target: classifyLinkTarget(label, { origin: 'bare' }),
      rawDestination: label,
      children: [{ type: 'text', text: label }],
    }],
    next: scope.index + 1,
  }
}

function imageTokenHandler(scope: InlineTokenScope): InlineParseResult {
  const title = scope.token.attrGet('title')
  const node: ImageNode = { type: 'image', src: scope.token.attrGet('src') ?? '', alt: scope.token.content }
  if (title !== null) node.title = title
  return { nodes: [node], next: scope.index + 1 }
}

/** 单节点叶子 token：恰好消费一个 token、产一个节点。 */
function leafToken(scope: InlineTokenScope, node: InlineNode): InlineParseResult {
  return { nodes: [node], next: scope.index + 1 }
}

/** 未知 token 兜底：有 content 按纯文本保留，无 content 静默跳过（只推进游标）。 */
function fallbackTokenHandler(scope: InlineTokenScope): InlineParseResult {
  const nodes: InlineNode[] = scope.token.content ? [{ type: 'text', text: scope.token.content }] : []
  return { nodes, next: scope.index + 1 }
}

const INLINE_TOKEN_HANDLERS: Record<string, InlineTokenHandler> = {
  text: (scope) => ({ nodes: buildTextNodes(scope.token.content, scope.options, scope.insideLink), next: scope.index + 1 }),
  strong_open: strongTokenHandler,
  em_open: emphasisTokenHandler,
  link_open: linkTokenHandler,
  code_inline: (scope) => leafToken(scope, { type: 'code_inline', code: scope.token.content }),
  md_trusted_inline: trustedInlineTokenHandler,
  image: imageTokenHandler,
  math_inline: (scope) => leafToken(scope, { type: 'math_inline', tex: scope.token.content }),
  html_inline: (scope) => leafToken(scope, { type: 'html_inline', html: scope.token.content }),
  softbreak: (scope) => leafToken(scope, { type: 'soft_break' }),
  hardbreak: (scope) => leafToken(scope, { type: 'hard_break' }),
}

function parseInlineTokens(
  tokens: readonly Token[],
  start: number,
  stopType: string | null,
  options: BuildDocTreeOptions,
  insideLink: boolean,
): InlineParseResult {
  const nodes: InlineNode[] = []
  let i = start
  while (i < tokens.length) {
    const token = tokens[i]
    if (!token) break
    if (stopType !== null && token.type === stopType) return { nodes, next: i + 1 }
    const handler = INLINE_TOKEN_HANDLERS[token.type] ?? fallbackTokenHandler
    const parsed = handler({ tokens, token, index: i, options, insideLink })
    nodes.push(...parsed.nodes)
    i = parsed.next
  }
  return { nodes, next: i }
}

function collectInlineUntil(
  tokens: readonly Token[],
  start: number,
  closeType: string,
  options: BuildDocTreeOptions,
): InlineParseResult {
  const children: InlineNode[] = []
  let i = start
  while (i < tokens.length) {
    const token = tokens[i]
    if (!token) break
    if (token.type === closeType) return { nodes: children, next: i + 1 }
    if (token.type === 'inline') {
      const parsed = parseInlineTokens(token.children ?? [], 0, null, options, false)
      children.push(...parsed.nodes)
    }
    i += 1
  }
  return { nodes: children, next: i }
}

/** token.meta 的非结构化 label 槽读取（md_trusted_inline 展示文本；缺省回退 content） */
function readFileLinkLabel(token: Token): string {
  const meta: unknown = token.meta
  if (typeof meta === 'object' && meta !== null && 'label' in meta) {
    const label: unknown = (meta as { label?: unknown }).label
    if (typeof label === 'string') return label
  }
  return token.content
}

function parseList(
  tokens: readonly Token[],
  start: number,
  ordered: boolean,
  options: BuildDocTreeOptions,
): { node: ListNode; next: number } {
  const open = tokens[start]
  const startAttr = open ? open.attrGet('start') : null
  const closeType = ordered ? 'ordered_list_close' : 'bullet_list_close'
  const items: ListItemNode[] = []
  let i = start + 1
  while (i < tokens.length) {
    const token = tokens[i]
    if (!token) break
    if (token.type === closeType) {
      i += 1
      break
    }
    if (token.type === 'list_item_open') {
      const inner = parseBlocks(tokens, i + 1, 'list_item_close', options)
      items.push({ type: 'list_item', children: inner.nodes })
      i = inner.next
      continue
    }
    i += 1
  }
  const node: ListNode = { type: 'list', ordered, items }
  if (ordered && startAttr !== null) {
    const parsedStart = Number(startAttr)
    if (Number.isFinite(parsedStart)) node.start = parsedStart
  }
  return { node, next: i }
}

interface RawCell { // oe-exempt:20261221:framework:类型契约先行——渲染管线内部接口，单实现常态（consumed by doc-tree/vnode 渲染与测试）
  header: boolean
  align: TableAlignment
  children: InlineNode[]
}

interface RawRow { // oe-exempt:20261221:framework:类型契约先行——渲染管线内部接口，单实现常态（consumed by doc-tree/vnode 渲染与测试）
  cells: RawCell[]
}

/** 表格 token 流扫描的可变状态（行/单元格游标；inline 内容就地归集）。 */
interface TableScanState {
  rows: RawRow[]
  currentRow: RawRow | null
  currentCell: RawCell | null
}

/** 行生命周期 token（tr 开/闭）落地到扫描状态。 */
function applyTableRowToken(token: Token, state: TableScanState): void {
  if (token.type === 'tr_open') {
    state.currentRow = { cells: [] }
    return
  }
  if (token.type === 'tr_close') {
    if (state.currentRow) state.rows.push(state.currentRow)
    state.currentRow = null
  }
}

/** 单元格生命周期 + 内容 token（th/td 开/闭、inline）落地到扫描状态。 */
function applyTableCellToken(token: Token, state: TableScanState, options: BuildDocTreeOptions): void {
  switch (token.type) {
    case 'th_open':
    case 'td_open':
      state.currentCell = {
        header: token.type === 'th_open',
        align: alignmentOf(token),
        children: [],
      }
      break
    case 'th_close':
    case 'td_close':
      if (state.currentCell && state.currentRow) state.currentRow.cells.push(state.currentCell)
      state.currentCell = null
      break
    case 'inline':
      if (state.currentCell) {
        const parsed = parseInlineTokens(token.children ?? [], 0, null, options, false)
        state.currentCell.children.push(...parsed.nodes)
      }
      break
    default:
      break
  }
}

function applyTableToken(token: Token, state: TableScanState, options: BuildDocTreeOptions): void {
  if (token.type === 'tr_open' || token.type === 'tr_close') {
    applyTableRowToken(token, state)
    return
  }
  applyTableCellToken(token, state, options)
}

/** 扫描态 → 表格节点（首行为 head，列对齐取首行单元格，body 单元格逐列回填缺省对齐）。 */
function buildTableNode(rows: RawRow[], next: number): { node: TableNode; next: number } {
  const headRow = rows[0]
  const alignments: TableAlignment[] = (headRow?.cells ?? []).map((cell) => cell.align)
  const toRow = (row: RawRow): TableRowNode => ({
    type: 'table_row',
    cells: row.cells.map((cell, col): TableCellNode => ({
      type: 'table_cell',
      header: cell.header,
      align: cell.align ?? alignments[col] ?? null,
      children: cell.children,
    })),
  })
  const head = toRow(headRow ?? { cells: [] })
  const bodyRows = rows.slice(1).map(toRow)
  return {
    node: { type: 'table', alignments, head, rows: bodyRows },
    next,
  }
}

function parseTable(
  tokens: readonly Token[],
  start: number,
  options: BuildDocTreeOptions,
): { node: TableNode; next: number } {
  const state: TableScanState = { rows: [], currentRow: null, currentCell: null }
  let i = start + 1
  while (i < tokens.length) {
    const token = tokens[i]
    if (!token) break
    if (token.type === 'table_close') {
      i += 1
      break
    }
    applyTableToken(token, state, options)
    i += 1
  }
  return buildTableNode(state.rows, i)
}

function appendBlock(
  tokens: readonly Token[],
  index: number,
  token: Token,
  nodes: BlockNode[],
  options: BuildDocTreeOptions,
): number {
  switch (token.type) {
    case 'paragraph_open': {
      const parsed = collectInlineUntil(tokens, index + 1, 'paragraph_close', options)
      nodes.push({ type: 'paragraph', children: parsed.nodes })
      return parsed.next
    }
    case 'heading_open': {
      const level = headingLevelOf(token.tag)
      const parsed = collectInlineUntil(tokens, index + 1, 'heading_close', options)
      nodes.push({ type: 'heading', level, children: parsed.nodes })
      return parsed.next
    }
    case 'blockquote_open': {
      const inner = parseBlocks(tokens, index + 1, 'blockquote_close', options)
      nodes.push({ type: 'blockquote', children: inner.nodes })
      return inner.next
    }
    case 'bullet_list_open':
    case 'ordered_list_open': {
      const parsed = parseList(tokens, index, token.type === 'ordered_list_open', options)
      nodes.push(parsed.node)
      return parsed.next
    }
    case 'table_open': {
      const parsed = parseTable(tokens, index, options)
      nodes.push(parsed.node)
      return parsed.next
    }
    case 'hr':
      nodes.push({ type: 'thematic_break' })
      return index + 1
    case 'fence':
      nodes.push(fenceNode(token))
      return index + 1
    case 'code_block':
      nodes.push({ type: 'code_block', lang: 'text', code: token.content })
      return index + 1
    case 'math_block':
      nodes.push({ type: 'math_block', tex: token.content })
      return index + 1
    case 'html_block':
      nodes.push({ type: 'html_block', html: token.content })
      return index + 1
    case 'streaming_fence':
      nodes.push(streamingFenceNode(token))
      return index + 1
    default:
      return index + 1
  }
}

function parseBlocks(
  tokens: readonly Token[],
  start: number,
  stopType: string | null,
  options: BuildDocTreeOptions,
): BlockParseResult {
  const nodes: BlockNode[] = []
  let i = start
  while (i < tokens.length) {
    const token = tokens[i]
    if (!token) break
    if (stopType !== null && token.type === stopType) return { nodes, next: i + 1 }
    i = appendBlock(tokens, i, token, nodes, options)
  }
  return { nodes, next: i }
}

function parseBlocksWithSpans(
  tokens: readonly Token[],
  options: BuildDocTreeOptions,
): { nodes: BlockNode[]; spans: DocTreeSpan[] } {
  const nodes: BlockNode[] = []
  const spans: DocTreeSpan[] = []
  let i = 0
  while (i < tokens.length) {
    const token = tokens[i]
    if (!token) break
    const start = i
    i = appendBlock(tokens, i, token, nodes, options)
    const node = nodes[nodes.length - 1]
    // appendBlock 未产节点的 token（front_matter 等）不进 spans；node 一定存在（产节点时）
    if (node && i > start) spans.push({ node, start, end: i })
  }
  return { nodes, spans }
}

/** markdown-it token stream → 文档树（纯函数；不做存在性查询） */
export function buildMarkdownDocTree(
  tokens: readonly Token[],
  options: BuildDocTreeOptions = {},
): MarkdownDocument {
  const parsed = parseBlocks(tokens, 0, null, options)
  return { type: 'document', children: parsed.nodes }
}

/**
 * 同 buildMarkdownDocTree，另带每个顶层块节点的 token 区间：切段层（renderMarkdownSegments）
 * 对「连续非独立段块」聚合后用 token 子序列独立渲染 HTML（text 段 content），保证段切分与
 * 文档树同源同序（占位正则切分已退役——用户 HTML 里恰好出现占位 div 字面量会误切）。
 */
export function buildMarkdownDocTreeWithSpans(
  tokens: readonly Token[],
  options: BuildDocTreeOptions = {},
): DocTreeWithSpans {
  const parsed = parseBlocksWithSpans(tokens, options)
  return { document: { type: 'document', children: parsed.nodes }, spans: parsed.spans }
}

/**
 * 收集文档树中的文件引用（kind === 'file' 的 LinkTarget）：宿主（MarkdownRenderer）用它
 * 驱动 FileReferenceService.resolveMany（渲染路径本身只 peek 缓存，绝不在此发起 I/O）。
 */
export function collectFileRefs(doc: MarkdownDocument): FileRef[] {
  const refs: FileRef[] = []
  const walkInline = (nodes: readonly InlineNode[]): void => {
    for (const n of nodes) {
      if (n.type === 'link' && n.target.kind === 'file') {
        refs.push(n.target)
        continue // 链接内不嵌链接（parseInlineTokens insideLink 关闭扫描）
      }
      if (n.type === 'strong' || n.type === 'emphasis') walkInline(n.children)
    }
  }
  const walkBlock = (nodes: readonly BlockNode[]): void => {
    for (const n of nodes) {
      switch (n.type) {
        case 'paragraph':
        case 'heading':
          walkInline(n.children)
          break
        case 'blockquote':
          walkBlock(n.children)
          break
        case 'list':
          for (const item of n.items) walkBlock(item.children)
          break
        case 'table': {
          const rows = [n.head, ...n.rows]
          for (const row of rows) {
            for (const cell of row.cells) walkInline(cell.children)
          }
          break
        }
        default:
          break
      }
    }
  }
  walkBlock(doc.children)
  return refs
}
