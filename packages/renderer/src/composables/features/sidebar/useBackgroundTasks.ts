/**
 * useBackgroundTasks —— 后台命令列表的 per-session 状态根
 *（docs/architecture/background-task-sidebar-view.md §3.3 D8①，u-renderer-store）。
 *
 * 职责：registry 全量派生视图的 per-session Map 分区（useSessionScopedState，ADR-0049）+
 * 变更通道编排。两个数据来源：
 * - 拉取路径（C6 唯一真相入口）：watch sid 变化 / WS 重连 connected 边沿 / 调 refresh() 时
 *   `backgroundTask.list` RPC（切换/激活 session、打开 plugin tab 由消费层触发）；模块级
 *   in-flight 去重（同 sid 并发拉取复用同一 RPC Promise，各实例消费快照写各自分区，参照
 *   useContextUsage）；
 * - 广播路径（增量刷新）：`backgroundTask:updated` session 级广播——订阅收敛为**模块级
 *   refCount**（AGENTS 规则 2：同 sid 多实例只开一条底层 events.on 物理订阅；消费组件
 *   ——列表视图 + split mode 下 per-pane 多实例的 DetailPanel——只读写分区状态，不各自挂
 *   listener）。物理 handler 闭包捕获注册时 sid，分发经实例 listener →
 *   `updateFor(capturedSid)` 写「消息所属 sid」分区，结构性消除切 session 竞态（M1）。
 *
 * 分区形态：{ tasks: 全量派生视图, loaded: 是否成功拉到过一次, corrupted: 损坏拍 sticky 标志,
 * fetchFailed: 最近一次 list RPC 失败 }。loaded 区分「从未拉取」与「拉到空表」（S6 全量空态
 * 判定需要）；corrupted/fetchFailed 分别驱动损坏错误条（S7，sticky——损坏后一拍的 corrupted:false
 * 空表广播不清位，由 tasks 非空的自愈拍清位）与断连提示条（S6）。拉取失败保留分区缓存不降级
 * （下次切入/refresh/重连自愈）。
 *
 * 生命周期：session 销毁由 useSessionScopedState 工厂自动注册进 useSidebar.deleteSession
 * 编排——清分区并记 deletedSids（迟到的 RPC resolve / 广播不得把已销毁 session 的分区
 * 僵尸式写回：updateFor 对已删分区 no-op，D-B2-1 把拦截收进工厂单点，本模块不自养
 * 抑制簿记；同 sid 分区被重新 init 后出列，删除后同 id 重建不丢写）。
 *
 * 切走 session 后旧 sid 订阅释放（refCount--），其分区停更、切回时由拉取路径兜底刷新
 *（C6：广播只做增量刷新，拉取是唯一真相入口）。
 */
import { computed, onScopeDispose, reactive, watch } from 'vue'
import type { ComputedRef, Ref } from 'vue'
import * as events from '@taiji/core/transport/api'
import { getState } from '@taiji/core/transport/ws-client'
import { createInflightDedup } from '@taiji/core/foundation/create-inflight-dedup'
import { sanitizeLogValue } from '@taiji/shared'
import { useSessionScopedState } from '@/composables/useSessionScopedState'
import * as backgroundTaskApi from '@taiji/core/transport/api/domains/background-task'
import type { BackgroundTaskEntry } from '@/lib/background-task-bucket'

/** 广播消息 type（shared protocol.ts SSOT；Server→Client 冒号 camelCase）。 */
const UPDATED_TYPE = 'backgroundTask:updated'
/** 输出增长提示帧（realtime-file-refresh E13；只提示不携带内容，消费方 re-tail output）。 */
const OUTPUT_CHANGED_TYPE = 'backgroundTask:outputChanged'

/**
 * 后台任务帧边沿事件（面板 re-tail / 计时重算的触发源）：
 * - updated：registry 变更（spawn / exit / kill 边沿；exit 边沿的权威信号，到达也 re-tail）
 * - outputChanged：被订阅任务的输出写入提示（只带 taskId）
 */
