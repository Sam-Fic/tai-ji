/**
 * 会话日志折叠适配器（chat-log T-b1）：SessionLog 驻留记录 → 对话流投影消息。
 *
 * 落点在 services/session-log 而非 infra/pi：本模块是纯内存变换（无 IO、无状态、无副作用，
 * core apply-entry 群的薄封装），且自身零 pi 词汇——不适用「infra/pi 是 pi 词汇合法持有点」
 * 的归属理由；放 services 内同时消除 services→infra 的 value import（C-comm-03 分层，
 * runtime-layering §3 例外表不为纯变换新增条目）。
 *
 * 折叠实现 = core apply-entry 群唯一派生（fact-check L10 / P4：runtime 已相对路径
 * import replayEntries，不得写第二套派生）。services 层 session-log 模块经本适配器消费折叠，
 * 不点名 pi 协议类型标识符。
 *
 * 快照切 W 边界：records 按 seq 升序，fold 只取 seq ≤ watermark 且载荷含 entry 体
 * 的记录（entry / message_end / tool_call_end）；message_start / block_end / bind /
 * notice / turn_complete / epoch 不产出 entry（在飞体走 inflight ⊕，提示行与终态
 * 记录由消费方记录 case 承载）。
 *
 * 在飞块物化（api.md「命令」节：runtime 已把 inflight ⊕ 进 messages）：为 W 时刻
 * 在飞 assistant（open message_start，无 message_end）按累积块构造流式形态
 * Message——text 块并作 content、thinking 块折为 thinking[]，与 legacy live 流
 * （delta 累积 / thinking_start 建块）同构，快照替换后的后续 delta 无缝续写。
 */
import type { InflightSnapshot, Message } from '@taiji/shared'
import { replayEntries } from '../../../../core/src/domain/chat/apply-entry.js'
import { MESSAGE_START_KIND } from './session-log.js'

/** 记录视图（SessionLog.cutWatermark().records 的结构最小集，防 services 类型倒灌）。 */
export interface FoldableRecord { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  seq: number
  kind: string
  key: string
  payload: unknown
}

/** 从记录载荷提取 entry 体（entry 记录载荷即 entry；message_end / tool_call_end 在 payload.entry）。 */
function entryPayloadOf(record: FoldableRecord): unknown | undefined {
  if (record.kind === 'entry') return record.payload
  if (record.kind === 'message_end' || record.kind === 'tool_call_end') {
    const payload = record.payload as { entry?: unknown } | undefined
    return payload?.entry
  }
  return undefined
}

/** 日志记录窗折叠（seq ≤ watermark 的 entry 体按序重放）。 */
export function foldLogRecords(records: readonly FoldableRecord[], watermark: number): Message[] {
  const entries: unknown[] = []
  for (const record of records) {
    if (record.seq > watermark) continue
    const entry = entryPayloadOf(record)
    if (entry !== undefined) entries.push(entry)
  }
  return replayEntries(entries as never[]).messages
}

/** 在飞消息（物化中间态）：key + start seq（在飞顺序 = start seq 升序）。 */
export interface InflightOpenMessage { // oe-exempt:20261129:framework:ports/DI 契约接口先立、单实现常态（oe-assert.sh 头部指引：本仓类型契约先行）
  key: string
  seq: number
}

/** 从驻留记录推导在飞 assistant 顺序：message_start 无后续同 key message_end 即 open（seq 升序）。 */
export function openStartOrder(records: readonly FoldableRecord[]): InflightOpenMessage[] {
  const starts = new Map<string, number>()
  for (const record of records) {
    if (record.kind === MESSAGE_START_KIND && record.key !== '') starts.set(record.key, record.seq)
    else if (record.kind === 'message_end') starts.delete(record.key)
  }
  return [...starts.entries()]
    .map(([key, seq]) => ({ key, seq }))
    .sort((a, b) => a.seq - b.seq)
}

/** 在飞 assistant 消息物化：按累积块构造流式 Message（id = live key，消费方同 id 幂等去重锚）。
 *
 * [chat-log perf-batch] 物化块带**分块链表**（`textChunks` / `ThinkingBlock.chunks`，单 chunk =
 * W 时刻全量体、len = 其长度）：快照整体替换后到达的 delta 按 `from` 偏移续写，链表缺省会让
 * `block.len` 归零、后续 delta 全部被偏移门丢弃（流式气泡在 message_end 前冻结）。瞬态簿记
 * 与投影内 delta 累积形态逐字同构，消费方无需区分「快照来的」与「delta 攒的」。
 */
