/**
 * artifact 工具的 marker 通道契约（select title marker + action 词表 + params 守卫）。
 *
 * register = file provider 能力（path 相对 artifacts 根或树内绝对路径）；present /
 * comments_list 参数用 ArtifactKey（sessionId 可省略 = 调用会话；file provider 的
 * artifactId 可写相对 artifacts 根的 entry 简写）；comment_respond 声明为 design 四态
 * 工具（thread_id 省略 = 调用会话唯一 applying 线程）。
 */
import type { ArtifactFormat, ArtifactKind, ArtifactTarget } from './manifest'
import { PROVIDER_IDS } from './provider'
import type { GuiContext } from '../../core/gui-context'
import { callMarkerRpc, formatChannelErrorText, isChannelErrorResult, type MarkerRpcResult } from '../../core/select-rpc'

export const ARTIFACT_MARKER = '\x00TAIJI_ARTIFACT'

export const ARTIFACT_MARKER_ACTIONS = ['register', 'present', 'comments_list', 'comment_respond', 'publish'] as const
export type ArtifactMarkerAction = (typeof ARTIFACT_MARKER_ACTIONS)[number]

export type ArtifactMarkerKeyInput = {
  sessionId?: string
  providerId: string
  artifactId: string
}

export type ArtifactMarkerParams = {
  register: {
    path: string
    kind: ArtifactKind
    format?: ArtifactFormat
    target?: ArtifactTarget
    title?: string
    supportingFiles?: string[]
  }
  present: { key: ArtifactMarkerKeyInput }
  comments_list: { key?: ArtifactMarkerKeyInput }
  comment_respond: { thread_id?: string; verdict: 'adopted' | 'rejected'; note?: string }
  /**
   * publish = runtime ArtifactRepository 唯一发布写口（plan 草稿 / canvas 导出发布快照）。
   * 目标 entry 由 namespace + subDir + fileName 拼出（确定性无时间戳 → 重登同路径
   * artifactId 不变、revision 变）；sidecar 最后落盘作提交点。origin 由 namespace/subDir 派生。
   */
  publish: {
    namespace: 'plan' | 'canvas'
    subDir?: string
    fileName: string
    content: string
    kind: ArtifactKind
    format?: ArtifactFormat
    target?: ArtifactTarget
    title?: string
    supportingFiles?: string[]
    present?: boolean
  }
}

export type ArtifactMarkerRequest =
  | { action: 'register'; params: ArtifactMarkerParams['register'] }
  | { action: 'present'; params: ArtifactMarkerParams['present'] }
  | { action: 'comments_list'; params: ArtifactMarkerParams['comments_list'] }
  | { action: 'comment_respond'; params: ArtifactMarkerParams['comment_respond'] }
  | { action: 'publish'; params: ArtifactMarkerParams['publish'] }

const ACTION_SET: ReadonlySet<string> = new Set(ARTIFACT_MARKER_ACTIONS)

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isKeyInput(v: unknown): v is ArtifactMarkerKeyInput {
  if (!isRecord(v)) return false
  if (v.sessionId !== undefined && (typeof v.sessionId !== 'string' || v.sessionId.trim() === '')) return false
  if (typeof v.providerId !== 'string' || !(PROVIDER_IDS as readonly string[]).includes(v.providerId)) return false
  if (typeof v.artifactId !== 'string' || v.artifactId.trim() === '') return false
  return true
}

function guardParams(action: string, params: unknown): boolean {
  if (!isRecord(params)) return false
  switch (action) {
    case 'register': {
      if (typeof params.path !== 'string' || params.path.trim() === '') return false
      // kind / format / target 的取值合法性归 manifest 校验（manifest_invalid），形状守卫只查类型
      if (typeof params.kind !== 'string' || params.kind.trim() === '') return false
      if (params.format !== undefined && typeof params.format !== 'string') return false
      if (params.target !== undefined && typeof params.target !== 'string') return false
      if (params.title !== undefined && typeof params.title !== 'string') return false
      if (params.supportingFiles !== undefined) {
        if (!Array.isArray(params.supportingFiles)) return false
        if (!params.supportingFiles.every((f) => typeof f === 'string')) return false
      }
      return true
    }
    case 'present':
      return isKeyInput(params.key)
    case 'comments_list':
      return params.key === undefined || isKeyInput(params.key)
    case 'comment_respond': {
      if (params.thread_id !== undefined && (typeof params.thread_id !== 'string' || params.thread_id.trim() === '')) return false
      if (params.verdict !== 'adopted' && params.verdict !== 'rejected') return false
      if (params.note !== undefined && typeof params.note !== 'string') return false
      return true
    }
    case 'publish': {
      if (params.namespace !== 'plan' && params.namespace !== 'canvas') return false
      if (params.subDir !== undefined && (typeof params.subDir !== 'string' || params.subDir.trim() === '')) return false
      if (typeof params.fileName !== 'string' || params.fileName.trim() === '') return false
      if (typeof params.content !== 'string') return false
      if (typeof params.kind !== 'string' || params.kind.trim() === '') return false
      if (params.format !== undefined && typeof params.format !== 'string') return false
      if (params.target !== undefined && typeof params.target !== 'string') return false
      if (params.title !== undefined && typeof params.title !== 'string') return false
      if (params.supportingFiles !== undefined) {
        if (!Array.isArray(params.supportingFiles)) return false
        if (!params.supportingFiles.every((f) => typeof f === 'string')) return false
      }
      if (params.present !== undefined && typeof params.present !== 'boolean') return false
      return true
    }
    default:
      return false
  }
}

