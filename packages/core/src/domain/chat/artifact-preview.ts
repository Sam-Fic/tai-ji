/**
 * 桌面 html 预览编排单点（remote-host-parity E9/E12/F11）。
 *
 * 语义：产物绝对路径 → rel 推导（artifactsRelPathOf）→ WS `file.readBinary` 拉字节 →
 * IPC `artifact:cache-put` 原子落盘 html-cache → IPC `artifact:loopback-url` 取带票据
 * loopback URL。本地+远程统一（F11：本地模式也走本链——`local-file://` 已退出 html 预览
 * 链，白名单制退役后统一准入 = 票据 + 会话树归属）。
 *
 * 分层与 image-source-resolver 同款（MF-7 平台边界）：三条通道经 port 注入（生产装配点 =
 * renderer main.ts bootstrap；port 实现收敛 renderer lib/ipc → electronAPI / core api
 * file 域），内核不 import transport、不懒探测 preload。
 *
 * 状态纪律：per-session inflight 分区（ADR-0049 同族——本模块无 Vue 实例状态，分区键即
 * sessionId）；无 entries 记账（每次 resolve 重拉——revision 驱动刷新语义，断连回看由
 * 容器保留旧 iframe URL 承载）；无轮询无定时器（ADR-0097/0190）。
 */
import { artifactsRelPathOf } from '@taiji/shared'
import type { ArtifactCachePutResult, ArtifactLoopbackUrlResult, FileBinaryErrorCode } from '@taiji/shared'

/** WS readBinary 通道（core api file 域 readBinary 的镜像签名；renderer bootstrap 注入）。
 *  失败 = reject（Error 携带 code 属性 ∈ FileBinaryErrorCode——core transport error envelope
 *  同源），编排层 catch 提取 code 转结构化 reason。 */
export type ArtifactPreviewReadPort = (
  sessionId: string,
  path: string,
) => Promise<{ ok: true; base64: string; sha256: string; size: number }>

/** IPC cache-put 通道（renderer lib/ipc artifactCachePut 的镜像签名）。 */
export type ArtifactPreviewCachePutPort = (payload: {
  sessionId: string
  relPath: string
  base64: string
}) => Promise<ArtifactCachePutResult>

/** IPC loopback-url 通道（renderer lib/ipc artifactLoopbackUrl 的镜像签名）。 */
export type ArtifactPreviewLoopbackUrlPort = (payload: {
  sessionId: string
  relPath: string
  revision: number
}) => Promise<ArtifactLoopbackUrlResult>

const STATE_KEY = '__taiji_agent_artifact_preview_state__'

interface ArtifactPreviewGlobalState { // oe-exempt:20261216:framework:编排层 globalThis 单例状态容器形状（image-source-resolver 同款非扩展点；port 字段是注入缝，容器本身无第二实现语义）
  readPort: ArtifactPreviewReadPort | undefined
  cachePutPort: ArtifactPreviewCachePutPort | undefined
  loopbackUrlPort: ArtifactPreviewLoopbackUrlPort | undefined
  /** sessionId → in-flight resolve Promise（同键并发共享，防双拉双写） */
  inflight: Map<string, Promise<ArtifactPreviewResolution>>
}

function state(): ArtifactPreviewGlobalState {
  const g = globalThis as unknown as Record<string, unknown>
  if (!g[STATE_KEY]) {
    g[STATE_KEY] = {
      readPort: undefined,
      cachePutPort: undefined,
      loopbackUrlPort: undefined,
      inflight: new Map<string, Promise<ArtifactPreviewResolution>>(),
    }
  }
  return g[STATE_KEY] as ArtifactPreviewGlobalState
}

/**
 * 注入三条通道（renderer main.ts bootstrap 单点；headless/web 不注入 → 解析显式失败
 * `unavailable`，消费方走显式不可预览错误态——不让容器静默挂载空 iframe）。
 * 传 undefined = 清除（测试复位）。
 */
export function setArtifactPreviewPorts(
  ports:
    | {
        /** WS readBinary 通道（web/mock 同可用——core transport command） */
        read?: ArtifactPreviewReadPort
        /** IPC cache-put 通道（web/mock / 旧 preload 缺位 → undefined） */
        cachePut?: ArtifactPreviewCachePutPort
        /** IPC loopback-url 通道（web/mock / 旧 preload 缺位 → undefined） */
        loopbackUrl?: ArtifactPreviewLoopbackUrlPort
      }
    | undefined,
): void {
  const s = state()
  s.readPort = ports?.read
  s.cachePutPort = ports?.cachePut
  s.loopbackUrlPort = ports?.loopbackUrl
}

/** 解析失败原因（IPC reason 与 fileBinary 错误码的并集 + 形态缺失/通道异常）。 */
export type ArtifactPreviewFailureReason =
  | FileBinaryErrorCode
  | 'invalid_session'
  | 'invalid_path'
  | 'write_failed'
  | 'unavailable'
  | 'read_failed'

/** FileBinaryErrorCode 词表（reject Error.code 的合法收窄域；词表外 → read_failed） */
const FILE_BINARY_CODES: ReadonlySet<string> = new Set([
  'not_found',
  'is_dir',
  'out_of_scope',
  'is_unsupported',
  'too_large',
  'invalid_hash',
  'permission_denied',
  'read_failed',
])

