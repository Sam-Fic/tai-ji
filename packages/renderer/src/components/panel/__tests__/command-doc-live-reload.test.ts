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
import { defineComponent, h, ref, watch } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { dispatchSession } from '@taiji/core/transport/api'
import { getSettingsStore } from '@taiji/core'
import type { SkillInfo } from '@taiji/shared'
import { useCommandStore, __testing } from '@/composables/features/command/useCommandStore'
import { useSideDrawer, resetSideDrawer } from '@/composables/features/drawer/useSideDrawer'
import { __resetVisibleFacesForTest, refreshVisibleFaces } from '@/composables/features/file-tree/refresh-visible-faces'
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

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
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
  __resetVisibleFacesForTest()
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

  it('P2-4 切换 skill→非 skill→原 skill：清正文同清 etag，notModified 不导致正文空白', async () => {
    useCommandStore().applyCommands('s1', [
      { name: '/skill:demo', description: 'demo skill', source: 'skill', sourceInfo: { path: DOC_PATH, source: 'skill', scope: 'project' } },
      { name: '/plain', description: 'plain command', source: 'builtin' },
    ])
    const settings = getSettingsStore()
    settings.skills.value = SKILLS as typeof settings.skills.value
    readMock.mockImplementation(async (_p: string, _sid?: string, ifNone?: string) => {
      if (ifNone === '10-100') return { content: '', truncated: false, etag: '10-100', notModified: true }
      return { content: '# demo\n\nv1 marker\n', truncated: false, etag: '10-100' }
    })
    useSideDrawer().open('doc', { commandName: '/skill:demo' })
    const wrapper = mountPanel()
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.find('[data-testid="command-doc-content"]').text()).toContain('v1 marker'))

    useSideDrawer().open('doc', { commandName: '/plain' })
    await flushPromises()
    useSideDrawer().open('doc', { commandName: '/skill:demo' })
    await flushPromises()
    await vi.waitFor(() => expect(readMock).toHaveBeenCalledTimes(2))
    // 正文清空后旧 etag 不再参与 ifNoneMatch
    expect(readMock).toHaveBeenLastCalledWith(DOC_PATH, 's1', undefined)
    await flushPromises()
    expect(wrapper.find('[data-testid="command-doc-content"]').text()).toContain('v1 marker')
    wrapper.unmount()
  })

  it('P1-4 同文档加载在途 + notModified 静默重读并发：loading 态收敛且正文恢复', async () => {
    const OTHER_PATH = '/repo/.agents/skills/other/SKILL.md'
    const otherSkill: SkillInfo = {
      id: 'sk-other',
      name: 'other',
      description: 'other skill',
      enabled: true,
      source: 'agents',
      triggers: [],
      sourcePath: OTHER_PATH,
      content: '',
      effective: true,
    }
    useCommandStore().applyCommands('s1', [
      { name: '/skill:demo', description: 'demo skill', source: 'skill', sourceInfo: { path: DOC_PATH, source: 'skill', scope: 'project' } },
      { name: '/skill:other', description: 'other skill', source: 'skill', sourceInfo: { path: OTHER_PATH, source: 'skill', scope: 'project' } },
    ])
    const settings = getSettingsStore()
    settings.skills.value = [...SKILLS, otherSkill] as typeof settings.skills.value
    const dOther = deferred<{ content: string; truncated: boolean; etag: string }>()
    const dDemo = deferred<{ content: string; truncated: boolean; etag: string }>()
    let call = 0
    readMock.mockImplementation((path: string) => {
      call += 1
      if (path === OTHER_PATH) return dOther.promise
      if (call === 1) return Promise.resolve({ content: '# demo\n\nv1\n', truncated: false, etag: '10-100' })
      if (call === 3) return dDemo.promise
      if (call === 4) return Promise.resolve({ content: '', truncated: false, etag: '10-100', notModified: true })
      return Promise.resolve({ content: '# demo\n\nv2 marker\n', truncated: false, etag: '20-100' })
    })
    useSideDrawer().open('doc', { commandName: '/skill:demo' })
    const wrapper = mountPanel()
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.find('[data-testid="command-doc-content"]').exists()).toBe(true))

    useSideDrawer().open('doc', { commandName: '/skill:other' })
    await flushPromises()
    useSideDrawer().open('doc', { commandName: '/skill:demo' })
    await flushPromises()
    await vi.waitFor(() => expect(readMock).toHaveBeenCalledTimes(3))

    changed('s1', [DOC_REL])
    await vi.waitFor(() => expect(readMock).toHaveBeenCalledTimes(5))
    await flushPromises()
    expect(wrapper.find('[data-testid="command-doc-loading"]').exists()).toBe(false)
    await vi.waitFor(() => expect(wrapper.find('[data-testid="command-doc-content"]').text()).toContain('v2 marker'))

    // 在途旧加载迟到：不得覆盖新正文
    dDemo.resolve({ content: '# demo\n\nstale\n', truncated: false, etag: '10-100' })
    dOther.resolve({ content: '# other', truncated: false, etag: '5-5' })
    await flushPromises()
    expect(wrapper.find('[data-testid="command-doc-content"]').text()).toContain('v2 marker')
    wrapper.unmount()
  })

  it('P3-4 窗口 focus 补偿边沿：可见面静默重读当前文档（cwd 外文档 F9 边沿）', async () => {
    await setup()
    readMock.mockResolvedValue({ content: '# demo\n\nv1 marker\n', truncated: false, etag: '10-100' })
    useSideDrawer().open('doc', { commandName: '/skill:demo' })
    const wrapper = mountPanel()
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.find('[data-testid="command-doc-content"]').text()).toContain('v1 marker'))

    readMock.mockClear()
    readMock.mockResolvedValue({ content: '', truncated: false, etag: '10-100', notModified: true })
    window.dispatchEvent(new Event('focus'))
    await vi.waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))
    expect(readMock).toHaveBeenCalledWith(DOC_PATH, 's1', '10-100')
    await flushPromises()
    expect(wrapper.find('[data-testid="command-doc-loading"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="command-doc-content"]').text()).toContain('v1 marker')
    wrapper.unmount()
  })

  it('P3-4 / P5-1 切 session 边沿（真实父子 props 拓扑）：pre-flush 统一入口 + 微任务复评 → 以新 sessionId 静默重读', async () => {
    await setup()
    readMock.mockResolvedValue({ content: '# demo\n\nv1 marker\n', truncated: false, etag: '10-100' })
    useSideDrawer().open('doc', { commandName: '/skill:demo' })
    // 复刻 PanelContainer 拓扑：父级常驻 watcher（pre-flush）先于子组件 props 传播触发统一入口
    const sid = ref('s1')
    const Host = defineComponent({
      setup() {
        watch(sid, (s) => {
          if (s) refreshVisibleFaces(s)
        })
        return () => h(CommandDocPanel, { sessionId: sid.value })
      },
    })
    const wrapper = mount(Host, { global: { stubs: { MarkdownRenderer: mdStub } } })
    await flushPromises()
    await vi.waitFor(() => expect(wrapper.find('[data-testid="command-doc-content"]').exists()).toBe(true))

    readMock.mockClear()
    sid.value = 's2'
    await flushPromises()
    await vi.waitFor(() => expect(readMock).toHaveBeenCalledTimes(1))
    expect(readMock).toHaveBeenCalledWith(DOC_PATH, 's2', '10-100')
    await flushPromises()
    expect(wrapper.find('[data-testid="command-doc-content"]').text()).toContain('v1 marker')
    wrapper.unmount()
  })

  it('P4-2 warn 内插文档路径压平换行（防日志行伪造）', async () => {
    const forgedPath = '/repo/.agents/skills/de\nmo[forged]/SKILL.md'
    useCommandStore().applyCommands('s1', [
      { name: '/forged', description: 'forged', source: 'skill', sourceInfo: { path: forgedPath, source: 'skill', scope: 'project' } },
    ])
    readMock.mockRejectedValue(new Error('not found'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    useSideDrawer().open('doc', { commandName: '/forged' })
    const wrapper = mountPanel()
    await flushPromises()
    await vi.waitFor(() => expect(warn).toHaveBeenCalled())
    const msg = warn.mock.calls.map((c) => String(c[0])).find((m) => m.includes('SKILL.md 读取失败')) ?? ''
    expect(msg).not.toMatch(/[\r\n\u2028\u2029]/)
    expect(msg).toContain('/repo/.agents/skills/de mo[forged]/SKILL.md')
    warn.mockRestore()
    wrapper.unmount()
  })
})
