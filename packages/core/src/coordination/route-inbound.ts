/**
 * route-inbound —— 入站消息分发器（迁移自 renderer useConnection.ts routeInbound，IF1/IF2/IF4 + DM3）。
 *
 * 对每条入站 ServerMessage：
 *   1. 若 msg.id 命中 pending → resolveEnvelope 委托 pending 层（envelope 展开，ES1）→ return（D7）
 *   2. 查 ROUTE_TABLE 精确 type 条目——条目为声明式 schema（D2，error 单条目已合并）：
 *      { sessionEffect?, globalEffect?, crossSession?, payloadGuard? }，dispatchRouted
 *      持有唯一路由序言（prologue）：
 *      - 有 sid → seqGate（subscription-state.seqGate）→ dispatchSession → crossSession?
 *        → payloadGuard 过 → sessionEffect?.()
 *      - 无 sid → dispatchGlobal → globalEffect?.() → L9 前缀 warn（session./message.）
 *   3. 未命中条目走 dispatcher 默认路径（语义 = 原 FALLBACK 恒真兜底，纯兜底零特判）：
 *      有 sid 只做 seqGate + dispatchSession；无 sid → dispatchGlobal + L9 warn。
 *      'error' 的完整生命周期收敛在单条目内：sessionEffect=onSessionError（有 sid）、
 *      globalEffect=无 sid + 无 id 的 onGlobalError 兜底（阶段 B 合并，原默认路径
 *      特判删除）
 *
 * session 隔离规则不变（AGENTS.md 关键规则 #7）：session 级消息按 sessionId 路由到 session 通道，
 * 无 sessionId 走 global 通道（config.* 及 model.list 等广播）。两通道互不串扰。
 *
 * seq gap 检测（D7 id/seq 互斥；D1 后协议归 subscription-state）：msg.seq 是 server-push
 * live 事件的序号（per-session，bus.publish 分配）。判定 + gap 簿记写入 + 基线推进收在
 * subscription-state.seqGate（状态所有者持有协议，MF-3/PR#175 时序论证在其注释内）；
 * 本模块 applySeqGap 只做 gate 调用 + reconcile 的 fire-and-forget 触发（subscribeSession
 * 持 RPC 端口）。对已 subscribe 的 session（SubscriptionState.subscribed=true）：
 *   - seq <= lastSeenSeq → 丢弃（reconcile 回放的重复或乱序）
 *   - seq > lastSeenSeq+1 → 触发 subscribeSession(sid, lastSeenSeq) reconcile（ES2 失败兜底），
 *     当前 msg 仍 dispatch（基线不在此推进，MF-3：reconcile 成功后才推进）
 *   - seq === lastSeenSeq+1 → 正常递进，dispatch + 更新 lastSeenSeq
 * 未 subscribe 的 session（state 不存在或 subscribed=false）不做 gap 检测，正常 dispatch
 * （渐进迁移，remove-bandaids wave 统一）。pending 路径（msg.id 分支）不受 seq 影响——
 * id/seq 来源互斥（D7）。
 *
 * core 零 import renderer（D3 降级后形态）：pending/events/subscribe 三件套已下沉
 * core/transport/api，生产路径由 configureRouteInbound 缺省直连真实模块（defaultPorts）；
 * TransportPorts 仅作 core 内部测试 seam（测试注入 fake，不出现在壳装配侧）。
 * effect 兜底经 InboundEffects 注入（undefined 跳过）。
 */
import type { PiEntry, PiToolCallEntryForm, ServerMessage, ServerMessageMap, Subagent, ResyncReason } from '@taiji/shared'
import {
  seqGate,
  subscribeSession,
  getSubscriptionState,
  setSubscriptionPorts,
  setWatermarkAckPort,
  reportAppliedWatermark,
  noteOrdinal,
} from './subscription-state'
import * as pendingApi from '../transport/api/pending'
import * as eventsApi from '../transport/api/events'

/**
 * filelog F09：seq 门豁免按谓词判定——`session.snapshot` / `message.entry_appended` 与
 * 带 ordinal 的 `message.message_end` 是文件事实帧（由 ordinal / 六条规则门控，豁免）；
 * 无 ordinal 的 message_end 仍是 legacy 记录（必须过 seq 门推进 lastSeenSeq / 做缺口判定，
 * 否则旧 runtime 的 seq 空间出现伪缺口或丢段不回拉）。
 */
function bypassesSeqGate(msg: ServerMessage): boolean {
  if (msg.type === 'session.snapshot' || msg.type === 'message.entry_appended') return true
  if (msg.type !== 'message.message_end') return false
  return typeof (msg.payload as { ordinal?: unknown }).ordinal === 'number'
}

// ── 端口契约（IF1） ────────────────────────────────────────────────

/**
 * 入站分发依赖的 WS 能力范围（IF1）——D3 后为 **core 内部测试 seam**。
 *
 * 生产路径不经本接口：configureRouteInbound 缺省用 defaultPorts（真实模块直连）：
 * - pending → transport/api/pending 的 resolve/reject/rejectAll/has/resolveEnvelope
 * - events → transport/api/events 的 dispatchSession/dispatchGlobal/dispatchCrossSession
 * - subscribe → transport/api/domains/session.subscribe
 *
 * 仅 core 测试注入 fake 实现替换以上三件套（vi.mock 模块或显式传参均可）。
 * 所有字段必填（subscribe 必须提供，gap 检测副作用依赖它）。
 */
