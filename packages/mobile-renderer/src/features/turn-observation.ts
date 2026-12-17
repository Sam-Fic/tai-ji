// turn-observation —— 回合计时/步数的观察 composable（remote-use-mobile-v2 §6.21 客户端
// 派生的组件侧承接；派生算子本体在 ./turn-timer 纯函数）。
//
// 消费方分工（W4 运行设置 Sheet 快照冻结修复后）：
// - useTurnObservation（写口，唯一）：ChatScreen 挂载的观察实例——上升沿/下降沿与锚点
//   捕获只发生在这一处。读口消费方（RunSettingsSheet 等）禁用本 composable 自建观察
//   实例：双实例会对同一分区双计上升沿（快照设计「Sheet 零自建观察实例」防的漂移，
//   W4 解法 = 读口，不是快照）。
// - turnObservationOf（读口，零副作用）：任意组件在 computed 体内现查分区实时跟随。
//
// 数值存放：observedRound/completedSteps/totalSteps 的派生输入落在模块级 per-session
// 分区（ADR-0049 Map 分区派；同壳 subagent-records 形态——shallowRef(Map) + 不可变替换
// + registerSessionCleanup 删除级联）。工厂 useSessionScopedState 不适用的原因：其分区
// 表 per-instance（每次调用建自己的 Map），本模块需要跨组件共享的模块级单例分区 + 不
// 触发惰性 init 的任意 sid 只读查（读口缺失返回 null 而非制造空分区）。
//
// 分区处置挂点（ADR-0049：纯加状态不接线清理打回）：
// - 观察者卸载（onBeforeUnmount）：本实例创建过的分区定向移除——读口随之落空（Sheet 侧
//   显占位）；与旧组件本地 ref 的「卸载即重置」语义等价，只是状态搬进了分区表。
// - 会话删除（registerSessionCleanup）：core deleteSession → triggerSessionCleanups 统一
//   编排（移动壳 deleteSession 归入同链）。
// - 回合结束不删分区：下降沿把最终步数定格进 endedSteps——运行设置 Sheet「已结束」态
//   （§9.2.9 三处一致 / S3-F2）仍呈现最终轮次/步数（快照时代的冻结呈现语义保留；
//   ChatScreen stoppedFrozen 同判例）。observedRound 是跨回合累计值，回合结束删分区会
//   把轮次清回 1，故结构性不可删。
//
// 口径（§6.21，与 turn-timer.ts 头注同源）：计时起点 = 本端观察到回合开始的本地时刻；
// 接入时已在生成中（挂载/切会话恰逢 active）→ 记当下（「已观察」显示值 < 真实耗时）；
// 切会话即按新会话当前态重置（新会话的观察起点与其回合无关；切走不写旧会话分区——
// 旧会话分区保持原观察态，读口经消息流同源继续派生）。仅生成中返回非空计时（isActive
// 只在订阅后可观察——「仅已订阅显示」构造性成立）。
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch, type ComputedRef, type Ref } from 'vue'
import { registerSessionCleanup } from '@taiji/core/foundation/use-session-scoped-state'
import type { Message } from '@taiji/shared'
import { chatStore } from '../shell/app-runtime'
import { countCompletedToolCalls, countTurnToolCalls, endsWithErrorAssistant, formatObservedDuration, hasUserMessageAfter, turnStartIndexAt } from './turn-timer'

/** 秒级刷新 tick 周期 ms（产品功能定时——ADR-0122 保留白名单「产品功能定时」；
 *  SettingsScreen connectedSince 60s 刷新先例，1s 粒度是计时显示的功能语义） */
const TIMER_TICK_MS = 1000

/** 分区条目（reactive 容器——字段 mutate 触发下游 computed；W2 useExtensionUI 契约同源） */
interface TurnObservationPartition {
  /** 本端观察轮次（上升沿 +1；切会话重置——无持久源，不伪装真实总轮次） */
  observedRound: number
  /** 观察中回合的起点消息索引锚点（上升沿捕获，turn-timer.ts 口径）；重试链续轮时
   *  保持轮锚不动（窗口累加从同一锚点计数，见上升沿续轮分支） */
  turnStartIndex: number
  /** 观察中回合起点（ms；null = 当前无观察中的回合——已结束或未开始） */
  observedStartAt: number | null
  /** 回合结束定格步数（下降沿捕获最终 M/K；「已结束」态呈现用，观察中恒 null） */
  endedSteps: { completed: number; total: number; durationMs: number | null } | null
}

