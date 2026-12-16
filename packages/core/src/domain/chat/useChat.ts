/**
 * useChat —— chat 业务编排（P3 chat 域 w5，createUseChat factory，core 平台无关）。
 *
 * [归位] 迁自 renderer composables/features/useChat.ts（563 行）。原样迁移 + deps 注入：
 * api 调用经 ChatApiPort（IF6）；session.* 事件处理经 sessionStore（SessionStoreLike）；
 * toast/t/useCompactQueue 经 UseChatDeps 注入。core 不 import @/api / @/stores / @/composables。
 * renderer composables/features/useChat.ts 改为薄包装（useChat()=createUseChat(rendererDeps)），
 * 20 个消费方零 import 改动（对齐 w4 createChatStore + defineStore wrapper 模式）。
 *
 * 数据流链（plan-frontend §3 UC-2）：
 *   Composer → useChat.send → store.appendUser + api.chat.send
 *            → api.transport.send(ws) → mock 回流 ServerMessage
 *            → api.events.streamSubscribe → store.applyMessageEvent（message.* 单一入口）
 *            → MessageStream 响应式渲染 + useVirtuaFollow.followIfStuck
 *
 * hydrate：历史注入的生产通路 = session 域 reconcile（use-session 三处点击切入统一入口，
 * store.hydrate 消费，含图片落盘编排）。messages 为 applyEntry reducer 重放派生视图（W20 D5）。
 *
 * abort：调 api.chat.abort（方法存在，中断流转 DEFERRED G-025）。
 */
import type { Segment, ServerMessage, ServerMessageUnion, MessageBlockedCode } from '@taiji/shared'
import { segmentsToPrompt, restoreRevokedDraft, markerLiteral, MESSAGE_BLOCKED_CODE, VID_RPC_REJECTED_CODE } from '@taiji/shared'
import {
  subscribeSession,
  subscribeSessionFromOrdinal,
  clearSubscription,
  invalidateSubscription,
  resetSubscriptionStates,
  getSubscriptionState,
  isSubscribeReplaying,
} from '../../coordination/subscription-state'
import type { ChatStoreInstance } from './store'
import { historyWindowFromReply, snapshotMetaFromReply } from './truncated-window'
import { isVirtualKey } from './lru'
import { disposeImageCacheForSession } from './image-cache'
import { disposeImageSourceForSession } from './image-source-resolver'
import { disposeArtifactPreviewForSession } from './artifact-preview'
import { toErrorMessage } from '../../utils/error-message'
import { issueMessageClientUuid } from './message-client-uuid'
import type { EnsureStreamSubDeps, SessionLiveStateLike, SessionStoreLike, UseChatDeps } from './use-chat-types'
import type { DeliveryFrameEntry, DeliveryCancelReply, DeliverySubmitReply } from './api-port'
import type { RevokeMessageErrorCode } from '@taiji/shared'
import { createDevOnceFrameWarn } from './effects/registry'
import {
  replaceDeliveryProjection,
  captureMorphSegments,
  clearDeliveryProjection,
  resetDeliveryProjectionForTest,
  findDeliveryEntry,
} from './effects/user-delivery'

// 类型契约原样迁 use-chat-types.ts（max-lines 行为保持抽取，纯类型零运行时）；
// re-export 保持既有 import 路径（domain/chat/index.ts 与 __tests__ 经 './useChat'
// 消费）零改动。[u3b] SubmitQueuedEntryDeps 已随 defer flush 退役摘除。
export type {
  EnsureStreamSubDeps,
  SessionLiveStateLike,
  SessionStoreLike,
  UseChatDeps,
} from './use-chat-types'

/**
 * subagent 占位 chip 自动 slug 的进制（base36：0-9a-z）——时间戳编码更紧凑；
 * slug 仅作展示/唯一标识（用户无感自动生成），无需可读性。
 */
const SUBAGENT_SLUG_RADIX = 36

/**
 * [U5 消息撤回 D8] revokeMessage 六错误码 → toast 文案 key 映射（D8 错误规格表呈现列为
 * SSOT——改码/改呈现先改设计表再同步此处）。busy 用 D2 附带裁决同款文案（按钮置灰是第一
 * 道防线，服务端 busy 到达 = 置灰漏网的服务端兜底）。
 */
const REVOKE_ERROR_TOAST_KEYS: Record<RevokeMessageErrorCode, string> = {
  busy: 'composable.revokeBusy',
  'no-mapping': 'composable.revokeNoMapping',
  'extension-missing': 'composable.revokeExtensionMissing',
  'nav-failed': 'composable.revokeNavFailed',
  'pi-reclaimed': 'composable.revokePiReclaimed',
  'workflow-running': 'composable.revokeWorkflowRunning',
}

/**
 * [edit-resend] editAndResend 错误码 → toast 文案 key 映射（B10，失败收敛表「按码映射」
 * 列的 SSOT；码闭集 = 撤回六码 RevokeMessageErrorCode + 'content-blocked'（P-04-01 wave-1
 * 修复新增的编辑稿载荷形态守卫码）。新键集 editResendFailed*（Q6 已裁决：文案指向编辑，
 * 不写「撤回」——失败的动作用户感知是编辑重发，撤回文案会误导）。
 */
const EDIT_RESEND_ERROR_TOAST_KEYS: Record<RevokeMessageErrorCode | 'content-blocked', string> = {
  busy: 'composable.editResendBusy',
  'no-mapping': 'composable.editResendNoMapping',
  'extension-missing': 'composable.editResendExtensionMissing',
  'nav-failed': 'composable.editResendNavFailed',
  'pi-reclaimed': 'composable.editResendPiReclaimed',
  'workflow-running': 'composable.editResendWorkflowRunning',
  'content-blocked': 'composable.editResendContentBlocked',
}

/**
 * [edit-resend] 内核未接线 envelope 码（delivery.submit handler 与 editAndResend handler
 * 对 receipt 缺席落同一码；runtime 侧无 shared 常量——字面量与 runtime handler 同源手抄，
 * 现状先例 session-message-handler.ts 'delivery_unsupported' 同形态）。
 */
const DELIVERY_UNSUPPORTED_CODE = 'delivery_unsupported'

/**
 * [edit-resend] 编排抛错 envelope 码（A-01-05 wave-1 修复）：handler catch 对编排 throw 的
 * 兜底码——含复核通过（树已回退）之后的抛错形态，不在「树未变抑制 toast」族，catch 段按
 * 重拉 + toast 处置（nav-failed 同文案：树状态不确定/已回退，重试语义一致）。
 */
const EDIT_RESEND_FAILED_CODE = 'edit_resend_failed'

/**
 * [edit-resend] editAndResend 的其余已分类 envelope 码闭集（失败收敛表「其他已分类 envelope」
 * 行的重拉族成员——树未回退/装配层失败，runtime 无树变更呈现）。message_blocked /
 * delivery_unsupported 不在列：两码在 catch 前置分支按「受理阶段、树未动」族先行处理
 *（c2 wave-2.5——重拉 + 回填 + toast，hook 否决/未接线发生在信令之前）；edit_resend_failed
 * 不在列：A-01-05 wave-1 修复移入「重拉 + toast」族（上方专用分支）。
 * 传输级判别复用 isTransportLevelFailure（code 缺失/不在列 = transport 级 → toast 兜底）。
 */
const EDIT_RESEND_CLASSIFIED_CODES: readonly string[] = [
  'invalid_payload',
  'edit_resend_unsupported',
]

/**
 * 会话级流式订阅表（sessionId → 取消函数）。
 *
 * [HISTORICAL] 为什么不能 per-send 订阅：
 *   原 send() 在 `await chatApi.send()` resolve 后于 finally 里 unsub。但服务端 message.send
 *   在 pi ack（prompt 已接收，非生成完成）即回 message.status{sent}，rpc-client.prompt()
 *   明确「resolves when pi acknowledges receipt (not when generation completes)」。
 *   故 finally 在首个 chunk 到达前就拆订阅 → 流式事件全丢。
 *   改为会话级长订阅：首次 send 时订阅一次，由 message_start/complete/error 驱动 streaming 状态，
 *   不在 ack 时拆订阅。
 *
 * [w5 clarify Q1 / TD2] 保持模块级 Map（不套 useSessionScopedState）：useChat 是「全局 sid
 * 协调器」（所有方法显式接收 sid，无 sidRef），与 core coordination/subscription-state.ts
 * 同模式（ADR-0049 例外：模块级单例 Map + 测试 reset）。useSessionScopedState 契约要求
 * sidRef + reactive 容器，useChat 无 sidRef 且记录的是 unsub 函数（非 reactive 状态），
 * 强行套用破坏消费方签名 + 语义错位（w4 retrospect 教训 #3：handoff 范式要求需结合代码
 * 所在层判断适用性）。
 */
// taste:allow-no-data-owner W24-EX-A（ADR-0049 全局 sid 协调器/订阅注册基建，登记草稿）：会话级流订阅表（ADR-0049 例外：全局 sid 协调器模块级 Map，上方注释已述）
const streamSubscriptions = new Map<string, () => void>()

// [u4d-truncated-ui] [HISTORICAL] W4/N1 的 historyTruncatedSessions（ref<Set>，尾读截断
// →「加载更多」显隐）已退役：截断事实的 SSOT 迁为 chat store 截断窗口状态（truncated-window.ts，
// truncated/loadedTurns/totalTurnsEstimate 三字段随 u4b session.history 响应写入），布尔显隐
// 由 hasMoreHistory 派生读——同一 truncated 事实不再两处存储。

/**
 * RPC 失败的 toast 抑制判别（msg-pipeline-debloat D4-2）：按 error envelope 分类码路由，
 * 不依赖事件到达顺序推断。
 *
 * envelope 携带 runtime 分类码（MessageBlockedCode，词表 SSOT 在 shared protocol.ts）
 * = 错误的用户可见呈现已由 runtime 侧编排——message_blocked → 错误气泡（dispatcher
 * 广播——BeforeSend hook 否决，message.send / message.bash / delivery.submit 三 handler
 * 统一落此码）。此时再弹全局错误 toast 属双提示，抑制。
 * [C2 /compact 后台化] 旧压缩分类码（compact_busy / compact_failed）随同步 compact 链
 * 退役——后台压缩受理失败全部 renderer toast 兜底（compactBackground 分支不再走本判别）。
 *
 * 其余形态保守回退为 toast 兜底（错误可见性优先，AGENTS.md 规则 3）：
 * - 未知分类码（runtime 未来新增码而 renderer 未升级）——宁可多弹不可吞；
 * - renderer pending 层机械码 'timeout' / 'overflow' / 'unknown'（RPC 未达 runtime /
 *   溢出驱逐 / envelope 无 code 归一）——runtime 侧呈现未发生；
 * - 无 code（WS 断连 rejectAll / 本地异常）。
 */
function isTransportLevelFailure(e: unknown, classifiedCodes: readonly string[]): boolean {
  const code = (e as { code?: unknown } | null)?.code
  if (typeof code !== 'string') return true
  return !classifiedCodes.includes(code)
}

/**
 * vid RPC 门拒绝判别（shared VidRpcRejectedError 同步 throw 原样穿透为 rejected promise，
 * code 契约见 vid-rpc-gate.ts）：vid 到达动作类 RPC（编辑重发 / 撤回等）被 transport
 * command 入口 fail-fast。UI 层已按视图形态裁剪入口（UserBubble vid 裁剪），本判别是
 * 防御纵深——catch 后给 vidViewReadonly 专属文案（快照只读指引），不落通用失败文案
 * （sendFailed / revokeFailed 会误导为可重试的网络故障）。
 */
function isVidRpcRejected(e: unknown): boolean {
  return (e as { code?: unknown } | null)?.code === VID_RPC_REJECTED_CODE
}

/** hook 否决类 RPC 的已分类码（message.send / message.bash / delivery.submit 三 handler
 * 对 blocked 失败落的同一码，dispatcher 已广播 message.error 错误气泡）。值经 shared
 * 词表单点引用（MESSAGE_BLOCKED_CODE，shared SSOT）——本文件不再
 * 手抄字面量，码名漂移在编译期即失配。 */
const BLOCKED_CLASSIFIED_CODE: MessageBlockedCode = MESSAGE_BLOCKED_CODE

/**
 * [session-occupancy-send-closure D2 → 投递所有权内核 u3b 退役] per-session 未决直发记录
 * 已退役：唯一消费方 handleSendRejected（send.rejected handler）随「内核永远不拒绝用户消息」
 * （D5 排队取代拒绝）整体删除。git 可追溯。
 */

/**
 * [消息投递可靠性 A-bash] per-session bashResult 终态帧观测计数（sid → 已见帧数）。
 *
 * 用途（**仅作 toast 抑制提示，不参与投递判定**）：sendBash 据
 * 「本次调用窗口内终态帧是否到达」决定是否抑制失败 toast——终态已渲染时气泡终态是权威
 * 呈现侧，再弹「失败」措辞 toast 冗余且误导（如超时后命令仍在跑）。投递判定（是否恢复
 * `!command` 草稿）只看 RPC 回执状态（BashDispatchReceipt）：帧是可丢弃的推送信号，帧
 * 丢失不得导致「未执行」误判（误判会触发草稿恢复 → 用户重发 → 命令双执行）。
 * 计数在 streamSubscribe 回调内**同步**递增（先于 coalescer dispatch，不受合帧节拍影响）。
 * 窗口比对（entry 快照）天然排除历史帧；bash↔bash 互斥（预检拒绝），窗口内该 sid 的终态帧
 * 必属本次命令。清理：resetChatModuleStateForTest / disposeSession（与同文件其余模块级 Map 同模式）。
 */

// taste:allow-no-data-owner W24-EX-C（非 GUI 数据技术结构，流程观测态）：bash 终态帧观测计数
const bashTerminalFrameCounts = new Map<string, number>()

/**
 * [pi1-disposition-chat-flow U2①② / D1③⑤] 本地提交的命令条目登记表（sid → clientUuid →
 * 派生视图在场标记）。登记点 = submitNewMessage 收到受理回执 `isCommand === true`（内核 D2 识别
 * 结果随回执返回，U1⑨）。登记成员 = 唯一「永无 message_end 标记回执」的条目族（命令条目
 * D2② 不注标出站），其气泡终局只可能来自两路：
 * - 终局通知 session.deliveryHandled（D1③，主路径）→ handleSessionDeliveryHandled 静默清除；
 * - 通知丢失（断线窗口）/ runtime 重启（tombstone 内存态丢失 D14①）→ 孤儿对账兜底（D1⑤，
 *   判据 =「曾经在场」+ 终态双分支「不在派生视图 ∨ delivered 终态在场」）。
 *
 * 操作域刻意收窄为登记在册的命令条目：普通消息条目终局必有 transcript 痕迹，气泡去留由
 * 回执链管（direct 原位保留 / morph 段重建入流）——孤儿对账若操作普通条目，会在「快照帧
 * 先于 message_end 回执到达」窗口把已送达的气泡清掉且降级入流被 direct 投递路径豁免，构成
 * 文本丢失。命令条目撤销后清除恒正确（cancel 成功 → 内核删条目 → 下一帧「不在派生视图」
 * 分支清气泡，原文已回填草稿；cancel 竞态落败 → delivered 在场 → 命令已执行，清气泡同样
 * 正确），故无需单独的「本端取消中」豁免集合。
 *
 * 成员删除点：handled 通知 / 孤儿清除 / disposeSession / resetChatModuleStateForTest。
 * 生命周期上界 = 命令条目终局即摘除，无长会话膨胀形态。
 */
// taste:allow-no-data-owner W24-EX-C（进程内流程状态——命令条目终局登记，无 GUI 直接消费方；
// 登记于登记表 §4 ⑧ W24-EX-C 条目，队列条目本体归主表 #6 派生视图/内核）
const handledDeliveryTargets = new Map<string, Map<string, { seenInProjection: boolean }>>()

/** 登记一个本地提交的命令条目（submitNewMessage 受理回执 isCommand 时调）。 */
function registerHandledDeliveryTarget(sid: string, clientUuid: string): void {
  let partition = handledDeliveryTargets.get(sid)
  if (!partition) {
    partition = new Map()
    handledDeliveryTargets.set(sid, partition)
  }
  // 受理回执晚于首帧快照到达的时序差形态（广播路径快于 RPC reply）：派生视图已有该条目时直接
  // 补记「曾经在场」，防首帧证据丢失使孤儿判定保守悬挂一轮。
  partition.set(clientUuid, { seenInProjection: findDeliveryEntry(sid, clientUuid) !== undefined })
}

/**
 * [pi1-disposition-chat-flow U2③ / D10③] extension.error 命令来源 toast 的同 key 限频窗：
 * 同 key（extensionName + error 文本）弹出后 60s 内不重复弹。量级取 goal 循环事故回合间隔
 * （2026-09-08：64 分钟约 320 回合 ≈ 12s/回合）的数倍，覆盖命令循环重试刷屏形态（D10③；
 * 参数为模块常量，实施期可校准）。导出供测试 import（禁魔数复制漂移）。
 */
