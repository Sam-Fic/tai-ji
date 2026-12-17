/**
 * 图片源解析器（remote-host-parity E15/F18/F19/F20，五处显示消费点的统一单点）。
 *
 * 语义：远程图片路径 → file.readBinary / readBinaryIfChanged → 客户端 CAS 缓存
 * （既有 IMAGE_CACHE_WRITE 通道，main 侧 sha256 内容寻址 + 原子写 + 坏缓存校验重拉）→
 * local-file:// URL；本地模式路径直通 localFileUrl（行为与改造前逐字一致）。
 *
 * 消费点（全部经本模块，禁止各自拼远程路径 local-file://）：
 * - markdown 相对资源图片（ui markdown-sanitize 同步 hook 经 lookupImageSrc 缓存表 +
 *   MarkdownRenderer 异步 hydrate 通道）
 * - 贴图回显（ui ImageThumb，deps 注入）
 * - 附件 chip 缩略（renderer ContextChipsBar）
 * - DetailPane 图片预览（renderer，本地分支保持直拼语义由 lookupImageSrc 直通承载）
 * - ToolResultImages 读侧 URL 构造（shared localFileUrl 单点；base64→cache 写通道不变）
 *
 * 分层与状态纪律：
 * - 平台边界与 image-cache.ts 同款（MF-7）：读通道经 read port 注入（生产装配点 =
 *   renderer main.ts bootstrap；port 实现收敛 core api file 域 → transport command），
 *   远程模式判据经 mode probe 注入（E19 快照 mode 读口）；内核不 import transport、
 *   不懒探测 preload。
 * - 状态挂 globalThis 单例（同 image-cache.ts STATE_KEY 防双实例：core barrel 与 .vue
 *   SFC 两条编译链共享同一状态容器），per-session 状态按 sessionId Map 分区（ADR-0049
 *   同族——本模块无 Vue 实例状态，分区键即 sessionId）。
 * - 记账键 = (sessionId, 远程路径)。条目 { url, sha256 }：url 指向客户端缓存副本的
 *   local-file:// URL；sha256 是 runtime 对原始字节的内容哈希（IfChanged 短路凭据）。
 *   Map 有界性：同 path 覆盖写，条目数 ≤ 会话内去重图片路径数；dispose 随会话清理。
 * - 无轮询无定时器（ADR-0097/0190）：解析是请求驱动的同步查询 + 事件驱动拉取；显示
 *   失败的重拉由组件 img onerror 显式触发（F20 显示前校验失败即重拉）。
 */
import { localFileUrl } from '@taiji/shared'
import { requestImageWrite } from './image-cache'

/**
 * 图片字节读通道（core api file 域 readBinary/readBinaryIfChanged 的镜像签名）。
 * knownSha256 缺省 = 全量读；传入 = IfChanged 短路读（内容未变无字节返回）。
 */
export type ImageSourceReadPort = (
  sessionId: string,
  path: string,
  knownSha256?: string,
) => Promise<ImageSourceReadOutcome>

export type ImageSourceReadOutcome =
  | { unchanged: true; sha256: string }
  | { unchanged: false; sha256: string; base64: string; size: number }

/** 远程模式判据（E19）：快照 mode === 'remote-proxy' 的读口（renderer bootstrap 注入）。 */
export type ImageSourceModeProbe = () => boolean

/** 单条解析缓存：客户端缓存副本的 local-file:// URL + runtime 内容哈希（IfChanged 凭据）。 */
interface ImageSourceEntry { // oe-exempt:20261216:framework:模块内记账条目形状（结构化声明供字段注释承载契约，非可内联类型别名）
  url: string
  sha256: string
}

const STATE_KEY = '__taiji_agent_image_source_state__'

interface ImageSourceGlobalState { // oe-exempt:20261216:framework:模块级状态容器形状（globalThis 单例的分区结构声明，同 image-cache.ts STATE_KEY 范式）
  readPort: ImageSourceReadPort | undefined
  modeProbe: ImageSourceModeProbe | undefined
  /** sessionId → (远程路径 → 解析条目)；per-session Map 分区（dispose 按 sid 清） */
  entries: Map<string, Map<string, ImageSourceEntry>>
  /** (sessionId \u0000 路径) → in-flight 解析 Promise（同图并发请求共享，防双拉） */
  inflight: Map<string, Promise<string | undefined>>
}

function state(): ImageSourceGlobalState {
  const g = globalThis as unknown as Record<string, unknown>
  if (!g[STATE_KEY]) {
    g[STATE_KEY] = {
      readPort: undefined,
      modeProbe: undefined,
      entries: new Map<string, Map<string, ImageSourceEntry>>(),
      inflight: new Map<string, Promise<string | undefined>>(),
    }
  }
  return g[STATE_KEY] as ImageSourceGlobalState
}

/**
 * 注入读通道与模式判据（renderer main.ts bootstrap 单点；headless/web 不注入 → 远程
 * 解析不可用，消费方回退既有直拼形态）。传 undefined = 清除（测试复位）。
 */
export function setImageSourceReadPort(port: ImageSourceReadPort | undefined): void {
  state().readPort = port
}

