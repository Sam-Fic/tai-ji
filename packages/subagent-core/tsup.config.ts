import { defineConfig } from 'tsup'

// D4（docs/architecture/subagent-core-package-extraction.md §3.3）：双形态构建——
// TS 源供 workspace 消费（main/exports 指向 src），dist 双格式供 npm 消费。
//
// 两档配置按运行时的 script 名分流（npm_lifecycle_event 由 pnpm/npm 跑 script
// 时注入当前 script 名）：`build` / 裸 `npx tsup` → 档 1（既有行为零变化）；
// `build:bundle` → 档 2（host-surface D2 的 vendoring 产物）。tsup CLI 无多档
// 选择参数，config 内分流是零额外文件的唯一入口；全量构建 = build && build:bundle。
const bundleOnly = process.env.npm_lifecycle_event === 'build:bundle'

// ── 档 1：双形态常规构建 ────────────────────────────────────────
// entry 用对象形态保形输出：dist/<key>.js|cjs|d.ts|d.cts 与 src/ 目录结构一一对应
// （src/ 前缀替换为 dist/），package.json exports 的语义子入口按同形路径映射
// （./execution/engine/paths -> dist/execution/engine/paths.cjs 等）。
// [W11/H3] 引擎子入口（./engines/zcode/{reader,constants}）已随内建引擎删除。
// 主入口 index 之外的 entry 即 exports 的语义子入口（D5 公共部分）——现为 4 个
// 语义子入口（./engine/paths、./engine/engine-discovery-scan、./workflow2、./workflow），
// 连同主入口共 5 个 entry：
// runtime 复用链（D8）与 zsw 复用链（D6）只允许经语义子入口消费这些模块，
// 语义子入口因此必须各自成为 bundle 入口——否则它们只存在于主入口 bundle 内部，
// 无法被独立加载（单一 bundle 不做 chunk 拆分，模块实例也会分裂成两份）。
const mainConfig = defineConfig({
  entry: {
    index: 'src/index.ts',
    'execution/engine/paths': 'src/execution/engine/paths.ts',
    // [W4] 引擎发现器语义子入口（runtime 冷启动回退链深路径消费：
    // session-records.ts → @zhushanwen/subagent-core/engine/engine-discovery-scan）
    'execution/engine/engine-discovery-scan': 'src/execution/engine/engine-discovery-scan.ts',
    // [workflow-redesign] workflow2 语义子入口（extension workflow2 域 / 第三宿主
    // 探针消费 @zhushanwen/subagent-core/workflow2——exports 子路径的 bundle 对应物）
    'workflow2/index': 'src/workflow2/index.ts',
    // [workflow-domain-redesign B1] workflow 域（重做 next）语义子入口——契约骨架
    // 阶段只导出 domain/types、domain/events、application/errors（沙箱静态检查不
    // 进 barrel）；acorn 保持 external，无需追加 noExternal。
    'workflow/index': 'src/workflow/index.ts',
  },
  format: ['esm', 'cjs'],
  dts: true,
  clean: true,
  sourcemap: false,
  target: 'node20',
  // D4 关键点：zsw 宿主是 CJS（node>=20），而 @zhushanwen/extension-protocol 的
  // npm dist 仅 ESM（.mjs），node 20 下 require() 加载 ESM 不可靠——
  // 运行时侧仅常量的 protocol 必须 bundle 进产物（noExternal），
  // 不让它以外部 ESM 依赖形态出现在 CJS require 链上。
  // （一致性注记：[W11] 现为 3 个 entry；pending 复活登记接线起——notify-host /
  // reconcile-sweep / orchestration lifecycle / resume-run 四处 protocol 常量值导入，
  // 全部位于档 1 index entry 静态闭包内——protocol 常量实际进档 1 bundle，dist 实测
  // 常量命中且 extension-protocol 零外部 require；noExternal 为生效边界（非防御性
  // 占位），删除即把 ESM-only 的 protocol external 化、CJS require 链断链。）
  // 降级路径（D4 既定）：bundle 边界出问题时改为全量 bundle 闭包内非 node 依赖。
  // @zhushanwen/state-machine [state-machine-infrastructure M2/F2]：本包首个 import
  // 该包的单元是 M2（子代理域翻边写点 import 机器声明，档 1 index entry 运行时
  // 闭包内）。其 npm dist 对齐 extension-protocol 先例仅 ESM（exports 无 require
  // 条目）——不登记则档 1 CJS dist 把它 external 化为 require 链上的 ESM-only 依赖
  //（真实 require 断链形态，与 protocol 条目同为生效边界）。
  noExternal: ['@zhushanwen/extension-protocol', '@zhushanwen/state-machine'],
})

// ── 档 2：自包含 CJS bundle（host-surface D2） ──────────────────
// 产物 dist.bundle/index.cjs——给无 node_modules 解析范围的宿主 vendoring（zsw：
// 插件目录整体复制，无依赖安装链，marketplace 副本/inline 加载双形态都要能直跑）。
// 与档 1 的本质差异：档 1 的 dist 仍把 ajv/yaml 留作外部依赖
// （宿主有正常 node_modules 解析路径），档 2 noExternal 全部运行时依赖后单文件
// 自包含——vendored 消费只认文件不认解析链。仅 cjs（zsw 是纯 CJS 宿主），
// dts 刻意关闭：zsw 无 TS 消费方，类型由主包 dist 的 .d.cts 承载。
const bundleConfig = defineConfig({
  entry: { index: 'src/index.ts' },
  outDir: 'dist.bundle',
  format: ['cjs'],
  dts: false,
  clean: true,
  sourcemap: false,
  target: 'node20',
  // 全部运行时依赖内联：@zhushanwen/* 用前缀正则（未来新增 workspace 运行时
  // 依赖自动跟随，不静默漏网）；ajv/yaml/acorn 逐名列出。node 内建
  // 模块（node: 前缀）不受 noExternal 影响，仍保持 external。
  // [HISTORICAL] 前缀正则原为 /^@taiji\//（extension-protocol/session-delivery
  // 2026-09-16 改发 @zhushanwen scope——npm 无 taiji org），随包名一并更新；
  // @zhushanwen/subagent-engine-sdk（W12：worktree git 出站卫生经其
  // buildOutboundChildEnv）由前缀正则覆盖，显式条目保留作冗余声明。
  // acorn：workflow2 骨架解析器（parseCallSiteSkeleton）的解析依赖，声明位置约束 =
  // 只在本包声明（runtime 不声明，经 bundle inline 传递）。
  noExternal: [/^@zhushanwen\//, '@zhushanwen/subagent-engine-sdk', 'ajv', 'yaml', 'acorn'],
})

export default bundleOnly ? bundleConfig : mainConfig