export const EXTENSION_COMMAND_ERROR_RATE_LIMIT_MS = 60_000

/** 同 key 最近弹出时刻（key = extensionName + '\n' + error 文本，不含 sessionId——同 key
 * 跨 session 去重，D10③「同 key（extensionName + error 文本）」）。过期条目在写入前惰性
 * 清扫（无定时器，对齐 user-delivery morphSegmentsBySession TTL 先例）。清理挂点：
 * resetChatModuleStateForTest（测试隔离，与同文件其余模块级 Map 同模式）。
 */
// taste:allow-no-data-owner W24-EX-C（进程内流程状态——toast 展示层限频时刻，非数据一致性
// 事实；错误数据本体已逐条完整留痕 runtime 日志 + extension.error WS 消息，D10③ 时间平抑登记；
// 登记于登记表 §4 ⑧ W24-EX-C 条目）
const extensionCommandErrorLastShownAt = new Map<string, number>()

/**
 * [prune RV2-12] segments sidecar 淘汰可见诊断的每会话一次去重（sessionId 集合）：淘汰是
 * 有界降级（最旧条目让位新条目），连发写入会连续触发回执——toast 只在该会话首次淘汰时弹，
 * 结构化 warn 每次都留痕。清理挂点：resetChatModuleStateForTest（与同文件其余模块级集合
 * 同模式）。
 */
// taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态——toast 首次淘汰去重集合，
// 非数据一致性事实；登记于登记表 §4 ⑧ 豁免清单 segmentsSidecarEvictionWarned 行，dmg-r1-10）
const segmentsSidecarEvictionWarned = new Set<string>()

/**
 * [RD-1#9 / R1-B12 双轨收敛] 未列 session.* 帧类型的一次性 dev warn（观测补齐，非行为变更）。
 *
 * streamSubscribe 回调的 session.* switch default 对「有意 no-op」的帧（exited/restored/
 * commands/stats_update 等，消费方在 renderer 侧 message bus 或另一订阅侧）与「协议漂移」
 * （runtime 新增而前端漏接）不可区分——去重后一次/类型，dev 下留痕、生产零开销。
 * 「dev 门 + Set 去重 + warn」三段式收敛到 registry.createDevOnceFrameWarn 工厂（与
 * registry 未注册 message.* 帧观测同一实现）；session.* 前缀过滤是本调用点的语义差异，
 * 留在本地：app.info / config.* / plugin:* 等全局帧经同一
 * streamSubscribe 到达，本就由其他域消费，warn 会是误报。
 * 清理：resetChatModuleStateForTest（测试隔离，与同文件其余模块级 Map 同模式）。
 */
const sessionFrameWarn = createDevOnceFrameWarn(
  (type, sid) =>
    `[useChat] unhandled session frame type ${type} (sid=${sid}) — no case in ensureStreamSubscription handler;` +
    ` frame is a no-op here (consumed elsewhere by design, or protocol drift)`,
)
function warnUnhandledSessionFrame(type: string, sid: string): void {
  if (!type.startsWith('session.')) return
  sessionFrameWarn.warn(type, sid)
}

/**
 * 重置 useChat 模块级状态（仅供测试隔离）。
 *
 * 清 streamSubscriptions（逐个调 unsub 解除 WS 订阅 + 清 Map）+ resetSubscriptionStates
 * （coordination/subscription-state 模块级 Map）。[u4d] 截断标记已迁 chat store 截断窗口
 * 状态（per-instance，测试各自 createChatStore 无需模块级 reset）。
 *
 * [TD3] handoff「resetChatModuleState 删除（cleanup 取代）」精神兑现：生产路径 session
 * 销毁由 disposeSession（已调 streamSubscriptions.delete + clearSubscription +
 * chat.disposeSession）+ triggerSessionCleanups 编排，本函数仅测试隔离用（与
 * resetSubscriptionStates 同定位）。renderer re-export as resetChatModuleState 保持
 * 旧测试 beforeEach 兼容。
 */
export function resetChatModuleStateForTest(): void {
  // 清空 stream 订阅：逐个调 unsub（解除 WS 订阅）+ 清空 Map
  for (const [, unsub] of streamSubscriptions) {
    try {
      unsub()
    // eslint-disable-next-line taste/no-silent-catch -- 测试隔离用：unsub 失败不应阻断其余订阅清理，仅记录便于诊断
    } catch (e) {
      console.warn('[useChat] stream unsub failed:', e)
    }
  }
  streamSubscriptions.clear()
  // [消息投递可靠性 A-bash] 清 bash 终态帧观测计数（残留计数会让下一用例的 sendBash
  // 误判「本次窗口已见终态」，错误地抑制失败提示）
  bashTerminalFrameCounts.clear()
  // [pi1-disposition-chat-flow U2] 清命令条目登记表 + extension.error 限频表（残留成员会把
  // 上一用例的命令条目/限频状态带进下一用例的 handled/孤儿对账/toast 断言）
  handledDeliveryTargets.clear()
  extensionCommandErrorLastShownAt.clear()
  // [prune RV2-12] 清 sidecar 淘汰可见诊断去重集合（残留成员会让下一用例的「首次淘汰弹
  // toast」断言因上一用例已弹过而静默失效）
  segmentsSidecarEvictionWarned.clear()
  // [u4d] 截断窗口状态随 chat store per-instance，无需模块级 reset
  // [投递所有权内核 u3b] 清内核派生视图 + morph 段（测试间不 reset 会把上一用例的
  // session.delivery 派生视图带进下一用例的回执/morph 断言）
  resetDeliveryProjectionForTest()
  // wave:renderer-subscribe：重置 MessageBus 订阅状态（subscriptionStates 模块级 Map）。
  // 与 streamSubscriptions 同理——测试间不 reset 会泄漏到下一用例
  //（subscriptionStates 残留 → routeInbound gap 检测误判）。
  resetSubscriptionStates()
  // [RD-1#9] 清未列 session.* 帧类型的 warn 去重集合（测试间不 reset 会让下一用例的
  // 「一次/类型」断言因上一用例已 warn 过而静默失效）。
  sessionFrameWarn.reset()
}

/**
 * 确保指定 session 已订阅流式事件（幂等：已订阅则 no-op）。
 *
 * 导出供 forkSessionAsk/selectSession/session-stream-sync 复用：这些路径需与正常 send
 * 同样的订阅建立（否则 pi 生成的流式回复被 events.dispatchSession 静默丢弃——无订阅者）。
 * 它们不走 useChat().send：send 内部 try/catch 吞错（仅 toast）会阻断 fork 占位 session
 * 的回滚，且其 busy→steer 路由对新 fork session 不适用。
 *
 * [TD5] deps 参数：ensureStreamSubscription 是模块级函数（非 factory 内），无法闭包拿
 * createUseChat 的 deps，故接收 EnsureStreamSubDeps（chatApi/toast/t 子集）。
 * renderer composables/features/useChat.ts 导出同名包装（coreEnsureStreamSubscription 别名
 * import + 注入 renderer deps），4 复用点零改动。
 */
/**
 * streamSubscribe 回调各分支的独立处理体（按处理阶段提取，主回调只留分发编排）。
 * 各 helper 接收窄化后的具体 ServerMessage（case 检查窄化随值传递），行为与原内联分支逐字一致。
 */

/**
 * [pi1-disposition-chat-flow U2② / D1⑤] 孤儿对账——handled 终局通知丢失后的静默清除兜底。
 *
 * 触发范围：session.delivery 快照帧到达（含断线重连 stateSnapshot 回放，同一 handler 路径）。
 * 判据（三条同时成立才清除，操作域 = handledDeliveryTargets 登记在册的命令条目）：
 * ①「曾经在场」正向证据（seenInProjection——曾出现在此前任一帧派生视图；受理窗口内快照不含
 *   新条目属正常态，无此条件的「不在派生视图即清除」会在连发场景误清未受理气泡，设计 V8 反向）；
 * ② 终态判据双分支：已不在当前派生视图（runtime 重启 tombstone 内存态丢失 D14①），或在当前
 *   派生视图中呈 delivered 终态（tombstone 仍在 50 条 delivered 窗口内——通知丢失 + runtime
 *   存活的重连形态 D14①b）；
 * ③ 操作域已在登记点收窄为命令条目（见 handledDeliveryTargets 注——普通条目由回执链管，
 *   不进本判据）。
 *
 * 与下方 morph 循环是同函数相邻分支（impl-plan U2 检查点）：对账只清登记在册的命令条目、
 * morph 只处理非 direct 投递路径的活跃条目，操作域互斥不重叠。
 * 清除动作 = finalizeHandledEntry（handled 同形态静默清除：移除乐观气泡 + 清 dispatching
 * 占位（clearPendingSend，纯 Set 操作）+ 递减在途计数，无错误提示 D1④）。
 */
function reconcileHandledOrphans(
  sid: string,
  chat: ChatStoreInstance,
  entries: DeliveryFrameEntry[],
): void {
  const partition = handledDeliveryTargets.get(sid)
  if (!partition || partition.size === 0) return
  const projectionIds = new Set(entries.map((e) => e.clientUuid))
  for (const [clientUuid, mark] of partition) {
    if (!mark.seenInProjection) continue
    const inProjection = projectionIds.has(clientUuid)
    if (inProjection) {
      const state = entries.find((e) => e.clientUuid === clientUuid)?.state
      if (state !== 'delivered') continue
    }
    // 双分支命中：不在派生视图（分支 A）∨ delivered 终态在场（分支 B）
    partition.delete(clientUuid)
    if (partition.size === 0) handledDeliveryTargets.delete(sid)
    finalizeHandledEntry(sid, clientUuid, chat)
  }
}

/** [D1⑤] 「曾经在场」证据标记（派生视图替换点记录）：本帧 entries 命中的登记成员置位，
 * 供后续帧孤儿判定。本帧不计入本帧判定（reconcileHandledOrphans 先于本函数执行）——
 * 「曾出现在此前任一帧派生视图」的严格语义，首见即 delivered 的帧保守不清（悬挂至下一帧，
 * 误清零风险优先，D1⑤ 保守方向）。 */
function markHandledTargetsSeenInProjection(sid: string, entries: DeliveryFrameEntry[]): void {
  const partition = handledDeliveryTargets.get(sid)
  if (!partition || partition.size === 0) return
  for (const entry of entries) {
    const mark = partition.get(entry.clientUuid)
    if (mark) mark.seenInProjection = true
  }
}

/**
 * [pi1-disposition-chat-flow U2① / D1③④] session.deliveryHandled 终局通知消费：命令条目
 * 被 pi 接管（handled disposition）后内核一对一通知，前端按 handled 同形态静默清除——
 * 回滚三件套（移除乐观气泡 + 清 dispatching 占位（clearPendingSend，纯 Set 操作）+ 递减
 * 在途计数），**无错误提示**（handled =
 * 命令已执行，非失败形态；执行结果经 pi 回合事件正常入流）。
 * 只对登记在册成员动作：外来命令条目（plugin send_to_session / 收养等无本地乐观面的提交）
 * 无气泡可移除、无记账可回收，误动 clearPendingSend/decrementInflight 会误伤同 session
 * 其他在途提交。
 * [ADR-0049] per-session 隔离：payload.sessionId 校验（对齐 handleSubagentDirective 防御层）。
 */
function handleSessionDeliveryHandled(
  sid: string,
  chat: ChatStoreInstance,
  msg: ServerMessage<'session.deliveryHandled'>,
): void {
  if (msg.payload.sessionId !== sid) return
  const partition = handledDeliveryTargets.get(sid)
  if (!partition?.has(msg.payload.clientUuid)) return
  partition.delete(msg.payload.clientUuid)
  if (partition.size === 0) handledDeliveryTargets.delete(sid)
  finalizeHandledEntry(sid, msg.payload.clientUuid, chat)
}

/**
 * [D1④] handled 形态静默清除三件套（U2① 终局通知与 U2② 孤儿对账共用，「按 handled 同
 * 形态」的单一实现）：① 移除乐观气泡（truncateFrom 幂等：已 morph / 不存在的 id no-op）；
 * ② 清 dispatching 占位（clearPendingSend，纯 Set 操作）；③ 递减在途计数（钳制幂等）。
 * 无错误提示（handled = 命令已执行的正常终局）。
 */
function finalizeHandledEntry(sid: string, clientUuid: string, chat: ChatStoreInstance): void {
  chat.truncateFrom(sid, clientUuid, true)
  chat.clearPendingSend(sid)
  chat.decrementInflight(sid, 1)
}

/**
 * [pi1-disposition-chat-flow U2③ / D10③] extension.error 帧消费——命令失败 toast（白名单
 * 放行的最小通路）。放行判据 = 仅 `errorEvent === 'command'`（pi 命令 handler 抛错的固定
 * 标记，agent-session.js `_tryExecuteExtensionCommand` catch 分支；事件 handler 抛错为
 * 事件名、生命周期错误为 register_provider 等标记，其余来源保持现状静默——完整失败体验
 * 归 D14④ 独立立项）。同 key（extensionName + error 文本）去重 + 限频窗见
 * EXTENSION_COMMAND_ERROR_RATE_LIMIT_MS。
 * [ADR-0049] per-session 隔离：payload.sessionId 校验。payload 在 shared 为
 * Record<string, unknown> 占位（ServerMessageMapBase 未收录），字段经检查收窄（禁 any）。
 */
function handleExtensionErrorFrame(
  sid: string,
  msg: ServerMessage<'extension.error'>,
  deps: EnsureStreamSubDeps,
): void {
  const p = msg.payload as {
    sessionId?: unknown
    extensionName?: unknown
    error?: unknown
    errorEvent?: unknown
  }
  if (p.errorEvent !== 'command') return
  if (p.sessionId !== sid) return
  const rawName = typeof p.extensionName === 'string' ? p.extensionName : ''
  const rawError = typeof p.error === 'string' ? p.error : p.error == null ? '' : String(p.error)
  const key = `${rawName}\n${rawError}`
  const now = Date.now()
  // 惰性清扫过期条目（无定时器；防长会话不同 key 累积无上界）
  for (const [k, at] of extensionCommandErrorLastShownAt) {
    if (now - at >= EXTENSION_COMMAND_ERROR_RATE_LIMIT_MS) extensionCommandErrorLastShownAt.delete(k)
  }
  const lastShownAt = extensionCommandErrorLastShownAt.get(key)
  if (lastShownAt !== undefined && now - lastShownAt < EXTENSION_COMMAND_ERROR_RATE_LIMIT_MS) return
  extensionCommandErrorLastShownAt.set(key, now)
  // extensionName 形态 = "command:<命令名>"（D10③ 载荷锚定：extensionPath 语义经
  // runtime event-adapter 改名入 extensionName 字段）——剥前缀补 "/" 得用户可读命令名。
  const name = rawName.startsWith('command:') ? `/${rawName.slice('command:'.length)}` : rawName
  deps.toast.error(deps.t('composable.extensionCommandFailed', { name, msg: rawError }))
}

/**
 * [投递所有权内核 u3b / D7] session.delivery 帧消费（state topic 全量快照，last-value）：
 * ① 派生视图整体替换（effects/user-delivery 模块级 ref，队列区/气泡 morph 的单一数据源，
 * u3c QueueBubble 单源化消费）；② 乐观气泡 morph 编排——非 direct 投递路径（steer/queued）的
 * 活跃条目（queued/in-flight/failed）命中有乐观气泡时：气泡移出对话流（truncateFrom）+
 * 原始 segments 捕获（送达回执时按原段按序入流，不降级纯文本）+ dispatching 占位回收。
 * direct 投递路径气泡保持待确认（送达回执经 message_end ① 标记匹配抵消占位，D7「既有
 * inflightCounts 抵消机制保留服务 direct」）；delivered 条目无 morph 面（其 transcript
 * 权威由 reducer 喂入，回执/快照两侧幂等）。
 * [pi1-disposition-chat-flow U2②] 派生视图替换后插入孤儿对账相邻分支 + 「曾经在场」证据标记
 * （见 reconcileHandledOrphans / markHandledTargetsSeenInProjection）。
 *
 * 倒序 morph：多条连发气泡在流内连续尾排，truncateFrom(inclusive) 会截掉其后内容——
 * 从最后一条起逐条截，防前条 morph 误删后条气泡（气泡恒尾排：appendUser 尾插 +
 * morph 即移除，流内不残留中间气泡）。
 */