export function setImageSourceModeProbe(probe: ImageSourceModeProbe | undefined): void {
  state().modeProbe = probe
}

/** 远程模式判定：未注入 probe（mock/web）→ 恒本地（保持既有直拼行为，零回归）。 */
function isRemote(): boolean {
  return state().modeProbe?.() ?? false
}

/**
 * 同步查询（markdown-sanitize 同步 hook 的接入面）：本地模式/无 session → 直通
 * localFileUrl；远程模式缓存命中 → 缓存 URL；远程未缓存 → undefined（由异步 hydrate
 * 通道补齐，见 resolveImageSrc）。
 */
export function lookupImageSrc(sessionId: string | undefined, absPath: string): string | undefined {
  if (!isRemote()) return localFileUrl(absPath)
  if (!sessionId) return undefined
  return state().entries.get(sessionId)?.get(absPath)?.url
}

/** 缓存条目写入（per-session 分区惰性建）。 */
function putEntry(sessionId: string, absPath: string, entry: ImageSourceEntry): void {
  let partition = state().entries.get(sessionId)
  if (!partition) {
    partition = new Map<string, ImageSourceEntry>()
    state().entries.set(sessionId, partition)
  }
  partition.set(absPath, entry)
}

/**
 * 源文件扩展名 → mimeType（main 侧 MIME_EXTENSIONS 落盘扩展名映射的输入；未知扩展 →
 * 空串，main 缺省 .png 落盘——内容字节不受影响，仅缓存文件名扩展缺省）。
 */
const EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp',
}

function mimeFromPath(absPath: string): string {
  const dot = absPath.lastIndexOf('.')
  if (dot === -1) return ''
  return EXT_MIME[absPath.slice(dot).toLowerCase()] ?? ''
}

/**
 * 异步解析（五处消费点的统一入口）：
 * - 本地模式 → 直通 URL（同步等价，Promise 包装）。
 * - 远程模式：缓存命中 → 缓存 URL；in-flight 共享；未命中 → 全量读 → IMAGE_CACHE_WRITE
 *   落盘（main 原子写 + CAS）→ 记账 → 缓存 URL。
 * - opts.repull（F20 显示失败重拉）：已有条目时先 IfChanged（内容未变 → unchanged 短路
 *   返回既有 URL——远程内容未变时重传无益，本地副本的修复由下一次全量读的 main 侧
 *   校验重拉承接；内容已变 → 新字节落盘 → 新 URL）。
 *
 * 失败（无 port / RPC 失败 / 写通道缺位（帽满/web））→ undefined：消费方走既有降级形态。
 */
export async function resolveImageSrc(
  sessionId: string | undefined,
  absPath: string,
  opts?: { repull?: boolean },
): Promise<string | undefined> {
  if (!isRemote()) return localFileUrl(absPath)
  if (!sessionId || !absPath) return undefined
  const s = state()
  const known = s.entries.get(sessionId)?.get(absPath)
  if (known && !opts?.repull) return known.url
  const inflightKey = `${sessionId}\u0000${absPath}`
  const inflight = s.inflight.get(inflightKey)
  if (inflight) return inflight
  const port = s.readPort
  if (!port) return known ? known.url : undefined
  const task = (async (): Promise<string | undefined> => {
    try {
      const outcome = await port(sessionId, absPath, known?.sha256)
      if (outcome.unchanged) {
        // 远程内容未变（IfChanged 短路）：既有 URL 仍指向同内容——显示失败多为主进程
        // 缓存副本被外部回收/损坏（repair 由下一次全量读的 main 校验重拉承接），此处
        // 不重传（F19 短路语义的全额收益）
        return known?.url
      }
      // requestImageWrite 是既有 IMAGE_CACHE_WRITE 通道（main 侧 sha256 CAS + 原子写 +
      // 坏缓存校验重拉）；帽满/无写通道 → undefined → 降级
      const cachedPath = await requestImageWrite(sessionId, {
        data: outcome.base64,
        mimeType: mimeFromPath(absPath),
      })
      if (!cachedPath) return undefined
      const entry: ImageSourceEntry = { url: localFileUrl(cachedPath), sha256: outcome.sha256 }
      putEntry(sessionId, absPath, entry)
      return entry.url
    } catch {
      // RPC 失败（not_found/out_of_scope/too_large/断连）：显式失败出声，降级由消费方承接
      return undefined
    } finally {
      s.inflight.delete(inflightKey)
    }
  })()
  s.inflight.set(inflightKey, task)
  return task
}

/**
 * 清理指定 session 的解析记账（帽满标记与路径记账同款会话生命周期挂点）：
 * useChat.disposeSession 编排调用（与 disposeImageCacheForSession 同点收敛）。
 */
export function disposeImageSourceForSession(sessionId: string): void {
  const s = state()
  s.entries.delete(sessionId)
  for (const key of [...s.inflight.keys()]) {
    if (key.startsWith(`${sessionId}\u0000`)) s.inflight.delete(key)
  }
}

/** 测试复位：清全部模块级状态（port / probe / 记账表 / in-flight）。 */
export function _resetImageSourceForTest(): void {
  const s = state()
  s.readPort = undefined
  s.modeProbe = undefined
  s.entries.clear()
  s.inflight.clear()
}
