/**
 * CommandDocPanel 失效重读单测（realtime-file-refresh E9 / F16，preview 枝）。
 *
 * mock 型：file.read 域替身 + sessionStore 替身 + MarkdownRenderer 按名 stub。
 * 覆盖（fact-check N-23：静默重读不经切换键 watch——正文就地替换，不闪 loading 不清空）：
 * - 打开 doc tab 初始加载（etag 记账）；file:changed 命中当前文档路径 → 静默重读带 ifNoneMatch
 * - notModified → 正文原样保持；全量 → 正文更新 + etag 刷新；期间零 loading 态
 * - 路径不命中 / cwd 外文档 → 零重读（F9 边沿补偿边界）
 * - 删除 → 既有失败态（command-doc-load-failed）
 *
 * 运行：cd packages/renderer && npx vitest run src/components/panel/__tests__/command-doc-live-reload.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { dispatchSession } from '@taiji/core/transport/api'
import { getSettingsStore } from '@taiji/core'
import type { SkillInfo } from '@taiji/shared'
import { useCommandStore, __testing } from '@/composables/features/command/useCommandStore'
import { useSideDrawer, resetSideDrawer } from '@/composables/features/drawer/useSideDrawer'
import CommandDocPanel from '@/components/panel/CommandDocPanel.vue'

const readMock = vi.fn()
vi.mock('@taiji/core/transport/api/domains/file', () => ({
  read: vi.fn((path: string, sessionId?: string, ifNoneMatch?: string) => readMock(path, sessionId, ifNoneMatch)),
}))
vi.mock('@/stores/session', () => ({
  useSessionStore: () => ({ list: [{ id: 's1', cwd: '/repo' }] }),
}))
vi.mock('@/composables/panel/useChatViewDeps', () => ({
  useChatViewDeps: () => ({}),
  ChatViewDepsKey: Symbol('ChatViewDepsKey'),
}))
vi.mock('@/lib/ipc', () => ({
  revealInFolder: vi.fn(),
}))

const mdStub = defineComponent({
  name: 'MarkdownRenderer',
  props: { content: { type: String, default: '' } },
  template: '<div class="md-stub">{{ content }}</div>',
})

const DOC_PATH = '/repo/.agents/skills/demo/SKILL.md'
/** cwd 内相对路径（file:changed 帧 path 基准） */
const DOC_REL = '.agents/skills/demo/SKILL.md'

/** /skill:xxx 走虚拟命令（无 sourceInfo）→ 兜底源 = settings.skills（CommandDocPanel.command 首分支），
 *  与真机链路一致：badge 点击 → openCommandDoc('/skill:demo') → settings.skills 查 sourcePath */
const SKILLS: SkillInfo[] = [
  {
    id: 'sk-demo',
    name: 'demo',
    description: 'demo skill',
    enabled: true,
    source: 'agents',
    triggers: [],
    sourcePath: DOC_PATH,
    content: '',
    effective: true,
  },
]

async function setup(): Promise<void> {
  useCommandStore().applyCommands('s1', [
    {
      name: '/skill:demo',
      description: 'demo skill',
      source: 'skill',
      sourceInfo: { path: DOC_PATH, source: 'skill', scope: 'project' },
    },
  ])
  const settings = getSettingsStore()
  settings.skills.value = SKILLS as typeof settings.skills.value
}

