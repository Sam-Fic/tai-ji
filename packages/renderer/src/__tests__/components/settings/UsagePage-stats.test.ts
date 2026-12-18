/**
 * UsagePage 统计页交互测试（挂载真实页面 + 子组件，transport 经 seam 桩注入确定性 statsRows）。
 *
 * 覆盖（每条至少一个用户可见 DOM 断言）：
 * - 挂载渲染：大盘 5 指标 / 区间文案 / 84 格日历（默认区间 14 格选中）/ 默认模型 = 默认区间 Top2 / 图例与明细表
 * - Provider 三态（mixed → all → none）与模型胶囊联动
 * - 清空 / 全选模型 → 空态（带按钮）→ 恢复
 * - 图例隐藏只影响图表；切维度清隐藏；序列移出集合清隐藏键
 * - 按日期维度：默认最近 3 天、日期胶囊多选、清空 → 空态 → 全选区间日期
 * - 明细表排序（首次点击降序→再点切换）与行展开（工具分布 / 构成）
 * - 重置恢复默认（区间 / 维度 / 指标 / 图型）
 * - 空账本空态、错误态与重试
 * - CSV 导出：BOM + 列头 + 文件名 + toast；composable buildCsv 纯函数口径
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/components/settings/UsagePage-stats.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { addDaysISO, cnDate, todayISO } from '@taiji/core'
import { STATS_CSV_BOM } from '@taiji/core'
import { makeAnalysisResult, makeStatsRow, mockedGetUsageAnalysis, setupUsagePageTest } from '../../helpers/usage-page-mock'
import UsagePage from '@/components/settings/usage/UsagePage.vue'
import { useStatsPageState } from '@/components/settings/usage/use-stats-page-state'
import { useToast } from '@/composables/useToast'

setupUsagePageTest()

const today = todayISO()
const daysAgo = (n: number): string => addDaysISO(today, -n)
const DEFAULT_RANGE_START = daysAgo(13)

const ROWS = [
  makeStatsRow({
    date: daysAgo(0), provider: 'pa', model: 'm1', calls: 5, durationMs: 5000, thinkingChars: 300, thinkingCount: 2, toolCalls: 3,
    tools: [{ name: 'bash', count: 2 }, { name: 'read', count: 1 }], input: 1000, output: 100, cacheRead: 500, cacheWrite: 50,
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
    expect(wrapper.find('[data-testid="stats-delta-calls"]').text()).toContain('-80%')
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
