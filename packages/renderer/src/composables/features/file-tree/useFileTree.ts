/**
 * useFileTree —— 文件树前端编排（#3，K-9 跨 store 编排入口）。
 *
 * 职责（单一变化原因「文件树用户交互编排」）：
 * - loadTree：首加载（api/domains/file.tree + git.status overlay 并行）+ 展开态 rehydrate（D-019）
 * - expandNode：展开/折叠（loaded 复用缓存 / loading 幂等去重 / error 重试 / stale 丢弃）
 * - selectFile：薄包装 store action（[2026-10-15 退役] toggleShowIgnored 随 showIgnored 开关删除）
 * - setFilter：200ms trailing debounce 后透传 store（[W15/D-7.1] 过滤防抖）
 *
 * [K-9] 跨 store 失效编排（W6 起，W19/D-9 改 ready 帧驱动）：setupInvalidation 经共享 helper
 * watch chat store 的 file_changes ready 转变 → 按 sessionId 过滤 → applyInvalidation。
 * store 不自行监听（stores 间禁止 import）。overlay 回写（setGitOverlay 第二调用点，
 * loadTree 之外）并入 useGitStatus 的尾随重拉队列（realtime-file-refresh E10 / E11：与 git
 * 面板同源、零 timer；旧 useFileChangeInvalidation 的 300ms debounce 已退役）。
 *
 * 实时失效（realtime-file-refresh 设计实体 E7 / E8 / E11，用户裁决 A 放行 2026-12-15）：
 * - 失效源两路（`file:changed` 帧 = runtime CwdWatcher 的 OS fs 事件；ready 帧 = AI turn 边界的
 *   进程内确定性信号）汇入同一入口 applyInvalidation：父目录链标 invalidated → **展开中的目录**
 *   （含顶层根）立即经尾随重拉队列重拉（1 跑 + 1 排，零 timer），未展开目录留到下次展开重发。
 * - 重拉不翻 loading 态（翻则子行卸载、滚动 / 选中跳变，F12）：成功即 mergeChildren 原位替换
 *   children，失败落 error 态（既有 `file-tree-error-<path>` 占位行，可折叠 / 再展开重试）。
 * - 顶层根重拉走 mergeRootTree（保已展开目录的 children），不整树重建。
 *
 * 依赖方向：useFileTree → fileTreeStore + api/domains（file/git）+ core createInflightDedup。
 * 不直接 import chat store（失效编排经 composable 层 watch，不违反 stores 间禁 import）。
 */
import type { Ref } from 'vue'
import { createInflightDedup } from '@taiji/core/foundation/create-inflight-dedup'
import { sanitizeLogValue } from '@taiji/shared'
import { useFileTreeStore } from '@/stores/fileTree'
import { file as fileApi, git as gitApi } from '@/api'
import { watchFileChangesForInvalidation } from './useFileChangeInvalidation'
import { useSessionEvents } from '@/composables/features/chat/useSessionEvents'
import { findNodeByPath, findNodePath } from '@/composables/logic/file-tree-utils'

/** 尾随重拉队列资源 key：session + 目录路径（面内唯一；api.md 渲染消费挂点：六面各自内联 createInflightDedup({ trailing: true })） */
function dirReloadKey(sessionId: string, path: string): string {
  return `${sessionId}\u0000${path}`
}

/**
 * 目录级重拉队列（模块级，split mode 多面板共享）：同 key 在途期间的新失效不丢弃——settle 后
 * 自动再跑一轮（1 跑 + 1 排，零 timer，仓约束 C-data-18 禁手写同构）。用户展开（expandNode）
 * 与失效重拉（reloadDir）共用同一 key 空间：展开在途时到达的失效 → 尾随补拉，不丢更新。
 * @data-owner #61（文件树面板域：nodeStates / tree 分桶的写入口之一）
 */
const dirReload = createInflightDedup<void>({ trailing: true })

