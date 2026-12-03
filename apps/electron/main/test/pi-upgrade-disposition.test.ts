import { describe, expect, it } from 'vitest'
import { executePiUpgradeDisposition } from '../update/pi-upgrade-disposition.js'
import type { CompatManifest } from '@taiji/shared'
const entry = { fromVersion: '1.0.0', decision: 'compatible' as const, reasons: [], fastPath: true, faces: [], reportHash: 'a'.repeat(64), chain: [] }
const manifest: CompatManifest = { schemaVersion: 1, canonicalVersion: 1, generatedBy: 'test', fromRange: 1, entries: [entry], piVersion: '2.0.0' }
function deps(manifest: CompatManifest) {
  const calls: string[] = []
  return { calls, deps: { manifest, currentAppVersion: '1.0.0', installedPiVersion: '1.0.0', downloadPi: async (v: string) => { calls.push(`download:${v}`) }, restartPi: async () => { calls.push('pi') }, restartApp: async () => { calls.push('app') } } }
}
describe('pi 独立升级分流', () => {
  it('版本不同且兼容只升级 pi', async () => {
    const { calls, deps: value } = deps(manifest)
    expect(await executePiUpgradeDisposition(value)).toBe('pi-only')
    expect(calls).toEqual(['download:2.0.0', 'pi'])
  })
  it('版本相同走原升级支', async () => {
    const { calls, deps: value } = deps({ ...manifest, piVersion: '1.0.0' })
    expect(await executePiUpgradeDisposition(value)).toBe('app-upgrade')
    // 分流只判定，不调度退出：app 支的退出由 install handler 统一编排。
    expect(calls).toEqual([])
  })
  it('面级反例全量重启', async () => {
    const { calls, deps: value } = deps({ ...manifest, entries: [{ ...entry, decision: 'incompatible', reasons: ['face-removed:x'] }] })
    expect(await executePiUpgradeDisposition(value)).toBe('app-upgrade')
    expect(calls).toEqual([])
  })
})
