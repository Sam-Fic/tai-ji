import type { UpdateStage, LatestReleaseInfo } from './update'
import type { ClientMessageType, ServerMessageType } from './protocol'

export const UPDATE_STATUS_FRAME_TYPE = 'update.status' as const satisfies ClientMessageType
export const UPDATE_CHECK_FRAME_TYPE = 'update.check' as const satisfies ClientMessageType
export const UPDATE_DOWNLOAD_FRAME_TYPE = 'update.download' as const satisfies ClientMessageType
export const UPDATE_INSTALL_FRAME_TYPE = 'update.install' as const satisfies ClientMessageType

export const UPDATE_CLIENT_FRAME_TYPES = [
  UPDATE_STATUS_FRAME_TYPE,
  UPDATE_CHECK_FRAME_TYPE,
  UPDATE_DOWNLOAD_FRAME_TYPE,
  UPDATE_INSTALL_FRAME_TYPE,
] as const

export const UPDATE_PROGRESS_FRAME_TYPE = 'update.progress' as const satisfies ServerMessageType
export const UPDATE_ERROR_FRAME_TYPE = 'update.error' as const satisfies ServerMessageType

export const UPDATE_SERVER_FRAME_TYPES = [
  UPDATE_PROGRESS_FRAME_TYPE,
  UPDATE_ERROR_FRAME_TYPE,
] as const

export const UPDATE_PHASES = [
  'idle',
  'checking',
  'available',
  'downloading',
  'downloaded',
  'replacing',
  'restarting',
  'error',
] as const

export type UpdatePhase = (typeof UPDATE_PHASES)[number]

export const UPDATE_TRANSITION_EVENTS = [
  'checkStart',
  'checkFound',
  'checkNotFound',
  'checkFailed',
  'downloadStart',
  'downloadDone',
  'downloadFailed',
  'installStart',
  'installReplaced',
  'installDone',
  'installFailed',
] as const

export type UpdateTransitionEvent = (typeof UPDATE_TRANSITION_EVENTS)[number]

export const UPDATE_PHASE_TRANSITIONS: Readonly<{
  [K in UpdatePhase]: Partial<Record<UpdateTransitionEvent, UpdatePhase>>
}> = {
  idle: { checkStart: 'checking' },
  checking: { checkFound: 'available', checkNotFound: 'idle', checkFailed: 'error' },
  available: { checkStart: 'checking', downloadStart: 'downloading' },
  downloading: { downloadDone: 'downloaded', downloadFailed: 'error' },
  downloaded: { checkStart: 'checking', installStart: 'replacing' },
  replacing: { installReplaced: 'restarting', installDone: 'idle', installFailed: 'error' },
  restarting: { installDone: 'idle', installFailed: 'error' },
  error: { checkStart: 'checking', downloadStart: 'downloading', installStart: 'replacing' },
}

export function applyUpdatePhaseTransition(from: UpdatePhase, event: UpdateTransitionEvent): UpdatePhase | null {
  const target = UPDATE_PHASE_TRANSITIONS[from][event]
  return target === undefined ? null : target
}

export interface UpdateProgress { // oe-exempt:20261228:framework:WS 协议载体接口——跨进程/跨包契约形状，接口先立、单实现常态
  percent: number
  bytes?: number
}

export interface UpdateErrorInfo { // oe-exempt:20261228:framework:WS 协议载体接口——跨进程/跨包契约形状，接口先立、单实现常态
  message: string
  errorCode?: string
  suggestion?: string
}

export const UPDATE_PROGRESS_PHASES = ['downloading', 'replacing', 'restarting'] as const satisfies readonly UpdateStage[]

export type _AssertUpdateProgressPhasesCoverStage = UpdateStage extends (typeof UPDATE_PROGRESS_PHASES)[number] ? true : never

export interface UpdateProgressFrame { // oe-exempt:20261228:framework:WS 协议载体接口——跨进程/跨包契约形状，接口先立、单实现常态
  phase: UpdateStage
  progress: UpdateProgress
}