export interface TransportPorts {
  pending: {
    resolve(id: string, payload: unknown): void
    reject(id: string, error: unknown): void
    rejectAll(error: unknown): void
    /** 该 id 是否对应一个 pending 请求（区分 RPC reply 与带 id 的广播，见 routeInbound 注释）。 */
    has(id: string): boolean
    /**
     * 按 envelope 语义 settle pending 请求（收尾 6：envelope 展开下沉 pending 层，R2/ES1）。
     *
     * 接受原始 ServerMessage：id 命中 pending 时——
     * - type==='error'：展开 error envelope（code 提取 + details.detail 展开到 Error）后 reject；
     * - 其他 type：resolve msg.payload 原样。
     * id 缺失或未命中 pending（如带 nextPushId 的广播）→ no-op，绝不吞广播。
     * 实现位于 renderer api/pending（route-inbound 的 pending 分流出口）。
     */
    resolveEnvelope(msg: ServerMessage): void
  }
  events: {
    dispatchSession(sessionId: string, msg: ServerMessage): void
    dispatchGlobal(msg: ServerMessage): void
    /** 带 sid 消息的全局消费者分发（ADR-0060 crossSession 通道）。 */
    dispatchCrossSession(msg: ServerMessage): void
  }
  subscribe(
    sessionId: string,
    fromSeq?: number,
    reason?: ResyncReason,
    opts?: { includeSnapshot?: boolean },
  ): Promise<ServerMessageMap['session.subscribe']>
  subscribeByOrdinal?(
    sessionId: string,
    fromOrdinal?: number,
    reason?: ResyncReason,
    opts?: { includeSnapshot?: boolean },
  ): Promise<ServerMessageMap['session.subscribe']>
}

/**
 * 路由表命中的 effect 类兜底回调集（IF2，全部可选）。
 *
 * 路由表条目在 dispatchSession/dispatchGlobal 之后调用对应回调；undefined 跳过。
 * renderer 侧（W2）把现有 useConnection 实现
 * （handleSessionExited/handleCompletion/applyRecords/triggerWorkflowReload/toast）注册进来，
 * 行为与现状一致。
 */
export interface InboundEffects {
  onSessionExited?(sessionId: string, payload: { code: number | null; reason: string }): void
  /**
   * [u8] pi 崩溃自动恢复成功（session.restored，crash-resilience D7）。
   * renderer 实现：恢复 dead 态标记 + 对话流插入恢复提示条（T4 文案）。
   * frame 经 ring 回放到达（恢复发生时 renderer 订阅已被 bus.clearSession 清除），
   * 回放路径（dispatchRouted replay）同样触发本回调——session.exited 兜底同款挂法。
   */
  onSessionRestored?(sessionId: string, payload: { sessionId: string; attempts: number }): void
  /**
   * [u8] pi 崩溃自动恢复失败（session.restoreFailed）。willRetry=false（连续 2 次熔断）时
   * renderer 把提示条切失败态（重试按钮）；willRetry=true 的中间失败仅日志，不渲染。
   */
  onSessionRestoreFailed?(
    sessionId: string,
    payload: { sessionId: string; attempts: number; willRetry: boolean; reason: string },
  ): void
  /**
   * [retry-sound] willRetry=true 表示「本次 error 是 pi auto-retry 的中间失败，turn 未结束」
   * （pi agent_end 恒发该字段，runtime event-adapter 透传）。renderer 完成提示音据此静音中间失败：
   * 只有 willRetry=false/缺省 的终态才发声/标未读。语义先例：session.restoreFailed.willRetry。
   */
  onMessageComplete?(sessionId: string, payload: { sessionId?: string; stopReason?: string; willRetry?: boolean }): void
  onSubagents?(sessionId: string, subagents: Subagent[]): void
  /**
   * [E-4] subagent entry 帧兜底消费（session.subagentEntriesAppended，SubagentTee 产出）。
   *
   * 与 onSubagents 同定位：在所有 session（含非活跃）生效——帧先于 drawer 打开到达时
   * 也要写虚拟分区（§6.1 分区惰性创建），不能依赖 per-focus 订阅。renderer 实现经
   * subagentVirtualId(sessionId, subagentId) 构造虚拟分区 id 后调 chatStore.applySubagentEntries。
   */
  onSubagentEntries?(
    sessionId: string,
    subagentId: string,
    entries: Array<PiEntry | PiToolCallEntryForm>,
    /**
     * [quota-call-refresh §G2] 子代理已验证生效模型 canonical 词形 "provider/id"（additive
     * 可选；payload.model 缺席 = stamp 未播种帧，undefined）。归属来源 = 发送侧每子代理 stamp
     * （get_state 回执回读播种，先于 assistant entry 定稿 + setModel switched 回读更新，经 subagent.raw_stdout
     * payload.model → subagent-tee 透传），**不**是主 agent 当前模型（裁决③）。
     */
    model?: string,
  ): void
  /**
   * [quota-call-refresh] assistant message_end 帧兜底消费（message.message_end）。
   *
   * 主路径计数信号：一条 assistant message_end = 一次 provider 调用（含 aborted/error
   * 轮——它们确实打了 provider）。renderer 实现 = monitor.recordProviderCall(sid, messageId)。
   * 与 onSubagents 同定位：在所有 session（含非活跃）生效——计数不能依赖 per-focus 订阅。
   * payload 锚定 protocol SSOT（runtime 改形状时此处编译报错）。
   */
  onAssistantMessageEnd?(sessionId: string, payload: ServerMessageMap['message.message_end']): void
  /**
   * [workflow 域重做 next] workflowNext:event 增量帧兜底消费（B6 G6-2b 接线）。
   * 帧形状锚 protocol SSOT（`{sessionId, runId, seq, event}`）；renderer 消费面只取
   * `{sessionId, runId, seq}` 调新 store 的 onWorkflowNextFrame（帧只失效、不直写 store）。
   * 与 session.subagents 同定位：在所有 session（含非活跃）生效，不依赖 per-focus 订阅。
   */
  onWorkflowNextFrame?(sessionId: string, payload: ServerMessageMap['workflowNext:event']): void
  onGlobalError?(message: string): void
  /**
   * 带 sessionId、未命中 pending 的 error envelope 兜底（D6b，integrity-hardening §3.6）。
   *
   * 到达此处的只剩 fire-and-forget 路径的失败（请求级失败带 msg.id，已在 pending 分流
   * reject）——典型：extension.ui_response 目标 session 无进程（pi 死后残留弹窗的作答）。
   * 此前这类消息落 session 通道后被静默丢弃（无 'error' type 消费者），用户作答石沉大海；
   * 现经 effect 进消息流 error 展示。
   */
  onSessionError?(sessionId: string, payload: { code?: string; message?: string }): void
}

