// dir-browser 目录浏览器三合一（remote-host-parity MD1/MD2/MD3 + R12；同特性族按主题归并同文件）。
//
// ① dir-browser 导航状态机逻辑面（原 dir-browser.test.ts）：
// - 纯路径工具：normalizePath/parentOf/crumbsOf/expandInputPath（~ 原样放行——运行时
//   展开，客户端伪展开成绝对路径是错误语义）/sortEntries（目录先、隐藏沉底、名字序）；
// - 状态机：open 首发导航（idle 才发）、seq 守卫丢弃迟到旧回包（并发导航后发为准）、
//   四相位（loading/ready/error/empty 由 entries 派生）、错误码透传（runtime FileError
//   五码镜像）、selectedPath 仅 ready 相位非空（失败态不产出 cwd——MD1 回填前提）、
//   upDisabled 根目录禁用、retry 重发原路径、goUp 回父目录、quick 源失败静默隐藏；
// - 复位：reset 后回 idle 且在途回包作废。
// ② 回填 × sheet-manager 单槽集成（原 dir-browser-backfill.test.ts，MD1 回填面 + R12）
// ③ DirectoryBrowserSheet 组件级渲染面（原 directory-browser-sheet.test.ts，MD1/MD3）
//
// mock 策略（②③统一）：@taiji/core barrel 只供 randomUuid（②消费面；③对 barrel 值零
// 消费——遮蔽 @taiji/ui barrel 经 SearchModal 顶层拉起 core barrel → bootstrap 的 WIP
// 耦合链，任意工厂形态均可，取超集）；app-runtime 整模块手写三件；file/workspace 两域
// mock 委托共享 hoisted mock（两节各自 beforeEach 重播种，节间互不依赖）。
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { computed, h, defineComponent, ref } from 'vue'
import NewTaskSheet from '../NewTaskSheet.vue'
import DirectoryBrowserSheet from '../DirectoryBrowserSheet.vue'
import { i18n } from '../../i18n'
import { activeSheet, closeSheet, openSheet, resetSheetManagerForTesting } from '../../shell/sheet-manager'
import type { DirListResult, Project, SessionSummary } from '@taiji/shared'
import {
  baseNameOf,
  crumbsOf,
  createDirBrowserNav,
  errorCodeOf,
  expandInputPath,
  normalizePath,
  parentOf,
  sortEntries,
  type DirBrowserDeps,
} from '../dir-browser'

const { fetchProjectsMock, createTaskMock, listDirMock, defaultDirMock, listRecentMock } = vi.hoisted(() => ({
  fetchProjectsMock: vi.fn<() => Promise<{ projects: Project[]; activeProjectId: string }>>(),
  createTaskMock: vi.fn<(input: unknown) => Promise<SessionSummary | null>>(),
  listDirMock: vi.fn<(path: string) => Promise<DirListResult>>(),
  defaultDirMock: vi.fn<() => Promise<string>>(),
  listRecentMock: vi.fn<() => Promise<{ cwd: string }[]>>(),
}))

// NewTaskSheet 消费面（randomUuid per-open 幂等键）；barrel 其余导出不在两节任一图内
// （③节原为空工厂遮蔽，取本超集等价——零消费面读 undefined 与读多余具名等价）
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

// ── ① 导航状态机（原 dir-browser.test.ts 正文，无 hooks 纯驱动）──

function bodyEl(testid: string): HTMLElement | null {
  return document.body.querySelector(`[data-testid="${testid}"]`)
}

function makeDeps(overrides: Partial<DirBrowserDeps> = {}) {
  return {
    listDir: vi.fn(async (path: string) => ({ path, entries: [], truncated: false })) as never,
    defaultSessionDir: vi.fn(async () => '/srv/ws') as never,
    listRecent: vi.fn(async () => [{ cwd: '/srv/ws/a' }, { cwd: '/srv/ws/b' }]) as never,
    ...overrides,
  }
}

