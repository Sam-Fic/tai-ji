import { taijiTestConfig } from '../../test-guard/factory.ts'

// 防线经仓库根 test-guard/factory 统一注入（taijiTestConfig），[HISTORICAL]
// 2026-09-02 会话丢失事故双层防线 + 2026-09-16 prod 数据目录删除事故升级为仓库级强制。
export default taijiTestConfig({
  test: {
    // 持久化 transform 缓存（vitest 4.1.12 experimental.fsModuleCache；机制与口径见
    // packages/renderer/vitest.config.ts 同项注释）。为什么接：threads 池 A/B 交替 2+2 轮
    // 进程树 CPU user+sys before 1.19 s → after（热缓存）1.04 s，−12.6%；首轮冷缓存 ≈ 持平
    // before，CI 冷缓存无收益。正确性：全绿 ×2 + junit parity 零差异。回退 = 删这一行。逐包登记见
    // docs/testing/test-duration-optimization.md「fsModuleCache」节。
    experimental: { fsModuleCache: true },
    include: ['tests/**/*.test.ts'],
  },
})
