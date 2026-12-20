/**
 * message_end(user) 投递确认子域（投递所有权内核 D2/D7——delivery-ownership-kernel u3b）。
 *
 * 承载两块职责：
 * 1. **session.delivery 帧派生视图**（D7 单一数据源）：内核状态帧（state topic 全量快照）
 *    的 per-session 派生视图，队列区/气泡 morph（u3c QueueBubble 单源化）读这里；
 *    steer/queued 条目 morph 时捕获的 segments 暂存于此，送达回执时按原段入流。
 * 2. **送达回执消费**（①a 泛化，C-data-08 修订方向）：message_end(user) 帧文本尾的
 *    内核裸标记 id 命中派生视图条目 → 派生视图转 delivered + morph 段按序入流 + inflight 占位
 *    回收，帧消费终止。
 *
 * [HISTORICAL] 前身：defer 队列 provider（compactQueueProvider + confirmDeferQueueEntry
 * + removeQueuedTextFromSnapshot）——defer 队列状态机已随投递所有权内核整体退役
 * （设计 §3.1 删除范围），确认通道由「队列 FIFO 文本匹配」升级为「内核条目 id 标记匹配」，
 * git 可追溯。
 *
 * 派生视图落位说明：session.delivery 派生视图由本模块级 ref 承载（u3c 落地形态：useQueueRows
 * 等 composable 不持 per-session 状态，派生视图分区由本 ref 持有——内核状态帧是 runtime
 * 派生视图数据，非本地 UI 输入）；per-session 键控 + disposeSession/resetChatModuleStateForTest
 * 双清理点 + 测试 reset 钩子按 ADR-0049 分区纪律对齐。登记条目 = 登记表主表 #6
 * （deliveryEntriesBySession 声明处 @data-owner #6）。
 */
import { textToSegments, MESSAGE_MARKER_PREFIX, MESSAGE_MARKER_SUFFIX, MESSAGE_ID_UUID_SEGMENT } from '@taiji/shared'
import type { PiMessageEntry, Segment } from '@taiji/shared'
import type { MessageEffectContext } from '../effect-types'
import type { DeliveryFrameEntry } from '../api-port'
import { DEFER_FLUSH_MARKER_RE_GLOBAL } from '../apply-entry-convert'
import { isDevMode } from '../../../platform/dev-mode'
// [W3 单键隔离迁移] per-session 派生视图容器（单键 track/写，A 会话帧零触发 B 会话派生）
import { createKeyedShallowMap } from '../../../foundation/keyed-shallow-map'

/**
 * [u3b 契约桥] 回执标记提取：字面量单源 = @taiji/shared message-identity 常量
 * （MESSAGE_MARKER_PREFIX/SUFFIX + MESSAGE_ID_UUID_SEGMENT，全仓禁手写 `<!--taiji:msg:`），
 * 本文件原手写体已随消息域重构收敛至此。只服务送达回执匹配；与显示剥标记
 * DEFER_FLUSH_MARKER_RE_GLOBAL 职责分离（身份段严格解析 vs 宽松剥除，同一条
 * message-identity 契约的两个消费面）。
 */

/**
 * 内核收养条目 id 段（`m-<base36 时间戳>-<序号>`）：定义点 = runtime
 * session-delivery-registry genLocalId（消息域 L4 协议 messageId 换源前仍产生）。
 * 回执匹配必须继续认收养形态——ADR-0077 消费端宽松半边（缺收养段 = 外部 message.send
 * 无 clientUuid 提交的回执标记在消费端构造性 miss，观看端 live 无人入流）。
 */
const ADOPTED_ID_SEGMENT = 'm-[0-9a-z]+-[0-9a-z]+'

/**
 * [R2-b04-2] 回执匹配用全局形态（由 message-identity 常量派生，不复制模式文本）：matchAll
 * 取文本内**全部**标记逐一消费（[dmg-r1-5] 整批口径）。捕获组 1 = 可选 `u-` 前缀、
 * 组 2 = 裸身份段（uuid 或内核收养 `m-` 形态）；i 旗标 + 消费端统一 lower 归一。
 * 防误配由「命中未 delivered 派生视图条目才消费」判定承接：用户正文自带（粘贴）标记
 * 不命中派生视图即跳过，误配无消费方。
 */
