/**
 * preload 暴露的 electronAPI 全局类型声明（renderer 侧 window.electronAPI）。
 *
 * 单一来源：直接 re-export preload.ts 的 ElectronAPI interface，避免手工副本漂移。
 * 改 ElectronAPI 只需改 preload.ts，此处自动跟随。
 *
 * 例外：`localFile:read` 与 `artifact:cache-put` / `artifact:loopback-url` 三条通道的
 * **方法清单**（LocalFileReadChannel / ArtifactCacheChannel，及全局 Window.electronAPI
 * 交集）声明在本文件；其 **payload 类型**（LocalFileReadResult / ArtifactCachePut* /
 * ArtifactLoopbackUrl* 族）不在此另立副本——定义 SSOT =
 * `packages/shared/src/ipc-payloads.ts`（C-comm-22 唯一类型源），preload.ts / renderer
 * lib/ipc / main artifact 模块同源 import，本文件 import 后 re-export。
 *
 * [remote-host-parity F14/E23] 同族 `localFile:servable` 预检通道已随 html 预览白名单制
 * 退役删除（方法清单与 payload 类型一并移除）。
 *
 * 注意：renderer 不能 ES import preload（preload 是 Electron 构建产物，通过 contextBridge
 * 挂全局）。本文件以 type-only re-export 提供类型给 renderer 的 tsconfig（include 项）。
 */
export type { ElectronAPI } from './preload'

// local-file 通道 payload 类型保持既有可见性（re-export），定义 SSOT 在 shared ipc-payloads。
export type {
  LocalFileReadReason,
  LocalFileReadResult,
  ArtifactCachePutPayload,
  ArtifactCachePutResult,
  ArtifactLoopbackUrlPayload,
  ArtifactLoopbackUrlResult,
} from '@taiji/shared'

export type { ElectronAPI } from './preload'

// local-file 源码读取与 artifact:* 通道的 payload 类型保持既有可见性（re-export），定义
// SSOT 在 `packages/shared/src/ipc-payloads.ts`——不在此另立副本。
export type {
  LocalFileReadReason,
  LocalFileReadResult,
  ArtifactCachePutPayload,
  ArtifactCachePutResult,
  ArtifactLoopbackUrlPayload,
  ArtifactLoopbackUrlResult,
}

/**
 * 源码内容读取通道的 electronAPI 方法清单（IPC 通道名 `localFile:read`）。
 *
 * 消费方 = DetailPane 变更集/文件树产物源码读取（useDetailPane `loadPreviewContent`）：
 * 产物目录 `<dataDir>/ext-sessions/<sessionId>/artifacts/` 在 session cwd 外，
 * runtime `file.read` 的 cwd 守门不可达，故源码内容走本条与协议 handler 同源（同一谓词
 * 模块）的读取通道；准入前缀同为产物子树（收窄范围）。
 * [remote-host-parity F14/E24] html 预览源码态的消费已退役（改票据通道 readBinary）。
 */
export interface LocalFileReadChannel {
  /**
   * 读产物子树内文件内容。
   *
   * @param absPath 绝对路径（`~` 展开 / 规范化由主进程谓词承担）
   * @returns `ok: true` 时附 `content` / `truncated`；`ok: false` 时 `reason` 指明失败原因
   */
  localFileRead(absPath: string): Promise<LocalFileReadResult>
}

/**
 * html 预览桌面缓存拉取链通道的 electronAPI 方法清单（IPC 通道名 `artifact:cache-put` /
 * `artifact:loopback-url`，remote-host-parity E9/E10/F11）。
 */
export interface ArtifactCacheChannel {
  /** 产物字节原子写入客户端会话树 html-cache 域（tmp+rename；越界/超限回结构化 reason） */
  artifactCachePut(payload: ArtifactCachePutPayload): Promise<ArtifactCachePutResult>
  /** 取带本地票据的 loopback 预览 URL（端点未就绪回 `unavailable`） */
  artifactLoopbackUrl(payload: ArtifactLoopbackUrlPayload): Promise<ArtifactLoopbackUrlResult>
}

declare global {
  interface Window {
    electronAPI: import('./preload').ElectronAPI & LocalFileReadChannel & ArtifactCacheChannel
  }
}
