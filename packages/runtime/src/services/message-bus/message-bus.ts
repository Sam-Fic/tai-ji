/**
 * MessageBus —— per-session 消息广播核心（wave:bus-core，D5 topic 三分类改造 wave:perf-w06）。
 *
 * 职责：维护每个 session 的环形缓冲（streamRing，仅 stream 类）+ 状态快照（stateSnapshot，
 * 仅 state 类）+ 订阅者集合（subscribers）。publish 按 topicOf(type) 三分类分流：
 * - state 类：分配 seq、写快照（同 typeKey 覆盖；typeKey 出处两形态 = 静态映射
 *   STATE_TYPE_KEY_MAP / 载荷派生 STATE_TYPE_KEY_PAYLOAD_DERIVED，widget 帧走后者）、
 *   不入 ring——last-value 语义，重连由快照恢复；
 * - stream 类：分配 seq、入 O(1) 环形缓冲（覆盖写）——可按 seq 回放；
 * - transient 类：不分配 seq、不入 ring、不写快照，直传订阅者——高频瞬时流（delta / terminal 输出），
 *   丢失可接受（routeInbound 对无 seq 消息直接 dispatch，core/coordination/subscription-state.ts evalSeqGap 分支 3）。
 *
 * gap 判定（R-03 裁决，wave:perf-w06）：**本模块不判定 gap**。旧实现 subscribe 返回的
 * `seqCounter > streamRing.length` gauge 是死代码（handler 用 `let gap = false` 覆盖丢弃，且
 * topic 分类后分子分母语义分裂——seqCounter 计 state+stream、ring 只存 stream——任何 state
 * 消息都会使该 gauge 恒真）。gap 只由 session-message-handler 的 `fromSeq < ring 最旧 seq`
 * 判定（基于 ring 拓扑，语义自洽）。
 * 双向不变量（由 sessions 与 wsSubscriptions 两 Map 显式维护，测试覆盖）：
 *   ws ∈ sessions[sid].subscribers  ⟺  sid ∈ wsSubscriptions[ws]
 *
 * 不接线真实 WebSocket——BusClient 是最小契约（readyState + send），测试用 mock 注入。
 * seq 是 per-session 内部分配器，publish 时写入 ServerMessage.seq（protocol.ts 已定义可选字段），
 * 供 renderer routeInbound 做 gap 检测和去重。
 *
 * 字节预算（B7，memory-leak-remediation §3.3-B7 纯 A 方案）：条数有界（ringCapacity）之外补
 * 字节维度上限（ringBudgetBytes，默认 16MB/session，构造注入）——记账口径 = 实际入 ring 那份
 * 的字节数（截断档帧按 truncated 版计），超预算从最旧加速淘汰至回到预算内（下界 = 仅剩最新帧，
 * 允许瞬时超调）；stateSnapshot 纳入同款记账但仅观测（覆盖式当前值口径，超预算 warn 不驱逐）。
 * 单帧行为完全不变：wire≡ring 同一份（32MB 档既有截断照旧双写，8-32MB warn 档照旧双完整），
 * 不引入任何单帧截断/丢帧逻辑。
 *
 * 错误路径：
 * - ES1：clearSession 对不存在 session no-op（幂等）。
 * - ES2：unsubscribe / unsubscribeAll 对未订阅 ws no-op（幂等）。
 * - ES4：publish 广播时单个 ws.send 抛错——try/catch 兜底，单 ws 失败不影响其它 ws 与 publish 主流程。
 * - ES5：forgetSession 对无高水位登记的 sid no-op（幂等，Map.delete 语义）。
 */
import type { ServerMessage } from '@taiji/shared'
export type { IMessageBus } from './message-bus-interface.js'
import type { IMessageBus } from './message-bus-interface.js'
import { ChatLogBusSink } from './chat-log-record-sink.js'
// [chat-log perf-batch] delta 同拍合并器的 bus 侧装配（合并器 + 出站分化 + 订阅簿记）
import { DeltaBatchBusAdapter } from './delta-batch-bus.js'
import type { BusClient, SessionBusState, StreamRingBuffer } from './types.js'
import { DEFAULT_OUTBOUND_FRAME_GUARD_OPTIONS, guardOutboundPushFrame, type OutboundFrameGuardOptions } from './outbound-frame-registry.js'
import { getCrashLog } from '../../infra/crash-log.js'
import { warnIfBacklogged } from '../../utils/backpressure-warn.js'
// pull-push W0 观测范围：订阅生命周期 + state 类投递失败的结构化日志（R11/6c3 零日志从根源修复）。
import {
  clearBusObserveState,
  observeClearSession,
  observeDeliverDropped,
  observeSubscribe,
  observeUnsubscribe,
  observeUnsubscribeAll,
} from './bus-observe.js'
// 组合根（index.ts）经本模块导入出站帧检查的默认值——省一条独立 import 行（index.ts max-lines 门禁），
// 阈值 SSOT 仍在 outbound-frame-registry（shared 常量的 registry 出口）。
export { DEFAULT_OUTBOUND_FRAME_GUARD_OPTIONS } from './outbound-frame-registry.js'

/**
 * 条件信号事件 → 崩溃运行日志（crash-forensics-and-watchdog §3.3 D1 写入点矩阵，u1e）。
 *
 * 出站帧检查判定点与既有日志/检查行为**同点双写**：告警档 → frame-truncated(warn-tier)、
 * 契约保持式截断档 → frame-truncated(trunc-tier)、注册表 miss（含替换后仍超限）→
 * registry-miss、publish 序列化失败丢帧 → frame-unserializable（与 registry-miss 同为
 * 核心链整帧丢弃，运行日志登记覆盖对称）。检查行为本身零改动（append 是 fire-and-forget 旁路，
 * writer 未初始化时 no-op 单例、内部自吞异常——运行日志登记任何故障不反噬出站主链，D1
 * best-effort 语义）。事件是评估器条件 #1/#2 的数据源（附录 A）。
 */
function appendFrameRunLog(
  event: 'frame-truncated' | 'registry-miss' | 'frame-unserializable',
  reason: string,
  sessionId: string,
  detail: Record<string, unknown>,
): void {
  getCrashLog().append({
    layer: 'runtime',
    event,
    reason,
    sessionId,
    detailDigest: JSON.stringify(detail),
  })
}

/** streamRing 默认容量（O(1) 覆盖写环形缓冲）。
 *  联动不变式：renderer quota-call-monitor 的去重分区容量 DEDUP_CAPACITY=1024 ≥ 本值
 *  （回放不双计的前提，见 quota-call-monitor.ts 与 docs/quota-call-refresh/design.md）——
 *  调大本值时必须同步调大该容量，否则 ring 回放的键会被去重集合淘汰 → 伪触发。 */
const DEFAULT_RING_CAPACITY = 1000

/**
 * B7 ring 字节预算默认值（16MB/session，设计值——A9 已按设计值通过，维持 16MB，校准遗留 = 无，见设计待验证检查点 3）。
 * 条数上限（1000 帧）之外补字节维度上限：大帧（截图 base64、大 toolResult）场景下字节才是
 * 主导维度，1000 帧 × 32MB 理论上限无界。超预算从最旧加速淘汰至回到预算内（驱逐下界 =
 * 仅剩最新帧，单帧 truncated ≤32MB > 16MB 时允许瞬时超调）。
 */
import { RING_BUDGET_BYTES } from '@taiji/shared'

/**
 * topic 三分类（02 文档 D5-1）。
 *
 * - state：last-value 状态，新订阅者必须立即拿到当前值（写 stateSnapshot）。
 *   例外：state-no-key 混合形态——登记为 state 但刻意不入快照（详见 STATE_TYPE_KEY_MAP
 *   注释块「例外登记」，现仅 session.subagentEntriesAppended 一例）。
 * - stream：可回放的消息型事件（入 streamRing，按 seq 回放）。
 * - transient：高频瞬时流，丢失可接受（不分配 seq、不入 ring、不写快照）。
 */
export type TopicKind = 'state' | 'stream' | 'transient'

