// RunBand 呈现测试（taiji mobile v3 spec §9.3.2/§9.3.3 run-in-chat 枚；视图呈现断言，
// 分区写读逻辑在 shell/__tests__/subagent-records.test.ts）。
//
// 锁定四件事：
//   1. 非运行态（running=false）不渲染不占位（已停止即隐、强调色撤离）
//   2. 运行中 → 渲染 `第 N 轮 · 已完成 M / K 步 · S 个子代理` 文案，点击 → openSheet('runSettings')
//  3. 无子代理时子代理段省略（无源段不显示假进度）；三段全空回落「运行中」通用文案
//   4. 分区清零（子代理段响应性消失，运行带本体随 running prop 走）
//
// 运行：cd packages/mobile-renderer && npx vitest run src/features/__tests__/run-band.test.ts
import { describe, expect, it, beforeEach } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import RunBand from '../RunBand.vue'
import {
  applySubagentRecords,
  __testing as subagentRecordsTesting,
} from '../../shell/subagent-records'
import { activeSheet, resetSheetManagerForTesting, sheetState } from '../../shell/sheet-manager'
import { i18n } from '../../i18n'
import type { SubagentRecord } from '@taiji/shared'

function record(overrides: Partial<SubagentRecord> & { subagentId: string }): SubagentRecord {
  return {
    sessionFile: null,
    agent: 'general-purpose',
    slug: '',
    task: 'demo task',
    status: 'idle',
    ...overrides,
  }
}

function mountRunBand(sessionId: string, overrides: Partial<{ running: boolean; observedRound: number; completedSteps: number; totalSteps: number }> = {}) {
  return mount(RunBand, {
    props: { sessionId, running: true, observedRound: 1, completedSteps: 2, totalSteps: 3, ...overrides },
    global: { plugins: [i18n] },
  })
}

describe('RunBand（M-10 运行带）', () => {
  beforeEach(() => {
    subagentRecordsTesting.resetSubagentPartitionsForTest()
    resetSheetManagerForTesting()
  })

  it('非运行态（running=false）不渲染不占位（已停止即隐）', () => {
    const wrapper = mountRunBand('sid-idle', { running: false })
    expect(wrapper.find('[data-testid="mobile-run-band"]').exists()).toBe(false)
  })

  it('运行中 → 渲染三段文案（轮次/步数/子代理），点击打开 runSettings 槽（引用载荷）', async () => {
    applySubagentRecords('sid-band', [
      record({ subagentId: 'bg-1', slug: 'reviewer', status: 'running' }),
      record({ subagentId: 'bg-2', slug: 'worker', status: 'running' }),
    ])
    const wrapper = mountRunBand('sid-band', { observedRound: 2, completedSteps: 3, totalSteps: 5 })
    const band = wrapper.find('[data-testid="mobile-run-band"]')
    expect(band.exists()).toBe(true)
    const count = band.find('[data-testid="mobile-run-band-count"]').text()
    expect(count).toContain(i18n.global.t('mobile.runBand.round', { round: 2 }))
    expect(count).toContain(i18n.global.t('mobile.runBand.steps', { completed: 3, total: 5 }))
    expect(count).toContain(i18n.global.t('mobile.runBand.running', { count: 2 }))

    await band.trigger('click')
    await flushPromises()
    expect(activeSheet.value).toBe('runSettings')
    // 引用载荷（W4）：只传归属会话 id，数值由 Sheet 经分区读口现查（载荷形状 = sheet-manager 契约）
    expect(sheetState.value?.name === 'runSettings' && sheetState.value.payload.sessionId === 'sid-band').toBe(true)
    expect(sheetState.value?.name === 'runSettings' && Object.keys(sheetState.value.payload)).toEqual(['sessionId'])
  })

  it('无子代理时子代理段省略（无源段不显示假进度，spec §9.3.3）', () => {
    const wrapper = mountRunBand('sid-nosub', { observedRound: 1, completedSteps: 1, totalSteps: 2 })
    const count = wrapper.find('[data-testid="mobile-run-band-count"]').text()
    expect(count).toContain(i18n.global.t('mobile.runBand.round', { round: 1 }))
    expect(count).not.toContain(i18n.global.t('mobile.runBand.running', { count: 0 }))
  })

  it('三段全空回落「运行中」通用文案（运行中但轮次/步数尚无观察值）', () => {
    const wrapper = mountRunBand('sid-generic', { observedRound: 0, completedSteps: 0, totalSteps: 0 })
    const count = wrapper.find('[data-testid="mobile-run-band-count"]').text()
    expect(count).toBe(i18n.global.t('mobile.runBand.runningGeneric'))
  })

  it('分区清零（跑完推送 idle）→ 子代理段消失（读口响应性；运行带本体随 running prop）', async () => {
    applySubagentRecords('sid-done', [
      record({ subagentId: 'bg-1', slug: 'worker', status: 'running' }),
    ])
    const wrapper = mountRunBand('sid-done')
    expect(wrapper.find('[data-testid="mobile-run-band-subagents"]').exists()).toBe(true)

    applySubagentRecords('sid-done', [
      record({ subagentId: 'bg-1', slug: 'worker', status: 'idle', stopReason: 'completed' }),
    ])
    await nextTick()
    expect(wrapper.find('[data-testid="mobile-run-band-subagents"]').exists()).toBe(false)
  })
})
