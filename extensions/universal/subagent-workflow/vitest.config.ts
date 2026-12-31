import path from "node:path";

import { taijiTestConfig } from "../../../test-guard/factory.ts";

/**
 * Vitest config for @zhushanwen/pi-subagent-workflow.
 *
 * External Pi SDK packages are aliased to inline mocks or shared type stubs
 * so that vitest's module resolution succeeds without the real packages installed.
 */
export default taijiTestConfig({
  test: {
    include: ["src/**/__tests__/**/*.test.ts"],
    // testTimeout 15s（默认 5s 的 3 倍）：本包最重的一批用例是 session_start 真装配
    // 维护轮（真实 mkdtemp 夹具扫描 + 全池引用集采集，无 mock 替代的场景语义），
    // 空载单用例 ~0.8s 内；coverage 插桩 + 门禁全仓连跑 + 开发实例抢核叠加下可放大
    // 到默认 5s 预算外（门禁偶发 3 例超时、空载复跑恒绿的负载敏感形态）。放宽预算
    // 不掩盖真挂死：挂死用例仍会红，只是延后暴露。同族取舍先例：
    // packages/zcode-session-source/vitest.config.ts slow-sqlite 组（30s）。
    testTimeout: 15_000,
    // [F-R6] 每个测试文件加载前装配测试宿主（configureCore no-op log host），
    // 详见 vitest.setup.ts。
    setupFiles: ["./vitest.setup.ts"],
  },
  resolve: {
    // 数组形态按序匹配、先命中先用（vite 文档）。顺序约束：
    // ① 字符串条目（精确前缀）必须先于正则条目——尤其 testing alias，若被
    //    深路径正则先截获，`testing/` 段会被当物理路径拼进 core src 导致解析失败；
    // ② 深路径正则殿后，只兜测试残留的 `.ts` 深路径 specifier。
    alias: [
      { find: "@earendil-works/pi-coding-agent", replacement: path.resolve(__dirname, "mocks/pi-coding-agent.ts") },
      { find: "@earendil-works/pi-ai", replacement: path.resolve(__dirname, "mocks/pi-ai.ts") },
      { find: "@earendil-works/pi-tui", replacement: path.resolve(__dirname, "mocks/pi-tui.ts") },
      { find: "typebox/value", replacement: path.resolve(__dirname, "../../../node_modules/typebox/build/value/index.mjs") },
      { find: "typebox", replacement: path.resolve(__dirname, "../../../node_modules/typebox/build/index.mjs") },
      { find: "@zhushanwen/pi-base-tools", replacement: path.resolve(__dirname, "../base-tools/src/structured-output/index.ts") },
      // [B-2/D3] 壳测试引 core `__tests__` helpers 走此 alias（绝对路径前缀重写，
      // 不经 package.json exports，删 `./*` 通配后仍可用；helpers 物理零移动——
      // 保持在 core src/<域>/__tests__/ 就位，闭包检查豁免范围不变）。
      { find: "@zhushanwen/subagent-core/testing", replacement: path.resolve(__dirname, "../../../packages/subagent-core/src") },
      // [B-2/D3 主 agent 裁决 2026-09-03] 测试残留深路径旁路（长期方案）：
      // 62 个仅测试消费符号按 D3 标准不进 barrel、百余处测试深路径（from/vi.mock/
      // 动态 import 三形态，精确数以 rg 实测为准）不改写，统一经
      // 此正则重写到 core src 物理路径——不依赖 package exports 的 `./*` 通配，
      // u-2c 删通配后测试解析不受影响。vi.mock / 动态 import 的 specifier 同走
      // vite 解析命中本条（解析后同一物理模块 ID，mock 语义不变）。
      // 仅命中带 .ts 后缀的深路径；barrel（`@zhushanwen/subagent-core` 无路径段）、
      // 子入口（`engine/paths` 等无 .ts 后缀）、testing/（上方字符串条目先行）均不命中。
      {
        find: /^@zhushanwen\/subagent-core\/(.+\.ts)$/,
        replacement: `${path.resolve(__dirname, "../../../packages/subagent-core/src")}/$1`,
      },
    ],
  },
});
