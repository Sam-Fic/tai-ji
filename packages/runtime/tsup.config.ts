import { defineConfig } from 'tsup'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

// TAIJI_AGENT_VERSION 展示应用版本（与 electron 包一致），读 apps/electron/package.json。
// runtime 自己的 package.json version（0.4.7-beta）是包内部版本，不对外展示。
const pkgPath = resolve(__dirname, '../../apps/electron/package.json')
const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version: string }

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    'plugin-bootstrap': 'src/services/plugin-service/plugin-bootstrap.ts',
    // 子进程版 bootstrap + ESM loader（sandbox 真隔离，重构 3）：
    // fork 子进程入口（host-process resolveAndValidateFile('plugin-bootstrap-process.cjs') 定位）
    // + ESM loader 经 execArgv --import 注入（沙箱进程启动时加载）
    'plugin-bootstrap-process': 'src/services/plugin-service/plugin-bootstrap-process.ts',
    'plugin-esm-loader': 'src/services/plugin-service/plugin-esm-loader.cjs',
    cli: 'src/cli/index.ts',  // taiji-settings CLI 入口（打包后 dist/runtime/cli.cjs）
  },
  // 输出到 apps/electron/dist/runtime（与 main/preload dist 同级，供 electron-builder 打包）
  outDir: '../../apps/electron/dist/runtime',
  format: ['cjs'],
  platform: 'node',  // 自动将所有 Node.js 内置模块标为 external
  target: 'node24',   // 匹配 Electron 42.3.3 内置 Node 24.15.0（ELECTRON_RUN_AS_NODE 实测）
  bundle: true,
  clean: true,
  // ══════════════════════════════════════════════════════════════
  // 打包规则（违反必出 bug）
  // ──────────────────────────────────────────────────────────────
  // noExternal：纯 JS 包、无 native addon、体积合理，必须打包
  // 规则：新增 npm 依赖时必须加入此列表，否则 asar.unpacked 运行时找不到
  // 检查：scripts/validate-runtime-bundle.sh（pre-commit 自动触发）
  // ══════════════════════════════════════════════════════════════
  // @taiji/shared：workspace 包（纯 TS 类型 + 工具函数），必须打包进 bundle，
  // 否则打包后 require('@taiji/shared') 找不到（runtime 子进程无 node_modules）
  // @zhushanwen/subagent-core：双端复用的语义导出——runtime 源码以静态 import 消费
  // barrel 与 engine/engine-discovery-scan 语义子入口（startupSweep / model gateway
  // 常量与摘要 / model ref 解析 / 子代理自定义类型 / session 记录读取 + 纯常量+纯函数，
  // 设计 §3.3.1 例外条款）；esbuild 按 exports 的 import 条件解析到 src TS 源码直接
  // 内联编译进 bundle（产物内模块标记均为 subagent-core/src/*，该包 dist CJS 不是
  // runtime 打包载体——require 条件只服务外部 CJS 消费方）。禁止扩大消费方到
  // launcher/preparer/parser/EnginePort（依赖方向纪律）。
  // @earendil-works/pi-ai：能力注册表（pi-boundary-reliability U5）pi 同源档位计算——
  // 「根声明、runtime 不可 import」格局的首次反转，声明见 services/model-capability.ts 头注；
  // pin 与根 pin 双副本一致性由 D6 版本门禁机器保证
  // @zhushanwen/pi-ext-kit（file-lock 子路径）：统一锁原语（D1-A，file-lock-unification-and-reaper-sink.md
  // §3.2）——utils/file-lock.ts 经 ./core 子入口复用自实现 mkdir 锁（纯 TS 源码包，
  // exports 直指 src，esbuild 直接编译无需 build 前置）。替换原 proper-lockfile
  //（本地封装已删；package.json 依赖保留仅供测试作对端持锁者，不进 bundle）
  // taiji-plugin-sdk：插件契约 SSOT（D28 方向反转）——runtime 的 plugin-types
  // 薄壳 re-export 其类型与 PermissionConstants 常量值。纯 TS 源码包（main 直指
  // src/index.ts，零 dependencies），esbuild 直接编译，同 pi-file-lock 先例
  // @zhushanwen/subagent-engine-sdk [W11/A5]：runtime 经 subagent-core 协议范围传递消费
  // SDK 原语（buildEngineChildEnv / spawnEngineChild 等），workspace TS 源码包无 dist
  // 解析范围，必须内联进 bundle（否则打包态 Cannot find module）
  // @zhushanwen/pi-rpc [U1 subagent-permanent-session-model]：pi 进程 RPC 公共层
  // （argv 构造 / LF-only 分帧 / pending 表 / 命令帧组装 / 杀链 / 出站 env 组装），
  // rpc-client 薄壳消费——同 pi-file-lock 形态（exports 直指 src 的纯 TS 源码包，
  // esbuild 直接编译无需 build 前置）
  // @zhushanwen/session-core + @zhushanwen/zcode-session-source [session-reader-shared-core
  // U10]：导入 source 薄包装消费的 canonical 模型/首行字节原语/序列化原语与 zcode 会话库
  // 读取基座（双驱动 + 四级恢复阶梯 + converter）——同 pi-file-lock 形态（exports 直指
  // src 的纯 TS 源码包，esbuild 直接编译无需 build 前置）
  // @zhushanwen/state-machine [state-machine-infrastructure M1]：声明式
  // 状态机基建（defineStateMachine 行式声明 + 纯函数转移内核），workspace TS 源码包
  // （exports 直指 src，esbuild 直接编译无需 build 前置）——同 pi-file-lock 先例。
  // 首个 runtime import 触发单元 = services/archive 归档单元声明（D6-M1）；
  // services/canvas（canvasLifecycleMachine，M5）为后续 import 点。
  noExternal: ['ws', 'semver', 'fast-glob', 'tar', 'undici', 'compare-versions', '@taiji/shared', '@taiji/quota-fetchers', '@zhushanwen/extension-protocol', '@zhushanwen/session-delivery', '@taiji/core', '@zhushanwen/subagent-core', '@zhushanwen/subagent-engine-sdk', '@zhushanwen/state-machine', '@zhushanwen/pi-ext-kit', '@zhushanwen/pi-file-lock', '@zhushanwen/pi-rpc', '@earendil-works/pi-ai', 'chokidar', '@iarna/toml', 'taiji-plugin-sdk', '@zhushanwen/session-core', '@zhushanwen/zcode-session-source'],
  // platform: 'node' 已自动处理所有 node:* 内置模块，无需手动 external
  // node-pty 是 native module（含 .node 二进制），不能打包进 JS bundle：
  // 其 JS 入口用 node-gyp-build 动态 require prebuilds/<platform>/*.node，
  // bundle 后 __dirname 变 dist/runtime，找不到 prebuilds。
  // 保持 external，靠 electron-builder asarUnpack 解包 native binary（见 electron-builder.yml）。
  external: ['node-pty', 'electron'],
  splitting: false,
  sourcemap: false,
  minify: false,
  define: {
    'process.env.TAIJI_AGENT_VERSION': JSON.stringify(pkg.version),
  },
  // 打包后验证：检查产物存在 + 体积合理（不执行模块，避免启动 runtime）
  onSuccess: async () => {
    const { existsSync, statSync, readFileSync } = await import('node:fs')
    const path = await import('node:path')

    // 验证主 bundle（与 outDir 一致：../../apps/electron/dist/runtime）
    const bundlePath = path.join('..', '..', 'apps', 'electron', 'dist', 'runtime', 'index.cjs')
    if (!existsSync(bundlePath)) {
      throw new Error(`Runtime bundle not found: ${bundlePath}`)
    }
    const BYTES_PER_KB = 1024
    const sizeKB = Math.round(statSync(bundlePath).size / BYTES_PER_KB)
    console.log(`[tsup] Runtime bundle: ${bundlePath} (${sizeKB}KB)`)
    const MIN_BUNDLE_SIZE_KB = 100
    if (sizeKB < MIN_BUNDLE_SIZE_KB) {
      throw new Error(`Runtime bundle too small (${sizeKB}KB), likely missing dependencies`)
    }

    // esbuild 前缀剥离开关（P5，2026-08-25）：CJS 输出会把字面量 import("node:sqlite")
    // 规约成裸名 import("sqlite")——Node 动态 import 裸名不走内置 fallback，zcode
    // reader①级在打包环境恒降级。reader 已改变量间接规避；此处拦截 esbuild 升级后
    // 输出形态变化导致的静默回归
    const bundleSrc = readFileSync(bundlePath, 'utf-8')
    if (/import\(["']sqlite["']\)/.test(bundleSrc)) {
      throw new Error(
        'Runtime bundle contains bare dynamic import("sqlite") — esbuild stripped the node: prefix ' +
        '(zcode reader tier1 would always fail). Fix: keep the variable-indirected dynamic import in ' +
        'packages/subagent-core/src/execution/engine/engines/zcode/reader.ts.',
      )
    }

    // 验证 Worker bootstrap（plugin-host.ts 运行时依赖）
    const bootstrapPath = path.join('..', '..', 'apps', 'electron', 'dist', 'runtime', 'plugin-bootstrap.cjs')
    if (!existsSync(bootstrapPath)) {
      throw new Error(`Plugin bootstrap not found: ${bootstrapPath}`)
    }
    const bootstrapSizeKB = Math.round(statSync(bootstrapPath).size / BYTES_PER_KB)
    console.log(`[tsup] Plugin bootstrap: ${bootstrapPath} (${bootstrapSizeKB}KB)`)

    // 验证 CLI bundle（taiji-settings）
    const cliPath = path.join('..', '..', 'apps', 'electron', 'dist', 'runtime', 'cli.cjs')
    if (!existsSync(cliPath)) {
      throw new Error(`CLI bundle not found: ${cliPath}`)
    }
    const cliSizeKB = Math.round(statSync(cliPath).size / BYTES_PER_KB)
    console.log(`[tsup] CLI bundle: ${cliPath} (${cliSizeKB}KB)`)

    console.log('[tsup] Runtime bundle validated ✓')
  },
})
