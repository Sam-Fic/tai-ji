/**
 * Session message handler for session.* and message.* message types.
 * Extracted from RuntimeServer to reduce file size.
 */
import type { WebSocket as WsType } from 'ws'
import type { ClientMessage, ClientMessageType, ServerMessage, PlanStateView, Segment, SessionSummary, SessionRevokeMessageReply, SessionEditAndResendReply, WorkflowRunEventsReply, WorkflowDagReply, SessionSurface, SessionGroup, ConfirmedEntry, Message, ServerMessageMap, ResyncReason } from '@taiji/shared'
import { MESSAGE_BLOCKED_CODE, NOTICE_APPEND_DETAILS_MAX_BYTES, NOTICE_APPEND_LOG_UNAVAILABLE, NOTICE_APPEND_TEXT_MAX_BYTES, NOTICE_APPEND_TOO_LARGE, buildNoticeFrame, isResyncReason, isMessageId } from '@taiji/shared'

/**
 * segments 快照登记（MF-1-2 / ADR-0043，delivery.submit 与 editAndResend 成功臂共用）：
 * 受理回执后按 messageId 交注册表持有，cancel 回草稿时随全文返回。[接缝 registry-rewrite]
 * segments sidecar 直写归 registry 受理面（新接口），本通道仅在注册表仍暴露 attachSegments
 * 时转发；缺席 = 直写已在受理内完成，跳过不重写。registry 未装配（最小 mock）静默跳过。
 */
function attachSegmentsIfSupported(
  registry: SessionDeliveryRegistry | undefined,
  sessionId: string,
  messageId: string,
  segments: readonly unknown[],
): void {
  if (!registry) return
  const fn = (registry as unknown as Partial<Record<'attachSegments', (sid: string, id: string, segs: readonly unknown[]) => void>>).attachSegments
  if (typeof fn !== 'function') return
  fn.call(registry, sessionId, messageId, segments)
}

/**
 * delivery.submit 载荷校验（协议范围防御，纯函数）：合法返回 null；非法返回 error
 * envelope message。sessionId/content 必填非空 + intent 词表外 fail-closed（B1：畸形
 * intent 不静默当缺省）。[消息域重构] 请求载荷不再携带 clientUuid——消息身份由
 * registry 签发，回执返回 messageId；畸形串不可能再从 wire 进入出站标记。
 */
function deliverySubmitPayloadError(
  sessionId: unknown,
  content: unknown,
  intent: unknown,
): { message: string } | null {
  if (typeof sessionId !== 'string' || sessionId === '' || typeof content !== 'string' || content === '') {
    return { message: 'delivery.submit requires non-empty sessionId and content' }
  }
  if (intent !== undefined && intent !== 'interrupt-at-turn-boundary' && intent !== 'after-run') {
    return { message: "delivery.submit intent must be 'interrupt-at-turn-boundary' | 'after-run'" }
  }
  return null
}
// 归档域错误码闭集（session-archive 设计 D5，u-rpc-wiring）：envelope code 词表成员判定
// 用（词表外 string code 不透传），值引用——不手抄字面量。
import { ARCHIVE_ERROR_CODES } from '@taiji/shared'
import { getDataDir } from '@taiji/shared/paths'
import type { ISessionService } from '../interfaces.js'
// chat-log 会话日志端口（T-b1）：transport 只经类型消费（实例由 SessionService 门面持有，
// 经 ctx.chatLog 读取）——runtime-layering §2「transport = 纯路由」；本文件的 services
// 值导入限于模块槽取值（getSessionStateQuery）与纯投影装配单点（下方 buildSessionSnapshotReply，
// §2 依赖表登记的例外）——本端口自身是类型导入。
import type { ChatLogSnapshotView, SessionChatLogPort } from '../services/ports/session-chat-log.js'
import type { HandoffService } from '../services/handoff-service.js'
import type { ImportService } from '../services/session/import-service.js'
// zcode 会话库白名单（MF-3-1 wire 帧加固）：值 import——校验在 transport 边界执行，
// allowlist 推导是 zcode 库路径知识（宿主库/隔离库同文件 SSOT；session-reader-shared-core
// U10 起唯一承载 = @zhushanwen/zcode-session-source）。
import { zcodeImportDbAllowlist } from '@zhushanwen/zcode-session-source'
// BackgroundTaskService（background-task-sidebar D3，u-runtime-rpc）：仅类型 import——
// 实例由 SessionService 构造器组装（session-service 领地），handler 经 ctx 结构读取消费方。
import type { BackgroundTaskService } from '../services/background-task/background-task-service.js'
import { toErrorMessage, isEnoent, errorCodeOf, MODEL_NOT_CONFIGURED, SESSION_NOT_FOUND, RESTORE_FAILED } from '../utils/errors.js'
import type { MessageHandlerContext } from './message-context.js'
// MessageBus（wave:runtime-wiring）：session.subscribe/unsubscribe RPC handler 用它注册订阅。
// type-only import（handler 不持有 bus 实例的创建，只调它的方法）。
import type { IMessageBus } from '../services/message-bus/message-bus.js'
// GenStatsService（composer-gen-stats u3）：session.getGenStats 恢复路径 RPC 的降级链解析
// + 快照构造（写 3 回填在 getSnapshotForSession 内部完成）。可选注入：未注入时该 case 报
// unsupported（组合根保证注入；importService 同款模式）。
import type { GenStatsService } from '../services/session/gen-stats-service.js'
// notice 记录帧构造单点（chat-log T-b2）：fork 成功反馈行等 taiji 自产提示的记录化出口。
// ArchiveService（session-archive 设计 D5，u-rpc-wiring）：归档域三 RPC + config.archives 的
// 服务核心。type-only：实例由组合根构造（deps 全量注入 delete 活跃分支原语），经
// server.setServices optional.archive 注入——与 importService 同款可选形态。
import type { ArchiveService } from '../services/archive/archive-service.js'
// 编辑重发编排终态（edit-resend 设计）：type-only——实例由 SessionService 构造器组装
// （session-service 领地），handler 经 ctx 结构读取并按 outcome 映射 reply / envelope。
import type { EditResendOutcome } from '../services/session/edit-resend-orchestrator.js'
import type { DeliverySubmitResult } from '../services/session/session-delivery-registry.js'
// 受理回执接缝读取（消息域收敛）：registry 回执 {messageId, state} 的全仓唯一兼容读取面
// （dispatcher 导出，接缝桥见彼处 SubmitReceiptView）。
// BusClient（wave:bus-core）：ws 适配为 bus 订阅者的最小契约 { readyState, send }。
// ws 库的 WebSocket 天然满足，但类型不完全一致，用 as unknown as BusClient 显式标记边界（R2）。
import type { BusClient } from '../services/message-bus/types.js'
// delivery 域（投递所有权内核 D5，u3a）：session.delivery state topic 装配 + 六 RPC。
// type-only：注册表由组合根经 server.setServices({ delivery }) 注入（与 SessionManagerHandler
// 同一实例——sessionId 单例约束），transport 不构造它。
import type { SessionDeliveryRegistry } from '../services/session/session-delivery-registry.js'
import { SessionDeliveryTopic, frameLaneOf, stripDeliveryMarkers } from './session-delivery-topic.js'
import { ModelTiersSessionMessageHandler } from './model-tiers-message-handler.js'
import { getWorkflowNextServices } from '../services/workflow-next/event-ingestion.js'
import { isWorkflowNextEngine, WORKFLOW_NEXT_CONTROL_ACTIONS, type WorkflowNextControlAction } from '../services/workflow-next/control.js'
import { submitReceiptOf } from '../services/session/message-dispatcher.js'
// 权威拉取与冷读（W2，session.getState 后端）：按会话 id 的薄查询服务。实例由
// SessionStateProjection 构造期创建并经模块槽 getSessionStateQuery 绑定（构造依赖
// pm + replicated states 全在投影内部，而投影是 Facade 私有域），transport 不构造它。
import { getSessionStateQuery, type SessionStateQuery } from '../services/session/session-state-query.js'
// 快照 reply 装配单点（纯投影，services 层 session 域持有——session.snapshot 推送与
// history/subscribe reply 共用；runtime-layering §2「transport 组装响应」消费）。
// 值导入：§2 依赖表登记的纯投影例外（无业务判定，不构造 / 不持有服务实例）。
import { buildSessionSnapshotReply } from '../services/session/session-snapshot.js'

/**
 * backgroundTask 域 WS 消费端口（background-task-sidebar D3，u-runtime-rpc）：
 * BackgroundTaskService 的 handler 消费方窄视图（Pick 收窄——kill 五分支矩阵 / mtime 轮询
 * 等内部编排不对传输层暴露）。
 */
export type BackgroundTaskRpcPort = Pick<
  BackgroundTaskService,
  'listTasks' | 'getOutputTail' | 'killTask' | 'markWatched' | 'outputWatch' | 'outputUnwatch'
>

/**
 * backgroundTask.output 的 maxBytes 请求上界（D6 #1，BG-4）：客户端声明的字节窗口超此值
 * 钳制到 1MB（readOutputTail 按窗口 Buffer.alloc，无上界可被单请求打到内存失控）。
 * 与 MAX_FILE_SIZE（file.read 1MB 截断）同量级；导出供测试断言 clamp 行为。
 */
export const OUTPUT_TAIL_MAX_REQUEST_BYTES = 1_048_576

/**
 * archive 域 WS 消费端口（session-archive 设计 D5，u-rpc-wiring）：ArchiveService 的
 * handler 消费方窄视图（Pick 收窄——在途任务表 / 自愈 / 簿记写入等编排不对传输层暴露；
 * BackgroundTaskRpcPort 同款形态）。archiveCount 的角标数据源同经本端口的 listArchiveEntries。
 */
export type ArchiveRpcPort = Pick<
  ArchiveService,
  'archive' | 'unarchive' | 'purgeArchive' | 'purgeArchiveBatch' | 'listArchiveEntries'
>

/** Interface for server methods needed by this handler */
export interface SessionHandlerContext extends MessageHandlerContext {
  /**
   * session 服务门面。交叉可选成员 = SessionService 上不在 ISessionService 接口侧的
   * 消费端口（可选属性使组合根 server.ts setServices 的 ctx 对象字面量（静态类型
   * ISessionService）经结构兼容零改动通过类型检查——运行时实例恒有该成员；缺省仅出
   * 现在测试最小 mock 中，调用侧判空走防御分支）：
   * - backgroundTasks（background-task-sidebar D3）：BackgroundTaskService 的 handler
   *   消费方窄视图，case 内判空走 background_task_unsupported 防御分支。
   * - markSessionViewed（idle pi reclamation D2 #6，u1b）：session.switch 处理器记录
   *   查看时间戳（存储在 session-service 侧 per-sid Map）。可选链静默跳过而非报错——
   *   记录是 reaper 豁免信号（u2 消费），非 switch 主流程的一部分，最小 mock 缺该
   *   成员不应让 switch 请求失败。
   * - getPlanState（plan 模式重设计 D1⑥）：SessionRecords.getPlanState 冷路径读取
   *   （session-records.ts:510，磁盘 JSONL → scanPlanStateEntries 派生）。SessionService
   *   已按 workflowAction 同款形态转发（session-service.ts getWorkflows 转发区）；可选成员
   *   形态对齐 backgroundTasks 先例，缺省仅出现在测试最小 mock 中。
   * - notifySessionActivated（plugin-header-action-modal-points AP-4/u5a relay ①）：
   *   session.switch 成功分支投递激活信号（PluginService 注册回调 → didActivate 定向投递）。
   *   可选链防御与 markSessionViewed 同款——激活投递是旁路信号，最小 mock 缺该成员不应
   *   让 switch 请求失败。
   * - revokeMessage（message-revoke 设计 §3.3 D2，U4）：session.revokeMessage 七步编排
   *   （RevokeOrchestrator）的转发侧。可选成员形态对齐 getPlanState 先例——缺省仅出现
   *   在测试最小 mock 中，case 内判空走 revoke_unsupported 防御分支。
   *   @deprecated 通道（v13.1 E 档 V-12 单向）：agent 侧撤回/编辑统一入口 =
   *   message_manage 工具（marker 通道 manage action → MessageManageService）；本 RPC
   *   保留一版供 renderer 调用，handler 不调 message_manage（不反向，避免环）。
   * - getWorkflowRunEvents / getWorkflowDag（workflow-visualization U3，设计 §3.1-4/§3.1-5）：
   *   事件流拉取与 DAG 解析两 RPC 的转发侧。可选成员形态对齐 revokeMessage 先例——
   *   缺省仅出现在测试最小 mock 中，case 内判空走 *_unsupported 防御分支。
   */
  sessionService: ISessionService & {
    readonly backgroundTasks?: BackgroundTaskRpcPort
    markSessionViewed?(sessionId: string): void
    getPlanState?(sessionId: string): Promise<PlanStateView>
    notifySessionActivated?(summary: SessionSummary): void
    revokeMessage?(sessionId: string, targetId: string): Promise<SessionRevokeMessageReply>
    /**
     * 编辑重发编排（edit-resend 设计）：session.editAndResend RPC 的转发侧（EditResendOrchestrator
     * 终态 EditResendOutcome 的映射）。可选成员形态对齐 revokeMessage 先例——缺省仅出现在测试
     * 最小 mock 中，case 内判空走 edit_resend_unsupported 防御分支。
     */
    editAndResend?(
      sessionId: string,
      targetId: string,
      content: string,
      messageId: string,
    ): Promise<EditResendOutcome>
    getWorkflowRunEvents?(sessionId: string, runId: string): Promise<WorkflowRunEventsReply>
    getWorkflowDag?(sessionId: string, runId: string): Promise<WorkflowDagReply>
    /**
     * 会话消息条数（悬停详情卡消息计数）：SessionRecords
     * 路径解析 + session-message-count 流式计数的转发侧。可选成员形态对齐 getPlanState
     * 先例——缺省仅出现在测试最小 mock 中，case 内判空走 *_unsupported 防御分支。
     */
    getMessageCount?(sessionId: string): Promise<number>
    /**
     * session.list 通用查询（W4b，设计 §3.3.1）：按 surface / mainSessionId 派生分组列表
     * （btw 线进通用列表的读取入口）。可选成员形态对齐 getPlanState 先例——实现在
     * SessionService（session-list-query.ts），ISessionService 接口声明在 runtime
     * interfaces.ts（跨单元单文件序列，本处按既有 optional 成员形态登记，缺省仅出现在
     * 测试最小 mock 中，case 内判空走 session_list_unsupported 防御分支）。
     */
    listSessions?(query: { surface?: SessionSurface; mainSessionId?: string }): SessionGroup[]
    /**
     * chat-log 会话日志端口（T-b1，docs/chat-log/api.md）：快照切源 / 记录回放 /
     * session.logDump 导出的转发侧。可选成员形态对齐 listSessions 先例——缺省仅出现在
     * 测试最小 mock 中，此时 chat-log 字段按「无尾读状态」降级（subscribe 空确认、
     * logDump 空记录）。
     */
    readonly chatLog?: SessionChatLogPort
    getPiEntries?(sessionId: string, since?: string): Promise<{ entries: unknown[]; leafId: string | null } | undefined>
    /**
     * [prune A1-3] 会话在场判定（内存 lifecycle 注册表 + 磁盘扫描兜底）：session.history /
     * session.logDump 入口先判存在再取尾读状态——未知 / 已销毁 id 直接错误回执，不在注册表
     * 留下永不 dispose 的 reader。可选成员（组合根实装 SessionService.sessionExists；缺省仅
     * 出现在测试最小 mock，此时不做存在性拦截，对齐 chatLog 可选成员惯例）。
     */
    sessionExists?(sessionId: string): boolean
  }
  /** fast-handoff 编排层（session.handoff 路由用）。可选：未注入时该 case 报 unsupported。 */
  handoffService?: HandoffService
  /**
   * 导入 pi 会话服务（import-session D5/U2）：session.importCandidates / session.import 用。
   * 可选：未注入时该 case 报 unsupported（组合根保证注入；case 分发由 u3-rpc-wiring 落地）。
   */
  importService?: ImportService
  /**
   * MessageBus 单例（wave:runtime-wiring）：session.subscribe/unsubscribe RPC 用它注册/取消订阅。
   * 可选：未注入时 subscribe/unsubscribe case 报 unsupported（组合根保证注入）。
   */
  messageBus?: IMessageBus
  /**
   * chat-log 会话日志端口（T-b1，docs/chat-log/api.md）：快照切源 / 记录回放 / logDump
   * 导出的消费侧。可选成员（与 backgroundTasks / getPlanState 同族）——组合根保证注入，
   * 缺省仅出现在测试最小 mock 中，此时全部 chat-log 字段按「无日志」降级
   * （subscribe 空确认、logDump 空记录）。
   */
  chatLog?: SessionChatLogPort
  /**
   * 生成指标服务（composer-gen-stats u3）：session.getGenStats 恢复路径 RPC 用。
   * 可选：未注入时该 case 报 unsupported（组合根保证注入）。
   */
  genStatsService?: GenStatsService
  /**
   * 投递所有权内核注册表（投递所有权内核 D5，u3a）：delivery.* 六 RPC 与 session.delivery
   * state topic（帧装配数据源）共用。组合根经 server.setServices({ delivery }) 注入
   * （与 SessionManagerHandler 同一实例——registry 的 sessionId 单例约束）。
   * 可选：未注入时 delivery.* 报 delivery_unsupported 防御分支（组合根保证注入；
   * 缺省仅出现在测试最小 mock 中，对齐 backgroundTasks 惯例）。
   */
  deliveryRegistry?: SessionDeliveryRegistry
  /**
   * 归档服务核心（session-archive 设计 D5，u-rpc-wiring）：session.archive / unarchive /
   * purgeArchive 三 RPC + config.archives 列表拉取 + config.sessions 响应的 archiveCount
   * 角标数据源。可选：未注入时四 case 报 archive_unsupported 防御分支（组合根保证注入；
   * 缺省仅出现在测试最小 mock 中，对齐 backgroundTasks / importService 惯例）。
   */
  archiveService?: ArchiveRpcPort
  nextPushId(): string
  /** [E 程序 G2] 单会话摘要 upsert（create/restore/fork/rename/setProject/import 边沿；
   * publisher diff 无变化零帧）。 */
  notifySessionChanged(sessionId: string): void
  /** [E 程序 G2] 单会话移除帧（delete 边沿；reason 封闭枚举 = wire SSOT）。 */
  notifySessionRemoved(sessionId: string, reason: 'deleted' | 'deleteByCwd' | 'archived' | 'purged', archiveCount?: number): void
  /** [E 程序 G2] 批量移除帧（deleteByCwd 边沿，按 result.deleted 清单）。 */
  notifySessionsRemoved(sessionIds: readonly string[], reason: 'deleted' | 'deleteByCwd' | 'archived' | 'purged'): void
  /** 广播一条 ServerMessage 给所有连接（FR-12：fork 后广播 session.forkNotice）。 */
  broadcast(msg: ServerMessage): void
  /** 摘除 session 挂起 UI 请求并广播失效帧（P2-2 失效链；server.invalidatePendingUiRequests 薄委托） */
  invalidatePendingUiRequests(sessionId: string, reason: string): void
  /**
   * 挂起 UI 请求 requestId 只读集合（fix-mobile-ask-user）：session.subscribe 回放窗口按挂起表
   * 判定 extension.dialog 帧去留的数据源——作答只摘 ExtensionTimeoutManager 挂起单表、不发
   * 「已作答」帧，ring 历史请求帧原样重发会让已作答卡片复弹（单一事实源 = 挂起单表）。
   * 薄委托 server 侧 getPendingRequests 只读快照派生 id 集（非破坏性）。可选成员（对齐
   * backgroundTasks / chatLog 惯例——组合根保证注入；缺省仅出现在测试最小 mock 中，此时
   * 回放视挂起集为空：无登记即无证据挂起，dialog 帧不回放）。
   */
  extensionPendingRequestIds?(sessionId: string): ReadonlySet<string>
}

