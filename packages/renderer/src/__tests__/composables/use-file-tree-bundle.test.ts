// @vitest-environment node

/**
 * features/file-tree 族单测合并产物（useFileTree + watchFileChangesForInvalidation）。
 *
 * 机械合并产物（同目录合并；源文件见各节横幅「← 原路径」）。两源文件同为 node 环境、
 * 唯一 mock 目标同为 '@/api'（useFileTree 的工厂是 git.status 需求的超集，mockGitStatus
 * 单例共享，各节 beforeEach vi.clearAllMocks 重置）。useFileTree 节的原模块级 beforeEach
 * 随节下沉进外层 describe（作用域不变：仅本节用例吃到）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/composables/use-file-tree-bundle.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { watch, nextTick, ref } from 'vue'
import type { FileNode, FileChange, GitFileStatus, GitStatusResult, Message } from '@taiji/shared'
import { triggerSessionEvictions } from '@taiji/core'
import { useFileTree } from '@/composables/features/file-tree/useFileTree'
import { watchFileChangesForInvalidation } from '@/composables/features/file-tree/useFileChangeInvalidation'
import { useFileTreeStore } from '@/stores/fileTree'
import { useChatStore } from '@/stores/chat'

// mock @/api 门面（useFileTree 经 `import { file as fileApi, git as gitApi } from '@/api'` 依赖）
const mockFileTree = vi.fn()
const mockFileExpand = vi.fn()
const mockGitStatus = vi.fn()
vi.mock('@/api', () => ({ project: { load: vi.fn().mockResolvedValue({ projects: [], activeProjectId: '' }) },
  file: {
    tree: (...args: unknown[]) => mockFileTree(...args),
    expand: (...args: unknown[]) => mockFileExpand(...args),
  },
  git: { status: (...args: unknown[]) => mockGitStatus(...args) },
}))

// ======================================================================
// ← src/__tests__/composables/useFileTree.test.ts
// ======================================================================

describe('useFileTree', () => {
/**
 * useFileTree composable 单测（#3，T2.3/T2.4/T2.5 + loadTree 编排）。
 *
 * 覆盖：
 * - T2.3 loading 幂等去重（loading 态再点 → 不发新请求）
 * - T2.4 expand 在途切 session → stale 丢弃（sessionId 校验）
 * - T2.5 error 重试（error 态折叠再展开 → 重发）
 * - loadTree 已缓存 rehydrate（不重请求）
 * - loadTree 未缓存并行拉 file.tree + git.status（Promise.allSettled）
 *
 * mock 策略：vi.mock('@/api') 聚合门面（VITE_MOCK=true 下 @/api 导出的是 mockApi，
 * 故必须直接 mock 门面 file/git 命名空间，而非 @/api/domains/* 子模块）。
 *
 * 运行：pnpm --filter @taiji/frontend run test -- src/__tests__/composables/useFileTree.test.ts
 */

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
})

