/** @real-impl src/services/update/net/update-settings.ts, src/services/update/download/error-log.ts */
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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
import {
  appendUpdateError,
  logDownloadSuccess,
  logSourceFailover,
  logSourceSelection,
  type UpdateErrorEntry,
  type SourceSelectionLogInput,
} from '../download/error-log.js'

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

  it('settings 路径是非常规文件形态（目录）→ fail-closed 回退', () => {
    // probeRegularFile lstat 命中目录 → 'unexpected' → CORRUPT fallback
    rmSync(settingsFile(), { force: true })
    mkdirSync(settingsFile())
    expect(getUpdateSettings(updateDir)).toEqual(CORRUPT_UPDATE_SETTINGS_FALLBACK)
  })

  it('常规文件但读取失败（chmod 000）→ fail-closed 回退，权限恢复后可正常读', () => {
    writeFileSync(settingsFile(), JSON.stringify({ preDownload: true, autoUpdate: true }))
    chmodSync(settingsFile(), 0o000)
    try {
      expect(getUpdateSettings(updateDir)).toEqual(CORRUPT_UPDATE_SETTINGS_FALLBACK)
    } finally {
      chmodSync(settingsFile(), 0o644)
    }
    expect(getUpdateSettings(updateDir).preDownload).toBe(true)
  })

  it('JSON 顶层为 null（data 非 object）→ 逐字段回退默认值', () => {
    writeFileSync(settingsFile(), 'null')
    expect(getUpdateSettings(updateDir)).toEqual(DEFAULT_UPDATE_SETTINGS)
  })
})

// ── error-log 落盘（appendUpdateError + 轮转 + 成功路径登记；真 IO：updateDir 为 mkdtemp）─
//
// 并入说明：error-log 与 update-settings 同属 update 域「落盘 SSOT 存储模块」；
// download-asset.test.ts 已由 upgradeFetch 组以文件级 mock 接管 appendUpdateError，
// 本文件无模块 mock，承担 error-log 真实现覆盖（真 JSONL 追加 + 轮转 + 降频快照）。

describe('error-log 落盘', () => {
  let updateDir: string

  beforeEach(() => {
    updateDir = mkdtempSync(join(tmpdir(), 'rtu-update-errorlog-'))
  })

  afterEach(() => {
    rmSync(updateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  const logPath = () => join(updateDir, 'update-error.log')
  const readLines = (): UpdateErrorEntry[] =>
    readFileSync(logPath(), 'utf-8').trim().split('\n').map((l) => JSON.parse(l) as UpdateErrorEntry)

  it('appendUpdateError 追加 JSONL 读回字段一致；目录自动创建；返回 true', () => {
    const nested = join(updateDir, 'deep/dir')
    const ok = appendUpdateError({ at: '2026-12-31T00:00:00Z', source: 'download', stage: 'downloading', errorCode: 'UPDATE_NETWORK_FAILED' }, nested)
    expect(ok).toBe(true)
    const lines = readFileSync(join(nested, 'update-error.log'), 'utf-8').trim().split('\n')
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0])).toMatchObject({ source: 'download', stage: 'downloading', errorCode: 'UPDATE_NETWORK_FAILED' })
  })

  it('轮转：超 512KB 时 rename 为 .log.1（覆盖旧 .1），新日志从空开始追加', () => {
    writeFileSync(logPath(), 'x'.repeat(513 * 1024))
    const stale = join(updateDir, 'update-error.log.1')
    writeFileSync(stale, 'old-rotation')

    expect(appendUpdateError({ at: 't1', source: 'download-success', stage: 'downloading' }, updateDir)).toBe(true)

    expect(readFileSync(stale, 'utf-8')).toBe('x'.repeat(513 * 1024))
    expect(readLines()).toHaveLength(1)
    expect(readLines()[0].source).toBe('download-success')
  })

  it('写失败（log 路径是目录）→ 静默容错返回 false，不阻断主流程', () => {
    rmSync(logPath(), { force: true })
    mkdirSync(logPath())
    expect(appendUpdateError({ at: 't', source: 'download', stage: 'downloading' }, updateDir)).toBe(false)
  })

  it('logSourceSelection 降频：首写必写、同构去重、tags 变化再写；写失败不推进快照（恢复后补写）', () => {
    const input: SourceSelectionLogInput = {
      order: ['github', 'gitcode'],
      winner: 'github',
      probe: { executed: true, results: [{ source: 'github', reachable: true, basis: 'undici-resolve' }] },
      tags: { github: 'v0.13.22' },
    }
    const probe = input.probe
    const probeResults = probe.results ?? []
    logSourceSelection(input, updateDir)
    expect(readLines()).toHaveLength(1)

    // 同构输入 → 去重不写
    logSourceSelection({ ...input, probe: { executed: probe.executed, results: [{ ...probeResults[0] }] } }, updateDir)
    expect(readLines()).toHaveLength(1)

    // tags 变化 → 再写（F5 两源同步缺失形态的观测范围）
    const changed: SourceSelectionLogInput = { ...input, tags: { github: 'v0.13.23' } }
    logSourceSelection(changed, updateDir)
    expect(readLines()).toHaveLength(2)

    // 新快照遇写失败 → 快照不推进（appendUpdateError ok=false）：恢复后同输入仍补写
    rmSync(logPath(), { force: true, recursive: true, maxRetries: 5, retryDelay: 20 })
    mkdirSync(logPath())
    const fresh: SourceSelectionLogInput = { ...input, tags: { github: 'v0.13.24' } }
    logSourceSelection(fresh, updateDir)
    // log 路径仍是被目录占用的失败态（文件未建成）
    expect(existsSync(join(updateDir, 'update-error.log'))).toBe(true)
    rmSync(logPath(), { force: true, recursive: true, maxRetries: 5, retryDelay: 20 })
    logSourceSelection(fresh, updateDir)
    expect(readLines()).toHaveLength(1)
    expect(readLines()[0].tags).toEqual({ github: 'v0.13.24' })
  })

  it('logSourceFailover：segment 决定 stage（download → downloading / check → checking），字段透传', () => {
    logSourceFailover({ segment: 'download', from: 'github', to: 'gitcode', errorCode: 'UPDATE_NETWORK_FAILED' }, updateDir)
    logSourceFailover({ segment: 'check', from: 'gitcode', to: 'github', manifestFrom: 'github' }, updateDir)

    const lines = readLines()
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ source: 'source-failover', stage: 'downloading', from: 'github', to: 'gitcode', errorCode: 'UPDATE_NETWORK_FAILED' })
    expect(lines[1]).toMatchObject({ source: 'source-failover', stage: 'checking', from: 'gitcode', to: 'github', manifestFrom: 'github' })
  })

  it('logDownloadSuccess：multiPart/engine/releaseSource/version 字段透传', () => {
    logDownloadSuccess({ multiPart: true, engine: 'undici', releaseSource: 'github', version: '0.13.22' }, updateDir)
    logDownloadSuccess({ multiPart: false, engine: 'curl' }, updateDir)

    const lines = readLines()
    expect(lines).toHaveLength(2)
    expect(lines[0]).toMatchObject({ source: 'download-success', stage: 'downloading', multiPart: true, engine: 'undici', releaseSource: 'github', version: '0.13.22' })
    expect(lines[1]).toMatchObject({ source: 'download-success', multiPart: false, engine: 'curl' })
  })
})
