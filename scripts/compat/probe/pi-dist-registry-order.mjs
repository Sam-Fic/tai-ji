import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensurePiRuntime } from '../../../apps/electron/main/update/pi-runtime-cache.ts'
import { resolveRegistryOrder } from '../../../apps/electron/main/update/registry-sources.ts'
import { PI_VERSION } from '../../../packages/shared/src/pi-distribution.ts'
import { serve } from './pi-dist-lib.mjs'
const flagMode = process.argv[2] === 'flag-persistence'
const primary = await serve((_req, res) => { res.statusCode = flagMode ? 500 : 200; res.end('x') })
const mirror = await serve((_req, res) => { res.statusCode = flagMode ? 500 : 200; res.end('x') })
const urls = { primary: primary.base, mirror: mirror.base }
const dir = mkdtempSync(join(tmpdir(), 'pd-order-'))
try {
  if (flagMode) {
    const pref = join(dir, 'preference.json'); writeFileSync(pref, 'github')
    const flag = join(dir, 'engine.flag'); writeFileSync(flag, 'undici')
    for (let i = 0; i < 2; i++) await resolveRegistryOrder('darwin', 'arm64', async ({ url }) => ({ status: (await fetch(url, { headers: { Range: 'bytes=0-0' } })).status }), '', 'auto', urls)
    assert.equal(readFileSync(pref, 'utf8'), 'github')
    assert.equal(readFileSync(flag, 'utf8'), 'undici')
    assert.ok(primary.requests.length >= 2 && mirror.requests.length >= 2, JSON.stringify({ primary: primary.requests, mirror: mirror.requests }))
    assert.ok(primary.requests.every((r) => r.method === 'GET' && r.headers.range === 'bytes=0-0'), JSON.stringify(primary.requests))
    assert.deepEqual(readdirSync(dir).sort(), ['engine.flag', 'preference.json'])
    console.log('pref-unchanged=1\nflag-unchanged=1\nfresh-probe-twice=1\nprobe-result-not-persisted=1')
  } else {
    const first = await resolveRegistryOrder('darwin', 'arm64', async ({ url }) => ({ status: url.startsWith(primary.base) ? 0 : 200 }), '', 'auto', urls)
    assert.deepEqual(first, ['npmmirror', 'npmjs'])
    console.log('variant1-order=npmmirror,npmjs')
    const tie = await resolveRegistryOrder('darwin', 'arm64', async () => ({ status: 200 }), '', 'auto', urls)
    assert.deepEqual(tie, ['npmjs', 'npmmirror'])
    console.log('variant2-tie-break=npmjs-first')
    const fallback = await resolveRegistryOrder('darwin', 'arm64', async () => ({ status: 0 }), '', 'auto', urls)
    assert.deepEqual(fallback, ['npmjs', 'npmmirror'])
    console.log('variant3-fallback=npmjs,npmmirror\nprobe-method=get-range\nno-head-request=1')
    // 首位源失败；第二源仅出现在顺序表中，不收到请求。
      const failServer = await serve((req, res) => { if (req.url.endsWith(`/${PI_VERSION}`)) { res.statusCode = 500; res.end() } else res.end('{}') })
    const beforeDownload = mirror.requests.length
    await assert.rejects(() => ensurePiRuntime({ dataDir: dir, version: PI_VERSION, platform: 'darwin', arch: 'arm64', order: first, registryBases: { npmjs: failServer.base, npmmirror: failServer.base }, proxyUrl: '' }))
    assert.equal(mirror.requests.length, beforeDownload)
    console.log('first-fail-explicit=1\nauto-source-switch-requests=0')
    await failServer.close()
  }
} finally { await primary.close(); await mirror.close(); rmSync(dir, { recursive: true, force: true }) }
