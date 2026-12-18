/**
 * useGitStatus —— cwd 的 git 状态数据层（panel/spec.md git 进抽屉后唯一数据源）。
 *
 * 架构定位：原 GitZone.vue（底部 zone ⑤）内联的数据逻辑下沉为此 composable。
 * git 全量状态 UI 现位于 SideDrawer git tab（GitPanel.vue），PanelHeader 右侧
 * git 图标按钮承载入口 + 脏状态点。两处需共享同一份数据（抽屉内 stage 后 header
 * 点须同步更新），故由 Panel.vue 持有唯一实例，经 provide/inject（GIT_STATUS_KEY）
 * 共享给 GitPanel——避免双实例的 stale 隐患（stage/unstage 仅刷新自己实例）。
 *
 * 数据源：api git.status（real 走 transport，mock 走 fixture）。
 * 刷新时机（realtime-file-refresh gitpanel 枝 E10 / E11 / E16 / F7）：
 * - 进入 session（watch sid 立即）+ message.complete（agent_end 既有确定性信号）+
 *   `file:changed` 帧（runtime CwdWatcher 的 OS fs 事件，含 `.git` 内非 `*.lock` 路径——外部
 *   git add 只写 `.git/index` 也能反映到变更集）+ stage/unstage/commit 操作收尾。
 * - 全部经模块级尾随重拉队列（createInflightDedup({ trailing: true })）：1 跑 + 1 排、零 timer；
 *   在途期间到达的失效合并为一次尾随补拉（不丢失）。
 * - 写操作（stage/unstage/commit）在途期间到达的失效登记延后（不发起竞争 status 请求，不丢弃）；
 *   操作成功时该 sid 的登记由操作收尾重拉本身满足（读操作完成后的磁盘真值，含在途期间的外部改动）；
 *   收尾重拉在途期间到达的新失效再由队列补拉一次（B 通道计数 = 操作收尾 + ≤ 1）。
 * - 成功回执同步回写树行角标（fileTreeStore.setGitOverlay）——E11 退役 useFileChangeInvalidation
 *   的 300ms debounce 后，git 面板与树角标的 overlay 刷新并入同一入口。
 * - 非 git 仓库（isRepo=false 且无 reason）→ 调用方据此自隐藏（空态）；曾为仓库的 cwd 丢 `.git` →
 *   runtime 回 gitUnavailableReason（not_a_repo）→ GitPanel 显示 git-unavailable 错误态，树角标
 *   保持旧值并 warn（G5）。
 *
 * 四态派生（优先级 conflict > dirty > staged > clean）与原 GitZone 一致。
 *
 * 订阅收尾（R2）：message.complete / file:changed 订阅经 useSessionEvents（与 SideDrawer/
 * CommandPopover/ContextCapacityCard 同收尾），不再直接 import @/api/events。依赖方向：shared
 * 类型 + api(git) + useSessionEvents + fileTreeStore（overlay 角标回写）+ core
 * createInflightDedup。与 useChat/useSidebar 同属 features 层。
 *
 * per-session 状态隔离（ADR-0049）：result/commitMsg/error 三个 per-session 状态
 * 收进 useSessionScopedState 分区。切 session 时分区天然隔离（新 sid 读到 init 默认值），
 * 不再依赖 watch 手动清空（watch 清理派反模式）。pending / 写操作在途也按 sessionId 分区
 * （A 的在途操作不得锁住 B 的面板按钮与 refresh 拉取；每个 sid 独立单飞）。
 */
import { computed, watch, inject, provide, reactive, getCurrentScope, onScopeDispose, type InjectionKey, type Ref, type ComputedRef } from 'vue'
import { createInflightDedup } from '@taiji/core/foundation/create-inflight-dedup'
import { git as gitApi } from '@/api'
import { useSessionEvents } from '@/composables/features/chat/useSessionEvents'
import { useSessionScopedState } from '@/composables/useSessionScopedState'
import { useFileTreeStore } from '@/stores/fileTree'
import { refreshVisibleFaces, registerVisibleFace } from './refresh-visible-faces'
import { sanitizeLogValue } from '@taiji/shared'
import type { GitStatusResult } from '@taiji/shared'

