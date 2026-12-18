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

export const ARTIFACT_MARKER = '\x00TAIJI_ARTIFACT'

export const ARTIFACT_MARKER_ACTIONS = ['register', 'present', 'comments_list', 'comment_respond'] as const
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
}

export type ArtifactMarkerRequest =
  | { action: 'register'; params: ArtifactMarkerParams['register'] }
  | { action: 'present'; params: ArtifactMarkerParams['present'] }
  | { action: 'comments_list'; params: ArtifactMarkerParams['comments_list'] }
  | { action: 'comment_respond'; params: ArtifactMarkerParams['comment_respond'] }

const ACTION_SET: ReadonlySet<string> = new Set(ARTIFACT_MARKER_ACTIONS)
const KINDS = new Set(['html', 'deck', 'canvas-graph', 'plan-document', 'svg', 'markdown', 'image'])
const FORMATS = new Set(['html', 'markdown', 'svg', 'image', 'text'])
const TARGETS = new Set(['desktop', 'phone', 'tablet'])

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
      if (typeof params.kind !== 'string' || !KINDS.has(params.kind)) return false
      if (params.format !== undefined && (typeof params.format !== 'string' || !FORMATS.has(params.format))) return false
      if (params.target !== undefined && (typeof params.target !== 'string' || !TARGETS.has(params.target))) return false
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
