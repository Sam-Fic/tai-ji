/**
 * Markdown 增量流式渲染（D-5 增量渲染，W22/W23）：稳定边界判定 + segments 数组增量协议。
 *
 * 自 markdown.ts 拆出（test-infra-source-simplify R4，2026-09）：渲染管线（markdown-it +
 * shiki 装配、fence/公式/路径识别规则）留在 markdown.ts，本模块只承载增量流式轴——
 * findStableBoundary 行级块扫描 / renderIncremental 前缀缓存协议 / finalizeOpenFence
 * 事件契约（finalize 只由消息 complete 触发，判定在 ui useMarkdownStreaming）。
 * 权威安全网：markdown-incremental.test.ts（9 形态矩阵 + 拼接等价）。
 *
 * HTML 块感知（设计 markdown-html-sanitize-render D7，U2）：html:true 后扫描器复刻
 * markdown-it html_block 规则的行间状态机——进入/结束判定 import 实装常量同源复刻
 *（html_blocks.mjs 名单 + html_re.mjs 标签正则，HTML_SEQUENCES 构造式对齐实装），
 * 块结束后做标签配平检查（D2 从根源修复）：不配平的块（裸开标签/孤立闭标签）禁设稳定边界，
 * 该块及其后内容整体留 tail 段——段内裸标签「吸进」语义与整串渲染一致，live ≡ reload
 * 构造性成立。
 *
 * 对 markdown.ts 的依赖范围只有其公开导出（renderMarkdownSegments），协议类型
 * （MarkdownSegment / MarkdownEnv / IncrementalMarkdownCache / IncrementalMarkdownResult）
 * SSOT 在 ./markdown-types；依赖严格单向（incremental → markdown → markdown-types，无循环）。
 * 曾由 markdown.ts 反向 re-export 本模块符号维持旧导入路径，因构成 ESM 循环依赖
 * （markdown ⇄ markdown-incremental，metrics-gate 拦截）已拆除，消费方直接从本模块导入。
 *
 * 测试 mock 说明：shiki stub 经 vi.doMock('shiki/core') 对整模块图生效（本模块 →
 * markdown.ts → shiki/core），freshModule 动态 import 范式与拆分前等价。
 *
 * 设计依据（增量渲染 D-5 + R-19/R-20）：
 * - 协议是 MarkdownSegment[]（前缀段引用恒等缓存 + tail 段每帧重建），不是 HTML 字符串对
 *   ——字符串协议会把 mermaid 组件降级成 v-html，推翻现有渲染结构。
 * - 边界判定用行级扫描实现（不手写完整 CommonMark 解析器），未知/无法判定形态一律
 *   fallback-full 降级（唯一兜底出口）。
 * - 正确性判据是「拼接等价」：renderMarkdownSegments(prefix+tail) 与分段渲染在 DOM 层等价，
 *   本实现的所有保守拒绝都是为了该判据。
 */
import type { IncrementalMarkdownCache, IncrementalMarkdownResult, MarkdownEnv, MarkdownSegment } from './markdown-types'
import { renderMarkdownSegments } from './markdown'
// HTML 块判定常量（D7 同源复刻）：名单与标签正则 import 自 markdown-it 实装
//（package exports "./*" 深路径可达，@types/markdown-it 同路径有 .d.mts 声明）——
// 扫描器与 md.parse 用同一套判定源，版本一致性由 workspace 锁定，无漂移
import htmlBlockNames from 'markdown-it/lib/common/html_blocks.mjs'
import { HTML_TAG_RE, HTML_OPEN_CLOSE_TAG_RE } from 'markdown-it/lib/common/html_re.mjs'

/** 渲染管线公开 API 透传：renderIncremental 的全量对照路径与消费方（freshModule 单模块面）经本模块可达，本体留在 markdown.ts */
export { renderMarkdownSegments }

/** fence 开行：≤3 空格缩进 + 3 个以上 ` 或 ~（捕获 info string）。
 *  info 用 [^\n]* 而非 .*：JS 的 . 不匹配 \r，CRLF 行（按 \n 切行后尾随 \r）会让
 *  (.*)$ 整体失配 → fence 开行识别失败（W22 review CRLF 用例实测发现） */
