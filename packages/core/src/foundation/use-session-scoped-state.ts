/**
 * useSessionScopedState —— per-session 状态隔离通用工厂（ADR-0049 W1）。
 *
 * core 定位：本文件是 @taiji/core 平台无关内核（headless）的 W1 基建，
 * 从 renderer composables/ 原样迁移（含 triggerSessionCleanups 注册机制），
 * 供 core 内后续迁移的 composable/store 使用。renderer 侧 composables/useSessionScopedState.ts
 * 改为 re-export 本模块（迁移过渡期旧 Composer 未删，旧调用方零破坏）。
 *
 * 设计动机：codebase 存在两套并行的 session 隔离范式（Map 分区派 vs watch 清理派），
 * watch 清理派脆弱（切 session 忘清空字段就泄漏，useExtensionUI bug 即此模式失效）。
 * 本工厂把 Map 分区派抽象为通用 composable，新 per-session 状态用它天然隔离，
 * 从结构上防复发。详见 docs/adr/decisions.md（ADR-0049 条目）。
 *
 * 契约：
 * - 内部维护 per-instance `Map<string, T>`（每次 useSessionScopedState 调用建自己的 Map）
 * - `current` computed：按 `sid.value` 查 Map 分区；新 sid 惰性 init（init() 仅调一次/sid）；
 *   null sid 返回 `init()` 默认实例但不写入 Map（防 null key 污染真实分区）
 * - `update(updater)`：操作当前 sid 分区（先确保分区存在）；null sid 时 no-op
 *   （null current 是每次新建的临时默认实例，对其修改不持久，避免污染任何真实分区）
 * - `updateFor(targetSid, updater)`：显式指定 sid 分区操作（不读 sid.value 实时值）。
 *   用于 WS handler 捕获订阅时 sid，防切 sid 后旧消息写入新分区（M1 竞态修复）；
 *   对已删分区 no-op（防迟到写复活已销毁 session 的分区——僵尸写回，D-B2-1）
 * - `isDeleted(sid)`：查询该 sid 是否处于「已删未重建」态（与 updateFor 的拦截共用同一份
 *   deletedSids，含重建出列语义）。供消费方自管的分区外辅助表（非分区态的模块级 Map）
 *   在写入点做同口径迟到写拦截——不必自建第二份删除登记（避免与工厂的出列语义漂移）
 * - `hasPartition(sid)`：只读分区存在性查询（分区表中是否有该 sid 的条目）。供「先查后清」
 *   类重置动作前置检查——不存在则跳过写入，防 updateFor 的惰性建分区把清理动作本身变成
 *   常驻空分区的制造点（remote-use D5/U6 exited 分通道重置，消费方 = DialogRequestQueue.resetFor）
 * - `peekFor(sid)`：只读分区访问器（不存在返回 null，零副作用不惰性 init）。读路径取分区
 *   必须走本原语——updateFor 是写语义（不存在即建分区），拿它读会把每次读变成常驻空分区
 *   的制造点
 * - `cleanup(sid)`：从 Map 移除指定 sid 分区并记入 deletedSids（下次访问重新 init；
 *   重新 init 时出列，此后 updateFor 恢复写入——删除后同 id 重建不丢写）
 * - 切 sid 不丢旧数据（Map 保留），切回恢复
 *
 * 例外登记（ADR-0049 §例外清单）：不采用本工厂的 per-session 状态（全局 sid
 * 协调器 / Pinia factory 单例 / shallowRef 容器等例外类）必须逐个在该 ADR 的
 * 例外清单登记「偏离点 + 判据 + 审批来源」，新增例外 = 同批登记，review 按此核对。
 *
 * **响应式契约（重要）**：init 工厂**必须返回 reactive 容器**（`reactive({...})` / `reactive([])`），
 * 不能是 plain object/array。原因：update/updateFor 内 mutate 分区对象，下游 computed
 * （如 `computed(() => state.current.value.find(...))`）需要在 reactive 容器上建立依赖才能
 * 在 mutate 时失效重算。plain object 的 mutate 不触发任何下游。W2 useExtensionUI 首次发现此契约。
 *
 * cleanup 注册机制（模块级，供 useSidebar.deleteSession 统一编排 session 销毁）：
 * - `registerSessionCleanup(fn)`：加入模块级 Set，返回反注册函数
 * - `triggerSessionCleanups(sid)`：遍历 Set 调所有 fn(sid)
 * - useSessionScopedState 实例 setup 时自动注册自己的 cleanup（删 Map 分区），
 *   scope dispose 时反注册（防卸载后还被 trigger 调用）——反注册仅在 scope 活跃时
 *   条件挂载，无 scope 上下文（模块级单例）不挂，见工厂尾部注释
 */