describe('useFileTree.loadTree 编排', () => {
  it('未缓存 → 并行拉 file.tree + git.status，setTree + setGitOverlay', async () => {
    const nodes = [{ path: 'src', name: 'src', type: 'dir' }]
    mockFileTree.mockResolvedValueOnce(nodes)
    mockGitStatus.mockResolvedValueOnce({
      sessionId: 's1', isRepo: true, files: [{ path: 'src/x.ts', xyCode: ' M', status: 'modified' }],
      stagedCount: 0, unstagedCount: 1, stats: { add: 0, del: 0 }, hasConflict: false,
    })

    const { loadTree } = useFileTree()
    const store = useFileTreeStore()
    await loadTree('s1')

    expect(mockFileTree).toHaveBeenCalledWith('s1')
    expect(store.getTree('s1')).toEqual(nodes)
    expect(store.getGitStatus('s1', 'src/x.ts')?.status).toBe('modified')
    expect(store.getNodeState('s1', '').status).toBe('loaded')
  })

  it('T2.7 git.status 失败（rejected）→ overlay 空，树仍渲染', async () => {
    const nodes = [{ path: 'a.ts', name: 'a.ts', type: 'file' }]
    mockFileTree.mockResolvedValueOnce(nodes)
    mockGitStatus.mockRejectedValueOnce(new Error('git unavailable'))

    const { loadTree } = useFileTree()
    const store = useFileTreeStore()
    await loadTree('s1')

    expect(store.getTree('s1')).toEqual(nodes) // 树仍渲染
    expect(store.getGitStatus('s1', 'a.ts')).toBeUndefined() // overlay 空
  })

  it('RD-5#3 git.status 失败（rejected）→ 降级正确且 console.warn 留痕（含 sid）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const nodes = [{ path: 'a.ts', name: 'a.ts', type: 'file' }]
    mockFileTree.mockResolvedValueOnce(nodes)
    mockGitStatus.mockRejectedValueOnce(new Error('git unavailable'))

    const { loadTree } = useFileTree()
    const store = useFileTreeStore()
    await loadTree('s1')

    // 降级本身不变：树渲染、overlay 空
    expect(store.getTree('s1')).toEqual(nodes)
    expect(store.getGitStatus('s1', 'a.ts')).toBeUndefined()
    // 留痕：「角标缺失」与「git 挂了」此前不可分（红线 1）
    const texts = warnSpy.mock.calls.map((c: unknown[]) => String(c[0])).join('\n')
    expect(texts).toContain('s1')
    warnSpy.mockRestore()
  })

  it('T2.9 非 git 仓库（isRepo=false）→ 不设 overlay', async () => {
    mockFileTree.mockResolvedValueOnce([{ path: 'x', name: 'x', type: 'file' }])
    mockGitStatus.mockResolvedValueOnce({
      sessionId: 's1', isRepo: false, files: [],
      stagedCount: 0, unstagedCount: 0, stats: { add: 0, del: 0 }, hasConflict: false,
    })

    const { loadTree } = useFileTree()
    const store = useFileTreeStore()
    await loadTree('s1')

    expect(store.getTree('s1')).toHaveLength(1)
    expect(store.getGitStatus('s1', 'x')).toBeUndefined()
  })

  it('file.tree 失败 → setNodeState error + reason', async () => {
    mockFileTree.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'permission_denied' }))
    mockGitStatus.mockResolvedValueOnce({ isRepo: false, files: [], stagedCount: 0, unstagedCount: 0, stats: { add: 0, del: 0 }, hasConflict: false })

    const { loadTree } = useFileTree()
    const store = useFileTreeStore()
    await loadTree('s1')

    expect(store.getNodeState('s1', '').status).toBe('error')
    expect(store.getNodeState('s1', '').reason).toBe('permission_denied')
  })

  it('已缓存 → rehydrate，不重请求', async () => {
    const store = useFileTreeStore()
    store.setTree('s1', [{ path: 'a', name: 'a', type: 'file' }])
    store.addExpanded('s1', 'src')

    const { loadTree } = useFileTree()
    await loadTree('s1')

    expect(mockFileTree).not.toHaveBeenCalled() // 不重请求
  })
})

