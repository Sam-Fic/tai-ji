/**
 * Markdown 渲染纯逻辑（双壳共享渲染链，经 `@taiji/ui/features/chat/markdown` subpath 导出）。
 *
 * 自 renderer 壳 composables/logic/markdown.ts 迁入（remote-use-mobile D10 渲染链下沉：
 * 与消费组件 MarkdownRenderer.vue 同域内聚，桌面壳与移动壳共用同一实现，重库依赖
 * markdown-it/shiki/katex 随迁宿主 ui 包）。
 *
 * 组合 markdown-it（结构解析：标题/列表/表格/链接/行内代码）+ shiki（代码块高亮）。
 * - shiki 用双主题（min-dark / min-light，透明底）+ defaultColor:false，产出带 CSS 变量
 *   (--shiki-dark 暗色 / --shiki-light 亮色) 的 span，由 MarkdownRenderer.vue 的样式层切换
 *   —— 适配 design-tokens 的 :root(暗默认) / [data-theme="light"] 双主题（ADR-0022-B）；
 *   代码块容器底色用 var(--bg-input)，跟随全部主题/preset（见 SHIKI_DARK 注释）。
 * - shiki highlighter 创建是异步的，故 renderMarkdown 返回 Promise；highlighter 全局单例，
 *   首次 await 后后续渲染同步走 markdown-it（仅 shiki 的 codeToHtml 同步可用）。
 *
 * fence 规则覆盖（代码块增强）：
 *  - mermaid 块 → 占位容器（不调 shiki），由 MermaidRenderer 异步渲染成图表
 *  - 普通代码块 → shiki 高亮 + 语言标签 + 复制按钮（code 经 base64 进 data 属性）
 *  不再使用 MarkdownIt 构造选项的 highlight 回调，fence 规则完全自控（单一职责，
 *  避免与 highlight 回调的 `<pre` 跳过机制双重逻辑）。
 *
 * XSS 安全（html:true + 节点级分通道净化，设计 markdown-html-sanitize-render D1-D3 + 文档树
 * VNode 路径改造）：唯一危险源是用户原始 HTML（html_block/html_inline token），在各自
 * renderer rule 内经 markdown-sanitize.ts 的 sanitizeUserHtml 过 DOMPurify 两级白名单净化
 * （GitHub 风格标签/属性清单，class/style/data-* 构造性全剥）；markdown 结构化输出与可信
 * renderer 片段（shiki 高亮 / KaTeX / md-* 契约）不进净化通道，逐字节保留。
 * [HISTORICAL] 旧「nonce 哨兵摘出-回填 + 整串出口净化」已随渲染链切换到文档树 VNode
 * 路径退役（见 markdown-sanitize.ts 文件头）。shiki codeToHtml 转义所有非 token 文本
 * （只发 scoped <span>），链接外链 <a> 加 rel/target 安全属性（target/rel 在白名单内）。
 *
 * 静态渲染路径（文档树）：renderMarkdownSegments 内部 parse → 高亮预解析 →
 * buildMarkdownDocTreeWithSpans（链接语义由 LinkTarget 一次分类）→ 按树切段；text 段
 * 同时携带 doc 文档树（MarkdownSegment.doc，渲染层走 renderMarkdownDocTree 产 VNode）与
 * content HTML（兼容 + 降级回退），两者同源同序——占位正则切段已退役。
 *
 * 链接识别（links 语义层）：markdown-it 内置 linkify 关闭，裸 URL 与文件路径识别在
 * inline 解析（含 fragments_join）完成后统一扫 text token（scanInlineLinks +
 * classifyLinkTarget，见 linksCoreRule）。显式 Markdown 链接 [x](dest) 的 destination 由
 * markdown-it 原样产出，不经裸 URL 裁剪规则改写。
 *
 * 增量流式轴（D-5/W22-W23：findStableBoundary / renderIncremental
 * 及块扫描私有辅助）已拆至 ./markdown-incremental（源码简化 R4，2026-09），消费方直接从该模块
 * 导入（曾用 re-export shim 维持旧路径，因与增量轴的反向 import 形成循环依赖已拆除）；
 * 渲染协议类型（MarkdownSegment / MarkdownEnv 等）SSOT 在 ./markdown-types。
 *
 * i18n 解耦（D10 迁移配套）：本模块不 import 任何壳层 i18n 单例（ui 包无 `@/i18n` 可址），
 * 代码块复制按钮文案（copyLabel）经 MarkdownEnv.copyLabel 由宿主壳在渲染入口注入
 * （ComposerInput 的 t deps token 同族先例），未注入时按钮省略 title 属性。
 */

// KaTeX 公式样式（第三方库 CSS，随 bundle 打包；math_inline/math_block 渲染产出
// .katex/.katex-display 节点依赖此样式）。CSS 随渲染模块下沉（而非壳层 main.ts 全局引入）：
// 双壳（桌面 renderer / 移动壳）import 本模块即构造性获得公式样式，消灭「库 CSS 住壳层」
// 的隐式组装义务。
import 'katex/dist/katex.min.css'
import { bytesToBase64 } from '../../lib/base64'
import katex from 'katex'
import MarkdownIt from 'markdown-it'
import markdownItKatex from 'markdown-it-katex'
import type Token from 'markdown-it/lib/token.mjs'
import type { RenderRule } from 'markdown-it/lib/renderer.mjs'
import type StateCore from 'markdown-it/lib/rules_core/state_core.mjs'
import type { HighlighterCore } from 'shiki/core'
// shiki 装配单源（批3 B-worker）：主线程降级路径与 Web Worker 共用同一导出——
// 同配置 + 同高亮函数 ⟹ 产物逐字节一致（worker 路径与降级路径无视觉漂移）。
// 历史注释（fine-grained 改造 / MF-1-27 扁平三色档 / JS 引擎禁 WASM 的 CSP 事故教训）
// 随装配迁至该模块。
import {
  createShikiHighlighter,
  highlightMemoized,
} from './shiki-highlight-core'
import { HIGHLIGHT_CANCELLED, resolveFenceHighlights } from './shiki-highlight-client'
import type { MarkdownEnv, MarkdownSegment } from './markdown-types'
import { rewriteRelativeImageSrc, sanitizeUserHtml } from './markdown-sanitize'
import { cjkEmphasisPlugin } from './markdown-cjk-emphasis'
import { scanInlineLinks } from './links/scan'
import { classifyLinkTarget } from './links/classify'
import type { InlineLinkSpan, LinkTarget, ScanInlineLinksOptions } from './links/types'
import { buildMarkdownDocTreeWithSpans } from './markdown-doc-tree'

