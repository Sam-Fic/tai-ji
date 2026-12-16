import { describe, expect, it, beforeEach } from 'vitest'
import {
  applySubagentRecords,
  hasRunningSubagents,
  runningSubagentRecordsOf,
  __testing as subagentRecordsTesting,
} from '../subagent-records'
import { __testing } from '../../bootstrap'
import { createLifecycleEffects } from '@taiji/core'
import { chatStore, sessionStore } from '../app-runtime'
import type { SubagentRecord } from '@taiji/shared'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick } from 'vue'
import { activeSheet, resetSheetManagerForTesting } from '../sheet-manager'
import { i18n } from '../../i18n'
import RunBand from '../../features/RunBand.vue'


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

describe('subagent 记录分区（A9/U15）', () => {
  beforeEach(() => {
    // 模块级分区单例跨用例残留清零（__testing 先例：仅测试消费）
    subagentRecordsTesting.resetSubagentPartitionsForTest()
  })

  it('onSubagents 消息经壳 effects 写分区：推送后读口可见（全链路：回调 → 分区 → 读口）', () => {
    __testing.shellEffects.onSubagents?.('sid-live', [
      record({ subagentId: 'bg-1', slug: 'reviewer', status: 'running' }),
    ])

    expect(hasRunningSubagents('sid-live')).toBe(true)
    expect(runningSubagentRecordsOf('sid-live').map((r) => r.slug)).toEqual(['reviewer'])
  })

  it('推送是权威数据：同 sid 二次推送整体替换（跑完翻 idle → running 读口清空）', () => {
    applySubagentRecords('sid-replace', [
      record({ subagentId: 'bg-1', slug: 'worker', status: 'running' }),
    ])
    expect(runningSubagentRecordsOf('sid-replace')).toHaveLength(1)

    applySubagentRecords('sid-replace', [
      record({ subagentId: 'bg-1', slug: 'worker', status: 'idle', stopReason: 'completed' }),
    ])
    expect(runningSubagentRecordsOf('sid-replace')).toEqual([])
    expect(hasRunningSubagents('sid-replace')).toBe(false)
  })

  it('running 过滤：idle 记录不计入运行汇总（占用判据 = running 且无 stopReason）', () => {
    applySubagentRecords('sid-filter', [
      record({ subagentId: 'bg-1', slug: 'runner', status: 'running' }),
      record({ subagentId: 'bg-2', slug: 'finished', status: 'idle', stopReason: 'completed' }),
    ])

    const running = runningSubagentRecordsOf('sid-filter')
    expect(running.map((r) => r.slug)).toEqual(['runner'])
    expect(running.map((r) => r.slug)).not.toContain('finished')
  })

  it('轮收条已写（stopReason 在场）不算在跑（[subagent-observability §3.3.3⑦] 占用信号语义）；空数组推送同样非运行', () => {
    applySubagentRecords('sid-dead-running', [
      record({ subagentId: 'bg-1', slug: 'adopted', status: 'running', stopReason: 'failed' }),
    ])
    expect(hasRunningSubagents('sid-dead-running')).toBe(false)

    // 空数组推送（无 subagent 会话）同样非运行
    applySubagentRecords('sid-empty', [])
    expect(hasRunningSubagents('sid-empty')).toBe(false)
  })

  it('分区隔离：不同 session 各读各的分区', () => {
    applySubagentRecords('sid-a', [
      record({ subagentId: 'bg-1', slug: 'alpha', status: 'running' }),
    ])
    expect(hasRunningSubagents('sid-a')).toBe(true)
    expect(hasRunningSubagents('sid-b')).toBe(false)

    applySubagentRecords('sid-b', [
      record({ subagentId: 'bg-2', slug: 'beta', status: 'running' }),
    ])
    expect(runningSubagentRecordsOf('sid-b').map((r) => r.slug)).toEqual(['beta'])
    expect(runningSubagentRecordsOf('sid-a').map((r) => r.slug)).toEqual(['alpha'])
  })

  it('接线位在壳扩展层非 factory 内：effects.onSubagents 与分区模块导出同源直挂；factory 产物无 onSubagents', () => {
    // 直挂断言：bootstrap 壳 effects 的 onSubagents 就是分区模块导出的写入口（非包装非转接）
    expect(__testing.shellEffects.onSubagents).toBe(applySubagentRecords)

    // factory 不含 subagent 语义（D5 去留表）：createLifecycleEffects 产物键集无 onSubagents
    const factoryEffects = createLifecycleEffects(
      { chat: chatStore, session: sessionStore },
      { restored: 'r', restoreFailed: 'f' },
    )
    expect(Object.keys(factoryEffects)).not.toContain('onSubagents')
  })
})

// ══════════════════════════════ run-band.test.ts 并入区（2026-12-16 fold）══════════════════════════════
//
// RunBand 呈现测试（taiji mobile v3 spec §9.3.2/§9.3.3 run-in-chat 枚）——本文件头注释原载「分区写读逻辑在 shell/__tests__/subagent-records.test.ts」，呈现面与分区域并入同一宿主，用例逐字保留（record fixture 复用宿主逐字同形实现）。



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

  it('运行中 → 渲染三段文案（轮次/步数/子代理），点击打开 subagentList 槽（P2-4 §10.6/AC-05 权威形态）', async () => {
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
    expect(activeSheet.value).toBe('subagentList')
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
