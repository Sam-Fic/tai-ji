import type { Message, Segment, SegmentsMetadataFile } from '@taiji/shared'
import { extractLastMessageId } from '@taiji/shared'
import type { PiSessionEntry, PiHistoryToolResult, PiSessionCustomEntry } from './pi-protocol.js'
import { convertPiHistory } from './message-converter.js'
import { applyEntryEndTimes, computeActivePathEntries, mapSessionEntries } from './session-entry-mapper.js'

/**
 * entry-tree-builder —— 从 pi get_entries 返回的 entry 树重建 taiji Message[]。
 *
 * 背景：客户端 message 元数据映射框架（步骤 1-5）需要 runtime 从 pi get_entries RPC
 * 拿到完整 entry 树（含 message entry + custom entry），重建 Message[] 时按
 * userEntryId ↔ clientUuid 映射回填结构化 Segment[]（图片/文件/skill badge）。
 *
 * 与 convertPiHistory（消费 get_messages 扁平 message 列表）的关系：
 * - 复用 convertPiHistory 做 message→Message 翻译（含 toolResult 合并 / compactionSummary /
 *   custom / branchSummary 系统消息处理），保证与 RPC/文件路径行为一致（关键规则 9）。
 * - 额外能力：按 entry 文本提取的 messageId 查 segments.json sidecar 的结构化
 *   Segment[]，精确还原 composer 提交时的 badge 结构（convertPiHistory 路径无 entry 树
 *   信息，只能用 textToSegments 兜底纯文本）。
 *
 * 🔒 归属（R1，三层架构）：infra/pi 层内部，消费 pi 协议类型（PiSessionEntry），
 * 产出 taiji 内部类型（Message）。services 层调本函数，不直接碰 pi entry 类型。
 */

/**
 * segments.json sidecar 的结构（步骤 3 定义在 shared，这里先声明依赖）。
 *
 * 每个 user message 提交时落盘一份，clientUuid 关联到 custom entry 的 clientUuid，
 * segments 是 composer DOM 产出的完整结构化 Segment[]（含 image/file/skill/text）。
 */
// SegmentsMetadataFile 类型从 @taiji/shared 导入（SSOT，与 sidecar IPC 共用）。

/** entry 树重建结果。 */
export interface RebuiltHistory {
  messages: Message[]
  /**
   * 窗口内无法配对的孤儿 toolResult（W20 review Fix-1）。全量窗口正常时序恒空；
   * 增量窗口以 toolResult 开头（缓存 leafId 切在 assistant(toolCalls) 与其 toolResults
   * 之间）时非空——调用方（session-service 增量合并）应把它回填到缓存消息的 toolCall。
   *
   * 类型收 unknown[]（与 entries 入参同模式）：pi 结构（PiHistoryToolResult）不越过
   * port 边界，消费方透传给 message-converter 的 applyOrphanToolResults。
   */
  orphanToolResults: unknown[]
}

/**
 * 从 user message entry 原始文本提取投递标记的 messageId（marker 即身份，全文查找）。
 *
 * 为什么在 convert 之前提取：reload 重放同经 convertMessageBody 的标记剥离，backfill
 * 拿到的 converted 文本已无标记——在 backfill 内提取不可行。以 entryId 为 key（而非与
 * messages 平行的数组）：converted 与伪消息非 1:1（toolResult 合并 / 非 user-assistant
 * 丢弃），Message.piEntryId 是稳定关联键。无标记 entry 不落键（收养/steer 等无回填需求）。
 */
function buildMessageIdByEntryId(entries: PiSessionEntry[]): Map<string, string> {
  const messageIdByEntryId = new Map<string, string>()
  for (const entry of entries) {
    if (entry.type !== 'message') continue
    if (entry.message?.role !== 'user') continue
    // content 文本化（string 或 parts 数组拼 text）——与 pi 落盘 user message 两种形态
    // 对齐（wire 宽形态归一，运行时 guard 不依赖静态类型收窄）
    const content: unknown = entry.message.content
    let text = ''
    if (typeof content === 'string') {
      text = content
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (
          typeof part === 'object' && part !== null &&
          (part as { type?: unknown }).type === 'text' &&
          typeof (part as { text?: unknown }).text === 'string'
        ) {
          text += (part as { text: string }).text
        }
      }
    }
    const messageId = extractLastMessageId(text)
    if (messageId !== null) messageIdByEntryId.set(entry.id, messageId)
  }
  return messageIdByEntryId
}

