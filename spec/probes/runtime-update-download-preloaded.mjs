// C-RTU-2 探针：runtime update 下载域 + preloaded 管理行为断言（node 直跑）。
//
// 覆盖（layers.mjs l1-update-download goal）：
//   1. 全量下载（fixture HTTP server 随机端口）→ 产物落 mkdtemp 注入的 <dataDir>/update/，
//      sha256 一致；writePreloadedUpdate 登记 preloaded-update.json 在场
//   2. 断点续传：截断残片 + resume-state → Range 206 续传补全，终态字节 sha256 一致
//   3. 摘要不匹配 → 拒绝写入（UpdateIntegrityError / UPDATE_SHA256_MISMATCH）且无产物落位
//   4. preloaded 保留最新 3 份（PRELOADED_INSTALLER_KEEP_COUNT=3）：第 4 份登记后
//      目录安装包计数前后对比 ≤3 且最旧被清
//   5. 下载中阶段进度值（progress 帧同源：downloadAsset onProgress 捕获）含中间值与终值 100
//
// 确定性：fixture server 自建自关（listen(0) 随机端口），mkdtemp 自建自清理，零外部网络。
import { register } from 'tsx/esm/api'
register()

import { createHash } from 'node:crypto'
import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, checkEq, finish } from './_assert.mjs'

const { downloadAsset } = await import('../../packages/runtime/src/services/update/download/download-asset.ts')
const { writePreloadedUpdate } = await import('../../packages/runtime/src/services/update/preloaded/preloaded-update.ts')

const FULL = Buffer.alloc(65536)
for (let i = 0; i < FULL.length; i++) FULL[i] = (i * 17 + 3) % 256
const sha256 = (b) => createHash('sha256').update(b).digest('hex')
const FULL_SHA = sha256(FULL)