/**
 * D5-1 topic 分类表：session 级 push 型 ServerMessageType → 三分类。
 *
 * 收录范围 = session 级 push 型消息全集（含 W07/W08 将接 bus 的 6 类，本表按文档全集一次填齐）。
 * 不收录：RPC reply 型（*.result、session.subscribe/history/renamed 等走 reply 通道，无 seq/ring 语义）
 * 与全局消息（config.*、app.info、plugin:crashed 等 payload 无 sessionId，走 broker.broadcast）。
 *
 * **session.summary / session.removed / config.archivesMeta 刻意不入本表（E 程序 F11 删除裁定）**：
 * 这三类增量帧不经 bus.publish —— 它们走 broker 全局通道广播（SessionSummaryPublisher 唯一出站），
 * 与 config.sessions 同通路。不入 bus 即无快照键：不占 state/stream 全序 seq 计数器、不入 ring
 * （不冲刷对话帧预算）、不写 stateSnapshot（桌面全量轻订阅重连时不放大 N×summary）。summary 是
 * last-value 幂等 upsert，丢帧收敛契约 = 重连/进列表页拉取 config.sessions 快照（ADR-0097 拉为主），
 * 不需要 bus 回放保证。未来若把这三类 type 误经 bus.publish 发送，它们会走本表 miss fallback
 * = 'stream'（入 ring 占 seq）——语义漂移由 scripts/check-summary-channel.mjs 静态拦截
 * （断言三类型不在本表/STATE_TYPE_KEY_MAP/STATE_NO_KEY_TOPICS 且无 bus.publish 调用点）。
 *
 * **未入表类型的 fallback = 'stream'（R-07 裁决）**：与改造前语义一致（所有 publish 都入 ring），
 * 是唯一不产生行为回归的默认——fallback 到 transient 会静默丢消息（不可回放），fallback 到
 * state 需要快照键。新增消息类型忘记入表时走 stream 最安全。
 *
 * 导出（RT-1#5）：TOPIC_TABLE / STATE_TYPE_KEY_MAP / STATE_TYPE_KEY_PAYLOAD_DERIVED /
 * STATE_NO_KEY_TOPICS 供检查测试遍历断言「state 类 ⊆ 静态映射 ∪ 派生登记 ∪ 例外清单」
 * ——新增 state 类型漏登记在测试期即红，不再依赖注释自认风险。
 */
export const TOPIC_TABLE: Readonly<Record<string, TopicKind>> = {
  // ── state 类：分配 seq、写快照（同 typeKey 覆盖）、不入 ring ──
  'session.commands': 'state',
  'context.update': 'state',
  'session.subagents': 'state',
  // plan 模式状态派生视图（plan 模式重设计 D1⑤）：last-value 单例状态——断连重连 / 切回
  // session 经 stateSnapshot 'plan' key 回放恢复。**必须入 STATE_TYPE_KEY_MAP**：
  // state 类但未映射 typeKey 的消息会走「不写快照」分支（stateTypeKey 返回 null），
  // PlanModeBar/产物面板在重连后将拿不到恢复帧（派生视图链六件套之一，缺则静默失效）。
  'session.planState': 'state',
  // E 方案（subagent-realtime-channel §4.3）：SubagentTee 产出的 subagent entry 增量帧。
  // state 类但刻意不进 STATE_TYPE_KEY_MAP——增量 entry 流不是 last-value 语义（快照
  // 覆盖会丢中间 entry），也不入 ring（subagent 长任务高频帧会冲刷主对话流的可回放
  // ring，制造主流 gap）。对账路径 = reducer 按 entry id 幂等 + 重开时 fetchAndInject
  // 快照（设计 §6.1-2「帧先于快照到达，reducer 幂等去重」）。
  'session.subagentEntriesAppended': 'state',
  'session.state_changed': 'state',
  // occupancy（session-occupancy-send-closure P3）：占用四维快照（turn/compacting/bash/
  // handingOff）。state topic last-value——
  // 断连重连 / 切回 session 经 stateSnapshot 回放恢复（G4），不依赖广播时序。
  'session.occupancy': 'state',
  // session.delivery（投递所有权内核 D5）：投递内核条目全量快照（队列区单一数据源 D7）。
  // state topic last-value——断连重连 / 切回 session 经 stateSnapshot 回放恢复（G2/V5），
  // 不入 ring。帧体积有界（≤ deliveredWindow + 活跃条目数，D5③ 派生视图规则在装配侧），
  // 故不入 outbound-frame-registry 大字段表。装配点 = transport 侧
  // （session-message-handler.ts + session-delivery-topic.ts，u3a；本表只认类型）。
  'session.delivery': 'state',
  // widget 两类型 state 类化（scheduler-widget-push D3）：widget 显示侧是覆盖式 last-value
  // （消费端只关心每 (session, widgetKey) 最后一帧）——分配 seq、写 stateSnapshot（typeKey
  // 从 payload.widgetKey 派生，见 STATE_TYPE_KEY_PAYLOAD_DERIVED）、不入 ring、照常广播
  // live 订阅者。效果：widget 帧退出对话 ring（不再被对话帧冲刷，容量全部留给对话帧），
  // 重订阅（reload / 断连重连 / 切回）经 subscribe 应答的 stateSnapshot 段构造性恢复，
  // 不再依赖「上一帧还在 ring 内」的概率。清屏帧（gui:null）同为 last-value 覆盖快照
  // 槽位，回放时 renderer 删条目——清屏语义保留。受影响 widget 枚举 = scheduler / todo /
  // goal / plan 四方（同经 widget 通道，同批获得保证性恢复）。
  'extension:widget': 'state',
  'extension:widgetGui': 'state',
  // btw.* 无 TOPIC_TABLE 登记（W4b 后）：btw.create / btw.remove 是纯 RPC reply（同名
  // request/reply，走 reply 通道不经 publish，session.subscribe 同族）。原 btw.list 线
  // 列表 state 登记（typeKey 'btw'）随该消息退役删除——btw 线进通用列表
  // （session.list {surface:'btw', mainSessionId}，设计 §3.3.1/§5-W4b），create/remove
  // 成功后不再 publish 线列表帧。检查锚定见 __tests__/state-type-key-map-guard.test.ts。
  // ── stream 类：分配 seq、入 ring（O(1) 覆盖写）──
  'message.message_start': 'stream',
  'message.complete': 'stream',
  'message.tool_call_start': 'stream',
  'message.tool_call_end': 'stream',
  'message.error': 'stream',
  'message.status': 'stream',
  'send.rejected': 'stream',
  'message.bashStart': 'stream',
  'message.bashResult': 'stream',
  'message.branchSummary': 'stream',
  'message.customStart': 'stream',
  'message.changeSetInvalidated': 'stream',
  'message.file_changes': 'stream',
  'message.auto_retry_start': 'stream',
  'message.auto_retry_end': 'stream',
  'message.stream_error': 'stream',
  'session.compacting': 'stream',
  'session.compacted': 'stream',
  'session.exited': 'stream',
  // pi 崩溃自动恢复结果（crash-resilience D7，u8-pi-respawn）：一次性事件（非 last-value
  // 状态），stream 入 ring——断连重连 / 恢复后重订阅经回放补见恢复提示条（恢复发生时
  // renderer 订阅已被 bus.clearSession 清除，回放是提示条的主要送达通路）。
  'session.restored': 'stream',
  'session.restoreFailed': 'stream',
  // subagent live 流降级一次性信号（DC-8，subagent-control-delivery-residue）：低频（每
  // 子代理至多一次）+ 需可靠送达——stream 入 ring（session.restored / terminal.writeFailed
  // 同款理由）；消费端幂等（降级位单次翻转），回放重复帧零副作用。缺席丢失的兜底 =
  // 接入拉取（session.getSubagentStreamState 的 degraded 字段是权威来源）。
  'session.subagentStreamDegraded': 'stream',
  // subagent live 流空洞 resync 一次性信号（subagent-live-stream-resync）：低频（每次空洞
  // 至多一帧）+ 需可靠送达——stream 入 ring（session.subagentStreamDegraded 同款理由）；
  // 消费端幂等（清中间态 + 在途合并重拉），回放重复帧零副作用（重拉按 message id 去重）。
  // 缺席丢失的兜底 = 重开 drawer 接入拉取/重拉（与 degraded 同族）。
  'session.subagentStreamResync': 'stream',
  'terminal.alive': 'stream',
  'terminal.exit': 'stream',
  'terminal.ack': 'stream',
  // write 失败错误信号（RT-8#10）：低频（每 PTY 生命周期至多一次）+ 需可靠送达（断连重连
  // 经回放补见），stream 入 ring——与 terminal.alive/exit 同类，刻意不与 terminal.data 同为
  // transient（transient 不入 ring，断连窗口内发出的失败信号会丢）。
  'terminal.writeFailed': 'stream',
  // workflow-next 事件增量帧（B5/G5-3，帧形状 = shared protocol 'workflowNext:event'）：
  // 低频 run 生命周期事件 + 需可靠送达（断连重连/切回 session 经回放补见）——stream 入 ring
  //（ring 重放按顶层 message.seq 即 per-session 全局 bus 序号；payload.seq 是 per-run 事件号）。
  // 现行 renderer 把帧作失效提示按 sessionId 重拉 workflowNextList（服务端 listViews 每次做
  // 磁盘 size 水位冷读收敛），不消费 payload.seq 水位。
  'workflowNext:event': 'stream',
  'plugin:uiRequest': 'stream',
  // extension.dialog（pi1-disposition-chat-flow D6 起 dialog 族 wire 类型，SSOT = shared/protocol.ts
  // 'extension.dialog' 类型行 + payload 定义）：挂起 UI 请求帧需断连重连/切回 session 经回放补见
  //（session.restored 同款理由）——stream 入 ring。回放侧已作答帧的剔除由 session-message-handler
  // subscribedWindow 按挂起表过滤（单一事实源 = ExtensionTimeoutManager 挂起单表），不在本表解决。
  // [登记笔误修正] 原键 'extension.ui_request' 从不是现行真实 wire 类型（D6 起 dialog 族取代旧
  // extension.ui_request，event-adapter 实发 'extension.dialog'）——旧键恒走 topicOf
  // fallback='stream'，行为等价；本行修正使登记表如实反映 wire 名。
  'extension.dialog': 'stream',
  'extension:notify': 'stream',
  // extension:* 全族（event-adapter.ts setEditorText → session 级 push 型，W06-M1 补录）
  'extension:setEditorText': 'stream',
  // 挂起 UI 请求失效帧（P2-2 失效链，server.invalidatePendingUiRequests 单一出口）：
  // 一次性失效信号、需可靠送达——stream 入 ring，断连重连/切回 session 经回放补见
  //（session.restored 同款理由）；renderer removeRequest 按 requestId 幂等，回放重复帧无副作用。
  'extension:requestsInvalidated': 'stream',
  // ── transient 类：不分配 seq、不入 ring、不写快照、直传 ──
  'message.text_delta': 'transient',
  'message.message_end': 'transient', 'message.entry_appended': 'transient', 'session.snapshot': 'transient',
  'message.thinking_delta': 'transient',
  'message.thinking_start': 'transient',
  'message.thinking_end': 'transient',
  'message.tool_call_update': 'transient',
  'subagent.stream_delta': 'transient',
  // B2 subagent-stream-chunk §4.1：R 路径增量内容 chunk（delta 原样转发 + msgSeq/deltaSeq
  // 双序号）。transient 直传订阅者（不分配 seq、不入 ring、不写快照，断连即丢）——收敛
  // 不靠 ring 回放，走失步/接入拉取（session.getSubagentStreamState，读 SubagentTee 既有
  // 内存状态）+ 清除消息/entry 终态权威。
  'subagent.stream_chunk': 'transient',
  'terminal.data': 'transient',
  'message.stream_warn': 'transient',
  'plugin:viewUpdate': 'transient',
}

