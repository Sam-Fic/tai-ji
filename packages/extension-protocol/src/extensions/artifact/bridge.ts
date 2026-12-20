/**
 * 产物 ↔ 宿主桥协议契约（三类语义：notify / request / command）。
 *
 * 信封带 artifactId / revision / loadId：revision 是内容事实，loadId 是导航代次。
 * 宿主校验顺序：source → protocol → 词表 → artifactId → revision → loadId → 限界。
 * 所有 notify 视为不可信输入，超限即 null（丢弃并 warn）。
 */
import { isAnchorKind, type AnchorRect, type AnchorSelection } from './anchor'

export const BRIDGE_PROTOCOL = 1

export type BridgeNotifyType =
  | 'hello'
  | 'content-size'
  | 'element-picked'
  | 'anchors-resolved'
  | 'bridge-error'

export type BridgeRequestType = 'resolve-anchors'

export type BridgeCommandType = 'hello-ack' | 'pick-mode' | 'render-anchors' | 'highlight'

export const BRIDGE_LIMITS = {
  maxContentHeight: 20000,
  maxTextLength: 160,
  maxHtmlHintLength: 180,
  maxAnchorsPerMessage: 500,
  maxSelectorLength: 1024,
} as const

export type BridgeEnvelope<TType extends string = string, TPayload = unknown> = {
  protocol: number
  artifactId: string
  revision: string
  loadId: string
  type: TType
  payload: TPayload
  id?: string
  inReplyTo?: string
}

export type BridgeHello = BridgeEnvelope<'hello', { capabilities?: string[] }>
export type BridgeContentSize = BridgeEnvelope<'content-size', { height: number }>
export type BridgeElementPicked = BridgeEnvelope<'element-picked', { selection: AnchorSelection }>
export type BridgeAnchorsResolved = BridgeEnvelope<
  'anchors-resolved',
  { results: Array<{ anchorId: string; match: string; matchedSelector?: string; rect?: AnchorRect }> }
>
export type BridgeBridgeError = BridgeEnvelope<'bridge-error', { code?: string; message?: string }>

export type BridgeNotify =
  | BridgeHello
  | BridgeContentSize
  | BridgeElementPicked
  | BridgeAnchorsResolved
  | BridgeBridgeError

const NOTIFY_TYPES: ReadonlySet<string> = new Set<BridgeNotifyType>([
  'hello',
  'content-size',
  'element-picked',
  'anchors-resolved',
  'bridge-error',
])
const CAPABILITIES: ReadonlySet<string> = new Set(['content-size', 'selection', 'anchors'])
const MATCHES: ReadonlySet<string> = new Set(['anchored', 'stale', 'lost'])

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function isBoundedText(v: unknown, max: number): v is string {
  return typeof v === 'string' && v.length <= max
}

function validRect(v: unknown): v is AnchorRect {
  if (!isRecord(v)) return false
  return [v.x, v.y, v.width, v.height].every((n) => typeof n === 'number' && Number.isFinite(n))
}

/**
 * 解析并校验桥 notify 帧（只接受 notify 词表；request / command / 写类消息一律 null）。
 * 任何超限或畸形 → null。
 */
export function parseBridgeNotify(data: unknown): BridgeNotify | null {
  if (!isRecord(data)) return null
  if (data.protocol !== BRIDGE_PROTOCOL) return null
  if (typeof data.artifactId !== 'string' || data.artifactId.trim() === '') return null
  if (typeof data.revision !== 'string' || data.revision.trim() === '') return null
  if (typeof data.loadId !== 'string' || data.loadId.trim() === '') return null
  if (typeof data.type !== 'string' || !NOTIFY_TYPES.has(data.type)) return null
  if (data.id !== undefined && typeof data.id !== 'string') return null
  if (data.inReplyTo !== undefined && typeof data.inReplyTo !== 'string') return null
  const payload = data.payload
  if (!isRecord(payload)) return null

  const base = {
    protocol: BRIDGE_PROTOCOL,
    artifactId: data.artifactId,
    revision: data.revision,
    loadId: data.loadId,
    ...(typeof data.id === 'string' ? { id: data.id } : {}),
    ...(typeof data.inReplyTo === 'string' ? { inReplyTo: data.inReplyTo } : {}),
  }

  switch (data.type) {
    case 'hello': {
      if (payload.capabilities !== undefined) {
        if (!Array.isArray(payload.capabilities)) return null
        if (!payload.capabilities.every((c) => typeof c === 'string' && CAPABILITIES.has(c))) return null
      }
      return {
        ...base,
        type: 'hello',
        payload: {
          ...(Array.isArray(payload.capabilities)
            ? { capabilities: payload.capabilities as string[] }
            : {}),
        },
      }
    }
    case 'content-size': {
      const height = payload.height
      if (typeof height !== 'number' || !Number.isFinite(height)) return null
      if (height < 0 || height > BRIDGE_LIMITS.maxContentHeight) return null
      return { ...base, type: 'content-size', payload: { height } }
    }
    case 'element-picked': {
      const selection = payload.selection
      if (!isRecord(selection)) return null
      if (typeof selection.anchorId !== 'string' || selection.anchorId.trim() === '') return null
      const anchor = selection.anchor
      if (!isRecord(anchor) || !isAnchorKind(anchor.kind)) return null
      if (anchor.text !== undefined && !isBoundedText(anchor.text, BRIDGE_LIMITS.maxTextLength)) return null
      if (anchor.htmlHint !== undefined && !isBoundedText(anchor.htmlHint, BRIDGE_LIMITS.maxHtmlHintLength)) return null
      if (anchor.kind === 'element') {
        if (typeof anchor.selector !== 'string' || anchor.selector === '') return null
        if (anchor.selector.length > BRIDGE_LIMITS.maxSelectorLength || /[\r\n]/.test(anchor.selector)) return null
      }
      return { ...base, type: 'element-picked', payload: { selection: selection as AnchorSelection } }
    }
    case 'anchors-resolved': {
      const results = payload.results
      if (!Array.isArray(results)) return null
      if (results.length > BRIDGE_LIMITS.maxAnchorsPerMessage) return null
      const out: Array<{ anchorId: string; match: string; matchedSelector?: string; rect?: AnchorRect }> = []
      for (const item of results) {
        if (!isRecord(item)) return null
        if (typeof item.anchorId !== 'string' || item.anchorId === '') return null
        if (typeof item.match !== 'string' || !MATCHES.has(item.match)) return null
        if (!isBoundedText(item.matchedSelector ?? '', BRIDGE_LIMITS.maxTextLength)) return null
        if (item.rect !== undefined && !validRect(item.rect)) return null
        out.push({
          anchorId: item.anchorId,
          match: item.match,
          ...(typeof item.matchedSelector === 'string' ? { matchedSelector: item.matchedSelector } : {}),
          ...(item.rect !== undefined ? { rect: item.rect as AnchorRect } : {}),
        })
      }
      return { ...base, type: 'anchors-resolved', payload: { results: out } }
    }
    case 'bridge-error': {
      if (payload.code !== undefined && !isBoundedText(payload.code, BRIDGE_LIMITS.maxTextLength)) return null
      if (payload.message !== undefined && !isBoundedText(payload.message, BRIDGE_LIMITS.maxTextLength)) return null
      return {
        ...base,
        type: 'bridge-error',
        payload: {
          ...(typeof payload.code === 'string' ? { code: payload.code } : {}),
          ...(typeof payload.message === 'string' ? { message: payload.message } : {}),
        },
      }
    }
  }
  return null
}
