/**
 * WorkflowNext store —— workflow 域重做（next）的 renderer 读面 store（B5 G5-4）。
 *
 * 设计锚点（docs/architecture/workflow-domain-redesign.md §8.2 / §11 renderer 行）：
 * - 视图模型容器零派生（C-data-03）：WorkflowRunView 的 resumable / ops / ownerAlive /
 *   elapsed / terminal / usageTotal 全部是 runtime 投影算好的视图字段，本 store 只整表
 *   存取，不重算任何一个派生字段；组件按 `view.ops.*.allowed` 渲染按钮（§11）。
 * - 事件只失效（C-data-04）：workflowNext delta topic 帧（G5-3 冻结形状
 *   `{sessionId, runId, seq, event}`）到达只触发重取（拉 RPC 重建分区），帧内容
 *   （event payload）不进 store——消费面类型刻意不含 event 字段，结构性禁止直写。
 * - per-session Map 分区（ADR-0049）：useSessionScopedState 工厂 + updateFor 显式 sid
 *   写（帧 handler 侧由接线层捕获帧内 sessionId 直调 onWorkflowNextFrame，写路径
 *   恒 updateFor，切 sid 竞态结构性消除）；cleanup 挂 triggerSessionCleanups（工厂
 *   setup 自动注册 + 本 store 的拉取收敛簿记同批清理）。
 *
 * 控制面（四操作统一走 session.workflowAction 语义）：stop / resume 走 core api 直接
 * 调用形态；discard / setModel 的宿主薄命令形态（taiji.workflowDiscard /
 * taiji.workflowSetModel，冻结契约供 G5-2 托盘引用）注册在
 * composables/shell/host-thin-commands.ts，两者共用本文件的 sendWorkflowNextAction
 * 单源 seam——托盘形态经 executeHostThinCommand（toast 回执），overlay 形态经 store
 * runAction（inline 错误呈现），同一 wire 契约不双源。
 *
 * G5-3 依赖：session.workflowNextList / workflowAction 动词扩展（WorkflowActionVerb）/
 * model 参数已由 G5-3 同批落盘（protocol.ts + core api session.ts + mock），本文件
 * 直调 core api 门面；wire 契约单源 = @taiji/shared（WorkflowNextListReply /
 * WorkflowRunView / workflowNext:event 帧），测试层 mock '@/api' 门面。
 */
import { computed, getCurrentScope, onScopeDispose, reactive, ref } from 'vue'
import type { ComputedRef } from 'vue'
import { defineStore } from 'pinia'
import type {
  ModelSelection,
  WorkflowRunAction,
  WorkflowRunView,
} from '@taiji/shared/workflow-next'
import { createInflightDedup } from '@taiji/core/foundation/create-inflight-dedup'
import { registerSessionCleanup, useSessionScopedState } from '@/composables/useSessionScopedState'
import { session as sessionApi } from '@/api'

// ── 控制面传输单源（G5-3 已落盘，core api 直调）─────────────────────────────────

/**
 * 控制面变更的传输单源（store runAction 与宿主薄命令共用；本函数只发 RPC 不触 store
 * 侧刷新——刷新由 store runAction 在 finally 承接（成功/失败均重取真值），托盘形态的
 * 刷新由既有 workflowNext 帧驱动）。失败按原样 reject（调用方各自呈现：托盘 = 失败 toast，
 * overlay = inline 错误）。
 */
export function sendWorkflowNextAction(
  sessionId: string,
  action: WorkflowRunAction,
  runId: string,
  model?: ModelSelection,
): Promise<void> {
  return sessionApi.workflowAction(sessionId, action, runId, model)
}

// ── 帧形状（消费面窄型）───────────────────────────────────────────────────────

/**
 * `workflowNext:event` 增量帧（G5-3 落盘：ServerMessageMap['workflowNext:event'] =
 * {sessionId, runId, seq, event}）的 renderer 消费面形状（去掉 event）：帧内容只用于
 * 定位失效目标 session，event payload 刻意不进本类型（C-data-04 结构性禁止帧直写
 * store；重取 = 唯一数据通道）。
 */
export interface WorkflowNextFrame { // oe-exempt:20261222:framework:G5-3 冻结帧的消费面窄型（单实现=事件接线层）
  sessionId: string
  runId: string
  seq: number
}

// ── per-session 分区 ──────────────────────────────────────────────────────────

/**
 * 单 session 分区（useSessionScopedState 容器契约：必须 reactive 容器）。runs 与 byRun
 * 同源于同一次 workflowNextList reply，refresh 写路径一次重建两者——byRun 是写时索引
 * （详情页 O(1) 定位 run 视图），不是独立数据源也不是读时派生（零派生纪律的边界：
 * 写时一次性物化，此后只读）。
 */