/** per-session 观察分区（shallowRef + 不可变替换触发成员变化；条目自身 reactive）。
 * @data-owner #115 —— #115 mobile 壳回合观察分区（权威源/写读口/处置挂点见登记表 #115 行） */
const partitions = shallowRef<Map<string, TurnObservationPartition>>(new Map())

/** 惰性建分区（写口专用；不可变替换 Map 让成员变化对读口可见） */
function ensurePartition(sessionId: string): TurnObservationPartition {
  let p = partitions.value.get(sessionId)
  if (!p) {
    p = reactive({ observedRound: 0, turnStartIndex: 0, observedStartAt: null, endedSteps: null })
    partitions.value = new Map(partitions.value).set(sessionId, p)
  }
  return p
}

/** 移除分区（成员不变时 no-op，不空转 bump shallowRef） */
function removePartition(sessionId: string): void {
  if (!partitions.value.has(sessionId)) return
  const next = new Map(partitions.value)
  next.delete(sessionId)
  partitions.value = next
}

// 会话删除级联（挂点②）：core deleteSession → triggerSessionCleanups 统一编排时摘除分区
registerSessionCleanup(removePartition)

/** 观察数值读视图（turnObservationOf 返回形状；公开读数）。
 *  时长二态（P2-20）：观察中 observedStartAt 非空（Sheet 以本地时钟差派生实时时长）；
 *  结束态 observedDurationMs 非空（下降沿定格终值）——两者互斥，均空 = 从未观察。 */
export interface TurnObservationSnapshot {
  readonly observedRound: number
  readonly completedSteps: number
  readonly totalSteps: number
  readonly observedStartAt: number | null
  readonly endedDurationMs: number | null
}

/**
 * 窗口工具计数增量缓存条目（M4）：[turnStartIndex, 尾) 窗口拆「已吸收前缀 + 尾部现算」。
 * absorbed 段 = 窗口头部连续的 settled 消息（无 running toolCall——ADR-0039 引用恒等下
 * 其工具计数终生不变，前缀累计一次成算）；流式末条可能逐帧换新引用 / 追加 toolCalls，
 * 永不吸收，每帧只现算未吸收段（通常仅末条 1 条）。前缀有效性锚 = 已吸收段末位引用：
 * 换引用（重建/截断/锚点推进）即全量重计，不依赖时间窗（ADR-0122 事实驱动）。
 */
interface WindowCountCache {
  turnStartIndex: number
  /** 已吸收消息数（窗口内 [start, start+absorbed) 段进前缀累计） */
  absorbed: number
  absorbedCompleted: number
  absorbedTotal: number
  /** 已吸收段末位消息引用（前缀有效性锚） */
  lastAbsorbedRef: Message | null
}

/**
 * 窗口计数器工厂（M4 增量缓存宿主）：WeakMap（键 = 观察分区对象）收在闭包内，不新增
 * 模块级可变容器；条目生命周期 = 分区对象生命周期（分区移除即随 GC 释放，无清理挂点）。
 * 计数语义与 turn-timer 的 countCompletedToolCalls + countTurnToolCalls 逐字段等价
 * （等价性由单测锚定）。
 */
/** 未吸收段逐条现算（第一段——全窗口计数；语义与 turn-timer 全扫逐字段等价，
 * 不因中段 unsettled 消息提前截断）。起点 = start + absorbed，初始累计 = 已吸收前缀值。 */
function countUnabsorbedTail(
  messages: readonly Message[],
  from: number,
  completed: number,
  total: number,
): { completed: number; total: number } {
  for (let i = from; i < messages.length; i++) {
    const m: Message | undefined = messages[i]
    const calls = m?.toolCalls
    if (calls !== undefined) {
      total += calls.length
      for (const call of calls) {
        if (call.status !== 'running') completed++
      }
    }
  }
  return { completed, total }
}

/**
 * 前缀吸收延伸（第二段）：从已吸收边界起连续并入 settled 且非末条的消息（末条永不
 * 吸收：streaming assistant 逐帧换新引用；settled 中段之前的 unsettled 消息阻塞吸收，
 * 该消息与其后留在每帧现算段，翻转为新引用后下帧并入）。吸收即推进前缀累计值。
 */
function extendAbsorbedPrefix(c: WindowCountCache, messages: readonly Message[], start: number): void {
  while (start + c.absorbed < messages.length - 1) {
    const m: Message | undefined = messages[start + c.absorbed]
    const calls = m?.toolCalls
    const settled = calls === undefined || !calls.some((call) => call.status === 'running')
    if (!settled) break
    if (calls !== undefined) {
      c.absorbedTotal += calls.length
      for (const call of calls) {
        if (call.status !== 'running') c.absorbedCompleted++
      }
    }
    c.lastAbsorbedRef = m ?? null
    c.absorbed += 1
  }
}

