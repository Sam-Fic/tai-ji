/**
 * UsagePage 统计页交互测试（挂载真实页面 + 子组件，transport 经 seam 桩注入确定性 statsRows）。
 *
 * 覆盖（每条至少一个用户可见 DOM 断言）：
 * - 挂载渲染：大盘 6 指标（含成本合计）/ 区间文案 / 84 格日历（默认区间 14 格选中）/ 默认模型 = 默认区间 Top2 / 图例与明细表
 * - Provider 三态（mixed → all → none）与模型胶囊联动
 * - 清空 / 全选模型 → 空态（带按钮，model 与 provider/date 维度均归因选择面空态）→ 恢复
 * - 图例隐藏只影响图表；切维度清隐藏；序列移出集合清隐藏键
 * - 按日期维度：默认最近 3 天、日期胶囊多选、清空 → 空态 → 全选区间日期
 * - 明细表排序（首次点击降序→再点切换）与行展开（工具分布 / 构成）
 * - 重置恢复默认（区间 / 维度 / 指标 / 图型）
 * - 空账本空态、错误态与重试
 * - CSV 导出：BOM + 列头 + 文件名 + toast；composable buildCsv 纯函数口径
 * - 额度刷新阈值（页脚，并簇自 UsagePage-quota-threshold.test.ts——test-growth 文件数红线，同页同桩脚手架）
 * - StatsCalendar 组件级交互（拖选 / 键盘 / 焦点，直接挂载控 props）
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/components/settings/UsagePage-stats.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { DOMWrapper, VueWrapper } from '@vue/test-utils'
import { addDaysISO, cnDate, getSettingsStore, provideSettingsTransport, todayISO } from '@taiji/core'
import { STATS_CSV_BOM } from '@taiji/core'
import { QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT } from '@taiji/shared'
import { makeAnalysisResult, makeStatsRow, mockedGetUsageAnalysis, setupUsagePageTest } from '../../helpers/usage-page-mock'
import { makeSettingsTransportStub } from '../../helpers/settings-transport-stub'
import UsagePage from '@/components/settings/usage/UsagePage.vue'
import StatsCalendar from '@/components/settings/usage/StatsCalendar.vue'
import { useStatsPageState } from '@/components/settings/usage/use-stats-page-state'
import { useToast } from '@/composables/useToast'

setupUsagePageTest()

// 额度刷新阈值通道 mocks（并簇自 UsagePage-quota-threshold.test.ts）。
const mockedGetQuotaCallRefresh = vi.hoisted(() => vi.fn())
const mockedSetQuotaCallRefresh = vi.hoisted(() => vi.fn())

const today = todayISO()
const daysAgo = (n: number): string => addDaysISO(today, -n)
const DEFAULT_RANGE_START = daysAgo(13)

const ROWS = [
  makeStatsRow({
    date: daysAgo(0), provider: 'pa', model: 'm1', calls: 5, durationMs: 5000, thinkingChars: 300, thinkingCount: 2, toolCalls: 3,
    tools: [{ name: 'bash', count: 2 }, { name: 'read', count: 1 }], input: 1000, output: 100, cacheRead: 500, cacheWrite: 50, costUSD: 0.5,
  }),
  makeStatsRow({ date: daysAgo(1), provider: 'pa', model: 'm1', calls: 2, durationMs: 2000, input: 400, output: 40, cacheRead: 100 }),
  makeStatsRow({ date: daysAgo(20), provider: 'pa', model: 'm1', calls: 50, durationMs: 9000 }),
  makeStatsRow({ date: daysAgo(0), provider: 'pb', model: 'm1', calls: 3, durationMs: 3000, toolCalls: 1, tools: [{ name: 'grep', count: 1 }], input: 300, output: 30 }),
  makeStatsRow({ date: daysAgo(2), provider: 'pa', model: 'm2', calls: 1, durationMs: 1000 }),
]

/** 图表宽度：happy-dom 无布局，clientWidth 恒 0 会让柱子全部塌成最小宽，这里给一个确定宽度。 */
const CHART_WIDTH = 800
let originalClientWidth: PropertyDescriptor | undefined

async function mountPage(): Promise<VueWrapper> {
  const wrapper = mount(UsagePage)
  await flushPromises()
  return wrapper
}

function pressed(wrapper: VueWrapper, selector: string): number {
  return wrapper.findAll(`${selector}[aria-pressed="true"]`).length
}

function barCount(wrapper: VueWrapper): number {
  return wrapper.findAll('[data-testid="stats-chart"] svg rect[rx]').length
}

// ── 额度刷新阈值（页脚）helpers ────────────────────────────────────────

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

