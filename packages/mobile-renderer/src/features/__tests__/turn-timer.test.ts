// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { Message } from '@taiji/shared'
import { countCompletedToolCalls, endsWithErrorAssistant, formatObservedDuration, hasUserMessageAfter, turnStartIndexAt } from '../turn-timer'
import { computed, ref, watchEffect } from 'vue'
import { createTurnExpansion } from '../../shell/app-runtime'
import { triggerSessionCleanups } from '@taiji/core/foundation/use-session-scoped-state'


function msgWithTools(id: string, statuses: Array<'running' | 'completed'>, offsetMs = 0): Message {
  return {
    id,
    role: 'assistant',
    content: '',
    status: 'streaming',
    timestamp: 1_000_000 + offsetMs,
    toolCalls: statuses.map((status, i) => ({
      id: `${id}-t${i}`,
      toolName: 'Bash',
      input: {},
      status,
    })),
  } as Message
}

describe('formatObservedDuration（§6.21 已观察计时）', () => {
  it('MM:SS 格式：秒与分各补两位', () => {
    expect(formatObservedDuration(0, 65_000)).toBe('01:05')
    expect(formatObservedDuration(0, 4_000)).toBe('00:04')
    expect(formatObservedDuration(0, 600_000)).toBe('10:00')
  })

  it('分钟不封顶：超 60min 不进小时位换挡（75:30 形态）', () => {
    expect(formatObservedDuration(0, 4_530_000)).toBe('75:30')
  })

  it('now 早于起点（时钟回拨）→ 钳 00:00，不出负文案', () => {
    expect(formatObservedDuration(10_000, 5_000)).toBe('00:00')
  })
})

describe('countCompletedToolCalls（§6.21 步数 = 本回合工具完成计数）', () => {
  it('running 不计、completed 计入（overlay 语义：原地翻转后计数递增）', () => {
    const messages = [msgWithTools('m1', ['completed', 'running', 'completed'])]
    expect(countCompletedToolCalls(messages, 0)).toBe(2)
  })

  it('起点索引之前的消息不计（上一回合工具计数不并入本回合）', () => {
    const messages = [
      msgWithTools('prev-turn', ['completed', 'completed']),
      msgWithTools('current-turn', ['completed', 'completed', 'running']),
    ]
    expect(countCompletedToolCalls(messages, 0)).toBe(4)
    expect(countCompletedToolCalls(messages, 1)).toBe(2)
  })

  it('无 toolCalls 的消息跳过；起点越界钳 0；空分区返回 0', () => {
    const textOnly = [{ id: 'u1', role: 'user', content: 'hi', status: 'complete', timestamp: 1 } as Message]
    expect(countCompletedToolCalls(textOnly, 0)).toBe(0)
    expect(countCompletedToolCalls([], 3)).toBe(0)
    expect(countCompletedToolCalls([msgWithTools('m1', ['completed'])], 99)).toBe(0)
  })
})

describe('turnStartIndexAt（回合起点锚点）', () => {
  it('尾部回看一条；空分区钳 0', () => {
    expect(turnStartIndexAt([])).toBe(0)
    const one = [{ id: 'a', role: 'user' } as Message]
    expect(turnStartIndexAt(one)).toBe(0)
    const three = [{ id: 'a' }, { id: 'b' }, { id: 'c' }].map((m) => ({ ...m, role: 'assistant', content: '', status: 'complete', timestamp: 1 }) as Message)
    expect(turnStartIndexAt(three)).toBe(2)
  })
})

describe('endsWithErrorAssistant（P2-20 重试链续轮判定因子一）', () => {
  it('尾部 assistant error → true（attempt 内重试的上一窗口收尾形态）', () => {
    const messages = [
      { id: 'u1', role: 'user', content: 'go', status: 'complete', timestamp: 1 } as Message,
      { id: 'a1', role: 'assistant', content: '', status: 'error', timestamp: 2 } as Message,
    ]
    expect(endsWithErrorAssistant(messages)).toBe(true)
  })

  it('尾部 complete / user / 空分区 → false（正常收尾与 bg-notify 续跑不命中）', () => {
    expect(endsWithErrorAssistant([])).toBe(false)
    expect(
      endsWithErrorAssistant([{ id: 'a1', role: 'assistant', content: '', status: 'complete', timestamp: 1 } as Message]),
    ).toBe(false)
    expect(
      endsWithErrorAssistant([{ id: 'u1', role: 'user', content: 'go', status: 'complete', timestamp: 1 } as Message]),
    ).toBe(false)
  })
})

