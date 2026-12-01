/**
 * message.* 事件 effect 注册表（消除 double-dispatch，架构审查候选 F2）。
 *
 * [归位] 迁自 renderer stores/chat-message-effects.ts（P3 chat 域绞杀 w3：AC3 达成——
 * domain/chat/effects 零跨域 import）。
 * [P4 s5 w2] tasks 路由（routeToolResultToTasks/routeToolStartToTasks）与
 * openTasksPanelOnFirstData 回调已随 tasks 域删除移除。
 *
 * 背景：原 chat-chunk-processor（21 case，更新 messages/retryStates/queueStates；[u5a] queueStates 维度已退役）
 * 与 useChat.ensureStreamSubscription（9 case，翻 isStreaming + applySnapshot）对同一
 * ServerMessage 流 switch 两次。新增 message.* type 必须两处同步改，易漏。
 *
 * 归一：本文件把「每个 message.* type 触发的全部副作用」集中到单一 handler：
 * (a) chunk 状态更新（原 applyChunk 逻辑）+ (b) 终态收尾（finalizeSession，替代原 useChat
 * setStreaming 的 lifecycle flag 翻转）。useChat 收到 message.* 只调 store.applyMessageEvent（单一入口），
 * 不再自己 switch message.*。session.*（compacting/compacted/renamed/state_changed/
 * thinkingLevelSet）涉及跨 store，保留在 useChat：其中 renamed 走导航列表 applySnapshot
 * （仅 label 展示字段），state_changed / thinkingLevelSet 走状态层 applyLiveState
 * （帧路由见 useChat.ts handle* helper 与 :738）。
 *
 * 行为等价性：
 * - 状态更新顺序与原 applyChunk 逐 case 一致（handler 内先更新 chunk 状态，后收尾，
 *   对应原 useChat 先 appendAssistantChunk 再 switch 翻 flag 的顺序）。
 * - 收尾时机：complete/error/stream_error 调 finalizeSession 收尾
 *   （status 由 streaming 派生 isGenerating，非手动 flag）。
 * - [设计裁决：坏 entry 静默丢弃（2026-09-17 错误处理审查 A5 登记；dev 观测后补，生产行为不变）]
 *   消息类 handler（构造点 = event-adapter tool-call-start / tool-call-end / handleMessageEnd）
 *   在 entry 缺失或形态不符时生产路径静默 return 是有意取舍：正常流经 event-adapter 构造的帧
 *   不会产生坏 entry（构造侧已检查）；单帧异常静默丢弃换取异常帧不断流（主对话流不因
 *   协议漂移中断）。检查触发即是 event-adapter 漂移信号——dev 下补一次/类型 warn（对齐
 *   RD-1#9 未注册 type 待遇，见 warnMalformedEntryDropped），排障入口 = 对齐
 *   event-adapter（runtime event-adapter.ts）对应构造点日志。坏帧行为由 effects.test.ts
 *   坏帧用例锁定（不抛错、零副作用）。各 handler 只留一行指针。
 *
 * 设计：dispatchMessageEvent(ctx, sessionId, msg) 查 messageEffects 表执行 handler；
 * 非 message.* 或未注册 type 直接 no-op。MessageEffectContext 含 store refs
 * 上下文 + finalizeSession/clearPendingSend 回调（由 store 注入，完成收尾）。
 *
 * [W21 data-source-governance] entry 形态实时 feed：message.message_end /
 * message.tool_call_start / message.tool_call_end 的 handler 输入从「直译事件 payload」
 * 改为「重构 entry」（event-adapter 翻译时重构，字段对齐 pi entry schema）。状态类更新
 * 全走 reducer（ctx.applyEntryFrame 喂 store 内 per-session ChatViewState，与文件重放
 * 的 replayEntries 同一个 applyEntry——「live ≡ reload」构造性成立）；overlay 语义
 * （streaming 气泡 / running toolCall / delta 累积）保留 effect（transient 态 reducer
 * 无法表达，D5：partial content 不进 reducer，entry 提交时以 reducer 为权威）。
 */
import type {
  BlockChunks,
  ContentBlock,
  Message,
  PiBranchSummaryEntry,
  PiCompactionEntry,
  PiModelChangeEntry,
  PiCustomMessageEntry,
  PiEntry,
  PiMessageEntry,
  PiToolCallEntryForm,
  ServerMessage,
  ServerMessageType,
  ToolCall,
} from '@taiji/shared'
// [chat-log perf-batch] 分块链路的单点 join（块内容读出口；禁散落 .join('')）
import { joinBlockChunks } from '@taiji/shared'
import { applyEntry, createInitialChatViewState } from '../apply-entry'
import { deriveToolResultOutputs, isPlainRecord, parseDiffStat } from '../apply-entry-utils'
// [chat-flow-consistency D3/C1] 定稿重建与迟到帧定位实现体（独立模块，先例 entry-overlay）
import { locateToolCallHost, rebuildAssistantOnFinalize } from './finalized-rebuild'
import type { RetryState, FinalizeReason } from '../store-types'
import type { MessageEffectContext, MessageEffectHandler } from '../effect-types'
export type { MessageEffectContext, MessageEffectHandler } from '../effect-types'
import {
  readString,
  readNumber,
  readBool,
  readDetail,
  readCompactionSummary,
  readBranchSummary,
  readFileChanges,
  readChangeSetStatus,
} from '../readers'
import { findLastAssistantIndex, findToolCallOwner } from '../chunk-processor'
import { commitMessages } from '../mutations'
import { truncateToolCall } from '../truncate-tool-output'
import { bashStartEffect, bashResultEffect, bashAbortedEffect } from '../bash-effects'
import { blockEndEffect } from './block-close'
// [chat-log perf-batch] message.delta_batch 消费（批内偏移幂等 + 分块链表 + 一批一次 ref 赋值）
import { deltaBatchEffect } from './delta-batch'
// [chat-log T-b2] notice 记录帧投影（taiji 自产提示行记录化）
import { noticeRecordEffect } from './notice-record'
// [chat-log identity-bind] bind 记录消费侧（durableKey → piEntryId 回填 + 冲突守卫）
import { bindRecordEffect, settleBindOnMessageEnd } from './bind-record'
import { randomUuid } from '../../../utils/random-uuid'
import { applyEntryFrameWithOverlay } from './entry-overlay'
import { isDevMode } from '../../../platform/dev-mode'
// [投递所有权内核 u3b] message_end(user) 送达回执（内核标记 id 匹配，C-data-08 修订方向）
// 归位 effects/user-delivery.ts；① 前身（defer 分区 FIFO 文本匹配）与 queue_update 计数路径
// （countDrained/drainN）已随内核整体退役（设计 §3.1 删除范围），git 可追溯。
// ③ 守卫降级（rpc-direct-send-user-bubble）：标记未命中派生视图且无记账的帧降级入流显示。
import {
  confirmKernelDeliveryOnMessageEnd,
  degradeUnmatchedKernelDelivery,
  hasKernelDeliveryMarker,
} from './user-delivery'
// message.complete 终态段的共享写点与 streaming 气泡收尾（本文件拆出——完整生命周期
// 注释在 complete-streaming.ts 文件头）
import {
  appendFallbackErrorBubble,
  deriveTerminalFrameParams,
  finalizeTurnEffect,
  resetNaturalTurnEnd,
  turnCompleteEffect,
} from './complete-streaming'
// 既有 import 路径保持（store.ts / store.test.ts 经 './effects/registry' 引用）
export {
  clearNaturalTurnEndSeen,
  resetNaturalTurnEndSeenForTest,
} from './complete-streaming'
// [TODO @i18n-migration] core/i18n 落地后恢复 i18n.global.t 调用（§0.3 列为后续迁移）。
// compactionSummary（W6）/ branchSummary（D13 renderer-deepening）均已 entry 化：两者的
// summary 兜底收敛到 reducer（compaction 中文 fallback「上下文已压缩」/ branchSummary
// 空串），live/reload 一致，本文件不再持有占位文案。

