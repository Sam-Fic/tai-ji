/**
 * useLoadMoreHistory 单测（[shift-window 2026-12-15] isPrepend 误真窗口收窄回归）。
 *
 * 背景：handleLoadMore 原实现把 isPrepend=true 保持到 finally（await loadMoreHistory + nextTick
 * 完成）——慢网翻页期间窗口是「整段 await」，期间任何尾部 append（用户发送 / system/bash
 * notice / streaming 开新回合）都被 virtua 当成当前插处理（:shift 的 reverse scroll adjustment
 * 按插入项估算高度 scrollBy 补偿），视口瞬跳一个估算高度。
 * 修复：置位后首次长度变化即安排 nextTick 复位（与 virtua 消费 length change 的时序兼容），
 * finally 复位保留作兜底。本套件锁定两条复位路径与时序。
 *
 * mock 策略：useChat / useChatStore 打桩（loadMoreHistory 用可控 pending Promise 承载「慢网」
 * 窗口），useSessionScopedState 真实使用。composable 消费方 onMounted 注册 watch（创建期求值
 * itemCount 闭包会命中宿主 TDZ，见 useLoadMoreHistory.ts 注释）——测试经最小宿主组件挂载
 * （真实组件上下文），count 用 ref 注入（watch 依赖收集需要响应式源；生产 itemCount 是
 * streamItems.length 响应式派生）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { nextTick, ref, createApp, h, type Ref } from 'vue'

const loadMoreHistory = vi.fn<() => Promise<boolean>>()
const hasMoreHistory = vi.fn<() => boolean>()

vi.mock('@/composables/features/chat/useChat', () => ({
  useChat: () => ({ loadMoreHistory, hasMoreHistory }),
}))

vi.mock('@/stores/chat', () => ({
  useChatStore: () => ({ getBaselinePrependTick: () => 0 }),
}))

const { useLoadMoreHistory } = await import('@/composables/panel/useLoadMoreHistory')

describe('useLoadMoreHistory — [shift-window 2026-12-15] isPrepend 复位时序', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    loadMoreHistory.mockReset()
    hasMoreHistory.mockReset()
    hasMoreHistory.mockReturnValue(true)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  /** 最小宿主组件挂载（composable 的 onMounted watch 需要真实组件上下文） */
  function mountHost(count: Ref<number>) {
    const api: Record<string, unknown> = {}
    const app = createApp({
      setup() {
        Object.assign(api, useLoadMoreHistory(() => 's1', () => count.value))
        return () => h('div')
      },
    })
    const root = document.createElement('div')
    document.body.appendChild(root)
    app.mount(root)
    return {
      api: api as unknown as ReturnType<typeof useLoadMoreHistory>,
      unmount: () => {
        app.unmount()
        root.remove()
      },
    }
  }

  /** 微任务多拍 flush（watch pre flush → 回调内 nextTick → 复位，共 2+ 拍） */
  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 4; i += 1) await Promise.resolve()
    await nextTick()
    for (let i = 0; i < 4; i += 1) await Promise.resolve()
  }

  it('慢网翻页：长度变化（前插数据抵达）后一拍复位，此时 handleLoadMore 仍在 await（窗口已收窄）', async () => {
    let resolveLoad!: (v: boolean) => void
    loadMoreHistory.mockImplementation(() => new Promise<boolean>((r) => { resolveLoad = r }))
    const count = ref(10)
    const { api, unmount } = mountHost(count)
    await flushMicrotasks() // onMounted watch 注册完成

    const p = api.handleLoadMore()
    expect(api.isPrepend.value).toBe(true)
    expect(api.loadingMore.value).toBe(true)
    await flushMicrotasks() // 置位 watch 首触发（长度未变 → no-op）

    // 前插数据抵达（长度 10 → 20）：修复点——此刻 loadMoreHistory 仍在 pending
    count.value = 20
    await flushMicrotasks()
    expect(loadMoreHistory.mock.calls.length).toBeGreaterThanOrEqual(1)
    expect(api.loadingMore.value).toBe(true) // 仍在 await（慢网）
    expect(api.isPrepend.value).toBe(false) // ← 收窄生效：置位后一拍即复位

    resolveLoad(true)
    await p
    expect(api.isPrepend.value).toBe(false)
    expect(api.loadingMore.value).toBe(false)
    unmount()
  })

  it('加载失败（长度不变）：finally 兜底复位仍生效', async () => {
    loadMoreHistory.mockResolvedValue(false)
    const count = ref(10)
    const { api, unmount } = mountHost(count)
    await flushMicrotasks()

    await api.handleLoadMore()
    await flushMicrotasks()

    expect(count.value).toBe(10) // 长度未变（失败）
    expect(api.loadingMore.value).toBe(false)
    expect(api.isPrepend.value).toBe(false) // finally 兜底复位
    unmount()
  })

  it('连续两页：每页置位各自在长度变化后一拍复位（第二页保位不受第一页复位影响）', async () => {
    let resolveLoad!: (v: boolean) => void
    loadMoreHistory.mockImplementation(() => new Promise<boolean>((r) => { resolveLoad = r }))
    const count = ref(10)
    const { api, unmount } = mountHost(count)
    await flushMicrotasks()

    const p1 = api.handleLoadMore()
    expect(api.isPrepend.value).toBe(true)
    count.value = 20 // 第一页数据抵达
    await flushMicrotasks()
    expect(api.isPrepend.value).toBe(false) // 第一页复位
    resolveLoad(true)
    await p1

    // 第二页：置位 → 长度变化 → 复位（watch 链重新走一遍）
    loadMoreHistory.mockImplementation(() => new Promise<boolean>((r) => { resolveLoad = r }))
    const p2 = api.handleLoadMore()
    expect(api.isPrepend.value).toBe(true)
    count.value = 30
    await flushMicrotasks()
    expect(api.isPrepend.value).toBe(false) // 第二页同样收窄复位
    resolveLoad(true)
    await p2
    unmount()
  })
})
