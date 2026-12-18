/**
 * runtime 产物 HTTP 端点（remote-host-parity E3/F8）—— `/artifact/<sid>/<ticket>/<rel>`。
 *
 * 桌面/移动/远程同一数据面；移动 iframe 同源直连，桌面经 main loopback 缓存端点（不直连本端点）。
 * 形态对齐 infra/mobile-static.ts：本 module 只管「把一个 HTTP 请求服务掉」，装配条件归组合根
 * （index.ts 构造 ArtifactService 后 createArtifactHttpHandler 注入 ConnectionManager）；是否对外
 * 可达由监听绑定面决定（remote-access 开态绑 0.0.0.0——票据是唯一准入，LAN 与回环同拒绝语义）。
 *
 * 职责边界：
 * - 分派：GET-only；路径段解析 `<sid>/<ticket>/<rel>`；状态码语义（api.md HTTP 端点节）：
 *   400 请求形态非法（缺 ticket 段等结构缺失）；403 无/错/过期/撤销/轮换/跨 session 票据、
 *   非法 sid、会话不存在、路径越界、symlink 逃逸、非 artifacts 域；404 树内目标不存在
 *   （可读错误文档）；405 非 GET；413 超过 ARTIFACT_MAX_RESPONSE_BYTES（stat 预判，不截断）；
 *   500 内部错误（不泄露细节）。
 * - 响应头纪律：全部响应 Cache-Control: no-store + Referrer-Policy: no-referrer +
 *   X-Content-Type-Options: nosniff + 无 Set-Cookie（不设即无）；.html/.htm 附加内容级 CSP
 *   （origin 从请求 Host 派生，禁 `*` 与裸 `http:` 泛源）；子资源按扩展名给安全 Content-Type。
 * - 日志纪律：访问日志只记 sid + 状态码，票据段一律剥除（票据不落盘——F9）；不打印 rel 全文
 *   （rel 可能含产物文件名，无敏感性的前提下保持最小化：只记路径模式）。
 *
 * 对外三件套：
 * - isArtifactRequestPath：分派判定纯函数（ConnectionManager 消费，R14 顺序锚点）；
 * - createArtifactHttpHandler：由 ArtifactService 构造 (req,res) handler，注入 ConnectionManager；
 * - parseArtifactRequest：路径段解析纯函数（单测锚定段结构与编码形态）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

import { ARTIFACT_MAX_RESPONSE_BYTES } from '@taiji/shared'
import { parseBridgeRequest, injectArtifactBridge } from '@taiji/shared'

import type { ArtifactService, OwnershipResolution } from '../services/artifact-service.js'

/** 归属校验失败 reason（HTTP 侧统一映射 403/404，映射表见 respondOwnershipFailure）。 */
type OwnershipFailureReason = Extract<OwnershipResolution, { ok: false }>['reason']

const HTTP_OK = 200
const HTTP_BAD_REQUEST = 400
const HTTP_FORBIDDEN = 403
const HTTP_NOT_FOUND = 404
const HTTP_METHOD_NOT_ALLOWED = 405
const HTTP_PAYLOAD_TOO_LARGE = 413
const HTTP_INTERNAL_ERROR = 500

const ARTIFACT_PATH_PREFIX = '/artifact/'
/** 分派前缀（不含尾斜杠形态：/artifact 本身 404，/artifact/xxx 进端点）。 */
const ARTIFACT_PREFIX_FOR_MATCH = '/artifact/'
/** `/artifact/<sid>/<ticket>/<rel>` 解析的最小段数（sid + ticket）。 */
const ARTIFACT_REQUEST_MIN_SEGMENTS = 2
/** 字节换算（413 提示的 MB 上限展示）。 */
const BYTES_PER_KIB = 1024
const KIB_PER_MIB = 1024
const BYTES_PER_MIB = BYTES_PER_KIB * KIB_PER_MIB

/**
 * 产物子树扩展名 → Content-Type 映射（nosniff 生效前提下映射必须准确——映射外走
 * octet-stream 兜底，浏览器按字节流处理不渲染，不会静默坏）。html/htm 是唯一 text/html
 * 形态（内容级 CSP 只挂这两类）。
 */
const ARTIFACT_CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.xml': 'application/xml',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
}

function extContentType(filePath: string): string {
  const dot = filePath.lastIndexOf('.')
  if (dot === -1) return 'application/octet-stream'
  return ARTIFACT_CONTENT_TYPES[filePath.slice(dot).toLowerCase()] ?? 'application/octet-stream'
}

function isHtmlPath(filePath: string): boolean {
  const dot = filePath.lastIndexOf('.')
  if (dot === -1) return false
  const ext = filePath.slice(dot).toLowerCase()
  return ext === '.html' || ext === '.htm'
}

