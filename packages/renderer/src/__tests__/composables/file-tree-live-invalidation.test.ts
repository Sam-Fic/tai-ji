/**
 * 文件树实时失效单测（realtime-file-refresh 设计实体 E7 / E8 / E11，trunk 枝）。
 *
 * mock 型：@/api 门面（file.tree / file.expand / git.status）替身；core transport events 走真实模块
 * （events.on / dispatchSession 为纯内存分发，无网络）。覆盖：
 * - store：invalidate 父目录链（文件 → 父目录、目录 → 父目录、顶层 → 根；预载一级目录也登记；
 *   loading / error 不动；返回受影响目录去重）/ invalidateAllDirs / mergeRootTree 保展开目录
 *   children + graceful 移除已删展开路径 / liveExpandedDirs
 * - useFileTree.applyInvalidation：展开中目录立即重拉、未展开目录只标记（下次展开重发）、顶层变更
 *   走 mergeRootTree、all:true 全量重拉、重拉不翻 loading、失败落 error 态且保持展开
 * - 尾随重拉队列：在途期间多次失效 → settle 后恰一次补拉（1 跑 + 1 排，零 timer）；在途期间用户
 *   展开 → 立即展开不另发请求
 * - setupLiveInvalidation：组件 setup 内订阅 file:changed → 按 path 裁决重拉；.git/ 路径忽略；
 *   畸形帧丢弃 + warn；异 sid 帧不串
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/composables/file-tree-live-invalidation.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, nextTick, ref } from 'vue'
import { mount, type VueWrapper } from '@vue/test-utils'
import { dispatchSession } from '@taiji/core/transport/api'
import type { FileNode } from '@taiji/shared'
import { useFileTree } from '@/composables/features/file-tree/useFileTree'
import { useFileTreeStore } from '@/stores/fileTree'

const mockFileTree = vi.fn()
const mockFileExpand = vi.fn()
const mockGitStatus = vi.fn()
vi.mock('@/api', () => ({
  project: { load: vi.fn().mockResolvedValue({ projects: [], activeProjectId: '' }) },
  file: {
    tree: (...args: unknown[]) => mockFileTree(...args),
    expand: (...args: unknown[]) => mockFileExpand(...args),
  },
  git: { status: (...args: unknown[]) => mockGitStatus(...args) },
}))

function dir(path: string, children?: FileNode[]): FileNode {
  return { path, name: path.split('/').pop() ?? path, type: 'dir', children }
}
function file(path: string): FileNode {
  return { path, name: path.split('/').pop() ?? path, type: 'file' }
}
const notRepo = { sessionId: 's1', isRepo: false, files: [], stagedCount: 0, unstagedCount: 0, hasConflict: false }

/**
 * 装配一棵已加载并展开两层的树：
 *   src（展开，预载 children）/ src/lib（展开，懒加载 children: util.ts）/ docs（折叠，预载 children）
 */
async function seedTree(sid = 's1') {
  const store = useFileTreeStore()
  mockFileTree.mockResolvedValueOnce([dir('src', [dir('src/lib'), file('src/index.ts')]), dir('docs', [file('docs/a.md')]), file('README.md')])
  mockGitStatus.mockResolvedValueOnce(notRepo)
  mockFileExpand.mockResolvedValueOnce([file('src/lib/util.ts')])
  const { loadTree, expandNode } = useFileTree()
  await loadTree(sid)
  await expandNode(sid, 'src')
  await expandNode(sid, 'src/lib')
  mockFileTree.mockClear()
  mockFileExpand.mockClear()
  return store
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
})

