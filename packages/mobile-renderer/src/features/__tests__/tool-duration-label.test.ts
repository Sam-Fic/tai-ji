// @vitest-environment node
/**
 * toolDurationLabel —— 工具详情 Sheet 耗时标签唯一计算点单测。
 *
 * thinking-time-fix B3/G3-M1：验收探针（scripts/acceptance/inflight-time/probe.mts）的
 * 精确值断言搬迁进单测层（pnpm test 门禁可见）；缺值省略口径见函数头注释——
 * 双值齐备才产出文本，任一时刻缺失返回空串由调用方省略耗时项（不显 0、不产 NaN、不判进行中）。
 *
 * 运行：cd packages/mobile-renderer && npx vitest run src/features/__tests__/tool-duration-label.test.ts
 */
import { describe, expect, it } from 'vitest'
import { toolDurationLabel } from '../tool-duration-label'

describe('toolDurationLabel', () => {
  it('ms 与 s 档分界：<1s 显 ms，≥1s 一位小数秒', () => {
    expect(toolDurationLabel({ startTime: 1000, endTime: 1500 })).toBe('500ms')
    expect(toolDurationLabel({ startTime: 1000, endTime: 1999 })).toBe('999ms')
    expect(toolDurationLabel({ startTime: 1000, endTime: 2000 })).toBe('1.0s')
    expect(toolDurationLabel({ startTime: 1000, endTime: 3500 })).toBe('2.5s')
  })

  it('0ms 是合法耗时（immediate 工具：双值齐备且相等）', () => {
    expect(toolDurationLabel({ startTime: 1000, endTime: 1000 })).toBe('0ms')
  })

  it('缺值省略：null / undefined / 任一时刻缺失 → 空串（旧形态快照、重启后重载等时间事实丢失路径）', () => {
    expect(toolDurationLabel(null)).toBe('')
    expect(toolDurationLabel(undefined)).toBe('')
    expect(toolDurationLabel({})).toBe('')
    expect(toolDurationLabel({ startTime: 1000 })).toBe('')
    expect(toolDurationLabel({ endTime: 3000 })).toBe('')
    expect(toolDurationLabel({ startTime: undefined, endTime: undefined })).toBe('')
  })

  it('负差值钳 0（时钟回拨防御，与桌面 formatDuration 调用点同口径）', () => {
    expect(toolDurationLabel({ startTime: 3000, endTime: 1000 })).toBe('0ms')
  })
})
