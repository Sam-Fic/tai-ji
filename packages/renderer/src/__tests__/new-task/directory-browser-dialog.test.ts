/**
 * DirectoryBrowserDialog 组件断言（remote-host-parity F1/F2/F3 的进程内驱动面，
 * DB1 外观 / DB2 导航与错误空态 / DB3 向上的轻量替代路径——真机外观由 DB1/DB2/DB3
 * 探针覆盖，本文件断言 testid 面与交互分支）。
 *
 * mock 策略：
 * - @/api（core 域 RPC 门面）——listDir/defaultSessionDir/listRecent 三口可控；
 * - remote-link store 用真 pinia（$patch 注入 connected hostInfo 供主机徽标断言）；
 * - Dialog 内容 teleport 到 body，经 document 查询拿 DOMWrapper（mcp-section 先例）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises, DOMWrapper, type VueWrapper } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { DirListResult, RemoteLinkStatus } from '@taiji/shared'
import DirectoryBrowserDialog from '@/components/new-task/DirectoryBrowserDialog.vue'
import { useRemoteLinkStore } from '@/stores/remote-link'
import { useDirectoryBrowser } from '@/composables/features/new-task/useDirectoryBrowser'

const apiMock = vi.hoisted(() => ({
  listDir: vi.fn(),
  defaultSessionDir: vi.fn(),
  listRecent: vi.fn(),
}))
vi.mock('@/api', () => ({
  file: { listDir: apiMock.listDir },
  workspace: {
    defaultSessionDir: apiMock.defaultSessionDir,
    listRecent: apiMock.listRecent,
  },
}))

function dirResult(path: string, entries: DirListResult['entries']): DirListResult {
  return { path, entries, truncated: false }
}

const ROOT = '/remote/projects'
const ENTRIES: DirListResult['entries'] = [
  { name: 'reports', type: 'dir' },
  { name: 'README.md', type: 'file', size: 1200 },
  { name: '.hidden-cache', type: 'dir' },
  { name: 'notes.txt', type: 'file', size: 48 },
]

function seedRemoteHost(): void {
  const store = useRemoteLinkStore()
  const hostInfo = {
    hostname: 'dev-box-01',
    platform: 'linux',
    osVersion: '6.1',
    appVersion: '0.13.0',
    protocolVersion: 1,
    runtimeId: 'rt-1',
    startedAt: 1,
    uptime: 10,
  }
  store.$patch({
    status: { phase: 'connected', hostInfo } as RemoteLinkStatus,
  })
}

async function mountDialog(initialPath?: string): Promise<VueWrapper> {
  seedRemoteHost()
  apiMock.listDir.mockResolvedValue(dirResult(ROOT, ENTRIES))
  apiMock.defaultSessionDir.mockResolvedValue('/srv/default-session')
  apiMock.listRecent.mockResolvedValue([
    { cwd: '/remote/recent-a', pinned: false },
    { cwd: '/remote/recent-b', pinned: false },
  ])
  const wrapper = mount(DirectoryBrowserDialog, {
    attachTo: document.body,
    props: initialPath ? { initialPath } : {},
  })
  await flushPromises()
  return wrapper
}

/** Dialog 内容 teleport 到 body，经 document 查询拿 DOMWrapper（mcp-section 先例）。 */
function q(testid: string): DOMWrapper<Element> {
  const el = document.querySelector(`[data-testid="${testid}"]`)
  expect(el, `element not found: ${testid}`).toBeTruthy()
  return new DOMWrapper(el as Element)
}

function qAll(testid: string): Element[] {
  return [...document.querySelectorAll(`[data-testid="${testid}"]`)]
}

beforeEach(() => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  document.body.innerHTML = ''
})