/** 共享空集（回放 dialog 过滤的缺省挂起集——ctx 未注入查询时零分配）。 */
const EMPTY_PENDING_DIALOG_IDS: ReadonlySet<string> = new Set<string>()

/**
 * session/message case 路由表类型：每个消息 type 映射到对应 case 处理器，msg 参数按
 * key 窄化（Extract 收窄与 switch narrowing 行为一致——见 shared protocol.ts 的
 * ClientMessage 派生注释）。表驱动取代原 ~40 分支 switch：主函数只留「查表 + 命中调用」，
 * 每个 case 体是独立私有 helper（行为保持提取，复杂度债务偿还 W1）。
 */
type SessionCaseRoutes = {
  [K in ClientMessageType]?: (msg: Extract<ClientMessage, { type: K }>, ws: WsType) => Promise<void>
}

const CHAT_FACT_FRAME_TYPES: ReadonlySet<string> = new Set([
  'message.message_start',
  'message.message_end',
  'message.block_end',
  'message.tool_call_start',
  'message.tool_call_end',
  'message.tool_call_update',
  'message.notice',
  'message.turn_complete',
  'message.file_changes',
  'message.changeSetInvalidated',
  'message.bashStart',
  'message.bashAborted',
  'message.delta_batch',
  'message.text_delta',
  'message.thinking_delta',
  'message.thinking_start',
  'message.thinking_end',
  'message.entry_appended',
])

/**
 * 重同步诊断记录（chat-log T-b1，api.md「配置」节「重同步诊断记录」行：恒开、无开关）。
 *
 * 每个重同步入口（session.history / session.subscribe 回复）一条 info 级结构化日志：
 * callsite + reason（T-c：触发路径，请求体可选字段，缺省归一 'unspecified'）+ sessionId +
 * watermark / pathVersion / leafEntryId + 确认数 / notice 数 / 消息数 / 在飞计数 / gap。
 * 不记正文与图片（同一行内恒无 message 体）。
 *
 * 出口 = console.info：infra/logger 的 console monkey-patch 把它 tee 到同一份落盘日志
 * （同文件 / 同级别 / 同轮转），transport 层因此不 value import infra（runtime-layering §2）。
 */
function logChatLogResync(
  callsite: 'session.history' | 'session.subscribe',
  facts: {
    reason: ResyncReason
    sessionId: string
    watermark: number
    pathVersion?: { instance: string; n: number }
    leafEntryId?: string | null
    windowStartOrdinal?: number
    inflight: number
    inflightBlocks: number
    inflightTools: number
    messages?: number
    confirms?: number
    pending?: number
    notices?: number
    fileChanges?: number
    gap?: boolean
    prepend?: boolean
    light?: boolean
  },
): void {
  console.info(`[chat-log] resync ${callsite}`, facts)
}

type BusSubscribeResult = { snapshot: ServerMessage[]; stateSnapshot: ServerMessage[]; lastSeq: number }

/**
 * subscribe 窗口过滤（fromSeq 增量 + 文件日志 entries 段）。
 *
 * ES2/gap 检测：fromSeq 早于 ring 最旧 seq → 旧消息已被淘汰，本次存在缺口。
 * [W06 审查] 判定偏保守（宁可误报不漏报）：state 消息分配 seq 但不入 ring，
 * fromSeq 与 ring 最旧 seq 之间若只隔了 state 消息（stream 未淘汰），也会判
 * gap=true——代价是多一次全量回放，由订阅端幂等 dispatch 兜底，无正确性影响。
 */
function subscribedWindow(
  initial: BusSubscribeResult['snapshot'],
  fromSeq: number | undefined,
  cut: ChatLogSnapshotView | undefined,
  fromOrdinal: number | undefined,
  chatLog: SessionChatLogPort | undefined,
  sessionId: string,
  pendingDialogIds: ReadonlySet<string>,
): { snapshot: ServerMessage[]; gap: boolean; entries: ConfirmedEntry[] } {
  let gap = false
  let snapshot = initial
  if (fromSeq !== undefined) {
    const oldestSeq = snapshot[0]?.seq ?? 0
    if (fromSeq < oldestSeq) {
      gap = true
    } else {
      // 增量模式：过滤掉 seq <= fromSeq 的（已处理过的），只返 seq > fromSeq 的。
      // state 消息不在 ring 内，其增量覆盖由 stateSnapshot（last-value）保证。
      snapshot = snapshot.filter(m => (m.seq ?? 0) > fromSeq)
    }
  }
  // [fix-mobile-ask-user] extension.dialog 请求帧回放过滤（单一事实源 = 挂起单表）：
  // 作答只摘挂起表（handleExtensionUiResponse → removeRequest）、不发「已作答」帧，ring 中的
  // 请求帧永不清除——重载（无 fromSeq 全量回放）/ 增量回放原样重发已作答帧，经 core 回放
  // 管线（route-inbound crossSession + companion-bridge 无条件 ingest）→ 已作答卡片复弹；
  // 唯一纠偏通道 getPendingRequests 快照对账只在 connected/切会话边沿单次触发，与回放存在
  // 时序竞争。回放窗口按当前挂起表判定：requestId 不在挂起集的 dialog 帧剔除（payload 缺
  // requestId 的畸形帧同此判——无登记即无证据挂起）——与 seq 无关，fromSeq 增量/全量两模式
  // 同样适用；活帧不受影响（publish 前已 registerRequest 登记，live 通路不经本函数）。
  // 挂起集由调用方传入（纯函数，可测）。
  snapshot = snapshot.filter((m) => {
    if (m.type !== 'extension.dialog') return true
    const requestId = (m.payload as { requestId?: unknown } | undefined)?.requestId
    return typeof requestId === 'string' && pendingDialogIds.has(requestId)
  })
  if (cut === undefined) return { snapshot, gap, entries: [] }
  snapshot = snapshot.filter((message) => !CHAT_FACT_FRAME_TYPES.has(message.type))
  const windowStart = cut.windowStartOrdinal ?? 0
  const effectiveFrom = fromOrdinal ?? windowStart - 1
  if (fromOrdinal !== undefined && fromOrdinal < windowStart) gap = true
  const entries = gap ? [] : chatLog?.entriesSince?.(sessionId, effectiveFrom) ?? []
  return { snapshot, gap, entries }
}

function subscribeDiagnostics(
  sessionId: string,
  reason: ResyncReason,
  cut: ChatLogSnapshotView | undefined,
  entries: readonly ConfirmedEntry[],
  gap: boolean,
): Parameters<typeof logChatLogResync>[1] {
  return {
    reason,
    sessionId,
    watermark: cut?.watermark ?? 0,
    pathVersion: cut?.pathVersion,
    leafEntryId: cut?.leafEntryId,
    windowStartOrdinal: cut?.windowStartOrdinal,
    confirms: entries.length,
    pending: cut?.pending?.length ?? 0,
    notices: cut?.notices.length ?? 0,
    fileChanges: cut?.fileChanges.length ?? 0,
    inflight: (cut?.inflight.blocks.length ?? 0) + (cut?.inflight.tools.length ?? 0),
    inflightBlocks: cut?.inflight.blocks.length ?? 0,
    inflightTools: cut?.inflight.tools.length ?? 0,
    ...(gap ? { gap: true } : {}),
  }
}

function subscribeReplyPayload(
  sessionId: string,
  result: BusSubscribeResult,
  cut: ChatLogSnapshotView | undefined,
  window: { snapshot: ServerMessage[]; gap: boolean; entries: ConfirmedEntry[] },
): ServerMessageMap['session.subscribe'] {
  const base = {
    snapshot: window.snapshot,
    stateSnapshot: result.stateSnapshot,
    lastSeq: result.lastSeq,
    gap: window.gap,
    entries: window.entries,
  }
  if (cut === undefined) {
    return {
      ...base,
      watermark: 0,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
      pending: [],
      notices: [],
      fileChanges: [],
    }
  }
  return {
    ...base,
    ...buildSessionSnapshotReply(sessionId, cut),
    watermark: cut.watermark ?? 0,
    pathVersion: cut.pathVersion,
    leafEntryId: cut.leafEntryId,
    windowStartOrdinal: cut.windowStartOrdinal,
    inflight: cut.inflight,
    pending: cut.pending ?? [],
    notices: cut.notices,
    noticeDiagnostics: cut.noticeDiagnostics,
    fileChanges: cut.fileChanges,
  }
}

// 重同步诊断记录（docs/chat-log-filelog/api.md「配置」节：恒开、不记正文）：
// callsite + sid + W/leaf + 消息数与在飞计数。
function historySnapshotDiagnostics(
  sessionId: string,
  reason: ResyncReason,
  cut: ChatLogSnapshotView,
): Parameters<typeof logChatLogResync>[1] {
  return {
    reason,
    sessionId,
    watermark: cut.watermark,
    pathVersion: cut.pathVersion,
    leafEntryId: cut.leafEntryId,
    windowStartOrdinal: cut.windowStartOrdinal,
    messages: cut.messages.length,
    confirms: cut.watermark + 1,
    pending: cut.pending?.length ?? 0,
    inflight: cut.inflight.blocks.length + cut.inflight.tools.length,
    inflightBlocks: cut.inflight.blocks.length,
    inflightTools: cut.inflight.tools.length,
    notices: cut.notices.length,
    fileChanges: cut.fileChanges.length,
  }
}

function applyHistoryOrdinals(
  messages: Message[],
  ordinalByEntryId: ReadonlyMap<string, number> | undefined,
): Message[] {
  if (ordinalByEntryId === undefined) return messages
  return messages.map((message) => {
    const ordinal = message.piEntryId === undefined ? undefined : ordinalByEntryId.get(message.piEntryId)
    return ordinal === undefined ? message : { ...message, ordinal }
  })
}

function historyWindowStart(messages: readonly Message[]): number {
  return messages.reduce<number | undefined>((minimum, message) =>
    message.ordinal !== undefined && (minimum === undefined || message.ordinal < minimum) ? message.ordinal : minimum, undefined) ?? 0
}

function historyFallbackDiagnostics(
  sessionId: string,
  reason: ResyncReason,
  watermark: number,
  pathVersion: { instance: string; n: number } | undefined,
  messages: readonly Message[],
  chatLog: SessionChatLogPort | undefined,
  cursor: string | undefined,
): Parameters<typeof logChatLogResync>[1] {
  return {
    reason,
    sessionId,
    watermark,
    pathVersion,
    leafEntryId: null,
    messages: messages.length,
    confirms: chatLog === undefined ? messages.length : watermark + 1,
    inflight: 0,
    inflightBlocks: 0,
    inflightTools: 0,
    notices: 0,
    fileChanges: 0,
    ...(cursor !== undefined ? { prepend: true } : {}),
  }
}

type NoticeAppendValidation =
  | { code: 'invalid_payload' | typeof NOTICE_APPEND_TOO_LARGE; message: string }
  | undefined

function noticeAppendValidationError(kind: string, text: unknown, details: unknown): NoticeAppendValidation {
  if (kind !== 'mobile-action') {
    return { code: 'invalid_payload', message: 'notice.append only accepts kind "mobile-action"' }
  }
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > NOTICE_APPEND_TEXT_MAX_BYTES) {
    return { code: NOTICE_APPEND_TOO_LARGE, message: `notice.append text exceeds ${NOTICE_APPEND_TEXT_MAX_BYTES} bytes` }
  }
  if (details === undefined) return undefined
  let detailsBytes: number
  try {
    detailsBytes = Buffer.byteLength(JSON.stringify(details), 'utf8')
  } catch {
    return { code: 'invalid_payload', message: 'notice.append details must be JSON-serializable' }
  }
  if (detailsBytes > NOTICE_APPEND_DETAILS_MAX_BYTES) {
    return { code: NOTICE_APPEND_TOO_LARGE, message: `notice.append details exceed ${NOTICE_APPEND_DETAILS_MAX_BYTES} bytes` }
  }
  return undefined
}

/**
 * 请求体 reason → 诊断日志 reason（chat-log T-c）：值域成员原样落，词表外 / 缺省归一
 * 'unspecified'——调用点不标注是合法形态（存量调用方），标注错值不拒帧（传输层不做语义裁决）。
 */
function resyncReasonOf(value: unknown): ResyncReason {
  return isResyncReason(value) ? value : 'unspecified'
}

/**
 * [prune RV-14] 故障回执三段形态（现象 + 原因 + 下一步可操作动作，card-05 判据）：
 * session_log_unreadable 的文案单列助手——history / subscribe / logDump 三入口共用同一文案。
 */
function sessionLogUnreadableMessage(reason: string): string {
  return `session log read failed: ${reason}. Next steps: check the session log's file permissions and mount state, remove any non-regular file placeholder (fifo / device / directory) occupying the session path, then retry` // PRUNE4-RV14-ACTIONABLE-RECEIPT
}

/** [prune RV-14] session_not_found 同口径补可操作动作（原文案无恢复指引）。 */
function sessionNotFoundMessage(sessionId: string): string {
  return `session ${sessionId} does not exist in this runtime. Next steps: refresh the session list and retry; sessions deleted from disk cannot be reopened in this runtime` // PRUNE4-RV14-ACTIONABLE-RECEIPT
}

export class SessionMessageHandler {
  /**
   * session.delivery 帧发布器（D5/D7）：per-session 内核 onChange 订阅 + 全量快照发布。
   * 依赖经 ctx 按调用时刻读取（bus 由 setMessageBus 注入、registry 由 setServices 注入，
   * 均可能晚于本 handler 构造）。
   */
  private readonly deliveryTopic: SessionDeliveryTopic
  /** 档位域子 handler（model-tiers，session 覆盖表三 case；构造期装配消费同一 ctx）。 */
  private readonly modelTiersHandler: ModelTiersSessionMessageHandler

  constructor(private ctx: SessionHandlerContext) {
    this.deliveryTopic = new SessionDeliveryTopic({
      getRegistry: () => this.ctx.deliveryRegistry,
      getBus: () => this.ctx.messageBus,
      nextPushId: () => this.ctx.nextPushId(),
    })
    this.modelTiersHandler = new ModelTiersSessionMessageHandler(ctx)
  }

  /**
   * 解绑某 session 的 session.delivery 订阅（session 销毁清理，由 server 的
   * onSessionDestroyed 汇聚点调用——覆盖主动删 / 进程退出 / restore 清场全部路径，
   * 与 extension timeout 清理同挂点）。幂等；内核条目清理由 registry.dispose 负责。
   */
  releaseDeliveryTopic(sessionId: string): void {
    this.deliveryTopic.release(sessionId)
  }

  /**
   * case 路由表：key 集合与原 switch case 一一对应。未知 type 查表落空即返回
   * （不发任何消息，同原 switch 无 default 的落空行为）。
   */
  private readonly routes: SessionCaseRoutes = {
    'session.create': (msg, ws) => this.handleSessionCreate(msg, ws),
    // 派发模型档位域（model-tiers）：session 覆盖表三 RPC，广播走 ctx.messageBus.publish
    //（带 sid 帧，model-tiers-message-handler.ts 头注释）。
    'session.getModelTiers': (msg, ws) => this.modelTiersHandler.handle(msg, ws),
    'session.setModelTiers': (msg, ws) => this.modelTiersHandler.handle(msg, ws),
    'session.clearModelTiers': (msg, ws) => this.modelTiersHandler.handle(msg, ws),
    'session.restore': (msg, ws) => this.handleSessionRestore(msg, ws),
    'session.forceQuit': (msg, ws) => this.handleSessionForceQuit(msg, ws),
    'session.fork': (msg, ws) => this.handleSessionFork(msg, ws),
    'session.handoff': (msg, ws) => this.handleSessionHandoff(msg, ws),
    'session.abortHandoff': (msg, ws) => this.handleSessionAbortHandoff(msg, ws),
    'session.delete': (msg, ws) => this.handleSessionDelete(msg, ws),
    'session.deleteByCwd': (msg, ws) => this.handleSessionDeleteByCwd(msg, ws),
    'config.sessions': (msg, ws) => this.handleConfigSessions(msg, ws),
    'session.switch': (msg, ws) => this.handleSessionSwitch(msg, ws),
    'session.history': (msg, ws) => this.handleSessionHistory(msg, ws),
    // chat-log T-b1 验收 / 诊断 RPC：只读导出会话日志有序段（reply 同名）。
    'session.logDump': (msg, ws) => this.handleSessionLogDump(msg, ws),
    // chat-log T-b2：客户端发起的对话流提示行（mobile 壳 appendActionNotice 六类动作通知）
    // → runtime 产 notice 记录并发布（reply 携带分配的 key）。
    'notice.append': (msg, ws) => this.handleNoticeAppend(msg, ws),
    // chat-log perf-batch（P4）：思考链按需拉正文——reply 为 from:0 全量体，并把该连接的
    // 后续 message.delta_batch 标记为携带该块 delta（出站过滤，见 bus.subscribeBody）。
    'body.subscribe': (msg, ws) => this.handleBodySubscribe(msg, ws),
    'session.getSubagents': (msg, ws) => this.handleSessionGetSubagents(msg, ws),
    'session.getPlanState': (msg, ws) => this.handleSessionGetPlanState(msg, ws),
    'session.abortPlan': (msg, ws) => this.handleSessionAbortPlan(msg, ws),
    'session.getSubagentHistory': (msg, ws) => this.handleSessionGetSubagentHistory(msg, ws),
    'session.getSubagentStreamState': (msg, ws) => this.handleSessionGetSubagentStreamState(msg, ws),
    'session.getSubagentEngineConfig': (msg, ws) => this.handleSessionGetSubagentEngineConfig(msg, ws),
    'session.setSubagentDefaultEngine': (msg, ws) => this.handleSessionSetSubagentDefaultEngine(msg, ws),
    'session.setSubagentEngineDefaultModel': (msg, ws) => this.handleSessionSetSubagentEngineDefaultModel(msg, ws),
    'session.getWorkflows': (msg, ws) => this.handleSessionGetWorkflows(msg, ws),
    'session.getWorkflowRunEvents': (msg, ws) => this.handleSessionGetWorkflowRunEvents(msg, ws),
    'session.getWorkflowDag': (msg, ws) => this.handleSessionGetWorkflowDag(msg, ws),
    'session.workflowAction': (msg, ws) => this.handleSessionWorkflowAction(msg, ws),
    'session.workflowNextList': (msg, ws) => this.handleSessionWorkflowNextList(msg, ws),
    'session.workflowNextEvents': (msg, ws) => this.handleSessionWorkflowNextEvents(msg, ws),
    'session.subagentAction': (msg, ws) => this.handleSessionSubagentAction(msg, ws),
    'session.writeImage': (msg, ws) => this.handleSessionWriteImage(msg, ws),
    'session.migrateImage': (msg, ws) => this.handleSessionMigrateImage(msg, ws),
    'session.removeAttachment': (msg, ws) => this.handleSessionRemoveAttachment(msg, ws),
    'session.subscribe': (msg, ws) => this.handleSessionSubscribe(msg, ws),
    // chat-log T-b1：消费方回水位（无 reply；出站合并消费归 perf-batch 枝）。
    'client.ack': (msg, ws) => this.handleClientAck(msg, ws),
    'session.unsubscribe': (msg, ws) => this.handleSessionUnsubscribe(msg, ws),
    'session.getTraceEntries': (msg, ws) => this.handleSessionGetTraceEntries(msg, ws),
    'session.fetchCurrentSystemPrompt': (msg, ws) => this.handleSessionFetchCurrentSystemPrompt(msg, ws),
    'session.getCommands': (msg, ws) => this.handleSessionGetCommands(msg, ws),
    'session.getContext': (msg, ws) => this.handleSessionGetContext(msg, ws),
    // 悬停详情卡消息计数（通道 2）：按需拉取（悬停时拉即最新，拉为主、推补充第一原则，无订阅）。
    'session.getMessageCount': (msg, ws) => this.handleSessionGetMessageCount(msg, ws),
    // 权威拉取与冷读（W2）：活/冷会话同一入口读 modelId / thinkingLevel，不 spawn pi 进程。
    'session.getState': (msg, ws) => this.handleSessionGetState(msg, ws),
    // 通用查询（W4b，设计 §3.3.1）：按 surface / mainSessionId 拉分组列表——btw 线进通用
    // 列表（取代 renderer 侧 btw.list）+ 全局/新任务搜索的 sidebar 口径迁移同吃本消息。
    'session.list': (msg, ws) => this.handleSessionList(msg, ws),
    'session.getGenStats': (msg, ws) => this.handleSessionGetGenStats(msg, ws),
    'session.rename': (msg, ws) => this.handleSessionRename(msg, ws),
    'session.setProject': (msg, ws) => this.handleSessionSetProject(msg, ws),
    'session.importCandidates': (msg, ws) => this.handleSessionImportCandidates(msg, ws),
    'session.import': (msg, ws) => this.handleSessionImport(msg, ws),
    // 消息撤回（message-revoke 设计 §3.3 D2，U4）：已送达消息的 session 树内回退。
    // reply 与 request 同名（payload 消费型），领域回执（revoked/error 六码，D8 SSOT）
    // 不走 error envelope——六码是设计内回执非传输错误。
    'session.revokeMessage': (msg, ws) => this.handleSessionRevokeMessage(msg, ws),
    // 编辑重发（edit-resend 设计）：树内回退 + 复核 + 经投递内核投递编辑后文本的单 RPC。
    // reply 与 request 同名（payload 消费型），领域回执（edited/error 六码）不走 error
    // envelope；hook 否决 / 内核未接线走 envelope（message_blocked / delivery_unsupported，
    // 与 delivery.submit 同码）。
    'session.editAndResend': (msg, ws) => this.handleSessionEditAndResend(msg, ws),
    'session.archive': (msg, ws) => this.handleSessionArchive(msg, ws),
    'session.unarchive': (msg, ws) => this.handleSessionUnarchive(msg, ws),
    'session.purgeArchive': (msg, ws) => this.handleSessionPurgeArchive(msg, ws),
    'session.purgeArchiveBatch': (msg, ws) => this.handleSessionPurgeArchiveBatch(msg, ws),
    'config.archives': (msg, ws) => this.handleConfigArchives(msg, ws),
    'message.send': (msg, ws) => this.handleMessageSend(msg, ws),
    'message.abort': (msg, ws) => this.handleMessageAbort(msg, ws),
    'message.bash': (msg, ws) => this.handleMessageBash(msg, ws),
    'message.abortBash': (msg, ws) => this.handleMessageAbortBash(msg, ws),
    // delivery 域（投递所有权内核 D5，u3a；D6 扩 peek/edit）：六 RPC（reply 与 request 同名，payload 消费型）。
    'delivery.submit': (msg, ws) => this.handleDeliverySubmit(msg, ws),
    'delivery.cancel': (msg, ws) => this.handleDeliveryCancel(msg, ws),
    'delivery.drain': (msg, ws) => this.handleDeliveryDrain(msg, ws),
    'delivery.resync': (msg, ws) => this.handleDeliveryResync(msg, ws),
    'delivery.peek': (msg, ws) => this.handleDeliveryPeek(msg, ws),
    'delivery.edit': (msg, ws) => this.handleDeliveryEdit(msg, ws),
    // backgroundTask 域（background-task-sidebar D3，u-runtime-rpc）：后台命令拉取/详情/终止 3 RPC
    // + realtime-file-refresh E12 输出观测订阅 2 RPC（outputWatch / outputUnwatch）。
    // 变更广播不经此处（SessionService 组装的 onTasksChanged → bus.publish 单向推送）。
    'backgroundTask.list': (msg, ws) => this.handleBackgroundTaskList(msg, ws),
    'backgroundTask.output': (msg, ws) => this.handleBackgroundTaskOutput(msg, ws),
    'backgroundTask.kill': (msg, ws) => this.handleBackgroundTaskKill(msg, ws),
    'backgroundTask.outputWatch': (msg, ws) => this.handleBackgroundTaskOutputWatch(msg, ws),
    'backgroundTask.outputUnwatch': (msg, ws) => this.handleBackgroundTaskOutputUnwatch(msg, ws),
  }

