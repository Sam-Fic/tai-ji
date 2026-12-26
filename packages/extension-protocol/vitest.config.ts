import { taijiTestConfig } from '../../test-guard/factory.ts'

export default taijiTestConfig({
  test: {
    // 持久化 transform 缓存（vitest 4.1.12 experimental.fsModuleCache；机制与口径见
    // packages/renderer/vitest.config.ts 同项注释）。为什么接：threads 池 A/B 交替 2+2 轮
    // 进程树 CPU user+sys before 7.58 s → after（热缓存）5.24 s，−30.9%；首轮冷缓存 ≈ 持平
    // before，CI 冷缓存无收益。正确性：全绿 ×2 + junit parity 零差异。回退 = 删这一行。逐包登记见
    // docs/testing/test-duration-optimization.md「fsModuleCache」节。
    experimental: { fsModuleCache: true },
    include: ['src/**/*.test.ts'],
  },
})
