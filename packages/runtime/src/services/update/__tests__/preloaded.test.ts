/** @real-impl src/services/update/download/atomic-write-json.ts, src/services/update/download/hash.ts, src/services/update/preloaded/preloaded-update.ts */
/**
 * preloaded-update 单测（tmp 目录自建自清理，不写真实数据目录）。
 *
 * 覆盖（对应 main 侧 preloaded-update.ts 现行语义的迁移验证）：
 * - writePreloadedUpdate 落盘 preloaded-update.json（version/assetName/filePath/size/sha256/release）
 * - 版本封顶清扫（PRELOADED_INSTALLER_KEEP_COUNT=3）：第 4 份登记后计数 ≤3 且最旧被清
 * - readPreloadedUpdate：版本/assetName 匹配 + 完整性通过 → filePath；版本不匹配 → null + 清除
 * - readPreloadedUpdateRaw：currentVersion >= preloaded.version → null（已升级产物失效）
 * - 产物文件缺失 / sha256 不匹配 → null + 清除
 * - clearPreloadedUpdate 删除登记
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearPreloadedUpdate,
  readPreloadedUpdate,
  readPreloadedUpdateRaw,
  writePreloadedUpdate,
} from '../preloaded/preloaded-update.js'


function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

const BYTES = Buffer.alloc(4096, 0xab)
const SHA = sha256(BYTES)
const ASSET_NAME = 'TaiJi-0.11.0-mac-arm64.dmg'

function makeRelease(version: string, assetName = ASSET_NAME) {
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: 'fixture release notes',
    publishedAt: '2026-12-28T00:00:00.000Z',
    htmlUrl: 'https://fixture.invalid/releases/v' + version,
    assets: { macArm64Dmg: { name: assetName, downloadUrl: 'https://fixture.invalid/x', size: BYTES.length, sha256: SHA } },
  }
}

const PRELOADED_FILE = 'preloaded-update.json'

describe('preloaded-update', () => {
  let updateDir: string

  beforeEach(() => {
    updateDir = mkdtempSync(join(tmpdir(), 'rtu-preloaded-'))
  })

  afterEach(() => {
    rmSync(updateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  it('writePreloadedUpdate：登记 JSON 落盘且字段完整（version/assetName/filePath/size/sha256/release）', () => {
    const filePath = join(updateDir, ASSET_NAME)
    writeFileSync(filePath, BYTES)

    writePreloadedUpdate(makeRelease('0.11.0'), filePath, updateDir)

    const data = JSON.parse(readFileSync(join(updateDir, PRELOADED_FILE), 'utf-8')) as Record<string, unknown>
    expect(data.version).toBe('0.11.0')
    expect(data.assetName).toBe(ASSET_NAME)
    expect(data.filePath).toBe(filePath)
    expect(data.size).toBe(BYTES.length)
    expect(data.sha256).toBe(SHA)
  })

  it('版本封顶清扫：第 4 份登记后目录安装包计数 ≤3 且最旧被清', () => {
    // 预置 3 个旧版本安装包（命名命中安装包正则，版本号可比）
    for (const v of ['0.9.0', '0.9.1', '0.9.2']) {
      writeFileSync(join(updateDir, `TaiJi-${v}-mac-arm64.dmg`), Buffer.alloc(10, v.charCodeAt(0)))
    }
    const filePath = join(updateDir, ASSET_NAME)
    writeFileSync(filePath, BYTES)
    expect(readdirSync(updateDir).filter((n) => n.endsWith('.dmg'))).toHaveLength(4)

    writePreloadedUpdate(makeRelease('0.11.0'), filePath, updateDir)

    const remaining = readdirSync(updateDir).filter((n) => n.endsWith('.dmg')).sort()
    expect(remaining.length).toBeLessThanOrEqual(3)
    expect(remaining).toContain(ASSET_NAME)
    expect(remaining).not.toContain('TaiJi-0.9.0-mac-arm64.dmg')
  })

  it('readPreloadedUpdate：版本与 assetName 匹配 + 完整性通过 → 返回产物路径', async () => {
    const filePath = join(updateDir, ASSET_NAME)
    writeFileSync(filePath, BYTES)
    writePreloadedUpdate(makeRelease('0.11.0'), filePath, updateDir)

    await expect(readPreloadedUpdate(makeRelease('0.11.0'), updateDir)).resolves.toBe(filePath)
  })

  it('readPreloadedUpdate：版本不匹配 → null 且登记被清除', async () => {
    const filePath = join(updateDir, ASSET_NAME)
    writeFileSync(filePath, BYTES)
    writePreloadedUpdate(makeRelease('0.11.0'), filePath, updateDir)

    await expect(readPreloadedUpdate(makeRelease('0.11.1'), updateDir)).resolves.toBeNull()
    expect(existsSync(join(updateDir, PRELOADED_FILE))).toBe(false)
  })

  it('readPreloadedUpdate：产物 sha256 不匹配 → null 且登记被清除', async () => {
    const filePath = join(updateDir, ASSET_NAME)
    const tampered = Buffer.from(BYTES)
    tampered[100] = tampered[100] ^ 0xff
    writeFileSync(filePath, tampered)
    writePreloadedUpdate(makeRelease('0.11.0'), filePath, updateDir)

    await expect(readPreloadedUpdate(makeRelease('0.11.0'), updateDir)).resolves.toBeNull()
    expect(existsSync(join(updateDir, PRELOADED_FILE))).toBe(false)
  })

  it('readPreloadedUpdateRaw：currentVersion >= preloaded.version → null（已升级产物失效）', async () => {
    const filePath = join(updateDir, ASSET_NAME)
    writeFileSync(filePath, BYTES)
    writePreloadedUpdate(makeRelease('0.11.0'), filePath, updateDir)

    await expect(readPreloadedUpdateRaw('0.11.0', updateDir)).resolves.toBeNull()
    await expect(readPreloadedUpdateRaw('0.12.0', updateDir)).resolves.toBeNull()
  })

  it('readPreloadedUpdateRaw：产物文件被外部删除 → null', async () => {
    const filePath = join(updateDir, ASSET_NAME)
    writeFileSync(filePath, BYTES)
    writePreloadedUpdate(makeRelease('0.11.0'), filePath, updateDir)
    rmSync(filePath)

    await expect(readPreloadedUpdateRaw('0.10.0', updateDir)).resolves.toBeNull()
    expect(existsSync(join(updateDir, PRELOADED_FILE))).toBe(false)
  })

  it('clearPreloadedUpdate：删除登记文件', () => {
    const filePath = join(updateDir, ASSET_NAME)
    writeFileSync(filePath, BYTES)
    writePreloadedUpdate(makeRelease('0.11.0'), filePath, updateDir)
    expect(existsSync(join(updateDir, PRELOADED_FILE))).toBe(true)

    clearPreloadedUpdate(updateDir)
    expect(existsSync(join(updateDir, PRELOADED_FILE))).toBe(false)
    // 幂等：再清一次不抛
    expect(() => clearPreloadedUpdate(updateDir)).not.toThrow()
  })
})