/**
 * 回填 segments：对 user message 按 entry 文本提取的 messageId 查 sidecar（messageId 键
 * 先，miss 回退旧键 clientUuid（`u-<messageId>`）/ deferEntryId 直查——旧 sidecar 只读
 * 兼容，两条旧键空间互斥（写入方二选一），与新键串联成单链）。
 *
 * segments 非空才覆盖（空 segments 不覆盖默认产出，避免把有效 textToSegments 结果清空）；
 * 标记缺失 / sidecar 缺失 → 保持 convertPiHistory 默认产出（纯文本降级，不阻断）。
 */
function backfillSegments(
  converted: Message[],
  messageIdByEntryId: Map<string, string>,
  segmentsMetadata: SegmentsMetadataFile | null,
): void {
  if (!segmentsMetadata) return
  const segmentsByMessageId = new Map<string, Segment[]>()
  const segmentsByClientUuid = new Map<string, Segment[]>()
  const segmentsByDeferEntryId = new Map<string, Segment[]>()
  for (const e of segmentsMetadata.entries) {
    // messageId 新键在 shared 类型挂字段前经宽形态读取（写入方 = L4 segments 直写）
    const messageIdKey = (e as Partial<{ messageId?: unknown }>).messageId
    if (typeof messageIdKey === 'string') segmentsByMessageId.set(messageIdKey, e.segments)
    if (e.clientUuid !== undefined) segmentsByClientUuid.set(e.clientUuid, e.segments)
    if (e.deferEntryId !== undefined) segmentsByDeferEntryId.set(e.deferEntryId, e.segments)
  }
  for (const msg of converted) {
    if (msg.role !== 'user' || !msg.piEntryId) continue
    const messageId = messageIdByEntryId.get(msg.piEntryId)
    if (messageId === undefined) continue
    const segments = segmentsByMessageId.get(messageId)
      ?? segmentsByClientUuid.get(`u-${messageId}`)
      ?? segmentsByDeferEntryId.get(messageId)
    if (segments && segments.length > 0) {
      msg.content = segments
    }
  }
}

/**
 * 窗口级 segments 回填（session-cold-switch-perf 尾读快路径）：对已转换的 Message[]
 * 执行与 rebuildHistoryFromEntries 同一判定链（messageId 键先、旧键只读兼容回退、非空
 * segments 才覆盖）的 segments.json sidecar 回填。
 *
 * 为什么导出独立组合而非让调用方重走 rebuildHistoryFromEntries：文件尾读窗口
 *（collectRecentTurnEntriesFromTail → convertWindowEntries）已用 mapSessionEntries +
 * convertHistory 产出 Message[]（文件路径读链，无 entry 树重建语义），只缺 segments
 * 回填一步——复用同一私有二件（buildMessageIdByEntryId / backfillSegments），保证尾读
 * 与全量两条路径的消息内容判定链单源（防双轨实现漂移）。
 *
 * @param converted convertHistory 产出的 Message[]（就地回填）
 * @param scopedEntries 剥 session header 后的窗口 entries（messageId 提取源）
 * @param segmentsMetadata segments.json sidecar（null = 无 sidecar，全降级不回填）
 */
export function backfillConvertedSegments(
  converted: Message[],
  scopedEntries: PiSessionEntry[],
  segmentsMetadata: SegmentsMetadataFile | null,
): void {
  backfillSegments(converted, buildMessageIdByEntryId(scopedEntries), segmentsMetadata)
}