// fixture server：GET /asset → 200 全量（分块，保证进度中间值）；带 Range 头 → 206 续传段
const server = http.createServer((req, res) => {
  const range = req.headers.range
  if (range) {
    const m = /^bytes=(\d+)-/.exec(range)
    const start = m ? Number(m[1]) : 0
    const body = FULL.subarray(start)
    res.writeHead(206, {
      'content-length': String(body.length),
      'content-range': `bytes ${start}-${FULL.length - 1}/${FULL.length}`,
    })
    res.end(body)
    return
  }
  res.writeHead(200, { 'content-length': String(FULL.length) })
  let sent = 0
  const timer = setInterval(() => {
    if (sent >= FULL.length) {
      clearInterval(timer)
      res.end()
      return
    }
    const chunk = FULL.subarray(sent, Math.min(sent + 16384, FULL.length))
    sent += chunk.length
    res.write(chunk)
  }, 80)
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const assetUrl = `http://127.0.0.1:${port}/asset`

const dataDir = mkdtempSync(join(tmpdir(), 'rtu-probe-'))
const updateDir = join(dataDir, 'update')
mkdirSync(updateDir, { recursive: true })

try {
  // 场景 4 前置：预置 3 个旧版本安装包（登记前目录计数 = 3）
  for (const v of ['0.9.0', '0.9.1', '0.9.2']) {
    writeFileSync(join(updateDir, `TaiJi-${v}-mac-arm64.dmg`), Buffer.alloc(16, 1), { flag: 'wx' })
  }
  const before = readdirSync(updateDir).filter((n) => n.endsWith('.dmg'))
  checkEq('preloaded 前置计数', before.length, 3)

  // ── 场景 1 + 5：全量下载写 preloaded + 下载中进度值 ──
  const percents = []
  const asset1 = {
    name: 'TaiJi-0.11.0-mac-arm64.dmg',
    downloadUrl: assetUrl,
    size: FULL.length,
    sha256: FULL_SHA,
  }
  const r1 = await downloadAsset(asset1, (p) => percents.push(p), undefined, updateDir)
  check('全量下载产物落位（<updateDir>/ 下）', r1.filePath.startsWith(updateDir) && existsSync(r1.filePath))
  checkEq('全量下载终态字节 sha256 一致', sha256(readFileSync(r1.filePath)), FULL_SHA)
  checkEq('下载引擎', r1.engine, 'undici')
  check('进度含中间值（progress 帧同源，0<p<100）', percents.some((p) => p > 0 && p < 100))
  checkEq('进度终值 100', percents[percents.length - 1], 100)

  const release = {
    version: '0.11.0',
    assets: { macArm64Dmg: asset1 },
  }
  writePreloadedUpdate(release, r1.filePath, updateDir)
  const preloadedPath = join(updateDir, 'preloaded-update.json')
  check('preloaded-update.json 登记在场', existsSync(preloadedPath))
  if (existsSync(preloadedPath)) {
    const data = JSON.parse(readFileSync(preloadedPath, 'utf-8'))
    checkEq('preloaded 登记 version', data.version, '0.11.0')
    checkEq('preloaded 登记 assetName', data.assetName, asset1.name)
    checkEq('preloaded 登记 filePath', data.filePath, r1.filePath)
    checkEq('preloaded 登记 sha256', data.sha256, FULL_SHA)
  }

  // ── 场景 4：preloaded 保留最新 3 份（第 4 份登记后最旧被清） ──
  const after = readdirSync(updateDir).filter((n) => n.endsWith('.dmg')).sort()
  check('preloaded 保留计数 ≤3', after.length <= 3)
  check('第 4 份（最新版本）在场', after.includes('TaiJi-0.11.0-mac-arm64.dmg'))
  check('最旧版本被清（0.9.0）', !after.includes('TaiJi-0.9.0-mac-arm64.dmg'))

  // ── 场景 2：断点续传（截断残片 + resume-state → Range 206 补全） ──
  const SPLIT = 20000
  const asset2 = {
    name: 'TaiJi-0.11.2-mac-arm64.dmg',
    downloadUrl: assetUrl,
    size: FULL.length,
    sha256: FULL_SHA,
  }
  const tempPath = join(updateDir, `${asset2.name}.downloading`)
  writeFileSync(tempPath, FULL.subarray(0, SPLIT))
  writeFileSync(join(updateDir, 'resume-state.json'), JSON.stringify({
    downloadedBytes: SPLIT,
    totalBytes: FULL.length,
    tempPath,
    finalPath: join(updateDir, asset2.name),
  }))
  const r2 = await downloadAsset(asset2, undefined, undefined, updateDir)
  checkEq('断点续传终态字节 sha256 一致', sha256(readFileSync(r2.filePath)), FULL_SHA)
  check('续传后 temp 清理', !existsSync(tempPath))
  check('续传后 resume-state 清理', !existsSync(join(updateDir, 'resume-state.json')))

  // ── 场景 3：摘要不匹配拒绝写入且显式错误 ──
  const asset3 = {
    name: 'TaiJi-0.11.3-mac-arm64.dmg',
    downloadUrl: assetUrl,
    size: FULL.length,
    sha256: '0'.repeat(64),
  }
  let integrityError = null
  try {
    await downloadAsset(asset3, undefined, undefined, updateDir)
  } catch (err) {
    integrityError = err
  }
  check('摘要不匹配显式报错（UpdateIntegrityError）', integrityError !== null && integrityError.name === 'UpdateIntegrityError')
  checkEq('摘要不匹配错误码', integrityError?.errorCode, 'UPDATE_SHA256_MISMATCH')
  check('摘要不匹配拒绝写入（无产物落位）', !existsSync(join(updateDir, asset3.name)))

  finish()
} finally {
  server.close()
  rmSync(dataDir, { recursive: true, force: true })
}
// undici 全局 keep-alive 连接的 keepAliveTimeout（4s）会拖住进程退出，探针收尾显式退出
process.exit(0)
