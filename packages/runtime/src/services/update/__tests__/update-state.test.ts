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
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { UpdateErrorInfo } from '@taiji/shared'
import { atomicWriteJsonFile } from '../download/atomic-write-json.js'
import { writePreloadedUpdate } from '../preloaded/preloaded-update.js'
import { createUpdateState } from '../state/update-state.js'

const BYTES = Buffer.alloc(2048, 0xcd)
const SHA = createHash('sha256').update(BYTES).digest('hex')
const ASSET_NAME = 'TaiJi-0.11.0-mac-arm64.dmg'

function makeRelease(version: string, assetName = ASSET_NAME) {
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: 'fixture release notes',
    publishedAt: '2026-12-28T00:00:00.000Z',
    htmlUrl: 'https://fixture.invalid/releases/v' + version,
    assets: { macArm64Dmg: { name: assetName, downloadUrl: 'https://fixture.invalid/x', size: BYTES.length, sha256: SHA } },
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