/**
 * 从 pi get_entries 返回的 entry 树重建 taiji Message[]。
 *
 * 三步（两遍扫 entry + 一遍回填），主函数只留编排：
 *
 * 1. mapSessionEntries 统一映射 entry 树（共享单点，与文件路径共用）：
 *    message/compaction/custom_message/branch_summary → messages 伪消息（供 convertPiHistory 消费），
 *    label/session_info 跳过。同时产出与 messages 平行对齐的 entryIds（替代旧 __entryId 注入）。
 *    替代旧手写两遍扫（旧实现只提取 message entry，丢弃 compaction/branch/custom_message，
 *    导致活跃 session 重开时这三类记录消失——违反 AGENTS.md 关键规则 9「可重开恢复」）。
 *
 * 2. 整个 message 列表走 convertPiHistory（复用 toolResult 合并 + compactionSummary /
 *    custom / branchSummary 系统消息处理），产出 Message[]。entryIds 平行传入，使产出的
 *    user/assistant Message 带 piEntryId（从 entryIds[i] 取）。
 *    孤儿 toolResult 收集（W20 review Fix-1）：增量窗口以 toolResult 开头时窗口局部
 *    配对失败，收集后由增量合并阶段回填到缓存中的 assistant toolCall。
 *
 * 3. backfillSegments：对 user message 按 piEntryId 查 entry 文本提取的 messageId → 查
 *    segmentsMetadata（messageId 键先，旧 clientUuid/deferEntryId 键只读兼容回退）
 *    → 命中且非空：msg.content = segments（完整结构化 Segment[]，含 image badge）
 *    → 未命中：保持 convertPiHistory 默认产出（textToSegments / parseSkillBlock）
 *
 * 降级原则：标记缺失 / segmentsMetadata 缺失 / segments 为空 → 不阻断，保持默认产出。
 * 这保证 sidecar 丢失的历史仍可读（纯文本降级）。
 *
 * @param entries pi get_entries 返回的 entries 数组（全量或 since 增量）
 * @param segmentsMetadata segments.json sidecar（null 表示无 sidecar，全降级）
 * @param leafId 活跃叶子 entry id（message-revoke U6a）：提供时先裁剪为活跃路径
 *（computeActivePathEntries，被撤分支不渲染）；缺省 = 现行为（全文件）。增量窗口调用方
 * 不传（delta 是活跃路径后缀切片，裁剪是全树语义——见 getIncrementalHistory 契约注释）。
 */
export function rebuildHistoryFromEntries(
  entries: PiSessionEntry[],
  segmentsMetadata: SegmentsMetadataFile | null,
  leafId?: string,
): RebuiltHistory {
  // [message-revoke U6a] 活跃路径裁剪在编排最前做一次，后续步骤（messageId 提取 /
  // endedAt 回填）全部消费同一 scoped 子集——被撤 user entry 不在活跃路径 → 其标记不
  // 参与 messageId 索引，segments 回填不命中即正确语义。
  const scoped = computeActivePathEntries(entries, leafId)

  // 1. mapSessionEntries 统一映射（共享单点，M2 接入）：四类 entry → messages 伪消息；
  //    entryIds 与 messages 平行对齐（AGENTS.md 关键规则 9）。
  const { messages, entryIds } = mapSessionEntries(scoped)

  // 2. 整个数组走 convertPiHistory（复用 toolResult 合并 + 系统消息完整处理，C1 修复核心）。
  //    entryIds 平行传入使产出 Message 带 piEntryId，供第 3 步回填 badge。
  const orphanToolResults: PiHistoryToolResult[] = []
  const converted = convertPiHistory(messages, entryIds, orphanToolResults)

  // 3. 回填 segments（messageId 键先，旧键只读兼容回退）
  backfillSegments(converted, buildMessageIdByEntryId(scoped), segmentsMetadata)

  // 4. 回填 assistant 消息产出结束时刻（Message.endedAt = entry 时间戳）：turn 聚合口径
  //（「已工作」时长/时刻区间）的时间轴右端。展示字段回填，不进 reducer（理由见
  // applyEntryEndTimes 头注释——保 apply-entry 两条喂入路径逐字节同构）。
  // 传 scoped（与 converted 同源）：被撤分支的 entry 时刻不回填到任何存活消息上。
  applyEntryEndTimes(converted, scoped)

  return { messages: converted, orphanToolResults }
}
