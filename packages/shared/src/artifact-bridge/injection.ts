/**
 * 桥注入纯函数与请求解析（两个 HTTP 注入点共用：runtime artifact-http 与 electron main
 * loopback-server）。query 必须在剥离前读取；仅 `bridge=1` 才注入；磁盘字节不变。
 */
import { ARTIFACT_BRIDGE_SOURCE } from './bridge.generated'

/** 注入桥标记（源码态断言：磁盘 / readArtifactSource 不含该串）。 */
export const ARTIFACT_BRIDGE_MARKER = '__TAIJI_ARTIFACT__'

export type BridgeRequest = {
  /** 去掉 query 的路径 */
  path: string
  bridge: boolean
  revision?: string
  loadId?: string
}

/** 从 raw URL（含 query）解析桥注入参数；query 剥离前调用。 */
export function parseBridgeRequest(rawUrl: string): BridgeRequest {
  const q = rawUrl.indexOf('?')
  const path = q === -1 ? rawUrl : rawUrl.slice(0, q)
  if (q === -1) return { path, bridge: false }
  const params = new URLSearchParams(rawUrl.slice(q + 1))
  const bridge = params.get('bridge') === '1'
  const revision = params.get('revision') ?? undefined
  const loadId = params.get('loadId') ?? undefined
  if (!bridge) return { path, bridge: false }
  return {
    path,
    bridge: true,
    ...(revision !== undefined && revision !== '' ? { revision } : {}),
    ...(loadId !== undefined && loadId !== '' ? { loadId } : {}),
  }
}

function escapeJsonForScript(value: unknown): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
}

export type InjectArtifactBridgeContext = {
  artifactId: string
  revision: string
  loadId: string
}

/**
 * 内存注入桥脚本（HTML 字符串 → 注入后字符串；磁盘字节不变）。
 * 恰含一处桥标记（配置全局赋值），桥源码引用配置键经字符码构造避免重复字面量。
 */
export function injectArtifactBridge(html: string, ctx: InjectArtifactBridgeContext): string {
  const config = escapeJsonForScript(ctx)
  const snippet =
    `<script>window.${ARTIFACT_BRIDGE_MARKER}=${config};</script>` +
    `<script data-tj-bridge="${config.replace(/"/g, '&quot;')}">${ARTIFACT_BRIDGE_SOURCE}</script>`
  const lower = html.toLowerCase()
  const idx = lower.lastIndexOf('</body>')
  if (idx === -1) return html + snippet
  return html.slice(0, idx) + snippet + html.slice(idx)
}