const RECEIPT_MARKER_RE = new RegExp(
  `${MESSAGE_MARKER_PREFIX}(u-)?(${MESSAGE_ID_UUID_SEGMENT}|${ADOPTED_ID_SEGMENT})${MESSAGE_MARKER_SUFFIX}`,
  'i',
)
const MSG_ID_TAG_RE_GLOBAL = new RegExp(RECEIPT_MARKER_RE.source, `${RECEIPT_MARKER_RE.flags}g`)

// ── session.delivery 帧派生视图（D7 队列区单一数据源）──────────────────────────────

/** per-session 内核条目快照派生视图（state topic last-value 语义：每帧整体替换）。
 *  [W3 单键隔离迁移] KeyedShallowMap：A 会话 delivery 帧只推进 A 槽位（Object.is 同值
 *  no-op），订阅 B 会话分区的 computed/watch 零重算；对外读口经 getDeliveryProjectionRef
 *  的稳定视图（.value.get(sid) 形态不变，get 内部单键 track）。 */
// @data-owner #6 —— 主表 #6 renderer 消费副本：队列区渲染（useQueueRows / QueueBubble）
// 与撤回/气泡三态路由（findDeliveryEntry）直接消费的数据源，自 §4 ⑧ W24-EX-C 豁免转正向注解
const deliveryEntriesBySession = createKeyedShallowMap<DeliveryFrameEntry[]>()

/** steer/queued 条目 morph 时捕获的乐观气泡 segments（sid → clientUuid → 快照）。
 *  非响应式核心记账：送达回执时一次性消费（按原段入流），消费即删。无 TTL
 *  （ADR-0190）：投递丢失/内核作废时回执永不到达的驻留，由事件清理点
 *  （clearDeliveryProjection：disposeSession / delivery.drain）收尾，不按龄猜弃。 */
interface MorphSegmentsSnapshot {
  segments: Segment[]
}
// taste:allow-no-data-owner W24-EX-C（进程内流程状态——morph 暂存的段待送达回执一次性
// 消费，无 GUI 直接消费方；登记于登记表 §4 ⑧ W24-EX-C 条目，队列条目本体归主表 #6 派生视图/内核）
const morphSegmentsBySession = new Map<string, Map<string, MorphSegmentsSnapshot>>()

/** 消费 session.delivery 帧：派生视图整体替换（空条目集删键，不积累空形态——对齐 retryStates 惯例；
 *  [W3] 单键写，同值 no-op）。 */
export function replaceDeliveryProjection(sid: string, entries: DeliveryFrameEntry[]): void {
  if (entries.length === 0) {
    deliveryEntriesBySession.delete(sid)
    return
  }
  deliveryEntriesBySession.set(sid, [...entries])
}

/**
 * 撤回「在途条目」判定谓词的单一数据点（[MF-1-4]）：按 clientUuid 查派生视图条目（无条目 =
 * undefined）。调用方（UserBubble 三态路由 / useChat.revokeMessage 双态路由）共用本谓词，
 * 禁再各自内联 `find(e => e.clientUuid === id)`——判定式漂移会让 UI 展示与执行分派分叉。
 * 返回条目对象非布尔：执行侧（revokeMessage）可细分 state（`state !== 'delivered'` = 在途）。
 * [W3] 单键读：只 track 该 sid 槽位。
 */
export function findDeliveryEntry(sid: string, clientUuid: string): DeliveryFrameEntry | undefined {
  return deliveryEntriesBySession.get(sid)?.find((e) => e.clientUuid === clientUuid)
}

/**
 * 派生视图读口（u3c QueueBubble 单源化 reactive 消费口；模块级单例，测试 reset 见下方钩子）。
 *
 * [W3 单键隔离迁移] 返回**稳定视图对象**（shape 与旧 `Ref<Map>` 调用形态兼容）：
 * `view.value` 恒为同一 KeyedShallowMap 实例（引用恒定），`.value.get(sid)` 内部转 keyed
 * 单键读——消费方 `projection.value.get(sid) ?? []` 形态零改动，且响应式依赖收敛到该 sid
 * 槽位：A 会话 delivery 帧更新零触发 B 会话的队列区 computed 重算（旧整 Map 替换的连坐
 * 失效消除）。size/keys()/has() 仍可经 .value 使用（键集响应式语义同 KeyedShallowMap）。
 */
