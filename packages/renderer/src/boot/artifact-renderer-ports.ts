/**
 * artifact 评审台装配（renderer 启动期端口接线，main.ts 调用）：
 * - 渲染器 URL / 内容 / 媒体源三个读端口（preview bridge 链）
 * - artifact 浮层打开端口 + 卡片「在评审台打开」路径端口（bench）
 * - 内置 html / deck 渲染器注册
 *
 * 依赖以参数注入（createArtifactRendererPorts）以便单测直接喂替身覆盖各分支；
 * installArtifactRendererPorts 是生产装配点（真实依赖 + 端口注册）。
 */
import { getDataDir } from '../lib/ipc'
import {
  ensureBuiltinArtifactRenderers,
  setArtifactBenchPathOpener,
  setArtifactOverlayOpener,
  setArtifactRendererContentPort,
  setArtifactRendererMediaUrlPort,
  setArtifactRendererUrlPort,
} from '@taiji/ui/features/artifact'
import { readArtifactSource, resolveArtifactPreviewUrl, resolveImageSrc } from '@taiji/core/domain/chat'
import { openArtifactOverlay } from '@taiji/core/domain/overlay'
import { artifactsRelPathOf } from '@taiji/shared'

type UrlPort = NonNullable<Parameters<typeof setArtifactRendererUrlPort>[0]>
type ContentPort = NonNullable<Parameters<typeof setArtifactRendererContentPort>[0]>
type MediaPort = NonNullable<Parameters<typeof setArtifactRendererMediaUrlPort>[0]>
type OverlayOpener = NonNullable<Parameters<typeof setArtifactOverlayOpener>[0]>
type BenchPathOpener = NonNullable<Parameters<typeof setArtifactBenchPathOpener>[0]>
type ArtifactArg = Parameters<UrlPort>[0]

/** 端口实现依赖（生产 = 真实 IPC / core 域；单测注入替身）。 */
export interface ArtifactRendererPortDeps { // oe-exempt:20261219:framework:端口装配依赖契（DI 缝，单测注入替身）
  getDataDir: () => Promise<string | undefined>
  resolveArtifactPreviewUrl: typeof resolveArtifactPreviewUrl
  readArtifactSource: typeof readArtifactSource
  resolveImageSrc: typeof resolveImageSrc
  openArtifactOverlay: typeof openArtifactOverlay
}

/**
 * ADR-0141 getSessionArtifactsDir 公式的 renderer 镜像：`${dataDir}/ext-sessions/<sid>/artifacts/<entry 相对路径>`。
 * shared paths.ts 是 Node-only 模块（shared getDataDir 打包态 pi 进程直接 throw），禁入浏览器 bundle，
 * 故此处保持手拼；段名字面量一致性由 scripts/check-artifact-dir-formula-sync.mjs 对拍机检守护。
 */
export function artifactEntryAbsPath(dataDir: string, sessionId: string, artifactId: string): string {
  const prefix = `${sessionId}/`
  const relPath = artifactId.startsWith(prefix) ? artifactId.slice(prefix.length) : artifactId
  return `${dataDir.replace(/\/$/, '')}/ext-sessions/${sessionId}/artifacts/${relPath}`
}

// A10：revision（内容摘要串）→ 稳定正整数（FNV-1a 32 位）。同 revision 同数——
// resolveArtifactPreviewUrl 的完成缓存与 in-flight 键因此能命中复用（原先全局自增序号使
// 键恒新，缓存与去重永不生效）；revision 变（内容变）= 新数 → 重拉。仅作 cache-buster 与
// 缓存键，不引入浏览器侧缓存（loopback no-store 语义不动）。
const FNV_OFFSET_BASIS = 0x811c9dc5
const FNV_PRIME = 0x01000193

export function revisionNumberOf(rev: string): number {
  let h = FNV_OFFSET_BASIS
  for (let i = 0; i < rev.length; i++) {
    h ^= rev.charCodeAt(i)
    h = Math.imul(h, FNV_PRIME)
  }
  return h >>> 0
}

/** 端口实现工厂（依赖注入；各端口返回值契约见 @taiji/ui artifact 渲染器端口类型）。 */
export function createArtifactRendererPorts(deps: ArtifactRendererPortDeps): {
  urlPort: UrlPort
  contentPort: ContentPort
  mediaUrlPort: MediaPort
  overlayOpener: OverlayOpener
  benchPathOpener: BenchPathOpener
} {
  const urlPort: UrlPort = async (artifact: ArtifactArg, revision, loadId) => {
    const dataDir = await deps.getDataDir()
    if (!dataDir) return { ok: false, reason: 'unavailable' }
    const absPath = artifactEntryAbsPath(dataDir, artifact.sessionId, artifact.artifactId)
    const res = await deps.resolveArtifactPreviewUrl(artifact.sessionId, absPath, revisionNumberOf(revision))
    if (!res.ok) return { ok: false, reason: res.reason }
    const sep = res.url.includes('?') ? '&' : '?'
    return {
      ok: true,
      url: `${res.url}${sep}bridge=1&revision=${encodeURIComponent(revision)}&loadId=${encodeURIComponent(loadId)}`,
    }
  }
  const contentPort: ContentPort = async (artifact) => {
    const dataDir = await deps.getDataDir()
    if (!dataDir) return { ok: false, reason: 'unavailable' }
    const absPath = artifactEntryAbsPath(dataDir, artifact.sessionId, artifact.artifactId)
    try {
      const { content } = await deps.readArtifactSource(artifact.sessionId, absPath)
      return { ok: true, content }
    } catch (e) {
      const reason = (e as { reason?: string }).reason
      return { ok: false, reason: reason ?? 'read_failed' }
    }
  }
  const mediaUrlPort: MediaPort = async (artifact) => {
    const dataDir = await deps.getDataDir()
    if (!dataDir) return { ok: false, reason: 'unavailable' }
    const absPath = artifactEntryAbsPath(dataDir, artifact.sessionId, artifact.artifactId)
    // image-source-resolver：本地模式直通 local-file://（img-src CSP 白名单）；远程模式经客户端缓存
    const url = await deps.resolveImageSrc(artifact.sessionId, absPath)
    if (!url) return { ok: false, reason: 'unavailable' }
    return { ok: true, url }
  }
  const overlayOpener: OverlayOpener = (key, sessionId) => deps.openArtifactOverlay(key, sessionId)
  const benchPathOpener: BenchPathOpener = (sessionId, absPath) => {
    const rel = artifactsRelPathOf(absPath, sessionId)
    if (!rel) return
    deps.openArtifactOverlay({ sessionId, providerId: 'file', artifactId: `${sessionId}/${rel}` }, sessionId)
  }
  return { urlPort, contentPort, mediaUrlPort, overlayOpener, benchPathOpener }
}

/** 生产装配点（main.ts 启动期调用）：注册内置渲染器 + 全部 artifact 端口。 */
export function installArtifactRendererPorts(): void {
  ensureBuiltinArtifactRenderers()
  const ports = createArtifactRendererPorts({
    getDataDir,
    resolveArtifactPreviewUrl,
    readArtifactSource,
    resolveImageSrc,
    openArtifactOverlay,
  })
  setArtifactRendererUrlPort(ports.urlPort)
  setArtifactRendererContentPort(ports.contentPort)
  setArtifactRendererMediaUrlPort(ports.mediaUrlPort)
  setArtifactOverlayOpener(ports.overlayOpener)
  setArtifactBenchPathOpener(ports.benchPathOpener)
}
