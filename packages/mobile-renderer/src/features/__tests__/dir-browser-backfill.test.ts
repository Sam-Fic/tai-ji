// 目录浏览器回填 × sheet-manager 单槽集成单测（remote-host-parity MD1 回填面 + R12）。
//
// 锁定（R12 风险的直接回归锚）：
// - newTask 槽全程不换名：打开浏览器（同槽视图态）→ 确认回填 → activeSheet 恒 'newTask'
//   （新槽方案会在确认时顶掉 newTask → open watcher 重置表单 → 回填丢失）；
// - 浏览器打开不调 openSheet（不与 sheet-manager 互斥语义交互）；浏览器关闭后 cwd
//   回填保留、浏览器视图收起；
// - 确认回填清 selectedChip（chip 派生只读态与浏览路径不同源，禁混排）；
// - 浏览器导航状态随 newTask 重开归零（epoch 重挂 → 重新首发 ~）。
//
// 进程内驱动：sheet-manager 是模块级单例 ref——直接 openSheet/closeSheet 驱动状态转移，
// NewTaskSheet 经 activeSheet 派生 open 绑定（App.vue 同款接线），零 DOM 外壳依赖。
//
// mock 策略（与 new-task-sheet.test 的差异——本文件**不经 importOriginal 装载真实
// app-runtime / '@taiji/core' barrel**）：@taiji/core 工厂 mock 只供 randomUuid、
// app-runtime 整模块手写三件（fetchProjects/createMobileTask/sessionList）。动因：
// barrel 链（bootstrap → use-connection）与并行枝的未提交 WIP 耦合，任何经 barrel
// 的装载都会把本文件的绿红绑定到他人改动面；回填链消费面只有上述四名，手写桩零
// 依赖即自包含。
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { computed, h, defineComponent, ref } from 'vue'
import NewTaskSheet from '../NewTaskSheet.vue'
import { i18n } from '../../i18n'
import { activeSheet, closeSheet, openSheet, resetSheetManagerForTesting } from '../../shell/sheet-manager'
import type { DirListResult, Project, SessionSummary } from '@taiji/shared'

const { fetchProjectsMock, createTaskMock, listDirMock, defaultDirMock, listRecentMock } = vi.hoisted(() => ({
  fetchProjectsMock: vi.fn<() => Promise<{ projects: Project[]; activeProjectId: string }>>(),
  createTaskMock: vi.fn<(input: unknown) => Promise<SessionSummary | null>>(),
  listDirMock: vi.fn<(path: string) => Promise<DirListResult>>(),
  defaultDirMock: vi.fn<() => Promise<string>>(),
  listRecentMock: vi.fn<() => Promise<{ cwd: string }[]>>(),
}))

// NewTaskSheet 消费面（randomUuid per-open 幂等键）；barrel 其余导出不在本图内
vi.mock('@taiji/core', () => ({
  randomUuid: () => `uuid-${Math.random().toString(36).slice(2, 10)}`,
}))
// NewTaskSheet 消费面三件（sessionList 需是 ref——aggregateProjectChips 直读 .value）
vi.mock('../../shell/app-runtime', () => ({
  fetchProjects: () => fetchProjectsMock(),
  createMobileTask: (input: unknown) => createTaskMock(input),
  sessionList: ref<SessionSummary[]>([]),
}))
vi.mock('@taiji/core/transport/api/domains/file', () => ({
  listDir: (path: string) => listDirMock(path),
}))
vi.mock('@taiji/core/transport/api/domains/workspace', () => ({
  defaultSessionDir: () => defaultDirMock(),
  listRecent: () => listRecentMock(),
}))

function bodyEl(testid: string): HTMLElement | null {
  return document.body.querySelector(`[data-testid="${testid}"]`)
}

/** 失败时也保证 unmount（afterEach 统一收尾）：中途 expect 失败后 wrapper 泄漏 +
 *  body.innerHTML 清空会让 Vue vnode 指向已移除节点，后续用例 patch 崩溃（级联污染） */
let liveWrapper: ReturnType<typeof mount> | null = null

/** App.vue 同款接线：NewTaskSheet open = (activeSheet === 'newTask') 派生 */
const Host = defineComponent({
  setup() {
    const open = computed(() => activeSheet.value === 'newTask')
    return () => h(NewTaskSheet, { open: open.value, onClose: () => closeSheet() })
  },
})

function seedHappy(): void {
  fetchProjectsMock.mockResolvedValue({
    projects: [{ id: 'proj-alpha', name: 'Alpha', lastUsedAt: 0 }],
    activeProjectId: 'proj-alpha',
  })
  createTaskMock.mockResolvedValue({ id: 's-new', label: '新会话', cwd: '/w', status: 'idle', lastActiveAt: 1 })
  listDirMock.mockImplementation(async (p: string) => {
    if (p === '~') return { path: '/probe/home', entries: [{ name: 'proj', type: 'dir' }], truncated: false }
    if (p === '/probe/home/proj') return { path: '/probe/home/proj', entries: [], truncated: false }
    return { path: p, entries: [], truncated: false }
  })
  defaultDirMock.mockResolvedValue('/srv/ws')
  listRecentMock.mockResolvedValue([{ cwd: '/srv/ws' }])
}

beforeEach(() => {
  resetSheetManagerForTesting()
  i18n.global.locale.value = 'zh-CN'
  seedHappy()
})

afterEach(() => {
  liveWrapper?.unmount()
  liveWrapper = null
  document.body.innerHTML = ''
  resetSheetManagerForTesting()
})