export type BackgroundTaskFrameEdge =
  | { kind: 'updated' }
  | { kind: 'outputChanged'; taskId: string }

/** per-session 分区形态。 */
interface BackgroundTasksPartition {
  /** registry 全量派生视图（list reply / 广播 payload 原样，不做二次加工）。 */
  tasks: BackgroundTaskEntry[]
  /** 是否成功拉到过一次 list reply（空表也算）——区分「从未拉取」与「拉到空表」。 */
  loaded: boolean
  /** 该拍 registry 解析失败（runtime 安全降级空表；协议 corrupted 字段，缺省按 false 前向兼容，S7）。 */
  corrupted: boolean
  /** 最近一次 list RPC 失败（断连提示条条件之一，S6；成功拍翻回 false）。 */
  fetchFailed: boolean
}

function createPartition(): BackgroundTasksPartition {
  return reactive({ tasks: [] as BackgroundTaskEntry[], loaded: false, corrupted: false, fetchFailed: false })
}

// ── 模块级 refCount 广播订阅（AGENTS 规则 2：同 sid 多实例共享单条物理订阅）──

type BroadcastListener = (sid: string, tasks: BackgroundTaskEntry[], corrupted: boolean) => void

/** 各实例注册的分区写入 listener（物理 handler 分发时遍历；各实例写各自的分区 Map，幂等）。 */
// @data-owner #25
const broadcastListeners = new Set<BroadcastListener>()

/** 帧边沿 listener（updated / outputChanged，同一物理订阅分发；面板 re-tail 与计时重算的触发源）。 */
// @data-owner #25
const frameEdgeListeners = new Set<(sid: string, edge: BackgroundTaskFrameEdge) => void>()

/**
 * outputWatch 订阅的 renderer 侧 refCount 记账（key = `${sid}\0${taskId}`）：
 * 首个订阅发 backgroundTask.outputWatch RPC，归零发 backgroundTask.outputUnwatch；
 * 同 key 多实例（split mode 双 pane）合并为一次物理订阅。
 */
// @data-owner #25
const outputWatchCounts = new Map<string, { sid: string; taskId: string; count: number }>()

/** 重连重放的在途 Promise（模块级单次：多实例同 flush 复用一次重放；settle 即清）。 */
// @data-owner #25
let replayInFlight: Promise<void> | null = null

function outputWatchKey(sid: string, taskId: string): string {
  return `${sid}\u0000${taskId}`
}

/** per-sid 物理订阅表：sid → { count: 实例引用数, unsub: 退订函数 }。 */
// @data-owner #25
const sidSubscriptions = new Map<string, { count: number; unsub: () => void }>()

function acquireBroadcastSubscription(sid: string): void {
  const existing = sidSubscriptions.get(sid)
  if (existing) {
    existing.count += 1
    return
  }
  // 物理 handler 闭包捕获注册时 sid（capturedSid）：watch flush:pre 异步退订窗口内该 sid
  // 的迟到广播仍带旧 sid 进来，实例 listener 拿 capturedSid 调 updateFor 写旧 sid 分区，
  // 不污染新 sid 分区（M1 竞态结构性消除，ADR-0049）。
  const unsub = events.on(sid, (msg) => {
    if (msg.type === UPDATED_TYPE) {
      // session 通道 handler 无泛型收窄（events.ts 宽 MessageHandler）；payload 形状由
      // shared protocol.ts ServerMessageMap 契约化，运行时仅检查 tasks 数组（坏形状跳过本拍，
      // 下拍广播/拉取自愈）。corrupted 缺省按 false（协议字段前向兼容，S7）。
      const payload = msg.payload as { tasks?: unknown; corrupted?: unknown }
      if (!Array.isArray(payload.tasks)) return
      const corrupted = payload.corrupted === true
      for (const listener of broadcastListeners) {
        listener(sid, payload.tasks as BackgroundTaskEntry[], corrupted)
      }
      for (const listener of frameEdgeListeners) listener(sid, { kind: 'updated' })
      return
    }
    if (msg.type === OUTPUT_CHANGED_TYPE) {
      // 提示帧只带 sessionId + taskId（不带内容——拉为主 ADR-0097）：坏形状丢弃本帧
      const payload = msg.payload as { taskId?: unknown }
      if (typeof payload.taskId !== 'string' || payload.taskId === '') return
      for (const listener of frameEdgeListeners) listener(sid, { kind: 'outputChanged', taskId: payload.taskId })
    }
  })
  sidSubscriptions.set(sid, { count: 1, unsub })
}