const FENCE_OPEN_RE = /^( {0,3})(`{3,}|~{3,})([^\n]*)$/
/** 闭行候选：纯 fence 标记（同字符、长度 ≥ 开行、行尾仅空白）——字符与长度在调用点校验。
 *  行尾空白含 \r：CRLF 文档按 \n 切行后闭行尾随 \r（markdown-it 解析前归一化 \r\n，
 *  本扫描不整体归一化 content——会破坏 offset，只在字符类容忍 \r） */
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/
/** ATX 标题（自成块，行尾即结束；可打断段落） */
const HEADING_RE = /^ {0,3}#{1,6}(?:\s|$)/
/** 主题分隔线（--- 、*** 、___ 形态，含 - - - 变体；自成块） */
const THEMATIC_RE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/
/** setext `=` 下划线（仅附着于上方开放段落；独立出现时是普通段落文本） */
const SETEXT_EQ_RE = /^ {0,3}=+[ \t]*$/
/** 列表标记（无序列线 -/+/* 或有序 1./1)） */
const LIST_MARKER_RE = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/
/** 引用行前缀 */
const BLOCKQUOTE_RE = /^ {0,3}>/
/** 链接引用定义行形态（fence 外任意位置命中即整体 fallback：markdown-it 的引用解析是文档级
 *  的——定义在任何段落开头收集、全文 [label] 消费，任何前缀/尾段切分都会让一侧丢另一侧的定义，
 *  拼接必然发散；见 scanMarkdownBlocks 的 hasLinkRefDef） */
const LINK_REF_DEF_RE = /^ {0,3}\[[^\]]*\]:[ \t]*\S/

/** HTML 块进入/结束序列（D7 同源复刻）。markdown-it 的 HTML_SEQUENCES 未 export
 *  （lib/rules_block/html_block.mjs 模块内常量），此处按实装构造式逐条复刻——素材
 *  （block_names 名单、HTML_OPEN_CLOSE_TAG_RE 标签正则）import 自同源文件，正则体
 *  与实装字符级一致。第三列 canInterruptParagraph = 实装 HTML_SEQUENCES[i][2]
 *  （type 7 为 false：完整标签行不可打断段落——实装经 paragraph rule 的 silent 试探
 *  实现，扫描器按「块首行完整标签匹配 + 前无段落内容」复刻，见 matchHtmlBlockStart）。
 *  结束语义（R2 不采用教训锚点）：只有 type 6/7（close=/^$/）空行结束，type 1-5 空行是
 *  块内普通内容（结束靠各自结束序列，且结束序列行内任意位置命中——实装 close 正则无 ^ 锚） */
interface HtmlBlockSeq {
  open: RegExp
  close: RegExp
  /** 实装 HTML_SEQUENCES 第三列：可否打断段落（type 7 = false） */
  canInterruptParagraph: boolean
}

const HTML_SEQUENCES: HtmlBlockSeq[] = [
  { open: /^<(script|pre|style|textarea)(?=(\s|>|$))/i, close: /<\/(script|pre|style|textarea)>/i, canInterruptParagraph: true },
  { open: /^<!--/, close: /-->/, canInterruptParagraph: true },
  { open: /^<\?/, close: /\?>/, canInterruptParagraph: true },
  { open: /^<![A-Z]/, close: />/, canInterruptParagraph: true },
  { open: /^<!\[CDATA\[/, close: /\]\]>/, canInterruptParagraph: true },
  { open: new RegExp('^</?(' + htmlBlockNames.join('|') + ')(?=(\\s|/?>|$))', 'i'), close: /^$/, canInterruptParagraph: true },
  { open: new RegExp(HTML_OPEN_CLOSE_TAG_RE.source + '\\s*$'), close: /^$/, canInterruptParagraph: false },
]

/**
 * HTML void 元素名单（无结束标签，配平计数不计）。markdown-it common 层无常量可 import
 * （html_blocks 是块级标签名单，非 void 集，已核实），按 WHATWG HTML 标准清单硬编码：
 * https://html.spec.whatwg.org/multipage/syntax.html#void-elements（含 obsolete 的
 * basefont/bgsound/frame/keygen/param——解析器仍按 void 处理）
 */
const HTML_VOID_ELEMENTS = new Set([
  'area', 'base', 'basefont', 'bgsound', 'br', 'col', 'embed', 'frame', 'hr',
  'img', 'input', 'keygen', 'link', 'meta', 'param', 'source', 'track', 'wbr',
])

/** HTML 块内容标签扫描正则：markdown-it HTML_TAG_RE 去 ^ 锚（source[0]）加 g——正则体
 *  同源（开/闭标签 + 注释/PI/声明/CDATA 全分支），仅锚定形态适配全局扫描 */
const HTML_TAG_SCAN_RE = new RegExp(HTML_TAG_RE.source.slice(1), 'g')

/**
 * HTML 块标签配平检查（D2 从根源修复承载）：块内开/闭标签计数（净计数 0 = 配平）。
 * 不计形态：注释/PI/声明/CDATA（非元素，HTML_TAG_RE 对应分支以 `<!`/`<?` 起始——扫描时
 * 天然整体匹配不产计数）、自结束（`/>` 结尾）、void 元素（HTML_VOID_ELEMENTS 名单）。
 * 配平块可进前缀缓存（段级 DOM 往返不补闭）；不配平块禁设稳定边界（见 closeHtmlBlock）。
 */
function isBalancedHtmlBlock(blockText: string): boolean {
  let depth = 0
  HTML_TAG_SCAN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = HTML_TAG_SCAN_RE.exec(blockText)) !== null) {
    const tag = m[0]
    if (tag[1] === '!' || tag[1] === '?') continue // 注释/PI/声明/CDATA：非元素不计
    if (tag[1] === '/') {
      depth -= 1
      continue
    }
    if (tag.endsWith('/>')) continue // 自结束不计
    const name = tag.slice(1).match(/^[A-Za-z][A-Za-z0-9-]*/)
    if (name && HTML_VOID_ELEMENTS.has(name[0].toLowerCase())) continue
    depth += 1
  }
  return depth === 0
}

/** tab 折算宽度（CommonMark 习惯按 4 列；行首 tab 保守归为缩进代码/嵌套续行形态） */
const TAB_WIDTH = 4
/** fence 开行允许的最大行首缩进（CommonMark：≥4 空格是缩进代码块不是 fence） */
const FENCE_MAX_INDENT = 3
/** `$$` 数学块定界符长度（奇偶计数步进用） */
const MATH_DELIM_LEN = 2

/** 行首缩进宽度（tab 按 TAB_WIDTH 计，保守归为缩进代码/嵌套续行形态） */
function leadingIndent(line: string): number {
  let n = 0
  for (const ch of line) {
    if (ch === ' ') n += 1
    else if (ch === '\t') return TAB_WIDTH
    else break
  }
  return n
}

/** 块级行扫描的内部结果（findStableBoundary / renderIncremental 共用一次扫描） */
interface BlockScan {
  /** 最新稳定边界 offset；null = 无法判定（调用方 fallback-full） */
  boundary: number | null
  /** 文档末尾未结束 fence 的开行 offset 与语言；无则 null（未结束 fence 吞掉其后一切，至多一个） */
  openFence: { offset: number; lang: string } | null
}

/** 候选边界（行首记录：前缀是否全结束 + 列表上下文是否存活） */
interface BoundaryCandidate {
  offset: number
  closed: boolean
  listOpen: boolean
}

/** 未结束 fence 的行间状态（开行字符/长度/开行 offset/info string） */
interface OpenFenceState {
  char: string
  len: number
  start: number
  info: string
}

/** 开着的 HTML 块的行间状态（markdown-it html_block 复刻） */
interface OpenHtmlBlockState {
  /** 结束序列正则（type 6/7 为 /^$/ = 空行结束，blankEnds 与之一一对应） */
  close: RegExp
  /** 结束条件是否空行（type 6/7）；false = type 1-5（结束序列行内命中） */
  blankEnds: boolean
  /** 块首行 offset（不配平时 poisoned 定位） */
  start: number
  /** 块内容行文本（trim 后逐行累积；结束时 join 供配平检查） */
  lines: string[]
}

/**
 * 行间扫描状态（原 scanMarkdownBlocks 内一组 let 局部变量的聚合载体）：
 * 由 scanMarkdownBlocks 局部创建，按行显式传参给转移 helper 就地推进，不跨调用共享。
 */
interface ScanLineState {
  /** 当前未结束 fence（null = 无；fence 内容行状态冻结） */
  fence: OpenFenceState | null
  /** fence 外 "$$" 出现次数奇偶（markdown-it-katex 的 $$ 块未结束时渲染到 EOF，拼接不安全） */
  mathOdd: boolean
  /** 段落级结构未结束（段落/表格行/引用内容/列表项文本等可被续行附着的形态） */
  paraOpen: boolean
  /** 列表上下文存活（跨空行——"- a\n\n- b" 仍是一个松散列表，尾部列表标记可续并） */
  listOpen: boolean
  /** 文档级链接引用定义存在标记：markdown-it 的引用解析是文档级的（定义全文收集、[label] 全文
   * 消费），任何切分都发散——def 在尾段则前缀 [label] 不链接化且**前缀缓存永不重渲染**（引用恒等），
   * def 在前缀则尾段 [label] 丢定义（前缀段独立渲染，定义不随行）。含定义文档无合法边界。 */
  hasLinkRefDef: boolean
  /** 开着的 HTML 块（null = 无；块内容行状态冻结——同 fence，$$ 奇偶/引用定义/段落等判定全部让位） */
  html: OpenHtmlBlockState | null
  /** 最早不配平 HTML 块的块首 offset：该 offset 起的一切候选失效（D2——裸开/孤立闭标签块
   *  及其后内容整体留 tail，防止前缀段级 DOM 往返补闭裸标签固化进引用恒等缓存） */
  poisonedFrom: number | null
}

/**
 * 行级块结构扫描：单次正向遍历维护 fence 配对 / `$$` 数学块奇偶 / 段落开闭 / 列表上下文，
 * 在每个行首记录「前缀是否全结束」，再从末尾反向取第一个同时满足三条件的位置。
 *
 * 三条件（08 §3.3.3）：① 行首锚点；② 前段全结束（含段落结束：空行或自成块行后缘；
 * fence/数学块配对完整）；③ tail 是单一独立开放块（拒绝缩进续行 / 前缀列表续并 /
 * setext 下划线等「续行」形态）。
 *
 * 文档级拒绝（优先于三条件）：文档 fence 外任意位置含链接引用定义行（hasLinkRefDef）
 * → boundary=null 走 fallback-full。引用解析是文档级的，任何切分都会让 [label] 链接化
 * 与全量渲染发散（定义侧与引用侧无论谁进前缀/尾段都丢另一半），且前缀缓存引用恒等
 * 使发散**持久化**（永不自愈）。
 *
 * 行枚举用游标遍历（streaming 期间每帧调用，60 帧/秒）：不构建行数组与每行 {start,text}
 * 对象，每行 slice 后立即推进状态机——分配量从「全文行对象 + 全文行串」降到「全文行串」。
 * 候选 offset 与数组实现版逐候选等价：行终止换行在 nl 时，非末行候选 = nl+1 =
 * 下一行行首；末行带终止换行时 nl 必为文档末字符（否则枚举会继续），nl+1 =
 * content.length = 原尾随候选 offset；末行无换行（nl=-1）不产候选。特征锚定测试锁
 * 两侧枚举语义（尾随换行枚举等价组）。
 *
 * 纯函数：同输入同输出、零副作用、不触碰 markdown-it。
 */
function scanMarkdownBlocks(content: string): BlockScan {
  if (content.trim() === '') return { boundary: 0, openFence: null }

  // 候选边界 = 各行行首（+ 末尾 \n 后的文档尾行首）。candidate 0 = 空前缀（恒结束）。
  const candidates: BoundaryCandidate[] = [{ offset: 0, closed: true, listOpen: false }]
  const st: ScanLineState = {
    fence: null,
    mathOdd: false,
    paraOpen: false,
    listOpen: false,
    hasLinkRefDef: false,
    html: null,
    poisonedFrom: null,
  }

  let cursor = 0
  while (cursor < content.length) {
    const nl = content.indexOf('\n', cursor)
    if (nl === -1) {
      advanceLine(content.slice(cursor), cursor, st)
      break // 末行无终止换行：不产候选
    }
    advanceLine(content.slice(cursor, nl), cursor, st)
    candidates.push({ offset: nl + 1, closed: isClosedAt(st), listOpen: st.listOpen })
    cursor = nl + 1
  }

  const openFence = toOpenFence(st.fence)

  // 含链接引用定义的文档无合法边界（见 ScanLineState.hasLinkRefDef 注释）——唯一保守出口 fallback-full
  if (st.hasLinkRefDef) return { boundary: null, openFence }

  return { boundary: pickLatestBoundary(content, candidates, st.poisonedFrom), openFence }
}

/** fence 开行识别：返回 null = 不是 fence 开行（无标记 / 缩进 >3 / 反引号 fence info 含反引号） */
function matchFenceOpen(text: string, indent: number): Omit<OpenFenceState, 'start'> | null {
  const open = text.match(FENCE_OPEN_RE)
  if (!open) return null
  if (indent > FENCE_MAX_INDENT) return null
  // CommonMark：反引号 fence 的 info string 不允许含反引号——"``` a `b`" 是普通段落文本，
  // 不视为 fence 开行（误判会把后续段落行吞进 fence 内容，占位/边界形态发散）
  if (open[2][0] === '`' && (open[3] ?? '').includes('`')) return null
  return { char: open[2][0], len: open[2].length, info: open[3] ?? '' }
}

