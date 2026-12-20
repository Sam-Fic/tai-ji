/**
 * 锚定协议词表（10 种锚点 + custom 槽位）。
 *
 * custom 槽本期只留位：无 schema 注册表、无运行时校验（迁移期按真实消费者需要加法扩展）。
 * 锚点定位质量（match）与版本陈旧（outdated）正交：outdated 由宿主当场比较
 * baseRevision !== currentRevision 派生，不持久化、不独立写入。
 */

export const DATA_TJ_ID = 'data-tj-id' // oe-exempt:20261219:framework:契约公共常量（下游 renderer/扩展拾取脚本消费面）

export const ANCHOR_KINDS = [
  'element',
  'block',
  'line',
  'point',
  'cell',
  'graph-node',
  'graph-edge',
  'text-quote',
  'plan-item',
  'custom',
] as const

export type AnchorKind = (typeof ANCHOR_KINDS)[number]

export type ElementAnchor = {
  kind: 'element'
  selector: string
  tjId?: string
  text?: string
  htmlHint?: string
}
export type BlockAnchor = { kind: 'block'; blockId: string; text?: string }
export type LineAnchor = { kind: 'line'; path?: string; line: number; column?: number }
export type PointAnchor = { kind: 'point'; x: number; y: number }
export type CellAnchor = { kind: 'cell'; sheet?: string; row: number; column: number }
export type GraphNodeAnchor = { kind: 'graph-node'; nodeId: string; text?: string }
export type GraphEdgeAnchor = { kind: 'graph-edge'; edgeId: string; text?: string }
export type TextQuoteAnchor = { kind: 'text-quote'; quote: string; prefix?: string; suffix?: string }
export type PlanItemAnchor = { kind: 'plan-item'; itemId: string; text?: string }
export type CustomAnchor = { kind: 'custom'; schemaId: string; payload: unknown }

export type Anchor =
  | ElementAnchor
  | BlockAnchor
  | LineAnchor
  | PointAnchor
  | CellAnchor
  | GraphNodeAnchor
  | GraphEdgeAnchor
  | TextQuoteAnchor
  | PlanItemAnchor
  | CustomAnchor

/** 只描述定位质量（宿主派生 outdated 不在此列）。 */
export type AnchorMatch = 'anchored' | 'stale' | 'lost'

export type AnchorSelection = {
  anchorId: string
  anchor: Anchor
}

export type AnchorResolveItem = {
  anchorId: string
  anchor: Anchor
  baseRevision: string
}

export type AnchorRect = { x: number; y: number; width: number; height: number }

export type AnchorResolution = {
  anchorId: string
  match: AnchorMatch
  matchedSelector?: string
  rect?: AnchorRect
}

export function isAnchorKind(value: unknown): value is AnchorKind {
  return typeof value === 'string' && (ANCHOR_KINDS as readonly string[]).includes(value)
}
