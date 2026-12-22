/**
 * Chat 域 —— delivery.submit/cancel/drain/resync + send/abort/streamSubscribe。
 *
 * 依赖方向：command（RPC，delivery 四面 / send/abort/compact/getHistory）+ events（streamSubscribe 路由）。
 *
 * 注意：streamSubscribe 的 handler 参数类型是 ServerMessageUnion（shared 协议类型），
 * 不臆造 StreamChunk。调用方在 handler 内过滤 message.text_delta 等事件。
 * 注：mock 模式下不走本域（api/index 切到 mock 门面）。
 */
import type {
  DeliveryCancelReply,
  DeliveryDrainReply,
  DeliveryEditReply,
  DeliveryPeekReply,
  DeliveryResyncReply,
  DeliverySubmitReply,
  FileChangeRecord,
  InflightSnapshot,
  Message,
  NoticeRecord,
  PathVersion,
  Segment,
  ResyncReason,
  ServerMessageUnion,
  SessionEditAndResendReply,
  ServerMessageMap,
  BashDispatchReceipt,
} from '@taiji/shared'
import { isNotDeliveredError } from '../../errors'
import { randomUuid } from '../../../utils/random-uuid.js'
import { command as sendCommand } from '../request'
import * as events from '../events'

/**
 * getHistory 返回结构（[u4d] u4b 双预算窗口契约；[u6] legacy historyTruncated 已退役——
 * truncated 是唯一截断标志，偏差表 D7 双轨收敛）。
 */
export interface HistoryResult {
  messages: Message[]
  /** [u4b] truncated=true 表示预算窗口外仍有历史（前端据此显隐「加载更早」顶部条） */
  truncated: boolean
  /** [u4b] 本次返回的完整 turn 数（顶部条「已加载最近 N 轮」的 N；游标翻页时 = 本页 turn 数） */
  loadedTurns: number
  /** [u4b] session 的 turn 总数估计（读到头为精确值，窗口截断时为下界） */
  totalTurnsEstimate: number
  // ── 文件即日志快照元数据（docs/chat-log-filelog/api.md「命令」节）──
  /** 快照水位 W（文件尾序号） */
  watermark?: number
  pathVersion?: PathVersion
  leafEntryId?: string | null
  windowStartOrdinal?: number
  /** 待确认层全量体（无序号 message_end） */
  pending?: Message[]
  /** W 时刻在飞块全量体 + 运行中工具输出尾窗 */
  inflight?: InflightSnapshot
  /**
   * 提示记录段（afterOrdinal 升序）：notice 不产 entry，快照整体替换会抹掉投影里的
   * 提示行——applySnapshot 在替换后按序应用（复用 notice-record 单源投影，key 幂等）。
   */
  notices?: NoticeRecord[]
  /**
   * file_changes 记录段（afterOrdinal 升序）：变更集卡是该记录的派生态，快照整体替换
   * 抹挂载——applySnapshot 在替换后按序应用（复用 file_changes effect 单点）。
   */
  fileChanges?: FileChangeRecord[]
  /** true = messages 是 cursor 之前的一页（前缀段，不进 seq 空间） */
  prepend?: boolean
}

/**
 * session.history 可选查询参数（[u6] crash-resilience §3.3 D4 中期分页协议）。
 * cursor = turn 边界锚点 entryId（renderer 当前窗口最早消息的 piEntryId），带 cursor 返回
 * 锚点之前的最近窗口（活跃/离线两路径共用语义）；limitTurns/maxBytes 覆盖默认预算。
 *
 * [chat-log T-c] reason = 本次拉取的重同步触发路径（可选，透传请求体；runtime 写进
 * 「重同步诊断记录」日志，缺省 'unspecified'）——调用点在最靠近事实处标注，core 不读
 * reply 侧变化（纯诊断字段）。
 */
export interface HistoryQuery {
  cursor?: string
  limitTurns?: number
  maxBytes?: number
  reason?: ResyncReason
}

