/**
 * 渲染器 URL / 文本内容解析端口（renderer main.ts 装配点注入；UI 组件不直连 IPC/transport）。
 *
 * 生产实现 = resolveArtifactPreviewUrl（readBinary → cache-put → loopback-url）+ 追加
 * `bridge=1&revision=<opaque>&loadId=<id>`；文本内容端口 = core readArtifactSource
 * （readBinary → UTF-8 解码，markdown 渲染器消费）。web/mock 未注入 → unavailable（显式错误态）。
 */
import type { ArtifactRef, BridgeCapability } from '@zhushanwen/extension-protocol'

export type ArtifactRendererUrlResult =
  | { ok: true; url: string }
  | { ok: false; reason: string }

export type ArtifactRendererUrlPort = (
  artifact: ArtifactRef,
  revision: string,
  loadId: string,
) => Promise<ArtifactRendererUrlResult>

let port: ArtifactRendererUrlPort | null = null

export function setArtifactRendererUrlPort(next: ArtifactRendererUrlPort | undefined | null): void {
  port = next ?? null
}

export function resolveArtifactRendererUrl(
  artifact: ArtifactRef,
  revision: string,
  loadId: string,
): Promise<ArtifactRendererUrlResult> {
  if (port === null) return Promise.resolve({ ok: false, reason: 'unavailable' })
  return port(artifact, revision, loadId)
}

export type ArtifactRendererContentResult =
  | { ok: true; content: string }
  | { ok: false; reason: string }

export type ArtifactRendererContentPort = (artifact: ArtifactRef) => Promise<ArtifactRendererContentResult>

let contentPort: ArtifactRendererContentPort | null = null

export function setArtifactRendererContentPort(next: ArtifactRendererContentPort | undefined | null): void {
  contentPort = next ?? null
}

export function resolveArtifactRendererContent(artifact: ArtifactRef): Promise<ArtifactRendererContentResult> {
  if (contentPort === null) return Promise.resolve({ ok: false, reason: 'unavailable' })
  return contentPort(artifact)
}

/** svg / image 渲染 URL 端口（renderer main.ts 注入：image-source-resolver → local-file://，
 *  img-src CSP 只放行 data:/blob:/local-file:，loopback http 不在 img-src 白名单）。 */
export type ArtifactRendererMediaUrlResult =
  | { ok: true; url: string }
  | { ok: false; reason: string }

export type ArtifactRendererMediaUrlPort = (artifact: ArtifactRef) => Promise<ArtifactRendererMediaUrlResult>

let mediaUrlPort: ArtifactRendererMediaUrlPort | null = null

export function setArtifactRendererMediaUrlPort(next: ArtifactRendererMediaUrlPort | undefined | null): void {
  mediaUrlPort = next ?? null
}

export function resolveArtifactRendererMediaUrl(artifact: ArtifactRef): Promise<ArtifactRendererMediaUrlResult> {
  if (mediaUrlPort === null) return Promise.resolve({ ok: false, reason: 'unavailable' })
  return mediaUrlPort(artifact)
}

export type ArtifactRendererRegistration = {
  kind: string
  anchorKinds: readonly import('@zhushanwen/extension-protocol').AnchorKind[]
  component: import('vue').Component
  bridgeCapabilities?: readonly BridgeCapability[]
}

/** 打开评审台浮层端口（renderer main.ts 注入 core openArtifactOverlay；UI 不 import overlay 域）。 */
export type ArtifactOverlayOpener = (key: import('@zhushanwen/extension-protocol').ArtifactKey, sessionId: string) => void

let overlayOpener: ArtifactOverlayOpener | null = null

export function setArtifactOverlayOpener(next: ArtifactOverlayOpener | undefined | null): void {
  overlayOpener = next ?? null
}

export function openArtifactOverlayViaPort(key: import('@zhushanwen/extension-protocol').ArtifactKey, sessionId: string): void {
  overlayOpener?.(key, sessionId)
}

/** html-preview 卡片「评审台打开」入口端口（renderer main.ts 注入：absPath → ArtifactKey → openArtifactOverlay）。 */
export type ArtifactBenchPathOpener = (sessionId: string, absPath: string) => void
let benchPathOpener: ArtifactBenchPathOpener | null = null
export function setArtifactBenchPathOpener(next: ArtifactBenchPathOpener | undefined | null): void {
  benchPathOpener = next ?? null
}
export function openArtifactBenchFromPath(sessionId: string, absPath: string): void {
  benchPathOpener?.(sessionId, absPath)
}
