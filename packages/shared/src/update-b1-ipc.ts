import type { UpdateCheckResult, UpdateStage } from './update.ts'
import type { UpdateActionReceipt, UpdateErrorInfo, UpdateProgress } from './update-domain.ts'
import { isUpdateActionReceipt, isUpdateProgressFrame } from './update-domain.ts'
import { isPlainRecord } from './record-guards.ts'

export const B1_UPDATE_CHECK_REQUEST_TYPE = 'b1.update.check' as const
export const B1_UPDATE_DOWNLOAD_REQUEST_TYPE = 'b1.update.download' as const
export const B1_UPDATE_INSTALL_REQUEST_TYPE = 'b1.update.install' as const
export const B1_UPDATE_INSTALL_ACCEPTED_TYPE = 'b1.update.install.accepted' as const
export const B1_UPDATE_RESULT_TYPE = 'b1.update.result' as const
export const B1_UPDATE_PROGRESS_TYPE = 'b1.update.progress' as const
export const B1_UPDATE_PROXY_HINT_TYPE = 'b1.update.proxy' as const

export const B1_UPDATE_MESSAGE_TYPES = [
  B1_UPDATE_CHECK_REQUEST_TYPE,
  B1_UPDATE_DOWNLOAD_REQUEST_TYPE,
  B1_UPDATE_INSTALL_REQUEST_TYPE,
  B1_UPDATE_INSTALL_ACCEPTED_TYPE,
  B1_UPDATE_RESULT_TYPE,
  B1_UPDATE_PROGRESS_TYPE,
  B1_UPDATE_PROXY_HINT_TYPE,
] as const

export type B1UpdateMessageType = (typeof B1_UPDATE_MESSAGE_TYPES)[number]

export const B1_UPDATE_FRAME_DIRECTIONS = ['main-to-runtime', 'runtime-to-main'] as const

export type B1UpdateFrameDirection = (typeof B1_UPDATE_FRAME_DIRECTIONS)[number]

export const B1_MAIN_TO_RUNTIME_MESSAGE_TYPES = [
  B1_UPDATE_CHECK_REQUEST_TYPE,
  B1_UPDATE_DOWNLOAD_REQUEST_TYPE,
  B1_UPDATE_INSTALL_ACCEPTED_TYPE,
  B1_UPDATE_PROXY_HINT_TYPE,
] as const

export const B1_RUNTIME_TO_MAIN_MESSAGE_TYPES = [
  B1_UPDATE_INSTALL_REQUEST_TYPE,
  B1_UPDATE_PROGRESS_TYPE,
] as const

export const B1_UPDATE_ACTIONS = ['check', 'download', 'install'] as const

export type B1UpdateAction = (typeof B1_UPDATE_ACTIONS)[number]

export const B1_RESULT_ACTION_DIRECTIONS: Readonly<Record<B1UpdateAction, B1UpdateFrameDirection>> = {
  check: 'runtime-to-main',
  download: 'runtime-to-main',
  install: 'main-to-runtime',
}

export const B1_UPDATE_OUTCOMES = ['success', 'failure'] as const

export type B1UpdateOutcome = (typeof B1_UPDATE_OUTCOMES)[number]

export const B1_UPDATE_RESULT_REF_KINDS = ['update-result-json', 'preloaded-json'] as const

export type B1UpdateResultRefKind = (typeof B1_UPDATE_RESULT_REF_KINDS)[number]

export interface B1UpdateResultRef { // oe-exempt:20261228:framework:B1 协议载体接口——跨进程/跨包契约形状，接口先立、单实现常态
  kind: B1UpdateResultRefKind
  path: string
}

export interface B1UpdateCheckRequest { // oe-exempt:20261228:framework:B1 协议载体接口——跨进程/跨包契约形状，接口先立、单实现常态
  type: typeof B1_UPDATE_CHECK_REQUEST_TYPE
  proxyUrl?: string
  force?: boolean
  requestId?: string
}

