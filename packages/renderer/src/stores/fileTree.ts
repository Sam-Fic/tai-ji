/**
 * fileTreeStore —— 文件树前端状态容器（#3，D-021 目标结构）。
 *
 * [HISTORICAL D-021] 状态存储模型重构（⑥execution-plan W3 强制对齐项）：
 * 骨架是旧结构（nodeStatus 光杆 string + per-path），已按 §3 签名表 D-021 重写：
 * 1. nodeStates: Map<sid, Map<path, NodeState>>（对象化 NodeState，非光杆 string）+ per-session 分桶
 * 2. gitOverlay: Map<sid, Map<path, GitFileStatus>>（per-session 分桶，与 tree 同生命周期）
 * 3. setNodeState 单一原子入口：同步 set status(+reason) 与结构 merge children，消除双源不一致
 *
 * 4 facet per-session（D-019 rehydrate）：tree / expandedPaths / nodeStates / gitOverlay 都按 sessionId
 * 分桶，切回 session 时展开态恢复（graceful 跳过已删路径）。
 * [display-containers W3 §7.1] 展示链两个全局点一并 per-session 化：selectedPaths（选中态，
 * 消除跨会话串线）与 detailTabs（detail 多文件 tab 分区，切回恢复文件详情）——见下方各字段注释。
 *
 * [frontend-incremental C2/E15] per-session 分区 Map 全部 keyed 写（响应式 Map 的 keyed
 * set/delete 只触发本 sid key，零整 Map 替换）——会话 A 展开目录/刷新 tree/更新 gitOverlay
 * 时会话 B 的派生 computed 重算 0 次。
 *
 * [frontend-incremental E5/缺陷 D] LRU 驱逐联动：registerSessionEviction 释放可重建分桶
 * （tree + 只读 detailTabs 内容缓存）；expandedPaths/selectedPaths/nodeStates/gitOverlay
 * 是廉价 UI 状态，驱逐保留（与 deleteSession 的 clearSession 全量释放区分）。
 *
 * [W28/D-7.2] projectVisibleRows 是唯一「树 → 可见行」派生视图生成点（纯函数，SSOT 仍是 tree）：
 * FileView 用 computed 包裹它，FileTreeRow 改纯行组件收 VisibleRow——树形递归渲染改为
 * 扁平可见行 + virtua 虚拟滚动（消除万级目录展开的全量 DOM 挂载）。4 facet 结构不变，
 * 13 个非测试消费方零迁移（R-21 排查结论见 W28 汇报）。
 *
 * [K-9 反哺] 跨 store 编排在 composable 层：store 暴露 invalidate 接口，不自行 subscribe chat store
 * （stores 间禁止互相 import，见 sidebar.ts:4 约束）。
 *
 * stores 间禁止互相 import（与 chat.ts/sidebar.ts 一致）。
 */
import { ref, reactive, type Ref } from 'vue'
import { defineStore } from 'pinia'
import { registerSessionEviction } from '@taiji/core'
import type { FileNode, GitFileStatus } from '@taiji/shared'
import { findNodeByPath, findNodePath, nodeMatchesFilter } from '@/composables/logic/file-tree-utils'
import { detectFileKind, type FileKind } from '@/composables/logic/file-type'

/** 节点加载态（②§5 状态机：5 态） */
type LoadStatus = 'unloaded' | 'loading' | 'loaded' | 'error' | 'invalidated'

/**
 * 节点状态对象（D-021：加载态复合对象，单一权威源）。
 * - status：5 态加载状态机
 * - reason：仅 error 态非空，来自 WS error envelope 的 code（routeInbound 透传到 Error.code）
 */
export interface NodeState { // oe-exempt:20261003:framework:类型契约先行——容器/编排/注册表契约层，D1 下游单元即为消费方
  status: LoadStatus
  /** error code（如 'out_of_cwd' / 'permission_denied' / 'timeout'），仅 status='error' 时有意义 */
  reason?: string
}

/** Map<path, T> 的 per-session 分桶类型别名 */
type PathMap<T> = Map<string, T>
/** Map<sessionId, Map<path, T>> 的 per-session 分桶类型别名（nodeStates/gitOverlay 用） */
type SessionPathMap<T> = Map<string, PathMap<T>>
/** Map<sessionId, T> 的 per-session 单值分桶（tree 用：每 session 一个 FileNode[]） */
type SessionMap<T> = Map<string, T>

// ── detail 多文件 tab 状态（display-containers W3 §6.3 实例层：单值→map，keep-alive 多实例）──

/** 预览加载态 */
export type DetailStatus = 'idle' | 'loading' | 'content' | 'error'

/** 预览视图模式（diff=显示 git patch，preview=显示文件原始内容） */
export type DetailViewMode = 'diff' | 'preview'

/**
 * detail 单文件 tab 实例状态（keep-alive 多实例的「实例」本体）。
 *
 * [display-containers §6.3/§7.1 W3] 旧 useDetailPane 是单值 state（全局单实例）：点新文件即
 * 清空重载，切走再切回不恢复、跨 session 串线。终态改为 per-session Map<path, 实例>：
 * 每个打开的文件是一条独立实例记录，切 tab 不丢滚动位置（scrollTop）与面板内模式态
 * （viewMode diff/preview），已开实例再次命中仅激活、不重载不新增（§6.3 注入语义）。
 */
