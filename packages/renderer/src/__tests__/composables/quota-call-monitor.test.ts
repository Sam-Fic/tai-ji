// @vitest-environment node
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
 * - 引擎路径第二入口 recordEngineCall：批量计数 / model 归属与非法跳过 / quota.enabled
 *   过滤 / 与主入口共用同一计数 Map（§G2/G3）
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
import type { PiEntry, ProviderId, ProviderInfo } from '@taiji/shared'
import { createSettingsStore, getSettingsStore, provideSettingsStore } from '@taiji/core'
import { useQuotaStore } from '@/stores/quota'
import { useSessionLiveStateStore } from '@/stores/session-live-state'

const fetchMock = vi.hoisted(() => vi.fn(async (_pid?: string): Promise<void> => {}))

vi.mock('@/composables/features/model/useQuotaQuery', () => ({
  fetchProviderQuota: fetchMock,
}))

import { recordProviderCall, recordEngineCall } from '@/composables/features/model/quota-call-monitor'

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

describe('quota-call-monitor 去重淘汰边（F03-1/F06-1 升格：容量 ≥ 单会话 ring 回放量）', () => {
  it('单会话 1024 条唯一键填充分区后，重投最旧 messageId 仍被拦（不双计伪触发）', () => {
    const pid = uniq('p')
    const sid = uniq('s')
    // 阈值 = 1025：填满 1024 条不触发；若最旧键被淘汰导致重投双计，第 1025 次计数即触发
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 1025 }, corrupted: false }
    setup(pid, true, `${pid}/m1`, sid)
    for (let i = 1; i <= 1024; i += 1) recordProviderCall(sid, `noise-${i}`)
    expect(fetchMock).not.toHaveBeenCalled()

    // 重投最旧键（ring 回放形态）：正确去重 → 仍 1024 < 1025 不触发；淘汰 bug → 双计触发
    recordProviderCall(sid, 'noise-1')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('跨会话噪声不挤占目标会话键空间（D4-2 分区：目标键更旧也不被淘汰）', () => {
    const pid = uniq('p')
    const noisePid = uniq('np') // 未启用额度的 provider——其调用仍占去重键（过滤前）
    const sid = uniq('s')
    const noiseSid = uniq('n')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 6 }, corrupted: false }
    setup(pid, true, `${pid}/m1`, sid)
    setup(noisePid, false, `${noisePid}/m1`, noiseSid)

    // 目标会话先记 5 条（计数 5 < 6）；噪声会话随后 1200 条（占键不计数——未启用）
    for (let i = 1; i <= 5; i += 1) recordProviderCall(sid, `real-${i}`)
    for (let i = 1; i <= 1200; i += 1) recordProviderCall(noiseSid, `noise-${i}`)
    expect(fetchMock).not.toHaveBeenCalled()

    // 重投目标最旧键：分区形态 → 本会话键空间未满，拦下（计数仍 5 < 6 不触发）；
    // 全局单集合形态 → 目标早键已被 1200 噪声淘汰，双计（6 ≥ 6 触发）——判别点
    recordProviderCall(sid, 'real-1')
    expect(fetchMock).not.toHaveBeenCalled()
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

  it('pending 挡下时增量必须落 Map（判别式：阈值热变更放大保留量差——D4-6 重写）', () => {
    const pid = uniq('p')
    const sid = uniq('s')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 3 }, corrupted: false }
    setup(pid, true, `${pid}/m1`, sid)

    // 计到 2，占住 pending 槽；第 3 条过阈被挡——NEW 保留 3 / 旧实现丢成 2。
    // 判别手法 = 挡下期间把阈值热改大到 10：旧实现需再 8 条（2+8=10），新实现只需 7 条
    // （3+7=10）。补 7 条：NEW 必触发、旧实现差一条不触发——单条路径的保留量因此可判。
    expect(useQuotaStore().markPending(pid)).toBe(true)
    recordProviderCall(sid, 'm-1')
    recordProviderCall(sid, 'm-2')
    recordProviderCall(sid, 'm-3') // 3 ≥ 3 被挡
    expect(fetchMock).not.toHaveBeenCalled()
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 10 }, corrupted: false }
    useQuotaStore().unmarkPending(pid)
    for (let i = 4; i <= 10; i += 1) recordProviderCall(sid, `m-${i}`) // 7 条：NEW 3+7=10 触发 / OLD 2+7=9 不触发
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('阈值非法值（NaN/0/负数/非整数）→ 回落缺省 50，不「每个事件都触发」（F06-2）', () => {
    const pid = uniq('p')
    const sid = uniq('s')
    setup(pid, true, `${pid}/m1`, sid)
    // store 被非协议路径写入非法阈值（runtime 写侧已校验、读侧损坏回落——兜底防的是这条）
    for (const bad of [Number.NaN, 0, -5, 2.5]) {
      getSettingsStore().quotaCallRefresh.value = { config: { threshold: bad }, corrupted: false }
      for (let i = 1; i <= 3; i += 1) recordProviderCall(sid, `bad-${String(bad)}-${i}`)
    }
    expect(fetchMock).not.toHaveBeenCalled() // 12 条 < 缺省 50，一次都不触发
    // 恢复合法值仍可正常触发
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 13 }, corrupted: false }
    recordProviderCall(sid, 'recover-1')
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

