/**
 * useDetailPane 失效重读单测（realtime-file-refresh E9 / E5 / F17，preview 枝）。
 *
 * mock 型：@/api（file.read / git.getDiff）替身；core transport events 走真实模块
 * （dispatchSession 内存分发）；sessionStore / localFile:read 替身。覆盖：
 * - E5 etag：初始加载存 etag；notModified 短路（content 不替换、etag 刷新等于请求值）；
 *   全量重读替换 content + etag 刷新
 * - E9 失效订阅：按 tab 路径过滤（不命中零 RPC）；异 sid 帧不串；cwd 外产物 tab 跳过
 * - 尾随重读队列：在途期间多次失效 → settle 后恰一次补拉（1 跑 + 1 排，总 RPC 有界）
 * - 界面状态保持：viewMode / scrollTop / tab 身份（path）重读后不变
 * - 删除态显式错误：file.read not_found → error 态；重建后下一失效边沿恢复内容态
 * - 补偿边沿（E17 预览面切片）：window focus → 带 ifNoneMatch 全量重读；notModified 内容不变
 * - F17：image kind 的 etag 经同一 file.read 回执存 per-tab（DetailPane imageUrl 消费）
 *
 * 运行：cd packages/renderer && npx vitest run src/composables/features/file-tree/__tests__/detail-pane-live-reload.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, ref, nextTick, type Ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { dispatchSession } from '@taiji/core/transport/api'
import { resetSideDrawer } from '@/composables/features/drawer/useSideDrawer'
import { useDetailPane } from '@/composables/features/file-tree/useDetailPane'
import { useFileTreeStore } from '@/stores/fileTree'

const mockFileRead = vi.fn()
const mockGitGetDiff = vi.fn()
const mockLocalFileRead = vi.fn()
vi.mock('@/api', () => ({
  project: { load: vi.fn().mockResolvedValue({ projects: [], activeProjectId: '' }) },
  file: { read: (...args: unknown[]) => mockFileRead(...args) },
  git: { getDiff: (...args: unknown[]) => mockGitGetDiff(...args), status: vi.fn() },
}))
vi.mock('@/stores/session', () => ({
  useSessionStore: () => ({ list: [{ id: 's1', cwd: '/repo' }] }),
}))
vi.mock('@/lib/ipc', () => ({
  localFileRead: (...args: unknown[]) => mockLocalFileRead(...args),
  localFileServable: vi.fn(),
  revealInFolder: vi.fn(),
}))

const REPLY_V1 = { content: 'v1 line\n', truncated: false, etag: '100-9' }
const REPLY_V2 = { content: 'v2 line\n', truncated: false, etag: '200-9' }

/** 挂宿主组件建立 useDetailPane + 失效订阅（useSessionEvents 要求组件 setup 上下文） */
function mountPane(sid: string): ReturnType<typeof useDetailPane> {
  let pane!: ReturnType<typeof useDetailPane>
  const sidRef: Ref<string | null> = ref(sid)
  const wrapper = mount(defineComponent({
    setup() {
      pane = useDetailPane(sidRef)
      pane.setupLiveInvalidation()
      return () => h('div')
    },
  }))
  trackers.push(wrapper)
  return pane
}

const trackers: Array<{ unmount(): void }> = []

async function openPreviewTab(pane: ReturnType<typeof useDetailPane>, sid: string, path: string): Promise<void> {
  useFileTreeStore().selectFile(sid, path)
  await pane.openPreview(sid, path)
}

beforeEach(() => {
  setActivePinia(createPinia())
  resetSideDrawer()
  vi.clearAllMocks()
  mockLocalFileRead.mockResolvedValue({ ok: false, reason: 'out_of_whitelist' })
})

afterEach(async () => {
  while (trackers.length) trackers.pop()?.unmount()
  await nextTick()
})

function changed(sid: string, paths: string[]): void {
  dispatchSession(sid, {
    type: 'file:changed',
    payload: { sessionId: sid, changes: paths.map((p) => ({ type: 'rename', path: p })) },
  })
}

