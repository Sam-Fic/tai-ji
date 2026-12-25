/**
 * 探针构建层：vite 建 holder 生产 bundle + esbuild（electron shim）打包生产 TS 模块。
 * 形态复用设计期探针（run/probe-smoke-20261219.txt）：真实 holder bundle = vite 构建
 * 产物 dist/pi-holder/index.cjs；生产模块实例化 = esbuild bundle 为 esm、electron 经
 * onResolve 插件替换为 shim（真机 case 无法裸 import .ts——.js 说明符不映射 .ts）。
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../../..')
export const ELECTRON_APP_DIR = join(REPO, 'apps/electron')
export const HOLDER_BUNDLE = join(ELECTRON_APP_DIR, 'dist/pi-holder/index.cjs')

export function electronBinary() {
  return join(REPO, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
}

/** 构建 holder 生产 bundle（资源键 holder-bundle：同键 case 串行由验收编排保证）。 */
export function buildHolderBundle() {
  const viteBin = join(REPO, 'node_modules/vite/bin/vite.js')
  if (!existsSync(viteBin)) throw new Error(`vite not found at ${viteBin}（恢复动作：cd <worktree> && pnpm install）`)
  const result = spawnSync(process.execPath, [viteBin, 'build', '--config', 'vite.config.holder.ts'], {
    cwd: ELECTRON_APP_DIR, encoding: 'utf8', timeout: 120_000,
  })
  if (result.status !== 0 || !existsSync(HOLDER_BUNDLE)) {
    throw new Error(`holder bundle build failed (exit ${result.status}):\n${result.stdout}\n${result.stderr}`)
  }
  return HOLDER_BUNDLE
}

const ELECTRON_SHIM = `
const app = {
  isPackaged: true,
  getVersion: () => process.env.TAIJI_PROBE_APP_VERSION ?? '0.0.0-probe',
  getAppPath: () => process.env.TAIJI_AGENT_DATA_DIR ?? process.cwd(),
}
export { app }
export default app
`

/**
 * 以 esbuild 打包生产 TS 模块为单文件 esm（bundle、platform=node、electron → shim），
 * 返回产物绝对路径。esbuild 为 vite 传递依赖（根 node_modules 提升，fact-check R5）：
 * 单点引入、缺失时报可操作错误。
 */
export async function packModule(entryPath, { outfile, platform = 'node', external = [] } = {}) {
  let esbuild
  try {
    esbuild = await import('esbuild')
  } catch {
    throw new Error('esbuild not importable（恢复动作：确认 node_modules/esbuild 在位——pnpm install）')
  }
  const electronShimPlugin = {
    name: 'probe-electron-shim',
    setup(build) {
      build.onResolve({ filter: /^electron$/ }, (args) => ({ path: args.path, namespace: 'probe-electron-shim' }))
      build.onLoad({ filter: /.*/, namespace: 'probe-electron-shim' }, () => ({ contents: ELECTRON_SHIM, loader: 'js' }))
    },
  }
  const out = outfile ?? entryPath.replace(/\.ts$/, '.probe-built.mjs')
  await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    format: 'esm',
    platform,
    target: 'node24',
    outfile: out,
    plugins: [electronShimPlugin],
    external,
    logLevel: 'silent',
  })
  if (!existsSync(out)) throw new Error(`esbuild produced no output for ${entryPath}`)
  return out
}