/**
 * [W15/D-7.1] 过滤防抖（模块级）：store.filterText 是全局单值（非 per-session），
 * timer 必须聚合在模块级——多个 useFileTree() 实例（split mode 多 panel）连续 setFilter
 * 也只触发一次 store.setFilter → 一次 visibleNodes 过滤重算。trailing 语义，取 09 文档
 * 定案区间 150-200ms 的上限。
 */
const FILTER_DEBOUNCE_MS = 200
// [W15 审查] 生命周期约束：filterTimer / pendingFilterText 是模块级全局，unmount / 切 session
// 均不 flush pending——这是既有语义的一部分：filterText 是全局单值且跨 session 持久（切回
// session 仍保持上次过滤词）。未来若引入「切 session 清空过滤」，必须同步处理 pending flush
// （清空后 200ms 内迟到的 pending commit 会把旧词回写、覆盖清空值）。
let filterTimer: ReturnType<typeof setTimeout> | null = null
let pendingFilterText: string | null = null

function isInFlight(sessionId: string, path: string): boolean {
  return dirReload.has(dirReloadKey(sessionId, path))
}

/** 该 session 当前在途重拉的目录（不含顶层根；供 all:true 失效把在途 expand 目录一并排尾随补拉） */
function inFlightDirs(sessionId: string): string[] {
  const prefix = `${sessionId}\u0000`
  return dirReload
    .keys()
    .filter((k) => k.startsWith(prefix))
    .map((k) => k.slice(prefix.length))
    .filter((path) => path !== '')
}

/**
 * [prune-adversarial wave2 P1-6] 树尚未落盘（loadTree 在途）期间到达的失效暂存：
 * applyInvalidation 首行原按 `!getTree` 直接丢弃，`file.tree` 回执（早于变更的快照）
 * 落盘后顶层/展开目录陈旧且无补拉。按 session 合并 paths/all，loadTree 成功后回放一次。
 */
interface PendingInvalidation {
  paths: Set<string>
  all: boolean
}
// @data-owner #61
// （文件树面板域：树未落盘期间的失效暂存，loadTree 完成后回放）
const pendingInvalidations = new Map<string, PendingInvalidation>()

function recordPendingInvalidation(sessionId: string, paths: string[], all: boolean): void {
  const pending = pendingInvalidations.get(sessionId)
  if (pending) {
    if (all) pending.all = true
    for (const p of paths) pending.paths.add(p)
    return
  }
  pendingInvalidations.set(sessionId, { paths: new Set(paths), all })
}

function takePendingInvalidation(sessionId: string): PendingInvalidation | null {
  const pending = pendingInvalidations.get(sessionId)
  if (!pending) return null
  pendingInvalidations.delete(sessionId)
  return pending
}

