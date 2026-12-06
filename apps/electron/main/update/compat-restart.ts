import type {
  CompatAnchor,
  CompatChainLink,
  CompatEntry,
  CompatFace,
  CompatManifest,
} from '@taiji/shared'
import { COMPATIBLE_RESTART_CAPABILITIES } from '@taiji/shared'

export type CompatDisposition = 'compatible' | 'incompatible' | 'missing' | 'no-entry' | 'invalid'

export type ResolvedCompatDisposition = {
  disposition: CompatDisposition
  entry?: CompatEntry
  errorCode?: 'COMPAT_MANIFEST_MISSING' | 'COMPAT_MANIFEST_INVALID' | 'COMPAT_FROM_ENTRY_MISSING'
}

export type CompatibleRestartContext = {
  fromVersion: string
  toVersion: string
}

/** 执行层接缝；绑定实现负责在 app.quit 前让 pi 进入渡口。 */
export interface CompatibleRestartHandler { // oe-exempt:20261201:framework:执行层接缝契约，holder 枝将提供第二实现
  onCompatibleRestart(context: CompatibleRestartContext): Promise<void>
}

/**
 * 默认绑定不执行额外动作，由 update-handlers 继续走现状全量重启。
 * 身份相等是「执行层未绑定」的判定依据，不能把默认实现报成保活。
 */
export const DEFAULT_COMPATIBLE_RESTART_HANDLER: CompatibleRestartHandler = {
  onCompatibleRestart: async () => {},
}

const VERSION = /^\d+\.\d+\.\d+$/
const SHA1 = /^[0-9a-f]{40}$/i
const SHA256 = /^[0-9a-f]{64}$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isFace(value: unknown): value is CompatFace {
  return isRecord(value)
    && typeof value.id === 'string'
    && typeof value.fromHash === 'string' && SHA1.test(value.fromHash)
    && (value.toHash === null || (typeof value.toHash === 'string' && SHA1.test(value.toHash)))
    && (value.decision === 'compatible' || value.decision === 'incompatible')
}

function isChainLink(value: unknown): value is CompatChainLink {
  return isRecord(value)
    && typeof value.fromVersion === 'string' && VERSION.test(value.fromVersion)
    && typeof value.toVersion === 'string' && VERSION.test(value.toVersion)
    && (value.decision === 'compatible' || value.decision === 'incompatible')
    && isStringArray(value.reasons)
    && value.source === 'computed'
    && typeof value.fastPath === 'boolean'
}

function isAnchor(value: unknown): value is CompatAnchor {
  return isRecord(value)
    && typeof value.tag === 'string'
    && (value.status === 'matched' || value.status === 'anchor-missing')
    && (value.commit === undefined || typeof value.commit === 'string')
}

function isEntryLinks(value: Record<string, unknown>) {
  return Array.isArray(value.faces) && value.faces.every(isFace)
    && Array.isArray(value.chain) && value.chain.every(isChainLink)
    && (value.anchors === undefined || (Array.isArray(value.anchors) && value.anchors.every(isAnchor)))
}

function isEntryHead(value: Record<string, unknown>) {
  return typeof value.fromVersion === 'string' && VERSION.test(value.fromVersion)
    && (value.decision === 'compatible' || value.decision === 'incompatible')
    && isStringArray(value.reasons)
    && typeof value.fastPath === 'boolean'
    && typeof value.reportHash === 'string' && SHA256.test(value.reportHash)
}

function isEntry(value: unknown): value is CompatEntry {
  // skipped 条目（历史端契约树缺失的跳过披露）与 scripts/compat/manifest.mjs 同强度。
  return isRecord(value)
    && (value.skipped === true
      ? typeof value.skippedReason === 'string' && value.skippedReason.length > 0
      : isEntryHead(value) && isEntryLinks(value))
}

function isPiAssets(value: unknown): boolean {
  return isRecord(value) && Object.values(value).every((asset) =>
    isRecord(asset) && typeof asset.integrity === 'string' && typeof asset.tarball === 'string')
}

function isManifest(value: unknown): value is CompatManifest {
  return isRecord(value)
    && value.schemaVersion === 1
    && value.canonicalVersion === 1
    && typeof value.generatedBy === 'string'
    && typeof value.fromRange === 'number' && Number.isInteger(value.fromRange) && value.fromRange >= 1
    && Array.isArray(value.entries) && value.entries.every(isEntry)
    && (value.commit === undefined || typeof value.commit === 'string')
    && (value.piVersion === undefined || typeof value.piVersion === 'string')
    && (value.piAssets === undefined || isPiAssets(value.piAssets))
}

