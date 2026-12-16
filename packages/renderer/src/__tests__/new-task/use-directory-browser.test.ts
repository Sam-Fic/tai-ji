/**
 * useDirectoryBrowser composable 断言（F-02-1 迟到回包守卫）。
 *
 * 背景：runtime 同连接消息 fire-and-forget 并发处理（connection-manager 不 await 前帧），
 * 两个导航 RPC 完成顺序不确定（大目录慢回包可落后于后发快回包）。守卫前旧回包无条件
 * 覆写 currentPath/entries/pathInput，确认即提交陈旧目录；守卫形态对齐移动端
 * mobile dir-browser 的 navSeq 判活（迟到回包整包丢弃 + loading 不误关）。
 *
 * mock 策略：@/api 门面两口可控（listDir 手动 resolve/reject 模拟乱序），remote-link
 * 用真 pinia（hostname 退化横线属合法装配，本文件不断言徽标）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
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

import { flushPromises } from '@vue/test-utils'

function dirResult(path: string, entries: Array<{ name: string; type: string }>) {
  return { path, entries, truncated: false }
}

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
