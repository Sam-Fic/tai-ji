// artifact-preview —— 移动端 html 预览同源直连装配（remote-host-parity F13/E13，MP1–MP3）。
//
// 数据面 = runtime `/artifact/<sid>/<ticket>/<rel>?r=<revision>` 同源端点（cf4e372d4）：
// 移动壳由 runtime 同源 HTTP 托管（connection-profile WS URL 从 location.host 派生），
// iframe 与 fetch 都落在移动壳 CSP 既有源内（index.html `default-src 'self'` 回退
// frame-src + `connect-src 'self'` 覆盖同源 fetch）——移动壳 CSP 零改动（MP3）。
//
// 机制（api.md「移动端 deps 契约」节）：
// - 票据：core api `artifact.ticket { sessionId }`（经已鉴权 WS 签发，绑定 sessionId），
//   per-session 内存缓存 + 懒过期（读 expiresAt 时判定，无定时器无轮询——ADR-0097/0190）+
//   in-flight 去重（同 session 并发预览只签一次）；有效期内重复预览/子资源复用同一票据（MP2）。
// - 重取（事件驱动，非轮询）：WS 断开 → runtime revokeConnection 已撤销连接绑定票据 →
//   清缓存，下次 artifactUrlOf 重签（MP2 断开侧）；端点 403（过期/撤销/轮换）→ readArtifact
//   清缓存重签后重试一次（MP2 过期侧），仍 403 才显式失败。
// - rel 派生：absPath 按 ADR-0141 会话树公式锚点 `ext-sessions/<sid>/artifacts/` 切分——
//   客户端不持有远程 dataDir 知识，锚点是路径公式协议（shared paths.ts getSessionArtifactsDir
//   的字面形态）；锚外路径不可服务（reject reason=not_found，不猜前缀）。
// - readArtifact：同源 fetch `credentials: 'omit'`（端点对产物子树零 cookie，语义对齐）；
//   非 200 reject，Error 携带结构化 `reason` ∈ not_found/forbidden/too_large/network
//   （容器按原因显可读文案；iframe 渲染失败态归容器/桌面枝）。
//
// 契约过渡（双形态 readArtifact）：桌面 html 预览枝的 ChatViewDeps 契约改造（readArtifact
// 签名 (sessionId, absPath)）并行实现中，ui 契约暂为旧签名 (absPath)。chatArtifactDeps
// 输出的 readArtifact 取 (first, second?) 形态：旧容器 1 参调用（= absPath，sessionId 走
// fallbackSessionId 闭包）/ 新契约 2 参调用（= sessionId, absPath），运行时按参数个数归一，
// 对新旧两个契约签名均类型兼容（optional 第二参 ≤ 目标必需参数）。契约落盘后 1 参分支即死
// 分支，可随后清理（残留面 = 一个归一化分支，无行为漂移）。
import { watch } from 'vue'
import { getState } from '@taiji/core/transport/ws-client'
import * as artifactApi from '@taiji/core/transport/api/domains/artifact'

/** readArtifact / artifactUrlOf 失败原因词表（api.md 移动端 deps 契约节四值） */
export type ArtifactReadReason = 'not_found' | 'forbidden' | 'too_large' | 'network'

// 产物端点状态码语义（与 runtime artifact-http.ts 同构：403 准入拒绝 / 404 树内缺失 /
// 413 超上限；其余归 network 可重试面）
const HTTP_FORBIDDEN = 403
const HTTP_NOT_FOUND = 404
const HTTP_PAYLOAD_TOO_LARGE = 413

/** 带 reason 的 reject Error（容器经 err.reason 结构化读取，同 ui 契约错误形态） */
export type ArtifactReadError = Error & { reason?: ArtifactReadReason }

function reasonError(reason: ArtifactReadReason, message: string): ArtifactReadError {
  const e: ArtifactReadError = new Error(message)
  e.reason = reason
  return e
}

/**
 * absPath → 端点 rel（产物树内相对路径）。
 * 锚点 = ADR-0141 会话树公式 `ext-sessions/<sid>/artifacts/`；sid 出现在路径中段
 * （`<dataDir>/ext-sessions/<sid>/artifacts/<rel>`），锚定完整含 sid 形态防跨会话误切。
 * 锚外路径返回 null（不可服务——客户端无 dataDir 知识，不猜前缀）。
 */
