import { describe, expect, it } from 'vitest'
import type { B1UpdateInstallAccepted, B1UpdateResultFrame, UpdateCheckResult } from '@taiji/shared'
import {
  B1_UPDATE_CHECK_REQUEST_TYPE,
  B1_UPDATE_DOWNLOAD_REQUEST_TYPE,
  B1_UPDATE_INSTALL_ACCEPTED_TYPE,
  B1_UPDATE_INSTALL_REQUEST_TYPE,
  B1_UPDATE_PROGRESS_TYPE,
  B1_UPDATE_RESULT_TYPE,
  isB1UpdateResultFrame,
} from '@taiji/shared'
import { createB1UpdateBridge, type B1Channel, type B1UpdateDelegates } from '../b1-bridge.js'

interface FakeChannel extends B1Channel { // oe-exempt:20261228:test:测试专用假通道（内存收发记录 + 手动事件触发载体）
  sent: unknown[]
  connectedNow: boolean
  emitMessage(frame: unknown): void
  emitDisconnect(): void
  failNextSendWith(err: Error): void
}

function flushAsync(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function createFakeChannel(connected = true): FakeChannel {
  const sent: unknown[] = []
  const messageListeners: Array<(frame: unknown) => void> = []
  const disconnectListeners: Array<() => void> = []
  let sendFailure: Error | null = null
  const channel: FakeChannel = {
    sent,
    connectedNow: connected,
    connected: () => channel.connectedNow,
    send(frame) {
      if (sendFailure) {
        const err = sendFailure
        sendFailure = null
        throw err
      }
      sent.push(frame)
    },
    onMessage(listener) {
      messageListeners.push(listener)
    },
    onDisconnect(listener) {
      disconnectListeners.push(listener)
    },
    emitMessage(frame) {
      for (const listener of [...messageListeners]) listener(frame)
    },
    emitDisconnect() {
      channel.connectedNow = false
      for (const listener of [...disconnectListeners]) listener()
    },
    failNextSendWith(err) {
      sendFailure = err
    },
  }
  return channel
}

const CHECK_RESULT: UpdateCheckResult = { rateLimited: false, info: null }

function resultFrame(action: 'check' | 'download' | 'install', outcome: 'success' | 'failure'): B1UpdateResultFrame {
  if (outcome === 'success') {
    if (action === 'check') {
      return { type: B1_UPDATE_RESULT_TYPE, action, outcome, checkResult: CHECK_RESULT, resultRef: null, error: null }
    }
    return { type: B1_UPDATE_RESULT_TYPE, action, outcome, checkResult: null, resultRef: { kind: 'preloaded-json', path: '/tmp/preloaded-update.json' }, error: null }
  }
  return { type: B1_UPDATE_RESULT_TYPE, action, outcome, checkResult: null, resultRef: null, error: { message: 'boom' } }
}

describe('b1-bridge delegate dispatch', () => {
  it('check 委托转发 delegates 并回推 success result frame', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    const handled: string[] = []
    const delegates: B1UpdateDelegates = {
      handleCheckRequest: async () => {
        handled.push('check')
        return { checkResult: CHECK_RESULT }
      },
      handleDownloadRequest: async () => {
        throw new Error('not expected')
      },
    }
    bridge.registerDelegates(delegates)
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE })
    await flushAsync()
    await flushAsync()
    expect(channel.sent).toHaveLength(1)
    expect(handled).toEqual(['check'])
    expect(isB1UpdateResultFrame(channel.sent[0])).toBe(true)
    const frame = channel.sent[0] as B1UpdateResultFrame
    expect(frame.action).toBe('check')
    expect(frame.outcome).toBe('success')
    if (frame.outcome === 'success' && frame.action === 'check') {
      expect(frame.checkResult).toEqual(CHECK_RESULT)
      expect(frame.resultRef).toBeNull()
      expect(frame.error).toBeNull()
    }
  })

  it('check 委托请求的 requestId 原样回显到回执帧（乱序配对锚）', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.registerDelegates({
      handleCheckRequest: async () => ({ checkResult: CHECK_RESULT }),
      handleDownloadRequest: async () => {
        throw new Error('not expected')
      },
    })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE, requestId: 'req-A' })
    await flushAsync()
    await flushAsync()
    expect(channel.sent).toHaveLength(1)
    expect(channel.sent[0]).toMatchObject({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'success', requestId: 'req-A' })
  })

  it('check 委托请求的 proxyUrl 与 force 独立透传受理方', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    const calls: Array<{ proxyUrl: string | undefined; force: boolean | undefined }> = []
    bridge.registerDelegates({
      handleCheckRequest: async (proxyUrl, force) => {
        calls.push({ proxyUrl, force })
        return { checkResult: CHECK_RESULT }
      },
      handleDownloadRequest: async () => ({ resultRef: { kind: 'preloaded-json', path: '/tmp/x' } }),
    })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE, proxyUrl: 'http://p.test:1', force: true, requestId: 'req-F' })
    await flushAsync()
    await flushAsync()
    expect(calls).toEqual([{ proxyUrl: 'http://p.test:1', force: true }])
    expect(channel.sent[0]).toMatchObject({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'success', requestId: 'req-F' })
  })

  it('check 委托失败的失败回执同样回显 requestId', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.registerDelegates({
      handleCheckRequest: async () => {
        throw Object.assign(new Error('update check not allowed from phase downloading'), { errorCode: 'UPDATE_CHECK_BUSY' })
      },
      handleDownloadRequest: async () => ({ resultRef: { kind: 'preloaded-json', path: '/tmp/x' } }),
    })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE, requestId: 'req-B' })
    await flushAsync()
    await flushAsync()
    expect(channel.sent).toHaveLength(1)
    expect(channel.sent[0]).toMatchObject({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'failure', requestId: 'req-B' })
    const frame = channel.sent[0] as B1UpdateResultFrame
    if (frame.outcome === 'failure') expect(frame.error).toMatchObject({ message: 'update check not allowed from phase downloading', errorCode: 'UPDATE_CHECK_BUSY' })
  })

  it('代理提示帧分发 onProxyHint 监听者', () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    const hints: unknown[] = []
    bridge.onProxyHint((hint) => hints.push(hint))
    bridge.start()
    channel.emitMessage({ type: 'b1.update.proxy', proxyUrl: 'http://proxy.test:8080' })
    expect(hints).toEqual([{ type: 'b1.update.proxy', proxyUrl: 'http://proxy.test:8080' }])
  })

  it('download 委托透传 version 并回推 success result frame（resultRef 透传）', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    const versions: string[] = []
    bridge.registerDelegates({
      handleCheckRequest: async () => {
        throw new Error('not expected')
      },
      handleDownloadRequest: async (version) => {
        versions.push(version)
        return { resultRef: { kind: 'preloaded-json', path: '/tmp/p.json' } }
      },
    })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_DOWNLOAD_REQUEST_TYPE, version: '9.9.9' })
    await flushAsync()
    await flushAsync()
    expect(channel.sent).toHaveLength(1)
    expect(versions).toEqual(['9.9.9'])
    const frame = channel.sent[0] as B1UpdateResultFrame
    expect(frame.action).toBe('download')
    expect(frame.outcome).toBe('success')
    if (frame.outcome === 'success' && frame.action === 'download') {
      expect(frame.resultRef).toEqual({ kind: 'preloaded-json', path: '/tmp/p.json' })
    }
  })

  it('delegate 抛错回推显式 failure result frame（fail-visible 不静默吞）', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.registerDelegates({
      handleCheckRequest: async () => {
        throw new Error('check exploded')
      },
      handleDownloadRequest: async () => {
        throw new Error('download exploded')
      },
    })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE })
    channel.emitMessage({ type: B1_UPDATE_DOWNLOAD_REQUEST_TYPE, version: '1.0.0' })
    await flushAsync()
    await flushAsync()
    expect(channel.sent).toHaveLength(2)
    for (const sent of channel.sent) {
      expect(isB1UpdateResultFrame(sent)).toBe(true)
      const frame = sent as B1UpdateResultFrame
      expect(frame.outcome).toBe('failure')
      if (frame.outcome === 'failure') {
        expect(frame.error.message).toContain('exploded')
      }
    }
  })

  it('delegates 未注册时委托回显式 failure result frame', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE })
    await flushAsync()
    await flushAsync()
    expect(channel.sent).toHaveLength(1)
    const frame = channel.sent[0] as B1UpdateResultFrame
    expect(frame.outcome).toBe('failure')
    if (frame.outcome === 'failure') {
      expect(frame.error.message).toContain('delegates not registered')
    }
  })

  it('download request 缺 version 回显式 failure result frame', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_DOWNLOAD_REQUEST_TYPE })
    await flushAsync()
    await flushAsync()
    expect(channel.sent).toHaveLength(1)
    const frame = channel.sent[0] as B1UpdateResultFrame
    expect(frame.action).toBe('download')
    expect(frame.outcome).toBe('failure')
  })
})

