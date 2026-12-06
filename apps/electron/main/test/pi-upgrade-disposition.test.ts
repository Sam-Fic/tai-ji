import { describe, expect, it } from 'vitest'
import { executePiUpgradeDisposition } from '../update/pi-upgrade-disposition.js'
import type { CompatManifest } from '@taiji/shared'
const entry = { fromVersion: '1.0.0', decision: 'compatible' as const, reasons: [], fastPath: true, faces: [], reportHash: 'a'.repeat(64), chain: [] }
const manifest: CompatManifest = { schemaVersion: 1, canonicalVersion: 1, generatedBy: 'test', fromRange: 1, entries: [entry], piVersion: '2.0.0' }
function deps(manifest: CompatManifest, releaseVersion = '1.0.0') {
  const calls: string[] = []
  return { calls, deps: { manifest, currentAppVersion: '1.0.0', releaseVersion, installedPiVersion: '1.0.0', downloadPi: async (v: string) => { calls.push(`download:${v}`) }, restartPi: async () => { calls.push('pi') }, restartApp: async () => { calls.push('app') } } }
}
describe('pi 独立升级分流', () => {
  it('应用版本不变、pi 版本不同且兼容 → 只升级 pi', async () => {
    const { calls, deps: value } = deps(manifest)
    expect(await executePiUpgradeDisposition(value)).toBe('pi-only')
    expect(calls).toEqual(['download:2.0.0', 'pi'])
  })
  // 同时改了应用和 pi 的 release：按「pi 版本不同即只换 pi」分流会让第一次点击只换到 pi，
  // 应用部分要等第二次点击才装上。应用版本有变化时一律走应用升级支，pi 由调用方预取。
  it('应用版本有变化时走应用升级支，即使 pi 版本不同且兼容', async () => {
    const { calls, deps: value } = deps(manifest, '1.1.0')
    expect(await executePiUpgradeDisposition(value)).toBe('app-upgrade')
    expect(calls).toEqual([])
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