export function artifactRelOf(sessionId: string, absPath: string): string | null {
  const marker = `/ext-sessions/${sessionId}/artifacts/`
  const idx = absPath.indexOf(marker)
  if (idx === -1) return null
  const rel = absPath.slice(idx + marker.length)
  return rel === '' ? null : rel
}

/** rel 逐段 encodeURIComponent（文件名含空格/中文/#/? 时不破坏 URL 段结构；`/` 分隔保留） */
function encodeRelSegments(rel: string): string {
  return rel.split('/').map((seg) => encodeURIComponent(seg)).join('/')
}

/** 同源产物 URL 拼接（纯函数，单测锚点）：`<origin>/artifact/<sid>/<ticket>/<rel>?r=<revision>` */
export function artifactUrl(
  sessionId: string,
  ticket: string,
  rel: string,
  revision: number,
  origin: string,
): string {
  const base = origin.endsWith('/') ? origin.slice(0, -1) : origin
  return `${base}/artifact/${sessionId}/${ticket}/${encodeRelSegments(rel)}?r=${revision}`
}

/** 缓存票据记录（expiresAt 为签发回执的绝对过期时刻，懒过期读时判定） */
interface CachedTicket { // oe-exempt:20261216:framework:票据缓存记录的数据形状契约（非扩展点）
  ticket: string
  expiresAt: number
}

/** fetch 注入面（缺省 globalThis.fetch + credentials omit；测试注入捕获型 fake） */
export type ArtifactFetcher = (url: string, init: { credentials: RequestCredentials }) => Promise<Response>

/** WS 断开订阅注入面（返回停止函数；缺省 watch core ws-client 连接态，非 connected 边沿触发） */
export type ConnectionLostSubscription = (cb: () => void) => () => void

/** 缺省断开订阅：core ws-client 连接态离开 connected（disconnected/restarting/failed 等）即清票据 */
const DEFAULT_CONNECTION_LOST: ConnectionLostSubscription = (cb) =>
  watch(getState(), (state) => {
    if (state !== 'connected') cb()
  })

const DEFAULT_FETCHER: ArtifactFetcher = (url, init) => fetch(url, init)

export interface ArtifactPreviewDeps { // oe-exempt:20261216:framework:构造依赖注入范围（生产缺省 + 单测 fake 两侧，DI 形态单实现常态）
  /** 票据签发源；缺省 core api artifact.ticket（测试注入 mock 域） */
  ticketSource?: Pick<typeof artifactApi, 'ticket'>
  /** fetch 注入面；缺省 globalThis.fetch（credentials omit 固定） */
  fetcher?: ArtifactFetcher
  /** 页面 origin（同源基准）；缺省 location.origin（移动壳由 runtime 同源托管） */
  originOf?: () => string
  /** 时钟（懒过期判定）；缺省 Date.now */
  now?: () => number
  /** WS 断开订阅；缺省 watch ws-client getState */
  onConnectionLost?: ConnectionLostSubscription
}

export interface ArtifactPreview { // oe-exempt:20261216:framework:预览装配工厂返回契约（DI seam——单测 fake 注入面，非扩展点）
  /** 票据签发 + 同会话缓存 + 同源 URL 拼接（ChatViewDeps.artifactUrlOf 契约形态） */
  artifactUrlOf(sessionId: string, absPath: string, revision: number): Promise<string>
  /** 同源 fetch 读产物文本（新契约形态 (sessionId, absPath)；readArtifact(reason) reject） */
  readArtifact(sessionId: string, absPath: string): Promise<{ content: string }>
  /** 事件驱动重取入口：清空票据缓存（WS 断开侧由缺省订阅自动触发） */
  invalidateTickets(): void
}

