import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { serve } from './pi-dist-lib.mjs'
import { predownloadPi, readPiGuidance } from '../../../apps/electron/main/update/pi-guidance.ts'
const root = resolve(process.cwd())
const dir = mkdtempSync(join(tmpdir(), 'pd-first-'))
const server = await serve((_req, res) => { res.statusCode = 500; res.end('fail') })
try {
  const failed = await predownloadPi(dir, '1.0.0', async () => {
    const response = await fetch(server.base)
    if (!response.ok) throw new Error(`predownload-http:${response.status}`)
  })
  // 500 是显式失败，没有定时重试；观察窗由请求计数证明。
  assert.equal(failed.ready, false)
  assert.ok(readPiGuidance(dir))
  const requests = server.requests.length
  await new Promise((done) => setImmediate(done))
  assert.equal(server.requests.length, requests)
  const source = readFileSync(join(root, 'apps/electron/main/update/pi-runtime-cache.ts'), 'utf8')
  assert.doesNotMatch(source, /setTimeout|setInterval/)
  console.log('guidance-raised=1\nauto-retry-absent=1')
  // 用户动作复用幂等模块；成功下载清标记。
  const successServer = await serve((_req, res) => res.end('ok'))
  const retried = await predownloadPi(dir, '1.0.0', async () => { await fetch(successServer.base) })
  assert.equal(retried.ready, true)
  assert.equal(readPiGuidance(dir), null)
  await successServer.close()
  console.log('manual-retry-succeeds=1')
} finally { await server.close(); rmSync(dir, { recursive: true, force: true }) }
void writeFileSync
