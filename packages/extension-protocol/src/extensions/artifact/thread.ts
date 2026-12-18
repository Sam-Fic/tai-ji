/**
 * 评论线程 / 投递记录 / 最小视图投影（ThreadView）契约。
 *
 * 线程四态（design：open / applying / needs_review / resolved）与 DeliveryRecord 四态
 * 是两套正交状态机（canvas「生命周期 × 派发」先例）。DeliveryRecord.cancelled 不是内核
 * 回执（内核 onSettled outcome 只有 delivered / rejected），仅桥层测试钩子可达。
 * activeDeliveryId 是当前响应周期的关联指针。
 * ThreadView 是最小投影：徽标键、动作 id、待响应事实及其上下文（run 级结束事实）。
 */
import type { Anchor } from './anchor'
import type { ArtifactKey } from './provider'

export type CommentReply = {
  replyId: string
  author: 'user' | 'agent'
  body: string
  at: number
}

export type DeliveryRecordStatus = 'accepted' | 'delivered' | 'rejected' | 'cancelled'

export type DeliveryRecord = {
  /** = 发送链 clientUuid（与投递块内嵌裸标记同源） */
  deliveryId: string
  status: DeliveryRecordStatus
  reason?: string
  at: number
}

export type CommentThread = ArtifactKey & {
  threadId: string
  anchor: Anchor
  baseRevision: string
  body: string
  author: 'user'
  /** adapter 定义（design：open / applying / needs_review / resolved） */
  state: string
  replies: CommentReply[]
  deliveries: DeliveryRecord[]
  activeDeliveryId: string | null
  createdAt: number
}

export type ThreadView = {
  badgeKey: string
  pendingResponse: boolean
  turnEndedAfterDelivery: boolean
  actions: Array<{ id: string }>
  /** 最近投递被拒 / 取消的原因（rejected/cancelled 时由 DeliveryRecord.reason 透出）。 */
  deliveryReason?: string
}

/** 投递块裸标记（deliveryId 回查锚；宿主合成块内嵌，按全文本回查交付 id）。 */
export const COMMENT_DELIVERY_MARKER_PREFIX = '[taiji-comment-delivery:'
export function commentDeliveryMarker(deliveryId: string): string {
  return `${COMMENT_DELIVERY_MARKER_PREFIX}${deliveryId}]`
}

const COMMENT_DELIVERY_MARKER_RE = /\[taiji-comment-delivery:([^\]\s]+)\]/g

/** 从文本中恢复全部评论投递 id（按出现序去重）。 */
export function parseCommentDeliveryIds(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(COMMENT_DELIVERY_MARKER_RE)) {
    const id = m[1]
    if (id !== undefined && !out.includes(id)) out.push(id)
  }
  return out
}

export function parseCommentDeliveryId(text: string): string | null {
  const ids = parseCommentDeliveryIds(text)
  return ids.length > 0 ? (ids[ids.length - 1] ?? null) : null
}

/** 评论块内用户/产物文本的单行化转义：压平换行并消除定界符与标记语法（防闭合段 / 伪造段）。 */
function escapeBlockText(s: string): string {
  return s
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\[/g, '&#91;')
    .replace(/\]/g, '&#93;')
}

function anchorSummary(anchor: Anchor): string {
  switch (anchor.kind) {
    case 'element':
      return `element selector=${anchor.selector}${anchor.text !== undefined ? ` text=${JSON.stringify(anchor.text)}` : ''}`
    case 'block':
      return `block blockId=${anchor.blockId}`
    case 'line':
      return `line ${anchor.path ?? ''}:${anchor.line}`
    case 'point':
      return `point (${anchor.x},${anchor.y})`
    case 'cell':
      return `cell ${anchor.sheet ?? ''}!${anchor.row}:${anchor.column}`
    case 'graph-node':
      return `graph-node ${anchor.nodeId}`
    case 'graph-edge':
      return `graph-edge ${anchor.edgeId}`
    case 'text-quote':
      return `text-quote ${JSON.stringify(anchor.quote)}`
    case 'plan-item':
      return `plan-item ${anchor.itemId}`
    case 'custom':
      return `custom ${anchor.schemaId}`
  }
}

/**
 * 宿主合成的评论投递块（用户消息与工具输出同形）。
 * 范围约束段 + 逐线程锚点与正文 + 响应要求；每个 deliveryId 内嵌裸标记供回执回查。
 */
export function renderCommentDeliveryBlock(
  threads: readonly CommentThread[],
  ref: Pick<CommentThread, 'sessionId' | 'providerId' | 'artifactId'>,
  deliveryIds: readonly string[],
): string {
  const lines: string[] = []
  lines.push(
    `<attached-artifact-comments provider="${ref.providerId}" artifact="${ref.artifactId}" session="${ref.sessionId}">`,
  )
  lines.push(
    '以下是用户对产物的评审评论。请只处理这些评论并对每个线程调用 artifact_comment_respond 给出结论（adopted / rejected + note）；不要修改评论之外的产物内容。',
  )
  threads.forEach((thread, i) => {
    const deliveryId = deliveryIds[i]
    lines.push('')
    lines.push(`## thread ${thread.threadId} (state=${thread.state})`)
    lines.push(`anchor: ${escapeBlockText(anchorSummary(thread.anchor))}`)
    lines.push(`baseRevision: ${escapeBlockText(thread.baseRevision)}`)
    lines.push(`body: ${escapeBlockText(thread.body)}`)
    if (deliveryId !== undefined) lines.push(`delivery: ${commentDeliveryMarker(deliveryId)}`)
  })
  lines.push('')
  lines.push('</attached-artifact-comments>')
  return lines.join('\n')
}