/**
 * [投递所有权内核 u3b] message_end(user) 投递确认/兜底显示（三分支：内核回执 / 计数
 * 兜底 / 外来直发判定）：
 *
 * - ① 内核送达回执（effects/user-delivery.ts confirmKernelDeliveryOnMessageEnd，最高
 *   优先级）：帧文本尾内核裸标记 id 命中 session.delivery 派生视图条目 → 派生视图转 delivered +
 *   morph 段按序入流 + inflight 占位回收 + 帧消费终止。C-data-08 修订方向：标记 id 精确
 *   匹配（身份非内容）取代计数 FIFO / 文本匹配。
 * - ② inflight > 0 → 纯计数 decrement → 帧消费终止（兜底：外来直发/帧缺失等无派生视图命中
 *   形态——乐观气泡已显示，纯计数抵消防重复入流）。
 * - ③ 外来直发（返回 false，调用方入流）：无内核标记 + 无记账 = runtime 主动注入的
 *   user prompt（canvas 回推等 client.prompt 通知）。此前两分支均放过、无任何实时入流
 *   路径，通知只在切回会话的持久化重放出现（live ≠ reload，画布 D3-A3 验收 8s 计时
 *   超时实证后恢复该分类）。
 *
 * [HISTORICAL] 旧 ③ 路径 2 includes 兜底与 queue_update 计数路径（路径 1 countDrained/drainN）
 * 已随内核退役：queue_update 帧降级为内核内部回执（不再直驱 UI），队列区数据源 =
 * session.delivery 状态帧单一源（D7）。
 *
 * @returns true = 帧已消费（回执/计数记账，调用方不再入流）；false = 外来直发，调用方
 *          需经 applyEntryFrameWithOverlay 入流。
 */
function confirmUserDeliveryOnMessageEnd(
  ctx: MessageEffectContext,
  sid: string,
  entry: PiMessageEntry,
): boolean {
  // ① 内核送达回执（标记 id 匹配）：命中即消费终止，不走 ②。
  if (confirmKernelDeliveryOnMessageEnd(ctx, sid, entry)) return true
  // ② 计数兜底：乐观气泡已显示，纯计数抵消（本帧不重复入流）。
  if (ctx.getInflight(sid) > 0) {
    // [R2-b04-3] 兜底触发频率观测（dev 门）：① 未命中落 ② = 标记丢失形态的接管
    // 频率，原先零痕迹（红线「兜底掩盖正常路径」的观测要求）。钳制幂等机制不变。
    logDeliveryCountingFallback(sid)
    ctx.decrementInflight(sid, 1)
    return true
  }
  // ③ 外来直发（无内核标记 + 无记账）：交调用方入流。带标记帧属送达回执通道管辖——
  // ① 已消费，或「迟到重复回执」形态（派生视图已 delivered + 记账已归零）须静默防双插
  //（E5c 场景），不按外来处理。管辖帧的显示承接（派生视图缺条目 + 无记账的形态——协议
  // 直发遇上订阅/补齐时序缺口）由 degradeUnmatchedKernelDelivery 降级入流承担，不再
  // 无条件静默丢弃（rpc-direct-send-user-bubble：静默 = live 消息缺失直到切回/刷新）。
  if (hasKernelDeliveryMarker(entry)) return degradeUnmatchedKernelDelivery(ctx, sid, entry)
  return false
}

/** [R2-b04-3] ② 计数兜底的 dev 计数/日志（生产零开销；计数跨 session 累计，供频率观察）。 */
let deliveryCountingFallbackCount = 0
function logDeliveryCountingFallback(sid: string): void {
  if (!isDevMode()) return
  deliveryCountingFallbackCount++
  console.warn(
    `[effects] message_end(user) ② counting fallback engaged (total=${deliveryCountingFallbackCount}, sid=${sid})` +
      ` — receipt missed ① marker match (foreign direct / marker-miss form), decrementing by count`,
  )
}

/**
 * message.* type → effect handler 注册表。
 *
 * 新增 message.* type 只在此表加一行，无需在两个 switch 同步改（消除 double-dispatch）。
 * 表内顺序仅作可读性，与执行顺序无关（每次 dispatch 单 case）。
 */

/**
 * [chat-log T-a2] 块级门控 + 定位 + commit 骨架（原 sealed-guard 骨架整体换源，docs/chat-log/
 * design.md 契约要点 5 / 「回合级在途派生点改源」表第 8 行——门控判据不再是任何
 * status==='streaming' 读点，旧 isLastAssistantStreaming helper 已删除）：
 *
 * 1. 门控（block-closed gate，逐 handler 以 gate 谓词表达）：gate(target) 返回 false →
 *    早 return，晚到的 delta/更新幂等丢弃（ABC→ABCABC 结构性无效）。
 *    - text / thinking 块：闭合 = 所属消息 message_end 已应用（textFinalized）或该块
 *      block_end 已应用；thinking 块自身闭合（endTime，thinking_end / block_end{thinking}
 *      写入）在 update 内 no-op 兜底。
 *    - tool_call_update：闭合 = 该工具 tool_call_end（或 message_end{toolResult}）已应用
 *      （toolCall 状态非 running，C#9 工具尾窗门控）。
 *    - tool_call_start：不受「块闭合即拒」约束（工具执行晚于 assistant message_end，C#9）
 *      ——不调本骨架的 gate（既有终态幂等/锚点防复活约束保留在 handler 内）。
 * 2. 定位：locate 在 prev 上找目标 assistant 下标，无命中（idx < 0）→ return。
 * 3. 更新 + commit：update 返回新 message（copy-on-write）落盘；返回 undefined 表示
 *    本次不落盘（thinking_end 空 thinking / thinking_delta 块已闭合等分支不 commit）。
 */
function updateAssistantBlock(
  ctx: Pick<MessageEffectContext, 'messages'>,
  sid: string,
  locate: (prev: Message[]) => number,
  gate: (target: Message) => boolean,
  update: (msg: Message) => Message | undefined,
): void {
  const prev = ctx.messages.value.get(sid)?.value ?? []
  const idx = locate(prev)
  if (idx < 0) return
  const target = prev[idx]!
  if (!gate(target)) return
  const updated = update(target)
  if (updated === undefined) return
  const next = [...prev]
  next[idx] = updated
  commitMessages(ctx.messages, sid, next)
}

/**
 * 按 pi contentIndex（产出顺序）有序插入 contentBlocks（§11 检查点 3 顺序语义统一）。
 *
 * 背景：streaming 事件到达顺序受 tool_execution_start 延迟扭曲（工具执行晚于模型输出），
 * 若纯 append，同 turn 内 text 在 tool 之后时 toolCall 块会排到 text 后面，与持久化路径
 * （按 pi content array 顺序 = contentIndex 顺序）错位。统一语义：contentBlocks 顺序 =
 * contentIndex 顺序（模型产出顺序），插入时找到第一个 contentIndex 更大的块插到其前。
 * 无 contentIndex（旧事件/兼容）时退化为 append 尾部。
 */
function insertContentBlockByIndex(blocks: ContentBlock[], block: ContentBlock): ContentBlock[] {
  const idx = block.contentIndex
  if (idx === undefined) return [...blocks, block]
  const insertAt = blocks.findIndex((b) => (b.contentIndex ?? Infinity) > idx)
  if (insertAt === -1) return [...blocks, block]
  const next = [...blocks]
  next.splice(insertAt, 0, block)
  return next
}

/**
 * 块链表缺省初值（chat-log perf-batch）：无链表时以既有正文为首 chunk。
 *
 * 与 effects/delta-batch.ts 的 `initialChunks` 同规则——批路径与逐条路径必须共用同一初值，
 * 否则「快照物化 / 旧 runtime 带正文而无链表」的气泡在两条通道下偏移基准不同。
 */
function initialChunks(existing: string): BlockChunks {
  return existing === '' ? { chunks: [], len: 0 } : { chunks: [existing], len: existing.length }
}



/**
 * [b05 候选1 收敛] error / stream_error 终态 handler 骨架（原两 handler 逐行近似复制，
 * 仅差 reason 与错误字段来源，参数化收敛）：prev 读取 → hasStreaming 探测 →
 * finalizeSession → 无前置 streaming entity 时追加兜底纯 error 气泡。
 * 副作用顺序与原内联实现逐字一致。
 */
function terminalErrorEffect(
  type: 'message.error' | 'message.stream_error',
  fallbackErrorText: string,
): MessageEffectHandler {
  return (ctx, sid, payload) => {
    const { messages, finalizeSession } = ctx
    const { reason, errorText } = deriveTerminalFrameParams(type, payload)
    // 检查是否有前置 streaming assistant（finalizeSession 会收尾它）
    const prev = messages.value.get(sid)?.value ?? []
    const idx = findLastAssistantIndex(prev)
    const hasStreaming = idx >= 0 && prev[idx].status === 'streaming'
    // 统一收尾：finalizeSession 做 streaming entity error 化 + 清 pendingSend + 清 timer
    finalizeSession(sid, reason, errorText ?? fallbackErrorText)
    // 无前置 streaming entity 时 finalizeSession 不追加消息——需手动追加（错误不得静默）
    if (!hasStreaming) {
      appendFallbackErrorBubble(messages, sid, prev, errorText ?? fallbackErrorText)
    }
  }
}