/**
 * topic 分类（D5-1）：查 TOPIC_TABLE，miss fallback = 'stream'（R-07）。
 *
 * @param type ServerMessage.type（wire 名，见 packages/shared/src/protocol.ts）
 */
export function topicOf(type: string): TopicKind {
  return TOPIC_TABLE[type] ?? 'stream'
}

/**
 * state topic 的 type → stateSnapshot typeKey 映射（D5-2，wave:perf-w06 补全修正）。
 *
 * 模块级常量（微项 3）：避免每次 publish 重建字面量对象。
 *
 * 修正记录（相对 wave:bus-core 占位版）：
 * - 补 `session.state_changed → 'state_changed'`（修 ADR-0055 3b）：重连后 Composer 工具条
 *   从 stateSnapshot 恢复，而非回退 fallback 默认值。
 *
 * 例外登记（state-no-key 混合形态）：`session.subagentEntriesAppended` 在 TOPIC_TABLE
 * 登记为 state 类，但刻意不在本表——无 typeKey、不入快照、不入 ring。理由：
 * ①增量 entry 流不是 last-value 语义（快照同 key 覆盖会丢中间 entry）；
 * ②subagent 长任务的高频帧若入 ring 会冲刷主对话流的可回放缓冲，制造主流 gap；
 * ③对账不靠快照/ring：renderer reducer 按 entry id 幂等去重 + 重开 session 时经
 * fetchAndInject 拉全量快照（设计 subagent-realtime-channel §6.1-2「帧先于快照到达，
 * reducer 幂等去重」）。TOPIC_TABLE 该行上方注释与此同源。
 *
 * 例外清单机器可读化（RT-1#5）：STATE_NO_KEY_TOPICS 是上述例外的显式白名单——检查测试
 * 断言「state 类 ⊆ STATE_TYPE_KEY_MAP keys ∪ STATE_NO_KEY_TOPICS」，运行时 warn 同以
 * 它豁免。新增例外必须进本清单（并在此处补登记理由），否则检查测试即红。
 *
 * typeKey 出处第二形态（scheduler-widget-push D3）：静态查表之外，state 类 type 还可登记
 * 进 STATE_TYPE_KEY_PAYLOAD_DERIVED（type → 从 payload 派生 key 的函数表）——检查断言
 * 相应扩展为「静态 key 或派生登记」两形态（例外白名单仍是第三形态）。
 */
export const STATE_TYPE_KEY_MAP: Readonly<Record<string, string>> = {
  'session.commands': 'commands',
  'context.update': 'context',
  'session.subagents': 'subagents',
  // plan 模式状态派生视图（plan 模式重设计 D1⑤）：typeKey 'plan' 与 TOPIC_TABLE 的 state
  // 登记配对——未入本表的 state 类消息永不写快照（stateTypeKey 返回 null），派生视图链静默失效。
  'session.planState': 'plan',
  'session.state_changed': 'state_changed',
  // occupancy（session-occupancy-send-closure P3）：last-value 快照 key，重连/切回 session
  // 时 subscribe 返回的 stateSnapshot 含此帧，renderer sessionPhase 从快照恢复（G4）。
  // 写快照/回放对 stateSnapshot Map 的任意 key 自动生效，无需其他登记点。
  'session.occupancy': 'occupancy',
  // session.delivery（投递所有权内核 D5）：队列条目 last-value 快照 key——重连/切回 session
  // 时 subscribe 的 stateSnapshot 含此帧，renderer 队列区从快照恢复（V5/G2「断连不丢队列」）。
  // 同 key 覆盖：同一次队列变更序列只留最新一帧（帧本身即全量快照，无需历史）。
  'session.delivery': 'delivery',
  // 原 btw 线列表 typeKey 'btw'（btw-question D6，M2-a）随 btw.list 消息退役删除——
  // 线列表读取入口 = session.list 通用查询（设计 §3.3.1/§5-W4b），无 state 帧需回放。
}

/**
 * state topic 的载荷派生 typeKey 登记表（RT-1#5 第二形态，scheduler-widget-push D3）。
 *
 * 静态表 STATE_TYPE_KEY_MAP 覆盖「type → 固定 key」形态；本表覆盖「type → 从 payload
 * 派生 key」形态——widget 帧的快照去重粒度是 (session, widgetKey) 而非 type 全局单值
 * （同 session 多个 widget 并存，静态 key 会让不同 widget 互相覆盖）。派生函数返回
 * null 表示「本帧无可用 key」→ 走 state-no-key 同款处理：不入快照 + warn 一次，
 * live 行为不变（widgetKey 缺失/空串是协议异常数据——event-adapter 已把缺失翻译为
 * 空串，按 falsy 判定回落，见 :575）。
 *
 * 与 STATE_TYPE_KEY_MAP / STATE_NO_KEY_TOPICS 同为 RT-1#5 检查断言对象：state 类 type
 * 必须三居其一（静态映射 / 派生登记 / 例外白名单），检查测试见
 * __tests__/state-type-key-map-guard.test.ts。
 */
