#!/usr/bin/env node
/** electron-builder beforePack：在线预下载随包携带，失败/离线留给首启引导。 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// electron-builder 26.x 的 PackContext 无 projectDir 顶层键，仓库根经 packager 取；
// PackContext.arch 是 builder-util Arch 数字枚举，须反向映射回字符串名。
import { PI_VERSION } from '../../packages/shared/src/pi-distribution.ts'

// builder-util 是 electron-builder 的传递依赖（未被任何 package.json 声明，仅经 hoisted
// node_modules 掩蔽），枚举映射落本表摆脱 import——builder-util/out/arch.js 26.x：
// ia32=0 x64=1 armv7l=2 arm64=3 universal=4；升级 electron-builder 时同步核对枚举值漂移。
// 未知枚举值映射为 undefined，经下方平台白名单检查抛 pi-installer-platform-unsupported。
const ARCH_NAME_BY_ID = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' }

function writeStatus(output, status) {
  mkdirSync(output, { recursive: true })
  const tmp = join(output, 'status.json.tmp')
  writeFileSync(tmp, JSON.stringify(status) + '\n', { mode: 0o600 })
  renameSync(tmp, join(output, 'status.json'))
}

async function predownloadToStaging(dataDir, version, platform, arch) {
  const { register } = await import('tsx/esm/api')
  const unregister = register()
  try {
    const { ensurePiRuntime } = await import('../../apps/electron/main/update/pi-runtime-cache.ts')
    return await ensurePiRuntime({ dataDir, version, platform, arch })
  } finally {
    await unregister()
  }
}

export async function preparePiInstaller(context, options = {}) {
  const output = options.output ?? join(context.packager.projectDir, 'resources', 'pi-installer')
  rmSync(output, { recursive: true, force: true })
  if (process.env.TAIJI_PI_PREDOWNLOAD !== '1') {
    writeStatus(output, { state: 'not-bundled' })
    return { state: 'not-bundled' }
  }

  let dataDir
  try {
    const platform = { darwin: 'darwin', mac: 'darwin', win: 'win32', win32: 'win32', linux: 'linux' }[context.electronPlatformName]
    const arch = ARCH_NAME_BY_ID[context.arch]
    if (!platform || !['arm64', 'x64'].includes(arch)) throw new Error('pi-installer-platform-unsupported')
    // 平台包版本 = Taiji app 版本（Pi-Bolt bundled 每次 release 重建）；旧调用无 app 版本时回退 PI_VERSION。
    let appVersion = options.version
    if (!appVersion) {
      const pkgPath = join(context.packager.projectDir, 'package.json')
      if (existsSync(pkgPath)) {
        try { appVersion = JSON.parse(readFileSync(pkgPath, 'utf8')).version } catch { appVersion = undefined }
      }
    }
    const version = appVersion ?? PI_VERSION
    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error('pi-version-invalid')
    dataDir = mkdtempSync(join(tmpdir(), 'pi-before-pack-'))
    const install = options.install ?? ((args) => predownloadToStaging(dataDir, args.version, args.platform, args.arch))
    const installed = await install({ dataDir, version, platform, arch })
    if (installed.version !== version) throw new Error('pi-installer-version-mismatch')
    const staging = join(output, 'tmp')
    mkdirSync(staging, { recursive: true })
    cpSync(installed.path, staging, { recursive: true })
    renameSync(staging, join(output, `pi-${version}`))
    writeStatus(output, { state: 'ready', version })
    return { state: 'ready', version }
  } catch (error) {
    rmSync(join(output, 'tmp'), { recursive: true, force: true })
    const reason = error instanceof Error ? error.message : String(error)
    writeStatus(output, { state: 'pending', reason })
    return { state: 'pending', reason }
  } finally {
    if (dataDir) rmSync(dataDir, { recursive: true, force: true })
  }
}

export default async function beforePack(context) {
  return preparePiInstaller(context)
}
