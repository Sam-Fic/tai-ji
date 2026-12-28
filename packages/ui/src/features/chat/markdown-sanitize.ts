/**
 * 用户原始 HTML 节点净化层（html:true 放行解析后的 XSS 主防线）。
 *
 * 安全模型 = 节点级分通道净化：用户 HTML（html_block/html_inline token，文档树同型节点）
 * 是唯一危险源，在唯一入口 sanitizeUserHtml 过 DOMPurify 两级白名单；markdown 结构化输出
 * （标题/列表/表格/链接）与可信 renderer 片段（shiki 高亮 / KaTeX 公式 / md-* 契约）不进
 * 净化通道。[HISTORICAL] 旧「nonce 哨兵摘出-回填 + 整串出口净化」机制已随渲染链切换到
 * 文档树 VNode 路径退役——可信片段不再整串过 DOMPurify，摘出机制失去存在理由；用户 HTML
 * 节点净化由 renderer rule（HTML 输出层）与 renderMarkdownDocTree（VNode 层）各自调用本
 * 模块同一入口。
 *
 * 两级白名单 = hast-util-sanitize defaultSchema（GitHub 风格 sanitation）翻译：
 * - 标签 = defaultSchema tagNames（去 input——taiji 管线无 GFM task-list 的
 *   `<input checkbox>` 产出形态）；
 * - 属性 = defaultSchema 属性表翻译（全局 '*' 表 + 按标签项合并为 DOMPurify 平面白名单；
 *   className 值级项与 data-* 脚注属性不翻译——class/data-* 构造性全剥是 D1 裁决）；
 * - URI = DOMPurify 默认 ALLOWED_URI_REGEXP，不自定义（R8 裁决）：默认正则的
 *   「无协议头形态（相对 URL）放行」分支是图片重写/相对链接分流的前提，按 D1 协议
 *   清单字面直译正则会剥掉全部相对 URL。
 */
import DOMPurify from 'dompurify'
import { isRemoteProxyMode } from '@taiji/core'

/**
 * 标签白名单：hast-util-sanitize defaultSchema tagNames 翻译（52 项 = 53 项去 input）。
 * 不含 script/style/link/iframe/form/svg/math/button/input。
 */
const ALLOWED_TAGS = [
  'a', 'b', 'blockquote', 'br', 'code', 'dd', 'del', 'details', 'div', 'dl', 'dt', 'em',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'ins', 'kbd', 'li', 'ol', 'p',
  'picture', 'pre', 'q', 'rp', 'rt', 'ruby', 's', 'samp', 'section', 'source', 'span',
  'strike', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th',
  'thead', 'tr', 'tt', 'ul', 'var',
]

/**
 * 属性白名单 = defaultSchema 属性表翻译：
 * - 全局 '*' 表（66 项，hast 驼峰属性名转 HTML 连字符小写形式，如 colSpan → colspan）；
 * - 按标签项去 class/data-* 后并入：href（a）、cite（blockquote/del/ins/q）、
 *   itemscope/itemtype（div）、aria 三项（a/dl/img/ol/summary/table/ul 的
 *   ariaDescribedBy/Label/LabelledBy）、longdesc/src（img）、srcset（source）。
 * target/rel 在全局表内（defaultSchema 原生含）——markdown 链接 link_open 注入的非用户
 * 属性经白名单存活。不含 class/style/任意 data-*。
 */
const ALLOWED_ATTR = [
  // ── defaultSchema attributes['*'] ──
  'abbr', 'accept', 'accept-charset', 'accesskey', 'action', 'align', 'alt', 'axis',
  'border', 'cellpadding', 'cellspacing', 'char', 'charoff', 'charset', 'checked',
  'clear', 'colspan', 'color', 'cols', 'compact', 'coords', 'datetime', 'dir',
  'disabled', 'enctype', 'frame', 'hspace', 'headers', 'height', 'hreflang', 'for',
  'id', 'ismap', 'itemprop', 'label', 'lang', 'maxlength', 'media', 'method',
  'multiple', 'name', 'nohref', 'noshade', 'nowrap', 'open', 'prompt', 'readonly',
  'rel', 'rev', 'rowspan', 'rows', 'rules', 'scope', 'selected', 'shape', 'size',
  'span', 'start', 'summary', 'tabindex', 'target', 'title', 'usemap', 'valign',
  'value', 'width',
  // ── defaultSchema 按标签项（class/data-* 不翻译）──
  'cite', 'itemscope', 'itemtype', 'longdesc', 'src', 'srcset', 'href',
  'aria-describedby', 'aria-label', 'aria-labelledby',
]