describe('UsagePage 统计页', () => {
  beforeAll(() => {
    originalClientWidth = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'clientWidth')
    Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => CHART_WIDTH })
  })

  afterAll(() => {
    if (originalClientWidth) Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', originalClientWidth)
  })

  beforeEach(() => {
    useToast().toasts.value = []
    mockedGetUsageAnalysis.mockResolvedValue(makeAnalysisResult(ROWS, { ingest: { files: 12, failedFiles: 1, skippedLines: 7, errors: 0 } }))
  })

  it('挂载渲染：大盘指标 / 区间文案 / 日历 84 格且默认区间选中 / 默认模型 Top2 / 图例与明细表', async () => {
    const wrapper = await mountPage()
    expect(wrapper.find('[data-testid="stats-overview-card"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="stats-overview-calls"]').text()).toContain('10')
    expect(wrapper.find('[data-testid="stats-overview-duration"]').text()).toContain('10s')
    expect(wrapper.find('[data-testid="stats-overview-tokens"]').text()).toContain('2.5K')
    expect(wrapper.find('[data-testid="stats-overview-tools"]').text()).toContain('4')
    expect(wrapper.find('[data-testid="stats-overview-thinking"]').text()).toContain('300')
    expect(wrapper.find('[data-testid="stats-overview-cost"]').text()).toContain('$0.50')
    expect(wrapper.find('[data-testid="stats-delta-calls"]').text()).toContain('-80%')
    expect(wrapper.find('[data-testid="stats-delta-cost"]').text()).toContain('新增')
    expect(wrapper.find('[data-testid="stats-range-text"]').text()).toContain(`${cnDate(DEFAULT_RANGE_START)} – ${cnDate(today)}`)
    expect(wrapper.find('[data-testid="stats-range-text"]').text()).toContain('共 14 天')

    expect(wrapper.findAll('[data-testid="stats-cal-cell"]').length).toBe(84)
    expect(pressed(wrapper, '[data-testid="stats-cal-cell"]')).toBe(14)
    expect(wrapper.find(`[data-testid="stats-cal-cell"][data-date="${today}"]`).attributes('aria-label')).toContain('次调用')

    expect(wrapper.find('[data-testid="stats-model-pa/m1"]').attributes('aria-pressed')).toBe('true')
    expect(wrapper.find('[data-testid="stats-model-pb/m1"]').attributes('aria-pressed')).toBe('true')
    expect(wrapper.find('[data-testid="stats-model-pa/m2"]').attributes('aria-pressed')).toBe('false')
    expect(wrapper.find('[data-testid="stats-selected-models-count"]').text()).toContain('已选 2 / 3 个模型')

    expect(wrapper.findAll('[data-testid^="stats-legend-model:"]').length).toBe(2)
    const rows = wrapper.findAll('[data-testid="stats-row"]')
    expect(rows.length).toBe(2)
    expect(rows[0]?.text()).toContain('pa')
    expect(rows[0]?.text()).toContain('7')
    expect(wrapper.find('[data-testid="stats-footer"]').text()).toContain('入账 12 个文件')
    expect(wrapper.find('[data-testid="stats-ingest-failed"]').text()).toContain('1 个文件读取失败')
    expect(wrapper.find('[data-testid="stats-ingest-skipped"]').text()).toContain('跳过 7 行')
    expect(barCount(wrapper)).toBe(3)
  })

  it('Provider 三态：mixed → 点击全选本组（all）→ 再点取消本组（none），图例随模型选择变化', async () => {
    const wrapper = await mountPage()
    const pa = wrapper.find('[data-testid="stats-provider-pa"]')
    expect(pa.attributes('aria-checked')).toBe('mixed')
    expect(wrapper.find('[data-testid="stats-provider-pb"]').attributes('aria-checked')).toBe('true')

    await pa.trigger('click')
    expect(wrapper.find('[data-testid="stats-provider-pa"]').attributes('aria-checked')).toBe('true')
    expect(wrapper.find('[data-testid="stats-model-pa/m2"]').attributes('aria-pressed')).toBe('true')
    expect(wrapper.findAll('[data-testid^="stats-legend-model:"]').length).toBe(3)

    await wrapper.find('[data-testid="stats-provider-pa"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-provider-pa"]').attributes('aria-checked')).toBe('false')
    expect(wrapper.find('[data-testid="stats-model-pa/m1"]').attributes('aria-pressed')).toBe('false')
    expect(wrapper.findAll('[data-testid^="stats-legend-model:"]').length).toBe(1)
    expect(wrapper.findAll('[data-testid="stats-row"]').length).toBe(1)
  })

  it('清空模型 → 空态（带「全选模型」按钮，明细表空文案）→ 点击按钮全选恢复', async () => {
    const wrapper = await mountPage()
    await wrapper.find('[data-testid="stats-clear-models"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-compare-empty"]').text()).toContain('还没有选择模型')
    expect(wrapper.find('[data-testid="stats-empty-action"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="stats-table-empty"]').text()).toContain('当前没有可比较的对象')
    expect(wrapper.find('[data-testid="stats-chart"]').exists()).toBe(false)

    await wrapper.find('[data-testid="stats-empty-action"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-compare-empty"]').exists()).toBe(false)
    expect(wrapper.findAll('[data-testid^="stats-legend-model:"]').length).toBe(3)
    expect(wrapper.find('[data-testid="stats-selected-models-count"]').text()).toContain('已选 3 / 3 个模型')
  })

  it('Provider 维度清空模型 → 空态归因「还没有选择模型」（带全选按钮，非「没有可比较的对象」）→ 点击恢复', async () => {
    const wrapper = await mountPage()
    await wrapper.find('[data-testid="stats-dim-provider"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-compare-empty"]').exists()).toBe(false)

    await wrapper.find('[data-testid="stats-clear-models"]').trigger('click')
    const emptyBox = wrapper.find('[data-testid="stats-compare-empty"]')
    expect(emptyBox.text()).toContain('还没有选择模型')
    expect(emptyBox.text()).not.toContain('没有可比较的对象')
    expect(wrapper.find('[data-testid="stats-empty-action"]').exists()).toBe(true)

    await wrapper.find('[data-testid="stats-empty-action"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-compare-empty"]').exists()).toBe(false)
    expect(wrapper.findAll('[data-testid^="stats-legend-provider:"]').length).toBe(2)
  })

  it('图例隐藏只影响图表；切维度清空隐藏；序列移出集合后隐藏键不复活', async () => {
    const wrapper = await mountPage()
    const legend = wrapper.find('[data-testid="stats-legend-model:pa/m1"]')
    expect(legend.attributes('aria-pressed')).toBe('true')
    await legend.trigger('click')
    expect(wrapper.find('[data-testid="stats-legend-model:pa/m1"]').attributes('aria-pressed')).toBe('false')
    expect(barCount(wrapper)).toBe(1)
    expect(wrapper.findAll('[data-testid="stats-row"]').length).toBe(2)

    await wrapper.find('[data-testid="stats-dim-provider"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-legend-provider:pa"]').attributes('aria-pressed')).toBe('true')
    expect(wrapper.find('[data-testid="stats-legend-provider:pb"]').attributes('aria-pressed')).toBe('true')
    expect(barCount(wrapper)).toBe(3)

    await wrapper.find('[data-testid="stats-dim-model"]').trigger('click')
    await wrapper.find('[data-testid="stats-legend-model:pa/m1"]').trigger('click')
    await wrapper.find('[data-testid="stats-model-pa/m1"]').trigger('click')
    expect(wrapper.findAll('[data-testid^="stats-legend-model:"]').length).toBe(1)
    await wrapper.find('[data-testid="stats-model-pa/m1"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-legend-model:pa/m1"]').attributes('aria-pressed')).toBe('true')
  })

  it('按日期维度：默认区间最近 3 天、胶囊多选、清空 → 空态（带「全选区间日期」）→ 全选', async () => {
    const wrapper = await mountPage()
    expect(wrapper.find('[data-testid="stats-date-filter"]').exists()).toBe(false)
    await wrapper.find('[data-testid="stats-dim-date"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-date-filter"]').exists()).toBe(true)
    expect(pressed(wrapper, '[data-testid^="stats-date-"]')).toBe(3)
    expect(wrapper.find(`[data-testid="stats-date-${today}"]`).attributes('aria-pressed')).toBe('true')
    expect(wrapper.find('[data-testid="stats-selected-dates-count"]').text()).toContain('已选 3 / 14 天')
    expect(wrapper.findAll('[data-testid^="stats-legend-date:"]').length).toBe(3)

    await wrapper.find(`[data-testid="stats-date-${today}"]`).trigger('click')
    expect(pressed(wrapper, '[data-testid^="stats-date-"]')).toBe(2)
    expect(wrapper.findAll('[data-testid^="stats-legend-date:"]').length).toBe(2)

    await wrapper.find('[data-testid="stats-clear-dates"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-compare-empty"]').text()).toContain('还没有选择日期')
    await wrapper.find('[data-testid="stats-empty-action"]').trigger('click')
    expect(pressed(wrapper, '[data-testid^="stats-date-"]')).toBe(14)
    expect(wrapper.find('[data-testid="stats-selected-dates-count"]').text()).toContain('已选 14 / 14 天')
  })

  it('快捷区间：近 7 天 → 区间文案 7 天、日历选中 7 格、越界日期裁剪', async () => {
    const wrapper = await mountPage()
    await wrapper.find('[data-testid="stats-dim-date"]').trigger('click')
    await wrapper.find('[data-testid="stats-quick-7"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-range-text"]').text()).toContain('共 7 天')
    expect(pressed(wrapper, '[data-testid="stats-cal-cell"]')).toBe(7)
    expect(pressed(wrapper, '[data-testid^="stats-date-"]')).toBe(3)
    expect(wrapper.find('[data-testid="stats-quick-7"]').attributes('aria-pressed')).toBe('true')
  })

  it('明细表：默认按调用次数降序；点表头切升序（aria-sort）；展开行显示工具分布与构成', async () => {
    const wrapper = await mountPage()
    const firstRow = (): string => wrapper.findAll('[data-testid="stats-row"]')[0]?.attributes('data-series-key') ?? ''
    expect(firstRow()).toBe('model:pa/m1')
    expect(wrapper.find('[data-testid="stats-sort-calls"]').text()).toContain('调用次数')
    await wrapper.find('[data-testid="stats-sort-calls"]').trigger('click')
    expect(firstRow()).toBe('model:pb/m1')
    expect(wrapper.find('[data-testid="stats-sort-calls"]').element.closest('[role="columnheader"]')?.getAttribute('aria-sort')).toBe('ascending')
    await wrapper.find('[data-testid="stats-sort-calls"]').trigger('click')
    expect(firstRow()).toBe('model:pa/m1')

    await wrapper.find('[data-testid="stats-expand-model:pa/m1"]').trigger('click')
    const expanded = wrapper.find('[data-testid="stats-expanded-model:pa/m1"]')
    expect(expanded.exists()).toBe(true)
    expect(expanded.text()).toContain('执行命令')
    expect(expanded.text()).toContain('读文件')
    expect(expanded.text()).toContain('思考触发率')
    expect(expanded.text()).toContain('29%')
    await wrapper.find('[data-testid="stats-expand-model:pa/m1"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-expanded-model:pa/m1"]').exists()).toBe(false)
  })

  it('重置：改指标 / 维度 / 图型 / 区间后点重置 → 回到默认', async () => {
    const wrapper = await mountPage()
    await wrapper.find('[data-testid="stats-metric-tokens"]').trigger('click')
    await wrapper.find('[data-testid="stats-dim-provider"]').trigger('click')
    await wrapper.find('[data-testid="stats-charttype-line"]').trigger('click')
    await wrapper.find('[data-testid="stats-quick-30"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-metric-tokens"]').attributes('aria-checked')).toBe('true')
    expect(wrapper.find('[data-testid="stats-charttype-line"]').attributes('aria-checked')).toBe('true')
    expect(wrapper.find('[data-testid="stats-range-text"]').text()).toContain('共 30 天')

    await wrapper.find('[data-testid="stats-reset"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-metric-duration"]').attributes('aria-checked')).toBe('true')
    expect(wrapper.find('[data-testid="stats-dim-model"]').attributes('aria-checked')).toBe('true')
    expect(wrapper.find('[data-testid="stats-charttype-bar"]').attributes('aria-checked')).toBe('true')
    expect(wrapper.find('[data-testid="stats-range-text"]').text()).toContain('共 14 天')
    expect(wrapper.findAll('[data-testid^="stats-legend-model:"]').length).toBe(2)
  })

  it('空账本：空态可见，页脚仍显示入账状态，对比卡不渲染', async () => {
    mockedGetUsageAnalysis.mockResolvedValue(makeAnalysisResult([]))
    const wrapper = await mountPage()
    expect(wrapper.find('[data-testid="usage-empty-state"]').text()).toContain('账本还没有用量记录')
    expect(wrapper.find('[data-testid="stats-footer"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="stats-compare-card"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="stats-export-csv"]').exists()).toBe(false)
  })

  it('错误态 + 重试：reject 显示错误与重试按钮，点击后恢复', async () => {
    mockedGetUsageAnalysis.mockRejectedValueOnce(new Error('ledger unreadable'))
    const wrapper = await mountPage()
    expect(wrapper.find('[data-testid="usage-error-state"]').text()).toContain('ledger unreadable')
    expect(wrapper.find('[data-testid="usage-retry-btn"]').exists()).toBe(true)
    await wrapper.find('[data-testid="usage-retry-btn"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-testid="usage-error-state"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="stats-overview-card"]').exists()).toBe(true)
    expect(mockedGetUsageAnalysis).toHaveBeenCalledTimes(2)
    expect(mockedGetUsageAnalysis).toHaveBeenLastCalledWith(expect.objectContaining({ rangeDays: 0, isolate: null, project: null }))
  })

  it('导出 CSV：BOM + 列头 + 当前比较表 + 文件名 + toast', async () => {
    const createObjectURL = vi.fn<(blob: Blob) => string>(() => 'blob:stats')
    const revokeObjectURL = vi.fn()
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true, writable: true })
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true, writable: true })
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    const wrapper = await mountPage()
    await wrapper.find('[data-testid="stats-export-csv"]').trigger('click')
    expect(createObjectURL).toHaveBeenCalledTimes(1)
    const blob = createObjectURL.mock.calls[0]?.[0]
    expect(blob).toBeInstanceOf(Blob)
    const text = await blob!.text()
    expect(text.startsWith(`${STATS_CSV_BOM}对象,类型,调用次数,总耗时(秒),平均耗时(秒),思考字符,工具调用,输入 Token,输出 Token,缓存 Token,Token 总量`)).toBe(true)
    expect(text).toContain('m1,模型,7,7.0,1.00,300,3,1400,140,650,2190')
    expect(clickSpy).toHaveBeenCalledTimes(1)
    const anchor = clickSpy.mock.contexts[0] as unknown as HTMLAnchorElement
    expect(anchor.download).toBe(`taiji-stats-${DEFAULT_RANGE_START}_${today}.csv`)
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:stats')
    expect(useToast().toasts.value.some((x) => x.message.includes('已导出当前比较表'))).toBe(true)
  })

  it('composable buildCsv：BOM 开头、CRLF、默认 Top2 序列两行', async () => {
    const model = useStatsPageState()
    await model.load()
    const csv = model.buildCsv()
    expect(csv.startsWith(STATS_CSV_BOM)).toBe(true)
    expect(csv.endsWith('\r\n')).toBe(true)
    expect(csv.split('\r\n').length).toBe(4)
    expect(csv).toContain('m1,模型,7,7.0,1.00,300,3,1400,140,650,2190')
    expect(csv).toContain('m1,模型,3,3.0,1.00,0,1,300,30,0,330')
  })
})