  /**
   * D1: 本 handler 认领的 ClientMessageType 清单——派生自 routes 表（S1 收敛：单一事实源，
   * 「只改 handles 漏改 routes」的漂移类结构性消灭，RT-1#6 运行时检查随之退为纯防御）。
   * 不含 session.compactBackground：它由 server 路由表直接接 handleSessionCompactBackground
   * （不经本表分发，旧 session.compact 同款排除），且 server 装配期 b26-F2 撞键 fail-fast
   * 会把双登记拦死——与退役前手写清单的排除理由一致。
   * 声明必须位于 routes 之后（字段初始化按声明序执行，派生读 this.routes）。
   */
  readonly handles: ClientMessageType[] = Object.keys(this.routes) as ClientMessageType[]

  async handleSessionMessage(msg: ClientMessage, ws: WsType): Promise<void> {
    const handler = this.routes[msg.type]
    // RT-1#6：落空不再静默 return——handles 清单与内部 routes 表漂移（漏登记）时，
    // 前端 pending Promise 只能等到泛化超时。显式 error 信封 + error 日志双显形。
    if (!handler) {
      console.error(`[session-handler] no case handler for type "${msg.type}" — handles/routes 表漂移？`)
      const rawSessionId = (msg.payload as { sessionId?: unknown } | undefined)?.sessionId
      return this.ctx.sendError(
        ws,
        'handler_not_registered',
        `No case handler registered for message type: ${msg.type}`,
        msg.id,
        typeof rawSessionId === 'string' && rawSessionId ? { sessionId: rawSessionId } : undefined,
      )
    }
    // 路由表 key 与 msg.type 字面量同源（上方 routes 逐 key 登记），查表命中即类型匹配；
    // TS 无法静态关联索引访问与 key（correlated types，microsoft/TypeScript#30581），
    // `as never` 是该不变式下的类型层收尾，运行时分发行为与原 switch 完全一致。
    await handler(msg as never, ws)
  }

  // ── 失败收尾 / 可选服务检查（S3 收敛：catch 尾三连与判空样板单一实现）──

  /**
   * 请求级失败统一收尾（D10/P0-B）：toErrorMessage 归一 + console.error 留痕 + error envelope。
   * envelope 四元组（code/message/id/details）与收敛前各 case 逐字节一致；message 覆写槽供
   * 需拼恢复指引的 case 使用（留痕恒记原始 errMsg，与收敛前日志一致）。
   * import 域的「code 透传变体」不入本 helper：其日志嵌 resolved code（errorCodeOf 求值先于
   * sendError），两段式日志形状不同，保留内联。
   */
  private reportFailure(
    ws: WsType,
    msgId: string | undefined,
    code: string,
    e: unknown,
    opts: { scope: string; sessionId?: string; message?: string },
  ): void {
    const errMsg = toErrorMessage(e)
    console.error(`[runtime] ${opts.scope} failed:`, errMsg)
    return this.ctx.sendError(ws, code, opts.message ?? errMsg, msgId, opts.sessionId !== undefined ? { sessionId: opts.sessionId } : undefined)
  }

  /**
   * delivery 域可选注册表检查（六 RPC 共用）：缺省时回 delivery_unsupported error envelope
   * 并返回 undefined（调用方早退）；命中返回注册表实例。
   */
  private requireDeliveryRegistry(ws: WsType, msg: { id?: string }, sessionId: string): SessionDeliveryRegistry | undefined {
    const registry = this.ctx.deliveryRegistry
    if (!registry) {
      this.ctx.sendError(ws, 'delivery_unsupported', 'delivery registry not available', msg.id, { sessionId })
      return undefined
    }
    return registry
  }

  /**
   * backgroundTask 域可选端口检查（三 RPC 共用）：缺省时回 background_task_unsupported
   * error envelope 并返回 undefined（调用方早退）；命中返回服务消费方窄视图。
   */
  private requireBackgroundTasks(ws: WsType, msg: { id?: string }, sessionId: string): BackgroundTaskRpcPort | undefined {
    const port = this.ctx.sessionService.backgroundTasks
    if (!port) {
      this.ctx.sendError(ws, 'background_task_unsupported', 'background task service not available', msg.id, { sessionId })
      return undefined
    }
    return port
  }

  /**
   * archive 域可选服务检查（四 RPC 共用）：缺省时回 archive_unsupported error envelope
   * 并返回 undefined（调用方早退）；命中返回服务消费方窄视图。
   */
  private requireArchiveService(ws: WsType, msg: { id?: string }, sessionId?: string): ArchiveRpcPort | undefined {
    const port = this.ctx.archiveService
    if (!port) {
      this.ctx.sendError(ws, 'archive_unsupported', 'archive service not available', msg.id, sessionId !== undefined ? { sessionId } : undefined)
      return undefined
    }
    return port
  }

  // ── case handlers（原 switch case 体逐一提取；语句与注释原样保留，行为保持）──

  private async handleSessionCreate(msg: Extract<ClientMessage, { type: 'session.create' }>, ws: WsType): Promise<void> {
    // B3：透传 modelOverride / thinkingOverride（Landing Chip 覆盖值，设计文档 §5.2）。
    // 优先级：Landing Chip override > preset.modelOverride/thinkingLevel > 全局默认。
    // 覆盖值必须在 transport 层透传——丢弃即 Landing Chip 选型不生效。
    // projectId：D14 语义修正（2026-08-04），创建时归属当前 activeProject（空 = 默认项目兜底）。
    // 错误路径直通 server 中央 catch（S2 收敛）：create payload 无 sessionId 字段，中央
    // code 透传（含 MODEL_NOT_CONFIGURED L4 差异化引导）产出的信封与原 per-case 特判逐字节一致。
    const session = await this.ctx.sessionService.create(msg.payload.cwd, msg.payload.label, {
      // W5 hidden 字段退场：协议字段 session.create.hidden 与 SessionCreateOptions.hidden
      // 已删（协议收缩，已核实无生产调用方），内部 options 无 hidden 透传位。
      presetId: msg.payload.presetId,
      projectId: msg.payload.projectId,
      modelOverride: msg.payload.modelOverride,
      thinkingOverride: msg.payload.thinkingOverride,
      // 发现 B（create 幂等化）：clientUuid 幂等键透传 session-lifecycle 去重层
      // （同 uuid 重试返回已建 session）。缺省 undefined = 旧行为（逐次独立创建）。
      clientUuid: msg.payload.clientUuid,
    })
    this.ctx.reply(ws, msg.id, 'session.created', { session })
    // [E 程序触发点 #1] create 后单会话 upsert（旧整表广播已收敛到 publisher [过渡] 通道）。
    this.ctx.notifySessionChanged(session.id)
  }

  private async handleSessionRestore(msg: Extract<ClientMessage, { type: 'session.restore' }>, ws: WsType): Promise<void> {
    try {
      const session = await this.ctx.sessionService.restoreSession(msg.payload.sessionId)
      this.ctx.reply(ws, msg.id, 'session.created', { session })
      // [E 程序触发点 #2] restore 后单会话 upsert（dead 复活；旧整表广播同上收敛）。
      this.ctx.notifySessionChanged(session.id)
    } catch (e) {
      const code = (e as Error & { code?: string }).code
      if (code === MODEL_NOT_CONFIGURED) {
        this.ctx.sendError(ws, MODEL_NOT_CONFIGURED, toErrorMessage(e), msg.id)
        return
      }
      if (code === SESSION_NOT_FOUND) {
        this.ctx.sendError(ws, SESSION_NOT_FOUND, toErrorMessage(e), msg.id)
        return
      }
      // spawn pi / switchSession / initialize 失败统一归为 restore_failed
      this.ctx.sendError(ws, RESTORE_FAILED, toErrorMessage(e), msg.id)
    }
  }

  private async handleSessionForceQuit(msg: Extract<ClientMessage, { type: 'session.forceQuit' }>, ws: WsType): Promise<void> {
    // 强杀 pi 进程 + stopped 收敛（终态经 session.exited 广播推回，不依赖 reply）。
    // reply message.status ack（与 message.abort 对称），否则 renderer pending.register(id) 永挂。
    const sessionId = msg.payload.sessionId
    await this.ctx.sessionService.forceQuit(sessionId)
    this.ctx.reply(ws, msg.id, 'message.status', { sessionId, status: 'force_quit' })
  }

  private async handleSessionFork(msg: Extract<ClientMessage, { type: 'session.fork' }>, ws: WsType): Promise<void> {
    // fork：runtime 读源 JSONL 截断 → 新进程 switch_session。reply session.created（复用类型）。
    // 错误路径直通 server 中央 catch（S2 收敛，理由同 handleSessionCreate）：fork payload 无
    // sessionId 字段（仅 srcSessionId），中央 code 透传信封与原 per-case MODEL 特判逐字节一致。
    const { srcSessionId, fromPiEntryId, fromMessageTimestamp, fromMessageRole, includeFrom, label, modelOverride, thinkingOverride } = msg.payload
    const session = await this.ctx.sessionService.forkSession(
      srcSessionId, fromPiEntryId, includeFrom ?? true, label,
      // Staging Mode（ADR-0056）：透传 composer 暂存的 modelOverride/thinkingOverride，
      // 让 fork 出的新 session 用用户当前选定的模型/思考等级，而非单纯继承源 preset。
      { fromMessageTimestamp, fromMessageRole, modelOverride, thinkingOverride },
    )
    this.ctx.reply(ws, msg.id, 'session.created', { session })
    // [W2 FR-12] fork 成功后广播 session.forkNotice：通知 srcSession 所在 panel
    // 在对话流插一条 ForkNotice 反馈行（spec §3）。帧发在 reply + 摘要 upsert 之后，
    // 确保新 session 已入列表 + reply 已发出（前端可据 newSessionId 跳转）。
    // [chat-log T-b2] fork 成功反馈行记录化（api.md 登记表 notice 行 / 对账表
    // ForkNotice 行）：发布从全局 broadcast 改为 bus.publish(srcSessionId)——提示行归属源
    // 尾读器提示记录，随其快照提示段回放（原全局广播无 session 归属，重同步靠碰运气）。
    // 原帧保留（renderer useForkNoticeFeed 的 transient feed 消费方归后续枝迁移）。
    this.ctx.broadcast({
      type: 'session.forkNotice',
      id: this.ctx.nextPushId(),
      payload: { srcSessionId, newSessionId: session.id, branchName: label },
    })
    this.ctx.messageBus?.publish(srcSessionId, buildNoticeFrame(srcSessionId, {
      kind: 'fork',
      details: { newSessionId: session.id, branchName: label },
    }))
    // [E 程序触发点 #3] fork 后新会话 upsert（src 不变化 → publisher diff 吸收零帧）。
    this.ctx.notifySessionChanged(session.id)
  }

  private async handleSessionHandoff(msg: Extract<ClientMessage, { type: 'session.handoff' }>, ws: WsType): Promise<void> {
    // handoff：runtime 直接从对话历史组装文档（同步编排）。
    // 流程：getHistory → assembleHandoffDoc → create 新 session → 注入文档 → 广播。
    // 不再调用 pi skill，不需要 agent_end / onTurnEnd 回调。
    const { sessionId, reply } = msg.payload
    const hs = this.ctx.handoffService
    if (!hs) {
      // handoffService 未注入（理论不可达——组合根必传），防御性报错。
      return this.ctx.sendError(ws, 'handoff_unsupported', 'handoff service not available', msg.id, { sessionId })
    }
    try {
      // Staging Mode（ADR-0056）：透传 modelOverride/thinkingOverride 给新 session 创建。
      // 源 session 的 handoff turn 仍用源 session 自身模型，override 只作用于新建的承接 session。
      await hs.runHandoff(sessionId, reply, {
        modelOverride: msg.payload.modelOverride,
        thinkingOverride: msg.payload.thinkingOverride,
      })
      return this.ctx.reply(ws, msg.id, 'message.status', { sessionId, status: 'sent' })
    } catch (e) {
      // L4: model 未配置时上抛交由 server 中央 catch 透传（S2 收敛：handoff payload 带
      // sessionId，中央透传的 code/message/details 与原 per-case 特判信封逐字节一致），
      // 前端据此引导去 Settings 配置，而非泛化的 handoff_failed 气泡。
      if (errorCodeOf(e) === MODEL_NOT_CONFIGURED) throw e
      // runHandoff 失败（历史为空 / session 不存在 / 已有进行中 handoff）走 error envelope。
      // 所有错误路径统一走此处的 sendError，不再有 onTurnEnd 内部广播路径。
      return this.reportFailure(ws, msg.id, 'handoff_failed', e, { scope: 'session.handoff', sessionId })
    }
  }

  private async handleSessionAbortHandoff(msg: Extract<ClientMessage, { type: 'session.abortHandoff' }>, ws: WsType): Promise<void> {
    // abortHandoff：中断进行中的 handoff turn（调 handoffService.abortHandoff → 内部 client.abort + 清 inflight）。
    // W1：abortHandoff 返回 boolean——只有 inflight 真存在（真正 abort）才广播 session.handoffAborted
    // 让前端复位 isHandingOff；inflight 无（no-op，如用户重复点取消、或 handoff 已完成）不广播，
    // 避免前端先收 aborted 再收 complete 的 UX 抖动。reply message.status{aborted} 始终发（RPC ack）。
    const { sessionId } = msg.payload
    const hs = this.ctx.handoffService
    if (!hs) {
      return this.ctx.sendError(ws, 'handoff_unsupported', 'handoff service not available', msg.id, { sessionId })
    }
    try {
      const aborted = await hs.abortHandoff(sessionId)
      if (aborted) {
        // 真正中断了 → 广播 handoffAborted（参照 forkNotice L75-79 broadcast 范式）
        this.ctx.broadcast({
          type: 'session.handoffAborted',
          id: this.ctx.nextPushId(),
          payload: { srcSessionId: sessionId },
        })
      }
      // 无论 aborted 与否都 reply ack（RPC ack 让 renderer pending resolve）
      return this.ctx.reply(ws, msg.id, 'message.status', { sessionId, status: 'aborted' })
    } catch (e) {
      return this.reportFailure(ws, msg.id, 'handoff_failed', e, { scope: 'session.abortHandoff', sessionId })
    }
  }

  private async handleSessionDelete(msg: Extract<ClientMessage, { type: 'session.delete' }>, ws: WsType): Promise<void> {
    // D6a：挂起 UI 请求清理（extensionTimeoutMgr）不经此处直接调用——已汇聚到
    // onSessionDestroyed 回调（server.ts setServices 注册，removeSessionEntry 触发，
    // 覆盖主动删 / 进程退出 / restore 清场全部路径），单一清理入口。
    const delSid = msg.payload.sessionId
    await this.ctx.sessionService.delete(delSid)
    this.ctx.reply(ws, msg.id, 'session.deleted', { sessionId: delSid })
    // [E 程序触发点 #4] 删除后 session.removed（reason='deleted'）。
    this.ctx.notifySessionRemoved(delSid, 'deleted')
  }