/**
 * tool_call_end overlay 终态派生段（纯函数提取，复杂度门禁 Gate-1.5）：normalize +
 * 64KB 截断。三态归一在消费侧做：传 entry.message（body）——与 reducer
 * computeToolCallFill 同语义（content block 数组 → join text），entry.content 已由
 * adapter 归一为数组形态（W21）。content 缺失（mock/异常帧）三值全 undefined——
 * 上层条件写入保留 running 期间的旧值（迁移前 `?? c.output` 同语义）。
 * [D6-⑧] live overlay 与 reducer（computeToolCallFill）过同一 64KB 截断函数——
 * 非六类工具（write/edit/MCP）大结果 live 与 reload 形态一致（D3 代价 C 根治）。
 * [perf] 归一 + 截断经 deriveToolResultOutputs 共享派生（body 引用 memo）：本路径与
 * reducer 路径持同一 entry.message 引用（reducer 路径先喂），后到路径命中缓存——单帧同一
 * body 的全文归一/encode 从两份降为一份；截断语义与产物逐字节不变。
 */
function deriveToolCallEndOverlay(message: PiMessageEntry['message']): {
  hasContent: boolean
  output: string | undefined
  outputRaw: string | undefined
  outputTruncated: boolean
  images: Array<{ data: string; mimeType: string }> | undefined
} {
  const hasContent = message.content !== undefined
  if (!hasContent) {
    return { hasContent, output: undefined, outputRaw: undefined, outputTruncated: false, images: undefined }
  }
  const outputs = deriveToolResultOutputs(message)
  return {
    hasContent,
    output: outputs.output.text,
    outputRaw: outputs.outputRaw?.text,
    outputTruncated: outputs.output.truncated || (outputs.outputRaw?.truncated ?? false),
    images: outputs.images,
  }
}


/**
 * [chat-flow-consistency D3/C1] message_end(assistant) 定稿重建与 tool_call_start 三级定位
 * 的实现体归位 effects/finalized-rebuild.ts（entry-overlay / user-delivery 同款模块化先例，
 * 注册表本体只留 handler 接线）——rebuildAssistantOnFinalize / locateToolCallHost。
 */

/** 实时侧合成的 model_change entry（重开侧是 pi 落盘的同形 entry）；id 客户端生成 ms-<uuid>。 */
function syntheticModelChangeEntry(model: { provider?: string; modelId: string }, timestamp: string): PiModelChangeEntry {
  const provider = model.provider ?? ''
  return {
    type: 'model_change',
    id: `ms-${randomUuid()}`,
    parentId: null,
    timestamp,
    ...(provider !== '' && { provider }),
    modelId: model.modelId,
  }
}

/** modelSwitch 帧携带的「切换前模型」字段 → 基线模型（帧缺 previousModelId = undefined，不补基线）。 */
function modelSwitchBaselineFromFrame(payload: Record<string, unknown>): { provider: string; modelId: string } | undefined {
  const previousModelId = readString(payload, 'previousModelId')
  if (!previousModelId) return undefined
  return { provider: readString(payload, 'previousProvider') ?? '', modelId: previousModelId }
}

/**
 * 切换前的模型基线。取值优先序：帧 payload 携带 previousModelId 时一律以帧为准——pi
 * model_select 事件携带的是该次切换的权威前置值；WS 断连超过消息总线回放窗后重连对账只刷
 * 渲染列表、不喂 reducer（store.reconcileHistory 不喂 entryStates），权威 state 的 lastModel
 * 会落后于文件事实（真值 B→C 按 recorded 派生成 A→C），故帧缺 previous*（扩展未带）时才
 * 回退权威 state。补种 entry 照喂 applyEntryFrame：断连窗口内漏喂的历史切换（A→B）由此
 * 补进权威 state，与文件重放同形；先补基线、再喂切换的顺序不变——顺序对调会把首次切换
 * 本身记成基线。pi 新建会话落盘的初始 model_change 不经事件送达，实时侧没有它——帧带
 * previous* 的首条切换即经同一条补种路径等价于那条初始记录；不补则实时下首次切换不出行，
 * 重开侧却出行。
 * 帧目标已等于当前生效值 = 该切换已应用过（同源重复帧：订阅失败重订的全量回放 / 重连回拉
 * 重叠段）→ 返回 recorded，让派生与 reducer 走同模型 no-op，不出第二条行、不喂补种 entry。
 */
function resolveModelSwitchBaseline(ctx: MessageEffectContext, sid: string, payload: Record<string, unknown>, timestamp: string): { provider: string; modelId: string } | undefined {
  const recorded = ctx.getLastModel(sid)
  const fromFrame = modelSwitchBaselineFromFrame(payload)
  if (recorded && recorded.provider === readString(payload, 'provider') && recorded.modelId === readString(payload, 'modelId')) return recorded
  if (fromFrame) ctx.applyEntryFrame(sid, syntheticModelChangeEntry(fromFrame, timestamp))
  return fromFrame ?? recorded
}

/**
 * 切换行插入位：末位流式 assistant 之前（pi 对流式中的 assistant 要到 message_end 才落
 * entry，切换 entry 落在该 assistant 之前——live 数组序与重放侧文件序同位，live ≡ reload
 * 含位置）；遇到 user 锚或无流式 assistant = append（文件序天然同位）。
 */
function modelSwitchInsertIndex(messages: Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.role === 'user') break
    if (m?.role === 'assistant' && m.status === 'streaming') return i
  }
  return messages.length
}


/**
 * [chat-log identity-bind] message_end 帧的 durableKey（api.md「协议帧」表该帧字段）：
 * 顶层冗余字段优先，缺省回退 entry 消息体的 `taijiMsgId`（钩子写入、随 entry 持久化）——
 * 旧 runtime 只带 entry 不带顶层字段时仍可取到。两者皆无 = 该消息未绑定。
 */
function messageEndDurableKeyOf(payload: Record<string, unknown>, entry: unknown): string | undefined {
  const fromFrame = readString(payload, 'durableKey')
  if (fromFrame !== undefined) return fromFrame
  const v = (entry as { message?: { taijiMsgId?: unknown } } | undefined)?.message?.taijiMsgId
  return typeof v === 'string' && v !== '' ? v : undefined
}

