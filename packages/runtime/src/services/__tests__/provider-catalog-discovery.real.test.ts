/** @real-impl src/services/provider-catalog-discovery.ts, src/utils/json-store.ts, src/utils/fs-utils.ts */
/**
 * provider-catalog-discovery 真文件系统持久化测试（integration-fs-pool 门控，默认单测不收集）。
 * 只验证真实磁盘原子落盘与回读契约：version:1 envelope、原子 tmp 清理、损坏/形状非法回退 warn。
 * 编排与合并语义由默认档 mock 测试 provider-catalog-discovery.test.ts 覆盖。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  loadDiscoveryTemplateCache,
  nodeDiscoveryFileIo,
  refreshDiscoveryTemplateCache,
  syncCatalogDiscovery,
} from '../provider-catalog-discovery.js'
import {
  makeFetchRouter,
  makeModelsStore,
  makeSyncDeps,
  readModelsOf,
  TEST_BASE_URLS,
} from './catalog-discovery-test-kit.js'

const STATE_FILE = 'provider-catalog-discovery-state.json'
const TEMPLATE_CACHE_FILE = 'provider-catalog-discovery.json'

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'pcd-real-'))
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

describe('provider-catalog-discovery 磁盘原子持久化（real fs）', () => {
  it('模板缓存落盘 version:1 envelope 且回读一致、state 文件落 version:1、目录无 .tmp 残留', async () => {
    const { fetchCatalog } = makeFetchRouter({
      'https://amr-api.open-design.ai/api/v1/public/model-prices': {
        data: [{ model: 'deepseek-v4.1-flash-1214' }, { model: 'kimi-k3.2' }],
      },
    })

    const r = await refreshDiscoveryTemplateCache({
      fs: nodeDiscoveryFileIo,
      dataDir,
      now: () => 1_700_000_000_000,
      fetchCatalog,
    })

    expect(r.changed).toBe(true)
    const rawCache = JSON.parse(readFileSync(join(dataDir, TEMPLATE_CACHE_FILE), 'utf-8')) as { version: number }
    expect(rawCache.version).toBe(1)
    expect(loadDiscoveryTemplateCache(nodeDiscoveryFileIo, dataDir)?.providers.opendesign.models).toHaveLength(2)
    const rawState = JSON.parse(readFileSync(join(dataDir, STATE_FILE), 'utf-8')) as { version: number; templateCheckedAt: number }
    expect(rawState.version).toBe(1)
    expect(rawState.templateCheckedAt).toBe(1_700_000_000_000)
    expect(readdirSync(dataDir).filter(name => name.includes('.tmp'))).toEqual([])
  })

  it('syncCatalogDiscovery 把 discoveredFromCatalog:true 落真实 models 写链（真 setProvider 字段透传）', async () => {
    const store = makeModelsStore({ deepseek: [{ id: 'user-kept', contextWindow: 1_000, userLocked: true }] })
    const { fetchCatalog } = makeFetchRouter({
      [`${TEST_BASE_URLS.deepseek}/models`]: { data: [{ id: 'brand-new', context_window: 128_000 }] },
    })
    const r = await syncCatalogDiscovery({
      ...makeSyncDeps({ store, mfs: { io: nodeDiscoveryFileIo, files: new Map(), failWriteSuffixes: [] }, fetchCatalog }),
      dataDir,
    })

    expect(r.updatedProviders).toContain('deepseek')
    const models = readModelsOf(store, 'deepseek')
    expect(models.find(m => m.id === 'brand-new')).toMatchObject({ discoveredFromCatalog: true })
    expect(models.find(m => m.id === 'user-kept')).toMatchObject({ userLocked: true })
    expect(existsSync(join(dataDir, STATE_FILE))).toBe(true)
  })

  it('盘上模板缓存为坏 JSON / providers:null / version:2 → warn 含真实路径并返回 undefined', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const file = join(dataDir, TEMPLATE_CACHE_FILE)
    for (const content of ['{broken', JSON.stringify({ version: 1, checkedAt: 1, providers: null }), JSON.stringify({ version: 2, checkedAt: 1, providers: {} })]) {
      writeFileSync(file, content, 'utf-8')
      expect(loadDiscoveryTemplateCache(nodeDiscoveryFileIo, dataDir)).toBeUndefined()
    }
    expect(warn).toHaveBeenCalledTimes(3)
    expect(warn.mock.calls.every(args => JSON.stringify(args).includes(file))).toBe(true)
  })
})