// ── ROUTE_TABLE（DM3，D2 阶段 A 声明式） ────────────────────────────

/**
 * 声明式路由表条目（D2 阶段 A）——条目只声明「分发之后发生什么」，路由序言
 * （seqGate → dispatchSession/crossSession → 检查 → effect）由 dispatchRouted 统一执行，
 * 条目不再各持 handle 函数体：「type ∧ 有 sid」合取在 dispatcher 判定，条目无
 * `if (!sid) return` 防御（sessionEffect 只在有 sid 分支被消费）。
 *
 * 检查归宿（两类语义不同，分置）：
 * - **跳过型**（payloadGuard）：坏形状 → 不调 effect、dispatchSession/crossSession 分发
 *   照常（per-session 订阅者可能自带消费逻辑）——布尔门，由 dispatcher 在分发之后、
 *   effect 之前统一执行，只门控 effect 调用、不门控分发。
 * - **整形型**（'error' 的 `typeof payload.message === 'string' ? … : 'Unknown error'`）：
 *   message 非法时**仍调** effect 传兜底值，非跳过——布尔门承载不了参数兜底，留在
 *   sessionEffect 的参数构造处，不入 payloadGuard。
 */
export interface RouteTableEntry {
  /** 有 sid 分支的 effect 回调（dispatcher 在 dispatchSession/crossSession 与 payloadGuard 之后调用）。 */
  sessionEffect?(sid: string, payload: ServerMessage['payload'], effects: InboundEffects): void
  /**
   * 无 sid 分支的 effect 回调（dispatcher 在 dispatchGlobal 之后、L9 warn 之前调用）。
   * 生产使用方：'error' 条目（无 sid + 无 id 的 onGlobalError 兜底，检查语义内迁条目）。
   */
  globalEffect?(msg: ServerMessage, effects: InboundEffects): void
  /** 带 sid 但需同时分发到全局消费者（原 CROSS_SESSION_TYPES 白名单的声明式形态，ADR-0060 决策1）。 */
  crossSession?: boolean
  /** 跳过型检查：返回 false → 只跳过 effect 调用，dispatchSession/crossSession 分发照常。 */
  payloadGuard?(payload: ServerMessage['payload']): boolean
}

/**
 * seq gate 调用 + reconcile 触发（IF3 副作用编排点，D1 后形态）。
 *
 * 判定、gap 簿记写入（recordGapDispatchedSeq）、基线推进（updateLastSeenSeq）全部收在
 * subscription-state.seqGate——状态所有者持有协议，MF-3 / PR #175 的时序论证见其 gap
 * 分支注释。本函数只追加 reconcile 的 fire-and-forget 触发：subscribeSession 持 RPC
 * 端口（subscribeImpl，由 configureRouteInbound 经 setSubscriptionPorts 注入），失败由
 * 其内部 console.warn 消化（ES2），基线推进时机由其 max() 收敛负责。
 *
 * @returns 是否继续 dispatch（false = drop，调用方直接 return）
 */