export function getDeliveryProjectionRef(): { readonly value: typeof deliveryEntriesBySession } {
  return deliveryProjectionView
}

/** getDeliveryProjectionRef 的稳定视图载体（模块级单例，value 引用恒定）。 */
const deliveryProjectionView = { value: deliveryEntriesBySession } as const

/** 清指定 session 派生视图与 morph 段（disposeSession 编排 + delivery.drain 全量回收共用）。 */
export function clearDeliveryProjection(sid: string): void {
  deliveryEntriesBySession.delete(sid)
  morphSegmentsBySession.delete(sid)
  shownDirectMarkerIds.delete(sid)
}

/** 重置全部派生视图状态（仅供测试隔离；生产禁调——生产清理走 clearDeliveryProjection）。 */
export function resetDeliveryProjectionForTest(): void {
  deliveryEntriesBySession.clear()
  morphSegmentsBySession.clear()
  shownDirectMarkerIds.clear()
}

/**
 * [D7 morph] 捕获被 morph 条目的乐观气泡 segments：气泡已从对话流移除（truncateFrom），
 * 其原始段（image/skill/file chip 等）暂存于此，送达回执（message_end 标记命中）时按
 * 原段入流——「送达回执 → 按序入流」不降级为纯文本（live ≡ reload：reload 侧由 reducer
 * 重放产出同文消息）。重复捕获以最后一次为准（同 clientUuid 只会提交一次，防御性语义）。
 */
export function captureMorphSegments(sid: string, clientUuid: string, segments: Segment[]): void {
  const partition = morphSegmentsBySession.get(sid) ?? new Map<string, MorphSegmentsSnapshot>()
  partition.set(clientUuid, { segments })
  morphSegmentsBySession.set(sid, partition)
}

/**
 * 送达回执消费（一次性）：条目派生视图转 delivered（队列区随即隐去）+ 返回捕获的 morph 段
 * （未 morph 过的条目返回 undefined——发送端本地气泡原位保持不重复入流；无气泡条目
 * 的显示经 ② 降级入流承接，D4）。
 * 幂等：已 delivered 条目返回 undefined（重复回执不二次入流）。
 */
function consumeDeliveryReceipt(sid: string, clientUuid: string): Segment[] | undefined {
  const entries = deliveryEntriesBySession.get(sid)
  const hit = entries?.find((e) => e.clientUuid === clientUuid && e.state !== 'delivered')
  if (entries !== undefined && hit) {
    // [W3] 单键 set（该 sid 槽位推进，其他会话订阅者零失效）
    deliveryEntriesBySession.set(sid, entries.map((e) => (e.clientUuid === clientUuid ? { ...e, state: 'delivered' as const } : e)))
  }
  const partition = morphSegmentsBySession.get(sid)
  const snapshot = partition?.get(clientUuid)
  if (partition && snapshot) {
    partition.delete(clientUuid)
    if (partition.size === 0) morphSegmentsBySession.delete(sid)
  }
  return snapshot?.segments
}

// ── message_end(user) 送达回执（①a 泛化，C-data-08 修订方向）──────────────────

/**
 * [steer-bubble u1 / D2 第 3 点] 提取 message_end(user) 帧的投递文本——回执标记的提取源。
 *
 * 实测 pi 投递的 user message content 是 content parts 数组 [{type:'text',text}]
 * （P2 探针，pi 不 trim）；wire 宽形态也可能到达 string（lift/异常帧），两种都归一为
 * 纯文本。非 text part（image 等）不拼接。text parts 按顺序拼接与 reducer 的 textContent
 * 累加同语义（apply-entry-convert）。
 * [R1-b04-候选2] 模块私有（生产仅同文件 confirmKernelDeliveryOnMessageEnd 消费，测试
 * 直接 import = 0）——收窄多余公开导出。
 */
function extractUserContentText(entry: PiMessageEntry): string {
  const content = entry.message.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    let text = ''
    for (const part of content) {
      if (
        typeof part === 'object' && part !== null &&
        (part as { type?: unknown }).type === 'text' &&
        typeof (part as { text?: unknown }).text === 'string'
      ) {
        text += (part as { text: string }).text
      }
    }
    return text
  }
  return content != null ? String(content) : ''
}