/** 缺字段、损坏、无当前版本条目与条目被跳过（历史缺树披露）均不得默认兼容。 */
export function resolveCompatDisposition(
  compat: CompatManifest | undefined,
  currentVersion: string,
): ResolvedCompatDisposition {
  if (compat === undefined) return { disposition: 'missing', errorCode: 'COMPAT_MANIFEST_MISSING' }
  if (!isManifest(compat)) return { disposition: 'invalid', errorCode: 'COMPAT_MANIFEST_INVALID' }
  const normalized = currentVersion.startsWith('v') ? currentVersion.slice(1) : currentVersion
  const entry = compat.entries.find((candidate) => candidate.fromVersion === normalized)
  // skipped 条目不承载结论，与无条目同走 no-entry，保守处置。
  if (!entry || 'skipped' in entry) return { disposition: 'no-entry', errorCode: 'COMPAT_FROM_ENTRY_MISSING' }
  return { disposition: entry.decision, entry }
}

export type CompatRestartDisposition = {
  branch: 'compatible' | 'incompatible'
  errorCode?: ResolvedCompatDisposition['errorCode']
  handlerCalled: boolean
  fallback?: 'full-restart'
}

/** 升级确认后的唯一主进程处置入口；退出调度与日志由调用方注入。 */
export async function executeCompatRestartDisposition(deps: {
  compat: CompatManifest | undefined
  currentVersion: string
  toVersion: string
  handler?: CompatibleRestartHandler
  /** 非空即不进渡口、走全量重启；值是原因码，写进告警日志 */
  ferryBlockedReason?: string
  scheduleQuit: () => void
  warn?: (message: string) => void
}): Promise<CompatRestartDisposition> {
  const resolved = resolveCompatDisposition(deps.compat, deps.currentVersion)
  const warn = deps.warn ?? ((message: string) => console.warn(message))
  if (resolved.errorCode) warn(`[update] ${resolved.errorCode}`)
  let handlerCalled = false
  let fallback: 'full-restart' | undefined
  if (resolved.disposition === 'compatible' && resolved.entry) {
    if (deps.ferryBlockedReason !== undefined) {
      // 渡口的前提是新旧 pi 二进制字节相同（接口文档「渡口序列」第 2 步）。换了 pi 版本的
      // 升级即使进渡口，也会在新 main 的 attach 身份门被拒（sha-mismatch）后回落全量重启，
      // 不如直接走全量重启，日志如实留痕。
      fallback = 'full-restart'
      warn(`[update] COMPAT_FERRY_SKIPPED: ${deps.ferryBlockedReason}; fallback=full-restart`)
    } else if (deps.handler === undefined || deps.handler === DEFAULT_COMPATIBLE_RESTART_HANDLER) {
      fallback = 'full-restart'
      warn('[update] COMPAT_EXECUTION_LAYER_UNBOUND; fallback=full-restart')
    } else {
      try {
        await deps.handler.onCompatibleRestart({
          fromVersion: resolved.entry.fromVersion,
          toVersion: deps.toVersion,
        })
        handlerCalled = true
      } catch (error) {
        // handler 故障 fail-visible 留痕后仍调度退出（dmg-r2-3）：升级必须继续安装，
        // 退出调度不得因保活执行层异常被跳过——否则升级卡死在「已替换未退出」，
        // 用户没有出路。保活没走成的实情经 warn 如实呈现（pi 随全量重启退出）。
        fallback = 'full-restart'
        warn(`[update] COMPAT_RESTART_HANDLER_FAILED: ${String(error)}; fallback=full-restart`)
      }
    }
  }
  deps.scheduleQuit()
  return {
    branch: resolved.disposition === 'compatible' ? 'compatible' : 'incompatible',
    errorCode: resolved.errorCode,
    handlerCalled,
    fallback,
  }
}

/** 能力表为真且执行层已绑定才声称保活；默认绑定永远返回 false。 */
export function resolveCompatibleRestartCapability(
  platform: string,
  handler: CompatibleRestartHandler | undefined,
  capabilities: Readonly<Record<string, boolean>> = {},
): { keepsPiAlive: boolean } {
  const bound = handler !== undefined && handler !== DEFAULT_COMPATIBLE_RESTART_HANDLER
  return { keepsPiAlive: capabilities[platform] === true && bound }
}

/** 能力表由 shared 从文件系统事实派生；平台只作为查表键，不参与条件分支。 */
export function getCompatibleRestartCapability(
  handler: CompatibleRestartHandler | undefined,
  capabilities: Readonly<Record<string, boolean>> = COMPATIBLE_RESTART_CAPABILITIES,
): { keepsPiAlive: boolean } {
  return resolveCompatibleRestartCapability(process.platform, handler, capabilities)
}