export function createArtifactPreview(deps: ArtifactPreviewDeps = {}): ArtifactPreview {
  const ticketOf = deps.ticketSource?.ticket ?? artifactApi.ticket
  const fetcher = deps.fetcher ?? DEFAULT_FETCHER
  const originOf = deps.originOf ?? (() => location.origin)
  const now = deps.now ?? Date.now

  const cache = new Map<string, CachedTicket>()
  const inFlight = new Map<string, Promise<string>>()

  // 断开订阅：组件 setup 内调用本工厂 → watch 挂组件 effect scope，卸载自动停；
  // 非组件上下文（单测）由注入 fake 承担，无泄漏面。
  ;(deps.onConnectionLost ?? DEFAULT_CONNECTION_LOST)(() => {
    cache.clear()
  })

  /** 取票据：缓存命中（未过期）直接复用；在途去重；否则经 WS 签发并落缓存 */
  function ensureTicket(sessionId: string): Promise<string> {
    const cached = cache.get(sessionId)
    if (cached && now() < cached.expiresAt) return Promise.resolve(cached.ticket)
    const pending = inFlight.get(sessionId)
    if (pending) return pending
    const issuing = (async () => {
      const r = await ticketOf(sessionId)
      cache.set(sessionId, { ticket: r.ticket, expiresAt: r.expiresAt })
      return r.ticket
    })()
    inFlight.set(sessionId, issuing)
    return issuing.finally(() => {
      inFlight.delete(sessionId)
    })
  }

  async function ensureUrl(sessionId: string, absPath: string, revision: number): Promise<string> {
    const rel = artifactRelOf(sessionId, absPath)
    if (rel === null) {
      throw reasonError('not_found', `artifact path outside session artifacts tree: rejected`)
    }
    const ticket = await ensureTicket(sessionId)
    return artifactUrl(sessionId, ticket, rel, revision, originOf())
  }

  return {
    artifactUrlOf(sessionId, absPath, revision) {
      return ensureUrl(sessionId, absPath, revision)
    },

    async readArtifact(sessionId, absPath) {
      let res: Response
      try {
        res = await fetcher(await ensureUrl(sessionId, absPath, 0), { credentials: 'omit' })
        // 403 = 票据过期/撤销/轮换（事件驱动重取一次：清缓存重签后重试；仍 403 显式失败）
        if (res.status === HTTP_FORBIDDEN) {
          cache.delete(sessionId)
          res = await fetcher(await ensureUrl(sessionId, absPath, 0), { credentials: 'omit' })
        }
      } catch (e) {
        // fetch 网络层失败（断连/DNS/中断）——与端点拒绝区分（reason=network 可重试）
        throw reasonError('network', `artifact fetch failed: ${e instanceof Error ? e.message : String(e)}`)
      }
      if (!res.ok) {
        const reason: ArtifactReadReason =
          res.status === HTTP_NOT_FOUND
            ? 'not_found'
            : res.status === HTTP_FORBIDDEN
              ? 'forbidden'
              : res.status === HTTP_PAYLOAD_TOO_LARGE
                ? 'too_large'
                : 'network'
        throw reasonError(reason, `artifact endpoint responded ${res.status}`)
      }
      return { content: await res.text() }
    },

    invalidateTickets() {
      cache.clear()
    },
  }
}

/**
 * ChatViewDeps 装配面（MobileMessageStream spread 进 deps 后 provide；MP3 静态锚点）。
 *
 * readArtifact 双形态：旧容器 readArtifact(absPath) 单参调用 → sessionId 取
 * fallbackSessionId（组件闭包 props.sessionId）；新契约 readArtifact(sessionId, absPath)
 * 双参调用 → 显式参优先。artifactUrlOf 契约形态两侧一致（桌面枝落盘字段后直接匹配）。
 */
export interface ChatArtifactDeps { // oe-exempt:20261216:framework:ChatViewDeps 装配子形状契约（桌面枝契约面的一部分，非扩展点）
  artifactUrlOf: (sessionId: string, absPath: string, revision: number) => Promise<string>
  readArtifact: (first: string, second?: string) => Promise<{ content: string }>
}

export function chatArtifactDeps(preview: ArtifactPreview, fallbackSessionId: () => string): ChatArtifactDeps {
  return {
    artifactUrlOf: (sessionId, absPath, revision) => preview.artifactUrlOf(sessionId, absPath, revision),
    readArtifact: (first, second) =>
      second !== undefined ? preview.readArtifact(first, second) : preview.readArtifact(fallbackSessionId(), first),
  }
}