export interface WorkflowNextSessionPartition { // oe-exempt:20261222:framework:ADR-0049 分区容器契约（useSessionScopedState 泛型参数，单实现常态）
  /** 该 session 的 run 视图全量（runtime 投影原样整表，零字段重算）。 */
  runs: WorkflowRunView[]
  /** runId → 视图索引（写时物化，同 reply 单源；详情页读）。 */
  byRun: Map<string, WorkflowRunView>
  /** 拉取在途（首拉/重取窗口的骨架态判定输入）。 */
  loading: boolean
  /** 拉取失败显式留痕（null = 无错；失败保留旧分区数据不清空）。 */
  loadError: string | null
  /** 至少一次拉取成功（empty 态 vs 尚未加载态的判别输入）。 */
  loaded: boolean
}

function createPartition(): WorkflowNextSessionPartition {
  return reactive({
    runs: [] as WorkflowRunView[],
    byRun: new Map<string, WorkflowRunView>(),
    loading: false,
    loadError: null as string | null,
    loaded: false,
  })
}

/** 空 runs 常量（computed 读缺省返回同一引用，避免每次求值新建数组）。 */
const EMPTY_RUNS: readonly WorkflowRunView[] = []

/** envelope 错误消息提取（request 层 reject 的 Error；message 已含恢复指引文案）。 */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * workflow-next 读面 store（pinia setup store；实例单例 = 分区表与帧入口单点，
 * 后续 B6 接线层调 onWorkflowNextFrame 无需重复订阅保护）。
 */