describe('UsagePage 额度刷新阈值（页脚，并簇自 UsagePage-quota-threshold.test.ts）', () => {
  const THRESHOLD_ROW = makeStatsRow({ date: '2026-12-18', provider: 'p1', model: 'm1', calls: 1 })

  beforeEach(() => {
    // 全局脚手架只注入 getUsageAnalysis；本域需完整的 quota stub，重提供覆盖。
    provideSettingsTransport(
      makeSettingsTransportStub({
        getUsageAnalysis: mockedGetUsageAnalysis,
        getQuotaCallRefresh: mockedGetQuotaCallRefresh,
        setQuotaCallRefresh: mockedSetQuotaCallRefresh,
      }),
    )
    mockedGetUsageAnalysis.mockResolvedValue(makeAnalysisResult([THRESHOLD_ROW]))
    mockedGetQuotaCallRefresh.mockReset()
    mockedSetQuotaCallRefresh.mockReset()
    mockedGetQuotaCallRefresh.mockResolvedValue({ config: { threshold: 50 }, corrupted: false })
    mockedSetQuotaCallRefresh.mockResolvedValue({ config: { threshold: 50 }, corrupted: false })
    getSettingsStore().quotaCallRefresh.value = null
  })

  it('默认阈值 50 渲染到输入框（store 无广播值时回落缺省）', async () => {
    const wrapper = mount(UsagePage)
    await flushPromises()
    const input = findThreshold(wrapper)
    expect(input.exists()).toBe(true)
    expect(Number(input.element.value)).toBe(QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT)
  })

  it('合法值失焦保存：setQuotaCallRefresh 收到新阈值', async () => {
    const wrapper = mount(UsagePage)
    await flushPromises()
    await editThreshold(wrapper, '7')
    expect(mockedSetQuotaCallRefresh).toHaveBeenCalledWith({ threshold: 7 })
  })

  it('非法值（0 越界）拒存并回滚显示缺省', async () => {
    const wrapper = mount(UsagePage)
    await flushPromises()
    await editThreshold(wrapper, '0')
    expect(mockedSetQuotaCallRefresh).not.toHaveBeenCalled()
    expect(Number(findThreshold(wrapper).element.value)).toBe(QUOTA_CALL_REFRESH_THRESHOLD_DEFAULT)
  })

  it('外部广播同步本地编辑态（store 常驻字段 watch）', async () => {
    const wrapper = mount(UsagePage)
    await flushPromises()
    getSettingsStore().quotaCallRefresh.value = { config: { threshold: 80 }, corrupted: false }
    await flushPromises()
    expect(Number(findThreshold(wrapper).element.value)).toBe(80)
  })
})

