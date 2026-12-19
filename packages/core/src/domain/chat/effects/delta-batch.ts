/**
 * `message.delta_batch` 消费（chat-log perf-batch 枝，design.md 契约要点 5 / api.md 协议帧表）。
 *
 * 一帧 = 一个 event-loop 拍内同 `(sessionId, key, blockKind, contentIndex)` 的全部 delta。
 * 本 effect 是该帧在投影侧的唯一入口，三条硬契约：
 *
 * 1. **偏移幂等**：delta 的 `from` 必须等于块内当前绝对长度（`block.len`）才推入，否则丢弃、
 *    等 `block_end` / `message_end` / 快照的权威全量体。这一条从根上消掉 F-2026-11-30-1
 *    （legacy `text_delta` 无偏移锚 → 陈旧 delta 瞬态错落到末位 assistant）。
 * 2. **一批一次 ref 赋值**：整帧的定位 / 门控 / 推入在同一趟完成，末尾 `commitMessages` 一次
 *    （`updateAssistantBlock` 是逐帧版；批处理不能逐 delta 调它，否则 N 次响应式触发，
 *    性能收益归零）。legacy 逐条通道已退役（design.md 未决点 U9），主会话 delta 只有本帧。
 * 3. **分块链表单点 join**：块内容住 `chunks: string[]` + `len`，渲染侧经 shared 的
 *    `joinBlockChunks` 单点 join（禁散落 `.join('')`）。
 *
 * 定位：`key`（live key）锚定优先，缺省回退末位 assistant（与 block-close 的永久防御同口径——
 * 帧未携带 key = 畸形帧，回退保证权威增量不丢）。块闭合门控与 text / thinking 的 legacy
 * handler 同源：消息已定稿（`textFinalized`）即拒；thinking 块自身已闭合（`endTime`）即拒。
 *
 * `progress` 段只更新进度 chip（`ThinkingBlock.progress`），不触碰正文——思考链按需订阅
 * （P4：用户点开思考卡才经 `body.subscribe` 拉正文）期间，它是流式思考块唯一的可见反馈。
 * 其 chars / bytes 为块内累计值（thinking-liveness）：chip 显示「已想了多少字」，每次变化即
 * 思考行图标心跳的脉冲源；runtime 侧 progress-only 批按字数阈值合并，帧率 ≈ 模型字速 / 阈值。
 */
import type { BlockChunks, Message, ThinkingBlock } from '@taiji/shared'
import { joinBlockChunks } from '@taiji/shared'
import { findLastAssistantIndex } from '../chunk-processor'
import type { MessageEffectHandler } from '../effect-types'
import { commitMessages } from '../mutations'
import { readNumber } from '../readers'

/** delta_batch 的单块增量（wire 形状 = shared `Delta`；此处按 unknown 窄化，不 import 协议类型）。 */
interface BatchDelta { // oe-exempt:20261130:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  key: string
  contentIndex: number
  type: 'text' | 'thinking'
  from: number
  text: string
}

/** delta_batch 的进度提示（wire 形状 = shared `Progress`）。 */
interface BatchProgress { // oe-exempt:20261130:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  key: string
  contentIndex: number
  bytes: number
  chars: number
}

function readDeltas(payload: Record<string, unknown>): BatchDelta[] {
  const raw = payload['deltas']
  if (!Array.isArray(raw)) return []
  const out: BatchDelta[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const d = item as Record<string, unknown>
    const key = d['key']
    const type = d['type']
    const from = d['from']
    const text = d['text']
    if (typeof key !== 'string' || key === '') continue
    if (type !== 'text' && type !== 'thinking') continue
    if (typeof from !== 'number' || !Number.isFinite(from) || from < 0) continue
    if (typeof text !== 'string' || text === '') continue
    out.push({ key, contentIndex: typeof d['contentIndex'] === 'number' ? (d['contentIndex'] as number) : 0, type, from, text })
  }
  return out
}