function releaseBroadcastSubscription(sid: string): void {
  const existing = sidSubscriptions.get(sid)
  if (!existing) return
  existing.count -= 1
  if (existing.count <= 0) {
    existing.unsub()
    sidSubscriptions.delete(sid)
  }
}

// ── 模块级拉取 in-flight 去重（同 sid 并发 refresh/恢复路径复用同一 Promise）──
//
// 「同 key 复用 / settle 即清 / 引用比对防误删」生命周期收编于 createInflightDedup
// （D9 共享原语，state-truth-sync §3.3）；本模块保留快照消费形态（各实例消费
// ListReplySnapshot 写各自分区）。

// @data-owner #25
const listFetchDedup = createInflightDedup<ListReplySnapshot | null>()

/** 单次 list RPC 的解析结果快照（RPC 结果与分区写入解耦：in-flight 去重共享同一 RPC，
 *  各实例消费快照写各自分区——旧形态共享 void Promise 会让复用者的分区永不更新）。 */
interface ListReplySnapshot {
  tasks: BackgroundTaskEntry[]
  corrupted: boolean
}

/**
 * list reply 形状收窄：生产路径为 api domain 透传的全形对象（backgroundTask.tasks payload：
 * { sessionId, tasks, corrupted? }，corrupted 语义见协议 SSOT）。返回 null = 契约外形状——
 * 按失败拍处理（fetchInto 置 fetchFailed=true 并保留分区缓存，不空表降级不清缓存，
 * 外部格式不信任防线）。
 */
function parseListReply(raw: unknown): ListReplySnapshot | null {
  if (typeof raw === 'object' && raw !== null && Array.isArray((raw as { tasks?: unknown }).tasks)) {
    const reply = raw as { tasks: BackgroundTaskEntry[]; corrupted?: unknown }
    return { tasks: reply.tasks, corrupted: reply.corrupted === true }
  }
  return null
}

/** 测试隔离钩子：清空全部模块级簿记（用例间残留防污染）。生产代码禁止调用。 */
export function __resetBackgroundTasksForTest(): void {
  for (const { unsub } of sidSubscriptions.values()) unsub()
  sidSubscriptions.clear()
  broadcastListeners.clear()
  frameEdgeListeners.clear()
  outputWatchCounts.clear()
  listFetchDedup.clear()
  replayInFlight = null
}

// ── 输出观测订阅记账（realtime-file-refresh E12；renderer 侧 refCount）──