const messageEffects: Partial<Record<ServerMessageType, MessageEffectHandler>> = {
  // ── 主流式生命周期（chunk 创建/收尾 + isGenerating 派生）──
  'message.message_start': (ctx, sid, payload) => {
    const { messages, clearPendingSend, retryStates } = ctx
    // [fix-chat-flow-stuck C-3] 新回合帧：复位「已见自然终态」标记（见标记块注释）
    resetNaturalTurnEnd(sid)
    // [合并收尾] premature-timeout 打标作废路径与 armStreamingTimer 随上游「streaming idle
    // timeout 移除」一并退役（main 侧已整体摘除，git 可追溯）。
    // [HISTORICAL] QueueBubble 快照条件清/僵尸清理（G-023）已随 queue_update 计数路径退役：
    // 队列区数据源 = session.delivery 状态帧（内核 state topic 快照，D7），queueStates
    // 不再是任何机制的工作前提。store 侧 queueStates 分区与其清理方法已随 u5a 退役（删除）
    // （store.ts 不在 u3b 领地）。
    const prev = messages.value.get(sid)?.value ?? []
    // [chat-log T-a1] key = runtime 分配的 live key（新契约）；messageId = 旧字段名（interpreter
    // currentMessageId，兼容期保留——同值双发或旧 runtime 单发，两者读序不敏感）。
    const messageId = readString(payload, 'key') ?? readString(payload, 'messageId') ?? `a-${randomUuid()}`
    // [D1 回放重复防御] 同 id 气泡已存在 → 复用该气泡不 append（同源重复帧：订阅失败
    // 重订的全量回放 / 重连回拉重叠段——两次投递都来自 runtime 消息流，messageId 相同）。
    // 查重命中仅跳过 append：不改已有气泡 status（已终结保持终态——sealed guard 使后续
    // delta 幂等丢弃，内容不丢；流式中保持 streaming，delta 由「最后一条 streaming
    // assistant」定位继续累积到原气泡）；clearPendingSend 照常执行——此处早返回会跳过
    // clear，把乐观态卡在 pending 窗口。防御射程 = 同源重复帧；跨源重复（getHistory
    // 基线 id 与回放 messageId 是不相交 id 空间）归 D2 链时序对齐，不归本查重。
    // （messageId 缺省 fallback 随机 id 必不与既有 id 相同，查重判定天然不影响缺省分支。）
    if (!prev.some((m) => m.id === messageId)) {
      commitMessages(messages, sid, [
        ...prev,
        {
          id: messageId,
          role: 'assistant',
          content: '',
          status: 'streaming',
          timestamp: Date.now(),
          contentBlocks: [],
        },
      ])
    }
    // 空窗结束：clearPendingSend（接管 dispatching 语义）
    clearPendingSend(sid)
    // [chat-log T-a2] 回合级在途置位（design.md「回合级在途派生点改源」表第 1 行）：首个
    // message_start（assistant 占位）= 本回合开始产出；复位统一走 finalizeSession
    // （turn_complete 记录 / 旧 message.complete 过渡期兼容收尾的单一出口）
    ctx.setTurnInFlight(sid, true)
    // 重试指示提前终结：pi 的 auto_retry_end(success) 在 assistant message_end 才发
    // （agent-session.js message_end 分支），若只等它，重试横幅会挂满整个新流的输出期。
    // 「重试后的新 assistant 流已开始产出」是重试请求成功的确定性事实，此处即清
    // retryStates（Composer 注释声明的「message_start 到达时 store 自动清」落地点）。
    // 后续 pi 真正的 auto_retry_end 到达时 delete 幂等 no-op；若新流中途再失败，pi 会
    // 再发 auto_retry_start（attempt+1），横幅按新 attempt 重现——两清零点不冲突。
    if (retryStates.value.has(sid)) {
      const nextMap = new Map(retryStates.value)
      nextMap.delete(sid)
      retryStates.value = nextMap
    }
  },

  'message.complete': finalizeTurnEffect,

  // [chat-log T-a2] 回合级终态记录（design.md 改源表第 9 行 / api.md 协议帧表）：实现体
  // 归位 effects/complete-streaming.ts（回合终态段同职责聚合——reason 映射 / willRetry
  // 分流 / isInterrupted 派生 / finalizeTurnEffect 复用）。
  'message.turn_complete': turnCompleteEffect,

  // [chat-log T-a2] 块闭合全量体记录（api.md 协议帧表）：实现体归位 effects/block-close.ts
  //（registry 只留接线，complete-streaming / finalized-rebuild 同款拆出先例——max-lines 红线）。
  'message.block_end': blockEndEffect,
  // [chat-log perf-batch] 每 event-loop 拍一帧的增量批（transient 不进日志；records 段由
  // runtime 侧另走 record 通道，本帧只承载 deltas / progress）。实现体归位
  // effects/delta-batch.ts（偏移门控 + chunks 链表 + 单次 commit 的单点）。
  'message.delta_batch': deltaBatchEffect,

  // [chat-log T-b2] taiji 自产提示行记录（api.md 协议帧表 message.notice 行）：实现体归位
  // effects/notice-record.ts（notice 记录的投影单点——kind → systemNotice 映射 + key 幂等）。
  'message.notice': noticeRecordEffect,

  // [chat-log identity-bind] durable key → pi entry id 绑定记录（api.md 协议帧表 message.bind
  // 行）：实现体归位 effects/bind-record.ts（按 durableKey 回填 piEntryId + 冲突守卫 +
  // 先于 message_end 到达的待缺索引）。顺序门控豁免类帧，见 core store
  // SEQ_GATE_EXEMPT_TYPES。
  'message.bind': bindRecordEffect,



  // [b05 候选1 收敛] error / stream_error 原 19 行/个的近似复制 handler 收敛为
  // terminalErrorEffect 参数化骨架；错误字段来源与字面量兜底差异由参数表达。
  'message.error': terminalErrorEffect('message.error', 'Unknown error'),

  'message.stream_error': terminalErrorEffect('message.stream_error', 'Stream error'),

  // B1（PR#86 review）：非终结性提示通道，与 stream_error 物理隔离——只追加 system
  // 提示消息，不调 finalizeSession，session 保持 streaming 态。两个生产者：ping 探测
  // 的 pi 静默卡死 WARN（120s 无活动，pi 可能只是慢，130s 后恢复产出）与 EventAdapter
  // 的单帧翻译失败提示（MF-1-13：pi 流继续、turn 可能照常成功，失败帧不可终结 turn）。
  // [chat-log T-b2] liveOnly 直插点已删除：stream_warn 是 taiji runtime 自产提示，新设计
  // 由 runtime 同时产 `message.notice{kind:'stream-warn'}` 记录帧（T-b2 双发期），投影归
  // effects/notice-record.ts——随 records 回放可达，切回 / 重连后仍在（原 liveOnly 行
  // 重开即消失）。本帧保留至 perf-batch / 后续枝退役（托管定稿双发期同款处理）。
  'message.stream_warn': () => {
    // 投影由 notice 记录承担；本帧在双发期内不再直插（防同一提示两行）。
  },

  // ── 文本流（纯 chunk 更新，不翻 lifecycle flag）──
  'message.text_delta': (ctx, sid, payload) => {
    // [chat-log T-a2] 块级门控：text 块闭合（所属消息 message_end 已应用 = textFinalized，
    // 或该块 block_end 已应用）→ 晚到 delta 幂等丢弃（gate 在骨架 helper 内）
    // [chat-log perf-batch] 逐条路径与批路径共用同一分块链表（textChunks + len），偏移锚
    // 由 runtime 的 `from` 提供——legacy 帧补上该字段后同样可按 `block.len === from` 门控
    // （F-2026-11-30-1 的根治点：陈旧 delta 不再错落到末位 assistant）。
    const delta = readString(payload, 'delta') ?? ''
    const contentIndex = readNumber(payload, 'contentIndex')
    const from = readNumber(payload, 'from')
    updateAssistantBlock(ctx, sid, findLastAssistantIndex, (target) => target.textFinalized !== true, (m) => {
      // 首个 text_delta push text 块到 contentBlocks（幂等：已含 text 块则不重复 push）。
      // 插入位置按 contentIndex 有序插入（§11 检查点 3），无 index 时退化为 append。
      const prevBlocks = m.contentBlocks ?? []
      const contentBlocks = prevBlocks.some((b) => b.type === 'text')
        ? prevBlocks
        : insertContentBlockByIndex(prevBlocks, { type: 'text', refId: 'text', ...(contentIndex !== undefined ? { contentIndex } : {}) } satisfies ContentBlock)
      // 偏移门控：runtime 带了 from 才启用（旧 runtime 无该字段 → 缺省 append，保持现状）。
      const existing = typeof m.content === 'string' ? m.content : ''
      const block = m.textChunks ?? initialChunks(existing)
      if (from !== undefined && block.len !== from) return undefined
      const chunks = [...block.chunks, delta]
      const textChunks = { chunks, len: block.len + delta.length }
      return { ...m, content: joinBlockChunks(textChunks), contentBlocks, textChunks }
    })
  },

  // ── thinking 流（折进 trace，W05 endTime）──
  'message.thinking_start': (ctx, sid, payload) => {
    // [chat-log T-a2] 块级门控：所属消息已定稿（message_end 应用）→ 晚到 start 丢弃
    const blockId = readString(payload, 'thinkingId') ?? `th-${randomUuid()}`
    const contentIndex = readNumber(payload, 'contentIndex')
    updateAssistantBlock(ctx, sid, findLastAssistantIndex, (target) => target.textFinalized !== true, (m) => {
      // [chat-flow-consistency D3 规则 6] 同 thinkingId 幂等：重复 start 不重复建块
      // （生产实例 P3a 重复思考的伴随防御——重复投递的 start 造出第二段逐字相同思考；
      // GLM 空思考条目轮的定稿前可见窗口由定稿重建收敛，本条只缩小窗口，正确性不依赖它）。
      // fallback 随机 id 恒不在场，查重天然不影响缺省分支。
      const prevThinking = m.thinking ?? []
      if (prevThinking.some((t) => t.id === blockId)) return undefined
      // [chat-log perf-batch] contentIndex 写进块本体：delta_batch 按 (key, contentIndex)
      // 定位块，UI 侧才能用同一个三元组发 body.subscribe（P4 思考链按需拉正文）。
      const thinking = [...prevThinking, { id: blockId, content: '', collapsed: true, startTime: Date.now(), ...(contentIndex !== undefined ? { contentIndex } : {}) }]
      // push 到 contentBlocks（refId 复用 blockId，防两处分别 randomUUID 断链）。
      // 按 contentIndex 有序插入（§11 检查点 3），无 index 时退化为 append。
      const contentBlocks = insertContentBlockByIndex(m.contentBlocks ?? [], { type: 'thinking', refId: blockId, ...(contentIndex !== undefined ? { contentIndex } : {}) } satisfies ContentBlock)
      return { ...m, thinking, contentBlocks }
    })
  },

  'message.thinking_end': (ctx, sid) => {
    // [chat-log T-a2] 块级门控：所属消息已定稿 → 晚到 end 丢弃（闭合标记由 block_end /
    // message_end 权威体承载）； endTime 写入即本块闭合标记（thinking_delta 据此门控）。
    // payload 仅 {sessionId}（event-adapter thinking_end 不带额外字段）。
    updateAssistantBlock(ctx, sid, findLastAssistantIndex, (target) => target.textFinalized !== true, (m) => {
      const thinking = m.thinking
      if (!thinking || thinking.length === 0) return undefined // 空 thinking：不落盘（原 return 语义）
      const nextThinking = [...thinking]
      nextThinking[nextThinking.length - 1] = { ...nextThinking[nextThinking.length - 1], endTime: Date.now() }
      return { ...m, thinking: nextThinking }
    })
  },

  'message.thinking_delta': (ctx, sid, payload) => {
    // [chat-log T-a2] 块级门控：所属消息已定稿 → 丢弃（gate）；目标块自身已闭合
    //（endTime，thinking_end / block_end{thinking} 写入）或不存在 → no-op 不 commit
    // [chat-log perf-batch] 与批路径共用分块链表（chunks + len + 单点 join）；偏移锚由
    // runtime 的 `from` 提供（F-2026-11-30-1）。
    const delta = readString(payload, 'delta') ?? ''
    const from = readNumber(payload, 'from')
    const contentIndex = readNumber(payload, 'contentIndex')
    updateAssistantBlock(ctx, sid, findLastAssistantIndex, (target) => target.textFinalized !== true, (m) => {
      const thinking = [...(m.thinking ?? [])]
      let at = -1
      if (contentIndex !== undefined) {
        const anchor = (m.contentBlocks ?? []).find((b) => b.type === 'thinking' && b.contentIndex === contentIndex)
        if (anchor !== undefined) at = thinking.findIndex((t) => t.id === anchor.refId)
      }
      if (at < 0) at = thinking.length - 1
      const last = thinking[at]
      if (!last || typeof last.endTime === 'number') return undefined
      const block = last.chunks ?? initialChunks(last.content)
      if (from !== undefined && block.len !== from) return undefined
      const chunks = [...block.chunks, delta]
      const nextBlock = { chunks, len: block.len + delta.length }
      thinking[at] = { ...last, chunks: nextBlock, content: joinBlockChunks(nextBlock) }
      return { ...m, thinking }
    })
  },

  // ── tool_call 流（ID 锚定，W05 detail；[W21] 输入换 entry 形态）──
  'message.tool_call_start': (ctx, sid, payload) => {
    // [chat-log T-a2] 不受块闭合门控（C#9：工具执行晚于 assistant message_end——规则 2
    // 退役后属主气泡在 start 到达时通常已 complete）；防复活约束保留：已终态条目不倒退
    //（update 内幂等）+ 锚点终态防复活（locateToolCallHost ②）。
    // [W21] 输入从直译平铺 payload 改为 toolCall entry 形态（event-adapter 翻译时重构，
    // interpreter 补 contentIndex/messageId 锚点）。
    // [坏 entry 静默丢弃 → 见文件头「行为等价性」设计裁决；构造点 = event-adapter tool-call-start]
    // toolCallId 缺失时 fallback 随机 id（迁移前同款宽容防御：异常事件不断流）。
    const entry = payload['entry'] as PiToolCallEntryForm | undefined
    if (entry === undefined) return warnMalformedEntryDropped('message.tool_call_start', sid)
    const callId = typeof entry.toolCallId === 'string' ? entry.toolCallId : `tc-${randomUuid()}`
    const toolName = typeof entry.toolName === 'string' ? entry.toolName : 'tool'
    const call: ToolCall = {
      id: callId,
      toolName,
      input: entry.arguments ?? {},
      status: 'running',
      startTime: Date.now(),
    }
    // goal_control create 的 input.objective 只在此刻可得（tool result details 不回传），提前提取。
    // [P4 s5 w2] tasks 域已删除（D5 存根过渡到期），objective 提取随 tasks store 一并移除。
    // [chat-flow-consistency C1/D3] 定位三级（locateToolCallHost 注释）+ 同 callId 幂等：
    // 已存在（含 D3 定稿重建补建的 running 条目）按帧校正不重插（帧携带工具开始执行时的
    // 权威 input/toolName——hook 改写后值）；已终态（end 已回填）不倒退（attachRunningToolCall
    // 同款判定先例：有 output 或 status error 即终态保持）。
    const anchorMessageId = typeof entry.messageId === 'string' ? entry.messageId : undefined
    updateAssistantBlock(ctx, sid, (prev) => locateToolCallHost(prev, callId, anchorMessageId), () => true, (m) => {
      const existingCalls = m.toolCalls ?? []
      const existing = existingCalls.find((c) => c.id === callId)
      if (existing && (existing.output !== undefined || existing.status === 'error')) return undefined
      const toolCalls = existing
        ? existingCalls.map((c) => (c === existing ? { ...c, toolName: call.toolName, input: call.input, status: 'running' as const } : c))
        : [...existingCalls, call]
      const contentBlocks = existing
        ? m.contentBlocks
        : insertContentBlockByIndex(m.contentBlocks ?? [], { type: 'toolCall', refId: callId, ...(entry.contentIndex !== undefined ? { contentIndex: entry.contentIndex } : {}) } satisfies ContentBlock)
      return { ...m, toolCalls, contentBlocks }
    })
  },

  'message.tool_call_end': (ctx, sid, payload) => {
    const { messages } = ctx
    const prev = messages.value.get(sid)?.value ?? []
    // [W21] 输入从直译平铺 payload 改为 toolResult message entry 形态（与 pi 持久化
    // toolResult entry 同构）。overlay 收尾（streaming 气泡上的 running toolCall → 终态）
    // 语义保留；权威回填经 ctx.applyEntryFrame 喂 reducer（先于 overlay 早 return——
    // ref 无 owner 时 reducer 喂入照常，ref 收敛归 W22）。
    // [坏 entry 静默丢弃 → 见文件头「行为等价性」设计裁决；构造点 = event-adapter tool-call-end]
    const entry = payload['entry'] as PiMessageEntry | undefined
    if (entry === undefined || entry.type !== 'message') return warnMalformedEntryDropped('message.tool_call_end', sid)
    // 状态类全走 reducer（w21）：toolResult entry 喂 per-session reducer state
    ctx.applyEntryFrame(sid, entry)
    const callId = typeof entry.message.toolCallId === 'string' ? entry.message.toolCallId : undefined
    // ID 锚定：按 toolCallId 精确定位所属 assistant message（见 findToolCallOwner 注释），
    // 不靠 findLastAssistantIndex（位置定位会被乱序/噪声 message 干扰）。
    // callId 缺失或未命中时降级为最后一条 assistant（防御：兼容异常事件）。
    const idx = callId ? findToolCallOwner(prev, callId) : findLastAssistantIndex(prev)
    if (idx < 0) return
    // details：pi tool_execution_end result.details（结构化扩展数据）。
    // subagent sync 模式的 progress 快照（currentTool/turn/tokens）在这里，前端 Block.vue 据此滚动更新。
    // 三态归一 / content 缺省保留旧值 / 64KB 截断的派生语义见 deriveToolCallEndOverlay
    //（纯派生段提取，条件写入语义不变——下方 spread 按字段缺省不触碰既有值）。
    const { hasContent, output, outputRaw, outputTruncated, images } = deriveToolCallEndOverlay(entry.message)
    const details = entry.message.details
    // edit 工具 diff 统计：与重放路径（reducer computeToolCallFill）同函数同口径（live≡reload）
    const diffStat = parseDiffStat(isPlainRecord(details) ? details.diff : undefined)
    const isError = entry.message.isError === true
    const next = [...prev]
    const toolCalls = (next[idx].toolCalls ?? []).map((c) =>
      c.id === callId
        ? truncateToolCall({
          ...c,
          ...(output !== undefined && { output }),
          ...(outputTruncated && { outputTruncated: true }),
          // [D6-⑨] live 期 toolResult 图片回填（与重放路径 fillHostToolCall 同语义）：
          // 缺此回填则 live 期 toolCall.images 恒 undefined，设计「live 期新到图片在
          // 剩余额度内即写」无法成立（渲染层 ToolResultImages 无数据源）。
          ...(images !== undefined && images.length > 0 && { images }),
          // end 有 content 时无条件写入 outputRaw（含 undefined 显式清空）——running 期
          // tool_call_update 写入的 outputRaw 在 end 文本无 ANSI 时会残留，用户终态看到
          // 带色陈旧尾窗而非 end 文本（错误信息），且 live ≠ reload。
          ...(hasContent && { outputRaw }),
          // 与重放路径（reducer：isError → status:'error'）保持一致：实时失败的 tool call
          // 必须带 status:'error'，否则前端 Block.vue 的 isFailed 判定恒为 false（恒显示成功）。
          status: isError ? 'error' : 'completed',
          ...(isError && { error: output ?? c.error }),
          endTime: Date.now(),
          ...(details !== undefined && { details: details as Record<string, unknown> }),
          ...(diffStat !== undefined && { diffStat }),
        })
        : c,
    )
    next[idx] = { ...next[idx], toolCalls }
    commitMessages(messages, sid, next)
  },

  // ── [W21] message_end —— 重构 entry 喂 reducer（实时 feed 权威载体，reducer 薄封装）──
  'message.message_end': (ctx, sid, payload) => {
    // [fix-chat-flow-stuck C-3] 新回合帧：复位「已见自然终态」标记（user 送达回执先于
    // assistant message_start 到达，是下一回合最早的帧信号——见标记块注释）
    resetNaturalTurnEnd(sid)
    const entry = payload['entry']
    // entry 形态检查：message entry（type:'message'）才喂。
    // [坏 entry 静默丢弃 → 见文件头「行为等价性」设计裁决；构造点 = event-adapter handleMessageEnd]
    if (typeof entry !== 'object' || entry === null || (entry as { type?: unknown }).type !== 'message') {
      return warnMalformedEntryDropped('message.message_end', sid)
    }
    // custom role 去双计：pi 对同一条 custom message 双发 message_start + message_end（同一
    // message 对象——agent-loop.ts:112 prompt 路径 / agent-session sendCustomMessage no-trigger
    // 路径双发）。customStart effect 已在 message_start 时点以 custom_message entry 形态喂入
    // reducer + ref（display 覆写语义对齐重开 custom_message case），此处再喂会双计。
    if ((entry as { message?: { role?: unknown } }).message?.role === 'custom') return
    // toolResult role 不在此跳过（区别于 custom，R2-S1）：pi 对同一条 toolResult 双发
    // tool_execution_end + message_end{role:'toolResult'} 两事件，tool_call_end handler 与
    // 本 handler 各喂 reducer 一次——但任一帧单独到达（另一帧丢失）时本入口可能是该
    // toolResult 的唯一载体，无条件跳过会丢消息（破坏单入口契约）。去重由 reducer 的
    // deliveredToolResultIds 幂等承担（apply-entry applyToolResultMessage：同 toolCallId
    // 首次投递后二次 no-op），对齐 event-adapter handleMessageEnd「toolResult 与
    // tool_execution_end 的回填，去重/合并归 core store 的 reducer 接入层编排」的职责划分。
    // [chat-flow-consistency D3] assistant 消息定稿权威重建：按 entry 载荷整条重建该气泡
    // 的块序/思考/正文/工具集合/token/结束时刻（与重开路径同一转换函数），textFinalized
    // 标记与重建共用同一次定位（C2 统一，历史「按位置单独扫描打标」已并入）。定位 = id
    // 锚定优先、位置兜底（帧级 messageId 锚点，interpreter 附加；缺失回退位置）。重建不改
    // status（streaming 保持到回合级 message.complete 统一收尾——sealed guard 与后续消息
    // 定位依赖 streaming 态）。
    const messageEndDurableKey = messageEndDurableKeyOf(payload, entry)
    if ((entry as PiMessageEntry).message?.role === 'assistant') {
      // [chat-log T-a1] 锚点读序同 message_start：key（新契约）优先，messageId（旧名）兼容。
      rebuildAssistantOnFinalize(ctx, sid, entry as PiMessageEntry, readString(payload, 'key') ?? readString(payload, 'messageId'))
    }
    // [steer-bubble u1 / D1+D2] 路径 2：user role 的投递确认/兜底消费（reducer 喂入无条件
    // 保留在前——路径 2 只是 overlay 显示侧的补充裁决，异常路径不阻断权威喂入）。确认命中
    // （① 回执 / ② 计数抵消）只做记账不入流（乐观气泡已显示）；未消费 = 外来直发（runtime
    // 注入的 user prompt，画布回推通知等）→ overlay 入流（权威喂 reducer + ref 入流，A3 缺口修复）。
    if ((entry as PiMessageEntry).message?.role === 'user') {
      // [steer-turn-seal] user 边界封口（先于喂入）：帧到达时 user entry 已写 transcript
      // （pi 内部先发射后落盘，帧到达后 pi 在同一同步续体内完成落盘，RPC 观察面收到帧时
      // entry 已入 transcript），其前 assistant 按 LLM 交替序必然已 message_end——翻掉
      // streaming status 让旧 turn 即时收尾，新 user 气泡入流开出新 turn 后不再与旧 turn
      // 双工作态。①②③ 三条入流子路径与 direct/steer/queued/外来各车道共用本边界，封口
      // 统一在此一处。锚点（全量见 store.sealStreamingAssistants 文档；权威源 = 实装
      // 1.0.0）：交替序 = pi-agent-core/dist/agent-loop.js:117-118,141（clone TS 参照
      // ~/Code/git-fork/pi-mono-workspace 496185f6 agent-loop.ts:182-193,357）；落盘时序 =
      // pi-coding-agent/dist/core/agent-session.js:734-750（clone 参照
      // coding-agent/src/core/agent-session.ts:645-668）。
      ctx.sealStreamingAssistants(sid)
      const consumed = confirmUserDeliveryOnMessageEnd(ctx, sid, entry as PiMessageEntry)
      if (consumed) ctx.applyEntryFrame(sid, entry as PiEntry)
      else applyEntryFrameWithOverlay(ctx, sid, entry as PiEntry)
    } else {
      ctx.applyEntryFrame(sid, entry as PiEntry)
    }
    // [chat-log identity-bind] bind 收敛：durableKey 缺省（旧版 runtime / 扩展未装）→
    // warn 一次不猜；先于本记录到达的 bind（待缺索引）此刻应用并清理。只在承载 durable
    // 身份的 role（user / assistant）上做——toolResult / custom / system 结构上无
    // taijiMsgId（其文件侧身份走种子路径的 entry.id），不参与 bind。
    const role = (entry as { message?: { role?: unknown } }).message?.role
    if (role === 'user' || role === 'assistant') settleBindOnMessageEnd(ctx, sid, messageEndDurableKey)
  },

  'message.tool_call_update': (ctx, sid, payload) => {
    // [chat-log T-a2] 工具尾窗门控（C#9）：该工具 tool_call_end（或所属
    // message_end{toolResult} reducer 回填）已应用（toolCall 状态非 running）→ 晚到
    // update 幂等丢弃；工具执行晚于 assistant message_end，不受「块闭合即拒」约束。
    // W05-A：Extension 工具调用进度更新。event-adapter tool_execution_update
    // 生产端只发 detail（string | object），消费对齐生产端（不臆造 progress）。
    const callId = readString(payload, 'toolCallId')
    if (!callId) return
    // ID 锚定（见 tool_call_end 注释），避免乱序命中错误 message。
    updateAssistantBlock(
      ctx,
      sid,
      (prev) => findToolCallOwner(prev, callId),
      (target) => target.toolCalls?.find((c) => c.id === callId)?.status === 'running',
      (m) => {
        const detail = readDetail(payload, 'detail')
        // [bash-running-stream-output U2] running 态流式输出复用 ToolCall.output/outputRaw：
        // 条件写入（字段缺省不触碰既有值）；readString 对非字符串返回 undefined 天然降级。
        const output = readString(payload, 'output')
        const outputRaw = readString(payload, 'outputRaw')
        const toolCalls = (m.toolCalls ?? []).map((c) =>
          c.id === callId
            ? { ...c, detail, ...(output !== undefined && { output }), ...(outputRaw !== undefined && { outputRaw }) }
            : c,
        )
        return { ...m, toolCalls }
      },
    )
  },

  // ── Bash 执行（W1 fix-chat-flow-order：bashStart 写 ephemeral executingBash 不建消息项；
  //    bashResult 构造 bashExecution entry 走 applyEntryFrame——reducer 唯一入流通道，
  //    dispatcher 双分支延迟使帧时序构造性对齐 pi 落盘；bashAborted 为 abortBash 兜底终态
  //    独立帧（msg-pipeline-debloat D4-3），只清执行态不产 entry。实现提取于 bash-effects.ts
  //    避免本文件超行）──
  'message.bashStart': bashStartEffect,
  'message.bashResult': bashResultEffect,
  'message.bashAborted': bashAbortedEffect,

  // ── pi CustomMessage 注入（扩展向对话流注入结构化通知）──
  'message.customStart': (ctx, sid, payload) => {
    // [custom 双管线收敛（data-source-governance 审计问题 4）] 实时侧不再独立构造 system
    // 消息 + display 覆写：payload 重构为 custom_message entry（与 pi 持久化形态同构），
    // 经 ctx.applyEntryFrame 喂与文件重放（get_entries → replayEntries）同一个 applyEntry
    // ——display 覆写归 shared resolveNoticeDisplay（system-notices 登记表单源，非本处集合）、details/content
    // 窄化全部单点收敛在 reducer 的 custom_message case，实时与重开逐字段一致
    // （等价性断言见 __tests__/custom-start-equivalence.test.ts）。
    //
    // entry 构造点注入两个异源字段（与 message_end 实时重构同款语义，差异归一见测试）：
    // - id：cm-uuid 客户端生成（保证 ref 消息 id 唯一；reducer 从 entry.id 派生，ref 与
    //   reducer state 同 id。重开侧为 pi 持久化的 uuidv7 entry id——id 值异源属 W21 已裁决
    //   的 live/reload 差异类，等价性断言按字段归一）。
    // - timestamp：客户端时钟（customStart payload 不携带 timestamp——event-adapter 翻译
    //   不透传；重开侧为 pi 持久化时刻，差值为投递延迟）。
    // display 三态原样进 entry（true/false 显式透传，undefined 安全保留显示，ADR-0048
    // 决策点 3），覆写归 reducer——本文件不再是覆写点。
    const entry: PiCustomMessageEntry = {
      type: 'custom_message',
      id: `cm-${randomUuid()}`,
      parentId: null,
      timestamp: new Date().toISOString(),
      customType: readString(payload, 'customType') ?? '',
      content: readString(payload, 'content') ?? '',
      details: payload['details'],
      display: payload['display'] === true || payload['display'] === false ? payload['display'] : undefined,
    }
    // 权威喂入 + overlay 派生视图 + commit（骨架 helper）：渲染 ref 消费同一份派生
    //（W21 裁决：ref 不由 reducer state 直接映射，收敛归 W22）
    applyEntryFrameWithOverlay(ctx, sid, entry)
  },

  // ── 运行态 / 元信息（system 提示行，W05-A/W07-C）──
  // message.status（pi status 事件经 event-adapter 直推：steer/aborted/sent/queued 等运行态）
  // 未注册 handler——dispatchMessageEvent 对未注册 type 直接 no-op（保留事件接收，不消费）。
  // 运行态语义未用：streaming/complete/error 是消息生命周期（finalizeSession 收尾），
  // 与 message.status 运行过程态正交（§3.3.6 死代码清理，原空 handler 删除）。

  'message.modelSwitch': (ctx, sid, payload) => {
    // 模型切换（chat-flow-v2 msw-live）：runtime 帧 → 合成 model_change entry 喂与回放同一个
    // reducer（compaction 的 cmp-<uuid> 同款范式）。不走 applyEntryFrameWithOverlay：切换行的
    // 派生依赖前置 state（上一生效模型），在空 state 上派生恒为「只记基线」不出行。基线取值
    // 优先序见 resolveModelSwitchBaseline（帧带 previous* 时以帧为权威前置值，帧缺才回退权威
    // state——断连重连对账只刷渲染列表不喂 reducer，recorded 可能落后于文件事实）。timestamp
    // 缺省用客户端时钟。
    const provider = readString(payload, 'provider')
    const modelId = readString(payload, 'modelId')
    if (!modelId) return
    const ts = payload['timestamp']
    const timestamp = new Date(typeof ts === 'number' ? ts : Date.now()).toISOString()
    const baseline = resolveModelSwitchBaseline(ctx, sid, payload, timestamp)
    const entry = syntheticModelChangeEntry({ provider, modelId }, timestamp)
    ctx.applyEntryFrame(sid, entry)
    const derived = applyEntry(
      baseline ? { ...createInitialChatViewState(), lastModel: baseline } : createInitialChatViewState(),
      entry,
    )
    if (derived.messages.length === 0) return
    const prev = ctx.messages.value.get(sid)?.value ?? []
    // 插入位判定（流式中切 vs append）见 modelSwitchInsertIndex 注释
    const next = [...prev]
    next.splice(modelSwitchInsertIndex(prev), 0, ...derived.messages)
    commitMessages(ctx.messages, sid, next)
  },

  'message.compactionSummary': (ctx, sid, payload) => {
    // [W6 fix-chat-flow-order] compaction 双路径收尾（最后一个未 entry 化的 live 消息类型）。
    // 判定依据（0.84.1 dist 实测）：帧数据源 = runtime event-interpreter 从 pi compaction_end
    // 事件 result 提取 { summary, tokensBefore, timestamp }（event-interpreter handleCompactionEnd），
    // 与 pi 落盘 compaction entry 同源同值——agent-session 手动（:1441 appendCompaction）与 auto
    //（:1670）两路都在 emit compaction_end 前以同一批局部变量先落盘（session-manager
    // appendCompaction，summary/tokensBefore 同值）。帧字段足以构造 PiCompactionEntry →
    // 改直插为构造 entry → applyEntryFrame（user/bash/custom 同款范式），reducer 的 compaction
    // case（apply-entry）自此 live/reload 共用——「live ≡ reload」全类型构造性成立
    // （等价性断言见 apply-entry-merged.test.ts 的 apply-entry-equivalence 合并节与
    // effects/__tests__/effect-types.test.ts）。
    //
    // 已知窄差异（D2 closure 已消灭，登记 data-source-registry #7 例外④销案）：interpreter 曾
    // 只在 result.summary 真值时发帧（`if (r.summary)` 门），summary 缺失的 compaction live 无
    // 消息、重开有 fallback 行——现恒发帧（summary 缺省透传），两侧同走 reducer fallback
    // 「上下文已压缩」（等价性断言 E4b/E4c，含空串形态）。
    //
    // entry 注入两个异源字段（customStart 同款，差异归一见等价性测试）：id 客户端生成
    // `cmp-<uuid>`（重开侧为 pi uuidv7 entry id——id 值异源属 W21 已裁决差异类）；timestamp
    // 客户端时钟（帧 timestamp ?? Date.now() → ISO；重开侧为 pi 落盘时刻，差值为投递延迟）。
    const summary = readCompactionSummary(payload)
    const entry: PiCompactionEntry = {
      type: 'compaction',
      id: `cmp-${randomUuid()}`,
      parentId: null,
      timestamp: new Date(summary.timestamp ?? Date.now()).toISOString(),
      ...(summary.summary !== undefined && { summary: summary.summary }),
      ...(summary.tokensBefore !== undefined && { tokensBefore: summary.tokensBefore }),
    }
    // 权威喂入 + overlay 派生视图 + commit（骨架 helper）：compaction 派生视图不依赖前置 state
    //（reducer compaction case 无条件 append），空 state 派生即本条消息。
    applyEntryFrameWithOverlay(ctx, sid, entry)
  },

  'message.branchSummary': (ctx, sid, payload) => {
    // [D13 renderer-deepening] branchSummary live entry 化（该设计第二处有意行为变化）：
    // 原直插 Message（fallback 文案 'Branched'）改为构造 branch_summary entry 走
    // applyEntryFrame + overlay 派生视图（compactionSummary W6 同款范式）——live 与 reload
    // 共用 reducer 的 branch_summary case，fallback 收敛为 reducer 语义 `rawSummary ?? ''`
    // （live 'Branched' 字面 fallback 放弃；此前 live 显示 'Branched'、重开派生视图为空串的
    // 行为不一致消灭）。等价性断言见 __tests__/branch-summary-equivalence.test.ts
    //（live ≡ reload 逐字段一致）。
    //
    // entry 注入两个异源字段（customStart/compaction 同款，差异归一见等价性测试）：
    // id 客户端生成 `br-<uuid>`（重开侧为 pi uuidv7 entry id——id 值异源属 W21 已裁决
    // 差异类）；timestamp 帧值 ?? 客户端时钟（重开侧为 pi 落盘时刻，差值为投递延迟）。
    const summary = readBranchSummary(payload)
    const entry: PiBranchSummaryEntry = {
      type: 'branch_summary',
      id: `br-${randomUuid()}`,
      parentId: null,
      timestamp: new Date(summary.timestamp ?? Date.now()).toISOString(),
      ...(summary.summary !== undefined && { summary: summary.summary }),
      ...(summary.fromId !== undefined && { fromId: summary.fromId }),
    }
    // 权威喂入 + overlay 派生视图 + commit（骨架 helper）：branch_summary 派生视图不依赖前置
    // state（reducer branch_summary case 无条件 append），空 state 派生即本条消息。
    applyEntryFrameWithOverlay(ctx, sid, entry)
  },

  // ── 自动重试 / 队列（W06-B，store 级状态机）──
  'message.auto_retry_start': (ctx, sid, payload) => {
    const { retryStates } = ctx
    // W06-B：自动重试开始。写 retryStates[sessionId]（UI 据此显重试指示位）。
    const state: RetryState = {}
    const attempt = readNumber(payload, 'attempt')
    if (attempt !== undefined) state.attempt = attempt
    const maxAttempts = readNumber(payload, 'maxAttempts')
    if (maxAttempts !== undefined) state.maxAttempts = maxAttempts
    const delayMs = readNumber(payload, 'delayMs')
    if (delayMs !== undefined) state.delayMs = delayMs
    const errorMessage = readString(payload, 'errorMessage')
    if (errorMessage) state.errorMessage = errorMessage
    retryStates.value = new Map(retryStates.value).set(sid, state)
  },

  'message.auto_retry_end': (ctx, sid) => {
    const { retryStates } = ctx
    // W06-B：自动重试结束。清空 retryStates[sessionId]（不可变 delete）。
    if (retryStates.value.has(sid)) {
      const nextMap = new Map(retryStates.value)
      nextMap.delete(sid)
      retryStates.value = nextMap
    }
  },

  // ── [投递所有权内核 u3b] message.queue_update handler 已退役 ──
  // queue_update 帧降级为内核内部回执（runtime 侧消费），不再直驱 renderer UI（D7）：
  // 队列区数据源 = session.delivery 状态帧（内核 state topic 全量快照，useChat 消费）。
  // 前身计数路径（countDrained 差集 → drainN 计数 FIFO → appendUser + inflight +m）删除，
  // git 可追溯。未注册 type 经 dispatchMessageEvent 直接 no-op，无需占位 handler。

  // ── FileChanges 通道（W10，ADR-0024 D5 baseline diff）──
  'message.file_changes': (ctx, sid, payload) => {
    // W10：FileChanges 通道（ADR-0024 D5 重构：baseline diff）。isFullSet 恒 true，全集替换。
    const messageId = readString(payload, 'messageId')
    if (!messageId) return
    const fileChanges = readFileChanges(payload)
    const status = readChangeSetStatus(payload)
    const isFullSet = readBool(payload, 'isFullSet')
    ctx.applyFileChanges(sid, messageId, fileChanges, status, isFullSet)
  },

  'message.changeSetInvalidated': (ctx, sid) => {
    // D5 重构：commit 成功后工作区 diff 重置，旧 changeSet 卡片需标为已过期。
    // 前端按 payload.sessionId 路由，把该 session 非 resolved 态的 changeSet 推 superseded。
    ctx.markChangeSetsSuperseded(sid)
  },
}