/** 逐 tick 排空微任务（seq 守卫用受控 resolve 时再 flush） */
async function flush(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('纯路径工具', () => {
  it('normalizePath：去空段/. 段、.. 弹栈、恒以 / 开头', () => {
    expect(normalizePath('/a//b/./c')).toBe('/a/b/c')
    expect(normalizePath('/a/b/../c')).toBe('/a/c')
    expect(normalizePath('')).toBe('/')
    expect(normalizePath('/')).toBe('/')
  })

  it('parentOf：父目录；根的父 = 自身；尾斜杠容忍', () => {
    expect(parentOf('/a/b/c')).toBe('/a/b')
    expect(parentOf('/a')).toBe('/')
    expect(parentOf('/')).toBe('/')
    expect(parentOf('/a/b/')).toBe('/a')
  })

  it('crumbsOf：root 段 + 逐级累积绝对路径，末段 current', () => {
    const segs = crumbsOf('/a/b')
    expect(segs.map((s) => s.path)).toEqual(['/', '/a', '/a/b'])
    expect(segs.map((s) => s.name)).toEqual(['/', 'a', 'b'])
    expect(segs[0].current).toBe(false)
    expect(segs[2].current).toBe(true)
    expect(crumbsOf('/').every((s) => !s.current || s.path === '/')).toBe(true)
    expect(crumbsOf('/').find((s) => s.current)?.path).toBe('/')
  })

  it('expandInputPath：~ 与 ~/x 原样放行（运行时展开，禁本地伪展开）', () => {
    expect(expandInputPath('~', '/w')).toBe('~')
    expect(expandInputPath('~/projects', '/w')).toBe('~/projects')
    expect(expandInputPath('  ~  ', '/w')).toBe('~')
  })

  it('expandInputPath：绝对路径归一；相对输入按当前目录解析；空串 null', () => {
    expect(expandInputPath('/a//b/../c', '/w')).toBe('/a/c')
    expect(expandInputPath('sub', '/w/current')).toBe('/w/current/sub')
    expect(expandInputPath('sub', '/')).toBe('/sub')
    expect(expandInputPath('  ', '/w')).toBeNull()
    expect(expandInputPath('', '/w')).toBeNull()
  })

  it('sortEntries：目录先于文件、隐藏条目沉底、同组内名字序', () => {
    const sorted = sortEntries([
      { name: 'zed', type: 'dir' },
      { name: '.hidden', type: 'dir' },
      { name: 'alpha.txt', type: 'file' },
      { name: 'beta', type: 'dir' },
      { name: '.config', type: 'dir' },
    ])
    expect(sorted.map((e) => e.name)).toEqual(['beta', 'zed', '.config', '.hidden', 'alpha.txt'])
  })

  it('baseNameOf：末段；根恒 /', () => {
    expect(baseNameOf('/a/b/c')).toBe('c')
    expect(baseNameOf('/')).toBe('/')
    expect(baseNameOf('/a/')).toBe('a')
  })

  it('errorCodeOf：契约五码透传；未知/缺失码兜底 read_failed', () => {
    expect(errorCodeOf({ code: 'permission_denied' })).toBe('permission_denied')
    expect(errorCodeOf({ code: 'not_found' })).toBe('not_found')
    expect(errorCodeOf({ code: 'invalid_path' })).toBe('invalid_path')
    expect(errorCodeOf({ code: 'not_a_directory' })).toBe('not_a_directory')
    expect(errorCodeOf({ code: 'read_failed' })).toBe('read_failed')
    expect(errorCodeOf(new Error('boom'))).toBe('read_failed')
    expect(errorCodeOf({ code: 'unknown_x' })).toBe('read_failed')
    expect(errorCodeOf(null)).toBe('read_failed')
  })
})

describe('导航状态机（createDirBrowserNav）', () => {
  it('open 首发导航：ensureStarted 发 ~ 且只发一次（重开保持位置）', async () => {
    const deps = makeDeps({ listDir: vi.fn(async () => ({ path: '/Users/u', entries: [{ name: 'w', type: 'dir' as const }], truncated: false })) as never })
    const nav = createDirBrowserNav(deps)
    expect(nav.phase.value).toBe('idle')
    nav.ensureStarted()
    expect(deps.listDir).toHaveBeenCalledTimes(1)
    expect(deps.listDir).toHaveBeenCalledWith('~')
    await flush()
    expect(nav.phase.value).toBe('ready')
    // currentPath 以回包 result.path 为准（~ 已展开为绝对路径）
    expect(nav.currentPath.value).toBe('/Users/u')
    expect(nav.entries.value.map((e) => e.name)).toEqual(['w'])

    nav.ensureStarted() // 非 idle：不发第二次
    expect(deps.listDir).toHaveBeenCalledTimes(1)
  })

  it('seq 守卫：慢的旧导航回包被丢弃，后发导航裁决终态', async () => {
    let resolveA: (v: { path: string; entries: never[]; truncated: boolean }) => void = () => {}
    const deps = makeDeps({
      listDir: vi.fn((p: string) =>
        p === '/slow'
          ? new Promise((resolve) => {
              resolveA = resolve
            })
          : Promise.resolve({ path: p, entries: [{ name: 'fast', type: 'dir' as const }], truncated: false }),
      ) as never,
    })
    const nav = createDirBrowserNav(deps)
    nav.navigate('/slow')
    await flush()
    expect(nav.phase.value).toBe('loading')
    nav.navigate('/fast') // 后发（seq=2）
    await flush()
    expect(nav.phase.value).toBe('ready')
    expect(nav.currentPath.value).toBe('/fast')
    resolveA({ path: '/slow', entries: [], truncated: false }) // 迟到旧回包
    await flush()
    // 旧 seq 被 guard 丢弃：终态仍是 fast
    expect(nav.phase.value).toBe('ready')
    expect(nav.currentPath.value).toBe('/fast')
    expect(nav.entries.value.map((e) => e.name)).toEqual(['fast'])
  })

  it('错误相位：code 透传 + selectedPath 恒空（失败态不产出 cwd）+ retry 重发原路径', async () => {
    const deps = makeDeps({
      listDir: vi.fn((p: string) =>
        p === '/locked'
          ? Promise.reject(Object.assign(new Error('denied'), { code: 'permission_denied' }))
          : Promise.resolve({ path: p, entries: [], truncated: false }),
      ) as never,
    })
    const nav = createDirBrowserNav(deps)
    nav.navigate('/locked')
    await flush()
    expect(nav.phase.value).toBe('error')
    expect(nav.errorCode.value).toBe('permission_denied')
    expect(nav.errorPath.value).toBe('/locked')
    expect(nav.selectedPath.value).toBe('')

    nav.retry()
    await flush()
    expect(deps.listDir).toHaveBeenLastCalledWith('/locked')
    // 恢复后（同路径再成功——mock 仍拒；用另一路径验证恢复链）
    const nav2 = createDirBrowserNav(
      makeDeps({ listDir: vi.fn(async (p: string) => ({ path: p, entries: [], truncated: false })) as never }),
    )
    nav2.navigate('/ok')
    await flush()
    expect(nav2.phase.value).toBe('ready')
    expect(nav2.selectedPath.value).toBe('/ok')
  })

  it('向上/根禁用：根目录 upDisabled；goUp 回父目录', async () => {
    const deps = makeDeps({ listDir: vi.fn(async (p: string) => ({ path: p, entries: [], truncated: false })) as never })
    const nav = createDirBrowserNav(deps)
    nav.navigate('/a/b')
    await flush()
    expect(nav.upDisabled.value).toBe(false)
    nav.goUp()
    await flush()
    expect(nav.currentPath.value).toBe('/a')
    nav.goUp()
    await flush()
    expect(nav.currentPath.value).toBe('/')
    expect(nav.upDisabled.value).toBe(true)
    // 根上再点（UI 层按钮已 disabled 不再触达；状态机层契约 = parentOf('/') 恒 '/'，
    // goUp 根→根是重复导航同路径的幂等无害形态，根禁用由按钮 disabled 承担）
    nav.goUp()
    await flush()
    expect(nav.currentPath.value).toBe('/')
  })

  it('empty 相位：ready 且 entries 空由 isEmptyReady 派生（消费方模板判据）', async () => {
    const deps = makeDeps({ listDir: vi.fn(async (p: string) => ({ path: p, entries: [], truncated: false })) as never })
    const nav = createDirBrowserNav(deps)
    nav.navigate('/tmp-empty')
    await flush()
    expect(nav.phase.value).toBe('ready')
    expect(nav.entries.value).toEqual([])
    expect(nav.selectedPath.value).toBe('/tmp-empty') // 空目录仍可确认（选中=当前所在目录）
  })

  it('truncated 透传（runtime 截断事实直达，客户端不重算）', async () => {
    const deps = makeDeps({
      listDir: vi.fn(async (p: string) => ({ path: p, entries: [{ name: 'a', type: 'dir' as const }], truncated: true })) as never,
    })
    const nav = createDirBrowserNav(deps)
    nav.navigate('/big')
    await flush()
    expect(nav.truncated.value).toBe(true)
  })

  it('quick 源：成功补齐默认目录 + 最近（去重、上限 2）；失败静默隐藏对应 chip', async () => {
    const okDeps = makeDeps()
    const nav = createDirBrowserNav(okDeps)
    expect(nav.quickRows.value.map((q) => q.kind)).toEqual(['home'])
    nav.ensureStarted()
    await flush()
    const kinds = nav.quickRows.value.map((q) => q.kind)
    expect(kinds).toEqual(['home', 'defaultDir', 'recent', 'recent'])
    expect(nav.quickRows.value[2].label).toBe('a') // recent 文案 = basename
    expect(nav.quickRows.value[3].path).toBe('/srv/ws/b')

    const failDeps = makeDeps({
      defaultSessionDir: vi.fn(async () => {
        throw new Error('rpc down')
      }) as never,
      listRecent: vi.fn(async () => {
        throw new Error('rpc down')
      }) as never,
    })
    const nav2 = createDirBrowserNav(failDeps)
    nav2.ensureStarted()
    await flush()
    expect(nav2.quickRows.value.map((q) => q.kind)).toEqual(['home']) // 辅助流降级：只留主目录
  })

  it('defaultSessionDir 空串（runtime ensure 失败契约）→ 默认目录 chip 隐藏', async () => {
    const deps = makeDeps({ defaultSessionDir: vi.fn(async () => '') as never })
    const nav = createDirBrowserNav(deps)
    nav.ensureStarted()
    await flush()
    expect(nav.quickRows.value.map((q) => q.kind)).toEqual(['home', 'recent', 'recent'])
  })

  it('reset：回 idle、在途回包作废、下次 ensureStarted 重新首发', async () => {
    let resolvePending: (v: { path: string; entries: never[]; truncated: boolean }) => void = () => {}
    const deps = makeDeps({
      listDir: vi.fn((p: string) =>
        p === '~'
          ? Promise.resolve({ path: '/Users/u', entries: [], truncated: false })
          : new Promise((resolve) => {
              resolvePending = resolve
            }),
      ) as never,
    })
    const nav = createDirBrowserNav(deps)
    nav.ensureStarted()
    await flush()
    expect(nav.currentPath.value).toBe('/Users/u')
    nav.navigate('/pending')
    nav.reset()
    resolvePending({ path: '/pending', entries: [], truncated: false })
    await flush()
    expect(nav.phase.value).toBe('idle')
    expect(nav.currentPath.value).toBe('')
    nav.ensureStarted()
    expect(deps.listDir).toHaveBeenLastCalledWith('~')
  })
})

// ── ② 回填 × sheet-manager 单槽集成（原 dir-browser-backfill.test.ts）──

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

function seedHappyBackfill(): void {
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

describe('② 回填 × sheet-manager 单槽集成（原 dir-browser-backfill.test.ts）', () => {
beforeEach(() => {
  resetSheetManagerForTesting()
  i18n.global.locale.value = 'zh-CN'
  seedHappyBackfill()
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

})

// ── ③ DirectoryBrowserSheet 组件级渲染（原 directory-browser-sheet.test.ts）──

function bodyAll(testid: string): HTMLElement[] {
  return Array.from(document.body.querySelectorAll(`[data-testid="${testid}"]`))
}


const TREE: DirListResult = {
  path: '/probe/home',
  entries: [
    { name: 'zebra', type: 'dir' },
    { name: '.config', type: 'dir' },
    { name: 'alpha', type: 'dir' },
    { name: 'notes.txt', type: 'file' },
  ],
  truncated: false,
}

function seedHappySheet(): void {
  listDirMock.mockImplementation(async (p: string) => {
    if (p === '~') return { path: '/probe/home', entries: TREE.entries, truncated: false }
    if (p === '/probe/home/alpha') return { path: '/probe/home/alpha', entries: [], truncated: false }
    if (p === '/probe/home/locked') {
      throw Object.assign(new Error('denied'), { code: 'permission_denied' })
    }
    if (p === '/gone') throw Object.assign(new Error('nope'), { code: 'not_found' })
    return { path: p, entries: TREE.entries, truncated: false }
  })
  defaultDirMock.mockResolvedValue('/srv/ws')
  listRecentMock.mockResolvedValue([{ cwd: '/srv/ws' }, { cwd: '/srv/ws/proj-a' }, { cwd: '/srv/ws/proj-b' }])
}

async function mountBrowser(open = true): Promise<ReturnType<typeof mount>> {
  const wrapper = mount(DirectoryBrowserSheet, {
    props: { open },
    global: { plugins: [i18n] },
    attachTo: document.body,
  })
  await flushPromises()
  return wrapper
}
describe('③ DirectoryBrowserSheet 组件级渲染（原 directory-browser-sheet.test.ts）', () => {

beforeEach(() => {
  // 清共享 mock 的调用史（归并前本节是独立文件、mock 天然零历史；②节的导航调用残留会污染
  // 本节首例的 not.toHaveBeenCalled 断言）
  vi.clearAllMocks()
  seedHappySheet()
  // 锁 zh-CN（i18n 单例 detectLocale 读 navigator.language，happy-dom 默认 en-US）
  i18n.global.locale.value = 'zh-CN'
})

afterEach(() => {
  document.body.innerHTML = ''
  vi.clearAllMocks()
})

describe('DirectoryBrowserSheet 渲染（MD1 外观结构）', () => {
  it('closed 态不渲染；open 后骨架先行、ready 列表上图（骨架→列表相位互斥）', async () => {
    const wrapper = await mountBrowser(false)
    expect(bodyEl('directory-browser')).toBeNull()
    expect(listDirMock).not.toHaveBeenCalled()

    await wrapper.setProps({ open: true })
    await flushPromises()
    // 首发 ~；骨架在 RPC 未决窗口可见（mock 同 tick resolve，此处断言终态列表）
    expect(bodyEl('directory-browser')).not.toBeNull()
    expect(bodyEl('dir-skeleton')).toBeNull()
    expect(bodyEl('dir-list')).not.toBeNull()
  })

  it('ready 列表：行 dir-row（64px 行高 token，目录+文件全条目）、文件行禁用态、隐藏目录 mono 淡显档', async () => {
    const wrapper = await mountBrowser(true)
    const dirRows = bodyAll('dir-row')
    expect(dirRows.length).toBe(4) // 目录 3 + 文件 1（dir-row = 全部条目，demo 同名语义）
    // 行高契约：--m-row-h 64px（token class 断言；像素归真机探针）
    expect(dirRows[0].className).toContain('min-h-[var(--m-row-h)]')
    expect(dirRows[0].className).toContain('w-full')
    // 全行可点（button 承载整行）
    expect(dirRows[0].tagName).toBe('BUTTON')
    // 文件行 aria-disabled（点击不发导航）
    const fileRow = dirRows.find((r) => r.textContent?.includes('notes.txt'))
    expect(fileRow?.getAttribute('aria-disabled')).toBe('true')
    // 隐藏目录：mono + 淡显（名称 span 上 --m-text-sub mono 档，demo .dir-row.hidden .name 同位）
    const hidden = dirRows.find((r) => r.textContent?.includes('.config'))
    const hiddenName = hidden?.querySelector('span') as HTMLElement | null
    expect(hiddenName?.className).toContain('font-mono')
    // 主机徽标恒显
    expect(bodyEl('browser-host')?.textContent).toContain('主机')
    // 排序：目录先（alpha < zebra），隐藏目录沉到目录组底，文件组在后
    const names = dirRows.map((r) => r.textContent?.trim() ?? '')
    expect(names.indexOf('alpha')).toBeLessThan(names.indexOf('zebra'))
    expect(names.indexOf('.config')).toBeGreaterThan(names.indexOf('zebra'))
    expect(names.indexOf('.config')).toBeLessThan(names.indexOf('notes.txt'))
    wrapper.unmount()
  })

  it('向上按钮热区 ≥44px（--m-tap token）+ confirm/footer 结构（selected-path + 取消 + 选择此目录）', async () => {
    const wrapper = await mountBrowser(true)
    const up = bodyEl('dir-up')!
    expect(up.className).toContain('h-[var(--m-tap)]')
    expect(up.className).toContain('w-[var(--m-tap)]')
    expect(bodyEl('confirm-dir')).not.toBeNull()
    expect(bodyEl('browser-cancel')).not.toBeNull()
    expect(bodyEl('selected-path')?.textContent).toContain('/probe/home')
    // 路径输入热区
    const pathInput = bodyEl('dir-path-input')!
    expect(pathInput.closest('label')?.className).toContain('h-[var(--m-tap)]')
    wrapper.unmount()
  })

  it('快捷行：主目录 + 默认会话目录 + 最近（去重后上限 2，文案 = basename）', async () => {
    const wrapper = await mountBrowser(true)
    const quicks = bodyAll('dir-quick')
    // listRecent 含 '/srv/ws'（与默认会话目录同路径）→ 跨源去重不入列；recent 补足 2 名额
    expect(quicks.length).toBe(4)
    expect(quicks[0].textContent).toContain('主目录')
    expect(quicks[1].textContent).toContain('默认会话目录')
    expect(quicks[2].textContent).toContain('proj-a')
    expect(quicks[3].textContent).toContain('proj-b')
    wrapper.unmount()
  })

  it('进入子目录：行点击 → listDir 续传 + selected-path 跟随 + confirm 可发', async () => {
    const wrapper = await mountBrowser(true)
    const alphaRow = bodyAll('dir-row').find((r) => r.textContent?.includes('alpha'))!
    alphaRow.click()
    await flushPromises()
    expect(listDirMock).toHaveBeenLastCalledWith('/probe/home/alpha')
    expect(bodyEl('selected-path')?.textContent).toContain('/probe/home/alpha')
    expect(bodyEl('dir-empty')).not.toBeNull() // alpha 是空目录
    wrapper.unmount()
  })

  it('confirm emit 当前目录；close emit（取消/关闭两出口）', async () => {
    const wrapper = await mountBrowser(true)
    bodyEl('confirm-dir')!.click()
    await flushPromises()
    expect(wrapper.emitted('confirm')?.[0]).toEqual(['/probe/home'])

    bodyEl('browser-cancel')!.click()
    await flushPromises()
    expect(wrapper.emitted('close')).toHaveLength(1)

    bodyEl('browser-close')!.click()
    await flushPromises()
    expect(wrapper.emitted('close')).toHaveLength(2)
    wrapper.unmount()
  })
})

describe('DirectoryBrowserSheet 状态块（MD3 渲染面）', () => {
  it('错误块：role=alert + 错误码文案 + dir-error-retry / dir-error-up + confirm 禁用', async () => {
    const wrapper = await mountBrowser(true)
    // 导航到锁定目录（行点击 → permission_denied）
    const lockedRow = bodyAll('dir-row').find((r) => r.textContent?.includes('zebra'))
    // zebra 无锁定 mock → 直接路径输入错误态：手输 /gone 回车
    const input = bodyEl('dir-path-input') as HTMLInputElement
    input.value = '/gone'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()
    expect(listDirMock).toHaveBeenLastCalledWith('/gone')

    const err = bodyEl('dir-error')!
    expect(err.getAttribute('role')).toBe('alert')
    expect(err.textContent).toContain('目录不存在')
    expect(bodyEl('dir-error-retry')).not.toBeNull()
    expect(bodyEl('dir-error-up')).not.toBeNull()
    expect(bodyEl('confirm-dir')!.hasAttribute('disabled')).toBe(true)
    expect(bodyEl('selected-path')?.textContent).not.toContain('/gone')
    void lockedRow
    wrapper.unmount()
  })

  it('错误恢复：重试成功（同路径恢复 ready）+ dir-error-up 回上级', async () => {
    const wrapper = await mountBrowser(true)
    const input = bodyEl('dir-path-input') as HTMLInputElement
    input.value = '/gone'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()
    expect(bodyEl('dir-error')).not.toBeNull()

    // 恢复（mock 改判同路径成功）
    listDirMock.mockImplementation(async (p: string) => ({ path: p, entries: TREE.entries, truncated: false }))
    bodyEl('dir-error-retry')!.click()
    await flushPromises()
    expect(bodyEl('dir-error')).toBeNull()
    expect(bodyEl('dir-row')).not.toBeNull()

    // dir-error-up：再进错误态 → 返回上级（面包屑/向上同链）
    listDirMock.mockImplementation(async (p: string) => {
      if (p === '/gone') throw Object.assign(new Error('nope'), { code: 'not_found' })
      return { path: p, entries: [], truncated: false }
    })
    const input2 = bodyEl('dir-path-input') as HTMLInputElement
    input2.value = '/gone'
    input2.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    input2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()
    expect(bodyEl('dir-error')).not.toBeNull()
    bodyEl('dir-error-up')!.click()
    await flushPromises()
    expect(listDirMock).toHaveBeenLastCalledWith('/')
    wrapper.unmount()
  })

  it('骨架相位：在途导航渲染 dir-skeleton（loading 相位互斥）', async () => {
    let resolveNav!: (v: DirListResult) => void
    listDirMock.mockImplementation((p: string) => {
      if (p === '~') return Promise.resolve({ path: '/probe/home', entries: TREE.entries, truncated: false })
      return new Promise((resolve) => {
        resolveNav = resolve
      })
    })
    const wrapper = await mountBrowser(true)
    const alphaRow = bodyAll('dir-row').find((r) => r.textContent?.includes('alpha'))!
    alphaRow.click()
    await flushPromises()
    expect(bodyEl('dir-skeleton')).not.toBeNull()
    expect(bodyEl('dir-row')).toBeNull() // 相位互斥：loading 不残留旧列表
    resolveNav({ path: '/probe/home/alpha', entries: [], truncated: false })
    await flushPromises()
    expect(bodyEl('dir-skeleton')).toBeNull()
    expect(bodyEl('dir-empty')).not.toBeNull()
    wrapper.unmount()
  })

  it('面包屑：根段 + 逐级；祖先可点回跳；当前级禁用（dir-crumb-current）', async () => {
    const wrapper = await mountBrowser(true)
    expect(bodyEl('dir-crumb-current')?.textContent).toContain('/probe/home'.split('/').pop())
    const crumbs = bodyAll('dir-crumb')
    expect(crumbs.length).toBeGreaterThanOrEqual(2) // / + probe
    // 祖先回跳
    const rootCrumb = crumbs.find((c) => c.textContent?.trim() === '/')!
    rootCrumb.click()
    await flushPromises()
    expect(listDirMock).toHaveBeenLastCalledWith('/')
    wrapper.unmount()
  })

  it('向上按钮：子目录可用回上级；根目录禁用', async () => {
    const wrapper = await mountBrowser(true)
    const up = bodyEl('dir-up') as HTMLButtonElement
    expect(up.disabled).toBe(false)
    up.click() // /probe/home → /probe
    await flushPromises()
    expect(listDirMock).toHaveBeenLastCalledWith('/probe')
    up.click() // /probe → /
    await flushPromises()
    expect(listDirMock).toHaveBeenLastCalledWith('/')
    expect((bodyEl('dir-up') as HTMLButtonElement).disabled).toBe(true) // 根禁用
    wrapper.unmount()
  })

  it('路径输入 ~ 直达：Enter 发 ~（运行时展开），回包绝对路径回填输入框', async () => {
    const wrapper = await mountBrowser(true)
    // 先导航到别处
    const input = bodyEl('dir-path-input') as HTMLInputElement
    input.value = '/srv'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()
    expect(listDirMock).toHaveBeenLastCalledWith('/srv')
    // ~ 直达
    const input2 = bodyEl('dir-path-input') as HTMLInputElement
    input2.value = '~'
    input2.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()
    input2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await flushPromises()
    expect(listDirMock).toHaveBeenLastCalledWith('~')
    expect((bodyEl('dir-path-input') as HTMLInputElement).value).toBe('/probe/home')
    wrapper.unmount()
  })
})

})