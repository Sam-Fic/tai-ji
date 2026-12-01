import { describe, expect, it } from 'vitest'
import { runFileLogProperty } from '../../../../probes/chat-log-filelog/property-model.mts'

describe('F-C4 文件即日志固定种子性质测试', () => {
  it('2000 步投影逐步等价于独立参照模型，且旧快照零状态变化', () => {
    const result = runFileLogProperty({ seed: 0x5eed_c0de, steps: 2000 })

    expect(result.seed).toBe(0x5eed_c0de)
    expect(result.steps).toBe(2000)
    expect(result.counts.staleSnapshot).toBe(200)
    expect(result.counts.duplicateConfirmation).toBe(200)
    expect(result.counts.droppedNotice).toBe(100)
    expect(result.counts.lowOrdinalBackfill).toBeGreaterThan(0)
    expect(result.counts.outsideWindowConfirm).toBeGreaterThan(0)
    expect(result.counts.prefixPages).toBeGreaterThan(0)
    expect(result.counts.events.restart).toBe(20)
    expect(result.counts.events.pathChange).toBeGreaterThan(0)
    expect(result.counts.events.optimisticUser).toBeGreaterThan(0)
  })
})