/**
 * 拉取 session 历史（UC-2 切换 session 时回填 message-stream）。
 * runtime reply envelope 是 `{ sessionId, messages, truncated, loadedTurns, totalTurnsEstimate }`：
 * truncated=true 表示历史按双预算（u4b）截断，前端据此显隐「加载更早」顶部条并显示已加载 turn 数。
 * [u6] query 可选：带 cursor 时为「加载更早」游标翻页（runtime 返回锚点之前的最近窗口，
 * cursor 未命中返回空页 + truncated=false 翻页到头语义）；缺省 = 最近窗口（u4b 现状）。
 */
export async function getHistory(sessionId: string, query?: HistoryQuery): Promise<HistoryResult> {
  const reply = await sendCommand(
    'session.history',
    query
      ? {
        sessionId,
        ...(query.cursor !== undefined && { cursor: query.cursor }),
        ...(query.limitTurns !== undefined && { limitTurns: query.limitTurns }),
        ...(query.maxBytes !== undefined && { maxBytes: query.maxBytes }),
        ...(query.reason !== undefined && { reason: query.reason }),
      }
      : { sessionId },
  )
  return {
    messages: reply.messages,
    truncated: reply.truncated,
    loadedTurns: reply.loadedTurns,
    totalTurnsEstimate: reply.totalTurnsEstimate,
    ...(reply.watermark !== undefined && { watermark: reply.watermark }),
    ...(reply.pathVersion !== undefined && { pathVersion: reply.pathVersion }),
    ...(reply.leafEntryId !== undefined && { leafEntryId: reply.leafEntryId }),
    ...(reply.windowStartOrdinal !== undefined && { windowStartOrdinal: reply.windowStartOrdinal }),
    ...(reply.pending !== undefined && { pending: reply.pending }),
    ...(reply.inflight !== undefined && { inflight: reply.inflight }),
    // [chat-log T-f F7] notice 记录段（seq ≤ W 升序）随 reply 透传——applySnapshot 整体
    // 替换后按序重投影，提示行不被替换抹掉。
    ...(reply.notices !== undefined && { notices: reply.notices }),
    // [chat-log T-i R3] file_changes 记录段（seq ≤ W 升序）随 reply 透传——变更集卡不被
    // 整体替换抹掉（同 notices 范式）。
    ...(reply.fileChanges !== undefined && { fileChanges: reply.fileChanges }),
    ...(reply.prepend !== undefined && { prepend: reply.prepend }),
  }
}

/** mobile 动作通知：runtime 记录回执是本地呈现的唯一成功依据。 */
export function appendNotice(sessionId: string, text: string): Promise<ServerMessageMap['notice.append']> {
  return sendCommand('notice.append', { sessionId, kind: 'mobile-action', text })
}

/**
 * 发送消息（mock 不模拟失败，D7）。
 *
 * images 是 Cmd+V 富呈现通路的图片数据（base64，不含 data: 前缀），形状对齐
 * shared protocol message.send（protocol.ts:199 images?: Array<{data;mimeType}>）。
 * runtime rpc-client 已检查空数组（rpc-client.ts:430 images.length>0 才组 piImages），
 * 故此处 images 为 undefined 时直接不传 images 键（保持既有 payload 形态不变）。
 *
 * options.clientUuid（session-occupancy-send-closure D2）：经 message.send RPC 参数透传为
 * 投递身份（内核条目 id / 出站裸标记身份源）——[u5a 注记] 前身「runtime 拒绝时经
 * send.rejected 广播原样带回供 renderer 消歧」的消费路径已退役（内核排队取代拒绝，
 * renderer handler 已删；send.rejected 现存唯一生产路径 = bash 通道 busy 的 reserveBashSlot，
 * 见 protocol.ts message.send [u5a 注记] 与 frames 面注）。undefined 时不带键，
 * payload 形态与既有流量完全一致（归一模式对称 images）。
 */
