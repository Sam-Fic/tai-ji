/**
 * main loopback 产物端点（remote-host-parity E10/F11）—— `GET /artifact/<sid>/<ticket>/<rel>`。
 *
 * 桌面 html 预览唯一到达路径（本地+远程统一）：sandbox iframe 指向本端点加载客户端
 * html-cache 缓存副本。仅回环（127.0.0.1 临时端口，应用启动创建）；端口与本地票据仅存
 * main 进程内存（应用生命周期，不落盘不进日志，main 重启即失效由 renderer 重取）。
 *
 * 形态对齐 runtime 端点（packages/runtime/src/infra/artifact-http.ts，状态码语义与响应头
 * 基座同构；本体独立——main 不 import runtime）。与 runtime 端点的两处差异：
 * ① 归属树 = 该会话 html-cache 缓存副本树（非 runtime 侧 artifacts 树）；
 * ② `frame-ancestors` 按 D2 探针实证写死 `file: http://localhost:* http://127.0.0.1:*`
 *   （打包态 `file://` 父页 `window.origin === "null"`，只有含 `file:` 的组合放行；
 *   `'self'` / `*` / `http://127.0.0.1:*` / `'none'` 全被 Chromium 拦截；dev 父页
 *   `http://localhost:<vitePort>` 需 `http://localhost:*`）。
 *
 * 职责边界：
 * - 分派：GET-only；405 非 GET；400 结构缺失；403 sid 非法/票据无效/跨 session/越界；
 *   404 缓存缺失（可读错误文档——桌面缓存模式保证主文档已缓存，子资源缺失显式可见）；
 *   413 超过 ARTIFACT_MAX_RESPONSE_BYTES（stat 预判，不截断）；500 内部错误。
 * - 响应头纪律：全部响应 Cache-Control: no-store + Referrer-Policy: no-referrer +
 *   X-Content-Type-Options: nosniff + 无 Set-Cookie；.html/.htm 附加内容级 CSP（origin
 *   从请求 Host 派生，禁 `*` 与裸 `http:` 泛源）。
 * - 日志纪律：只记 sid + 状态码，票据段与 rel 不进日志（票据不落盘——F9）。
 */
import { randomBytes } from 'node:crypto'
import { readFileSync, statSync, type Stats } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'

import { ARTIFACT_MAX_RESPONSE_BYTES, BYTES_PER_MB, parseBridgeRequest, injectArtifactBridge } from '@taiji/shared'
import { isPiSessionId } from '@taiji/shared/paths'

import { resolveHtmlCachePath, type HtmlCacheFsOps, NODE_FS_OPS } from './html-cache.js'

const HTTP_OK = 200
const HTTP_BAD_REQUEST = 400
const HTTP_FORBIDDEN = 403
const HTTP_NOT_FOUND = 404
const HTTP_METHOD_NOT_ALLOWED = 405
const HTTP_PAYLOAD_TOO_LARGE = 413
const HTTP_INTERNAL_ERROR = 500

/** URL 段结构下限：[sid, ticket, rel...]——缺 ticket 段即结构缺失（400）。 */
const MIN_URL_SEGMENTS = 3

const ARTIFACT_PATH_PREFIX = '/artifact/'

/** 票据熵字节量（32 字节 = 256bit ≥128bit 要求；base64url 编码后 43 字符路径段安全）。 */
const TICKET_BYTES = 32

/**
 * D2 探针实证写死的 frame-ancestors 值（R1 硬约束，改值须重跑探针 hp-frame-ancestors.mjs）：
 * `file:` 容纳打包态 file:// 父页；`http://localhost:*` 容纳 dev vite 父页；
 * `http://127.0.0.1:*` 容纳同端点自嵌套（预览文档 iframe 场景）。
 */
export const LOOPBACK_FRAME_ANCESTORS = 'file: http://localhost:* http://127.0.0.1:*'

/**
 * .html/.htm 的内容级 CSP（与 runtime 端点 buildArtifactDocumentCsp 同构）：origin 为端点
 * 自身精确 origin（从请求 Host 派生），禁 `*` 与裸 `http:` 泛源。产物内联脚本/样式可跑
 * （交互价值），网络出站被 default-src 'none' 封死；frame-ancestors 覆盖 'self' 语义
 * （127.0.0.1:* 显式含同源形态）。
 */