describe('useFileTree.expandNode T2.3/T2.4/T2.5', () => {
  it('loaded → 复用缓存不重请求', async () => {
    const store = useFileTreeStore()
    store.setTree('s1', [{ path: 'src', name: 'src', type: 'dir' }])
    store.setNodeState('s1', 'src', { status: 'loaded' }, [{ path: 'src/x', name: 'x', type: 'file' }])

    const { expandNode } = useFileTree()
    await expandNode('s1', 'src')

    expect(mockFileExpand).not.toHaveBeenCalled()
    expect(store.getExpanded('s1').has('src')).toBe(true)
  })

  it('T2.3 loading → 幂等去重（不发新请求）', async () => {
    const store = useFileTreeStore()
    store.setNodeState('s1', 'src', { status: 'loading' })

    const { expandNode } = useFileTree()
    await expandNode('s1', 'src')

    expect(mockFileExpand).not.toHaveBeenCalled()
  })

  it('unloaded → 发请求 + setNodeState loaded + children merge', async () => {
    const store = useFileTreeStore()
    store.setTree('s1', [{ path: 'src', name: 'src', type: 'dir' }])
    const children = [{ path: 'src/a.ts', name: 'a.ts', type: 'file' }]
    mockFileExpand.mockResolvedValueOnce(children)

    const { expandNode } = useFileTree()
    await expandNode('s1', 'src')

    expect(mockFileExpand).toHaveBeenCalledWith('s1', 'src')
    expect(store.getNodeState('s1', 'src').status).toBe('loaded')
    expect(store.getTree('s1')![0].children).toEqual(children)
  })

  it('T2.5 error → 重试（error 态再 expand 发新请求）', async () => {
    const store = useFileTreeStore()
    store.setTree('s1', [{ path: 'src', name: 'src', type: 'dir' }])
    store.setNodeState('s1', 'src', { status: 'error', reason: 'timeout' })

    const children = [{ path: 'src/b.ts', name: 'b.ts', type: 'file' }]
    mockFileExpand.mockResolvedValueOnce(children)

    const { expandNode } = useFileTree()
    await expandNode('s1', 'src')

    expect(mockFileExpand).toHaveBeenCalledWith('s1', 'src') // 重发
    expect(store.getNodeState('s1', 'src').status).toBe('loaded') // 重试成功
  })

  it('expand 失败 → setNodeState error + reason', async () => {
    const store = useFileTreeStore()
    store.setTree('s1', [{ path: 'src', name: 'src', type: 'dir' }])
    mockFileExpand.mockRejectedValueOnce(Object.assign(new Error('out'), { code: 'out_of_cwd' }))

    const { expandNode } = useFileTree()
    await expandNode('s1', 'src')

    expect(store.getNodeState('s1', 'src').status).toBe('error')
    expect(store.getNodeState('s1', 'src').reason).toBe('out_of_cwd')
  })

  // V8 实测 bug 回归锁定（runtime 重启后文件树点击零反馈）：断开期间 expand promise
  // 被 reject（request 层 send-fail 立即 reject 或 use-connection rejectAll）后，
  // loading 态必须复位为 error，且后续点击不被 inFlight/loading 幂等去重拦截。
  // nodeState.status 是 FileView 渲染 loading/error 图标的依据（用户可见）。
  it('V8 断开恢复：expand 在途时连接断开（promise reject）→ loading 复位为 error → 二次 expand 重发可达', async () => {
    const store = useFileTreeStore()
    store.setTree('s1', [{ path: 'packages', name: 'packages', type: 'dir' }])
    // 第一次 expand 挂起在途——模拟请求已发出、runtime 被 kill（promise 未 settle）
    let rejectInFlight: ((e: Error) => void) | undefined
    mockFileExpand.mockImplementationOnce(
      () => new Promise<FileNode[]>((_resolve, reject) => { rejectInFlight = reject }),
    )

    const { expandNode } = useFileTree()
    const first = expandNode('s1', 'packages')
    await Promise.resolve() // 等 markInFlight + setNodeState(loading) 同步生效
    expect(store.getNodeState('s1', 'packages').status).toBe('loading') // 用户看到 loading

    // WS 断开：在途 promise 被 reject（pending.rejectAll / send-fail reject 的下游效果）
    rejectInFlight!(Object.assign(new Error('ws closed'), { code: 'disconnected' }))
    await first

    // loading 复位为 error：用户看到错误态而非永久 spinner，点击不再被拦截
    expect(store.getNodeState('s1', 'packages').status).toBe('error')
    expect(store.getNodeState('s1', 'packages').reason).toBe('disconnected')

    // 重连成功后二次点击：新请求可达（不被 inFlight/loading 残留吞掉），成功展开
    mockFileExpand.mockResolvedValueOnce([{ path: 'packages/core', name: 'core', type: 'dir' }])
    await expandNode('s1', 'packages')
    expect(mockFileExpand).toHaveBeenCalledTimes(2)
    expect(store.getNodeState('s1', 'packages').status).toBe('loaded')
    expect(store.getExpanded('s1').has('packages')).toBe(true)
  })

  it('V8 断开窗口：请求发出时 WS 已非 OPEN（request 层立即 reject）→ error 态 → 二次点击重试成功', async () => {
    const store = useFileTreeStore()
    store.setTree('s1', [{ path: 'packages', name: 'packages', type: 'dir' }])
    // request.command 对 send false 立即 reject（code='disconnected'）——mock 在 api 门面
    // 模拟其下游效果：expand promise 同步失败
    mockFileExpand.mockRejectedValueOnce(Object.assign(new Error('transport unavailable'), { code: 'disconnected' }))

    const { expandNode } = useFileTree()
    await expandNode('s1', 'packages')

    // 不悬挂：立即进入 error 态（用户可见），而非停在 loading 拦截后续点击
    expect(store.getNodeState('s1', 'packages').status).toBe('error')

    // 重连后重试成功
    mockFileExpand.mockResolvedValueOnce([{ path: 'packages/ui', name: 'ui', type: 'dir' }])
    await expandNode('s1', 'packages')
    expect(mockFileExpand).toHaveBeenCalledTimes(2)
    expect(store.getNodeState('s1', 'packages').status).toBe('loaded')
  })
})

