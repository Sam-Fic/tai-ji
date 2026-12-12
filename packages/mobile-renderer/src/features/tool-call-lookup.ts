// tool-call-lookup.ts —— 工具调用按 id 现查（mobile-v3 P0 枝 2）。
//
// 数据源与查找方向与桌面 ToolCallDetailPanel 同一：core chat store 的 messages 内
// 按 toolCallId 倒序找 owner assistant 消息，再在其 toolCalls 里取对象。不缓存、不
// 快照化——每次现查拿最新对象，详情面板对 running → completed 翻转实时跟随（core
// applyEntry 是不可变替换形态，锚 id 而非对象引用）。找不到（消息被撤回 / 窗口外）
// 返回 null → Sheet 空态「该工具调用已不可用」。
// chunk-processor 子路径而非 domain/chat barrel：本模块经 ToolDetailSheet 进入 tool-detail
// 测试的模块图，barrel 会拖入整个 chat domain（import 装载开销，同 app-runtime.ts 注释）。
import { findToolCallOwner } from '@taiji/core/domain/chat/chunk-processor'
import type { Message, ToolCall } from '@taiji/shared'

/** 按 id 现查工具调用对象；owner 消息或对象不存在 → null（空态判据） */
export function findToolCall(messages: Message[], toolCallId: string): ToolCall | null {
  const ownerIndex = findToolCallOwner(messages, toolCallId)
  if (ownerIndex < 0) return null
  const owner = messages[ownerIndex]
  return owner.toolCalls?.find((tc) => tc.id === toolCallId) ?? null
}