function createWindowCounter(): (
  p: TurnObservationPartition,
  messages: readonly Message[],
) => { completed: number; total: number } {
  const caches = new WeakMap<TurnObservationPartition, WindowCountCache>()
  return (p, messages) => {
    const start = Math.max(0, p.turnStartIndex)
    let c = caches.get(p)
    const valid =
      c !== undefined &&
      c.turnStartIndex === p.turnStartIndex &&
      start + c.absorbed <= messages.length &&
      (c.absorbed === 0 || messages[start + c.absorbed - 1] === c.lastAbsorbedRef)
    if (!valid || c === undefined) {
      c = { turnStartIndex: p.turnStartIndex, absorbed: 0, absorbedCompleted: 0, absorbedTotal: 0, lastAbsorbedRef: null }
    }
    const { completed, total } = countUnabsorbedTail(messages, start + c.absorbed, c.absorbedCompleted, c.absorbedTotal)
    extendAbsorbedPrefix(c, messages, start)
    caches.set(p, c)
    return { completed, total }
  }
}

const windowCounter = createWindowCounter()

/**
 * 观察数值只读读口（任意 sid 现查，零副作用）：
 * - 分区存在且观察中 → 实时派生（消息流 chatStore 同源，工具帧推进即跟随）；
 * - 分区存在且回合已结束 → 下降沿定格值（「已结束」态呈现最终轮次/步数）；
 * - 分区缺失（会话从未被观察者看过 / 观察者已卸载 / 会话已删除）→ null，调用方呈占位。
 *
 * 调用点置于 computed 体内即建立响应式依赖（分区成员 shallowRef 替换 + 条目字段
 * reactive + 消息流 store 读三路都会触发重算）——同 runningSubagentRecordsOf 读口纪律。
 */
export function turnObservationOf(sessionId: string): TurnObservationSnapshot | null {
  const p = partitions.value.get(sessionId)
  if (!p) return null
  if (p.observedStartAt !== null) {
    const messages = chatStore.getMessages(sessionId)
    // M4 增量计数：流式 delta 帧只重算未吸收段（通常仅末条 streaming assistant），
    // 不重扫已定稿历史 assistant（语义与全扫等价，等价性由单测锚定）
    const counts = windowCounter(p, messages)
    return {
      observedRound: p.observedRound,
      completedSteps: counts.completed,
      totalSteps: counts.total,
      observedStartAt: p.observedStartAt,
      endedDurationMs: null,
    }
  }
  const ended = p.endedSteps
  return {
    observedRound: p.observedRound,
    completedSteps: ended?.completed ?? 0,
    totalSteps: ended?.total ?? 0,
    observedStartAt: null,
    endedDurationMs: ended?.durationMs ?? null,
  }
}

/**
 * 回合观察写口（唯一观察实例——消费方分工见文件头）：
 * - isActive：该会话生成中（含在途提交；未订阅会话恒 false）；
 * - observedDuration：「已观察」MM:SS 文案，空串 = 当前无观察中的回合（非生成中）；
 * - completedSteps/totalSteps/observedRound：turnObservationOf 读视图的 sid 绑定形
 *   （分区缺失时 0——本写口挂载即建分区，缺失仅发生在卸载后）。
 */