describe('useFileTree P-01-4 驱逐守卫（迟到回写拦截）', () => {
  /** 最小 GitStatusResult fixture（isRepo=false → loadTree 跳过 overlay 回写）。 */
  const noRepoStatus = (sid: string): GitStatusResult => ({
    sessionId: sid, isRepo: false, files: [],
    stagedCount: 0, unstagedCount: 0, stats: { add: 0, del: 0 }, hasConflict: false,
  })

  it('在途 loadTree 期间驱逐 → 迟到回写被拦（tree 不复活、标记保留）', async () => {
    const store = useFileTreeStore()
    let resolveTree: (nodes: FileNode[]) => void = () => {}
    mockFileTree.mockImplementationOnce(
      () => new Promise<FileNode[]>((resolve) => { resolveTree = resolve }),
    )
    mockGitStatus.mockResolvedValueOnce(noRepoStatus('s-ev'))
    const { loadTree } = useFileTree()
    const pending = loadTree('s-ev')
    // await 窗口内触发 LRU 驱逐回调（fileTree 驱逐联动：删分桶 + 登记标记）
    triggerSessionEvictions('s-ev')
    resolveTree([{ path: 'a.ts', name: 'a.ts', type: 'file' }])
    await pending
    // 迟到回写被拦：分桶不复活（否则该 sid 的 messages 分区已删，复活的 tree 无驱逐点永久驻留）
    expect(store.getTree('s-ev')).toBeUndefined()
    expect(store.isSessionEvicted('s-ev')).toBe(true)
  })

  it('驱逐后重开 loadTree 解除标记，回写恢复', async () => {
    const store = useFileTreeStore()
    triggerSessionEvictions('s-re')
    expect(store.isSessionEvicted('s-re')).toBe(true)
    mockFileTree.mockResolvedValueOnce([{ path: 'b.ts', name: 'b.ts', type: 'file' }])
    mockGitStatus.mockResolvedValueOnce(noRepoStatus('s-re'))
    const { loadTree } = useFileTree()
    await loadTree('s-re')
    expect(store.getTree('s-re')).toEqual([{ path: 'b.ts', name: 'b.ts', type: 'file' }])
    expect(store.isSessionEvicted('s-re')).toBe(false)
  })

  it('在途 expandNode 期间驱逐 → 迟到回写被拦（children merge 不复活 tree 分桶）', async () => {
    const store = useFileTreeStore()
    store.setTree('s-ex', [{ path: 'src', name: 'src', type: 'dir' }])
    let resolveExpand: (children: FileNode[]) => void = () => {}
    mockFileExpand.mockImplementationOnce(
      () => new Promise<FileNode[]>((resolve) => { resolveExpand = resolve }),
    )
    const { expandNode } = useFileTree()
    const pending = expandNode('s-ex', 'src')
    triggerSessionEvictions('s-ex')
    resolveExpand([{ path: 'src/x.ts', name: 'x.ts', type: 'file' }])
    await pending
    // 驱逐删了分桶，迟到回写被拦未复活（setNodeState loaded 会 mergeChildren 重建 tree）
    expect(store.getTree('s-ex')).toBeUndefined()
    expect(store.getNodeState('s-ex', 'src').status).not.toBe('loaded')
  })

  // [prune-review R2] 驱逐保留 nodeStates（E5：廉价 UI 状态），await 前写的 'loading' 必须在拦截
  // 时复位——否则重开后同目录再点走幂等去重直接 return，永久转圈。
  it('R2：在途 expandNode 被驱逐拦截后 loading 态复位，重开后再点能重发请求', async () => {
    const store = useFileTreeStore()
    store.setTree('s-r2', [{ path: 'src', name: 'src', type: 'dir' }])
    let resolveExpand: (children: FileNode[]) => void = () => {}
    mockFileExpand.mockImplementationOnce(
      () => new Promise<FileNode[]>((resolve) => { resolveExpand = resolve }),
    )
    const { expandNode, loadTree } = useFileTree()
    const pending = expandNode('s-r2', 'src')
    triggerSessionEvictions('s-r2')
    resolveExpand([{ path: 'src/x.ts', name: 'x.ts', type: 'file' }])
    await pending
    expect(store.getNodeState('s-r2', 'src').status).toBe('unloaded')
    // 重开 + 再点同目录 → 必须重发请求（loading 残留时 mockFileExpand 不再被调）
    mockFileTree.mockResolvedValueOnce([{ path: 'src', name: 'src', type: 'dir' }])
    mockGitStatus.mockResolvedValueOnce(noRepoStatus('s-r2'))
    await loadTree('s-r2')
    mockFileExpand.mockResolvedValueOnce([{ path: 'src/y.ts', name: 'y.ts', type: 'file' }])
    mockFileExpand.mockClear()
    await expandNode('s-r2', 'src')
    expect(mockFileExpand).toHaveBeenCalledWith('s-r2', 'src')
    expect(store.getNodeState('s-r2', 'src').status).toBe('loaded')
  })
})