export function materializeInflightMessages(base: Message[], inflight: InflightSnapshot, openOrder: readonly InflightOpenMessage[]): Message[] {
  if (openOrder.length === 0) return base
  const blocksByKey = new Map<string, InflightSnapshot['blocks']>()
  for (const block of inflight.blocks) {
    const list = blocksByKey.get(block.key) ?? []
    list.push(block)
    blocksByKey.set(block.key, list)
  }
  // F-2026-11-30-4：W 时刻在飞工具按 hostKey 归组（tool_call_start 已入日志、tool_call_end
  // 未到的窗口）。该形态无 entry 体可折叠（工具调用来自记录而非 entry），只能由 inflight.tools
  // 携带；不物化则切快照后运行中工具行从投影消失。hostKey 缺失（旧 runtime / 畸形帧）的
  // 工具无处安放——显式丢弃比挂到错误消息上好。
  const toolsByHost = new Map<string, InflightSnapshot['tools']>()
  for (const tool of inflight.tools) {
    if (tool.hostKey === undefined || tool.hostKey === '') continue
    const list = toolsByHost.get(tool.hostKey) ?? []
    list.push(tool)
    toolsByHost.set(tool.hostKey, list)
  }
  const next = [...base]
  for (const open of openOrder) {
    const blocks = (blocksByKey.get(open.key) ?? []).sort((a, b) => a.contentIndex - b.contentIndex)
    if (next.some((m) => m.id === open.key)) continue
    const inflightTools = (toolsByHost.get(open.key) ?? []).map((t) => ({
      id: t.toolCallId,
      toolName: 'tool',
      input: {},
      status: 'running' as const,
      startTime: Date.now(),
      ...(t.outputTail === '' ? {} : { output: t.outputTail }),
    }))
    const text = blocks
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('')
    const thinking = blocks
      .filter((b) => b.type === 'thinking')
      .map((b) => ({
        id: `th-${open.key}-${b.contentIndex}`,
        content: b.text,
        collapsed: false,
        startTime: Date.now(),
        contentIndex: b.contentIndex,
        ...(b.text === '' ? {} : { chunks: { chunks: [b.text], len: b.text.length } }),
      }))
    const contentBlocks = blocks.map((b) =>
      b.type === 'text'
        ? { type: 'text' as const, refId: 'text', contentIndex: b.contentIndex }
        : { type: 'thinking' as const, refId: `th-${open.key}-${b.contentIndex}`, contentIndex: b.contentIndex },
    )
    next.push({
      id: open.key,
      role: 'assistant',
      content: text,
      status: 'streaming',
      timestamp: Date.now(),
      // F-2026-11-30-2：零块在飞消息（message_start 已到、无任何块——TTFT 窗 / 纯工具回合）
      // 也要物化成流式占位，否则切快照后气泡消失（其 message_start 记录 seq ≤ W 又被 no-op
      // 门拒收），直到 message_end 才自愈。
      ...(text === '' ? {} : { textChunks: { chunks: [text], len: text.length } }),
      ...(thinking.length > 0 ? { thinking } : {}),
      ...(contentBlocks.length > 0 ? { contentBlocks } : {}),
      ...(inflightTools.length > 0 ? { toolCalls: inflightTools } : {}),
    })
  }
  return next
}

/** 快照首条消息的文件侧身份（锚）：piEntryId 优先，缺省回退消息 id（core snapshotAnchor 同序）。 */
export function firstMessageAnchorId(messages: readonly Message[]): string | null {
  const first = messages[0]
  if (first === undefined) return null
  const piEntryId = (first as { piEntryId?: unknown }).piEntryId
  return typeof piEntryId === 'string' && piEntryId !== '' ? piEntryId : first.id
}

/** 种子窗文件 entries 直接折叠（锚推导用；不经记录层——种子段 seq 尚未分配）。 */
export function foldSeedEntries(entries: readonly unknown[]): Message[] {
  return replayEntries(entries as never[]).messages
}
