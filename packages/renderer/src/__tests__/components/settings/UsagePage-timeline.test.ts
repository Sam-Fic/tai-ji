/**
 * 单模型特征趋势卡交互测试（挂载真实 UsagePage + 桩 transport）。
 * 覆盖：默认模型（区间调用 Top1）与默认三特征折线、时间粒度切换（日/周/月）、
 * 特征勾选开关与全不选空态、归一化纵轴、模型切换、zcode 不可观测空态、悬停 tooltip 原始值。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { addDaysISO, todayISO } from '@taiji/core'
import { makeAnalysisResult, makeStatsRow, mockedGetUsageAnalysis, setupUsagePageTest } from '../../helpers/usage-page-mock'
import UsagePage from '@/components/settings/usage/UsagePage.vue'

setupUsagePageTest()

const today = todayISO()
const daysAgo = (n: number): string => addDaysISO(today, -n)
const CHART_WIDTH = 800
let originalClientWidth: PropertyDescriptor | undefined

const ROWS = [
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

async function mountPage(): Promise<VueWrapper> {
  const wrapper = mount(UsagePage)
  await flushPromises()
  return wrapper
}

function pointCount(wrapper: VueWrapper, feature: string): number {
  return wrapper.findAll(`[data-testid="stats-timeline-point-${feature}"]`).length
}

describe('单模型特征趋势卡', () => {
  beforeAll(() => {
    originalClientWidth = Object.getOwnPropertyDescriptor(window.HTMLElement.prototype, 'clientWidth')
    Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => CHART_WIDTH })
  })

  afterAll(() => {
    if (originalClientWidth) Object.defineProperty(window.HTMLElement.prototype, 'clientWidth', originalClientWidth)
  })

  beforeEach(() => {
    mockedGetUsageAnalysis.mockResolvedValue(makeAnalysisResult(ROWS))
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