describe('useFileTree.setFilter W15/D-7.1 过滤防抖', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    // 清掉模块级 pending timer，避免跨用例触发（filterText 是全局单值）
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('防抖窗口内连续 setFilter 只触发一次 store.filterText 更新（trailing 取最后一次）', () => {
    const store = useFileTreeStore()
    const { setFilter } = useFileTree()

    // 过滤重算的触发源是 store.filterText（FileView.visibleNodes 依赖它），watch 计次数
    // flush:'sync' 保证同步断言能读到回调计数（默认 pre 是微任务调度）
    let filterCommits = 0
    watch(
      () => store.filterText,
      () => {
        filterCommits++
      },
      { flush: 'sync' },
    )

    // 模拟连续击键 's' → 'st' → 'sto' → 'store'
    setFilter('s')
    setFilter('st')
    setFilter('sto')
    setFilter('store')

    // 防抖窗口内：store 未被写（过滤零重算）
    expect(store.filterText).toBe('')
    expect(filterCommits).toBe(0)

    vi.advanceTimersByTime(200)

    // trailing：只透传最后一次，且只触发一次
    expect(store.filterText).toBe('store')
    expect(filterCommits).toBe(1)
  })

  it('超过防抖间隔的两次输入各自触发（间隔 200ms 以上不合并）', () => {
    const store = useFileTreeStore()
    const { setFilter } = useFileTree()

    setFilter('src')
    vi.advanceTimersByTime(200)
    expect(store.filterText).toBe('src')

    setFilter('lib')
    vi.advanceTimersByTime(200)
    expect(store.filterText).toBe('lib')
  })

  it('模块级聚合：多个 useFileTree 实例（split mode 多 panel）连续 setFilter 仍只触发一次', () => {
    const store = useFileTreeStore()
    const panelA = useFileTree()
    const panelB = useFileTree()

    let filterCommits = 0
    watch(
      () => store.filterText,
      () => {
        filterCommits++
      },
      { flush: 'sync' },
    )

    panelA.setFilter('a-query')
    panelB.setFilter('b-query')

    expect(store.filterText).toBe('')
    vi.advanceTimersByTime(200)
    expect(store.filterText).toBe('b-query') // 后到者胜（与旧直通行为终态一致）
    expect(filterCommits).toBe(1)
  })

  it('对外签名不变：setFilter 同步返回 void', () => {
    const { setFilter } = useFileTree()
    expect(setFilter('x')).toBeUndefined()
  })
})
})

// ======================================================================
// ← src/__tests__/composables/useFileChangeInvalidation.test.ts
// ======================================================================

