/**
 * PlanDocsPanel 失效重读单测（realtime-file-refresh E9 / F16，preview 枝）。
 *
 * mock 型：file.read 域替身 + sessionStore 替身 + MarkdownRenderer 按名 stub；
 * plan-store 经 applyFrame 种入 docs 视图。覆盖（fact-check N-23：静默重读不经切换键
 * watch——正文就地替换，不闪 loading 不清空）：
 * - file:changed 命中当前文档路径 → 静默重读带 ifNoneMatch；全量回执正文就地更新
 * - notModified → 正文原样保持；期间零 loading 态
 * - 路径不命中 → 零重读；删除 → 既有失败态（plan-docs-error）
 *
 * 运行：cd packages/renderer && npx vitest run src/components/panel/plan/__tests__/plan-docs-live-reload.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, ref, watch } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { dispatchSession } from '@taiji/core/transport/api'
import type { PlanStateView } from '@taiji/shared'
import { usePlanStore } from '@/stores/plan-store'
import { __resetVisibleFacesForTest, refreshVisibleFaces } from '@/composables/features/file-tree/refresh-visible-faces'
import PlanDocsPanel from '@/components/panel/plan/PlanDocsPanel.vue'

const readMock = vi.fn()
vi.mock('@taiji/core/transport/api/domains/file', () => ({
  read: vi.fn((path: string, sessionId?: string, ifNoneMatch?: string) => readMock(path, sessionId, ifNoneMatch)),
}))
vi.mock('@/stores/session', () => ({
  useSessionStore: () => ({ list: [{ id: 's1', cwd: '/repo' }] }),
}))
// loadPlanState 的冷读 RPC（session.getPlanState）：测试经 applyFrame 种视图，冷读失败静默
vi.mock('@taiji/core/transport/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@taiji/core/transport/api')>()
  return { ...actual, command: vi.fn().mockRejectedValue(new Error('no transport in unit test')) }
})
vi.mock('@/composables/panel/useChatViewDeps', () => ({
  useChatViewDeps: () => ({}),
  ChatViewDepsKey: Symbol('ChatViewDepsKey'),
}))

const mdStub = defineComponent({
  name: 'MarkdownRenderer',
  props: { content: { type: String, default: '' } },
  template: '<div class="md-stub">{{ content }}</div>',
})

const DOC_ABS = '/repo/.tmp/plans/p6/plan.md'
const DOC_REL = '.tmp/plans/p6/plan.md'

function seedView(): void {
  const view: PlanStateView = {
    isActive: true,
    planFilePath: DOC_ABS,
    requirement: 'rt p6 docs plan',
    templateName: null,
    state: 'planning',
    docs: [{ fileName: 'plan.md', absPath: DOC_ABS, sourceSkill: '', version: 1 }],
  }
  usePlanStore().applyFrame('s1', view)
}

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function mountPanel() {
  return mount(PlanDocsPanel, {
    props: { sessionId: 's1' },
    global: { stubs: { MarkdownRenderer: mdStub } },
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  __resetVisibleFacesForTest()
  readMock.mockReset()
})

function changed(sid: string, paths: string[]): void {
  dispatchSession(sid, {
    type: 'file:changed',
    payload: { sessionId: sid, changes: paths.map((p) => ({ type: 'rename', path: p })) },
  })
}

describe('PlanDocsPanel 失效重读（E9 / F16）', () => {
  it('file:changed 命中当前文档路径 → 静默重读带 ifNoneMatch；全量回执正文就地更新，零 loading', async () => {
    seedView()
    readMock.mockResolvedValue({ content: '# plan\n\nv1 marker\n', truncated: false, etag: '10-100' })
    const wrapper = mountPanel()
    await flushPromises()
    const contentEl = () => wrapper.find('[data-testid="plan-docs-content"]')
    await vi.waitFor(() => expect(contentEl().text()).toContain('v1 marker'))
    expect(readMock).toHaveBeenLastCalledWith(DOC_ABS, 's1', undefined)
    expect(wrapper.find('[data-testid="plan-docs-loading"]').exists()).toBe(false)

    readMock.mockResolvedValueOnce({ content: '# plan\n\nv2 marker\n', truncated: false, etag: '20-100' })
    changed('s1', [DOC_REL])
    await vi.waitFor(() => expect(readMock).toHaveBeenCalledTimes(2))
    expect(readMock).toHaveBeenLastCalledWith(DOC_ABS, 's1', '10-100')
    await vi.waitFor(() => expect(contentEl().text()).toContain('v2 marker'))
    // 静默路径：零 loading、零失败态（N-23）
    expect(wrapper.find('[data-testid="plan-docs-loading"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="plan-docs-error"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('notModified → 正文原样保持', async () => {
    seedView()
    readMock.mockResolvedValue({ content: '# plan\n\nv1 marker\n', truncated: false, etag: '10-100' })
    const wrapper = mountPanel()
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.find('[data-testid="plan-docs-content"]').text()).toContain('v1 marker'))
    readMock.mockResolvedValueOnce({ content: '', truncated: false, etag: '10-100', notModified: true })
    changed('s1', [DOC_REL])
    await vi.waitFor(() => expect(readMock).toHaveBeenCalledTimes(2))
    await flushPromises()
    expect(wrapper.find('[data-testid="plan-docs-content"]').text()).toContain('v1 marker')
    expect(wrapper.find('[data-testid="plan-docs-error"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('路径不命中 → 零重读', async () => {
    seedView()
    readMock.mockResolvedValue({ content: '# plan\n\nv1\n', truncated: false, etag: '10-100' })
    const wrapper = mountPanel()
    await flushPromises()
    await vi.waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))
    changed('s1', ['other/file.ts'])
    await flushPromises()
    expect(readMock).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('删除后失效重读失败 → 既有失败态（plan-docs-error）', async () => {
    seedView()
    readMock.mockResolvedValue({ content: '# plan\n\nv1\n', truncated: false, etag: '10-100' })
    const wrapper = mountPanel()
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.find('[data-testid="plan-docs-content"]').exists()).toBe(true))
    readMock.mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 'not_found' }))
    changed('s1', [DOC_REL])
    await vi.waitFor(() => expect(wrapper.find('[data-testid="plan-docs-error"]').exists()).toBe(true))
    wrapper.unmount()
  })

  it('P1-3 初始加载在途 + 失效重读并发：reload 收尾复位 isLoading（不永久卡 loading）', async () => {
    seedView()
    const dInitial = deferred<{ content: string; truncated: boolean; etag: string }>()
    const dReload = deferred<{ content: string; truncated: boolean; etag: string }>()
    readMock.mockReturnValueOnce(dInitial.promise).mockReturnValueOnce(dReload.promise)
    const wrapper = mountPanel()
    await flushPromises()
    await vi.waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))

    changed('s1', [DOC_REL])
    await vi.waitFor(() => expect(readMock).toHaveBeenCalledTimes(2))
    dReload.resolve({ content: '# plan\n\nv2 marker\n', truncated: false, etag: '20-100' })
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.find('[data-testid="plan-docs-content"]').text()).toContain('v2 marker'))
    expect(wrapper.find('[data-testid="plan-docs-loading"]').exists()).toBe(false)

    // 初始加载迟到（stale）：不得覆盖新正文
    dInitial.resolve({ content: '# plan\n\nv1 stale\n', truncated: false, etag: '10-100' })
    await flushPromises()
    expect(wrapper.find('[data-testid="plan-docs-content"]').text()).toContain('v2 marker')
    wrapper.unmount()
  })

  it('P2-4 刷新键变化清正文同清 etag：notModified 短路不导致正文空白', async () => {
    seedView()
    readMock.mockImplementation(async (_p: string, _sid?: string, ifNone?: string) => {
      if (ifNone === '10-100') return { content: '', truncated: false, etag: '10-100', notModified: true }
      return { content: '# plan\n\nv1 marker\n', truncated: false, etag: '10-100' }
    })
    const wrapper = mountPanel()
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.find('[data-testid="plan-docs-content"]').text()).toContain('v1 marker'))

    // lifecycle planning → revising（刷新键变化重读；文件未变）
    usePlanStore().applyFrame('s1', {
      isActive: true,
      planFilePath: DOC_ABS,
      requirement: 'rt p6 docs plan',
      templateName: null,
      state: 'revising',
      docs: [{ fileName: 'plan.md', absPath: DOC_ABS, sourceSkill: '', version: 1 }],
    })
    await flushPromises()
    await vi.waitFor(() => expect(readMock).toHaveBeenCalledTimes(2))
    expect(readMock).toHaveBeenLastCalledWith(DOC_ABS, 's1', undefined)
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.find('[data-testid="plan-docs-content"]').text()).toContain('v1 marker'))
    wrapper.unmount()
  })

  it('P3-4 窗口 focus 补偿边沿：可见面静默重读当前文档', async () => {
    seedView()
    readMock.mockResolvedValue({ content: '# plan\n\nv1 marker\n', truncated: false, etag: '10-100' })
    const wrapper = mountPanel()
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.find('[data-testid="plan-docs-content"]').text()).toContain('v1 marker'))

    readMock.mockClear()
    readMock.mockResolvedValue({ content: '', truncated: false, etag: '10-100', notModified: true })
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))
    expect(readMock).toHaveBeenCalledWith(DOC_ABS, 's1', '10-100')
    await flushPromises()
    expect(wrapper.find('[data-testid="plan-docs-content"]').text()).toContain('v1 marker')
    wrapper.unmount()
  })

  it('P3-4 / P5-1 切 session 边沿（真实父子 props 拓扑）：pre-flush 统一入口 + 微任务复评 → 以新 sessionId 静默重读', async () => {
    seedView()
    usePlanStore().applyFrame('s2', {
      isActive: true,
      planFilePath: DOC_ABS,
      requirement: 'rt p6 docs plan',
      templateName: null,
      state: 'planning',
      docs: [{ fileName: 'plan.md', absPath: DOC_ABS, sourceSkill: '', version: 1 }],
    })
    readMock.mockResolvedValue({ content: '# plan\n\nv1 marker\n', truncated: false, etag: '10-100' })
    // 复刻 PanelContainer 拓扑：父级常驻 watcher（pre-flush）先于子组件 props 传播触发统一入口
    const sid = ref('s1')
    const Host = defineComponent({
      setup() {
        watch(sid, (s) => {
          if (s) refreshVisibleFaces(s)
        })
        return () => h(PlanDocsPanel, { sessionId: sid.value })
      },
    })
    const wrapper = mount(Host, { global: { stubs: { MarkdownRenderer: mdStub } } })
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.find('[data-testid="plan-docs-content"]').text()).toContain('v1 marker'))

    readMock.mockClear()
    sid.value = 's2'
    await flushPromises()
    await vi.waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))
    expect(readMock).toHaveBeenCalledWith(DOC_ABS, 's2', '10-100')
    await flushPromises()
    expect(wrapper.find('[data-testid="plan-docs-content"]').text()).toContain('v1 marker')
    wrapper.unmount()
  })
})
