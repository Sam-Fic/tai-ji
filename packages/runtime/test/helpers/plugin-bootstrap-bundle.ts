/**
 * fork 子进程装配工厂：把 plugin-bootstrap.ts 预打包成自包含 CJS，供 fork 子进程以纯
 * node 加载（替代原 `execArgv ['--import','tsx']` + 临时 tsconfig 的 tsx 冷启动路径）。
 *
 * [HISTORICAL] 原实现生成临时 tsconfig（env.TSX_TSCONFIG_PATH）：plugin-bootstrap 的
 * 依赖链经 plugin-sdk 运行时 re-export 触发对 @zhushanwen/extension-protocol 的 CJS
 * require 解析，而该包 exports 只声明 types/import 条件（workspace 内 TS 源码直连形态）
 * → ERR_PACKAGE_PATH_NOT_EXPORTED；子进程崩溃 stderr 栈进 vitest 的
 * parseErrorStacktrace → extractSourcemapFromFile 还会触发 sourcemap artifact 事故。
 * tsx 的 resolver 让 tsconfig paths 优先于 node_modules exports 解析可绕开该问题，
 * 但每次 fork 约 0.4s tsx 冷启动（domains-bundle 5 次 tsx fork 合计 ~1.9s）。
 *
 * 现行做法：esbuild 以同一 paths 表把 plugin-bootstrap 及其 workspace TS 依赖打成
 * 自包含 CJS（非 builtin 第三方依赖一并内联），一次构建（~0.08s）供同文件全部 fork
 * 复用；fork 子进程用 `--require` 预加载重定向脚本，纯 node 加载（~0.04s/fork）。
 * 预打包解析走 esbuild + paths 表，不依赖 node_modules exports 条件，原绕行语义保持；
 * 生产中 plugin-bootstrap 亦由 tsup（esbuild）打包为 CJS 子进程入口，形态与生产一致。
 *
 * 目录 mkdtemp 自建自删（测试红线）。
 */
import { build } from 'esbuild'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 仓库 packages/ 目录（test/helpers/ → runtime/test/ → runtime/ → packages/） */
const PACKAGES_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')

/** 预打包入口：真实 plugin-bootstrap 源码（与 fork fixture 的 require 目标同源） */
const PLUGIN_BOOTSTRAP_TS = join(PACKAGES_ROOT, 'runtime', 'src', 'services', 'plugin-service', 'plugin-bootstrap.ts')

/** fixture 对源文件的 require 后缀（MF-1 fixture 用相对路径、F1-9/F1-24 用绝对路径） */
const PLUGIN_BOOTSTRAP_REQUEST_SUFFIX = '/services/plugin-service/plugin-bootstrap.ts'

export interface PrebundledPluginBootstrapFork {
  /** 预打包 CJS 入口的绝对路径 */
  entryPath: string
  /** 传给 fork 的 execArgv（预加载重定向脚本：把对 TS 源路径的 require 映射到预打包入口） */
  execArgv: string[]
  /** 删除临时目录（afterAll / 用例收尾调用） */
  dispose: () => void
}

export async function createPrebundledPluginBootstrapFork(): Promise<PrebundledPluginBootstrapFork> {
  const dir = mkdtempSync(join(tmpdir(), 'plugin-bootstrap-fork-'))
  const entryPath = join(dir, 'plugin-bootstrap.cjs')
  const preloadPath = join(dir, 'redirect-to-bundle.cjs')
  try {
    await build({
      entryPoints: [PLUGIN_BOOTSTRAP_TS],
      outfile: entryPath,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      logLevel: 'silent',
      tsconfigRaw: {
        compilerOptions: {
          // paths target 必须绝对路径：临时入口位于 os.tmpdir()，相对 target 会相对它
          // 解析而失效。映射等价于原 TSX_TSCONFIG_PATH 的 tsconfig paths 表——workspace
          // TS 源码直连，绕开 exports 缺 require 条件的 ERR_PACKAGE_PATH_NOT_EXPORTED。
          paths: {
            '@taiji/shared': [join(PACKAGES_ROOT, 'shared', 'src', 'index.ts')],
            // 子路径通配（plugin-capability-map / paths / plugin-permission-map 等）
            '@taiji/shared/*': [join(PACKAGES_ROOT, 'shared', 'src', '*.ts')],
            '@zhushanwen/extension-protocol': [join(PACKAGES_ROOT, 'extension-protocol', 'src', 'index.ts')],
            // 子路径通配（./aggregation / ./background-task / ./scheduler-store /
            // ./provider-store-paths）
            '@zhushanwen/extension-protocol/*': [join(PACKAGES_ROOT, 'extension-protocol', 'src', '*.ts')],
            // 出口文件名 ≠ 子路径名的子出口：通配 src/*.ts 脱靶，显式映射到入口文件
            '@zhushanwen/extension-protocol/contracts': [join(PACKAGES_ROOT, 'extension-protocol', 'src', 'contracts-entry.ts')],
            '@zhushanwen/extension-protocol/contracts-index': [join(PACKAGES_ROOT, 'extension-protocol', 'src', 'contracts-index-entry.ts')],
            '@zhushanwen/extension-protocol/background-task': [join(PACKAGES_ROOT, 'extension-protocol', 'src', 'background-task-entry.ts')],
            '@zhushanwen/extension-protocol/scheduler-store': [join(PACKAGES_ROOT, 'extension-protocol', 'src', 'scheduler-store-entry.ts')],
            '@zhushanwen/extension-protocol/provider-store-paths': [join(PACKAGES_ROOT, 'extension-protocol', 'src', 'provider-store-paths.ts')],
            '@zhushanwen/state-machine': [join(PACKAGES_ROOT, 'state-machine', 'src', 'index.ts')],
          },
        },
      },
    })
    writeFileSync(
      preloadPath,
      [
        "'use strict'",
        '// 把 fixture 对 plugin-bootstrap.ts 源路径的 require 重定向到预打包入口（纯 node 无 tsx hook）',
        "const Module = require('node:module')",
        `const BUNDLE = ${JSON.stringify(entryPath)}`,
        `const SUFFIX = ${JSON.stringify(PLUGIN_BOOTSTRAP_REQUEST_SUFFIX)}`,
        "const originalResolve = Module._resolveFilename",
        'Module._resolveFilename = function (request, parent, isMain, options) {',
        "  if (typeof request === 'string' && request.endsWith(SUFFIX)) return BUNDLE",
        '  return originalResolve.call(this, request, parent, isMain, options)',
        '}',
        '',
      ].join('\n'),
    )
  } catch (e) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    throw e
  }
  return {
    entryPath,
    execArgv: ['--require', preloadPath],
    dispose: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }),
  }
}
