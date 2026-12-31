/** @real-impl src/services/update/state/disk-facts.ts, src/services/update/state/update-state.ts */
/**
 * update-state 单测（tmp 目录自建自清理，不写真实数据目录）。
 *
 * 覆盖（C-RTU-3 磁盘恢复语义 + 状态机转移裁判）：
 * - 磁盘空 → idle；preloaded 在场 → downloaded；pending 在场 → available（preloaded 优先）
 * - update-result.json：replacing 中断态恢复（不误报成功）/ done 已升级 / 假 done 忽略 /
 *   failed 透传原因码 / rolled-back / no-op 正常推导 / 非法 JSON → 显式错误态 fail-visible
 * - pending 非法 JSON → 清除残留
 * - 转移裁判（shared applyUpdatePhaseTransition 单源）：check/download 全链 + 非法转移拒绝
 * - 下载进度：快照 progress 可见 + progress 事件；error 事件
 * - 内存活动态（downloading/checking）优先于磁盘重建
 *
 * 运行：TAIJI_TEST_INTEGRATION=1（真测门控，默认档不收集）
 */
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { LatestReleaseInfo, UpdateErrorInfo } from '@taiji/shared'
import { atomicWriteJsonFile } from '../download/atomic-write-json.js'
import { resolvePlatformAssetKey, type PlatformAssetKey } from '../download/pick-platform-asset.js'
import { writePreloadedUpdate } from '../preloaded/preloaded-update.js'
import { createUpdateState } from '../state/update-state.js'
import { readPendingRelease, readUpdateResult } from '../state/disk-facts.js'

const BYTES = Buffer.alloc(2048, 0xcd)
const SHA = createHash('sha256').update(BYTES).digest('hex')
/**
 * 当前平台 asset 槽位（与实现 resolvePlatformAssetKey 同源派生，不硬编码 darwin）。
 * 平台不受支持时模块加载即失败，避免夹具静默落到无平台 asset 的推导分支。
 */
function currentPlatformAssetKey(): PlatformAssetKey {
  const key = resolvePlatformAssetKey()
  if (!key) throw new Error(`unsupported platform for fixture: ${process.platform}/${process.arch}`)
  return key
}

const ASSET_KEY = currentPlatformAssetKey()

/** 按 electron-builder artifactName 与 ASSET_PATTERNS 同源的平台资产文件名。 */
function assetNameFor(version: string): string {
  switch (ASSET_KEY) {
    case 'macArm64Dmg': return `TaiJi-${version}-mac-arm64.dmg`
    case 'macX64Dmg': return `TaiJi-${version}-mac-x64.dmg`
    case 'winX64Exe': return `TaiJi-${version}-setup-x64.exe`
    case 'linuxX64AppImage': return `TaiJi-${version}-x86_64.AppImage`
  }
}

const ASSET_NAME = assetNameFor('0.11.0')

function makeRelease(version: string, assetName = ASSET_NAME) {
  const assets: LatestReleaseInfo['assets'] = {}
  assets[ASSET_KEY] = { name: assetName, downloadUrl: 'https://fixture.invalid/x', size: BYTES.length, sha256: SHA }
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: 'fixture release notes',
    publishedAt: '2026-12-28T00:00:00.000Z',
    htmlUrl: 'https://fixture.invalid/releases/v' + version,
    assets,
  }
}

function writePending(release: unknown, updateDir: string): void {
  atomicWriteJsonFile(join(updateDir, 'pending-update.json'), { release, at: '2026-12-28T00:00:00.000Z' })
}

function writeResult(data: unknown, updateDir: string): void {
  writeFileSync(join(updateDir, 'update-result.json'), typeof data === 'string' ? data : JSON.stringify(data))
}

