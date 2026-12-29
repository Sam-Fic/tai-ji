// C-RTU-3 探针：升级状态机磁盘恢复语义断言（node 直跑，tsx 加载 runtime 源码）。
//
// 覆盖（spec/tests.mjs C-RTU-3 + layers.mjs l1-update-state goal）：
//   1. 磁盘空 → status 空态（idle，base 全空）
//   2. preloaded-update.json 在场 → status 快照含 preloaded 在场（downloaded）
//   3. update-result.json 中断态（replacing 未达终态）→ status 恢复出中断语义且不误报成功
//   4. update-result.json 终态 done → status 报已升级（版本比较为终极真相，pending 同版本残留被清除）
//   5. 磁盘非法 JSON → 显式错误态 fail-visible 不崩（isUpdateStatusSnapshot 校验通过）
//   6. 全程无超时判死分支（收终只锚磁盘事实）：state 非定时文件零 setTimeout/setInterval 字样
//
// 确定性：mkdtemp 注入 updateDir 自建自清理；零外部网络。
import { register } from 'tsx/esm/api'
register()

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, checkEq, finish, stripComments, read } from './_assert.mjs'

const { isUpdateStatusSnapshot } = await import('../../packages/shared/src/index.ts')
const { createUpdateState } = await import('../../packages/runtime/src/services/update/state/update-state.ts')
const { writePreloadedUpdate } = await import('../../packages/runtime/src/services/update/preloaded/preloaded-update.ts')
const { atomicWriteJsonFile } = await import('../../packages/runtime/src/services/update/download/atomic-write-json.ts')

const BYTES = Buffer.alloc(2048, 0xcd)
const SHA = createHash('sha256').update(BYTES).digest('hex')
const ASSET_NAME = 'TaiJi-0.11.0-mac-arm64.dmg'

function makeRelease(version) {
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: 'fixture release notes',
    publishedAt: '2026-12-28T00:00:00.000Z',
    htmlUrl: 'https://fixture.invalid/releases/v' + version,
    assets: { macArm64Dmg: { name: ASSET_NAME, downloadUrl: 'https://fixture.invalid/x', size: BYTES.length, sha256: SHA } },
  }
}

function writePending(release, updateDir) {
  atomicWriteJsonFile(join(updateDir, 'pending-update.json'), { release, at: '2026-12-28T00:00:00.000Z' })
}

function writeResult(data, updateDir) {
  writeFileSync(join(updateDir, 'update-result.json'), typeof data === 'string' ? data : JSON.stringify(data))
}

const dataDir = mkdtempSync(join(tmpdir(), 'rtu-probe-state-'))
const updateDir = join(dataDir, 'update')
mkdirSync(updateDir, { recursive: true })

