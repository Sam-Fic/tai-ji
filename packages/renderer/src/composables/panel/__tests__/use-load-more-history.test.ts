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
import * as events from '@taiji/core/transport/api'
import type { ModelTiersView } from '@taiji/shared'

const loadMoreHistory = vi.fn<() => Promise<boolean>>()
const hasMoreHistory = vi.fn<() => boolean>()

vi.mock('@/composables/features/chat/useChat', () => ({
  useChat: () => ({ loadMoreHistory, hasMoreHistory }),
}))

vi.mock('@/stores/chat', () => ({
  useChatStore: () => ({ getBaselinePrependTick: () => 0 }),
}))

const { useLoadMoreHistory } = await import('@/composables/panel/useLoadMoreHistory')

// ── useModelTiers 节（E17 数据链，原 use-model-tiers.test.ts 并簇入本文件）——
// mock 策略：'@/api' 打桩（session 三 RPC 可控 Promise / reject；config.onModelTiers 记录
// 订阅回调），useSessionEvents + useSessionScopedState 真实使用。与上方 useChat /
// stores/chat mock 面互不重叠（本 composable 链不触 useChat）。
const getModelTiers = vi.fn()
const setModelTiers = vi.fn()
const clearModelTiers = vi.fn()
type ModelTiersPayload = { view?: unknown }
const onModelTiers = vi.fn((_handler: (payload: ModelTiersPayload) => void) => () => {})

vi.mock('@/api', () => ({
  session: { getModelTiers, setModelTiers, clearModelTiers },
  config: { onModelTiers },
}))

const { useModelTiers } = await import('@/composables/panel/useModelTiers')

function viewOf(partial: Partial<ModelTiersView>): ModelTiersView {
  return {
    status: 'ok',
    source: 'global',
    tiers: [],
    path: '/mock/model-tiers.json',
    ...partial,
  }
}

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

// ══════════ 来源节：useModelTiers（E17 数据链，use-model-tiers.test.ts 并簇）══════════

