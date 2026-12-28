import type { CompatManifest, LatestReleaseInfo, ReleaseAsset, UpdateSource } from '@taiji/shared'

import type { SourceRelease, SourceReleaseAsset } from '../net/release-sources.js'

/** manifest 单资产条目（GitCode 的 API size 缺失由 manifest 补）。 */
export type ManifestAssetInfo = {
  sha256: string
  size?: number
}

/** 解析后的 manifest：资产按名索引，compat 携带 pi 锚点；损坏仍由消费侧判定。 */
export type ParsedManifest = {
  assets: Map<string, ManifestAssetInfo>
  compat?: CompatManifest
}

// 清单发布形态（release.yml 的合并规则）：piVersion / piAssets 与 compat 平级放在顶层。
// 应用内按 CompatManifest 的可选字段读取，所以解析层把顶层锚点并入 compat，这里是唯一归一点。
// 不归一的后果实测过：只保留嵌套 compat 时 piVersion 恒为 undefined，升级侧拿不到目标
// pi 版本，pi 独立升级支与升级前预取 pi 都无从触发。
type RawManifest = {
  assets?: Record<string, { sha256?: unknown; size?: unknown }>
  compat?: CompatManifest
  piVersion?: string
  piAssets?: CompatManifest['piAssets']
}

const ASSET_PATTERNS = {
  macArm64Dmg: (name: string): boolean => name.endsWith('-mac-arm64.dmg'),
  macX64Dmg: (name: string): boolean => name.endsWith('-mac-x64.dmg'),
  winX64Exe: (name: string): boolean => name.endsWith('-setup-x64.exe'),
  linuxX64AppImage: (name: string): boolean => name.endsWith('-x86_64.AppImage'),
} as const

function extractSha256(digest?: string): string | undefined {
  if (!digest) return undefined
  const prefix = 'sha256:'
  if (digest.startsWith(prefix)) {
    const hex = digest.slice(prefix.length)
    return /^[0-9a-f]{64}$/i.test(hex) ? hex : undefined
  }
  return /^[0-9a-f]{64}$/i.test(digest) ? digest : undefined
}

function pickPlatformAsset(
  assets: readonly SourceReleaseAsset[],
  match: (name: string) => boolean,
): ReleaseAsset | undefined {
  const found = assets.find((asset) => match(asset.name))
  if (!found) return undefined
  return {
    name: found.name,
    downloadUrl: found.browser_download_url,
    size: found.size,
    sha256: extractSha256(found.digest),
  }
}

/**
 * 目标资产缺 sha256 或 release 缺 compat 时都需要拉 manifest。
 * 前者保持下载完整性兜底，后者让 GitHub 的 digest 快路径也能取得兼容性结论。
 */
export function needsManifest(
  info: Pick<LatestReleaseInfo, 'compat'>,
  targetAssets: readonly Pick<ReleaseAsset, 'sha256'>[],
): boolean {
  return info.compat === undefined || targetAssets.some((asset) => asset.sha256 === undefined)
}

/** 解析 manifest 资产，compat 携带顶层 pi 锚点；损坏仍由消费侧判定。 */
export function parseManifestAssets(bodyText: string | undefined): ParsedManifest | null {
  const manifest = JSON.parse(bodyText ?? '') as RawManifest
  const assets = manifest?.assets
  if (!assets || typeof assets !== 'object') return null
  const assetsMap = new Map<string, ManifestAssetInfo>()
  for (const [name, info] of Object.entries(assets)) {
    const sha = info?.sha256
    if (typeof sha === 'string' && /^[0-9a-f]{64}$/i.test(sha)) {
      assetsMap.set(name, {
        sha256: sha,
        size: typeof info?.size === 'number' && Number.isFinite(info.size) ? info.size : undefined,
      })
    }
  }
  if (assetsMap.size === 0) return null
  return {
    assets: assetsMap,
    compat: withPiAnchor(manifest),
  }
}

/**
 * 顶层 pi 锚点并入 compat。compat 自带锚点、或顶层没有锚点时原样返回；compat 不是对象
 * 时同样原样返回——损坏判定属于消费侧 isManifest，这里不替它下结论。
 */
function withPiAnchor(manifest: RawManifest): CompatManifest | undefined {
  const compat = manifest.compat
  if (compat === null || typeof compat !== 'object' || Array.isArray(compat)) return compat
  if (compat.piVersion !== undefined || compat.piAssets !== undefined) return compat
  if (manifest.piVersion === undefined && manifest.piAssets === undefined) return compat
  return { ...compat, piVersion: manifest.piVersion, piAssets: manifest.piAssets }
}

/** 显式字段表组装 Release 信息，禁止 spread 外部 manifest 对象。 */
export function buildLatestReleaseInfo(
  source: UpdateSource,
  release: SourceRelease,
  compat?: CompatManifest,
): LatestReleaseInfo {
  const tagName = release.tag_name
  return {
    version: tagName.startsWith('v') ? tagName.slice(1) : tagName,
    tagName,
    releaseNotes: release.body ?? '',
    publishedAt: release.published_at ?? '',
    htmlUrl: release.html_url ?? '',
    assets: {
      macArm64Dmg: pickPlatformAsset(release.assets, ASSET_PATTERNS.macArm64Dmg),
      macX64Dmg: pickPlatformAsset(release.assets, ASSET_PATTERNS.macX64Dmg),
      winX64Exe: pickPlatformAsset(release.assets, ASSET_PATTERNS.winX64Exe),
      linuxX64AppImage: pickPlatformAsset(release.assets, ASSET_PATTERNS.linuxX64AppImage),
    },
    source,
    compat,
  }
}