try {
  // ── 场景 1：磁盘空 → status 空态 ──
  const stateA = createUpdateState({ currentVersion: '0.10.0', updateDir })
  await stateA.refreshFromDisk()
  const snapA = stateA.getSnapshot()
  check('空态快照过 l0 校验', isUpdateStatusSnapshot(snapA))
  checkEq('磁盘空 → phase idle', snapA.phase, 'idle')
  checkEq('空态 latestRelease null', snapA.latestRelease, null)
  checkEq('空态 preloadedVersion null', snapA.preloadedVersion, null)
  checkEq('空态 error null', snapA.error, null)

  // ── 场景 2：preloaded-update.json 在场 → 快照含 preloaded 在场 ──
  const installerPath = join(updateDir, ASSET_NAME)
  writeFileSync(installerPath, BYTES)
  writePreloadedUpdate(makeRelease('0.11.0'), installerPath, updateDir)
  const stateB = createUpdateState({ currentVersion: '0.10.0', updateDir })
  await stateB.refreshFromDisk()
  const snapB = stateB.getSnapshot()
  check('preloaded 态快照过 l0 校验', isUpdateStatusSnapshot(snapB))
  checkEq('preloaded 在场 → phase downloaded', snapB.phase, 'downloaded')
  checkEq('preloadedVersion 快照可见', snapB.preloadedVersion, '0.11.0')
  check('preloaded 产物文件在场', existsSync(installerPath))

  // ── 场景 3：update-result.json 中断态（replacing 未达终态）→ 恢复中断语义不误报成功 ──
  const interruptDir = mkdtempSync(join(tmpdir(), 'rtu-probe-state-int-'))
  try {
    const intUpdateDir = join(interruptDir, 'update')
    mkdirSync(intUpdateDir, { recursive: true })
    writePending(makeRelease('0.11.0'), intUpdateDir)
    writeResult({ status: 'replacing', version: '0.11.0', at: '2026-12-28T00:00:00.000Z' }, intUpdateDir)
    const stateC = createUpdateState({ currentVersion: '0.10.0', updateDir: intUpdateDir })
    await stateC.refreshFromDisk()
    const snapC = stateC.getSnapshot()
    check('中断态快照过 l0 校验', isUpdateStatusSnapshot(snapC))
    checkEq('中断态 → phase replacing（非终态误报）', snapC.phase, 'replacing')
    checkEq('中断态不误报成功（pending 保留 latestRelease）', snapC.latestRelease?.version ?? null, '0.11.0')
    checkEq('中断态 error null（中断非失败）', snapC.error, null)
    check('中断态 pending 文件保留（不误清升级提醒）', existsSync(join(intUpdateDir, 'pending-update.json')))

    // 中断态 failed 分支：原因码透传
    writeResult({ status: 'failed', version: '0.11.0', error: 'UPDATE_SHA256_MISMATCH', at: '2026-12-28T00:00:00.000Z' }, intUpdateDir)
    const stateC2 = createUpdateState({ currentVersion: '0.10.0', updateDir: intUpdateDir })
    await stateC2.refreshFromDisk()
    const snapC2 = stateC2.getSnapshot()
    checkEq('failed → phase error', snapC2.phase, 'error')
    if (snapC2.phase === 'error') checkEq('failed 原因码透传', snapC2.error.errorCode, 'UPDATE_SHA256_MISMATCH')
  } finally {
    rmSync(interruptDir, { recursive: true, force: true })
  }

  // ── 场景 4：update-result.json 终态 done → status 报已升级 ──
  const doneDir = mkdtempSync(join(tmpdir(), 'rtu-probe-state-done-'))
  try {
    const doneUpdateDir = join(doneDir, 'update')
    mkdirSync(doneUpdateDir, { recursive: true })
    writePending(makeRelease('0.11.0'), doneUpdateDir)
    writeResult({ status: 'done', version: '0.11.0', at: '2026-12-28T00:00:00.000Z' }, doneUpdateDir)
    const stateD = createUpdateState({ currentVersion: '0.11.0', updateDir: doneUpdateDir })
    await stateD.refreshFromDisk()
    const snapD = stateD.getSnapshot()
    check('done 态快照过 l0 校验', isUpdateStatusSnapshot(snapD))
    checkEq('done 终态 → 报已升级（idle + 无待升级版本）', snapD.phase, 'idle')
    checkEq('done 终态 latestRelease 清空', snapD.latestRelease, null)
    check('done 终态 pending 残留被版本比较清除', !existsSync(join(doneUpdateDir, 'pending-update.json')))

    // 假 done（current 低于目标版本）→ 忽略 result 走正常推导（pending 在场 → available）
    writePending(makeRelease('0.11.0'), doneUpdateDir)
    const stateD2 = createUpdateState({ currentVersion: '0.10.0', updateDir: doneUpdateDir })
    await stateD2.refreshFromDisk()
    checkEq('假 done 忽略 → pending 推导 available', stateD2.getSnapshot().phase, 'available')
  } finally {
    rmSync(doneDir, { recursive: true, force: true })
  }

  // ── 场景 5：磁盘非法 JSON → 显式错误态 fail-visible 不崩 ──
  writeResult('{broken json', updateDir)
  const stateE = createUpdateState({ currentVersion: '0.10.0', updateDir })
  const errorEvents = []
  stateE.onError((info) => errorEvents.push(info))
  await stateE.refreshFromDisk()
  const snapE = stateE.getSnapshot()
  check('非法 JSON 快照过 l0 校验（不崩且形状合法）', isUpdateStatusSnapshot(snapE))
  checkEq('非法 JSON → phase error', snapE.phase, 'error')
  if (snapE.phase === 'error') {
    checkEq('非法 JSON errorCode = UPDATE_DISK_FACT_CORRUPT', snapE.error.errorCode, 'UPDATE_DISK_FACT_CORRUPT')
    check('错误信息指向损坏文件', snapE.error.message.includes('update-result.json'))
    check('回执三段：suggestion 恢复动作在场（card-05）', typeof snapE.error.suggestion === 'string' && snapE.error.suggestion.length > 0)
  }
  checkEq('非法 JSON 显式 onError 事件（fail-visible）', errorEvents.length, 1)

  // ── 场景 6：全程无超时判死分支（收终只锚磁盘事实）——静态断言 ──
  const stateSrc = stripComments(readFileSync('packages/runtime/src/services/update/state/update-state.ts', 'utf-8'))
  const diskSrc = stripComments(readFileSync('packages/runtime/src/services/update/state/disk-facts.ts', 'utf-8'))
  check('update-state.ts 无 setTimeout/setInterval（无时间判死/等待分支）', !/setTimeout|setInterval/.test(stateSrc))
  check('disk-facts.ts 无 setTimeout/setInterval', !/setTimeout|setInterval/.test(diskSrc))
  check('update-state.ts 无墙钟超时词形（timeout 判死红线）', !/timeout/i.test(stateSrc))

  finish()
} finally {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
}
process.exit(0)