function handleSessionDelivery(
  sid: string,
  chat: ChatStoreInstance,
  msg: ServerMessage<'session.delivery'>,
): void {
  // 形态检查（对齐 registry A5 形态门控）：entries 非数组 = 坏帧，整体丢弃——先派生视图替换
  // 后 morph 的两段消费在坏帧上会产生「派生视图已换、morph 未做」的半更新，检查前置于两段之前。
  const rawEntries: unknown = msg.payload.entries
  if (!Array.isArray(rawEntries)) return
  const entries = rawEntries as DeliveryFrameEntry[]
  replaceDeliveryProjection(sid, entries)
  // [U2② / D1⑤] 孤儿对账（handled 通知丢失兜底）→ 本帧证据标记——先判定后标记，
  // 「曾经在场」不含本帧（严格「此前任一帧」语义）；两分支与下方 morph 循环操作域互斥。
  reconcileHandledOrphans(sid, chat, entries)
  markHandledTargetsSeenInProjection(sid, entries)
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!
    // direct → 待确认气泡保持；delivered → transcript 权威已入流（reducer），无 morph 面
    if (entry.lane === 'direct' || entry.state === 'delivered') continue
    const bubble = chat.getMessages(sid).find((m) => m.id === entry.clientUuid)
    if (!bubble || bubble.role !== 'user') continue
    // 乐观气泡移出对话流（气泡 id = clientUuid，appendUser 契约；truncateFrom 幂等：
    // 已 morph/不存在的 id no-op）
    chat.truncateFrom(sid, entry.clientUuid, true)
    // 捕获原始 segments（user 气泡 content 承载 Segment[]——appendUser 契约），供送达
    // 回执按原段入流；宽形态防御（异常帧 content 非数组时包 text 单段，可见性不丢）。
    captureMorphSegments(
      sid,
      entry.clientUuid,
      Array.isArray(bubble.content)
        ? (bubble.content as unknown as Segment[])
        : [{ type: 'text', text: String(bubble.content ?? '') }],
    )
    // morph = 非 direct 投递路径：无「本条即将触发 message_start」的 dispatching 空窗，
    // 乐观占位立即回收（direct 投递路径占位仍由 message_start 自动清）
    chat.clearPendingSend(sid)
  }
}

/**
 * [U5 消息撤回 D6] 统一撤回编排（模块级编排体，handleSessionDelivery 同款形态）：
 * 在途 / 已送达双态路由 + reply 消费。
 *
 * 路由判定（内核派生视图 state 未 delivered = 在途，判定形态与 useQueueRows 队列气泡的
 * deliveryQueueEntries 同源——state !== 'delivered'）：
 * - 在途（未注入层）→ 既有 delivery.cancel 两段式收回（内核删除 + clear_queue 分拣），
 *   与队列气泡 × 撤销共用同一 runtime 管道；
 * - 已送达（S8 已消费层）→ session.revokeMessage（runtime 七步编排，树内回退）。
 *
 * 已送达 reply 消费：revoked:true → 重新拉取 history（reply 即刷新信号——session_tree 不经
 * RPC 流，无事件可订阅，主动拉是主路径，D3）+ content 经 restoreRevokedDraft（D7 两层
 * 切条，shared SSOT）回填草稿；revoked:false → 按 D8 错误码 toast（映射 SSOT 在
 * REVOKE_ERROR_TOAST_KEYS）。
 */

// 成功：重新拉取 history 替换对话流（树回退后 live ≡ reload，applySnapshot 是汇合点——
// [chat-log filelog] 快照元数据随 reply 透传（snapshotMetaFromReply 单源归一，M2）。
async function refreshHistoryAfterRevoke(sid: string, chat: ChatStoreInstance, deps: UseChatDeps): Promise<void> {
  try {
    const history = await deps.chatApi.getHistory(sid, { reason: 'revoke' })
    const meta = snapshotMetaFromReply(history)
    if (Object.keys(meta).length > 0) chat.reconcileHistory(sid, history.messages, historyWindowFromReply(history), meta)
    else chat.reconcileHistory(sid, history.messages, historyWindowFromReply(history))
  } catch (e) {
    // best-effort 降级：撤回已生效（runtime ⑥校验过才 reply），重新拉取失败只 stale 不失真——
    // warn 留痕，对话流由下次切入/刷新的既有主动拉收敛；重抛会破坏 fire-and-forget 契约。
    console.warn(`[useChat] post-revoke history refresh failed for ${sid}:`, e)
  }
}

function restoreRevokeDraft(sid: string, content: string, deps: UseChatDeps): void {
  // 草稿回填（D7）：content 含投递裸标记，剥标记/整批切条后送 composer
  const draft = restoreRevokedDraft(content)
  if (!draft.trim()) return
  try {
    deps.restoreDraft?.(sid, { text: draft })
  } catch (e) {
    // best-effort 降级：回填是撤回的增强不是前提（重新拉取已做，原文在旧分支文件可审计）；
    // 壳层 DOM 故障不重抛——fire-and-forget 契约 + warn 留痕。
    console.warn(`[useChat] post-revoke draft restore failed for ${sid}:`, e)
  }
}

function toastRevokeFailure(error: unknown, deps: UseChatDeps): void {
  // vid 门拒绝（防御纵深——按钮层已裁剪撤回入口，理论不可达）：专属文案指引回主会话
  if (isVidRpcRejected(error)) {
    deps.toast.error(deps.t('composable.vidViewReadonly'))
    return
  }
  deps.toast.error(deps.t('composable.revokeFailed', { msg: toErrorMessage(error) }))
}

async function handleRevokeMessage(
  sid: string,
  targetId: string,
  chat: ChatStoreInstance,
  deps: UseChatDeps,
): Promise<void> {
  // D6 路由：内核派生视图中该条目仍活跃（未 delivered）→ 在途分支（[MF-1-4] 判定谓词与
  // UserBubble 共享 findDeliveryEntry 单一实现——派生视图宿主同源，禁两处内联 find 漂移）
  const pendingEntry = findDeliveryEntry(sid, targetId)
  if (pendingEntry && pendingEntry.state !== 'delivered') {
    await handleCancelPendingDelivery(sid, targetId, chat, deps)
    return
  }
  let reply: Awaited<ReturnType<UseChatDeps['chatApi']['revokeMessage']>>
  try {
    reply = await deps.chatApi.revokeMessage(sid, targetId)
  } catch (e) {
    toastRevokeFailure(e, deps)
    return
  }
  if (!reply.revoked) {
    deps.toast.error(deps.t(REVOKE_ERROR_TOAST_KEYS[reply.error]))
    return
  }
  await refreshHistoryAfterRevoke(sid, chat, deps)
  restoreRevokeDraft(sid, reply.content, deps)
}

/**
 * [U5 消息撤回 D6] 在途撤回路径：delivery.cancel + reply 消费（cancel reply 的 content
 * 已由 runtime 剥标记——WS handler 链统一剥除，回填直用不经 restoreRevokedDraft）。
 * 竞态落败（cancelled=false = 点击瞬间已注入）→ 指引转已送达层撤回，不静默。
 */
async function handleCancelPendingDelivery(sid: string, clientUuid: string, chat: ChatStoreInstance, deps: UseChatDeps): Promise<void> {
  let reply: DeliveryCancelReply
  try {
    reply = await deps.chatApi.cancelDelivery(sid, clientUuid)
  } catch (e) {
    const msg = toErrorMessage(e)
    deps.toast.error(deps.t('composable.revokeCancelFailed', { msg }))
    return
  }
  if (!reply.cancelled) {
    deps.toast.error(deps.t('composable.revokeDeliveredRace'))
    return
  }
  // runtime 契约承诺 cancelled=true 携带完整文本——缺失/空白是契约违规，出声而非静默回空草稿
  const content = reply.content ?? ''
  if (!content.trim()) {
    deps.toast.error(deps.t('composable.revokeRestoreContentMissing'))
    return
  }
  // [filelog M1 取消臂] cancelled:true 且契约校验通过 = 收回已成——执行与 finalizeHandledEntry
  // 同款三步：① 移除气泡（真删含 localUser 登记——防规则 3 同 key 到达复活已取消气泡；
  // 非 filelog 分区该调用 no-op，气泡由下方既有路径承载）② 清 dispatching 占位
  // （clearPendingSend）③ 递减在途计数。此前取消后既不移除气泡也不递减计数——气泡滞留
  // （下一帧投影重建复活）+ inflight 确认基线泄漏。
  chat.removeLocalUserMessage(sid, clientUuid, 'delete')
  chat.clearPendingSend(sid)
  chat.decrementInflight(sid, 1)
  // [MF-1-2] 撤回入口的草稿回填为纯文本：composerInjection 通道是单值 text 语义（四符号
  // 体系三互斥 schema，无 segments 承载位），chips 完整恢复的通道是队列区 restoreToDraft
  // （composer-shell，restoreSegments 同款）；本路径保留文本回填不降级可见性。
  try {
    deps.restoreDraft?.(sid, { text: content })
  } catch (e) {
    // best-effort 降级：撤销已在 runtime 完成（条目随 state 帧消失），回填失败只 warn——
    // 重抛破坏 fire-and-forget 契约，用户可从对话流/队列区确认状态后手动复制。
    console.warn(`[useChat] post-cancel draft restore failed for ${sid}:`, e)
  }
}

/**
 * [edit-resend] 受理后记账（send 与 editAndResend 两通路共用——原 submitNewMessage 尾段
 * 原样上提为模块级单源，行为逐字节不变；handleSessionDelivery 同款模块级形态，chat 经参
 * 注入）：受理确认到达 → 气泡上屏 + 占位记账（此后送达回执 message_end(user) ① 标记匹配
 * 抵消，D7 direct 投递路径抵消机制保留）。极端时序检查：message_end 送达回执先于 submit
 * reply 到达（reply 与事件帧异通道无顺序契约）时派生视图已 delivered——气泡照常上屏（事实
 * 成立），跳过 inflight 记账（回执已消费，记账永无抵消配额——泄漏）。判定谓词复用
 * findDeliveryEntry 单一实现（[MF-1-4] 禁内联 find 漂移）。
 */
function applyAcceptedSubmit(
  chat: ChatStoreInstance,
  sid: string,
  segments: Segment[],
  clientUuid: string,
  reply: DeliverySubmitReply,
): void {
  chat.appendUser(sid, segments, clientUuid)
  // [chat-flow-consistency F1] 提交序号 +1（提交事实在产生处标记）：submitNewMessage 是
  // send / editAndResend 通路的共同上提点（F-D 提交编排单点），此处递增即覆盖全部
  // 用户提交路径。对话流滚动跟随的 force 回底 watch 消费本序号（不再从「尾部新增 user
  // 消息」数据变化推断）——morph 回执重建 / 外来直发复用 user 消息身份尾插但不动本序号，
  // 不再误触发强拉回底。递增置于受理确认后（与气泡上屏同点），RPC 失败路径不产生序号。
  chat.bumpSubmitSeq(sid)
  if (findDeliveryEntry(sid, clientUuid)?.state !== 'delivered') {
    chat.incrementInflight(sid, 1)
  }
  // dispatching 空窗占位（填 isGenerating 空窗，让停止按钮/输入可用性立即翻转）：
  // message_start 到达自动清；非 direct 投递路径由 session.delivery 帧的 morph 编排回收；
  // 命令挂起（handled disposition 交互挂起等）由 session.deliveryHandled 终局清
  //（U2①）——事件驱动收尾，无墙钟兜底（ADR-0122）。
  chat.addPendingSend(sid)
  // [pi1-disposition-chat-flow U2⑤] 命令条目登记（受理回执 isCommand，内核 D2 识别结果）：
  // handled 通知/孤儿对账的操作域（命令条目 = 永无 message_end 回执的唯一条目族，见
  // handledDeliveryTargets 注）；收尾凭据 = session.deliveryHandled 终局通知（U2①）或
  // 命令失败 toast（U2③）。isCommand 缺省（旧 runtime）= 普通消息，链路零变化。
  // （原 U2⑤ 30s 空窗计时器豁免随计时器整体退役——ADR-0122 时间平抑红线，收尾全事件驱动。）
  if (reply.isCommand === true) {
    registerHandledDeliveryTarget(sid, clientUuid)
  }
}

/**
 * [edit-resend] 编辑重发失败后的 history 重拉（best-effort：reconcileHistory 以服务端基线
 * 为准、只保护流式尾部——撤回 reply 驱动的刷新同款形态）。失败只 warn 不重抛（撤回同款
 * 降级：对话流由下次切入/刷新的既有主动拉收敛；重抛会破坏调用方的 fire-and-forget 契约）。
 * [filelog M2-a] 快照元数据随 reply 透传（snapshotMetaFromReply 单源归一）——filelog 分区
 * 的重拉此前整体被拒（无元数据 = plain 快照违约拒绝），七调用点全部无效；带元数据后规则 1
 * 快照整体替换成立，树回退后的权威收敛经尾读器断链检测与本重拉双通道闭合。mock 传输回复
 * 无 pathVersion 仍走原 plain 分支，行为不变。
 */
async function refetchHistoryBestEffort(
  sid: string,
  chat: ChatStoreInstance,
  deps: UseChatDeps,
): Promise<void> {
  try {
    const history = await deps.chatApi.getHistory(sid)
    chat.reconcileHistory(sid, history.messages, historyWindowFromReply(history), snapshotMetaFromReply(history))
  } catch (e) {
    // best-effort 降级：重拉失败只 stale 不失真（树回退事实在 runtime 侧已成立/已确证失败），
    // 对话流由下次切入/刷新的既有主动拉收敛。
    console.warn(`[useChat] post-edit-resend history refresh failed for ${sid}:`, e)
  }
}

/**
 * [edit-resend] 编辑稿回填（B10，失败收敛表「编辑稿回填」列：任一失败编辑稿不丢）。纯文本
 * 单值通道（composerInjection 语义，与撤回在途分支同口径——segments 富恢复通道在队列区
 * restoreToDraft，编辑失败无队列条目载体）。best-effort：壳层 DOM 故障只 warn 不重抛
 *（失败收敛主链已返回 false，重抛破坏调用方 fire-and-forget 契约）。
 */
function restoreEditDraftBestEffort(deps: UseChatDeps, sid: string, promptText: string): void {
  if (!deps.restoreDraft || !promptText.trim()) return
  try {
    deps.restoreDraft(sid, { text: promptText })
  } catch (e) {
    // best-effort 降级：回填是失败收敛的增强不是前提（history 重拉/气泡保留已收敛，编辑稿
    // 丢失可重打），壳层 DOM 故障不重抛——失败收敛主链已返回 false，重抛破坏调用方契约。
    console.warn(`[useChat] post-edit-resend draft restore failed for ${sid}:`, e)
  }
}

/**
 * [edit-resend] 重拉前捕获 hook 拒绝原因（R1-04 wave-3 修复）：hook 否决的真实拒绝原因只在
 * runtime 广播的 message.error 气泡里（dispatcher runBeforeSendHook 载荷），c2 收敛改重拉后
 * 气泡被基线抹掉——toast 原因段若只取 envelope message（handler 静态串）就丢失原因。重拉前
 * 从分区尾取最后一条 error 气泡文本作 toast 原因段（P-05-04 同通道）；气泡缺席（广播丢失 /
 * 时序倒挂）回退 envelope message。dispatcher 在禁改清单、sendMessage 回执面只回
 * 'hook-blocked' 码——core 侧重拉前捕获是不改契约的唯一通道。
 */
function captureLastErrorBubbleText(chat: ChatStoreInstance, sid: string): string | undefined {
  const messages = chat.getMessages(sid)
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (m.status === 'error' && typeof m.error === 'string' && m.error.trim() !== '') return m.error
  }
  return undefined
}

/**
 * [edit-resend] 领域失败臂收敛（B10 失败收敛表第 1-2 行的模块级编排体，
 * handleRevokeMessage 同款形态——factory 保持行数门禁内）：重拉 history（树未回退/不确定
 * → reconcileHistory 回到事实）+ 按码 toast（EDIT_RESEND_ERROR_TOAST_KEYS 新键集，原因段
 * = runtime reply reason 短句，缺席回退码名——P-05-04 wave-1）+ 编辑稿回填。码闭集含
 * 'content-blocked'（载荷形态守卫码，树未动、零投递——重拉是幂等收敛，toast 指向编辑稿
 * 文本形态）。
 */
async function convergeEditResendReplyFailure(
  reply: { error: RevokeMessageErrorCode | 'content-blocked'; reason?: string },
  sid: string,
  chat: ChatStoreInstance,
  deps: UseChatDeps,
  promptText: string,
): Promise<void> {
  await refetchHistoryBestEffort(sid, chat, deps)
  deps.toast.error(deps.t(EDIT_RESEND_ERROR_TOAST_KEYS[reply.error], { msg: reply.reason ?? reply.error }))
  restoreEditDraftBestEffort(deps, sid, promptText)
}

/**
 * [edit-resend] catch 臂失败收敛（B10 失败收敛表第 3-5 行的模块级编排体，同上形态）：
 * envelope 码分族——message_blocked（hook 否决）/ delivery_unsupported（内核未接线）在 c2
 * outbox 先行重排后发生在受理阶段（树未动族）：重拉 history + 回填 + toast（sendFailed 承载
 * envelope 原因——重拉会把 runtime 已广播的错误气泡抹回基线，toast 是唯一可见面）；
 * edit_resend_failed（A-01-05 wave-1 修复）：编排抛错兜底码，含树已回退后的抛错形态，
 * 重拉 + toast（nav-failed 同文案）+ 回填；
 * 其余族（树未回退/不确定/传输级/其他已分类 envelope）重拉 + 回填；传输级保守 sendFailed
 * toast 兜底；vid 门专属文案既有保留。
 */
