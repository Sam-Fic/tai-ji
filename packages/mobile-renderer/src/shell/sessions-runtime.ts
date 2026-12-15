// sessions-runtime.ts —— [u-sessions] 会话屏运行时接线（remote-use-mobile-v2 §6.3 客户端半
// / §6.19 双源谓词 + hasBlockingOverlay / §7.1 删除级联；W3 契约锚段落位单元）。
//
// 独立模块（非 app-runtime.ts 内联段）的原因有二：① app-runtime.ts 是壳级组装单文件，
// W3 三个并行单元各写各段，521 行已触 eslint max-lines 预算——会话域接线拆出后组装文件
// 回到预算内；② 收窄并行写面（u-sheets 同时在 app-runtime 落自己的段）。
//
// 依赖方向：本模块 → app-runtime（既有导出 activeSessionId / deleteSession）/ sheet-manager
// / core transport events——app-runtime 不反向 import 本模块（消费方 SessionsScreen /
// SessionActionsSheet / u-activity 直接 import 本模块）。
import { computed, reactive, ref, watch } from 'vue'
import { deriveSessionStatus, getPlatform } from '@taiji/core'
import type { DeriveStatusChat, DerivedStatus } from '@taiji/core'
import { registerSessionCleanup } from '@taiji/core/foundation/use-session-scoped-state'
import { onCrossSession, onGlobalType } from '@taiji/core/transport/api'
import type { Message, ServerMessageMap, SessionSummary, Segment, SessionTurnPhase } from '@taiji/shared'
import { normalizeContent } from '@taiji/shared'
import { activeSessionId, deleteSession, sessionList } from './app-runtime'
import { closeSheet, sheetSessionIdOf } from './sheet-manager'
import { shellRoute } from './route'

// 未读 diff 基线（上一帧 config.sessions 快照的 lastActiveAt/status，diff 的比较源；基线
// 无条目的首见会话另走落盘 lastVisitedAt 播种，见 seedUnreadFromLastVisited）。
// @data-owner #82 —— 主表 #82 mobile 壳会话未读机制（基线/未读集/lastVisitedAt 三件同条目）
const unreadBaseline = new Map<string, { lastActiveAt: number; status: SessionSummary['status'] }>()

// 未读会话 id 集合（§6.3 权威源 = 客户端本地——落盘 lastVisitedAt 持久对照（首见播种）+
// 帧间 diff；不可变替换触发响应式）。
// 置位语义 = 新投递（lastActiveAt 推进）或新终态（status 翻转）且非当前活跃会话；流式中间态/
// 等待输入不点亮（未订阅会话在客户端无信号源，§6.3 收窄口径）；点入即清（markSessionVisited）。
// @data-owner #82 —— 同主表 #82（未读机制三件之一：未读集内存半，声明与基线/落盘键同条目）
const unreadSessionIds = ref<ReadonlySet<string>>(new Set<string>())

/** lastVisitedAt 持久键前缀（每会话一条目，§6.3/§7.1；删除级联按条目摘除防单调累积；
 * 登记 = data-source-registry 主表 #82 mobile 壳会话未读机制） */
export const LAST_VISITED_KEY_PREFIX = 'taiji.mobile.lastVisited.'

function lastVisitedKey(sid: string): string {
  return LAST_VISITED_KEY_PREFIX + sid
}

/** 点入即清（§6.3）：摘未读点 + 落 lastVisitedAt（刷新后未读恢复的对照源，读方 =
 * seedUnreadFromLastVisited；best-effort——存储失败不阻断切入）。 */
export function markSessionVisited(sid: string): void {
  if (unreadSessionIds.value.has(sid)) {
    const next = new Set(unreadSessionIds.value)
    next.delete(sid)
    unreadSessionIds.value = next
  }
  void getPlatform()
    .storage.set(lastVisitedKey(sid), String(Date.now()))
    .catch((e: unknown) => {
      console.warn('[sessions-runtime] persist lastVisitedAt failed:', sid, e)
    })
}

