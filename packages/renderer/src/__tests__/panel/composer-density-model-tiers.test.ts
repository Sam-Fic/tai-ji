/**
 * composer-density modelTiers 槽断言（model-tiers E22 wave-2）。
 *
 * 锁三条裁决：
 * 1. 槽位形态域 = 既有 expanded / aggregated 两值（「图标 only」即 aggregated，不新增形态值）；
 * 2. fit 级 3 与模型/思考聚合同级触发（不新增 fit 级与序号——appliedOrders 仍只含序 1..3）；
 * 3. 恒不为 absent（档位表是派发模型的唯一用户入口，G4：任何宽度保留可点入口）。
 *
 * 纯函数零渲染（composer-density.ts 契约），逐 fit 级穷举 + 锚点保护态。
 */
import { describe, it, expect } from 'vitest'
import {
  resolveComposerDensity,
  COMPOSER_FIT_LEVEL_METRICS_AGGREGATE,
  COMPOSER_FIT_LEVEL_LEFT_AGGREGATE,
  COMPOSER_FIT_LEVEL_MODEL_AGGREGATE,
  COMPOSER_DEGRADATION_ORDER,
} from '@/components/panel/composer-density'

describe('composer-density slots.modelTiers（E22）', () => {
  it('fit 0 全展开：档位入口 expanded（图标 + 文案 + badge，demo .bar-btn 形态）', () => {
    const layout = resolveComposerDensity({}, 0)
    expect(layout.slots.modelTiers).toBe('expanded')
    // 与模型/思考组同级观测：fit 0 时两者都展开
    expect(layout.slots.modelThinking).toBe('expanded')
  })

  it('fit 1/2：档位入口保持 expanded（降级序不含档位槽，指标/左簇先让位）', () => {
    expect(resolveComposerDensity({}, COMPOSER_FIT_LEVEL_METRICS_AGGREGATE).slots.modelTiers).toBe('expanded')
    expect(resolveComposerDensity({}, COMPOSER_FIT_LEVEL_LEFT_AGGREGATE).slots.modelTiers).toBe('expanded')
  })

  it('fit 3：档位入口 aggregated（与模型/思考聚合同级触发，不新增 fit 级）', () => {
    const l3 = resolveComposerDensity({}, COMPOSER_FIT_LEVEL_MODEL_AGGREGATE)
    expect(l3.slots.modelTiers).toBe('aggregated')
    expect(l3.slots.modelThinking).toBe('aggregated')
    // 不新增退化序：appliedOrders 仍只含序 1..3（E22「不新增 fit 级与序号」）
    expect(l3.appliedOrders).toEqual([
      COMPOSER_DEGRADATION_ORDER.METRICS_AGGREGATE,
      COMPOSER_DEGRADATION_ORDER.LEFT_CLUSTER_AGGREGATE,
      COMPOSER_DEGRADATION_ORDER.MODEL_THINKING_AGGREGATE,
    ])
  })

  it('恒不为 absent（含锚点保护态——G4 任何宽度保留可点入口）', () => {
    // 锚点保护态（fit 顶格 + anchorOverflow）：metrics/leftCluster 缺席，档位入口仍可点
    const protectedLayout = resolveComposerDensity({}, COMPOSER_FIT_LEVEL_MODEL_AGGREGATE, true)
    expect(protectedLayout.anchorProtected).toBe(true)
    expect(protectedLayout.slots.metrics).toBe('absent')
    expect(protectedLayout.slots.leftCluster).toBe('absent')
    expect(protectedLayout.slots.modelTiers).toBe('aggregated')
    // 越界 fit 归一后同样不缺席
    expect(resolveComposerDensity({}, 99).slots.modelTiers).toBe('aggregated')
  })
})