async function convergeEditResendRpcFailure(
  e: unknown,
  sid: string,
  chat: ChatStoreInstance,
  deps: UseChatDeps,
  promptText: string,
): Promise<void> {
  if (isVidRpcRejected(e)) {
    deps.toast.error(deps.t('composable.vidViewReadonly'))
    await refetchHistoryBestEffort(sid, chat, deps)
    restoreEditDraftBestEffort(deps, sid, promptText)
    return
  }
  const code = (e as { code?: unknown } | null)?.code
  if (code === BLOCKED_CLASSIFIED_CODE) {
    // hook 否决（c2 重排后 = 受理阶段、树未动族）：重拉 + 回填 + toast。重拉会抹掉 runtime
    // 已广播的错误气泡（难点 2 基线合并）——气泡承载 hook 的真实拒绝原因，重拉前先捕获进
    // toast 原因段（R1-04 wave-3，P-05-04 同通道）；气泡缺席回退 envelope message 静态串，
    // 不再依赖气泡呈现。
    const hookReason = captureLastErrorBubbleText(chat, sid) ?? toErrorMessage(e)
    await refetchHistoryBestEffort(sid, chat, deps)
    deps.toast.error(deps.t('composable.sendFailed', { msg: hookReason }))
    restoreEditDraftBestEffort(deps, sid, promptText)
    return
  }
  if (code === DELIVERY_UNSUPPORTED_CODE) {
    // 内核未接线（c2 重排后 = 受理阶段、树未动族，组合根异常形态）：重拉 + 回填 + toast；
    // console.warn 留装配异常排查线索（既有规则）。
    console.warn(`[useChat] editAndResend delivery kernel unwired (tree untouched, draft restored, sid=${sid})`, e)
    await refetchHistoryBestEffort(sid, chat, deps)
    deps.toast.error(deps.t('composable.sendFailed', { msg: toErrorMessage(e) }))
    restoreEditDraftBestEffort(deps, sid, promptText)
    return
  }
  if (code === EDIT_RESEND_FAILED_CODE) {
    // 编排抛错（A-01-05 wave-1 修复）：该码是 handler 对编排 throw 的兜底——含复核通过
    // （树已回退）之后的抛错形态，不能按「树未变抑制 toast」族静默。处置 = 重拉 history
    //（树未回退时旧消息由基线补回、已回退时基线裁决）+ nav-failed 同文案 toast（树状态
    // 不确定/已回退，重试语义一致；原因段 = envelope message，P-05-04）+ 编辑稿回填。
    await refetchHistoryBestEffort(sid, chat, deps)
    deps.toast.error(deps.t(EDIT_RESEND_ERROR_TOAST_KEYS['nav-failed'], { msg: toErrorMessage(e) }))
    restoreEditDraftBestEffort(deps, sid, promptText)
    return
  }
  // 树未回退 / 不确定 / 传输级 / 其余已分类 envelope：重拉 history 收敛到事实。
  await refetchHistoryBestEffort(sid, chat, deps)
  if (isTransportLevelFailure(e, EDIT_RESEND_CLASSIFIED_CODES)) {
    const msg = toErrorMessage(e)
    deps.toast.error(deps.t('composable.sendFailed', { msg }))
    restoreEditDraftBestEffort(deps, sid, promptText)
    return
  }
  console.warn(`[useChat] editAndResend RPC failed (classified envelope, toast suppressed, sid=${sid})`, e)
  restoreEditDraftBestEffort(deps, sid, promptText)
}

/** subagent.directive：`@` 定向消息的可见气泡信号（composer-symbol-system §3.3.3a
 * live 链路）。runtime event-adapter 在 extension 留痕 custom_message entry 落盘后
 * 广播（message_end 锚定）；同 entry 的 message.customStart 前置帧走 generic 通路
 * （display:false 不可见，U2c 契约），可见气泡由本分支插入——与 reload 侧
 * mapSessionEntries 覆写 display:true 后映射的 Message 逐字段同形态（store.
 * appendSubagentDirective 注释），live ≡ reload（关键规则 9）。
 * [ADR-0049] per-session 隔离：校验 payload.sessionId === 订阅 sid，不匹配丢弃
 * （架构约定 7——消息带 sessionId，非本 session 忽略；per-sid 通道路由下恒等，
 * 显式校验是防御层）。 */
function handleSubagentDirective(
  sid: string,
  chat: ChatStoreInstance,
  msg: ServerMessage<'subagent.directive'>,
): void {
  if (msg.payload.sessionId === sid) {
    chat.appendSubagentDirective(sid, {
      subagentId: msg.payload.subagentId,
      slug: msg.payload.slug,
      direction: msg.payload.direction,
      text: msg.payload.text,
    })
  }
}

/** #6 + M4：compact 生命周期开始（interpreter 从 compaction_start 事件唯一驱动，走 session 通道）。
 * [u5b / D1] membership 已切 occupancy 派生（session.occupancy 帧，见 handleSessionOccupancy）
 * ——本 handler 只保留 reason 文案源维护（手动/自动浮层文案，ActivityStrip.vue 消费；行高常量族
 * 见 message-stream-layout.ts，原 useMessageStreamNotices.ts 于 2026-09-11 改名）。
 * 帧序：interpreter 同一挂点先发 session.compacting 再发 occupancy（event-interpreter
 * handleCompactionStart），reason 就位先于浮层显隐条件成立。 */
function handleSessionCompacting(
  sid: string,
  chat: ChatStoreInstance,
  msg: ServerMessage<'session.compacting'>,
): void {
  chat.setCompactingReason(sid, msg.payload.reason)
}

/** #6：compact 生命周期结束（成功/失败/取消均广播）。清除 reason 文案源（occupancy 的
 * compacting=false 由本事件之后的 session.occupancy 帧驱动）。
 * [HISTORICAL → u3b 退役] flush 触发源职责已随 defer 队列退役：压缩结束后的投递由内核
 * 对账器/投递通道接管（compaction_end 是 runtime 侧 Reconciler 触发点之一，D3），renderer
 * 不再触发 flush。行为连续性：压缩失败后队列照常投递（消息不丢优先）由内核保证。 */
function handleSessionCompacted(sid: string, chat: ChatStoreInstance): void {
  chat.setCompactingReason(sid, undefined)
}

/** occupancy 三维全 idle 判定（D4 触发条件与下方 pendingSend 兜底共用的单一谓词）：
 * turn=idle ∧ 非 compacting ∧ 非 bash = runtime 权威宣告无任何维度在途。 */
function isFullyIdleOccupancy(payload: ServerMessage<'session.occupancy'>['payload']): boolean {
  return payload.turn === 'idle' && !payload.compacting && !payload.bash
}

/** [u5b / D1+D3 → u3b/D7 简化] occupancy 派生视图消费（state topic：live 广播 + subscribeSession 的
 * stateSnapshot 回放同路径到达——WS 重连 resubscribeAll / 切回 session 时快照恢复，G4）。
 * 写入 chat store 派生视图分区（sessionPhase 单一数据源；发送位形态 / 角标 / Alt+⏎ 分流的统一读口——chat-flow-consistency D5 后判定源 = shared isActiveTurnPhase）。
 * [HISTORICAL → u3b 退役] defer 队列 flush 触发（「全 idle 且队列非空」→ 投递）已随 defer
 * 队列整体退役：投递时机由 runtime 内核驱动（occupancy 边沿是内核 lane 再判定的触发源，
 * renderer 只渲染派生视图）。本 handler 保留派生视图写入 + idle 兜底清 pendingSend。 */
function handleSessionOccupancy(
  sid: string,
  chat: ChatStoreInstance,
  msg: ServerMessage<'session.occupancy'>,
): void {
  chat.setOccupancy(sid, {
    turn: msg.payload.turn,
    compacting: msg.payload.compacting,
    bash: msg.payload.bash,
    ...(msg.payload.handingOff !== undefined && { handingOff: msg.payload.handingOff }),
  })
  // [u5a 收尾扩展 / #12 对称路径] 权威帧兜底乐观态：三维全 idle 的权威派生视图到达 = runtime
  // 确认无 turn 在途 —— 此时本地 pendingSend 乐观置位（send 前置，正常由 message_start
  // 清）若仍在，说明该次发送走了「无 turn 回流」通路（pi 扩展命令同步执行：手敲
  // `/schedule …` 等），message_start 永远不会来。权威帧在此清 optimistic pendingSend，
  // 否则 isActive（isGenerating ∨ pendingSend 并集）永久 true → steer placeholder + abort
  // 按钮卡死（与 runtime occupancy 卡 dispatching 同源的镜像缺陷，runtime 侧收尾由
  // message-dispatcher willExecuteAsExtensionCommand 补齐，本处补齐前端乐观路径）。
  // 与 idle 判据同形（三维全 idle）防误清 bash/compacting 窗口；正常 turn 路径的 idle 帧
  // 到达时 pendingSend 已被 message_start 清（幂等无副作用）。
  // （main 侧 u5a 原含的 defer flush 路径已随 defer 队列退役不合并——投递时机由 runtime
  // 内核驱动，见文件头 [HISTORICAL → u3b 退役] 注。）
  const fullyIdle = isFullyIdleOccupancy(msg.payload)
  if (fullyIdle && chat.isPendingSend(sid)) {
    chat.clearPendingSend(sid)
  }
}

/** pi 改写 session 名（session_info_changed → session.renamed，见 event-adapter.ts）。
 * guard：payload.name 为空时跳过 —— 防 pi 推空名/旧名覆盖用户手动 rename 的值。
 * 用闭包 sid（对称 compacting/compacted handler）：session.* 走 session 级通道
 * (events.on(sid, ...))，payload.sessionId 恒等于订阅 sid，不信任 payload 可能的篡改。 */
function handleSessionRenamed(
  sid: string,
  sessionStore: SessionStoreLike,
  msg: ServerMessage<'session.renamed'>,
): void {
  if (msg.payload.name) {
    sessionStore.applySnapshot(sid, { label: msg.payload.name })
  }
}

/** 模型切换后 runtime 推送（model-service switchModel 末尾广播，含新 modelId/thinkingLevel；
 * usage 已随 D1 协议收敛移出本帧，只经 context.update 一条帧贯穿）。
 * [W1 会话架构四层分离] 写**状态层**（按会话 id 寄存），不再经导航列表命中——
 * btw 线（runtime hidden 注册，不进侧栏列表）与主会话走同一条路径，无 sid 类别分支。
 * 字段级合并（undefined = 该维未涉及，保留旧值），逐维判定后只把出现过的维交给
 * applyLiveState（单一 reducer，设计 I4）。 */
function handleSessionStateChanged(
  liveState: SessionLiveStateLike,
  msg: ServerMessage<'session.state_changed'>,
): void {
  if (!msg.payload.sessionId) return
  liveState.applyLiveState(msg.payload.sessionId, {
    ...(msg.payload.modelId !== undefined && { modelId: msg.payload.modelId }),
    ...(msg.payload.thinkingLevel !== undefined && { thinkingLevel: msg.payload.thinkingLevel }),
  })
}

/** pi 切模型 / 用户手切档位后推 thinking_level_changed（runtime event-adapter 转为此类型）。
 * 补 state_changed 的时序缺口：switchModel 的 broadcastSessionState 在 set_model RPC resolve 后
 * 立即广播，而 thinking_level_changed 事件可能晚到（异步），此时 state_changed 的 thinkingLevel 为空。
 * 本 handler 独立更新 thinkingLevel，不依赖两条消息的先后顺序。
 * [W1] 同样写状态层（与 state_changed 共用 applyLiveState）。 */
function handleSessionThinkingLevelSet(
  liveState: SessionLiveStateLike,
  msg: ServerMessage<'session.thinkingLevelSet'>,
): void {
  if (msg.payload.sessionId && msg.payload.level) {
    liveState.applyLiveState(msg.payload.sessionId, { thinkingLevel: msg.payload.level })
  }
}

/**
 * [crash-resilience T4 回流修复] 恢复窗口过渡态的「新回合开始」收尾 gate。
 *
 * 本 gate 的覆盖子态（msg-pipeline-debloat D3 后）：惰性恢复跨 D7 自动恢复 timer fire
 * 完成——attemptRespawn fire 时复查 isRestoring 让位裸 return（early return 不置
 * attemptInFlight），timer 已被 fire 回调删除、失败计数 0 → facade 尾部三信号门控皆
 * miss，restored 帧不发（D7-41 登记的判据残余洞）→ 本 gate 是该子态唯一收尾。
 *
 * 有帧子态（三信号任一命中）无需本 gate：restored 帧恒先于 message_start（facade 尾部
 * 同步发布，早于新 pi 处理用户消息），收尾已由 useMessageEffects.handleSessionRestored
 * 完成；帧已收尾后 message_start 再到达时，本 gate 的 isRespawnPending 检查使二次收尾
 * no-op（handleSessionRestored 自身无该检查，不插双条靠的是「帧恒先于 message_start」
 * 时序 + 本检查）。
 *
 * 缺陷史（Gate B A7 真机，防御对象）：恢复窗口（respawnPending）内用户发消息 → 惰性
 * 恢复（ensureRestored join）先于 D7 timer 完成 → timer fire 让位 → 无 restored 帧 →
 * 前端过渡态只等 restored/restoreFailed/30s 超时收尾 → 超时后回落 dead 终态页，而
 * session 实际已恢复、消息已获回复——用户被迫手动「重新打开」。
 *
 * 收尾信号 = 恢复窗口内该 session 的 message.message_start 到达：新 pi 已在处理用户
 * 消息，「恢复完成」事实成立（恢复窗口订阅自 exited 时建立，恢复后的帧必经本 handler）。
 * 执行与 useMessageEffects.handleSessionRestored 同构的收尾：清过渡态 + dead 复位。恢复横幅
 * 由 runtime notice 记录承载（chat-log T-b2），本 gate 不再产提示行。无超时兜底（时间机制
 * 删除裁决），本 gate 即用户操作侧的收尾出口之一。
 */
function consumeRespawnWindowOnTurnStart(
  sid: string,
  chat: ChatStoreInstance,
  sessionStore: SessionStoreLike,
): void {
  if (!chat.isRespawnPending(sid)) return
  chat.clearRespawnPending(sid)
  // [chat-log T-b2] 恢复横幅（restored 形态）由 runtime notice 记录承载（pi-respawn 发布点
  // 随 session.restored 同发 message.notice{kind:'pi-respawn'}），本处不再 liveOnly 直插
  // ——直插与记录投影双通道会产生两行。restoreFailed 形态无 runtime 生产点（A#4），
  // 仍走 lifecycle-effects 的壳侧直插。
  sessionStore.revive(sid)
}

/** session.* → 跨 store 协调（状态层 liveState / 导航列表 applySnapshot（仅 label 展示字段）/
 * occupancy 派生视图），保留在 useChat
 *（stores 间禁止互相 import）。case 体提取为上方同名 handle* helper；未列 session.* 类型
 * 的 no-op 观测（RD-1#9）走 warnUnhandledSessionFrame。（原 streamSubscribe 回调内联 switch
 * 逐字迁移。） */
function handleSessionFrame(
  sid: string,
  chat: ChatStoreInstance,
  sessionStore: SessionStoreLike,
  deps: EnsureStreamSubDeps,
  msg: ServerMessageUnion,
): void {
  switch (msg.type) {
    case 'session.snapshot': {
      // [prune P-01-2] light 档位不接收快照帧：E7 语义是「只订状态/生命周期帧，不拉消息
      // 快照与 entries」——但 runtime tail-reader 的 pushSnapshot 是 transient 广播，不区分
      // 订阅档位，若照常应用会（① 冷会话被全量 hydrate 建分区（T8 失守），② applyFileLogSnapshot
      // 末尾 lruTouch 把冷会话刷成最新 recency，反而驱逐真实使用中的会话）。
      // 放行判据 = 订阅 reply 的同步回放窗（light→full 升级的落库通道必须放行）。
      if (getSubscriptionState(sid)?.snapshotMode === 'light' && !isSubscribeReplaying()) {
        break
      }
      chat.applyMessageEvent(sid, msg)
      break
    }
    // [fix-handoff-with-message] session.handoffStarted 不再处理：前端已删除「正在交接…」
    // system notice（改由 composer stop 按钮提供取消入口）。runtime 仍广播此消息，前端忽略即可。
    case 'session.compacting': {
      handleSessionCompacting(sid, chat, msg)
      break
    }
    case 'session.compacted': {
      handleSessionCompacted(sid, chat)
      break
    }
    case 'session.occupancy': {
      handleSessionOccupancy(sid, chat, msg)
      break
    }
    // [投递所有权内核 u3b / D7] 内核条目状态快照：队列区/气泡 morph 的单一数据源
    case 'session.delivery': {
      handleSessionDelivery(sid, chat, msg)
      break
    }
    // [pi1-disposition-chat-flow U2① / D1③] handled 终局通知：命令条目静默清除
    case 'session.deliveryHandled': {
      handleSessionDeliveryHandled(sid, chat, msg)
      break
    }
    // [pi1-disposition-chat-flow U2③ / D10③] extension.error 白名单放行（最小通路）：
    // 仅 errorEvent === 'command' 来源进 toast（同 key 去重 + 限频），其余静默
    case 'extension.error': {
      handleExtensionErrorFrame(sid, msg, deps)
      break
    }
    case 'session.renamed': {
      handleSessionRenamed(sid, sessionStore, msg)
      break
    }
    case 'session.state_changed': {
      // [W1] 状态帧只写状态层（按会话 id 寄存）——不查导航列表，无 sid 类别分支
      handleSessionStateChanged(deps.liveState, msg)
      break
    }
    case 'session.thinkingLevelSet': {
      handleSessionThinkingLevelSet(deps.liveState, msg)
      break
    }
    default: {
      // [RD-1#9] 未列 session.* 类型的 no-op 观测（dev，一次/类型）：本分支对
      // session.exited / restored / restoreFailed / commands / stats_update 等帧是
      // 「有意的 no-op」（消费方在 renderer 侧 message bus 或另一订阅侧），但旧实现
      // 零痕迹——协议漂移（runtime 新增 session.* 而前端漏接）在 dev 下不可见。
      // Set 去重防刷屏；非 session.* 前缀（app.info / config.* / plugin:* 等全局帧
      // 经同一 streamSubscribe 到达，本就由其他域消费）不 warn，避免误报噪音。
      warnUnhandledSessionFrame(msg.type, sid)
      break
    }
  }
}