/** 未读读口（SessionsScreen 行渲染消费） */
export function isSessionUnread(sid: string): boolean {
  return unreadSessionIds.value.has(sid)
}

// 首见播种（§6.3 权威源的持久对照半——落盘 lastVisitedAt 的唯一读方）：基线无条目的会话
// （刷新/重连后的第一帧，或快照中新出现）按「lastActiveAt > lastVisitedAt（上次访问后有
// 过新投递）且非当前活跃会话」点亮，刷新后未读由此恢复。无落盘条目或条目损坏 → 不点亮
// （从未在本机访问过的会话无「已读」事实可对照，点亮即全表误标——该分支保持原「首帧只建
// 基线」保守语义）。边界：status 翻转无落盘快照，播种只对照时间戳——访问后仅终态翻转而
// lastActiveAt 未推进的会话刷新后不恢复（§6.3 权威源仅含 lastVisitedAt 时间戳）。异步读回
// 护栏：会话已从最新快照消失（基线被后续帧摘除）不点亮；存储失败降级不点亮（best-effort，
// 与写口同策略）。时钟域口径：lastActiveAt 为 runtime 时钟（服务端帧）、lastVisitedAt 为
// 本端时钟（Date.now() 落盘）——客户端钟慢于服务端时，刚访问过的会话刷新后可能一次性误
// 恢复未读（点入即清自愈；钟快方向保守不点亮）；diff 主路径（帧间比较同源时钟）不受影响。
function seedUnreadFromLastVisited(s: SessionSummary): void {
  void getPlatform()
    .storage.get(lastVisitedKey(s.id))
    .then((raw) => {
      if (raw === null) return
      const visitedAt = Number(raw)
      if (!Number.isFinite(visitedAt)) return
      if (s.lastActiveAt <= visitedAt) return
      if (s.id === activeSessionId.value) return
      if (!unreadBaseline.has(s.id)) return
      if (unreadSessionIds.value.has(s.id)) return
      const next = new Set(unreadSessionIds.value)
      next.add(s.id)
      unreadSessionIds.value = next
    })
    .catch((e: unknown) => {
      console.warn('[sessions-runtime] read lastVisitedAt failed:', s.id, e)
    })
}

// 单会话未读 diff（F10/E12：upsert 流驱动，与连接快照通道共用同一 diff 函数——每帧语义
// 同为「该会话最新 summary」，diff 输入序列一致 ⇒ 未读集合构造性等价，design §4）。基线
// 播种：首见会话（无基线条目）走 seedUnreadFromLastVisited 落盘对照；此后每帧 diff：
// lastActiveAt 推进 ∨ status 翻转，且非当前活跃会话 → 置未读。返回未读集是否有变化
//（调用方持有不可变替换权，合帧一次赋值）。
function diffUnreadFor(s: SessionSummary, next: Set<string>): boolean {
  const active = activeSessionId.value
  const prev = unreadBaseline.get(s.id)
  let changed = false
  if (prev !== undefined && s.id !== active && (s.lastActiveAt > prev.lastActiveAt || s.status !== prev.status)) {
    if (!next.has(s.id)) {
      next.add(s.id)
      changed = true
    }
  }
  if (prev === undefined) seedUnreadFromLastVisited(s)
  unreadBaseline.set(s.id, { lastActiveAt: s.lastActiveAt, status: s.status })
  return changed
}

/** 已消失会话摘除基线与未读点（session.removed 帧承接现「已消失会话摘除」段）。 */
function dropUnreadFor(sid: string): boolean {
  unreadBaseline.delete(sid)
  if (!unreadSessionIds.value.has(sid)) return false
  const next = new Set(unreadSessionIds.value)
  next.delete(sid)
  unreadSessionIds.value = next
  return true
}