  private async handleSessionDeleteByCwd(msg: Extract<ClientMessage, { type: 'session.deleteByCwd' }>, ws: WsType): Promise<void> {
    // deleteByCwd 是 best-effort 聚合（永远 resolve）。清理同 session.delete：经
    // onSessionDestroyed 汇聚点统一触发（deleted 的 active session 走 removeSessionEntry；
    // 非 active 的本就无 in-flight 挂起状态），不再按 result.deleted 逐个直接调用。
    // cwd 非空字符串校验：与 extension-message-handler 的 invalid_payload 范式对齐。
    // 不走「reply 空 BatchDeleteResult 成功」——那会让前端误判删除成功，掩盖参数错误。
    const cwd = msg.payload?.cwd
    if (!cwd || typeof cwd !== 'string') {
      return this.ctx.sendError(ws, 'invalid_payload', 'session.deleteByCwd requires a non-empty "cwd" string', msg.id)
    }
    const result = await this.ctx.sessionService.deleteByCwd(cwd)
    this.ctx.reply(ws, msg.id, 'session.deletedByCwd', result)
    // [E 程序触发点 #5] 按 result.deleted 清单批量 session.removed（失败项不在清单）。
    this.ctx.notifySessionsRemoved(result.deleted, 'deleteByCwd')
  }

  private async handleConfigSessions(msg: Extract<ClientMessage, { type: 'config.sessions' }>, ws: WsType): Promise<void> {
    // archiveCount（session-archive 设计 D5 协议变更点）：reply 帧与广播帧同源同语义——
    // 角标数 = 归档列表条目数（listArchiveEntries 过滤 .restoring 后的长度，与归档列表
    // 「已归档 (N)」头同数据源，角标与列表恒一致）。archiveService 未注入（旧装配）时字段
    // 缺省，消费方按 0 隐藏角标（协议 optional 字段语义）。
    const archive = this.ctx.archiveService
    const archiveCount = archive !== undefined ? archive.listArchiveEntries().length : undefined
    return this.ctx.reply(ws, msg.id, 'config.sessions', {
      groups: this.ctx.sessionService.listPersistedSessions(),
      ...(archiveCount !== undefined ? { archiveCount } : {}),
    })
  }

  // ── 归档域（session-archive 设计 D5，u-rpc-wiring）─────────────────────────
  //
  // handler 只做「payload 校验 → 委托 → reply」；搬移/压缩/校验/级联/在途任务表串行化全在
  // ArchiveService（transport 编排与核心分离）。摘要增量帧由 service 步骤内经 deps.notifySessionRemoved / notifySessionChanged / notifyArchivesMeta
  // 自理（archive 步骤 5 / unarchive 步骤 7 / purge 步骤 7——角标随广播即时，D5 协议变更点），
  // handler 不重复广播（双发 = 同一状态两帧的消费者歧义）。领域错误（ArchiveError，code ∈
  // shared ARCHIVE_ERROR_CODES 六值闭集）转统一 error envelope（sessionId 随 envelope 携带，
  // ImportErrorCode 先例）；非领域码的意外 throw 归 archive_failed（不透传任意 string code——
  // fs ENOENT 等系统码不属于本域词表，泄漏即 renderer 按未知码回退，恢复指引无从谈起）。

  /**
   * 归档域错误收尾：词表内 code 透传，词表外（含无 code 的意外 throw）归 archive_failed。
   * 日志嵌 resolved code（reportFailure 形状之外，import 域同款保留内联）。
   */
  private reportArchiveFailure(ws: WsType, msgId: string | undefined, scope: string, sessionId: string, e: unknown): void {
    const resolved = errorCodeOf(e)
    const code = resolved !== undefined && (ARCHIVE_ERROR_CODES as readonly string[]).includes(resolved) ? resolved : 'archive_failed'
    console.error(`[runtime] ${scope} failed (code=${code}):`, toErrorMessage(e))
    return this.ctx.sendError(ws, code, toErrorMessage(e), msgId, { sessionId })
  }

  /** wire 预检：sessionId 非空 string（JSON 层可写任意形态，delivery 域同款防线）。 */
  private requireArchiveSessionId(ws: WsType, msgId: string | undefined, type: string, sessionId: unknown): string | undefined {
    if (typeof sessionId !== 'string' || sessionId === '') {
      this.ctx.sendError(ws, 'invalid_payload', `${type} requires a non-empty "sessionId" string`, msgId)
      return undefined
    }
    return sessionId
  }

  /** [v13.1 D1] close 分流统一入口路径（registry 在册时；与 subagent-core close 同一决策表）：
   * registry 装配时经 closeTarget（忙时拒绝 / force abort+归档 / pending 上报）。忙时拒绝在
   * wire 上仍按归档域既有错误码呈现（GUI 生成中本就禁用归档，该分支只覆盖 RPC 绕过/竞态
   * 的防御面）。返回 true = 本路径已收尾（reply/error 已发）；false = registry 缺席，
   * 调用方回落直接归档（退化装配）。 */
  private async closeViaRegistry(
    sessionId: string,
    force: boolean,
    ws: WsType,
    msg: Extract<ClientMessage, { type: 'session.archive' }>,
  ): Promise<boolean> {
    const registry = this.ctx.deliveryRegistry
    if (!registry) return false
    const outcome = await registry.closeTarget(sessionId, { force })
    if (!outcome.closed) {
      this.ctx.sendError(
        ws,
        'archive_generating',
        `会话正在生成中，无法归档 (sessionId=${sessionId})。${outcome.hint ?? 'retry after the execution settles, or pass force:true.'}`,
        msg.id,
        { sessionId },
      )
      return true
    }
    if (outcome.pending !== undefined && outcome.pending > 0) {
      // 设计「归档时仍有未结清投递」可见上报：承诺不自动取消，恢复会话后由用户重发。
      console.warn(
        `[runtime] session.archive: ${outcome.pending} unsettled delivery promise(s) kept as-is, sid=${sessionId}`,
      )
    }
    this.ctx.reply(ws, msg.id, 'session.archive', {
      sessionId,
      ...(outcome.pending !== undefined ? { pending: outcome.pending } : {}),
    })
    return true
  }

  private async handleSessionArchive(msg: Extract<ClientMessage, { type: 'session.archive' }>, ws: WsType): Promise<void> {
    const sessionId = this.requireArchiveSessionId(ws, msg.id, 'session.archive', msg.payload.sessionId)
    if (sessionId === undefined) return
    const archive = this.requireArchiveService(ws, msg, sessionId)
    if (!archive) return
    try {
      // 同步段（搬移 + 簿记骨架）在 reply 前完成；压缩在后台异步（service 内部派发）。
      // 广播（archiveCount 角标）由 service 步骤 5 发出，先于本 reply。
      // completion-watch 债权收尾不经本 handler：归档 teardown 发 'archive' 死亡处置登记，
      // 组合根对该值统一 speakSessionDeath(sid, 'exit')——与 agent 工具 archive_session
      // 入口同判（archive-watch-settlement-gap 条目 28）。
      if (await this.closeViaRegistry(sessionId, msg.payload.force === true, ws, msg)) return
      const result = await archive.archive(sessionId)
      return this.ctx.reply(ws, msg.id, 'session.archive', { sessionId: result.sessionId })
    } catch (e) {
      return this.reportArchiveFailure(ws, msg.id, 'session.archive', sessionId, e)
    }
  }

  private async handleSessionUnarchive(msg: Extract<ClientMessage, { type: 'session.unarchive' }>, ws: WsType): Promise<void> {
    const sessionId = this.requireArchiveSessionId(ws, msg.id, 'session.unarchive', msg.payload.sessionId)
    if (sessionId === undefined) return
    const archive = this.requireArchiveService(ws, msg, sessionId)
    if (!archive) return
    try {
      // reply 携带恢复后的 SessionSummary（前端原项目组顶部高亮置顶，D5 步骤 7）。
      const result = await archive.unarchive(sessionId)
      return this.ctx.reply(ws, msg.id, 'session.unarchive', { sessionId: result.sessionId, session: result.session })
    } catch (e) {
      return this.reportArchiveFailure(ws, msg.id, 'session.unarchive', sessionId, e)
    }
  }

  private async handleSessionPurgeArchive(msg: Extract<ClientMessage, { type: 'session.purgeArchive' }>, ws: WsType): Promise<void> {
    const sessionId = this.requireArchiveSessionId(ws, msg.id, 'session.purgeArchive', msg.payload.sessionId)
    if (sessionId === undefined) return
    const archive = this.requireArchiveService(ws, msg, sessionId)
    if (!archive) return
    try {
      const result = await archive.purgeArchive(sessionId)
      return this.ctx.reply(ws, msg.id, 'session.purgeArchive', {
        sessionId: result.sessionId,
        ...(result.keptSubagentsDir !== undefined ? { keptSubagentsDir: result.keptSubagentsDir } : {}),
      })
    } catch (e) {
      return this.reportArchiveFailure(ws, msg.id, 'session.purgeArchive', sessionId, e)
    }
  }

  private async handleSessionPurgeArchiveBatch(msg: Extract<ClientMessage, { type: 'session.purgeArchiveBatch' }>, ws: WsType): Promise<void> {
    // wire 预检：非空 string 数组（JSON 层可写任意形态，requireArchiveSessionId 同款防线）；
    // 空数组合法（no-op reply——results 空 + 当前计数，调用方 renderer 已有 length===0 短路）。
    const sessionIds = msg.payload.sessionIds
    if (
      !Array.isArray(sessionIds) ||
      sessionIds.some((s) => typeof s !== 'string' || s === '')
    ) {
      return this.ctx.sendError(ws, 'invalid_payload', 'session.purgeArchiveBatch requires an array of non-empty "sessionIds" strings', msg.id)
    }
    const archive = this.requireArchiveService(ws, msg)
    if (!archive) return
    try {
      // 去重（同 sessionId 双条目防呆：串行化队列 + 幂等门会正确吸收，去重免无谓队列）。
      const reply = await archive.purgeArchiveBatch([...new Set(sessionIds)])
      return this.ctx.reply(ws, msg.id, 'session.purgeArchiveBatch', reply)
    } catch (e) {
      // 整批级失败（per-entry 失败已在 service 逐条吸收，此分支只覆盖意外）：归一
      // archive_failed，口径同 reportArchiveFailure（无单条 sessionId 可附，details 不带）。
      console.error(`[runtime] session.purgeArchiveBatch failed (code=archive_failed):`, toErrorMessage(e))
      return this.ctx.sendError(ws, 'archive_failed', toErrorMessage(e), msg.id)
    }
  }

  private async handleConfigArchives(msg: Extract<ClientMessage, { type: 'config.archives' }>, ws: WsType): Promise<void> {
    // 归档列表拉取（拉为主；打开归档视图时调用，D5）。列表 = 归档根扫描全量派生
    //（.restoring 不在列表——恢复中条目对用户不可见，D9 不变量 3），扫描与 projectId 旁挂
    // 回填全在 service，handler 只透传。无请求参数，无 invalid_payload 面。
    const archive = this.requireArchiveService(ws, msg)
    if (!archive) return
    return this.ctx.reply(ws, msg.id, 'config.archives', { archives: archive.listArchiveEntries() })
  }

  private async handleSessionSwitch(msg: Extract<ClientMessage, { type: 'session.switch' }>, ws: WsType): Promise<void> {
    // wave:perf-w20（R-11 瘦身）：switch reply 不再无条件全量 getHistory 塞 messages。
    // renderer switchSession 返回 void 不读 reply payload，历史消费路径是 selectSession
    // 内显式 chat.getHistory（session.history RPC）——reply 里的 messages 是纯浪费的
    // 全量序列化（长 session 数 MB）。被驱逐 session 切回由显式 history RPC（享受 D6
    // 重建缓存增量）拉取；LRU 窗口内切回本就零请求（isHydrated 检查）。
    const switchId = msg.payload.sessionId
    // idle pi reclamation D2 #6：switch 即用户查看该 session，记录时间戳供 reaper 查看豁免
    // 判定（u2 消费，30 分钟窗口内不回收）。挂点在处理器入口（getSummary 之前）：switch
    // 请求到达即查看意图已发生，summary 命中与 ensureActive 恢复两条分支都覆盖，也不依赖
    // 恢复成败。try/catch 隔离：记录失败只损失一次豁免信号，绝不能拖垮 switch 主流程
    // （reply 语义不变）；warn 落日志留排查线索（非静默吞，对齐 session-api 注册失败记
    // 日志先例）。
    try {
      this.ctx.sessionService.markSessionViewed?.(switchId)
    } catch (e) {
      // 降级策略（best-effort）：查看时间戳只喂 reaper 豁免判定（u2），记录失败损失
      // 一次豁免信号但switch 主流程照常；warn 留排查线索不静默。
      console.warn('[runtime] session.switch markSessionViewed failed:', toErrorMessage(e))
    }
    const summary = this.ctx.sessionService.getSummary(switchId)
    if (summary) {
      this.notifySessionActivatedSafe(summary)
      this.ctx.reply(ws, msg.id, 'session.switched', { sessionId: switchId, session: summary })
    } else {
      try {
        await this.ctx.sessionService.ensureActive(switchId)
        const restored = this.ctx.sessionService.getSummary(switchId)
        if (!restored) {
          throw new Error(`Session ${switchId} restored but summary unavailable`)
        }
        // 自动 restore 分支同投递（AP-4：switch 成功含其自动 restore 路径——冷启动/崩溃恢复
        // 后的补充拉取由 didActivate 承接，场景 9「重启后仍正确」）。
        this.notifySessionActivatedSafe(restored)
        this.ctx.reply(ws, msg.id, 'session.switched', { sessionId: switchId, session: restored })
      } catch (e) {
        const errMsg = toErrorMessage(e)
        const isENOENT = isEnoent(e)
        const userMsg = isENOENT
          ? `Session file missing — the session was not saved properly. Error: ${errMsg}`
          : `Session ${switchId} not found or restore failed`
        console.error('[runtime] session.switch auto-restore failed:', errMsg)
        this.ctx.sendError(ws, isENOENT ? 'file_not_found' : 'not_found', userMsg, msg.id, { sessionId: switchId })
      }
    }
  }

  /**
   * relay ①（plugin-header-action-modal-points AP-4/u5a）：switch 成功 → 激活信号投递。
   * 可选链防御（SessionHandlerContext 注释：最小 mock 缺该成员不失败）+ try/catch（markSessionViewed
   * 同款——投递失败只损失一次激活信号，绝不拖垮 switch 主流程；reply 语义不变）。
   * 注册侧链路：session-service.onSessionActivated（追加式回调列表）→ PluginService
   * sessionEventDispatch.didActivate 定向投递 Worker。
   */
  private notifySessionActivatedSafe(summary: SessionSummary): void {
    try {
      this.ctx.sessionService.notifySessionActivated?.(summary)
    } catch (e) {
      // 降级策略（best-effort）：激活投递只损失一次补充拉取信号（插件下次失效订阅/激活重试可收敛），
      // switch 主流程照常（reply 语义不变）；warn 落日志留排查线索（非静默吞，无需豁免）。
      console.warn('[runtime] session.switch notifySessionActivated failed:', toErrorMessage(e))
    }
  }

  private async handleSessionGetGenStats(msg: Extract<ClientMessage, { type: 'session.getGenStats' }>, ws: WsType): Promise<void> {
    // composer-gen-stats（D4）：生成指标恢复路径。reply = session.stats_update payload 同形
    // （GenStatsFrame）；modelId 解析降级链（get_state → 内存映射 → replicated states →
    // 全 null）+ 写 3 回填全部在 service.getSnapshotForSession 内部完成，handler 只透传。
    const genStats = this.ctx.genStatsService
    if (!genStats) {
      return this.ctx.sendError(ws, 'gen_stats_unsupported', 'gen stats service not available', msg.id)
    }
    const { sessionId } = msg.payload
    const frame = await genStats.getSnapshotForSession(sessionId)
    return this.ctx.reply(ws, msg.id, 'session.stats_update', frame)
  }

  // ── backgroundTask 域（background-task-sidebar §3.3 D3/D7/D8，u-runtime-rpc）──

  private async handleBackgroundTaskList(msg: Extract<ClientMessage, { type: 'backgroundTask.list' }>, ws: WsType): Promise<void> {
    // renderer 切 session / 打开「后台命令」tab 主动拉取（C6 时序竞争：广播只做增量，
    // 拉取是唯一真相）。副作用 = 把 session 加入 watched 集合（D8③，订阅语义由 list
    // 隐含，D3 不采用 subscribe/unsubscribe 专设消息）。顺序：先读后 mark——markWatched
    // 以当前 mtime 为基线（「调用方刚拉取过全量」语义），之后的变更才触发广播，不重播。
    const listSid = msg.payload.sessionId
    const port = this.requireBackgroundTasks(ws, msg, listSid)
    if (!port) return
    const { entries, corrupted } = port.listTasks(listSid)
    port.markWatched(listSid)
    return this.ctx.reply(ws, msg.id, 'backgroundTask.tasks', { sessionId: listSid, tasks: entries, corrupted })
  }

  private async handleBackgroundTaskOutput(msg: Extract<ClientMessage, { type: 'backgroundTask.output' }>, ws: WsType): Promise<void> {
    // 输出尾部按需读（D7）。tail undefined = 条目不存在 / 输出文件不可读（§3.1 失败
    // 路径「输出不可用（文件已清理）」）→ lost 语义降级：text 空串 + truncated false，
    // reply 正常回执（不走 error envelope——文件清理是预期态，非请求失败）。
    // maxBytes clamp 1MB（D6 #1，BG-4）：客户端传超大窗口时钳制——协议字段无上界约束，
    // 不钳制则单请求 Buffer.alloc(maxBytes) 可被恶意/失控客户端打到内存失控。
    const { sessionId: outSid, taskId, maxBytes } = msg.payload
    const port = this.requireBackgroundTasks(ws, msg, outSid)
    if (!port) return
    // wire 预检（对齐 delivery 域 invalid_payload 范式）：maxBytes 类型标注 number，但 JSON
    // 层可写任意形态（同 import dbPath 的 typeof 检查先例）；负数/NaN 穿透 clamp 会在下游
    // output-tail 的 Buffer.alloc 抛 Node 内部 RangeError（handler_error 泛化、不可操作）。
    if (maxBytes !== undefined && (typeof maxBytes !== 'number' || !(maxBytes >= 0))) {
      return this.ctx.sendError(ws, 'invalid_payload', 'backgroundTask.output requires "maxBytes" to be a non-negative number', msg.id, { sessionId: outSid })
    }
    const clampedMaxBytes = maxBytes === undefined ? undefined : Math.min(maxBytes, OUTPUT_TAIL_MAX_REQUEST_BYTES)
    const tail = port.getOutputTail(outSid, taskId, clampedMaxBytes)
    return this.ctx.reply(ws, msg.id, 'backgroundTask.outputResult', {
      sessionId: outSid,
      taskId,
      text: tail?.text ?? '',
      truncated: tail?.truncated ?? false,
      lost: tail === undefined,
    })
  }

  private async handleBackgroundTaskKill(msg: Extract<ClientMessage, { type: 'backgroundTask.kill' }>, ws: WsType): Promise<void> {
    // 终止任务（D6 五分支矩阵全在 service，handler 只透传回执）。reason 枚举
    // （killed/already-exited/identity-unverifiable/registry-write-failed）驱动 renderer
    // 分支 toast 文案；成功路径的列表翻转不依赖 reply——killing 自写自检广播即时推送。
    const killSid = msg.payload.sessionId
    const port = this.requireBackgroundTasks(ws, msg, killSid)
    if (!port) return
    const result = await port.killTask(killSid, msg.payload.taskId)
    return this.ctx.reply(ws, msg.id, 'backgroundTask.killResult', {
      sessionId: killSid,
      taskId: msg.payload.taskId,
      killed: result.killed,
      reason: result.reason,
    })
  }