describe('fileTreeStore.invalidate 父目录链（E8）', () => {
  it('文件 → 父目录；目录 → 父目录；顶层 → 根；同父去重并返回受影响目录', () => {
    const store = useFileTreeStore()
    store.setTree('s1', [dir('src', [dir('src/lib')]), dir('docs', [file('docs/a.md')])])
    store.setNodeState('s1', '', { status: 'loaded' })
    store.setNodeState('s1', 'src/lib', { status: 'loaded' })

    const affected = store.invalidate('s1', ['src/lib/new.ts', 'src/lib/old.ts', 'src/lib', 'README.md', 'docs/renamed'])
    expect(affected).toEqual(['src/lib', 'src', '', 'docs'])
    expect(store.getNodeState('s1', 'src/lib').status).toBe('invalidated')
    expect(store.getNodeState('s1', 'src').status).toBe('invalidated')
    expect(store.getNodeState('s1', '').status).toBe('invalidated')
    // 预载一级目录（有 children、无 nodeState 记录）也登记 invalidated：下次展开走重发而非复用陈旧列表
    expect(store.getNodeState('s1', 'docs').status).toBe('invalidated')
  })

  it('变更路径本身是展开中目录 → 自身也标 invalidated 并进受影响列表（目录事件歧义：chmod / 合并的子项事件）', () => {
    const store = useFileTreeStore()
    store.setTree('s1', [dir('src', [dir('src/lib')]), dir('docs', [file('docs/a.md')])])
    store.setNodeState('s1', 'src/lib', { status: 'loaded' })
    store.setNodeState('s1', 'docs', { status: 'loaded' })
    store.addExpanded('s1', 'src/lib') // 展开中；docs 未展开
    expect(store.invalidate('s1', ['src/lib'])).toEqual(['src', 'src/lib'])
    expect(store.getNodeState('s1', 'src/lib').status).toBe('invalidated')
    // 未展开目录自身的事件只影响父目录
    expect(store.invalidate('s1', ['docs'])).toEqual([''])
    expect(store.getNodeState('s1', 'docs').status).toBe('loaded')
    // 文件路径（非目录）即便同名也不会在 expandedPaths 中 → 只标父目录
    expect(store.invalidate('s1', ['README.md'])).toEqual([''])
  })

  it('loading / error 态不动（在途加载自带新结果；error 归重试路径）', () => {
    const store = useFileTreeStore()
    store.setNodeState('s1', 'src', { status: 'loading' })
    store.setNodeState('s1', 'docs', { status: 'error', reason: 'permission_denied' })
    store.invalidate('s1', ['src/x.ts', 'docs/y.ts'])
    expect(store.getNodeState('s1', 'src')).toEqual({ status: 'loading' })
    expect(store.getNodeState('s1', 'docs')).toEqual({ status: 'error', reason: 'permission_denied' })
  })

  it('invalidateAllDirs：树内全部目录标 invalidated（含预载目录），文件不动', () => {
    const store = useFileTreeStore()
    store.setTree('s1', [dir('src', [dir('src/lib', [file('src/lib/a.ts')])]), file('README.md')])
    store.setNodeState('s1', 'src/lib', { status: 'loading' })
    store.invalidateAllDirs('s1')
    expect(store.getNodeState('s1', 'src').status).toBe('invalidated')
    expect(store.getNodeState('s1', 'src/lib').status).toBe('loading')
  })
})