/**
 * .html/.htm 的内容级 CSP（api.md HTTP 端点节逐字指令集）：origin 为端点自身精确 origin
 * （从请求 Host 派生），禁止 `*` 与裸 `http:` 泛源。产物内联脚本/样式可跑（交互价值），
 * 网络出站被 default-src 'none' 封死；同源子资源与 data:/blob: 图片放行；
 * frame-ancestors 'self' 只允许同源 iframe 嵌套（移动端同源直连匹配；桌面不直连本端点）。
 */
export function buildArtifactDocumentCsp(origin: string): string {
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' ${origin}`,
    `style-src 'unsafe-inline' ${origin}`,
    `img-src data: blob: ${origin}`,
    "font-src data:",
    `media-src ${origin} data:`,
    "frame-ancestors 'self'",
  ].join('; ')
}

/** 从请求 Host 头派生端点自身 origin（HTTP 明文端点恒 http scheme）；缺 Host 兜底 127.0.0.1。 */
function originFromHost(req: IncomingMessage): string {
  const host = req.headers.host
  if (typeof host === 'string' && host.length > 0) return `http://${host}`
  return 'http://127.0.0.1'
}

/**
 * ConnectionManager 分派判定：请求是否属产物端点。分派顺序 R14：/health 之后、
 * mobileStaticHandler 之前——排在 mobile-static 后会被移动壳 index.html 回退吞掉
 * （/artifact/... 落 SPA fallback 返回壳 HTML）。handler 未注入时本函数不被消费
 * （ConnectionManager 按注入与否分派），关态行为与现状逐字节一致。
 */
export function isArtifactRequestPath(url: string | undefined): boolean {
  if (url === undefined) return false
  return url === ARTIFACT_PREFIX_FOR_MATCH || url.startsWith(ARTIFACT_PATH_PREFIX)
}

/** 解析失败形态（结构缺失 → 400）。空 rel 段不属此列：尾随 `/` 是目录根请求（映射 index.html）。 */
export type ArtifactRequestParse =
  | { ok: true; sessionId: string; ticket: string; encodedRel: string }
  | { ok: false; reason: 'malformed' }

/**
 * 路径段解析纯函数：`/artifact/<sid>/<ticket>/<rel...>`；`/artifact/<sid>/<ticket>/`
 *（尾随空段）= artifacts 根目录请求（空 rel 由归属校验解析为根目录 → index.html 映射）。
 *
 * 输入是剥除 query 后的**原始编码 URL**（刻意不经过 URL parser——其 dot-segment 归一化
 * 会把 `/../`、`/%2e%2e/` 洗白成 `/`，见 mobile-static 同款注释；解码归 artifact-service
 * 的归属校验层）。票据段与 sid 段按字面切分（票据字符集 base64url、sid 形态受限，均
 * 不含 `/`；rel 保留原始编码供 decode 层统一处理双重编码形态）。
 */
export function parseArtifactRequest(rawUrl: string): ArtifactRequestParse {
  const pathname = rawUrl.startsWith(ARTIFACT_PATH_PREFIX) ? rawUrl : `/${rawUrl}`
  const withoutQuery = pathname.slice(ARTIFACT_PATH_PREFIX.length)
  const segments = withoutQuery.split('/')
  // 段结构：[sid, ticket, ...rel]；缺 ticket 段（仅 /artifact/<sid>）→ 结构缺失 400。
  if (segments.length < ARTIFACT_REQUEST_MIN_SEGMENTS) return { ok: false, reason: 'malformed' }
  const [sessionId, ticket, ...relParts] = segments
  if (sessionId.length === 0 || ticket.length === 0) {
    return { ok: false, reason: 'malformed' }
  }
  return { ok: true, sessionId, ticket, encodedRel: relParts.join('/') }
}

/** 错误文档（可读 HTML；不反射路径与票据，不加载外部资源——错误页自身零子资源）。 */
function errorDoc(status: number, title: string, detail: string): string {
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head><meta charset="utf-8"><title>产物不可预览</title>',
    "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">",
    '</head>',
    '<body style="font-family:system-ui,sans-serif;max-width:36em;margin:12vh auto;padding:0 1em;line-height:1.6">',
    `<h1>${title}</h1>`,
    `<p>${detail}</p>`,
    `<p style="opacity:.7">（错误码 ${status}）刷新或重新打开预览可重取票据；若持续失败请联系会话所有者。</p>`,
    '</body></html>',
  ].join('\n')
}

/** 全部响应（含错误）统一的响应头基座：no-store + no-referrer + nosniff；零 cookie（不设 Set-Cookie）。 */
function baseHeaders(contentType: string): Record<string, string> {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  }
}

