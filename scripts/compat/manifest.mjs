const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function validEntry(entry) {
  if (!isRecord(entry)) return false
  if (entry.decision !== 'compatible' && entry.decision !== 'incompatible') return false
  if (typeof entry.fromVersion !== 'string' || (entry.toVersion !== undefined && typeof entry.toVersion !== 'string')) return false
  if (!Array.isArray(entry.reasons) || !entry.reasons.every((reason) => typeof reason === 'string')) return false
  if (!Array.isArray(entry.faces) || !Array.isArray(entry.chain) || !Array.isArray(entry.anchors)) return false
  return typeof entry.reportHash === 'string'
}

export function validateManifest(manifest) {
  if (!isRecord(manifest) || !isRecord(manifest.compat)) {
    return { ok: false, error: 'COMPAT_MANIFEST_MISSING' }
  }
  const compat = manifest.compat
  if (compat.schemaVersion !== 1 || compat.canonicalVersion !== 1 || !Array.isArray(compat.entries) || !compat.entries.every(validEntry)) {
    return { ok: false, error: 'COMPAT_MANIFEST_INVALID' }
  }
  return { ok: true }
}
