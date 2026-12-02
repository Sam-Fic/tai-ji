/**
 * UsageAnalysisSection 挂载与交互测试（深度分析区块：筛选/重试/清除两段式）。
 *
 * transport seam 桩范式同 helpers/usage-page-mock.ts（无 vi.mock 注册）；组件内通过
 * getSettingsTransport() 取桩，用例经 mockResolvedValue 注入场景。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { provideSettingsTransport } from '@taiji/core'
import { makeSettingsTransportStub } from '@/__tests__/helpers/settings-transport-stub'
import UsageAnalysisSection from '../UsageAnalysisSection.vue'
import type { UsageAnalysisResult } from '@taiji/shared'

const mockedGetUsageAnalysis = vi.mocked(vi.fn())
const mockedClearUsageLedger = vi.mocked(vi.fn())

function stubTransport(): void {
  provideSettingsTransport(
    makeSettingsTransportStub({
      getUsageAnalysis: mockedGetUsageAnalysis,
      clearUsageLedger: mockedClearUsageLedger,
    }),
  )
}

function makeResult(overrides: Partial<UsageAnalysisResult> = {}): UsageAnalysisResult {
  return {
    generatedAt: 1796100000000,
    ingestedAt: 1796100000000,
    ingest: { files: 0, failedFiles: 0, skippedLines: 0, errors: 0 },
    totals: { calls: 12, messages: 10, input: 1000, output: 100, cacheRead: 0, cacheWrite: 0, costUSD: 0.5 },
    perSource: {
      main: { calls: 8, tokens: { i: 800, o: 80, cr: 0, cw: 0, r: 0 }, costUSD: 0.4 },
      subagent: { calls: 3, tokens: { i: 150, o: 15, cr: 0, cw: 0, r: 0 }, costUSD: 0.08 },
      workflow: { calls: 1, tokens: { i: 50, o: 5, cr: 0, cw: 0, r: 0 }, costUSD: 0.02 },
      zcode: { calls: 0, tokens: { i: 0, o: 0, cr: 0, cw: 0, r: 0 }, costUSD: 0 },
    },
    groups: [],
    perModel: {},
    perProvider: {},
    perDay: [],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mockedGetUsageAnalysis.mockResolvedValue(makeResult())
  mockedClearUsageLedger.mockResolvedValue({ clearedAt: 1796100000000 })
  stubTransport()
})

describe('UsageAnalysisSection', () => {
  it('挂载即拉取：KPI 与来源筛选四类渲染（用户可见 DOM 断言）', async () => {
    const wrapper = mount(UsageAnalysisSection)
    await flushPromises()
    expect(mockedGetUsageAnalysis).toHaveBeenCalledTimes(1)
    expect(wrapper.text()).toContain('12')
    expect(wrapper.text()).toContain('主会话')
    expect(wrapper.text()).toContain('zcode 引擎')
  })

  it('范围切换 → 下一次请求携带所选 rangeDays', async () => {
    const wrapper = mount(UsageAnalysisSection)
    await flushPromises()
    mockedGetUsageAnalysis.mockClear()
    const seven = wrapper.findAll('button').find((b) => b.text().trim().startsWith('7'))
    expect(seven).toBeDefined()
    await seven!.trigger('click')
    await flushPromises()
    expect(mockedGetUsageAnalysis).toHaveBeenCalledTimes(1)
    expect(mockedGetUsageAnalysis.mock.calls[0][0].rangeDays).toBe(7)
  })

  it('来源 toggle → sources 子集传入；全部取消时保护性不发请求', async () => {
    const wrapper = mount(UsageAnalysisSection)
    await flushPromises()
    mockedGetUsageAnalysis.mockClear()
    const zcodeBtn = wrapper.findAll('button').find((b) => b.text().includes('zcode'))
    await zcodeBtn!.trigger('click')
    await flushPromises()
    const filter1 = mockedGetUsageAnalysis.mock.calls[0][0]
    expect(filter1.sources).toEqual(['main', 'subagent', 'workflow'])
    // 逐个取消剩余三类 → 空数组保护（不发请求）
    for (const name of ['主会话', 'subagent', 'workflow']) {
      const btn = wrapper.findAll('button').find((b) => b.text().includes(name))
      await btn!.trigger('click')
      await flushPromises()
    }
    expect(mockedGetUsageAnalysis).toHaveBeenCalledTimes(3)
  })

  it('拉取失败 → 错误文案渲染 + 重试按钮恢复', async () => {
    mockedGetUsageAnalysis.mockRejectedValueOnce(new Error('ledger unavailable'))
    const wrapper = mount(UsageAnalysisSection)
    await flushPromises()
    expect(wrapper.text()).toContain('ledger unavailable')
    mockedGetUsageAnalysis.mockResolvedValue(makeResult())
    const retry = wrapper.findAll('button').find((b) => b.text().includes('重试') || b.text().toLowerCase().includes('retry'))
    await retry!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).not.toContain('ledger unavailable')
  })

  it('清除两段式：第一次点击只进入确认态，第二次才执行清除', async () => {
    const wrapper = mount(UsageAnalysisSection)
    await flushPromises()
    const before = mockedClearUsageLedger.mock.calls.length
    const allButtons = wrapper.findAll('button')
    // 清除按钮 = 危险色按钮（text-[var(--danger)]）
    const danger = allButtons.find((b) => b.classes().some((c) => c.includes('danger')))
    await danger!.trigger('click')
    expect(mockedClearUsageLedger.mock.calls.length).toBe(before)
    await danger!.trigger('click')
    await flushPromises()
    expect(mockedClearUsageLedger.mock.calls.length).toBe(before + 1)
    expect(mockedGetUsageAnalysis).toHaveBeenCalled()
  })

  it('清除失败 → 错误呈现在区块上（不逃逸为未处理 rejection）', async () => {
    const wrapper = mount(UsageAnalysisSection)
    await flushPromises()
    mockedClearUsageLedger.mockRejectedValueOnce(new Error('clear boom'))
    const danger = wrapper.findAll('button').find((b) => b.classes().some((c) => c.includes('danger')))
    await danger!.trigger('click')
    await flushPromises()
    await danger!.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('clear boom')
  })
})
