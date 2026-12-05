/** pi 平台分发的唯一矩阵与版本锚点；平台包版本必须逐字等于 pi 上游版本。
 *  运行时（app 主进程 / runtime / 引导链）判定装机与引导一律只读本常量，不读 ambient PI_VERSION env；
 *  env 覆盖仅限 pi-dist 构建脚本作用域（argv/env 形态），否则双锚点各查各版本，装机缺失 fail-visible 失效。 */
export const PI_VERSION = '1.0.0'
export type PiPlatform = 'darwin' | 'win32' | 'linux'
export type PiArch = 'arm64' | 'x64'
export const PI_PLATFORM_MATRIX = [
  ['darwin', 'arm64'],
  ['darwin', 'x64'],
  ['win32', 'arm64'],
  ['win32', 'x64'],
  ['linux', 'arm64'],
  ['linux', 'x64'],
] as const satisfies readonly (readonly [PiPlatform, PiArch])[]

export function piBinaryName(platform: PiPlatform, arch: PiArch): string {
  return platform === 'win32' ? `pi-windows-${arch}.exe` : `pi-${platform}-${arch}`
}

export function piPackageName(platform: PiPlatform, arch: PiArch): string {
  return `@zhushanwen/pi-binary-${platform}-${arch}`
}

export type PiAssetAnchor = {
  integrity: string
  tarball: string
}

export type PiAssets = Record<string, PiAssetAnchor>