export function send(
  sessionId: string,
  text: string,
  images?: Array<{ data: string; mimeType: string }>,
  options?: { clientUuid?: string },
): Promise<void> {
  const clientUuid = options?.clientUuid
  return sendCommand(
    'message.send',
    images
      ? { sessionId, content: text, images, ...(clientUuid !== undefined && { clientUuid }) }
      : { sessionId, content: text, ...(clientUuid !== undefined && { clientUuid }) },
  )
}

// ── delivery 域（投递所有权内核 D1/D5）────────────────────────────────────────
// renderer 统一提交/单条撤销/全量回收/断连重报的客户端封装。lane 判定在 runtime 内核
// （D1——renderer 只提交不判定）；内核排队取代拒绝（send.rejected 全链退役，D5）。
// 旧 message.send/steer/followUp 封装保留（退役归 u5 收敛——A6 测试锁 + plugin-service
// 存量调用方经 runtime 侧 message.send 内核适配器透明承接）。

/**
 * 统一提交入口（delivery.submit，D1/D7；[消息域重构] 消息身份由 runtime 签发）：
 * lane（direct/steer/queued）由 runtime 内核判定；回执携带 runtime 生成的 messageId
 *（受理确认 + 乐观气泡上屏 id）。权威状态演进经 session.delivery 状态帧，reply 仅作
 * 受理确认，不驱动 UI 状态机。
 *
 * images 形态对齐 message.send（base64，不含 data: 前缀）；undefined 时不带键。segments
 * 快照随载荷上网（runtime 受理时直写 sidecar），cancel/drain 回草稿时随全文返回。
 */
export function submitDelivery(
  sessionId: string,
  content: string,
  images?: Array<{ data: string; mimeType: string }>,
  segments?: Segment[],
  /** 投递意图（B1：timing 用户意图透传内核——'after-run' = followUp 延展；缺省 = 内核缺省 steer 语义） */
  intent?: 'interrupt-at-turn-boundary' | 'after-run',
): Promise<DeliverySubmitReply> {
  const payload = {
    sessionId,
    content,
    ...(images ? { images } : {}),
    ...(segments && segments.length > 0 ? { segments } : {}),
    ...(intent !== undefined ? { intent } : {}),
  }
  return sendCommand('delivery.submit', payload)
}

/**
 * 编辑重发（session.editAndResend RPC，edit-resend 设计）：已送达 / 无内核条目目标的
 * 「树内回退 + 重发」单 RPC（runtime EditResendOrchestrator 编排，与 delivery.edit 在途
 * 条目原位编辑是两个功能，Q3）。targetId = 被编辑 user 消息 id 原样（live messageId /
 * pi entryId 双空间，分派定位在 runtime）；content = 编辑后文本；messageId = 本次编辑
 * 的新消息 id（[消息域重构] wire 字段名 clientUuid 已收口；本地生成一个形态合规的 uuid
 * 供 wire 校验，registry submit 对合法 clientUuid 沿用为领域 id——reply.submit.messageId
 * 回传同一值；非法/缺失时 runtime 签发）。
 * reply 判别字段 edited：成功臂 submit 与 delivery.submit reply 同构；失败臂 error 复用
 * 撤回六码闭集 + content-blocked + reason 短句。segments 缺省不带键；images 不在 payload。
 */
export function editAndResend(
  sessionId: string,
  targetId: string,
  content: string,
  segments?: Segment[],
): Promise<SessionEditAndResendReply> {
  const payload = {
    sessionId,
    targetId,
    content,
    messageId: randomUuid(),
    ...(segments && segments.length > 0 ? { segments } : {}),
  }
  return sendCommand('session.editAndResend', payload)
}

/**
 * 单条撤销（delivery.cancel，V9/V10）：queued 态立即移除；投递中（在 pi 槽位）走内核
 * clear_queue 全收→标记识别→其余重投。cancelled=false = 不可撤（已 delivered 或收回失败
 * ——条目由对账器下轮兜底，调用方提示「已投递不可撤」）；撤销成功时 reply 携带全文 +
 * segments 快照（D7/ADR-0043），供文本回输入框草稿。
 */
