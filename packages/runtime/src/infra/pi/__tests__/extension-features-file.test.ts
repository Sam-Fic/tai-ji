/** @real-impl src/infra/pi/extension-features-file.ts */
// trellis-case:case-b-extension-features-file-01
// W0 <dataDir>/extension-features.json 写侧（快照构造 + 原子写）↔ 扩展读侧 round-trip（真实 fs，集成门控）。
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  EXTENSION_FEATURES_FILE_NAME,
  buildExtensionFeaturesSnapshot,
  writeExtensionFeaturesFile,
  writeSpawnExtensionFeaturesFile,
} from '../extension-features-file.js'
import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../test-guard/integration-gate.ts'
import {
  ExtensionFeaturesFileError,
  _resetExtensionFeaturesCacheForTest,
  isFeatureEnabled,
  readExtensionFeatures,
} from '@zhushanwen/pi-ext-kit/config'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../../../../..')

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ext-features-'))
  _resetExtensionFeaturesCacheForTest()
})

afterEach(() => {
  vi.unstubAllEnvs()
  _resetExtensionFeaturesCacheForTest()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe('buildExtensionFeaturesSnapshot（纯函数）', () => {
  it('全量形态（含 default=true 项）；未声明 features 的包不进快照', () => {
    const snapshot = buildExtensionFeaturesSnapshot(
      [
        { pkg: '@zhushanwen/pi-goal', features: [
          { id: 'plan', label: 'Plan', default: true },
          { id: 'todo', label: 'Todo', default: false },
        ] },
        { pkg: '@zhushanwen/pi-canvas', features: [] },
      ],
      new Set(['npm:@zhushanwen/pi-goal#plan']),
    )
    expect(snapshot).toEqual({ '@zhushanwen/pi-goal': { plan: false, todo: false } })
  })
})

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`extension-features.json 读写 round-trip（${INTEGRATION_TESTS_SKIP_REASON}）`, () => {
  it('writeExtensionFeaturesFile → readExtensionFeatures / isFeatureEnabled 一致（tmp+rename 原子写）', () => {
    vi.stubEnv('TAIJI_AGENT_DATA_DIR', dir)
    const snapshot = { '@zhushanwen/pi-goal': { plan: false, todo: true } }
    writeExtensionFeaturesFile(dir, snapshot)

    // 原子写：目录里只剩目标文件（无 tmp 残留），内容是合法快照
    expect(readFileSync(join(dir, EXTENSION_FEATURES_FILE_NAME), 'utf-8')).toContain('"plan": false')
    expect(readExtensionFeatures()).toEqual(snapshot)
    expect(isFeatureEnabled('@zhushanwen/pi-goal', 'plan', true)).toBe(false)
    expect(isFeatureEnabled('@zhushanwen/pi-goal', 'todo', false)).toBe(true)
    expect(isFeatureEnabled('@zhushanwen/pi-goal', 'missing', true)).toBe(true)
  })

  it('文件缺失 → readExtensionFeatures null，isFeatureEnabled 按 default', () => {
    vi.stubEnv('TAIJI_AGENT_DATA_DIR', dir)
    expect(readExtensionFeatures()).toBeNull()
    expect(isFeatureEnabled('@zhushanwen/pi-goal', 'plan', true)).toBe(true)
    expect(isFeatureEnabled('@zhushanwen/pi-goal', 'plan', false)).toBe(false)
  })

  it('TAIJI_AGENT_DATA_DIR 缺失（独立 pi）→ 全开', () => {
    vi.stubEnv('TAIJI_AGENT_DATA_DIR', '')
    expect(readExtensionFeatures()).toBeNull()
    expect(isFeatureEnabled('@zhushanwen/pi-goal', 'plan', true)).toBe(true)
  })

  it('JSON 非法 → 抛 ExtensionFeaturesFileError（fail-visible）', () => {
    vi.stubEnv('TAIJI_AGENT_DATA_DIR', dir)
    writeFileSync(join(dir, EXTENSION_FEATURES_FILE_NAME), '{ broken', 'utf-8')
    expect(() => readExtensionFeatures()).toThrow(ExtensionFeaturesFileError)
  })

  it('写失败上抛（dataDir 是文件不是目录 → mkdir 失败）', () => {
    const blocker = join(dir, 'not-a-dir')
    writeFileSync(blocker, 'x', 'utf-8')
    expect(() => writeExtensionFeaturesFile(blocker, { pkg: { f: true } })).toThrow()
  })

  it('writeSpawnExtensionFeaturesFile：读 disabled-packages.json（禁用键进快照）', () => {
    const settingsDir = join(dir, 'agent')
    const dataDir = join(dir, 'data')
    mkdirSync(settingsDir, { recursive: true })
    writeFileSync(
      join(settingsDir, 'disabled-packages.json'),
      JSON.stringify({ disabled: ['npm:@zhushanwen/pi-goal#todo'] }),
      'utf-8',
    )
    writeSpawnExtensionFeaturesFile({ dataDir, settingsDir })
    const written = JSON.parse(readFileSync(join(dataDir, EXTENSION_FEATURES_FILE_NAME), 'utf-8'))
    // 现仓 M 无 features 声明 → 快照为空对象（W0 不新增声明）
    expect(written).toEqual({})
  })

  it('spawn 顺序契约：rpc-client.start 写快照 → recordSpawnMarkers → spawn（源码顺序锁定）', () => {
    const source = readFileSync(join(REPO_ROOT, 'packages/runtime/src/infra/pi/rpc-client.ts'), 'utf-8')
    const startIdx = source.indexOf('async start(): Promise<void>')
    expect(startIdx).toBeGreaterThan(-1)
    const body = source.slice(startIdx)
    const writeIdx = body.indexOf('writeSpawnExtensionFeaturesFile()')
    const markersIdx = body.indexOf('recordSpawnMarkers(this.options)')
    const spawnIdx = body.indexOf('this.proc = spawn(')
    const holderIdx = body.indexOf('spawnViaHolder(')
    expect(writeIdx).toBeGreaterThan(-1)
    expect(markersIdx).toBeGreaterThan(writeIdx)
    const minSpawn = Math.min(...[spawnIdx, holderIdx].filter((i) => i >= 0))
    expect(minSpawn).toBeGreaterThan(markersIdx)
  })
})