export const STATE_TYPE_KEY_PAYLOAD_DERIVED: Readonly<Record<string, (payload: unknown) => string | null>> = {
  'extension:widgetGui': (payload) => widgetTypeKeyFromPayload('widgetGui', payload),
  'extension:widget': (payload) => widgetTypeKeyFromPayload('widget', payload),
}

/**
 * 从 payload.widgetKey 派生 widget 帧的 typeKey（`widgetGui:<widgetKey>` / `widget:<widgetKey>`，
 * 键空间 = per (session, widgetKey)，键集有界 = 已知 widget key 集合）。widgetKey 缺失或
 * 空串（falsy 判定）→ null 回落。
 */
function widgetTypeKeyFromPayload(prefix: string, payload: unknown): string | null {
  const widgetKey = typeof payload === 'object' && payload !== null
    ? (payload as { widgetKey?: unknown }).widgetKey
    : undefined
  if (!widgetKey) return null
  return `${prefix}:${String(widgetKey)}`
}

/**
 * state-no-key 例外白名单（RT-1#5 机器可读化）：登记为 state 类但刻意不映射 typeKey
 * 的类型全集（逐条理由见 STATE_TYPE_KEY_MAP 上方「例外登记」注释块）。
 * 检查测试与运行时 warn 共用——例外之外任何 state 类型缺 typeKey 映射 = 漂移。
 */
export const STATE_NO_KEY_TOPICS: ReadonlySet<string> = new Set(['session.subagentEntriesAppended'])

/** 已 warn 过的未映射 state 类型（每 type 一次，防高频消息刷屏）。 */
const warnedStateNoKeyTypes = new Set<string>()

/**
 * B7 预算驱逐遥测的周期汇总间隔（帧数）：首次驱逐必告警，此后每累计该帧数汇总一条，
 * 防高频驱逐刷屏（观测范围零行为介入）。
 */
const EVICT_WARN_INTERVAL_FRAMES = 1000

/**
 * 处于「stateSnapshot 超预算已告警」态的 session 集合（M1 边沿触发，复制 backpressure-warn
 * 范式）：进入超预算态 warn 一条，持续超限不重复刷；回落预算内移除，再次越限再告警。
 * clearSession 时随 entry 一并清理。
 */
const snapshotOverBudgetWarned = new Set<string>()

/** 已留痕过 send 失败的 ws 集合（M1：断连窗口内逐条 warn 刷屏，每 ws 仅首条留痕；WeakSet 随 ws 回收）。 */
const sendFailureWarned = new WeakSet<object>()

/**
 * RT-1#5 运行时纵深：state 类无 typeKey 出处且不在例外白名单时 warn 一次——该形态下
 * 快照静默不写、重连派生视图失效，此前零日志。检查测试已把漏登记挡在提交期，这里覆盖
 * 「测试期之后发生的漂移」（热载/运行期表变更等）。null 的两种成因文案区分：
 * 派生登记 type 的 key 缺失（widgetKey 缺失/空串，本帧数据异常、仅丢该帧快照）vs
 * 静态映射漂移（漏登记，该类型重连派生视图持续失效）。
 */
function warnStateNoKeyOnce(type: string): void {
  if (STATE_NO_KEY_TOPICS.has(type) || warnedStateNoKeyTypes.has(type)) return
  warnedStateNoKeyTypes.add(type)
  const payloadDerivedMiss = type in STATE_TYPE_KEY_PAYLOAD_DERIVED
  console.warn(
    payloadDerivedMiss
      ? `[message-bus] state topic "${type}" payload-derived typeKey unavailable (derivation source missing/empty in payload, e.g. widgetKey) — snapshot skipped for this frame, live broadcast unchanged (warn once per type)`
      : `[message-bus] state topic "${type}" has no STATE_TYPE_KEY_MAP entry — snapshot skipped, reconnect projection lost for this type (add mapping in message-bus.ts or register as state-no-key exception)`,
  )
}

/**
 * 把 ServerMessage.type 映射到 stateSnapshot 的 typeKey——同 typeKey 的新消息覆盖旧（状态去重语义）。
 * 返回 null 表示该消息不写快照（非 state topic，或 state topic 无 key 出处——两形态均由
 * 调用方走 state-no-key 处理）。解析顺序 = 静态表 → 载荷派生表（scheduler-widget-push D3）。
 *
 * @param message 待判定消息
 * @returns typeKey（写入 stateSnapshot 的 key）或 null（不写快照）
 */
function stateTypeKey(message: ServerMessage): string | null {
  const staticKey = STATE_TYPE_KEY_MAP[message.type]
  if (staticKey !== undefined) return staticKey
  const deriver = STATE_TYPE_KEY_PAYLOAD_DERIVED[message.type]
  if (deriver !== undefined) return deriver(message.payload)
  return null
}


/**
 * per-session 消息广播核心。
 *
 * 两个 Map 显式管理 session 与订阅者：
 * - sessions：sessionId → SessionBusState（ring + snapshot + subscribers）。
 * - wsSubscriptions：ws → Set<sessionId>（反查表，unsubscribeAll 用它一次清掉该 ws 的所有订阅）。
 *
 * ringCapacity 是 ring 上限，构造时固定（默认 1000）。
 */
export class MessageBus implements IMessageBus {
  /** sessionId → SessionBusState。 */
  private readonly sessions = new Map<string, SessionBusState>()
  /** [chat-log] 记录追加 / 公告广播 + 已入账记录帧广播段的 bus 侧装配（恒建）。 */
  private readonly chatLog: ChatLogBusSink
  /**
   * 已清除 entry 的 seq 高水位（sessionId → 该 session 历史最高 seqCounter）。
   *
   * [为什么存在] seq 协议不变量 = 同一 session 的事件流在订阅方视角全序单调（routeInbound
   * 以 lastSeenSeq 做去重/gap 判定）。pi 崩溃的销毁链 clearSession 删 entry，renderer 收
   * session.exited 后立即重订阅（openRestoreWindow）→ 新 entry seq 从 0 重计 → 恢复后的帧
   * seq < renderer 旧基线 → 被 seq 去重全部静默丢弃（A5 缺陷第二层：恢复重投的 in-flight
   * 帧到不了投影）。高水位延续让重建设备继承计数，seq 空间跨 entry 重建单调；renderer
   * 基线（reply.lastSeq=高水位）与新帧自然衔接，零消费方改动。runtime 重启场景不受影响
   * （进程内存整体消亡，renderer 经 resubscribeAll 前重置基线——subscription-state 既有语义）。
   *
   * [回收]（dmg-r1-6）两种销毁语义分流：同 id 会重建的销毁（pi 崩溃 / forceQuit /
   * restore 清场 / 归档退场）由 clearSession / pruneEmptySession 登记、getOrCreateSession
   * 重建时消费（delete），条目生命周期挂 session 复活链；session **永久删除**（id 不再
   * 复用——lifecycle.delete 真删除与 btw 线终结合一挂点）经 forgetSession 显式 delete，
   * 防长驻 runtime 随会话建删循环无界增长。
   */
  private readonly seqHighWater = new Map<string, number>()
  /** ws → Set<sessionId>（反查表，双向不变量维护 + unsubscribeAll 用）。 */
  private readonly wsSubscriptions = new Map<BusClient, Set<string>>()
  /** ring 容量（构造时固定）。 */
  private readonly ringCapacity: number
  /** ring 字节预算（B7，构造时固定；超预算从最旧加速淘汰）。 */
  private readonly ringBudgetBytes: number
  /** [chat-log perf-batch] delta 同拍合并器的 bus 侧装配（模式 / 合并 / 出站分化 / 订阅簿记）。 */
  private readonly deltaBatch: DeltaBatchBusAdapter