describe('fileTreeStore.mergeRootTree（顶层原位刷新保展开态，F12）', () => {
  it('一级目录新回执自带 children（新鲜优先）：保留全部新 children，不用旧树缓存覆盖', () => {
    const store = useFileTreeStore()
    store.setTree('s1', [dir('src', [file('src/a.ts')])])
    store.mergeRootTree('s1', [dir('src', [file('src/a.ts'), file('src/b.ts')])])
    expect(store.getTree('s1')![0]!.children?.map((n) => n.path)).toEqual(['src/a.ts', 'src/b.ts'])
  })

  it('新回执未带 children 的深层目录才搬回旧缓存；一级目录自带新鲜 children 时深层旧缓存仍可搬回', () => {
    const store = useFileTreeStore()
    store.setTree('s1', [dir('src', [dir('src/lib', [file('src/lib/util.ts')])])])
    store.setNodeState('s1', 'src/lib', { status: 'loaded' })
    store.addExpanded('s1', 'src/lib')
    store.mergeRootTree('s1', [dir('src', [dir('src/lib'), file('src/new.ts')])])
    const src = store.getTree('s1')![0]!
    expect(src.children?.map((n) => n.path)).toEqual(['src/lib', 'src/new.ts'])
    expect(src.children?.[0]?.children?.map((n) => n.path)).toEqual(['src/lib/util.ts'])
  })

  it('新顶层节点反映变化；已展开目录的 children 按 path 搬回；已删路径的展开记录 graceful 移除', () => {
    const store = useFileTreeStore()
    store.setTree('s1', [dir('src', [dir('src/lib', [file('src/lib/util.ts')])]), dir('gone', [file('gone/x.ts')])])
    store.setNodeState('s1', 'src', { status: 'loaded' })
    store.setNodeState('s1', 'src/lib', { status: 'loaded' })
    store.addExpanded('s1', 'src')
    store.addExpanded('s1', 'src/lib')
    store.addExpanded('s1', 'gone')

    store.mergeRootTree('s1', [dir('src'), file('new.txt'), dir('fresh')])
    const tree = store.getTree('s1')!
    // 顺序由 runtime 决定（sortNodes），store 原样接收
    expect(tree.map((n) => n.path)).toEqual(['src', 'new.txt', 'fresh'])
    // 懒加载来的二级 children 原位保留（file.tree 只带一级子，直接替换会丢）
    const src = tree[0]!
    expect(src.children?.map((n) => n.path)).toEqual(['src/lib'])
    expect(src.children?.[0]?.children?.map((n) => n.path)).toEqual(['src/lib/util.ts'])
    expect(store.getNodeState('s1', 'src/lib').status).toBe('loaded')
    expect([...store.getExpanded('s1')].sort()).toEqual(['src', 'src/lib'])
  })
})