function acquireOutputWatch(sid: string, taskId: string): void {
  const key = outputWatchKey(sid, taskId)
  const existing = outputWatchCounts.get(key)
  if (existing) {
    existing.count += 1
    return
  }
  const entry = { sid, taskId, count: 1 }
  outputWatchCounts.set(key, entry)
  void backgroundTaskApi.outputWatch(sid, taskId)
    .then((reply) => {
      // reply watching=false（条目不存在 / 已终态 / 输出文件不可挂载）：runtime 未建立订阅。
      // 清本地记账（不保留 phantom count，否则面板后续边沿不再重试、输出尾部静默停跟），
      // warn 一次压平参数留痕（仅当仍是自己——期间可能已 release / 重建）；下一次 acquire 可为重试边沿。
      if (reply.watching === true) return
      if (outputWatchCounts.get(key) !== entry) return
      outputWatchCounts.delete(key)
      console.warn(
        '[background-tasks] outputWatch declined (watching=false)',
        sanitizeLogValue(sid),
        sanitizeLogValue(taskId),
      )
    })
    .catch((err: unknown) => {
      // [prune-adversarial wave2 P1-2] 失败排空：订阅 RPC reject 时删掉本条（仅当仍是自己——
      // 期间可能已 release / 重建新条目），下次 acquire 重新发 outputWatch 而非只 count++；
      // 排空后对应 release 无条目可减，不发多余 outputUnwatch（release 平衡）。
      if (outputWatchCounts.get(key) === entry) outputWatchCounts.delete(key)
      // 降级策略（best-effort）：订阅是性能提示通道（ADR-0097），失败只留诊断日志，
      // 不影响拉取为主的内容新鲜度。
      console.debug('[background-tasks] outputWatch failed', sanitizeLogValue(sid), sanitizeLogValue(taskId), err)
    })
}

function releaseOutputWatch(sid: string, taskId: string): void {
  const key = outputWatchKey(sid, taskId)
  const existing = outputWatchCounts.get(key)
  if (!existing) return
  existing.count -= 1
  if (existing.count > 0) return
  outputWatchCounts.delete(key)
  void backgroundTaskApi.outputUnwatch(sid, taskId).catch((err: unknown) => {
    // 降级策略（best-effort）：退订失败仅留诊断日志；runtime 侧另有任务终态 / session 删除
    // 自动清理兜底，不阻塞本地 refCount 归零。
    console.debug('[background-tasks] outputUnwatch failed', sanitizeLogValue(sid), sanitizeLogValue(taskId), err)
  })
}

/**
 * 重连边沿重放订阅（事件边沿，无定时器）：先发一次 outputUnwatch 清掉同进程残留的旧订阅
 * 计数（同 runtime 重连时旧订阅表仍在），再发 outputWatch 重建——成对 net 归零，不漂移。
 * 模块级 in-flight 单次：≥2 个 composable 实例（BackgroundTaskDetailPanel / useTrayCounts）
 * 同一 flush 内各自收到 connected 边沿时复用同一 Promise，只重放一次——否则同 key 发 2 次
 * unwatch + 2 次 watch，runtime refCount 比 renderer 多 (N−1)，面板卸载一次后 watcher 仍活
 * （订阅者归零不关闭）。
 */
async function replayOutputWatchesOnce(): Promise<void> {
  for (const [key, entry] of [...outputWatchCounts.entries()]) {
    try {
      await backgroundTaskApi.outputUnwatch(entry.sid, entry.taskId)
      // await 窗口内订阅已释放或重建（退订后重新订阅的新条目会自行发 outputWatch）→ 不重建
      if (outputWatchCounts.get(key) !== entry) continue
      await backgroundTaskApi.outputWatch(entry.sid, entry.taskId)
    } catch (err) {
      // 降级策略（best-effort）：重连重放失败只留诊断日志；下一个输出帧 / 用户动作仍可收敛，
      // 不阻断其他订阅项的重放。
      console.debug('[background-tasks] outputWatch replay failed', sanitizeLogValue(entry.sid), sanitizeLogValue(entry.taskId), err)
    }
  }
}

function replayOutputWatches(): Promise<void> {
  if (replayInFlight) return replayInFlight
  const inFlight = replayOutputWatchesOnce().finally(() => {
    if (replayInFlight === inFlight) replayInFlight = null
  })
  replayInFlight = inFlight
  return inFlight
}