const SANITIZE_CONFIG = {
  ALLOWED_TAGS,
  ALLOWED_ATTR,
  // data-* 构造性全剥（D1）。必须显式 false：DOMPurify 的 ALLOW_DATA_ATTR 默认 true 且
  // 判定优先于 ALLOWED_ATTR 白名单（dompurify 3.4.11 _isValidAttribute 实装核实），
  // 不关掉则任意 data-* 越过白名单放行——伪造 data-path/data-code 交互借用通道复活。
  ALLOW_DATA_ATTR: false,
  // aria 面收窄为白名单显式三项（defaultSchema 仅放行 3 个 aria 属性；默认 true 放行全部 aria-*）
  ALLOW_ARIA_ATTR: false,
  // KEEP_CONTENT / SANITIZE_DOM / FORBID_CONTENTS / ALLOWED_URI_REGEXP 均用默认值：
  // - KEEP_CONTENT=true：剥标签留内容（marquee 形态无害存活）；
  // - SANITIZE_DOM=true：DOM clobbering 防线（id/name 覆写 document 属性拦截）；
  // - FORBID_CONTENTS 默认连删集（xmp/template/noscript/script 等）；
  // - URI 见文件头注释（默认正则，相对 URL 放行）。
}

// afterSanitizeAttributes 双职责 hook（D4 单点：img 相对 src 重写 + a 补齐）：
// a 补齐（R10 覆盖条件收紧）：target 非 _blank 一律覆盖为 _blank+noopener——「无 target
// 才补」会被用户显式 _self/_parent/_top 绕过（同窗导航面正是要消灭的对象，安全优先于
// 排版意图）；统一走 setWindowOpenHandler（http(s) 经 openExternal 开浏览器，其余 deny 惰性）。
// markdown 语法链接（link_open 规则）注入的 target 恒 _blank，不会被覆盖。
// img 重写（D4 + remote-host-parity E15 + F-08-1）：src 为相对路径且 resourceBaseDir 存在 →
// resolve 成绝对路径 → 经 imageSrcLookup 桥（远程模式缓存命中 → 客户端缓存副本 URL；本地
// 模式 → 直通同形态 URL）；未命中/桥缺位时按连接模式分流——本地回退 toLocalFileUrl 直拼
// （既有行为）；远程不产 src，改挂 data-remote-src 占位标记（跨机错位守卫 F-08-1：远程
// 主机路径若与客户端 local-file 白名单字符串重合——双机同布局仓库最现实——直拼会静默
// 返回客户端字节而非 403 破图）。远程拉取由 MarkdownRenderer hydrateRemoteImages 经
// data-remote-src 发现并补 src；拉取失败置 data-remote-failed 显式占位（不静默消失）。
// 绝对路径/带协议 URL/data URI 不动（协议 URL 交给 URI 白名单与 CSP）。hook 无调用级
// 参数通道（DOMPurify 3.4.11 _parseConfig 只解构已知键，自定义键不进 CONFIG），
// resourceBaseDir 与 imageSrcLookup 经下方模块级变量传递——sanitize 同步执行，set/clear
// 夹住单次调用即无交错。
// DOMPurify 可用性门（renderer happy-dom 测试环境无 window DOM，dompurify 返回 no-op
// 占位对象无 addHook——isSupported false）：模块级 addHook 只在有真实 DOM 时注册；
// sanitizeUserHtml 侧已有 isSupported 检查（不支持时返回 null 走 escapeHtml 降级），
// 两侧门语义一致。
if (DOMPurify.isSupported) {
  DOMPurify.addHook('afterSanitizeAttributes', (node) => {
    if (node.tagName === 'A' && node.getAttribute('target') !== '_blank') {
      node.setAttribute('target', '_blank')
      node.setAttribute('rel', 'noopener')
    }
    if (node.tagName === 'IMG') {
      const src = node.getAttribute('src')
      if (!src) return
      const rewritten = rewriteRelativeImageSrc(src, {
        resourceBaseDir: currentResourceBaseDir,
        imageSrcLookup: currentImageSrcLookup,
      })
      if (!rewritten) return
      if (rewritten.src !== undefined) node.setAttribute('src', rewritten.src)
      if (rewritten.remoteSrc !== undefined) {
      // F-08-1：远程未命中不产 local-file src（客户端白名单字符串命中即静默错位），
      // 占位标记交 hydrate 通道（data-* 在 hook 内 setAttribute 不受 ALLOW_DATA_ATTR
      // 白名单约束——属性循环先于 afterSanitizeAttributes hook，先例 target/rel）
        node.removeAttribute('src')
        node.setAttribute('data-remote-src', rewritten.remoteSrc)
      }
    }
  })
}

/** 相对资源 img src 重写结果：src = 替换后的 src；remoteSrc = F-08-1 占位标记值 */
export interface RelativeImageResolution {
  src?: string
  remoteSrc?: string
}

/**
 * 相对资源 img src 重写（唯一判定点，三消费方共用：本模块净化 hook / markdown.ts 的
 * markdown 语法 image renderer rule / markdown-vnode renderImage）。非相对形态
 * （绝对 / 根相对 / 带协议 / data URI / # 锚点）返回 null 原样放行。
 */