/** fence 闭行判定：同字符、长度 ≥ 开行（行尾空白容忍由 FENCE_CLOSE_RE 处理） */
function closesFence(text: string, fence: OpenFenceState): boolean {
  const close = text.match(FENCE_CLOSE_RE)
  return close !== null && close[1][0] === fence.char && close[1].length >= fence.len
}

/**
 * HTML 块进入判定（markdown-it html_block 复刻）：缩进 ≤3（≥4 是缩进代码）+ trim 后行以
 * `<` 起始 + HTML_SEQUENCES 依序匹配。type 7 的段落打断约束（实装 HTML_SEQUENCES 第三列
 * false → paragraph rule silent 试探不终止）：段落开放时完整标签行是段落 lazy 续行而非
 * HTML 块开行——用 paraOpen 参数复刻「块首行完整标签匹配 + 前无段落内容」。
 */
function matchHtmlBlockStart(text: string, indent: number, paraOpen: boolean): HtmlBlockSeq | null {
  if (indent > FENCE_MAX_INDENT) return null
  const lineText = text.trim()
  if (!lineText.startsWith('<')) return null
  for (const seq of HTML_SEQUENCES) {
    if (seq.open.test(lineText)) {
      if (!seq.canInterruptParagraph && paraOpen) return null
      return seq
    }
  }
  return null
}

