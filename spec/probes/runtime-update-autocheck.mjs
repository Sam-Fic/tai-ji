// C-RTU-4 探针：autocheck 调度宿主在 runtime 的确定性事件驱动断言（node 直跑）。
//
// 覆盖（spec/tests.mjs C-RTU-4 + layers.mjs l1-update-state goal）：
//   1. 启动后首查触发一次（手动 tick 30s 推进，不靠真实墙钟长等）
//   2. 周期 tick 触发后续检查（15min × 2 递归；available 态可查语义）
//   3. 静默预下载路径：下载成功写 preloaded 不推 progress 广播（现行语义保持）；
//      downloaded 流程态周期 tick 跳过检查但周期照排（现行 canAutoCheck 语义）；
//      已有有效预下载产物 → 不重复下载（preloadUpdateSilently 现行命中跳过语义）
//   4. 客户端可见性恢复路径改拉 status：getSnapshot() 拉取即见下载完成态；
//      visibility 阈值逻辑退役不迁（静态断言 autocheck.ts 零 visibility 依赖）
//
// 确定性：fixture HTTP server 随机端口自建自关；mkdtemp 自建自清理；零外部网络；
// 调度推进全部经注入 manual timer 的 tick，零真实墙钟等待（waitFor 为条件轮询，
// 等待的确定性事实 = 下载完成 / 周期 timer 已挂，10ms 最小间隔）。
import { register } from 'tsx/esm/api'
register()

import { createHash } from 'node:crypto'
import http from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, checkEq, finish, stripComments, read } from './_assert.mjs'

const { createUpdateState } = await import('../../packages/runtime/src/services/update/state/update-state.ts')
const { createUpdateAutoCheck } = await import('../../packages/runtime/src/services/update/state/autocheck.ts')
const { downloadAsset } = await import('../../packages/runtime/src/services/update/download/download-asset.ts')
const { writePreloadedUpdate, readPreloadedUpdate } = await import('../../packages/runtime/src/services/update/preloaded/preloaded-update.ts')

async function waitFor(label, fn, timeoutMs = 5000) {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeoutMs) {
      check(`${label}（等待超时 ${timeoutMs}ms）`, false)
      return
    }
    await new Promise((r) => setTimeout(r, 10))
  }
}

function createManualTimer() {
  let now = 0
  const jobs = new Map()
  return {
    schedule(fn, delayMs) {
      jobs.set(fn, now + delayMs)
      return () => jobs.delete(fn)
    },
    tick(ms) {
      now += ms
      const due = [...jobs.entries()].filter(([, at]) => at <= now)
      for (const [fn] of due) {
        jobs.delete(fn)
        fn()
      }
    },
    pendingCount: () => jobs.size,
  }
}

const FULL = Buffer.alloc(49152)
for (let i = 0; i < FULL.length; i++) FULL[i] = (i * 23 + 11) % 256
const sha256 = (b) => createHash('sha256').update(b).digest('hex')
const FULL_SHA = sha256(FULL)
const ASSET_NAME = 'TaiJi-0.11.0-mac-arm64.dmg'