import { computed, getCurrentScope, onScopeDispose, ref } from 'vue'
import type { ComputedRef, Ref } from 'vue'

/**
 * 模块级 cleanup 注册表（Set 防同 fn 重复注册）。
 * 所有 useSessionScopedState 实例 + 外部 registerSessionCleanup 调用共享。
 * triggerSessionCleanups 遍历此 Set 调所有 fn(sid)。
 */
const sessionCleanupRegistry = new Set<(sid: string) => void>()

/**
 * 注册 session 级 cleanup 函数。triggerSessionCleanups(sid) 时遍历调用。
 * 返回反注册函数（调则从注册表移除该 fn）。
 *
 * 用途：session 销毁时统一清理各 composable 的 per-session 分区，防 Map 积累已销毁
 * session 条目导致内存泄漏（ADR-0049 Consequences 负面项「内存管理」的解法）。
 *
 * @param fn 接收 sid，执行该 session 的清理逻辑
 * @returns 反注册函数（scope dispose 时调，或由注册者显式调）
 */
export function registerSessionCleanup(fn: (sid: string) => void): () => void {
  sessionCleanupRegistry.add(fn)
  return () => {
    sessionCleanupRegistry.delete(fn)
  }
}

/**
 * 触发指定 session 的所有 cleanup（遍历注册表调 fn(sid)）。
 *
 * 调用点：useSidebar.deleteSession(id) 编排 session 销毁时调本函数，
 * 各 composable 注册的 cleanup 各自清理自己的 Map 分区。
 *
 * @param sid 被销毁的 session id
 */
export function triggerSessionCleanups(sid: string): void {
  // 复制一份遍历，防 fn 内部触发 register/unregister 改变 Set 大小导致迭代异常
  for (const fn of [...sessionCleanupRegistry]) {
    try {
      fn(sid)
    } catch (e) {
      // 单个 cleanup 失败不阻断其他 cleanup（session 销毁不应因一个 composable
      // 清理异常而部分泄漏）。记录日志便于诊断，不重抛。
      console.warn('[useSessionScopedState] session cleanup failed for sid=', sid, e)
    }
  }
}

/**
 * 测试专用：清空 sessionCleanupRegistry。生产代码禁止调用。
 * 用途：vitest 用例间隔离，防上例的 cleanup 注册残留污染下例（如未包 effectScope 的 useExtensionUI 测试）。
 */
export function __clearSessionCleanupRegistryForTest(): void {
  sessionCleanupRegistry.clear()
}

/**
 * 模块级 LRU 驱逐清理注册表（与上方 sessionCleanupRegistry 同型，语义分层）。
 * 本文件整体在 require-data-owner-annotation 的 EXEMPT_FILES 内（ADR-0049 原语本体），
 * 无需 @data-owner 注解，与 sessionCleanupRegistry 同一豁免依据。
 *
 * 与 cleanup 的区别：cleanup 对应 deleteSession 永久销毁（分区可整体丢弃）；
 * 驱逐对应 LRU 驻留边界回收**可重建缓存**（TurnRenderCache / fileTree tree /
 * chunk 分区等，下次访问重算即可）——不可重建簿记（inflightCounts / submitSeqs）
 * 刻意不挂本注册表，驱逐不得误伤它们。
 */