/** HTML 块结束结算：配平检查（不配平 → poisonedFrom 记块首 offset），状态清空 */
function closeHtmlBlock(st: ScanLineState): void {
  const open = st.html
  if (open === null) return
  if (!isBalancedHtmlBlock(open.lines.join('\n'))) {
    st.poisonedFrom = st.poisonedFrom === null ? open.start : Math.min(st.poisonedFrom, open.start)
  }
  st.html = null
}

/** HTML 块开行进入（含单行块形态：开行自身含结束序列——实装不进结束循环，块即单行） */
function openHtmlBlock(text: string, start: number, indent: number, seq: HtmlBlockSeq, st: ScanLineState): void {
  const lineText = text.trim()
  // 空行结束判定与实装同构（endsOnBlankLine = close 正则对空串的匹配）：type 6/7 的
  // close=/^$/ 对 '' 命中 → true；type 1-5 的结束序列正则对 '' 不命中 → false
  const blankEnds = seq.close.test('')
  st.html = { close: seq.close, blankEnds, start, lines: [lineText] }
  st.paraOpen = true // HTML 块 = 开放结构（同 fence 开行；type 1-6 同时打断上方段落）
  st.listOpen = listClosedIfTopLevel(indent, st.listOpen)
  if (!blankEnds && seq.close.test(lineText)) {
    closeHtmlBlock(st)
    st.paraOpen = false // 单行结束块 = 结束块后缘
  }
}

/** HTML 块内容行推进（块开着时的一切行——$$ 奇偶/引用定义/段落判定让位，原样冻结）：
 *  空行对 type 6/7 结束块（空行本身不属于块——实装 lineText.length!==0 才含行）、对
 *  type 1-5 是块内普通内容（R2 不采用教训：语义不可弄反）；非空行命中结束序列（type 1-5，
 *  行内任意位置）则块结束且结束行属于块 */