describe('update-state disk recovery', () => {
  let updateDir: string

  beforeEach(() => {
    updateDir = mkdtempSync(join(tmpdir(), 'rtu-state-'))
  })

  afterEach(() => {
    rmSync(updateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('磁盘空 → idle 快照（base 字段空态）', async () => {
    const state = createUpdateState({ currentVersion: '0.10.0', updateDir })
    await state.refreshFromDisk()
    const snap = state.getSnapshot()
    expect(snap.phase).toBe('idle')
    expect(snap.error).toBeNull()
    expect(snap.latestRelease).toBeNull()
    expect(snap.preloadedVersion).toBeNull()
    expect(snap.rateLimited).toBe(false)
    expect(snap.currentVersion).toBe('0.10.0')
  })

  it('preloaded 在场 → downloaded + preloadedVersion', async () => {
    const filePath = join(updateDir, ASSET_NAME)
    writeFileSync(filePath, BYTES)
    writePreloadedUpdate(makeRelease('0.11.0'), filePath, updateDir)

    const state = createUpdateState({ currentVersion: '0.10.0', updateDir })
    await state.refreshFromDisk()
    const snap = state.getSnapshot()
    expect(snap.phase).toBe('downloaded')
    expect(snap.preloadedVersion).toBe('0.11.0')
  })

  it('pending 在场 → available + latestRelease；preloaded 同时在场 → downloaded 优先', async () => {
    writePending(makeRelease('0.11.1'), updateDir)
    const state = createUpdateState({ currentVersion: '0.10.0', updateDir })
    await state.refreshFromDisk()
    expect(state.getSnapshot().phase).toBe('available')
    expect(state.getSnapshot().latestRelease?.version).toBe('0.11.1')

    const filePath = join(updateDir, ASSET_NAME)
    writeFileSync(filePath, BYTES)
    writePreloadedUpdate(makeRelease('0.11.0'), filePath, updateDir)
    await state.refreshFromDisk()
    expect(state.getSnapshot().phase).toBe('downloaded')
    expect(state.getSnapshot().preloadedVersion).toBe('0.11.0')
  })

  it('update-result replacing 中断态 → 恢复中断语义不误报成功（pending 保留 available 信息）', async () => {
    writePending(makeRelease('0.11.0'), updateDir)
    writeResult({ status: 'replacing', version: '0.11.0', at: '2026-12-28T00:00:00.000Z' }, updateDir)
    const state = createUpdateState({ currentVersion: '0.10.0', updateDir })
    await state.refreshFromDisk()
    const snap = state.getSnapshot()
    expect(snap.phase).toBe('replacing')
    expect(snap.error).toBeNull()
    expect(snap.latestRelease?.version).toBe('0.11.0')
  })

  it('update-result done 真终态 → 已升级（pending 同版本被版本比较清除 → idle + latestRelease null）', async () => {
    writePending(makeRelease('0.11.0'), updateDir)
    writeResult({ status: 'done', version: '0.11.0', at: '2026-12-28T00:00:00.000Z' }, updateDir)
    const state = createUpdateState({ currentVersion: '0.11.0', updateDir })
    await state.refreshFromDisk()
    const snap = state.getSnapshot()
    expect(snap.phase).toBe('idle')
    expect(snap.latestRelease).toBeNull()
    expect(() => readFileSync(join(updateDir, 'pending-update.json'), 'utf-8')).toThrow()
  })

  it('update-result done 假信号（current 低于目标版本）→ 忽略 result 走正常推导 available', async () => {
    writePending(makeRelease('0.11.0'), updateDir)
    writeResult({ status: 'done', version: '0.11.0', at: '2026-12-28T00:00:00.000Z' }, updateDir)
    const state = createUpdateState({ currentVersion: '0.10.0', updateDir })
    await state.refreshFromDisk()
    const snap = state.getSnapshot()
    expect(snap.phase).toBe('available')
    expect(snap.latestRelease?.version).toBe('0.11.0')
  })

  it('update-result failed → error 态 + 原因码透传 + onError 事件', async () => {
    writeResult({ status: 'failed', version: '0.11.0', error: 'UPDATE_SHA256_MISMATCH', at: '2026-12-28T00:00:00.000Z' }, updateDir)
    const state = createUpdateState({ currentVersion: '0.10.0', updateDir })
    const errors: string[] = []
    state.onError((info: UpdateErrorInfo) => errors.push(info.errorCode ?? ''))
    await state.refreshFromDisk()
    const snap = state.getSnapshot()
    expect(snap.phase).toBe('error')
    if (snap.phase === 'error') {
      expect(snap.error.errorCode).toBe('UPDATE_SHA256_MISMATCH')
      expect(snap.error.message).toContain('failed')
    }
    expect(errors).toEqual(['UPDATE_SHA256_MISMATCH'])
  })

  it('update-result rolled-back → error 态；no-op → 正常推导', async () => {
    writeResult({ status: 'rolled-back', version: '0.11.0', at: '2026-12-28T00:00:00.000Z' }, updateDir)
    const state = createUpdateState({ currentVersion: '0.10.0', updateDir })
    await state.refreshFromDisk()
    expect(state.getSnapshot().phase).toBe('error')

    const updateDir2 = mkdtempSync(join(tmpdir(), 'rtu-state-'))
    try {
      writeResult({ status: 'no-op', version: '0.11.0', at: '2026-12-28T00:00:00.000Z' }, updateDir2)
      const state2 = createUpdateState({ currentVersion: '0.10.0', updateDir: updateDir2 })
      await state2.refreshFromDisk()
      expect(state2.getSnapshot().phase).toBe('idle')
    } finally {
      rmSync(updateDir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('update-result 非法 JSON → 显式错误态 fail-visible 不崩', async () => {
    writeResult('{broken json', updateDir)
    const state = createUpdateState({ currentVersion: '0.10.0', updateDir })
    await state.refreshFromDisk()
    const snap = state.getSnapshot()
    expect(snap.phase).toBe('error')
    if (snap.phase === 'error') {
      expect(snap.error.errorCode).toBe('UPDATE_DISK_FACT_CORRUPT')
      expect(snap.error.message).toContain('update-result.json')
    }
  })

  it('update-result 非法 status 枚举 → 显式错误态；pending 非法 JSON → 清除残留回 idle', async () => {
    writeResult({ status: 'bogus', version: '0.11.0' }, updateDir)
    const state = createUpdateState({ currentVersion: '0.10.0', updateDir })
    await state.refreshFromDisk()
    expect(state.getSnapshot().phase).toBe('error')

    unlinkSync(join(updateDir, 'update-result.json'))
    writePending({ notARelease: true }, updateDir)
    const state2 = createUpdateState({ currentVersion: '0.10.0', updateDir })
    await state2.refreshFromDisk()
    expect(state2.getSnapshot().phase).toBe('idle')
    expect(() => readFileSync(join(updateDir, 'pending-update.json'), 'utf-8')).toThrow()
  })
})

describe('update-state transitions', () => {
  let updateDir: string

  beforeEach(() => {
    updateDir = mkdtempSync(join(tmpdir(), 'rtu-transition-'))
  })

  afterEach(() => {
    rmSync(updateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function freshState(): ReturnType<typeof createUpdateState> {
    return createUpdateState({ currentVersion: '0.10.0', updateDir })
  }

  it('check 全链：checkStart → checking，checkFound → available + latestRelease，checkNotFound → idle', async () => {
    const state = freshState()
    expect(state.beginCheck()).toBe(true)
    expect(state.getSnapshot().phase).toBe('checking')
    state.applyCheckOutcome({ latestRelease: makeRelease('0.11.0'), rateLimited: false })
    expect(state.getSnapshot().phase).toBe('available')
    expect(state.getSnapshot().latestRelease?.version).toBe('0.11.0')

    expect(state.beginCheck()).toBe(true)
    state.applyCheckOutcome({ latestRelease: null, rateLimited: true })
    expect(state.getSnapshot().phase).toBe('idle')
    expect(state.getSnapshot().rateLimited).toBe(true)
  })

  it('check 失败：checkFailed → error + onError 事件；非法转移拒绝', async () => {
    const state = freshState()
    const errors: string[] = []
    state.onError((info: UpdateErrorInfo) => errors.push(info.message))
    expect(state.beginDownload()).toBe(false)
    state.beginCheck()
    state.applyCheckFailure({ message: 'network unreachable', errorCode: 'UPDATE_NETWORK_FAILED' })
    const snap = state.getSnapshot()
    expect(snap.phase).toBe('error')
    if (snap.phase === 'error') expect(snap.error.errorCode).toBe('UPDATE_NETWORK_FAILED')
    expect(errors).toEqual(['network unreachable'])
    expect(state.beginCheck()).toBe(true)
  })

  it('download 全链：downloadStart → downloading，进度喂入快照可见 + progress 事件，downloadDone → downloaded', async () => {
    writePending(makeRelease('0.11.0'), updateDir)
    const state = freshState()
    await state.refreshFromDisk()
    expect(state.beginDownload()).toBe(true)
    expect(state.getSnapshot().phase).toBe('downloading')

    const frames: Array<{ phase: string; percent: number }> = []
    state.onProgress((frame) => frames.push({ phase: frame.phase, percent: frame.progress.percent }))
    state.reportProgress('downloading', { percent: 42, bytes: 1024 })
    const downloadingSnap = state.getSnapshot()
    expect(downloadingSnap.phase).toBe('downloading')
    if (downloadingSnap.phase === 'downloading') {
      expect(downloadingSnap.progress).toEqual({ percent: 42, bytes: 1024 })
    }
    state.reportProgress('downloading', { percent: 100, bytes: 2048 })
    state.finishDownload(true)
    expect(state.getSnapshot().phase).toBe('downloaded')
    expect(frames.map((f) => f.percent)).toEqual([42, 100])
    expect(frames[0].phase).toBe('downloading')
  })

  it('download 失败：downloadFailed → error + onError；downloading 态快照含初始 progress', async () => {
    writePending(makeRelease('0.11.0'), updateDir)
    const state = freshState()
    await state.refreshFromDisk()
    state.beginDownload()
    const downloading = state.getSnapshot()
    if (downloading.phase === 'downloading') expect(downloading.progress.percent).toBe(0)
    const errors: string[] = []
    state.onError((info: UpdateErrorInfo) => errors.push(info.message))
    state.finishDownload(false, { message: 'sha256 mismatch', errorCode: 'UPDATE_SHA256_MISMATCH' })
    const snap = state.getSnapshot()
    expect(snap.phase).toBe('error')
    if (snap.phase === 'error') expect(snap.error.errorCode).toBe('UPDATE_SHA256_MISMATCH')
    expect(errors).toEqual(['sha256 mismatch'])
  })

  it('内存活动态优先：downloading/checking 期间 refreshFromDisk 不覆盖 phase，磁盘损坏不误报', async () => {
    const state = freshState()
    state.beginCheck()
    writeResult('{broken', updateDir)
    await state.refreshFromDisk()
    expect(state.getSnapshot().phase).toBe('checking')

    writeResult({ status: 'done', version: '0.11.0' }, updateDir)
    state.applyCheckOutcome({ latestRelease: makeRelease('0.11.0'), rateLimited: false })
    expect(state.getSnapshot().phase).toBe('available')
    state.beginDownload()
    await state.refreshFromDisk()
    expect(state.getSnapshot().phase).toBe('downloading')
  })

  it('refreshFromDisk 重建运行期检查结果（磁盘 pending 为权威）', async () => {
    const state = freshState()
    state.beginCheck()
    state.applyCheckOutcome({ latestRelease: makeRelease('0.12.0'), rateLimited: false })
    expect(state.getSnapshot().latestRelease?.version).toBe('0.12.0')
    await state.refreshFromDisk()
    expect(state.getSnapshot().phase).toBe('idle')
    expect(state.getSnapshot().latestRelease).toBeNull()
  })
})

describe('update-state 边缘分支补充（快照默认值 / listener 隔离 / phase 门控）', () => {
  let updateDir: string

  beforeEach(() => {
    updateDir = mkdtempSync(join(tmpdir(), 'rtu-state-edge-'))
  })

  afterEach(() => {
    rmSync(updateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('downloading 态但 downloadProgress 未初始化（直转移绕过 beginDownload）→ 快照给 0/0 默认', async () => {
    const state = createUpdateState({ currentVersion: '0.10.0', updateDir })
    // checking → available（checkFound）→ downloadStart 直转移（绕过 beginDownload 的进度初始化）
    expect(state.beginCheck()).toBe(true)
    state.applyCheckOutcome({ latestRelease: makeRelease('0.11.0'), rateLimited: false })
    expect(state.transition('downloadStart')).toBe(true)
    const snap = state.getSnapshot()
    expect(snap.phase).toBe('downloading')
    if (snap.phase === 'downloading') expect(snap.progress).toEqual({ percent: 0, bytes: 0 })
  })

  it('单 error listener 异常不中断其余监听者与状态机主链', async () => {
    const state = createUpdateState({ currentVersion: '0.10.0', updateDir })
    const received: string[] = []
    state.onError(() => { throw new Error('listener 1 blows up') })
    state.onError((info: UpdateErrorInfo) => received.push(info.errorCode ?? ''))
    state.beginCheck()
    state.applyCheckFailure({ message: 'net down', errorCode: 'UPDATE_NETWORK_FAILED' })
    expect(state.getSnapshot().phase).toBe('error')
    expect(received).toEqual(['UPDATE_NETWORK_FAILED'])
  })

  it('单 progress listener 异常不中断其余监听者', async () => {
    writePending(makeRelease('0.11.0'), updateDir)
    const state = createUpdateState({ currentVersion: '0.10.0', updateDir })
    await state.refreshFromDisk()
    state.beginDownload()
    const frames: number[] = []
    state.onProgress(() => { throw new Error('progress listener blows up') })
    state.onProgress((frame) => frames.push(frame.progress.percent))
    state.reportProgress('downloading', { percent: 10, bytes: 100 })
    expect(frames).toEqual([10])
  })

  it('reportProgress phase 门控：非 downloading 态不落内部进度但事件照发；downloading 态喂非 downloading phase 不覆盖内部进度', async () => {
    const state = createUpdateState({ currentVersion: '0.10.0', updateDir })
    state.beginCheck()
    state.applyCheckOutcome({ latestRelease: makeRelease('0.11.0'), rateLimited: false })
    state.beginDownload()
    state.reportProgress('downloading', { percent: 30, bytes: 300 })
    // downloading 态 + 非 downloading phase → 内部进度不被覆盖，事件仍广播
    const frames: Array<{ phase: string; percent: number }> = []
    state.onProgress((frame) => frames.push({ phase: frame.phase, percent: frame.progress.percent }))
    state.reportProgress('replacing', { percent: 99, bytes: 999 })
    const downloadingSnap = state.getSnapshot()
    if (downloadingSnap.phase === 'downloading') expect(downloadingSnap.progress).toEqual({ percent: 30, bytes: 300 })
    expect(frames).toEqual([{ phase: 'replacing', percent: 99 }])
  })

  it('finishDownload(false) 未带 errorInfo → 落 error 态但错误体与 onError 均不产生', async () => {
    writePending(makeRelease('0.11.0'), updateDir)
    const state = createUpdateState({ currentVersion: '0.10.0', updateDir })
    await state.refreshFromDisk()
    state.beginDownload()
    const errors: string[] = []
    state.onError((info: UpdateErrorInfo) => errors.push(info.message))
    state.finishDownload(false)
    expect(state.getSnapshot().phase).toBe('error')
    expect(errors).toEqual([])
    const snap = state.getSnapshot()
    if (snap.phase === 'error') expect(snap.error).toEqual({ message: 'update failed' })
  })
})

describe('disk-facts 直测补充（读失败 / 非 semver 保留 / 清除）', () => {
  let updateDir: string

  beforeEach(() => {
    updateDir = mkdtempSync(join(tmpdir(), 'rtu-disk-facts-'))
  })

  afterEach(() => {
    rmSync(updateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('update-result.json 探测为常规文件但读取失败（0 权限）→ corrupt(read failed) 显式原因', async () => {
    const file = join(updateDir, 'update-result.json')
    writeFileSync(file, JSON.stringify({ status: 'done', version: '0.11.0' }))
    chmodSync(file, 0o000)
    try {
      const fact = readUpdateResult(updateDir)
      expect(fact.kind).toBe('corrupt')
      if (fact.kind === 'corrupt') expect(fact.reason).toContain('read failed')
    } finally {
      chmodSync(file, 0o644)
    }
  })

  it('pending-update.json 是目录（非常规文件）→ probe corrupt → 清除残留后回 absent（不误报损坏态）', async () => {
    mkdirSync(join(updateDir, 'pending-update.json'))
    const fact = readPendingRelease('0.10.0', updateDir)
    expect(fact.kind).toBe('absent')
    expect(existsSync(join(updateDir, 'pending-update.json'))).toBe(true)
  })

  it('pending release.version 非 semver（compare 抛错）→ 保守保留不误删', async () => {
    const release = { ...makeRelease('0.11.0'), version: 'future-release' }
    atomicWriteJsonFile(join(updateDir, 'pending-update.json'), { release, at: '2026-12-28T00:00:00.000Z' })
    const fact = readPendingRelease('0.10.0', updateDir)
    expect(fact.kind).toBe('ok')
    if (fact.kind === 'ok') expect(fact.value.version).toBe('future-release')
    expect(existsSync(join(updateDir, 'pending-update.json'))).toBe(true)
  })

  it('update-result JSON 原始值（null）→ corrupt(not an object)', async () => {
    writeFileSync(join(updateDir, 'update-result.json'), 'null')
    const fact = readUpdateResult(updateDir)
    expect(fact.kind).toBe('corrupt')
    if (fact.kind === 'corrupt') expect(fact.reason).toContain('not an object')
  })
})
