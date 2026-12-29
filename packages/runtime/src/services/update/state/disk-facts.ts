import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { compare } from 'compare-versions'
import type { LatestReleaseInfo } from '@taiji/shared'
import { resolveUpdateDir } from '../download/update-paths.js'
import { probeRegularFile } from '../pi/read-regular-file.js'
import type { UpdateResultStatus } from '../download/types.js'

const UPDATE_RESULT_FILE_NAME = 'update-result.json'
const PENDING_UPDATE_FILE_NAME = 'pending-update.json'

const UPDATE_RESULT_STATUSES: readonly UpdateResultStatus[] = [
  'done',
  'failed',
  'replacing',
  'rolled-back',
  'no-op',
]

export interface UpdateResultFact { // oe-exempt:20261228:framework:迁移域数据形状契约（main update/ 整迁单实现常态，接口先立）
  status: UpdateResultStatus
  version?: unknown
  error?: unknown
}

export type DiskFact<T> =
  | { kind: 'absent' }
  | { kind: 'ok'; value: T }
  | { kind: 'corrupt'; reason: string }

export function getUpdateResultFile(updateDir?: string): string {
  return join(updateDir ?? resolveUpdateDir(), UPDATE_RESULT_FILE_NAME)
}

export function getPendingUpdateFile(updateDir?: string): string {
  return join(updateDir ?? resolveUpdateDir(), PENDING_UPDATE_FILE_NAME)
}

function describeError(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function readJsonFact(filePath: string): DiskFact<unknown> {
  const probe = probeRegularFile(filePath, 'update-disk-fact')
  if (probe === 'missing') return { kind: 'absent' }
  if (probe !== 'regular') return { kind: 'corrupt', reason: 'not a regular file' }
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf-8')
  } catch (err) {
    return { kind: 'corrupt', reason: `read failed: ${describeError(err)}` }
  }
  try {
    return { kind: 'ok', value: JSON.parse(raw) as unknown }
  } catch (err) {
    return { kind: 'corrupt', reason: `parse failed: ${describeError(err)}` }
  }
}

export function readUpdateResult(updateDir?: string): DiskFact<UpdateResultFact> {
  const fact = readJsonFact(getUpdateResultFile(updateDir))
  if (fact.kind !== 'ok') return fact
  const value = fact.value
  if (!value || typeof value !== 'object') return { kind: 'corrupt', reason: 'not an object' }
  const status = (value as Record<string, unknown>).status
  if (typeof status !== 'string' || !UPDATE_RESULT_STATUSES.includes(status as UpdateResultStatus)) {
    return { kind: 'corrupt', reason: `illegal status: ${String(status)}` }
  }
  const data = value as Record<string, unknown>
  return {
    kind: 'ok',
    value: { status: status as UpdateResultStatus, version: data.version, error: data.error },
  }
}

function isPendingUpdateData(value: unknown): value is { release: LatestReleaseInfo; at: string } {
  if (!value || typeof value !== 'object') return false
  const obj = value as Record<string, unknown>
  const release = obj.release
  if (!release || typeof release !== 'object') return false
  const rel = release as Record<string, unknown>
  return (
    typeof obj.at === 'string' &&
    typeof rel.version === 'string' &&
    typeof rel.tagName === 'string' &&
    typeof rel.releaseNotes === 'string' &&
    typeof rel.publishedAt === 'string' &&
    typeof rel.htmlUrl === 'string' &&
    typeof rel.assets === 'object' &&
    rel.assets !== null
  )
}

export function clearPendingUpdate(updateDir?: string): void {
  try {
    const file = getPendingUpdateFile(updateDir)
    if (existsSync(file)) unlinkSync(file)
  } catch (err) {
    // best-effort：清除失败只留残留，下次读取校验失败会再清
    console.warn('[pending-update] clear failed:', err)
  }
}

export function readPendingRelease(currentVersion: string, updateDir?: string): DiskFact<LatestReleaseInfo> {
  const fact = readJsonFact(getPendingUpdateFile(updateDir))
  if (fact.kind === 'absent') return fact
  if (fact.kind === 'corrupt') {
    console.warn('[pending-update] parse failed, clearing:', fact.reason)
    clearPendingUpdate(updateDir)
    return { kind: 'absent' }
  }
  if (!isPendingUpdateData(fact.value)) {
    console.warn('[pending-update] invalid schema, clearing')
    clearPendingUpdate(updateDir)
    return { kind: 'absent' }
  }
  const release = fact.value.release
  try {
    if (compare(currentVersion, release.version, '>=')) {
      clearPendingUpdate(updateDir)
      return { kind: 'absent' }
    }
  } catch (err) {
    // 版本号非 semver 无法比较：保守保留标志不误删，让用户自行决定是否升级
    console.warn('[pending-update] version compare failed, keeping flag:', err)
  }
  return { kind: 'ok', value: release }
}