export function useFileTree() {
  const store = useFileTreeStore()

  /**
   * 目录子项重拉的执行体（自包含：RPC + store 回写 + 失败形态，永不 reject——尾随重拉复跑的
   * 就是本闭包，结果消费必须内聚在闭包内）。调用方决定是否翻 loading / addExpanded。
   */
  async function fetchDirChildren(sessionId: string, path: string): Promise<void> {
    try {
      const children = await fileApi.expand(sessionId, path)
      // [prune-adversarial P-01-4] await 窗口内会话被 LRU 驱逐 → 迟到回写不得经 setNodeState
      // （mergeChildren）复活 tree 分桶；重开由 loadTree 重新拉取。
      // [prune-adversarial wave2 P1-1] 会话已删除同理：连 setNodeState('unloaded') 都不能写——
      // 否则 ensure 分支会为已删 sid 重建 nodeStates 分桶（无驱逐点永久驻留）。
      if (store.isSessionDeleted(sessionId)) return
      if (store.isSessionEvicted(sessionId)) {
        store.setNodeState(sessionId, path, { status: 'unloaded' })
        return
      }
      store.setNodeState(sessionId, path, { status: 'loaded' }, children)
    } catch (e) {
      // [prune-adversarial P-01-4] 驱逐后 error 态回写同样无意义（分区已不驻留），拦；
      // [prune-review R2] loading 复位同理
      if (store.isSessionDeleted(sessionId)) return
      if (store.isSessionEvicted(sessionId)) {
        store.setNodeState(sessionId, path, { status: 'unloaded' })
        return
      }
      const code = (e as { code?: string })?.code ?? 'unknown'
      store.setNodeState(sessionId, path, { status: 'error', reason: code })
    }
  }

  /** 顶层根重拉执行体（自包含）：file.tree → mergeRootTree（保已展开目录 children） */
  async function fetchRootTree(sessionId: string): Promise<void> {
    try {
      const nodes = await fileApi.tree(sessionId)
      if (store.isSessionEvicted(sessionId) || store.isSessionDeleted(sessionId)) return
      store.mergeRootTree(sessionId, nodes)
      store.setNodeState(sessionId, '', { status: 'loaded' })
    } catch (e) {
      if (store.isSessionEvicted(sessionId) || store.isSessionDeleted(sessionId)) return
      const code = (e as { code?: string })?.code ?? 'unknown'
      store.setNodeState(sessionId, '', { status: 'error', reason: code })
    }
  }

  /**
   * 失效重拉（realtime-file-refresh E8）：对指定目录（'' = 顶层根）排一次尾随重拉——不翻 loading、
   * 不动展开态；成功即原位替换 children，失败落 error 态。在途期间再次失效由原语合并为一次补拉。
   */
  function reloadDir(sessionId: string, path: string): void {
    void dirReload.run(
      dirReloadKey(sessionId, path),
      () => (path === '' ? fetchRootTree(sessionId) : fetchDirChildren(sessionId, path)),
    )
  }

  /**
   * 补偿边沿重拉（realtime-file-refresh E17 / F8 / F9）：对已加载的树重拉顶层根与全部展开中
   * 目录（各经尾随重拉队列一次，不翻 loading、不动展开态）。未加载过树的 session（首次进入由
   * loadTree 首拉）无可见内容可补拉，直接跳过。由 refreshVisibleFaces 统一入口 / FileView 挂载边沿调用。
   */
  function refreshVisibleTree(sessionId: string): void {
    if (!store.getTree(sessionId)) return
    reloadDir(sessionId, '')
    for (const dir of store.liveExpandedDirs(sessionId)) reloadDir(sessionId, dir)
  }

  /**
   * 失效统一入口（两路信号汇合：`file:changed` 帧 / ready 帧）：
   * - all=false：按变更路径取父目录链标 invalidated；其中展开中的目录与顶层根立即重拉
   * - all=true：树内全部目录标 invalidated；顶层根 + 全部展开中目录立即重拉
   * 未展开目录不重拉（F8：无可见消费者的面不后台刷新；下次展开按 invalidated 分支重发）。
   */
  function applyInvalidation(sessionId: string, paths: string[], all: boolean): void {
    if (store.isSessionDeleted(sessionId)) {
      pendingInvalidations.delete(sessionId)
      return
    }
    if (!store.getTree(sessionId)) {
      // [prune-adversarial wave2 P1-6] 树尚未落盘（loadTree 在途）→ 暂存，loadTree 完成后回放
      recordPendingInvalidation(sessionId, paths, all)
      return
    }
    if (all) {
      store.invalidateAllDirs(sessionId)
      reloadDir(sessionId, '')
      const dirs = new Set(store.liveExpandedDirs(sessionId))
      for (const dir of inFlightDirs(sessionId)) dirs.add(dir)
      for (const dir of dirs) reloadDir(sessionId, dir)
      return
    }
    const affected = store.invalidate(sessionId, paths)
    const expanded = store.getExpanded(sessionId)
    for (const dir of affected) {
      // [prune-adversarial wave2 P1-5] 在途 expand 的目录尚未进 expanded，但 dirReload 同 key
      // 在途 → reloadDir 登记尾随补拉（1 跑 + 1 排，不并发重复请求），回执后补拉一次。
      if (dir === '' || expanded.has(dir) || isInFlight(sessionId, dir)) reloadDir(sessionId, dir)
    }
  }

  /** 回放 loadTree 落盘前暂存的失效（树已在 store → applyInvalidation 正常分派重拉） */
  function replayPendingInvalidation(sessionId: string): void {
    const pending = takePendingInvalidation(sessionId)
    if (!pending) return
    applyInvalidation(sessionId, [...pending.paths], pending.all)
  }

  /**
   * `file:changed` 帧订阅（realtime-file-refresh E1 消费面）：基于 useSessionEvents 的 per-sid 订阅，
   * 只有挂载中的面板订阅（非可见分区天然不消费，F8）；帧解析失败（畸形载荷）丢弃 + warn。
   * handler 收到的 sid 是订阅时捕获的 session（ADR-0049：写入按消息所属 sid 分区）。
   * 必须在组件 setup 同步调用（useSessionEvents 依赖组件实例生命周期）。
   */
  function setupLiveInvalidation(sessionIdRef: Ref<string | null | undefined>): void {
    const onMessage = useSessionEvents(sessionIdRef)
    onMessage('file:changed', (msg, sid) => {
      const payload = msg.payload as { changes?: unknown; all?: unknown }
      if (payload.all === true) {
        applyInvalidation(sid, [], true)
        return
      }
      if (!Array.isArray(payload.changes)) {
        console.warn(`[fileTree] file:changed 帧畸形（changes 非数组且无 all），已丢弃: sid=${sanitizeLogValue(sid)}`)
        return
      }
      // 树消费方忽略 .git/ 前缀路径（git 内部文件不是树节点；git 面的脏提示由 useGitStatus 消费同一帧）
      const paths: string[] = []
      for (const c of payload.changes) {
        const p = (c as { path?: unknown })?.path
        if (typeof p !== 'string' || p.startsWith('.git/')) continue
        paths.push(p)
      }
      if (paths.length > 0) applyInvalidation(sid, paths, false)
    })
  }

  /**
   * 文件树首加载（UC-1）。
   * - 已缓存（store.getTree 有值）→ rehydrate 展开态（graceful 跳过已删路径）
   * - 未缓存 → 并行拉 file.tree + git.status（overlay），store 更新
   */
  async function loadTree(sessionId: string): Promise<void> {
    // [prune-adversarial P-01-4] 重开恢复解除驱逐标记（重拉 = 分区重新驻留意图）。放在
    // 缓存检查前：命中缓存说明分桶驻留，标记必然已清或本不在（幂等无害）。
    store.clearEvictedMark(sessionId)
    // [prune-adversarial wave2 P1-1] 重开同样解除删除标记（会话重建后迟到回写放行）
    store.clearDeletedMark(sessionId)
    // 已缓存 → rehydrate（D-019，graceful：展开态中的路径若已删则跳过，NFR-AC-D1）
    if (store.getTree(sessionId)) {
      rehydrateExpanded(sessionId)
      replayPendingInvalidation(sessionId)
      return
    }

    // 未缓存 → 并行拉取（file.tree + git.status overlay 独立，Promise.allSettled）
    // file.tree 始终返回 ignored 节点（标 ignored=true）；前端全量显示，跟踪态由颜色区分
    // （FileTreeRow fnameColorClass，2026-10-15 全量显示裁决）
    store.setNodeState(sessionId, '', { status: 'loading' })
    const [treeResult, overlayResult] = await Promise.allSettled([
      fileApi.tree(sessionId),
      gitApi.status(sessionId),
    ])

    // [prune-adversarial P-01-4] await 窗口内会话被 LRU 驱逐 → 迟到回写不得复活 tree/
    // nodeStates 分桶（复活的分桶无驱逐点，永久驻留）；重开由下次 loadTree 重新拉取恢复
    if (store.isSessionDeleted(sessionId)) {
      pendingInvalidations.delete(sessionId)
      return
    }
    if (store.isSessionEvicted(sessionId)) return

    // file.tree 失败 → setNodeState error（T2.5 error 重试依赖此态）
    if (treeResult.status === 'rejected') {
      const code = (treeResult.reason as { code?: string })?.code ?? 'unknown'
      store.setNodeState(sessionId, '', { status: 'error', reason: code })
      return
    }

    // file.tree 成功 → setTree + setNodeState loaded（原子，T2.2 缓存复用）
    store.setTree(sessionId, treeResult.value)
    store.setNodeState(sessionId, '', { status: 'loaded' })

    // overlay：先到后挂载（T2.6）——file.tree 先到则树渲染，overlay 后到更新；反之 overlay 缓存等树
    if (overlayResult.status === 'fulfilled') {
      // T2.7 git.status 失败 → overlay 空，树仍渲染（allSettled fulfilled 但 isRepo=false 时跳过）
      if (overlayResult.value.isRepo) {
        store.setGitOverlay(sessionId, overlayResult.value.files)
      }
    } else {
      // RD-5#3：git.status rejected（非仓库 / 越界 / 超时 / 断连）——降级为无 overlay（角标
      // 不显示）本身正确，但此前该分支不进任何语句、零留痕，「角标缺失」与「git 挂了」
      // 不可分（红线 1）。树仍渲染，用户可开 git 抽屉手动刷新恢复。
      console.warn(`[fileTree] git.status overlay 拉取失败，角标降级为不显示: sid=${sanitizeLogValue(sessionId)}`, overlayResult.reason)
    }

    // [prune-adversarial wave2 P1-6] 树已落盘 → 回放暂存的失效（补拉一次，防陈旧快照）
    replayPendingInvalidation(sessionId)
  }

  /**
   * 展开目录节点（UC-3）。
   * - loaded → 复用缓存（不重请求，AC-3.3）
   * - loading → 幂等去重（不发新请求，AC-3.8）
   * - error → 重试（AC-3.9）
   * - unloaded/invalidated → 发请求
   * 在途切 session → 响应回来校验 sessionId 不匹配则丢弃 stale（AC-3.7）
   */
  async function expandNode(sessionId: string, path: string): Promise<void> {
    const state = store.getNodeState(sessionId, path)

    // loaded → 复用缓存（折叠再展开不重请求，T2.2）
    if (state.status === 'loaded') {
      store.addExpanded(sessionId, path)
      return
    }
    // [D-009] 树首加载已带 children 的目录（顶层 dir 的一级子）→ 视为 loaded 复用，不重发 expand
    // （首加载 file.tree 返回顶层+一级子，src 等已含 children，展开时直接复用避免被空响应覆盖）
    if (state.status === 'unloaded') {
      const nodes = store.getTree(sessionId)
      if (nodes) {
        const node = findNodeByPath(nodes, path)
        if (node && node.children && node.children.length > 0) {
          store.setNodeState(sessionId, path, { status: 'loaded' })
          store.addExpanded(sessionId, path)
          return
        }
      }
    }
    // loading → 幂等去重（T2.3）
    if (state.status === 'loading') return
    // 失效重拉在途（realtime-file-refresh）：立即展开显示现有 children（重拉结果 settle 后原位替换，
    // 失败则落 error 占位行）——不另发请求、不登记尾随（用户展开不是新失效）
    if (isInFlight(sessionId, path)) {
      store.addExpanded(sessionId, path)
      return
    }
    // error/invalidated/unloaded（无缓存 children）→ 发请求（T2.5 error 重试也走此分支）

    store.setNodeState(sessionId, path, { status: 'loading' })
    // 经尾随重拉队列发起：在途期间到达的 file:changed 失效对同 key 登记补拉（不丢更新）
    const { promise } = dirReload.run(dirReloadKey(sessionId, path), () => fetchDirChildren(sessionId, path))
    await promise
    // 在途切 session 丢弃 stale（AC-3.7）——校验当前 store 的 session 上下文仍一致
    // （此处 sessionId 是闭包捕获的请求发起时的值，store 状态可能已变；回写已落原 sessionId 分桶）
    if (store.isSessionEvicted(sessionId) || store.isSessionDeleted(sessionId)) return
    if (store.getNodeState(sessionId, path).status === 'loaded') store.addExpanded(sessionId, path)
  }

  /** 折叠目录 */
  function collapseNode(sessionId: string, path: string): void {
    store.removeExpanded(sessionId, path)
  }

  /**
   * 选中文件（#6 预览触发）——per-session：选中态落位 + 同步注入 detail tab
   * （display-containers W3 §6.3：未开新增并激活 / 已开仅激活）。
   */
  function selectFile(sessionId: string | null, path: string | null): void {
    store.selectFile(sessionId, path)
  }

  /**
   * 设置过滤关键词（#4）——[W15/D-7.1] 200ms trailing debounce。
   * 对外签名不变（同步 void）；防抖窗口内连续输入只透传最后一次给 store.setFilter，
   * FileView.visibleNodes（依赖 store.filterText）只重算一次。
   */
  function setFilter(text: string): void {
    pendingFilterText = text
    if (filterTimer !== null) clearTimeout(filterTimer)
    filterTimer = setTimeout(() => {
      filterTimer = null
      if (pendingFilterText !== null) {
        store.setFilter(pendingFilterText)
        pendingFilterText = null
      }
    }, FILTER_DEBOUNCE_MS)
  }

  /**
   * rehydrate 展开态（D-019）。
   * 切回 session 时，对 expandedPaths 中记录的路径，若节点已是 loaded 则保持展开；
   * 若路径已删（树中找不到）则 graceful 移除（NFR-AC-D1，T1.7）。
   */
  function rehydrateExpanded(sessionId: string): void {
    const expanded = store.getExpanded(sessionId)
    const nodes = store.getTree(sessionId)
    if (!nodes) return
    const valid = new Set<string>()
    for (const path of expanded) {
      // 在树中查找该路径，存在则保留展开，不存在（已删）则跳过
      if (findNodePath(nodes, path)) {
        valid.add(path)
      }
    }
    // graceful 移除已删路径（T1.7）
    if (valid.size !== expanded.size) {
      // 通过 removeExpanded 逐个清理（store 无批量 set，逐个调）
      for (const path of expanded) {
        if (!valid.has(path)) {
          store.removeExpanded(sessionId, path)
        }
      }
    }
  }

  /**
   * [K-9/W6 #3.11 → W19/D-9] 跨 store 失效编排：扫 chat store 该 session 尾部消息的
   * changeSetStatus，ready 转变时以该变更集路径清单 → applyInvalidation（父目录链失效 +
   * 展开中目录立即重拉，realtime-file-refresh E11：与 `file:changed` 两路信号汇入同一入口）。
   *
   * 共享触发 + ready 扫描逻辑在 useFileChangeInvalidation（helper 内部另承担 overlay 回写职责）。
   *
   * @param sessionIdRef session id 的 ref（变化时重订阅）
   * @returns unwatch 函数（组件 onBeforeUnmount 调用，避免泄漏）
   */
  function setupInvalidation(sessionIdRef: Ref<string>): () => void {
    return watchFileChangesForInvalidation(sessionIdRef, (sid, changed) => {
      applyInvalidation(sid, changed, false)
    })
  }

  return {
    loadTree,
    expandNode,
    collapseNode,
    selectFile,
    setFilter,
    setupInvalidation,
    setupLiveInvalidation,
    applyInvalidation,
    refreshVisibleTree,
  }
}