describe('DirectoryBrowserDialog · DB1 外观面', () => {
  it('挂载即列初始目录：dialog/浏览器徽标/selected-path/confirm-dir/dir-up 全部在位，初始路径 = ~（远程主目录）', async () => {
    await mountDialog()
    expect(apiMock.listDir).toHaveBeenCalledWith('~')
    // testid 基准面（demo 锚点）：directory-browser / browser-host / dir-row / dir-up / selected-path / confirm-dir
    for (const id of ['directory-browser', 'browser-host', 'dir-up', 'selected-path', 'confirm-dir']) {
      expect(qAll(id).length, id).toBeGreaterThan(0)
    }
    // dir-row 渲染 runtime 条目（目录/文件/隐藏目录）
    const rows = qAll('dir-row').map((r) => r.textContent ?? '')
    expect(rows.some((t) => t.includes('reports'))).toBe(true)
    expect(rows.some((t) => t.includes('README.md'))).toBe(true)
    expect(rows.some((t) => t.includes('.hidden-cache'))).toBe(true)
    // 选中语义 = 当前所在目录（runtime 归一后绝对路径）
    expect(q('selected-path').text()).toBe(ROOT)
    // 主机徽标来自快照 hostInfo
    expect(q('browser-host').text()).toContain('dev-box-01')
    // 快捷行：主目录 + 默认会话目录 + 最近 chips
    expect(apiMock.defaultSessionDir).toHaveBeenCalledTimes(1)
    expect(apiMock.listRecent).toHaveBeenCalledTimes(1)
    expect(qAll('dir-quick-home').length).toBe(1)
    expect(qAll('dir-quick-default').length).toBe(1)
    expect(qAll('dir-quick-recent').length).toBe(2)
  })

  it('隐藏目录淡显（hidden 行带等宽 dim 形态类）', async () => {
    await mountDialog()
    const hiddenRow = qAll('dir-row').find((r) => (r.textContent ?? '').includes('.hidden-cache'))
    expect(hiddenRow?.querySelector('span.font-mono')).toBeTruthy()
  })

  it('文件行大小列展示（dir 行不显大小）', async () => {
    await mountDialog()
    const fileRow = qAll('dir-row').find((r) => (r.textContent ?? '').includes('README.md'))
    expect(fileRow?.textContent).toContain('1.2 KB')
  })
})

