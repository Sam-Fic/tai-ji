/**
 * useImportSession close() 清扫描结果测试（[G4/u10] 2026-09-14 内存审计杂项组）。
 *
 * 锁定（内存审计 ADR-0069 G4「ImportSessionDialog close() 清扫描结果」；原文档已删除 git 可追溯）：
 *  - C1 关闭即清：items/dirs/total（候选全量快照，可达数百条对象）随 close 置空——
 *    对话框是全局单例 UI，无 session 生命周期兜底，不清则驻留到下次打开
 *  - C2 在途失效：close 后迟到的候选响应不回填（requestSeq++ 使 stale 写回检查拦截）
 *  - C3 debounce 取消：close 清 pending debounce（组件侧 watch(open) 注释承诺的
 *    「取消 pending debounce」在 composable 落实）——关窗后不再发出新查询
 *
 * 观察者视角（TEST-STRATEGY §3）：经 computed 渲染 items/dirs/total 计数文本，断言用户可见归零。
 * composable 实例经 setup 闭包捕获直读（绕开 vm 代理的 ref 解包歧义）。
 *
 * mock 策略对齐 ImportSessionDialog.test.ts：vi.mock('@/api')（session.importCandidates
 * 可控）+ vi.mock('@/composables/useToast') + vi.mock('@/lib/ipc')（pickDirectory 不触达）。
 * vue-i18n 由 vitest-i18n-setup.ts 全局 mock。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/composables/use-import-session-close.test.ts
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { computed, defineComponent, nextTick } from 'vue'

const apiMocks = vi.hoisted(() => ({
  importCandidates: vi.fn(),
  importSession: vi.fn(),
}))
vi.mock('@/api', () => ({
  session: {
    importCandidates: apiMocks.importCandidates,
    importSession: apiMocks.importSession,
  },
  project: {
    load: vi.fn(async () => undefined),
  },
}))

const toastMocks = vi.hoisted(() => ({
  warning: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}))
vi.mock('@/composables/useToast', () => ({ useToast: () => toastMocks }))

const ipcMocks = vi.hoisted(() => ({ pickDirectory: vi.fn() }))
vi.mock('@/lib/ipc', () => ({ pickDirectory: ipcMocks.pickDirectory }))

import { useImportSession, IMPORT_SEARCH_DEBOUNCE_MS } from '@/composables/features/sidebar/useImportSession'
// ── F-06-1 分流判据注入点（原 use-import-session-dir-split.test.ts 的 mock 面追加）──
const modeMocks = vi.hoisted(() => ({ remote: false }))
vi.mock('@/lib/remote-mode-handling', () => ({
  remoteHandlingActive: () => modeMocks.remote,
}))

import type { ImportCandidate, ImportCandidateDir } from '@taiji/shared'

/** 候选/目录 fixture（字段契约 = shared 类型） */
function makeCandidate(sessionId: string): ImportCandidate {
  return {
    sessionId,
    name: null,
    cwd: '/Users/test/Stock',
    sourcePath: `/Users/test/.pi/agent/sessions/x/${sessionId}.jsonl`,
    lastModified: Date.now(),
    size: 1000,
    dirLabel: 'x',
    alreadyImported: false,
    cwdExists: true,
  }
}
function makeDir(label: string): ImportCandidateDir {
  return { label, count: 1 }
}

/**
 * 挂载消费 useImportSession 的哑组件（pinia + i18n 全局 setup 生效要求）。
 * composable 实例经闭包捕获；模板渲染三计数字符串「items/dirs/total」——用户可见形态断言锚点。
 */
function mountComposable() {
  const pinia = createPinia()
  setActivePinia(pinia)
  let instance: ReturnType<typeof useImportSession> | undefined
  const Comp = defineComponent({
    setup() {
      const s = useImportSession()
      instance = s
      const counts = computed(() => `${s.items.value.length}/${s.dirs.value.length}/${s.total.value}`)
      return { counts }
    },
    template: '<div data-testid="counts">{{ counts }}</div>',
  })
  const wrapper = mount(Comp, { global: { plugins: [pinia] } })
  return {
    wrapper,
    s: instance!,
    counts: () => wrapper.get('[data-testid="counts"]').text(),
  }
}

describe('useImportSession close() 清扫描结果（G4/u10）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    apiMocks.importCandidates.mockResolvedValue({
      items: [makeCandidate('id-1'), makeCandidate('id-2')],
      dirs: [makeDir('x'), makeDir('y')],
      total: 2,
    })
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('C1: 打开写入候选 → close() 清 items/dirs/total + open 收尾', async () => {
    const t = mountComposable()
    t.s.resetForOpen()
    t.s.selectSource('pi') // 选定缺省源（两阶段视图：resetForOpen 不首次拉取，首次拉取由 selectSource 承担）
    await flushPromises()
    expect(t.s.open.value).toBe(true)
    expect(t.counts()).toBe('2/2/2')

    t.s.close()
    await nextTick()
    expect(t.s.open.value).toBe(false)
    expect(t.s.items.value).toEqual([])
    expect(t.s.dirs.value).toEqual([])
    expect(t.s.total.value).toBe(0)
    // 用户可见形态：计数归零
    expect(t.counts()).toBe('0/0/0')
    t.wrapper.unmount()
  })

  it('C2: close 后在途迟到的候选响应不回填（requestSeq 失效 stale 写回）', async () => {
    let resolveFetch: ((v: unknown) => void) | undefined
    apiMocks.importCandidates.mockReturnValue(
      new Promise((r) => {
        resolveFetch = r
      }),
    )
    const t = mountComposable()
    t.s.resetForOpen()
    t.s.selectSource('pi') // 发起首次拉取（在途）
    t.s.close() // 关闭（清结果 + 失效在途写回）
    resolveFetch?.({
      items: [makeCandidate('late-1')],
      dirs: [makeDir('late')],
      total: 1,
    })
    await flushPromises()
    expect(t.counts()).toBe('0/0/0')
    t.wrapper.unmount()
  })

  it('C3: close 取消 pending debounce——关窗后不发出新候选查询', async () => {
    vi.useFakeTimers()
    const t = mountComposable()
    t.s.resetForOpen()
    t.s.selectSource('pi') // 选定缺省源（首次拉取，调用 #1）
    await vi.advanceTimersByTimeAsync(0)
    expect(apiMocks.importCandidates).toHaveBeenCalledTimes(1)

    t.s.query.value = 'stock' // 非空输入 → 排 250ms debounce
    await vi.advanceTimersByTimeAsync(10)
    t.s.close() // 关闭 → debounce 取消
    await vi.advanceTimersByTimeAsync(IMPORT_SEARCH_DEBOUNCE_MS + 50)

    expect(apiMocks.importCandidates).toHaveBeenCalledTimes(1) // 无第二次查询
    expect(t.counts()).toBe('0/0/0')
    t.wrapper.unmount()
  })
})