// shiki 装配面 SSOT 已迁 ./shiki-highlight-core（批3 B-worker：worker 与主线程降级路径
// 共用同一导出，产物逐字节一致）。以下 re-export 维持既有公开路径不变
// （markdown-extras.test.ts 的 SHIKI_LANGS 13 项断言、drawer CodeBlock/DiffView 的
// highlightCode 消费方零改动）。
export { SHIKI_LANGS, SHIKI_DARK, SHIKI_LIGHT, toTaijiFlatCodeTheme } from './shiki-highlight-core'

/** shiki 单例（全局一次，避免重复语法加载） */
let highlighterPromise: Promise<HighlighterCore> | null = null
let cachedMarkdown: MarkdownIt | null = null

/**
 * 获取（惰性创建）shiki highlighter 单例（fine-grained core 版）。
 * 导出供 CodeBlock / DiffView 等组件复用同一单例，避免重复语法加载。
 */
export function getHighlighter(): Promise<HighlighterCore> {
  if (!highlighterPromise) {
    highlighterPromise = createShikiHighlighter()
  }
  return highlighterPromise
}

/**
 * UTF-8 codec 单例：encodeBase64/decodeBase64 高频调用（fence 规则对每个代码块各一次，
 * 大代码块 finalize 帧可累计数万次），每次 new TextEncoder/TextDecoder 是纯分配开销。
 * TextEncoder.encode 无状态；TextDecoder.decode 不传 stream 选项时按规范自重置，
 * 单例复用无状态残留风险。
 */
const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

/**
 * UTF-8 安全 base64 编码（兼顾含中文/emoji 的代码与 mermaid 源码）。
 * TextEncoder 产出 UTF-8 字节后委托 lib 单源 bytesToBase64（分块/单次 btoa 的
 * 必要性说明见该函数注释）。
 */
function encodeBase64(text: string): string {
  return bytesToBase64(textEncoder.encode(text))
}

/**
 * 用 shiki 单例同步高亮一段代码（调用前需 await getHighlighter）。
 * 返回双主题 HTML（带 --shiki-dark/--shiki-light 变量的 span），未知语言 fallback typescript。
 */
function highlightShikiSync(hl: HighlighterCore, code: string, lang: string): string {
  // highlightMemoized：与 worker 主路径共用产物 memo 层（shiki-highlight-core）——
  // 两路径产物仍逐字节一致（同一高亮函数 + 同一缓存条目），降级路径同样免重复高亮
  return highlightMemoized(hl, code, lang)
}

// ── fence 高亮预解析（批3 B-worker：worker 化主干）────────────────────────────

/** env 内高亮缓存的内部键（Symbol，同信任槽形态：管线内部自产自销，不进 MarkdownEnv
 *  公开协议、不参与增量轴 env 签名——isCacheStable 只比 filePaths/localFiles/resourceBaseDir）。 */
const FENCE_HIGHLIGHTS_KEY = Symbol('fenceHighlights')

/** 缓存键：lang + NUL + code（同代码不同 lang 产物不同，分别缓存） */
function fenceHighlightKey(code: string, lang: string): string {
  return lang + '\u0000' + code
}

/** fence 规则读缓存：未命中返回 null（调用方落转义纯文本降级） */
function readFenceHighlight(env: unknown, code: string, lang: string): string | null {
  const cache = (env as Record<symbol, Map<string, string> | undefined>)[FENCE_HIGHLIGHTS_KEY]
  return cache?.get(fenceHighlightKey(code, lang)) ?? null
}

/**
 * 预解析一批 fence token 的 shiki 高亮并填入 env 缓存（renderMarkdown 三段之中段）。
 *
 * - 遍历 parse 产出的 token 树取 type='fence'（markdown-it 块 token 是带嵌套层级的扁平表，
 *   blockquote/list 内的 fence 同在 state.tokens，无需递归 children）；mermaid /
 *   html-preview 分支不走 shiki，跳过（与 fence 规则内分支同源）。
 * - 按 (lang, code) 去重（同文档重复代码块只高亮一次）。
 * - 解析结果三态（shiki-highlight-client）：HTML = worker 产物；null = worker 不可用/
 *   该 job 失败 → **主线程同步回退**（getHighlighter + 同一高亮函数，高亮不丢，出声）；
 *   取消哨兵 = 消费方已卸载（切 session）→ 放弃，不烧主线程为已丢弃结果补高亮。
 */