/**
 * 终态帧 type 集合（收尾在 handler 尾部执行的帧）：单帧异常安全网的裁决依据——
 * 这些帧的 finalizeSession 调用若被异常截断，session 的 streaming 实体永不收尾
 * （isGenerating 恒 true，输入框永久禁用），必须在 dispatch 层补收尾（RD-1#5）。
 */
const TERMINAL_FRAME_TYPES: ReadonlySet<string> = new Set([
  'message.complete',
  'message.error',
  'message.stream_error',
])

/**
 * [RD-1#9 / R1-B12 双轨收敛] dev 一次性帧观测 warn 工厂（isDevMode 门 + Set 去重一次/类型）。
 *
 * 原三段式（isDevMode 门 + 模块级 Set 去重 + console.warn）在本文件（未注册 message.* 帧
 * 观测）与 useChat（未列 session.* 帧观测）双轨维护，收敛为本工厂；前缀过滤与 warn 文案
 * 属调用方语义差异，由调用侧保留（工厂只管 dev 门 + 去重 + warn）。生产零开销（isDevMode 门）。
 * 返回 reset 供测试隔离（调用方配 __clearXxxForTest 导出，对齐 platform/dev-mode
 * __resetDevModeForTesting 模式）。
 */
export function createDevOnceFrameWarn(formatMessage: (type: string, sid: string) => string): {
  warn: (type: string, sid: string) => void
  reset: () => void
} {
  // taste:allow-no-data-owner W24-EX-C（非 GUI 数据技术结构，登记草稿）：dev 观测去重集合（非 GUI 数据）
  const warnedTypes = new Set<string>()
  return {
    warn(type: string, sid: string): void {
      if (!isDevMode() || warnedTypes.has(type)) return
      warnedTypes.add(type)
      console.warn(formatMessage(type, sid))
    },
    reset(): void {
      warnedTypes.clear()
    },
  }
}