/** git 四态（优先级 conflict > dirty > staged > clean） */
export type GitState = 'conflict' | 'dirty' | 'staged' | 'clean'

/** header 脏状态点所需的精简指示（hasRepo=false 时整块不渲染） */
export interface GitIndicator {
  hasRepo: boolean
  hasChanges: boolean
  dirty: boolean
  conflict: boolean
}

/**
 * commit 操作结果：committed = runtime 回执成功；headHash = 回执直传的 HEAD 短 hash
 * （7 位，runtime 产生处直传，C-data-03；回执未带时 null，toast 降级无 hash 文案）。
 */
export interface GitCommitResult {
  committed: boolean
  headHash: string | null
}

/** useGitStatus 返回形状 —— 供 InjectionKey 类型锁定 */
export interface UseGitStatusReturn {
  result: Ref<GitStatusResult | null>
  state: ComputedRef<GitState>
  indicator: ComputedRef<GitIndicator>
  pending: ComputedRef<boolean>
  error: Ref<string>
  commitMsg: Ref<string>
  canCommit: ComputedRef<boolean>
  refresh: () => Promise<void>
  stageAll: () => Promise<void>
  unstageAll: () => Promise<void>
  commit: () => Promise<GitCommitResult>
}

/** provide/inject key：PanelContainer 持有唯一实例（跟随 active panel 的 session）→ GitPanel 注入 */
export const GIT_STATUS_KEY: InjectionKey<UseGitStatusReturn> = Symbol('git-status')

/** per-session 分区容器（reactive 容器契约，ADR-0049 响应式要求） */
interface GitStatusPartition {
  result: GitStatusResult | null
  commitMsg: string
  error: string
}

/** 尾随重拉队列资源 key：面名 + sessionId（git 面每 session 单一资源） */
function gitReloadKey(sessionId: string): string {
  return `git\u0000${sessionId}`
}

/**
 * git 面尾随重拉队列（模块级，split mode 多面板共享）：同 key 在途期间的新失效不丢弃——
 * settle 后自动再跑一轮（1 跑 + 1 排、零 timer，仓约束 C-data-18 禁手写同构队列）。
 * @data-owner #61（文件树面板域：gitOverlay 分桶与 git 面板 result 分区的失效重拉写入口）
 */
const gitStatusReload = createInflightDedup<void>({ trailing: true })

/**
 * @param sessionIdRef session 标识（ref 或 getter），变化时重置并重订阅 message.complete / file:changed
 */
