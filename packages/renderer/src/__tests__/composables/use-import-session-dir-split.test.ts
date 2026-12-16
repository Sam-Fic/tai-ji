/**
 * useImportSession chooseRootDir 连接模式分流测试（remote-host-parity F24 / F-06-1）。
 *
 * 锁定（取证 card-06 probe 4：F24 设计三处承诺「合并到 F1 自绘浏览器」但实现零落点——
 * 远程导入对话框「选择其他目录」仍弹客户端 native picker，选中的客户端路径作 rootDir
 * 发给远程 importCandidates 必报 import_dir_unreadable）：
 *  - 远程模式：chooseRootDir 不触 pickDirectory，打开自绘 DirectoryBrowserDialog 开关态；
 *    confirmRootDir 回流切扫描根并重拉候选；cancelRootDir 仅关不改 rootDir
 *  - 本地模式：pickDirectory 原样（选中 → applyRootDir；取消 → 无操作）——分流语义
 *    「远程显式处置 + 本地行为不变」（remote-mode-handling 约定 3）
 *
 * mock 策略对齐 use-import-session-close.test.ts：@/api / useToast / @/lib/ipc 全 mock +
 * 新增 @/lib/remote-mode-handling（remoteHandlingActive 可控——分流判据注入点）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/composables/use-import-session-dir-split.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { computed, defineComponent } from 'vue'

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

const toastMocks = vi.hoisted(() => ({ warning: vi.fn(), error: vi.fn(), info: vi.fn() }))
vi.mock('@/composables/useToast', () => ({ useToast: () => toastMocks }))

const ipcMocks = vi.hoisted(() => ({ pickDirectory: vi.fn() }))
vi.mock('@/lib/ipc', () => ({ pickDirectory: ipcMocks.pickDirectory }))

const modeMocks = vi.hoisted(() => ({ remote: false }))
vi.mock('@/lib/remote-mode-handling', () => ({
  remoteHandlingActive: () => modeMocks.remote,
}))

import { useImportSession } from '@/composables/features/sidebar/useImportSession'

function mountComposable() {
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
    const t = mountComposable()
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
    const t = mountComposable()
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
    const t = mountComposable()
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
    const t = mountComposable()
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
    const t = mountComposable()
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
