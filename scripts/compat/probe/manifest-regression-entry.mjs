import assert from 'node:assert/strict'
import { validateManifest } from '../manifest.mjs'
export function run() {
  const bad = { compat: { schemaVersion: 1, canonicalVersion: 1, generatedBy: 'g', fromRange: 0, entries: [{ fromVersion: 'bad', decision: 'compatible', reasons: [], fastPath: true, faces: [{ id: 'x' }], chain: [{ foo: 1 }], anchors: [], reportHash: 'abc' }] } }
  assert.deepEqual(validateManifest(bad), { ok: false, error: 'COMPAT_MANIFEST_INVALID' })
  const badSkipped = { compat: { schemaVersion: 1, canonicalVersion: 1, generatedBy: 'g', fromRange: 12, entries: [{ fromVersion: '0.12.8', skipped: true, skippedReason: '' }] } }
  assert.deepEqual(validateManifest(badSkipped), { ok: false, error: 'COMPAT_MANIFEST_INVALID' })
}