export function useTurnObservation(sessionId: Ref<string | null | undefined>): {
  isActive: ComputedRef<boolean>
  observedDuration: ComputedRef<string>
  completedSteps: ComputedRef<number>
  totalSteps: ComputedRef<number>
  observedRound: ComputedRef<number>
} {
  const isActive = computed(() => {
    const sid = sessionId.value
    return sid !== null && sid !== undefined && chatStore.isActive(sid)
  })
  const messages = computed<Message[]>(() => {
    const sid = sessionId.value
    return sid ? chatStore.getMessages(sid) : []
  })

  /** 秒级刷新 tick（驱动 observedDuration 重算） */
  const nowTick = ref(Date.now())
  let ticker: ReturnType<typeof setInterval> | null = null

  /** 本实例创建过的分区 sid（卸载时定向处置——不误删其他来源的分区条目） */
  const touchedSids = new Set<string>()

  // 起点/锚点随「会话 × 生成态」任一变化写分区：上升沿记此刻（§6.21 上升沿观察）、
  // 接入/切入时已在生成中记当下（接入即记）、下降沿定格终步数（ended 呈现）、无会话
  // 不写（null key 不进分区表）；会话切换时新会话分区轮次归零（旧会话分区不动——切走
  // 不等于旧回合观察作废，读口对旧 sid 经消息流继续派生）。
  let lastObservedSessionId: string | null | undefined = undefined
  watch([sessionId, isActive], () => {
    const sid = sessionId.value
    if (sid !== lastObservedSessionId) {
      lastObservedSessionId = sid
      if (sid) {
        const p = ensurePartition(sid)
        touchedSids.add(sid)
        p.observedRound = 0
        p.turnStartIndex = 0
        p.observedStartAt = null
        p.endedSteps = null
      }
    }
    if (!sid) return
    const p = ensurePartition(sid)
    touchedSids.add(sid)
    if (isActive.value) {
      // 重试链续轮（P2-20 修复）：上一窗口已定格（endedSteps 非空）∧ 锚点后无新 user
      // 消息 ∧ 消息尾部为 error assistant（attempt 内自动重试的确定性现场）→ 本次
      // 上升沿是同一观察轮的延续（pi attempt 级重试：attempt 收尾触发下降沿定格，
      // 重试新流触发重新上升沿），不是新回合：轮次不推进、轮锚不动、观察起点按定格
      // 时长回推重建（时长从定格终值无缝续走），定格保持到下一下降沿用全窗口重写。
      // 无此判定时重试劈出的子窗口在下降沿把定格覆盖成 0 工具 + 亚秒时长（真机
      // 「已结束」态 00:00 / 0/0 的根因——最后窗口胜出的 last-writer-wins）。
      // 判定全量来自消息分区与定格事实（零时间窗/零猜测，ADR-0122）；新 user 轮次
      // （含 editAndResend 重建 user）与正常收尾后的 bg-notify 续跑均不命中，走新回合分支。
      const prevEnded = p.endedSteps
      const isRetryContinuation =
        prevEnded !== null &&
        !hasUserMessageAfter(messages.value, p.turnStartIndex) &&
        endsWithErrorAssistant(messages.value)
      if (isRetryContinuation && prevEnded !== null) {
        p.observedStartAt = Date.now() - (prevEnded.durationMs ?? 0)
      } else {
        p.observedStartAt = Date.now()
        p.turnStartIndex = turnStartIndexAt(messages.value)
        p.observedRound += 1
        p.endedSteps = null
      }
    } else {
      const wasObserving = p.observedStartAt !== null
      const durationMs = wasObserving && p.observedStartAt !== null ? Date.now() - p.observedStartAt : null
      p.observedStartAt = null
      // 定格终值：仅对确有观察中的回合（避免无回合下降沿把历史回合外的全量工具计数
      // 误定格——锚点 0 时 count 会扫全分区）。durationMs 同点捕获（P2-20：结束态
      // 「已观察时长」定格终值，运行设置 Sheet 第四格结束态显示源）
      if (wasObserving) {
        p.endedSteps = {
          completed: countCompletedToolCalls(messages.value, p.turnStartIndex),
          total: countTurnToolCalls(messages.value, p.turnStartIndex),
          durationMs,
        }
      }
    }
  }, { immediate: true })

  onMounted(() => {
    ticker = setInterval(() => {
      nowTick.value = Date.now()
    }, TIMER_TICK_MS)
  })

  onBeforeUnmount(() => {
    if (ticker !== null) clearInterval(ticker)
    ticker = null
    // 挂点①：本实例创建过的分区随观察者卸载移除（读口落空 → Sheet 侧显占位）
    for (const sid of touchedSids) removePartition(sid)
    touchedSids.clear()
  })

  const observedDuration = computed(() => {
    const p = sessionId.value ? partitions.value.get(sessionId.value) : undefined
    const startAt = p?.observedStartAt ?? null
    return startAt === null ? '' : formatObservedDuration(startAt, nowTick.value)
  })
  const observation = computed<TurnObservationSnapshot | null>(() => {
    const sid = sessionId.value
    return sid ? turnObservationOf(sid) : null
  })

  return {
    isActive,
    observedDuration,
    completedSteps: computed(() => observation.value?.completedSteps ?? 0),
    totalSteps: computed(() => observation.value?.totalSteps ?? 0),
    observedRound: computed(() => observation.value?.observedRound ?? 0),
  }
}

/** 测试重置（模块级分区单例跨用例残留清零；生产代码禁止消费，对齐 subagent-records __testing 先例） */
function resetTurnObservationForTest(): void {
  partitions.value = new Map()
}

/** 测试后门命名空间（生产代码禁止消费，对齐 __testing 先例） */
export const __testing = { resetTurnObservationForTest }