/**
 * 帧文本是否携带内核投递标记（裸 uuid / legacy u- / 收养 m- 三形态，契约桥见上方 RECEIPT_MARKER_RE）。
 *
 * 消费方 = registry 的 ③ 外来直发判定：带标记帧属送达回执通道管辖（① 已消费，或
 * 「迟到重复回执」形态——派生视图已 delivered + 记账已归零；管辖形态的去重与显示承接
 * 见 degradeUnmatchedKernelDelivery）；只有无标记帧才是外来直发候选。
 */
export function hasKernelDeliveryMarker(entry: PiMessageEntry): boolean {
  MSG_ID_TAG_RE_GLOBAL.lastIndex = 0
  return MSG_ID_TAG_RE_GLOBAL.test(extractUserContentText(entry))
}

// ── ③ 守卫降级（rpc-direct-send-user-bubble）──────────────────────────────

/**
 * 已显示直发标记分区（sid → 裸标记 id 集合；ADR-0049 per-session Map 分区，清理点 =
 * clearDeliveryProjection / resetDeliveryProjectionForTest）。
 *
 * ③ 降级的去重锚：帧标记未命中派生视图（① miss）且无记账（② miss）时，该帧是
 * 「回执通道管辖但显示责任无人承接」的形态——降级入流一次并把帧内标记登记于此；
 * 后续同 id 帧经 hasShownMarker 命中即静默（防派生视图补齐后的迟到重复回执双插）。
 * 非响应式核心记账：只在 ③ 降级判定读，无 GUI 直接消费方。
 */
// taste:allow-no-data-owner W24-EX-C（进程内流程状态——③ 降级去重的判定锚，无 GUI 直接消费方）
const shownDirectMarkerIds = new Map<string, Set<string>>()

/** 协议层 clientUuid 前缀（`u-<uuid>` 形态；与 runtime 侧 CLIENT_UUID_PREFIX 同源语义）。 */
const CLIENT_UUID_PREFIX = 'u-'

/** 协议层 clientUuid → 裸标记 id（`u-<uuid>` 剥前缀；裸 uuid / 内核收养 `m-` 形态原样）。 */
function bareIdOfClientUuid(clientUuid: string): string {
  return clientUuid.startsWith(CLIENT_UUID_PREFIX) ? clientUuid.slice(CLIENT_UUID_PREFIX.length) : clientUuid
}

/** 分区 get-or-create + 追加裸标记 id 并回写（markShownDirect 与 ③ 降级整帧登记共用）。 */
function addShownBareIds(sid: string, bareIds: readonly string[]): void {
  const partition = shownDirectMarkerIds.get(sid) ?? new Set<string>()
  for (const bare of bareIds) partition.add(bare)
  shownDirectMarkerIds.set(sid, partition)
}

/** 入流即登记已显示（裸 id 反推进分区）：③ 降级判定的去重锚（① 落点与 ③ 降级共用）。 */
function markShownDirect(sid: string, clientUuid: string): void {
  addShownBareIds(sid, [bareIdOfClientUuid(clientUuid)])
}

/** ref 流中是否已有该裸标记 id 的气泡（appendUser 契约气泡 id = 入参 id 原样，双形态匹配）。 */
function hasLocalBubbleForMarker(ctx: MessageEffectContext, sid: string, bareId: string): boolean {
  return hasLocalBubble(ctx, sid, bareId) || hasLocalBubble(ctx, sid, `u-${bareId}`)
}

/**
 * ③ 守卫降级（回执通道管辖帧的显示承接）：hasKernelDeliveryMarker 命中（带内核标记）
 * 且 ① 未命中派生视图、② 无记账时的唯一入口——
 *
 * - 帧内标记 id 全部已显示（ref 气泡双形态命中 ∨ 本分区已登记）→ 静默消费返回 true
 *   （「迟到重复回执」形态，E5c 防双插语义保留）；
 * - 存在未显示 id → **降级入流一次**（剥标记原文 + trimEnd，与 ① 降级分支同一变换——
 *   live ≡ reload 显示口径；appendUser 乐观气泡等价形态，status complete）并把帧内全部
 *   标记登记进分区（整帧文本涵盖全部条目内容，同 id 条目不再重复入流——派生视图补齐
 *   到达时条目本身不触发入流，唯一重复源是迟到重复回执帧），返回 true（帧消费终止，
 *   权威喂 reducer 仍由调用方无条件承担）。
 *
 * 修前行为：③ 分支对带标记帧无条件静默消费——协议直发（非 composer，无乐观气泡/inflight
 * 记账）遇上派生视图缺条目（订阅 sync 早退窗口等时序形态）时消息 live 不入流，切回/刷新
 * 才经 history 重放补显（todo rpc-direct-send-user-bubble）。根因（订阅 sync 早退窗口）
 * 已由 runtime onRuntimeCreated 接线修复（commit 7681f502e）；本降级修掉「守卫静默丢弃」
 * 的显示缺口，使该时序形态下显示不依赖派生视图补齐时序。
 */
