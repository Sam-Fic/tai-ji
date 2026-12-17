/**
 * subagent-composer-lane 停发门判据单测（P3-11）：
 * STOPPED_STOP_REASONS 对齐 subagent-core 真实 SubagentStopReason 关闭族与宿主中断族，
 * 不含非枚举值 closed；正常收尾 / 可续聊停因不判停止。
 *
 * 运行：cd packages/renderer && npx vitest run src/__tests__/composables/subagent-composer-lane.test.ts
 */
import { describe, it, expect } from 'vitest'
import { isSubagentStopped } from '@/composables/panel/subagent-composer-lane'

describe('isSubagentStopped（关闭族 + 宿主中断族）', () => {
  it.each([
    'parent-shutdown',
    'parent-fork',
    'parent-new',
    'user-close',
    'cancelled',
    'gc',
    'disconnected',
    'interrupted',
    'interrupted-by-parent',
    'interrupted-by-restart',
  ])('stopReason=%s → stopped', (reason) => {
    expect(isSubagentStopped({ stopReason: reason })).toBe(true)
  })

  it.each(['stop', 'error', 'aborted', 'completed', 'failed', 'reopened', 'closed'])(
    'stopReason=%s（非停止族 / 非真实枚举）→ 不判停止',
    (reason) => {
      expect(isSubagentStopped({ stopReason: reason })).toBe(false)
    },
  )

  it('closedReason 有值（历史 closed 终态遗留诊断位）→ stopped', () => {
    expect(isSubagentStopped({ closedReason: 'gc', stopReason: 'stop' })).toBe(true)
    expect(isSubagentStopped({ closedReason: '' })).toBe(false)
    expect(isSubagentStopped(null)).toBe(false)
    expect(isSubagentStopped(undefined)).toBe(false)
  })
})