export interface DetailTabState { // oe-exempt:20261003:framework:类型契约先行——容器/编排/注册表契约层，D1 下游单元即为消费方
  /** 文件路径（tab 实例 key；tab 条显示 basename） */
  path: string
  /** 加载态：'idle' = 已注入待加载（DetailPane 挂载后由 useDetailPane 编排拉起） */
  status: DetailStatus
  /** 文件内容（preview 模式）或 diff patch（diff 模式） */
  content: string
  /** 是否截断（>1MB，file.read 返回） */
  truncated: boolean
  /** 是否二进制文件（git.diff 返回 binary=true） */
  binary: boolean
  /** 错误信息（status='error' 时） */
  error: string
  /** 当前视图模式（per-tab 保持，切 tab 回来不丢） */
  viewMode: DetailViewMode
  /** 该文件是否有 git 改动（决定默认 viewMode：改动→diff，未改动→preview） */
  hasGitChange: boolean
  /** 文件渲染类别（preview 模式渲染器选择依据；diff 模式统一 DiffView） */
  kind: FileKind
  /**
   * 强制 diff 注入（变更集卡 / 消息链接入口）：加载恒走 diff 模式，绕过 gitOverlay
   * 误判（overlay 未刷新时变更文件会被误判 preview）。已开实例再次命中仅激活不改模式。
   */
  forceDiff: boolean
  /** keep-alive 滚动锚点：滚动即存、切 tab 恢复（S4「切 tab 不丢滚动位置」） */
  scrollTop: number
  /**
   * 上次 file.read 回执的 etag（`${mtimeMs}-${size}`，realtime-file-refresh E5/E6 合并形态）。
   * 失效重拉 / 补偿刷新带 ifNoneMatch 短路「未变文件」（P4）；DetailPane imageUrl 追加
   * `?v=<etag>` 驱动图片重载（F17，P-05 处置①）。null = 无 etag（旧 runtime / cwd 外产物
   * 文件的 localFile:read 通道回执无 mtime/size——fact-check N-21，该路径重开 tab 取新）。
   * 内存字段不落盘，随 tab 分区生命周期。
   */
  etag: string | null
}

/** per-session detail 展示分区（打开的 tab 列表（开序）+ 当前激活） */
export interface DetailTabsPartition { // oe-exempt:20261003:framework:类型契约先行——容器/编排/注册表契约层，D1 下游单元即为消费方
  tabs: DetailTabState[]
  activePath: string | null
}

/** 空 tab 列表常量（只读侧缺分区时返回，避免每次新建数组） */
const EMPTY_DETAIL_TABS: DetailTabState[] = []

/** 新 tab 实例（openDetailTab 创建用）：viewMode 初值按 forceDiff，加载时再按 gitOverlay 终判 */
function createDetailTab(path: string, forceDiff: boolean): DetailTabState {
  // reactive 容器契约（ADR-0049 W2 教训）：plain object 的 mutate 不触发下游 computed 重算
  return reactive({
    path,
    status: 'idle' as DetailStatus,
    content: '',
    truncated: false,
    binary: false,
    error: '',
    viewMode: (forceDiff ? 'diff' : 'preview') as DetailViewMode,
    hasGitChange: false,
    kind: detectFileKind(path),
    forceDiff,
    scrollTop: 0,
    etag: null,
  })
}

/** [W2] 文件行数结构：tracked 改动 {add/del}，untracked 降级 {size}，无数据 null */
interface LineStats { // oe-exempt:20261003:framework:类型契约先行——容器/编排/注册表契约层，D1 下游单元即为消费方
  add?: number
  del?: number
  size?: number
}

/**
 * [W28/D-7.2] 可见行数据结构（09 文档 §3.3.2 定案 + 审查修正）。
 * 供 virtua 虚拟滚动消费的扁平行——树仍是 SSOT，本行是渲染派生视图：
 * depth/expanded/childCount/gitStatus/lineStats 全部在派生时预计算，
 * 替代旧递归 FileTreeRow 的 per-row computed（旧实现每行 12 个 computed）。
 *
 * hint 字段为审查修正扩展（09 文档草案未建模，代码现实要求保留）：
 * 旧递归组件对「已展开目录」按 nodeStates 渲染 loading/error/empty 三类子区占位行，
 * 扁平化后必须显式建模，否则展开在途/空目录的 UI 反馈丢失（行为回归）。
 */
export interface VisibleRow { // oe-exempt:20261003:framework:类型契约先行——容器/编排/注册表契约层，D1 下游单元即为消费方
  /** 节点相对路径（SSOT key；hint 行 = 所属目录 path） */
  path: string
  /** 显示名（hint 行为空串） */
  name: string
  /** 节点类型（hint 行恒 'dir'，实际渲染走 hint 分支） */
  type: 'file' | 'dir'
  /** 缩进层级（派生时算好，替代递归 depth prop） */
  depth: number
  /** 目录是否展开（从 expandedPaths 派生） */
  expanded: boolean
  /** 目录可见直接子项数（派生时计数；未加载 children / 文件行恒 0） */
  childCount: number
  /** 文件角标（从 gitOverlay 派生） */
  gitStatus?: GitFileStatus
  /** 行数 +N −M（派生时算好） */
  lineStats?: LineStats
  ignored: boolean
  /**
   * 子区占位行标记（非节点行）：'loading'（展开在途）/ 'error'（展开失败）/
   * 'empty'（已加载空目录）。仅 hint 行非空。
   */
  hint?: 'loading' | 'error' | 'empty'
}