export interface UseBackgroundTasksReturn {
  /** 当前 sid 的分区（computed 按 sidRef 惰性查分区；null sid 返回临时默认实例不写 Map）。 */
  current: ComputedRef<BackgroundTasksPartition>
  /**
   * 手动重新拉取（C6：打开 plugin tab / WS 重连等场景由消费层触发）。省略参数时拉当前 sid。
   * 同 sid 在途拉取复用同一 Promise（去重）；失败保留分区缓存不降级（resolve 不 reject，
   * 调用方无需 try-catch）。
   */
  refresh: (targetSid?: string) => Promise<void>
  /**
   * 订阅帧边沿（updated / outputChanged；经同一 per-sid 物理订阅分发，规则 2）。
   * 注销随本 composable 所在 scope 销毁自动完成（无需消费方手动调）。
   */
  onFrameEdge: (handler: (sid: string, edge: BackgroundTaskFrameEdge) => void) => void
  /** 获取某任务输出观测订阅（renderer 侧 refCount；首个订阅发 outputWatch RPC）。 */
  acquireOutputWatch: (sid: string, taskId: string) => void
  /** 释放某任务输出观测订阅（归零发 outputUnwatch RPC）。 */
  releaseOutputWatch: (sid: string, taskId: string) => void
}

/**
 * 后台命令状态根。必须在组件 setup 同步调用（内部 watch/onScopeDispose 依赖实例上下文）。
 *
 * @param sessionIdRef 焦点 session id（string | null | undefined；undefined 归一为 null）
 */
