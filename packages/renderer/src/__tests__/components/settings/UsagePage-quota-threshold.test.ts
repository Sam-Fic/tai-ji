/**
 * UsagePage 额度刷新阈值卡组件测试（quota-call-refresh §G4）。
 *
 * 覆盖（用户可见 DOM 断言）：
 * - 默认阈值渲染：store 无广播值时输入框回落缺省 50
 * - 合法值失焦保存：setQuotaCallRefresh 收到新阈值
 * - 非法值拒存回滚：0 越界 → 不发 set、显示回滚缺省
 * - 外部广播同步：store 常驻字段变化 watch 同步本地编辑态
 *
 * mock 策略：settings transport seam 桩（getUsageStats / getQuotaCallRefresh /
 * setQuotaCallRefresh 受控）+ core settings store 单例直灌；不 mock 子组件（页面整体
 * 挂载，阈值卡在 `v-else-if="data && agg"` 数据分支内——usage rows fixture 一行使数据
 * 面就绪）。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/components/settings/UsagePage-quota-threshold.test.ts
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import type { DOMWrapper } from '@vue/test-utils'
import { getSettingsStore, provideSettingsTransport } from '@taiji/core'
import { QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT } from '@taiji/shared'
import { makeSettingsTransportStub } from '../../helpers/settings-transport-stub'
import UsagePage from '@/components/settings/usage/UsagePage.vue'

const mockedGetUsageStats = vi.hoisted(() => vi.fn())
const mockedGetQuotaCallRefresh = vi.hoisted(() => vi.fn())
const mockedSetQuotaCallRefresh = vi.hoisted(() => vi.fn())

const USAGE_DATA = {
  rows: [
    {
      date: '2026-11-30',
      provider: 'p1',
      model: 'm1',
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      costUSD: 0,
      messages: 1,
    },
  ],
  scannedAt: 1_700_000_000_000,
  sessionCount: 1,
  skippedLines: 0,
}

type ThresholdInput = DOMWrapper<HTMLInputElement>

function findThreshold(wrapper: VueWrapper): ThresholdInput {
  return wrapper.find('[data-testid="setting-quota-refresh-threshold"]') as ThresholdInput
}

/**
 * 编辑阈值：显式 value + 分离 input/change 触发（各自 await nextTick）。
 * 不用 setValue——VTU 对 INPUT 的 setValue 连发 input+change 且 _vts 同毫秒，
 * Vue invoker 去重会让两事件的到达序不确定（实测 raw 读到旧值）。
 */
async function editThreshold(wrapper: VueWrapper, value: string): Promise<void> {
  const input = findThreshold(wrapper)
  input.element.value = value
  await input.trigger('input')
  await input.trigger('change')
  await flushPromises()
}

async function mountPage(): Promise<VueWrapper> {
  const wrapper = mount(UsagePage)
  await flushPromises()
  return wrapper
}

describe('UsagePage 额度刷新阈值卡', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedGetUsageStats.mockResolvedValue(USAGE_DATA)
    mockedGetQuotaCallRefresh.mockResolvedValue({ config: { threshold: 50 }, corrupted: false })
    mockedSetQuotaCallRefresh.mockResolvedValue({ config: { threshold: 50 }, corrupted: false })
    provideSettingsTransport(
      makeSettingsTransportStub({
        getUsageStats: mockedGetUsageStats,
        getQuotaCallRefresh: mockedGetQuotaCallRefresh,
        setQuotaCallRefresh: mockedSetQuotaCallRefresh,
      }),
    )
    getSettingsStore().quotaCallRefresh.value = null
  })

  it('默认阈值 50 渲染到输入框（store 无广播值时回落缺省）', async () => {
    const wrapper = await mountPage()
    const input = findThreshold(wrapper)
    expect(input.exists()).toBe(true)
    expect(Number(input.element.value)).toBe(QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT)
  })

  it('合法值失焦保存：setQuotaCallRefresh 收到新阈值', async () => {
    const wrapper = await mountPage()
    await editThreshold(wrapper, '7')
    expect(mockedSetQuotaCallRefresh).toHaveBeenCalledWith({ threshold: 7 })
  })

  it('非法值（0 越界）拒存并回滚显示缺省', async () => {
    const wrapper = await mountPage()
    await editThreshold(wrapper, '0')
    expect(mockedSetQuotaCallRefresh).not.toHaveBeenCalled()
    expect(Number(findThreshold(wrapper).element.value)).toBe(QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT)
  })

  it('外部广播同步本地编辑态（store 常驻字段 watch）', async () => {
    const wrapper = await mountPage()
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 80 }, corrupted: false }
    await flushPromises()
    expect(Number(findThreshold(wrapper).element.value)).toBe(80)
  })
})