describe('b1-bridge install-side listeners', () => {
  it('accepted 帧分发给 onInstallAccepted 订阅者', () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    const received: B1UpdateInstallAccepted[] = []
    bridge.onInstallAccepted((accepted) => received.push(accepted))
    bridge.start()
    const accepted: B1UpdateInstallAccepted = { type: B1_UPDATE_INSTALL_ACCEPTED_TYPE, accepted: true, version: '1.2.3', piOnly: true }
    channel.emitMessage(accepted)
    expect(received).toEqual([accepted])
  })

  it('install result 帧分发给 onInstallResult；check/download result 漂移帧丢弃', () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    const received: Array<B1UpdateResultFrame & { action: 'install' }> = []
    bridge.onInstallResult((frame) => received.push(frame))
    bridge.start()
    channel.emitMessage(resultFrame('install', 'success'))
    channel.emitMessage(resultFrame('check', 'success'))
    channel.emitMessage(resultFrame('download', 'failure'))
    expect(received).toHaveLength(1)
    expect(received[0].outcome).toBe('success')
    expect(channel.sent).toHaveLength(0)
  })

  it('disconnect 信号分发给 onDisconnected 订阅者，unsubscribe 生效', () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    const calls: number[] = []
    const unsub = bridge.onDisconnected(() => calls.push(1))
    bridge.start()
    channel.emitDisconnect()
    unsub()
    channel.emitDisconnect()
    expect(calls).toEqual([1])
  })

  it('install request / progress 帧（runtime→main 方向）从 main 方向到达按漂移丢弃', () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_INSTALL_REQUEST_TYPE })
    channel.emitMessage({ type: B1_UPDATE_PROGRESS_TYPE, phase: 'downloading', progress: { percent: 50 } })
    expect(channel.sent).toHaveLength(0)
  })

  it('未知 type 帧丢弃不崩、不回帧', () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.start()
    expect(() => channel.emitMessage({ type: 'some.other.message' })).not.toThrow()
    expect(() => channel.emitMessage(null)).not.toThrow()
    expect(channel.sent).toHaveLength(0)
  })
})