function applySeqGap(sid: string, msg: ServerMessage): boolean {
  const gate = seqGate(sid, msg)
  if (gate.action === 'drop') {
    return false
  }
  if (gate.reconcileFromSeq !== undefined) {
    // gap detected：回拉缺失段（fromSeq = reconcileFromSeq，排他下界覆盖全部缺失段）。
    // 当前消息仍 dispatch（gate 已返回 dispatch + 写入去重簿记）。
    //
    // [prune P-01-1 / F-06-3] light 会话必须保持档位：不带 opts 时 requestedFull=true →
    // ① 状态条目的 snapshotMode:'light' 被抹成 full（此后 message.* 不再轻量早退，
    // ② reply 带 messages/pathVersion → replay 出 session.snapshot 把未打开会话全量
    // hydrate 并建分区（T8「冷启 20 会话 partitionCount ≤ 1」被一次 gap 破功）。
    // 轻量会话缺失的 seq 本来就是它主动丢弃的内容帧，带 includeSnapshot:false 时
    // runtime reply 为空快照，reconcile 只推进基线不回内容——这正是要的形态。
    const lightOpts =
      getSubscriptionState(sid)?.snapshotMode === 'light' ? { includeSnapshot: false } : undefined
    void subscribeSession(sid, gate.reconcileFromSeq, undefined, lightOpts)
  }
  return true
}

/**
 * 路由序言的 session 半边（dispatchRouted 有 sid 分支提取，行为零改变）：
 * seqGate → dispatchSession → crossSession? → payloadGuard → sessionEffect。
 * 闭包变量 resolved.events / effectsCtx 改经参数注入。
 */
function dispatchSessionRouted(
  entry: RouteTableEntry | undefined,
  msg: ServerMessage,
  sid: string,
  events: TransportPorts['events'],
  effectsCtx: InboundEffects,
): void {
  if (!bypassesSeqGate(msg) && !applySeqGap(sid, msg)) return
  if (msg.type === 'message.entry_appended' || msg.type === 'message.message_end') {
    const ordinal = (msg.payload as { ordinal?: unknown }).ordinal
    if (typeof ordinal === 'number') noteOrdinal(sid, ordinal)
  }
  events.dispatchSession(sid, msg)
  // ADR-0060：crossSession 声明条目（原白名单）在 seqGate 之后、dispatchSession 之后
  // 额外分发到全局消费者——gate drop 的重复消息 crossSession 也不发（防 ExtensionHost
  // 重复处理，与 session 通道 drop 语义一致）。
  if (entry?.crossSession) {
    events.dispatchCrossSession(msg)
  }
  // 跳过型检查（D2 检查两类分置）：只门控 effect 调用，不门控 dispatchSession/
  // crossSession 分发（per-session 订阅者可能自带消费逻辑）。
  if (entry?.payloadGuard && !entry.payloadGuard(msg.payload)) return
  entry?.sessionEffect?.(sid, msg.payload, effectsCtx)
}

/**
 * 路由序言的 global 半边（dispatchRouted 无 sid 分支提取，行为零改变）：
 * dispatchGlobal → globalEffect? → L9 前缀 warn。默认路径为纯兜底（阶段 B 后
   * 零 type 特判）：'error' 的无 sid 兜底已并入条目 globalEffect（含 !msg.id 检查），
 * 未命中条目的消息只做通道分发 + L9 warn。
 */
function dispatchGlobalRouted(
  entry: RouteTableEntry | undefined,
  msg: ServerMessage,
  events: TransportPorts['events'],
  effectsCtx: InboundEffects,
): void {
  events.dispatchGlobal(msg)
  entry?.globalEffect?.(msg, effectsCtx)
  // L9：session 级消息（type 以 session./message. 开头）缺失 sessionId 时 warn，
  // 让 runtime bug 可见（违反隔离要求应有 fail-fast 信号，而非静默降级到 global 丢弃）
  if (msg.type.startsWith('session.') || msg.type.startsWith('message.')) {
    console.warn('[core/coordination] session-level message missing sessionId, routed to global:', msg.type)
  }
}

/**
 * ROUTE_TABLE —— 精确 type 匹配的声明式条目表（DM3，TC1；Q1-4：Record 直查 O(1)）。
 *
 * type 即 Record key（type 互斥，精确匹配同一消息只命中一条）。查表必须经
 * hasOwnProperty.call 判定自有键（见 dispatchRouted 内 [Q1-4] 注释）。
 *
 * 收编 effect 类 type（session.exited / message.complete / session.subagents /
 * workflowNext:event / error-with-sid）：
 * remote-use 的 busy/idle/presence/deleting/deleted 分支未迁入（feat-remote-use 未合并），
 * 由 connection-lifecycle slice 承接（届时作为新条目追加，不修改路由核心）。
 *
 * crossSession-only 骨架条目（原 CROSS_SESSION_TYPES 白名单 8 type）：这些 type 虽带
 * sessionId（走 session 通道），但 ExtensionHost 是全局单例消费者（ViewHostStore 按
 * per-session Map 分区，需收所有 session 的下行，不随 session 切换退订），故 dispatcher
 * 在 dispatchSession 后额外 dispatchCrossSession。声明式形态下无需 effect 回调，
 * 只含 crossSession 字段的骨架条目即可表达（原「不进 ROUTE_TABLE……硬塞会产出雷同
 * handle 函数」的表达力缺陷由此消除）。
 *
 * type 分隔符与 runtime wire 实际格式一致（shared/protocol.ts ServerMessageType）：
 * extension:widget/widgetGui/notify 用冒号；extension.dialog 用**点号**
 * （pi1-disposition-chat-flow D6 起 dialog 族取代原 extension.ui_request，runtime
 * event-adapter 实发 'extension.dialog'，与 protocol.ts + MessageBusBridge
 * EXTENSION_HANDLERS 同源）。
 *
 * 导出清单说明：导出供 route-inbound.test.ts 注册探针条目（payloadGuard「不门控分发」
 * 契约的接口级验证——生产 payloadGuard 条目均无 crossSession 声明，需注入探针才可
 * 组合验证）与声明形状锁定；生产消费方只读，不 mutate（与 subscription-state 的
 * resetSubscriptionStates 同类测试支撑导出）。globalEffect 自阶段 B 起有生产条目
 *（'error'），其行为直接经 dispatcher 断言，无需注入。
 */
