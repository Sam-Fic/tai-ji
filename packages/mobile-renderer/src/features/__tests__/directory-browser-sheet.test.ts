// DirectoryBrowserSheet 组件级单测（remote-host-parity MD1/MD3 渲染面）。
//
// 锁定（demo 基准的结构性等价物——happy-dom 无布局引擎，尺寸断言落在 token class：
// 行高 = min-h-[var(--m-row-h)] 64px 档、热区 = --m-tap 档；真机像素级断言归
// run/probes/md-browser-e2e.mjs MD1 探针）：
// - testid 全集：directory-browser/browser-host/dir-crumbs/dir-up/dir-quick-row/
//   dir-quick/dir-path-input/dir-list/dir-skeleton/dir-empty/dir-error(±retry/up)/
//   dir-row/selected-path/confirm-dir/browser-cancel；
// - 四相位互斥：loading 骨架 → ready 列表（目录行可进、文件行禁用、隐藏目录淡显
//   mono 档）→ empty → error（role=alert）；
// - 主机徽标（hostBadge i18n）恒显；
// - confirm 仅 ready 相位可发（loading/error 态 confirm 禁用）；
// - i18n 双侧 key 对齐（MD4 静态面在探针复核，这里锁 zh 文案渲染）。
//
// mock 策略：vi.mock core api 域模块（dir-browser.ts defaultDeps 的 import 面）——
// 零 transport 依赖；Sheet 内容经 portal 渲染到 document.body（new-task-sheet.test 同款）。
// 另 shield '@taiji/core' barrel（空工厂）：@taiji/ui barrel 重导出 SearchModal → 其顶层
// import core barrel → bootstrap → use-connection 链会被并行枝 WIP 打断；本图对 barrel
// 值零消费，遮蔽后绿红不绑他人改动面。
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import DirectoryBrowserSheet from '../DirectoryBrowserSheet.vue'
import { i18n } from '../../i18n'
import type { DirListResult } from '@taiji/shared'

const { listDirMock, defaultDirMock, listRecentMock } = vi.hoisted(() => ({
  listDirMock: vi.fn<(path: string) => Promise<DirListResult>>(),
  defaultDirMock: vi.fn<() => Promise<string>>(),
  listRecentMock: vi.fn<() => Promise<{ cwd: string }[]>>(),
}))

// 本图对 core barrel 值零消费（ui barrel 经 SearchModal 顶层拉起它，见文件头）
vi.mock('@taiji/core', () => ({}))
vi.mock('@taiji/core/transport/api/domains/file', () => ({
  listDir: (path: string) => listDirMock(path),
}))
// dir-browser.ts 只消费 defaultSessionDir/listRecent 两名——工厂 mock 不经 importOriginal
// （避免拉起 core transport 链；域模块对本组件图无其他消费者）
vi.mock('@taiji/core/transport/api/domains/workspace', () => ({
  defaultSessionDir: () => defaultDirMock(),
  listRecent: () => listRecentMock(),
}))

function bodyEl(testid: string): HTMLElement | null {
  return document.body.querySelector(`[data-testid="${testid}"]`)
}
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

function seedHappy(): void {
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

beforeEach(() => {
  seedHappy()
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