export interface UpdateActionReceipt { // oe-exempt:20261228:framework:WS 协议载体接口——跨进程/跨包契约形状，接口先立、单实现常态
  accepted: true
  version: string
  piOnly?: boolean
}

export interface UpdateStatusSnapshotBase { // oe-exempt:20261228:framework:WS 协议载体接口——跨进程/跨包契约形状，接口先立、单实现常态
  currentVersion: string
  latestRelease: LatestReleaseInfo | null
  preloadedVersion: string | null
  rateLimited: boolean
}

export type UpdateStatusSnapshot =
  | (UpdateStatusSnapshotBase & { phase: 'downloading'; progress: UpdateProgress; error: null })
  | (UpdateStatusSnapshotBase & { phase: 'error'; error: UpdateErrorInfo })
  | (UpdateStatusSnapshotBase & { phase: Exclude<UpdatePhase, 'downloading' | 'error'>; error: null })

export type UpdateErrorSnapshot = Extract<UpdateStatusSnapshot, { phase: 'error' }>

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 进度百分比上界（percent ∈ [0, PROGRESS_PERCENT_MAX]）。 */
const PROGRESS_PERCENT_MAX = 100

export function isUpdateProgress(value: unknown): value is UpdateProgress {
  if (!isPlainObject(value)) return false
  const { percent, bytes } = value
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > PROGRESS_PERCENT_MAX) return false
  if (bytes !== undefined && (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0)) return false
  return true
}

function isUpdateErrorInfo(value: unknown): value is UpdateErrorInfo {
  if (!isPlainObject(value)) return false
  if (typeof value.message !== 'string' || value.message.length === 0) return false
  if (value.errorCode !== undefined && typeof value.errorCode !== 'string') return false
  if (value.suggestion !== undefined && typeof value.suggestion !== 'string') return false
  return true
}

function isUpdateSnapshotCore(value: Record<string, unknown>): boolean {
  if (typeof value.currentVersion !== 'string') return false
  if (value.latestRelease !== null) {
    if (!isPlainObject(value.latestRelease) || typeof (value.latestRelease as Record<string, unknown>).version !== 'string') return false
  }
  if (value.preloadedVersion !== null && typeof value.preloadedVersion !== 'string') return false
  return typeof value.rateLimited === 'boolean'
}

export function isUpdateStatusSnapshot(value: unknown): value is UpdateStatusSnapshot {
  if (!isPlainObject(value) || !isUpdateSnapshotCore(value)) return false
  if (value.phase === 'downloading') return value.error === null && isUpdateProgress(value.progress)
  if (value.phase === 'error') return isUpdateErrorInfo(value.error)
  return UPDATE_PHASES.includes(value.phase as UpdatePhase) && value.error === null
}

export function isUpdateErrorSnapshot(value: unknown): value is UpdateErrorSnapshot {
  return isUpdateStatusSnapshot(value) && (value as { phase: unknown }).phase === 'error'
}

export function isUpdateProgressFrame(value: unknown): value is UpdateProgressFrame {
  if (!isPlainObject(value)) return false
  if (!(UPDATE_PROGRESS_PHASES as readonly string[]).includes(value.phase as string)) return false
  return isUpdateProgress(value.progress)
}

export function isUpdateActionReceipt(value: unknown): value is UpdateActionReceipt {
  if (!isPlainObject(value)) return false
  if (value.accepted !== true || typeof value.version !== 'string' || value.version.length === 0) return false
  return value.piOnly === undefined || typeof value.piOnly === 'boolean'
}

export interface UpdateCheckRequestPayload { // oe-exempt:20261228:framework:WS 协议载体接口——跨进程/跨包契约形状，接口先立、单实现常态
  force?: boolean
}

export function isUpdateCheckRequestPayload(value: unknown): value is UpdateCheckRequestPayload {
  if (!isPlainObject(value)) return false
  if (Object.keys(value).some((key) => key !== 'force')) return false
  return value.force === undefined || typeof value.force === 'boolean'
}

export function isUpdateRpcRequestPayload(value: unknown): value is Record<string, never> {
  return isPlainObject(value) && Object.keys(value).length === 0
}
