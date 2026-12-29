import type { B1UpdateInstallAccepted, B1UpdateResultFrame, B1UpdateResultRef, UpdateCheckResult, UpdateErrorInfo, UpdateProgress, UpdateStage } from '@taiji/shared'
import {
  B1_UPDATE_DOWNLOAD_REQUEST_TYPE,
  B1_UPDATE_INSTALL_REQUEST_TYPE,
  B1_UPDATE_PROGRESS_TYPE,
  B1_UPDATE_RESULT_TYPE,
  isB1UpdateCheckRequest,
  isB1UpdateDownloadRequest,
  isB1UpdateInstallAccepted,
  isB1UpdateMessage,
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
  handleCheckRequest(proxyUrl?: string): Promise<{ checkResult: UpdateCheckResult }>
  handleDownloadRequest(version: string, proxyUrl?: string): Promise<{ resultRef: B1UpdateResultRef }>
}

export interface B1UpdateBridge { // oe-exempt:20261228:framework:B1 runtime 侧收发出口契约（orchestrator/L2 消费，接口先立）
  start(): void
  isConnected(): boolean
  sendInstallRequest(): void
  sendProgressFrame(phase: UpdateStage, progress: UpdateProgress): void
  sendResultFrame(frame: B1UpdateResultFrame): void
  registerDelegates(delegates: B1UpdateDelegates): void
  onInstallAccepted(listener: (accepted: B1UpdateInstallAccepted) => void): () => void
  onInstallResult(listener: (frame: B1UpdateResultFrame & { action: 'install' }) => void): () => void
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
  const disconnectListeners = new Set<() => void>()
  let delegates: B1UpdateDelegates | null = null
  let started = false

  function safeSend(frame: unknown): void {
    if (!channel) return
    try {
      channel.send(frame)
    } catch (err) {
      console.warn('[b1-bridge] send failed:', toErrorMessage(err))
    }
  }

  function sendFailureResult(action: 'check' | 'download', message: string, errorCode?: string): void {
    safeSend({
      type: B1_UPDATE_RESULT_TYPE,
      action,
      outcome: 'failure',
      checkResult: null,
      resultRef: null,
      error: { message, ...(errorCode ? { errorCode } : {}) } satisfies UpdateErrorInfo,
    })
  }

  async function runCheckDelegate(pending: Promise<{ checkResult: UpdateCheckResult }> | undefined): Promise<void> {
    try {
      if (!pending) throw new Error('update delegates not registered')
      const { checkResult } = await pending
      safeSend({ type: B1_UPDATE_RESULT_TYPE, action: 'check', outcome: 'success', checkResult, resultRef: null, error: null })
    } catch (err) {
      sendFailureResult('check', toErrorMessage(err), errorCodeOf(err))
    }
  }

  async function runDownloadDelegate(pending: Promise<{ resultRef: B1UpdateResultRef }> | undefined): Promise<void> {
    try {
      if (!pending) throw new Error('update delegates not registered')
      const { resultRef } = await pending
      safeSend({ type: B1_UPDATE_RESULT_TYPE, action: 'download', outcome: 'success', checkResult: null, resultRef, error: null })
    } catch (err) {
      sendFailureResult('download', toErrorMessage(err), errorCodeOf(err))
    }
  }

  function handleFrame(frame: unknown): void {
    if (isB1UpdateCheckRequest(frame)) {
      void runCheckDelegate(delegates?.handleCheckRequest(frame.proxyUrl))
      return
    }
    if (isB1UpdateDownloadRequest(frame)) {
      void runDownloadDelegate(delegates?.handleDownloadRequest(frame.version, frame.proxyUrl))
      return
    }
    if (isB1UpdateInstallAccepted(frame)) {
      for (const listener of [...acceptedListeners]) listener(frame)
      return
    }
    if (isB1UpdateResultFrame(frame)) {
      if (frame.action === 'install') {
        for (const listener of [...installResultListeners]) listener(frame as B1UpdateResultFrame & { action: 'install' })
        return
      }
      console.warn(`[b1-bridge] direction-drift result frame (action=${frame.action}) from main, dropped`)
      return
    }
    if (isB1UpdateMessage(frame)) {
      console.warn(`[b1-bridge] direction-drift ${frame.type} frame from main, dropped`)
      return
    }
    if (isPlainRecord(frame) && frame.type === B1_UPDATE_DOWNLOAD_REQUEST_TYPE) {
      sendFailureResult('download', 'malformed b1.update.download request (version missing)')
      return
    }
    console.warn('[b1-bridge] non-B1 frame from main, dropped')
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
    sendResultFrame: (frame) => {
      safeSend(frame)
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
    onDisconnected(listener) {
      disconnectListeners.add(listener)
      return () => disconnectListeners.delete(listener)
    },
  }
}
