import { taijiTestConfig } from "../../test-guard/factory.ts";

/**
 * Vitest config for @zhushanwen/pi-subagent-cli.
 *
 * 照 AGENTS.md 测试纪律（W5 任务书：新包 vitest 配置带 junit reporter + fs-guard）：
 * - junit reporter 落盘用例级耗时（test-results/ 已 gitignore）；
 * 防线经仓库根 test-guard/factory 统一注入（taijiTestConfig），[HISTORICAL]
 * 2026-09-02 会话丢失事故双层防线 + 2026-09-16 prod 数据目录删除事故升级为仓库级强制。
 */
export default taijiTestConfig({
  test: {
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    // live 真机测试仅在 TAIJI_PI_LIVE=1 时真正执行（随迁原 core 侧口径）
    // 持久化 transform 缓存（vitest 4.1.12 experimental.fsModuleCache；机制与口径见
    // packages/renderer/vitest.config.ts 同项注释）。为什么接：threads 池 A/B 交替 3+3 轮进程树
    // CPU user+sys before 2.37 s（2.35–2.41）→ after 2.04 s（2.03–2.05），−13.9%（绝对省 0.33 s，
    // 小包 transform 占比高），transform 段 0.39 s → 0.12 s；首轮冷缓存 2.37 s（≈ 持平 before），
    // CI 冷缓存无收益。正确性：全绿 ×3 + junit parity 零差异。回退 = 删这一行。逐包登记见
    // docs/testing/test-duration-optimization.md「fsModuleCache」节。
    experimental: { fsModuleCache: true },
  },
});