/** readBinary reject 的 Error.code 结构化提取（词表外/缺位 → read_failed 兑底） */
function readFailureReason(e: unknown): ArtifactPreviewFailureReason {
  if (e !== null && typeof e === 'object' && 'code' in e) {
    const code = (e as { code: unknown }).code
    if (typeof code === 'string' && FILE_BINARY_CODES.has(code)) return code as FileBinaryErrorCode
  }
  return 'read_failed'
}

export type ArtifactPreviewResolution =
  | { ok: true; url: string }
  | { ok: false; reason: ArtifactPreviewFailureReason }

/**
 * 解析产物的可加载 loopback URL（HtmlPreviewInline 经 deps artifactUrlOf 消费的唯一入口）。
 *
 * 任一环节失败 → { ok:false, reason }（结构化，容器按原因显可读文案）；同 (session, path,
 * revision) 并发请求共享 in-flight Promise。
 */
export async function resolveArtifactPreviewUrl(
  sessionId: string,
  absPath: string,
  revision: number,
): Promise<ArtifactPreviewResolution> {
  const s = state()
  if (!s.readPort || !s.cachePutPort || !s.loopbackUrlPort) {
    return { ok: false, reason: 'unavailable' }
  }
  if (typeof sessionId !== 'string' || sessionId === '') {
    // 无会话语境：rel 推导与票据都锚定 sessionId（容器侧已先行拦截，此为装配直调防线）
    return { ok: false, reason: 'invalid_session' }
  }
  // rel 推导：路径不含该会话 artifacts 标记段 = 会话外路径（白名单退役后的统一边界，
  // HP5）——与 runtime readBinary 的归属校验同语义，这里先行短路省一次必败 RPC。
  const relPath = artifactsRelPathOf(absPath, sessionId)
  if (relPath === null) return { ok: false, reason: 'out_of_scope' }
  const inflightKey = `${sessionId}\u0000${absPath}\u0000${revision}`
  const inflight = s.inflight.get(inflightKey)
  if (inflight) return inflight
  const task = (async (): Promise<ArtifactPreviewResolution> => {
    try {
      // read 失败 = reject（Error.code ∈ FileBinaryErrorCode，transport error envelope 同源）
      const read = await s.readPort!(sessionId, absPath)
      const put = await s.cachePutPort!({ sessionId, relPath, base64: read.base64 })
      if (!put.ok) return { ok: false, reason: put.reason }
      const url = await s.loopbackUrlPort!({ sessionId, relPath, revision })
      if (!url.ok) return { ok: false, reason: url.reason }
      return { ok: true, url: url.url }
    } catch (e) {
      // readBinary 通道异常：Error.code 结构化提取（词表外 → read_failed 兑底）
      return { ok: false, reason: readFailureReason(e) }
    } finally {
      s.inflight.delete(inflightKey)
    }
  })()
  s.inflight.set(inflightKey, task)
  return task
}

/**
 * 产物源码读取（HtmlPreviewInline 源码态经 deps readArtifact 消费）：WS `file.readBinary`
 * 拉字节 → base64 → UTF-8 解码。票据通道语义（F14/E24：`localFile:read` 的 html 消费退役）。
 * 失败 throw，Error 携带结构化 reason 属性（容器按原因显具体文案）。
 */
export async function readArtifactSource(sessionId: string, absPath: string): Promise<{ content: string }> {
  const s = state()
  if (!s.readPort) {
    throw Object.assign(new Error('artifact source read unavailable'), { reason: 'unavailable' })
  }
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw Object.assign(new Error('readBinary failed: invalid_session'), { reason: 'invalid_session' })
  }
  try {
    const read = await s.readPort(sessionId, absPath)
    return { content: decodeArtifactBase64Text(read.base64) }
  } catch (e) {
    // transport reject（Error.code ∈ FileBinaryErrorCode）→ 契约形态（Error.reason）转译：
    // 容器 readReasonOf 按 reason 显具体文案（deps 契约与解析单点共用同一结构化属性）
    throw Object.assign(new Error(`readBinary failed: ${readFailureReason(e)}`), { reason: readFailureReason(e) })
  }
}

/** base64 → UTF-8 文本（renderer/core 浏览器安全：atob + TextDecoder，无 node:Buffer）。 */
export function decodeArtifactBase64Text(base64: string): string {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return new TextDecoder('utf-8').decode(bytes)
}

/**
 * 清理指定 session 的 in-flight 记账：useChat.disposeSession 编排调用（与
 * disposeImageSourceForSession 同点收敛）。
 */
export function disposeArtifactPreviewForSession(sessionId: string): void {
  const s = state()
  for (const key of s.inflight.keys()) {
    if (key.startsWith(`${sessionId}\u0000`)) s.inflight.delete(key)
  }
}

/** 测试复位（port 注入 + inflight 全清）。 */
export function _resetArtifactPreviewForTest(): void {
  const g = globalThis as unknown as Record<string, unknown>
  delete g[STATE_KEY]
}
