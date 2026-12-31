/** pi 平台分发的唯一矩阵与版本锚点；平台包版本必须逐字等于 pi 上游版本。
 *  运行时（app 主进程 / runtime / 引导链）判定装机与引导一律只读本常量，不读 ambient PI_VERSION env；
 *  env 覆盖仅限 pi-dist 构建脚本作用域（argv/env 形态），否则双锚点各查各版本，装机缺失 fail-visible 失效。 */
export const PI_VERSION = '1.12.0'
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

/** staged 扩展 scope 根的注入 env 键（Pi-Bolt AOT bundled 扩展的资源路径 fallback）。
 *  契约两端：runtime 侧唯一写入点 = process-manager 的 spawn 注入链（值 = staged
 *  extensions scope 根绝对路径）；扩展侧镜像同一字面量（extensions 包不 import
 *  @taiji/shared，改键名须同步镜像处）。 */
export const TAIJI_EXTENSIONS_ROOT_ENV = 'TAIJI_EXTENSIONS_ROOT'

export type PiAssetAnchor = {
  integrity: string
  tarball: string
}

export type PiAssets = Record<string, PiAssetAnchor>

/** registry 元数据双形态解析：npmjs 版本端点（/pkg/<version>）返回版本文档——顶层直接带
 *  dist、无 versions 键（2026-12 实测口径）；镜像同步窗口内同一端点也可能返回滞留的整包
 *  元数据（versions[version].dist）。CI 锚解析与运行时装机共用本函数，dist 字段残缺或
 *  metadata 非 object 返回 undefined，交调用方按各自语义裁决（CI 重试 / 运行时 fail-visible）。
 *  本文件被 node 以类型擦除方式直接 import，只含可擦除 TS 语法。 */
export function extractPiDist(metadata: unknown, version: string): PiAssetAnchor | undefined {
  if (metadata === null || typeof metadata !== 'object') return undefined
  const shape = metadata as { versions?: Record<string, { dist?: unknown }>; dist?: unknown }
  const dist = shape.versions?.[version]?.dist ?? shape.dist
  if (dist === null || typeof dist !== 'object') return undefined
  const { integrity, tarball } = dist as { integrity?: unknown; tarball?: unknown }
  if (typeof integrity !== 'string' || typeof tarball !== 'string') return undefined
  return { integrity, tarball }
}