export function degradeUnmatchedKernelDelivery(
  ctx: MessageEffectContext,
  sid: string,
  entry: PiMessageEntry,
): boolean {
  const text = extractUserContentText(entry)
  MSG_ID_TAG_RE_GLOBAL.lastIndex = 0
  const markers = [...text.matchAll(MSG_ID_TAG_RE_GLOBAL)].map((m) => m[2]!)
  // 无标记（调用方 hasKernelDeliveryMarker 已判定，防御性不可达）：按静默消费处理
  if (markers.length === 0) return true
  const shown = shownDirectMarkerIds.get(sid)
  const unshown = markers.filter(
    (bare) => !shown?.has(bare) && !hasLocalBubbleForMarker(ctx, sid, bare),
  )
  // 迟到重复回执（全部 id 已在流）：静默防双插（E5c）
  if (unshown.length === 0) return true
  ctx.appendUser(
    sid,
    textToSegments(text.replace(DEFER_FLUSH_MARKER_RE_GLOBAL, '').trimEnd()),
    unshown[0]!,
  )
  addShownBareIds(sid, markers)
  logUnmatchedDeliveryDegraded(sid, unshown)
  return true
}

/** [R2-b04-3 同款] ③ 降级入流的 dev 计数/日志（生产零开销；显示承接频率观测）。 */
let unmatchedDeliveryDegradedCount = 0
function logUnmatchedDeliveryDegraded(sid: string, unshown: string[]): void {
  if (!isDevMode()) return
  unmatchedDeliveryDegradedCount++
  console.warn(
    `[user-delivery] ③ unmatched receipt degraded into stream (total=${unmatchedDeliveryDegradedCount}, sid=${sid},` +
      ` markers=${unshown.join(',')})` +
      ` — receipt missed projection match with no inflight accounting; frame text displayed as-is (marker stripped) instead of being silently dropped`,
  )
}