describe('hasUserMessageAfter（P2-20 重试链续轮判定因子二）', () => {
  it('锚点后无 user → false（attempt 内重试不产生新 user 轮次）', () => {
    const messages = [
      { id: 'u1', role: 'user', content: 'go', status: 'complete', timestamp: 1 } as Message,
      { id: 'a1', role: 'assistant', content: '', status: 'error', timestamp: 2 } as Message,
    ]
    expect(hasUserMessageAfter(messages, 0)).toBe(false)
    expect(hasUserMessageAfter(messages, 1)).toBe(false)
  })

  it('锚点后有新 user → true（新回合，含 editAndResend 重建 user）', () => {
    const messages = [
      { id: 'u1', role: 'user', content: 'go', status: 'complete', timestamp: 1 } as Message,
      { id: 'a1', role: 'assistant', content: '', status: 'error', timestamp: 2 } as Message,
      { id: 'u2', role: 'user', content: 'retry', status: 'complete', timestamp: 3 } as Message,
    ]
    expect(hasUserMessageAfter(messages, 0)).toBe(true)
  })

  it('锚点越界 / 空分区 → false', () => {
    expect(hasUserMessageAfter([], 99)).toBe(false)
  })
})

// ══════════════════════════════ turn-expansion-reactive.test.ts 并入区（2026-12-16 fold）══════════════════════════════
//
// turn 展开响应性测试（createTurnExpansion 会话切换重建/清理接线）——node 纯函数 turn派生行为族并入，用例逐字保留。


// 独立 sid 前缀：turnExpansionMap 是 app-runtime 模块级状态，跨文件共享——
// 避免与其它测试文件的分区撞 key（清理用例显式 triggerSessionCleanups）
const SID_PREFIX = 's-turnexp-reactive'

describe('turn 展开分区响应式（createTurnExpansion）', () => {
  it('effect 内读 isExpanded → toggle → effect 重跑（reactive Set 建立依赖，断链回归）', () => {
    const deps = createTurnExpansion(ref(`${SID_PREFIX}-effect`))
    const values: boolean[] = []
    // flush: sync——toggle 后立即重跑（默认 pre 是异步批处理，断言点取不到新值）
    const stop = watchEffect(() => { values.push(deps.isExpanded('tk1')) }, { flush: 'sync' })
    // 首跑：false（分区惰性创建，依赖建立在 reactive Set 的 has 上）
    expect(values).toEqual([false])
    deps.toggle('tk1')
    // 修复前断链形态：plain Set 的 add 不触发任何通知，values 停留 [false]
    expect(values).toEqual([false, true])
    deps.toggle('tk1')
    expect(values).toEqual([false, true, false])
    stop()
  })

  it('computed 感知（Turn.vue turnExpanded 同链路）：toggle 后取值翻转', () => {
    const deps = createTurnExpansion(ref(`${SID_PREFIX}-computed`))
    const turnExpanded = computed(() => deps.isExpanded('u1'))
    expect(turnExpanded.value).toBe(false)
    deps.toggle('u1')
    expect(turnExpanded.value).toBe(true)
    deps.toggle('u1')
    expect(turnExpanded.value).toBe(false)
  })

  it('分区隔离：不同 session 的展开态互不影响；未展开 key 恒 false', () => {
    const a = createTurnExpansion(ref(`${SID_PREFIX}-iso-a`))
    const b = createTurnExpansion(ref(`${SID_PREFIX}-iso-b`))
    a.toggle('u1')
    expect(a.isExpanded('u1')).toBe(true)
    expect(b.isExpanded('u1')).toBe(false)
    expect(a.isExpanded('unknown-key')).toBe(false)
  })

  it('session 清理：triggerSessionCleanups 后分区清空（clear 通知 + delete，重读 = false）', () => {
    const sid = `${SID_PREFIX}-cleanup`
    const deps = createTurnExpansion(ref(sid))
    deps.toggle('u1')
    expect(deps.isExpanded('u1')).toBe(true)
    // app-runtime 模块级 registerSessionCleanup 注册的清理随 registry 遍历触发
    triggerSessionCleanups(sid)
    expect(deps.isExpanded('u1')).toBe(false)
  })
})