// 未注册 message.* 帧观测（RD-1#9：无构造点检查，runtime 新增帧而注册表漏接的协议漂移）
// 与坏 entry 帧观测（A5 检查触发 = event-adapter 漂移信号）各持独立实例——去重键同为
// 帧类型，但互不挤占对方的「一次/类型」配额。
const unregisteredFrameWarn = createDevOnceFrameWarn(
  (type, sessionId) =>
    `[effects] unhandled frame type ${type} (sid=${sessionId}) — no message effect registered; frame is a no-op (protocol drift or intentionally unhandled)`,
)
const malformedEntryWarn = createDevOnceFrameWarn(
  (type, sessionId) =>
    `[effects] malformed/missing entry in ${type} (sid=${sessionId}) — frame silently dropped (A5 guard: adapter-constructed frames should never be malformed; drift signal)`,
)

/** [RD-1#9] 未注册 type 的一次性 dev warn（观测补齐，no-op 行为不变）。 */
function warnUnregisteredFrame(type: string, sessionId: string): void {
  unregisteredFrameWarn.warn(type, sessionId)
}

/** [A5 检查] 坏 entry 静默丢弃的一次性 dev warn（生产行为不变：静默丢弃保留）。 */
function warnMalformedEntryDropped(type: string, sessionId: string): void {
  malformedEntryWarn.warn(type, sessionId)
}

