import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ensurePiRuntime } from '../../../apps/electron/main/update/pi-runtime-cache.ts'
import { temp, makeTarball, serve, metadata } from './pi-dist-lib.mjs'

const mode = process.argv[2]
const dataDir = temp()
let server
try {
  if (mode === 'hit') {
    const { tarball, data } = makeTarball(dataDir)
    server = await serve((req, res) => {
      if (req.url === '/fixture.tgz') return res.end(data)
      res.setHeader('content-type', 'application/json')
      res.end(metadata(data, server.base))
    })
    await ensurePiRuntime({ dataDir, version: '1.0.0', platform: 'darwin', arch: 'arm64', order: ['npmjs'], registryBases: { npmjs: server.base }, fetchImpl: globalThis.fetch, proxyUrl: '' })
    const before = server.requests.length
    const result = await ensurePiRuntime({ dataDir, version: '1.0.0', platform: 'darwin', arch: 'arm64', order: ['npmjs'], registryBases: { npmjs: server.base }, fetchImpl: globalThis.fetch, proxyUrl: '' })
    assert.equal(server.requests.length, before)
    assert.ok(existsSync(result.executable))
    console.log('skip=1\nnetwork-requests=0\nresolved-runtime-cache=1')
  } else {
    const old = makeTarball(dataDir)
    const upgrade = makeTarball(dataDir, '1.1.0')
    server = await serve((req, res) => {
      if (req.url === '/old.json') return res.end(metadata(old.data, server.base))
      if (req.url === '/new.json') return res.end(metadata(upgrade.data, server.base))
      if (req.url === '/fixture.tgz') return res.end(old.data)
      res.setHeader('content-type', 'application/json')
      res.end(metadata(old.data, server.base))
    })
    const options = { dataDir, platform: 'darwin', arch: 'arm64', order: ['npmjs'], registryBases: { npmjs: server.base }, fetchImpl: globalThis.fetch, proxyUrl: '' }
    await ensurePiRuntime({ ...options, version: '1.0.0' })
    const oldDir = join(dataDir, 'runtime-cache', 'pi-1.0.0')
    const snapshot = readdirSync(oldDir)
    const oldBytes = readFileSync(join(oldDir, '.pi-package.tgz'))
    // 为 1.1.0 提供包含该版本的元数据。
    const originalServe = server
    await originalServe.close()
    server = await serve((req, res) => {
      if (req.url?.endsWith('/1.1.0')) return res.end(JSON.stringify({ versions: { '1.1.0': { dist: { integrity: JSON.parse(metadata(upgrade.data, server.base)).versions['1.0.0'].dist.integrity, tarball: `${server.base}/upgrade.tgz` } } } }))
      if (req.url === '/upgrade.tgz') { res.setHeader('content-type', 'application/octet-stream'); return res.end(upgrade.data) }
      if (req.url === '/fixture.tgz') return res.end(old.data)
      res.end(metadata(old.data, server.base))
    })
    if (mode === 'upgrade') {
      const result = await ensurePiRuntime({ ...options, version: '1.1.0', registryBases: { npmjs: server.base } })
      assert.ok(result.downloaded)
      assert.deepEqual(readdirSync(oldDir), snapshot)
      assert.deepEqual(readFileSync(join(oldDir, '.pi-package.tgz')), oldBytes)
      console.log('downloaded=1\nold-dir-preserved=1\nold-dir-unchanged=1')
    } else {
      await server.close()
      server = await serve((req, res) => {
        if (req.url?.endsWith('/1.1.0')) return res.end(JSON.stringify({ versions: { '1.1.0': { dist: { integrity: metadata(old.data, server.base) && requireIntegrity(old), tarball: `${server.base}/bad.tgz` } } } }))
        res.end(upgrade.data)
      })
      await assert.rejects(() => ensurePiRuntime({ ...options, version: '1.1.0', registryBases: { npmjs: server.base } }), /integrity-mismatch/)
      assert.ok(!existsSync(join(dataDir, 'runtime-cache', 'pi-1.1.0')))
      assert.equal(readdirSync(join(dataDir, 'runtime-cache')).filter((name) => name.includes('tmp')).length, 0)
      console.log('integrity-mismatch\nruntime-cache-clean=1')
      process.exitCode = 1
    }
  }
} finally {
  await server?.close()
  rmSync(dataDir, { recursive: true, force: true })
}
function requireIntegrity(old) {
  return JSON.parse(metadata(old.data, 'http://x')).versions['1.0.0'].dist.integrity
}