/**
 * 子区占位行 key 前缀（防与真实节点 path 冲突，v-for :key 用）。
 * [W28 审查 Fix-3] 旧前缀（'__loading__' 等）与真实相对路径理论碰撞（POSIX 允许文件名以
 * '__loading__' 开头）——改 'hint:{type}:' 分隔形式：Windows 文件名禁止 ':'，POSIX 相对
 * 路径含 ':' 需 cwd 下真实存在 'hint:loading:…' 前缀文件，碰撞概率趋零（理论残留仅此场景）。
 */
const HINT_KEY_PREFIX: Record<NonNullable<VisibleRow['hint']>, string> = {
  loading: 'hint:loading:',
  error: 'hint:error:',
  empty: 'hint:empty:',
}

/**
 * [W28/D-7.2] 扁平行 v-for 稳定 key：hint 行加类型前缀（与目录行 path 同值时防冲突），
 * 节点行直接用 path。hint 行跨派生稳定（同目录同态 → 同 key），无插删错位。
 */
export function visibleRowKey(row: VisibleRow): string {
  return row.hint ? `${HINT_KEY_PREFIX[row.hint]}${row.path}` : row.path
}

/**
 * 变更路径 → 受影响目录（父目录）：目录项增删改名只影响**父目录**的子项列表，故
 * `a/b.ts` → `a`、`a/b`（目录）→ `a`、顶层 `x.ts` → `''`。与 FileNode.path 同基（'/' 分隔、
 * 无前导斜杠）。
 */
export function parentDirPath(path: string): string {
  const i = path.lastIndexOf('/')
  return i === -1 ? '' : path.slice(0, i)
}

/** 收集树内全部带 children 的目录（path → children），供根刷新时原位搬回。 */
function collectLoadedChildren(nodes: FileNode[], into: Map<string, FileNode[]>): void {
  for (const node of nodes) {
    if (node.type !== 'dir' || node.children === undefined) continue
    into.set(node.path, node.children)
    collectLoadedChildren(node.children, into)
  }
}

/**
 * 把收集到的 children 按 path 搬回新树对应目录（新树中已不存在的目录自然丢弃）。
 * 新鲜优先：file.tree 回执对每个顶层目录已预载一级 children（FileService.listTree），
 * 新节点自带 children 时保留新鲜值、不得被旧树覆盖——只有新节点自身未带 children
 * （二级及更深目录，回执不携带）才从旧树搬回；其后仍递归进 children 为更深的已加载
 * 目录（旧树里的二级展开目录）找回旧 children。
 */
function reattachLoadedChildren(nodes: FileNode[], from: Map<string, FileNode[]>): void {
  for (const node of nodes) {
    if (node.type !== 'dir') continue
    if (node.children === undefined) {
      const children = from.get(node.path)
      if (children !== undefined) node.children = children
    }
    if (node.children) reattachLoadedChildren(node.children, from)
  }
}

/** 遍历树内全部目录节点 path（含顶层目录自身）。 */
function walkDirs(nodes: FileNode[], visit: (dirPath: string) => void): void {
  for (const node of nodes) {
    if (node.type !== 'dir') continue
    visit(node.path)
    if (node.children) walkDirs(node.children, visit)
  }
}

/**
 * [W28/D-7.2] 唯一「树 → 可见行」派生视图生成点（纯函数，零副作用）。
 *
 * 语义 = 旧递归渲染（FileView.visibleNodes 顶层裁 + FileTreeRow 递归子行）的逐行等价：
 * - 顶层：filterText 命中判定（nodeMatchesFilter，仅祖先链保留）；
 * - 子层：展开目录 DFS 展开（懒加载——未加载 children 不产出子行）；
 *   [2026-10-15] ignored 节点不再过滤，全量显示（跟踪态由文件名颜色区分，见
 *   FileTreeRow fnameColorClass；showIgnored 开关随全量显示裁决退役）。
 * - 已展开目录按 nodeStates 渲染 loading/error/empty 占位行（与旧递归一致）。
 *
 * E7-a 更新策略：调用方（FileView）用 computed 包裹，依赖分桶后的细粒度 getter——
 * 展开/折叠/过滤/overlay 变化各触发一次全量重新派生（O(可见行)，懒加载下是「已加载」子集）。
 * [W28 审查 Fix-2] gitOverlay 走 per-session getter 传参（与 getExpanded
 * 同款分桶）：computed 只追踪本 sid 分桶 key，异 sid overlay 回写（split mode 多面板
 * git.status）不触发本 sid 重新派生——依赖 store 侧 setGitOverlay 用响应式 Map 的 keyed
 * set（零整 Map 替换，C2/E15）。
 *
 * @param getTree 取 session 树（computed 内读 store.getTree 触发响应式）
 * @param getExpanded 取 session 展开态 Set
 * @param getGitOverlay 取 session overlay 分桶（无则 undefined；与 getExpanded 同款细粒度分桶）
 * @param filterText 过滤关键词（原始输入，内部 trim/lower）
 * @param sid 目标 session
 * @param getNodeState [审查修正扩展] 取节点加载态（hint 行判定需要；文档草案签名未含）
 */