  /**
   * @param ringCapacity streamRing 容量上限，默认 1000。满时 publish 覆盖写最旧槽位（O(1)）。
   * @param guardOptions 出站帧检查选项（u4a：阈值参数化——生产默认 shared 常量 8MB/32MB；
   *   测试注入小阈值走真实行为逻辑，A10 阈值校准法同型）。resolveSessionFilePath 组合根
   *   可选注入（占位文案填 session 文件实路径；未注入走「见 runtime 日志」占位）。
   * @param ringBudgetBytes per-session ring 字节预算（B7，默认 16MB；阈值参数化对齐
   *   guardOptions 范式——测试注入小预算走真实驱逐逻辑）。stateSnapshot 纳入同款预算
   *   但仅观测（超预算 warn 不驱逐）。
   */
  constructor(
    ringCapacity: number = DEFAULT_RING_CAPACITY,
    private readonly guardOptions: OutboundFrameGuardOptions = DEFAULT_OUTBOUND_FRAME_GUARD_OPTIONS,
    ringBudgetBytes: number = RING_BUDGET_BYTES,
  ) {
    this.ringCapacity = ringCapacity
    this.ringBudgetBytes = ringBudgetBytes
    // chat-log 出站口（sink：尾读器出站帧观察 + afterOrdinal 富化 + 广播段）实体在
    // chat-log-record-sink.ts。本类恒建（它的广播段是 delta_batch 的出站通道）。
    this.chatLog = new ChatLogBusSink(
      {
        sessionStateOf: (sid) => this.sessions.get(sid),
        broadcastLoggedRecord: (sid, frame) => this.chatLog!.broadcastLoggedRecord(sid, frame),
        broadcastText: (sid, type, topic, at, subs, payload) =>
          this.broadcastText(sid, type, topic, at, subs as Set<BusClient>, payload),
      },
      this.guardOptions,
    )
    this.deltaBatch = new DeltaBatchBusAdapter(
      {
        sessions: this.sessions,
        broadcastLoggedRecord: (sid, frame) => this.chatLog?.broadcastLoggedRecord(sid, frame),
        broadcastText: (sid, type, topic, at, subs, payload) =>
          this.broadcastText(sid, type, topic, at, subs as Set<BusClient>, payload),
        recordize: (sid, frame) => this.chatLog.recordize(sid, frame),
      },
      this.guardOptions,
    )
  }

  /** 装配尾读器的出站帧观察口；recordize 同步段调用，覆盖不经 interpreter 的提示/变更帧。 */
  setChatLogFrameObserver(observer: (sessionId: string, frame: ServerMessage) => void): void { this.chatLog.setFrameObserver(observer) }

  /** [chat-log filelog R15] 序列化前的载荷富化口（仅 message.notice 的 afterOrdinal 注入；file_changes 用自持 tailOrdinal、changeSetInvalidated 不注入）。 */
  setChatLogFrameEnricher(enricher: (sessionId: string, frame: ServerMessage) => void): void { this.chatLog.setFrameEnricher(enricher) }

  /** [chat-log perf-batch] body.subscribe：登记该连接的思考正文订阅（此后批帧携带该块 delta）。幂等。 */
  subscribeBody(sessionId: string, ws: BusClient, key: string, contentIndex: number): void {
    this.deltaBatch.subscribeBody(sessionId, ws, key, contentIndex)
  }

  /**
   * [chat-log conflation-ack] 消费方回水位（`client.ack`，api.md「命令」节）：transport 层
   * 路由到出站合并层——只更新该连接的已 ack 水位并释放其扣留批。无 reply。
   *
   * [prune A2-2] 会话在场判定：ack 的连接必须已订阅该会话（legacy 无连接调用 = 会话在册）。
   * 未知 / 已销毁会话的 ack 不建立任何背压簿记（合并器的 conflation / sessionAcks 条目只在
   * 会话清场时回收——给不存在的会话建簿记 = 永不清理的泄漏），warn + 忽略。
   */
  acknowledge(sessionId: string, watermark: number, client?: BusClient): void {
    const present = client !== undefined
      ? this.wsSubscriptions.get(client)?.has(sessionId) === true
      : this.sessions.has(sessionId)
    if (!present) {
      console.warn('[message-bus] client.ack ignored: no subscription for the session', { sessionId, watermark }) // PRUNE2-A2-2-ACK-GATE
      return
    }
    this.deltaBatch.acknowledge(sessionId, watermark, client)
  }

  /** 订阅建立：以 subscribe reply 的记录边界初始化该连接的背压基线。 */
  registerSubscriber(sessionId: string, client: BusClient, watermark: number): void { this.deltaBatch.registerSubscriber(sessionId, client, watermark) }