  private async handleBackgroundTaskOutputWatch(msg: Extract<ClientMessage, { type: 'backgroundTask.outputWatch' }>, ws: WsType): Promise<void> {
    // 输出文件观测订阅（realtime-file-refresh E12）：需求驱动——首个订阅使 runtime 对任务
    // outputFile 挂 fs.watch（refCount 合并多订阅方）。reply watching = 本次调用后的观测态
    // （条目不存在 / 已终态 / 不可挂载 → false，幂等不报错）。
    const watchSid = msg.payload.sessionId
    const port = this.requireBackgroundTasks(ws, msg, watchSid)
    if (!port) return
    const watching = port.outputWatch(watchSid, msg.payload.taskId)
    return this.ctx.reply(ws, msg.id, 'backgroundTask.outputWatchResult', {
      sessionId: watchSid,
      taskId: msg.payload.taskId,
      watching,
    })
  }

  private async handleBackgroundTaskOutputUnwatch(msg: Extract<ClientMessage, { type: 'backgroundTask.outputUnwatch' }>, ws: WsType): Promise<void> {
    // 退订输出观测（refCount −1，归零关闭 watcher；任务终态 / session 删除已自动清理时
    // 幂等回 watching=false）。
    const unwatchSid = msg.payload.sessionId
    const port = this.requireBackgroundTasks(ws, msg, unwatchSid)
    if (!port) return
    const watching = port.outputUnwatch(unwatchSid, msg.payload.taskId)
    return this.ctx.reply(ws, msg.id, 'backgroundTask.outputUnwatchResult', {
      sessionId: unwatchSid,
      taskId: msg.payload.taskId,
      watching,
    })
  }

  private async handleSessionHistory(msg: Extract<ClientMessage, { type: 'session.history' }>, ws: WsType): Promise<void> {
    // u4b（crash-resilience §3.3 D4）：双预算窗口响应携带 truncated/loadedTurns/totalTurnsEstimate。
    // [u6] 游标翻页（D4 中期）：payload { cursor?, limitTurns?, maxBytes? } 透传 service——
    // cursor=turn 边界锚点 entryId 时返回锚点之前的最近窗口（活跃/离线共用语义）；
    // cursor 未命中 → 空页 + truncated=false（翻页到头，不报错）。
    // [u6] legacy historyTruncated 字段退役（偏差表 D7 关闭：与 truncated 同值并存的双轨收敛）。
    const { sessionId, cursor, limitTurns, maxBytes } = msg.payload
    // [chat-log T-c] 触发路径（诊断日志 reason 字段）：请求体可选，缺省 'unspecified'
    const reason = resyncReasonOf(msg.payload.reason)
    // [prune A1-3] 会话不在场（未知 id / 已销毁）直接错误回执：绝不 ensure 尾读器——
    // 旧路径每次请求在注册表留下永不 dispose 的 reader，客户端可用任意 sessionId 无界
    // 增长 runtime 内存；已销毁会话被读一次即复活僵尸 reader。
    if (this.ctx.sessionService.sessionExists?.(sessionId) === false) { // PRUNE2-A1-3-SESSION-GATE
      return this.ctx.sendError(ws, 'session_not_found', sessionNotFoundMessage(sessionId), msg.id, { sessionId }) // PRUNE4-RV14-ACTIONABLE-RECEIPT
    }
    // ── chat-log T-b1（api.md 挂点「快照切 W」）：已种子化 session 的快照只从日志切
    // （W 捕获与 fold 在 chatLog.snapshot() 的同一同步段内完成——P13，本分支自切源到
    // reply 组装全程无 await）。cursor 翻页 = 前缀段（不进 seq 空间），恒走文件直读。
    // 尾读状态建立前的 cursor 翻页段 = 文件直读。
    if (cursor === undefined) {
      // [chat-log filelog F-12] 请求的 limitTurns / maxBytes 透传快照装配——静默丢弃会让
      // 调用方请求的窗口参数失效（恒回落默认预算）；导航后重建的推送快照沿用同一窗口。
      const cut = this.ctx.sessionService.chatLog?.snapshot(sessionId, { limitTurns, maxBytes, includeOversizeBodies: true, checkIdentity: true })
      if (cut !== undefined) {
        // [prune B5-2/C7-1] 读失败 ≠ 空会话：装配期间文件读失败时回错误形态（sendError），
        // 绝不回成功空快照（消费方按规则 1 接受会把已 hydrate 的分区整体替换为空）；
        // 消费方保留上一良好状态，恢复可读后的下次请求收敛。
        if (cut.readFailed !== undefined) {
          return this.ctx.sendError(ws, 'session_log_unreadable', sessionLogUnreadableMessage(cut.readFailed), msg.id, { sessionId }) // PRUNE-B5-2-ERROR-REPLY PRUNE4-RV14-ACTIONABLE-RECEIPT
        }
        logChatLogResync('session.history', historySnapshotDiagnostics(sessionId, reason, cut))
        const reply = this.ctx.reply(ws, msg.id, 'session.history', buildSessionSnapshotReply(sessionId, cut))
        this.verifyLeafAfterReply(sessionId, cut, { limitTurns, maxBytes })
        return reply
      }
    }
    const history = await this.ctx.sessionService.getHistory(sessionId, { cursor, limitTurns, maxBytes })
    const chatLog = this.ctx.sessionService.chatLog
    const pathVersion = chatLog?.pathVersion?.(sessionId)
    const watermark = chatLog?.watermark?.(sessionId) ?? 0
    const messages = applyHistoryOrdinals(history.messages, chatLog?.entryOrdinals?.(sessionId))
    const windowStartOrdinal = historyWindowStart(messages)
    logChatLogResync('session.history', historyFallbackDiagnostics(sessionId, reason, watermark, pathVersion, messages, chatLog, cursor))
    return this.ctx.reply(ws, msg.id, 'session.history', {
      sessionId,
      messages,
      truncated: history.truncated,
      loadedTurns: history.loadedTurns,
      totalTurnsEstimate: history.totalTurnsEstimate,
      // 文件直读快照（cursor 前缀翻页段）：无水位语义；pathVersion 只读携带，不推进水位。
      watermark,
      pathVersion,
      windowStartOrdinal,
      inflight: { state: 'known-empty', openMessages: [], blocks: [], tools: [] },
      ...(cursor !== undefined ? { prepend: true } : {}),
    })
  }

  private verifyLeafAfterReply(sessionId: string, cut: ChatLogSnapshotView, window?: { limitTurns?: number; maxBytes?: number }): void {
    // 活跃路径核对（祖先链 / 导航判定 / pathVersion 递增 / 重建快照广播）归 services 层
    // chat-log 服务（runtime-layering §2「transport 不做业务决策」）：transport 只交请求
    // 快照与窗口参数，门条件与广播细节见 SessionChatLogPort.verifyLeafAfterReply。
    this.ctx.sessionService.chatLog?.verifyLeafAfterReply?.(sessionId, cut, window)
  }

  private async handleSessionGetSubagents(msg: Extract<ClientMessage, { type: 'session.getSubagents' }>, ws: WsType): Promise<void> {
    // [RT-4#8] oversize 透传：文件 >32MB 时 subagents 恒空 + oversize=true——renderer
    // 面板据此显示「会话过大，列表不可用」降级提示（与「无 subagent」的空列表分形）。
    // [待裁决项 4] found 透传：false = 会话不在册（延迟落盘窗口 / 扫描竞态），renderer
    // 保留既有分区不覆盖（与「真实空列表」分形）。
    // [U1-lite D10] batchInProgress 透传：查询落在投影批加载 / entry 拉取轮在途的 await
    // 间隙时本批数据不完整。呈现半边（移动壳 SubagentSheet（SC9）据 true 显示骨架屏、
    // 不把部分数据当全量照显）归 u-m2 波次接线，本 handler 只交机制半边。
    const { records: subagents, oversize, found, batchInProgress } = await this.ctx.sessionService.getSubagents(msg.payload.sessionId)
    return this.ctx.reply(ws, msg.id, 'session.subagents', { sessionId: msg.payload.sessionId, subagents, oversize, found, batchInProgress })
  }

  private async handleSessionGetSubagentHistory(msg: Extract<ClientMessage, { type: 'session.getSubagentHistory' }>, ws: WsType): Promise<void> {
    // u4b（D5①）：巨型 subagent JSONL 超预检阈值时返回逆序窗口 + truncated 标记
    const { messages, truncated } = await this.ctx.sessionService.getSubagentHistory(msg.payload.sessionId, msg.payload.subagentId)
    return this.ctx.reply(ws, msg.id, 'session.subagentHistory', { sessionId: msg.payload.sessionId, subagentId: msg.payload.subagentId, messages, truncated })
  }

  private async handleSessionGetSubagentStreamState(msg: Extract<ClientMessage, { type: 'session.getSubagentStreamState' }>, ws: WsType): Promise<void> {
    // B2 subagent-stream-chunk §4.1：运行中 subagent 流状态拉取（renderer 失步/接入恢复
    // 数据源）。同步内存读（SubagentTee 三元组单次读出，构造性一致无锁）；无进行中流 =
    // found:false 合法回执（协议无独立错误码词表），透传不加工。
    const { sessionId, subagentId } = msg.payload
    return this.ctx.reply(ws, msg.id, 'session.getSubagentStreamState', this.ctx.sessionService.getSubagentStreamState(sessionId, subagentId))
  }

  // [U7] 子代理引擎配置：get（engines 动态清单 + defaultEngine）/ set（读改写 config.json，新 session 生效）
  private async handleSessionGetSubagentEngineConfig(msg: Extract<ClientMessage, { type: 'session.getSubagentEngineConfig' }>, ws: WsType): Promise<void> {
    const config = await this.ctx.sessionService.getSubagentEngineConfig()
    return this.ctx.reply(ws, msg.id, 'session.subagentEngineConfig', config)
  }

  private async handleSessionSetSubagentDefaultEngine(msg: Extract<ClientMessage, { type: 'session.setSubagentDefaultEngine' }>, ws: WsType): Promise<void> {
    await this.ctx.sessionService.setSubagentDefaultEngine(msg.payload.engineId)
    return this.ctx.reply(ws, msg.id, 'session.subagentDefaultEngineSet', { engineId: msg.payload.engineId })
  }

  // engine-provider-unification D5：per-engine 默认模型偏好写入（写入校验 + 同锁 RMW 在
  // session-子代理；reply 回显 engineId/modelRef——mutation 分支二原样存储）
  private async handleSessionSetSubagentEngineDefaultModel(msg: Extract<ClientMessage, { type: 'session.setSubagentEngineDefaultModel' }>, ws: WsType): Promise<void> {
    const { engineId, modelRef } = msg.payload
    await this.ctx.sessionService.setSubagentEngineDefaultModel(engineId, modelRef)
    return this.ctx.reply(ws, msg.id, 'session.subagentEngineDefaultModelSet', { engineId, modelRef })
  }

  private async handleSessionGetWorkflows(msg: Extract<ClientMessage, { type: 'session.getWorkflows' }>, ws: WsType): Promise<void> {
    // [RT-4#8] oversize 透传：语义同 handleSessionGetSubagents。
    // [待裁决项 4] found 透传：语义同 handleSessionGetSubagents。
    // [U1-lite D10] batchInProgress 透传：语义同 handleSessionGetSubagents。
    const { records: workflows, oversize, found, batchInProgress } = await this.ctx.sessionService.getWorkflows(msg.payload.sessionId)
    return this.ctx.reply(ws, msg.id, 'session.workflows', { sessionId: msg.payload.sessionId, workflows, oversize, found, batchInProgress })
  }

  // ── workflow 可视化拉取 RPC（workflow-visualization U3，设计 §3.1-4 / §3.1-5）──
  //
  // 领域回执不走 error envelope——结构化错误臂（{ sessionId, runId, code, message } 闭集，
  // sessionId 由 service 构造点注入、两臂恒带——C-comm-05）是
  // 设计内回执（renderer 按码分流降级形态：record_not_found → 静态指引无重试、
  // parse_failed → 重试解析入口、暂时性失败 → 错误 + 重试按钮）；判别字段 code。
  // RPC 通道错误（service throw，如非 ENOENT 的 fs 错误 / scanSessions 失败）走
  // reportFailure → error envelope；两通道在 renderer 侧经同一错误适配函数归一。

  private async handleSessionGetWorkflowRunEvents(msg: Extract<ClientMessage, { type: 'session.getWorkflowRunEvents' }>, ws: WsType): Promise<void> {
    const { sessionId, runId } = msg.payload
    const svc = this.ctx.sessionService
    if (!svc.getWorkflowRunEvents) {
      // SessionService 未组装转发（仅测试最小 mock 形态，对齐 getPlanState 防御分支口径）
      // → 显式报错不留静默。
      return this.ctx.sendError(ws, 'workflow_run_events_unsupported', 'workflow run events reader not available', msg.id, { sessionId })
    }
    try {
      const reply = await svc.getWorkflowRunEvents(sessionId, runId)
      return this.ctx.reply(ws, msg.id, 'session.workflowRunEvents', reply)
    } catch (e) {
      return this.reportFailure(ws, msg.id, 'workflow_run_events_failed', e, { scope: 'session.getWorkflowRunEvents', sessionId })
    }
  }

  private async handleSessionGetWorkflowDag(msg: Extract<ClientMessage, { type: 'session.getWorkflowDag' }>, ws: WsType): Promise<void> {
    const { sessionId, runId } = msg.payload
    const svc = this.ctx.sessionService
    if (!svc.getWorkflowDag) {
      return this.ctx.sendError(ws, 'workflow_dag_unsupported', 'workflow dag reader not available', msg.id, { sessionId })
    }
    try {
      const reply = await svc.getWorkflowDag(sessionId, runId)
      return this.ctx.reply(ws, msg.id, 'session.workflowDag', reply)
    } catch (e) {
      return this.reportFailure(ws, msg.id, 'workflow_dag_failed', e, { scope: 'session.getWorkflowDag', sessionId })
    }
  }

  /** workflow 生命周期操作（tray-panel-interact §3.3 D4：abort 与 resume 同款转发通道——
   *  action 经 payload 原样透传，runtime 侧零分支；差异全在 session-子代理的
   *  `/workflows <action> <runId>` 拼串（命令轮无模型调用，resume 资格归扩展侧）。 */
  private async handleSessionWorkflowAction(msg: Extract<ClientMessage, { type: 'session.workflowAction' }>, ws: WsType): Promise<void> {
    const { sessionId, action, runId, model } = msg.payload
    if (isWorkflowNextEngine() && (WORKFLOW_NEXT_CONTROL_ACTIONS as readonly string[]).includes(action)) {
      // B5/G5-3 flag 分流：next 域三动词（stop/discard/setModel）→ 薄转发到该会话 pi 的
      // /workflows 命令（control.action）；runtime 零领域语义，拒绝在扩展侧 notify 上报。
      const services = getWorkflowNextServices()
      if (services === null) {
        return this.ctx.sendError(ws, 'workflow_next_unsupported', 'workflow-next services not assembled (runtime wiring missing)', msg.id, { sessionId })
      }
      await services.control.action(sessionId, action as WorkflowNextControlAction, runId, model)
      return this.ctx.reply(ws, msg.id, 'session.workflowActionDone', { sessionId, action, runId })
    }
    if (action !== 'abort' && action !== 'resume') {
      // flag 关时 next 动词无消费方（旧域只有 abort/resume 两动词）——显式拒绝不静默。
      return this.ctx.sendError(ws, 'workflow_action_unsupported', `workflow action "${action}" requires TAIJI_WORKFLOW_ENGINE=next`, msg.id, { sessionId })
    }
    await this.ctx.sessionService.workflowAction(sessionId, action, runId)
    return this.ctx.reply(ws, msg.id, 'session.workflowActionDone', { sessionId, action, runId })
  }

  /** workflow-next 域列表拉取（B5/G5-3）：runtime 只读投影的全量视图（含 ops/resumable 派生）。 */
  private async handleSessionWorkflowNextList(msg: Extract<ClientMessage, { type: 'session.workflowNextList' }>, ws: WsType): Promise<void> {
    const { sessionId } = msg.payload
    const services = getWorkflowNextServices()
    if (services === null) {
      return this.ctx.sendError(ws, 'workflow_next_unsupported', 'workflow-next services not assembled (TAIJI_WORKFLOW_ENGINE=next required)', msg.id, { sessionId })
    }
    return this.ctx.reply(ws, msg.id, 'session.workflowNextList', services.queries.list(sessionId))
  }

  /** workflow-next 域事件流拉取（B5/G5-3）：seq 缺口补齐的「拉全量重放」通道。 */
  private async handleSessionWorkflowNextEvents(msg: Extract<ClientMessage, { type: 'session.workflowNextEvents' }>, ws: WsType): Promise<void> {
    const { sessionId, runId } = msg.payload
    const services = getWorkflowNextServices()
    if (services === null) {
      return this.ctx.sendError(ws, 'workflow_next_unsupported', 'workflow-next services not assembled (TAIJI_WORKFLOW_ENGINE=next required)', msg.id, { sessionId })
    }
    return this.ctx.reply(ws, msg.id, 'session.workflowNextEvents', services.queries.events(sessionId, runId))
  }

  // ── plan 模式重设计（D1⑥ 冷启动首次拉取 + D5/E9 PlanModeBar 退出命令）──

  private async handleSessionGetPlanState(msg: Extract<ClientMessage, { type: 'session.getPlanState' }>, ws: WsType): Promise<void> {
    // D1⑥：冷启动/切换首次拉取（stateSnapshot 是 bus 内存态、pi exit 即清空——冷送达靠本 RPC，
    // 与 getSubagents 首次拉取同构）。冷路径 = SessionRecords.getPlanState（session-records.ts:510，
    // 磁盘 JSONL → scanPlanStateEntries 派生，与 live 派生视图同一份派生代码），照 getSubagents
    // handler 消费形态透传；reply 复用 session.planState 广播 payload（shared 协议同
    // getSubagents → session.subagents 复用形态）。
    const { sessionId } = msg.payload
    const svc = this.ctx.sessionService
    if (!svc.getPlanState) {
      // SessionService 未组装转发（仅测试最小 mock 形态，对齐 backgroundTasks 防御分支口径）
      // → 显式报错不留静默。
      return this.ctx.sendError(ws, 'plan_state_unsupported', 'plan state reader not available', msg.id, { sessionId })
    }
    const planState = await svc.getPlanState(sessionId)
    return this.ctx.reply(ws, msg.id, 'session.planState', { sessionId, planState })
  }

  private async handleSessionAbortPlan(msg: Extract<ClientMessage, { type: 'session.abortPlan' }>, ws: WsType): Promise<void> {
    // D5/E9/E10：PlanModeBar 退出按钮（确认 Popover 后）。编排（ensureActive 自动恢复 +
    // prompt('/plan abort') + 失效链回调上抛）在 service 层（session-service.ts abortPlan，
    // MF-1-7 下沉，形态对齐 subagentAction「handler 只透传 payload 字段」）；失效链消费
    // 单一出口在 server.ts（setOnPlanAborted → invalidatePendingUiRequests）。退出结果经
    // 派生视图链 session.planState 广播推回，此处只回 message.status ack（renderer
    // register<void> 不读 status 值，CL10 宽 string 形态）。
    const { sessionId } = msg.payload
    try {
      await this.ctx.sessionService.abortPlan(sessionId)
      return this.ctx.reply(ws, msg.id, 'message.status', { sessionId, status: 'sent' })
    } catch (e) {
      return this.reportFailure(ws, msg.id, 'abort_plan_failed', e, { scope: 'session.abortPlan', sessionId })
    }
  }

