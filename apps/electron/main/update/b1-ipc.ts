import type { ChildProcess } from 'node:child_process'
import { B1_UPDATE_RESULT_TYPE, isB1UpdateInstallRequest, isB1UpdateMessage, isB1UpdateProgressFrame, isB1UpdateResultFrame, isPlainRecord } from '@taiji/shared'

type B1FrameListener = (frame: unknown) => void
type B1ChannelClearedListener = () => void
type B1RuntimeReadyListener = () => void

let runtimeChild: ChildProcess | null = null
const listeners = new Set<B1FrameListener>()
const channelClearedListeners = new Set<B1ChannelClearedListener>()
const runtimeReadyListeners = new Set<B1RuntimeReadyListener>()

export function setB1RuntimeChannel(child: ChildProcess): void {
  runtimeChild = child
}

export function clearB1RuntimeChannel(): void {
  runtimeChild = null
  for (const listener of [...channelClearedListeners]) listener()
}

export function notifyB1RuntimeReady(): void {
  for (const listener of [...runtimeReadyListeners]) listener()
}

export function onB1ChannelCleared(listener: B1ChannelClearedListener): () => void {
  channelClearedListeners.add(listener)
  return () => {
    channelClearedListeners.delete(listener)
  }
}

export function onB1RuntimeReady(listener: B1RuntimeReadyListener): () => void {
  runtimeReadyListeners.add(listener)
  return () => {
    runtimeReadyListeners.delete(listener)
  }
}

export function dispatchB1Frame(frame: unknown): void {
  for (const listener of [...listeners]) listener(frame)
}

export function onB1Frame(listener: B1FrameListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function sendB1FrameToRuntime(frame: unknown): boolean {
  const child = runtimeChild
  if (!child || child.exitCode !== null || child.signalCode !== null || child.connected !== true) return false
  try {
    return child.send(frame as never)
  } catch {
    return false
  }
}

export type B1FrameVerdict = 'accepted' | 'direction-drift' | 'stale-generation' | 'ignored'

export function acceptB1RuntimeFrame(frame: unknown, sender?: ChildProcess): B1FrameVerdict {
  if (sender !== undefined && sender !== runtimeChild) {
    console.warn('[runtime] stale-generation B1 frame from previous runtime child — dropped')
    return 'stale-generation'
  }
  if (isB1UpdateInstallRequest(frame) || isB1UpdateProgressFrame(frame)) {
    dispatchB1Frame(frame)
    return 'accepted'
  }
  if (isB1UpdateResultFrame(frame) && (frame.action === 'check' || frame.action === 'download')) {
    dispatchB1Frame(frame)
    return 'accepted'
  }
  if (isB1UpdateMessage(frame)) {
    const action = isPlainRecord(frame) && frame.type === B1_UPDATE_RESULT_TYPE ? ` result(action=${String(frame.action)})` : ''
    console.warn(`[runtime] direction-drift B1 frame from runtime (type=${String((frame as { type?: unknown }).type)}${action}) — dropped`)
    return 'direction-drift'
  }
  return 'ignored'
}
