#!/usr/bin/env node
/** 从上游 release 重建六平台 npm 包；SRI/内容校验先行，publish 必须显式指定。 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { PI_PLATFORM_MATRIX, PI_VERSION, piBinaryName, piPackageName } from '../../packages/shared/src/pi-distribution.ts'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const args = process.argv.slice(2)
const mode = args[0] ?? 'verify'
if (!['verify', 'build', 'publish', 'dry-run'].includes(mode)) throw new Error('usage: pi-dist.mjs <verify|build|publish|dry-run> [version]')
// 上游 Pi 版本（下载 release 资产/校验 SHA256SUMS）与平台包版本（npm package.json version）
// 解耦：平台包按 Taiji app 版本发布（bundled 每次 release 重建）；未传 PACKAGE_VERSION 时
// 两者同值，保持 pi-dist-publish.yml 旧的手工按 Pi 版本发布语义。
const upstreamVersion = process.env.PI_VERSION ?? args[1] ?? PI_VERSION
const version = args[1] ?? process.env.PACKAGE_VERSION ?? upstreamVersion
const VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
if (!version || !VERSION_RE.test(version)) throw new Error('exact package version required')
if (!upstreamVersion || !/^\d+\.\d+\.\d+$/.test(upstreamVersion)) throw new Error('exact pi version required')
const out = join(ROOT, '.run', 'pi-dist', version)
mkdirSync(out, { recursive: true })
const base = `https://github.com/earendil-works/pi/releases/download/v${upstreamVersion}`
const platformFilter = (process.env.PI_DIST_PLATFORMS ?? '').split(',').map((s) => s.trim()).filter(Boolean)
async function download(url, file) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) })
  if (!response.ok) throw new Error(`download-failed:${url}:${response.status}`)
  await pipeline(Readable.fromWeb(response.body), createWriteStream(file))
}
const sumsFile = join(out, 'SHA256SUMS')
if (!existsSync(sumsFile)) await download(`${base}/SHA256SUMS`, sumsFile)
const sums = new Map(readFileSync(sumsFile, 'utf8').trim().split('\n').map((line) => {
  const match = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line.trim())
  if (!match) throw new Error(`invalid SHA256SUMS line:${line}`)
  return [match[2], match[1]]
}))
function verifySha(file, expected) {
  const actual = createHash('sha256').update(readFileSync(file)).digest('hex')
  if (actual !== expected) throw new Error(`upstream-sha256-mismatch:${file}`)
}
function upstreamAsset(platform, arch) {
  return platform === 'win32' ? `pi-windows-${arch}.zip` : `pi-${platform}-${arch}.tar.gz`
}
async function extract(asset, destination) {
  mkdirSync(destination, { recursive: true })
  if (asset.endsWith('.zip')) {
    execFileSync('unzip', ['-q', asset, '-d', destination])
    const nested = join(destination, 'pi')
    if (existsSync(nested)) {
      for (const entry of readdirSync(nested)) renameSync(join(nested, entry), join(destination, entry))
      rmSync(nested, { recursive: true })
    }
    return
  }
  // 显式成员清单 + 前缀剥离：不依赖递归解压后的 flatten 改名（runner GNU tar 对
  // 某些目录条目曾出现解压集缺成员的确定性分歧，具名提取绕开该行为差异）
  execFileSync('tar', ['xzf', asset, '-C', destination, '--strip-components=1',
    'pi/pi', 'pi/assets', 'pi/theme', 'pi/export-html', 'pi/package.json', 'pi/photon_rs_bg.wasm'])
}
for (const [platform, arch] of PI_PLATFORM_MATRIX) {
  if (platformFilter.length > 0 && !platformFilter.includes(`${platform}-${arch}`)) continue
  const assetName = upstreamAsset(platform, arch)
  const asset = join(out, assetName)
  const expected = sums.get(assetName)
  if (!expected) throw new Error(`SHA256SUMS-missing:${assetName}`)
  if (!existsSync(asset)) await download(`${base}/${assetName}`, asset)
  verifySha(asset, expected)
  const work = join(out, `work-${platform}-${arch}`)
  const pkg = join(work, 'package')
  rmSync(work, { recursive: true, force: true })
  mkdirSync(join(pkg, 'bin'), { recursive: true })
  const extracted = join(work, 'upstream')
  extract(asset, extracted)
  const sourceBinary = join(extracted, platform === 'win32' ? 'pi.exe' : 'pi')
  const binary = join(pkg, 'bin', piBinaryName(platform, arch))
  renameSync(sourceBinary, binary)
  chmodSync(binary, 0o755)
  for (const resource of ['assets', 'theme', 'export-html', 'package.json', 'photon_rs_bg.wasm']) {
    if (!existsSync(join(extracted, resource))) {
      // 诊断：缺资源时把实际解压清单 + 归档内条目打进错误（bsdtar/GNU tar 分歧定位）
      const listing = readdirSync(extracted).join(',')
      let archiveTheme = ''
      try { archiveTheme = execFileSync('tar', ['tzf', asset]).toString().split('\n').filter((l) => l.includes(resource)).slice(0, 5).join(' | ') } catch { archiveTheme = '(tzf failed)' }
      throw new Error(`upstream-resource-missing:${resource} | extracted=[${listing}] | archive[${resource}]=${archiveTheme || '(none)'}`)
    }
    renameSync(join(extracted, resource), join(pkg, resource))
  }
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({
    name: piPackageName(platform, arch), version, description: `pi Bun binary for ${platform}-${arch}`,
    license: 'MIT', os: [platform], cpu: [arch], files: ['bin', 'assets', 'theme', 'export-html', 'package.json', 'photon_rs_bg.wasm'],
  }, null, 2) + '\n')
  const tarball = join(out, `pi-binary-${platform}-${arch}-${version}.tgz`)
  execFileSync('tar', ['czf', tarball, '-C', work, 'package'])
  const integrity = `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}`
  console.log(`${piPackageName(platform, arch)} ${version} ${integrity}`)
  if (mode === 'dry-run') execFileSync('npm', ['publish', tarball, '--dry-run', '--ignore-scripts'], { cwd: ROOT, stdio: 'inherit' })
  // 不带 --provenance：重打包的是上游官方产物，包内容的溯源在 SHA256SUMS verify 段已闭环；
  // workflow_dispatch 场景的 sigstore bundle 曾被 registry E422 拒收（2026-12-06 实测）
  if (mode === 'publish') execFileSync('npm', ['publish', tarball, '--access', 'public'], { cwd: ROOT, stdio: 'inherit' })
}
