/**
 * message.block_end 块闭合全量体消费（chat-log T-a2，registry.ts 拆出——max-lines 红线与
 * 按职责聚合的平衡点：registry 只留接线，complete-streaming.ts / finalized-rebuild.ts
 * 同款先例）。
 *
 * 块闭合全量体记录（api.md 协议帧表）：text → 权威正文覆写 + 消息级闭合标记
 * （textFinalized，text delta 门控据此丢弃晚到帧）；thinking → 权威全文 + endTime 闭合
 * 标记（thinking delta 门控据此丢弃晚到帧）。定位：key（live key）锚定优先，缺省回退
 * 末条 assistant（永久防御语义：帧未携带 key = 畸形帧，回退保证权威全量体不丢；
 * 不是过渡期规则，不随记录帧 key 覆盖率变化而删）。
 * 重复应用幂等（同值覆写）。
 */
import type { Message } from '@taiji/shared'
import { findLastAssistantMessage } from '../chunk-processor'
import type { MessageEffectHandler } from '../effect-types'
import { commitMessages } from '../mutations'
import { readNumber, readString } from '../readers'

function closeThinkingBlock(
  target: Message,
  text: string | undefined,
  contentIndex: number | undefined,
  frameStamp: number | undefined,
): Message | undefined {
  const thinking = [...(target.thinking ?? [])]
  const blocks = target.contentBlocks ?? []
  const anchor = blocks.find((b) => b.type === 'thinking' && b.contentIndex === contentIndex)
  const bi = anchor ? thinking.findIndex((t) => t.id === anchor.refId) : thinking.length - 1
  if (bi < 0 || bi >= thinking.length) return undefined
  // [chat-log perf-batch] 闭合 = 权威全量体：清掉 delta 阶段的分块链表与进度 chip
  // （正文由本帧的 text 整条覆写，瞬态簿记不得存活过闭合）。
  const { chunks: _chunks, progress: _progress, ...rest } = thinking[bi]!
  // [thinking-time-fix F4] endTime 读帧出站盖章；缺戳回退接收时刻（兼容回退，非主路径）
  thinking[bi] = { ...rest, ...(text !== undefined && { content: text }), endTime: frameStamp ?? Date.now() }
  return { ...target, thinking }
}

function closeTextBlock(target: Message, text: string | undefined): Message {
  // text 块（单消息单正文块，正文住 Message.content）：权威全文覆写 + 消息级闭合标记
  // [chat-log perf-batch] 同款清除：分块链表是流式期簿记，闭合后正文直写。
  return { ...target, ...(text !== undefined && { content: text }), textFinalized: true, textChunks: undefined }
}

export const blockEndEffect: MessageEffectHandler = (ctx, sid, payload) => {
  const key = readString(payload, 'key')
  const blockType = readString(payload, 'type')
  const text = readString(payload, 'text')
  const contentIndex = readNumber(payload, 'contentIndex')
  // [thinking-time-fix F4] 闭合时刻源 = 帧出站盖章；缺戳回退在 closeThinkingBlock
  const frameStamp = readNumber(payload, 'timestamp')
  const prev = ctx.messages.value.get(sid)?.value ?? []
  const idx = key !== undefined
    ? prev.findIndex((m) => m.id === key && m.role === 'assistant')
    : -1
  const target = idx >= 0 ? prev[idx] : findLastAssistantMessage(prev)
  if (!target || target.role !== 'assistant') return
  const updated = blockType === 'thinking'
    ? closeThinkingBlock(target, text, contentIndex, frameStamp)
    : closeTextBlock(target, text)
  if (updated === undefined) return
  const next = idx >= 0 ? [...prev] : [...prev, updated]
  if (idx >= 0) next[idx] = updated
  commitMessages(ctx.messages, sid, next)
}
