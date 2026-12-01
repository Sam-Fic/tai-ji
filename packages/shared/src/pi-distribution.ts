/** pi 平台分发的唯一矩阵与版本锚点；平台包版本必须逐字等于 pi 上游版本。 */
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