describe('b1-bridge outbound and channel states', () => {
  it('sendInstallRequest/sendProgressFrame 经通道发出且用 SSOT 常量', () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.start()
    bridge.sendInstallRequest()
    bridge.sendProgressFrame('downloading', { percent: 42 })
    expect(channel.sent).toHaveLength(2)
    expect(channel.sent[0]).toEqual({ type: B1_UPDATE_INSTALL_REQUEST_TYPE })
    expect(channel.sent[1]).toEqual({ type: B1_UPDATE_PROGRESS_TYPE, phase: 'downloading', progress: { percent: 42 } })
  })

  it('channel.send 抛错不外溢，后续帧继续发送', () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    bridge.start()
    channel.failNextSendWith(new Error('EPIPE'))
    expect(() => bridge.sendInstallRequest()).not.toThrow()
    bridge.sendProgressFrame('restarting', { percent: 100 })
    expect(channel.sent).toEqual([{ type: B1_UPDATE_PROGRESS_TYPE, phase: 'restarting', progress: { percent: 100 } }])
  })

  it('isConnected 透传 channel.connected；channel null 时降级 false + start/send no-op', () => {
    const connected = createB1UpdateBridge({ channel: createFakeChannel(true) })
    const disconnected = createB1UpdateBridge({ channel: createFakeChannel(false) })
    const orphan = createB1UpdateBridge({ channel: null })
    expect(connected.isConnected()).toBe(true)
    expect(disconnected.isConnected()).toBe(false)
    expect(orphan.isConnected()).toBe(false)
    expect(() => {
      orphan.start()
      orphan.sendInstallRequest()
      orphan.sendProgressFrame('downloading', { percent: 0 })
    }).not.toThrow()
  })

  it('start 只注册一次受理，重复调用不重复分流', async () => {
    const channel = createFakeChannel()
    const bridge = createB1UpdateBridge({ channel })
    let calls = 0
    bridge.registerDelegates({
      handleCheckRequest: async () => {
        calls++
        return { checkResult: CHECK_RESULT }
      },
      handleDownloadRequest: async () => ({ resultRef: { kind: 'update-result-json', path: '/tmp/r.json' } }),
    })
    bridge.start()
    bridge.start()
    channel.emitMessage({ type: B1_UPDATE_CHECK_REQUEST_TYPE })
    await flushAsync()
    await flushAsync()
    expect(channel.sent).toHaveLength(1)
    expect(calls).toBe(1)
  })
})