function readProgressList(payload: Record<string, unknown>): BatchProgress[] {
  const raw = payload['progress']
  if (!Array.isArray(raw)) return []
  const out: BatchProgress[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const p = item as Record<string, unknown>
    const key = p['key']
    if (typeof key !== 'string' || key === '') continue
    out.push({
      key,
      contentIndex: typeof p['contentIndex'] === 'number' ? (p['contentIndex'] as number) : 0,
      bytes: typeof p['bytes'] === 'number' ? (p['bytes'] as number) : 0,
      chars: typeof p['chars'] === 'number' ? (p['chars'] as number) : 0,
    })
  }
  return out
}

/** 按 contentIndex 找 thinking 块在 `thinking[]` 里的下标（经 contentBlocks 的 refId 桥接）。 */
function thinkingIndexByContentIndex(msg: Message, contentIndex: number): number {
  const anchor = (msg.contentBlocks ?? []).find((b) => b.type === 'thinking' && b.contentIndex === contentIndex)
  if (anchor === undefined) return -1
  return (msg.thinking ?? []).findIndex((t) => t.id === anchor.refId)
}

/** 确保 thinking 块在场（按需订阅前只有 progress 到达时也要能建块 + 显示 chip）。 */
function ensureThinkingBlock(msg: Message, contentIndex: number, frameStamp?: number): { thinking: ThinkingBlock[]; contentBlocks: Message['contentBlocks'] } {
  const existing = thinkingIndexByContentIndex(msg, contentIndex)
  if (existing >= 0) return { thinking: msg.thinking ?? [], contentBlocks: msg.contentBlocks }
  const id = `th-${msg.id}-${contentIndex}`
  // [thinking-time-fix F4] 块起点读帧出站盖章；缺戳回退接收时刻（兼容回退，非主路径——
  // body.subscribe reply 无帧可读，恒走回退）
  const thinking = [...(msg.thinking ?? []), { id, content: '', collapsed: true, startTime: frameStamp ?? Date.now(), contentIndex }]
  const contentBlocks = [...(msg.contentBlocks ?? []), { type: 'thinking' as const, refId: id, contentIndex }]
  return { thinking, contentBlocks }
}

/** 推进度 chip（只写 progress 字段，不触碰正文；块不存在则建块——进度先于正文到达是正常形态）。 */
function applyProgress(msg: Message, p: BatchProgress, frameStamp: number | undefined): Message {
  if (msg.textFinalized === true) return msg
  const { thinking, contentBlocks } = ensureThinkingBlock(msg, p.contentIndex, frameStamp)
  // 新块由 ensureThinkingBlock 追加在尾部；已在场的块按 contentIndex 经 contentBlocks 定位。
  // 判据用**确保后**的 thinking 数组（不是入参 msg）——否则首条 progress（块尚不存在）会因
  // 在原 contentBlocks 里找不到锚点而早退，块永远建不起来。
  const idx = thinkingIndexByContentIndex({ ...msg, thinking, contentBlocks }, p.contentIndex)
  if (idx < 0) return msg
  const next = [...thinking]
  next[idx] = { ...next[idx]!, progress: { bytes: p.bytes, chars: p.chars } }
  return { ...msg, thinking: next, contentBlocks }
}

/**
 * 块链表的缺省初值：无链表时以既有正文为首 chunk。
 *
 * 存在的理由：快照物化 / 旧 runtime / 测试构造的气泡可能带正文而无链表（`textChunks` 缺省）。
 * 若按空链表起步，首条 delta 的 `from` 会是 0 而块内实际已有内容——要么被偏移门误弃（流式
 * 冻结），要么追加成重复正文。以既有正文作首 chunk 让 `len` 与真实内容对齐，两条通道
 * （批 / 逐条）共用同一初值规则。
 */
function initialChunks(existing: string): BlockChunks {
  return existing === '' ? { chunks: [], len: 0 } : { chunks: [existing], len: existing.length }
}