/** 测试专用：清空去重集合。 */
export function __clearUnhandledFrameTypeWarnForTest(): void {
  unregisteredFrameWarn.reset()
  malformedEntryWarn.reset()
}

/**
 * message.* 事件的单一入口（消除 double-dispatch）。
 *
 * useChat.ensureStreamSubscription 收到任意 ServerMessage 后：
 * - message.* → 调本函数（经 store.applyMessageEvent 转发），注册表执行全部 effect
 * - session.* → useChat 保留处理（跨 store：状态层 applyLiveState / 导航列表 applySnapshot 等）
 *
 * 非 message.* 或未注册的 message.* type 直接 no-op（等价原 applyChunk 的 default return）。
 * [RD-1#9] 未注册 type 的 no-op 在 dev 下补一次/类型 warn（协议漂移零痕迹 → 可见）。
 *
 * 单帧异常隔离（RD-1#5）：handler 抛错仅记录不逆传（上游 useChat 接线点 try/catch 已
 * 隔离订阅回调侧的故障扩散，但半执行帧的状态残留不能靠上游兜）；终态帧异常补
 * finalizeSession 收尾——
 * 理由：非终态帧（delta/queue_update 等）半执行后下一帧自然继续，强行收尾反而误杀
 * 进行中的流；终态帧的收尾是 handler 的最后一步，被截断 = 永久卡 streaming，且
 * finalizeSession 幂等（handler 已收尾则 no-op），补调安全。
 */