describe('StatsCalendar 热力日历（组件级交互）', () => {
  const CAL_DAYS = 84
  const CAL_TODAY = todayISO()
  const calDay = (n: number): string => addDaysISO(CAL_TODAY, -n)

  interface CalendarProps {
    heat: { date: string; calls: number }[]
    range: { start: string; end: string }
    today: string
    max: number
  }

  function heatFixture(todayStr: string, callsOf: (date: string) => number): { date: string; calls: number }[] {
    return Array.from({ length: CAL_DAYS }, (_, i) => {
      const date = addDaysISO(todayStr, i - (CAL_DAYS - 1))
      return { date, calls: callsOf(date) }
    })
  }

  function mountCalendar(overrides: Partial<CalendarProps> = {}): VueWrapper {
    return mount(StatsCalendar, {
      props: {
        heat: heatFixture(CAL_TODAY, (d) => (d === CAL_TODAY ? 9 : 1)),
        range: { start: calDay(1), end: CAL_TODAY },
        today: CAL_TODAY,
        max: 9,
        ...overrides,
      },
    })
  }

  const cell = (wrapper: VueWrapper, date: string) => wrapper.find(`[data-testid="stats-cal-cell"][data-date="${date}"]`)

  /** happy-dom 指针捕获桩：方法缺席时补最小实现，让 capture/release 主路径可达（退化分支另有专测）。 */
  function ensurePointerCapture(el: Element): void {
    const target = el as Element & Record<string, unknown>
    if (typeof target.setPointerCapture !== 'function') target.setPointerCapture = () => {}
    if (typeof target.hasPointerCapture !== 'function') target.hasPointerCapture = () => true
    if (typeof target.releasePointerCapture !== 'function') target.releasePointerCapture = () => {}
  }

  function stubElementFromPoint(el: Element): () => void {
    const previous = document.elementFromPoint
    document.elementFromPoint = () => el
    return () => {
      document.elementFromPoint = previous
    }
  }

  it('渲染：84 格、今天标记、区间端点描边、强度分档、单元格 aria、唯一 tab 停靠点', () => {
    const wrapper = mountCalendar()
    expect(wrapper.findAll('[data-testid="stats-cal-cell"]').length).toBe(CAL_DAYS)
    expect(wrapper.find('[data-testid="stats-calendar"]').text()).toContain('调用日历')
    // 今天格下沿 accent 短线标记（唯一），其余格无
    expect(cell(wrapper, CAL_TODAY).find('span').exists()).toBe(true)
    expect(cell(wrapper, calDay(5)).find('span').exists()).toBe(false)
    // 区间端点加粗描边（1.5px）：区间仅 2 天，首尾都算端点（拖选预览的中间格 outline 见拖选用例）
    expect(cell(wrapper, CAL_TODAY).classes().join(' ')).toContain('inset_0_0_0_1.5px_var(--accent)')
    expect(cell(wrapper, calDay(1)).classes().join(' ')).toContain('inset_0_0_0_1.5px_var(--accent)')
    // 强度分档：calls=9/max=9 → heat-4；calls=1 → heat-1
    expect(cell(wrapper, CAL_TODAY).classes().join(' ')).toContain('--heat-4')
    expect(cell(wrapper, calDay(5)).classes().join(' ')).toContain('--heat-1')
    // aria：日期 + 调用数；区间内格带已选入后缀
    expect(cell(wrapper, CAL_TODAY).attributes('aria-label')).toContain('9 次调用')
    expect(cell(wrapper, CAL_TODAY).attributes('aria-label')).toContain('已选入区间')
    expect(cell(wrapper, calDay(5)).attributes('aria-label')).toContain('1 次调用')
    expect(cell(wrapper, calDay(5)).attributes('aria-label')).not.toContain('已选入区间')
    // roving tabindex：默认 focusDate = today
    expect(cell(wrapper, CAL_TODAY).attributes('tabindex')).toBe('0')
    expect(cell(wrapper, calDay(5)).attributes('tabindex')).toBe('-1')
  })

  it('拖选：pointerdown 起锚 → move 扩选（预览选中态）→ up 提交排序区间，提交后预览退场', async () => {
    const wrapper = mountCalendar()
    const grid = wrapper.find('[role="group"]')
    ensurePointerCapture(grid.element)
    const anchor = calDay(6)
    const over = calDay(3)
    await cell(wrapper, anchor).trigger('pointerdown', { button: 0, pointerId: 7, shiftKey: false })
    // 起锚即单格预览选中
    expect(cell(wrapper, anchor).attributes('aria-pressed')).toBe('true')
    const restore = stubElementFromPoint(cell(wrapper, over).element)
    try {
      await grid.trigger('pointermove', { clientX: 10, clientY: 10 })
    } finally {
      restore()
    }
    // 拖选预览：anchor..over 全部选中，窗外格不选；预览中间格为 1px 描边（非端点）
    expect(cell(wrapper, anchor).attributes('aria-pressed')).toBe('true')
    expect(cell(wrapper, over).attributes('aria-pressed')).toBe('true')
    expect(cell(wrapper, calDay(4)).attributes('aria-pressed')).toBe('true')
    expect(cell(wrapper, calDay(4)).classes().join(' ')).toContain('inset_0_0_0_1px_var(--accent)')
    expect(cell(wrapper, calDay(7)).attributes('aria-pressed')).toBe('false')
    await grid.trigger('pointerup', { pointerId: 7 })
    expect(wrapper.emitted('select')).toHaveLength(1)
    expect(wrapper.emitted('select')?.[0]).toEqual([{ start: anchor, end: over }])
    // 提交后预览退场：选中态回到父级区间
    expect(cell(wrapper, anchor).attributes('aria-pressed')).toBe('false')
    expect(cell(wrapper, CAL_TODAY).attributes('aria-pressed')).toBe('true')
  })

  it('Shift 从区间起点扩选；原样单击提交单日区间；非主键不起拖', async () => {
    const wrapper = mountCalendar()
    const grid = wrapper.find('[role="group"]')
    ensurePointerCapture(grid.element)
    // Shift+down：锚 = 父级区间起点
    await cell(wrapper, calDay(5)).trigger('pointerdown', { button: 0, pointerId: 1, shiftKey: true })
    await grid.trigger('pointerup', { pointerId: 1 })
    expect(wrapper.emitted('select')?.[0]).toEqual([{ start: calDay(5), end: calDay(1) }])
    // 原样单击：单日区间
    await cell(wrapper, calDay(4)).trigger('pointerdown', { button: 0, pointerId: 2, shiftKey: false })
    await grid.trigger('pointerup', { pointerId: 2 })
    expect(wrapper.emitted('select')?.[1]).toEqual([{ start: calDay(4), end: calDay(4) }])
    // 非主键（右键）：不起拖、up 无提交
    await cell(wrapper, calDay(4)).trigger('pointerdown', { button: 2, pointerId: 3, shiftKey: false })
    await grid.trigger('pointerup', { pointerId: 3 })
    expect(wrapper.emitted('select')).toHaveLength(2)
  })

  it('键盘：Enter/Space 选当日（Shift 从区间起点扩选）；方向键/Home/End 移动焦点；越界与未知键 no-op；focus 挂点', async () => {
    const wrapper = mountCalendar()
    const d = calDay(4)
    await cell(wrapper, d).trigger('keydown', { key: 'Enter', shiftKey: false })
    expect(wrapper.emitted('select')?.[0]).toEqual([{ start: d, end: d }])
    await cell(wrapper, d).trigger('keydown', { key: ' ', shiftKey: true })
    expect(wrapper.emitted('select')?.[1]).toEqual([{ start: d, end: calDay(1) }])
    // 方向键移动焦点（roving tabindex）
    await cell(wrapper, d).trigger('keydown', { key: 'ArrowRight' })
    await flushPromises()
    expect(cell(wrapper, calDay(3)).attributes('tabindex')).toBe('0')
    expect(cell(wrapper, d).attributes('tabindex')).toBe('-1')
    await cell(wrapper, calDay(3)).trigger('keydown', { key: 'ArrowLeft' })
    await flushPromises()
    expect(cell(wrapper, d).attributes('tabindex')).toBe('0')
    await cell(wrapper, d).trigger('keydown', { key: 'ArrowUp' })
    await flushPromises()
    expect(cell(wrapper, addDaysISO(d, -7)).attributes('tabindex')).toBe('0')
    await cell(wrapper, addDaysISO(d, -7)).trigger('keydown', { key: 'ArrowDown' })
    await flushPromises()
    expect(cell(wrapper, d).attributes('tabindex')).toBe('0')
    // End → 最后一格（最新一天 = 今天）；Home → 首格（最旧一天）
    await cell(wrapper, d).trigger('keydown', { key: 'End' })
    await flushPromises()
    expect(cell(wrapper, CAL_TODAY).attributes('tabindex')).toBe('0')
    await cell(wrapper, CAL_TODAY).trigger('keydown', { key: 'Home' })
    await flushPromises()
    expect(cell(wrapper, addDaysISO(CAL_TODAY, -(CAL_DAYS - 1))).attributes('tabindex')).toBe('0')
    // 越界：首格 ArrowLeft → 目标缺席 → 焦点不动
    await cell(wrapper, addDaysISO(CAL_TODAY, -(CAL_DAYS - 1))).trigger('keydown', { key: 'ArrowLeft' })
    await flushPromises()
    expect(cell(wrapper, addDaysISO(CAL_TODAY, -(CAL_DAYS - 1))).attributes('tabindex')).toBe('0')
    // 未知键 no-op：焦点不变、不提交
    await cell(wrapper, addDaysISO(CAL_TODAY, -(CAL_DAYS - 1))).trigger('keydown', { key: 'a' })
    await flushPromises()
    expect(cell(wrapper, addDaysISO(CAL_TODAY, -(CAL_DAYS - 1))).attributes('tabindex')).toBe('0')
    expect(wrapper.emitted('select')).toHaveLength(2)
    // @focus 挂点：聚焦即接管焦点日期
    await cell(wrapper, calDay(2)).trigger('focus')
    expect(cell(wrapper, calDay(2)).attributes('tabindex')).toBe('0')
  })

  it('setPointerCapture 抛错 → 一次性降级为无捕获拖选，提交不受影响', async () => {
    const wrapper = mountCalendar()
    const grid = wrapper.find('[role="group"]')
    const target = grid.element as Element & Record<string, unknown>
    target.setPointerCapture = () => {
      throw new Error('synthetic capture refusal')
    }
    target.hasPointerCapture = () => false
    target.releasePointerCapture = () => {}
    const anchor = calDay(6)
    const over = calDay(5)
    await cell(wrapper, anchor).trigger('pointerdown', { button: 0, pointerId: 1, shiftKey: false })
    const restore = stubElementFromPoint(cell(wrapper, over).element)
    try {
      await grid.trigger('pointermove', { clientX: 1, clientY: 1 })
    } finally {
      restore()
    }
    await grid.trigger('pointerup', { pointerId: 1 })
    expect(wrapper.emitted('select')?.[0]).toEqual([{ start: anchor, end: over }])
  })

  it('数据重载（today 出窗）：焦点日期不在新窗口 → 回落新今天，保持唯一 tab 停靠点', async () => {
    const wrapper = mountCalendar()
    const newToday = addDaysISO(CAL_TODAY, 100)
    await wrapper.setProps({
      today: newToday,
      heat: heatFixture(newToday, () => 1),
      range: { start: newToday, end: newToday },
    })
    await flushPromises()
    expect(cell(wrapper, CAL_TODAY).exists()).toBe(false)
    expect(cell(wrapper, newToday).attributes('tabindex')).toBe('0')
  })
})