function advanceHtmlBlockLine(text: string, st: ScanLineState): void {
  const open = st.html
  if (open === null) return
  const lineText = text.trim()
  if (lineText === '') {
    if (open.blankEnds) {
      closeHtmlBlock(st)
      st.paraOpen = false
    }
    return
  }
  if (!open.blankEnds && open.close.test(lineText)) {
    open.lines.push(lineText) // 结束行属于块（实装命中时 nextLine++ 含行）
    closeHtmlBlock(st)
    st.paraOpen = false
    st.listOpen = listClosedIfTopLevel(leadingIndent(text), st.listOpen)
    return
  }
  open.lines.push(lineText)
}

/** 顶格结束性块行（fence 开行/主题线/标题）终止列表上下文；缩进嵌套形态保持存活 */
function listClosedIfTopLevel(indent: number, listOpen: boolean): boolean {
  return indent === 0 ? false : listOpen
}

/** 行内 `$$` 出现次数逐个翻转奇偶（只在 fence 外累计） */
function toggleMathParity(text: string, mathOdd: boolean): boolean {
  let odd = mathOdd
  for (let idx = text.indexOf('$$'); idx !== -1; idx = text.indexOf('$$', idx + MATH_DELIM_LEN)) {
    odd = !odd
  }
  return odd
}

/** 段落行转移（setext 下划线 / 列表标记 / 引用行 / lazy 续行的段落与列表上下文推进） */
function advanceParagraphLine(
  text: string,
  indent: number,
  st: ScanLineState,
  wasParaOpen: boolean,
): void {
  if (SETEXT_EQ_RE.test(text) && wasParaOpen) {
    st.paraOpen = false // setext h1：= 下划线把上方开放段落转为标题（结束）
    return
  }
  st.paraOpen = true
  const isQuote = BLOCKQUOTE_RE.test(text)
  if (LIST_MARKER_RE.test(text)) {
    st.listOpen = true
  } else if (indent === 0 && (!wasParaOpen || isQuote)) {
    // 空行后的顶格非标记行：列表终止（lazy continuation 不能跨空行）；
    // 引用行可打断段落 → 也终止列表。其余顶格行是 lazy 续行 → 列表存活（保守）。
    st.listOpen = false
  }
}

/** fence 外非空行转移：链接引用定义标记 + HTML 块进入 / fence 开行/主题线/标题/段落行分支推进 */
function advanceNonFenceLine(text: string, start: number, st: ScanLineState): void {
  const indent = leadingIndent(text)
  const wasParaOpen = st.paraOpen
  // 链接引用定义检测（fence 外）：形态命中即标记，段落位置的精确性不做——过度 fallback 安全
  if (LINK_REF_DEF_RE.test(text)) st.hasLinkRefDef = true
  // HTML 块进入判定在 fence/主题线/标题/段落之前（`<div>` 等形态与其余块正则天然互斥；
  // 块内后续行走 advanceLine 的 html 分支，不再进入本函数——块内 def 形态行不标记）
  const htmlSeq = matchHtmlBlockStart(text, indent, wasParaOpen)
  if (htmlSeq) {
    openHtmlBlock(text, start, indent, htmlSeq, st)
    return
  }
  const open = matchFenceOpen(text, indent)
  if (open) {
    st.fence = { ...open, start }
    st.paraOpen = true // fence 开行 = 开放结构（同时打断了上方段落）
    st.listOpen = listClosedIfTopLevel(indent, st.listOpen)
  } else if (THEMATIC_RE.test(text)) {
    st.paraOpen = false
    st.listOpen = listClosedIfTopLevel(indent, st.listOpen)
  } else if (HEADING_RE.test(text)) {
    st.paraOpen = false
    st.listOpen = listClosedIfTopLevel(indent, st.listOpen)
  } else {
    advanceParagraphLine(text, indent, st, wasParaOpen)
    // $$ 奇偶只在 fence 外累计（每出现一次翻转一次）
    st.mathOdd = toggleMathParity(text, st.mathOdd)
  }
}

/** 单行状态转移（st 就地推进；HTML 块/fence 开着时非闭行不改变其余状态） */
function advanceLine(text: string, start: number, st: ScanLineState): void {
  if (st.html) {
    advanceHtmlBlockLine(text, st)
    return // HTML 块开着 → 候选恒不结束（含空行——type 1-5 空行是块内内容）
  }
  if (st.fence) {
    if (closesFence(text, st.fence)) {
      st.fence = null
      st.paraOpen = false // 结束 fence 行 = 结束块后缘
    }
    // 其余行是 fence 内容，状态不变（fence 开着 → 候选恒不结束）
    return
  }
  if (text.trim() === '') {
    st.paraOpen = false // 空行结束段落（也终止表格/引用）
    return
  }
  advanceNonFenceLine(text, start, st)
}

/** 候选结束判定：fence 配对完整 + $$ 偶数次 + 段落结束 */
function isClosedAt(st: ScanLineState): boolean {
  return st.fence === null && !st.mathOdd && !st.paraOpen
}

/** 文档尾未结束 fence → openFence 结果（语言名取 info 首词） */
function toOpenFence(fence: OpenFenceState | null): BlockScan['openFence'] {
  if (fence === null) return null
  return {
    offset: fence.start,
    lang: fence.info.trim().split(/\s+/)[0] ?? '',
  }
}