function makeRelease(version) {
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: 'fixture release notes',
    publishedAt: '2026-12-28T00:00:00.000Z',
    htmlUrl: 'https://fixture.invalid/releases/v' + version,
    assets: { macArm64Dmg: { name: ASSET_NAME, downloadUrl: '', size: FULL.length, sha256: FULL_SHA } },
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-length': String(FULL.length) })
  let sent = 0
  const timer = setInterval(() => {
    if (sent >= FULL.length) {
      clearInterval(timer)
      res.end()
      return
    }
    const chunk = FULL.subarray(sent, Math.min(sent + 12288, FULL.length))
    sent += chunk.length
    res.write(chunk)
  }, 60)
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const dataDir = mkdtempSync(join(tmpdir(), 'rtu-probe-autocheck-'))
const updateDir = join(dataDir, 'update')
mkdirSync(updateDir, { recursive: true })

try {
  const release = makeRelease('0.11.0')
  release.assets.macArm64Dmg.downloadUrl = `http://127.0.0.1:${port}/${ASSET_NAME}`

  // ── 场景段 1：首查一次 + 周期 tick 递归触发后续检查（available 态可查，不预下载）──
  {
    let checkCount = 0
    const timer = createManualTimer()
    const scheduler = createUpdateAutoCheck({
      state: createUpdateState({ currentVersion: '0.10.0', updateDir }),
      check: async () => {
        checkCount++
        return { latestRelease: release, rateLimited: false }
      },
      readSettings: () => ({ autoUpdate: true, preDownload: false, updateSource: 'auto' }),
      timer,
    })
    scheduler.start()
    checkEq('start 后恰有一个首查定时器', timer.pendingCount(), 1)
    checkEq('首查定时前 check 零触发', checkCount, 0)
    timer.tick(30_000)
    await waitFor('首查完成且周期已挂', () => checkCount === 1 && timer.pendingCount() === 1)
    checkEq('首查触发一次', checkCount, 1)

    timer.tick(15 * 60 * 1000)
    await waitFor('第一个周期检查完成', () => checkCount === 2 && timer.pendingCount() === 1)
    checkEq('第一个周期 tick 触发后续检查', checkCount, 2)

    timer.tick(15 * 60 * 1000)
    await waitFor('第二个周期检查完成', () => checkCount === 3 && timer.pendingCount() === 1)
    checkEq('第二个周期 tick 递归触发（周期持续）', checkCount, 3)
  }

  // ── 场景段 2：静默预下载 + progress 零广播 + 拉取可见 + downloaded 跳过但周期照排 ──
  {
    let checkCount = 0
    let downloadCount = 0
    let skippedDownload = 0
    const progressFrames = []
    const timer = createManualTimer()
    const state = createUpdateState({ currentVersion: '0.10.0', updateDir })
    state.onProgress((frame) => progressFrames.push(frame))

    const silentDownload = async (rel) => {
      const existing = await readPreloadedUpdate(rel, updateDir)
      if (existing) {
        skippedDownload++
        return
      }
      downloadCount++
      const asset = rel.assets.macArm64Dmg
      const { filePath } = await downloadAsset(asset, undefined, undefined, updateDir)
      writePreloadedUpdate(rel, filePath, updateDir)
    }

    const scheduler = createUpdateAutoCheck({
      state,
      check: async () => {
        checkCount++
        return { latestRelease: release, rateLimited: false }
      },
      silentDownload,
      readSettings: () => ({ autoUpdate: true, preDownload: true, updateSource: 'auto' }),
      timer,
    })

    scheduler.start()
    timer.tick(30_000)
    await waitFor('首查+静默预下载完成且周期已挂', () =>
      downloadCount === 1 && existsSync(join(updateDir, 'preloaded-update.json')) && timer.pendingCount() === 1)
    checkEq('首查触发一次', checkCount, 1)
    checkEq('静默预下载触发一次', downloadCount, 1)
    check('下载成功写 preloaded-update.json', existsSync(join(updateDir, 'preloaded-update.json')))
    checkEq('静默路径 progress 广播零发出（现行语义保持）', progressFrames.length, 0)

    const snap = state.getSnapshot()
    checkEq('status 拉取可见 preloaded 在场', snap.preloadedVersion, '0.11.0')
    checkEq('status 拉取可见下载完成态（拉为主，可见性恢复即拉 status）', snap.phase, 'downloaded')
    check('status 快照过 l0 校验（downloaded 无 error）', snap.phase === 'downloaded' && snap.error === null)

    timer.tick(15 * 60 * 1000)
    await waitFor('downloaded 态周期 tick 走完（周期照排）', () => timer.pendingCount() === 1)
    checkEq('downloaded 流程态跳过检查（不打断升级流程，现行语义）', checkCount, 1)
    checkEq('downloaded 流程态周期照排', timer.pendingCount(), 1)
    checkEq('跳过路径 progress 广播恒零', progressFrames.length, 0)
  }

  // ── 场景段 3：已有有效预下载产物 → 命中跳过不重复下载（预下载互斥现行语义）──
  {
    let downloadCount = 0
    let skippedDownload = 0
    const timer = createManualTimer()
    const scheduler = createUpdateAutoCheck({
      state: createUpdateState({ currentVersion: '0.10.0', updateDir }),
      check: async () => ({ latestRelease: release, rateLimited: false }),
      silentDownload: async (rel) => {
        const existing = await readPreloadedUpdate(rel, updateDir)
        if (existing) {
          skippedDownload++
          return
        }
        downloadCount++
      },
      readSettings: () => ({ autoUpdate: true, preDownload: true, updateSource: 'auto' }),
      timer,
    })
    scheduler.start()
    timer.tick(30_000)
    await waitFor('预下载命中跳过完成', () => skippedDownload === 1 && timer.pendingCount() === 1)
    checkEq('已有有效预下载产物 → 命中跳过不重复下载', skippedDownload, 1)
    checkEq('跳过路径零真实下载', downloadCount, 0)
  }

  // ── 场景段 4 静态面：visibility 阈值逻辑退役不迁 + 无判死/退避分支 ──
  {
    const autocheckSrc = stripComments(read('packages/runtime/src/services/update/state/autocheck.ts'))
    check('autocheck.ts 零 visibility 依赖（补查语义退役，客户端恢复可见即拉 status）', !/visibility/i.test(autocheckSrc))
    check('autocheck.ts 仅白名单④产品定时（30s 首查 + 15min 周期，无判死/退避/放弃分支）', !/backoff|retryCount|giveUp|\bdead\b/i.test(autocheckSrc))
  }

  finish()
} finally {
  server.close()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}
// undici 全局 keep-alive 连接的 keepAliveTimeout（4s）会拖住进程退出，探针收尾显式退出
process.exit(0)