describe('模型使用特征卡（独立于概览与对比两卡）', () => {
  const BEHAVIOR_ROWS = [
    makeStatsRow({
      date: daysAgo(0), provider: 'pa', model: 'm1', calls: 4, thinkingChars: 400, thinkingCount: 3,
      thinkTurns: 2, thinkingCharsSq: 100_000, toolCallTurns: 3, toolCalls: 9, toolErrors: 1,
      textCalls: 4, textChars: 400, textThinkChars: 400, textTokens: 200,
      replyTextOnly: 1, replyThinkOnly: 1, replyToolOnly: 0, replyThinkTool: 2,
      tools: [{ name: 'read', count: 4 }, { name: 'bash', count: 2 }, { name: 'edit', count: 2 }, { name: 'subagent_start', count: 1 }],
      input: 100, cacheRead: 300, output: 200,
    }),
    makeStatsRow({
      date: daysAgo(0), provider: 'pb', model: 'm9', calls: 10, thinkingChars: 0, thinkingCount: 0,
      thinkTurns: 0, thinkingCharsSq: 0, toolCallTurns: 1, toolCalls: 1,
      textCalls: 10, textChars: 900, textThinkChars: 0, textTokens: 180,
      tools: [{ name: 'bash', count: 1 }], output: 180,
    }),
  ]

  beforeEach(() => {
    mockedGetUsageAnalysis.mockResolvedValue(makeAnalysisResult(BEHAVIOR_ROWS))
  })

  it('独立卡片在场（概览卡与对比卡不变）且直接显示思考率、均长±标准差、工具率、Text 率、字符/Token 与工具偏好', async () => {
    const wrapper = await mountPage()
    const card = wrapper.find('[data-testid="stats-behavior-card"]')
    expect(card.exists()).toBe(true)
    expect(wrapper.find('[data-testid="stats-overview-card"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="stats-compare-card"]').exists()).toBe(true)
    // 卡片位于对比卡之后
    expect(wrapper.findAll('section.group-card, [data-testid="stats-behavior-card"]').length).toBeGreaterThanOrEqual(3)

    expect(wrapper.find('[data-testid="stats-behavior-thinkrate-pa/m1"]').text()).toBe('50%')
    expect(wrapper.find('[data-testid="stats-behavior-thinkrate-pb/m9"]').text()).toBe('0%')
    expect(wrapper.findAll('[data-testid="stats-behavior-row"]')[0]!.attributes('data-profile-key')).toBe('pb/m9') // 默认 calls desc
    const row1 = wrapper.find('[data-testid="stats-behavior-row"][data-profile-key="pa/m1"]')
    expect(row1.text()).toContain('200 ±100') // 均长 200 ± 标准差 100
    expect(row1.text()).toContain('75%') // 工具使用率 3/4
    expect(row1.text()).toContain('25%') // Text 率 1/4
    expect(row1.text()).toContain('4.00') // 字符/Token = 800/200
    expect(row1.text()).toContain('读文件44%') // 工具偏好 Top1 = read 4/9
    // 7 列完整：表头（对象 + 5 可排序 + 工具偏好）与每行 cell 均为 7；容器 min-w 收敛在设置页卡片宽度内（防 980px 裁掉第 7 列与展开区数值）
    const headers = card.findAll('[role="columnheader"]')
    expect(headers.length).toBe(7)
    expect(headers[6]!.text()).toContain('工具偏好')
    for (const row of card.findAll('[data-testid="stats-behavior-row"]')) {
      expect(row.findAll('[role="cell"]').length).toBe(7)
    }
    expect(card.html()).not.toContain('min-w-[980px]')
    expect(row1.findAll('[data-series-key]').length).toBe(0) // 不复用对比卡行键

    // 图例与明细表色块使用分类色板 --chart-c*
    const firstLegendStyle = wrapper.findAll('[data-testid^="stats-legend-model:"] span')[0]!
    expect(firstLegendStyle.attributes('style')).toContain('var(--chart-c1)')
  })

  it('模型筛选独立、排序切换与点击行展开补充特征（错误率/缓存命中/思考正文比/工具集中度/回复形态/工具功能族/思考CV）', async () => {
    const wrapper = await mountPage()
    // 默认对比卡只选了 Top2 或 TopN，特征卡默认全选区间模型
    expect(wrapper.findAll('[data-testid="stats-behavior-row"]').length).toBe(2)

    // 取消选择 pb/m9：特征卡少一行，对比卡行数不变
    const compareRowsBefore = wrapper.findAll('[data-testid="stats-row"]').length
    await wrapper.find('[data-testid="stats-behavior-model-pb/m9"]').trigger('click')
    expect(wrapper.findAll('[data-testid="stats-behavior-row"]').length).toBe(1)
    expect(wrapper.findAll('[data-testid="stats-row"]').length).toBe(compareRowsBefore)

    // 恢复全选并排序思考率（首次点击降序 → pb/m9 0% 在后；再点升序 pb/m9 在前）
    await wrapper.find('[data-testid="stats-behavior-select-all"]').trigger('click')
    await wrapper.find('[data-testid="stats-behavior-sort-thinkRate"]').trigger('click')
    await wrapper.find('[data-testid="stats-behavior-sort-thinkRate"]').trigger('click')
    expect(wrapper.findAll('[data-testid="stats-behavior-row"]')[0]!.attributes('data-profile-key')).toBe('pb/m9')

    // 点击展开详情
    const detailBefore = wrapper.find('[data-testid="stats-behavior-detail-pa/m1"]').exists()
    expect(detailBefore).toBe(false)
    await wrapper.findAll('[data-testid="stats-behavior-row"]')[1]!.trigger('click')
    const detail = wrapper.find('[data-testid="stats-behavior-detail-pa/m1"]')
    expect(detail.exists()).toBe(true)
    expect(detail.text()).toContain('11.1%') // 工具错误率 1/9
    expect(detail.text()).toContain('75%') // 缓存命中 300/(100+300)
    expect(detail.text()).toContain('1.00') // 思考/正文 = 400/400

    // 回复形态四象限：4 段在场，图例百分比对应用造数据（1/1/0/2 → 25%/25%/0%/50%）
    const quadrants = wrapper.find('[data-testid="stats-behavior-quadrants-pa/m1"]')
    expect(quadrants.exists()).toBe(true)
    expect(quadrants.findAll('[data-quadrant]').length).toBe(4)
    expect(quadrants.text()).toContain('纯文本')
    expect(quadrants.text()).toContain('25%')
    expect(quadrants.text()).toContain('仅工具')
    expect(quadrants.text()).toContain('0%')
    expect(quadrants.text()).toContain('50%')

    // 工具功能族：4 个非零族（探查/改码/执行/委派，总 9 次）
    const families = wrapper.find('[data-testid="stats-behavior-toolfamilies-pa/m1"]')
    expect(families.exists()).toBe(true)
    expect(families.findAll('[data-tool-family]').length).toBe(4)
    expect(families.text()).toContain('探查')
    expect(families.text()).toContain('44%')

    // 展开详情新增三项指纹（CV 100/200 = 0.50；读:写 = 4/2 = 2.00；委派率 1/9 = 11%）
    const fingerprint = wrapper.find('[data-testid="stats-behavior-detail-pa/m1"] dl')
    expect(fingerprint.text()).toContain('思考变异系数 CV')
    expect(fingerprint.text()).toContain('0.50')
    expect(fingerprint.text()).toContain('读:写工具比')
    expect(fingerprint.text()).toContain('2.00')
    expect(fingerprint.text()).toContain('委派率')
    expect(fingerprint.text()).toContain('11%')
  })

  it('区间变化清空模型后显示特征卡空态与全选恢复', async () => {
    const wrapper = await mountPage()
    await wrapper.find('[data-testid="stats-behavior-model-pa/m1"]').trigger('click')
    await wrapper.find('[data-testid="stats-behavior-model-pb/m9"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-behavior-empty"]').exists()).toBe(true)
    expect(wrapper.findAll('[data-testid="stats-behavior-row"]').length).toBe(0)
    await wrapper.find('[data-testid="stats-behavior-select-all"]').trigger('click')
    expect(wrapper.findAll('[data-testid="stats-behavior-row"]').length).toBe(2)
  })
})