/** 反向取最新合法边界（最大化前缀缓存）；无合法边界返回 null。
 *  poisonedFrom（D2）：不配平 HTML 块首起的候选全部失效——含裸开/孤立闭标签的前缀会被
 *  段级 DOM 往返补闭并固化进引用恒等缓存（live ≠ reload 永久化），块及其后整体留 tail */
function pickLatestBoundary(
  content: string,
  candidates: BoundaryCandidate[],
  poisonedFrom: number | null,
): number | null {
  for (let i = candidates.length - 1; i >= 0; i--) {
    const c = candidates[i]
    if (poisonedFrom !== null && c.offset >= poisonedFrom) continue
    // 单行文档（无 \n）：候选 0 不作为稳定边界 → null 降级（矩阵 row8「超大单行」；
    // 空前缀也无缓存价值）。空/纯空白已在函数入口返回 0。
    if (c.offset === 0 && !content.includes('\n')) continue
    if (!c.closed) continue
    if (!tailStartsIndependentBlock(content, c.offset, c.listOpen)) continue
    return c.offset
  }
  return null
}

/**
 * 条件 ③：tail 是否是「单一独立开放块」的起始（offset 起、到首个非空行判定）。
 *
 * 允许：新段落 / fence 开行 / 标题 / 引用 / 表格头 / 主题线 / 数学块开行等干净块级起始，
 * 以及 tail 内部含一个持续增长的未结束结构。拒绝的「续行」形态：
 * - 行首有缩进（缩进代码 / 列表项内容 / 嵌套列表——独立渲染会拆散所属结构）
 * - setext `=` 下划线（附着上方段落）
 * - 列表标记且前缀列表上下文存活（会与前缀合并成一个列表 / 松散列表）
 *
 * （链接引用定义形态曾在此按 tail 起始拒绝，W22 review 后升级为 scanMarkdownBlocks 的
 * 文档级检测——tail 起始拒绝漏掉定义在 tail 中部/前缀中部的形态。）
 *
 * 只取 offset 起的首个非空行，不从 offset 拷贝整个 tail——反向候选循环逐候选调用，
 * slice 整段是 O(候选×文档长度) 拷贝（大文档 + 多候选时的无谓开销）。
 */
function tailStartsIndependentBlock(content: string, offset: number, prefixListOpen: boolean): boolean {
  let s = offset
  while (s < content.length) {
    const nl = content.indexOf('\n', s)
    const line = nl === -1 ? content.slice(s) : content.slice(s, nl)
    if (line.trim() !== '') {
      if (leadingIndent(line) > 0) return false
      if (SETEXT_EQ_RE.test(line)) return false
      if (prefixListOpen && LIST_MARKER_RE.test(line)) return false
      return true
    }
    if (nl === -1) break
    s = nl + 1
  }
  return true // tail 空/全空白：边界即文档尾，前缀全覆盖
}

/**
 * 稳定结构边界判定（纯函数）：返回「最后一个稳定边界」的字符 offset，无合法边界返回 null。
 *
 * 边界语义：prefix = content.slice(0, boundary) 的块级结构全结束（含段落结束），
 * 可安全缓存复用；tail = content.slice(boundary) 每帧独立渲染，拼接结果与全文渲染
 * DOM 等价（拼接等价判据见测试矩阵）。
 */
export function findStableBoundary(content: string): number | null {
  return scanMarkdownBlocks(content).boundary
}

/** 创建空的前缀缓存 */
export function createIncrementalRenderCache(): IncrementalMarkdownCache {
  return { boundary: 0, prefixText: '', prefixSegments: [], nextSegId: 0 }
}

/** 重置前缀缓存（boundary 归零、前缀段清空；nextSegId 故意保留——segId 跨重建单调不减） */
function resetIncrementalCache(cache: IncrementalMarkdownCache, env?: MarkdownEnv): void {
  cache.boundary = 0
  cache.prefixText = ''
  cache.prefixSegments = []
  cache.envFilePaths = env?.filePaths
  cache.envLocalFiles = env?.localFiles
  cache.envResourceBaseDir = env?.resourceBaseDir
}

/** html-preview fence 首词判定（scan.openFence.lang 已取 info 首词——与 fence 规则同源比对） */
function isHtmlPreviewFenceLang(lang: string): boolean {
  return lang.toLowerCase() === 'html-preview'
}

/**
 * fallback-full 路径的 html-preview 分流（chat-html-support §6.3 D3）：fallback 渲染整串
 * 不经 buildTailSegments 占位分支——未结束的 html-preview fence 会被 fence 规则落成半截
 * 路径段（假降级占位）。定位依据：未结束 fence 吞掉其后全部内容，故其段必是最后一个
 * html-preview 段；finalize 时不替换（完整渲染）。
 */
function degradeOpenHtmlPreviewSegment(
  tailSegments: MarkdownSegment[],
  content: string,
  openFence: BlockScan['openFence'],
): MarkdownSegment[] {
  if (!openFence || !isHtmlPreviewFenceLang(openFence.lang)) return tailSegments
  let idx = -1
  for (let i = tailSegments.length - 1; i >= 0; i--) {
    if (tailSegments[i].type === 'html-preview') { idx = i; break }
  }
  if (idx === -1) return tailSegments
  const bodyStart = content.indexOf('\n', openFence.offset)
  const segs = [...tailSegments]
  segs[idx] = {
    type: 'streaming-fence',
    content: bodyStart === -1 ? '' : content.slice(bodyStart + 1),
    lang: openFence.lang === '' ? 'text' : openFence.lang,
    mermaid: false,
  }
  return segs
}