  private async handleSessionSubagentAction(msg: Extract<ClientMessage, { type: 'session.subagentAction' }>, ws: WsType): Promise<void> {
    // action 分支（cancel/message/start 的命令拼装与换行编码）在 service 层，handler 只透传
    // payload 字段；reply 回显目标标识（cancel/message→subagentId，start→slug）。
    await this.ctx.sessionService.subagentAction(msg.payload.sessionId, msg.payload.action, {
      subagentId: msg.payload.subagentId,
      text: msg.payload.text,
      slug: msg.payload.slug,
      task: msg.payload.task,
    })
    return this.ctx.reply(ws, msg.id, 'session.subagentActionDone', { sessionId: msg.payload.sessionId, action: msg.payload.action, subagentId: msg.payload.subagentId, slug: msg.payload.slug })
  }

  // ── wave:runtime-patch ipc-converge-a3 W2：业务持久化写（从 main IPC 迁 WS）──
  private async handleSessionWriteImage(msg: Extract<ClientMessage, { type: 'session.writeImage' }>, ws: WsType): Promise<void> {
    // 粘贴截图落地 attachments/tmpdir。安全校验在 sessionService.writeImage（mimeType/大小/name sanitize）。
    const { sessionId, base64, mimeType, name } = msg.payload
    try {
      const result = await this.ctx.sessionService.writeImage(sessionId, base64, mimeType, name)
      return this.ctx.reply(ws, msg.id, 'session.writeImage:result', result)
    } catch (err) {
      return this.ctx.sendError(ws, 'write_image_failed', toErrorMessage(err), msg.id, { sessionId })
    }
  }

  private async handleSessionMigrateImage(msg: Extract<ClientMessage, { type: 'session.migrateImage' }>, ws: WsType): Promise<void> {
    // landing tmpdir→attachments 迁移。安全校验在 sessionService.migrateImage（fromPath 白名单）。
    const { fromPath, sessionId, fileName } = msg.payload
    try {
      const result = await this.ctx.sessionService.migrateImage(fromPath, sessionId, fileName)
      return this.ctx.reply(ws, msg.id, 'session.migrateImage:result', result)
    } catch (err) {
      return this.ctx.sendError(ws, 'migrate_image_failed', toErrorMessage(err), msg.id, { sessionId })
    }
  }

  private async handleSessionRemoveAttachment(msg: Extract<ClientMessage, { type: 'session.removeAttachment' }>, ws: WsType): Promise<void> {
    // 壳层移除附件（mobile 债务 W2）。fileName 结构校验 + sidecar 引用裁决在
    // sessionService.removeAttachment；removed:false 是裁决不是错误（照常 reply），
    // 抛错仅校验失败/trash 失败（sendError 显式失败）。
    const { sessionId, fileName } = msg.payload
    try {
      const result = await this.ctx.sessionService.removeAttachment(sessionId, fileName)
      return this.ctx.reply(ws, msg.id, 'session.removeAttachment:result', result)
    } catch (err) {
      return this.ctx.sendError(ws, 'remove_attachment_failed', toErrorMessage(err), msg.id, { sessionId })
    }
  }

  private async handleSessionSubscribe(msg: Extract<ClientMessage, { type: 'session.subscribe' }>, ws: WsType): Promise<void> {
    // wave:runtime-wiring（IF6）：订阅某 session 的 live 事件流。
    // 调 bus.subscribe 注册当前 ws 为订阅者 + 拉 ring 全量 snapshot + stateSnapshot + 最新 seq。
    // fromSeq 可选（重连场景）：若提供且 < ring 最旧 seq（旧 stream 消息已被环形覆盖淘汰）→ gap=true
    // 返全量 snapshot；否则过滤 snapshot 只返 seq > fromSeq 的（增量 backfill）。
    // stateSnapshot（wave:remove-bandaids）是 state topic 的 last-value，不受 fromSeq
    // 增量过滤影响（last-value 语义无历史概念），renderer 始终拿到最新状态 reconcile。
    //
    // gap 判定基准（wave:perf-w06，R-03）：本 handler 是 gap 的唯一判定点——
    // `fromSeq < snapshot[0].seq（ring 最旧 seq）`。D5 topic 分类后 ring 只存 stream 类
    // （state 类分配 seq 但不入 ring、由 stateSnapshot 覆盖重连；transient 类不分配 seq），
    // 该判定语义自洽：state 消息不入 ring 不产生「假最旧 seq」，混合 session 正常重连
    // （fromSeq ≥ ring 最旧）不误报 gap；只有 ring 真实溢出（长断线）才 gap=true 全量重新拉取。
    const { sessionId, fromSeq, fromOrdinal } = msg.payload
    // [chat-log T-c] 触发路径（诊断日志 reason 字段）：同 session.history
    const reason = resyncReasonOf(msg.payload.reason)
    // [E7 轻量订阅] false = 轻量订阅（只订状态/生命周期帧）；缺省 true = 完整快照订阅（向后兼容）。
    const includeSnapshot = msg.payload.includeSnapshot !== false
    const bus = this.ctx.messageBus
    if (!bus) {
      // messageBus 未注入（理论不可达——组合根保证），防御性报错。
      return this.ctx.sendError(ws, 'subscribe_unsupported', 'message bus not available', msg.id, { sessionId })
    }
    const chatLog = this.ctx.sessionService.chatLog
    // [prune RV-7] A1-3 存在性门的第三入口（session.subscribe）：未知 / 已销毁 id 错误回执，
    // 不 ensure 尾读器——下方的 chatLog.snapshot() 会经 tailReaders.ensure 为任意 id 建
    // 永不 dispose 的 reader 并登记总线订阅（已销毁会话被订阅一次即复活僵尸 reader）。
    if (this.ctx.sessionService.sessionExists?.(sessionId) === false) { // PRUNE4-RV7-SUBSCRIBE-GATE
      return this.ctx.sendError(ws, 'session_not_found', sessionNotFoundMessage(sessionId), msg.id, { sessionId })
    }
    // ── [E7 轻量订阅] includeSnapshot === false：跳过消息体与 entries 拉取装配 ──
    // 存在性门已过（上方）。订阅登记（bus.subscribe + registerSubscriber）与
    // stateSnapshot / lastSeq 照常交付；chatLog.snapshot（文件读装配）与 subscribedWindow
    // 均跳过——reply.snapshot 恒 []，不携带 messages / entries / inflight / watermark /
    // pathVersion / notices / fileChanges / pending 等消息体字段；同步段零 await 不变。
    // delivery 域 sync 照发：队列区状态属 state topic，仍经 stateSnapshot 随本 reply 恢复。
    if (!includeSnapshot) {
      this.deliveryTopic.sync(sessionId)
      const result = bus.subscribe(sessionId, ws as unknown as BusClient)
      logChatLogResync('session.subscribe', {
        reason,
        sessionId,
        watermark: 0,
        inflight: 0,
        inflightBlocks: 0,
        inflightTools: 0,
        light: true,
      })
      bus.registerSubscriber?.(sessionId, ws as unknown as BusClient, result.lastSeq)
      return this.ctx.reply(ws, msg.id, 'session.subscribe', {
        snapshot: [],
        stateSnapshot: result.stateSnapshot,
        lastSeq: result.lastSeq,
        gap: false,
      })
    }
    // ── 文件即日志：entries 直接读文件序号；ring 只回放非对话生命周期帧。──
    // [chat-log filelog R14/D-29] subscribe 不得解析超阈值行（tail tick / dump / subscribe /
    // session.snapshot 推送 / leaf 重建同一禁令；显式 session.history 是超阈值正文的唯一
    // 按需读路径）——includeOversizeBodies:false，超阈值消息经重连后的 history 刷新回填。
    // [prune B5-2/C7-1] 快照装配提前到订阅登记之前：文件读失败时直接回错误形态（不订阅），
    // 绝不把读失败折叠成成功订阅空快照；消费方保留上一良好状态。
    const cut = chatLog?.snapshot(sessionId, { includeOversizeBodies: false, checkIdentity: true })
    if (cut?.readFailed !== undefined) {
      return this.ctx.sendError(ws, 'session_log_unreadable', sessionLogUnreadableMessage(cut.readFailed), msg.id, { sessionId }) // PRUNE4-RV14-ACTIONABLE-RECEIPT
    }
    // delivery 域装配（D5/D7；msg-pipeline-debloat D4-4 后唯一装配入口）：subscribe
    // **之前**发一帧 session.delivery 全量快照——本次 subscribe 的 stateSnapshot 即含该帧，
    // renderer 队列区在切 session/重连后零竞态恢复（G2/V5「断连重连队列区自动恢复」的装配侧，
    // [HISTORICAL] 约束 7 的主动拉取机制，非冗余）。零抛错（sync 内部 warn 降级）：
    // 帧装配失败不得拖垮订阅主链。已有内核运行时才发帧（无运行时 = 无队列事实可派生视图）。
    this.deliveryTopic.sync(sessionId)
    const result = bus.subscribe(sessionId, ws as unknown as BusClient)
    const pendingDialogIds = this.ctx.extensionPendingRequestIds?.(sessionId) ?? EMPTY_PENDING_DIALOG_IDS
    const window = subscribedWindow(result.snapshot, fromSeq, cut, fromOrdinal, chatLog, sessionId, pendingDialogIds)
    logChatLogResync('session.subscribe', subscribeDiagnostics(sessionId, reason, cut, window.entries, window.gap))
    // subscribe reply 携带 lastSeq 边界内的记录；该边界只初始化此连接的水位基线，不冒充
    // client.ack——引导位（ADR-0206 ③）下首条 ack 到达前的新批仍按滞后扣留。
    bus.registerSubscriber?.(sessionId, ws as unknown as BusClient, result.lastSeq)
    const reply = this.ctx.reply(ws, msg.id, 'session.subscribe', subscribeReplyPayload(sessionId, result, cut, window))
    if (cut !== undefined) this.verifyLeafAfterReply(sessionId, cut)
    return reply
  }

  /**
   * session.logDump（docs/chat-log-filelog/api.md「命令」节）：只读导出尾读器状态
   * （游标字节偏移、确认序列、待确认消息、键别名表），供「确认序列 ≡ 文件行」对照与诊断。
   * 无尾读状态 = 空确认序列（现状语义，不报错）。
   */
  private async handleSessionLogDump(msg: Extract<ClientMessage, { type: 'session.logDump' }>, ws: WsType): Promise<void> {
    const { sessionId, sinceOrdinal } = msg.payload
    // [prune A1-3] 与 session.history 同一道在场判定：未知 / 已销毁 id 错误回执，不 ensure 尾读器。
    if (this.ctx.sessionService.sessionExists?.(sessionId) === false) {
      return this.ctx.sendError(ws, 'session_not_found', sessionNotFoundMessage(sessionId), msg.id, { sessionId }) // PRUNE4-RV14-ACTIONABLE-RECEIPT
    }
    const dump = this.ctx.sessionService.chatLog?.dump(sessionId, sinceOrdinal)
      ?? {
        sessionId,
        watermark: -1,
        pathVersion: { instance: 'unknown', n: 0 },
        leafEntryId: null,
        cursor: 0,
        confirms: [],
        pending: [],
        aliases: [],
      }
    // [prune RV-9] 文件不可读不回成功形态：确认序列诊断 RPC 的空 confirms 会被读成
    // 「确认丢失」——读失败回错误形态（对齐 history / subscribe 入口的 session_log_unreadable）。
    if (dump.readFailed !== undefined) {
      return this.ctx.sendError(ws, 'session_log_unreadable', sessionLogUnreadableMessage(dump.readFailed), msg.id, { sessionId })
    }
    return this.ctx.reply(ws, msg.id, 'session.logDump', dump)
  }

  /**
   * notice.append（chat-log T-b2，api.md「命令」节）：客户端发起的对话流提示行 → runtime
   * 产 notice 记录并发布。只允许 kind 'mobile-action'（taiji 自产提示由 runtime 自己产，
   * 不经本 RPC）；其余 kind 显式拒绝（invalid_payload），不静默接受越权帧。
   *
   * 语义保持（docs/chat-log-filelog/api.md）：同 runtime 生命周期内可得（提示记录随快照
   * 提示段回放），runtime 重启后消失（pi 无对应 entry，一次性通知语义，U10）。
   *
   * mobile 壳接线归 resync-entries 枝——本段只落 RPC 与 runtime 侧记录化。
   */
  private async handleNoticeAppend(msg: Extract<ClientMessage, { type: 'notice.append' }>, ws: WsType): Promise<void> {
    const { sessionId, kind, text, details } = msg.payload
    const invalid = noticeAppendValidationError(kind, text, details)
    if (invalid !== undefined) {
      return this.ctx.sendError(ws, invalid.code, invalid.message, msg.id, { sessionId })
    }
    const chatLog = this.ctx.sessionService.chatLog
    const tailReady = chatLog?.hasTailState?.(sessionId) ?? false
    if (chatLog === undefined || !tailReady) {
      return this.ctx.sendError(ws, NOTICE_APPEND_LOG_UNAVAILABLE, 'notice.append requires an initialized session tail reader', msg.id, { sessionId })
    }
    const bus = this.ctx.messageBus
    if (!bus) {
      // messageBus 未注入（理论不可达——组合根保证）：显式失败不留静默（失败要出声）。
      return this.ctx.sendError(ws, 'notice_append_unsupported', 'message bus not available', msg.id, { sessionId })
    }
    const afterOrdinal = chatLog.watermark?.(sessionId) ?? 0
    const frame = buildNoticeFrame(sessionId, {
      kind: 'mobile-action',
      text,
      ...(details !== undefined ? { details } : {}),
      afterOrdinal,
    })
    bus.publish(sessionId, frame)
    const payload = frame.payload as { key?: unknown }
    return this.ctx.reply(ws, msg.id, 'notice.append', {
      sessionId,
      key: typeof payload.key === 'string' ? payload.key : '',
      afterOrdinal,
    })
  }

  /**
   * client.ack（chat-log api.md「命令」节）：消费方回水位（无 reply）。
   *
   * [chat-log conflation-ack] 路由到 bus 出站合并层：更新该连接的已 ack 水位，追平扣留
   * 起点时只放行该连接被合并的同块 delta 批。合并判据 = ack 事实（`已 ack 水位 < 该批产生时的子代理
   * seq`），零定时器 / 零延迟窗口（ADR-0190）。
   */
  private async handleClientAck(msg: Extract<ClientMessage, { type: 'client.ack' }>, ws: WsType): Promise<void> {
    // console.debug 经 infra/logger 的 console monkey-patch tee 落盘（与显式 logger 同文件 /
    // 同级别 / 同轮转；transport 层不 value import infra，console 即其横切入口）。
    console.debug('[chat-log] client.ack', {
      sid: msg.payload.sessionId,
      watermark: msg.payload.watermark,
    })
    this.ctx.messageBus?.acknowledge?.(msg.payload.sessionId, msg.payload.watermark, ws as unknown as BusClient)
  }

  /**
   * body.subscribe（chat-log perf-batch 枝 P4，api.md「命令」节）：按需拉取某块正文
   * （思考链点开）。reply = `{ from: 0, text, closed }` 全量体；此后该连接的
   * `message.delta_batch` 携带该块 delta（出站过滤，bus.subscribeBody）。
   *
   * 读侧 = InflightTracker 的 W 时刻在飞块全量体。无尾读状态 / 块不在场（已定稿清理）→
   * `closed: true` + 空 text：调用方以 block_end / message_end 为准。
   */
  private async handleBodySubscribe(msg: Extract<ClientMessage, { type: 'body.subscribe' }>, ws: WsType): Promise<void> {
    const { sessionId, key, contentIndex } = msg.payload
    const block = this.ctx.sessionService.chatLog?.blockText?.(sessionId, key, contentIndex)
    this.ctx.messageBus?.subscribeBody?.(sessionId, ws as unknown as BusClient, key, contentIndex)
    return this.ctx.reply(ws, msg.id, 'body.subscribe', {
      sessionId,
      key,
      contentIndex,
      type: block?.type ?? 'thinking',
      from: 0,
      text: block?.text ?? '',
      closed: block?.closed ?? true,
    })
  }

  private async handleSessionUnsubscribe(msg: Extract<ClientMessage, { type: 'session.unsubscribe' }>, ws: WsType): Promise<void> {
    // wave:runtime-wiring（IF7）：取消订阅某 session 的 live 事件流。
    // 调 bus.unsubscribe 移除当前 ws 的订阅（减少不活跃 session 的 live push 开销）。
    // 不调也安全——ws 断开时 ConnectionManager.onClose → bus.unsubscribeAll 兜底。
    // reply 'message.status' { status: 'unsubscribed' }（ack 型，ReplyPayloadMap 已定 void//
    // reply message.status，与 message.abort/session.handoff 同模式——renderer register<void>
    // 不读 payload，取消订阅的副作用由后续 live 事件停发体现）。
    const { sessionId } = msg.payload
    const bus = this.ctx.messageBus
    if (!bus) {
      return this.ctx.sendError(ws, 'subscribe_unsupported', 'message bus not available', msg.id, { sessionId })
    }
    bus.unsubscribe(sessionId, ws as unknown as BusClient)
    return this.ctx.reply(ws, msg.id, 'message.status', { sessionId, status: 'unsubscribed' })
  }

  private async handleSessionGetTraceEntries(msg: Extract<ClientMessage, { type: 'session.getTraceEntries' }>, ws: WsType): Promise<void> {
    // session-trace（design D4 / A31 / A32）：A1 混合路由归 sessionService.getTraceEntries
    //（活跃 RPC + header 首行补读；非活跃文件直读 + sidecar；未落盘空态）。
    // 规则 7：reply payload 必带 sessionId（前端按 session 分区，缺 id 消息应被忽略）。
    const traceSid = msg.payload.sessionId
    try {
      const snapshot = await this.ctx.sessionService.getTraceEntries(traceSid)
      return this.ctx.reply(ws, msg.id, 'session.traceEntries', snapshot)
    } catch (e) {
      // 错误指向恢复动作：message 覆写槽拼指引，留痕仍记原始 errMsg（reportFailure 契约）
      return this.reportFailure(ws, msg.id, 'trace_fetch_failed', e, {
        scope: 'session.getTraceEntries',
        sessionId: traceSid,
        message: `Failed to load session trace: ${toErrorMessage(e)} — retry by reopening the Trace view; if it persists, check the session JSONL file is readable`,
      })
    }
  }

  private async handleSessionFetchCurrentSystemPrompt(msg: Extract<ClientMessage, { type: 'session.fetchCurrentSystemPrompt' }>, ws: WsType): Promise<void> {
    // session-trace（design §3.1 失败路径 / D2）：现取当前 system prompt。仅活跃
    // session 可用（非活跃无 pi 进程，错误 code 前端转友好文案）。规则 7：reply 带 sessionId。
    const fetchSid = msg.payload.sessionId
    try {
      const payload = await this.ctx.sessionService.fetchCurrentSystemPrompt(fetchSid)
      return this.ctx.reply(ws, msg.id, 'session.currentSystemPrompt', payload)
    } catch (e) {
      const code = (e as { code?: string }).code
      const errMsg = toErrorMessage(e)
      console.error(`[runtime] session.fetchCurrentSystemPrompt failed (code=${code ?? 'unknown'}):`, errMsg)
      // 错误指向恢复动作：非活跃 → 只活跃 session 可现取；busy → 稍后重试；超时 → 重试
      const hint = code === 'session_not_active'
        ? 'Only active sessions (with a running pi process) support fetching the current system prompt'
        : code === 'session_busy'
          ? 'Session is generating or compacting; retry after the current turn finishes'
          : 'Retry the fetch; if it persists, check the pi process is healthy'
      return this.ctx.sendError(ws, code ?? 'fetch_current_prompt_failed', errMsg, msg.id, { sessionId: fetchSid, hint })
    }
  }

