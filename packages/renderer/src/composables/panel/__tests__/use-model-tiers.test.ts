/**
 * useModelTiers 单测（model-tiers E17 wave-2）。
 *
 * mock 策略：'@/api' 打桩（session 三 RPC 可控 Promise / reject；config.onModelTiers 记录
 * 订阅回调），useSessionEvents + useSessionScopedState 真实使用（composable 消费方需要真实
 * 组件上下文与真实事件总线——测试经最小宿主组件挂载，广播帧用 events.dispatchSession 直发
 * 同一总线）。use-load-more-history.test.ts 同款宿主挂载范式。
 *
 * 锁五条链路（E17 数据链）：
 * 1. 挂载即拉取（immediate watch）+ reply view 写分区；
 * 2. session.modelTiers 广播帧 updateFor(capturedSid)——切走后迟到帧写旧分区不污染新分区；
 * 3. persist 成功：整表 RPC + reply 校准 + writeSeq 递增（E24 flash 事实源）；
 * 4. persist 失败：writeError 显式置位 + view 保持写前值 + writing 复位（不吞错，ADR-0122 ⑧）；
 * 5. 写前基础表判据：view 未拉到 / invalid 时派生动作拒绝（不发 RPC）。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createApp, h, nextTick, ref } from 'vue'
import type { Ref } from 'vue'
import type { ModelTiersView } from '@taiji/shared'
import * as events from '@taiji/core/transport/api'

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
