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
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LatestReleaseInfo } from '@taiji/shared'
import { resolvePlatformAssetKey, type PlatformAssetKey } from '../download/pick-platform-asset.js'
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
/**
 * 当前平台 asset 槽位（与实现 resolvePlatformAssetKey 同源派生，不硬编码 darwin）。
 * 平台不受支持时模块加载即失败，避免夹具静默跳过落盘路径。
 */
function currentPlatformAssetKey(): PlatformAssetKey {
  const key = resolvePlatformAssetKey()
  if (!key) throw new Error(`unsupported platform for fixture: ${process.platform}/${process.arch}`)
  return key
}

const ASSET_KEY = currentPlatformAssetKey()

/** 按 electron-builder artifactName 与 ASSET_PATTERNS 同源的平台资产文件名。 */
function assetNameFor(version: string): string {
  switch (ASSET_KEY) {
    case 'macArm64Dmg': return `TaiJi-${version}-mac-arm64.dmg`
    case 'macX64Dmg': return `TaiJi-${version}-mac-x64.dmg`
    case 'winX64Exe': return `TaiJi-${version}-setup-x64.exe`
    case 'linuxX64AppImage': return `TaiJi-${version}-x86_64.AppImage`
  }
}

const ASSET_NAME = assetNameFor('0.11.0')
const ASSET_EXT = extname(ASSET_NAME)