export const ROUTE_TABLE: Record<string, RouteTableEntry> = {
  'session.exited': {
    // session.exited 兜底：进程退出必须标记 dead + toast，不能只依赖惰性的 session
    // 通道订阅（首次 send 前可能无订阅者 → dispatchSession no-op → 错误丢弃）。
    sessionEffect(sid, payload, effects) {
      effects.onSessionExited?.(sid, payload as { code: number | null; reason: string })
    },
  },
  // [u8] pi 崩溃自动恢复结果（crash-resilience D7）：与 session.exited 同款兜底挂法——
  // 恢复发生时 renderer 订阅已被 bus.clearSession 清除，帧主要经 ring 回放到达
  //（dispatchRouted replay 共享 ROUTE_TABLE effects），必须有条目才能触发 effect。
  'session.restored': {
    // payload 锚定 protocol SSOT（runtime 改形状时此处编译报错，workflowNext:event 同款）。
    sessionEffect(sid, payload, effects) {
      effects.onSessionRestored?.(sid, payload as ServerMessageMap['session.restored'])
    },
  },
  'session.restoreFailed': {
    sessionEffect(sid, payload, effects) {
      effects.onSessionRestoreFailed?.(sid, payload as ServerMessageMap['session.restoreFailed'])
    },
  },
  'message.complete': {
    // message.complete 兜底：后台完成时提示音 + 未读标记（renderer 注册回调内实现）。
    // payload 整体透传（含 [retry-sound] willRetry——中间失败静音判据，见 InboundEffects 注释）。
    sessionEffect(sid, payload, effects) {
      effects.onMessageComplete?.(sid, payload as { sessionId?: string; stopReason?: string; willRetry?: boolean })
    },
  },
  'session.subagents': {
    // session.subagents 兜底：subagent 终态推送必须在所有 session 生效（含非活跃），
    // 不能只依赖 per-focus 订阅（切走即退订 → 终态丢弃 → 侧栏卡 running）。
    // 跳过型检查（D2）：subagents 非数组 → 跳过 effect、dispatch 照常。
    payloadGuard: (payload) => Array.isArray((payload as { subagents?: unknown }).subagents),
    sessionEffect(sid, payload, effects) {
      effects.onSubagents?.(sid, (payload as { subagents: Subagent[] }).subagents)
    },
  },
  'session.subagentEntriesAppended': {
    // [E-4] subagent entry 帧兜底：写 chatStore 虚拟分区必须在所有 session 生效
    //（帧先于 drawer 打开——分区惰性创建不依赖订阅，§6.1）。跳过型检查对齐
    // session.subagents 条目（subagentId 非空 + entries 数组，坏形状跳过 effect 但
    // dispatch 照常——per-session 订阅者可能自带消费逻辑）。
    payloadGuard: (payload) => {
      const p = payload as { subagentId?: unknown; entries?: unknown }
      return typeof p.subagentId === 'string' && p.subagentId !== '' && Array.isArray(p.entries)
    },
    sessionEffect(sid, payload, effects) {
      const p = payload as { subagentId: string; entries: Array<PiEntry | PiToolCallEntryForm>; model?: string }
      // [quota-call-refresh §G2] 第 4 参 model 透传（additive）：payload 形状锚
      // ServerMessageMap——runtime 改帧形状此处编译红。缺席 = undefined（旧形态帧）。
      effects.onSubagentEntries?.(sid, p.subagentId, p.entries, p.model)
    },
  },
  'message.message_end': {
    // [quota-call-refresh] 主路径计数信号：一条 assistant message_end = 一次 provider 调用
    //（含 aborted/error 轮——它们确实打了 provider）。计数必须在所有 session（含非活跃）
    // 生效，故走 ROUTE_TABLE 兜底而非 per-focus 订阅。
    // 跳过型检查（D2，对齐 session.subagents / session.subagentEntriesAppended）：entry 非
    // message 或 role 非 assistant → 跳过 effect、dispatch 照常（user/toolResult/custom 帧的
    // per-session 订阅者——对话流 reducer——各有消费逻辑，不受本条目门控）。
    payloadGuard: (payload) => {
      const p = payload as { entry?: { type?: unknown; message?: { role?: unknown } } }
      return p.entry?.type === 'message' && p.entry.message?.role === 'assistant'
    },
    sessionEffect(sid, payload, effects) {
      effects.onAssistantMessageEnd?.(sid, payload as ServerMessageMap['message.message_end'])
    },
  },
  'workflowNext:event': {
    // workflow 域重做（next）增量帧兜底：run 事件增量信号触发新 store 重取（帧只失效、
    // 不直写 store，C-data-04），在所有 session（含非活跃）生效，不依赖 per-focus 订阅。
    // 跳过型检查（D2，对齐 session.subagents）：runId 非空 + seq 为数值才调 effect，
    // 坏形状跳过 effect 但 dispatch 照常（per-session 订阅者可能自带消费逻辑）。
    payloadGuard: (payload) => {
      const p = payload as { runId?: unknown; seq?: unknown }
      return typeof p.runId === 'string' && p.runId !== '' && typeof p.seq === 'number'
    },
    sessionEffect(sid, payload, effects) {
      // payload 锚定 protocol SSOT（ServerMessageMap['workflowNext:event']，MF-4）：
      // runtime 改帧形状时此处编译报错，不再静默收 undefined。
      effects.onWorkflowNextFrame?.(sid, payload as ServerMessageMap['workflowNext:event'])
    },
  },
  'error': {
    // D6b：带 sid 的 error envelope 兜底（见 InboundEffects.onSessionError 注释）。
    // 整形型检查留 sessionEffect 参数构造处（D2 检查两类分置）：payload.message 缺失时
    // 兜底通用文案，防御运行时坏形状。error envelope 无 seq（broker.send 直发，非
    // bus.publish live 帧）→ seqGate 无 seq 分支正常放行，不触发 gap reconcile。
    sessionEffect(sid, payload, effects) {
      const p = payload as { code?: string; message?: string }
      effects.onSessionError?.(sid, {
        code: p.code,
        message: typeof p.message === 'string' ? p.message : 'Unknown error',
      })
    },
    // 无 sid 兜底（阶段 B 自 dispatcher 默认路径特判 `msg.type === 'error' && !msg.id`
    // 逐字迁入）：!msg.id 检查保留——带 id 的 error 若未命中 pending（如 reply 超时后
    // 迟到），只 dispatchGlobal 不 toast；无 id 的 server-push 全局 error（如 config
    // 加载失败）才 toast（renderer 注册 onGlobalError 实现 toast）。
    globalEffect(msg, effects) {
      if (msg.id) return
      const p = msg.payload as { message?: string }
      effects.onGlobalError?.(typeof p.message === 'string' ? p.message : 'Unknown error')
    },
  },

  // ── crossSession-only 骨架条目（原 CROSS_SESSION_TYPES 白名单，ADR-0060 决策1）──
  'extension:widget': { crossSession: true },
  'extension:widgetGui': { crossSession: true },
  'extension:notify': { crossSession: true },
  'extension.dialog': { crossSession: true }, // 点号：runtime wire 实际格式（见 ROUTE_TABLE 注释）
  // P2-2 失效链（D-recheck2-1）：挂起 UI 请求终结广播——非 respond 终结（abort turn /
  // 退出 plan / 回收 / session 销毁）与 respond 跨端应答终结（reason='responded'，另一平级
  // 客户端先作答，另一侧壳按同一失效链摘表单）。bridge EXTENSION_HANDLERS 有解析器（归一
  // 'requests-invalidated'
  // 事件 → useExtensionUI 摘审批条/表单），但本表此前漏声明——帧只进 session 通道、bridge
  // （onGlobal/onCrossSession 双订阅）永收不到，审批条僵尸 ready 残留。
  'extension:requestsInvalidated': { crossSession: true },
  // plugin:* 带 sid 下行（runtime 广播注入 sessionId）：ExtensionHost 全局单例消费者需同时收
  // session 通道 + crossSession 通道（ViewHostStore / DialogRequestQueue 按 per-session 分区）
  'plugin:uiRequest': { crossSession: true },
  'plugin:viewUpdate': { crossSession: true },
  // plugin-header-action-modal-points（AP-1）：帧 payload 同样由 runtime 广播注入
  // sessionId，但消费方是全局单例（HeaderActionStore 徽标镜像，经 MessageBusBridge
  // PLUGIN_HANDLERS 归一）——漏声明则帧只进 session 通道、bridge
  // （onGlobal/onCrossSession 双订阅）永收不到：徽标恒空。
  'plugin:headerActionUpdate': { crossSession: true },
  // canvas 失效链（session-store-layout-inversion D4）：runtime 侧 canvas.updated 是豁免
  // 清单（broker GLOBAL_BROADCAST_SESSION_ID_EXEMPT）登记的全局广播、payload 带归属
  // sessionId——按 payload 形状进 session 通道，漏声明则模块级单订阅
  // （use-canvas-sync onCrossSession）永收不到：托盘计数不刷新 / 创建后自动唤起死亡。
  'canvas.updated': { crossSession: true },
  'artifact.updated': { crossSession: true },
  'artifact.present': { crossSession: true },
  'comment.updated': { crossSession: true },
  // ── E 程序增量通道（会话摘要投影 + 增量通道，design §路由与消费）──
  // session.summary / session.removed 帧均带顶层 sessionId 走 sid 分支：seqGate 无 seq
  // 放行（error 条目同款；broker 全局通道帧不占 bus seq 空间）→ dispatchSession（未订阅
  // 会话空 handler 集 no-op，零成本）→ crossSession 分发到全局单例消费面（ADR-0060 消费
  // 面登记：desktop session-api-port 列表接线（store upsert/remove）、mobile sessions-runtime
  // 未读基线、desktop useArchiveView archiveCount）。帧不出现在 onGlobalType('config.sessions')
  // 消费者面前；TOPIC_TABLE / STATE_TYPE_KEY_MAP 零登记（check-summary-channel.mjs 防线），
  // 重连收敛只靠 config.sessions 拉取快照（ADR-0097）。
  'session.summary': { crossSession: true },
  'session.removed': { crossSession: true },
}

