import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sentFrames = vi.hoisted(() => [] as Array<{ type: string; id: string; payload: unknown }>)
vi.mock('../../ws-client', () => ({
  send: (msg: unknown) => {
    sentFrames.push(JSON.parse(JSON.stringify(msg)) as { type: string; id: string; payload: unknown })
    return true
  },
}))

import type {
  ServerMessage,
  UpdateActionReceipt,
  UpdateErrorSnapshot,
  UpdateProgressFrame,
  UpdateStatusSnapshot,
} from '@taiji/shared'
import {
  UPDATE_CHECK_FRAME_TYPE,
  UPDATE_DOWNLOAD_FRAME_TYPE,
  UPDATE_ERROR_FRAME_TYPE,
  UPDATE_INSTALL_FRAME_TYPE,
  UPDATE_PROGRESS_FRAME_TYPE,
  UPDATE_STATUS_FRAME_TYPE,
  isUpdateActionReceipt,
  isUpdateProgress,
  isUpdateRpcRequestPayload,
  isUpdateStatusSnapshot,
} from '@taiji/shared'
import * as updateDomain from '../domains/update'
import * as events from '../events'
import * as pending from '../pending'
import { createMockUpdateDomain, update as mockUpdate } from '../../mock/update'

function serverMsg(type: string, id: string, payload: unknown): ServerMessage {
  return { type: type as ServerMessage['type'], id, payload } as ServerMessage
}

function idleSnapshot(): UpdateStatusSnapshot {
  return {
    currentVersion: '1.2.3',
    latestRelease: null,
    preloadedVersion: null,
    rateLimited: false,
    phase: 'idle',
    error: null,
  }
}

function acceptedReceipt(): UpdateActionReceipt {
  return { accepted: true, version: '2.0.0' }
}

function progressFrame(): UpdateProgressFrame {
  return { phase: 'downloading', progress: { percent: 35, bytes: 350 } }
}

function errorSnapshot(): UpdateErrorSnapshot {
  return {
    currentVersion: '1.2.3',
    latestRelease: null,
    preloadedVersion: null,
    rateLimited: false,
    phase: 'error',
    error: { message: 'download failed', errorCode: 'UPDATE_DOWNLOAD_FAILED' },
  }
}

const actionCases: Array<{
  name: string
  call: () => Promise<unknown>
  frameType: string
  reply: unknown
}> = [
  { name: 'getStatus', call: () => updateDomain.getStatus(), frameType: UPDATE_STATUS_FRAME_TYPE, reply: idleSnapshot() },
  { name: 'check', call: () => updateDomain.check(), frameType: UPDATE_CHECK_FRAME_TYPE, reply: idleSnapshot() },
  { name: 'download', call: () => updateDomain.download(), frameType: UPDATE_DOWNLOAD_FRAME_TYPE, reply: acceptedReceipt() },
  { name: 'install', call: () => updateDomain.install(), frameType: UPDATE_INSTALL_FRAME_TYPE, reply: acceptedReceipt() },
]

describe('update 域四动作出站帧与回程', () => {
  beforeEach(() => {
    sentFrames.length = 0
    pending.rejectAll(new Error('test cleanup'))
  })

  for (const testCase of actionCases) {
    it(`${testCase.name} 出站帧为 ${testCase.frameType}（空载荷可序列化，id 唯一非空）且回程原样 resolve`, async () => {
      const promise = testCase.call()
      expect(sentFrames).toHaveLength(1)
      const frame = sentFrames[0]
      expect(frame.type).toBe(testCase.frameType)
      expect(isUpdateRpcRequestPayload(frame.payload)).toBe(true)
      expect(typeof frame.id).toBe('string')
      expect(frame.id.length).toBeGreaterThan(0)
      expect(JSON.parse(JSON.stringify(frame))).toEqual(frame)
      pending.resolveEnvelope(serverMsg(testCase.frameType, frame.id, testCase.reply))
      await expect(promise).resolves.toEqual(testCase.reply)
    })
  }

  it('四动作的命令 id 互不重复', async () => {
    const promises = actionCases.map((testCase) => testCase.call())
    const ids = sentFrames.map((frame) => frame.id)
    expect(new Set(ids).size).toBe(actionCases.length)
    for (const frame of sentFrames) {
      pending.resolveEnvelope(serverMsg(frame.type, frame.id, frame.type.endsWith('status') || frame.type.endsWith('check') ? idleSnapshot() : acceptedReceipt()))
    }
    await Promise.all(promises)
  })

  it('error envelope 回程按 code 拒绝（动作通道失败向）', async () => {
    const promise = updateDomain.download()
    const frame = sentFrames[0]
    pending.resolveEnvelope(serverMsg('error', frame.id, { code: 'UPDATE_DOWNLOAD_BUSY', message: 'busy' }))
    await expect(promise).rejects.toMatchObject({ code: 'UPDATE_DOWNLOAD_BUSY', message: 'busy' })
  })

  it('check force 语义：check(true) 出站帧载荷 {force:true}，缺省 check() 载荷为空对象无 force 字段', async () => {
    const forced = updateDomain.check(true)
    const forcedFrame = sentFrames[0]
    expect(forcedFrame.type).toBe(UPDATE_CHECK_FRAME_TYPE)
    expect(forcedFrame.payload).toEqual({ force: true })
    pending.resolveEnvelope(serverMsg(UPDATE_CHECK_FRAME_TYPE, forcedFrame.id, idleSnapshot()))
    await forced

    const plain = updateDomain.check()
    const plainFrame = sentFrames[1]
    expect(plainFrame.payload).toEqual({})
    expect(Object.keys(plainFrame.payload as Record<string, unknown>)).toEqual([])
    pending.resolveEnvelope(serverMsg(UPDATE_CHECK_FRAME_TYPE, plainFrame.id, idleSnapshot()))
    await plain
  })
})