describe('useFileTree.applyInvalidation（展开中目录立即重拉，未展开只标记）', () => {
  it('变更在展开中目录 → 恰一次 expand 重拉该目录；状态不翻 loading；children 原位替换', async () => {
    const store = await seedTree()
    const before = store.getTree('s1')![0]!.children![0]!.children
    mockFileExpand.mockImplementation(async (_sid: string, path: string) => {
      expect(path).toBe('src/lib')
      return [file('src/lib/util.ts'), file('src/lib/new.ts')]
    })
    const { applyInvalidation } = useFileTree()
    const pending = (() => {
      applyInvalidation('s1', ['src/lib/new.ts'], false)
      return store.getNodeState('s1', 'src/lib').status
    })()
    // 在途期间不翻 loading（翻则子行卸载、滚动跳变）；invalidated 仍渲染现有 children
    expect(pending).toBe('invalidated')
    expect(store.getTree('s1')![0]!.children![0]!.children).toBe(before)
    await vi.waitFor(() => expect(mockFileExpand).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(store.getNodeState('s1', 'src/lib').status).toBe('loaded'))
    expect(store.getTree('s1')![0]!.children![0]!.children?.map((n) => n.path)).toEqual(['src/lib/util.ts', 'src/lib/new.ts'])
    expect(store.getExpanded('s1').has('src/lib')).toBe(true)
    // 展开中的 src 不是受影响目录，不重拉
    expect(mockFileExpand).toHaveBeenCalledTimes(1)
  })

  it('变更在未展开目录 → 零 RPC，目录标 invalidated；之后展开走重发（不复用预载陈旧 children）', async () => {
    const store = await seedTree()
    const { applyInvalidation, expandNode } = useFileTree()
    applyInvalidation('s1', ['docs/new.md'], false)
    expect(mockFileExpand).not.toHaveBeenCalled()
    expect(mockFileTree).not.toHaveBeenCalled()
    expect(store.getNodeState('s1', 'docs').status).toBe('invalidated')

    mockFileExpand.mockResolvedValueOnce([file('docs/a.md'), file('docs/new.md')])
    await expandNode('s1', 'docs')
    expect(mockFileExpand).toHaveBeenCalledTimes(1)
    expect(mockFileExpand).toHaveBeenCalledWith('s1', 'docs')
    expect(store.getTree('s1')![1]!.children?.map((n) => n.path)).toEqual(['docs/a.md', 'docs/new.md'])
    expect(store.getExpanded('s1').has('docs')).toBe(true)
  })

  it('顶层变更 → file.tree 重拉根；mergeRootTree 保留展开目录 children；新文件出现在首层', async () => {
    const store = await seedTree()
    mockFileTree.mockResolvedValueOnce([dir('src'), dir('docs', [file('docs/a.md')]), file('README.md'), file('new.txt')])
    const { applyInvalidation } = useFileTree()
    applyInvalidation('s1', ['new.txt'], false)
    await vi.waitFor(() => expect(store.getTree('s1')!.some((n) => n.path === 'new.txt')).toBe(true))
    expect(mockFileTree).toHaveBeenCalledTimes(1)
    expect(mockFileExpand).not.toHaveBeenCalled()
    expect(store.getExpanded('s1').has('src')).toBe(true)
    expect(store.getExpanded('s1').has('src/lib')).toBe(true)
    expect(store.getTree('s1')![0]!.children?.[0]?.children?.[0]?.path).toBe('src/lib/util.ts')
    expect(store.getNodeState('s1', '').status).toBe('loaded')
  })

  it('all:true → 根 + 全部展开中目录各重拉一次；未展开目录只标记', async () => {
    const store = await seedTree()
    mockFileTree.mockResolvedValue([dir('src'), dir('docs', [file('docs/a.md')])])
    mockFileExpand.mockResolvedValue([])
    const { applyInvalidation } = useFileTree()
    applyInvalidation('s1', [], true)
    await vi.waitFor(() => expect(store.getNodeState('s1', 'src/lib').status).toBe('loaded'))
    expect(mockFileTree).toHaveBeenCalledTimes(1)
    expect(new Set(mockFileExpand.mock.calls.map((c) => c[1]))).toEqual(new Set(['src', 'src/lib']))
    expect(store.getNodeState('s1', 'docs').status).toBe('invalidated')
  })

  it('重拉失败 → 目录落 error 态（既有占位行语义）且保持展开；其余目录不受影响', async () => {
    const store = await seedTree()
    mockFileExpand.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'permission_denied' }))
    const { applyInvalidation } = useFileTree()
    applyInvalidation('s1', ['src/lib/new.ts'], false)
    await vi.waitFor(() => expect(store.getNodeState('s1', 'src/lib').status).toBe('error'))
    expect(store.getNodeState('s1', 'src/lib').reason).toBe('permission_denied')
    expect(store.getExpanded('s1').has('src/lib')).toBe(true)
    expect(store.getNodeState('s1', 'src').status).toBe('loaded')
    // error 态下再次失效（如下一次事件）照常重试
    mockFileExpand.mockResolvedValueOnce([file('src/lib/util.ts')])
    applyInvalidation('s1', ['src/lib/another.ts'], false)
    await vi.waitFor(() => expect(store.getNodeState('s1', 'src/lib').status).toBe('loaded'))
  })

  it('树未加载（无 tree 分桶）→ 零副作用', () => {
    const { applyInvalidation } = useFileTree()
    applyInvalidation('sX', ['a.ts'], false)
    expect(mockFileTree).not.toHaveBeenCalled()
    expect(mockFileExpand).not.toHaveBeenCalled()
    expect(useFileTreeStore().getNodeState('sX', '')).toEqual({ status: 'unloaded' })
  })
})