// 通道一：连接/重连拉取快照（G3 保留职责；整表广播退役后本 type 唯一到达时机 =
// sendInitialState 连接首推——快照落基线 + 重连窗口 diff + 消失会话扫除，与旧整表行为等价）。
// 模块级单次注册；events 全局通道 Set 允许多订阅者，与 store 整表快照的既有订阅互不干扰
//（core events M4 隔离语义）。
void onGlobalType('config.sessions', (msg) => {
  const flat = msg.payload.groups.flatMap((g) => g.sessions)
  const seen = new Set<string>(flat.map((s) => s.id))
  let changed = false
  const next = new Set(unreadSessionIds.value)
  for (const s of flat) {
    if (diffUnreadFor(s, next)) changed = true
  }
  // 已消失会话（删除/deleteByCwd/归档出列表）同步摘除基线与未读（注册表级联外的兜底收敛）
  for (const sid of unreadBaseline.keys()) {
    if (!seen.has(sid)) unreadBaseline.delete(sid)
  }
  for (const sid of next) {
    if (!seen.has(sid)) {
      next.delete(sid)
      changed = true
    }
  }
  if (changed) unreadSessionIds.value = next
})

// 通道二：按会话增量边沿（E 程序 branch-client；route-inbound crossSession 通道，全局单例
// 消费面，ADR-0060）：upsert → 单会话 diff；removed → 基线与未读点摘除。推是性能提示
//（ADR-0097），帧丢失由重连拉取快照收敛，无重发无补偿。
void onCrossSession((msg) => {
  if (msg.type === 'session.summary') {
    const { session } = msg.payload as ServerMessageMap['session.summary']
    const next = new Set(unreadSessionIds.value)
    if (diffUnreadFor(session, next)) unreadSessionIds.value = next
    return
  }
  if (msg.type === 'session.removed') {
    dropUnreadFor((msg.payload as ServerMessageMap['session.removed']).sessionId)
  }
})

// 会话草稿分区（§7.1 草稿生命周期表的壳层载体：Composer 写、删除级联清；空值 = 摘除
// 条目，不存空值）。存储形态 = Segment[]（差距审查簇2 P1-3 草稿 segments 化：§9.2.5
// 「恢复同一草稿…命令/技能 badge 一并带回」/§9.2.7「候选不随收起丢失」/裁决 D1
// 「@subagent=subagent 段不进 prompt」——收起态发送直接复用草稿段，不再降级纯文本；
// 写口保留 string 形态为兼容通道，归一包成单 text 段后存储，读口对历史 string 值同样
// 包 text 段兼容一版）。
// @data-owner #81 —— 主表 #81 mobile 壳会话草稿分区（纯本地 UI 输入态，无 runtime 权威；
// 分区形态与 #79 队列编辑锚定同构：模块级 Map + registerSessionCleanup 删除级联）。
// r2-s2 G4：Map 升响应式（reactive）——收起态预览 draftText computed 依赖草稿读
// （浮层内 setDraft 写入后预览与「草稿」标记须同帧更新，非响应 Map 下 computed 永不重算）
const draftsBySid = reactive(new Map<string, Segment[] | string>())

/** 会话草稿读口（Composer/浮层消费；无草稿返回空数组；历史 string 值包成单 text 段兼容一版） */
export function draftOf(sid: string): Segment[] {
  const v = draftsBySid.get(sid)
  if (v === undefined) return []
  if (typeof v === 'string') return v === '' ? [] : [{ type: 'text', text: v }]
  return v
}

/** 会话草稿写口（输入即写；空数组/空串摘除条目；string 写入归一包成单 text 段后存储） */
export function setDraft(sid: string, value: string | Segment[]): void {
  if (value === '' || (Array.isArray(value) && value.length === 0)) {
    draftsBySid.delete(sid)
    return
  }
  draftsBySid.set(sid, typeof value === 'string' ? [{ type: 'text', text: value }] : value)
}

// taste:allow-no-data-owner W24-EX-B（模块级单例 UI 瞬态）：会话列表上下文（§6.7 效果
// 「列表滚动位置与搜索词恢复」——屏随路由 v-if 卸载、无 KeepAlive，搜索词与滚动位置
// 提升为模块级状态跨挂载存活：搜索词响应式（SessionsScreen v-model 直绑模块 ref）、
// 滚动位置非响应式数值（挂载回填一次、卸载前记录）。
export const sessionsQuery = ref('')

