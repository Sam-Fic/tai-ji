/**
 * 可见面补偿统一入口单测（realtime-file-refresh E17 / F8 / F9，compensate 枝）。
 *
 * mock 型：@/api（file.tree / file.expand / file.read / git.status / git.getDiff）替身；
 * core transport events 走真实模块（dispatchSession 内存分发）；真实 fileTree store（pinia）；
 * useDetailPane / useGitStatus / useFileTree 组件挂载驱动。覆盖：
 * - 统一入口 focus / visibilitychange 边沿：可见态触发一次、隐藏态不拉、单面抛错不阻断其余面、
 *   末个可见面注销即拆监听（refCount，规则 2）
 * - 零 timer：时间推进不产生补偿刷新（ADR-0190）
 * - drawer 边沿（setupDrawerCompensationEdge）：打开 / 切 tab 触发一次；切 session 的分区控制态
 *   跳变不算 drawer 边沿（避免与 session 切换边沿双拉）
 * - 切 session（F9）：换 sid 经统一入口对树根 + 展开目录 / 打开 tab / git.status 各重拉一次；
 *   切回同样恰一次（无重复触发）
 * - 非可见 session 分区零 RPC（F8）：异 sid 的 file:changed 帧不触发任何重拉
 * - focus 边沿三面（树根 + 展开目录 / 预览 tab / git.status）各一次；卸载后监听拆除零 RPC
 *
 * 运行：cd packages/renderer && npx vitest run src/composables/features/file-tree/__tests__/visible-face-compensation.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { computed, defineComponent, h, ref, nextTick, onScopeDispose, watch, type PropType, type Ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { dispatchSession } from '@taiji/core/transport/api'
import { resetSideDrawer } from '@/composables/features/drawer/useSideDrawer'
import { useDetailPane } from '@/composables/features/file-tree/useDetailPane'
import { useGitStatus, __resetGitStatusReloadForTest } from '@/composables/features/file-tree/useGitStatus'
import { useFileTree } from '@/composables/features/file-tree/useFileTree'
import {
  refreshVisibleFaces,
  registerVisibleFace,
  setupDrawerCompensationEdge,
  __resetVisibleFacesForTest,
} from '@/composables/features/file-tree/refresh-visible-faces'
import { useFileTreeStore } from '@/stores/fileTree'
import type { FileNode } from '@taiji/shared'

const mockFileTree = vi.fn()
const mockFileExpand = vi.fn()
const mockFileRead = vi.fn()
const mockGitStatus = vi.fn()
const mockGitGetDiff = vi.fn()
const mockLocalFileRead = vi.fn()
vi.mock('@/api', () => ({
  project: { load: vi.fn().mockResolvedValue({ projects: [], activeProjectId: '' }) },
  file: {
    tree: (...args: unknown[]) => mockFileTree(...args),
    expand: (...args: unknown[]) => mockFileExpand(...args),
    read: (...args: unknown[]) => mockFileRead(...args),
  },
  git: {
    status: (...args: unknown[]) => mockGitStatus(...args),
    getDiff: (...args: unknown[]) => mockGitGetDiff(...args),
    stage: vi.fn(),
    unstage: vi.fn(),
    commit: vi.fn(),
  },
}))
vi.mock('@/stores/session', () => ({
  useSessionStore: () => ({ list: [{ id: 'sA', cwd: '/repoA' }, { id: 'sB', cwd: '/repoB' }] }),
}))
vi.mock('@/lib/ipc', () => ({
  localFileRead: (...args: unknown[]) => mockLocalFileRead(...args),
  localFileServable: vi.fn(),
  revealInFolder: vi.fn(),
}))

function dir(path: string, children?: FileNode[]): FileNode {
  return { path, name: path.split('/').pop() ?? path, type: 'dir', children }
}
function file(path: string): FileNode {
  return { path, name: path.split('/').pop() ?? path, type: 'file' }
}
function gitRepo(sid: string) {
  return {
    sessionId: sid,
    isRepo: true,
    branch: 'main',
    branches: ['main'],
    stagedCount: 0,
    unstagedCount: 0,
    stats: { add: 0, del: 0 },
    hasConflict: false,
    files: [],
  }
}

/** 直接铺 store 数据（切 session 重拉的断言对象：树已加载 + 展开目录 + 已加载预览 tab）。 */
function seedTree(sid: string, dirPath: string): void {
  const store = useFileTreeStore()
  store.setTree(sid, [dir(dirPath)])
  store.setNodeState(sid, '', { status: 'loaded' })
  store.setNodeState(sid, dirPath, { status: 'loaded' }, [file(`${dirPath}/child.md`)])
  store.addExpanded(sid, dirPath)
}
function seedDetailTab(sid: string, path: string): void {
  const store = useFileTreeStore()
  store.openDetailTab(sid, path)
  store.updateDetailTab(sid, path, { status: 'content', content: 'old', etag: '100-3' })
}