describe('DirectoryBrowserDialog · DB2 导航与错误空态', () => {
  it('点目录行进入子目录 → selected-path 更新为新目录', async () => {
    await mountDialog()
    apiMock.listDir.mockResolvedValue(
      dirResult(ROOT + '/reports', [{ name: 'q3.csv', type: 'file', size: 7 }]),
    )
    const subRow = qAll('dir-row').find((r) => (r.textContent ?? '').includes('reports'))
    ;(subRow as HTMLElement).click()
    await flushPromises()
    expect(apiMock.listDir).toHaveBeenLastCalledWith(ROOT + '/reports')
    expect(q('selected-path').text()).toBe(ROOT + '/reports')
  })

  it('路径输入回车直跳（~ 形态直传 runtime；相对输入按当前目录归一）', async () => {
    await mountDialog()
    apiMock.listDir.mockResolvedValue(dirResult('/remote/other', []))
    const input = q('dir-path-input')
    ;(input.element as HTMLInputElement).value = '~/documents'
    await input.trigger('input')
    await input.trigger('keydown.enter')
    await flushPromises()
    expect(apiMock.listDir).toHaveBeenLastCalledWith('~/documents')
    // 相对输入归一
    ;(input.element as HTMLInputElement).value = 'reports'
    await input.trigger('input')
    await input.trigger('keydown.enter')
    await flushPromises()
    expect(apiMock.listDir).toHaveBeenLastCalledWith('/remote/other/reports')
  })

  it('listDir 拒绝 → dir-error（重试 + 返回上级出口），selected-path 保持最后成功目录', async () => {
    await mountDialog()
    apiMock.listDir.mockRejectedValueOnce(Object.assign(new Error('权限不足: /remote/locked'), { code: 'permission_denied' }))
    apiMock.listDir.mockResolvedValue(dirResult(ROOT, ENTRIES))
    // 直跳一个无权限目录（错误态）
    const input = q('dir-path-input')
    ;(input.element as HTMLInputElement).value = '/remote/locked'
    await input.trigger('input')
    await input.trigger('keydown.enter')
    await flushPromises()
    expect(qAll('dir-error').length).toBe(1)
    expect(qAll('dir-error-retry').length).toBe(1)
    expect(qAll('dir-error-up').length).toBe(1)
    // selected-path 不回退（保持最后成功目录）
    expect(q('selected-path').text()).toBe(ROOT)
    // 重试成功 → 错误条消失
    await q('dir-error-retry').trigger('click')
    await flushPromises()
    expect(apiMock.listDir).toHaveBeenLastCalledWith('/remote/locked')
    expect(qAll('dir-error').length).toBe(0)
  })

  it('错误态「返回上级」→ 回退到失败目标的父目录（demo errBack 语义）', async () => {
    await mountDialog()
    // 先进入 root 子级，再直跳一个深层无权限目录：失败目标 ≠ 当前目录
    apiMock.listDir.mockResolvedValue(dirResult(ROOT, ENTRIES))
    apiMock.listDir.mockRejectedValueOnce(Object.assign(new Error('权限不足: /remote/locked/deep'), { code: 'permission_denied' }))
    const input = q('dir-path-input')
    ;(input.element as HTMLInputElement).value = '/remote/locked/deep'
    await input.trigger('input')
    await input.trigger('keydown.enter')
    await flushPromises()
    expect(qAll('dir-error').length).toBe(1)
    // error-up → 失败目标的父目录（/remote/locked），而非最后成功目录（ROOT）的父
    apiMock.listDir.mockResolvedValue(dirResult('/remote/locked', []))
    await q('dir-error-up').trigger('click')
    await flushPromises()
    expect(apiMock.listDir).toHaveBeenLastCalledWith('/remote/locked')
    expect(qAll('dir-error').length).toBe(0)
  })

  it('空目录 → dir-empty 空态', async () => {
    await mountDialog()
    apiMock.listDir.mockResolvedValue(dirResult('/remote/void', []))
    const input = q('dir-path-input')
    ;(input.element as HTMLInputElement).value = '/remote/void'
    await input.trigger('input')
    await input.trigger('keydown.enter')
    await flushPromises()
    expect(qAll('dir-empty').length).toBe(1)
  })

  it('truncated 标记上图（runtime 截断事实透传）', async () => {
    await mountDialog()
    apiMock.listDir.mockResolvedValue({ path: ROOT, entries: ENTRIES, truncated: true })
    const input = q('dir-path-input')
    ;(input.element as HTMLInputElement).value = ROOT
    await input.trigger('input')
    await input.trigger('keydown.enter')
    await flushPromises()
    expect(qAll('dir-truncated').length).toBe(1)
  })
})

describe('DirectoryBrowserDialog · DB3 向上按钮', () => {
  it('非根目录 dir-up 可用：点击返回上级（selected-path 同步）', async () => {
    await mountDialog()
    const up = q('dir-up')
    expect((up.element as HTMLButtonElement).disabled).toBe(false)
    apiMock.listDir.mockResolvedValue(dirResult('/remote', ENTRIES))
    await up.trigger('click')
    await flushPromises()
    expect(apiMock.listDir).toHaveBeenLastCalledWith('/remote')
    expect(q('selected-path').text()).toBe('/remote')
  })

  it('根目录 dir-up 禁用', async () => {
    await mountDialog()
    apiMock.listDir.mockResolvedValue(dirResult('/', [{ name: 'home', type: 'dir' }]))
    const input = q('dir-path-input')
    ;(input.element as HTMLInputElement).value = '/'
    await input.trigger('input')
    await input.trigger('keydown.enter')
    await flushPromises()
    expect((q('dir-up').element as HTMLButtonElement).disabled).toBe(true)
  })

  it('面包屑祖先回跳', async () => {
    await mountDialog()
    apiMock.listDir.mockResolvedValue(dirResult('/remote', ENTRIES))
    const crumbs = qAll('dir-crumb')
    // crumbs = [/ 根段, remote 段]；点 / 段回根
    const rootCrumb = crumbs[0]!
    apiMock.listDir.mockResolvedValue(dirResult('/', [{ name: 'home', type: 'dir' }]))
    ;(rootCrumb as HTMLElement).click()
    await flushPromises()
    expect(apiMock.listDir).toHaveBeenLastCalledWith('/')
  })
})

