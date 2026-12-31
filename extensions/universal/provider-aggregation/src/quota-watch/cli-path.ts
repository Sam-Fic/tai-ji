/**
 * 守望 CLI 产物路径解析（双形态探测，bash-tool resolveFgWrapScriptPath 先例）：
 *  - bundle 形态（staged 打包内置）：产物与 index.js 同目录，`./quota-watch-cli.js`。
 *  - 源码形态（dev jiti 加载 src/）：产物只在 staged 树，从源码文件位置向上找仓库根
 *    （含 scripts/bundle-extensions.mjs 的目录），再落 `apps/electron/resources/
 *    extensions/@zhushanwen/pi-provider-aggregation/`。仓库根定位是运行时推导
 *    （import.meta.url 锚定），不持有本机绝对路径。
 *
 * 两形态都缺失 → null（入口回执「守望 CLI 未构建」，零进程启动——api.md 回执表）。
 * staged 产物目录整体不入 git（禁改路径清单），产物由 bundle 脚本生成。
 */

import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { extensionPackageDirFromEnv } from '@zhushanwen/pi-ext-guards'

import { QUOTA_WATCH_CLI_FILENAME } from './quota-watch-constants.ts'

/** staged 包目录在仓库内的相对段（bundle-extensions.mjs STAGED_ROOT 同字面量）。 */
const STAGED_PKG_RELATIVE_SEGMENTS = ['apps', 'electron', 'resources', 'extensions', '@zhushanwen', 'pi-provider-aggregation']

/** 从源码位置向上找仓库根（判定锚 = scripts/bundle-extensions.mjs 在场；找不到 = null）。 */
function findRepoRootFrom(startDir: string): string | null {
  let dir = startDir
  for (;;) {
    if (existsSync(join(dir, 'scripts', 'bundle-extensions.mjs'))) return dir
    const parent = dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

/**
 * 守望 CLI 缺席时的环境形态：'repo' = 运行在仓库内（dev 源码 / staged bundle），
 * 仓库根构建指引可执行；'standalone' = npm 独立安装形态，仓库根不存在，恢复指引
 * 「node scripts/bundle-extensions.mjs」对该形态不可执行（需 taiji 打包版 / 宿主内建环境）。
 *
 * @param moduleUrl 调用方模块自身 URL（import.meta.url）
 */
export function quotaWatchCliEnvironmentForm(moduleUrl: string): 'repo' | 'standalone' {
  const sourceDir = dirname(fileURLToPath(moduleUrl))
  return findRepoRootFrom(sourceDir) === null ? 'standalone' : 'repo'
}

/**
 * 解析守望 CLI 产物绝对路径；缺失返回 null（调用方回执恢复指引）。
 *
 * @param moduleUrl 调用方模块自身 URL（import.meta.url——bundle 与源码两形态的定位锚）
 */
export function resolveQuotaWatchCliPath(moduleUrl: string): string | null {
  // env 资源根（Pi-Bolt AOT 烘焙路径 → 运行时资源根 override）：staged scope 根下
  // 本包产物文件在场才命中；缺失回退下方双形态探测，语义不变。
  const envPkgDir = extensionPackageDirFromEnv('pi-provider-aggregation')
  if (envPkgDir !== undefined) {
    const envForm = join(envPkgDir, QUOTA_WATCH_CLI_FILENAME)
    if (existsSync(envForm)) return envForm
  }
  const bundleForm = fileURLToPath(new URL(`./${QUOTA_WATCH_CLI_FILENAME}`, moduleUrl))
  if (existsSync(bundleForm)) return bundleForm
  const sourceDir = dirname(fileURLToPath(moduleUrl))
  const repoRoot = findRepoRootFrom(sourceDir)
  if (repoRoot === null) return null
  const stagedForm = join(repoRoot, ...STAGED_PKG_RELATIVE_SEGMENTS, QUOTA_WATCH_CLI_FILENAME)
  return existsSync(stagedForm) ? stagedForm : null
}