function makeRelease(version: string, assetName = ASSET_NAME) {
  const assets: LatestReleaseInfo['assets'] = {}
  assets[ASSET_KEY] = { name: assetName, downloadUrl: 'https://fixture.invalid/x', size: BYTES.length, sha256: SHA }
  return {
    version,
    tagName: `v${version}`,
    releaseNotes: 'fixture release notes',
    publishedAt: '2026-12-28T00:00:00.000Z',
    htmlUrl: 'https://fixture.invalid/releases/v' + version,
    assets,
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
      writeFileSync(join(updateDir, assetNameFor(v)), Buffer.alloc(10, v.charCodeAt(0)))
    }
    const filePath = join(updateDir, ASSET_NAME)
    writeFileSync(filePath, BYTES)
    expect(readdirSync(updateDir).filter((n) => n.endsWith(ASSET_EXT))).toHaveLength(4)

    writePreloadedUpdate(makeRelease('0.11.0'), filePath, updateDir)

    const remaining = readdirSync(updateDir).filter((n) => n.endsWith(ASSET_EXT)).sort()
    expect(remaining.length).toBeLessThanOrEqual(3)
    expect(remaining).toContain(ASSET_NAME)
    expect(remaining).not.toContain(assetNameFor('0.9.0'))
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

describe('preloaded-update 失效分支补充（读侧清除策略 + 写侧 best-effort）', () => {
  let updateDir: string

  beforeEach(() => {
    updateDir = mkdtempSync(join(tmpdir(), 'rtu-preloaded2-'))
  })

  afterEach(() => {
    rmSync(updateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  function seedFixture(): string {
    const filePath = join(updateDir, ASSET_NAME)
    writeFileSync(filePath, BYTES)
    writePreloadedUpdate(makeRelease('0.11.0'), filePath, updateDir)
    return filePath
  }

  it('writePreloadedUpdate：release 无平台 asset（assets 空）→ 不写登记', () => {
    const release = { ...makeRelease('0.11.0'), assets: {} }
    writePreloadedUpdate(release, join(updateDir, 'whatever'), updateDir)
    expect(existsSync(join(updateDir, PRELOADED_FILE))).toBe(false)
  })

  it('writePreloadedUpdate：登记落盘失败（目录只读）→ warn 不抛，已下载文件不受影响', () => {
    const filePath = join(updateDir, ASSET_NAME)
    writeFileSync(filePath, BYTES)
    chmodSync(updateDir, 0o555)
    try {
      expect(() => writePreloadedUpdate(makeRelease('0.11.0'), filePath, updateDir)).not.toThrow()
      expect(existsSync(filePath)).toBe(true)
    } finally {
      chmodSync(updateDir, 0o755)
    }
  })

  it('readPreloadedUpdate：损坏 JSON → null 且登记清除', async () => {
    writeFileSync(join(updateDir, PRELOADED_FILE), '{broken json')
    await expect(readPreloadedUpdate(makeRelease('0.11.0'), updateDir)).resolves.toBeNull()
    expect(existsSync(join(updateDir, PRELOADED_FILE))).toBe(false)
  })

  it('readPreloadedUpdate：非法 schema（缺字段）→ null 且登记清除', async () => {
    writeFileSync(join(updateDir, PRELOADED_FILE), JSON.stringify({ version: '0.11.0' }))
    await expect(readPreloadedUpdate(makeRelease('0.11.0'), updateDir)).resolves.toBeNull()
    expect(existsSync(join(updateDir, PRELOADED_FILE))).toBe(false)
  })

  it('readPreloadedUpdate：assetName 与平台 asset 不匹配（同版本 asset 变更）→ null 且登记清除', async () => {
    seedFixture()
    const renamed = makeRelease('0.11.0', ASSET_NAME.replace(/(\.[^.]+)$/, '-renamed$1'))
    await expect(readPreloadedUpdate(renamed, updateDir)).resolves.toBeNull()
    expect(existsSync(join(updateDir, PRELOADED_FILE))).toBe(false)
  })

  it('readPreloadedUpdate：文件被改大小（size 完整性失配）→ null 且登记清除', async () => {
    const filePath = seedFixture()
    writeFileSync(filePath, Buffer.concat([BYTES, Buffer.alloc(128, 0x11)]))
    await expect(readPreloadedUpdate(makeRelease('0.11.0'), updateDir)).resolves.toBeNull()
    expect(existsSync(join(updateDir, PRELOADED_FILE))).toBe(false)
  })

  it('readPreloadedUpdateRaw：损坏 JSON → null 且登记清除', async () => {
    writeFileSync(join(updateDir, PRELOADED_FILE), 'not json at all')
    await expect(readPreloadedUpdateRaw('0.10.0', updateDir)).resolves.toBeNull()
    expect(existsSync(join(updateDir, PRELOADED_FILE))).toBe(false)
  })

  it('readPreloadedUpdateRaw：非法 schema（旧格式无 release 字段）→ null 且登记清除', async () => {
    writeFileSync(join(updateDir, PRELOADED_FILE), JSON.stringify({ version: '0.11.0', assetName: ASSET_NAME, filePath: '/tmp/x', downloadedAt: '', size: 1 }))
    await expect(readPreloadedUpdateRaw('0.10.0', updateDir)).resolves.toBeNull()
    expect(existsSync(join(updateDir, PRELOADED_FILE))).toBe(false)
  })

  it('readPreloadedUpdateRaw：size 完整性失配 → null 且登记清除', async () => {
    const filePath = seedFixture()
    writeFileSync(filePath, Buffer.concat([BYTES, Buffer.alloc(64, 0x22)]))
    await expect(readPreloadedUpdateRaw('0.10.0', updateDir)).resolves.toBeNull()
    expect(existsSync(join(updateDir, PRELOADED_FILE))).toBe(false)
  })

  it('readPreloadedUpdateRaw：sha256 完整性失配 → null 且登记清除', async () => {
    const filePath = seedFixture()
    const tampered = Buffer.from(BYTES)
    tampered[10] = tampered[10] ^ 0xff
    writeFileSync(filePath, tampered)
    await expect(readPreloadedUpdateRaw('0.10.0', updateDir)).resolves.toBeNull()
    expect(existsSync(join(updateDir, PRELOADED_FILE))).toBe(false)
  })

  it('readPreloadedUpdateRaw：登记 release.version 非 semver（比较器抛错）→ 保守保留产物', async () => {
    const filePath = join(updateDir, ASSET_NAME)
    writeFileSync(filePath, BYTES)
    writePreloadedUpdate(makeRelease('0.11.0'), filePath, updateDir)
    const raw = JSON.parse(readFileSync(join(updateDir, PRELOADED_FILE), 'utf-8')) as { release: { version: string } }
    raw.release.version = 'not-a-semver'
    writeFileSync(join(updateDir, PRELOADED_FILE), JSON.stringify(raw))
    const result = await readPreloadedUpdateRaw('0.10.0', updateDir)
    expect(result?.filePath).toBe(filePath)
    expect(existsSync(join(updateDir, PRELOADED_FILE))).toBe(true)
  })

  it('clearPreloadedUpdate：删除失败（目录只读）→ warn 不抛，恢复权限后可再清', () => {
    seedFixture()
    chmodSync(updateDir, 0o555)
    try {
      expect(() => clearPreloadedUpdate(updateDir)).not.toThrow()
    } finally {
      chmodSync(updateDir, 0o755)
    }
    clearPreloadedUpdate(updateDir)
    expect(existsSync(join(updateDir, PRELOADED_FILE))).toBe(false)
  })
})