function mountPanel() {
  return mount(CommandDocPanel, {
    props: { sessionId: 's1' },
    global: { stubs: { MarkdownRenderer: mdStub } },
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  resetSideDrawer()
  __testing.__resetCommandStoreForTesting()
  readMock.mockReset()
})

function changed(sid: string, paths: string[]): void {
  dispatchSession(sid, {
    type: 'file:changed',
    payload: { sessionId: sid, changes: paths.map((p) => ({ type: 'rename', path: p })) },
  })
}

describe('CommandDocPanel 失效重读（E9 / F16）', () => {
  it('file:changed 命中当前文档路径 → 静默重读带 ifNoneMatch；全量回执正文就地更新，零 loading', async () => {
    await setup()
    readMock.mockResolvedValue({ content: '# demo\n\nv1 marker\n', truncated: false, etag: '10-100' })
    useSideDrawer().open('doc', { commandName: '/skill:demo' })
    const wrapper = mountPanel()
    await flushPromises()
    const contentEl = () => wrapper.find('[data-testid="command-doc-content"]')
    await vi.waitFor(() => expect(contentEl().text()).toContain('v1 marker'))
    // 初始加载不带 ifNoneMatch；etag 记账
    expect(readMock).toHaveBeenLastCalledWith(DOC_PATH, 's1', undefined)
    expect(wrapper.find('[data-testid="command-doc-loading"]').exists()).toBe(false)

    readMock.mockResolvedValueOnce({ content: '# demo\n\nv2 marker\n', truncated: false, etag: '20-100' })
    changed('s1', [DOC_REL])
    await vi.waitFor(() => expect(readMock).toHaveBeenCalledTimes(2))
    // 重读带上次 etag（E5 ifNoneMatch 语义）
    expect(readMock).toHaveBeenLastCalledWith(DOC_PATH, 's1', '10-100')
    await vi.waitFor(() => expect(contentEl().text()).toContain('v2 marker'))
    // 静默路径：零 loading、零失败态（N-23）
    expect(wrapper.find('[data-testid="command-doc-loading"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="command-doc-load-failed"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('notModified → 正文原样保持（内容不替换）', async () => {
    await setup()
    readMock.mockResolvedValue({ content: '# demo\n\nv1 marker\n', truncated: false, etag: '10-100' })
    useSideDrawer().open('doc', { commandName: '/skill:demo' })
    const wrapper = mountPanel()
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.find('[data-testid="command-doc-content"]').text()).toContain('v1 marker'))
    readMock.mockResolvedValueOnce({ content: '', truncated: false, etag: '10-100', notModified: true })
    changed('s1', [DOC_REL])
    await vi.waitFor(() => expect(readMock).toHaveBeenCalledTimes(2))
    await flushPromises()
    expect(wrapper.find('[data-testid="command-doc-content"]').text()).toContain('v1 marker')
    expect(wrapper.find('[data-testid="command-doc-load-failed"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('路径不命中 / cwd 外文档 → 零重读', async () => {
    await setup()
    readMock.mockResolvedValue({ content: '# demo\n\nv1\n', truncated: false, etag: '10-100' })
    useSideDrawer().open('doc', { commandName: '/skill:demo' })
    const wrapper = mountPanel()
    await flushPromises()
    await vi.waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))
    // 其它路径的帧不触发
    changed('s1', ['other/file.ts'])
    await flushPromises()
    expect(readMock).toHaveBeenCalledTimes(1)
    // 异 sid 帧不触发（docRelativePath 按 sid 查 cwd，s2 无记录 → null → 跳过）
    changed('s2', [DOC_REL])
    await flushPromises()
    expect(readMock).toHaveBeenCalledTimes(1)
    wrapper.unmount()
  })

  it('删除后失效重读失败 → 既有失败态（command-doc-load-failed）', async () => {
    await setup()
    readMock.mockResolvedValue({ content: '# demo\n\nv1\n', truncated: false, etag: '10-100' })
    useSideDrawer().open('doc', { commandName: '/skill:demo' })
    const wrapper = mountPanel()
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.find('[data-testid="command-doc-content"]').exists()).toBe(true))
    readMock.mockRejectedValue(Object.assign(new Error('not found'), { code: 'not_found' }))
    changed('s1', [DOC_REL])
    await vi.waitFor(() => expect(wrapper.find('[data-testid="command-doc-load-failed"]').exists()).toBe(true))
    wrapper.unmount()
  })
})
