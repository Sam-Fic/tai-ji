import type { B1UpdateInstallAccepted, B1UpdateProxyHint, B1UpdateResultFrame, B1UpdateResultRef, UpdateCheckResult, UpdateErrorInfo, UpdateProgress, UpdateStage } from '@taiji/shared'
import {
  B1_UPDATE_DOWNLOAD_REQUEST_TYPE,
  B1_UPDATE_INSTALL_REQUEST_TYPE,
  B1_UPDATE_PROGRESS_TYPE,
  B1_UPDATE_RESULT_TYPE,
  isB1UpdateCheckRequest,
  isB1UpdateDownloadRequest,
  isB1UpdateInstallAccepted,
  isB1UpdateMessage,
  isB1UpdateProxyHint,
  isB1UpdateResultFrame,
  isPlainRecord,
} from '@taiji/shared'
import { toErrorMessage } from '../../utils/errors.js'

function errorCodeOf(err: unknown): string | undefined {
  const code = (err as { errorCode?: unknown } | null | undefined)?.errorCode
  return typeof code === 'string' && code.length > 0 ? code : undefined
}

export interface B1Channel { // oe-exempt:20261228:framework:B1 通道注入契约（生产 = Node IPC process，测试 = 假通道，单实现常态）
  connected(): boolean
  send(frame: unknown): void
  onMessage(listener: (frame: unknown) => void): void
  onDisconnect(listener: () => void): void
}

export interface B1UpdateDelegates { // oe-exempt:20261228:framework:B1 委托受理契约（orchestrator 注册，接口先立）
  handleCheckRequest(proxyUrl?: string, force?: boolean): Promise<{ checkResult: UpdateCheckResult }>
  handleDownloadRequest(version: string, proxyUrl?: string): Promise<{ resultRef: B1UpdateResultRef }>
}

export interface B1UpdateBridge { // oe-exempt:20261228:framework:B1 runtime 侧收发出口契约（orchestrator/L2 消费，接口先立）
  start(): void
  isConnected(): boolean
  sendInstallRequest(): void
  sendProgressFrame(phase: UpdateStage, progress: UpdateProgress): void
  registerDelegates(delegates: B1UpdateDelegates): void
  onInstallAccepted(listener: (accepted: B1UpdateInstallAccepted) => void): () => void
  onInstallResult(listener: (frame: B1UpdateResultFrame & { action: 'install' }) => void): () => void
  onProxyHint(listener: (hint: B1UpdateProxyHint) => void): () => void
  onDisconnected(listener: () => void): () => void
}

export function channelFromProcess(proc: Pick<NodeJS.Process, 'send' | 'on' | 'connected'>): B1Channel {
  return {
    connected: () => proc.connected === true,
    send: (frame) => {
      proc.send?.(frame)
    },
    onMessage: (listener) => {
      proc.on('message', listener)
    },
    onDisconnect: (listener) => {
      proc.on('disconnect', listener)
    },
  }
}