// ── configureRouteInbound（IF4） ───────────────────────────────────

/**
 * 生产默认端口（D3）：直连 core transport/api 真实模块（模块级单例，与 request 层 /
 * renderer 壳桥解析到同一实例）。configureRouteInbound 不传 ports 时使用。
 *
 * subscribe 经动态 import 惰性解析：顶层静态值使用 domains/session 会把
 * session→request→ws-client 链拉进本模块静态图，破坏外部测试（renderer api 层
 * mock send 的 8 文件 39 用例，清单见下方 [HISTORICAL]）对 ws-client 的 vi.mock 拦截——u4 实证无论 mock 说明符
 * 用 package 子路径还是跨包相对路径均失效；pending/events 无 ws-client 下游链，
 * 静态值使用无害。subscribe 是低频 RPC 路径（首次订阅 + gap reconcile），模块
 * 缓存后动态 import 零成本。
 *
 * [HISTORICAL] D9 曾按设计尝试回直静态 import 并回退：即便 use-connection 测试
 * 已改经 dispatcher 注入（不再依赖 mock 拦截 defaultPorts），P5 探针（renderer
 * 全量测试）仍红 8 文件 39 用例——renderer api 层测试 mock 的 send 经
 * core/transport/api（barrel 静态图）解析，与本模块静态拉入的 ws-client 实例
 * 分属两个模块身份，mock 拦截不到（api/composer-domain、preset-domain、
 * quota-domain、session-removebycwd、t4-api-layer、usage-forcequit-domains、
 * extension-upgrade、new-task/session-api）。renderer mock 链收尾前，动态
 * import 是静态依赖图与测试入口的唯一兼容形态（设计 D9 附带降级路径）。
 */