export function dispatchMessageEvent(
  ctx: MessageEffectContext,
  sessionId: string,
  msg: ServerMessage,
): void {
  const handler = messageEffects[msg.type as ServerMessageType]
  // msg.payload 是 ServerMessageMap 的联合（含 SystemPromptSnapshot 等 interface 类型，
  // 无 string index signature）。handler 内部统一用 readString 等安全窄化（见上方注释），
  // 不依赖 index signature，故 cast 到 Record<string, unknown> 是安全的。
  if (!handler) return warnUnregisteredFrame(msg.type, sessionId)
  const payload = msg.payload as Record<string, unknown>
  try {
    handler(ctx, sessionId, payload)
  } catch (e) {
    console.error(`[effects] handler threw for ${msg.type} (sid=${sessionId}) — frame side effects may be partial:`, e)
    if (!TERMINAL_FRAME_TYPES.has(msg.type)) return
    // 终态帧安全网：收尾参数按 deriveTerminalFrameParams 单映射推导（与各 handler 共用，
    // b05 候选1）；complete 的 'normal' 保守映射为 'error'（handler 中途抛错的正常完成帧
    // 不按干净完成收尾——安全网的失败语义见上方注释）。finalizeSession 本身抛错则放弃
    // 收尾仅记录（不得让安全网成为新异常源）。
    const derived = deriveTerminalFrameParams(msg.type, payload)
    const reason: FinalizeReason = derived.reason === 'normal' ? 'error' : derived.reason
    const errorText = derived.errorText
    try {
      // [R2-b05-5] complete{aborted} 的 clearInflight 在安全网补做（幂等）：handler 中途
      // 抛错可能未执行到其 clearInflight，残留 inflight 会被后续 message_end 的 ② 计数
      // 兜底误消费。对齐 handler 内「abort 只清 inflight（finalizeSession 之外显式做）」
      // 的顺序与语义；clearInflight 自身失败同样落入下方 catch 仅记录（安全网不成新异常源）。
      if (reason === 'aborted') ctx.clearInflight(sessionId)
      ctx.finalizeSession(sessionId, reason, errorText)
    } catch (finalizeError) {
      // best-effort 降级：安全网自身失败时放弃收尾仅记录——不得让安全网成为新异常源
      // （再抛会沿 useChat 订阅回调逆传，把单帧故障放大成消费方崩溃）。
      console.error(`[effects] finalize safety net also failed for ${msg.type} (sid=${sessionId}):`, finalizeError)
    }
  }
}