export function ensureStreamSubscription(
  sid: string,
  chat: ChatStoreInstance,
  sessionStore: SessionStoreLike,
  deps: EnsureStreamSubDeps,
  opts?: { includeSnapshot?: boolean },
): void {
  const includeSnapshot = opts?.includeSnapshot !== false
  if (streamSubscriptions.has(sid)) {
    // [E7 轻量→完整升级] 已订阅会话的完整请求且当前档位为 light（未打开会话的轻量
    // 订阅）→ 重新走 subscribe 完成 light→full 升级（subscription-state 幂等检查对
    // light 档位的完整请求放行，发真实 RPC 拉消息快照）；轻量请求 / 已 full / 历史
    // 无档位条目 = no-op。events.on handler 不重复注册（streamSubscriptions 守卫）。
    if (includeSnapshot && getSubscriptionState(sid)?.snapshotMode === 'light') {
      const fromOrdinal = chat.getFileLogWatermark(sid)
      const upgrade = fromOrdinal === undefined
        ? subscribeSession(sid)
        : subscribeSessionFromOrdinal(sid, fromOrdinal)
      void upgrade.catch((e) =>
        console.warn(`[useChat] subscribe upgrade failed for session ${sid}:`, e),
      )
    }
    return
  }
  // wave:renderer-subscribe：升级为 subscribe + reconcile（DM4/IF8）。
  // 在 events 订阅之外，额外调 subscribeSession 建立 MessageBus 订阅：RPC 拉 snapshot 回放历史
  // （reconcile）+ 记 lastSeenSeq（routeInbound gap 检测基线）。两者职责分工：
  //   - events.on 订阅 = 消费端入口（message.*/session.* handler，UI 响应）
  //   - subscribeSession = 数据完整性层（seq 去重 + gap 补齐）
  // fire-and-forget（不 await）：ensureStreamSubscription 是同步函数（被 send/sendBash 等同步路径
  // 调用），不能改 async（破坏调用链签名）。subscribeSession 内部 catch 失败 console.warn，
  // 不标记 subscribed（下次可重试）。subscribe RPC 失败属连接级故障，WS 重连后重新建立。
  // [E7] opts?.includeSnapshot === false（未打开会话轻量订阅：只订状态/生命周期帧，
  // 不拉消息快照与 entries）透传第 4/5 参；缺省行为与历史完全一致（opts 未传保持
  // 3 参/4 参调用，wire 字节不变）。
  const fromOrdinal = chat.getFileLogWatermark(sid)
  const lightOpts = opts !== undefined && !includeSnapshot ? { includeSnapshot: false } : undefined
  const subscription = fromOrdinal === undefined
    ? (lightOpts !== undefined
      ? subscribeSession(sid, undefined, undefined, lightOpts)
      : subscribeSession(sid))
    : (lightOpts !== undefined
      ? subscribeSessionFromOrdinal(sid, fromOrdinal, undefined, undefined, lightOpts)
      : subscribeSessionFromOrdinal(sid, fromOrdinal, undefined, () =>
        deps.chatApi.getHistory(sid, { reason: 'reconnect' }).then((reply) => {
          // [filelog M2-a] 元数据归一单源（原整 reply 透传混入窗口/消息字段，快照面只认 9 个元数据字段）
          chat.reconcileHistory(sid, reply.messages, historyWindowFromReply(reply), snapshotMetaFromReply(reply))
        }),
      ))
  void subscription.catch((e) =>
    console.warn(`[useChat] subscribe failed for session ${sid}:`, e),
  )
  const unsub = deps.chatApi.streamSubscribe(sid, (msg) => {
    // [HISTORICAL → u3b 退役] send.rejected handler 已删除：内核排队取代拒绝（D5——内核
    // FIFO 无界接受，拒绝语义失去存在场景），乐观气泡经 session.delivery 帧 morph/回执
    // 闭环，renderer 不再需要拒绝回滚/兜底入队。
    if (msg.type === 'subagent.directive') {
      handleSubagentDirective(sid, chat, msg)
      return
    }
    // message.* → 单一入口（F2 重构：消除 double-dispatch）。
    // applyMessageEvent 内部经 effect 注册表执行该 type 的全部副作用（chunk 状态更新
    // + finalizeSession 收尾），useChat 不再自己 switch message.*。message.* 处理完即 return，
    // 下方 session.* 分支仅处理跨 store 事件（compacting/renamed 等）。
    // message.* 帧直推 store（原 D-2/W12 coalescer 合帧层已删：P6 门真机 242 delta
    // enqueue=commit、批大小恒 1，合帧窗口结构性零命中——合帧不产生行为差异，纯空转）。
    // dispatch 错误隔离（RD-1#5，自原 coalescer 非 delta 分支下沉）：applyMessageEvent
    // 链路（→ effects registry）抛错不得沿订阅回调逆传炸掉本 handler（否则后续流式帧
    // 全部丢失），仅 warn 记录后半执行帧，后续帧正常处理。
    if (msg.type.startsWith('message.')) {
      // [E7 轻量订阅补完] light 档位：message.* 内容帧不入 store（不建分区、不推进消息面）。
      // 根因：实装只透传了 includeSnapshot:false（不拉快照），但 events handler 仍对
      // message.* 无条件 applyRecord——未打开会话被 pi spawn/落盘确认帧写入 0 消息空分区
      // （真机 T8：冷启 20 会话 partitionCount=22）。读口 = subscription-state 的
      // snapshotMode 档位（唯一订阅档位事实源；undefined 缺省 ≡ full，full 路径零改动）。
      // session.* 状态/生命周期帧在下方 handleSessionFrame 照常处理（侧栏状态可见性是
      // light 订阅的存在目的）；订阅回放的 session.snapshot 快照帧（light→full 升级的
      // 落库通道，bypassesSeqGate）也走该 case，不受本早退拦截。升级语义：light 期间
      // store 水位不推进 → 升级走 subscribeSession 全量快照整体替换（getFileLogWatermark
      // undefined），内容不丢。bashResult 观测计数不保留：light 会话从未打开（发送须
      // full，打开即升级且不可降级），无 sendBash 来源，计数无消费场景。
      if (getSubscriptionState(sid)?.snapshotMode === 'light') {
        // respawn 恢复窗口收尾保留（生命周期性质，只清导航 dead 态，不写消息分区）：
        // crash 后用户切走的会话仍能经 message_start 收尾恢复态（对齐下方 full 路径 gate）。
        if (msg.type === 'message.message_start') {
          consumeRespawnWindowOnTurnStart(sid, chat, sessionStore)
        }
        return
      }
      // [消息投递可靠性 A-bash] bashResult 终态帧观测计数（sendBash 的 toast 抑制提示，
      // 不参与投递判定——判定看 RPC 回执）：同步递增先于合帧 dispatch，渲染节拍不影响提示可用性。
      if (msg.type === 'message.bashResult') {
        bashTerminalFrameCounts.set(sid, (bashTerminalFrameCounts.get(sid) ?? 0) + 1)
      }
      // [crash-resilience T4 回流修复] 恢复窗口收尾 gate（dispatch 前——同步于流式帧处理
      // 之前插 T4 提示条，保证条目在 assistant 气泡之前；非 message_start 帧 no-op）
      if (msg.type === 'message.message_start') {
        consumeRespawnWindowOnTurnStart(sid, chat, sessionStore)
      }
      try {
        // [chat-log T-a1] message.* 帧统一经 store.applyRecord（记录顺序门控）——live push 与
        // 订阅回放（subscribeSession records → routeInbound → 本 handler）同一入口；无 seq 帧
        // 走兼容路径行为不变。applyMessageEvent 已内部委托 applyRecord（别名保留）。
        chat.applyRecord(sid, msg)
      } catch (e) {
        // best-effort 降级策略：单帧副作用失败仅 warn 落盘，不逆传中断订阅回调——
        // 后续流式帧继续消费（对齐 useChat 其余 best-effort catch 同一取舍）。
        console.warn(`[useChat] dispatch failed for session ${sid} (${msg.type}) — this frame's side effects may be partial:`, e)
      }
      return
    }
    // session.* → 跨 store 协调（编排细则见 handleSessionFrame）
    handleSessionFrame(sid, chat, sessionStore, deps, msg)
  })
  streamSubscriptions.set(sid, unsub)
}


/**
 * [HISTORICAL → 投递所有权内核 u3b 退役] submitQueuedEntry（defer 队列 flush 的逐条提交
 * 入口，u4b/D5.1）已删除：defer 队列状态机整体退役（设计 §3.1 删除范围），用户消息统一经
 * delivery.submit 提交（下方 submitNewMessage 编排），lane 判定与逐条投递由 runtime 内核
 * 承担（D1）。出站裸标记附加（簇 A2）随消息出站统一由内核出站侧负责，renderer 不再拼标记。
 * renderer 唯一消费方 useCompactQueue.doFlush 随 u3c 退役。git 可追溯。
 */

/**
 * 提交文本/段准备（send 与 editAndResend 两通路共享的单源构造——edit-resend 提取；
 * handleSessionDelivery 同款模块级形态，deps 经参注入）：needsBackfill 谓词判定 +
 * segments.json sidecar 写入（fire-and-forget）+ msg-id-mapper 标记尾附。返回标记后
 * 文本与 needsBackfill（调用方据后者决定 segments 快照是否上网）。
 *
 * 最小写入：纯文本消息（全部 segment 为 text）跳过 sidecar + 标记——重开时 textToSegments
 * 降级与结构化回填渲染等价，只有非纯文本段（image/file/skill/mention/handoff）的 badge
 * 依赖映射回填。谓词对未知新类型默认保留写入（≠ text/slash 即写），失败方向安全。
 * 不变式：sidecar 条目存在 ⟺ 映射 custom entry 存在（两侧同谓词门控）。
 * [D4-d] slash 段（命令 chip）计入纯文本——无 badge 还原需求：UserBubble 已按归位序把
 * slash 段渲染为 `/name` 纯文本，与 reload 侧 textToSegments(归位文本) 同形（live ≡ reload），
 * 故不为此引入 sidecar 写入。本谓词同时门控 sidecar 写入与 custom entry 标记
 *（[HISTORICAL] defer 重放路径 submitQueuedEntry 的同款谓词已随其退役）。
 */
function prepareSubmitPayload(
  deps: UseChatDeps,
  sessionId: string,
  segments: Segment[],
  clientUuid: string,
  promptText: string,
): { markedPromptText: string; needsBackfill: boolean } {
  const needsBackfill = segments.some((s) => s.type !== 'text' && s.type !== 'slash')
  // 写 segments.json sidecar（重开 session 时回填 image/file badge 用）。
  // 异步 fire-and-forget：失败 console.warn 不阻断（sidecar 丢失只是降级为占位文本，非硬错误）。
  // landing 态 session 尚未创建时（sessionId 为占位）不写——submitFirstMessage 在 session.create 后
  // 调 chat.send，send 内部 appendUser 用已创建的 newSid，故调用方收到的 sessionId 恒有效。
  // [prune RV2-12] 回执消费：sidecar 上界 drop-oldest（evicted > 0）= 最旧结构化段重载不再
  // 回填（badge 退化占位文本）——升级为可见诊断（toast.warning，每会话一次防刷屏 + 结构化
  // warn 留痕），不再只落 runtime 日志。
  if (needsBackfill && sessionId) {
    deps
      .writeSegments({
        sessionId,
        entry: { clientUuid, segments, timestamp: Date.now() },
      })
      .then((receipt) => {
        if (receipt === undefined || receipt === null) return
        const evicted = typeof receipt.evicted === 'number' ? receipt.evicted : 0
        if (evicted <= 0) return
        const reason = typeof receipt.reason === 'string' ? receipt.reason : 'unknown'
        console.warn(`[useChat] segments sidecar evicted oldest entries (badge backfill degraded) sessionId=${sessionId} evicted=${evicted} reason=${reason}`)
        if (segmentsSidecarEvictionWarned.has(sessionId)) return
        segmentsSidecarEvictionWarned.add(sessionId)
        deps.toast.warning(deps.t('composable.segmentsSidecarEvicted', { count: evicted })) // PRUNE5-RV2-12-VISIBLE-DIAG
      })
      .catch((e) => console.warn('[useChat] writeSegments failed:', e))
  }
  // 加 HTML 注释标记：pi extension 的 input hook 会剥离它（LLM 看不到），并建立
  // clientUuid ↔ userEntryId 映射（重开时按映射回填 segments）。纯文本轮不拼标记，
  // extension input hook 见不到标记即不写映射 custom entry（自然 no-op）。
  // 标记格式严格：`<!--taiji:msg:<uuid>-->`，uuid 是 clientUuid 完整值（u-<uuid>），
  // 与 extension TAG 正则（u-[0-9a-fA-F-]{36}）+ segments.json clientUuid key 严格一致。
  // [u3b] 本标记只服务 msg-id-mapper 模块映射回填（D8：与内核出站裸标记双标记共存，已登记）；
  // 投递身份的裸标记由内核出站侧统一附加。
  const markedPromptText = needsBackfill ? `${promptText}\n${markerLiteral(clientUuid)}` : promptText
  return { markedPromptText, needsBackfill }
}

/**
 * [chat-log perf-batch P4] 思考链按需拉正文（ChatViewDeps.subscribeBody 的壳侧装配源）。
 * 模块级形态（deps 经参注入，prepareSubmitPayload 同款——max-lines-per-function 减行）。
 *
 * 两段：① 发 RPC 让 runtime 把该连接的后续 `message.delta_batch` 标记为携带该块 delta
 * （出站过滤，点开前只收 progress）；② 把 reply 的 from:0 全量体写进投影——否则从点开到
 * 下一个增量到达之间正文是空的（首拍可能隔一个事件循环）。
 *
 * 失败不 throw：RPC 失败时本地已有正文（快照 / block_end 权威体）照常显示，流式增量缺失
 * 由 block_end 收敛（提示可丢、事实记录不受影响）。
 */
async function subscribeBody(
  deps: UseChatDeps,
  chat: ChatStoreInstance,
  sessionId: string,
  key: string,
  contentIndex: number,
): Promise<void> {
  try {
    const reply = await deps.chatApi.subscribeBody(sessionId, key, contentIndex)
    chat.applyBodySnapshot(sessionId, key, contentIndex, reply.text)
  } catch (e) {
    // best-effort 降级（非静默）：失败已显式 warn。投影不回流式增量，但正文的权威来源是
    // block_end / message_end 记录（提示可丢、事实记录不受影响，design.md 契约要点 1），
    // 故不 throw、不 toast——用户侧无恢复动作可做。
    console.warn(`[useChat] body.subscribe failed sid=${sessionId} key=${key} idx=${contentIndex}:`, e)
  }
}

/**
 * createUseChat —— chat 业务编排 factory（P3 chat 域 w5；[投递所有权内核 u3b] 发送链
 * 收敛为统一 submit——乐观气泡 + delivery.submit，lane 判定移交 runtime 内核（D1），
 * renderer 不再判定投递路径也不再做任何时序防御（defer flush/S1/timer/熔断已退役））。
 *
 * [TD1] factory + wrapper 模式（对齐 w4 createChatStore）：core 不绑 renderer 跨域依赖，
 * 全经 UseChatDeps 注入。renderer useChat() 薄包装注入 deps，20 消费方零 churn。
 *
 * @param deps 依赖注入（chatApi/writeSegments/getChatStore/getSessionStore/toast/t）
 * @returns send/followUp/abort/compactBackground/editAndResend/loadMoreHistory/
 *          hasMoreHistory/disposeSession/sendBash/abortBash
 */
