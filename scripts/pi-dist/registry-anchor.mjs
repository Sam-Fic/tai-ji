#!/usr/bin/env node
/** 查询六平台 registry 元数据，产出 manifest 的 piVersion/piAssets 锚。 */
import { writeFileSync } from 'node:fs'
import { PI_VERSION, PI_PLATFORM_MATRIX, piPackageName } from '../../packages/shared/src/pi-distribution.ts'
const version = process.argv[2] ?? PI_VERSION
const registry = (process.argv[3] ?? 'https://registry.npmmirror.com').replace(/\/$/, '')
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('exact-version-required')
const piAssets = {}
for (const [platform, arch] of PI_PLATFORM_MATRIX) {
  const key = `${platform}-${arch}`
  const response = await fetch(`${registry}/${piPackageName(platform, arch)}/${version}`, { signal: AbortSignal.timeout(30_000) })
  if (!response.ok) throw new Error(`pi-registry-unavailable:${key}:${response.status}`)
  const metadata = await response.json()
  const dist = metadata.versions?.[version]?.dist
  if (typeof dist?.integrity !== 'string' || typeof dist?.tarball !== 'string') throw new Error(`pi-registry-invalid:${key}`)
  piAssets[key] = { integrity: dist.integrity, tarball: dist.tarball }
}
writeFileSync(process.argv[4] ?? '.run/pi-dist/pi-assets.json', JSON.stringify({ piVersion: version, piAssets }, null, 2) + '\n')
console.log(`pi-anchor:${version}:${Object.keys(piAssets).length}`)