async function resolveFenceHighlightsForTokens(tokens: Token[], env: MarkdownEnv, group?: object): Promise<void> {
  const jobs: { code: string; lang: string }[] = []
  const seen = new Set<string>()
  for (const token of tokens) {
    if (token.type !== 'fence') continue
    const info = token.info ? token.info.trim() : ''
    const lang = info.split(/(\s+)/)[0] ?? ''
    const lower = lang.toLowerCase()
    if (lower === 'mermaid' || lower === 'html-preview') continue
    const key = fenceHighlightKey(token.content, lang)
    if (seen.has(key)) continue
    seen.add(key)
    jobs.push({ code: token.content, lang })
  }
  if (jobs.length === 0) return

  // 按入参顺序逐 job 返回（客户端内部分配 id；取消经组令牌）
  const results = await resolveFenceHighlights(jobs, group)
  const cache = new Map<string, string>()
  let fallbackHl: HighlighterCore | null = null
  for (const [i, job] of jobs.entries()) {
    const resolution = results[i]
    const key = fenceHighlightKey(job.code, job.lang)
    if (resolution === HIGHLIGHT_CANCELLED) continue // 消费方已卸载：缓存留空 → 纯文本降级（该 cache 随组件死亡）
    if (typeof resolution === 'string') {
      cache.set(key, resolution)
      continue
    }
    // null = worker 不可用 / 该 job 失败：主线程同步回退（高亮不丢）
    fallbackHl ??= await getHighlighter()
    cache.set(key, highlightShikiSync(fallbackHl, job.code, job.lang))
  }
  ;(env as Record<symbol, Map<string, string>>)[FENCE_HIGHLIGHTS_KEY] = cache
}

/**
 * 取（惰性创建）配置好的 markdown-it。
 * [HISTORICAL] 批3 前本函数 await getHighlighter（md 实例与 shiki 单例耦合，fence 规则
 * 闭包同步调 highlightShikiSync）；worker 化后 md 实例与 shiki 解耦——fence 高亮改由
 * renderMarkdown 的「parse → 预解析 → render」三段中段经 worker（或降级路径）预填
 * env 高亮缓存，fence 规则只读缓存。常规聊天路径主线程不再创建 shiki 引擎。
 */