/** 降级全量渲染：整段 content 作为 tailSegments，前缀缓存重置（可恢复——下一帧重走增量）；
 *  opts 带入扫描与 finalize：非 finalize 时对未结束 html-preview fence 做占位分流。 */
async function renderFallbackFull(
  content: string,
  cache: IncrementalMarkdownCache | null,
  env?: MarkdownEnv,
  opts?: { openFence: BlockScan['openFence']; finalize: boolean },
): Promise<IncrementalMarkdownResult> {
  let tailSegments = await renderMarkdownSegments(content, env, cache ?? undefined)
  if (opts && !opts.finalize) tailSegments = degradeOpenHtmlPreviewSegment(tailSegments, content, opts.openFence)
  if (cache) resetIncrementalCache(cache, env)
  let localId = 0
  for (const s of tailSegments) s.segId = cache ? cache.nextSegId++ : localId++
  return {
    prefixSegments: [],
    tailSegments,
    stableBoundary: 0,
    mode: 'fallback-full',
    cancelled: cache?.shikiCancelled === true,
  }
}

/** segId 分配载体：有缓存走 cache.nextSegId（跨帧单调不复用）；无缓存用本地计数器 */
interface SegIdSource {
  cache: IncrementalMarkdownCache | null
  localId: number
}

/** 分配下一个 segId（帧内单调；载体显式传参，无隐式共享） */
function allocSegId(src: SegIdSource): number {
  return src.cache ? src.cache.nextSegId++ : src.localId++
}

/**
 * 缓存一致性校验（env 签名 / append-only / 边界单调）。
 * 返回 false = 需 fallback-full（前缀被改写或边界回退）；env 签名变化时就地重置缓存
 * （本帧走正常路径全量重建前缀）并返回 true。无缓存（首次帧）恒 stable。
 *
 * env 签名只含 resourceBaseDir（值恒等）——[HISTORICAL] filePaths / localFiles 已退出签名：
 * 文件列表变化只失效 FileReferenceService 存在性缓存（links 层职责），不触发整篇重解析；
 * 链接化产物随前缀缓存冻结（设计裁决：文件白名单不是解析结果的一部分）。两文件字段仍在
 * 回填镜像（envFilePaths/envLocalFiles），但不参与失效判定。
 */
function isCacheStable(
  c: IncrementalMarkdownCache,
  content: string,
  boundary: number,
  env?: MarkdownEnv,
): boolean {
  const hasCache = c.boundary > 0 || c.prefixSegments.length > 0
  if (!hasCache) return true
  if (c.envResourceBaseDir !== env?.resourceBaseDir) {
    // env 签名变化：重置缓存走正常路径（本帧全量重渲染 prefix+tail 并重建前缀缓存）
    resetIncrementalCache(c, env)
  } else if (c.boundary > content.length || content.slice(0, c.boundary) !== c.prefixText) {
    return false // 前缀被改写（非 append-only）
  } else if (boundary < c.boundary) {
    return false // 边界回退（单调性防御）
  }
  return true
}

/** 边界前进：新增稳定区独立渲染并入前缀缓存；同步 env 引用签名（仅 resourceBaseDir） */
async function advancePrefixCache(
  content: string,
  boundary: number,
  c: IncrementalMarkdownCache,
  env?: MarkdownEnv,
): Promise<void> {
  if (boundary > c.boundary) {
    // 新增稳定区独立渲染并入前缀缓存（该区起止都是合法边界，拼接等价由边界判定保证）
    const piece = content.slice(c.boundary, boundary)
    const pieceSegs = piece.trim() === '' ? [] : await renderMarkdownSegments(piece, env, c)
    for (const s of pieceSegs) s.segId = c.nextSegId++
    if (pieceSegs.length > 0) c.prefixSegments = [...c.prefixSegments, ...pieceSegs]
    c.boundary = boundary
    c.prefixText = content.slice(0, boundary)
  }
  c.envFilePaths = env?.filePaths
  c.envLocalFiles = env?.localFiles
  c.envResourceBaseDir = env?.resourceBaseDir
}

/** 前缀段获取：缓存命中返回引用恒等的前缀段；无缓存时独立渲染前缀区（segId 从 0 分配） */
async function resolvePrefixSegments(
  content: string,
  boundary: number,
  ids: SegIdSource,
  env?: MarkdownEnv,
): Promise<MarkdownSegment[]> {
  if (ids.cache) return ids.cache.prefixSegments
  const prefixText = content.slice(0, boundary)
  const segs = prefixText.trim() === '' ? [] : await renderMarkdownSegments(prefixText, env, ids.cache ?? undefined)
  for (const s of segs) s.segId = allocSegId(ids)
  return segs
}

/**
 * tail 段构建：未结束 fence（非 finalize 态）以 streaming-fence 占位段呈现
 * （fence 前已到达的闭区先正常渲染），finalize 或无 fence 时正常增量渲染。
 */