const sessionEvictionRegistry = new Set<(sid: string) => void>()

/**
 * 注册 session LRU 驱逐时的可重建缓存清理回调。
 * 返回反注册函数（调则从注册表移除该 fn）。
 *
 * @param fn 接收 sid，执行该 session 可重建缓存的清理逻辑
 * @returns 反注册函数（由注册者显式调）
 */
export function registerSessionEviction(fn: (sid: string) => void): () => void {
  sessionEvictionRegistry.add(fn)
  return () => {
    sessionEvictionRegistry.delete(fn)
  }
}

/**
 * 触发指定 session 的所有驱逐清理（evictLruWithUnsubscribe / evictIfNeeded 逐主 sid 调用）。
 * 单回调异常 catch + warn 不阻断其余（驱逐不应因一个回调失败而部分泄漏可重建缓存）。
 *
 * @param sid 被驱逐的 session id
 */
export function triggerSessionEvictions(sid: string): void {
  // 复制一份遍历，防 fn 内部触发 register/unregister 改变 Set 大小导致迭代异常（同 triggerSessionCleanups）
  for (const fn of [...sessionEvictionRegistry]) {
    try {
      fn(sid)
    } catch (e) {
      // 降级策略（best-effort 驱逐）：单个回调失败不阻断其余回调（驱逐不应因一个
      // 可重建缓存清理异常而部分泄漏）。记录日志便于诊断，不重抛。
      console.warn('[useSessionScopedState] session eviction cleanup failed for sid=', sid, e)
    }
  }
}

/**
 * 测试专用：清空 sessionEvictionRegistry。生产代码禁止调用。
 * 用途：vitest 用例间隔离，防上例注册残留污染下例（同 __clearSessionCleanupRegistryForTest）。
 */
export function __clearSessionEvictionRegistryForTest(): void {
  sessionEvictionRegistry.clear()
}

/**
 * per-session 状态隔离工厂。
 *
 * @param sid 响应式 session id（Ref<string|null>），null 表示无活跃 session
 * @param init 新 session 的状态工厂（惰性调用，每 sid 仅一次）
 * @returns { current, update, updateFor, cleanup, isDeleted, hasPartition, peekFor }
 *   - current: 当前 sid 分区的 computed（null 返回默认实例不写 Map）
 *   - update(updater): 操作当前 sid 分区（读 sid.value 实时值，用于 UI 操作）
 *   - updateFor(targetSid, updater): 显式指定 sid 分区（用于 WS handler 捕获订阅时 sid，防 M1 竞态）
 *   - cleanup(sid): 移除指定 sid 分区
 *   - isDeleted(sid): 查询「已删未重建」态（分区外辅助表的迟到写拦截，见上方契约）
 *   - hasPartition(sid): 只读分区存在性查询（先查后清类重置动作的前置检查，见上方契约）
 *   - peekFor(sid): 只读分区访问器（不存在返回 null；读路径唯一合法取分区原语）
 */