export function cancelDelivery(sessionId: string, messageId: string): Promise<DeliveryCancelReply> {
  return sendCommand('delivery.cancel', { sessionId, messageId })
}

/** 全量回收（delivery.drain，D10/V11）：forceQuit 专用（abort 不清队列）。返回全部被回收
 *  条目（发送序，全文 + segments 快照），文本回草稿。 */
export function drainDelivery(sessionId: string): Promise<DeliveryDrainReply> {
  return sendCommand('delivery.drain', { sessionId })
}

/**
 * 断连/刷新重连后重报本地未确认条目（delivery.resync，D5）：语义收缩为「返回当前 pending
 * 投影」（[消息域重构] 对账/判重退役）；reply.deduped = 仍 pending 的条目 id（调用方据此
 * 对账本地残留），存留条目的权威状态经 session.delivery 快照帧恢复（last-value 单源）。
 */
export function resyncDelivery(sessionId: string, messageIds: string[]): Promise<DeliveryResyncReply> {
  return sendCommand('delivery.resync', { sessionId, messageIds })
}

/**
 * 条目全文取回（delivery.peek，chat-flow-consistency D6）：✎ 编辑预填的只读通道——返回
 * 活跃条目全文 + segments 快照（队列行 preview 是截断文本，禁止当全文消费），条目本身不动。
 * found=false = 条目已不在内核活跃集（已投递 / 已撤销 / runtime 重启），调用方提示后放弃
 * 本次编辑并解除锚定。
 */
export function peekDelivery(sessionId: string, messageId: string): Promise<DeliveryPeekReply> {
  return sendCommand('delivery.peek', { sessionId, messageId })
}

/**
 * 原位编辑（delivery.edit，chat-flow-consistency D6）：发送侧替换指定条目内容且排队位置
 * 保持不变（条目 id 不变）。edited=false 四值 reason（delivered / unconfirmed / cancelled /
 * not-found）见 shared DeliveryEditReply——前端处置同构：修改内容按普通新消息发出不丢，
 * 仅 toast 分型。segments 形态与 submitDelivery 一致（undefined 时不带键）。
 */
export function editDelivery(
  sessionId: string,
  messageId: string,
  content: string,
  segments?: Segment[],
): Promise<DeliveryEditReply> {
  return sendCommand(
    'delivery.edit',
    { sessionId, messageId, content, ...(segments && segments.length > 0 ? { segments } : {}) },
  )
}

// [MF-1-8 终态] `steer` / `followUp` 客户端封装已删除：u3b 把发送链收敛到 delivery.submit
// （lane/intent 判定全在 runtime 内核），协议侧 message.steer / message.follow_up 条目已随
// runtime transport 路由 + dispatcher 转发路径删除同批退役（u5a 退役条件兑现）。

/**
 * 手动触发后台压缩（C2 /compact 后台化：session.compactBackground，#6 触发语义不变、
 * 等待语义变更）——触发即回执（runtime 受理后 fire-and-forget 送达扩展后台管理器），
 * 压缩本体分钟级在 pi 进程后台执行，完成事实经 smart-context 落盘信号链（对话流分界行）
 * 与完成通知到达。压缩进行中的 session.compacting / compaction_end 生命周期推送仍由
 * interpreter 从 pi 事件编排（会话级订阅消费），本 RPC 不再同步等待压缩全程。
 *
 * 受理型回执（reply 在 ensureActive + 命令投递前即返回，分钟级压缩全程不占请求窗口）。
 */
export function compactBackground(sessionId: string, customInstructions?: string): Promise<void> {
  return sendCommand('session.compactBackground', { sessionId, customInstructions })
}