export const useWorkflowNextStore = defineStore('workflowNext', () => {
  // ── 分区表（ADR-0049 useSessionScopedState 工厂；sid=null——本 store 全部按显式 sid 读写）──
  const scoped = useSessionScopedState<WorkflowNextSessionPartition>(
    ref<string | null>(null),
    createPartition,
  )

  /**
   * 分区表响应式失效锚（canvas.ts 同款）：工厂分区 Map 非响应式，cleanup（会话删除编排）
   * 与分区新建（首拉）两个边沿都需失效信号，按 sid 建立的 computed 才会重算。读路径读
   * epoch 建立依赖；写路径由工厂 updateFor 的已删拦截（deletedSids）保证不复活已删分区。
   *
   * 为何新建边沿也要 bump：读路径走 peekFor（不建分区、不持分区依赖）——分区创建前
   * 求值过的 computed 只依赖 epoch，新分区对象上的 reactive 写入不在它的依赖集里，
   * 不 bump 就会永久缓存空 partition 结果。
   */
  const partitionEpoch = ref(0)
  registerSessionCleanup(() => {
    partitionEpoch.value += 1
  })

  // ── 拉取收敛簿记（非响应式）───────────────────────────────────────────────

  /**
   * per-session 拉取去重 + trailing 补拉（C-data-18 共享原语，禁手写同构；useArchiveView
   * 同款 trailing 模式）。帧密集到达时在途刷新复用旧 promise 会拿到旧快照，trailing 在
   * settle 后自动补拉一轮收敛到最新——起步竞态 / 终态吞没由该语义构造性覆盖。
   */
  const refreshDedup = createInflightDedup<void>({ trailing: true })

  // 簿记清理三点：会话删除（精确释放，防已删 session 的幻影补拉）/ 实例回收（W15 防御，
  // 对齐旧 workflow store 的 onScopeDispose 先例）。
  registerSessionCleanup((sid) => {
    refreshDedup.delete(sid)
  })
  if (getCurrentScope()) {
    onScopeDispose(() => {
      refreshDedup.clear()
    })
  }

  // ── 分区读 ────────────────────────────────────────────────────────────────

  /**
   * 读分区（只读零副作用：不存在返回 null——调用方按无数据处理）。
   *
   * 必须走 peekFor（只读原语）：updateFor 是写语义，对未拉取过的 sid 会惰性 init 并写入
   * Map——读路径（runsOf / runViewOf / isLoadingOf / loadErrorOf / isLoadedOf）拿它取分区
   * 会为每个被读过的 sid 永久物化一个空分区，且返回值恒为分区对象而非 null。
   */
  function partitionOf(sessionId: string): WorkflowNextSessionPartition | null {
    void partitionEpoch.value
    if (!sessionId) return null
    return scoped.peekFor(sessionId)
  }

  /** 指定 session 的 run 视图列表（响应式视图；组件 computed 订阅）。 */
  function runsOf(sessionId: string): ComputedRef<readonly WorkflowRunView[]> {
    return computed(() => partitionOf(sessionId)?.runs ?? EMPTY_RUNS)
  }

  /** 指定 run 的视图（byRun 写时索引读；响应式）。 */
  function runViewOf(
    sessionId: string,
    runId: string,
  ): ComputedRef<WorkflowRunView | null> {
    return computed(() => partitionOf(sessionId)?.byRun.get(runId) ?? null)
  }

  /** 拉取在途（响应式）。 */
  function isLoadingOf(sessionId: string): ComputedRef<boolean> {
    return computed(() => partitionOf(sessionId)?.loading ?? false)
  }

  /** 拉取失败留痕（响应式；null = 无错）。 */
  function loadErrorOf(sessionId: string): ComputedRef<string | null> {
    return computed(() => partitionOf(sessionId)?.loadError ?? null)
  }

  /** 至少一次拉取成功（响应式；empty 与未加载的判别输入）。 */
  function isLoadedOf(sessionId: string): ComputedRef<boolean> {
    return computed(() => partitionOf(sessionId)?.loaded ?? false)
  }

  // ── 分区写（唯一入口 = refresh 拉取；帧与操作都不直写，C-data-03/04）────────

  /** 拉取执行体（refreshDedup 收敛壳内调用；失败写 loadError 分区、保留旧数据）。 */
  async function performRefresh(sessionId: string): Promise<void> {
    // 写路径（显式 sid）：首拉建分区并置 loading（读路径只读，不物化分区）
    // 新建分区前 bump 失效锚（同步先于 updateFor，重算时分区已存在并进入依赖集）
    if (!scoped.hasPartition(sessionId)) {
      partitionEpoch.value += 1
    }
    scoped.updateFor(sessionId, (p) => {
      p.loading = true
    })
    try {
      const reply = await sessionApi.workflowNextList(sessionId)
      if (scoped.isDeleted(sessionId)) return
      scoped.updateFor(sessionId, (p) => {
        p.runs = reply.runs
        p.byRun = new Map(reply.runs.map((run) => [run.runId, run]))
        p.loadError = null
        p.loading = false
        p.loaded = true
      })
    } catch (e) {
      console.error('[workflow-next-store] workflowNextList failed:', e)
      // 失败不覆盖分区数据（保留旧值），设 loadError 显式留痕（ADR-0122 ⑧ 失败显式上报）
      if (scoped.isDeleted(sessionId)) return
      scoped.updateFor(sessionId, (p) => {
        p.loadError = errorText(e)
        p.loading = false
      })
    }
  }

  /**
   * 拉取指定 session 的 run 视图全量（唯一分区写入口）。在途合并 + trailing 补拉由
   * refreshDedup 承载；复用者拿到首轮 promise（不等补拉轮），最终一致由补拉收敛。
   */
  function refresh(sessionId: string): Promise<void> {
    if (!sessionId) return Promise.resolve()
    const { promise } = refreshDedup.run(sessionId, () => performRefresh(sessionId))
    return promise
  }

  // ── 分区清理（btw 线终结等直接清理路径；删会话主路径经 registerSessionCleanup 自注册）─

  /**
   * 释放指定 session 的分区与拉取收敛簿记（幂等）。
   *
   * 会话删除主路径：useSessionScopedState 工厂自注册 cleanup + 上方 registerSessionCleanup，
   * 由 useSession.deleteSession 末端的 triggerSessionCleanups 统一收口（useSidebar.clearWorkflow
   * 不再手动调）。btw 线终结（useBtwTabData.disposeBtwLinePartitions）不经 session 删除编排，
   * 故提供本显式入口，与自注册 cleanup 同语义（分区删除 + 迟到写拦截 + 在途簿记释放）。
   */
  function clearSession(sessionId: string): void {
    if (!sessionId) return
    scoped.cleanup(sessionId)
    refreshDedup.delete(sessionId)
    partitionEpoch.value += 1
  }

  // ── 控制面 action ─────────────────────────────────────────────────────────

  /**
   * 变更操作（stop/discard/resume/setModel 四动词；setModel 携带 model）：传输走
   * sendWorkflowNextAction 单源（与宿主薄命令同 wire 契约），成功/失败均在 finally
   * 触发该 session 全量重取（不 await：动作回执/toast/loading 复位不绑定在另一次 list
   * RPC 上；事件帧可能滞后于 reply，重取即真值）。refresh 内部自 catch 写 loadError
   * 从不 reject，动作本身的成败原样透传给调用方。
   */
  async function runAction(
    sessionId: string,
    action: WorkflowRunAction,
    runId: string,
    model?: ModelSelection,
  ): Promise<void> {
    try {
      await sendWorkflowNextAction(sessionId, action, runId, model)
    } finally {
      void refresh(sessionId)
    }
  }

  // ── 帧失效入口（C-data-04）────────────────────────────────────────────────

  /**
   * workflowNext delta 帧失效入口（B6 接线层消费：帧到达 → 显式 sid 重取；帧内容
   * 不落 store）。帧归属 session 与当前焦点无关——按帧内 sessionId 精确重取（M1 安全：
   * 写路径在 performRefresh 内恒 updateFor(帧 sid)）。
   */
  function onWorkflowNextFrame(frame: WorkflowNextFrame): void {
    if (!frame.sessionId) return
    void refresh(frame.sessionId)
  }

  return {
    // 响应式读
    runsOf,
    runViewOf,
    isLoadingOf,
    loadErrorOf,
    isLoadedOf,
    // actions
    refresh,
    clearSession,
    runAction,
    onWorkflowNextFrame,
  }
})