/**
 * [u3b / D2① 泛化] message_end(user) 送达回执——内核裸标记 id 命中派生视图条目即送达事实
 * （C-data-08 修订方向：标记 id 精确匹配取代计数 FIFO/文本匹配，id 是身份不是内容）。
 *
 * 提取口径：文本内**全部**标记逐一消费（[dmg-r1-5] 对齐 runtime confirmByMessageEnd
 * session-delivery-registry.ts 的 extractMarkerIds 全量提取）——splitComposed 放弃拆分
 * 的整批投递一帧携带多条目标记，只取尾标记会让其余条目 morph 段等不到消费
 * （live 对话流缺已提交消息直到重开/切回由基线派生视图恢复）。防误配语义由「命中未
 * delivered 派生视图条目才消费」判定承接（见 MSG_ID_TAG_RE_GLOBAL 注释）。
 *
 * 命中处理（三分支，单一 owner = 内核派生视图）：
 * - ① morph 段存在（本地乐观气泡被 morph 移除过）→ 按原 segments 入流（非降级恢复）。
 * - ② 无任何段恢复的帧里，foreign 条目（无 morph 段且 ref 中无同 id 气泡）的首个命中 →
 *   整帧剥标记纯文本降级入流**一次**：外来注入（session_manager send / plugin-service /
 *   收养）与 runtime 重启 reattach 形态没有本地乐观气泡，其显示责任由本分支承接（前身
 *   = 已退役的路径 2 includes 兜底，见下方 [HISTORICAL] 注记）——文本按 reload 派生视图同
 *   规则剥标记 + trimEnd（同一正则同一变换，live ≡ reload 构造性成立）。多标记帧整帧
 *   文本涵盖全部条目内容，逐条目入流同一整帧文本会重复，故按帧只入流一次、保留原 id 挂首个
 *   降级条目；已有段恢复的帧不再整帧文本入流（与已恢复段重复显示），其中无段条目
 *   （外来/reattach 混批形态，三重低频）的显示由基线派生视图兜底。[D4] 投递路径不参与豁免
 *   （原 `lane !== 'direct'` 整体豁免退役——它只对发送端成立，观看端 direct 外来消息
 *   因此无人显示，S4）：「双插」防御由 foreign 判定里的 hasLocalBubble 精确承接——
 *   发送端有本地同 id 气泡 → foreign=false 不入流；观看端无气泡（含 direct 投递路径）→
 *   入流补显。
 * - ③ 其余（发送端本地气泡原位——foreign=false）→ 不动 ref（防双插）。
 * 共同收尾：派生视图转 delivered（幂等：已 delivered 命中即拒）+ inflight 占位回收（统一
 * submit 每条挂 1，命中 N 条 = 批量确认扣 N，钳制幂等机制兜底外来条目的记账缺席）+
 * 返回 true（帧消费终止，调用方不再走 ② 计数兜底）。
 * 未命中返回 false（无标记 / 标记不命中派生视图——外来直发、帧缺失形态，落 ② 现状链）。
 *
 * [消息撤回 U8] 两分支入流均传 hit.clientUuid 保留原 id：重建气泡沿用提交时 clientUuid
 * （= morph 前乐观气泡 id = 内核条目 id，三者同源）。保留原 id 是 live 窗口撤回入口的结构
 * 前提——换新 `u-<uuid>` 会使该消息在撤回定位双通道（custom entry 映射 / 裸标记末尾
 * 锚）构造性 miss（no-mapping 空洞，且 live 窗口 reconcile 仅切入/重试触发、无自愈）。
 *
 * [HISTORICAL ② 前身] 退役的路径 2 ③「includes 兜底」以 queue_update 快照文本匹配为据、
 * 插入含标记的原文纯文本；本分支以「内核条目身份 + 剥标记文本」同职责重建（数据源从
 * 已退役的 queue_update 快照换成 session.delivery 派生视图，D7 单一数据源）。
 *
 * 与 reducer 的关系：调用方（registry message_end handler）已无条件 ctx.applyEntryFrame
 * 喂 reducer（transcript 权威），本函数只是 overlay 显示侧的回执消费，异常路径不阻断
 * 权威喂入——与 ① 前身（defer 分区）同款职责划分。
 */
