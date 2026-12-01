import { describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { markPiSetupPending, predownloadPi, readPiGuidance, clearPiSetupPending } from '../update/pi-guidance.js'

describe('pi 首启引导', () => {
  it('预下载失败只落标记；用户重试复用同一入口', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pi-guidance-'))
    try {
      const failed = await predownloadPi(dir, '1.0.0', async () => { throw new Error('offline') })
      expect(failed).toEqual({ ready: false, reason: 'offline' })
      expect(readPiGuidance(dir)).toMatchObject({ state: 'pending', reason: 'offline' })
      expect(JSON.parse(readFileSync(join(dir, 'runtime-cache/pi-setup-pending.json'), 'utf8')).reason).toBe('offline')
      const retried = await predownloadPi(dir, '1.0.0', async () => {})
      expect(retried.ready).toBe(true)
      expect(readPiGuidance(dir)).toBeNull()
      markPiSetupPending('again', dir)
      clearPiSetupPending(dir)
      expect(readPiGuidance(dir)).toBeNull()
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }) }
  })
})