describe('quota-call-monitor 引擎路径第二入口 recordEngineCall（quota-call-refresh §G2/G3）', () => {
  /** assistant message entry（引擎帧 entries 元素；一条 = 一次 provider 调用）。 */
  function assistantEntry(text: string): PiEntry {
    return {
      type: 'message',
      parentId: null,
      timestamp: '2026-11-25T00:00:00.000Z',
      message: { role: 'assistant', content: [{ type: 'text', text }], timestamp: 1 },
    } as PiEntry
  }

  /** 非 assistant message entry（user / toolResult）不计入调用数。 */
  function userEntry(): PiEntry {
    return {
      type: 'message',
      parentId: null,
      timestamp: '2026-11-25T00:00:00.000Z',
      message: { role: 'user', content: [{ type: 'text', text: 'q' }], timestamp: 1 },
    } as PiEntry
  }

  it('批量计数：一帧 N 条 assistant entry = N 次调用（含非 assistant entry 不计数）', () => {
    const pid = uniq('p')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 3 }, corrupted: false }
    getSettingsStore().setProviders([providerInfo(pid, true)])

    recordEngineCall('s-root', 'rec-1', `${pid}/sub-a`, [
      userEntry(),
      assistantEntry('a'),
      assistantEntry('b'),
      assistantEntry('c'),
    ])

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(pid, true)
  })

  it('model 归属：不同 model 的 provider 分别计数（互不挤占同一计数器）', () => {
    const pidA = uniq('p')
    const pidB = uniq('p')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 2 }, corrupted: false }
    getSettingsStore().setProviders([providerInfo(pidA, true), providerInfo(pidB, true)])

    recordEngineCall('s-root', 'rec-a', `${pidA}/sub-a`, [assistantEntry('a1')])
    recordEngineCall('s-root', 'rec-b', `${pidB}/sub-b`, [assistantEntry('b1')])
    expect(fetchMock).not.toHaveBeenCalled()

    recordEngineCall('s-root', 'rec-a', `${pidA}/sub-a`, [assistantEntry('a2')])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(pidA, true)
  })

  it('model 缺席 / 形态非法 → 整帧跳过（少计方向安全），不污染已有计数', () => {
    const pid = uniq('p')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 1 }, corrupted: false }
    getSettingsStore().setProviders([providerInfo(pid, true)])

    // 缺席（旧形态帧）
    recordEngineCall('s-root', 'rec-1', undefined, [assistantEntry('a')])
    // 非法（无斜杠段）
    recordEngineCall('s-root', 'rec-1', 'noslash', [assistantEntry('b')])
    // 非法（provider 段为空）
    recordEngineCall('s-root', 'rec-1', '/only-id', [assistantEntry('c')])
    expect(fetchMock).not.toHaveBeenCalled()

    // 合法帧照常计数（前面的跳过未留下任何痕迹）
    recordEngineCall('s-root', 'rec-1', `${pid}/sub-a`, [assistantEntry('d')])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('零 assistant entry 的帧（纯 user / toolCall）不计数不触发', () => {
    const pid = uniq('p')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 1 }, corrupted: false }
    getSettingsStore().setProviders([providerInfo(pid, true)])

    recordEngineCall('s-root', 'rec-1', `${pid}/sub-a`, [userEntry()])
    recordEngineCall('s-root', 'rec-1', `${pid}/sub-a`, [])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('quota.enabled 过滤同主入口：未启用 provider 的引擎帧零触发', () => {
    const pid = uniq('p')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 1 }, corrupted: false }
    getSettingsStore().setProviders([providerInfo(pid, false)])

    recordEngineCall('s-root', 'rec-1', `${pid}/sub-a`, [assistantEntry('a')])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('聚合路由虚拟键（aggregation/<routeId>）同主入口跳过，即使 settings 有同名 provider 条目', () => {
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 1 }, corrupted: false }
    getSettingsStore().setProviders([providerInfo('aggregation', true)])
    recordEngineCall('s-root', 'rec-1', `aggregation/route-${seq}`, [assistantEntry('a')])
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('与主入口共用同一计数 Map：引擎帧与主路径帧累计到同一 provider 计数器', () => {
    const pid = uniq('p')
    const sid = uniq('s')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 3 }, corrupted: false }
    setup(pid, true, `${pid}/m1`, sid)

    recordProviderCall(sid, 'm-1') // 主路径 1 次
    recordEngineCall('s-root', 'rec-1', `${pid}/sub-a`, [assistantEntry('a')]) // 引擎 1 次
    expect(fetchMock).not.toHaveBeenCalled()

    recordEngineCall('s-root', 'rec-1', `${pid}/sub-a`, [assistantEntry('b')]) // 引擎第 2 次
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(pid, true)
  })

  it('markPending 被占时引擎批量帧增量整批保留（判别式：旧实现整批归零）', () => {
    const pid = uniq('p')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 3 }, corrupted: false }
    getSettingsStore().setProviders([providerInfo(pid, true)])

    expect(useQuotaStore().markPending(pid)).toBe(true)
    // 一批 5 条过阈被挡：NEW 保留 5 / 旧实现整批丢弃（count 停留 0）
    recordEngineCall('s-root', 'rec-batch', `${pid}/sub-a`, [
      assistantEntry('a'), assistantEntry('b'), assistantEntry('c'), assistantEntry('d'), assistantEntry('e'),
    ])
    expect(fetchMock).not.toHaveBeenCalled()

    useQuotaStore().unmarkPending(pid)
    // 落定后仅 1 条：NEW 5+1=6 ≥ 3 触发；旧实现 0+1=1 < 3 不触发——判别点
    recordEngineCall('s-root', 'rec-batch', `${pid}/sub-a`, [assistantEntry('f')])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('markPending 被占时保留引擎帧计数，落定后下一个计数事件重新触发（同主入口语义）', () => {
    const pid = uniq('p')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 3 }, corrupted: false }
    getSettingsStore().setProviders([providerInfo(pid, true)])

    recordEngineCall('s-root', 'rec-1', `${pid}/sub-a`, [assistantEntry('a')]) // 计到 1

    expect(useQuotaStore().markPending(pid)).toBe(true)
    recordEngineCall('s-root', 'rec-1', `${pid}/sub-a`, [assistantEntry('b'), assistantEntry('c')]) // 3 ≥ 3 但槽位被占 → 不触发
    expect(fetchMock).not.toHaveBeenCalled()

    // 在途查询落定（执行体 finally 释放槽位）
    useQuotaStore().unmarkPending(pid)
    recordEngineCall('s-root', 'rec-1', `${pid}/sub-a`, [assistantEntry('d'), assistantEntry('e')]) // 保留的 1 + 2 = 3 ≥ 3 → 触发
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
describe('quota-call-monitor 余量丢弃契约（F03-3：无判别测试的契约补判别）', () => {
  it('单帧批量超出阈值的余量丢弃，不进下一周期', () => {
    const pid = uniq('p')
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 3 }, corrupted: false }
    getSettingsStore().setProviders([providerInfo(pid, true)])

    // 一批 5 条 / 阈值 3：第 3 条过阈触发并归零，余下 2 条丢弃（不结转到下一周期）
    recordEngineCall('s-root', 'rec-over', `${pid}/sub-a`, [
      assistantEntry('a'), assistantEntry('b'), assistantEntry('c'), assistantEntry('d'), assistantEntry('e'),
    ])
    expect(fetchMock).toHaveBeenCalledTimes(1)

    // 下一周期从零起算：再来 1 条 = 1 < 3 不触发（若余量 2 被结转，此处 3 ≥ 3 会触发）
    recordEngineCall('s-root', 'rec-over', `${pid}/sub-a`, [assistantEntry('f')])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
})