export function buildLoopbackDocumentCsp(origin: string): string {
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline' ${origin}`,
    `style-src 'unsafe-inline' ${origin}`,
    `img-src data: blob: ${origin}`,
    'font-src data:',
    `media-src ${origin} data:`,
    `frame-ancestors ${LOOPBACK_FRAME_ANCESTORS}`,
  ].join('; ')
}

/** 产物子树扩展名 → Content-Type（nosniff 生效前提下映射必须准确；与 runtime 端点同表）。 */
const CONTENT_TYPES: Record<string, string> = {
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
  return CONTENT_TYPES[filePath.slice(dot).toLowerCase()] ?? 'application/octet-stream'
}

function isHtmlPath(filePath: string): boolean {
  const dot = filePath.lastIndexOf('.')
  if (dot === -1) return false
  const ext = filePath.slice(dot).toLowerCase()
  return ext === '.html' || ext === '.htm'
}

function originFromHost(req: IncomingMessage): string {
  const host = req.headers.host
  if (typeof host === 'string' && host.length > 0) return `http://${host}`
  return 'http://127.0.0.1'
}

/** 错误文档（可读 HTML；不反射路径与票据，零子资源）。 */
function errorDoc(status: number, title: string, detail: string): string {
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head><meta charset="utf-8"><title>预览不可用</title>',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '</head>',
    '<body style="font-family:system-ui,sans-serif;max-width:36em;margin:12vh auto;padding:0 1em;line-height:1.6">',
    `<h1>${title}</h1>`,
    `<p>${detail}</p>`,
    `<p style="opacity:.7">（错误码 ${status}）在对话流预览卡上点「刷新」可重新拉取。</p>`,
    '</body></html>',
  ].join('\n')
}

/** 全部响应（含错误）统一的响应头基座：no-store + no-referrer + nosniff；零 cookie。 */
function baseHeaders(contentType: string): Record<string, string> {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  }
}

/** 错误文档响应（writeHead + errorDoc 收口；与原各分支 writeHead+end 内联形态逐字节一致）。 */
function sendError(res: ServerResponse, status: number, title: string, detail: string): void {
  res.writeHead(status, baseHeaders('text/html; charset=utf-8'))
  res.end(errorDoc(status, title, detail))
}

/** 访问日志（票据段剥除，rel 不进日志）：`[artifact-loopback] GET sid=<sid> status=<code>`。 */
function logAccess(method: string, sessionId: string, status: number): void {
  console.log(`[artifact-loopback] ${method} sid=${sessionId} status=${status}`)
}

/** 错误响应统一收口：sendError + 访问日志（各错误分支共用；票据与 rel 不进日志——F9）。 */
function respondError(res: ServerResponse, method: string, sessionId: string, status: number, title: string, detail: string): void {
  sendError(res, status, title, detail)
  logAccess(method, sessionId, status)
}

/** 非 GET 一律 405（Allow: GET）。返回 true = 请求已响应，调用方收口。 */
function rejectNonGet(res: ServerResponse, method: string): boolean {
  if (method === 'GET') return false
  res.writeHead(HTTP_METHOD_NOT_ALLOWED, { ...baseHeaders('text/html; charset=utf-8'), Allow: 'GET' })
  res.end(errorDoc(HTTP_METHOD_NOT_ALLOWED, '预览不可用', '该端点仅支持 GET 请求。'))
  logAccess(method, '-', HTTP_METHOD_NOT_ALLOWED)
  return true
}

/** 剥 query（?r=<revision> cache-buster 不参与鉴权与路径归属）。 */
function stripUrlQuery(rawUrl: string): string {
  const queryStart = rawUrl.indexOf('?')
  return queryStart === -1 ? rawUrl : rawUrl.slice(0, queryStart)
}

/** URL 段结构校验：[sid, ticket, ...rel]——缺 ticket 段或 sid/ticket 空段即结构缺失。 */
function hasValidUrlSegments(segments: string[]): boolean {
  return segments.length >= MIN_URL_SEGMENTS && segments[0].length > 0 && segments[1].length > 0
}