export function createUseChat(deps: UseChatDeps) {
  const chat = deps.getChatStore()
  const session = deps.getSessionStore()
  // ensureStreamSubscription 模块级函数所需 deps 子集（TD5）
  const subDeps: EnsureStreamSubDeps = {
    chatApi: deps.chatApi,
    liveState: deps.getLiveStateStore(),
    toast: deps.toast,
    t: deps.t,
  }

  /**
   * 统一提交编排器：把 segments 转成 promptText 并经 delivery.submit 提交（u3b/D1）。
   *
   * 调用方负责：appendUser / pendingSend 等乐观状态编排已上提至 submitNewMessage
   * （send/followUp/editAndResend 三通路共享）。submitSegments 只管「文本化 +
   * 提交」核心步骤：
   *   1. segmentsToPrompt（pi prompt 文本，原文保真，image 段产出裸路径）
   *   2. 写 segments.json sidecar（clientUuid 关联，重开时回填 badge）——仅非纯文本消息
   *   3. chatApi.submitDelivery(promptText + clientUuid 标记, clientUuid)——内核出站
   *      裸标记由 runtime 出站侧统一附加（u3b 契约：标记 id = clientUuid 的裸 uuid 形态），
   *      renderer 不再拼投递确认标记（defer 时代的簇 A2 拼标记退役）
   *
   * 图片走路径模式（对齐 pi TUI）：路径已在 promptText 里（segmentsToText 产出裸路径），
   * LLM 自己调 read 工具读（vision/非 vision 模型都能处理）。不传 images base64 字段。
   *
   * @param sessionId           目标 session
   * @param segments            结构化 segments（含 image/file/text/skill/mention）
   * @param clientUuid          提交前生成的 user message id（`u-<uuid>`），受理确认后
   *                            同 id 上屏气泡（appendUser 显式 id 入参）。用作 segments.json
   *                            主键 + prompt 标记 uuid（建立 clientUuid ↔
   *                            pi userEntryId 映射，extension input hook 剥标记后写 custom
   *                            entry）+ delivery.submit 条目 id（回执/morph/resync 判重锚）
   * @param precomputedPromptText 调用方已算过的 segmentsToPrompt(segments)（非空白——调用方
   *                            !text.trim() 检查保证）。必传：唯一调用点 submitNewMessage
   *                            恒传；原「缺省时内部兜底重算」的分支无运行时命中且会掩盖
   *                            调用方契约违反（S4 修复目的即消除重复计算），已删。
   * @returns 受理回执 DeliverySubmitReply（[pi1-disposition-chat-flow U2⑤] 调用方消费
   *                            isCommand 命令标志登记命令条目终局操作域；原 pendingSend
   *                            计时器豁免随 30s 空窗 timer 退役）。
   */
  async function submitSegments(
    sessionId: string,
    segments: Segment[],
    clientUuid: string,
    precomputedPromptText: string,
    /** 投递意图（B1：followUp 通路传 'after-run'——内核按意图派生投递时机，steer 语义走缺省） */
    intent?: 'interrupt-at-turn-boundary' | 'after-run',
  ): Promise<DeliverySubmitReply> {
    const { markedPromptText, needsBackfill } = prepareSubmitPayload(deps, sessionId, segments, clientUuid, precomputedPromptText)
    // 图片走路径模式（对齐 pi TUI）：路径已在 promptText 里（segmentsToText 产出裸路径），
    // LLM 自己调 read 工具读。不传 images base64 字段。
    // [u3b/D1] 统一提交：chatApi.send → chatApi.submitDelivery——lane 判定移交 runtime 内核，
    // reply 仅受理确认，权威状态演进经 session.delivery 状态帧（handleSessionDelivery 消费）。
    // [MF-1-2 / ADR-0043] segments 快照随提交上网（仅富消息——与 sidecar 写入同一 needsBackfill
    // 谓词门控）：runtime 按 clientUuid 持有，cancel/drain 回草稿时随全文返回（chips 完整恢复）。
    return await deps.chatApi.submitDelivery(
      sessionId,
      markedPromptText,
      clientUuid,
      undefined,
      needsBackfill ? segments : undefined,
      intent,
    )
  }

  /**
   * [投递所有权内核 u3b / D1+D7] 统一提交编排：ensureStreamSubscription → submitSegments
   * （delivery.submit）→ **受理回执到达后**气泡上屏（appendUser + inflight 占位 +
   * dispatching 占位）。
   * send / followUp / editAndResend 三通路共享；lane 由 runtime 内核判定，失败原样上抛
   * （无乐观副作用可回滚——气泡/占位在受理确认前不存在），由通路各自分型
   * （send toast 不 throw / followUp 转 false；输入恢复走调用方 restoreSegments 契约）。
   *
   * [ADR-0122 ⑨ UI 跟随事实 / defense-mechanism-cleanup 遗留 5] 受理回执前不上屏等待态
   * 气泡：runtime 确认受理（delivery.submit reply 同步受理确认）才出现气泡——UI 不预测、
   * 不假造中间态。RPC 飞行窗口的用户反馈由 Composer 层 isSending 承担（非消息气泡）。
   *
   * 返回 clientUuid（= 乐观气泡 id = 内核条目 id），供调用方断言/对账。
   */
  async function submitNewMessage(sid: string, segments: Segment[], promptText: string, clientUuidOverride?: string, intent?: 'interrupt-at-turn-boundary' | 'after-run'): Promise<string> {
    // clientUuid 前移生成（u-<uuid>）：作为 submitSegments 的条目 id（session.delivery 帧 /
    // 送达回执标记 / morph 的身份锚 + clientUuid ↔ pi userEntryId 映射），受理确认后同一 id
    // 上屏气泡（appendUser 显式 id 入参，气泡 id = 内核条目 id 契约不变）。
    // 发号走 issueMessageClientUuid 单点（P-06-03 wave-2.5）：内部经 randomUuid
    // secure-context 安全包装——移动壳经 LAN http 访问时 isSecureContext=false，
    // 直调 crypto.randomUUID 为 undefined 抛 TypeError → send 恒 false（移动端「未送达」）。
    // [remote-use-mobile-v2 §7.1 发送幂等口径一] clientUuidOverride：调用方可注入幂等键
    // （「未送达重发」复用失败尝试的 uuid，runtime 按 clientUuid 幂等防已受理回执丢失双发）；
    // 缺省 undefined = 既有生成路径逐字节不变（桌面消费方零改动）。注入值须为 `u-<uuid>`
    // 形态（与 runtime 签发入口 isMessageClientUuid 校验同谓词），由调用方（壳层 Composer）
    // 以 randomUuid 构造，形态失配在 wire 边界拒收。
    const clientUuid = clientUuidOverride ?? issueMessageClientUuid()
    ensureStreamSubscription(sid, chat, session, subDeps)
    // S4：复用调用方算过的 promptText，避免 submitSegments 内部再调一次 segmentsToPrompt。
    const reply = await submitSegments(sid, segments, clientUuid, promptText, intent)
    applyAcceptedSubmit(chat, sid, segments, clientUuid, reply)
    return clientUuid
  }

  /**
   * 发送消息：统一 submit（乐观气泡 + delivery.submit）。
   *
   * [R2-A5 失败信号] 返回值（Promise<boolean>）：true = 提交成功或无事
   * 发生（空输入/空白 prompt 早退——无投递动作、无丢失风险，调用方无需恢复）；false =
   * RPC 失败（内部已消化——transport 级 toast、hook 否决级经 runtime 错误气泡抑制
   * toast；乐观副作用已回滚）——调用方（dispatch send）据
   * `=== false`（严格比较——false = RPC 失败需恢复草稿）restoreSegments
   * 恢复草稿。不 throw（W2「内部消化」契约不变）。
   *
   * 流式状态由会话级订阅的事件驱动（message_start→true，complete/error→false），
   * 不依赖 submit 的 resolve 时机——避免 ack 早于首个 chunk 导致订阅被提前拆除。
   *
   * [u3b/D1] B 策略（busy→steer 本地判定）退役：busy 期发送不再本地转投递路径，统一乐观气泡
   * + delivery.submit——lane 判定移交 runtime 内核（queued/steer 投递路径气泡经 session.delivery
   * 帧 morph 为队列条目，D7）。
   *
   * 显式接收 sessionId：双 panel 下 Composer 各自有独立 sessionId（panel leaf 绑定），
   * send 目标由调用方传入，不读全局 session.activeId（否则 standby panel 发消息会串到 active panel）。
   *
   * [remote-use-mobile-v2 §7.1] options.clientUuid（可选）：调用方注入幂等键——「未送达重发」
   * 复用失败尝试的 uuid（runtime 按 clientUuid 幂等，防已受理回执丢失导致双投）；缺省 undefined
   * = 内部生成（既有路径，桌面消费方零改动）。注入值须 `u-<uuid>` 形态（调用方以 randomUuid 构造）。
   */
  async function send(sessionId: string, segments: Segment[], options?: { clientUuid?: string }): Promise<boolean> {
    const sid = sessionId
    if (segments.length === 0) return true
    // `@` 定向分流（composer-symbol-system §3.3.4/§3.3.7）：含 subagent 段的消息改走
    // session.subagentAction RPC，不经 message.send 主 agent 通道（结构性保证无主 agent
    // turn，§3.3.8 命题 1）。分流点必须在下方两道 guard 之前：
    // - promptText 空 guard：subagent 段序列化为空串（路由标记），纯 chip 无文本时
    //   promptText 为空会被静默 return——定向路径要求「空文本给可读错误」（不静默丢）；
    // - isActive/steer：定向消息与主 agent turn 正交（extension 命令短路，不抢占 LLM
    //   回合），busy 时不应转 steer 队列。
    const subagentSeg = segments.find(
      (s): s is Extract<Segment, { type: 'subagent' }> => s.type === 'subagent',
    )
    if (subagentSeg) {
      // 定向通路失败信号同契约传递（内部已 toast，false = 输入未消费可恢复）
      return sendSubagentDirective(sid, segments, subagentSeg)
    }
    const promptText = segmentsToPrompt(segments)
    if (!promptText.trim()) return true

    // [u3b/D1] 统一 submit：乐观气泡 + delivery.submit（失败 toast 不 throw——错误已消化，
    // 消费侧 Composer.onSend 的 catch 不再触发；throw 只会变 unhandled rejection）。
    // toast 抑制判别（msg-pipeline-debloat D4-2，对齐 sendBash/compact 既有接法）：
    // message_blocked（BeforeSend hook 否决）= runtime dispatcher 已广播 message.error
    // 错误气泡（乐观回滚已由 submitNewMessage catch 完成）——再弹 toast 属同一失败
    // 双提示，抑制；transport 级（断连/超时/未知码）保守 toast 兜底。
    try {
      await submitNewMessage(sid, segments, promptText, options?.clientUuid)
      return true
    } catch (e) {
      if (isTransportLevelFailure(e, [BLOCKED_CLASSIFIED_CODE])) {
        const msg = toErrorMessage(e)
        deps.toast.error(deps.t('composable.sendFailed', { msg }))
        return false
      }
      console.warn(`[useChat] send RPC failed (classified envelope, toast suppressed, sid=${sid})`, e)
      return false
    }
  }

  /**
   * `@` 定向消息发送（send 的分流终点，composer-symbol-system §3.3.4）。
   *
   * 与普通 send 的行为差异（均有结构性理由，非省略）：
   * - 不 appendUser：pi 侧只落 extension 留痕的 subagent-directive custom entry（无 user
   *   entry，§3.3.7）。若 live 时插 user 气泡，重开 session 后 reload 链路只重建定向
   *   custom 消息——user 气泡消失，违反 live ≡ reload（关键规则 9）。可见气泡统一由
   *   subagent.directive 广播驱动的 store.appendSubagentDirective 产出。
   * - 不 addPendingSend：pendingSend 等 message_start 清（主 agent turn 信号），定向消息
   *   无主 agent turn（不消耗），置位会永久卡 isGenerating。
   * - 不写 segments.json sidecar：sidecar 的消费方是重开时按 clientUuid↔userEntryId 映射
   *   回填 user badge；定向消息无 user entry，条目必然孤立（无消费方），不写。
   * - ensureStreamSubscription 照做：subagent.directive 广播（插定向气泡）与
   *   message.customStart（extension 留痕 entry 的 generic 帧）都走会话级订阅。
   *
   * 错误处理对齐 send 的 catch 模式：toast + 不 throw（throw 只会变 unhandled rejection，
   * 消费侧 Composer.onSend 的 catch 不触发——错误已通过 toast 消化，消息不静默丢失）。
   * [R2-A5 失败信号] 返回 boolean 与 send 同契约：true = 提交成功；false = 空文本挡/
   * RPC 失败（内部已 toast，输入未消费——send 分流点原样透传给调用方恢复草稿）。
   *
   * @param sid 目标 session
   * @param segments 原始 segments（text/file/session/image 段照常序列化进定向文本——
   *                 定向消息也可以引用文件/session，§3.3.7「+ 普通 segments」）
   * @param subagentSeg 分流命中的 subagent 段（send 已保证存在）
   */
  async function sendSubagentDirective(
    sid: string,
    segments: Segment[],
    subagentSeg: Extract<Segment, { type: 'subagent' }>,
  ): Promise<boolean> {
    // subagent 段序列化为空串（shared/segments 路由标记），segmentsToPrompt 即
    // 其余段序列化：file → path(:L 范围)、session → #sessionId、image → 裸路径。
    const text = segmentsToPrompt(segments)
    // 空文本挡：纯 chip（或仅空白文本）时 text 为空白串，extension 无从处理——
    // 可读错误 + 不发 RPC（防御：上游 canSend 检查通常已拦，此处兜底保证不静默）。
    // trim 判断必须显式：segmentsToPrompt 已去 trim 保真（Gate B 观测①修复），
    // 纯空白文本若不在此拦会直发 RPC。
    if (!text.trim()) {
      deps.toast.error(deps.t('composable.subagentDirectiveEmpty'))
      return false
    }
    ensureStreamSubscription(sid, chat, session, subDeps)
    try {
      if (subagentSeg.subagentId) {
        // 已开 subagent 追问（§3.1.3 场景 1）：message 定向，subagentId 是浮层选中 record id
        await deps.chatApi.subagentAction(sid, 'message', {
          subagentId: subagentSeg.subagentId,
          text,
        })
      } else {
        // 新建占位 chip（§3.1.3 场景 2）：subagentId 空串。slug 自动生成（用户无感）——
        // chip 上的 slug 可能是 U2a 的 i18n 占位文案（如「新任务」），是展示占位不可作 id，
        // 一律用自动 slug 覆盖。
        const slug = 'chat-' + Date.now().toString(SUBAGENT_SLUG_RADIX)
        await deps.chatApi.subagentAction(sid, 'start', { slug, task: text })
      }
      return true
    } catch (e) {
      // RPC 失败（WS 断连 / extension 报「subagent 已结束」等）：toast 明确提示，
      // 消息不静默丢失（S8：留在输入区或明确失败提示——此处为后者，与 send 失败同款）。
      const msg = toErrorMessage(e)
      deps.toast.error(deps.t('composable.subagentDirectiveFailed', { msg }))
      return false
    }
  }

  /**
   * 追加 follow-up——[u3b/D1] 统一 submit 化（内核 queued 投递路径承接「当前回合
   * 结束后另起一轮」语义）。
   * 非执行中按普通发送处理（避免 Alt+⏎ 死键）。
   *
   * [R2-A5 失败信号] 返回值（Promise<boolean>）：true = 提交成功或无事
   * 发生（空输入/空白 prompt 早退无丢失风险）；false = RPC 失败（内部已消化 + 回滚乐观
   * 副作用，不 throw——transport 级 toast、hook 否决级经 runtime 错误气泡抑制 toast）
   * ——调用方（composer submit.onFollowUp）据 `=== false`
   * restoreSegments 恢复草稿，否则 clearInput 已清空的输入静默丢失。
   *
   * 显式接收 sessionId：与 send 同理，per-panel 隔离。
   */
  async function followUp(sessionId: string, segments: Segment[], clientUuid?: string): Promise<boolean> {
    const sid = sessionId
    if (segments.length === 0) return true
    const promptText = segmentsToPrompt(segments)
    if (!promptText.trim()) return true

    // 非活跃（含空窗期）退化为普通发送，避免 Alt+⏎ 死键（失败信号原样透传 send 契约）
    if (!chat.isActive(sid)) {
      return send(sid, segments, clientUuid !== undefined ? { clientUuid } : undefined)
    }

    try {
      // B1：followUp 意图透传内核（'after-run' = 本轮停处延展，结束后另起一轮）——
      // u3b 统一提交后这是 followUp 通路与 send 的唯一行为差（修复桌面 Alt+Enter 死键）。
      // clientUuid 透传（S2-FOLLOWUP：幂等键跟随 send 契约，回执丢失重发不双投）
      await submitNewMessage(sid, segments, promptText, clientUuid, 'after-run')
      return true
    } catch (e) {
      // toast 抑制判别同 send（D4-2）：message_blocked = runtime 已广播错误气泡，
      // 抑制 toast；transport 级保守 toast 兜底。
      if (isTransportLevelFailure(e, [BLOCKED_CLASSIFIED_CODE])) {
        const msg = toErrorMessage(e)
        deps.toast.error(deps.t('composable.nextTurnSendFailed', { msg }))
        return false
      }
      console.warn(`[useChat] followUp RPC failed (classified envelope, toast suppressed, sid=${sid})`, e)
      return false
    }
  }

  /**
   * 中断当前回合（G-025 流转 DEFERRED：方法存在，实际中断留联调）。
   * [W3/W4] abort 乐观清 dispatching——abort 语义就是「结束当前活跃态」，即便 pi 没真正停也无害。
   * 正常成功路径由 MessageDispatcher.abort 广播的 message.complete 驱动 finalizeSession 收尾；
   * 失败路径（pi 死/getClientOrThrow 抛 handler_error → abort reject）若无此 catch，dispatching 永挂。
   *
   * 显式接收 sessionId：per-panel 隔离，不读全局 activeId。
   */
  async function abort(sessionId: string): Promise<void> {
    const sid = sessionId
    // [D-008] 乐观清 pendingSend（即便 pi 没真正停也无害）
    chat.clearPendingSend(sid)
    try {
      await deps.chatApi.abort(sid)
    } catch (e) {
      // abort 失败不重抛——用户已表达「停止」意图，UI 不应因 abort RPC 失败而卡住。
      // pendingSend 已清（乐观），实体收尾靠 runtime 广播 message.complete{aborted} 兜底。
      // [chat-flow R4] 停止失败 toast 已删：pi 层失败的呈现由 runtime message.error 气泡承担
      // （dispatcher.abort 吞错广播）；WS 断由断连全局提示覆盖，RPC reject 落 warn 不打扰。
      // [fix-chat-flow-stuck C-4] 超时形态例外升级 toast：renderer pending 层 65s backstop
      // 超时（error.code='timeout'）= abort 请求无回执且 pi 大概率挂死（abort RPC 对挂死 pi
      // 悬挂、无服务端超时兜底，ADR-0122 退役登记），message.error 气泡与断连提示都不会来
      // ——静默 warn 会把用户留在「点了停止但毫无反馈」的僵局，toast 指引唯一收敛出口
      // （侧栏右键「强制退出」）。
      if ((e as { code?: unknown } | null)?.code === 'timeout') {
        deps.toast.error(deps.t('composable.abortTimedOut'))
        return
      }
      console.warn(`[useChat] abort RPC failed (sid=${sid})`, e)
    }
  }

  /**
   * 直接执行 bash 命令（composer-bash-execute，不经 LLM turn）。
   *
   * `!`/`!!` 前缀的 shell 文本原样透传，不走 segment 提取 / segmentsToPrompt / appendUser。
   * bash 不阻塞 active 态：与 AI turn 正交（pi bash RPC 独立执行，不抢占 LLM 回合）。
   * 实时反馈 + 结果由 message.bashStart / message.bashResult 广播驱动（runtime 负责，经
   * 会话级订阅的 applyMessageEvent 消费），故此处仅确保订阅存在 + 发 RPC。
   *
   * 错误处理与 compact 对齐：toast + 不 throw（消费侧 Composer.onSend 已有 try/catch，
   * throw 只会变 unhandled rejection）。
   * [R2-A5 失败信号] 返回值（Promise<boolean>）：true = RPC 受理成功；false = RPC 失败
   * （内部已 toast 或终态帧已呈现故抑制 toast）——调用方（dispatch bash）据 `=== false`
   * 留痕输入未恢复（restoreInput 待壳层注入）。早退无。
   *
   * [消息投递可靠性 A-bash] 返回值（Promise<boolean>）契约（与 send 同语义）：
   *   false = 可证明命令未执行（调用方恢复 !command 草稿安全）——RPC 回执
   *     status==='rejected'（busy 预检拒绝 / 空命令不变式 / restore 失败 / 消息未送达
   *     runtime）。bash 无乐观面可回滚（气泡由 bashStart/bashResult 帧驱动、executingBash
   *     由帧置/清、本函数零 appendUser/零 inflight/零 pendingSend）→ 回滚对象结构性为空、
   *     无悬空标记。
   *   true = 命令已执行或可能已执行（调用方不得恢复 !command——恢复后用户重发即命令双
   *     执行）：① 回执 status 为 'started'/'settled'（权威回执证明已执行）；② 回执不可达
   *     （catch：断连 rejectAll / backstop 超时 / pending 驱逐）——无法证明未执行，保守按
   *     已执行处置（误判「未执行」恢复草稿 = 双执行；误判「已执行」最坏是草稿不恢复需重输，
   *     方向性取舍：双执行是更严重错误）。
   * 判定只看 RPC 回执（BashDispatchReceipt）：bashStart/bashResult 帧与帧观测计数是可丢弃
   * 的呈现信号（仅作 toast 抑制提示），帧丢失不得导致「未执行」误判。
   * 不 throw（W2 家族契约不变）。
   *
   * 显式接收 sessionId：per-panel 隔离，不读全局 activeId。
   */
  async function sendBash(sessionId: string, command: string, excludeFromContext: boolean): Promise<boolean> {
    const sid = sessionId
    ensureStreamSubscription(sid, chat, session, subDeps)
    // [消息投递可靠性 A-bash] 帧观测基线：toast 抑制提示判据（不参与投递判定）
    const bashFramesAtEntry = bashTerminalFrameCounts.get(sid) ?? 0
    const terminalFrameRendered = (): boolean => (bashTerminalFrameCounts.get(sid) ?? 0) > bashFramesAtEntry
    try {
      const receipt = await deps.chatApi.bash(sid, command, excludeFromContext)
      if (receipt.status === 'rejected') {
        // 未执行（回执权威判定）→ false 交调用方恢复 !command 草稿（安全：不会双执行）。
        // busy 预检的用户反馈由 send.rejected handler 的 toast 承担（不重复弹）；其余
        // rejected 形态（restore 失败等）回执带 error，此处 toast 不静默。
        if (receipt.error) {
          deps.toast.error(deps.t('composable.bashFailed', { msg: receipt.error }))
        }
        return false
      }
      // 'started' | 'settled'：已执行 → true（恢复 !command 会双执行）。失败原因可见提示；
      // 终态帧已渲染时抑制（气泡终态是权威呈现侧——超时三步指引或错误输出，再弹「失败」
      // 措辞 toast 冗余且误导），①b 抑制极性不变。
      if (receipt.error && !terminalFrameRendered()) {
        deps.toast.error(deps.t('composable.bashFailed', { msg: receipt.error }))
      }
      return true
    } catch (e) {
      // 回执不可达（已送出但 reply 没回来：断连 rejectAll / renderer backstop 超时 /
      // pending 驱逐）：命令可能已执行 → 保守 true（调用方不恢复草稿，防双执行）。
      // 「可证明未执行」的传输失败（消息未送达 runtime）已在端口层翻译为 rejected 回执，
      // 不会走到此分支。toast 用「状态未知」诚实措辞（不得说「失败」——那会诱导用户重发）。
      console.warn(`[useChat] sendBash receipt unavailable (command may have executed), sid=${sid}`, e)
      const msg = toErrorMessage(e)
      if (!terminalFrameRendered()) {
        deps.toast.error(deps.t('composable.bashOutcomeUnknown', { msg }))
      }
      return true
    }
  }

  /**
   * 取消进行中的 bash 执行（调 pi abort_bash）。
   *
   * 错误处理与 abort 对齐：不 throw，失败呈现收敛聊天流内联（不弹 toast）。
   */
  async function abortBash(sessionId: string): Promise<void> {
    const sid = sessionId
    try {
      await deps.chatApi.abortBash(sid)
    } catch (e) {
      // [W2] RPC 失败时 bashResult 广播不会到达，bash 消息永久卡在 streaming。
      // 主动找到 streaming bash 消息并标记为 error 态兜底。
      // [B2 PR#116 review] abortBash RPC 失败时 bashResult 广播不会到达，bash 消息永久卡在 streaming。
      // 调 store.markStreamingBashError 找到最后 streaming bash 消息标 error 态兼底（store 持有
      // 自己的 messages ref，useChat 不碰 ref——解耦 pinia Store/factory 产物的 messages 类型鸿沟）。
      // [chat-flow R4] 错误文本经 markStreamingBashError 写入 bash 消息 error 字段（聊天流内联
      // 呈现），停止失败 toast 已删。
      const msg = toErrorMessage(e)
      chat.markStreamingBashError(sid, msg)
    }
  }

  /**
   * 手动触发后台压缩（C2 /compact 后台化）：确保会话级订阅（消费 session.compacting/
   * compacted 生命周期广播）→ 调 api.compactBackground（触发即回执，不等待压缩全程）。
   *
   * 受理成功 → toast info「后台压缩已启动」（命令回显口径）；受理失败（session 不存在 /
   * ensureActive 恢复失败 / transport 断连）→ toast error 兜底——新链失败无 runtime 编排的
   * 呈现侧，全部 renderer 呈现（错误可见性优先）。压缩全程的后续事实不经本函数：完成经
   * smart-context 落盘信号链（对话流分界行）+ 完成通知到达；扩展侧启动失败（门控拒绝 /
   * 无可压内容）经 smart-context 通知通道到达；压缩进行中的生命周期广播仍由 interpreter
   * 从 pi 事件编排。
   * 不 throw（consumer fire-and-forget）。
   * [R2-A5 失败信号] 返回值（Promise<boolean>）：true = RPC 受理成功；false = RPC reject
   * ——调用方（dispatch send 的 /compact 分支）据 `=== false` restoreSegments 恢复草稿。
   *
   * 显式接收 sessionId：per-panel 隔离，不读全局 activeId。
   */
  async function compactBackground(sessionId: string, customInstructions?: string): Promise<boolean> {
    const sid = sessionId
    ensureStreamSubscription(sid, chat, session, subDeps)
    try {
      await deps.chatApi.compactBackground(sid, customInstructions)
      deps.toast.info(deps.t('composable.compactStarted'))
      return true
    } catch (e) {
      const msg = toErrorMessage(e)
      deps.toast.error(deps.t('composable.compactStartFailed', { msg }))
      console.warn(`[useChat] compactBackground RPC failed (toast fallback)`, e)
      return false
    }
  }

  /**
   * 编辑 user 消息并重新发送（树内回退 + 重发，edit-resend 设计）：
   *
   * 双态路由（设计难点 8，case B12）：
   * - 目标为未送达内核条目（排队 / 在途 / 失败，含 direct lane 失败条目）→ delivery.cancel +
   *   普通发送受理记账（保持现状语义——截断后重发；树回退 RPC 的 locateTarget 双通道对
   *   未送达条目会 miss，相对现状「截断后重发 = 事实上的重试」是回退，故改走 cancel）；
 * - 已送达或无内核条目（含基线 / 重开态目标）→ 乐观截断 → chatApi.editAndResend
 *   （session.editAndResend RPC：runtime 树内回退 + 复核 + 经投递内核投递，模型上下文
 *   不再含旧消息）→ 成功走 applyAcceptedSubmit 受理记账（与 send 共用单源）+ 一次
 *   reconcileHistory（A-01-03 wave-1 修复：数据驱动收敛并发二次编辑的陈旧基线）。
   *
   * 与 fork 的区别：fork 复制到新 session 保留原 session；editAndResend 在当前 session
   * 原地替换（旧 user + 其后 assistant 离开活跃链，重新发送）。UI 层用 canEdit 检查仅
   * 最后一条 user 可编辑，避免删除中间 user 导致其后对话丢失。
   *
   * 签名变更（阶段 3a）：从 `(sessionId, userMessageId, text: string)` 改为
   * `(sessionId, userMessageId, segments: Segment[])`。调用方（Turn.vue submitEdit）
   * 负责构造 segments——从原 user message 保留 image segments + 编辑后的 text segment。
   *
   * [R2-A5 失败信号] 返回值（Promise<boolean>）：true = 提交成功或无事
   * 发生（空白 prompt/active session 早退无丢失风险）；false = RPC 失败（内部已消化）。
   * 失败收敛表（B10，edit-resend 设计「选定方案实现要点 5」为 SSOT）：
   * - reply edited:false（七码 = 撤回六码 + content-blocked 载荷守卫码）：树未回退或不确定
   *   → 重拉 history（reconcileHistory 回到事实状态——树未回退时旧消息由基线补回，nav-failed
   *   不确定态由基线裁决）+ 编辑稿回填 + 按码 toast（EDIT_RESEND_ERROR_TOAST_KEYS 新键集）；
   * - envelope message_blocked / delivery_unsupported：c2 outbox 先行重排（wave-2.5）后两码
   *   发生在受理阶段（信令之前）→ 树未动族：重拉 history + 编辑稿回填 + sendFailed toast
   *  （原因段 = envelope message——重拉会抹掉 runtime 已广播的错误气泡，toast 是唯一可见面；
   *   delivery_unsupported 另 console.warn 留装配线索）；
   * - envelope edit_resend_failed（A-01-05 wave-1 修复）：编排抛错兜底码，含树已回退后的
   *   抛错形态 → 重拉 history + 编辑稿回填 + toast（nav-failed 同文案——原「树未变抑制
   *   toast」族处置会把回退后抛错吞成零提示）；
   * - 传输级失败（断连/超时/未知码）：树状态未知 → 重拉 history + 编辑稿回填 + sendFailed
   *   toast（既有规则）；
   * - 其他已分类 envelope（invalid_payload / edit_resend_unsupported / vid 门）：runtime 侧
   *   无树变更呈现 → 重拉 history + 编辑稿回填 + toast 抑制 + warn
   *  （vid 门例外：专属文案 vidViewReadonly 既有保留——指引回主会话，不落通用失败文案）。
   *
   * 显式接收 sessionId：编辑可发生在非 active 的 standby panel，不能依赖全局 activeId。
   *
   * 孤立 sidecar 条目：editAndResend 写新 clientUuid 条目，旧消息（truncateFrom 截断的）
   * 的 sidecar 条目残留。不影响功能（重开按 piEntryId→clientUuid 精确匹配，孤立条目不引用），
   * 占少量磁盘（~200B/条）。完整清理随 session 删除/压缩统一治理（YAGNI，不在本函数做）。
   */
  async function editAndResend(sessionId: string, userMessageId: string, segments: Segment[]): Promise<boolean> {
    const promptText = segmentsToPrompt(segments)
    if (!promptText.trim() || chat.isActive(sessionId)) return true
    // 双态路由判定（[MF-1-4] findDeliveryEntry 单一实现，撤回 D6 路由同款谓词）
    const pendingEntry = findDeliveryEntry(sessionId, userMessageId)
    if (pendingEntry && pendingEntry.state !== 'delivered') {
      return editAndResendPendingTarget(sessionId, userMessageId, segments, promptText)
    }
    // ── 树回退路径（已送达 / 无内核条目目标）────────────────────────────────────
    ensureStreamSubscription(sessionId, chat, session, subDeps)
    // 乐观截断（P1：RPC 发出前同步切片——成功路径与现状 submitNewMessage 序列同构，不引入
    // reply/事件竞态；reply 与 message_end(user) 异通道无顺序契约，reply 后截断可能切掉已
    // 入流的新 user）
    chat.truncateFrom(sessionId, userMessageId, true)
    // 新消息 clientUuid（内核条目 id / 出站标记身份源，与 send 同源生成）
    const clientUuid = issueMessageClientUuid()
    // 段准备与 send 同源（sidecar + msg-id-mapper 标记，富消息重开 badge 回填不降级）
    const { markedPromptText, needsBackfill } = prepareSubmitPayload(deps, sessionId, segments, clientUuid, promptText)
    try {
      const reply = await deps.chatApi.editAndResend(
        sessionId,
        userMessageId,
        markedPromptText,
        clientUuid,
        needsBackfill ? segments : undefined,
      )
      if (!reply.edited) {
        // 领域失败臂（busy / no-mapping / extension-missing / nav-failed / pi-reclaimed /
        // workflow-running / content-blocked）：树可能未回退或不确定——收敛编排见
        // convergeEditResendReplyFailure。
        await convergeEditResendReplyFailure(reply, sessionId, chat, deps, promptText)
        return false
      }
      // 成功：受理记账（applyAcceptedSubmit 与 send 共用单源；reply.submit 是 delivery.submit
      // 同构受理回执，isCommand 命令登记等语义自动继承）
      applyAcceptedSubmit(chat, sessionId, segments, clientUuid, reply.submit)
      // 成功后一次 reconcileHistory（A-01-03 wave-1 修复，数据驱动收敛）：乐观截断后并发二次
      // 编辑的 busy 收敛重拉可能早于首次回退落盘，把旧消息按陈旧基线补回分区（界面显示模型
      // 看不到的旧消息）。成功路径原本无收敛点（下次切会话/重开才收敛）——reply 到达即重拉
      // 一次，reconcileHistory 以服务端基线为准、只保护流式尾部与未确认 user（刚 append 的
      // 编辑稿气泡在保护域内），陈旧基线在此收敛。
      await refetchHistoryBestEffort(sessionId, chat, deps)
      return true
    } catch (e) {
      // [W2] 不 throw（消费侧 Turn.vue submitEdit 无 try/catch，throw 只会变 unhandled
      // rejection）；收敛编排体 = convergeEditResendRpcFailure（B10 失败收敛表，模块级）。
      await convergeEditResendRpcFailure(e, sessionId, chat, deps, promptText)
      return false
    }
  }

  /**
   * 双态路由的未送达目标分支（B12）：delivery.cancel 收回未送达条目（原文随 cancel reply
   * 通道可供草稿回填——编辑稿即将以新消息提交，本通路不重复回填原文）+ 现状语义普通发送
   *（乐观截断 + submitNewMessage 受理记账），不调树回退 RPC。
   *
   * cancel reply 消费（P-07-1 / P-08-1 wave-1 修复，镜像撤回 handleCancelPendingDelivery
   * 对已送达形态的处置）：cancelled:false = 竞态落败 / 拒撤（点击瞬间条目已注入 'already
   * delivered' / 'not found' / 持久化失败拒撤）——旧稿已在 transcript、编辑稿再发 = 同一轮次
   * 双身份并存（G01 反例静默复活）。处置 = 不截断不重发（truncateFrom / submitNewMessage
   * 均不执行），按态 toast（editResendCancelRace）指引重新发起（已送达形态重试将路由到树
   * 回退编排），返回 false。仅 cancelled:true 才继续「截断后重发」。
   */
  async function editAndResendPendingTarget(
    sessionId: string,
    userMessageId: string,
    segments: Segment[],
    promptText: string,
  ): Promise<boolean> {
    // cancel RPC 本身失败（传输级）= 回执未达，维持既有「不阻断」语义；回执到达且
    // cancelled:false = 竞态落败 / 拒撤 → 不截断不重发。
    let cancelSettled = true
    let cancelReason: string | undefined
    try {
      const cancelReply = await deps.chatApi.cancelDelivery(sessionId, userMessageId)
      cancelSettled = cancelReply.cancelled
      cancelReason = cancelReply.reason
    } catch (e) {
      // best-effort 降级：cancel 失败不阻断编辑重发主链（「截断后重发」的现状语义不依赖
      // cancel 成败），未送达条目由内核对账器兜底收敛——warn 留痕非静默吞。
      console.warn(`[useChat] editAndResend pending-target cancel failed (continuing with resend), sid=${sessionId}`, e)
    }
    if (!cancelSettled) {
      // 竞态落败 / 拒撤（P-07-1 / P-08-1 wave-1 修复）：不截断不重发，零静默；原因段 =
      // cancel reply reason（P-05-04）。
      deps.toast.error(deps.t('composable.editResendCancelRace', { msg: cancelReason ?? 'cancel refused' }))
      return false
    }
    chat.truncateFrom(sessionId, userMessageId, true)
    try {
      await submitNewMessage(sessionId, segments, promptText)
      return true
    } catch (e) {
      // vid 门拒绝（防御纵深——按钮层已裁剪编辑入口，理论不可达）：专属文案指引回主会话。
      if (isVidRpcRejected(e)) {
        deps.toast.error(deps.t('composable.vidViewReadonly'))
        return false
      }
      if (isTransportLevelFailure(e, [BLOCKED_CLASSIFIED_CODE])) {
        const msg = toErrorMessage(e)
        deps.toast.error(deps.t('composable.sendFailed', { msg }))
        return false
      }
      console.warn(`[useChat] editAndResend RPC failed (classified envelope, toast suppressed, sid=${sessionId})`, e)
      return false
    }
  }

  /**
   * [U5 消息撤回 D6] 统一撤回编排：在途 / 已送达双态路由 + reply 消费（fire-and-forget，
   * 不 throw——错误全部经 toast 消化，与 compact 同契约）。编排体在模块级
   * handleRevokeMessage（handleSessionDelivery 同款形态——factory 保持行数门禁内）。
   */
  function revokeMessage(sessionId: string, targetId: string): Promise<void> {
    return handleRevokeMessage(sessionId, targetId, chat, deps)
  }

  /**
   * N1: 查询 session 历史是否被截断（有更早的 turn 可加载）。
   * [u4d] 从 store 截断窗口状态派生（SSOT，无独立布尔表）。
   */
  function hasMoreHistory(sessionId: string): boolean {
    return chat.getHistoryWindow(sessionId)?.truncated ?? false
  }

  /**
   * 「加载更早」游标翻页（[u6] crash-resilience §3.3 D4 中期；原 W4 H4 getFullHistory
   * 全量通路退役——游标翻页完全替代）。
   *
   * 游标 = store 当前**最旧消息**的文件侧身份（`piEntryId ?? id`；live 消息只 append
   * 尾部，分区最旧恒为文件侧已加载最早消息）。runtime 按游标返回「锚点之前的最近
   * 窗口」（活跃/离线两路径共用语义），prependHistory 前插 + 窗口状态更新：
   * - 页响应 truncated=true = 锚前仍有更早历史 → 顶部条保持；false = 翻页到头 → 按钮消失。
   * - loadedTurns 累计各页（「已加载最近 N 轮」的 N 随翻页增长）；totalTurnsEstimate
   *   未读到头时取历史估计与页估计的较大者（均为下界），读到头时页值即精确总量。
   * - cursor 未命中（消息已被清理/超扫描域）→ runtime 返回空页 + truncated=false
   *   （翻页到头语义，不报错），分区不变、按钮收敛。
   *
 * 幂等：空页不写入（显式短路 + prependHistoryMut 空数组安全网）。RPC 失败不破坏
 * 现有消息（catch 吞错，用户可重试）。
   *
   * [RD-1#4] 失败显形：返回 false（原 void 签名）——失败时分区与 truncated 窗口均不变
   * （「已到头」与「失败」在窗口状态上不可区分，旧签名让调用方只能静默复位 loading，
   * 用户侧症状 = 「点了没反应、无失败提示」）。调用方（useLoadMoreHistory）据此落
   * loadMoreError 态，由对话流顶部条渲染可重试错误行。
   *
   * @returns true = 本次翻页成功（含空页/到头语义，窗口状态已收敛）；
   *          false = 失败（RPC 抛错 / 游标缺失），分区与窗口状态均未变，可重试。
   */
  async function loadMoreHistory(sessionId: string): Promise<boolean> {
    try {
      // filelog F06：游标取「第一条带文件序号的消息」的文件侧身份。提示行（notice）可能被
      // 插到投影头部且没有 piEntryId——按投影首条取游标会让 cursor 变成提示行 key，
      // runtime 按 entryId 定位未命中 → 永远返回空页，旧历史翻不出来。
      const all = chat.getMessages(sessionId)
      const oldestFileMessage = all.find((message) => message.ordinal !== undefined)
      const fallback = oldestFileMessage === undefined ? all[0] : undefined
      const oldest = oldestFileMessage ?? fallback
      const cursor = oldest ? (oldest.piEntryId ?? oldest.id) : undefined
      if (cursor === undefined) {
        // 分区为空却请求翻页（理论不可达：truncated=true 时分区非空）——防御短路
        console.warn(`[useChat] loadMoreHistory skipped for session ${sessionId}: empty partition (no cursor anchor)`)
        return false
      }
      const reply = await deps.chatApi.getHistory(sessionId, { cursor, reason: 'load-more' })
      // 空页（翻页到头）短路：分区不变，仅窗口状态收敛（下方统一写）
      if (reply.messages.length > 0) {
        chat.prependHistory(sessionId, reply.messages, reply)
      }
      const prev = chat.getHistoryWindow(sessionId)
      const page = historyWindowFromReply(reply)
      chat.setHistoryWindow(sessionId, {
        truncated: page.truncated,
        loadedTurns: (prev?.loadedTurns ?? 0) + page.loadedTurns,
        totalTurnsEstimate: page.truncated
          ? Math.max(prev?.totalTurnsEstimate ?? 0, page.totalTurnsEstimate)
          : page.totalTurnsEstimate,
      })
      return true
    } catch (e) {
      // best-effort 降级：失败不破坏现有消息（分区与 truncated 窗口均不变），用户可重试；
      // false 返回值让调用方显形（useLoadMoreHistory 落 loadMoreError，RD-1#4）。
      console.warn(`[useChat] loadMoreHistory failed for session ${sessionId}:`, e)
      return false
    }
  }

  /**
   * 清理指定 session 的全部资源（W1 / S3：deleteSession 调用）。
   *
   * 取消 WS 流式订阅（streamSubscriptions 模块级 Map）+ 清理 chat store per-session 状态
   * （[u4d] 截断窗口状态分区由 chat.disposeSession 统一清）。session 删除后若不取消订阅，
   * WS 事件仍会推给已删 session 的 handler，且 Map 永久增长。
   */
  function disposeSession(sessionId: string): void {
    const unsub = streamSubscriptions.get(sessionId)
    if (unsub) {
      unsub()
      streamSubscriptions.delete(sessionId)
    }
    // [u4d] 截断窗口状态由下方 chat.disposeSession 内统一清理（store 分区），无需单独清
    // [投递所有权内核 u3b] 清内核派生视图 + morph 段（session 已销毁，帧/回执不再有意义）
    clearDeliveryProjection(sessionId)
    // [消息投递可靠性 A-bash] 帧观测计数随 session 销毁回收（防 Map 永久增长 + 跨 session 误判）
    bashTerminalFrameCounts.delete(sessionId)
    // [pi1-disposition-chat-flow U2] 命令条目登记表随 session 销毁回收（session 已删除，
    // handled/孤儿清除不再有意义）
    handledDeliveryTargets.delete(sessionId)
    // wave:renderer-subscribe：清除 MessageBus 订阅状态（SubscriptionState）。
    // 与 streamSubscriptions.delete 配对——session 删除后若不清，routeInbound 的 gap 检测
    // 仍会读残留 state（lastSeenSeq 基线 stale），且 Map 永久增长。
    clearSubscription(sessionId)
    chat.disposeSession(sessionId)
    // [D6-⑨ u7 / MF-10] 图片缓存记账同点清理：帽满标记 + 本 session 落盘图的路径记账
    // （标记是 main 回执派生缓存非权威，清后由 main 重判；deleteSession / LRU 驱逐 /
    // fork 回滚 / stream-sync 移除全部经本函数收敛，单点接线）。
    disposeImageCacheForSession(sessionId)
    // [remote-host-parity E15] 图片源解析记账同点清理（远程路径 → 缓存 URL 的 per-session
    // Map 分区；deleteSession / LRU 驱逐 / fork 回滚全部经本函数收敛，单点接线）
    disposeImageSourceForSession(sessionId)
    // [remote-host-parity E12] html 预览解析 in-flight 同点清理（per-session 分区，同上收敛点）
    disposeArtifactPreviewForSession(sessionId)
  }

  return {
    send,
    followUp,
    abort,
    compactBackground,
    editAndResend,
    revokeMessage,
    loadMoreHistory,
    hasMoreHistory,
    disposeSession,
    sendBash,
    abortBash,
    // [chat-log perf-batch P4] 思考链按需拉正文（ChatViewDeps.subscribeBody 的壳侧装配源）
    subscribeBody: (sessionId: string, key: string, contentIndex: number) =>
      subscribeBody(deps, chat, sessionId, key, contentIndex),
    // [u5a 退役] 前身 clearQueueState 转发（forceQuit 清 pi queue_update 快照）已删：
    // queueStates 分区及其读侧与写侧随本单元退役，pi 槽位回收由 delivery.drain 承担（u3c）。
    // 队列区数据源 = session.delivery 派生视图（disposeSession → clearDeliveryProjection 清理）。
  }
}