export function rewriteRelativeImageSrc(
  src: string,
  ctx: UserHtmlSanitizeContext,
): RelativeImageResolution | null {
  if (!ctx.resourceBaseDir) return null
  // 与 ④路 href 判定同三条排除（# 锚点 / // 协议相对 / scheme），另排除绝对路径
  // （img 的根相对 src 依赖 http origin 解析，前端无 origin——绝对/根相对一律不动，D4）
  if (!isRelativeResourcePath(src) || src.startsWith('/')) return null
  const absPath = resolveResourcePath(ctx.resourceBaseDir, src)
  const resolved = ctx.imageSrcLookup?.(absPath)
  if (resolved !== undefined) return { src: resolved }
  if (isRemoteProxyMode()) {
    // F-08-1：远程未命中不产 local-file src，占位标记交 hydrate 通道
    return { remoteSrc: encodeURIComponent(absPath) }
  }
  return { src: toLocalFileUrl(absPath) }
}

/** 用户 HTML 节点净化的调用级参数（相对资源 img 重写 hook 的桥接值） */
export interface UserHtmlSanitizeContext {
  /** 相对资源解析基准目录（绝对路径）；无则 img 相对 src 不重写（原样放行） */
  resourceBaseDir?: string
  /** 图片源同步查询桥（remote-host-parity E15）：绝对路径 → 显示用 URL；未命中 undefined */
  imageSrcLookup?: (absPath: string) => string | undefined
}

/**
 * 当前 sanitize 调用的相对资源基准目录 / 图片源查询桥。sanitizeUserHtml 入口 set /
 * finally clear——DOMPurify hook 是模块级注册（全局单例），调用级参数经此变量桥接；
 * sanitize 同步执行，夹住单次调用即无交错。
 */
let currentResourceBaseDir: string | undefined
let currentImageSrcLookup: ((absPath: string) => string | undefined) | undefined

/**
 * 净化用户原始 HTML 节点（唯一 DOMPurify 消费入口）。
 *
 * 返回 null = 环境缺 DOM API（isSupported=false 时 sanitize 会原样返回脏串——主动拒绝）
 * 或净化异常。调用方降级为纯文本呈现（VNode 层文本插值转义 / HTML 输出层 escapeHtml），
 * 宁可显示原文形态也不放行未净化 HTML。
 */
export function sanitizeUserHtml(html: string, ctx: UserHtmlSanitizeContext = {}): string | null {
  if (!DOMPurify.isSupported) return null
  currentResourceBaseDir = ctx.resourceBaseDir
  currentImageSrcLookup = ctx.imageSrcLookup
  try {
    return DOMPurify.sanitize(html, SANITIZE_CONFIG)
  } catch {
    return null
  } finally {
    currentResourceBaseDir = undefined
    currentImageSrcLookup = undefined
  }
}

// ── 相对资源协议纯函数（D4）──
// HTML 输出层 img 重写 hook 与 VNode 层 renderMarkdownDocTree renderImage 共用本标准实现。

/** scheme 前缀正则（http: / data: / mailto: 等带协议头的 URL——非相对路径，设计 D4 原文） */
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i

/**
 * 相对资源路径判定（img src 重写与 ④路 href 分流共用标准，D4）：
 * 非 # 开头（页内锚点）、非 // 开头（协议相对 = 远程）、无 scheme 前缀。空串非路径。
 */
export function isRelativeResourcePath(value: string): boolean {
  if (value === '') return false
  if (value.startsWith('#')) return false
  if (value.startsWith('//')) return false
  return !SCHEME_RE.test(value)
}

/**
 * POSIX resolve（Node path.resolve 语义的纯函数实现，D4）：base 恒为绝对目录（resourceBaseDir
 * 契约），rel 相对。../ 穿越按 POSIX 语义出 base，越界收尾按消费通道分列：
 * - img src（HTML 输出层 hook + VNode 层 renderImage）：出 base 路径经 toLocalFileUrl
 *   走 local-file:// 协议，由 Electron main 进程（apps/electron/main/main.ts 的
 *   protocol.handle('local-file')）按 computeLocalFilePrefixes/isPathInAllowedPrefixes
 *   前缀白名单拦截——越界 403；
 * - 相对链接 href（④路 markdown-links.ts 镜像实现，不 import 本函数）：点击时由
 *   runtime RPC 守门——git.getDiff 的 path_not_allowed / stat 的 not_found，
 *   见设计错误规格表。
 * renderer 运行时无 node:path（vite browser build），全仓运行时源码零 node:path 先例，
 * 故自实现等价语义。
 */
export function resolveResourcePath(base: string, rel: string): string {
  const joined = rel.startsWith('/') ? rel : `${base}/${rel}`
  const parts: string[] = []
  for (const seg of joined.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') {
      parts.pop()
      continue
    }
    parts.push(seg)
  }
  return `/${parts.join('/')}`
}

/** local-file:// 协议 URL（复用 DetailPane 现有拼法：encodeURIComponent 处理中文/空格） */
export function toLocalFileUrl(absPath: string): string {
  return `local-file:///${encodeURIComponent(absPath)}`
}
