/**
 * queue-projection —— session.delivery 派生视图的队列条目谓词（投递所有权内核 D7 / remote-use U20 下沉）。
 *
 * 派生视图数据源 = `getDeliveryProjectionRef()`（state topic last-value 全量快照，本目录
 * effects/user-delivery 持有）；本文件承载其**过滤谓词**的单一定义点：
 *
 * `deliveryQueueEntries`（lane 判定，U20 自 renderer useQueueRows.ts 原样下沉——行为等价，
 * 桌面消费点已改引本导出）：
 * - lane ≠ 'direct'：direct（直发路径）的乐观气泡原位保留待确认（送达回执抵消 inflight
 *   占位），不进队列区；
 * - state ≠ 'delivered'：已入 transcript（reducer 权威）的条目队列区隐去；
 * - queued / in-flight / failed 三态可见（排队中/投递中/发送未确认），保持帧序
 *   （= 内核 FIFO 发送序）。
 *
 * 互斥不变量：落在本谓词结果里的条目只出现在队列区——提交侧（useChat applyAcceptedSubmit）
 * 不为其预建对话流乐观气泡，对话流渲染侧另经 `excludeDeliveryQueueMessages` 按同一谓词
 * 结果排除同 id user 消息（防历史/竞态残留双显）；`delivered` 退出谓词结果时正式入对话流。
 *
 * 消费方（防第二定义点）：桌面 useQueueRows（composer 队列区行派生）+ ActivityStrip
 * （待发 chip 计数）+ 移动壳队列条（U10，随本谓词同源）。
 * 显示层折叠（failed 置顶恒可见 / +N 计数）属桌面 QueueBubble 展示序，不在本谓词
 * （不改帧序语义；移动壳展示形态独立，同样只消费帧序）。
 */
import type { Message } from '@taiji/shared'
import type { DeliveryFrameEntry } from './api-port'

/**
 * 队列区条目过滤谓词（**唯一定义点**）：非 direct 投递路径且未 delivered 的内核条目，
 * 保持帧序（= 内核 FIFO 发送序）。
 */
export function deliveryQueueEntries(entries: readonly DeliveryFrameEntry[]): DeliveryFrameEntry[] {
  return entries.filter((e) => e.lane !== 'direct' && e.state !== 'delivered')
}

/**
 * 队列区 / 对话流互斥过滤：剔除仍由队列区承载（命中 `deliveryQueueEntries`）的 user 消息。
 * 与队列区消费同一个谓词集合（队列取它、对话流减它），构造性保证同一 messageId 在任一时刻
 * 只出现在一个区域；条目转 `delivered` 退出队列集合后不再过滤（正式由确认链入流展示）。
 * 无命中时原引用返回（不打破下游 turn 缓存引用恒等）。
 */
export function excludeDeliveryQueueMessages(
  messages: readonly Message[],
  entries: readonly DeliveryFrameEntry[] | undefined,
): Message[] {
  const queued = entries !== undefined ? deliveryQueueEntries(entries) : []
  if (queued.length === 0 || messages.length === 0) return messages as Message[]
  const queuedIds = new Set(queued.map((e) => e.messageId))
  if (!messages.some((m) => m.role === 'user' && queuedIds.has(m.id))) return messages as Message[]
  return messages.filter((m) => m.role !== 'user' || !queuedIds.has(m.id))
}
