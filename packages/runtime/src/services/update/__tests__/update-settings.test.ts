/** @real-impl src/services/update/net/update-settings.ts */
/**
 * update-settings 迁移验证（l1-update-check，真 IO：mkdtemp 目录真读真写）。
 *
 * 覆盖（对齐 main 侧 update-settings.test.ts 现行语义）：
 * - 无文件 → 默认值（preDownload=false / autoUpdate=true / updateSource='auto'），副本语义
 * - setUpdateSettings 写入读回；局部合并写不丢其他字段
 * - 损坏 JSON → fail-closed 回退（autoUpdate:false，G2-01：不静默重开用户已关的开关）/
 *   非法字段 → 逐字段回退默认值（含 autoUpdate 默认 true）
 * - updateSource 配置链（多源 D3）：合法三值读回 / 非法值回退 auto / 旧值 'atomgit' 归一 'gitcode'
 *
 * 运行：TAIJI_TEST_INTEGRATION=1（真测门控，默认档不收集）
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  CORRUPT_UPDATE_SETTINGS_FALLBACK,
  DEFAULT_UPDATE_SETTINGS,
  UPDATE_SOURCE_PREFS,
  getUpdateSettings,
  normalizeUpdateSourcePref,
  setUpdateSettings,
} from '../net/update-settings.js'

describe('update-settings（runtime 迁移）', () => {
  let updateDir: string

  beforeEach(() => {
    updateDir = mkdtempSync(join(tmpdir(), 'rtu-update-settings-'))
  })

  afterEach(() => {
    rmSync(updateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  const settingsFile = () => join(updateDir, 'update-settings.json')

  it('无文件时返回默认值（副本语义，autoUpdate 默认 true）', () => {
    expect(existsSync(settingsFile())).toBe(false)
    const settings = getUpdateSettings(updateDir)
    expect(settings).toEqual({ preDownload: false, autoUpdate: true, updateSource: 'auto' })
    expect(settings).toEqual(DEFAULT_UPDATE_SETTINGS)
    settings.preDownload = true
    expect(DEFAULT_UPDATE_SETTINGS.preDownload).toBe(false)
  })

  it('setUpdateSettings 写入读回；局部合并写不丢其他字段', () => {
    setUpdateSettings({ preDownload: true }, updateDir)
    expect(existsSync(settingsFile())).toBe(true)
    expect(getUpdateSettings(updateDir).preDownload).toBe(true)

    setUpdateSettings({ updateSource: 'github' }, updateDir)
    const merged = getUpdateSettings(updateDir)
    expect(merged.preDownload).toBe(true)
    expect(merged.updateSource).toBe('github')
    expect(merged.autoUpdate).toBe(true)
    expect(JSON.parse(readFileSync(settingsFile(), 'utf-8'))).toEqual(merged)
  })

  it('损坏 JSON → fail-closed 回退 / 非法字段逐字段回退默认值', () => {
    writeFileSync(settingsFile(), '{ not json')
    // 损坏文件 fail-closed（G2-01）：autoUpdate:false，不静默重开用户已关闭的开关
    expect(getUpdateSettings(updateDir)).toEqual(CORRUPT_UPDATE_SETTINGS_FALLBACK)
    expect(getUpdateSettings(updateDir).autoUpdate).toBe(false)

    writeFileSync(
      settingsFile(),
      JSON.stringify({ preDownload: 'yes', autoUpdate: 1, updateSource: 'npm' }),
    )
    // 合法 JSON + 字段类型非法 → 逐字段回退默认值（autoUpdate 默认 true）
    expect(getUpdateSettings(updateDir)).toEqual(DEFAULT_UPDATE_SETTINGS)
  })

  it('updateSource 配置链：合法三值读回 / 非法回退 auto / atomgit 归一 gitcode', () => {
    expect([...UPDATE_SOURCE_PREFS]).toEqual(['auto', 'github', 'gitcode'])
    for (const pref of UPDATE_SOURCE_PREFS) {
      setUpdateSettings({ updateSource: pref }, updateDir)
      expect(getUpdateSettings(updateDir).updateSource).toBe(pref)
    }
    expect(normalizeUpdateSourcePref('atomgit')).toBe('gitcode')
    expect(normalizeUpdateSourcePref('npm')).toBeUndefined()
    writeFileSync(settingsFile(), JSON.stringify({ updateSource: 'atomgit' }))
    expect(getUpdateSettings(updateDir).updateSource).toBe('gitcode')
  })
})