export interface B1UpdateDownloadRequest { // oe-exempt:20261228:framework:B1 协议载体接口——跨进程/跨包契约形状，接口先立、单实现常态
  type: typeof B1_UPDATE_DOWNLOAD_REQUEST_TYPE
  version: string
  proxyUrl?: string
  requestId?: string
}

export interface B1UpdateProxyHint { // oe-exempt:20261228:framework:B1 协议载体接口——跨进程/跨包契约形状，接口先立、单实现常态
  type: typeof B1_UPDATE_PROXY_HINT_TYPE
  proxyUrl?: string
}

export interface B1UpdateInstallRequest { // oe-exempt:20261228:framework:B1 协议载体接口——跨进程/跨包契约形状，接口先立、单实现常态
  type: typeof B1_UPDATE_INSTALL_REQUEST_TYPE
}

export interface B1UpdateInstallAccepted extends UpdateActionReceipt { // oe-exempt:20261228:framework:B1 协议载体接口——跨进程/跨包契约形状，接口先立、单实现常态
  type: typeof B1_UPDATE_INSTALL_ACCEPTED_TYPE
  piOnly: boolean
}

export interface B1UpdateProgressFrame { // oe-exempt:20261228:framework:B1 协议载体接口——跨进程/跨包契约形状，接口先立、单实现常态
  type: typeof B1_UPDATE_PROGRESS_TYPE
  phase: UpdateStage
  progress: UpdateProgress
}

export type B1UpdateResultFrame =
  | { type: typeof B1_UPDATE_RESULT_TYPE; action: 'check'; outcome: 'success'; checkResult: UpdateCheckResult; resultRef: null; error: null; requestId?: string }
  | { type: typeof B1_UPDATE_RESULT_TYPE; action: 'check'; outcome: 'failure'; checkResult: null; resultRef: null; error: UpdateErrorInfo; requestId?: string }
  | { type: typeof B1_UPDATE_RESULT_TYPE; action: 'download'; outcome: 'success'; checkResult: null; resultRef: B1UpdateResultRef; error: null; requestId?: string }
  | { type: typeof B1_UPDATE_RESULT_TYPE; action: 'download'; outcome: 'failure'; checkResult: null; resultRef: null; error: UpdateErrorInfo; requestId?: string }
  | { type: typeof B1_UPDATE_RESULT_TYPE; action: 'install'; outcome: 'success'; checkResult: null; resultRef: B1UpdateResultRef; error: null; piOnly?: boolean }
  | { type: typeof B1_UPDATE_RESULT_TYPE; action: 'install'; outcome: 'failure'; checkResult: null; resultRef: null; error: UpdateErrorInfo; piOnly?: boolean }

export type B1UpdateMessage =
  | B1UpdateCheckRequest
  | B1UpdateDownloadRequest
  | B1UpdateInstallRequest
  | B1UpdateInstallAccepted
  | B1UpdateResultFrame
  | B1UpdateProgressFrame

function isOptionalProxyUrl(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && value.length > 0)
}

function isOptionalRequestId(value: unknown): boolean {
  return value === undefined || (typeof value === 'string' && value.length > 0)
}

function isOptionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === 'boolean'
}

function isOptionalPiOnly(value: unknown): boolean {
  return isOptionalBoolean(value)
}

function isUpdateErrorInfoShape(value: unknown): value is UpdateErrorInfo {
  if (!isPlainRecord(value)) return false
  if (typeof value.message !== 'string' || value.message.length === 0) return false
  if (value.errorCode !== undefined && typeof value.errorCode !== 'string') return false
  if (value.suggestion !== undefined && typeof value.suggestion !== 'string') return false
  return true
}

export function isB1UpdateCheckResult(value: unknown): value is UpdateCheckResult {
  if (!isPlainRecord(value)) return false
  if (typeof value.rateLimited !== 'boolean') return false
  if (value.info === null) return true
  return isPlainRecord(value.info) && typeof value.info.version === 'string'
}

export function isB1UpdateResultRef(value: unknown): value is B1UpdateResultRef {
  if (!isPlainRecord(value)) return false
  if (!(B1_UPDATE_RESULT_REF_KINDS as readonly string[]).includes(value.kind as string)) return false
  return typeof value.path === 'string' && value.path.length > 0
}