/** rel 解码（统一在归属校验前做；畸形百分号序列 → 403 同一拒绝面）。返回 null = 已响应。 */
function decodeRelOr403(res: ServerResponse, method: string, sessionId: string, relParts: string[]): string | null {
  try {
    return decodeURIComponent(relParts.join('/'))
  } catch {
    respondError(res, method, sessionId, HTTP_FORBIDDEN, '预览不可用', '请求路径超出该会话缓存的允许范围。')
    return null
  }
}

/** 鉴权段：sid 形态 → 票据存在且绑定该 session。返回 true = 已响应 403，调用方收口。 */
function rejectInvalidTicket(tickets: Map<string, string>, res: ServerResponse, method: string, sessionId: string, ticket: string): boolean {
  // 伪造/跨 session/重启后旧票同一 403。
  if (!isPiSessionId(sessionId)) {
    respondError(res, method, sessionId, HTTP_FORBIDDEN, '预览不可用', '没有访问该产物的权限（会话标识无效）。')
    return true
  }
  const expected = tickets.get(sessionId)
  if (expected === undefined || expected !== ticket) {
    respondError(res, method, sessionId, HTTP_FORBIDDEN, '预览不可用', '预览票据无效或已失效，请在对话流预览卡上点「刷新」重新获取。')
    return true
  }
  return false
}

/**
 * 归属段 + stat 预判 + 读取 + 200 响应（票据通过后；恒完整响应本请求）。
 *
 * 归属单点 = resolveHtmlCachePath（rel → canonical resolve → containment → realpath
 * 逃逸检测——「最深已存在祖先 realpath + 后缀重拼」写路径归属裁决形态）。越界统一
 * 403 不回显路径；树内不存在 → 404 可读错误文档（桌面缓存模式保证主文档已缓存，
 * 子资源缺失显式可见）。
 */
function serveCacheEntry(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  sessionId: string,
  rel: string,
  dataDir: string | undefined,
  fsOps: HtmlCacheFsOps,
  bridgeReq: ReturnType<typeof parseBridgeRequest>,
): void {
  const ownership = resolveHtmlCachePath(sessionId, rel, dataDir, fsOps)
  if (!ownership.ok) {
    respondError(res, method, sessionId, HTTP_FORBIDDEN, '预览不可用', '请求路径超出该会话缓存的允许范围。')
    return
  }
  const stat = statCacheEntryOrRespond(res, method, sessionId, ownership.absPath)
  if (stat === null) return
  // 超限 → 413（预判不截断，服务存活）。
  if (stat.size > ARTIFACT_MAX_RESPONSE_BYTES) {
    respondPayloadTooLarge(res, method, sessionId)
    return
  }
  serveCacheBytes(req, res, method, sessionId, ownership.absPath, rel, bridgeReq)
}

/** stat 预判（缓存缺失 → 404；非文件 → 404）。返回 null = 已响应，调用方收口。 */
function statCacheEntryOrRespond(res: ServerResponse, method: string, sessionId: string, absPath: string): Stats | null {
  let stat: Stats
  try {
    stat = statSync(absPath)
  } catch {
    respondError(res, method, sessionId, HTTP_NOT_FOUND, '缓存内容不存在', '该产物的本地缓存副本缺失（可能仅缓存了主文档），请在对话流预览卡上点「刷新」重新拉取。')
    return null
  }
  if (!stat.isFile()) {
    respondError(res, method, sessionId, HTTP_NOT_FOUND, '缓存内容不存在', '目标不是缓存内的文件。')
    return null
  }
  return stat
}

/** 413 响应（预判不截断）。 */
function respondPayloadTooLarge(res: ServerResponse, method: string, sessionId: string): void {
  const limitMb = Math.floor(ARTIFACT_MAX_RESPONSE_BYTES / BYTES_PER_MB)
  respondError(res, method, sessionId, HTTP_PAYLOAD_TOO_LARGE, '产物过大', `该产物超过单文件 ${limitMb} MB 上限，无法通过预览加载。`)
}