  /**
   * 发布消息到 session：按 topicOf(type) 三分类分流（D5-1），三类都序列化一次并推给订阅者。
   *
   * 出站帧检查（u4a，crash-resilience D3）：超截断档（guardOptions.truncateBytes）的 push
   * 帧按「契约保持式截断」替换大字段为占位载荷（消息类型不变，截断版占 seq 入 ring/写快照/
   * 直传——客户端、ring 回放、重订阅拿到**同一份截断版**，seq 连续性 / gap 检测 / live≡reload
   * 不被破坏）；注册表 miss 或截断后仍超限 → 整条丢弃 + **seq 回滚**（该消息从未占用 seq，
   * 不触发 gap——不采用的方案④「占 seq 后丢弃」会触发 gap-重订阅失败死循环）。
   *
   * 时序实现（w09 TC-V1 契约：单条消息全程 JSON.stringify 恰好 1 次，检查不得对小消息
   * 额外序列化）：seq 写入 → 序列化（唯一一次）→ 检查按 wire 字节数判定——小消息零额外
   * 开销直接广播；超限才进入检查决策（其内部序列化仅罕见路径发生），drop 时 seq 回滚，
   * 外部可观察语义与「seq 分配前整条丢弃」等价（同步单线程内无观察窗口）。
   * delta 预览帧（text_delta / thinking_delta）不适用本段——它们不是 wire 帧（折算进
   * message.delta_batch 才出站），等价双档判定在合并出站单点（guardSerializedOutboundFrame）。
   *
   * 分流语义：
   * - state：++seq 写 message.seq → 写 stateSnapshot（同 typeKey 覆盖）→ 不入 ring。
   * - stream：++seq 写 message.seq → ringPush（满则覆盖最旧，O(1)）。
   * - transient：不分配 seq（消息保持无 seq 字段——调用方构造 push 消息不得自带 seq）、
   *   不入 ring、不写快照，直接序列化推送。
   *
   * 广播（三类共用）：readyState===1（OPEN）的 ws 调 send(序列化文本)；单个 ws.send 抛错
   * try/catch 兜底（ES4），不影响其它 ws 与 publish 主流程。序列化失败（循环引用等不可
   * 序列化载荷）→ seq 回滚 + 丢弃 + error 日志 + frame-unserializable 运行日志登记（u4a 零抛错：
   * 检查设施不成为新崩溃源；原行为向调用方冒泡 stringify 异常，检查语义下收紧为有痕丢弃）。
   *
   * @param sessionId 目标 session
   * @param message 待发布消息（广播时 JSON.stringify；注意 state/stream 类会原地写入
   *   message.seq（mutate 入参），transient 类保持原样不写字段）
   */
  publish(sessionId: string, message: ServerMessage): void {
    // W0 观测口径：publish 全程耗时（投递失败事件携带——pull-push S5「域键+原因+耗时」）。
    const startedAt = Date.now()
    // ── chat-log perf-batch：delta 同拍合并（batch / both 模式）────────────────
    // 逐条 delta 帧折算进待发批、延迟到拍尾；任何其他帧先把待发批冲刷掉再走原路径，
    // 保证「delta 不晚于其后同拍发布的子代理 / hint」跨过消费方。
    // 逐条 delta 不在此单独过 C-comm-14 检查（折算后不是 wire 帧）：合并后的
    // message.delta_batch 在出站单点（DeltaBatchBusAdapter.sendTo / broadcastSelective、
    // ChatLogBusSink.broadcastLoggedRecord）由 guardSerializedOutboundFrame 做等价双档判定。
    if (this.deltaBatch.isCoalescedDelta(message.type)) {
      this.deltaBatch.offer(sessionId, message)
      return
    }
    // ── chat-log perf-batch / conflation-ack：delta 出站决策先于本帧 ────────────
    // 待发批先冲刷（或折入 ack 扣留批），再按本帧类型作废被权威体取代的扣留批——delta 的
    // 出站决策不晚于其后同拍发布的子代理 / hint。
    this.deltaBatch.beforeFrame(sessionId, message)
    const state = this.getOrCreateSession(sessionId)
    const topic = topicOf(message.type)
    const isTransient = topic === 'transient'
    // state / stream 共用统一 seq 计数器（R-03：保住「全序」不变量；state 消息带 seq 推进
    // 订阅方 lastSeq 基线，只是不入 ring）。seq 必须在序列化前写入（wire 帧携带 seq）。
    if (!isTransient) {
      state.seqCounter += 1
      message.seq = state.seqCounter
    }
    // filelog R15：message.notice 的 afterOrdinal 由尾读器水位注入（file_changes 用尾读器
    // 自持 tailOrdinal，changeSetInvalidated 为 live-only 不注入）。落点与契约见
    // ChatLogRecordSink.enrichRecordFrame。
    this.chatLog.enrichRecordFrame(sessionId, message)
    let payload: string
    try {
      payload = JSON.stringify(message)
    } catch (e) {
      this.rollbackSeq(state, message, isTransient)
      // M3（b21 运行日志登记对称收尾）：序列化失败丢帧与 registry-miss 同为核心链整帧丢弃——
      // error 日志之外补运行日志登记事件（评估器条件信号），append 旁路自吞不反噬本路径。
      appendFrameRunLog('frame-unserializable', 'serialize-failed', sessionId, {
        frameType: message.type,
        channel: 'push',
      })
      console.error('[message-bus] publish payload serialization failed — message dropped:', e)
      return
    }
    const bytes = Buffer.byteLength(payload, 'utf8')
    if (bytes > this.guardOptions.truncateBytes) {
      // u4a：超截断档 → 契约保持式截断 / miss 兜底。检查零 mutate 入参（不可变克隆替换，
      // 克隆随 spread 携带已写入的 seq），ring/快照/广播统一存截断版。
      const guarded = guardOutboundPushFrame(message, sessionId, this.guardOptions)
      if (guarded.action === 'dropped') {
        // u1e（crash-forensics D1）：注册表 miss（含替换后仍超限）→ registry-miss 运行日志
        // 登记事件（reason 保留检查 dropReason 原值区分两形态）。评估器条件 #2 出现即 tripped。
        appendFrameRunLog('registry-miss', guarded.dropReason, sessionId, {
          frameType: message.type,
          bytes: guarded.bytes,
          channel: 'push',
          dropReason: guarded.dropReason,
        })
        this.rollbackSeq(state, message, isTransient)
        return
      }
      if (guarded.action === 'replaced') {
        // u1e（crash-forensics D1）：契约保持式截断 → frame-truncated(trunc-tier)。
        appendFrameRunLog('frame-truncated', 'trunc-tier', sessionId, {
          frameType: message.type,
          bytesBefore: guarded.bytesBefore,
          bytesAfter: guarded.bytesAfter,
          fieldPaths: guarded.fieldPaths,
          channel: 'push',
        })
      }
      const truncated = guarded.message
      // B7 记账口径（R3）：截断档帧入 ring 的是 truncated 版另行序列化——记账须用实际入
      // ring 那份的字节数，不可复用外层截断前 bytes（否则高估占用致过早驱逐）。该序列化
      // 与广播共用同一次（truncatedJson 只 stringify 一回）。单帧行为不变：wire 与 ring
      // 仍是同一份截断版（预算驱逐只影响 ring 驻留，不新增任何截断/丢帧）。
      const truncatedJson = JSON.stringify(truncated)
      const truncatedBytes = Buffer.byteLength(truncatedJson, 'utf8')
      if (!isTransient) {
        // 截断版替代原消息占位：stream 入 ring、state 写快照——回放/重订阅拿到同一份截断版。
        this.persistFrame(state, topic, truncated, truncatedBytes, sessionId)
      }
      this.chatLog.recordize(sessionId, truncated)
      this.deltaBatch.afterFrame(sessionId, truncated)
      this.broadcastText(sessionId, truncated.type, topic, startedAt, state.subscribers, truncatedJson)
      return
    }
    if (bytes > this.guardOptions.warnBytes) {
      // u4a 告警档（8MB 哨兵）：不截断，warn 暴露（上游自截失效时先于此档可见）。
      console.warn(`[outbound-frame-guard] large outbound push frame (warn): type=${message.type} sessionId=${sessionId} bytes=${bytes}`)
      // u1e（crash-forensics D1）：告警档 → frame-truncated(warn-tier) 运行日志登记事件（评估器
      // 条件 #1 数据源，附录 A「周均 >10 次」按此事件窗口计数）。
      appendFrameRunLog('frame-truncated', 'warn-tier', sessionId, {
        frameType: message.type,
        bytes,
        channel: 'push',
      })
    }
    if (isTransient) {
      // transient：不占 seq、不进 ring、不写快照——高频流直传，丢失可接受
      // （routeInbound 对无 seq 消息直接 dispatch，不做 gap 检测）。
      this.chatLog.recordize(sessionId, message)
      this.deltaBatch.afterFrame(sessionId, message)
      this.broadcastText(sessionId, message.type, topic, startedAt, state.subscribers, payload)
      return
    }
    this.chatLog.recordize(sessionId, message)
    this.deltaBatch.afterFrame(sessionId, message)
    this.persistFrame(state, topic, message, bytes, sessionId)
    this.broadcastText(sessionId, message.type, topic, startedAt, state.subscribers, payload)
  }

  /**
   * chat-log 在飞观测（recordize：尾读器出站帧观察口；guard 非丢弃双路径与 transient 直传
   * 路径共用。finalFrame = 实际入 ring / 广播那份——观察的是 wire 同一份帧）。
   */

  /** 已分配最高 seq（订阅 gap 判定的观测源；无 bus 状态 = 0）。 */
  lastSeq(sessionId: string): number {
    return this.sessions.get(sessionId)?.seqCounter ?? 0
  }

  /**
   * state/stream 持久化分流单点（截断与正常双路径共用，两处仅帧对象/字节数不同）：
   * state → 写快照（同 typeKey 覆盖；typeKey 缺映射 → 快照跳写 + warn-once 显形）；
   * stream → ringPush（覆盖写 + B7 字节记账/超预算加速淘汰）。transient 不进本方法
   * （调用方各自早退直传）——保守形态不统一 transient 走法，零时序语义变化。
   */
  private persistFrame(state: SessionBusState, topic: TopicKind, frame: ServerMessage, frameBytes: number, sessionId: string): void {
    if (topic === 'state') {
      const typeKey = stateTypeKey(frame)
      if (typeKey !== null) {
        this.setStateSnapshotEntry(state, typeKey, frame, frameBytes, sessionId)
      } else {
        warnStateNoKeyOnce(frame.type)
      }
    } else {
      this.ringPush(state.streamRing, frame, frameBytes, sessionId)
    }
  }

  /**
   * seq 回滚（u4a drop/序列化失败路径）：seqCounter 退回 + 清除已写入的 message.seq——
   * 同步单线程内等价于「从未分配」，消息不占 seq 不触发 gap。transient 无 seq 可回滚。
   */
  private rollbackSeq(state: SessionBusState, message: ServerMessage, isTransient: boolean): void {
    if (isTransient) return
    state.seqCounter -= 1
    delete message.seq
  }

  /**
   * 订阅 session：加入 subscribers + 反查表，返回 ring 快照（按 seq 顺序）+ state 快照 + 最新 seq。
   *
   * gap 判定不在本模块（R-03）：由 session-message-handler 基于「fromSeq < ring 最旧 seq」判定。
   *
   * @param sessionId 目标 session
   * @param ws 订阅者（BusClient，满足 readyState + send 契约）
   * @returns snapshot/stateSnapshot 均为当前状态的浅拷贝；lastSeq 是当前 seqCounter
   */
  subscribe(sessionId: string, ws: BusClient): {
    snapshot: ServerMessage[]
    stateSnapshot: ServerMessage[]
    lastSeq: number
  } {
    const state = this.getOrCreateSession(sessionId)
    state.subscribers.add(ws)
    this.getOrCreateWsSubs(ws).add(sessionId)
    // W0 观测：订阅生命周期事件（R11/6c3 排障第一问「订阅建立时快照里有没有 plan 帧」
    // ——stateKeys 即 stateSnapshot 当前键集，低频事件逐条落）。
    observeSubscribe(sessionId, {
      stateKeys: [...state.stateSnapshot.keys()],
      ringSize: state.streamRing.size,
      lastSeq: state.seqCounter,
      subscribers: state.subscribers.size,
    })
    return {
      snapshot: this.exportRing(state.streamRing),
      stateSnapshot: [...state.stateSnapshot.values()],
      lastSeq: state.seqCounter,
    }
  }