/** 中断当前回合（DEFERRED 流转，§9 G-025） */
export function abort(sessionId: string): Promise<void> {
  return sendCommand('message.abort', { sessionId })
}

/**
 * 直接执行 bash 命令（composer-bash-execute，不经 LLM turn）。
 *
 * `!`/`!!` 前缀输入的 shell 文本原样透传 pi bash RPC，结果经 message.bashStart/
 * message.bashResult 广播回对话流（不走 segment 提取 / segmentsToPrompt）。
 *
 * 返回 BashDispatchReceipt（bash 投递可靠性契约）：reply 回执携带执行状态
 * （started/settled/rejected），消费方据它判定「命令是否已执行」——不依赖推送帧是否到达。
 * 「消息未送达 runtime」的传输失败在此翻译为 rejected 回执（可证明未执行，与 runtime
 * 拒绝同构）；其余 reject（断连 rejectAll / pending 驱逐）= 已送出但回执不可达，
 * 原样抛出，消费方按「可能已执行」保守处置（防草稿恢复致命令双执行）。
 *
 * 无超时（ADR-0190）：bash 是命令执行，合法耗时可达小时级，等待由断连收尾或
 * reply 到达收终，不靠时间猜测中断。
 *
 * excludeFromContext 为 undefined 时只传 {sessionId, command}（与 send 的 images 空数组
 * 归一模式对称，避免 runtime 收到无意义的 excludeFromContext:false 键）。
 */
export async function bash(
  sessionId: string,
  command: string,
  excludeFromContext?: boolean,
): Promise<BashDispatchReceipt> {
  try {
    return await sendCommand(
      'message.bash',
      excludeFromContext !== undefined ? { sessionId, command, excludeFromContext } : { sessionId, command },
    )
  } catch (e) {
    if (isNotDeliveredError(e)) {
      // 可证明请求没离机/没抵达 runtime 处理链 → 未执行，翻译为 rejected 回执
      return { status: 'rejected', error: e.message }
    }
    throw e
  }
}

/** 取消进行中的 bash 执行（调 pi abort_bash） */
export function abortBash(sessionId: string): Promise<void> {
  return sendCommand('message.abortBash', { sessionId })
}

/**
 * [chat-log perf-batch P4] 按需拉取某块正文（思考链点开，api.md「命令」节 `body.subscribe`）。
 *
 * reply = `{ from: 0, text, closed }` 全量体；副作用 = runtime 把该连接的后续
 * `message.delta_batch` 标记为携带该块 delta（点开前只收 progress）。
 *
 * 失败（无日志 / 块不在场）不 reject：runtime 恒回 `closed: true` + 空 text，调用方按
 * 「本地已有正文」呈现——权威体在 block_end / message_end 记录里，本 RPC 只是流式期的
 * 增量入口，不是正确性前提。
 */
export async function subscribeBody(
  sessionId: string,
  key: string,
  contentIndex: number,
): Promise<{ from: 0; text: string; closed: boolean; type: 'text' | 'thinking' }> {
  return sendCommand('body.subscribe', { sessionId, key, contentIndex })
}

/**
 * 订阅指定 session 的流式消息事件，返回取消函数。
 * handler 收到分发联合形态的 ServerMessageUnion（type↔payload 配对由 ServerMessageMap 契约保证），
 * 调用方 switch on msg.type 即自动收窄 payload，无需 `as`。
 */
export function streamSubscribe(
  sessionId: string,
  handler: (msg: ServerMessageUnion) => void,
): () => void {
  // 类型边界转换（R1 type-safety S5）：events 层存储统一宽 ServerMessage（wire 入口
  // isServerMessage 检查的下游），本域出口收窄为分发联合。二者是同一 wire 形状的两种 TS
  // 表达（值域相同），type↔payload 配对由 runtime 构造侧按 ServerMessageMap 契约构造 +
  // shared 登记静态校验保证——消费端从此不再散点 as payload。
  return events.on(sessionId, (msg) => handler(msg as ServerMessageUnion))
}
