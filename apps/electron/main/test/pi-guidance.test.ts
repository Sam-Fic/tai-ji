import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { markPiSetupPending, predownloadPi, readPiGuidance, clearPiSetupPending, hydratePiFromInstaller } from '../update/pi-guidance.js'

describe('pi 首启引导', () => {
  it('预下载失败只落标记；用户重试复用同一入口', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-guidance-'))
    try {
      const failed = await predownloadPi(dir, '1.0.0', async () => { throw new Error('offline') })
      expect(failed).toEqual({ ready: false, reason: 'offline' })
      expect(readPiGuidance(dir)).toMatchObject({ state: 'pending', reason: 'offline' })
      expect(JSON.parse(readFileSync(join(dir, 'runtime-cache/pi-setup-pending.json'), 'utf8')).reason).toBe('offline')
      const retried = await predownloadPi(dir, '1.0.0', async () => ({ path: dir, executable: '', version: '1.0.0', downloaded: false }))
      expect(retried.ready).toBe(true)
      expect(readPiGuidance(dir)).toBeNull()
      markPiSetupPending('again', dir)
      clearPiSetupPending(dir)
      expect(readPiGuidance(dir)).toBeNull()
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) }
  })
  it('离线/失败安装器都落首启引导，ready 缺可执行文件也显式失败', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-guidance-'))
    const resources = join(dir, 'resources')
    const installer = join(resources, 'pi-installer')
    try {
      expect(hydratePiFromInstaller(join(dir, 'missing'), resources)).toEqual({ ready: false, reason: 'pi-not-bundled' })
      mkdirSync(installer, { recursive: true })
      writeFileSync(join(installer, 'status.json'), JSON.stringify({ state: 'pending', reason: 'offline' }))
      expect(hydratePiFromInstaller(join(dir, 'pending'), resources)).toEqual({ ready: false, reason: 'offline' })
      expect(readPiGuidance(join(dir, 'pending'))?.reason).toBe('offline')
      writeFileSync(join(installer, 'status.json'), JSON.stringify({ state: 'ready', version: '1.0.0' }))
      expect(hydratePiFromInstaller(join(dir, 'broken'), resources).ready).toBe(false)
      expect(readPiGuidance(join(dir, 'broken'))?.state).toBe('pending')
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) }
  })
})