describe('E5：etag 存取与 notModified 短路', () => {
  it('初始加载存回执 etag；失效重读带 ifNoneMatch，notModified → content 不替换、etag 刷新', async () => {
    const pane = mountPane('s1')
    mockFileRead.mockResolvedValueOnce({ ...REPLY_V1 })
    await openPreviewTab(pane, 's1', 'docs/a.md')
    const store = useFileTreeStore()
    expect(store.getDetailTab('s1', 'docs/a.md')?.etag).toBe('100-9')
    expect(store.getDetailTab('s1', 'docs/a.md')?.content).toBe('v1 line\n')
    expect(mockFileRead).toHaveBeenCalledWith('docs/a.md', 's1')

    // 未变短路：重读请求带上次 etag，回执 notModified → content 仍是 v1，etag 等于请求值
    mockFileRead.mockResolvedValueOnce({ content: '', truncated: false, etag: '100-9', notModified: true })
    changed('s1', ['docs/a.md'])
    await vi.waitFor(() => expect(mockFileRead).toHaveBeenCalledTimes(2))
    expect(mockFileRead).toHaveBeenLastCalledWith('docs/a.md', 's1', '100-9')
    await vi.waitFor(() => expect(store.getDetailTab('s1', 'docs/a.md')?.status).toBe('content'))
    expect(store.getDetailTab('s1', 'docs/a.md')?.content).toBe('v1 line\n')
    expect(store.getDetailTab('s1', 'docs/a.md')?.etag).toBe('100-9')
    expect(pane.state.value.content).toBe('v1 line\n')
  })

  it('失效重读全量回执 → content 替换 + etag 刷新（P1 主路径）', async () => {
    const pane = mountPane('s1')
    mockFileRead.mockResolvedValueOnce({ ...REPLY_V1 })
    await openPreviewTab(pane, 's1', 'docs/a.md')
    mockFileRead.mockResolvedValueOnce({ ...REPLY_V2 })
    changed('s1', ['docs/a.md'])
    await vi.waitFor(() => expect(pane.state.value.content).toBe('v2 line\n'))
    expect(useFileTreeStore().getDetailTab('s1', 'docs/a.md')?.etag).toBe('200-9')
    // tab 身份不变（不新增不重挂）
    expect(useFileTreeStore().getDetailTabs('s1').map((t) => t.path)).toEqual(['docs/a.md'])
  })

  it('image kind 的 preview 模式走同一 file.read 读链，etag 存 per-tab（F17 消费面）', async () => {
    const pane = mountPane('s1')
    mockFileRead.mockResolvedValueOnce({ content: '\u0000binary-ish', truncated: false, etag: '1-4096' })
    await openPreviewTab(pane, 's1', 'assets/shot.png')
    const tab = useFileTreeStore().getDetailTab('s1', 'assets/shot.png')
    expect(tab?.kind).toBe('image')
    expect(tab?.etag).toBe('1-4096')
    // 图片失效 → 同一重读路径 + ifNoneMatch；新 etag 驱动 DetailPane imageUrl ?v= 变化
    mockFileRead.mockResolvedValueOnce({ content: '\u0000binary-ish2', truncated: false, etag: '2-4096' })
    changed('s1', ['assets/shot.png'])
    await vi.waitFor(() => expect(mockFileRead).toHaveBeenCalledTimes(2))
    expect(mockFileRead).toHaveBeenLastCalledWith('assets/shot.png', 's1', '1-4096')
    await vi.waitFor(() => expect(useFileTreeStore().getDetailTab('s1', 'assets/shot.png')?.etag).toBe('2-4096'))
  })
})

