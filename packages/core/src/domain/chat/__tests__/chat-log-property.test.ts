import { describe, expect, it } from 'vitest'
import { runFileLogProperty } from '../../../../probes/chat-log-filelog/property-model.mts'

describe('F-C4 文件即日志固定种子性质测试', () => {
  it('1000 步投影逐步等价于独立参照模型，且旧快照零状态变化', () => {
    // A5（G7 病态文件顺带优化，用户裁决「本次顺带优化」补做）：steps 2000→1000。
    // 断言语义零削弱：等价断言仍每步全量 deepStrictEqual（O(N²) 全量比对本身，频率不变），
    // 覆盖检查点改为 forcedKind 调度函数对给定 steps 的解析预期（property-model.mts 内，
    // 与 steps 同源派生而非写死常量）——每类覆盖事件 @1000 仍发生 100/100/50 次（远大于
    // 判定所需的 >0），随机类覆盖断言（>0）在调度概率不变下依然成立。代价论证：成本主导
    // 项 = 每步全量摘要构造 + deepStrictEqual 的 O(N²) 缩到 1/4，实测见 delivery.md。
    const result = runFileLogProperty({ seed: 0x5eed_c0de, steps: 1000 })

    expect(result.seed).toBe(0x5eed_c0de)
    expect(result.steps).toBe(1000)
    expect(result.counts.staleSnapshot).toBe(100)
    expect(result.counts.duplicateConfirmation).toBe(100)
    expect(result.counts.droppedNotice).toBe(50)
    expect(result.counts.lowOrdinalBackfill).toBeGreaterThan(0)
    expect(result.counts.outsideWindowConfirm).toBeGreaterThan(0)
    expect(result.counts.prefixPages).toBeGreaterThan(0)
    expect(result.counts.events.restart).toBe(10)
    expect(result.counts.events.pathChange).toBeGreaterThan(0)
    expect(result.counts.events.optimisticUser).toBeGreaterThan(0)
  })
})