async function settle(): Promise<void> {
  await flushPromises()
  await nextTick()
  await flushPromises()
}

const trackers: Array<{ unmount(): void }> = []

interface HostHandle { // oe-exempt:20261216:test:单测宿主返回句柄（覆盖切会话三面协同装配的测试专用类型）
  sidRef: Ref<string | null>
  pane: ReturnType<typeof useDetailPane>
}

/** 挂补偿宿主：真实 useDetailPane + useGitStatus + useFileTree 可见面（等价 FileView/DetailPane/PanelContainer 接线）。 */
function mountHost(initialSid: string): HostHandle {
  const sidRef = ref<string | null>(initialSid)
  let pane!: ReturnType<typeof useDetailPane>
  const wrapper = mount(
    defineComponent({
      setup() {
        pane = useDetailPane(sidRef)
        pane.setupLiveInvalidation()
        useGitStatus(sidRef)
        const tree = useFileTree()
        const unregister = registerVisibleFace({
          getSid: () => sidRef.value,
          refresh: (sid) => tree.refreshVisibleTree(sid),
        })
        onScopeDispose(unregister)
        return () => h('div')
      },
    }),
  )
  trackers.push(wrapper)
  return { sidRef, pane }
}

beforeEach(() => {
  setActivePinia(createPinia())
  resetSideDrawer()
  __resetVisibleFacesForTest()
  __resetGitStatusReloadForTest()
  vi.clearAllMocks()
  mockFileTree.mockResolvedValue([dir('docs')])
  mockFileExpand.mockResolvedValue([file('docs/new.md')])
  mockFileRead.mockResolvedValue({ content: 'new', truncated: false, etag: '200-3' })
  mockGitStatus.mockImplementation((sid: string) => Promise.resolve(gitRepo(sid)))
  mockLocalFileRead.mockResolvedValue({ ok: false, reason: 'out_of_whitelist' })
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
})

afterEach(async () => {
  while (trackers.length) trackers.pop()?.unmount()
  __resetVisibleFacesForTest()
  __resetGitStatusReloadForTest()
  await nextTick()
})