let sessionsListScrollTop = 0

/** 列表滚动位置记录（SessionsScreen 卸载前调） */
export function saveSessionsListScroll(scrollTop: number): void {
  sessionsListScrollTop = scrollTop
}

/** 列表滚动位置回填值（SessionsScreen 挂载时读一次） */
export function sessionsListScrollRestore(): number {
  return sessionsListScrollTop
}

// hasBlockingOverlay 输入源注册口（§6.19）：「该会话待回答请求非空（form/planReview/dialog）」
// 的分区数据居 companion-bridge（呈现出口改造单元 territory，本单元禁触），经本注册口注入——
// 未注册时谓词恒 false（= v1 形态 D9②，无回归；呈现出口接线后 9 态达完整）。
let overlayPendingReader: ((sid: string) => boolean) | null = null

export function registerOverlayPendingReader(reader: (sid: string) => boolean): void {
  overlayPendingReader = reader
}

/** 待回答覆盖读口（分组谓词 hasBlockingOverlay 输入；未注册时恒 false） */
export function overlayPendingOf(sid: string): boolean {
  return overlayPendingReader?.(sid) ?? false
}

// ── 分组谓词（§6.19 双源）────────────────────────────────────────────────────────

/**
 * 列表行状态词表：9 态派生（已订阅）∪ 'active' 摘要态（未订阅且 summary.status=active，
 * accent 脉冲 + 状态词「进行中」）∪ 'dead' 进程态特判（优先归「最近」组）。
 */
export type MobileRowStatus = DerivedStatus | 'active' | 'dead'

export interface MobileSessionRowModel {  // oe-exempt:20261026:framework:壳层屏↔组件数据契约（SessionRow 行模型边界）
  summary: SessionSummary
  status: MobileRowStatus
  unread: boolean
}

/** 分组谓词输入束（纯函数注入形态，测试以合成 store 驱动；壳层调用点喂单例分区读口） */
export interface MobileGroupingDeps {  // oe-exempt:20261026:framework:壳层屏↔组件数据契约（分组谓词依赖注入边界）
  chat: DeriveStatusChat
  /** 会话是否已订阅（chat 分区有数据——hydrate 或在途提交任一即视为已订阅） */
  isSubscribed(sid: string): boolean
  isActive(sid: string): boolean
  isCompacting(sid: string): boolean
  hasBackgroundWork(sid: string): boolean
  hasBlockingOverlay(sid: string): boolean
  isUnread(sid: string): boolean
  /**
   * occupancy 派生视图 turn 维（E3；core chat store sessionPhase 读口）。可选成员：
   * 缺省 undefined = 无记录全 idle（旧形态等价）。生成档压制终态兕底——点开运行中
   * 会话行状态即时 streaming，不等 message_start 回放自愈。
   */
  occupancyTurn?(sid: string): SessionTurnPhase | undefined
}

/** 进行中组收编的派生态（瞬态全集；终态 done/error/stopped 与摘要态外的归「最近」组） */
const IN_PROGRESS_DERIVED: ReadonlySet<DerivedStatus> = new Set([
  'streaming',
  'pending',
  'compacting',
  'waiting',
  'retrying',
  'working',
])

/**
 * 单行状态判定（§6.19 双源谓词本体）：
 * - dead 恒特判（进程态权威于对话派生，v1 SessionListItem 同语义，归「最近」组）；
 * - 未订阅（无消息历史，9 态判定输入不完备——v1 把 active 摘要误派生为 done 的缺陷
 *   core#1 的修复面）：先问待办覆盖（hasBlockingOverlay——与已订阅分支同一注入读口，
 *   待回答条与会话行 pill 同源同帧，§11.3；permission 分量按 activeSessionId 推断归属，
 *   推断形态裁决登记 docs/todo/mobile-permission-pending-attribution.md），为真返 'waiting'；否则按
 *   SessionSummary.status 二分，active → 'active'（进行中组）、
 *   error/stopped 原样、idle/done → 'done'（历史会话缺省显示，与 deriveStatus 未 hydrate
 *   兜底分支同映射）；
 * - 已订阅：core deriveSessionStatus 完整 9 态（hasBlockingOverlay 本模块经注册口喂入，
 *   waiting 态在移动侧可达——D9② 消除的接线点）。
 */