describe('尾随重拉队列（1 跑 + 1 排，零 timer，E7）', () => {
  it('在途期间连续 3 次失效 → 放行后恰一次补拉；总 RPC = 2；终态 = 最后一次结果', async () => {
    const store = await seedTree()
    let releaseFirst: (v: FileNode[]) => void = () => {}
    let calls = 0
    mockFileExpand.mockImplementation(() => {
      calls += 1
      if (calls === 1) return new Promise<FileNode[]>((resolve) => { releaseFirst = resolve })
      return Promise.resolve([file('src/lib/util.ts'), file('src/lib/a.ts'), file('src/lib/b.ts'), file('src/lib/c.ts')])
    })
    const { applyInvalidation } = useFileTree()
    try {
      applyInvalidation('s1', ['src/lib/a.ts'], false)
      applyInvalidation('s1', ['src/lib/b.ts'], false)
      applyInvalidation('s1', ['src/lib/c.ts'], false)
      await nextTick()
      expect(mockFileExpand).toHaveBeenCalledTimes(1)
    } finally {
      releaseFirst([file('src/lib/util.ts')])
    }
    await vi.waitFor(() => expect(mockFileExpand).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(store.getNodeState('s1', 'src/lib').status).toBe('loaded'))
    expect(store.getTree('s1')![0]!.children![0]!.children?.map((n) => n.path)).toEqual(['src/lib/util.ts', 'src/lib/a.ts', 'src/lib/b.ts', 'src/lib/c.ts'])
  })

  it('在途重拉期间用户折叠再展开同目录 → 立即展开、不另发请求、不登记补拉', async () => {
    const store = await seedTree()
    let release: (v: FileNode[]) => void = () => {}
    mockFileExpand.mockImplementationOnce(() => new Promise<FileNode[]>((resolve) => { release = resolve }))
    const { applyInvalidation, expandNode, collapseNode } = useFileTree()
    try {
      applyInvalidation('s1', ['src/lib/x.ts'], false)
      expect(mockFileExpand).toHaveBeenCalledTimes(1)
      collapseNode('s1', 'src/lib')
      expect(store.getExpanded('s1').has('src/lib')).toBe(false)
      await expandNode('s1', 'src/lib')
      expect(store.getExpanded('s1').has('src/lib')).toBe(true)
      expect(mockFileExpand).toHaveBeenCalledTimes(1)
    } finally {
      release([file('src/lib/util.ts')])
    }
    await vi.waitFor(() => expect(store.getNodeState('s1', 'src/lib').status).toBe('loaded'))
    // 补拉轮不应出现（用户展开不是新失效）
    await new Promise((r) => setTimeout(r, 0))
    expect(mockFileExpand).toHaveBeenCalledTimes(1)
  })
})

