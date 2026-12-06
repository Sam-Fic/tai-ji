import type { CompatManifest, LatestReleaseInfo, ReleaseAsset, UpdateSource } from '@taiji/shared'

import type { SourceRelease, SourceReleaseAsset } from './release-sources.js'

/** manifest 单资产条目（GitCode 的 API size 缺失由 manifest 补）。 */
export type ManifestAssetInfo = {
  sha256: string
  size?: number
}

/** 解析后的 manifest：资产按名索引，顶层 compat 原样保留，不在解析层裁剪或校验。 */
export type ParsedManifest = {
  assets: Map<string, ManifestAssetInfo>
  compat?: CompatManifest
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

/** 解析 manifest 资产，并原样保留顶层 compat；损坏仍由消费侧判定。 */
export function parseManifestAssets(bodyText: string | undefined): ParsedManifest | null {
  const manifest = JSON.parse(bodyText ?? '') as {
    assets?: Record<string, { sha256?: unknown; size?: unknown }>
    compat?: CompatManifest
  }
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
    compat: manifest.compat,
  }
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