/** 读缓存副本 + 200 响应（读失败 → 404 显式可见）。 */
function serveCacheBytes(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  sessionId: string,
  absPath: string,
  rel: string,
  bridgeReq: ReturnType<typeof parseBridgeRequest>,
): void {
  const bytes = readCacheFileSync(absPath)
  if (bytes === null) {
    respondError(res, method, sessionId, HTTP_NOT_FOUND, '缓存内容不存在', '该产物的本地缓存副本读取失败，请在对话流预览卡上点「刷新」重新拉取。')
    return
  }
  let body: Buffer | string = bytes
  if (bridgeReq.bridge && isHtmlPath(absPath) && bridgeReq.revision !== undefined && bridgeReq.loadId !== undefined) {
    try {
      body = injectArtifactBridge(bytes.toString('utf8'), {
        artifactId: `${sessionId}/${rel}`,
        revision: bridgeReq.revision,
        loadId: bridgeReq.loadId,
      })
    } catch (e) {
      // 注入失败降级为原字节（磁盘字节不变；不阻断产物响应）
      console.warn('[artifact-loopback] bridge injection failed, serving original bytes:', e instanceof Error ? e.message : String(e))
    }
  }
  const headers = baseHeaders(extContentType(absPath))
  headers['Content-Length'] = String(typeof body === 'string' ? Buffer.byteLength(body, 'utf8') : body.byteLength)
  if (isHtmlPath(absPath)) headers['Content-Security-Policy'] = buildLoopbackDocumentCsp(originFromHost(req))
  res.writeHead(HTTP_OK, headers)
  res.end(body)
  logAccess(method, sessionId, HTTP_OK)
}

/** 500 兜底响应（sendError 失败时放弃本条响应不影响服务存活；访问日志恒记）。 */
function respondInternalError(res: ServerResponse, method: string, sessionId: string): void {
  try {
    sendError(res, HTTP_INTERNAL_ERROR, '预览不可用', '服务端内部错误，请稍后重试。')
  } catch (writeErr) {
    // 响应已不可写：放弃（出声不静默）
    console.warn(`[artifact-loopback] error response write abandoned: ${String(writeErr)}`)
  }
  logAccess(method, sessionId, HTTP_INTERNAL_ERROR)
}

/** 票据字符集：32 字节 base64url（256bit 高熵；路径段安全——无 `/` `?` `#` `%`）。 */
function newTicket(): string {
  return randomBytes(TICKET_BYTES).toString('base64url')
}

export interface LoopbackServerDeps { // oe-exempt:20261216:framework:构造依赖注入范围（main 组合根/单测构造）
  /** 可选数据根（测试注入）；缺省 getSessionHtmlCacheDir 走 getDataDir()。 */
  dataDir?: string
  /** 文件 IO seam（测试注入）；缺省 node:fs。 */
  fsOps?: HtmlCacheFsOps
}

export interface ArtifactLoopbackServer { // oe-exempt:20261216:framework:loopback 端点句柄契约（startArtifactLoopbackServer 工厂产出；main 生产单例 + 单测独立实例同型，DI 形态单实现常态）
  /** 实际绑定的回环端口（127.0.0.1 临时端口，应用生命周期内稳定）。 */
  readonly port: number
  /**
   * 签发/复用该会话的带票据 loopback URL。同 session 复用同票（应用生命周期票据，
   * 无 TTL——仅回环 + 归属 html-cache 树 + 响应头 CSP 封面，撤销通道 = main 重启全失效）。
   * relPath 归属校验不通过 → invalid_session / invalid_path。
   */
  loopbackUrlOf(sessionId: string, relPath: string, revision: number): { ok: true; url: string } | { ok: false; reason: 'invalid_session' | 'invalid_path' }
  close(): void
}

/** 模块级当前实例（main 应用生命周期单例；IPC handler 经 getter 查询）。 */
let current: ArtifactLoopbackServer | undefined

/** IPC handler（artifact:loopback-url）查询当前 server；未启动/启动失败 → undefined。 */
export function getArtifactLoopbackServer(): ArtifactLoopbackServer | undefined {
  return current
}