function sendError(res: ServerResponse, status: number, title: string, detail: string): void {
  res.writeHead(status, baseHeaders('text/html; charset=utf-8'))
  res.end(errorDoc(status, title, detail))
}

/** 访问日志（票据段剥除）：`[artifact] GET sid=<sid> status=<code>`。 */
function logAccess(method: string, sessionId: string, status: number): void {
  console.log(`[artifact] ${method} sid=${sessionId} status=${status}`)
}

/** 错误响应统一收口：sendError + 访问日志（各错误分支共用；票据不落盘——F9）。 */
function respondError(res: ServerResponse, method: string, sessionId: string, status: number, title: string, detail: string): void {
  sendError(res, status, title, detail)
  logAccess(method, sessionId, status)
}

/** 非 GET 一律 405（Allow: GET）。返回 true = 请求已响应，调用方收口。 */
function rejectNonGet(res: ServerResponse, method: string): boolean {
  if (method === 'GET') return false
  res.writeHead(HTTP_METHOD_NOT_ALLOWED, { ...baseHeaders('text/html; charset=utf-8'), Allow: 'GET' })
  res.end(errorDoc(HTTP_METHOD_NOT_ALLOWED, '产物不可预览', '该端点仅支持 GET 请求。'))
  logAccess(method, '-', HTTP_METHOD_NOT_ALLOWED)
  return true
}

/** 剥 query（?r=<revision> cache-buster 等不参与鉴权与路径归属）。 */
function stripUrlQuery(rawUrl: string): string {
  const queryStart = rawUrl.indexOf('?')
  return queryStart === -1 ? rawUrl : rawUrl.slice(0, queryStart)
}

/** 鉴权段（同一 403 拒绝面）：票据校验 + 会话存在性。返回 true = 已响应 403，调用方收口。 */
function rejectInvalidTicketOrSession(
  artifactService: ArtifactService,
  res: ServerResponse,
  method: string,
  sessionId: string,
  ticket: string,
): boolean {
  // 畸形 sid 在票表必 miss → 同一 403 拒绝面；sid 合法性 SSOT 在
  // resolveOwnership 的 isPiSessionId，不在此重复判定。
  if (!artifactService.validateTicket(ticket, sessionId).ok) {
    respondError(res, method, sessionId, HTTP_FORBIDDEN, '产物不可预览', '预览票据无效、已过期或已撤销，请从会话内重新打开预览以获取新票据。')
    return true
  }
  if (!artifactService.hasSession(sessionId)) {
    respondError(res, method, sessionId, HTTP_FORBIDDEN, '产物不可预览', '没有访问该产物的权限（会话不存在）。')
    return true
  }
  return false
}

/** 归属校验失败响应：404（树内不存在 / 目录缺 index）与 403（其余）两分支。 */
function respondOwnershipFailure(res: ServerResponse, method: string, sessionId: string, reason: OwnershipFailureReason): void {
  if (reason === 'not_found' || reason === 'index_missing') {
    respondError(res, method, sessionId, HTTP_NOT_FOUND, '产物不存在', reason === 'index_missing'
      ? '目录内没有 index.html，无法作为产物页面加载。'
      : '该会话产物树内没有这个文件，可能已被移动或删除。')
    return
  }
  respondError(res, method, sessionId, HTTP_FORBIDDEN, '产物不可预览', reason === 'bad_session_id'
    ? '没有访问该产物的权限（会话标识无效）。'
    : '请求路径超出该会话产物的允许范围。')
}

/** stat 预判失败响应：413 超限 / 404 树内竞态删除（与归属段同语义）。 */
function respondStatFailure(res: ServerResponse, method: string, sessionId: string, reason: 'not_found' | 'too_large'): void {
  if (reason === 'too_large') {
    const limitMb = Math.floor(ARTIFACT_MAX_RESPONSE_BYTES / BYTES_PER_MIB)
    respondError(res, method, sessionId, HTTP_PAYLOAD_TOO_LARGE, '产物过大', `该产物超过单文件 ${limitMb} MB 上限，无法通过预览加载。`)
    return
  }
  respondError(res, method, sessionId, HTTP_NOT_FOUND, '产物不存在', '该会话产物树内没有这个文件，可能已被移动或删除。')
}

/**
 * 鉴权通过后的归属 + stat + 读取 + 200 响应段（恒完整响应本请求）。
 *
 * 归属校验唯一单点 = resolveOwnership（越界 / symlink 逃逸 / 编码注入统一 403；
 * 目录 → index.html 映射在其内完成——absPath 恒为最终服务路径，最终服务路径全程
 * 同一校验单点，树内 symlink index.html 不可借道穿透逃逸检测）。处理序（状态码语义
 * 与 api.md 一致）：403 归属校验 → 404 树内不存在/目录缺 index → 413 大小预判 →
 * 200 读字节响应。
 */