/**
 * 失效指定 session 的本地流订阅标记（session.exited 时由 useMessageEffects 调用）。
 *
 * 收到 session.exited = 服务端订阅必然已被 bus.clearSession 清除（pi 死亡 →
 * removeSessionEntry → clearSession），本地两层幂等标记必须同步失效，否则 respawn 后
 * ensureStreamSubscription 被短路，链路断裂：
 * - streamSubscriptions 条目不清 → events 层 handler 不重挂 + 残留旧 handler（若只删
 *   标记不 unsub，重挂后同 sid 双 handler 双 dispatch）；
 * - subscriptionStates 条目不清（clearSubscription）→ subscribeSession 幂等检查
 *   （subscribed=true）短路，不重发 subscribe RPC → 新 pi 的 message.* 定向推送无订阅者，
 *   UI 卡「进行中…」而回复实际已生成。
 *
 * 与 disposeSession 的区别：session 仍存在（dead 占位 UI 可「重新打开」），只失效订阅，
 * 不清 chat store 分区/截断窗口状态等业务状态。
 */
export function invalidateStreamSubscription(sessionId: string): void {
  const unsub = streamSubscriptions.get(sessionId)
  if (unsub) {
    unsub()
    streamSubscriptions.delete(sessionId)
  }
  // invalidateSubscription（非 clearSubscription）：额外清 in-flight 去重条目，防 respawn 后
  // 首次 ensureStreamSubscription 复用死 Promise 而不重发 subscribe RPC
  invalidateSubscription(sessionId)
}