describe('useFileChangeInvalidation', () => {
/**
 * watchFileChangesForInvalidation 单测（W19 / D-9 ready 帧驱动失效 + overlay 回写）。
 *
 * 背景：W11（R-16）已把 watch source 迁到 per-sid 内层 ref；W19（D-9 / R-23）在其上加
 * 业务判定——回调扫尾部消息的 changeSetStatus（存于 chatStore.changeSetStatuses Map，
 * 经 applyFileChanges 写入），仅 ready 转变时执行两职责：
 * - 职责一：ready 清单 paths → onInvalidate（目录/搜索缓存失效）
 * - 职责二：debounce 300ms → git.status RPC → fileTreeStore.setGitOverlay（W15 预聚合联动）
 *
 * 锁定行为：
 * - token 路径（text commit / accumulating 中间帧）零 RPC / 零 onInvalidate 副作用
 *   （watch 回调可触发，P-D9-3 探针口径：零副作用非零回调）
 * - ready 触发失效且清单精确（仅该 ready 变更集的 fileChanges，非全消息重扫）
 * - 同文件二次修改（第二个 ready 含同 path）再次失效（比旧 diff 语义更准）
 * - debounce 窗口内多次 ready 只发一次 git.status RPC
 * - setGitOverlay 回写后 overlay 反映新状态（回写拦防：孤儿分桶不重建）
 * - E9-b RPC 失败降级不写 overlay；E9-c 回写落捕获 sid 分桶
 * - W19 review Fix-1：debounce 窗口内 deleteSession（分桶+分区已销毁）后 timer 到点
 *   不重建孤儿 gitOverlay 分桶
 * - 异 sid 分区替换不触发（W11 触发收敛回归）；sid 切换重置快照（切回重失效）
 *
 * mock 策略：vi.mock('@/api')（git.status）+ fake timers（300ms debounce）+ 真实
 * chat/fileTree store（pinia）——失效与 overlay 走真实 store 链路。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/composables/useFileChangeInvalidation.test.ts
 */

/** 构造 complete 消息（assistant 可带 fileChanges） */
function msg(id: string, role: 'user' | 'assistant', fileChanges?: FileChange[]): Message {
  return { id, role, content: id, status: 'complete', timestamp: 1, ...(fileChanges ? { fileChanges } : {}) }
}

function fc(filePath: string): FileChange {
  return { filePath, status: 'modified' }
}

function gitFile(path: string): GitFileStatus {
  return { path, xyCode: ' M', status: 'modified', additions: 1, deletions: 1 }
}

function gitStatusReply(sid: string, files: GitFileStatus[]): GitStatusResult {
  return { sessionId: sid, isRepo: true, stagedCount: 0, unstagedCount: files.length, stats: { add: 1, del: 1 }, hasConflict: false, files }
}

describe('watchFileChangesForInvalidation（W19/D-9：ready 帧驱动失效 + overlay 回写）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('token 路径零副作用：text commit 与 accumulating 中间帧不触发 onInvalidate / git.status', async () => {
    vi.useFakeTimers()
    try {
      const chatStore = useChatStore()
      mockGitStatus.mockResolvedValue(gitStatusReply('s1', []))
      chatStore.setMessages('s1', [msg('u1', 'user'), msg('a1', 'assistant')])

      const onInvalidate = vi.fn()
      const unwatch = watchFileChangesForInvalidation(ref('s1'), onInvalidate)
      try {
        // token 路径 1：text commit（数组替换，内容变化）
        chatStore.setMessages('s1', [msg('u1', 'user'), { ...msg('a1', 'assistant'), content: 'partial tok' }])
        await nextTick()
        // token 路径 2：accumulating 中间帧（fileChanges 增长但 status 非 ready）
        chatStore.applyFileChanges('s1', 'a1', [fc('src/a.ts')], 'accumulating', false)
        await nextTick()
        chatStore.applyFileChanges('s1', 'a1', [fc('src/a.ts'), fc('src/b.ts')], 'accumulating', false)
        await nextTick()

        // 越过整个 debounce 窗口：零失效回调、零 RPC（watch 回调允许触发，但零副作用）
        await vi.advanceTimersByTimeAsync(1000)
        expect(onInvalidate).not.toHaveBeenCalled()
        expect(mockGitStatus).not.toHaveBeenCalled()
      } finally {
        unwatch()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('ready 转变触发失效且清单精确：仅该 ready 变更集的 fileChanges（非全消息重扫）', async () => {
    vi.useFakeTimers()
    try {
      const chatStore = useChatStore()
      mockGitStatus.mockResolvedValue(gitStatusReply('s1', []))
      // 历史消息带 fileChanges 但无 ready 状态（如 hydrate 回填）：不得混入失效清单
      chatStore.setMessages('s1', [msg('a0', 'assistant', [fc('stale/old.ts')]), msg('u1', 'user'), msg('a1', 'assistant')])
      await vi.advanceTimersByTimeAsync(0)

      const onInvalidate = vi.fn()
      const unwatch = watchFileChangesForInvalidation(ref('s1'), onInvalidate)
      try {
        // accumulating → ready（turn 终态全集）
        chatStore.applyFileChanges('s1', 'a1', [fc('src/a.ts')], 'accumulating', false)
        await nextTick()
        expect(onInvalidate).not.toHaveBeenCalled()

        chatStore.applyFileChanges('s1', 'a1', [fc('src/a.ts'), fc('src/b.ts')], 'ready', true)
        await nextTick()
        expect(onInvalidate).toHaveBeenCalledTimes(1)
        // 清单 = ready 帧的 fileChanges（精确到本变更集），不含 stale/old.ts
        expect(new Set(onInvalidate.mock.calls[0][1])).toEqual(new Set(['src/a.ts', 'src/b.ts']))
        expect(onInvalidate.mock.calls[0][0]).toBe('s1')

        // ready 后重复 commit（无新 ready）不再失效
        chatStore.setMessages('s1', [msg('a0', 'assistant', [fc('stale/old.ts')]), msg('u1', 'user'), { ...msg('a1', 'assistant'), content: 'done' }])
        await nextTick()
        expect(onInvalidate).toHaveBeenCalledTimes(1)
      } finally {
        unwatch()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('同文件二次修改（第二个 ready 含同 path）再次失效（清单语义优于旧 diff 语义）', async () => {
    vi.useFakeTimers()
    try {
      const chatStore = useChatStore()
      mockGitStatus.mockResolvedValue(gitStatusReply('s1', []))
      chatStore.setMessages('s1', [msg('u1', 'user'), msg('a1', 'assistant')])
      const onInvalidate = vi.fn()
      const unwatch = watchFileChangesForInvalidation(ref('s1'), onInvalidate)
      try {
        // turn 1：改 src/a.ts → ready
        chatStore.applyFileChanges('s1', 'a1', [fc('src/a.ts')], 'ready', true)
        await nextTick()
        expect(onInvalidate).toHaveBeenCalledTimes(1)

        // turn 2：新消息再次改 src/a.ts（旧 lastPaths diff 语义会跳过同 path）
        chatStore.setMessages('s1', [msg('u1', 'user'), msg('a1', 'assistant'), msg('u2', 'user'), msg('a2', 'assistant')])
        await nextTick()
        chatStore.applyFileChanges('s1', 'a2', [fc('src/a.ts')], 'ready', true)
        await nextTick()
        expect(onInvalidate).toHaveBeenCalledTimes(2)
        expect(onInvalidate).toHaveBeenLastCalledWith('s1', ['src/a.ts'])
      } finally {
        unwatch()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('debounce 300ms：窗口内两次 ready 只发一次 git.status RPC，回写取最后一次', async () => {
    vi.useFakeTimers()
    try {
      const chatStore = useChatStore()
      const fileTreeStore = useFileTreeStore()
      mockGitStatus.mockResolvedValue(gitStatusReply('s1', [gitFile('src/a.ts')]))
      chatStore.setMessages('s1', [msg('u1', 'user'), msg('a1', 'assistant')])
      const onInvalidate = vi.fn()
      const unwatch = watchFileChangesForInvalidation(ref('s1'), onInvalidate)
      try {
        chatStore.applyFileChanges('s1', 'a1', [fc('src/a.ts')], 'ready', true)
        await nextTick()
        // 第二个 ready 进窗口（新 turn）：debounce 重置，只保留最后一次
        chatStore.setMessages('s1', [msg('u1', 'user'), msg('a1', 'assistant'), msg('u2', 'user'), msg('a2', 'assistant')])
        await nextTick()
        chatStore.applyFileChanges('s1', 'a2', [fc('src/b.ts')], 'ready', true)
        await nextTick()

        await vi.advanceTimersByTimeAsync(299)
        expect(mockGitStatus).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(mockGitStatus).toHaveBeenCalledTimes(1)
        expect(mockGitStatus).toHaveBeenCalledWith('s1')

        // 回写生效（W15 联动见下一条，此处先断言 overlay 非空）
        expect(fileTreeStore.getGitStatus('s1', 'src/a.ts')).toBeDefined()
      } finally {
        unwatch()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('overlay 回写联动：setGitOverlay 后 overlay 反映新状态（E14：dirChangeCounts 死代码已删，回写观测改走 getGitStatus）', async () => {
    vi.useFakeTimers()
    try {
      const chatStore = useChatStore()
      const fileTreeStore = useFileTreeStore()
      mockGitStatus.mockResolvedValue(gitStatusReply('s1', [gitFile('src/a.ts'), gitFile('src/lib/b.ts')]))
      chatStore.setMessages('s1', [msg('u1', 'user'), msg('a1', 'assistant')])
      const unwatch = watchFileChangesForInvalidation(ref('s1'), vi.fn())
      try {
        // 回写前 overlay 为空（E14：W15 预聚合随死代码删除，回写观测改走 getGitStatus）
        expect(fileTreeStore.getGitStatus('s1', 'src/a.ts')).toBeUndefined()

        chatStore.applyFileChanges('s1', 'a1', [fc('src/a.ts')], 'ready', true)
        await nextTick()
        await vi.advanceTimersByTimeAsync(300)

        // overlay 回写：ready 变更集的 git.status 结果全量落桶
        expect(fileTreeStore.getGitStatus('s1', 'src/a.ts')).toBeDefined()
        expect(fileTreeStore.getGitStatus('s1', 'src/lib/b.ts')).toBeDefined()
      } finally {
        unwatch()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('E9-b 降级：git.status reject 时不写 overlay 不抛；职责一（失效）不依赖 RPC 照常执行', async () => {
    vi.useFakeTimers()
    try {
      const chatStore = useChatStore()
      const fileTreeStore = useFileTreeStore()
      mockGitStatus.mockRejectedValue(new Error('not a repo'))
      chatStore.setMessages('s1', [msg('u1', 'user'), msg('a1', 'assistant')])
      const onInvalidate = vi.fn()
      const unwatch = watchFileChangesForInvalidation(ref('s1'), onInvalidate)
      try {
        chatStore.applyFileChanges('s1', 'a1', [fc('src/a.ts')], 'ready', true)
        await nextTick()
        expect(onInvalidate).toHaveBeenCalledTimes(1) // 职责一先行（本地清单，RPC 无关）

        await vi.advanceTimersByTimeAsync(300)
        expect(mockGitStatus).toHaveBeenCalledTimes(1)
        // overlay 保持旧值（未写入）
        expect(fileTreeStore.getGitStatus('s1', 'src/a.ts')).toBeUndefined()
      } finally {
        unwatch()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('E9-c stale 竞态：debounce 到点前切 session，回写仍落原 sid 分桶（不串新 session）', async () => {
    vi.useFakeTimers()
    try {
      const chatStore = useChatStore()
      const fileTreeStore = useFileTreeStore()
      mockGitStatus.mockResolvedValue(gitStatusReply('s1', [gitFile('src/a.ts')]))
      chatStore.setMessages('s1', [msg('u1', 'user'), msg('a1', 'assistant')])
      chatStore.setMessages('s2', [msg('u1', 'user'), msg('a1', 'assistant')])

      const sidRef = ref('s1')
      const unwatch = watchFileChangesForInvalidation(sidRef, vi.fn())
      try {
        chatStore.applyFileChanges('s1', 'a1', [fc('src/a.ts')], 'ready', true)
        await nextTick()
        // RPC 在途前切到 s2
        sidRef.value = 's2'
        await nextTick()
        await vi.advanceTimersByTimeAsync(300)

        // 回写落捕获的 s1 桶，s2 不受影响
        expect(fileTreeStore.getGitStatus('s1', 'src/a.ts')).toBeDefined()
        expect(fileTreeStore.getGitStatus('s2', 'src/a.ts')).toBeUndefined()
      } finally {
        unwatch()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('W11 触发收敛回归：异 sid 分区替换（含 ready 帧）不触发本 watcher', async () => {
    vi.useFakeTimers()
    try {
      const chatStore = useChatStore()
      mockGitStatus.mockResolvedValue(gitStatusReply('s2', []))
      chatStore.setMessages('s1', [msg('u1', 'user'), msg('a1', 'assistant')])
      chatStore.setMessages('s2', [msg('u1', 'user'), msg('a1', 'assistant')])

      const onInvalidate = vi.fn()
      const unwatch = watchFileChangesForInvalidation(ref('s1'), onInvalidate)
      try {
        // s2 的 ready 帧分区替换：不触发 s1 watcher
        chatStore.applyFileChanges('s2', 'a1', [fc('x.ts')], 'ready', true)
        await nextTick()
        await vi.advanceTimersByTimeAsync(0)
        expect(onInvalidate).not.toHaveBeenCalled()

        // s1 自身 ready 仍正常触发（watcher 未被误杀）
        chatStore.applyFileChanges('s1', 'a1', [fc('src/a.ts')], 'ready', true)
        await nextTick()
        expect(onInvalidate).toHaveBeenCalledTimes(1)
        expect(onInvalidate).toHaveBeenCalledWith('s1', ['src/a.ts'])
        await vi.advanceTimersByTimeAsync(300) // flush 挂起 timer，防跨测试泄漏
      } finally {
        unwatch()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('W19 review Fix-1：debounce 窗口内 deleteSession，timer 到点不重建已销毁 sid 的 overlay 分桶', async () => {
    vi.useFakeTimers()
    try {
      const chatStore = useChatStore()
      const fileTreeStore = useFileTreeStore()
      mockGitStatus.mockResolvedValue(gitStatusReply('s1', [gitFile('src/a.ts')]))
      chatStore.setMessages('s1', [msg('u1', 'user'), msg('a1', 'assistant')])
      const unwatch = watchFileChangesForInvalidation(ref('s1'), vi.fn())
      try {
        chatStore.applyFileChanges('s1', 'a1', [fc('src/a.ts')], 'ready', true)
        await nextTick()

        // debounce 窗口内销毁 session（模拟 useSidebar cleanupSessionState 的销毁序列：
        // fileTree clearSession 删分桶 + chat disposeSession 删 messages 分区）
        fileTreeStore.clearSession('s1')
        chatStore.disposeSession('s1')

        await vi.advanceTimersByTimeAsync(300)
        // RPC 正常发出（检查在其后），但回写被拦：孤儿 gitOverlay 分桶不重建
        expect(mockGitStatus).toHaveBeenCalledTimes(1)
        expect(fileTreeStore.gitOverlay.has('s1')).toBe(false)
      } finally {
        unwatch()
      }
    } finally {
      vi.useRealTimers()
    }
  })

  it('sid 切换重置快照：切走再切回，尾部 ready 重新失效（对齐切回全量语义）', async () => {
    vi.useFakeTimers()
    try {
      const chatStore = useChatStore()
      mockGitStatus.mockResolvedValue(gitStatusReply('s1', []))
      chatStore.setMessages('s1', [msg('u1', 'user'), msg('a1', 'assistant')])
      chatStore.setMessages('s2', [msg('u1', 'user'), msg('a1', 'assistant')])

      const sidRef = ref('s1')
      const onInvalidate = vi.fn()
      const unwatch = watchFileChangesForInvalidation(sidRef, onInvalidate)
      try {
        chatStore.applyFileChanges('s1', 'a1', [fc('src/a.ts')], 'ready', true)
        await nextTick()
        await vi.advanceTimersByTimeAsync(300) // flush 首次回写
        expect(onInvalidate).toHaveBeenCalledTimes(1)

        // 切到 s2 再切回 s1：无新帧，但快照重置 → 尾部 ready 重新失效
        sidRef.value = 's2'
        await nextTick()
        expect(onInvalidate).toHaveBeenCalledTimes(1) // s2 无 ready
        sidRef.value = 's1'
        await nextTick()
        expect(onInvalidate).toHaveBeenCalledTimes(2)
        expect(onInvalidate).toHaveBeenLastCalledWith('s1', ['src/a.ts'])
        await vi.advanceTimersByTimeAsync(300) // flush 切回触发的回写
        expect(mockGitStatus).toHaveBeenCalledTimes(2)
      } finally {
        unwatch()
      }
    } finally {
      vi.useRealTimers()
    }
  })
})
})