describe('E9：失效订阅过滤与队列', () => {
  it('路径不命中任何打开 tab → 零重读', async () => {
    const pane = mountPane('s1')
    mockFileRead.mockResolvedValueOnce({ ...REPLY_V1 })
    await openPreviewTab(pane, 's1', 'docs/a.md')
    mockFileRead.mockClear()
    changed('s1', ['other/file.ts', 'docs/b.md'])
    await nextTick()
    await flushPromises()
    expect(mockFileRead).not.toHaveBeenCalled()
  })

  it('异 sid 帧不串（events 按 sid 路由）', async () => {
    const pane = mountPane('s1')
    mockFileRead.mockResolvedValueOnce({ ...REPLY_V1 })
    await openPreviewTab(pane, 's1', 'docs/a.md')
    mockFileRead.mockClear()
    changed('s2', ['docs/a.md'])
    await nextTick()
    await flushPromises()
    expect(mockFileRead).not.toHaveBeenCalled()
  })

  it('在途期间连续失效 → 恰一次尾随补拉（1 跑 + 1 排，总重读 = 2）', async () => {
    const pane = mountPane('s1')
    mockFileRead.mockResolvedValueOnce({ ...REPLY_V1 })
    await openPreviewTab(pane, 's1', 'docs/a.md')
    let releaseReload: (v: unknown) => void = () => {}
    let reloadCalls = 0
    mockFileRead.mockImplementation(() => {
      reloadCalls += 1
      if (reloadCalls === 1) return new Promise((resolve) => { releaseReload = resolve })
      return Promise.resolve({ ...REPLY_V2 })
    })
    try {
      changed('s1', ['docs/a.md'])
      changed('s1', ['docs/a.md'])
      changed('s1', ['docs/a.md'])
      await vi.waitFor(() => expect(reloadCalls).toBe(1))
    } finally {
      releaseReload(undefined)
    }
    await vi.waitFor(() => expect(reloadCalls).toBe(2))
    await vi.waitFor(() => expect(useFileTreeStore().getDetailTab('s1', 'docs/a.md')?.content).toBe('v2 line\n'))
    // 补拉轮不再有第三轮（1 跑 + 1 排收敛）
    await flushPromises()
    expect(reloadCalls).toBe(2)
  })

  it('重读保持 viewMode / scrollTop（P1/P2 界面状态保护）', async () => {
    const pane = mountPane('s1')
    mockFileRead.mockResolvedValueOnce({ ...REPLY_V1 })
    await openPreviewTab(pane, 's1', 'docs/a.md')
    const store = useFileTreeStore()
    pane.saveScroll(420)
    expect(store.getDetailTab('s1', 'docs/a.md')?.scrollTop).toBe(420)
    mockFileRead.mockResolvedValueOnce({ ...REPLY_V2 })
    changed('s1', ['docs/a.md'])
    await vi.waitFor(() => expect(store.getDetailTab('s1', 'docs/a.md')?.content).toBe('v2 line\n'))
    const tab = store.getDetailTab('s1', 'docs/a.md')
    expect(tab?.viewMode).toBe('preview')
    expect(tab?.scrollTop).toBe(420)
    expect(tab?.status).toBe('content')
  })

  it('cwd 外产物 tab（localFile:read 通道）不重读（N-21：无事件无 etag，重开 tab 取新）', async () => {
    mountPane('s1')
    mockLocalFileRead.mockResolvedValueOnce({ ok: true, content: 'artifact v1', truncated: false })
    // detailFilePath 路由注入绝对路径（产物目录文件）
    const { useSideDrawer } = await import('@/composables/features/drawer/useSideDrawer')
    useSideDrawer().detailFilePath.value = '/data/ext-sessions/s1/artifacts/out.md'
    await vi.waitFor(() => expect(useFileTreeStore().getDetailTab('s1', '/data/ext-sessions/s1/artifacts/out.md')?.status).toBe('content'))
    expect(mockLocalFileRead).toHaveBeenCalledTimes(1)
    mockLocalFileRead.mockClear()
    mockFileRead.mockClear()
    changed('s1', ['artifacts/out.md'])
    await nextTick()
    await flushPromises()
    expect(mockLocalFileRead).not.toHaveBeenCalled()
    expect(mockFileRead).not.toHaveBeenCalled()
  })
})

