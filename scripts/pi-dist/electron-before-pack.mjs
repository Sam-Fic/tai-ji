#!/usr/bin/env node
/** electron-builder beforePack：在线预下载随包携带，失败/离线留给首启引导。 */
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
// electron-builder 26.x 的 PackContext 无 projectDir 顶层键，仓库根经 packager 取；
// PackContext.arch 是 builder-util Arch 数字枚举（arm64=3），须反向映射回字符串名。
import { Arch } from 'builder-util'
import { PI_VERSION } from '../../packages/shared/src/pi-distribution.ts'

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
    const arch = Arch[context.arch]
    if (!platform || !['arm64', 'x64'].includes(arch)) throw new Error('pi-installer-platform-unsupported')
    const version = options.version ?? PI_VERSION
    if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('pi-version-invalid')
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