  private async handleSessionGetCommands(msg: Extract<ClientMessage, { type: 'session.getCommands' }>, ws: WsType): Promise<void> {
    // renderer 切 session 后主动拉取命令（修复 broadcast 与订阅时序竞争）。
    // reply session.commands payload，renderer 收到后 events.dispatchSession 本地投递给 CommandPopover。
    const { sessionId } = msg.payload
    const commands = await this.ctx.sessionService.getCommands(sessionId)
    return this.ctx.reply(ws, msg.id, 'session.commands', { sessionId, commands })
  }

  private async handleSessionGetContext(msg: Extract<ClientMessage, { type: 'session.getContext' }>, ws: WsType): Promise<void> {
    // renderer 切 session 后主动拉取上下文用量（修复 broadcast 与订阅时序竞争）。
    // reply context.update payload（与广播/stateSnapshot 同形）。fetchContext 返回 null
    // （pi tokens=null 算不出，如 compaction 后未跑新 turn）时 reply 仅含 sessionId——
    // 字段缺失 = 无值（D1 协议收敛，context-consistency Phase 1；旧 0 fallback 已删：
    // 「未知」不得编码为 0）。
    const { sessionId } = msg.payload
    const payload = await this.ctx.sessionService.fetchContext(sessionId)
    return this.ctx.reply(ws, msg.id, 'context.update', payload ? { sessionId, ...payload } : { sessionId })
  }

  // ── 悬停详情卡消息计数 ──

  private async handleSessionGetMessageCount(msg: Extract<ClientMessage, { type: 'session.getMessageCount' }>, ws: WsType): Promise<void> {
    // renderer 悬停会话行时按需拉取（拉为主、推补充第一原则——不做订阅/推送）。handler 只
    // 透传：路径解析 + 流式计数全在 SessionRecords.getMessageCount（对齐 getPlanState 消费
    // 形态）。文件不存在（pi 延迟写入窗口）service 侧归 0；其余读失败走 reportFailure →
    // error envelope，renderer 收 error 后计数段占位不渲染。
    const { sessionId } = msg.payload
    const svc = this.ctx.sessionService
    if (!svc.getMessageCount) {
      // SessionService 未组装转发（仅测试最小 mock 形态，对齐 getPlanState 防御分支口径）
      // → 显式报错不留静默。
      return this.ctx.sendError(ws, 'message_count_unsupported', 'message count reader not available', msg.id, { sessionId })
    }
    try {
      const count = await svc.getMessageCount(sessionId)
      return this.ctx.reply(ws, msg.id, 'session.getMessageCount', { sessionId, count })
    } catch (e) {
      return this.reportFailure(ws, msg.id, 'message_count_failed', e, { scope: 'session.getMessageCount', sessionId })
    }
  }

  // ── 权威拉取与冷读（W2，session.getState）──

  /**
   * 按 sessionId 拉会话运行时状态（modelId / thinkingLevel）。
   *
   * handler 只透传：活/冷分派 + 两条文件定位分叉 + 冷读解析全在 SessionStateQuery
   * （对齐 getPlanState / getMessageCount 的 handler 透传形态）。三条实现约定落在
   * 查询服务内部（设计 §3.3.3 三个 spawn 风险点）：禁 ensureActive 代替 getClient、
   * live 分支只读实例快照不触发 restore、filePath 只准来自主会话两段扫描或 btw 线的
   * 注册表记录 / 存储树布局定位（禁 withEphemeralPi）。
   *
   * 错误形态：会话不存在（两段扫描 + btw 定位都未命中）= 结构化错误
   * SESSION_NOT_FOUND（不返回空对象伪装成功）；查询服务未装配（仅测试最小 mock 形态）
   * = session_state_query_unavailable，与 getPlanState 防御分支同口径。
   */
  private async handleSessionGetState(msg: Extract<ClientMessage, { type: 'session.getState' }>, ws: WsType): Promise<void> {
    const { sessionId } = msg.payload
    const query: SessionStateQuery | undefined = getSessionStateQuery()
    if (!query) {
      return this.ctx.sendError(
        ws,
        'session_state_query_unavailable',
        'session state query service not available',
        msg.id,
        { sessionId },
      )
    }
    try {
      const state = await query.getState(sessionId)
      return this.ctx.reply(ws, msg.id, 'session.getState', state)
    } catch (e) {
      // SESSION_NOT_FOUND 走结构化错误码（renderer 按 code 分流为「显式未知」）；
      // 其余（读文件失败等）归 session_get_state_failed，留痕同 reportFailure 口径。
      const code = (e as { code?: unknown })?.code === SESSION_NOT_FOUND
        ? SESSION_NOT_FOUND
        : 'session_get_state_failed'
      return this.reportFailure(ws, msg.id, code, e, { scope: 'session.getState', sessionId })
    }
  }

  /**
   * 通用列表查询（W4b，设计 §3.3.1/§5-W4b）。
   *
   * handler 只做「payload 透传 → reply」：surface / mainSessionId 两过滤参数的条目合成
   * （侧栏分组 + btw 线合成）全在 SessionListQueryService（session-list-query.ts）。
   * 与 config.sessions 的分工：后者是「无参全量查询 + 全量广播」双用消息（广播侧 28 处
   * 零参调用点不可传参），过滤维度只存在于本纯查询消息；reply 与 config.sessions 同形
   * （{ groups: SessionGroup[] }，无 archiveCount——角标是广播侧归档视图语义）。
   *
   * 防御分支对齐 getPlanState：listSessions 未组装（仅测试最小 mock 形态）→
   * session_list_unsupported 显式报错，不留静默空回复。
   */
  private async handleSessionList(msg: Extract<ClientMessage, { type: 'session.list' }>, ws: WsType): Promise<void> {
    const svc = this.ctx.sessionService
    if (!svc.listSessions) {
      return this.ctx.sendError(ws, 'session_list_unsupported', 'session list query not available', msg.id)
    }
    const groups = svc.listSessions({
      ...(msg.payload.surface !== undefined ? { surface: msg.payload.surface } : {}),
      ...(msg.payload.mainSessionId !== undefined ? { mainSessionId: msg.payload.mainSessionId } : {}),
    })
    return this.ctx.reply(ws, msg.id, 'session.list', { groups })
  }

  private async handleSessionRename(msg: Extract<ClientMessage, { type: 'session.rename' }>, ws: WsType): Promise<void> {
    await this.ctx.sessionService.renameSession(msg.payload.sessionId, msg.payload.name)
    this.ctx.reply(ws, msg.id, 'session.renamed', { sessionId: msg.payload.sessionId, name: msg.payload.name })
    // [E 程序触发点 #6] rename 后单会话 upsert（与 rename-fanout 双点由 publisher diff 吸收 ≤1 帧）。
    this.ctx.notifySessionChanged(msg.payload.sessionId)
  }

  private async handleSessionSetProject(msg: Extract<ClientMessage, { type: 'session.setProject' }>, ws: WsType): Promise<void> {
    // D14 语义修正：手动归类（SessionItem「归入项目」菜单）。
    // runtime 写 .project.json sidecar + 内存态同步，列表经摘要增量 upsert 刷新。
    await this.ctx.sessionService.setProject(msg.payload.sessionId, msg.payload.projectId)
    this.ctx.reply(ws, msg.id, 'session.setProject', {
      sessionId: msg.payload.sessionId,
      projectId: msg.payload.projectId,
    })
    // [E 程序触发点 #7] setProject 后单会话 upsert（projectId 字段变化 → diff 命中发帧）。
    this.ctx.notifySessionChanged(msg.payload.sessionId)
  }

  private async handleSessionImportCandidates(msg: Extract<ClientMessage, { type: 'session.importCandidates' }>, ws: WsType): Promise<void> {
    // 导入会话（import-session D5/u3 + 多源 §3.7）：候选列表（对话框打开/搜索/切目录，
    // renderer debounce 250ms）。reply 与 request 同名（u0b protocol 登记），payload/reply
    // 类型 SSOT = shared import-session.ts，此处只透传不做字段裁剪——payload.source
    //（含 sessionId/dbPath）随 payload 整体透传，路由在 ImportService 的 source 注册表内，
    // handler 对源零分支（缺省不传 = pi，存量调用行为不变）。
    const candidatesSvc = this.ctx.importService
    if (!candidatesSvc) {
      // importService 未注入（理论不可达——组合根必传），防御性报错（对齐 handoffService 惯例）。
      // 注：candidates payload 契约（ImportCandidatesRequest）无 sessionId 字段，error
      // envelope 无 sessionId 可带——C-comm-05 仅约束 payload 含 sessionId 的请求。
      return this.ctx.sendError(ws, 'import_unsupported', 'import service not available', msg.id)
    }
    try {
      const result = await candidatesSvc.listCandidates(msg.payload)
      return this.ctx.reply(ws, msg.id, 'session.importCandidates', result)
    } catch (e) {
      // ImportServiceError.code 透传（错误规格表权威清单）；非预期错误归 import_failed
      //（对齐 worktree handler 的「无 code 兜底」模式）。errorCodeOf 检查式读取：非 string
      // code 一律 undefined 走兜底。日志嵌 resolved code（reportFailure 形状之外，保留内联）。
      const code = errorCodeOf(e)
      const errMsg = toErrorMessage(e)
      console.error(`[runtime] session.importCandidates failed (code=${code ?? 'unknown'}):`, errMsg)
      return this.ctx.sendError(ws, code ?? 'import_failed', errMsg, msg.id)
    }
  }

  private async handleSessionImport(msg: Extract<ClientMessage, { type: 'session.import' }>, ws: WsType): Promise<void> {
    // 执行导入（D5 + 多源 §3.7）：互斥/校验/原子落地/sidecar/缓存失效全在 service 编排层
    //（按 payload.source 路由到对应 SessionImportSource，缺省 'pi'），handler 只负责 reply
    // 与广播；payload（含 source/sessionId/dbPath）整体透传不做字段裁剪。warning
    //（sidecar_failed / conversion_degraded）是成功 reply 的可选字段（r4-INFO，非 error
    // envelope），随 result 原样透传。
    const importSvc = this.ctx.importService
    if (!importSvc) {
      // sessionId 条件传递（ImportRequest.sessionId 可选，pi 源可不带）：与 server.ts 主
      // 分发错误信封同形态，C-comm-05 要求 error envelope 带 sessionId 供前端路由。
      return this.ctx.sendError(ws, 'import_unsupported', 'import service not available', msg.id, msg.payload.sessionId ? { sessionId: msg.payload.sessionId } : undefined)
    }
    // wire 帧 dbPath 白名单（MF-3-1 加固）：dbPath 在 wire 上是任意 WS 客户端可写字段，
    // 仅放行 zcodeImportDbAllowlist(dataDir) 封闭集合（隔离库/宿主库）；缺省 undefined =
    // source 侧动态推导，放行。校验在 transport 边界执行（不可信数据侧收尾），与源无关——
    // pi 源不消费 dbPath，带值即异常请求同拦。测试 fixture 库注入走 source deps 进程内
    // 通道（构造注入 getHostDbPath），不经 wire，不受本校验影响。
    const wireDbPath = msg.payload.dbPath
    if (wireDbPath !== undefined) {
      // typeof 检查先于集合成员判定：wire 帧类型标注 string，但 JSON 层可写任意形态
      if (typeof wireDbPath !== 'string' || !zcodeImportDbAllowlist(getDataDir()).includes(wireDbPath)) {
        return this.ctx.sendError(
          ws,
          'import_db_path_forbidden',
          'dbPath 不在允许的会话库路径集合内：请缺省不传（runtime 动态推导宿主库）后重试',
          msg.id,
          msg.payload.sessionId ? { sessionId: msg.payload.sessionId } : undefined,
        )
      }
    }
    try {
      const result = await importSvc.importSession(msg.payload)
      this.ctx.reply(ws, msg.id, 'session.import', result)
      // [E 程序触发点 #8] 导入成功后单会话 upsert（service 已 invalidateScanDirCache，
      // 不等 1s TTL）；reply 先于帧（对齐 session.create / session.setProject 惯例）。
      this.ctx.notifySessionChanged(result.sessionId)
    } catch (e) {
      // errorCodeOf 检查式读取（同 importCandidates 分支）：非 string code 一律 undefined 走兜底
      const code = errorCodeOf(e)
      const errMsg = toErrorMessage(e)
      console.error(`[runtime] session.import failed (code=${code ?? 'unknown'}):`, errMsg)
      return this.ctx.sendError(ws, code ?? 'import_failed', errMsg, msg.id)
    }
  }

  private async handleMessageSend(msg: Extract<ClientMessage, { type: 'message.send' }>, ws: WsType): Promise<void> {
    // 纯主 agent 通道：marker 半成品转发（subagent 字段 → sendSubagentMessage 拼 base64
    // 隐藏注释前缀）已废弃（composer 四符号设计 D2）——定向消息改走
    // session.subagentAction(message/start) 直达 subagent。旧 renderer 残留的 subagent
    // 键被解构忽略，不 resurrect marker 行为。
    // clientUuid（session-occupancy-send-closure D2）：客户端幂等 id 经 dispatcher 透传，
    // 拒绝广播（预检与 pi 转译两路）原样带回——renderer 消歧发送来源（flush 重放不重入队）。
    const { sessionId, content, images, clientUuid } = msg.payload
    // clientUuid 形态校验（消息域收敛，可选字段）：消息身份由 runtime 生成（intent-07），
    // 透传值收敛 shared isMessageId 单形态（裸 uuid）——畸形串 fail-closed 在受理之前
    //（delivery.submit / session.editAndResend 签发入口同谓词）。
    if (clientUuid !== undefined && !isMessageId(clientUuid)) {
      return this.ctx.sendError(ws, 'invalid_payload', 'message.send clientUuid must be a message id (bare uuid)', msg.id, { sessionId })
    }
    const result = await this.ctx.sessionService.sendMessage(sessionId, content, images, clientUuid)
    // D(round7-must-fix-3): hook 拦截时 dispatcher 已广播 message.error（错误气泡），
    // 此处必须走 error envelope（带 msg.id）让 renderer pending.reject，不得 reply success。
    // 否则 renderer 见 msg.id 且非 error → pending.resolve → composer 清空，与错误气泡矛盾。
    // [D-009] rejected（预检拒绝）：send.rejected 已广播，reply success 让 pending 干净 resolve（不双 toast）
    if (result.rejected) {
      return this.ctx.reply(ws, msg.id, 'message.status', { sessionId, status: 'rejected' })
    }
    if (result.blocked) {
      return this.ctx.sendError(ws, MESSAGE_BLOCKED_CODE, 'Message blocked by plugin hook', msg.id, { sessionId })
    }
    return this.ctx.reply(ws, msg.id, 'message.status', { sessionId, status: 'sent' })
  }

  private async handleMessageAbort(msg: Extract<ClientMessage, { type: 'message.abort' }>, ws: WsType): Promise<void> {
    // D(round5-must-fix-1): 必须回复 ack，否则 renderer pending.register(id) 的 Promise 永挂，pendingMap 泄漏无上限。
    // 与 message.send 对称，走 message.status 回复。
    const abortSid = msg.payload.sessionId
    // P2-2 失效链：turn abort 级联解散挂起交互（审批 select / 执行方式 form / ask-user），
    // 响应永不可达——摘除 runtime pending 缓存 + 广播失效帧，renderer 移除本屏请求
    //（「忽略」按钮的审批条消失即由本链驱动）。
    // D6（plan-mode-state-machine F4①）失效帧前置 + try/finally 补摘：
    // ① 前置路径 = 「失效帧必达」的唯一保障——invalidate 是纯本地缓存操作 + 广播（空清单
    //    不发布、重复摘除天然幂等，不产生第二帧），无依赖 abort 结果；同步执行先于下方
    //    await abort，故 abort 抛错（getClientOrThrow 不在 dispatcher try 内 / RPC 阶梯）
    //    时失效帧已发布，renderer 不留僵尸 ready。先行执行同时使 abort RPC 60s 超时阶梯
    //    期间失效帧不迟到（不采用形态：只补 try/finally 不调序——分钟级阶梯期间失效帧仍
    //    迟到，renderer 65s backstop 先报错）。
    // ② finally 路径不承担必达（abort 抛错时它对帧无增量、空转）；它覆盖前置路径管不到的两类
    //    形态：前置 invalidate 自身抛错时的重试、abort 在途窗口内新到挂起的追加摘除
    //    （窗口内新挂起不会被前置路径摘除，只能在 abort 后补摘；server 侧空清单不发布，
    //    补摘无挂起时零成本）。abort 极端失败的其余行为（异常传播、不 reply ack）保持
    //    不变（D6「行为不变、概率不增」）。判别断言见 session-message-handler-plan.test.ts。
    try {
      this.ctx.invalidatePendingUiRequests(abortSid, 'turn-aborted')
      await this.ctx.sessionService.abort(abortSid)
    } finally {
      this.ctx.invalidatePendingUiRequests(abortSid, 'turn-aborted')
    }
    return this.ctx.reply(ws, msg.id, 'message.status', { sessionId: abortSid, status: 'aborted' })
  }

  private async handleMessageBash(msg: Extract<ClientMessage, { type: 'message.bash' }>, ws: WsType): Promise<void> {
    // 与 message.send 对称：调 dispatcher.sendBash → 回执携带执行状态（bash 投递可靠性契约）。
    // 回执是「命令是否已执行」的权威判定（started/settled/rejected + 可选失败原因 error），
    // 消费方（useChat.sendBash）据它决定是否恢复 !command 草稿——不依赖推送帧是否到达
    // （帧丢失不再致「未执行」误判 → 草稿恢复 → 命令双执行）。
    // 失败不再走 error envelope（error envelope 会让 pending.reject，消费方拿不到执行状态）：
    // 失败原因随回执 error 携带；对话流呈现继续由 message.bashStart/bashResult/message.error
    // 广播（dispatcher 各收尾点）承担。实际 bash 输出经广播通道推回（fire-and-forget）。
    const { sessionId, command, excludeFromContext } = msg.payload
    const result = await this.ctx.sessionService.sendBash(sessionId, command, excludeFromContext)
    return this.ctx.reply(ws, msg.id, 'message.status', {
      sessionId,
      status: result.status,
      ...(result.error !== undefined ? { error: result.error } : {}),
    })
  }

  private async handleMessageAbortBash(msg: Extract<ClientMessage, { type: 'message.abortBash' }>, ws: WsType): Promise<void> {
    // 与 message.abort 对称：调 dispatcher.abortBash → 按 abort_bash 实际发送结果回执
    // （P6 断言④回执真实化）。sent=true（abort_bash 已发出且 pi 确认取消）→ reply
    // message.status{aborted}；sent=false（检查短路：无 bash 在跑且无孤儿标记，或
    // abort_bash 发送失败）→ 不得谎报 aborted，走 error envelope（renderer useChat.abortBash
    // catch → markStreamingBashError 内联呈现兜底，chat-flow R4 后无 toast）。兜底终态经独立帧 message.bashAborted 广播推回
    // （msg-pipeline-debloat D4-3 帧类型化，dispatcher.abortBash 兜底广播），不依赖 reply。
    const abortBashSid = msg.payload.sessionId
    const abortResult = await this.ctx.sessionService.abortBash(abortBashSid)
    if (!abortResult.sent) {
      return this.ctx.sendError(ws, 'abort_bash_not_sent', 'No bash execution to abort', msg.id, { sessionId: abortBashSid })
    }
    return this.ctx.reply(ws, msg.id, 'message.status', { sessionId: abortBashSid, status: 'aborted' })
  }