function serveAuthorizedArtifact(
  artifactService: ArtifactService,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  sessionId: string,
  encodedRel: string,
  bridgeReq: ReturnType<typeof parseBridgeRequest>,
): void {
  const ownership = artifactService.resolveOwnership(sessionId, encodedRel)
  if (!ownership.ok) {
    respondOwnershipFailure(res, method, sessionId, ownership.reason)
    return
  }
  // stat：413 大小预判（读之前预判不截断；树内竞态删除 → 404，与归属段同语义）。
  const stat = artifactService.statWithin(sessionId, ownership.absPath)
  if (!stat.ok) {
    respondStatFailure(res, method, sessionId, stat.reason)
    return
  }
  // 读字节（内部错误 → 500，不泄露细节；413 已在读之前预判——不截断）。
  const servePath = ownership.absPath
  const bytes = artifactService.readArtifact(servePath)
  if (bytes === null) {
    respondError(res, method, sessionId, HTTP_INTERNAL_ERROR, '产物读取失败', '服务端读取产物内容时出错，请稍后重试。')
    return
  }
  let body: Uint8Array | string = bytes
  if (bridgeReq.bridge && isHtmlPath(servePath) && bridgeReq.revision !== undefined && bridgeReq.loadId !== undefined) {
    try {
      const rel = decodeURIComponent(encodedRel)
      const injected = injectArtifactBridge(Buffer.from(bytes).toString('utf8'), {
        artifactId: `${sessionId}/${rel}`,
        revision: bridgeReq.revision,
        loadId: bridgeReq.loadId,
      })
      body = injected
    } catch (e) {
      // 注入失败降级为原字节（磁盘字节不变；不阻断产物响应）
      console.warn('[artifact-http] bridge injection failed, serving original bytes:', e instanceof Error ? e.message : String(e))
    }
  }
  const headers = baseHeaders(extContentType(servePath))
  headers['Content-Length'] = String(typeof body === 'string' ? Buffer.byteLength(body, 'utf8') : body.byteLength)
  if (isHtmlPath(servePath)) headers['Content-Security-Policy'] = buildArtifactDocumentCsp(originFromHost(req))
  res.writeHead(HTTP_OK, headers)
  res.end(body)
  logAccess(method, sessionId, HTTP_OK)
}

/** 500 兜底响应（sendError 失败时放弃本条响应；访问日志恒记）。 */
function respondInternalError(res: ServerResponse, method: string, sessionId: string): void {
  try {
    sendError(res, HTTP_INTERNAL_ERROR, '产物读取失败', '服务端内部错误，请稍后重试。')
  } catch (err) {
    // 响应已不可写（客户端断开）——放弃本条响应，仅留痕，不影响服务存活。
    console.warn('[artifact-http] failed to send internal error response:', err instanceof Error ? err.message : String(err))
  }
  logAccess(method, sessionId, HTTP_INTERNAL_ERROR)
}

/**
 * 由 ArtifactService 构造产物端点 handler（ConnectionManager 分派注入；infra→services
 * 经 import type 接口依赖，实例由组合根传入）。
 *
 * 处理序（状态码语义与 api.md 一致）：405 非 GET → 400 结构缺失 → 403 sid 非法 →
 * 403 票据校验 → 403 会话不存在 → 403 归属校验（越界/逃逸/编码注入；目录 → index.html
 * 映射在其内完成——最终服务路径全程同一校验单点，树内 symlink index.html 不可借道
 * 穿透逃逸检测）→ 404 树内不存在/目录缺 index → 413 大小预判 → 200 读字节响应。
 * 全部分支收口同一响应头基座与错误文档；异常兜底 500 且不中断进程（端点内部错误回
 * 可读错误文档，不抛崩）。
 */
export function createArtifactHttpHandler(artifactService: ArtifactService): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const method = req.method ?? 'GET'
    if (rejectNonGet(res, method)) return
    const bridgeReq = parseBridgeRequest(req.url ?? '')
    const parsed = parseArtifactRequest(stripUrlQuery(req.url ?? ''))
    if (!parsed.ok) {
      respondError(res, method, '-', HTTP_BAD_REQUEST, '产物地址不完整', '请求缺少票据或目标路径段，请从会话内重新打开预览。')
      return
    }
    const { sessionId, ticket, encodedRel } = parsed
    try {
      if (rejectInvalidTicketOrSession(artifactService, res, method, sessionId, ticket)) return
      serveAuthorizedArtifact(artifactService, req, res, method, sessionId, encodedRel, bridgeReq)
    } catch {
      // 端点内部错误兜底：可读错误文档，不抛崩进程（挂点契约「端点内部错误回可读错误文档」）。
      respondInternalError(res, method, sessionId)
    }
  }
}