export function projectVisibleRows(
  getTree: (sid: string) => FileNode[] | undefined,
  getExpanded: (sid: string) => Set<string>,
  getGitOverlay: (sid: string) => Map<string, GitFileStatus> | undefined,
  filterText: string,
  sid: string,
  getNodeState: (sid: string, path: string) => NodeState,
): VisibleRow[] {
  const nodes = getTree(sid)
  if (!nodes) return []

  const q = filterText.trim().toLowerCase()
  const expanded = getExpanded(sid)
  const overlay = getGitOverlay(sid)

  const rows: VisibleRow[] = []

  function lineStatsOf(node: FileNode): LineStats | undefined {
    const git = overlay?.get(node.path)
    if (!git) return undefined
    if (git.additions !== undefined || git.deletions !== undefined) {
      return { add: git.additions, del: git.deletions }
    }
    if (git.status === 'untracked' && node.size !== undefined) {
      return { size: node.size }
    }
    return undefined
  }

  /** 目录可见直接子项（ignored 节点全量显示——徽标计数与展开子层共用单一实现） */
  function visibleChildrenOf(node: FileNode): FileNode[] {
    if (node.type !== 'dir' || !node.children) return []
    return node.children
  }

  function makeRow(node: FileNode, depth: number): VisibleRow {
    return {
      path: node.path,
      name: node.name,
      type: node.type,
      depth,
      expanded: node.type === 'dir' && expanded.has(node.path),
      childCount: visibleChildrenOf(node).length,
      gitStatus: overlay?.get(node.path),
      lineStats: lineStatsOf(node),
      ignored: node.ignored ?? false,
    }
  }

  function makeHint(
    hint: NonNullable<VisibleRow['hint']>,
    dirPath: string,
    depth: number,
  ): VisibleRow {
    // path 保持目录 path（旧 testid `file-tree-loading-<dirPath>` 语义不变）；
    // v-for key 由消费方用 rowKey(row)（hint 前缀 + path）保证与目录行不冲突。
    // [W28 审查 Fix-1] expanded 恒 true：hint 行只在目录已展开时渲染（walk 的
    // expanded.has 分支内），目录必然在 expandedPaths 中。旧递归版 error 行点击 =
    // 折叠（hint 只在已展开目录渲染）；expanded:false 会让 FileView.onToggleRow 走
    // expandNode → error 态重新发请求（重试而非折叠）——true 恢复旧折叠语义。
    return {
      path: dirPath,
      name: '',
      type: 'dir',
      depth,
      expanded: true,
      childCount: 0,
      ignored: false,
      hint,
    }
  }

  function walk(list: FileNode[], depth: number): void {
    for (const node of list) {
      rows.push(makeRow(node, depth))
      if (node.type !== 'dir' || !expanded.has(node.path)) continue
      // 已展开目录的子区：按 nodeStates 渲染占位行或 DFS 子行（与旧递归 FileTreeRow 等价）
      const status = getNodeState(sid, node.path).status
      if (status === 'loading') {
        rows.push(makeHint('loading', node.path, depth + 1))
        continue
      }
      if (status === 'error') {
        rows.push(makeHint('error', node.path, depth + 1))
        continue
      }
      if (node.children) {
        const visibleChildren = visibleChildrenOf(node)
        if (visibleChildren.length === 0) {
          rows.push(makeHint('empty', node.path, depth + 1))
          continue
        }
        walk(visibleChildren, depth + 1)
      }
    }
  }

  let topLevel = nodes
  if (q) topLevel = topLevel.filter((n) => nodeMatchesFilter(n, q))
  walk(topLevel, 0)
  return rows
}