export function useSessionScopedState<T>(
  sid: Ref<string | null>,
  init: () => T,
): {
  current: ComputedRef<T>
  update: (updater: (state: T) => void) => void
  updateFor: (targetSid: string, updater: (state: T) => void) => void
  cleanup: (sid: string) => void
  /** 已删 sid 查询（D-B2-1 口径延伸）：与 updateFor 拦截共用同一份 deletedSids。 */
  isDeleted: (sid: string) => boolean
  /** 分区存在性查询（remote-use U6）：先查后清类重置动作的前置检查，只读零副作用。 */
  hasPartition: (sid: string) => boolean
  /** 只读分区访问器：不存在返回 null，零副作用（不惰性 init）；读路径取分区走本原语。 */
  peekFor: (sid: string) => T | null
  /** 测试钩子：清空所有分区（bump version 触发 current 重算）。生产代码禁止调用。 */
  _clearAllForTest: () => void
} {
  // per-instance Map：每个 useSessionScopedState 调用建自己的分区表
  const partitions = new Map<string, T>()

  // 已删 sid 登记表：cleanup 时记入，updateFor 对表内 sid no-op（迟到写不得复活已删
  // 分区——「删后又被 updateFor 复活」的僵尸写回是消费方抑制表对抗的工厂缺陷根源，
  // D-B2-1 把拦截收进工厂单点）。出列规则：同 sid 分区被重新 init 时摘除
  //（getOrCreatePartition 实际重建点）——删除后同 id 重建（重导入等边缘形态）不丢写。
  // 条目随工厂实例存活，增长上界 = 实例生命周期内删除过的 session 数，可忽略。
  const deletedSids = new Set<string>()

  // 分区结构版本号：Map 增删时 bump，让 current computed 感知非响应式 Map 的变化。
  // 必要性：triggerSessionCleanups → cleanup(sid) 删除 Map 分区后，current computed 需重算
  // 才能重新 init（W5 AC-8 契约）。Map 本身非响应式，computed 只依赖 sid.value 会命中缓存，
  // 故用 version ref 作为 computed 的额外依赖，cleanup 时 bump 触发失效。
  const version = ref(0)

  /** 按 sid 查分区，不存在则惰性 init 并写入；重建点即 deletedSids 出列点（新生命周期） */
  function getOrCreatePartition(id: string): T {
    let p = partitions.get(id)
    if (!p) {
      deletedSids.delete(id)
      p = init()
      partitions.set(id, p)
    }
    return p
  }

  /**
   * cleanup 该实例 Map 中的指定 sid 分区（bump version 让 current computed 失效重算），
   * 并记入 deletedSids：updateFor 的迟到写被工厂拦截，不复活分区（D-B2-1）。
   */
  function cleanup(id: string): void {
    partitions.delete(id)
    deletedSids.add(id)
    version.value += 1
  }

  /**
   * 已删 sid 查询（D-B2-1 口径延伸）：消费方自管的分区外辅助表（非分区态的模块级 Map）
   * 在写入点前置本查询，即可获得与 updateFor 完全同口径的迟到写拦截——同一份
   * deletedSids 承载（含 getOrCreatePartition 重建出列语义），消费方无需自建第二份
   * 删除登记（自建登记不会随分区重建出列，重导入同 id 后会永久误拦，与 updateFor 漂移）。
   */
  function isDeleted(id: string): boolean {
    return deletedSids.has(id)
  }

  /**
   * 分区存在性查询（remote-use U6 / D5 exited 分区清理段）：分区表中是否有该 sid 条目。
   * 只读零副作用（不触发 getOrCreatePartition 的惰性 init），供 resetFor 类「先查后清」
   * 重置动作前置检查——不存在则整体跳过写入，防清理动作本身制造常驻空分区。
   */
  function hasPartition(id: string): boolean {
    return partitions.has(id)
  }

  /**
   * 只读分区访问器：分区表中该 sid 的条目，不存在返回 null。
   *
   * 读路径（computed 视图 / 查询函数）取分区只许走本原语：updateFor 是写语义，对不存在
   * sid 会惰性 init 并写入 Map——拿它读会把「任意 sid 的一次读取」变成常驻空分区，与
   * 「不存在返回 null / 不建已删分区」的读侧契约相反。
   */
  function peekFor(id: string): T | null {
    return partitions.get(id) ?? null
  }

  // current computed：按 sid.value 查分区。
  // 依赖 version：cleanup 移除分区后 bump version，computed 失效，下次访问重算 → 重新 init。
  // null sid 时返回 init() 默认实例但不写入 Map——防 null 作为 key 污染分区表，
  // 且对 null 实例的修改不持久（每次 computed 重算新建），不泄漏到真实 session。
  // computed 缓存特性保证同一次 null 期间多次访问拿到同一实例（init 仅在重算时调）。
  const current = computed<T>(() => {
    // 读 version 建立响应式依赖（cleanup 时 bump 触发本 computed 失效）
    void version.value
    const id = sid.value
    if (id === null) {
      return init()
    }
    return getOrCreatePartition(id)
  })

  /**
   * update(updater)：操作当前 sid 分区。
   * null sid 时 no-op——null current 是临时默认实例，对其修改不持久，
   * 且写入它会污染（下次 current 重算又新建），语义无意义故跳过。
   */
  function update(updater: (state: T) => void): void {
    const id = sid.value
    if (id === null) {
      return
    }
    const partition = getOrCreatePartition(id)
    updater(partition)
  }

  /**
   * updateFor(sid, updater)：显式指定 sid 分区操作（不读 sid.value 实时值）。
   *
   * 用途（M1 竞态修复）：WS 事件 handler 闭包捕获订阅时的 sid，调 updateFor(capturedSid, ...)
   * 写入「消息所属 sid」的分区。即使 session 切换后退订是异步的（watch flush:pre），
   * 旧 sid 的迟到消息也只会写入旧 sid 分区，不污染新 sid 分区——从结构上消除竞态。
   *
   * 已删分区 no-op（D-B2-1）：分区被 cleanup 后，迟到的 RPC resolve / 广播不得把分区
   * 僵尸式写回（updateFor 会重建分区，形成已销毁 session 的泄漏条目）。拦截在 getOrCreatePartition
   * 之前——本函数不触发重建，出列只发生在真正的重建点（current/update 路径的重新 init）。
   *
   * 与 update 的区别：update 读 sid.value（当前值），用于 UI 操作（用户主动操作当前 session）；
   * updateFor 读参数 sid（订阅时捕获值），用于 WS handler（消息属于固定 sid）。
   *
   * @param targetSid 目标分区 sid（由 handler 闭包捕获，不随当前 sid 变化）
   * @param updater 分区操作函数
   */
  function updateFor(targetSid: string, updater: (state: T) => void): void {
    if (deletedSids.has(targetSid)) return
    const partition = getOrCreatePartition(targetSid)
    updater(partition)
  }

  // 注册实例 cleanup 到模块级注册表（无条件——cleanup 必须留在注册表服务
  // triggerSessionCleanups；scope dispose 反注册则是条件挂载）。
  // 防 composable 卸载后 triggerSessionCleanups 仍调用其 cleanup（操作已废弃 Map 无意义，
  // 且若未来 Map 持有需要释放的资源会造成 use-after-unmount）。
  //
  // 三态语义（Vue onScopeDispose 在无活跃 scope 时的实际行为）：① dev 下发 Vue warn
  // ② 注册落空（回调不被存下）③ 不抛错。条件注册构造性消除 ①——冷启动恒现的
  // onScopeDispose dev warn 即源于无 scope 调用。不包 try-catch（warn 是 console 输出，
  // try-catch 结构上拦不住、恒 no-op），不用 failSilently 第二参（把意图藏进布尔参数，
  // 调用点读不出语义）——两个不采用形态见 console-noise-triage 设计 D1。
  //
  // 为什么模块级单例不需要 scope cleanup：单例与模块同生命周期，本就不存在
  // 「scope 卸载」事件；cleanup 留在注册表由 triggerSessionCleanups 统一驱动即可
  // （不挂 dispose 时 unregister 永不触发、条目保留恰是其正确语义，与检查前行为一致）。
  const unregister = registerSessionCleanup(cleanup)
  if (getCurrentScope()) {
    onScopeDispose(() => {
      unregister()
    })
  }

  return {
    current,
    update,
    updateFor,
    cleanup,
    isDeleted,
    hasPartition,
    peekFor,
    _clearAllForTest: () => {
      partitions.clear()
      deletedSids.clear()
      version.value += 1
    },
  }
}