export function isB1UpdateCheckRequest(value: unknown): value is B1UpdateCheckRequest {
  return isPlainRecord(value) && value.type === B1_UPDATE_CHECK_REQUEST_TYPE && isOptionalProxyUrl(value.proxyUrl) && isOptionalBoolean(value.force) && isOptionalRequestId(value.requestId)
}

export function isB1UpdateDownloadRequest(value: unknown): value is B1UpdateDownloadRequest {
  return (
    isPlainRecord(value) &&
    value.type === B1_UPDATE_DOWNLOAD_REQUEST_TYPE &&
    typeof value.version === 'string' &&
    value.version.length > 0 &&
    isOptionalProxyUrl(value.proxyUrl) &&
    isOptionalRequestId(value.requestId)
  )
}

export function isB1UpdateProxyHint(value: unknown): value is B1UpdateProxyHint {
  return isPlainRecord(value) && value.type === B1_UPDATE_PROXY_HINT_TYPE && isOptionalProxyUrl(value.proxyUrl)
}

export function isB1UpdateInstallRequest(value: unknown): value is B1UpdateInstallRequest {
  return isPlainRecord(value) && value.type === B1_UPDATE_INSTALL_REQUEST_TYPE
}

export function isB1UpdateInstallAccepted(value: unknown): value is B1UpdateInstallAccepted {
  if (!isPlainRecord(value) || value.type !== B1_UPDATE_INSTALL_ACCEPTED_TYPE) return false
  if (!isUpdateActionReceipt(value)) return false
  return typeof value.piOnly === 'boolean'
}

export function isB1UpdateProgressFrame(value: unknown): value is B1UpdateProgressFrame {
  if (!isPlainRecord(value) || value.type !== B1_UPDATE_PROGRESS_TYPE) return false
  return isUpdateProgressFrame(value)
}

export function isB1UpdateResultFrame(value: unknown): value is B1UpdateResultFrame {
  if (!isPlainRecord(value) || value.type !== B1_UPDATE_RESULT_TYPE) return false
  if (!(B1_UPDATE_ACTIONS as readonly string[]).includes(value.action as string)) return false
  if (!(B1_UPDATE_OUTCOMES as readonly string[]).includes(value.outcome as string)) return false
  const action = value.action as B1UpdateAction
  const outcome = value.outcome as B1UpdateOutcome
  if (!isOptionalRequestId(value.requestId)) return false
  if (outcome === 'success') {
    if (value.error !== null) return false
    if (!isOptionalPiOnly(value.piOnly)) return false
    if (action === 'check') return value.resultRef === null && isB1UpdateCheckResult(value.checkResult)
    return value.checkResult === null && isB1UpdateResultRef(value.resultRef)
  }
  if (!isOptionalPiOnly(value.piOnly)) return false
  return value.checkResult === null && value.resultRef === null && isUpdateErrorInfoShape(value.error)
}

export function isB1UpdateMessage(value: unknown): value is B1UpdateMessage {
  if (!isPlainRecord(value) || typeof value.type !== 'string') return false
  switch (value.type) {
    case B1_UPDATE_CHECK_REQUEST_TYPE:
      return isB1UpdateCheckRequest(value)
    case B1_UPDATE_DOWNLOAD_REQUEST_TYPE:
      return isB1UpdateDownloadRequest(value)
    case B1_UPDATE_INSTALL_REQUEST_TYPE:
      return isB1UpdateInstallRequest(value)
    case B1_UPDATE_INSTALL_ACCEPTED_TYPE:
      return isB1UpdateInstallAccepted(value)
    case B1_UPDATE_RESULT_TYPE:
      return isB1UpdateResultFrame(value)
    case B1_UPDATE_PROGRESS_TYPE:
      return isB1UpdateProgressFrame(value)
    case B1_UPDATE_PROXY_HINT_TYPE:
      return isB1UpdateProxyHint(value)
    default:
      return false
  }
}