async function mountHostAndOpenNewTask(): Promise<ReturnType<typeof mount>> {
  // 先开槽再挂载（open=true 直挂——与既有 Sheet 族单测同形态；happy-dom + reka Presence
  // 对 closed 态首挂的 watcher 时序有未处理噪声，openSheet 后置翻转的语义面由后续
  // closeSheet/openSheet 转移用例覆盖）
  openSheet('newTask')
  const wrapper = mount(Host, { global: { plugins: [i18n] }, attachTo: document.body })
  liveWrapper = wrapper
  await flushPromises()
  return wrapper
}

describe('浏览器 × sheet-manager 同槽视图态（MD1 回填 + R12）', () => {
  it('openSheet(newTask) 拉起 Sheet；浏览主机入口（new-task-browse-host）恒在场', async () => {
    expect(activeSheet.value).toBeNull()
    const wrapper = await mountHostAndOpenNewTask()
    expect(activeSheet.value).toBe('newTask')
    // 注：Sheet data-testid 落 DialogRoot（不渲染元素），presence 断言落内容元素
    expect(bodyEl('new-task-browse-host')).not.toBeNull()
    wrapper.unmount()
  })

  it('确认回填全链：浏览 → 进子目录 → confirm-dir → cwd Input 回填 + 浏览器收起 + 槽位不变', async () => {
    const wrapper = await mountHostAndOpenNewTask()

    bodyEl('new-task-browse-host')!.click()
    await flushPromises()
    // 浏览器覆盖层上图（同槽视图态；sheet-manager 槽位未被替换——R12 断言点）
    expect(bodyEl('directory-browser')).not.toBeNull()
    expect(activeSheet.value).toBe('newTask')

    // 进子目录（首发 ~ → proj）
    const projRow = Array.from(document.body.querySelectorAll('[data-testid="dir-row"]')).find((r) =>
      r.textContent?.includes('proj'),
    ) as HTMLElement
    projRow.click()
    await flushPromises()
    expect(bodyEl('selected-path')?.textContent).toContain('/probe/home/proj')

    // 确认 → cwd 回填 + 浏览器收起 + newTask 槽仍活动
    bodyEl('confirm-dir')!.click()
    await flushPromises()
    const cwdInput = bodyEl('new-task-cwd') as HTMLInputElement
    expect(cwdInput.value).toBe('/probe/home/proj')
    expect(bodyEl('directory-browser')).toBeNull()
    expect(activeSheet.value).toBe('newTask')
    expect(bodyEl('new-task-cwd')).not.toBeNull()
    wrapper.unmount()
  })

  it('回填清 chip 选中态：先选项目 chip 再浏览确认 → Input 形态显示浏览路径（禁混排派生值）', async () => {
    const wrapper = await mountHostAndOpenNewTask()
    // 选中项目 chip → cwd 派生只读态
    const chip = bodyEl('new-task-chip-proj-alpha')!
    chip.click()
    await flushPromises()
    expect(bodyEl('new-task-cwd-derived')).not.toBeNull()

    // 浏览确认另一目录 → selectedChip 清空 → 回到 Input 形态
    bodyEl('new-task-browse-host')!.click()
    await flushPromises()
    bodyEl('confirm-dir')!.click()
    await flushPromises()
    expect(bodyEl('new-task-cwd-derived')).toBeNull()
    expect((bodyEl('new-task-cwd') as HTMLInputElement).value).toBe('/probe/home')
    wrapper.unmount()
  })

  it('单槽互斥不被浏览器穿透：浏览途中其他槽照常替换 newTask（manager 契约原样）', async () => {
    const wrapper = await mountHostAndOpenNewTask()
    bodyEl('new-task-browse-host')!.click()
    await flushPromises()
    expect(bodyEl('directory-browser')).not.toBeNull()

    // 打开另一槽（如 model）→ 单槽覆盖语义不变（浏览器随 newTask 一起让位）
    openSheet('model')
    await flushPromises()
    expect(activeSheet.value).toBe('model')
    expect(bodyEl('directory-browser')).toBeNull()
    closeSheet()
    await flushPromises()
    expect(activeSheet.value).toBeNull()
    wrapper.unmount()
  })

  it('newTask 重开：浏览器导航状态归零（epoch 重挂 → 重新首发 ~，选中回到主目录）', async () => {
    const wrapper = await mountHostAndOpenNewTask()
    bodyEl('new-task-browse-host')!.click()
    await flushPromises()
    // 导航到 /probe/home/proj 后关闭 newTask
    const projRow = Array.from(document.body.querySelectorAll('[data-testid="dir-row"]')).find((r) =>
      r.textContent?.includes('proj'),
    ) as HTMLElement
    projRow.click()
    await flushPromises()
    expect(bodyEl('selected-path')?.textContent).toContain('/probe/home/proj')
    closeSheet()
    await flushPromises()

    // 重开 newTask → 再次浏览 → 回到首发位置（~ → /probe/home），非上次位置
    openSheet('newTask')
    await flushPromises()
    bodyEl('new-task-browse-host')!.click()
    await flushPromises()
    expect(listDirMock).toHaveBeenLastCalledWith('~')
    expect(bodyEl('selected-path')?.textContent).toContain('/probe/home')
    wrapper.unmount()
  })

  it('closeSheet 全关：浏览器视图一并消失（槽位无残留）', async () => {
    const wrapper = await mountHostAndOpenNewTask()
    bodyEl('new-task-browse-host')!.click()
    await flushPromises()
    closeSheet()
    await flushPromises()
    expect(activeSheet.value).toBeNull()
    expect(bodyEl('directory-browser')).toBeNull()
    wrapper.unmount()
  })
})
