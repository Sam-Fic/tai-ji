import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { taijiTestConfig } from '../../../test-guard/factory.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default taijiTestConfig({
  test: {
    // 三子包（reader / manager / rename）既有测试统一收集；e2e/harness.test.mjs 是
    // E2E harness 断言纯函数单测（无网络/无进程 spawn）。场景脚本 run-aN.mjs 与
    // scenarios.test.mjs（真实 pi + 真实模型）留在常规 CI 之外——显式跑用
    // `npx vitest run --config e2e/vitest.e2e.config.ts`（见 e2e/README.md）。
    include: ['src/**/__tests__/**/*.test.ts', 'e2e/harness.test.mjs'],
    root: __dirname,
  },
  resolve: {
    // 数组形态按序匹配（vite 文档）。跨包集成测试消费 @zhushanwen/subagent-core
    // 未进 barrel 的内部符号，按 subagent-workflow vitest.config 同款正则把带 .ts
    // 后缀的包名深路径重写到 core src 物理路径；barrel 不命中，走 workspace node 解析。
    alias: [
      {
        find: /^@zhushanwen\/subagent-core\/(.+\.ts)$/,
        replacement: `${path.resolve(__dirname, '../../../packages/subagent-core/src')}/$1`,
      },
    ],
  },
})