describe('E17 统一入口：focus / visibility 边沿与 refCount', () => {
  it('focus / visibilitychange→visible 各触发一次；隐藏态不拉；单面抛错不阻断其余面；末面注销拆监听', () => {
    const calls: string[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const unA = registerVisibleFace({ getSid: () => 'sA', refresh: (sid) => calls.push(`a:${sid}`) })
    registerVisibleFace({
      getSid: () => 'sA',
      refresh: () => {
        throw new Error('face boom')
      },
    })
    const unC = registerVisibleFace({ getSid: () => 'sA', refresh: (sid) => calls.push(`c:${sid}`) })

    window.dispatchEvent(new Event('focus'))
    expect(calls).toEqual(['a:sA', 'c:sA'])
    expect(warn).toHaveBeenCalledTimes(1)

    calls.length = 0
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    window.dispatchEvent(new Event('focus'))
    expect(calls).toEqual([])

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    expect(calls).toEqual(['a:sA', 'c:sA'])

    calls.length = 0
    unA()
    unC()
    window.dispatchEvent(new Event('focus'))
    expect(calls).toEqual([])
    warn.mockRestore()
  })

  it('零 timer（ADR-0190）：时间推进不产生补偿刷新', () => {
    vi.useFakeTimers()
    try {
      let n = 0
      const un = registerVisibleFace({ getSid: () => 'sA', refresh: () => { n += 1 } })
      vi.advanceTimersByTime(60_000)
      expect(n).toBe(0)
      un()
    } finally {
      vi.useRealTimers()
    }
  })

  it('显式入口对已注册面逐面刷新；未注册面不存在（F8 结构性前提）', () => {
    const calls: string[] = []
    const un = registerVisibleFace({ getSid: () => 'sA', refresh: (sid) => calls.push(sid) })
    refreshVisibleFaces('sA')
    expect(calls).toEqual(['sA'])
    refreshVisibleFaces(null)
    expect(calls).toEqual(['sA'])
    un()
    refreshVisibleFaces('sA')
    expect(calls).toEqual(['sA'])
  })
})

describe('P3-9 face 绑定自身 sid（不跨 session 透传）', () => {
  it('双 sid 注册：refreshVisibleFaces 只调用匹配 sid 的 face；focus 边沿各自 sid 各一次', () => {
    const calls: string[] = []
    const unA = registerVisibleFace({ getSid: () => 'sid-A', refresh: (sid) => calls.push(`A:${sid}`) })
    const unB = registerVisibleFace({ getSid: () => 'sid-B', refresh: (sid) => calls.push(`B:${sid}`) })

    refreshVisibleFaces('sid-A')
    expect(calls).toEqual(['A:sid-A'])

    calls.length = 0
    refreshVisibleFaces('sid-B')
    expect(calls).toEqual(['B:sid-B'])

    calls.length = 0
    window.dispatchEvent(new Event('focus'))
    expect(calls).toEqual(['A:sid-A', 'B:sid-B'])

    unA()
    unB()
  })
})

describe('E17 drawer 边沿（setupDrawerCompensationEdge）', () => {
  it('打开 / 切 tab 触发一次；切 session 的分区控制态跳变不算 drawer 边沿；关闭不触发', async () => {
    const calls: string[] = []
    const un = registerVisibleFace({ getSid: () => 'sA', refresh: (sid) => calls.push(sid) })
    const sid = ref<string | null>('sA')
    const open = ref(false)
    const tab = ref('git')
    const wrapper = mount(
      defineComponent({
        setup() {
          setupDrawerCompensationEdge({
            sid: () => sid.value,
            isOpen: () => open.value,
            activeTab: () => tab.value,
          })
          return () => h('div')
        },
      }),
    )
    trackers.push(wrapper)

    open.value = true
    await nextTick()
    expect(calls).toEqual(['sA'])

    tab.value = 'detail'
    await nextTick()
    expect(calls).toEqual(['sA', 'sA'])

    // 切 session 同时分区开合跳变：归 session 切换边沿，drawer 边沿不重复触发
    sid.value = 'sB'
    tab.value = 'git'
    await nextTick()
    expect(calls).toEqual(['sA', 'sA'])

    // 同 sid 关闭再打开：打开边沿触发一次；关闭不触发
    const before = calls.length
    open.value = false
    await nextTick()
    expect(calls.length).toBe(before)
    un()
  })
})

describe('F8 / F9：切 session 一次重拉、非可见分区零 RPC、focus 三面各一次', () => {
  it('切到 B → A 零 RPC；切回 A 各面恰一次；focus 边沿三面各一次；卸载后零重拉', async () => {
    const host = mountHost('sA')
    await settle()

    // 铺数据（直接写 store，不走 RPC）：A / B 各有已加载树（含展开目录）+ 已加载预览 tab
    seedTree('sA', 'docs')
    seedTree('sB', 'docs')
    seedDetailTab('sA', 'docs/x.md')
    seedDetailTab('sB', 'docs/x.md')
    vi.clearAllMocks()

    // 切到 B：统一入口对树根 + 展开目录 / 打开 tab / git.status 各一次
    host.sidRef.value = 'sB'
    await settle()
    expect(mockGitStatus).toHaveBeenCalledTimes(1)
    expect(mockGitStatus).toHaveBeenLastCalledWith('sB')
    expect(mockFileTree).toHaveBeenCalledTimes(1)
    expect(mockFileTree).toHaveBeenLastCalledWith('sB')
    expect(mockFileExpand).toHaveBeenCalledTimes(1)
    expect(mockFileExpand).toHaveBeenLastCalledWith('sB', 'docs')
    expect(mockFileRead).toHaveBeenCalledTimes(1)
    expect(mockFileRead).toHaveBeenLastCalledWith('docs/x.md', 'sB', '100-3')

    // 非可见 session 分区（A）的 file:changed 帧：零 RPC（per-sid 订阅 + 无注册面）
    vi.clearAllMocks()
    dispatchSession('sA', {
      type: 'file:changed',
      payload: { sessionId: 'sA', changes: [{ type: 'rename', path: 'docs/x.md' }] },
    })
    await settle()
    expect(mockGitStatus).not.toHaveBeenCalled()
    expect(mockFileTree).not.toHaveBeenCalled()
    expect(mockFileExpand).not.toHaveBeenCalled()
    expect(mockFileRead).not.toHaveBeenCalled()

    // 切回 A：各面恰一次（无重复触发）
    host.sidRef.value = 'sA'
    await settle()
    expect(mockGitStatus).toHaveBeenCalledTimes(1)
    expect(mockGitStatus).toHaveBeenLastCalledWith('sA')
    expect(mockFileTree).toHaveBeenCalledTimes(1)
    expect(mockFileTree).toHaveBeenLastCalledWith('sA')
    expect(mockFileExpand).toHaveBeenCalledTimes(1)
    expect(mockFileExpand).toHaveBeenLastCalledWith('sA', 'docs')
    expect(mockFileRead).toHaveBeenCalledTimes(1)
    expect(mockFileRead).toHaveBeenLastCalledWith('docs/x.md', 'sA', '100-3')

    // focus 边沿：树 / 预览 / git 三面各一次
    vi.clearAllMocks()
    window.dispatchEvent(new Event('focus'))
    await settle()
    expect(mockGitStatus).toHaveBeenCalledTimes(1)
    expect(mockGitStatus).toHaveBeenLastCalledWith('sA')
    expect(mockFileTree).toHaveBeenCalledTimes(1)
    expect(mockFileExpand).toHaveBeenCalledTimes(1)
    expect(mockFileRead).toHaveBeenCalledTimes(1)
    expect(mockFileRead).toHaveBeenLastCalledWith('docs/x.md', 'sA', '200-3')

    // 卸载（face 全部注销、监听拆除）后 focus 零 RPC
    vi.clearAllMocks()
    while (trackers.length) trackers.pop()?.unmount()
    await nextTick()
    window.dispatchEvent(new Event('focus'))
    await settle()
    expect(mockGitStatus).not.toHaveBeenCalled()
    expect(mockFileTree).not.toHaveBeenCalled()
    expect(mockFileRead).not.toHaveBeenCalled()
  })

  it('未加载树的 session 不触发树重拉（首进入由 loadTree 首拉；避免重复）', async () => {
    const { refreshVisibleTree } = useFileTree()
    refreshVisibleTree('s-unloaded')
    await settle()
    expect(mockFileTree).not.toHaveBeenCalled()
    expect(mockFileExpand).not.toHaveBeenCalled()
  })

  it('挂载前已加载 tab 的挂载边沿补拉（drawer 重开）：只补拉已加载 tab，不重读刚注入的 idle tab', async () => {
    // 预置：B 有已加载 tab + 一个 idle tab（新注入）；DetailPane 挂载时预加载清单只含前者
    const store = useFileTreeStore()
    seedDetailTab('sB', 'docs/loaded.md')
    store.openDetailTab('sB', 'docs/fresh.md')
    vi.clearAllMocks()
    mockFileRead.mockResolvedValue({ content: 'fresh', truncated: false, etag: '300-5' })

    const sidRef = ref<string | null>('sB')
    const wrapper = mount(
      defineComponent({
        setup() {
          useDetailPane(sidRef)
          return () => h('div')
        },
      }),
    )
    trackers.push(wrapper)
    await settle()
    const readPaths = mockFileRead.mock.calls.map((c) => c[0])
    expect(readPaths.filter((p) => p === 'docs/loaded.md').length).toBe(1)
    expect(readPaths.filter((p) => p === 'docs/fresh.md').length).toBe(1)
  })
})

describe('P5-1 切 session 边沿：pre-flush 统一入口 + 后代 props 滞后复评（双身份隔离保持）', () => {
  it('父级 pre-flush watcher 触发时后代 props 尚未更新 → 渲染 flush 后按新 sid 复评补刷；异 sid 面仍不跨刷', async () => {
    const calls: string[] = []
    const sidRef = ref<string | null>('sA')
    const Child = defineComponent({
      props: { sessionId: { type: String as PropType<string | null>, default: null } },
      setup(props) {
        const unregister = registerVisibleFace({
          getSid: () => props.sessionId,
          refresh: (sid) => calls.push(`child:${sid}`),
        })
        onScopeDispose(unregister)
        return () => h('div')
      },
    })
    const Parent = defineComponent({
      setup() {
        const unregisterGit = registerVisibleFace({
          getSid: () => sidRef.value,
          refresh: (sid) => calls.push(`git:${sid}`),
        })
        onScopeDispose(unregisterGit)
        const unregisterOther = registerVisibleFace({
          getSid: () => 'sid-other',
          refresh: (sid) => calls.push(`other:${sid}`),
        })
        onScopeDispose(unregisterOther)
        watch(sidRef, (sid) => {
          if (sid) refreshVisibleFaces(sid)
        })
        return () => h(Child, { sessionId: sidRef.value })
      },
    })
    const wrapper = mount(Parent)
    trackers.push(wrapper)
    await nextTick()
    calls.length = 0

    sidRef.value = 'sB'
    await settle()
    expect(calls.sort()).toEqual(['child:sB', 'git:sB'])
    wrapper.unmount()
  })

  it('P5-5 可见面刷新失败 warn 内插 sid 压平换行（防独立日志行伪造）', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const forged = 's1\n[forged]'
    const un = registerVisibleFace({
      getSid: () => forged,
      refresh: () => {
        throw new Error('face boom')
      },
    })
    refreshVisibleFaces(forged)
    const msg = String(warn.mock.calls[0]?.[0])
    expect(msg).not.toMatch(/[\r\n\u2028\u2029]/)
    expect(msg).toContain('sid=s1 [forged]')
    un()
    warn.mockRestore()
  })

  it('useDetailPane 经 computed(props.sessionId) 注册：切 session 后已加载预览 tab 重读新 session', async () => {
    seedDetailTab('sA', 'docs/x.md')
    seedDetailTab('sB', 'docs/x.md')
    const sidRef = ref<string | null>('sA')
    const DetailChild = defineComponent({
      props: { sessionId: { type: String as PropType<string | null>, default: null } },
      setup(props) {
        useDetailPane(computed(() => props.sessionId))
        return () => h('div')
      },
    })
    const Parent = defineComponent({
      setup() {
        watch(sidRef, (sid) => {
          if (sid) refreshVisibleFaces(sid)
        })
        return () => h(DetailChild, { sessionId: sidRef.value })
      },
    })
    const wrapper = mount(Parent)
    trackers.push(wrapper)
    await settle()
    vi.clearAllMocks()

    sidRef.value = 'sB'
    await settle()
    expect(mockFileRead).toHaveBeenCalledTimes(1)
    expect(mockFileRead).toHaveBeenLastCalledWith('docs/x.md', 'sB', '100-3')
    wrapper.unmount()
  })
})