export function mobileRowStatusOf(s: SessionSummary, deps: MobileGroupingDeps): MobileRowStatus {
  if (s.status === 'dead') return 'dead'
  if (!deps.isSubscribed(s.id)) {
    if (deps.hasBlockingOverlay(s.id)) return 'waiting'
    switch (s.status) {
      case 'active':
        return 'active'
      case 'error':
        return 'error'
      case 'stopped':
        return 'stopped'
      case 'idle':
      case 'done':
      default:
        return 'done'
    }
  }
  const derived = deriveSessionStatus(s.id, deps.chat, {
    isActive: deps.isActive(s.id),
    isCompacting: deps.isCompacting(s.id),
    hasBackgroundWork: deps.hasBackgroundWork(s.id),
    hasBlockingOverlay: deps.hasBlockingOverlay(s.id),
    metaStatus: s.status,
    occupancyTurn: deps.occupancyTurn?.(s.id),
  })
  // waiting 双义拆分（r2-s1 spec §9.1.3 行 pill 语义：待回答 = 有待办阻塞用户应答）：
  // core deriveStatus 对「最后 toolCall running」恒返 waiting（isWaitingOnToolCall 不区分
  // 用户应答型与执行型工具）——bash/执行型工具在途时行被误标「待回答」。移动侧行状态
  // 后处理：无待办覆盖（hasBlockingOverlay false）的 waiting = 工具在途 → 归运行族
  // （'streaming' 同族 pill「运行中」）；有待办的 waiting 保持「待回答」。
  if (derived === 'waiting' && !deps.hasBlockingOverlay(s.id)) return 'streaming'
  return derived
}

/**
 * 列表分组（§6.19）：进行中（瞬态 + 未订阅 active 摘要态）/ 最近（终态 + dead 优先）两组。
 * 组内保持 runtime 组序（A13 客户端不重排——过滤不重排）。
 */
export function groupSessions(
  sessions: readonly SessionSummary[],
  deps: MobileGroupingDeps,
): { inProgress: MobileSessionRowModel[]; recent: MobileSessionRowModel[] } {
  const inProgress: MobileSessionRowModel[] = []
  const recent: MobileSessionRowModel[] = []
  for (const summary of sessions) {
    const status = mobileRowStatusOf(summary, deps)
    const model: MobileSessionRowModel = { summary, status, unread: deps.isUnread(summary.id) }
    const belongsInProgress = status !== 'dead' && (status === 'active' || IN_PROGRESS_DERIVED.has(status))
    ;(belongsInProgress ? inProgress : recent).push(model)
  }
  return { inProgress, recent }
}

/** 已订阅会话的摘要行文本截断上限（超出截断；display-only 预算） */
const EXCERPT_MAX_LENGTH = 64

/**
 * 会话 id → summary 索引（M7/C3 移动壳半边）：ChatScreen 页头 summary 由 sessionList 线性
 * find 改 O(1) get。S（会话数 <50）量级上重建 Map 成本可忽略；派生视图（computed）非
 * 可变容器，sessionList 变化时整体重建。
 */
export const sessionById = computed<Map<string, SessionSummary>>(() => {
  const map = new Map<string, SessionSummary>()
  for (const s of sessionList.value) map.set(s.id, s)
  return map
})

/**
 * 摘录缓存宿主工厂（M6）：WeakMap 键 = 末条消息引用（ADR-0039 引用恒等 ⇒ 同一末条消息
 * 的摘录终生不变），容器收在闭包内——零新增模块级可变容器，实例间零共享。列表屏重算
 * （config.sessions 快照 / 分组模式 / 搜索词触发）时，末条未换引用的会话全数命中缓存
 * （零 normalizeContent 零正则压平零截断）；流式期间末条逐帧换引用但列表屏不在前台。
 */