export function confirmKernelDeliveryOnMessageEnd(
  ctx: MessageEffectContext,
  sid: string,
  entry: PiMessageEntry,
): boolean {
  const text = extractUserContentText(entry)
  if (!text) return false
  const markers = [...text.matchAll(MSG_ID_TAG_RE_GLOBAL)]
  if (markers.length === 0) return false
  // 多形态匹配（契约桥见 RECEIPT_MARKER_RE 注释）：裸 uuid（新单形态）/ legacy u- 前缀 / 收养 m- 形态。
  // 同帧重复标记按已消费集合拒重（consumeDeliveryReceipt 出新对象不 mutate，局部 entries
  // 引用的 state 判定不随消费更新，由 consumedIds 兜住同 id 双扣）。
  const entries = deliveryEntriesBySession.get(sid) ?? []
  const consumedIds = new Set<string>()
  const hits: { hit: DeliveryFrameEntry; segments: Segment[] | undefined; foreign: boolean }[] = []
  for (const marker of markers) {
    const bareId = marker[2]!
    const hit = entries.find(
      (e) =>
        (e.clientUuid === bareId || e.clientUuid === `u-${bareId}`) &&
        e.state !== 'delivered' &&
        !consumedIds.has(e.clientUuid),
    )
    if (!hit) continue
    consumedIds.add(hit.clientUuid)
    const segments = consumeDeliveryReceipt(sid, hit.clientUuid)
    // [R2-b04-3] 外来投递观测判定（须在 ② 入流前取——appendUser 会改变 hasLocalBubble 结果）：
    // 无 morph 段且 ref 无同 id 气泡 = 本地未记账的投递（外来注入 / reattach 形态）。
    hits.push({
      hit,
      segments,
      foreign: segments === undefined && !hasLocalBubble(ctx, sid, hit.clientUuid),
    })
  }
  if (hits.length === 0) return false
  // 处置（收集后统一执行）：① 段恢复逐条目入流；② 整帧文本降级与段恢复同帧互斥（防
  // 同帧重复入流），全无段帧只入流一次、保留原 id 挂首个降级条目。
  let anySegments = false
  for (const { hit, segments } of hits) {
    if (!segments) continue
    // ① morph 段入流（气泡已移除的条目按原 segments 恢复为正常 user 气泡——overlay-only，
    // 不喂 reducer：transcript 权威已由调用方 applyEntryFrame 承担，appendUser 不写 sidecar）；
    // 保留原 id 传 hit.clientUuid（= 被移除乐观气泡的 id——morph key 同源），见函数头 [U8] 注释
    ctx.appendUser(sid, segments, hit.clientUuid)
    // 入流即登记已显示（裸 id 反推）：迟到重复回执经 ③ 的 hasLocalBubble 双形态在 u- 形态
    // 可命中，但内核收养 m- 形态气泡 id 无 u- 前缀、双形态都 miss——分区登记补齐该缺口。
    markShownDirect(sid, hit.clientUuid)
    anySegments = true
  }
  if (!anySegments) {
    // [D4 foreign 入流豁免精确化] 谓词从 `lane !== 'direct' && foreign` 收敛为 `foreign`：
    // foreign 判定（收集阶段、appendUser 前取值）已含 hasLocalBubble 否定——发送端 direct
    // 有本地同 id 气泡 → foreign=false 不入流（原 lane 豁免防的双插由 id 判定精确承接，
    // 语义不变）；观看端 foreign 无气泡（含 direct 投递路径）→ 入流补显（修前 direct 整体
    // 豁免 = S4 缺陷：外来消息无人负责显示，切走切回才补显）。取值时机锚定见
    // user-delivery.test.ts D4-AC6（appendUser 不得反噬同帧后续条目的 foreign 判定）。
    const degradeTarget = hits.find(({ foreign }) => foreign)
    if (degradeTarget) {
      // ② 无本地气泡的投递（外来注入 / reattach 恢复）：纯文本降级可见，不静默丢显示；
      // 保留原 id 传 hit.clientUuid（内核条目 id——外来形态可能为裸 uuid，保留原 id 语义优先于形态）
      ctx.appendUser(
        sid,
        textToSegments(text.replace(DEFER_FLUSH_MARKER_RE_GLOBAL, '').trimEnd()),
        degradeTarget.hit.clientUuid,
      )
      // 入流即登记已显示（同上：m- 形态气泡 id 无 u- 前缀，迟到重复回执的 ③ 判定靠分区兜住）
      markShownDirect(sid, degradeTarget.hit.clientUuid)
    }
  }
  for (const { hit, foreign } of hits) {
    if (foreign) logForeignReceiptDecrement(sid, hit)
  }
  // inflight 占位回收：统一 submit 的每条乐观气泡挂 1，命中 N 条 = 批量确认扣 N
  // （钳制幂等机制兜底外来投递的记账缺席；② 不再重复扣）
  ctx.decrementInflight(sid, hits.length)
  return true
}

/** [R2-b04-3] 外来投递回执扣 inflight 的 dev 计数/日志（生产零开销；钳制幂等机制不变）。 */
let foreignReceiptDecrementCount = 0
function logForeignReceiptDecrement(sid: string, hit: DeliveryFrameEntry): void {
  if (!isDevMode()) return
  foreignReceiptDecrementCount++
  console.warn(
    `[user-delivery] foreign receipt decremented inflight (total=${foreignReceiptDecrementCount}, sid=${sid},` +
      ` clientUuid=${hit.clientUuid}, lane=${hit.lane})` +
      ` — no local morph segments and no local bubble; the decrement may consume another direct submission's confirmation quota (clamped >= 0, idempotent)`,
  )
}

/** ref 分区是否已有该 id 的气泡（appendUser 契约：气泡 id = clientUuid；truncateFrom 幂等）。 */
function hasLocalBubble(ctx: MessageEffectContext, sid: string, id: string): boolean {
  return (ctx.messages.value.get(sid)?.value ?? []).some((m) => m.id === id)
}