const defaultPorts: TransportPorts = {
  pending: pendingApi,
  events: eventsApi,
  subscribe: (sessionId, fromSeq, reason, opts) =>
    import('../transport/api/domains/session').then((m) => {
      // [chat-log conflation-ack] 同一动态 import 顺带装配回水位端口（client.ack 的发送实现）——
      // 复用既有 import 而非新增一个：静态值使用会把 ws-client 拉进本模块静态图，破坏 renderer
      // api 层测试的 mock 拦截（[HISTORICAL] D9）。装配点选在首次 subscribe（连接建立后、任何
      // 记录流之前）；端口未就绪时回报 no-op，下一次水位前进补报（自愈，不猜不等）。
      setWatermarkAckPort((sid, watermark) => { m.ackWatermark(sid, watermark) })
      // opts 必须透传：light 档位（includeSnapshot:false）只经本参数到达 wire——
      // 在此丢弃会让 runtime 按缺省 full 处理（T8 冷启 20 会话建满空分区）。
      // opts 未传时保持 3 参调用（缺省路径 wire 字节不变的既有契约）。
      return opts === undefined
        ? m.subscribe(sessionId, fromSeq, reason)
        : m.subscribe(sessionId, fromSeq, reason, opts)
    }),
  subscribeByOrdinal: (sessionId, fromOrdinal, reason, opts) =>
    import('../transport/api/domains/session').then((m) =>
      opts === undefined
        ? m.subscribeByOrdinal(sessionId, fromOrdinal, reason)
        : m.subscribeByOrdinal(sessionId, fromOrdinal, reason, opts),
    ),
}

/**
 * 构造并返回入站 dispatcher（IF4）。
 *
 * ports 缺省 = 真实模块直连（生产路径，D3）；显式传入仅供 core 测试替换三件套。
 * 可选 effects（TC2/TC3）：
 * - setSubscriptionPorts 注入 subscribe RPC + replay 回放 dispatcher（C1，PR #175 review R1）
 * - 幂等由调用方 ensureDispatcher 保证（use-connection 侧只安装一次）
 *
 * 处理顺序（live dispatcher）：
 *   1. msg.id 命中 pending → resolveEnvelope 委托 pending 层（error envelope 展开 code+details
 *      到 Error，收尾 6 R2/ES1），return 不再进路由表（id/seq 来源互斥 D7）
 *   2. dispatchRouted 唯一序言消费 ROUTE_TABLE 声明式条目：有 sid → seqGate →
 *      dispatchSession → crossSession? → payloadGuard 过 → sessionEffect?.()；无 sid →
 *      dispatchGlobal → globalEffect?.() → L9 warn
 *   3. 未命中条目走同一序言的默认行为（语义 = 原 FALLBACK 恒真兜底，纯兜底零特判）：
 *      有 sid 只做 seqGate + dispatchSession；无 sid → dispatchGlobal + L9 warn
 *
 * 步骤 2+3 抽成共享核心 dispatchRouted——subscription-state 的 snapshot/stateSnapshot
 * 回放经注入的 replay 走同一条路径（sid 固定为 subscribe 目标，跳过步骤 1 的 pending
 * 分流：回放消息来自 bus ring 广播而非 RPC reply），使回放与 live 共享 seq 去重 +
 * effects + crossSession 语义。此前回放裸调 events.dispatchSession 绕过全部三样，导致
 * gap 触发消息重复实体 + 回放帧不触发 subagent 终态兜底（PR #175 review R1 MUST_FIX）。
 *
 * @param ports 可选 WS 能力注入（缺省 = 真实模块；测试 seam）
 * @param effects 可选 effect 回调集（undefined 跳过）
 * @returns 入站消息 dispatcher：dispatcher(msg: ServerMessage)
 */
