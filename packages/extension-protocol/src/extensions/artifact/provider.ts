/**
 * 产物域端口（ArtifactProvider）与身份值对象。
 *
 * PROVIDER_IDS 是封闭表（三个已知消费者的 providerId 一次登记，不因此宣称行为就绪）。
 * ArtifactKey 三元组贯穿工具 / RPC / 广播 / 视图状态 / 孤儿差集。
 * revision 定义为「影响锚定与渲染的内容版本」不透明字符串：file = 入口 + 支撑文件 +
 * manifest 内容摘要；canvas = 图内容投影版本（不含评论 / 投递附件事件——契约约束，
 * 生产实现随迁移）；plan = 文档指纹。
 * reconcile 是 file provider 的能力（见 FileArtifactProvider），只产完整差集或显式错误，
 * 不返回隐含漏报的 partial success。
 */
import type { ArtifactFormat, ArtifactKind, ArtifactOrigin, ArtifactTarget } from './manifest'

export const PROVIDER_IDS = ['file', 'canvas-graph', 'plan-document'] as const
export type ProviderId = (typeof PROVIDER_IDS)[number]

export type ArtifactKey = {
  sessionId: string
  providerId: ProviderId
  artifactId: string
}

export type ArtifactRef = ArtifactKey & {
  kind: ArtifactKind
  format?: ArtifactFormat
  title?: string
  target?: ArtifactTarget
  revision: string
  /** 产物来源（可选；旧产物无该字段） */
  origin?: ArtifactOrigin
}

export type ArtifactInvalidationCause = 'discovered' | 'changed' | 'reconfigured' | 'removed'

export type ArtifactInvalidation = ArtifactKey & {
  revision?: string
  cause: ArtifactInvalidationCause
}

export type ReconcileError = {
  code: string
  message: string
  recover: string
}

export type ReconcileResult =
  | { status: 'complete'; changes: ArtifactInvalidation[] }
  | { status: 'error'; error: ReconcileError }

export type ArtifactInvalidationListener = (e: ArtifactInvalidation) => void

/** 产物提供者窄端口（全异步签名：一次定清，避免后续调用方返工）。 */
export type ArtifactProvider = {
  id: ProviderId
  list(sessionId: string): Promise<ArtifactRef[]>
  read(key: ArtifactKey): Promise<{ bytes: Uint8Array; contentType: string } | null>
  revisionOf(key: ArtifactKey): Promise<string>
  invalidation: {
    subscribe(listener: ArtifactInvalidationListener): () => void
  }
}

/** 产物 key 有效性守卫（工具 / marker / RPC 共用）。 */
export function isValidArtifactKey(value: unknown): value is ArtifactKey { // oe-exempt:20261219:framework:契约公共守卫（下游工具/handler 消费面）
  if (typeof value !== 'object' || value === null) return false
  const k = value as Record<string, unknown>
  if (typeof k.sessionId !== 'string' || k.sessionId.trim() === '') return false
  if (typeof k.providerId !== 'string' || !(PROVIDER_IDS as readonly string[]).includes(k.providerId)) return false
  if (typeof k.artifactId !== 'string' || k.artifactId.trim() === '') return false
  return true
}
