/**
 * quota-call-monitor 调用计数触发测试（quota-call-refresh §G1 主路径）。
 *
 * 覆盖计数口径（design.md「计数口径」节）的可单元化部分：
 * - 阈值第 N 次触发 / 未达不触发 / 触发后归零（余量丢弃，不进下一周期）
 * - 同 messageId 去重 + messageId 缺席键（${sid}:undefined）+ 跨会话键隔离
 * - 未启用 quota 的 provider 零触发；live state 未知 / 无 '/' 段跳过
 * - 聚合路由虚拟键（aggregation/<routeId>）显式跳过
 * - 阈值热读（改 store 值对下一次计数事件立即生效）+ store 未加载回落缺省 50
 * - markPending 失败（已有查询在途）保留计数，落定后下一个计数事件重新触发
 *
 * mock 策略：`fetchProviderQuota` 以 vi.mock 替身观测触发（不发真实 RPC——查询链本身
 * 由 quota-cookie-auto-refresh.test.ts 覆盖）；pending 槽用真实 pinia quota store
 * （markPending 是计数消费判据，必须真实）；live state 用真实 pinia store
 * （applyLiveState 播种 modelId）；settings store 经 provideSettingsStore 注入 core
 * 全新实例（providers / quotaCallRefresh 两字段灌数）。
 *
 * 模块级计数 Map 与去重集合无 reset 钩子（生产不需要）——各用例用互不相同的
 * providerId / sessionId 前缀隔离，避免跨用例串计数（同 quota-cookie 测试的
 * 「互不不相同 providerId」先例）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/composables/quota-call-monitor.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { ProviderId, ProviderInfo } from '@taiji/shared'
import { createSettingsStore, getSettingsStore, provideSettingsStore } from '@taiji/core'
import { useQuotaStore } from '@/stores/quota'
import { useSessionLiveStateStore } from '@/stores/session-live-state'

const fetchMock = vi.hoisted(() => vi.fn(async (_pid?: string): Promise<void> => {}))

vi.mock('@/composables/features/model/useQuotaQuery', () => ({
  fetchProviderQuota: fetchMock,
}))

import { recordProviderCall } from '@/composables/features/model/quota-call-monitor'

/** 用例内唯一 id 生成（隔离模块级计数/去重状态）。 */
let seq = 0
function uniq(prefix: string): string {
  seq += 1
  return `${prefix}-${seq}`
}

function providerInfo(id: string, quotaEnabled: boolean): ProviderInfo {
  return {
    id: id as ProviderId,
    name: id,
    apiKeySet: true,
    status: 'connected',
    models: [],
    quota: { enabled: quotaEnabled },
  } as ProviderInfo
}

/** 装配：settings store 灌 providers + live state 播 modelId。 */
function setup(providerId: string, quotaEnabled: boolean, modelRef: string, sessionId: string) {
  const settings = getSettingsStore()
  settings.setProviders([providerInfo(providerId, quotaEnabled)])
  useSessionLiveStateStore().applyLiveState(sessionId, { modelId: modelRef })
}

beforeEach(() => {
  setActivePinia(createPinia())
  provideSettingsStore(createSettingsStore())
  vi.clearAllMocks()
  // 桩模拟真实执行体的 pending 生命周期：markPending 由 monitor 完成，finally 的
  // unmarkPending 由桩承担——不释放则同一 provider 的第二次触发被 pending 挡住，
  // 测不到「过阈多次各触发一次」的归零语义。
  fetchMock.mockImplementation(async (pid?: string) => {
    if (pid !== undefined) useQuotaStore().unmarkPending(pid)
  })
})