async function getMarkdown(): Promise<MarkdownIt> {
  if (cachedMarkdown) return cachedMarkdown
  const md = new MarkdownIt({
    // 解析内嵌 HTML（README 排版 HTML/AI 输出表格等呈现为元素而非源代码）。XSS 主防线
    // 移至 renderMarkdown 出口的净化层（markdown-sanitize.ts：两级白名单 + 可信段摘出-回填），
    // html:true 只是「放行解析」，不再承担安全职责
    html: true,
    // 内置 linkify 关闭：裸 URL 识别在 inline 解析后由 links 语义层统一扫 text token
    // （内置 linkify 会把 CJK 全角标点吞进 href，并与显式 destination 共用同一套改写规则）
    linkify: false,
    typographer: true, // 排版引号/省略号
    // breaks:true：单 \n 转 <br>，让用户气泡里软换行可见（不靠 CSS whitespace-pre-wrap）。
    // [HISTORICAL] 曾用 breaks:false + 气泡外层 whitespace-pre-wrap 兜底软换行，但 pre-wrap
    // 会把 markdown-it 产出的块级元素间 \n（如 <ol>\n<li>）也渲染成可见空行，导致编号列表
    // 项之间多出空行。改 breaks:true 后软换行显式变 <br>，HTML 结构 \n 走默认 normal 折叠，
    // 块级结构不再被 pre-wrap 污染。breaks 只影响段落内单 \n，代码块/表格等块级规则不受影响。
    breaks: true,
    // 不配 highlight 回调：fence 走下方自定义规则，完全自控（避免双重逻辑）
  })

  // ── fence 规则覆盖：代码块增强（语言标签 + 复制按钮）+ mermaid/html-preview 占位 ──
  // copyLabel 从 env 注入（i18n 解耦，见 MarkdownEnv.copyLabel 注释）：md 实例是模块级
  // 缓存单例，文案不 bake 进实例配置，而是每次 fence 渲染时从当次 env 取值——locale
  // 切换下一帧即生效，双壳各自传入无共享状态。
  // 普通代码块的 shiki 高亮由本规则**同步读 env 高亮缓存**（renderMarkdown 的「parse →
  // 预解析（worker/降级）→ render」三段中段已把全部 fence token 的高亮产物预填进缓存，
  // 本规则只读；缓存未命中落转义纯文本降级：内容不丢、结构不变）。
  md.renderer.rules.fence = (tokens, idx, _options, env): string => {
    const token = tokens[idx]
    const info = token.info ? token.info.trim() : ''
    const lang = info.split(/(\s+)/)[0] ?? ''
    const code = token.content

    // mermaid 块：输出占位容器，由 MermaidRenderer 异步渲染成 SVG（不调 shiki）
    // base64 编码源码进 data-source，杜绝引号/HTML 注入
    if (lang.toLowerCase() === 'mermaid') {
      return `<div class="md-mermaid" data-source="${encodeBase64(code)}"></div>\n`
    }

    // html-preview 块（chat-html-support §6.2 D2）：输出纯路径占位容器，由 MarkdownRenderer
    // 分发到 HtmlPreviewInline 内联容器（路径载荷不进 v-html/净化通道——容器 DOM 由 Vue
    // 模板产出）。与 mermaid 同构：info 首词命中即识别（尾随 token 忽略），载荷 base64 进
    // data-path 杜绝引号/HTML 注入。内容合法性（空/多行 → 「路径非法」降级）由容器判定（D3）。
    if (lang.toLowerCase() === 'html-preview') {
      return `<div class="md-html-preview" data-path="${encodeBase64(code)}"></div>\n`
    }

    // 普通代码块：shiki 高亮（worker 预填缓存，见规则头注释）+ 语言标签 + 复制按钮
    const shikiHtml = readFenceHighlight(env, code, lang)
    const langLabel = lang || 'text'
    const dataCode = encodeBase64(code)
    // 复制按钮 title 文案：宿主壳注入（未注入省略 title 属性，不养模块内文案副本）
    const mdEnv = env as MarkdownEnv | undefined
    const copyTitle = mdEnv?.copyLabel ? ` title="${escapeHtml(mdEnv.copyLabel)}"` : ''
    // shiki 失败时降级为 <pre><code> 纯文本（我们已跳出默认规则，需自己 escape）。
    // 缓存未命中（预解析取消/未覆盖）同样落此降级：内容不丢
    const codeHtml = shikiHtml || `<pre class="shiki"><code>${escapeHtml(code)}</code></pre>`
    return (
      `<div class="md-codeblock">` +
      `<div class="md-codeblock__header">` +
      `<span class="md-codeblock__lang">${escapeHtml(langLabel)}</span>` +
      `<button class="md-codeblock__copy" data-code="${dataCode}" type="button"${copyTitle}></button>` +
      `</div>` +
      codeHtml +
      `</div>` +
      '\n'
    )
  }

  // ── KaTeX 公式渲染（13-①） ──
  // 插件注册 math_inline（行内 $...$）+ math_block（块级 $$...$$）解析规则（分隔符校验 /
  // 转义处理 / 块检测，逻辑非平凡，复用插件）。renderer 由本处覆盖为调 katex.renderToString，
  // 控制displayMode 与错误降级（插件默认的 <p> 包裹 + console.log 错误不适用本项目）。
  md.use(markdownItKatex)
  // KaTeX 输出（MathML 树/57 class/布局 style 契约）是管线自产可信片段，逐字节直出
  // 不进用户 HTML 净化通道（VNode 层由 TrustedHtmlFragment 受控挂载，见 markdown-vnode.ts）
  md.renderer.rules.math_inline = (tokens, idx): string => renderKatex(tokens[idx].content, false)
  md.renderer.rules.math_block = (tokens, idx): string => renderKatex(tokens[idx].content, true) + '\n'

  // ── 用户 HTML 节点净化（唯一危险源的分通道净化点） ──
  // html_block/html_inline 的 token 内容是用户原始 HTML，在 renderer rule 内经
  // sanitizeUserHtml 过 DOMPurify 两级白名单（markdown-sanitize.ts 单一入口，VNode 层
  // renderMarkdownDocTree 同源同配置）；净化异常/无 DOM 降级转义纯文本（不丢内容不放行）。
  // markdown 结构化输出与可信片段不进本通道——这是旧「整串出口净化 + 哨兵摘出回填」的
  // 节点级替代形态，语义等价（用户 HTML 是唯一被剥 class/style/data-* 的对象）。
  const userHtmlSanitize = (html: string, env: MarkdownEnv | undefined): string =>
    sanitizeUserHtml(html, {
      resourceBaseDir: env?.resourceBaseDir,
      imageSrcLookup: env?.imageSrcLookup,
    }) ?? escapeHtml(html)
  md.renderer.rules.html_block = (tokens, idx, _options, env): string =>
    userHtmlSanitize(tokens[idx].content, env as MarkdownEnv | undefined)
  md.renderer.rules.html_inline = (tokens, idx, _options, env): string =>
    userHtmlSanitize(tokens[idx].content, env as MarkdownEnv | undefined)

  // ── markdown 语法图片的相对 src 重写（D4 + remote-host-parity E15 + F-08-1）──
  // markdown 图片 token（image）不进用户 HTML 净化通道，需在渲染层重写相对 src；判定与
  // markdown-sanitize.rewriteRelativeImageSrc 同一入口（净化 hook / 本 rule / VNode 层
  // renderImage 三消费方共用）。
  const defaultImage =
    md.renderer.rules.image ??
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options))
  md.renderer.rules.image = (tokens, idx, options, env, self): string => {
    const token = tokens[idx]
    const src = token.attrGet('src')
    const mdEnv = env as MarkdownEnv | undefined
    if (src) {
      const rewritten = rewriteRelativeImageSrc(src, {
        resourceBaseDir: mdEnv?.resourceBaseDir,
        imageSrcLookup: mdEnv?.imageSrcLookup,
      })
      if (rewritten) {
        if (rewritten.src !== undefined) token.attrSet('src', rewritten.src)
        if (rewritten.remoteSrc !== undefined) {
          token.attrSet('src', '')
          token.attrSet('data-remote-src', rewritten.remoteSrc)
        }
      }
    }
    return defaultImage(tokens, idx, options, env, self)
  }

  // CJK 强调扩展：闭合 `**` 前为全角/CJK 标点（如 `**注意：**内容`）时仍配对闭合；
  // CommonMark 强调配对的独立边界调整，不触碰链接管线（见 markdown-cjk-emphasis.ts）
  md.use(cjkEmphasisPlugin)

  // 外链安全属性：所有 <a> 加 target/rel，防 opener 钓鱼
  const defaultLinkOpen =
    md.renderer.rules.link_open ??
    ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options))
  md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
    const token = tokens[idx]
    token.attrSet('target', '_blank')
    token.attrSet('rel', 'noopener noreferrer')
    return defaultLinkOpen(tokens, idx, options, env, self)
  }

  // ── 表格：无 table_open/close override（.md-table-wrap 已删，滚动容器 CSS 化——
  // table 直挂 GitHub 全套四条声明，见 MarkdownRenderer/UpdateButton 两宿主样式；表格
  // 结构全部走用户通道白名单，无契约属性，摘出点不存在）── 只覆盖 th_open/td_open 做
  // 列对齐转写：markdown-it 对 |:---:| 语法输出 style="text-align:*"，style 不在用户
  // 白名单会被剥除 → 列对齐回归。转写为 align 呈现属性（在 GitHub 白名单全局属性集内，
  // HTML4 属性现代浏览器对 th/td 仍渲染）；值域三枚举由 markdown 源的 :--- 语法决定。
  // 配套：两宿主 th/td 规则的 text-align 移入 :not([align]) 检查（转写不同批改宿主 CSS
  // 则列对齐回归依旧——align 呈现属性优先级低于任何作者规则，设计 D3 R5/R6）
  const ALIGN_STYLE_RE = /^text-align:(left|center|right)$/
  const transcribeAlign: RenderRule = (tokens, idx, options, _env, self) => {
    const token = tokens[idx]
    const styleIdx = token.attrIndex('style')
    if (styleIdx >= 0 && token.attrs) {
      const m = (token.attrs[styleIdx]?.[1] ?? '').match(ALIGN_STYLE_RE)
      token.attrs.splice(styleIdx, 1)
      if (m) token.attrSet('align', m[1])
    }
    return self.renderToken(tokens, idx, options)
  }
  md.renderer.rules.th_open = transcribeAlign
  md.renderer.rules.td_open = transcribeAlign

  // ── 链接识别（core rule，注册于 inline 之后） ──
  // inline 解析（含 fragments_join）完成后才扫 text token：此时 emphasis 已配对完毕、
  // `**` 等语法符号已剥离，显式链接 [x](dest) 也已成 link_open/link_close token（其文本
  // 由 linksCoreRule 的 linkDepth 跳过，不嵌套链接、不改写 destination）。
  // [HISTORICAL] 旧实现是 inline rule 抢跑扫 state.src，会切断 emphasis 配对所需的 text
  // 序列连续性，导致同段 ** 全部失效（P0）；后改 core rule（replacements 后）仍用正则
  // 直接在整段文本上猜边界，CJK 全角标点与显式 destination 共用同一套裁剪规则导致吞字。
  // 现行实现把边界判定交给 links 语义层（scanInlineLinks 只描述区间，classifyLinkTarget
  // 一次判定语义）：裸 URL / 文件路径的裁剪规则只作用于 text token，显式 destination
  // 由 markdown-it 原样产出。
  md.core.ruler.after('inline', 'taiji_links', linksCoreRule)

  // ── 用户 HTML 节点聚合（净化单位 ≥ 完整配对元素）──
  // html_inline 是 inline children 里的片段 token（<b> 与 </b> 各自成 token）：逐 token 净化
  // 会丢孤立闭标签（DOMPurify 对 '</b>' 输出空串，后续内容被吞进开标签）——整串净化时代的
  // 配对语义靠串级 DOM 解析维持。本 rule 把连续 [html_inline|text] 序列合并为单个
  // html_inline token（text 预转义，与整串渲染的转义文本同形态），净化单元恢复为配对元素。
  // 注册在 taiji_links 之后：链接 token（link_open/md_trusted_inline 等）中断聚合——结构化
  // 链接产物不进净化串；纯 text run（无 html）不合并，text 节点保持链接扫描可消费的形态。
  const mergeInlineHtmlRuns = (state: StateCore): void => {
    for (const token of state.tokens) {
      if (token.type !== 'inline' || !token.children) continue
      const children = token.children
      let needsMerge = false
      for (const child of children) {
        if (child.type === 'html_inline') {
          needsMerge = true
          break
        }
      }
      if (!needsMerge) continue
      const out: Token[] = []
      let run: Token[] = []
      const flushRun = (): void => {
        if (run.length === 0) return
        const merged = new state.Token('html_inline', '', 0)
        merged.content = run
          .map((tk) => (tk.type === 'html_inline' ? tk.content : escapeHtml(tk.content)))
          .join('')
        out.push(merged)
        run = []
      }
      for (const child of children) {
        if (child.type === 'html_inline' || child.type === 'text') {
          run.push(child)
          continue
        }
        flushRun()
        out.push(child)
      }
      flushRun()
      token.children = out
    }
  }
  md.core.ruler.push('taiji_html_runs', mergeInlineHtmlRuns)

  // 反引号内路径链接化：覆盖 code_inline renderer。backticks rule 在 inline 解析期把反引号内容
  // 消费成 code_inline token，core rule 接触不到（code_inline 不是 text），只能在渲染期二次识别。
  // 走同一 links 语义层（scanInlineLinks + classifyLinkTarget，env 透传），产出
  // <code>...<a class="md-filepath" data-path="...">path</a>...</code>——
  // 保留等宽 code 视觉，路径可点击（HTML 输出层形态；VNode 层的同等能力由
  // markdown-vnode.ts 的 renderCodeInline 按同一 links 语义层扫描产出）。点击路由已结构化：
  // 文档树 code_inline 节点在渲染期扫描拆分，不再依赖 DOM 事件委托。
  md.renderer.rules.code_inline = (tokens, idx, _options, env): string => {
    const mdEnv = env as MarkdownEnv | undefined
    return `<code>${linkifyFilePathsHtml(tokens[idx].content, mdEnv?.filePaths, mdEnv?.localFiles)}</code>`
  }

  // md_trusted_inline（linksCoreRule 产出的单 token，见 makeFilepathLinkToken）整件
  // <a class="md-filepath">——class/data-path 是管线契约属性，用户内容构造性拿不到
  // （伪造形态已被用户 HTML 净化通道剥除，见上方 html rules）。普通链接的 link_open
  // 分支保持现状（target/rel 在白名单内）
  md.renderer.rules.md_trusted_inline = (tokens, idx): string => {
    const path = tokens[idx].content
    const label = readFileLinkLabel(tokens[idx])
    return `<a class="md-filepath" data-path="${encodeBase64(path)}">${escapeHtml(label)}</a>`
  }

  cachedMarkdown = md
  return md
}

