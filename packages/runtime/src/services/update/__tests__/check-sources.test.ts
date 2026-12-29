import { describe, expect, it } from 'vitest'
import { ReleaseFetchError, normalizeSourceRelease } from '../net/release-sources.js'
import { getLastProbeOutcome, resetSourceOrderCacheForTest, resolveSourceOrder } from '../net/source-resolver.js'
import { validateRelease } from '../net/validate-release.js'

const githubAssetUrl = 'https://github.com/octo/tai-ji/releases/download/v0.14.0/manifest.json'

function githubRaw() {
  return {
    tag_name: 'v0.14.0',
    published_at: '2026-12-28T00:00:00Z',
    html_url: 'https://github.com/octo/tai-ji/releases/tag/v0.14.0',
    prerelease: false,
    draft: false,
    assets: [{ name: 'manifest.json', browser_download_url: githubAssetUrl, size: 128, digest: 'sha256:' + 'a'.repeat(64) }],
  }
}

describe('update check sources（net 层纯逻辑）', () => {
  it('normalizeSourceRelease github：字段直取归一化', () => {
    const release = normalizeSourceRelease('github', githubRaw())
    expect(release.tag_name).toBe('v0.14.0')
    expect(release.published_at).toBe('2026-12-28T00:00:00Z')
    expect(release.html_url).toBe('https://github.com/octo/tai-ji/releases/tag/v0.14.0')
    expect(release.prerelease).toBe(false)
    expect(release.assets).toHaveLength(1)
    expect(release.assets[0]).toMatchObject({ name: 'manifest.json', browser_download_url: githubAssetUrl, size: 128 })
  })

  it('normalizeSourceRelease gitcode：html_url 拼页链接、published_at 恒空、别名族兜底', () => {
    const release = normalizeSourceRelease('gitcode', {
      tag_name: 'v0.14.0',
      prerelease: 'false',
      draft: null,
      attach_files: [{ file_name: 'manifest.json', path: githubAssetUrl, size: '128' }],
    })
    expect(release.html_url).toBe('https://gitcode.com/qq_18433817/tai-ji/releases/v0.14.0')
    expect(release.published_at).toBe('')
    expect(release.draft).toBeUndefined()
    expect(release.prerelease).toBe(false)
    expect(release.assets[0]).toMatchObject({ name: 'manifest.json', browser_download_url: githubAssetUrl, size: 128 })
  })

  it('normalizeSourceRelease 形状检查：非对象/缺 tag_name/资产容器非数组逐项拒绝', () => {
    expect(() => normalizeSourceRelease('github', 'nope')).toThrow(ReleaseFetchError)
    expect(() => normalizeSourceRelease('github', { assets: [] })).toThrow(ReleaseFetchError)
    expect(() => normalizeSourceRelease('github', { tag_name: 'v0.14.0', assets: 'bad' })).toThrow(ReleaseFetchError)
  })

  it('normalizeSourceAsset 丢弃缺 name 或缺 url 的条目', () => {
    const release = normalizeSourceRelease('github', {
      tag_name: 'v0.14.0',
      assets: [{ browser_download_url: githubAssetUrl }, { name: 'no-url.txt' }, { name: 'ok.bin', browser_download_url: githubAssetUrl }],
    })
    expect(release.assets).toHaveLength(1)
    expect(release.assets[0].name).toBe('ok.bin')
  })

  it('resolveSourceOrder 显式偏好直出序且不落探测记录（零网络）', async () => {
    resetSourceOrderCacheForTest()
    await expect(resolveSourceOrder('github')).resolves.toEqual(['github', 'gitcode'])
    await expect(resolveSourceOrder('gitcode')).resolves.toEqual(['gitcode', 'github'])
    expect(getLastProbeOutcome()).toBeNull()
    resetSourceOrderCacheForTest()
  })

  it('validateRelease 合法 release 通过（单平台资产合法）', () => {
    const release = {
      version: '0.14.0',
      tagName: 'v0.14.0',
      releaseNotes: '',
      publishedAt: '2026-12-28T00:00:00Z',
      htmlUrl: 'https://github.com/octo/tai-ji/releases/tag/v0.14.0',
      assets: {
        macArm64Dmg: { name: 'TaiJi-mac-arm64.dmg', downloadUrl: 'https://github.com/octo/tai-ji/releases/download/v0.14.0/TaiJi-mac-arm64.dmg', sha256: 'a'.repeat(64) },
      },
    }
    expect(() => validateRelease(release)).not.toThrow()
  })

  it('validateRelease 逐字段拒绝：坏版本/路径遍历名/非 https/白名单外域/坏 sha256', () => {
    const base = {
      version: '0.14.0',
      tagName: 'v0.14.0',
      releaseNotes: '',
      publishedAt: '',
      htmlUrl: '',
      assets: {},
    }
    expect(() => validateRelease({ ...base, version: '0.14.0; rm -rf' })).toThrow()
    expect(() =>
      validateRelease({
        ...base,
        assets: { macArm64Dmg: { name: '../evil.dmg', downloadUrl: 'https://github.com/octo/x.dmg' } },
      }),
    ).toThrow()
    expect(() =>
      validateRelease({
        ...base,
        assets: { macArm64Dmg: { name: 'x.dmg', downloadUrl: 'http://github.com/octo/x.dmg' } },
      }),
    ).toThrow()
    expect(() =>
      validateRelease({
        ...base,
        assets: { macArm64Dmg: { name: 'x.dmg', downloadUrl: 'https://evil.example.com/x.dmg' } },
      }),
    ).toThrow()
    expect(() =>
      validateRelease({
        ...base,
        assets: { macArm64Dmg: { name: 'x.dmg', downloadUrl: 'https://github.com/octo/x.dmg', sha256: 'zz' } },
      }),
    ).toThrow()
  })
})