  // ── delivery 域（投递所有权内核 D5，u3a）────────────────────────────────
  //
  // 六 RPC = 内核适配器（u2 registry）的协议范围：handler 只做「payload 校验 → 委托 →
  // reply」，lane 判定 / 队列收回 / 判重全在 registry（D1 单一判定源）。
  // 帧单发（msg-pipeline-debloat D4-4）：RPC 入口不再 sync()——内核每次真实变更经
  // onChange 内联同步发一帧（先于 reply 到达 renderer，reply 语义落地时 UI 状态已在位），
  // 无变更零帧；订阅装配与首配快照唯一入口 = session.subscribe（本文件 handleSessionSubscribe，
  // [HISTORICAL] 约束 7 的主动拉取机制）。RPC 入口重发已删：同一变更 sync 幂等再发一帧
  // = 常态双发（浪费 + 「同一状态两帧」的消费者歧义）。

  private async handleDeliverySubmit(msg: Extract<ClientMessage, { type: 'delivery.submit' }>, ws: WsType): Promise<void> {
    const { sessionId, content, images, segments, intent } = msg.payload
    const registry = this.requireDeliveryRegistry(ws, msg, sessionId)
    if (!registry) return
    // 字段校验（协议范围防御；[消息域重构] 请求载荷不再携带 clientUuid——消息身份由
    // registry 签发，回执返回 messageId；畸形串不可能再从 wire 进入出站标记）。
    // 校验段纯函数化（metrics 门：单函数圈复杂度 ≤15）；行为不变。
    const payloadError = deliverySubmitPayloadError(sessionId, content, intent)
    if (payloadError) {
      return this.ctx.sendError(ws, 'invalid_payload', payloadError.message, msg.id, { sessionId })
    }
    // 受理入口经 sessionService.sendMessage（「入口 touch + BeforeSend hook + 命令短路 /
    // 模板展开 + 内核提交」的唯一组合点）——hook 与 `/` 分型属受理阶段（hook 是用户意图
    // veto/transform 一次语义，挂在提交入口而非内核投递执行点：重投不得重复过 hook）；
    // extension 命令短路在此同步终局（不进 outbox，回执 isCommand=true）。
    const outcome = await this.ctx.sessionService.sendMessage(sessionId, content, images, undefined, undefined, intent)
    if (outcome.blocked) {
      // hook 否决：dispatcher 已广播 message.error（错误气泡），此处走 error envelope（带
      // msg.id）让 renderer 回滚乐观气泡——与 message.send blocked 先例同构，不得 reply success。
      return this.ctx.sendError(ws, MESSAGE_BLOCKED_CODE, 'Message blocked by plugin hook', msg.id, { sessionId })
    }
    const result = outcome.receipt
    if (!result) {
      return this.ctx.sendError(ws, 'delivery_unsupported', 'delivery registry not available', msg.id, { sessionId })
    }
    const receipt = submitReceiptOf(result)
    // segments 快照登记（MF-1-2 / ADR-0043）：受理回执后按 messageId 交注册表持有，
    // cancel 回草稿时随全文返回。[接缝 registry-rewrite] segments sidecar 直写归 registry
    // 受理面（新接口），本通道仅在注册表仍暴露 attachSegments 时转发；缺席 = 直写已在
    // 受理内完成，跳过不重写（[消息域重构] writeSegments 旧兼容通道已随 RPC 删除）。
    if (Array.isArray(segments) && segments.length > 0) {
      attachSegmentsIfSupported(registry, sessionId, receipt.messageId, segments)
    }
    // 受理口径（D9⑤）：submit 同步返回（lane + 条目态），不等底层送达——内核 FIFO 无界，
    // 正常路径无拒绝态（send.rejected 退役归 u5；hook 否决发生在受理之前，不构成受理拒绝）。
    // 受理失败经 registry 侧广播 + 日志。帧经内核 onChange 单发（D4-4），先于本 reply。
    // [G3③ pi1-disposition-chat-flow] isCommand（命令短路判定结果随受理回执返回，向后
    // 兼容可选字段）：前端据此对命令条目不挂 30s 空窗计时器（U2⑤）；收尾凭据 =
    // session.deliveryHandled 终局通知或错误回执。
    return this.ctx.reply(ws, msg.id, 'delivery.submit', {
      // [消息域重构] wire 字段名已收口为 messageId（值 = runtime 签发领域 id）
      messageId: receipt.messageId,
      // 受理时刻条目态（映射缺席兜底 'queued'，不谎报终态）
      state: receipt.state ?? 'queued',
      lane: receipt.lane ?? 'direct',
      ...(receipt.isCommand === true ? { isCommand: true } : {}),
    })
  }

  private async handleDeliveryCancel(msg: Extract<ClientMessage, { type: 'delivery.cancel' }>, ws: WsType): Promise<void> {
    const { sessionId, messageId } = msg.payload
    const registry = this.requireDeliveryRegistry(ws, msg, sessionId)
    if (!registry) return
    if (typeof sessionId !== 'string' || sessionId === '' || typeof messageId !== 'string' || messageId === '') {
      return this.ctx.sendError(ws, 'invalid_payload', 'delivery.cancel requires non-empty sessionId and messageId', msg.id, { sessionId })
    }
    // queued/failed 本地移除；in-flight 走 clear_queue 收回-重投（D3 复用对账路径）。
    // 不可撤（已 delivered / 收回失败）→ cancelled:false + reason（§3.4），条目由对账器兜底。
    const outcome = await registry.cancel(sessionId, messageId)
    // content 剥除出站裸标记（草稿恢复是用户侧文本，投递元数据不进输入框；u3c restoreDraft 直取）
    const content = outcome.cancelled && outcome.content !== undefined ? stripDeliveryMarkers(outcome.content) : undefined
    // segments 快照（MF-1-2）：提交时经 attachSegments 持有的原始 segments，撤销成功才返回
    // （渲染侧按 ADR-0043 Segment[] 整段恢复 chips；无快照的条目不带键 → 纯文本恢复链）
    return this.ctx.reply(ws, msg.id, 'delivery.cancel', {
      messageId,
      cancelled: outcome.cancelled,
      ...(content !== undefined ? { content } : {}),
      ...(outcome.cancelled && outcome.segments !== undefined ? { segments: outcome.segments } : {}),
      ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
    })
  }

  private async handleDeliveryDrain(msg: Extract<ClientMessage, { type: 'delivery.drain' }>, ws: WsType): Promise<void> {
    const { sessionId } = msg.payload
    const registry = this.requireDeliveryRegistry(ws, msg, sessionId)
    if (!registry) return
    if (typeof sessionId !== 'string' || sessionId === '') {
      return this.ctx.sendError(ws, 'invalid_payload', 'delivery.drain requires a non-empty sessionId', msg.id, { sessionId })
    }
    // 全量回收（D10/V11，forceQuit 专用）：kernel drain 同步取回全部未终态条目文本（发送序）；
    // registry 侧尽力 clear_queue 清 pi 槽位（滞留清理，session 即将销毁 → 不再收养投递）。
    const drained = registry.drain(sessionId)
    return this.ctx.reply(ws, msg.id, 'delivery.drain', {
      sessionId,
      entries: drained.map((d) => ({
        messageId: d.clientUuid,
        content: stripDeliveryMarkers(d.content),
        ...(d.segments !== undefined ? { segments: d.segments } : {}),
      })),
    })
  }

  private async handleDeliveryResync(msg: Extract<ClientMessage, { type: 'delivery.resync' }>, ws: WsType): Promise<void> {
    const { sessionId } = msg.payload
    const registry = this.requireDeliveryRegistry(ws, msg, sessionId)
    if (!registry) return
    if (typeof sessionId !== 'string' || sessionId === '') {
      return this.ctx.sendError(ws, 'invalid_payload', 'delivery.resync requires a non-empty sessionId', msg.id, { sessionId })
    }
    // 重连重报缩为「返回当前 pending 投影」（消息域收敛）：对账/判重语义退役——条目状态
    // 权威源 = session.delivery 全量快照帧（last-value 单源，重连 session.subscribe 的
    // 首配快照 + onChange 增量帧）；同 id 重发幂等由 registry 按 messageId 在册判定
    // （新 id 即新消息），本 reply 只带当前仍 pending 的条目 id 供调用方对账本地残留。
    const handle = registry.getDelivery(sessionId)
    const deduped = handle
      ? handle.projection().entries.filter((e) => e.state === 'pending').map((e) => e.id)
      : []
    return this.ctx.reply(ws, msg.id, 'delivery.resync', { sessionId, deduped })
  }

  /** 条目全文取回（chat-flow-consistency D6）：✎ 编辑预填只读通道，条目不动。 */
  private async handleDeliveryPeek(msg: Extract<ClientMessage, { type: 'delivery.peek' }>, ws: WsType): Promise<void> {
    const { sessionId, messageId } = msg.payload
    const registry = this.requireDeliveryRegistry(ws, msg, sessionId)
    if (!registry) return
    if (typeof sessionId !== 'string' || sessionId === '' || typeof messageId !== 'string' || messageId === '') {
      return this.ctx.sendError(ws, 'invalid_payload', 'delivery.peek requires non-empty sessionId and messageId', msg.id, { sessionId })
    }
    const outcome = registry.peek(sessionId, messageId)
    if (!outcome) {
      return this.ctx.reply(ws, msg.id, 'delivery.peek', { messageId, found: false })
    }
    // content 剥除出站裸标记（编辑预填是用户侧文本——cancel reply 同口径，单点剥离）
    const content = outcome.content !== undefined ? stripDeliveryMarkers(outcome.content) : undefined
    return this.ctx.reply(ws, msg.id, 'delivery.peek', {
      messageId,
      found: true,
      ...(content !== undefined ? { content } : {}),
      ...(outcome.segments !== undefined ? { segments: outcome.segments } : {}),
    })
  }

  /** 原位编辑（chat-flow-consistency D6）：发送侧替换条目内容且排队位置保持不变。 */
  private async handleDeliveryEdit(msg: Extract<ClientMessage, { type: 'delivery.edit' }>, ws: WsType): Promise<void> {
    const { sessionId, messageId, content, segments } = msg.payload
    const registry = this.requireDeliveryRegistry(ws, msg, sessionId)
    if (!registry) return
    if (typeof sessionId !== 'string' || sessionId === '' || typeof messageId !== 'string' || messageId === '' || typeof content !== 'string' || content.trim() === '') {
      return this.ctx.sendError(ws, 'invalid_payload', 'delivery.edit requires non-empty sessionId, messageId and content', msg.id, { sessionId })
    }
    // segments 快照随替换更新（仅接受数组形态，同 delivery.submit 的 JSON 防御先例）
    const outcome = await registry.edit(sessionId, messageId, {
      content,
      ...(Array.isArray(segments) && segments.length > 0 ? { segments } : {}),
    })
    return this.ctx.reply(ws, msg.id, 'delivery.edit', { messageId, ...outcome })
  }

  // ── 消息撤回（message-revoke 设计 §3.3 D2，U4）────────────────────────────

  private async handleSessionRevokeMessage(msg: Extract<ClientMessage, { type: 'session.revokeMessage' }>, ws: WsType): Promise<void> {
    // handler 只透传 payload 字段（七步编排全在 RevokeOrchestrator）；reply 直接透传
    // SessionRevokeMessageReply（revoked:true + content / revoked:false + error 六码）。
    // 领域回执不走 error envelope——错误码驱动 renderer 置灰 / toast / 刷新建议（D8
    // 呈现列）；此处 catch 只收尾编排 throw（组合根装配缺失类运行时异常）。
    const { sessionId, targetId } = msg.payload
    if (typeof sessionId !== 'string' || sessionId === '' || typeof targetId !== 'string' || targetId === '') {
      return this.ctx.sendError(ws, 'invalid_payload', 'session.revokeMessage requires non-empty sessionId and targetId', msg.id, { sessionId })
    }
    const revoke = this.ctx.sessionService.revokeMessage
    if (!revoke) {
      // SessionService 未组装转发（仅测试最小 mock 形态，对齐 getPlanState 防御分支口径）
      // → 显式报错不留静默。
      return this.ctx.sendError(ws, 'revoke_unsupported', 'revoke orchestrator not available', msg.id, { sessionId })
    }
    try {
      const reply = await revoke.call(this.ctx.sessionService, sessionId, targetId)
      return this.ctx.reply(ws, msg.id, 'session.revokeMessage', reply)
    } catch (e) {
      return this.reportFailure(ws, msg.id, 'revoke_failed', e, { scope: 'session.revokeMessage', sessionId })
    }
  }

  // ── 编辑重发（edit-resend 设计）────────────────────────────────────────────

  private async handleSessionEditAndResend(msg: Extract<ClientMessage, { type: 'session.editAndResend' }>, ws: WsType): Promise<void> {
    // handler 做「payload 校验 → 调编排 → 按 EditResendOutcome 映射 reply / envelope →
    // segments 快照登记」（挂点表职责边界）；编排全在 EditResendOrchestrator。领域失败臂
    //（撤回六码 + content-blocked 第七码，P-04-01 wave-1）与成功臂同走 reply（领域回执），
    // 编排失败点自述 reason 短句透传（P-05-04 wave-1——前端 toast 原因段数据源）；
    // 'blocked' / 'kernel-unwired' 是 runtime 内部标记码，翻译为 error envelope（与
    // delivery.submit 同码；c2 重排后两码都发生在受理阶段——树未动族，core 收敛 =
    // 重拉 history + sendFailed toast 承载原因，不再分流「树已回退 / 未回退」两族）。
    const { sessionId, targetId, content, messageId, segments } = msg.payload
    if (
      typeof sessionId !== 'string' || sessionId === '' ||
      typeof targetId !== 'string' || targetId === '' ||
      typeof content !== 'string' || content === '' ||
      !isMessageId(messageId)
    ) {
      // messageId 形态校验（shared isMessageId 单点；[消息域重构] wire 字段名 clientUuid
      // 已收口为 messageId）：签发入口创建内核条目 id 与出站标记身份——畸形串会让标记携带
      // 任意文本进模型上下文（不过 BeforeSend hook）且条目滞留非终态。fail-closed 在任何树
      // 操作 / 受理之前；不校验 targetId（live 态消息 id 与重开态 pi entryId 两空间，形态分派
      // 归 locateTarget）。
      return this.ctx.sendError(ws, 'invalid_payload', 'session.editAndResend requires non-empty sessionId, targetId, content and messageId of form <uuid>', msg.id, { sessionId })
    }
    const editAndResend = this.ctx.sessionService.editAndResend
    if (!editAndResend) {
      // SessionService 未组装转发（仅测试最小 mock 形态，对齐 revoke_unsupported 防御分支口径）
      // → 显式报错不留静默。
      return this.ctx.sendError(ws, 'edit_resend_unsupported', 'edit-resend orchestrator not available', msg.id, { sessionId })
    }
    try {
      const outcome = await editAndResend.call(this.ctx.sessionService, sessionId, targetId, content, messageId)
      if (!outcome.ok) {
        return this.replyEditAndResendFailure(ws, msg.id, sessionId, outcome)
      }
      return this.replyEditAndResendSuccess(ws, msg.id, sessionId, segments, outcome.receipt)
    } catch (e) {
      return this.reportFailure(ws, msg.id, 'edit_resend_failed', e, { scope: 'session.editAndResend', sessionId })
    }
  }

  /**
   * editAndResend 失败臂映射（cyc 拆分，语义逐字保持）：领域码（撤回六码 + content-blocked）
   * 走 reply 领域回执；'blocked' / 'kernel-unwired' 内部标记码翻译为 error envelope
   *（与 delivery.submit 同码）。
   */
  private async replyEditAndResendFailure(
    ws: WsType,
    msgId: string | undefined,
    sessionId: string,
    outcome: Extract<EditResendOutcome, { ok: false }>,
  ): Promise<void> {
    if (outcome.error === 'blocked') {
      // hook 否决：dispatcher 已广播 message.error（错误气泡，载荷含 hook 真实拒绝
      // 原因）；c2 收敛改重拉后气泡被基线抹掉，core 在重拉前从气泡捕获原因进 toast
      // 原因段（R1-04 wave-3）——envelope message 为静态串兜底（sendMessage 回执面
      // 只回 'hook-blocked' 码，dispatcher 在禁改清单，原文不经此层）。
      this.ctx.sendError(ws, MESSAGE_BLOCKED_CODE, 'Message blocked by plugin hook', msgId, { sessionId })
      return
    }
    if (outcome.error === 'kernel-unwired') {
      // 内核未接线（组合根异常形态）：delivery.submit handler 的 receipt 缺席分支同码。
      this.ctx.sendError(ws, 'delivery_unsupported', 'delivery registry not available', msgId, { sessionId })
      return
    }
    const reply: SessionEditAndResendReply = { sessionId, edited: false, error: outcome.error, reason: outcome.reason }
    this.ctx.reply(ws, msgId, 'session.editAndResend', reply)
  }

  /**
   * editAndResend 成功臂（cyc 拆分，语义逐字保持）：segments 快照登记 + reply 成功臂构造。
   */
  private replyEditAndResendSuccess(
    ws: WsType,
    msgId: string | undefined,
    sessionId: string,
    segments: unknown,
    receipt: DeliverySubmitResult,
  ): void {
    const view = submitReceiptOf(receipt)
    // segments 快照登记（MF-1-2 / ADR-0043，delivery.submit 同款）：受理回执后按 messageId
    // 交注册表持有，cancel 回草稿时随全文返回。[接缝 registry-rewrite] 直写归 registry
    // 受理面，仅在注册表仍暴露 attachSegments 时转发（delivery.submit 同款）。
    if (Array.isArray(segments) && segments.length > 0) {
      attachSegmentsIfSupported(this.ctx.deliveryRegistry, sessionId, view.messageId, segments)
    }
    const reply: SessionEditAndResendReply = {
      sessionId,
      edited: true,
      submit: {
        // [消息域重构] wire 字段名已收口为 messageId（值 = runtime 签发领域 id）
        messageId: view.messageId,
        state: view.state ?? 'queued',
        lane: view.lane ?? 'direct',
        ...(view.isCommand === true ? { isCommand: true } : {}),
      },
    }
    this.ctx.reply(ws, msgId, 'session.editAndResend', reply)
  }

  /**
   * 手动压缩触发（C2 /compact 后台化）：受理即 reply（压缩本体在 pi 进程后台执行，
   * 完成事实经 smart-context 落盘信号链（对话流分界行）与完成通知到达，不经请求级
   * 回执承载）。本 handler 负责把指令送达 pi（compactBackground 内 sendSystemCommand
   * requireCommand 在册校验 fail-closed——smart-context 扩展未加载时命令串不进模型，
   * 拒发经 compact_start_failed error envelope 回执）。扩展侧判定结果（启动成功 /
   * 进行中幂等 / 启动失败）经 smart-context 通知通道呈现（失败回执即时投递）。
   */
  async handleSessionCompactBackground(msg: Extract<ClientMessage, { type: 'session.compactBackground' }>, ws: WsType): Promise<void> {
    const compactId = msg.payload.sessionId
    // 成功 / 失败两路都必须携带 msg.id 回复，否则 renderer pending.register(msg.id) 的
    // Promise 永挂、pendingMap 无上限泄漏（旧 session.compact 同款约束，D round7-must-fix-4）。
    try {
      await this.ctx.sessionService.ensureActive(compactId)
    } catch (e) {
      return this.ctx.sendError(ws, 'compact_start_failed', 'Failed to restore session for compact: ' + (toErrorMessage(e)), msg.id, { sessionId: compactId })
    }
    try {
      await this.ctx.sessionService.compactBackground(compactId, msg.payload.customInstructions)
    } catch (e) {
      return this.ctx.sendError(ws, 'compact_start_failed', toErrorMessage(e), msg.id, { sessionId: compactId })
    }
    return this.ctx.reply(ws, msg.id, 'session.compactBackground', { sessionId: compactId })
  }
}