describe('单模型特征趋势卡', () => {
  const TIMELINE_ROWS = [
    ...Array.from({ length: 14 }, (_, i) =>
      makeStatsRow({
        date: daysAgo(i), provider: 'pa', model: 'm1', calls: 2, durationMs: 2000,
        thinkTurns: 1, toolCallTurns: 1, toolCalls: 2, input: 100, output: 50, costUSD: 0.1,
        tools: [{ name: 'read', count: 1 }, { name: 'bash', count: 1 }],
      }),
    ),
    makeStatsRow({ date: daysAgo(0), provider: 'pb', model: 'm2', calls: 1, thinkTurns: 0, toolCallTurns: 0, output: 20 }),
    makeStatsRow({ date: daysAgo(0), provider: 'pz', model: 'zm', src: 'zcode', calls: 3, thinkTurns: 0, toolCallTurns: 0 }),
  ]

  function pointCount(wrapper: VueWrapper, feature: string): number {
    return wrapper.findAll(`[data-testid="stats-timeline-point-${feature}"]`).length
  }

  beforeAll(() => {
    originalClientWidth = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'clientWidth')
    Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => CHART_WIDTH })
  })

  afterAll(() => {
    if (originalClientWidth) Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', originalClientWidth)
  })

  beforeEach(() => {
    mockedGetUsageAnalysis.mockResolvedValue(makeAnalysisResult(TIMELINE_ROWS))
  })

  it('独立卡片在场：默认选中区间调用 Top1 模型与三个比率特征，日粒度渲染 14 个点', async () => {
    const wrapper = await mountPage()
    expect(wrapper.find('[data-testid="stats-model-timeline-card"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="stats-timeline-model-pa/m1"]').attributes('aria-pressed')).toBe('true')
    expect(wrapper.find('[data-testid="stats-timeline-model-pb/m2"]').attributes('aria-pressed')).toBe('false')
    for (const f of ['thinkRate', 'toolTurnRate', 'textTurnRate']) {
      expect(wrapper.find(`[data-testid="stats-timeline-feature-${f}"]`).attributes('aria-pressed')).toBe('true')
    }
    expect(pointCount(wrapper, 'thinkRate')).toBe(14)
    expect(pointCount(wrapper, 'toolTurnRate')).toBe(14)
    expect(pointCount(wrapper, 'textTurnRate')).toBe(14)
  })

  it('时间粒度切换：周/月桶合并后点数少于日桶', async () => {
    const wrapper = await mountPage()
    await wrapper.find('[data-testid="stats-timeline-granularity-week"]').trigger('click')
    const weekPoints = pointCount(wrapper, 'thinkRate')
    expect(weekPoints).toBeGreaterThanOrEqual(2)
    expect(weekPoints).toBeLessThan(14)

    await wrapper.find('[data-testid="stats-timeline-granularity-month"]').trigger('click')
    const monthPoints = pointCount(wrapper, 'thinkRate')
    expect(monthPoints).toBeGreaterThanOrEqual(1)
    expect(monthPoints).toBeLessThanOrEqual(weekPoints)
  })

  it('特征勾选：取消后该线消失；全部取消显示空态；勾选用量特征恢复并画线', async () => {
    const wrapper = await mountPage()
    await wrapper.find('[data-testid="stats-timeline-feature-thinkRate"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-timeline-series-thinkRate"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="stats-timeline-series-toolTurnRate"]').exists()).toBe(true)

    await wrapper.find('[data-testid="stats-timeline-feature-toolTurnRate"]').trigger('click')
    await wrapper.find('[data-testid="stats-timeline-feature-textTurnRate"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-timeline-empty-features"]').exists()).toBe(true)

    await wrapper.find('[data-testid="stats-timeline-feature-calls"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-timeline-series-calls"]').exists()).toBe(true)
    expect(pointCount(wrapper, 'calls')).toBe(14)
  })

  it('纵轴归一化切换：y 轴刻度出现 100%', async () => {
    const wrapper = await mountPage()
    const before = wrapper.find('[data-testid="stats-timeline-chart"]').text()
    expect(before).not.toContain('100%')
    await wrapper.find('[data-testid="stats-timeline-scale-normalized"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-timeline-chart"]').text()).toContain('100%')
  })

  it('模型切换：切到 pb/m2 后单点（仅当天有数据），再切到 zcode 模型显示不可观测空态', async () => {
    const wrapper = await mountPage()
    await wrapper.find('[data-testid="stats-timeline-model-pb/m2"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-timeline-model-pb/m2"]').attributes('aria-pressed')).toBe('true')
    expect(wrapper.find('[data-testid="stats-timeline-model-pa/m1"]').attributes('aria-pressed')).toBe('false')
    expect(pointCount(wrapper, 'thinkRate')).toBe(1)

    await wrapper.find('[data-testid="stats-timeline-model-pz/zm"]').trigger('click')
    expect(wrapper.find('[data-testid="stats-timeline-empty-data"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="stats-timeline-chart"]').exists()).toBe(false)
  })

  it('悬停显示 tooltip 原始值（比率带百分号）', async () => {
    const wrapper = await mountPage()
    const svg = wrapper.find('[data-testid="stats-timeline-chart"] svg')
    await svg.trigger('mousemove', { clientX: 70 })
    const tip = wrapper.find('[data-testid="stats-timeline-tooltip"]')
    expect(tip.exists()).toBe(true)
    expect(tip.text()).toContain('思考率')
    expect(tip.text()).toContain('50.0%')
  })
})