/**
 * 含/路径候选正则（兼容导出：markdown.test.ts 的 ReDoS 性能 / 静态结构断言直接消费）。
 *
 * 链接识别本身已迁到 links 语义层（scanInlineLinks 按白名单条目扫描，不再用本正则预筛）；
 * 本常量保留导出签名以免既有调用方断裂。
 *
 * 匹配规则：[前导边界符或行首] + 可选 ~/ 或 / 前缀 + 2+ 段标识符（每段 [a-zA-Z0-9._-]+，段间用 / 连接）。
 * 前导边界符集合：空白 / 半角括号 / 引号 / 方括号 / 逗号 / 分号 / 冒号。
 * 捕获组 1 = 边界符（行首命中时为空字符串 ''），捕获组 2 = 路径（含可选 ~/ / 前缀）。
 * 线性无回溯（单层量词 (?:...)+ 外层无嵌套量词），无 ReDoS 风险。AC-9 静态结构断言防护。
 */
// 字符集含 `-`（转义 `\-` 防 range 警告）。g 标志 + 捕获组 2 = 路径（无前导边界符）。
export const PATH_CANDIDATE_RE = /(^|[\s(>"'\[,{;:])(~?\/?[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+)(?![a-zA-Z0-9._\/-])/g

/**
 * 裸 basename 候选正则（兼容导出，同 PATH_CANDIDATE_RE 的保留理由）。
 *
 * 必须有扩展名，且扩展名以字母开头（`\.[a-zA-Z][a-zA-Z0-9]{1,8}`），挡住 version 18.0、
 * 3.14 这类纯数字扩展名。
 */
export const BASENAME_CANDIDATE_RE = /(^|[\s(>"'\[,{;:])([a-zA-Z0-9._-]+\.[a-zA-Z][a-zA-Z0-9]{1,8})(?![a-zA-Z0-9._\/-])/g

/** md_trusted_inline 携带的展示文本（meta 非结构化槽，读取时做运行时收窄） */
function readFileLinkLabel(token: Token): string {
  const meta: unknown = token.meta
  if (typeof meta === 'object' && meta !== null && 'label' in meta) {
    const label: unknown = meta.label
    if (typeof label === 'string') return label
  }
  return token.content
}

/** markdown-it Token 构造器的类型（用 new 签名保留构造能力；nesting 类型与 Token 一致： 1 | 0 | -1） */
type TokenCtor = new (type: string, tag: string, nesting: 1 | 0 | -1) => Token

/** 构造单个 text token */
function makeTextToken(TokenCtor: TokenCtor, content: string): Token {
  const t = new TokenCtor('text', '', 0)
  t.content = content
  return t
}

/**
 * 构造 md_trusted_inline 单 token（文件路径链接的承载形态）。
 *
 * [HISTORICAL] 2026-09 前是三 token（link_open/text/link_close），html:false 时代直出
 * 即安全。html:true 后链接整件需经摘出绕过净化层（class/data-path 契约属性不在用户
 * 白名单），而「拆分开/闭标签摘出」不可行（孤立闭标签在 DOM parse 阶段被丢弃 → 回填后
 * a 结束漂移、链接吞并后续同级内容——设计 D3 摘出单位原则：摘出单位 ≥ 完整配对元素），
 * 故合并为单 token，renderer 期整件摘出。content = 归一化路径（data-path 载荷），
 * meta.label = 原文展示文本（带行号后缀时保留后缀）。
 */
function makeFilepathLinkToken(TokenCtor: TokenCtor, path: string, label: string): Token {
  const t = new TokenCtor('md_trusted_inline', '', 0)
  t.content = path
  t.meta = { label }
  return t
}

/**
 * 链接识别 core rule（注册于 inline 之后）：只扫 text token。
 *
 * inline 解析（含 fragments_join）完成时 emphasis/code/显式 link 均已成形：
 * - text token 里不再含 `**` 等语法符号，裸 URL 的 CJK/全角标点边界扫描不再被语法污染；
 * - link_open/link_close 之间的 text 由 linkDepth 跳过，不嵌套 <a>、不改写显式 destination；
 * - code_inline / math_inline / image 等 token 类型不是 text，不进本 rule（各自通道处理）。
 */
function linksCoreRule(state: StateCore): void {
  const env: MarkdownEnv | undefined = state.env
  const scanOptions: ScanInlineLinksOptions = {
    filePaths: env?.filePaths,
    localBasenames: env?.localFiles,
  }
  for (const token of state.tokens) {
    if (token.type !== 'inline' || !token.children) continue
    const newChildren: Token[] = []
    let linkDepth = 0
    for (const child of token.children) {
      if (child.type === 'link_open') {
        linkDepth += 1
        newChildren.push(child)
        continue
      }
      if (child.type === 'link_close') {
        if (linkDepth > 0) linkDepth -= 1
        newChildren.push(child)
        continue
      }
      if (linkDepth > 0 || child.type !== 'text') {
        newChildren.push(child)
        continue
      }
      for (const piece of splitResidualStrongMarkers(child, state.Token)) {
        rewriteTextToken(piece, newChildren, state.Token, state.md, scanOptions)
      }
    }
    token.children = newChildren
  }
}

/** 残留 `**` 定界符（markdown-it 强调未配对时留在 text 里的字面量）切分用正则 */
const RESIDUAL_STRONG_MARKER_RE = /\*\*/g

/**
 * 把 text token 里的残留 `**` 切为独立 text 段。
 * markdown-it 已配对完毕，此时 text 里出现的 `**` 一定是未配对的字面量（如
 * `**https://example.com/a/**后`：CommonMark 尾定界符前是标点 `/` 且后接字母，不构成
 * 强调）。链接扫描的 URL 字符集含 `*`，若不切开，URL 会跨过 `**` 吞掉后面的中文；
 * 切开后各段独立扫描，内容不变（后续 text_join 会重新合并相邻 text）。
 */
function splitResidualStrongMarkers(token: Token, TokenCtor: TokenCtor): Token[] {
  const content = token.content
  if (!content.includes('**')) return [token]
  const parts: Token[] = []
  let last = 0
  RESIDUAL_STRONG_MARKER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = RESIDUAL_STRONG_MARKER_RE.exec(content)) !== null) {
    if (match.index > last) {
      parts.push(makeTextToken(TokenCtor, content.slice(last, match.index)))
    }
    parts.push(makeTextToken(TokenCtor, match[0]))
    last = match.index + match[0].length
  }
  if (last < content.length) {
    parts.push(makeTextToken(TokenCtor, content.slice(last)))
  }
  return parts
}

/** 把单个 text token 按扫描区间拆分为多个 token（无命中则原样 push）。 */
function rewriteTextToken(
  textToken: Token,
  out: Token[],
  TokenCtor: TokenCtor,
  md: StateCore['md'],
  options: ScanInlineLinksOptions,
): void {
  const content = textToken.content
  const spans = scanInlineLinks(content, options)
  if (spans.length === 0) {
    out.push(textToken)
    return
  }
  let last = 0
  for (const span of spans) {
    const tokens = buildLinkTokens(TokenCtor, md, span)
    if (!tokens) continue
    if (span.start > last) {
      out.push(makeTextToken(TokenCtor, content.slice(last, span.start)))
    }
    for (const t of tokens) out.push(t)
    last = span.end
  }
  if (last === 0) {
    out.push(textToken)
    return
  }
  if (last < content.length) {
    out.push(makeTextToken(TokenCtor, content.slice(last)))
  }
}

/** 把扫描命中分类成链接 token；非外链/非文件（未知形态）返回 null 保持纯文本 */
function buildLinkTokens(
  TokenCtor: TokenCtor,
  md: StateCore['md'],
  span: InlineLinkSpan,
): Token[] | null {
  const target: LinkTarget = classifyLinkTarget(span.destination, { origin: 'bare' })
  if (target.kind === 'external') {
    const open = new TokenCtor('link_open', 'a', 1)
    open.attrs = [['href', md.normalizeLink(target.destination)]]
    open.info = 'auto'
    return [open, makeTextToken(TokenCtor, span.raw), new TokenCtor('link_close', 'a', -1)]
  }
  if (target.kind === 'file') {
    return [makeFilepathLinkToken(TokenCtor, target.path, span.raw)]
  }
  return null
}

/** markdown-it 的 escapeHtml（复用其与 fence 一致的转义语义） */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * 用 KaTeX 渲染一段 LaTeX 公式，返回 HTML 字符串。
 *
 * - displayMode:true（块级 `$$...$$`）→ katex 产出 `<span class="katex-display">`（katex.css
 *   设为 display:block + margin:1em 0，天然块级居左排版）
 * - displayMode:false（行内 `$...$`）→ katex 产出 `<span class="katex">`（行内）
 *
 * throwOnError:false：KaTeX 遇到非法 LaTeX 时不抛错，而是渲染自身内置的红色错误提示
 * （优雅降级，不中断整条消息渲染）。catch 兜底仅覆盖极端场景（内存等）→ 转义纯文本。
 *
 * 颜色：katex.css 的 `.katex` 设 `color: inherit`，公式符号走 currentColor，自动跟随
 * 正文颜色（暗主题白字 / 亮主题黑字），无需额外主题适配。
 */
function renderKatex(tex: string, displayMode: boolean): string {
  try {
    return katex.renderToString(tex, { displayMode, throwOnError: false })
  } catch {
    // 极端兜底（throwOnError:false 下几乎不会到达）：转义原始 LaTeX 文本，保证可读
    return escapeHtml(tex)
  }
}

/**
 * 在 code_inline 的内容里识别文件路径，包成可点击 <a class="md-filepath">。
 *
 * code_inline renderer 用：反引号内容被 backticks rule 消费成 code_inline token，
 * core rule 接触不到（code_inline 不是 text token），只能在渲染期二次识别。
 * 走同一 links 语义层（scanInlineLinks 关闭 URL 通道 + classifyLinkTarget origin
 * inline-code），产出 <code>...<a class="md-filepath" data-path="...">path</a>...</code>——
 * 保留等宽 code 视觉，路径可点击。非路径片段 escapeHtml，data-path base64 编码。
 */
function linkifyFilePathsHtml(content: string, filePaths?: Set<string>, localFiles?: Set<string>): string {
  const spans = scanInlineLinks(content, {
    filePaths,
    localBasenames: localFiles,
    recognizeUrls: false,
  })
  const links: { span: InlineLinkSpan; path: string }[] = []
  for (const span of spans) {
    const target = classifyLinkTarget(span.destination, { origin: 'inline-code' })
    if (target.kind === 'file') links.push({ span, path: target.path })
  }
  if (links.length === 0) return escapeHtml(content)
  let result = ''
  let lastIndex = 0
  for (const { span, path } of links) {
    if (span.start > lastIndex) {
      result += escapeHtml(content.slice(lastIndex, span.start))
    }
    result += `<a class="md-filepath" data-path="${encodeBase64(path)}">${escapeHtml(span.raw)}</a>`
    lastIndex = span.end
  }
  if (lastIndex < content.length) {
    result += escapeHtml(content.slice(lastIndex))
  }
  return result
}

/**
 * 把 markdown 文本渲染成 HTML 字符串。
 *
 * 三段拆分：md.render 内部即 `renderer.render(parse(src, env), options, env)`（markdown-it
 * index.mjs:529-533 实证），本函数显式拆为 `parse → resolveFenceHighlightsForTokens →
 * renderer.render`——中段把全部 fence token 的 shiki 高亮移入 Web Worker（fence 规则改读
 * env 缓存），消掉 fence 闭合瞬间的 1.2-3.3s 主线程硬冻结。
 *
 * [HISTORICAL] 出口整串净化（DOMPurify + 哨兵回填）已退役：用户 HTML 净化下沉到
 * html_block/html_inline 的 renderer rule（节点级分通道，见上方 html rules 与
 * markdown-sanitize.ts 文件头）；render 自身的异常保持向上抛出语义，由消费方
 * （useMarkdownStreaming 的降级路径 / 壳层调用方）接住。
 *
 * @param env 透传给 markdown-it inline rule + renderer rule（见 MarkdownEnv）
 * @param group 高亮取消组令牌（增量轴传 cache 对象；不传 = 每次调用独立组）
 */
export async function renderMarkdown(content: string, env?: MarkdownEnv, group?: object): Promise<string> {
  const md = await getMarkdown()
  const renderEnv: MarkdownEnv = env ?? {}
  const tokens = md.parse(content, renderEnv)
  await resolveFenceHighlightsForTokens(tokens, renderEnv, group)
  // trimEnd：markdown-it 输出末尾带格式化 \n（如 "<p>hi</p>\n"），防御性清理。
  // breaks:true 后软换行走 <br>，不再依赖 pre-wrap 容器，但末尾空白文本节点无意义，保留清理。
  return md.renderer.render(tokens, md.options, renderEnv).trimEnd()
}

/**
 * 把 markdown 渲染成 segment 数组：text 段（content HTML + doc 文档树）+ mermaid 段（源码）
 * + html-preview 段（被预览 HTML 文件路径）交替。
 *
 * 切段由文档树驱动（buildMarkdownDocTreeWithSpans）：mermaid_block / html_preview 节点各自
 * 成段，其余顶层块聚合为 text 段——段 content 用聚合块的 token 子序列独立渲染（与整串渲染
 * 同一规则集，块间序与 markdown-it 原生输出一致），doc = 聚合块组成的文档树子树。两者同源
 * 同序，流式（增量轴分段）与一次性渲染的切分点构造性一致（拼接等价判据的基座）。
 * [HISTORICAL] 占位正则切段已退役：用户 HTML 里恰好出现占位 div 字面量会误切，且正则与
 * 文档树是两套事实源。
 *
 * 渲染层（MarkdownRenderer）消费：text 段优先 doc 走 renderMarkdownDocTree 产 VNode
 * （结构化点击路由 + 用户 HTML 节点净化），缺省回退 content v-html；mermaid 走
 * <MermaidRenderer> 组件，html-preview 走 <HtmlPreviewInline> 组件（纯路径载荷，不进
 * v-html）。
 *
 * @param group 高亮取消组令牌（增量轴传 cache 对象）
 */
export async function renderMarkdownSegments(content: string, env?: MarkdownEnv, group?: object): Promise<MarkdownSegment[]> {
  const md = await getMarkdown()
  const renderEnv: MarkdownEnv = env ?? {}
  const tokens = md.parse(content, renderEnv)
  await resolveFenceHighlightsForTokens(tokens, renderEnv, group)
  const { document: doc, spans } = buildMarkdownDocTreeWithSpans(tokens, {
    linkBase: { filePaths: renderEnv.filePaths, localBasenames: renderEnv.localFiles },
  })
  // copyLabel 注入（宿主壳 i18n 文案，fence 规则同源 env 求值）：文档树路径的 code_block
  // 节点在构建期不读 env，切段层统一补齐；前缀缓存内已 bake 的段随前缀冻结，属既有机制语义
  const copyLabel = renderEnv.copyLabel
  if (copyLabel !== undefined) {
    for (const node of doc.children) {
      if (node.type === 'code_block' && node.copyLabel === undefined) node.copyLabel = copyLabel
    }
  }

  const segments: MarkdownSegment[] = []
  let groupStartIdx = -1 // 连续非独立段块的 spans 起始索引；-1 = 无开放组
  const flushTextGroup = (endIdxExclusive: number): void => {
    if (groupStartIdx < 0) return
    const groupSpans = spans.slice(groupStartIdx, endIdxExclusive)
    const first = groupSpans[0]
    const last = groupSpans[groupSpans.length - 1]
    const children = groupSpans.map((s) => s.node)
    const html = md.renderer.render(tokens.slice(first.start, last.end), md.options, renderEnv)
    segments.push({ type: 'text', content: html, doc: { type: 'document', children } })
    groupStartIdx = -1
  }
  for (let i = 0; i < spans.length; i++) {
    const node = spans[i].node
    if (node.type === 'mermaid_block') {
      flushTextGroup(i)
      segments.push({ type: 'mermaid', content: node.source })
    } else if (node.type === 'html_preview') {
      flushTextGroup(i)
      segments.push({ type: 'html-preview', content: node.path })
    } else if (groupStartIdx < 0) {
      groupStartIdx = i
    }
  }
  flushTextGroup(spans.length)
  return segments
}

/** base64 解码（UTF-8 安全，与 encodeBase64 对称；TextDecoder 用模块级单例） */
export function decodeBase64(b64: string): string {
  const binary = atob(b64)
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0))
  return textDecoder.decode(bytes)
}

/**
 * 用 shiki 单例高亮一段代码，返回双主题 HTML（带 --shiki-dark/--shiki-light 变量的 span）。
 *
 * 供 CodeBlock.vue / DiffView.vue 等非 markdown 场景复用同一 highlighter 单例。
 * 调用方需 await 首次加载（highlighter 单例建好后，codeToHtml 同步）。
 *
 * XSS 安全（与 markdown fence 规则同论证）：shiki codeToHtml 转义所有非 token 文本，
 * 只发 scoped <span>，输出可由调用方在受控 v-html 点注入。
 *
 * @param code 代码文本
 * @param lang shiki 语言名（未加载的 lang fallback 'typescript'）
 * @returns shiki 产出的 HTML 字串（含 <pre class="shiki">）；未知语言/失败返回 ''
 */
export async function highlightCode(code: string, lang: string): Promise<string> {
  const hl = await getHighlighter()
  return highlightShikiSync(hl, code, lang)
}