describe('E9：删除态显式错误（P3）', () => {
  it('file.read not_found → error 态显式错误；重建后下一失效边沿恢复内容态', async () => {
    const pane = mountPane('s1')
    mockFileRead.mockResolvedValueOnce({ ...REPLY_V1 })
    await openPreviewTab(pane, 's1', 'docs/a.md')
    mockFileRead.mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 'not_found' }))
    changed('s1', ['docs/a.md'])
    await vi.waitFor(() => expect(pane.state.value.status).toBe('error'))
    expect(pane.state.value.error).toContain('not found')
    // 重建（新 mtime）→ 下一失效边沿重读恢复内容态
    mockFileRead.mockResolvedValueOnce({ ...REPLY_V2 })
    changed('s1', ['docs/a.md'])
    await vi.waitFor(() => expect(pane.state.value.status).toBe('content'))
    expect(pane.state.value.content).toBe('v2 line\n')
  })
})

describe('E17 预览面切片：focus / visibility 补偿边沿', () => {
  it('window focus → 打开 tab 带 ifNoneMatch 重读；notModified → 内容与 tab 身份不变（P4①）', async () => {
    const pane = mountPane('s1')
    mockFileRead.mockResolvedValueOnce({ ...REPLY_V1 })
    await openPreviewTab(pane, 's1', 'docs/a.md')
    mockFileRead.mockClear()
    mockFileRead.mockResolvedValueOnce({ content: '', truncated: false, etag: '100-9', notModified: true })
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(mockFileRead).toHaveBeenCalledTimes(1))
    expect(mockFileRead).toHaveBeenCalledWith('docs/a.md', 's1', '100-9')
    await vi.waitFor(() => expect(useFileTreeStore().getDetailTab('s1', 'docs/a.md')?.status).toBe('content'))
    expect(pane.state.value.content).toBe('v1 line\n')
  })

  it('focus 补偿对已变文件全量重读（P4②）：新 etag + 新内容', async () => {
    const pane = mountPane('s1')
    mockFileRead.mockResolvedValueOnce({ ...REPLY_V1 })
    await openPreviewTab(pane, 's1', 'docs/a.md')
    mockFileRead.mockClear()
    // touch（mtime 变、内容不变）→ etag 变 → 全量回执
    mockFileRead.mockResolvedValueOnce({ content: 'v1 line\n', truncated: false, etag: '500-9' })
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(mockFileRead).toHaveBeenCalledTimes(1))
    expect(mockFileRead).toHaveBeenCalledWith('docs/a.md', 's1', '100-9')
    await vi.waitFor(() => expect(useFileTreeStore().getDetailTab('s1', 'docs/a.md')?.etag).toBe('500-9'))
    expect(pane.state.value.content).toBe('v1 line\n')
  })

  it('visibilitychange→hidden 不触发重读；卸载后摘除监听（refCount，规则 2）', async () => {
    const pane = mountPane('s1')
    mockFileRead.mockResolvedValueOnce({ ...REPLY_V1 })
    await openPreviewTab(pane, 's1', 'docs/a.md')
    mockFileRead.mockClear()
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(mockFileRead).not.toHaveBeenCalled()
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    // 卸载后监听拆除：focus 零 RPC
    while (trackers.length) trackers.pop()?.unmount()
    await nextTick()
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(mockFileRead).not.toHaveBeenCalled()
  })
})

describe('畸形帧', () => {
  it('changes 非数组且无 all → warn + 零重读', async () => {
    mountPane('s1')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    dispatchSession('s1', { type: 'file:changed', payload: { sessionId: 's1' } })
    await nextTick()
    expect(mockFileRead).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('P5-5 畸形帧 warn 内插 sid 压平换行（防独立日志行伪造）', async () => {
    const forged = 's1\n[forged]'
    mountPane(forged)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    dispatchSession(forged, { type: 'file:changed', payload: { sessionId: forged } })
    await nextTick()
    const msg = String(warn.mock.calls[0]?.[0])
    expect(msg).not.toMatch(/[\r\n\u2028\u2029]/)
    expect(msg).toContain('sid=s1 [forged]')
    warn.mockRestore()
  })
})
