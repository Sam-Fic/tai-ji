/**
 * session.delivery 投影读口 + message_end(user) 显示确认（消息域重构 core-fold 收敛面）。
 *
 * 旧机制（morph 段暂存 / foreign 判定 / 降级去重登记 / 手工 inflight 扣减）已随「乐观气泡
 * 原位保留、runtime 受理生成 messageId」的模型整体退役，确认收缩为单一行为——message_end
 * 到达按 messageId 查气泡：投影条目（队列气泡）有则改状态 delivered；对话流气泡有则只消费
 * 帧（防双显），无则剥标记入流一次（协议直发 / reattach 形态的显示承接）。同 id 重复回执
 * 帧天然幂等（首次入流的气泡 id = messageId，重复帧走「有则消费」臂）。条目身份字段 =
 * messageId；协议 DTO 改名落地前对旧 clientUuid 只读兼容读。
 * per-session 分区 + 双清理点 + 测试 reset 钩子按 ADR-0049 纪律（登记表主表 #6）。
 */
import { extractLastMessageId, stripMarkers, textToSegments } from '@taiji/shared'
import type { PiMessageEntry } from '@taiji/shared'
import type { MessageEffectContext } from '../effect-types'
import type { DeliveryFrameEntry } from '../api-port'
import { createKeyedShallowMap } from '../../../foundation/keyed-shallow-map'

// @data-owner #6 —— 主表 #6 renderer 消费副本：队列区渲染（useQueueRows / QueueBubble）
// 与撤回/气泡三态路由（findDeliveryEntry）直接消费的数据源（[W3] 单键 track/写隔离容器）
const deliveryEntriesBySession = createKeyedShallowMap<DeliveryFrameEntry[]>()

/** 投影条目身份（messageId 主键；旧 clientUuid 键只读兼容——协议改名前过渡读）。 */
function deliveryEntryIdOf(entry: DeliveryFrameEntry): string {
  const legacy = entry as Partial<Record<'messageId' | 'clientUuid', string>>
  return legacy.messageId ?? legacy.clientUuid ?? ''
}
/** 消费 session.delivery 帧：派生视图整体替换（空条目集删键，不积累空形态；[W3] 单键写）。 */
export function replaceDeliveryProjection(sid: string, entries: DeliveryFrameEntry[]): void {
  if (entries.length === 0) {
    deliveryEntriesBySession.delete(sid)
    return
  }
  deliveryEntriesBySession.set(sid, [...entries])
}

/** 撤回「在途条目」判定谓词的单一数据点（[MF-1-4]）：调用方共用本谓词，禁各自内联 find。 */
export function findDeliveryEntry(sid: string, id: string): DeliveryFrameEntry | undefined {
  return deliveryEntriesBySession.get(sid)?.find((e) => deliveryEntryIdOf(e) === id)
}

/** 派生视图读口（u3c QueueBubble 单源化 reactive 消费口；value 引用恒定的稳定视图单例）。 */
export function getDeliveryProjectionRef(): { readonly value: typeof deliveryEntriesBySession } {
  return deliveryProjectionView
}

/** 清指定 session 派生视图（disposeSession 编排 + delivery.drain 全量回收共用）。 */
export function clearDeliveryProjection(sid: string): void {
  deliveryEntriesBySession.delete(sid)
}

/** 重置全部派生视图状态（仅供测试隔离；生产清理走 clearDeliveryProjection）。 */
export function resetDeliveryProjectionForTest(): void {
  deliveryEntriesBySession.clear()
}

/** message_end(user) 帧的投递文本（content parts 数组 / string 双形态归一，text part 顺序拼接）。 */
function extractUserEntryText(entry: PiMessageEntry): string {
  const content = entry.message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return content != null ? String(content) : ''
  let text = ''
  for (const part of content) {
    const p = part as { type?: unknown; text?: unknown }
    if (typeof p === 'object' && p !== null && p.type === 'text' && typeof p.text === 'string') text += p.text
  }
  return text
}

/** 对话流分区是否已有该 id 的气泡（appendUser 契约：气泡 id = 入参 id 原样）。 */
function hasLocalBubble(ctx: MessageEffectContext, sid: string, id: string): boolean {
  return (ctx.messages.value.get(sid)?.value ?? []).some((m) => m.id === id)
}

/** 投影条目转 delivered（队列行即时隐去；幂等——已 delivered 不重写）。 */
function markProjectionDelivered(sid: string, id: string): void {
  const entries = deliveryEntriesBySession.get(sid)
  const hit = entries?.find((e) => deliveryEntryIdOf(e) === id && e.state !== 'delivered')
  if (entries !== undefined && hit) {
    deliveryEntriesBySession.set(sid, entries.map((e) => (e === hit ? { ...e, state: 'delivered' as const } : e)))
  }
}

/**
 * message_end(user) 单一确认行为（真值 = 帧已消费，调用方只做权威喂 reducer）：
 * 无标记（extractMessageId miss）= 外来直发（canvas 回推等 runtime 注入）→ false，调用方
 * overlay 入流；有标记 = 投影条目改状态 delivered + 对话流气泡有则消费终止 / 无则剥标记
 * append（气泡 id = messageId，重复回执由同 id 查重结构性防双插）。
 */
export function confirmDeliveryOnMessageEnd(ctx: MessageEffectContext, sid: string, entry: PiMessageEntry): boolean {
  const text = extractUserEntryText(entry)
  const messageId = extractLastMessageId(text)
  if (messageId === null) return false
  markProjectionDelivered(sid, messageId)
  if (hasLocalBubble(ctx, sid, messageId)) return true
  ctx.appendUser(sid, textToSegments(stripMarkers(text).trimEnd()), messageId)
  return true
}

/** getDeliveryProjectionRef 的稳定视图载体（value 引用恒定；模块级单例）。 */
const deliveryProjectionView = { value: deliveryEntriesBySession } as const
