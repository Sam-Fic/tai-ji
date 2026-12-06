// Release manifest 校验（CLI 侧）。与 main 侧 `apps/electron/main/update/compat-restart.ts`
// 的 `isManifest` 必须同一判定强度：release 门禁（T15 / B-C2）与用户侧升级消费的是同一份
// compat 结构，CLI 侧放行而 main 侧判 invalid 会让畸形 manifest 发到线上（G3-C7-3）。
// 本文件是判定的单源描述，main 侧按其字段集复述；改动任一侧必须同步另一侧与 fixture。
const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isStringArray = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string')
const VERSION = /^\d+\.\d+\.\d+$/
const SHA256 = /^[0-9a-f]{64}$/i

function isFace(entry) {
  return isRecord(entry)
    && typeof entry.id === 'string'
    && typeof entry.decision === 'string'
    && typeof entry.fromHash === 'string'
    && (entry.toHash === null || typeof entry.toHash === 'string')
    && typeof entry.fastPath === 'boolean'
}

function isChainLink(link) {
  return isRecord(link)
    && typeof link.fromVersion === 'string' && VERSION.test(link.fromVersion)
    && typeof link.toVersion === 'string' && VERSION.test(link.toVersion)
    && (link.decision === 'compatible' || link.decision === 'incompatible')
    && isStringArray(link.reasons)
    && link.source === 'computed'
    && typeof link.fastPath === 'boolean'
}

function isAnchor(anchor) {
  return isRecord(anchor)
    && typeof anchor.tag === 'string'
    && (anchor.status === 'matched' || anchor.status === 'anchor-missing')
    && (anchor.commit === undefined || typeof anchor.commit === 'string')
}

function isEntryLinks(entry) {
  return Array.isArray(entry.faces) && entry.faces.every(isFace)
    && Array.isArray(entry.chain) && entry.chain.every(isChainLink)
    && (entry.anchors === undefined || (Array.isArray(entry.anchors) && entry.anchors.every(isAnchor)))
}

function isEntryHead(entry) {
  return isRecord(entry)
    && typeof entry.fromVersion === 'string' && VERSION.test(entry.fromVersion)
    && (entry.decision === 'compatible' || entry.decision === 'incompatible')
    && isStringArray(entry.reasons)
    && typeof entry.fastPath === 'boolean'
    && typeof entry.reportHash === 'string' && SHA256.test(entry.reportHash)
}

function isEntry(entry) {
  // skipped 条目（历史端契约树缺失的跳过披露）只承载 fromVersion + skippedReason，
  // 不承载兼容性结论；与 main 侧 compat-restart.ts 的 isEntry 同强度同步演化。
  if (!isRecord(entry)) return false
  if (entry.skipped === true) return typeof entry.skippedReason === 'string' && entry.skippedReason.length > 0
  return isEntryHead(entry) && isEntryLinks(entry)
}

function isPiAssets(value) {
  return isRecord(value) && Object.values(value).every((asset) =>
    isRecord(asset) && typeof asset.integrity === 'string' && typeof asset.tarball === 'string')
}

// compat 段本体（schemaVersion/canonicalVersion/generatedBy/fromRange/entries）。
function isCompatCore(compat) {
  return compat.schemaVersion === 1 && compat.canonicalVersion === 1
    && typeof compat.generatedBy === 'string'
    && typeof compat.fromRange === 'number' && Number.isInteger(compat.fromRange) && compat.fromRange >= 1
    && Array.isArray(compat.entries) && compat.entries.every(isEntry)
}

// 可选字段（commit/piVersion/piAssets）：缺席合法，在场必须类型正确。
function hasValidCompatOptionalFields(compat) {
  return (compat.commit === undefined || typeof compat.commit === 'string')
    && (compat.piVersion === undefined || typeof compat.piVersion === 'string')
    && (compat.piAssets === undefined || isPiAssets(compat.piAssets))
}

/** 返回 { ok: true } 或 { ok: false, error }；error 与 Dispose 错误码同词表。 */
export function validateManifest(manifest) {
  if (!isRecord(manifest) || !isRecord(manifest.compat)) {
    return { ok: false, error: 'COMPAT_MANIFEST_MISSING' }
  }
  const compat = manifest.compat
  if (!isCompatCore(compat) || !hasValidCompatOptionalFields(compat)) {
    return { ok: false, error: 'COMPAT_MANIFEST_INVALID' }
  }
  return { ok: true }
}