export const useFileTreeStore = defineStore('fileTree', () => {
  // ── State（4 facet per-session + 展示链分区（selectedPaths/detailTabs））──

  /** 文件树缓存：sessionId → 顶层 FileNode[]（dir 的 children 随展开 merge 进去） */
  const tree: Ref<SessionMap<FileNode[]>> = ref(new Map())
  /** 展开态：sessionId → Set<相对路径>（D-019 rehydrate） */
  const expandedPaths: Ref<Map<string, Set<string>>> = ref(new Map())
  /** 节点加载态（D-021 对象化 + per-session）：sessionId → path → NodeState */
  const nodeStates: Ref<SessionPathMap<NodeState>> = ref(new Map())
  /** git 标注 overlay（D-012 树/标注分离 + D-021 per-session）：sessionId → path → GitFileStatus */
  const gitOverlay: Ref<SessionPathMap<GitFileStatus>> = ref(new Map())
  /**
   * [2026-10-15 退役] showIgnored 开关已随「文件树全量显示」裁决删除：ignored 节点始终
   * 显示，跟踪态改由文件名颜色区分（FileTreeRow fnameColorClass）。
   */
  /**
   * 当前选中文件路径（per-session 分区，W3 display-containers §7.1「selectedPath 串线终局解」）。
   * [HISTORICAL] 旧值是全局单值（单选焦点）：A 会话点文件会被 B 会话的 DetailPane 读到（跨会话
   * 串线），且切 session 即丢。现按 sessionId 分桶，各会话各自的选择互不干扰、切回恢复。
   */
  const selectedPaths: Ref<Map<string, string>> = ref(new Map())
  /**
   * detail 多文件 tab 分区（W3 §6.3 实例层）：sessionId → { tabs（开序）, activePath }。
   * 与 tree 等 facet 同款 per-session 分桶；session 删除经 clearSession 精确释放（防大 diff
   * 内容实例泄漏，§11-9 内存锚点）。
   */
  const detailTabs: Ref<Map<string, DetailTabsPartition>> = ref(new Map())
  /** 过滤关键词（#4 文件名过滤） */
  const filterText = ref('')

  /**
   * [prune-adversarial P-01-4] 已驱逐会话标记（驱逐登记 / 重开解除的单一事实源，模块
   * store 内维护——stores 间禁 import，拿不到 chat store 的 messages 分区读口，同
   * useFileChangeInvalidation 的 chat.messages.has 判据不可用）：驱逐回调登记 sid，在途
   * loadTree / expandNode 的迟到回写（useFileTree.ts await 后守卫）据此拦截——否则 await
   * 窗口内驱逐删掉 tree/detailTabs 后，setTree 无条件重建分桶复活树；而该 sid 的 chat
   * messages 分区已删，evictIfNeeded 候选集（迭代 messages keys）不再含它，复活的分桶
   * 再无驱逐点，永久驻留到 deleteSession。重开恢复（loadTree 入口 clearEvictedMark）解除。
   * 非响应式：守卫读在 await 后命令式执行，不参与渲染派生（ADR-0049 响应式容器契约不及）。
   */
  const evictedSids = new Set<string>()

  /**
   * [prune-adversarial wave2 P1-1] 已删除会话标记（clearSession 登记，loadTree 重开解除）：
   * 与 LRU 驱逐标记分轨——clearSession 清驱逐标记（既有语义），在途 loadTree / expandNode /
   * 目录重拉的迟到回写守卫需另判「会话已删」：否则 setNodeState 的 ensure 分支会为已删
   * sid 重建 nodeStates 分桶（复活且无驱逐点，永久驻留）。
   */
  const deletedSids = new Set<string>()

  // ── Getters（per-session 读，默认参数便于 composable 调用）──

  /** 取 session 的文件树（无缓存返回 undefined） */
  function getTree(sessionId: string): FileNode[] | undefined {
    return tree.value.get(sessionId)
  }

  /** 取 session 的展开路径集合（无则空 Set） */
  function getExpanded(sessionId: string): Set<string> {
    return expandedPaths.value.get(sessionId) ?? new Set()
  }

  /** 取节点加载态（无记录默认 unloaded） */
  function getNodeState(sessionId: string, path: string): NodeState {
    return nodeStates.value.get(sessionId)?.get(path) ?? { status: 'unloaded' }
  }

  /** 取节点的 git 标注（无则 undefined） */
  function getGitStatus(sessionId: string, path: string): GitFileStatus | undefined {
    return gitOverlay.value.get(sessionId)?.get(path)
  }

  /**
   * [W28 审查 Fix-2] 取 session 的 git overlay 分桶（无则 undefined）。
   * per-session 细粒度 getter（与 getExpanded 同款分桶模式）：派生视图 computed 经它读本
   * sid 分桶，只追踪该 key——setGitOverlay 的 keyed set 不会让异 sid 更新触发本 sid 重新派生。
   */
  function getGitOverlay(sessionId: string): Map<string, GitFileStatus> | undefined {
    return gitOverlay.value.get(sessionId)
  }

  /** 当前选中文件节点（per-session 查找：selectedPaths 按 session 分桶，tree 同步分桶） */
  function getCurrentFile(sessionId: string): FileNode | null {
    const path = selectedPaths.value.get(sessionId)
    if (!path) return null
    const nodes = tree.value.get(sessionId)
    return nodes ? findNodeByPath(nodes, path) : null
  }

  /** 取 session 的选中文件路径（无则 null） */
  function getSelectedPath(sessionId: string): string | null {
    return selectedPaths.value.get(sessionId) ?? null
  }

  // ── detail 多文件 tab（W3 §6.3 注入语义：未开新增并激活 / 已开仅激活 / 不设上限）──

  /** 取 session 的 detail 分区（无则 undefined——只读侧不隐式建分区） */
  function getDetailPartition(sessionId: string): DetailTabsPartition | undefined {
    return detailTabs.value.get(sessionId)
  }

  /** 取/建 session 的 detail 分区（写侧用；reactive 容器，mutate 触发下游） */
  function detailPartition(sessionId: string): DetailTabsPartition {
    let partition = detailTabs.value.get(sessionId)
    if (!partition) {
      partition = reactive({ tabs: [], activePath: null })
      detailTabs.value.set(sessionId, partition)
    }
    return partition
  }

  /** 取 session 打开的 tab 列表（开序；无则空数组常量） */
  function getDetailTabs(sessionId: string): DetailTabState[] {
    return getDetailPartition(sessionId)?.tabs ?? EMPTY_DETAIL_TABS
  }

  /** 取 session 当前激活 tab 的 path（无则 null） */
  function getDetailActivePath(sessionId: string): string | null {
    return getDetailPartition(sessionId)?.activePath ?? null
  }

  /** 按 path 取 tab 实例（无则 undefined） */
  function getDetailTab(sessionId: string, path: string): DetailTabState | undefined {
    return getDetailPartition(sessionId)?.tabs.find((t) => t.path === path)
  }

  // ── Actions ──

  /** 设置 session 的文件树（首加载或刷新；keyed set 只触发本 sid 读者，C2/E15） */
  function setTree(sessionId: string, nodes: FileNode[]): void {
    tree.value.set(sessionId, nodes)
  }

  /**
   * [D-021] 设置节点加载态——单一原子入口。
   * 同步 set status(+reason) 与结构 merge children（展开成功时），消除「status=loaded 但 children=undefined」
   * 双源不一致态。失败时 set error + reason（code 来自 WS error envelope）。
   *
   * @param sessionId session id
   * @param path 节点相对路径
   * @param state 新状态（status + 可选 reason）
   * @param children 展开成功时的子节点（仅 status='loaded' 时 merge 进 tree；其它状态忽略）
   */
  function setNodeState(
    sessionId: string,
    path: string,
    state: NodeState,
    children?: FileNode[],
  ): void {
    // 1. 更新 nodeStates（per-session 分桶；keyed set 只触发本 sid 读者，C2/E15）
    if (!nodeStates.value.has(sessionId)) {
      nodeStates.value.set(sessionId, new Map())
    }
    nodeStates.value.get(sessionId)!.set(path, state)

    // 2. loaded 态时 merge children 进 tree（原子同 step，消除双源不一致）
    if (state.status === 'loaded' && children) {
      mergeChildren(sessionId, path, children)
    }
  }

  /**
   * merge 子节点到 tree 的指定路径下（展开成功的结构更新）。
   * 顶层 path='' 时直接替换 session 的顶层 nodes。
   */
  function mergeChildren(sessionId: string, path: string, children: FileNode[]): void {
    if (path === '') {
      tree.value.set(sessionId, children)
      return
    }
    const nodes = tree.value.get(sessionId)
    if (!nodes) return
    const target = findNodeByPath(nodes, path)
    if (target && target.type === 'dir') {
      // 深响应式树内的属性赋值：仅触发本 sid 树内该节点的读者（C2/E15 零整表替换）
      target.children = children
    }
  }

  /**
   * 顶层根的原位刷新（realtime-file-refresh E8 / F12：顶层增删改名后重拉 file.tree，保展开态）。
   * 直接 setTree 会丢掉已展开目录懒加载来的 children（file.tree 只带一级子）——展开中的目录会
   * 变成「展开但无子行」。故把旧树中已加载的 children 按 path 搬进新树（原位替换语义同
   * mergeChildren）——新鲜优先：新 nodes 已自带的 children（file.tree 对顶层目录预载的一级
   * 子）保留不覆盖，只对回执未带 children 的目录搬回旧值；顶层列表本身的变化由新 nodes 反映；
   * 已不在树中的展开路径 graceful 移除
   * （D-019 rehydrate 同款）。被搬入的 children 若自身也陈旧，由同一轮失效帧对该目录的
   * 重拉（all:true 对全部展开目录重拉 / 子路径事件的父目录重拉）覆盖。
   */
  function mergeRootTree(sessionId: string, nodes: FileNode[]): void {
    const previous = tree.value.get(sessionId)
    if (previous) {
      const loadedChildren = new Map<string, FileNode[]>()
      collectLoadedChildren(previous, loadedChildren)
      reattachLoadedChildren(nodes, loadedChildren)
    }
    tree.value.set(sessionId, nodes)
    // graceful 移除已删路径的展开态（T1.7 同款）
    for (const path of getExpanded(sessionId)) {
      if (!findNodePath(nodes, path)) removeExpanded(sessionId, path)
    }
  }

  /** 记录展开路径（D-019 rehydrate；keyed set 只触发本 sid 读者，C2/E15） */
  function addExpanded(sessionId: string, path: string): void {
    if (!expandedPaths.value.has(sessionId)) {
      expandedPaths.value.set(sessionId, new Set())
    }
    expandedPaths.value.get(sessionId)!.add(path)
  }

  /** 移除展开路径（折叠） */
  function removeExpanded(sessionId: string, path: string): void {
    expandedPaths.value.get(sessionId)?.delete(path)
  }

  /**
   * 设置选中文件路径（per-session）+ 注入 detail tab（W3 注入语义单一入口）。
   *
   * 「点文件 → 展示文件详情」的唯一写入口：选中态（树行高亮）与 detail 展示态（tab 实例）
   * 同点落位，注入同步发生——旧链路依赖 useDetailPane 的 watch(selectedPath)（组件挂载才存在），
   * 从 git tab / 消息链接等 DetailPane 未挂载的入口点文件会丢注入；现由本 action 同步写 tab 分区，
   * DetailPane 只是分区的视图（挂载后拉起待加载实例）。
   *
   * 注入语义（§6.3）：命中未开文件 = 新增 tab 并激活；命中已开文件 = 仅激活（不重载不新增）；
   * 不设打开上限。
   *
   * @param sessionId 归属会话（点击上下文的会话；null = 无会话（landing 等），no-op）
   * @param path 选中文件路径（null = 清除该会话选中态，不动 tab）
   */
  function selectFile(sessionId: string | null, path: string | null): void {
    if (!sessionId) return
    if (path === null) {
      selectedPaths.value.delete(sessionId)
      return
    }
    selectedPaths.value.set(sessionId, path)
    openDetailTab(sessionId, path)
  }

  /**
   * 注入一个 detail tab（§6.3 注入语义）。
   *
   * @param opts.forceDiff 强制 diff 模式（变更集卡/消息链接入口，绕过 gitOverlay 误判）。
   *   已开未加载（status='idle'）的实例升级为 diff；在途加载（'loading'/'error'）的模式修正
   *   由 useDetailPane.ensureDiffMode 收敛（事件序无关，作废重新拉取）；已展示内容的实例仅激活
   *   （用户可见的已开 tab 不被改模式，§6.3）。
   */
  function openDetailTab(sessionId: string, path: string, opts?: { forceDiff?: boolean }): void {
    const partition = detailPartition(sessionId)
    const existing = partition.tabs.find((t) => t.path === path)
    if (existing) {
      partition.activePath = path
      if (opts?.forceDiff && existing.status === 'idle') {
        existing.forceDiff = true
        existing.viewMode = 'diff'
      }
      return
    }
    // 不设打开上限（同编辑器 tab 惯例）——内存锚点见 display-containers §11-9
    partition.tabs = [...partition.tabs, createDetailTab(path, opts?.forceDiff ?? false)]
    partition.activePath = path
  }

  /** 激活已开 tab（不存在则 no-op；不重载——keep-alive 实例状态原样保持） */
  function activateDetailTab(sessionId: string, path: string): void {
    const partition = getDetailPartition(sessionId)
    if (!partition || !partition.tabs.some((t) => t.path === path)) return
    partition.activePath = path
  }

  /**
   * 关闭 tab：激活者关闭时激活右邻（无则左邻，全关则空态）；关闭选中文件同步清选中态
   * （防树行高亮悬空 + 防 DetailPane 重挂载时把已关 tab 复活）。
   */
  function closeDetailTab(sessionId: string, path: string): void {
    const partition = getDetailPartition(sessionId)
    if (!partition) return
    const idx = partition.tabs.findIndex((t) => t.path === path)
    if (idx < 0) return
    partition.tabs = partition.tabs.filter((t) => t.path !== path)
    if (partition.activePath === path) {
      const next = partition.tabs[idx] ?? partition.tabs[idx - 1] ?? null
      partition.activePath = next ? next.path : null
    }
    if (getSelectedPath(sessionId) === path) {
      selectedPaths.value.delete(sessionId)
    }
  }

  /**
   * 更新 tab 实例字段（加载回写/模式切换/滚动锚点）。分区或 tab 不存在则 no-op——
   * 迟到的 RPC 回写不得复活已删 session 的分区（同 useSessionScopedState.updateFor 的 D-B2-1 口径）。
   */
  function updateDetailTab(sessionId: string, path: string, patch: Partial<DetailTabState>): void {
    const tab = getDetailTab(sessionId, path)
    if (!tab) return
    Object.assign(tab, patch)
  }

  /** 设置 git overlay（per-session，git.status 变化时只更新 overlay 不触发树重建） */
  function setGitOverlay(sessionId: string, statuses: GitFileStatus[]): void {
    const map: PathMap<GitFileStatus> = new Map()
    for (const s of statuses) {
      map.set(s.path, s)
    }
    // [W28 审查 Fix-2] keyed set 替代整体替换外层 ref：set(sid) 只触发本 sid key 的追踪者——
    // 派生视图 computed（经 getGitOverlay(sid) 读本分桶）不被异 sid 回写触发（split mode
    // 多面板 git.status 互不干扰，E7-a 细粒度分桶前提；C2/E15 零整表替换）。
    gitOverlay.value.set(sessionId, map)
  }

  /** 设置过滤关键词（#4） */
  function setFilter(text: string): void {
    filterText.value = text
  }

  /**
   * [K-9] 跨 store 失效接口——标相关目录节点 loaded→invalidated（D-017；realtime-file-refresh E8
   * 扩展为父目录链语义）。
   *
   * 失效范围 = 每条变更路径的**父目录**（目录项增删改名只影响父目录的子项列表：文件 `a/b.ts`
   * → `a`；目录 `a/b` → `a`；顶层 `x.ts` → `''` 顶层根）**∪ 该路径自身（仅当它是展开中的目录）**：
   * 目录路径上的 rename 事件是歧义的（条目变化 / 元数据变化 / 子项事件被 FSEvents 合并到目录——
   * darwin 实测 `chmod 000 dir` 与刚建的子文件合并只报 `rename dir`），对展开中目录多拉一次自身
   * （一次 RPC）让「目录自身不可读」能落 error 占位（T8）；未展开目录不拉。
   * 去重后返回受影响目录列表供调用方决定哪些立即重拉（展开中的目录）。无 nodeState 记录的目录也登记
   * invalidated：首加载的一级子目录自带 children 但无记录，不登记则下一次展开会按「unloaded 且有
   * children」复用陈旧列表。loading / error 态不动（在途加载自带新结果；error 态的重试归用户交互或
   * 下一次失效）。供 composable 派发（useFileTree.applyInvalidation），store 不自行监听（stores 间禁止 import）。
   *
   * @returns 受影响的目录路径（去重，含 '' 表示顶层根）
   */
  function invalidate(sessionId: string, paths: string[]): string[] {
    const sessionStates = ensureNodeStates(sessionId)
    const expanded = expandedPaths.value.get(sessionId)
    const affected: string[] = []
    const mark = (dir: string): void => {
      if (affected.includes(dir)) return
      affected.push(dir)
      const current = sessionStates.get(dir)
      if (current === undefined || current.status === 'loaded' || current.status === 'invalidated') {
        sessionStates.set(dir, { status: 'invalidated' })
      }
    }
    for (const p of paths) {
      mark(parentDirPath(p))
      if (expanded?.has(p)) mark(p)
    }
    return affected
  }

  /**
   * 全量失效（realtime-file-refresh：`file:changed{all:true}` 路径集超上限折叠）：树内全部目录
   * 节点标 invalidated（含无记录的一级子目录，理由同 invalidate），调用方随后对顶层根与
   * 展开中目录重拉；未展开目录在下次展开时按 invalidated 分支重发请求。
   */
  function invalidateAllDirs(sessionId: string): void {
    const sessionStates = ensureNodeStates(sessionId)
    const nodes = tree.value.get(sessionId)
    if (!nodes) return
    walkDirs(nodes, (dir) => {
      const current = sessionStates.get(dir)
      if (current === undefined || current.status === 'loaded' || current.status === 'invalidated') {
        sessionStates.set(dir, { status: 'invalidated' })
      }
    })
  }

  /** 该 session 全部仍在树中的展开目录路径（失效帧 all:true 的重拉目标；已删路径的陈旧展开记录不进） */
  function liveExpandedDirs(sessionId: string): string[] {
    const nodes = tree.value.get(sessionId)
    const out: string[] = []
    if (!nodes) return out
    for (const path of getExpanded(sessionId)) {
      if (findNodePath(nodes, path)) out.push(path)
    }
    return out
  }

  function ensureNodeStates(sessionId: string): PathMap<NodeState> {
    let sessionStates = nodeStates.value.get(sessionId)
    if (!sessionStates) {
      sessionStates = new Map()
      nodeStates.value.set(sessionId, sessionStates)
    }
    return sessionStates
  }

  /**
   * [E5/缺陷 D] LRU 驱逐释放可重建分桶（triggerSessionEvictions 逐主 sid 调）：
   * tree（可重拉重建）+ detailTabs（只读文件内容缓存，重开重拉）随驱逐释放；
   * expandedPaths/selectedPaths/nodeStates/gitOverlay 是廉价 UI/元状态，驱逐保留
   * （用户切回时展开态/选中态不丢；树重拉后 nodeStates 根节点随 loadTree 重置）。
   * 与 clearSession（deleteSession 永久销毁全量释放）分层。
   *
   * 注册在 store setup 内：Pinia setup 每 Pinia 实例只跑一次，生产无重复注册；
   * 测试/HMR 反复建实例会向模块级 registry 塞废弃闭包，$unregisterEviction 供卸载
   * Pinia 时反注册（与 turn-expansion $unregisterCleanup 同款，ADR-0049 cleanup 机制对称）。
   */
  let unregisterEviction: (() => void) | null = registerSessionEviction((sid) => {
    tree.value.delete(sid)
    detailTabs.value.delete(sid)
    evictedSids.add(sid) // [prune-adversarial P-01-4] 迟到回写守卫标记，见集合注释
  })

  /** 清理 session 的所有状态（session 删除时；keyed delete 只通知本 sid 读者，detail tab 实例含大 diff 内容随分区精确释放） */
  function clearSession(sessionId: string): void {
    tree.value.delete(sessionId)
    expandedPaths.value.delete(sessionId)
    nodeStates.value.delete(sessionId)
    gitOverlay.value.delete(sessionId)
    selectedPaths.value.delete(sessionId)
    detailTabs.value.delete(sessionId)
    evictedSids.delete(sessionId) // [prune-adversarial P-01-4] 永久销毁后标记无意义，防集合残留
    deletedSids.add(sessionId) // [prune-adversarial wave2 P1-1] 迟到回写守卫（会话已删，loadTree 重开解除）
  }

  /**
   * [prune-adversarial P-01-4] 该会话是否处于已驱逐（未重开）状态。
   * 消费方 = useFileTree.loadTree / expandNode 的 await 后迟到回写守卫。
   */
  function isSessionEvicted(sessionId: string): boolean {
    return evictedSids.has(sessionId)
  }

  /**
   * [prune-adversarial P-01-4] 解除驱逐标记（重开恢复：loadTree 入口调用——用户主动重新
   * 拉树即分区重新驻留意图，后续回写放行）。未登记键 delete 幂等 no-op。
   */
  function clearEvictedMark(sessionId: string): void {
    evictedSids.delete(sessionId)
  }

  /**
   * [prune-adversarial wave2 P1-1] 该会话是否已被删除（未重开）。
   * 消费方 = useFileTree 的 await 后迟到回写守卫（与驱逐守卫并列）。
   */
  function isSessionDeleted(sessionId: string): boolean {
    return deletedSids.has(sessionId)
  }

  /** [prune-adversarial wave2 P1-1] 重开恢复解除删除标记（loadTree 入口调用）。 */
  function clearDeletedMark(sessionId: string): void {
    deletedSids.delete(sessionId)
  }

  return {
    // state
    tree,
    expandedPaths,
    nodeStates,
    gitOverlay,
    selectedPaths,
    detailTabs,
    filterText,
    // getters
    getCurrentFile,
    getSelectedPath,
    getDetailTabs,
    getDetailActivePath,
    getDetailTab,
    getTree,
    getExpanded,
    getNodeState,
    getGitStatus,
    getGitOverlay,
    // actions
    setTree,
    setNodeState,
    mergeChildren,
    mergeRootTree,
    addExpanded,
    removeExpanded,
    selectFile,
    openDetailTab,
    activateDetailTab,
    closeDetailTab,
    updateDetailTab,
    setGitOverlay,
    setFilter,
    invalidate,
    invalidateAllDirs,
    liveExpandedDirs,
    clearSession,
    isSessionEvicted,
    clearEvictedMark,
    isSessionDeleted,
    clearDeletedMark,
    /** 反注册驱逐回调（测试/HMR/卸载 Pinia 实例时调，避免模块级 registry 累积废弃闭包） */
    $unregisterEviction: () => {
      unregisterEviction?.()
      unregisterEviction = null
    },
  }
})