describe('DirectoryBrowserDialog · 确认与取消出口', () => {
  it('confirm-dir → emit confirm（cwd = 当前所在目录）', async () => {
    const wrapper = await mountDialog()
    await q('confirm-dir').trigger('click')
    expect(wrapper.emitted('confirm')).toEqual([[{ cwd: ROOT }]])
  })

  it('取消按钮 → emit cancel', async () => {
    const wrapper = await mountDialog()
    await q('dir-browser-cancel').trigger('click')
    expect(wrapper.emitted('cancel')).toHaveLength(1)
  })
})

// ======== 来源：use-directory-browser.test.ts（F-02-1 navSeq 守卫——同一目录浏览器特性的
// composable 逻辑面随 Dialog 渲染面归并同文件；@/api hoisted mock 同形共用）========
/** 手动 resolve 的可控 listDir 回包（乱序注入用） */
function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('useDirectoryBrowser navSeq 守卫（F-02-1）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('乱序回包：后发快导航先落位，先发慢回包迟到不覆写 currentPath/entries/pathInput', async () => {
    const slow = deferred<ReturnType<typeof dirResult>>()
    const fast = deferred<ReturnType<typeof dirResult>>()
    apiMock.listDir.mockImplementation((p: string) =>
      p === '/slow/big' ? slow.promise : fast.promise,
    )

    const browser = useDirectoryBrowser()
    // 先发导航挂起（大目录慢回包），随即后发快导航（两者均不 await——挂起 promise 由下方手动 resolve）
    void browser.navigate('/slow/big')
    void browser.navigate('/fast/small')
    fast.resolve(dirResult('/fast/small', [{ name: 'only.txt', type: 'file' }]))
    await flushPromises()

    expect(browser.currentPath.value).toBe('/fast/small')
    expect(browser.sortedEntries.value).toEqual([{ name: 'only.txt', type: 'file' }])
    expect(browser.pathInput.value).toBe('/fast/small')

    // 慢回包迟到：守卫判活失败，整体丢弃，不得把状态翻回 big
    slow.resolve(dirResult('/slow/big', Array.from({ length: 5 }, (_, i) => ({ name: `f${i}`, type: 'file' }))))
    await flushPromises()

    expect(browser.currentPath.value).toBe('/fast/small')
    expect(browser.sortedEntries.value).toEqual([{ name: 'only.txt', type: 'file' }])
    expect(browser.pathInput.value).toBe('/fast/small')
    expect(browser.loading.value).toBe(false)
    expect(browser.error.value).toBeNull()
  })

  it('迟到失败回包不落错误条：错误条只反映最新导航', async () => {
    const slow = deferred<ReturnType<typeof dirResult>>()
    apiMock.listDir.mockImplementation((p: string) =>
      p === '/slow/big' ? slow.promise : Promise.resolve(dirResult('/fast/small', [])),
    )

    const browser = useDirectoryBrowser()
    void browser.navigate('/slow/big')
    await browser.navigate('/fast/small')
    await flushPromises()
    expect(browser.currentPath.value).toBe('/fast/small')
    expect(browser.error.value).toBeNull()

    slow.reject({ code: 'permission_denied', message: 'denied' })
    await flushPromises()

    expect(browser.error.value).toBeNull()
    expect(browser.currentPath.value).toBe('/fast/small')
    expect(browser.loading.value).toBe(false)
  })

  it('最新导航失败正常落错误条（守卫不误伤当次导航）', async () => {
    apiMock.listDir.mockRejectedValue({ code: 'not_a_directory', message: 'not dir' })
    const browser = useDirectoryBrowser()
    await browser.navigate('/bad')
    await flushPromises()

    expect(browser.error.value).toMatchObject({ code: 'not_a_directory', path: '/bad' })
    expect(browser.loading.value).toBe(false)
  })
})