export function configureRouteInbound(
  ports?: TransportPorts,
  effects?: InboundEffects,
): (msg: ServerMessage) => void {
  const resolved: TransportPorts = ports ?? defaultPorts
  const effectsCtx: InboundEffects = effects ?? {}

  // 共享路由核心（步骤 2+3）：live 与回放同一条路径，行为差异只在 sid 来源、pending 分流与
  // 回水位回报三处（replay=true 的回放路径不逐帧 ack，见 setSubscriptionPorts 处注释）。
  // D2：dispatchRouted 是唯一路由序言，条目只声明副作用（error 单条目阶段 B 已合并）——
  //   有 sid → seqGate → dispatchSession → crossSession? → payloadGuard 过 → sessionEffect?.()
  //   无 sid → dispatchGlobal → globalEffect?.() → L9 前缀 warn（默认路径纯兜底，零特判）
  function dispatchRouted(msg: ServerMessage, sid: string | undefined, replay = false): void {
    // [Q1-4] Record 直查（O(1)）。hasOwnProperty.call 检查原型成员名（'constructor' 等），
    // 语义与旧数组 .find 严格等价（只匹配自有 type 键）。不用 Object.hasOwn：renderer
    // vue-tsc 的 lib 不含 ES2022（TS2550）。「type ∧ 有 sid」合取在此判定——条目查表
    // 与 sid 分支持有，条目声明无需各自 `if (!sid) return` 防御。
    const entry = Object.prototype.hasOwnProperty.call(ROUTE_TABLE, msg.type)
      ? ROUTE_TABLE[msg.type]
      : undefined

    if (typeof sid === 'string' && sid) {
      dispatchSessionRouted(entry, msg, sid, resolved.events, effectsCtx)
      // [chat-log conflation-ack] live 路径回报已应用水位：runtime 出站层据此判定消费方滞后
      // 并合并同块 delta（判据 = ack 事实）。只在带 seq 的帧后判——无 seq 帧不可能推进水位。
      if (!replay && typeof msg.seq === 'number') reportAppliedWatermark(sid)
      return
    }
    dispatchGlobalRouted(entry, msg, resolved.events, effectsCtx)
  }

  // 回放 dispatcher：subscription-state 的 subscribeSession 回放入口（C1 注入）。
  // 与 live dispatcher 的差异仅三点（见上方注释），其余（seq gap 去重 + ROUTE_TABLE
  // effects + crossSession 分发）完全共享。第三点（回水位）：回放是快照重建而非 live 消费，
  // ack 由 subscribeSession 的收敛点统一报一次——逐帧回报只是 burst，对 runtime 的合并判定
  // 无增益。
  setSubscriptionPorts({
    subscribe: resolved.subscribe,
    subscribeByOrdinal: resolved.subscribeByOrdinal,
    replay: (sid, msg) => dispatchRouted(msg, sid, true),
  })

  return function routeInbound(msg: ServerMessage): void {
    // ── 1. pending 分流（D7：id/seq 互斥，命中 pending 的 RPC reply 不进路由表） ──
    // [HISTORICAL] 必须用 ports.pending.has(msg.id) 收紧判定，不能只看 msg.id 是否存在：
    // runtime 的 broadcast（config.skills/agents/providers/dirs/defaults 等）也携带 nextPushId
    // 作为 id（message-broker.buildXxxMsg 给所有广播加 `id: nextPushId()`）。若只凭 msg.id
    // 存在就判为 reply，广播会被 pending 分流吞掉（pendingMap 无 push_* 条目 → resolve/reject
    // 静默 no-op），消息不进 ROUTE_TABLE/FALLBACK → dispatchGlobal 永不调用 → 靠广播推送的
    // settingsStore.skills/agents（无 refresh RPC 兜底，区别于有 refresh 的 providers/models）
    // 永空。2026-08 审查报告 R5 问题 9 根因。
    if (msg.id && resolved.pending.has(msg.id)) {
      // envelope 展开（code 提取 + details.detail → Error）委托 pending 层（收尾 6，R2/ES1），
      // 实现见 transport/api/pending.ts resolveEnvelope。行为与内联版零差异。
      resolved.pending.resolveEnvelope(msg)
      return // D7：pending 分流后不再进路由表
    }

    // payload 跨多种 type：有的含 sessionId（session 通道），有的不含（global 通道）。
    // 联合类型无法直接 .sessionId，窄断言为可选字段做路由判定（隔离规则不变）。
    const sid = (msg.payload as { sessionId?: string }).sessionId
    dispatchRouted(msg, sid)
  }
}
