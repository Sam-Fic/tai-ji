import { defineConfig } from 'tsup'

export default defineConfig({
  // index 桶出口（纯契约/纯算法）+ 子出口：background-task / scheduler-store
  // （含 node 内建依赖，不进桶出口——浏览器消费方结构性不触达 node 内建）、
  // contracts（轻量层：断言纯核 + 3 契约模块，禁拉全索引）、contracts-index
  // （全量层：94 schema 模块 CONTRACTS 索引 + 按词表查表断言，真实需要全索引的
  // 消费方才付冷载成本）。fs-guard / aggregation /
  // provider-store-paths / model-tiers / workflow-contract 自足纯模块单列（顶层 exports 语义子入口的 dist 对应物：
  // publishConfig 整体替换后 npm 消费方解析 dist/aggregation.js 等，缺构建条目即
  // ERR_PACKAGE_PATH_NOT_EXPORTED——check-publish-surface 检查项 5 把关）
  entry: ['src/index.ts', 'src/core/host-bridge/index.ts', 'src/background-task-entry.ts', 'src/scheduler-store-entry.ts', 'src/contracts-entry.ts', 'src/contracts-index-entry.ts', 'src/fs-guard-entry.ts', 'src/aggregation.ts', 'src/provider-store-paths.ts', 'src/model-tiers.ts', 'src/model-ref.ts', 'src/workflow-contract.ts', 'src/session-path.ts', 'src/extension-features.ts'],
  format: ['esm'],
  dts: true,
  clean: true,
  sourcemap: false,
  // 运行时依赖 @zhushanwen/state-machine（M4 起）由 tsup 默认按 package.json
  // dependencies external 化——dist 产物 import 外部包，npm 安装侧解析（发布位次
  // 登记见 src/extensions/plan/state-machine.ts 模块头，D7③）
  external: [],
  // package.json "type": "module"（ext-simplify-13）：tsup esm 默认输出 dist/*.js + *.d.ts
  // （此前无 type 声明时 esm 产物为 *.mjs）——publishConfig 指针已同步为 .js/.d.ts
})