describe('setupLiveInvalidation（file:changed 帧订阅）', () => {
  let wrapper: VueWrapper | null = null
  const wrappers: VueWrapper[] = []

  function mountSubscriber(sid: string) {
    wrapper = mount(defineComponent({
      setup() {
        const { setupLiveInvalidation } = useFileTree()
        setupLiveInvalidation(ref(sid))
        return () => h('div')
      },
    }))
    wrappers.push(wrapper)
    return wrapper
  }

  it('帧按 path 裁决：命中展开中目录 → 重拉；.git/ 路径树忽略；异 sid 帧不串', async () => {
    const store = await seedTree()
    mountSubscriber('s1')
    mockFileExpand.mockResolvedValue([file('src/lib/util.ts'), file('src/lib/live.ts')])
    dispatchSession('s1', {
      type: 'file:changed',
      payload: { sessionId: 's1', changes: [{ type: 'rename', path: '.git/index' }, { type: 'rename', path: 'src/lib/live.ts' }] },
    })
    await vi.waitFor(() => expect(mockFileExpand).toHaveBeenCalledTimes(1))
    expect(mockFileExpand).toHaveBeenCalledWith('s1', 'src/lib')
    await vi.waitFor(() => expect(store.getTree('s1')![0]!.children![0]!.children?.some((n) => n.path === 'src/lib/live.ts')).toBe(true))
    // 只有 .git 路径的帧：树零 RPC
    mockFileExpand.mockClear()
    dispatchSession('s1', { type: 'file:changed', payload: { sessionId: 's1', changes: [{ type: 'rename', path: '.git/HEAD' }] } })
    await nextTick()
    expect(mockFileExpand).not.toHaveBeenCalled()
    // 另一 session 的帧不经本订阅（events 按 sid 路由）
    dispatchSession('s2', { type: 'file:changed', payload: { sessionId: 's2', changes: [{ type: 'rename', path: 'src/lib/other.ts' }] } })
    await nextTick()
    expect(mockFileExpand).not.toHaveBeenCalled()
  })

  it('all:true 帧 → 根 + 展开目录重拉；畸形帧（无 changes 无 all）→ warn + 零 RPC', async () => {
    const store = await seedTree()
    mountSubscriber('s1')
    mockFileTree.mockResolvedValue([dir('src'), dir('docs', [file('docs/a.md')])])
    mockFileExpand.mockResolvedValue([])
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    dispatchSession('s1', { type: 'file:changed', payload: { sessionId: 's1', changes: [], all: true, reason: 'overflow' } })
    await vi.waitFor(() => expect(mockFileTree).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(mockFileExpand).toHaveBeenCalledTimes(2))
    expect(store.getNodeState('s1', 'docs').status).toBe('invalidated')
    mockFileExpand.mockClear()
    mockFileTree.mockClear()
    dispatchSession('s1', { type: 'file:changed', payload: { sessionId: 's1' } })
    await nextTick()
    expect(mockFileTree).not.toHaveBeenCalled()
    expect(mockFileExpand).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('P5-5 畸形帧 warn 与 overlay 失败 warn 内插 sid / sessionId 压平换行（防独立日志行伪造）', async () => {
    const forged = 's1\n[forged]'
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    mountSubscriber(forged)
    dispatchSession(forged, { type: 'file:changed', payload: { sessionId: forged } })
    await nextTick()
    const frameMsg = String(warn.mock.calls.find((c) => String(c[0]).includes('畸形'))?.[0])
    expect(frameMsg).not.toMatch(/[\r\n\u2028\u2029]/)
    expect(frameMsg).toContain('sid=s1 [forged]')

    // overlay 拉取失败路径：sessionId 同样压平
    mockFileTree.mockResolvedValueOnce([])
    mockGitStatus.mockRejectedValueOnce(new Error('boom'))
    await useFileTree().loadTree(forged)
    const overlayMsg = String(warn.mock.calls.find((c) => String(c[0]).includes('git.status overlay'))?.[0])
    expect(overlayMsg).not.toMatch(/[\r\n\u2028\u2029]/)
    expect(overlayMsg).toContain('sid=s1 [forged]')
    warn.mockRestore()
  })

  it('组件卸载后退订：帧到达零 RPC', async () => {
    await seedTree()
    const w = mountSubscriber('s1')
    w.unmount()
    dispatchSession('s1', { type: 'file:changed', payload: { sessionId: 's1', changes: [{ type: 'rename', path: 'src/lib/x.ts' }] } })
    await nextTick()
    expect(mockFileExpand).not.toHaveBeenCalled()
  })

  afterEach(async () => {
    while (wrappers.length) wrappers.pop()?.unmount()
    await nextTick()
  })
})

describe('prune wave2：在途竞态与迟到回写守卫（P1-1 / P1-5 / P1-6）', () => {
  it('P1-1 会话删除发生在目录重拉在途期间 → 迟到回执不复活 nodeStates 分桶；重开 loadTree 恢复', async () => {
    const store = useFileTreeStore()
    const { loadTree, applyInvalidation } = useFileTree()
    mockFileTree.mockResolvedValueOnce([dir('src')])
    mockGitStatus.mockResolvedValueOnce(notRepo)
    await loadTree('s-del')
    store.setNodeState('s-del', 'src', { status: 'loaded' }, [file('src/old.ts')])
    store.addExpanded('s-del', 'src')

    let release: (v: FileNode[]) => void = () => {}
    mockFileExpand.mockImplementationOnce(() => new Promise<FileNode[]>((resolve) => { release = resolve }))
    applyInvalidation('s-del', ['src/x.ts'], false)
    expect(mockFileExpand).toHaveBeenCalledTimes(1)

    store.clearSession('s-del')
    release([file('src/x.ts')])
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    expect(store.nodeStates.has('s-del')).toBe(false)
    expect(store.getTree('s-del')).toBeUndefined()

    // 重开解除删除标记，正常拉取
    mockFileTree.mockResolvedValueOnce([dir('src')])
    mockGitStatus.mockResolvedValueOnce(notRepo)
    await loadTree('s-del')
    expect(store.getTree('s-del')).toEqual([dir('src')])
  })

  it('P1-5 expand 在途期间到达的失效不得丢失 → 尾随补拉恰一次、不并发重复请求', async () => {
    const store = useFileTreeStore()
    const { loadTree, expandNode, applyInvalidation } = useFileTree()
    mockFileTree.mockResolvedValueOnce([dir('src')])
    mockGitStatus.mockResolvedValueOnce(notRepo)
    await loadTree('s-exp')

    let releaseFirst: (v: FileNode[]) => void = () => {}
    let releaseSecond: (v: FileNode[]) => void = () => {}
    mockFileExpand
      .mockImplementationOnce(() => new Promise<FileNode[]>((resolve) => { releaseFirst = resolve }))
      .mockImplementationOnce(() => new Promise<FileNode[]>((resolve) => { releaseSecond = resolve }))
    const expandP = expandNode('s-exp', 'src')
    expect(mockFileExpand).toHaveBeenCalledTimes(1)

    applyInvalidation('s-exp', ['src/new.ts'], false)
    // 在途不并发重复请求（由 dirReload 原语合并为尾随补拉标记）
    expect(mockFileExpand).toHaveBeenCalledTimes(1)

    releaseFirst([file('src/old.ts')])
    await expandP
    expect(mockFileExpand).toHaveBeenCalledTimes(2)

    releaseSecond([file('src/old.ts'), file('src/new.ts')])
    await vi.waitFor(() =>
      expect(store.getTree('s-exp')!.find((n) => n.path === 'src')!.children?.map((c) => c.path)).toEqual([
        'src/old.ts',
        'src/new.ts',
      ]),
    )
    expect(mockFileExpand).toHaveBeenCalledTimes(2)
    expect(store.getExpanded('s-exp').has('src')).toBe(true)
  })

  it('P1-6 loadTree 在途期间到达的失效暂存，树落盘后补拉一次', async () => {
    const store = useFileTreeStore()
    const { loadTree, applyInvalidation } = useFileTree()
    let release: (v: FileNode[]) => void = () => {}
    mockFileTree
      .mockImplementationOnce(() => new Promise<FileNode[]>((resolve) => { release = resolve }))
      .mockResolvedValueOnce([file('old-root.ts'), file('new-root.ts')])
    mockGitStatus.mockResolvedValueOnce(notRepo)

    const pending = loadTree('s-load')
    applyInvalidation('s-load', ['new-root.ts'], false)
    expect(mockFileTree).toHaveBeenCalledTimes(1)
    release([file('old-root.ts')])
    await pending

    await vi.waitFor(() => expect(mockFileTree).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(store.getTree('s-load')!.map((n) => n.path)).toContain('new-root.ts'))
  })
})