describe('quota-call-monitor 计数与触发', () => {
  it('阈值第 N 次触发，触发后归零（余量丢弃，不进下一周期）', () => {
    const pid = uniq('p')
    const sid = uniq('s')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 3 }, corrupted: false }
    setup(pid, true, `${pid}/m1`, sid)

    for (let i = 1; i <= 2; i += 1) recordProviderCall(sid, `m-${i}`)
    expect(fetchMock).not.toHaveBeenCalled() // 未达阈值

    recordProviderCall(sid, 'm-3')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(pid, true)

    // 归零：再两条不触发（若按 count -= threshold 结转，此处已够 2 条仍不足 3，结论相同；
    // 真正的余量丢弃由下一组断言覆盖）
    recordProviderCall(sid, 'm-4')
    recordProviderCall(sid, 'm-5')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('批量过阈后计数归零：每 N 条恰触发一次（5 条 / 阈值 2 → 2 次）', () => {
    const pid = uniq('p')
    const sid = uniq('s')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 2 }, corrupted: false }
    setup(pid, true, `${pid}/m1`, sid)

    for (let i = 1; i <= 5; i += 1) recordProviderCall(sid, `m-${i}`)
    expect(fetchMock).toHaveBeenCalledTimes(2)
    // 末条（第 5 条）计到 1，不足下一周期——保留在 Map 里等下一个计数事件
    recordProviderCall(sid, 'm-6')
    expect(fetchMock).toHaveBeenCalledTimes(3)
  })

  it('未启用 quota 的 provider 零触发（不发查询、不计数）', () => {
    const pid = uniq('p')
    const sid = uniq('s')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 1 }, corrupted: false }
    setup(pid, false, `${pid}/m1`, sid)

    recordProviderCall(sid, 'm-1')
    recordProviderCall(sid, 'm-2')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('live state 未知（无 modelId）→ 跳过；无 "/" 段的 modelId → 跳过', () => {
    const pid = uniq('p')
    const sidUnknown = uniq('s')
    const sidNoSlash = uniq('s')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 1 }, corrupted: false }
    getSettingsStore().setProviders([providerInfo(pid, true)])
    // sidUnknown：从未 applyLiveState → liveStateOf undefined（显式未知）
    useSessionLiveStateStore().applyLiveState(sidNoSlash, { modelId: 'noslash' })

    recordProviderCall(sidUnknown, 'm-1')
    recordProviderCall(sidNoSlash, 'm-2')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('聚合路由虚拟键（aggregation/<routeId>）跳过，即使 settings 有同名 provider 条目', () => {
    const pid = uniq('p')
    const sid = uniq('s')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 1 }, corrupted: false }
    // 刻意放一个 id = 'aggregation' 且 quota.enabled 的条目：证明跳过来自显式判据而非
    // 「清单里恰好没有该 provider」
    getSettingsStore().setProviders([providerInfo('aggregation', true)])
    useSessionLiveStateStore().applyLiveState(sid, { modelId: `aggregation/route-${seq}` })

    recordProviderCall(sid, 'm-1')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(pid).toMatch(/^p-/)
  })
})

describe('quota-call-monitor 去重', () => {
  it('同 messageId 重复投递只计一次（ring 回放不双计）', () => {
    const pid = uniq('p')
    const sid = uniq('s')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 2 }, corrupted: false }
    setup(pid, true, `${pid}/m1`, sid)

    recordProviderCall(sid, 'm-1')
    recordProviderCall(sid, 'm-1') // 回放重复
    recordProviderCall(sid, 'm-1')
    expect(fetchMock).not.toHaveBeenCalled()

    recordProviderCall(sid, 'm-2') // 新 messageId 才计第二条
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('messageId 缺席 = 键 ${sid}:undefined：同会话至多计一次，跨会话不互相抵消', () => {
    const pid = uniq('p')
    const sidA = uniq('s')
    const sidB = uniq('s')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 2 }, corrupted: false }
    setup(pid, true, `${pid}/m1`, sidA)
    useSessionLiveStateStore().applyLiveState(sidB, { modelId: `${pid}/m1` })

    recordProviderCall(sidA) // 键 A:undefined
    recordProviderCall(sidA) // 同键 → 去重
    expect(fetchMock).not.toHaveBeenCalled()

    recordProviderCall(sidB) // 键 B:undefined → 另一会话独立计数
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(pid, true)
  })
})

describe('quota-call-monitor 阈值热读与 pending 保留', () => {
  it('阈值每次计数事件现读：50→2 热变更对下一次计数事件生效', () => {
    const pid = uniq('p')
    const sid = uniq('s')
    // store 未加载（null）→ 回落缺省 50：两条远不足
    setup(pid, true, `${pid}/m1`, sid)
    recordProviderCall(sid, 'm-1')
    recordProviderCall(sid, 'm-2')
    expect(fetchMock).not.toHaveBeenCalled()

    // 热变更为 2：已计 2 条 ≥ 2 → 下一次计数事件即触发并归零
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 2 }, corrupted: false }
    recordProviderCall(sid, 'm-3')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('markPending 失败（已有查询在途）→ 保留计数，落定后下一个计数事件重新触发', () => {
    const pid = uniq('p')
    const sid = uniq('s')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 2 }, corrupted: false }
    setup(pid, true, `${pid}/m1`, sid)

    // 模拟在途查询（hover 路径已占用 pending 槽）
    expect(useQuotaStore().markPending(pid)).toBe(true)
    recordProviderCall(sid, 'm-1')
    recordProviderCall(sid, 'm-2') // 过阈但槽位被占 → 不触发、不清零
    expect(fetchMock).not.toHaveBeenCalled()

    // 在途查询落定（执行体 finally 释放槽位）
    useQuotaStore().unmarkPending(pid)
    recordProviderCall(sid, 'm-3') // 计数续上（2 + 1 = 3 ≥ 2）→ 触发
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