/**
 * 驱逐退订复合入口的 RPC 通道（remote-use D2/U5）：壳侧注入 session.unsubscribe
 * transport 函数（双壳注入同一实现——core domain 层零 transport 值级依赖，订阅 RPC
 * 同款注入形态先例 = coordination/subscription-state 的 setSubscriptionPorts）。
 */
export interface LruUnsubscribeDeps {
  /** session.unsubscribe RPC（ack 型，reply void，renderer 不消费 payload） */
  unsubscribe(sessionId: string): Promise<void> | void
}

/**
 * 读 chat store 消息分区 keys（factory / pinia 双形态归一，D2 双壳共接同一入口）。
 * core factory 产物 messages = ShallowRef<Map>；桌面 pinia setup store 解包产物 = Map
 * 本体（ADR-0059 类型鸿沟）。instanceof 运行时判定是双形态的唯一归一点。
 */
function readPartitionKeys(chat: ChatStoreInstance): Set<string> {
  const carrier: unknown = chat.messages
  const map = carrier instanceof Map
    ? carrier
    : (carrier as { value: Map<string, unknown> }).value
  return new Set(map.keys())
}

/**
 * LRU 驱逐 + 连带退订复合入口（remote-use D2/U5）——sessionEntry.evictLru 的统一实现，
 * 双壳共接（桌面 useSidebar 与移动壳 app-runtime.ts 均接此函数，防双壳分叉）。
 *
 * 编排 = chat.evictIfNeeded()（驱逐本体，语义不变）+ 对被驱逐会话：
 * ① invalidateStreamSubscription——本地两层簿记失效（events handler 退订 + subscribe 幂等
 *   标记失效）。不退订的后果（D2 采用段）：被驱逐会话订阅仍在，后续消息经 commitMessages
 *   重建分区——驱逐白做；且订阅数量随打开会话数线性增长（LAN 流量 + 锁屏探活电量同增）。
 * ② session.unsubscribe RPC（fire-and-forget）——服务端停发该会话 live push。
 * 切回被驱逐会话重走 13 步切入链（步 5 订阅 + 步 9 基线合并清洗），既有重复防御就位。
 *
 * 「谁被驱逐」的观测 = 驱逐前后分区 keys 差集：evictIfNeeded 是同步函数（阈值判定 +
 * 逐个删除全同步），单线程同步执行内无并发窗口，差集即被驱逐集合（含联动驱逐的派生键）。
 * [缺陷 A 修复确认] 未 touch 主分区（无 sessionLastAccessed 记录）现按 lastAccessed=0
 * 最旧候选参与淘汰——差集自动覆盖这类分区（驱逐发生 → before 有、after 无），退订与
 * 停发 RPC 对它们同样生效，无需本函数额外判定。派生键（subagent:/agentcall: 前缀）无订阅
 * 簿记（ensureStreamSubscription 只以真实 sid 调用），跳过——簿记失效是 no-op，退订是纯冗余 RPC。
 *
 * 与 disposeSession（删除路径）的分工：disposeSession 走 clearSubscription 全清（session
 * 永久消失）；本入口走 invalidateStreamSubscription（session 仍存在，重切时订阅须可重建）。
 */
export function evictLruWithUnsubscribe(
  chat: ChatStoreInstance,
  deps: LruUnsubscribeDeps,
): void {
  const before = readPartitionKeys(chat)
  chat.evictIfNeeded()
  const after = readPartitionKeys(chat)
  for (const sid of before) {
    if (after.has(sid)) continue
    if (isVirtualKey(sid)) continue
    invalidateStreamSubscription(sid)
    // fire-and-forget：ack 型 RPC，停发副作用由 runtime 侧体现；失败仅 warn——
    // 簿记失效已同步完成（先于 RPC），RPC 失败不回滚驱逐（下次驱逐再试，幂等）
    void Promise.resolve(deps.unsubscribe(sid)).catch((e) => {
      console.warn(`[useChat] unsubscribe evicted session ${sid} failed:`, e)
    })
  }
}
