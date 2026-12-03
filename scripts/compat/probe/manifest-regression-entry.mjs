import assert from 'node:assert/strict'
import { validateManifest } from '../manifest.mjs'
export function run() {
  const bad = { compat: { schemaVersion: 1, canonicalVersion: 1, generatedBy: 'g', fromRange: 0, entries: [{ fromVersion: 'bad', decision: 'compatible', reasons: [], fastPath: true, faces: [{ id: 'x' }], chain: [{ foo: 1 }], anchors: [], reportHash: 'abc' }] } }
  assert.deepEqual(validateManifest(bad), { ok: false, error: 'COMPAT_MANIFEST_INVALID' })
}