  /**
   * 取消单个 session 订阅（幂等，ES2）。
   *
   * 从 sessions[sid].subscribers 与 wsSubscriptions[ws] 双向删除；
   * wsSubscriptions[ws] 集合空则 delete ws entry（防反查表累积空 Set）。
   *
   * @param sessionId 目标 session
   * @param ws 订阅者
   */
  unsubscribe(sessionId: string, ws: BusClient): void {
    const state = this.sessions.get(sessionId)
    if (!state) return
    const wasSubscribed = state.subscribers.delete(ws)
    const subs = this.wsSubscriptions.get(ws)
    if (subs) {
      subs.delete(sessionId)
      if (subs.size === 0) {
        this.wsSubscriptions.delete(ws)
      }
    }
    // W0 观测：仅真实移除落事件（幂等重入不产生噪声）。
    if (wasSubscribed) {
      observeUnsubscribe(sessionId, state.subscribers.size)
      this.deltaBatch.subscribersChanged(sessionId, ws)
    }
    this.pruneEmptySession(sessionId)
  }

  /**
   * 取消该 ws 的所有 session 订阅（连接断开时调用，幂等，ES2）。
   *
   * 遍历 wsSubscriptions[ws] 的全部 sid，逐个从 sessions[sid].subscribers 删除 ws；
   * 最后 delete wsSubscriptions[ws]。
   *
   * @param ws 订阅者
   */
  unsubscribeAll(ws: BusClient): void {
    const subs = this.wsSubscriptions.get(ws)
    if (!subs) return
    for (const sid of subs) {
      this.sessions.get(sid)?.subscribers.delete(ws)
      this.deltaBatch.subscribersChanged(sid, ws)
      this.pruneEmptySession(sid)
    }
    this.wsSubscriptions.delete(ws)
    // W0 观测：连接断开的批量退订（订阅生命周期事件，低频）。
    observeUnsubscribeAll([...subs])
  }

  /**
   * 清除整个 session 状态（session 销毁时调用，幂等，ES1）。
   *
   * 取 entry → seq 高水位登记（seqHighWater 注释：同 id 重建后 seq 空间延续，订阅方基线
   * 协议不破）→ 遍历其 subscribers 的每个 ws，从 wsSubscriptions[ws] 删除 sid
   * （集合空则 delete ws entry，维持反查表不累积空 Set）→ sessions.delete(sid)。
   *
   * @param sessionId 目标 session
   */
  clearSession(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    if (!state) return
    // [chat-log perf-batch] 待发批随 session 状态一并清场（提示可丢，事实记录不受影响）
    this.deltaBatch.dispose(sessionId)
    this.seqHighWater.set(sessionId, Math.max(this.seqHighWater.get(sessionId) ?? 0, state.seqCounter))
    for (const ws of state.subscribers) {
      const subs = this.wsSubscriptions.get(ws)
      if (subs) {
        subs.delete(sessionId)
        if (subs.size === 0) {
          this.wsSubscriptions.delete(ws)
        }
      }
    }
    this.sessions.delete(sessionId)
    // W0 观测：session 状态整体清除（订阅生命周期事件）+ 限频窗口清理（键集随 session 生命周期有界）。
    observeClearSession(sessionId, state.subscribers.size)
    clearBusObserveState(sessionId)
    snapshotOverBudgetWarned.delete(sessionId)
  }

  /**
   * 永久删除回收（dmg-r1-6，幂等 ES5）：丢弃该 session 的 seq 高水位登记。
   *
   * [与 clearSession 的销毁语义区分] clearSession 是「同 id 会重建」的销毁（pi 崩溃
   * respawn / forceQuit restore 重开 / restore 清场 / 归档退场恢复同 id），高水位必须
   * 保留供 getOrCreateSession 继承（TC6c 锁定）——故回收不可挂在 clearSession 内。
   * 本方法只服务「id 永不复用」的真删除（lifecycle.delete 主会话两分支 + btw 线终结
   * 合一挂点 onLineTerminated），调用点均在 removeSessionEntry（内部 clearSession 登记
   * 高水位）之后，delete 抹掉登记即完成回收。对未知 sid no-op（Map.delete 幂等）。
   */
  forgetSession(sessionId: string): void {
    this.seqHighWater.delete(sessionId)
  }

  /**
   * M4（b21）：回收「三空」entry（subscribers 空 + ring 空 + 快照空）——subscribe 对
   * 未知 sid（renderer 重连竞态等）也会 lazy 建 entry，该 sid 无销毁路径可触发
   * clearSession 时 entry 进程生命周期泄漏。数据全空的 entry 无任何可回放内容，回收
   * 安全（下次 publish/subscribe 重建）；有任一驻留数据的 entry 不回收（真实 session
   * 暂无订阅者时仍需为重连保留 ring/快照回放面），已知 session 销毁路径（clearSession
   * 全清）不变。双向不变量不受影响：entry 无其他订阅者时才满足回收条件。
   */
  private pruneEmptySession(sessionId: string): void {
    const state = this.sessions.get(sessionId)
    if (!state) return
    if (state.subscribers.size === 0 && state.streamRing.size === 0 && state.stateSnapshot.size === 0) {
      // 三空回收同受 seq 空间延续约束（entry 内 seqCounter 可能非零——state 帧曾流过）。
      this.seqHighWater.set(sessionId, Math.max(this.seqHighWater.get(sessionId) ?? 0, state.seqCounter))
      this.sessions.delete(sessionId)
    }
  }

  /**
   * ring 写入（D5-3 O(1) 覆盖写 + B7 字节记账/超预算加速淘汰）：写入 (head + size) % capacity
   * 槽位；满时 head 前移（最旧元素被覆盖，同步扣减其字节）。无数组搬移，单条写入 O(1)。
   *
   * B7 记账：push 累计 frameBytes（实际入 ring 那份的字节——截断档帧是 truncated 版的
   * 序列化字节数）；容量覆盖写与预算驱逐淘汰时扣减。超预算（ringBudgetBytes，默认
   * 16MB）从最旧加速淘汰至回到预算内——ring 保持「最近 N 帧或 M 字节内」语义，
   * live 流量与 wire 行为不变（驱逐段回放静默缺失，切回 session 时 getHistory hydrate
   * 补齐，见设计代价四要素）。
   *
   * 驱逐下界（R4，影响 S4）：淘汰至「仅剩最新帧」即停、允许瞬时超调——单帧 truncated
   * ≤32MB > 16MB 预算时不误逐刚 push 帧也不死循环（循环条件 size > 1 结构性保证）。
   *
   * @param ring 目标环形缓冲
   * @param message 待写入消息（实际入 ring 的那份——截断档帧传 truncated 版）
   * @param frameBytes 实际入 ring 那份的序列化字节数（与 wire 同源，不可用截断前 bytes）
   * @param sessionId 归因标签（仅用于驱逐遥测 warn，M2）
   */
  private ringPush(ring: StreamRingBuffer, message: ServerMessage, frameBytes: number, sessionId: string): void {
    const cap = ring.buf.length
    // 容量 0 = 不保留 ring 历史（与旧 push/shift 实现在 capacity=0 下的行为等价），且避开 %0 NaN。
    if (cap === 0) return
    const pos = (ring.head + ring.size) % cap
    if (ring.size < cap) {
      ring.size += 1
    } else {
      // 满：写入位置即最旧元素位置，head 前移一格完成淘汰（+ 记账扣减被覆盖帧字节）。
      ring.bytes -= ring.slotBytes[pos]
      ring.head = (ring.head + 1) % cap
    }
    ring.buf[pos] = message
    ring.slotBytes[pos] = frameBytes
    ring.bytes += frameBytes
    // 超预算加速淘汰：从最旧起逐帧淘汰至回到预算内；下界 = 仅剩最新帧（size > 1），
    // 单帧自身超预算时瞬时超调驻留，不逐刚 push 帧不死循环。
    let evicted = 0
    while (ring.bytes > this.ringBudgetBytes && ring.size > 1) {
      this.evictOldest(ring)
      evicted += 1
    }
    // M2（b21）驱逐遥测：首次驱逐必告警，此后每累计 EVICT_WARN_INTERVAL_FRAMES 帧汇总
    // 一条（周期计数防高频刷屏）。驱逐行为零改动——观测先于武装。
    if (evicted > 0) {
      this.evictedFrameTotal += evicted
      if (this.evictedFrameTotal - this.evictWarnedTotal >= (this.evictWarnedTotal === 0 ? 1 : EVICT_WARN_INTERVAL_FRAMES)) {
        this.evictWarnedTotal = this.evictedFrameTotal
        console.warn(`[message-bus] ring budget eviction: sessionId=${sessionId} evictedNow=${evicted} evictedTotal=${this.evictedFrameTotal} budget=${this.ringBudgetBytes} — replay window shortened (gap visible downstream, getHistory hydrate refills)`)
      }
    }
  }