async function buildTailSegments(
  content: string,
  boundary: number,
  scan: BlockScan,
  finalize: boolean,
  env: MarkdownEnv | undefined,
  ids: SegIdSource,
): Promise<MarkdownSegment[]> {
  let tailSegments: MarkdownSegment[] = []
  const tailText = content.slice(boundary)
  if (scan.openFence && !finalize) {
    const pre = content.slice(boundary, scan.openFence.offset)
    if (pre.trim() !== '') {
      tailSegments = await renderMarkdownSegments(pre, env, ids.cache ?? undefined)
      // pre 段与正常 tail 段一样携带 segId（W22 review：此分支曾漏赋值，
      // 占位前文本段无 key → v-for 复用错位）
      for (const s of tailSegments) s.segId = allocSegId(ids)
    }
    const bodyStart = content.indexOf('\n', scan.openFence.offset)
    const body = bodyStart === -1 ? '' : content.slice(bodyStart + 1)
    tailSegments.push({
      type: 'streaming-fence',
      content: body,
      lang: scan.openFence.lang === '' ? 'text' : scan.openFence.lang,
      mermaid: scan.openFence.lang.toLowerCase() === 'mermaid',
      segId: allocSegId(ids),
    })
  } else if (tailText.trim() !== '') {
    tailSegments = await renderMarkdownSegments(tailText, env, ids.cache ?? undefined)
    for (const s of tailSegments) s.segId = allocSegId(ids)
  }
  return tailSegments
}

/**
 * 增量渲染（D-5 核心，W22）：前缀 segments 缓存 + tail segments 增量。
 *
 * 高亮取消组（批3 B-worker）：本函数的全部 renderMarkdownSegments 调用以 cache 对象为
 * 「取消组」令牌透传——组件卸载（切 session 整树重建）时壳侧按同一 cache 取消在途
 * worker 高亮任务（useMarkdownStreaming onScopeDispose），不为已丢弃结果烧 CPU。
 *
 * **硬约束（并发，W22 review）**：同一 cache 必须串行调用——上一帧 Promise 落定后才能发起
 * 下一帧，按发起顺序应用结果、丢弃乱序帧。本函数在 await 点交错原地更新 cache（边界前进
 * 并入 / fallback 重置互相踩踏，坏状态不可被 append-only 校验自愈），**不自带串行化**
 * （cache 内嵌串行链需扩展 ui 侧镜像协议范围，长期方案另议），并发消费方须自带串行化——
 * 如 MarkdownRenderer 的 latest-wins 帧门（W23 已实现）。
 *
 * - 前缀缓存命中（边界不变且前缀未变）：prefixSegments 与 cache.prefixSegments 同引用，
 *   前缀零重渲染；W23 以 v-for :key="seg.segId" 复用 DOM（text 段 v-html 子树不触碰、
 *   mermaid 段组件实例跨帧保活）。
 * - 边界前进：新增稳定区（slice(oldBoundary, newBoundary)）独立渲染并入前缀缓存。
 * - 单调性防御：边界回退（新 < 旧）或前缀被改写（非 append-only）→ fallback-full + 缓存重置。
 * - env 签名变化（filePaths/localFiles 引用变 / resourceBaseDir 值变）→ 前缀缓存失效，
 *   本帧全量重渲染并重建（resourceBaseDir 入签名防切 session 后 cwd 变化旧基准残留，设计 D4）。
 * - 未结束 fence（非 finalize 态）：fence 之前的 tail 闭区正常渲染，fence 整体以
 *   streaming-fence 占位段呈现（语言名 + streaming 标记数据；UI 呈现归 W23）。
 * - cache 省略：无状态调用（边界拆分照常，前缀每帧重建，供一次性消费）。
 *
 * @param opts.finalizeOpenFence true 时未结束 fence 走完整渲染（消息 complete 触发——
 *   finalize 只由确定性事件判定，见 ui useMarkdownStreaming；markdown-it 把文档尾未结束
 *   fence 渲染为含已到达内容的代码块）
 */
export async function renderIncremental(
  content: string,
  cache?: IncrementalMarkdownCache | null,
  env?: MarkdownEnv,
  opts?: { finalizeOpenFence?: boolean },
): Promise<IncrementalMarkdownResult> {
  const c = cache ?? null
  if (content.trim() === '') {
    if (c) resetIncrementalCache(c, env)
    return { prefixSegments: [], tailSegments: [], stableBoundary: 0, mode: 'incremental', cancelled: c?.shikiCancelled === true }
  }

  const scan = scanMarkdownBlocks(content)
  const finalize = opts?.finalizeOpenFence === true
  const fallbackOpts = { openFence: scan.openFence, finalize }
  if (scan.boundary === null) return renderFallbackFull(content, c, env, fallbackOpts)
  const boundary = scan.boundary

  if (c && !isCacheStable(c, content, boundary, env)) {
    return renderFallbackFull(content, c, env, fallbackOpts) // 前缀被改写 / 边界回退（单调性防御）
  }
  if (c) await advancePrefixCache(content, boundary, c, env)

  const ids: SegIdSource = { cache: c, localId: 0 }
  const prefixSegments = await resolvePrefixSegments(content, boundary, ids, env)
  const tailSegments = await buildTailSegments(content, boundary, scan, finalize, env, ids)
  return {
    prefixSegments,
    tailSegments,
    stableBoundary: boundary,
    mode: 'incremental',
    cancelled: c?.shikiCancelled === true,
  }
}