/** text 块推入一个 delta（偏移门控 + 分块链表 + 单点 join 回写 content）。 */
function applyTextDelta(msg: Message, d: BatchDelta): Message {
  if (msg.textFinalized === true) return msg
  const existing = typeof msg.content === 'string' ? msg.content : ''
  const block = msg.textChunks ?? initialChunks(existing)
  if (block.len !== d.from) return msg
  const chunks = [...block.chunks, d.text]
  const next: BlockChunks = { chunks, len: block.len + d.text.length }
  return { ...msg, textChunks: next, content: joinBlockChunks(next) }
}

/** thinking 块推入一个 delta（偏移门控 + 分块链表 + 单点 join 回写块正文）。 */
function applyThinkingDelta(msg: Message, d: BatchDelta, frameStamp: number | undefined): Message {
  if (msg.textFinalized === true) return msg
  const { thinking, contentBlocks } = ensureThinkingBlock(msg, d.contentIndex, frameStamp)
  const idx = thinkingIndexByContentIndex(msg, d.contentIndex)
  if (idx < 0 || idx >= thinking.length) return msg
  const target = thinking[idx]!
  if (typeof target.endTime === 'number') return msg
  const block = target.chunks ?? initialChunks(target.content)
  if (block.len !== d.from) return msg
  const chunks = [...block.chunks, d.text]
  const nextBlock: BlockChunks = { chunks, len: block.len + d.text.length }
  const next = [...thinking]
  next[idx] = { ...target, chunks: nextBlock, content: joinBlockChunks(nextBlock) }
  return { ...msg, thinking: next, contentBlocks }
}

export const deltaBatchEffect: MessageEffectHandler = (ctx, sid, payload) => {
  const deltas = readDeltas(payload)
  const progress = readProgressList(payload)
  if (deltas.length === 0 && progress.length === 0) return
  // [thinking-time-fix F4] 建块起点源 = 合并帧出站盖章（拍尾 flush 时刻）；缺戳回退在建块点
  const frameStamp = readNumber(payload, 'timestamp')
  const prev = ctx.messages.value.get(sid)?.value ?? []
  const next = [...prev]
  let touched = false
  const patch = (key: string, fn: (msg: Message) => Message): void => {
    const idx = key === '' ? -1 : next.findIndex((m) => m.id === key && m.role === 'assistant')
    const at = idx >= 0 ? idx : findLastAssistantIndex(next)
    if (at < 0) return
    const target = next[at]!
    const updated = fn(target)
    if (updated === target) return
    next[at] = updated
    touched = true
  }
  for (const p of progress) patch(p.key, (m) => applyProgress(m, p, frameStamp))
  for (const d of deltas) {
    patch(d.key, (m) => (d.type === 'text' ? applyTextDelta(m, d) : applyThinkingDelta(m, d, frameStamp)))
  }
  if (!touched) return
  commitMessages(ctx.messages, sid, next)
}

/**
 * 应用 `body.subscribe` 的 reply（from:0 全量体）到 thinking 块（P4）。
 *
 * 与 delta 推入共用分块链表：全量体作为**首个 chunk** 落座，`len` = 其长度，后续 delta 的
 * `from` 从它接着走——「点开后先拿全量、再收增量」两条路径无缝衔接。块不存在则按
 * contentIndex 建块（点开可能早于任何 progress 到达）。
 */
export function applyThinkingBodySnapshot(msg: Message, contentIndex: number, text: string): Message {
  if (msg.textFinalized === true) return msg
  const { thinking, contentBlocks } = ensureThinkingBlock(msg, contentIndex)
  const idx = thinkingIndexByContentIndex({ ...msg, thinking, contentBlocks }, contentIndex)
  if (idx < 0) return msg
  const target = thinking[idx]!
  if (target.content === text && target.chunks !== undefined) return msg
  const next = [...thinking]
  next[idx] = {
    ...target,
    content: text,
    chunks: text === '' ? undefined : { chunks: [text], len: text.length },
    // 快照到达即说明用户已点开：进度 chip 让位给正文（不再需要字符数反馈）
    progress: undefined,
  }
  return { ...msg, thinking: next, contentBlocks }
}