// ======== 来源：use-import-session-dir-split.test.ts（remote-host-parity F24/F-06-1
// chooseRootDir 连接模式分流——同一 composable 的分流面随 close() 面归并同文件）========
function mountDirSplitComposable() {
  const pinia = createPinia()
  setActivePinia(pinia)
  let instance: ReturnType<typeof useImportSession> | undefined
  const Comp = defineComponent({
    setup() {
      const s = useImportSession()
      instance = s
      const rootShown = computed(() => s.rootDir.value ?? '')
      return { rootShown }
    },
    template: '<div data-testid="root">{{ rootShown }}</div>',
  })
  const wrapper = mount(Comp, { global: { plugins: [pinia] } })
  return { wrapper, s: instance! }
}

describe('useImportSession chooseRootDir 连接模式分流（F-06-1）', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    modeMocks.remote = false
    apiMocks.importCandidates.mockResolvedValue({ items: [], dirs: [], total: 0 })
  })

  it('本地模式：pickDirectory 选中 → rootDir 切根并重拉候选（行为不变侧）', async () => {
    ipcMocks.pickDirectory.mockResolvedValue({ canceled: false, path: '/local/scan-root' })
    const t = mountDirSplitComposable()
    t.s.selectSource('pi')
    await flushPromises()
    const callsBefore = apiMocks.importCandidates.mock.calls.length

    await t.s.chooseRootDir()
    await flushPromises()

    expect(ipcMocks.pickDirectory).toHaveBeenCalledTimes(1)
    expect(t.s.rootDir.value).toBe('/local/scan-root')
    expect(t.s.dirBrowserOpen.value).toBe(false)
    expect(apiMocks.importCandidates.mock.calls.length).toBeGreaterThan(callsBefore)
    t.wrapper.unmount()
  })

  it('本地模式：picker 取消 → 无任何操作', async () => {
    ipcMocks.pickDirectory.mockResolvedValue({ canceled: true, path: null })
    const t = mountDirSplitComposable()
    t.s.selectSource('pi')
    await flushPromises()

    await t.s.chooseRootDir()
    await flushPromises()

    expect(t.s.rootDir.value).toBeNull()
    expect(t.s.dirBrowserOpen.value).toBe(false)
    t.wrapper.unmount()
  })

  it('远程模式：chooseRootDir 不弹客户端 picker，打开自绘浏览器开关态', async () => {
    modeMocks.remote = true
    const t = mountDirSplitComposable()
    t.s.selectSource('pi')
    await flushPromises()

    await t.s.chooseRootDir()
    await flushPromises()

    expect(ipcMocks.pickDirectory).not.toHaveBeenCalled()
    expect(t.s.dirBrowserOpen.value).toBe(true)
    expect(t.s.rootDir.value).toBeNull()
    t.wrapper.unmount()
  })

  it('远程模式：confirmRootDir 回流 → 关浏览器 + rootDir 切根 + 重拉候选', async () => {
    modeMocks.remote = true
    const t = mountDirSplitComposable()
    t.s.selectSource('pi')
    await flushPromises()
    await t.s.chooseRootDir()
    expect(t.s.dirBrowserOpen.value).toBe(true)
    const callsBefore = apiMocks.importCandidates.mock.calls.length

    t.s.confirmRootDir({ cwd: '/remote-host/projects' })
    await flushPromises()

    expect(t.s.dirBrowserOpen.value).toBe(false)
    expect(t.s.rootDir.value).toBe('/remote-host/projects')
    expect(apiMocks.importCandidates.mock.calls.length).toBeGreaterThan(callsBefore)
    // 切根后过滤态重置（目录过滤/选中/错误态回初始）
    expect(t.s.selectedDir.value).toBe('')
    t.wrapper.unmount()
  })

  it('远程模式：cancelRootDir 仅关浏览器，rootDir 不变', async () => {
    modeMocks.remote = true
    const t = mountDirSplitComposable()
    t.s.selectSource('pi')
    await flushPromises()
    await t.s.chooseRootDir()

    t.s.cancelRootDir()
    await flushPromises()

    expect(t.s.dirBrowserOpen.value).toBe(false)
    expect(t.s.rootDir.value).toBeNull()
    t.wrapper.unmount()
  })
})