export function useGitStatus(sessionIdRef: Ref<string | null> | (() => string | null)): UseGitStatusReturn {
  const getSessionId = typeof sessionIdRef === 'function' ? sessionIdRef : () => sessionIdRef.value

  // sid ref：复用文件内既有 sessionIdRefForEvents（声明上移到工厂调用之前）。
  // useSessionScopedState 要求 Ref<string|null>；getter 模式经 computed 归一。
  const sidRef = computed(() => getSessionId())

  const fileTreeStore = useFileTreeStore()

  // per-session 分区（ADR-0049：Map 分区范式，替代 watch 清理派）。
  // init 惰性初始化：每个新 sid 首次访问时创建 reactive 容器。
  const scoped = useSessionScopedState<GitStatusPartition>(sidRef, () =>
    reactive<GitStatusPartition>({ result: null, commitMsg: '', error: '' }),
  )

  // pending 按 sessionId 分区（Map sid → 在途计数）：由该 sid 的在途 status 拉取数与在途
  // 写操作数派生。A 的写操作挂起时切到 B：B 的 pending=false（按钮不 disabled）且 refresh
  // 正常发起（不被 A 的在途锁 deferred）。跨 sid 并发计数互不提前清零。
  const busyBySid = reactive(new Map<string, number>())
  const pending = computed<boolean>(() => {
    const sid = getSessionId()
    return sid !== null && (busyBySid.get(sid) ?? 0) > 0
  })
  function beginBusy(sid: string): void {
    busyBySid.set(sid, (busyBySid.get(sid) ?? 0) + 1)
  }
  function endBusy(sid: string): void {
    const remaining = (busyBySid.get(sid) ?? 0) - 1
    if (remaining > 0) busyBySid.set(sid, remaining)
    else busyBySid.delete(sid)
  }

  /** 写操作（stage/unstage/commit）在途 sid 集合：期间到达的失效登记到 deferredRefreshSids，不丢弃 */
  const opInFlightSids = new Set<string>()
  const deferredRefreshSids = new Set<string>()

  /** 四态派生（优先级 conflict > dirty > staged > clean） */
  const state = computed<GitState>(() => {
    if (!scoped.current.value.result) return 'clean'
    if (scoped.current.value.result.hasConflict) return 'conflict'
    if (scoped.current.value.result.unstagedCount > 0) return 'dirty'
    if (scoped.current.value.result.stagedCount > 0) return 'staged'
    return 'clean'
  })

  /** header 脏状态点指示（hasRepo=false → 整块不渲染；clean → 无点） */
  const indicator = computed<GitIndicator>(() => {
    const r = scoped.current.value.result
    if (!r || !r.isRepo) return { hasRepo: false, hasChanges: false, dirty: false, conflict: false }
    return {
      hasRepo: true,
      hasChanges: r.stagedCount > 0 || r.unstagedCount > 0,
      dirty: r.unstagedCount > 0,
      conflict: r.hasConflict,
    }
  })

  /** 可提交：非冲突 + 非空 message + 非 pending（runtime 要求非空 message） */
  const canCommit = computed(
    () => !pending.value && !scoped.current.value.result?.hasConflict && scoped.current.value.commitMsg.trim().length > 0,
  )

  // 对外暴露的 Ref 契约：从 current 分区派生 computed ref（读写经 update 桥接）
  const result = computed({
    get: () => scoped.current.value.result,
    set: (v: GitStatusResult | null) => {
      scoped.update((p) => { p.result = v })
    },
  }) as unknown as Ref<GitStatusResult | null>

  const commitMsg = computed({
    get: () => scoped.current.value.commitMsg,
    set: (v: string) => {
      scoped.update((p) => { p.commitMsg = v })
    },
  }) as unknown as Ref<string>

  const error = computed({
    get: () => scoped.current.value.error,
    set: (v: string) => {
      scoped.update((p) => { p.error = v })
    },
  }) as unknown as Ref<string>

  /**
   * status 成功回写：per-session result 分区 + 树行 git 角标（同源）。
   * 已删 session 的迟到回执不写 overlay（updateFor 自身拦分区复活，此处同批拦 overlay 分桶复活）。
   */
  function applyStatus(sid: string, r: GitStatusResult): void {
    if (scoped.isDeleted(sid)) return
    scoped.updateFor(sid, (p) => { p.result = r; p.error = '' })
    if (r.isRepo) {
      // F2 / E10：git 面板与树角标同一入口刷新（E11 退役 300ms debounce 后并入本队列）
      fileTreeStore.setGitOverlay(sid, r.files)
    } else if (r.gitUnavailableReason) {
      // G5：git 不可用 / cwd 变非仓库——面板显示 git-unavailable，角标保持旧值并留痕
      console.warn(`[useGitStatus] git 不可用，角标保持旧值: sid=${sanitizeLogValue(sid)} (${sanitizeLogValue(r.gitUnavailableReason)})`)
    }
  }

  /** status 失败降级：error 进分区，旧 result 与 overlay 保持（不写 overlay，不打断 renderer） */
  function applyError(sid: string, e: unknown): void {
    scoped.updateFor(sid, (p) => { p.error = e instanceof Error ? e.message : String(e) })
    console.warn(`[useGitStatus] git.status 刷新失败，角标保持旧值: sid=${sanitizeLogValue(sid)}`, e)
  }

  /** status 拉取执行体（尾随队列复跑的就是本闭包；失败形态内聚，永不 reject） */
  async function fetchStatus(sid: string): Promise<void> {
    beginBusy(sid)
    try {
      const r = await gitApi.status(sid)
      applyStatus(sid, r)
    } catch (e) {
      applyError(sid, e)
    } finally {
      endBusy(sid)
    }
  }

  /** 经尾随队列发起一次 status 重拉：同 key 在途 → 原语登记补拉标记（多次合并为一次，零 timer） */
  function enqueueStatusRefresh(sid: string): Promise<void> {
    return gitStatusReload.run(gitReloadKey(sid), () => fetchStatus(sid)).promise
  }

  /**
   * 刷新入口（E10）：常态经尾随队列（在途期间的失效合并为一次尾随补拉，不丢失）。
   * 写操作在途 → 仅登记该 sid 的失效边沿（不发起竞争 status 请求），操作收尾时兑现。
   */
  function refresh(): Promise<void> {
    const sid = getSessionId()
    if (!sid) return Promise.resolve()
    if (opInFlightSids.has(sid)) {
      deferredRefreshSids.add(sid)
      return Promise.resolve()
    }
    return enqueueStatusRefresh(sid)
  }

  /** 兑现指定 sid 写操作在途期间登记的失效边沿（在途期间到达的失效不丢失） */
  function drainDeferredRefresh(sid: string): void {
    if (!deferredRefreshSids.delete(sid)) return
    void enqueueStatusRefresh(sid)
  }

  /**
   * 统一操作包装：pending guard + 错误回显 + 成功后重拉 status（写操作收尾重拉）。
   * 操作期间 sid 快照捕获——异步完成前用户可能切 session，结果写入操作发起时的分区。
   * 在途期间到达的失效不丢失：操作成功时该 sid 的登记由收尾重拉本身满足（清队后再入队，避免
   * 被 drain 当作新失效重复补拉）；收尾重拉在途期间到达的新失效由尾随队列补拉一次。
   * 泛型透传 fn 返回值（commit 需要带回执 headHash）；false = 操作失败（guard 或异常）。
   */
  async function runOp<T>(fn: (sid: string) => Promise<T>): Promise<T | false> {
    const sid = getSessionId()
    if (!sid || pending.value) return false
    beginBusy(sid)
    opInFlightSids.add(sid)
    scoped.updateFor(sid, (p) => { p.error = '' })
    try {
      const value = await fn(sid)
      opInFlightSids.delete(sid)
      // 写操作收尾重拉：读操作完成后的磁盘真值（在途期间落盘的外部改动同样可见）
      deferredRefreshSids.delete(sid)
      const postOp = enqueueStatusRefresh(sid)
      await postOp
      return value
    } catch (e) {
      opInFlightSids.delete(sid)
      scoped.updateFor(sid, (p) => { p.error = e instanceof Error ? e.message : String(e) })
      // 操作失败后仍要兑现该 sid 操作在途期间到达的失效边沿
      drainDeferredRefresh(sid)
      return false
    } finally {
      endBusy(sid)
    }
  }

  async function stageAll(): Promise<void> {
    await runOp((sid) => gitApi.stage(sid))
  }

  async function unstageAll(): Promise<void> {
    await runOp((sid) => gitApi.unstage(sid))
  }

  /**
   * 提交：回执成功后透传 runtime 直传的 headHash（产生处事实，C-data-03）。
   * 成功同时清空发起分区的 commitMsg；失败落发起分区 error，返回 committed:false。
   */
  async function commit(): Promise<GitCommitResult> {
    if (!canCommit.value) return { committed: false, headHash: null }
    const sid = getSessionId()
    if (!sid) return { committed: false, headHash: null }
    const msg = scoped.current.value.commitMsg.trim()
    const r = await runOp(async (sid) => {
      const reply = await gitApi.commit(sid, msg)
      scoped.updateFor(sid, (p) => { p.commitMsg = '' })
      return reply.headHash ?? null
    })
    return r === false ? { committed: false, headHash: null } : { committed: true, headHash: r }
  }

  // 补偿边沿统一入口可见面注册（realtime-file-refresh E17 / F8 / F9）：git 面（面板 + 树角标
  // overlay）在 useGitStatus 实例存续期间始终是当前聚焦 session 的可见面；sid 由 getSid 解析，
  // 刷新按 sid 校验（非当前 session 不刷——单面板下实例只服务 focusedSessionId）。
  if (getCurrentScope()) {
    const unregisterFace = registerVisibleFace({
      getSid: () => getSessionId(),
      refresh: (sid) => {
        if (sid === getSessionId()) void refresh()
      },
    })
    onScopeDispose(unregisterFace)
  }

  // 切换 session / 首挂载边沿（补偿边沿统一入口，E17）：经 refreshVisibleFaces 重拉当前可见面
  // （本面注册在案，git.status 经同一尾随队列刷新一次；树 / 预览面若有可见消费者同批刷新）。
  // 分区天然隔离（新 sid 读到 init 默认值：result=null/commitMsg=''/error=''），不需要手动清空。
  watch(
    sidRef,
    (sid) => {
      if (sid) refreshVisibleFaces(sid)
    },
    { immediate: true },
  )

  // agent_end 后刷新（G-R2-04/C14）：agent 改动文件后 git 状态变 stale，回合结束时重新拉取。
  // 订阅会话级 message.complete（agent 回合结束）经 useSessionEvents 收尾——随 sessionId 变化自动
  // 重订（先退订旧 sid 再订新 sid），避免轮询/filesystem watch。getter 模式（PanelContainer 传
  // () => activePanelSessionId.value）用本地 computed 归一为 useSessionEvents 所需的 Ref。
  const onMessage = useSessionEvents(sidRef)
  onMessage('message.complete', () => void refresh())
  // realtime-file-refresh E16 / E10：runtime `file:changed` 帧（cwd 内容的 OS fs 事件，含纯索引
  // 操作写的 .git/index 等 `.git` 内非 lock 路径）→ 经同一尾随队列重拉 git.status（面板 + 树角标
  // 同步刷新）。帧畸形/无关路径不影响：git 面按「任意帧 = 该跑一次 git status 的提示」消费。
  onMessage('file:changed', () => void refresh())

  return {
    result,
    state,
    indicator,
    pending,
    error,
    commitMsg,
    canCommit,
    refresh,
    stageAll,
    unstageAll,
    commit,
  }
}

/** 便捷封装：在 PanelContainer 提供 git 状态实例（唯一数据源，跟随 active panel 的 session） */
export function provideGitStatus(sessionIdRef: Ref<string | null> | (() => string | null)): UseGitStatusReturn {
  const git = useGitStatus(sessionIdRef)
  provide(GIT_STATUS_KEY, git)
  return git
}

/** GitPanel 注入 git 状态（必填，缺失即调用方装配错误） */
export function useGitStatusOrFail(): UseGitStatusReturn {
  const git = inject(GIT_STATUS_KEY, null)
  if (!git) {
    throw new Error('useGitStatusOrFail: GIT_STATUS_KEY 未注入——GitPanel 必须挂在 PanelContainer 之下')
  }
  return git
}

/** 测试专用：清空 git 面尾随重拉队列（跨用例滞留防护；生产代码禁止调用）。 */
export function __resetGitStatusReloadForTest(): void {
  gitStatusReload.clear()
}