describe('useModelTiers（E17 数据链）', () => {
  beforeEach(() => {
    getModelTiers.mockReset().mockResolvedValue({ sessionId: 's1', view: viewOf({}) })
    setModelTiers.mockReset()
    clearModelTiers.mockReset()
    onModelTiers.mockReset().mockReturnValue(() => {})
  })

  /** 微任务全轮推进：refresh 链 = updateFor(loading) → await RPC → updateFor(view)，
   *  2 个微任务跨 await 边界，多轮 resolve + nextTick 保证写分区已落 */
  async function settle() {
    for (let i = 0; i < 4; i++) await Promise.resolve()
    await nextTick()
  }

  /** 最小宿主组件挂载（useSessionEvents 的 getCurrentInstance 检查需要真实组件上下文） */
  function mountHost(sidRef: Ref<string | null>) {
    const api: Record<string, unknown> = {}
    const app = createApp({
      setup() {
        Object.assign(api, useModelTiers(sidRef))
        return () => h('div')
      },
    })
    const root = document.createElement('div')
    document.body.appendChild(root)
    app.mount(root)
    return {
      api: api as unknown as ReturnType<typeof useModelTiers>,
      unmount: () => {
        app.unmount()
        root.remove()
      },
    }
  }

  it('挂载即拉取：getModelTiers 被调 + reply view 写分区', async () => {
    getModelTiers.mockResolvedValue({
      sessionId: 's1',
      view: viewOf({ tiers: [{ id: 'fast', model: 'p/m1' }] }),
    })
    const sidRef = ref<string | null>('s1')
    const host = mountHost(sidRef)
    await settle()
    expect(getModelTiers).toHaveBeenCalledWith('s1')
    expect(host.api.partition.value.view?.status).toBe('ok')
    expect(host.api.partition.value.view?.tiers).toHaveLength(1)
    host.unmount()
  })

  it('广播帧 updateFor(capturedSid)：切走后迟到帧写旧分区不污染新分区', async () => {
    const sidRef = ref<string | null>('s1')
    const host = mountHost(sidRef)
    await settle()
    // 切到 s2（触发 s2 拉取）
    sidRef.value = 's2'
    await settle()
    // s1 的迟到广播帧：写 s1 分区，不影响当前焦点分区（s2）
    events.dispatchSession('s1', {
      type: 'session.modelTiers',
      payload: { sessionId: 's1', view: viewOf({ tiers: [{ id: 'late', model: 'p/m' }] }) },
    } as never)
    await nextTick()
    expect(host.api.partition.value.view?.tiers.map((t) => t.id)).toEqual([]) // s2 分区未被污染
    // B14 多视图：焦点分区自身收到帧即刷新（split 两窗同帧刷新的机制面）
    events.dispatchSession('s2', {
      type: 'session.modelTiers',
      payload: { sessionId: 's2', view: viewOf({ tiers: [{ id: 'fast', model: 'p/m' }] }) },
    } as never)
    await nextTick()
    expect(host.api.partition.value.view?.tiers.map((t) => t.id)).toEqual(['fast'])
    host.unmount()
  })

  it('persist 成功：整表 RPC + reply 校准 + writeSeq 递增 + writeError 清除', async () => {
    getModelTiers.mockResolvedValue({
      sessionId: 's1',
      view: viewOf({ tiers: [{ id: 'fast', model: 'p/m1' }] }),
    })
    setModelTiers.mockResolvedValue({
      sessionId: 's1',
      view: viewOf({
        source: 'session',
        tiers: [
          { id: 'fast', model: 'p/m2' },
          { id: 'slow', model: 'p/m3' },
        ],
      }),
    })
    const sidRef = ref<string | null>('s1')
    const host = mountHost(sidRef)
    await settle()
    const ok = await host.api.addTier('s1', { id: 'slow', model: 'p/m3' })
    expect(ok).toBe(true)
    expect(setModelTiers).toHaveBeenCalledWith('s1', [
      { id: 'fast', model: 'p/m1' },
      { id: 'slow', model: 'p/m3' },
    ])
    expect(host.api.partition.value.view?.source).toBe('session')
    expect(host.api.partition.value.writeSeq).toBe(1)
    expect(host.api.partition.value.writeError).toBeNull()
    expect(host.api.partition.value.writing).toBe(false)
    host.unmount()
  })

  it('persist 失败：writeError 显式置位 + view 保持写前值 + writing 复位', async () => {
    getModelTiers.mockResolvedValue({
      sessionId: 's1',
      view: viewOf({ tiers: [{ id: 'fast', model: 'p/m1' }] }),
    })
    setModelTiers.mockRejectedValue(new Error('tier_not_found: bad ref'))
    const sidRef = ref<string | null>('s1')
    const host = mountHost(sidRef)
    await settle()
    const ok = await host.api.addTier('s1', { id: 'x', model: '' })
    expect(ok).toBe(false)
    expect(host.api.partition.value.writeError).toContain('tier_not_found')
    expect(host.api.partition.value.view?.tiers.map((t) => t.id)).toEqual(['fast']) // 写前值保持
    expect(host.api.partition.value.writing).toBe(false)
    expect(host.api.partition.value.writeSeq).toBe(0) // 失败不递增 flash 序号
    host.unmount()
  })

  it('单飞锁：写中第二次 persist 拒绝（防 reply 乱序互相覆盖）', async () => {
    getModelTiers.mockResolvedValue({
      sessionId: 's1',
      view: viewOf({ tiers: [{ id: 'fast', model: 'p/m1' }] }),
    })
    let releaseSet!: (v: unknown) => void
    setModelTiers.mockReturnValue(
      new Promise((resolve) => {
        releaseSet = resolve
      }),
    )
    const sidRef = ref<string | null>('s1')
    const host = mountHost(sidRef)
    await settle()
    const first = host.api.removeTier('s1', 'fast')
    const second = await host.api.removeTier('s1', 'fast')
    expect(second).toBe(false) // 写中被拒
    releaseSet({ sessionId: 's1', view: viewOf({ source: 'session', tiers: [] }) })
    expect(await first).toBe(true)
    host.unmount()
  })

  it('view 未拉到 / invalid 时派生动作拒绝（不发 RPC）', async () => {
    getModelTiers.mockResolvedValue({
      sessionId: 's1',
      view: viewOf({ status: 'invalid', source: 'session', error: 'bad json' }),
    })
    const sidRef = ref<string | null>('s1')
    const host = mountHost(sidRef)
    await settle()
    expect(host.api.partition.value.view?.status).toBe('invalid')
    expect(await host.api.addTier('s1', { id: 'x', model: 'p/m' })).toBe(false)
    expect(await host.api.removeTier('s1', 'x')).toBe(false)
    expect(await host.api.updateTier('s1', 'x', { model: 'p/m2' })).toBe(false)
    expect(setModelTiers).not.toHaveBeenCalled()
    host.unmount()
  })

  it('removeTier / updateTier：按 id 派生新表整写（钳制 patch 由调用方传入）', async () => {
    getModelTiers.mockResolvedValue({
      sessionId: 's1',
      view: viewOf({
        tiers: [
          { id: 'fast', model: 'p/m1', thinkingLevel: 'high' },
          { id: 'slow', model: 'p/m2' },
        ],
      }),
    })
    setModelTiers.mockResolvedValue({
      sessionId: 's1',
      view: viewOf({
        tiers: [
          { id: 'fast', model: 'p/m9', thinkingLevel: 'off' },
          { id: 'slow', model: 'p/m2' },
        ],
      }),
    })
    const sidRef = ref<string | null>('s1')
    const host = mountHost(sidRef)
    await settle()
    await host.api.updateTier('s1', 'fast', { model: 'p/m9', thinkingLevel: 'off' })
    expect(setModelTiers).toHaveBeenLastCalledWith('s1', [
      { id: 'fast', model: 'p/m9', thinkingLevel: 'off' },
      { id: 'slow', model: 'p/m2' },
    ])
    await host.api.removeTier('s1', 'fast')
    expect(setModelTiers).toHaveBeenLastCalledWith('s1', [{ id: 'slow', model: 'p/m2' }])
    host.unmount()
  })

  it('restoreInherit：clearModelTiers + reply 校准（回落继承态）', async () => {
    getModelTiers.mockResolvedValue({
      sessionId: 's1',
      view: viewOf({ source: 'session', tiers: [{ id: 'fast', model: 'p/m1' }] }),
    })
    clearModelTiers.mockResolvedValue({
      sessionId: 's1',
      view: viewOf({ source: 'global', tiers: [{ id: 'g1', model: 'p/g' }] }),
    })
    const sidRef = ref<string | null>('s1')
    const host = mountHost(sidRef)
    await settle()
    const ok = await host.api.restoreInherit('s1')
    expect(ok).toBe(true)
    expect(clearModelTiers).toHaveBeenCalledWith('s1')
    expect(host.api.partition.value.view?.source).toBe('global')
    host.unmount()
  })

  it('config.modelTiers 帧：当前 sid 重拉（继承态收敛；非活跃分区不动）', async () => {
    let globalHandler: ((payload: ModelTiersPayload) => void) | null = null
    onModelTiers.mockImplementation((handler: (payload: ModelTiersPayload) => void) => {
      globalHandler = handler
      return () => {}
    })
    const sidRef = ref<string | null>('s1')
    const host = mountHost(sidRef)
    await settle()
    expect(getModelTiers).toHaveBeenCalledTimes(1)
    globalHandler!({ view: undefined })
    await settle()
    expect(getModelTiers).toHaveBeenCalledTimes(2)
    expect(getModelTiers).toHaveBeenLastCalledWith('s1')
    host.unmount()
  })

  it('config.modelTiers 帧：覆盖态（source=session）不重拉（C-10：生效表不随全局表变化）', async () => {
    let globalHandler: ((payload: ModelTiersPayload) => void) | null = null
    onModelTiers.mockImplementation((handler: (payload: ModelTiersPayload) => void) => {
      globalHandler = handler
      return () => {}
    })
    getModelTiers.mockResolvedValue({
      sessionId: 's1',
      view: viewOf({ source: 'session', tiers: [{ id: 'fast', model: 'p/m1' }] }),
    })
    const sidRef = ref<string | null>('s1')
    const host = mountHost(sidRef)
    await settle()
    expect(host.api.partition.value.view?.source).toBe('session')
    expect(getModelTiers).toHaveBeenCalledTimes(1)
    globalHandler!({ view: undefined })
    await settle()
    // 覆盖态生效表不随全局表变化：不发无效重拉 RPC
    expect(getModelTiers).toHaveBeenCalledTimes(1)
    // 分区内容保持不动（不因广播被重写）
    expect(host.api.partition.value.view?.tiers.map((tier) => tier.id)).toEqual(['fast'])
    host.unmount()
  })

  it('config.modelTiers 帧：view 未拉到（source undefined）照拉（首拉收敛窗口不吞广播）', async () => {
    let globalHandler: ((payload: ModelTiersPayload) => void) | null = null
    onModelTiers.mockImplementation((handler: (payload: ModelTiersPayload) => void) => {
      globalHandler = handler
      return () => {}
    })
    let releaseFirst!: (v: unknown) => void
    getModelTiers.mockReturnValue(new Promise((resolve) => { releaseFirst = resolve }))
    const sidRef = ref<string | null>('s1')
    const host = mountHost(sidRef)
    await settle()
    // 首拉在途（view 尚未落分区）：全局广播不因 source 未知被跳过
    globalHandler!({ view: undefined })
    await settle()
    expect(getModelTiers).toHaveBeenCalledTimes(2)
    releaseFirst({ sessionId: 's1', view: viewOf({}) })
    await settle()
    expect(host.api.partition.value.view?.source).toBe('global')
    host.unmount()
  })
})
