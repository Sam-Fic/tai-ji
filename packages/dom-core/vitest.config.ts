import { taijiTestConfig } from '../../test-guard/factory.ts'

// dom-core 是 DOM-bound 前端逻辑（composer/input 等），测试用 jsdom 环境。
// 与 core 的 node 环境（真 headless，ADR-0058）形成明确分层。
export default taijiTestConfig({
  test: {
    // 持久化 transform 缓存（vitest 4.1.12 experimental.fsModuleCache；机制与口径见
    // packages/renderer/vitest.config.ts 同项注释）。为什么接：threads 池 A/B 交替 3+3 轮
    // 进程树 CPU user+sys 两配对 before 8.82/10.88 s → after（热缓存）8.00/10.23 s，
    // −9.3%/−6.0%；首轮冷缓存 ≈ 持平 before，CI 冷缓存无收益。正确性：全绿 ×2 + junit
    // parity 零差异。回退 = 删这一行。逐包登记见 docs/testing/test-duration-optimization.md「fsModuleCache」节。
    experimental: { fsModuleCache: true },
    environment: 'jsdom',
    include: ['src/**/*.test.ts'],
  },
})