export function createB1UpdateBridge(deps: { channel: B1Channel | null }): B1UpdateBridge {
  const { channel } = deps

  const acceptedListeners = new Set<(accepted: B1UpdateInstallAccepted) => void>()
  const installResultListeners = new Set<(frame: B1UpdateResultFrame & { action: 'install' }) => void>()
  const proxyHintListeners = new Set<(hint: B1UpdateProxyHint) => void>()
  const disconnectListeners = new Set<() => void>()
  let delegates: B1UpdateDelegates | null = null
  let started = false

  function safeSend(frame: unknown): void {
    if (!channel) return
    try {
      channel.send(frame)
    } catch (err) {
      // 降级策略：桥未就绪/已关闭时发送失败静默降级，不阻断更新主流程（结果经 RESULT 帧或超时路径可见）
      console.warn('[b1-bridge] send failed:', toErrorMessage(err))
    }
  }

  async function runCheckDelegate(requestId: string | undefined, pending: Promise<{ checkResult: UpdateCheckResult }> | undefined): Promise<void> {
    try {
      if (!pending) throw new Error('update delegates not registered')
      const { checkResult } = await pending
      safeSend({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'success', checkResult, resultRef: null, error: null, ...(requestId !== undefined ? { requestId } : {}) })
    } catch (err) {
      const errorCode = errorCodeOf(err)
      safeSend({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'failure', checkResult: null, resultRef: null, error: { message: toErrorMessage(err), ...(errorCode ? { errorCode } : {}) } satisfies UpdateErrorInfo, ...(requestId !== undefined ? { requestId } : {}) })
    }
  }

  async function runDownloadDelegate(requestId: string | undefined, pending: Promise<{ resultRef: B1UpdateResultRef }> | undefined): Promise<void> {
    try {
      if (!pending) throw new Error('update delegates not registered')
      const { resultRef } = await pending
      safeSend({ type: B1_UPDATE_RESULT_TYPE, action: 'download', outcome: 'success', checkResult: null, resultRef, error: null, ...(requestId !== undefined ? { requestId } : {}) })
    } catch (err) {
      const errorCode = errorCodeOf(err)
      safeSend({ type: B1_UPDATE_RESULT_TYPE, action: 'download', outcome: 'failure', checkResult: null, resultRef: null, error: { message: toErrorMessage(err), ...(errorCode ? { errorCode } : {}) } satisfies UpdateErrorInfo, ...(requestId !== undefined ? { requestId } : {}) })
    }
  }

  // ---- 帧分派器（有序短路：命中即消费返回 true，handleFrame 只做序编排） ----

  function dispatchCheckRequest(frame: unknown): boolean {
    if (!isB1UpdateCheckRequest(frame)) return false
    void runCheckDelegate(frame.requestId, delegates?.handleCheckRequest(frame.proxyUrl, frame.force))
    return true
  }

  function dispatchDownloadRequest(frame: unknown): boolean {
    if (!isB1UpdateDownloadRequest(frame)) return false
    void runDownloadDelegate(frame.requestId, delegates?.handleDownloadRequest(frame.version, frame.proxyUrl))
    return true
  }

  function dispatchInstallAccepted(frame: unknown): boolean {
    if (!isB1UpdateInstallAccepted(frame)) return false
    for (const listener of [...acceptedListeners]) listener(frame)
    return true
  }

  function dispatchResultFrame(frame: unknown): boolean {
    if (!isB1UpdateResultFrame(frame)) return false
    if (frame.action === 'install') {
      for (const listener of [...installResultListeners]) listener(frame as B1UpdateResultFrame & { action: 'install' })
      return true
    }
    console.warn(`[b1-bridge] direction-drift result frame (action=${frame.action}) from main, dropped`)
    return true
  }

  function dispatchProxyHint(frame: unknown): boolean {
    if (!isB1UpdateProxyHint(frame)) return false
    for (const listener of [...proxyHintListeners]) listener(frame)
    return true
  }

  /** 已知 B1 词汇但方向漂移的帧：登记后丢弃（drift 不静默）。 */
  function dispatchDirectionDriftFrame(frame: unknown): boolean {
    if (!isB1UpdateMessage(frame)) return false
    console.warn(`[b1-bridge] direction-drift ${frame.type} frame from main, dropped`)
    return true
  }

  /** 形残 download 请求（version 缺失）：回 failure RESULT 帧（带可用的 requestId）。 */
  function dispatchMalformedDownload(frame: unknown): void {
    if (!(isPlainRecord(frame) && frame.type === B1_UPDATE_DOWNLOAD_REQUEST_TYPE)) {
      console.warn('[b1-bridge] non-B1 frame from main, dropped')
      return
    }
    const badRequestId = typeof frame.requestId === 'string' && frame.requestId.length > 0 ? frame.requestId : undefined
    safeSend({ type: B1_UPDATE_RESULT_TYPE, action: 'download', outcome: 'failure', checkResult: null, resultRef: null, error: { message: 'malformed b1.update.download request (version missing)' } satisfies UpdateErrorInfo, ...(badRequestId !== undefined ? { requestId: badRequestId } : {}) })
  }

  function handleFrame(frame: unknown): void {
    if (dispatchCheckRequest(frame)) return
    if (dispatchDownloadRequest(frame)) return
    if (dispatchInstallAccepted(frame)) return
    if (dispatchResultFrame(frame)) return
    if (dispatchProxyHint(frame)) return
    if (dispatchDirectionDriftFrame(frame)) return
    dispatchMalformedDownload(frame)
  }

  return {
    start() {
      if (started || !channel) return
      started = true
      channel.onMessage((frame) => handleFrame(frame))
      channel.onDisconnect(() => {
        for (const listener of [...disconnectListeners]) listener()
      })
    },
    isConnected: () => channel?.connected() === true,
    sendInstallRequest: () => {
      safeSend({ type: B1_UPDATE_INSTALL_REQUEST_TYPE })
    },
    sendProgressFrame: (phase, progress) => {
      safeSend({ type: B1_UPDATE_PROGRESS_TYPE, phase, progress })
    },
    registerDelegates(next) {
      delegates = next
    },
    onInstallAccepted(listener) {
      acceptedListeners.add(listener)
      return () => acceptedListeners.delete(listener)
    },
    onInstallResult(listener) {
      installResultListeners.add(listener)
      return () => installResultListeners.delete(listener)
    },
    onProxyHint(listener) {
      proxyHintListeners.add(listener)
      return () => proxyHintListeners.delete(listener)
    },
    onDisconnected(listener) {
      disconnectListeners.add(listener)
      return () => disconnectListeners.delete(listener)
    },
  }
}