/** select 请求整体守卫（title 精确匹配 + options[0] JSON 形状）。 */
export function isArtifactMarkerRequest(title: unknown, options: unknown): boolean {
  if (title !== ARTIFACT_MARKER) return false
  if (!Array.isArray(options) || options.length === 0) return false
  const first = options[0]
  if (typeof first !== 'string') return false
  let parsed: unknown
  try {
    parsed = JSON.parse(first)
  } catch {
    return false
  }
  return isArtifactMarkerPayload(parsed)
}

export function isArtifactMarkerPayload(v: unknown): v is ArtifactMarkerRequest {
  if (!isRecord(v)) return false
  if (typeof v.action !== 'string' || !ACTION_SET.has(v.action)) return false
  return guardParams(v.action, v.params)
}

/** 通道失败文案（non-json = 协议错配，须同版本重部署；其余 = 取消 / 通道错误）。 */
function channelFailureError(
  action: ArtifactMarkerRequest['action'],
  reason: Extract<MarkerRpcResult, { ok: false }>['reason'],
): Error {
  return new Error(
    reason === 'non-json'
      ? `artifact ${action}: non-JSON response from runtime (protocol mismatch — redeploy same-version runtime + extension).`
      : `artifact ${action}: cancelled or channel error.`,
  )
}

/** 应答 JSON 解析（非合法 JSON = 协议级错误，透传原因）。 */
function parseMarkerResponseJson(action: ArtifactMarkerRequest['action'], value: string): unknown {
  try {
    return JSON.parse(value)
  } catch (e) {
    throw new Error(`artifact ${action}: 应答不是合法 JSON — ${e instanceof Error ? e.message : String(e)}`)
  }
}

/** 结构化拒绝 → 拒绝 Error（code/message/recover 三键缺省安全；非对象或无 error 键 → undefined 非拒绝）。 */
function markerRejectionError(action: ArtifactMarkerRequest['action'], parsed: unknown): Error | undefined {
  if (typeof parsed !== 'object' || parsed === null) return undefined
  const error = (parsed as Record<string, unknown>).error
  if (error === undefined) return undefined
  const err = error as Record<string, unknown>
  const code = typeof err.code === 'string' ? err.code : 'artifact_error'
  const msg = typeof err.message === 'string' ? err.message : ''
  const recover = typeof err.recover === 'string' ? err.recover : ''
  return new Error(`artifact ${action} 被拒绝 [${code}] ${msg}${recover !== '' ? ` 恢复动作：${recover}` : ''}`)
}

/**
 * artifact marker 通道客户端（唯一出口）：序列化请求 → callMarkerRpc → 解析 JSON 应答
 * → 折叠通道错误 / 结构化拒绝为带恢复动作的 Error。artifact 工具门面与 plan 发布共用。
 */
export async function callArtifactMarker(
  ctx: GuiContext,
  request: ArtifactMarkerRequest,
  opts?: { log?: (msg: string, detail?: object) => void },
): Promise<unknown> {
  const action = request.action
  if (!isArtifactMarkerPayload(request)) {
    throw new Error(`artifact ${action}: params 不在契约形状内（核对 @zhushanwen/extension-protocol artifact marker 契约）`)
  }
  const result = await callMarkerRpc(ctx, ARTIFACT_MARKER, JSON.stringify(request), {
    ...(opts?.log !== undefined ? { log: (msg, detail) => opts.log!(msg, { ...detail, action }) } : {}),
  })
  if (!result.ok) throw channelFailureError(action, result.reason)
  const parsed = parseMarkerResponseJson(action, result.value)
  if (isChannelErrorResult(parsed)) throw new Error(formatChannelErrorText(parsed))
  const rejection = markerRejectionError(action, parsed)
  if (rejection !== undefined) throw rejection
  return parsed
}