describe('update 域订阅分发（先注册后触发、逐通道双向）', () => {
  it('progress/error 各通道只收各自帧，退订后不误投，无关类型不误投', () => {
    const progressFrames: UpdateProgressFrame[] = []
    const errorSnapshots: UpdateErrorSnapshot[] = []
    const offProgress = updateDomain.onProgress((frame) => progressFrames.push(frame))
    const offError = updateDomain.onError((snapshot) => errorSnapshots.push(snapshot))

    events.dispatchGlobal(serverMsg(UPDATE_PROGRESS_FRAME_TYPE, 'push-1', progressFrame()))
    expect(progressFrames).toEqual([progressFrame()])
    expect(errorSnapshots).toEqual([])

    events.dispatchGlobal(serverMsg(UPDATE_ERROR_FRAME_TYPE, 'push-2', errorSnapshot()))
    expect(progressFrames).toHaveLength(1)
    expect(errorSnapshots).toEqual([errorSnapshot()])

    events.dispatchGlobal(serverMsg('config.defaults', 'push-3', { defaultModel: 'mock/model' }))
    expect(progressFrames).toHaveLength(1)
    expect(errorSnapshots).toHaveLength(1)

    offProgress()
    offError()
    events.dispatchGlobal(serverMsg(UPDATE_PROGRESS_FRAME_TYPE, 'push-4', progressFrame()))
    events.dispatchGlobal(serverMsg(UPDATE_ERROR_FRAME_TYPE, 'push-5', errorSnapshot()))
    expect(progressFrames).toHaveLength(1)
    expect(errorSnapshots).toHaveLength(1)
  })

  it('注册前触发的帧不追溯送达', () => {
    events.dispatchGlobal(serverMsg(UPDATE_PROGRESS_FRAME_TYPE, 'pre-1', progressFrame()))
    events.dispatchGlobal(serverMsg(UPDATE_ERROR_FRAME_TYPE, 'pre-2', errorSnapshot()))
    const progressFrames: UpdateProgressFrame[] = []
    const errorSnapshots: UpdateErrorSnapshot[] = []
    const offProgress = updateDomain.onProgress((frame) => progressFrames.push(frame))
    const offError = updateDomain.onError((snapshot) => errorSnapshots.push(snapshot))
    expect(progressFrames).toEqual([])
    expect(errorSnapshots).toEqual([])
    offProgress()
    offError()
  })
})

describe('mock update 域与真实现同形状', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('成员集合逐键一致且均为函数', () => {
    const realKeys = Object.keys(updateDomain).sort()
    expect(Object.keys(mockUpdate).sort()).toEqual(realKeys)
    for (const key of realKeys) {
      expect(typeof (mockUpdate as Record<string, unknown>)[key]).toBe('function')
    }
  })

  it('下载中快照带进度值字段，fake timers 推进到 downloaded 后可安装收终新版本', async () => {
    vi.useFakeTimers()
    const mock = createMockUpdateDomain()
    const checked = await mock.check()
    expect(isUpdateStatusSnapshot(checked)).toBe(true)
    expect(checked.phase).toBe('available')

    const downloadReceipt = await mock.download()
    expect(isUpdateActionReceipt(downloadReceipt)).toBe(true)

    const mid = await mock.getStatus()
    expect(isUpdateStatusSnapshot(mid)).toBe(true)
    expect(mid.phase).toBe('downloading')
    if (mid.phase === 'downloading') {
      expect(isUpdateProgress(mid.progress)).toBe(true)
    }

    await vi.advanceTimersByTimeAsync(1000)
    const downloaded = await mock.getStatus()
    expect(downloaded.phase).toBe('downloaded')
    expect(downloaded.preloadedVersion).toBe(downloadReceipt.version)

    const installReceipt = await mock.install()
    expect(installReceipt.version).toBe(downloadReceipt.version)
    await vi.advanceTimersByTimeAsync(1000)
    const final = await mock.getStatus()
    expect(final.phase).toBe('idle')
    expect(final.currentVersion).toBe(downloadReceipt.version)
    expect(final.preloadedVersion).toBeNull()
  })

  it('mock 订阅通道逐帧推送进度，error 通道不模拟失败不误投', async () => {
    vi.useFakeTimers()
    const mock = createMockUpdateDomain()
    const frames: UpdateProgressFrame[] = []
    const errorSnapshots: UpdateErrorSnapshot[] = []
    const offProgress = mock.onProgress((frame) => frames.push(frame))
    const offError = mock.onError((snapshot) => errorSnapshots.push(snapshot))
    await mock.check()
    await mock.download()
    await vi.advanceTimersByTimeAsync(1000)
    expect(frames.length).toBeGreaterThan(0)
    expect(frames.every((frame) => frame.phase === 'downloading')).toBe(true)
    expect(frames.map((frame) => frame.progress.percent)).toEqual([...frames.map((frame) => frame.progress.percent)].sort((a, b) => a - b))
    expect(errorSnapshots).toEqual([])
    offProgress()
    offError()
  })

  it('状态机表外转移 fail-fast：未 check 直接 install 被拒绝', async () => {
    const mock = createMockUpdateDomain()
    await expect(mock.install()).rejects.toThrow()
  })

  it('mock check 缓存节奏：非 force 命中已检缓存直回当前快照，force=true 跳过缓存重走检查周期', async () => {
    vi.useFakeTimers()
    const mock = createMockUpdateDomain()
    const checked = await mock.check()
    expect(checked.phase).toBe('available')
    await mock.download()
    const cached = await mock.check()
    expect(cached.phase).toBe('downloading')
    await expect(mock.check(true)).rejects.toThrow()
  })
})