export function useBackgroundTasks(sessionIdRef: Ref<string | null | undefined>): UseBackgroundTasksReturn {
  // null 归一：useSessionScopedState 契约要求 Ref<string|null>（null=无活跃 session）
  const normalizedSid = computed(() => sessionIdRef.value ?? null)

  const scoped = useSessionScopedState<BackgroundTasksPartition>(normalizedSid, createPartition)

  /** 快照写入分区的统一应用（广播/拉取两路同型，S7 sticky 语义唯一实现点）：
   *  corrupted 按来源拍判定置位，但**不按最后拍严格清位**——runtime 实测时序：损坏检测拍
   *  （.corrupt rename）后下一拍 stat=undefined 属真实文件消失，会自然发出一条 corrupted:false
   *  空表广播（D1 空表重建既有语义、单广播源判定内）——若该拍清位，错误条会在损坏后一拍闪断。
   *  故 corrupted 置位后由「恢复条目拍」（tasks 非空，extension 自愈空表重建/新任务出现）清位。 */
  function applySnapshot(p: BackgroundTasksPartition, tasks: BackgroundTaskEntry[], corrupted: boolean): void {
    p.tasks = tasks
    p.loaded = true
    if (corrupted) p.corrupted = true
    else if (tasks.length > 0) p.corrupted = false
  }

  /** 实例分区写入 listener：写「消息所属 sid」（capturedSid）分区，非当前视图 sid 也合法
   *  （分区写入与视图无关；视图显示由 current 按 sidRef 派生）。已删 sid 的迟到广播由
   *  工厂 deletedSids 拦截（updateFor no-op）。 */
  const listener: BroadcastListener = (sid, tasks, corrupted) => {
    scoped.updateFor(sid, (p) => applySnapshot(p, tasks, corrupted))
  }
  broadcastListeners.add(listener)

  /**
   * 发起/复用同 sid 的 list RPC（模块级去重：并发复用同一 RPC Promise，list 只发一次）；
   * 复用者与发起者**各自**消费快照写各自分区（分区 per-instance，共享 void Promise 会让
   * 复用者分区永不更新）。RPC 失败统一在上游 catch 成 null（debug 单次），各实例据 null
   * 置分区 fetchFailed（保留缓存不降级，S6 断连提示条条件之一），调用方无需 try-catch。
   * settle 即清（下次切入重新拉取）+ 引用比对防误删由 factory 内建。
   * 回滚窗口说明：RPC 往返期间若更新的广播先落地，较旧的 reply 会短暂覆盖（list reply
   * 是当下 registry 全量快照，后到写赢）；下一拍广播 / 下次切入重新拉取自愈，不做 recency 对账。
   */
  function requestSharedList(sid: string): Promise<ListReplySnapshot | null> {
    return listFetchDedup.run(sid, () =>
      backgroundTaskApi
        .list(sid)
        .then((raw): ListReplySnapshot | null => parseListReply(raw))
        .catch((err: unknown) => {
          // debug 级：可重试瞬态 + transport/pending 层已记错误，避免断连期刷屏（§3.1 断连路径）。
          console.debug('[background-tasks] list failed, keep cached partition', sanitizeLogValue(sid), err)
          return null
        }),
    ).promise
  }

  function fetchInto(sid: string): Promise<void> {
    return requestSharedList(sid).then((reply) => {
      // 已删 sid 的迟到 resolve 由工厂 deletedSids 拦截（updateFor no-op，D-B2-1）
      scoped.updateFor(sid, (p) => {
        if (reply) {
          applySnapshot(p, reply.tasks, reply.corrupted)
          p.fetchFailed = false
        } else {
          p.fetchFailed = true
        }
      })
    })
  }

  async function refresh(targetSid?: string): Promise<void> {
    const sid = targetSid ?? normalizedSid.value
    if (!sid) return
    await fetchInto(sid)
  }

  // 订阅编排：sid 变化先释放旧订阅（refCount--）再获取新订阅（refCount++）。
  // watch 默认 flush:'pre'——切换后旧 sid 的迟到广播在退订前仍经 capturedSid 写旧分区。
  watch(normalizedSid, (sid, oldSid) => {
    if (oldSid) releaseBroadcastSubscription(oldSid)
    if (sid) acquireBroadcastSubscription(sid)
  }, { immediate: true })

  // 拉取路径（C6）：每次进入 sid 视图无条件重新拉取（immediate 覆盖首次挂载；切走期间广播已退订，
  // 分区缓存可能过期，不能依赖缓存不拉——对齐 useContextUsage D3 恢复路径语义）。
  watch(normalizedSid, (sid) => {
    if (sid) void fetchInto(sid)
  }, { immediate: true })

  // 重连恢复路径（S6）：runtime 重启/WS 断连后 ring 为空（重放无补偿），列表停留旧缓存——
  // connected 边沿重新拉取当前焦点 sid。每实例各自 watch 并写各自分区（badge 常驻实例 + 列表
  // 视图实例同 sid 时 RPC 经 requestSharedList 去重收敛为一次）；不 immediate（挂载期由
  // 拉取路径覆盖，仅响应断→连边沿）。输出观测订阅同一边沿重放（E12：事件边沿，无定时器）。
  watch(getState(), (s) => {
    if (s === 'connected') {
      void refresh()
      void replayOutputWatches()
    }
  })

  // 帧边沿 listener 注册（实例级持有，scope 销毁时从模块集移除）
  const localEdgeListeners = new Set<(sid: string, edge: BackgroundTaskFrameEdge) => void>()
  function onFrameEdge(handler: (sid: string, edge: BackgroundTaskFrameEdge) => void): void {
    localEdgeListeners.add(handler)
    frameEdgeListeners.add(handler)
  }

  // cleanup 编排：session 销毁（useSidebar.deleteSession → triggerSessionCleanups）时的
  // 分区删除与僵尸写回拦截（deletedSids）均由 useSessionScopedState 自动注册承载
  //（D-B2-1），本模块无自有簿记需登记。
  onScopeDispose(() => {
    broadcastListeners.delete(listener)
    for (const handler of localEdgeListeners) frameEdgeListeners.delete(handler)
    localEdgeListeners.clear()
    // 释放本实例持有的订阅引用（watch 维护的 acquire/release 在卸载后不再触发，此处按
    // 卸载时刻的 sid 补一次 release；旧 sid 已在切换时释放过）
    const sid = normalizedSid.value
    if (sid) releaseBroadcastSubscription(sid)
  })

  return {
    current: scoped.current,
    refresh,
    onFrameEdge,
    acquireOutputWatch,
    releaseOutputWatch,
  }
}