  /** B7 驱逐遥测累计（M2）：进程生命周期内被预算驱逐的帧总数。 */
  private evictedFrameTotal = 0
  /** 已告警覆盖到的驱逐累计水位（首次驱逐即告警，此后每 EVICT_WARN_INTERVAL_FRAMES 一条）。 */
  private evictWarnedTotal = 0

  /**
   * B7：淘汰最旧帧——引用置 undefined（释放驻留对象）+ 记账扣减 + head/size 前移。
   * 不触 seqCounter / subscribers：驱逐只影响 ring 驻留窗口，seq 连续性与 gap 判定
   * （handler 的 fromSeq < ring 最旧 seq）自动适应变短的窗口。
   */
  private evictOldest(ring: StreamRingBuffer): void {
    const cap = ring.buf.length
    ring.buf[ring.head] = undefined
    ring.bytes -= ring.slotBytes[ring.head]
    ring.slotBytes[ring.head] = 0
    ring.head = (ring.head + 1) % cap
    ring.size -= 1
  }

  /**
   * B7：stateSnapshot 写入 + 字节记账（**仅观测**，超预算 warn 不驱逐）。
   *
   * 覆盖式当前值口径：同 typeKey set 替换时按新值重计（差值语义），非累计求和——
   * 否则同 key 反复 set 会虚假推高水位触发假 warn。typeKey 集合规模 = 静态表 keys
   * （固定 11 个 state topic，见 STATE_TYPE_KEY_MAP——含 session.delivery 与 widget 两类型）
   * + 派生 keys（widget 帧按 widgetKey 增长，有界 = 已知 widget key
   * 集合——scheduler/todo/goal/plan 四方），每次重算总和 O(集合规模)。该 warn 同时
   * 作为回收态 state 快照的跟进信号（回收态 ring 驻留已有界、state 快照不受帽的
   * P3 语义维持——观测先行，对齐「看门狗不武装先观测」哲学）。
   */
  private setStateSnapshotEntry(
    state: SessionBusState,
    typeKey: string,
    message: ServerMessage,
    bytes: number,
    sessionId: string,
  ): void {
    state.stateSnapshot.set(typeKey, message)
    state.stateSnapshotBytes.set(typeKey, bytes)
    let total = 0
    for (const b of state.stateSnapshotBytes.values()) {
      total += b
    }
    // M1（b21）边沿触发（复制 backpressure-warn 范式）：进入超预算态 warn 一条，持续
    // 超限不逐条刷；回落预算内移除标记，再次越限再告警。clearSession 随 entry 清理。
    if (total > this.ringBudgetBytes) {
      if (!snapshotOverBudgetWarned.has(sessionId)) {
        snapshotOverBudgetWarned.add(sessionId)
        console.warn(
          `[message-bus] stateSnapshot bytes over budget (observe-only, no eviction): sessionId=${sessionId} typeKey=${typeKey} totalBytes=${total} budget=${this.ringBudgetBytes}`,
        )
      }
    } else {
      snapshotOverBudgetWarned.delete(sessionId)
    }
  }

  /**
   * ring 快照导出（D5-3）：按 seq 顺序（最旧 → 最新）从 head 起走 size 步的浅拷贝新数组。
   * 外部修改返回数组不影响 ring 内部（浅拷贝语义与旧版一致）。
   */
  private exportRing(ring: StreamRingBuffer): ServerMessage[] {
    const out: ServerMessage[] = new Array(ring.size)
    const cap = ring.buf.length
    for (let i = 0; i < ring.size; i++) {
      out[i] = ring.buf[(ring.head + i) % cap]!
    }
    return out
  }

  /**
   * 遍历推送订阅者（三类 topic 共用出口）。接收 publish 已序列化的文本（w09 TC-V1 契约：
   * 单条消息全程恰好 1 次 stringify——序列化在 publish 顶部完成，本方法不再 stringify）。
   * readyState!==1 跳过；单个 ws.send 抛错 ES4 兜底（不 rethrow，继续下一个 ws）。
   *
   * W0 观测：零送达 + state 类 → 投递失败观测事件（R11/6c3 此前在此零日志——「没人订 /
   * 连接不在线」与「没发」不可区分）。stream/transient 不观测（ring 回放兜底 / 设计内可丢，
   * 见 bus-observe.ts 头注）。
   */
  private broadcastText(
    sessionId: string,
    messageType: string,
    topic: TopicKind,
    startedAt: number,
    subscribers: Set<BusClient>,
    payload: string | ((ws: BusClient) => string),
  ): void {
    let delivered = 0
    for (const ws of subscribers) {
      if (ws.readyState !== 1) continue
      // payload 为函数 = 按连接挑帧（chat-log perf-batch 的 body.subscribe 出站过滤）；
      // 每种帧由调用方 memo 序列化，本方法不额外 stringify（w09 TC-V1 契约不变）。
      const text = typeof payload === 'function' ? payload(ws) : payload
      try {
        ws.send(text)
        delivered += 1
        // RT-1#7：发送侧背压观测（ws.send 后 bufferedAmount 已计入本帧；bufferedAmount
        // 是 BusClient 的可选成员，mock 实现缺省时 helper 内部 no-op）。
        warnIfBacklogged(ws, 'publish')
      } catch (e) {
        // ES4：单个 ws.send 抛错（连接已断 / 内部异常）不应影响其它订阅者或 publish 主流程。
        // M1（b21）：断连窗口内逐条 warn 会刷屏——每 ws 仅首条留痕（WeakSet 随 ws 回收）。
        if (!sendFailureWarned.has(ws)) {
          sendFailureWarned.add(ws)
          console.warn('[message-bus] ws.send failed during publish (first failure for this ws, further failures silenced):', e)
        }
      }
    }
    if (delivered === 0 && topic === 'state') {
      observeDeliverDropped(sessionId, messageType, subscribers.size, Date.now() - startedAt)
    }
  }

  /**
   * lazy 创建 session 状态（首次 publish/subscribe 时建 entry）。
   * seqCounter 继承该 session 的历史高水位（seqHighWater；无历史 = 0 起，首个 publish 后 +1）；
   * ring 是 ringCapacity 定长空缓冲。
   */
  private getOrCreateSession(sessionId: string): SessionBusState {
    let state = this.sessions.get(sessionId)
    if (!state) {
      // seq 空间延续（seqHighWater 注释）：重建 entry 继承历史高水位，保订阅方基线协议。
      const inheritedSeq = this.seqHighWater.get(sessionId) ?? 0
      this.seqHighWater.delete(sessionId)
      state = {
        seqCounter: inheritedSeq,
        streamRing: {
          buf: new Array(this.ringCapacity),
          head: 0,
          size: 0,
          bytes: 0,
          slotBytes: new Array(this.ringCapacity).fill(0),
        },
        stateSnapshot: new Map(),
        stateSnapshotBytes: new Map(),
        subscribers: new Set(),
      }
      this.sessions.set(sessionId, state)
    }
    return state
  }

  /**
   * lazy 创建 wsSubscriptions[ws] 反查集合。
   */
  private getOrCreateWsSubs(ws: BusClient): Set<string> {
    let subs = this.wsSubscriptions.get(ws)
    if (!subs) {
      subs = new Set()
      this.wsSubscriptions.set(ws, subs)
    }
    return subs
  }
}