function createSessionExcerptReader(): (sid: string, chat: DeriveStatusChat) => string {
  const excerptCache = new WeakMap<Message, string>()
  return (sid, chat) => {
    const msgs = chat.getMessages(sid)
    const last = msgs[msgs.length - 1]
    if (!last) return ''
    const cached = excerptCache.get(last)
    if (cached !== undefined) return cached
    const text = normalizeContent(last.content).replace(/\s+/g, ' ').trim()
    const excerpt = text.length > EXCERPT_MAX_LENGTH ? text.slice(0, EXCERPT_MAX_LENGTH) : text
    excerptCache.set(last, excerpt)
    return excerpt
  }
}

const sessionExcerptReader = createSessionExcerptReader()

/** 已订阅会话的摘要行文本：末条消息纯文本摘录（normalizeContent 归一 + 截断；无文本空串）。
 *  导出签名与语义不变（M6 仅在实现内加末条引用缓存）。 */
export function sessionExcerptOf(sid: string, chat: DeriveStatusChat): string {
  return sessionExcerptReader(sid, chat)
}

/**
 * 删除级联编排（§7.1 删除级联补全的壳层入口，SessionActionsSheet 消费）：
 * core deleteSession（销毁唯一编排点）内部 triggerSessionCleanups 已跑本模块注册的级联
 * （lastVisitedAt 条目摘除 + 草稿条目丢弃 + 未读点摘除，见下方 registerSessionCleanup）；
 * 收尾关闭活动 Sheet（§7.1「当前会话删除，sheet-manager 一律关闭」——消费方事件点职责）。
 */
export async function deleteSessionWithCascade(id: string): Promise<void> {
  await deleteSession(id)
  closeSheet()
}

// ── 会话上下文 Sheet 的消费方关闭挂点（§7.1 Sheet 生命周期联动，消费方事件点职责）──────
// toolDetail/diffReview 载荷含 sessionId，会话上下文消失即失义；manager 不反向 watch
// （依赖方向：manager 是被消费的槽位），两挂点在本消费方模块：① 离开 chat（popstate
// 返回与验身失效转移同源——shellRoute watch 单点覆盖两条转移路径）；② config.sessions
// 成员资格（外部删除——列表广播不含载荷 sid 即失义）。本地删除路径已有
// deleteSessionWithCascade 收尾 closeSheet（§7.1「当前会话删除，sheet-manager 一律关闭」）。
// 其余槽（无载荷槽）两挂点均不触碰——既有 Sheet 行为零变化。
watch(shellRoute, (_to, from) => {
  if (from === 'chat' && sheetSessionIdOf() !== null) closeSheet()
})
watch(sessionList, (list) => {
  const sid = sheetSessionIdOf()
  if (sid !== null && !list.some((s) => s.id === sid)) closeSheet()
})

// 删除级联注册（销毁语义，与 turnExpansionMap/queueEditAnchorMap 同款注册形态）：
// ① localStorage lastVisitedAt 条目摘除（§7.1 防随创建/删除循环单调累积）；
// ② 草稿条目丢弃（§7.1 草稿生命周期表）；
// ③ 未读点摘除（已删会话不残留未读点）。
registerSessionCleanup((sid) => {
  void getPlatform()
    .storage.remove(lastVisitedKey(sid))
    .catch((e: unknown) => {
      console.warn('[sessions-runtime] remove lastVisitedAt failed:', sid, e)
    })
  draftsBySid.delete(sid)
  if (unreadSessionIds.value.has(sid)) {
    const next = new Set(unreadSessionIds.value)
    next.delete(sid)
    unreadSessionIds.value = next
  }
})

/** 测试复位（生产代码禁止消费）：未读基线/未读集/草稿分区归零 + overlay 注册口摘除 + 列表上下文复位。 */
export function resetSessionsRuntimeForTesting(): void {
  unreadBaseline.clear()
  unreadSessionIds.value = new Set<string>()
  draftsBySid.clear()
  overlayPendingReader = null
  sessionsQuery.value = ''
  sessionsListScrollTop = 0
}