/** 测试复位（close 不清 holder——生产生命周期内不重启；显式 stop 双清）。 */
export function stopArtifactLoopbackServer(): void {
  current?.close()
  current = undefined
}

/**
 * 启动 loopback 端点（main.ts whenReady 装配；测试直接构造独立实例驱动）。
 * listen(0, '127.0.0.1') 由 OS 分配临时端口，仅回环可达。
 */
export async function startArtifactLoopbackServer(deps: LoopbackServerDeps = {}): Promise<ArtifactLoopbackServer> {
  const fsOps = deps.fsOps ?? NODE_FS_OPS
  /** sessionId → ticket（应用生命周期复用；main 重启即全失效——进程内存 Map）。 */
  const tickets = new Map<string, string>()

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handleRequest(req, res).catch(() => {
      try {
        res.writeHead(HTTP_INTERNAL_ERROR, baseHeaders('text/html; charset=utf-8'))
        res.end(errorDoc(HTTP_INTERNAL_ERROR, '预览不可用', '服务端内部错误，请稍后重试。'))
      } catch (writeErr) {
        // 响应已不可写（客户端断开）：放弃本条响应，不影响服务存活（出声不静默）
        console.warn(`[artifact-loopback] error response write abandoned: ${String(writeErr)}`)
      }
    })
  })

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? 'GET'
    if (rejectNonGet(res, method)) return
    const bridgeReq = parseBridgeRequest(req.url ?? '')
    const pathname = stripUrlQuery(req.url ?? '')
    if (!pathname.startsWith(ARTIFACT_PATH_PREFIX)) {
      respondError(res, method, '-', HTTP_NOT_FOUND, '预览不可用', '请求路径不正确。')
      return
    }
    // 段结构 [sid, ticket, ...rel]；rel 保留原始编码，decode 统一在归属校验前做。
    const segments = pathname.slice(ARTIFACT_PATH_PREFIX.length).split('/')
    if (!hasValidUrlSegments(segments)) {
      respondError(res, method, '-', HTTP_BAD_REQUEST, '预览地址不完整', '请求缺少票据或目标路径段，请在对话流预览卡上点「刷新」。')
      return
    }
    const [sessionId, ticket, ...relParts] = segments
    try {
      if (rejectInvalidTicket(tickets, res, method, sessionId, ticket)) return
      const rel = decodeRelOr403(res, method, sessionId, relParts)
      if (rel === null) return
      serveCacheEntry(req, res, method, sessionId, rel, deps.dataDir, fsOps, bridgeReq)
    } catch {
      respondInternalError(res, method, sessionId)
    }
  }


  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise)
    server.listen(0, '127.0.0.1', () => resolvePromise())
  })

  const port = (server.address() as { port: number }).port

  const instance: ArtifactLoopbackServer = {
    port,
    loopbackUrlOf(sessionId, relPath, revision) {
      if (!isPiSessionId(sessionId)) return { ok: false, reason: 'invalid_session' }
      // URL 签发前先过归属校验（与端点读侧同一谓词——签发即知越界，不发必 403 的 URL）。
      const ownership = resolveHtmlCachePath(sessionId, relPath, deps.dataDir, fsOps)
      if (!ownership.ok) return { ok: false, reason: ownership.reason }
      let ticket = tickets.get(sessionId)
      if (ticket === undefined) {
        ticket = newTicket()
        tickets.set(sessionId, ticket)
      }
      const encodedRel = relPath.split('/').map(encodeURIComponent).join('/')
      const revisionQuery = Number.isFinite(revision) ? `?r=${Math.floor(revision)}` : ''
      return {
        ok: true,
        url: `http://127.0.0.1:${port}${ARTIFACT_PATH_PREFIX}${sessionId}/${ticket}/${encodedRel}${revisionQuery}`,
      }
    },
    close() {
      server.close()
    },
  }
  current = instance
  return instance
}

/** 读缓存副本字节（归属校验 + stat 预判通过后；读失败 → null 由端点 404）。 */
function readCacheFileSync(absPath: string): Buffer | null {
  try {
    return readFileSync(absPath)
  } catch {
    return null
  }
}
