import assert from 'node:assert/strict'
import { executePiUpgradeDisposition } from '../../../apps/electron/main/update/pi-upgrade-disposition.ts'
const entry = { fromVersion: '1.0.0', decision: 'compatible', reasons: [], fastPath: true, faces: [], reportHash: 'a'.repeat(64), chain: [] }
const manifest = { schemaVersion: 1, canonicalVersion: 1, generatedBy: 'probe', fromRange: 1, entries: [entry], piVersion: '2.0.0' }
const calls = []
const base = { manifest, currentAppVersion: '1.0.0', installedPiVersion: '1.0.0', downloadPi: async (v) => calls.push(`download:${v}`), restartPi: async () => calls.push('restart-pi'), restartApp: async () => calls.push('restart-app') }
assert.equal(await executePiUpgradeDisposition(base), 'pi-only')
assert.deepEqual(calls, ['download:2.0.0', 'restart-pi'])
console.log('pi-only-upgrade=1')
calls.length = 0
assert.equal(await executePiUpgradeDisposition({ ...base, manifest: { ...manifest, piVersion: '1.0.0' } }), 'app-upgrade')
// 分流只判定，不调度退出：同一退出链只能由 install handler 编排一次（否则重复 restart）。
assert.deepEqual(calls, [])
console.log('ferry-unchanged=1')
calls.length = 0
const incompatible = { ...manifest, entries: [{ ...entry, decision: 'incompatible', reasons: ['enum-value-missing:status:done'] }] }
assert.equal(await executePiUpgradeDisposition({ ...base, manifest: incompatible }), 'app-upgrade')
assert.deepEqual(calls, [])
console.log('face-incompatible-full-restart=1')
