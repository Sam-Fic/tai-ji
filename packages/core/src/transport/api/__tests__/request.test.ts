/**
 * request.command —— send fast-fail 契约单测（V8 runtime 重启悬挂 bug 修复）。
 *
 * 背景：command() 曾忽略 transport.send 的 boolean 返回值。WS 非 OPEN（reconnecting/
 * restarting 窗口）时消息未送出，pending promise 却挂着——use-connection 的 rejectAll
 * 只在「connected → 断开」转变时触发，请求发出时已断开则永不触发，只能等 65s sweep
 * 超时（期间文件树 inFlight/loading 持续拦截用户点击，零反馈）。
 *
 * 覆盖：
 * - send false → 立即 reject（code='disconnected'），不悬挂
 * - send true → promise 保持 pending 直到 reply 回灌（正常链路不被破坏）
 *
 * 2026-12 并簇（test-growth 文件数棘轮恢复动作）：transport api update 域客户端
 * 出站帧/回程契约节（原 update-domain.test.ts）并入本文件——同目录同 mock 对象
 * （'../../ws-client' 相对路径不变），出站帧记录（sentFrames）与 mockSend 返回值
 * 控制统一在同一个 vi.fn 上（见下方 mock 块注释与 beforeEach）。
 *
 * 运行：cd packages/core && npx vitest run src/transport/api/__tests__/request.test.ts
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// mock ws-client 层：send 的返回值是本测试的控制变量（true=已送出 / false=WS 非 OPEN）。
// mock 路径相对测试文件解析（../../ws-client = core/transport/ws-client.ts），与 request.ts
// / domains/update.ts 内部 import '../ws-client' 解析到同一模块 ID 才能拦截（§11-2 拦截链路
// 实证点）。默认实现 = 深拷贝记录出站帧进 sentFrames 并返回 true（已送出，update-domain 节
// 依赖）；request 节 fast-fail 用例逐条 mockReturnValue(false) 覆盖默认值——并簇前两文件
// 各自的控制变量语义不变。
const mockSend = vi.fn<(msg: unknown) => boolean>()
const sentFrames: Array<{ type: string; id: string; payload: unknown }> = []
function recordSentFrame(msg: unknown): boolean {
  sentFrames.push(JSON.parse(JSON.stringify(msg)) as { type: string; id: string; payload: unknown })
  return true
}
vi.mock('../../ws-client', () => ({
  send: (msg: unknown) => mockSend(msg),
}))

import { command } from '../request'
import * as pending from '../pending'
import * as events from '../events'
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
import { createMockUpdateDomain, update as mockUpdate } from '../../mock/update'

beforeEach(() => {
  // mockReset 连实现一起清掉，恢复默认实现（记录出站帧 + 返回 true）供 update-domain 节
  // 记录 sentFrames；request 节用例各自 mockReturnValue 覆盖。
  mockSend.mockReset()
  mockSend.mockImplementation(recordSentFrame)
  sentFrames.length = 0
  // pending 模块级单例：清残留条目，避免跨用例污染
  pending.rejectAll(new Error('test cleanup'))
})

describe('command — send fast-fail（WS 非 OPEN 时立即失败，不悬挂）', () => {
  it('send false（消息未送出）→ 立即 reject Error(code=disconnected)，promise 不悬挂', async () => {
    mockSend.mockReturnValue(false)

    // 断言 reject 来自 fast-fail（事件驱动，无时间兜底参与）
    const p = command('file.tree.expand', { sessionId: 's1', path: 'packages' })

    await expect(p).rejects.toMatchObject({ code: 'disconnected' })
  })

  it('send false 后 pending 注册表不残留（后续 rejectAll/reply 不受幽灵条目干扰）', async () => {
    mockSend.mockReturnValue(false)

    await expect(
      command('file.tree.expand', { sessionId: 's1', path: 'packages' }),
    ).rejects.toMatchObject({ code: 'disconnected' })

    // 残留检测：注册一个新 pending，再 rejectAll——若上条幽灵条目还在，
    // 其 reject 会在微任务产生未处理 rejection；此处只验证新注册的能正常被清理
    const id = pending.createCommandId()
    const probe = pending.register(id)
    pending.rejectAll(new Error('drain'))
    await expect(probe).rejects.toThrow('drain')
  })

  it('send true → promise 保持 pending，直到 reply 回灌才 resolve（正常链路不破坏）', async () => {
    mockSend.mockReturnValue(true)

    let settleCount = 0
    const p = command('file.tree.expand', { sessionId: 's1', path: 'packages' })
    const tracked = p.then(
      (v) => {
        settleCount++
        return v
      },
      () => {
        settleCount++
      },
    )

    // 送出后未回灌：不得因 fast-fail 逻辑被提前 reject
    await Promise.resolve()
    await Promise.resolve()
    expect(settleCount).toBe(0)

    // 回灌 reply → resolve（pending.resolveEnvelope 是入站分流出口）
    pending.resolveEnvelope({
      type: 'file.tree.expand:result',
      id: lastSentId(),
      payload: { sessionId: 's1', children: [] },
    } as Parameters<typeof pending.resolveEnvelope>[0])
    await tracked
    expect(settleCount).toBe(1)
  })
})

/** 从 mockSend 调用记录提取最近一次送出消息的 id（reply 回灌需要） */
function lastSentId(): string {
  const last = mockSend.mock.calls.at(-1)?.[0] as { id?: string } | undefined
  if (!last?.id) throw new Error('mockSend 未被调用或消息缺 id')
  return last.id
}

describe('command — vid 门（虚拟会话 id 在 command 入口统一拦截）', () => {
  it('真实 id：payload 原样送出（门零干预，含其余字段不变）', async () => {
    mockSend.mockReturnValue(true)
    const p = command('file.tree.expand', { sessionId: 's1', path: 'packages' })
    const sent = mockSend.mock.calls.at(-1)?.[0] as { payload: { sessionId: string; path: string } }
    expect(sent.payload.sessionId).toBe('s1')
    expect(sent.payload.path).toBe('packages')
    pending.rejectAll(new Error('drain'))
    await expect(p).rejects.toThrow('drain')
  })

  it('vid + 可解析查询类：送出的 payload.sessionId 已改写为归属真实会话 id', async () => {
    mockSend.mockReturnValue(true)
    const p = command('file.search', { sessionId: 'subagent:main-1:sa-04bf', showIgnored: true })
    const sent = mockSend.mock.calls.at(-1)?.[0] as { payload: { sessionId: string; showIgnored?: boolean } }
    expect(sent.payload.sessionId).toBe('main-1')
    expect(sent.payload.showIgnored).toBe(true)
    pending.rejectAll(new Error('drain'))
    await expect(p).rejects.toThrow('drain')
  })

  it('vid + 未登记方法：拒绝且请求不离机（send 未被调），错误码 session_vid_rejected', async () => {
    mockSend.mockReturnValue(true)
    await expect(
      command('session.revokeMessage', { sessionId: 'subagent:main-1:sa-04bf', targetId: 'u-1' } as never),
    ).rejects.toMatchObject({ code: 'session_vid_rejected' })
    expect(mockSend).not.toHaveBeenCalled()
  })
})
// ======== 来源：update-domain.test.ts（2026-12 并簇，test-growth 文件数棘轮恢复动作）========
// transport api update 域客户端契约：四动作出站帧与回程、订阅分发、mock update 域同形状。
// 同目录同 mock 对象并簇：ws-client mock 与 request 节统一为单个 vi.fn（默认实现记录
// sentFrames 并返回 true；本节用例逐字保留，sentFrames 语义 = 深拷贝出站帧，不变）。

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
