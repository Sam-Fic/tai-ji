/**
 * provider-catalog-discovery 默认档 mock 编排测试（内存 IO + 真 setProvider 写链，零真实 fs/网络）。
 *
 * 覆盖：F1 端点（resolver baseUrl + 快照模型 api）与凭据窄化（OAuth/unsupported 跳过）、
 * F2 退位与物化边界、F4 模板缓存 changed 与持久状态、F6 per-provider 节流 / in-flight 去重 /
 * 差量并发合并 / state 写失败不吞 updatedProviders / 损坏重建、F7 已有条目保护、双 sync 两轮收敛。
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ConfigModelDefinition } from '../ports/config.js'
import { DISCOVERY_TIER_MAPS } from '@taiji/shared/provider-catalog-discovery'
import {
  loadDiscoveryTemplateCache,
  refreshDiscoveryTemplateCache,
  syncCatalogDiscovery,
  type CatalogDiscoverySyncDeps,
} from '../provider-catalog-discovery.js'
import { getBuiltinTemplateModels } from '../provider-catalog-refresh.js'
import { getMergedCatalogModelsWithDiscovery } from '../provider-catalog.js'
import type { DiscoveryTemplateCache } from '../provider-catalog-discovery.js'
import { syncBuiltinProviderModels } from '../provider-extra-model-sync.js'
import {
  CACHE_FILENAME,
  MEMORY_DATA_DIR,
  STATE_FILENAME,
  TEST_BASE_URLS,
  makeFetchRouter,
  makeMemoryFs,
  makeModelsStore,
  makeSetProvider,
  makeSyncDeps,
  readModelsOf,
} from './catalog-discovery-test-kit.js'

afterEach(() => {
  vi.restoreAllMocks()
})

const DEEPSEEK_MODELS_URL = 'https://api.deepseek.com/models'
const dsBefore = (ctx: number): ConfigModelDefinition => ({ id: 'deepseek-flash', contextWindow: ctx, api: 'openai-completions' })

describe('F1 端点与凭据窄化（MF-1/MF-5：清洗后 override-only 存储形态）', () => {
  it('models.json 无 provider 级 api/baseUrl、models 为空 → 用 resolveBaseUrl + 快照模型 api 发请求', async () => {
    const store = makeModelsStore({ deepseek: [] }) // provider 级无 api/baseUrl（stripCatalogProviderLevelKeys 后真实形态）
    const mfs = makeMemoryFs()
    const { fetchCatalog, calls } = makeFetchRouter({ [DEEPSEEK_MODELS_URL]: { data: [{ id: 'ds-new-1', context_window: 128_000 }] } })
    const deps = makeSyncDeps({ store, mfs, fetchCatalog })

    const r = await syncCatalogDiscovery(deps)

    expect(r.updatedProviders).toEqual(['deepseek'])
    expect(calls).toEqual([{ url: DEEPSEEK_MODELS_URL, headers: { authorization: 'Bearer sk-test-key' } }])
    const models = readModelsOf(store, 'deepseek')
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({ id: 'ds-new-1', contextWindow: 128_000, api: 'openai-completions', discoveredFromCatalog: true })
    expect(models[0].thinkingLevelMap).toEqual({ ...DISCOVERY_TIER_MAPS.deepseek })
  })

  it('anthropic-messages（minimax）快照模型 api → x-api-key 头与 /anthropic/v1/models 端点；无快照外 contextWindow 时继承快照模板最小窗口', async () => {
    const store = makeModelsStore({ minimax: [] })
    const mfs = makeMemoryFs()
    const url = 'https://api.minimaxi.com/anthropic/v1/models'
    const { fetchCatalog, calls } = makeFetchRouter({ [url]: { models: [{ id: 'MiniMax-M4-new' }] } })
    const r = await syncCatalogDiscovery(makeSyncDeps({ store, mfs, fetchCatalog }))

    expect(r.updatedProviders).toEqual(['minimax'])
    expect(calls[0].url).toBe(url)
    expect(calls[0].headers).toEqual({ 'x-api-key': 'sk-test-key' })
    expect(readModelsOf(store, 'minimax')[0].contextWindow).toBeGreaterThan(0)
  })

  it('OAuth / unsupported 凭据跳过并 log（不发请求不写 models.json）；凭据读取全走 resolveCredential', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    const store = makeModelsStore({ deepseek: [], zai: [], 'kimi-coding': [] })
    const mfs = makeMemoryFs()
    const { fetchCatalog, calls } = makeFetchRouter({}, { data: [{ id: 'x' }] })
    const creds: Record<string, Awaited<ReturnType<CatalogDiscoverySyncDeps['resolveCredential']>>> = {
      deepseek: { key: 'oauth-access-token', source: 'auth.json', kind: 'oauth' },
      zai: { unsupported: 'command' },
      // kimi-coding: undefined（无凭据）
    }
    const r = await syncCatalogDiscovery(makeSyncDeps({
      store,
      mfs,
      fetchCatalog,
      resolveCredential: async id => creds[id],
    }))
    expect(r.updatedProviders).toEqual([])
    expect(calls).toEqual([])
    expect(log.mock.calls.some(args => String(args[0]).includes('non-api_key'))).toBe(true)
  })
})

describe('F2 退位范围与物化边界', () => {
  it('快照内未锁但无 discoveredFromCatalog 标记的用户 override 不退位；带标记未锁的退位且不重新追加', async () => {
    const store = makeModelsStore({
      deepseek: [
        { ...dsBefore(1_000_000), name: 'user-override' }, // 无标记 → 保留
        { id: 'deepseek-v4-pro', contextWindow: 128_000, discoveredFromCatalog: true }, // 有标记未锁 → 退位
      ],
    })
    const mfs = makeMemoryFs()
    const { fetchCatalog } = makeFetchRouter({
      [DEEPSEEK_MODELS_URL]: { data: [{ id: 'deepseek-v4-pro', context_window: 128_000 }, { id: 'brand-new', context_window: 64_000 }] },
    })
    await syncCatalogDiscovery(makeSyncDeps({ store, mfs, fetchCatalog }))

    const models = readModelsOf(store, 'deepseek')
    expect(models.map(m => m.id).sort()).toEqual(['brand-new', 'deepseek-flash'])
    expect(models.find(m => m.id === 'deepseek-flash')).toMatchObject({ name: 'user-override', contextWindow: 1_000_000 })
  })

  it('opendesign（taijiExtra）快照内条目即使带标记也不退位，models.json 不被清空', async () => {
    const snap = getBuiltinTemplateModels('opendesign')[0]
    const store = makeModelsStore({ opendesign: [{ id: String(snap.id), contextWindow: 100_000, discoveredFromCatalog: true }] })
    const mfs = makeMemoryFs()
    const url = 'https://amr-link.open-design.ai/v1/models'
    const { fetchCatalog } = makeFetchRouter({ [url]: { data: [{ id: 'od-upstream-only', metadata: { context_limit: 50_000 } }] } })

    await syncCatalogDiscovery(makeSyncDeps({ store, mfs, fetchCatalog }))

    const ids = readModelsOf(store, 'opendesign').map(m => m.id)
    expect(ids).toContain(String(snap.id))
    expect(ids).toContain('od-upstream-only')
  })

  it('syncBuiltinProviderModels：非 taijiExtra 无补丁零物化零写盘；有补丁只物化补丁 id；taijiExtra 全量播种', async () => {
    const store = makeModelsStore({ deepseek: [], opendesign: [{ id: 'user-od-model', contextWindow: 1000 }] })
    const noPatch = await syncBuiltinProviderModels({
      configStore: store.configStore,
      setProvider: makeSetProvider(store),
      loadMetadata: () => ({ version: 1, providers: [] }),
    })
    expect(noPatch.updatedProviders).toEqual(['opendesign']) // taijiExtra 播种追加模板；deepseek 零物化
    expect(readModelsOf(store, 'deepseek')).toEqual([])
    expect(store.upsertCount()).toBeGreaterThan(0)

    const store2 = makeModelsStore({ deepseek: [{ id: 'deepseek-flash', contextWindow: 1_000_000, userLocked: true }] })
    const withPatch = await syncBuiltinProviderModels({
      configStore: store2.configStore,
      setProvider: makeSetProvider(store2),
      loadMetadata: () => ({
        version: 1,
        providers: [{ id: 'deepseek', models: [{ id: 'deepseek-flash', maxTokens: 32_000 }, { id: 'patched-only-model', contextWindow: 32_000 }] }],
      }),
    })
    expect(withPatch.updatedProviders).toEqual(['deepseek'])
    const ids = readModelsOf(store2, 'deepseek').map(m => m.id)
    // 只物化补丁 id（其余快照模型不灌入）；锁定条目保留现场值不被覆盖
    expect(ids.sort()).toEqual(['deepseek-flash', 'patched-only-model'])
    expect(readModelsOf(store2, 'deepseek').find(m => m.id === 'deepseek-flash')?.maxTokens).toBeUndefined()
    // 第二轮无补丁 / 补丁不变 → 幂等零写盘
    const upsertsAfter = store2.upsertCount()
    await syncBuiltinProviderModels({
      configStore: store2.configStore,
      setProvider: makeSetProvider(store2),
      loadMetadata: () => ({
        version: 1,
        providers: [{ id: 'deepseek', models: [{ id: 'deepseek-flash', maxTokens: 32_000 }, { id: 'patched-only-model', contextWindow: 32_000 }] }],
      }),
    })
    expect(store2.upsertCount()).toBe(upsertsAfter)
  })
})

describe('F6 节流、in-flight、并发差量与状态容错', () => {
  it('按 provider 维度节流：deepseek 在窗内跳过、zai 失败不落 checkedAt，下轮立即重试 zai 而不重拉 deepseek', async () => {
    let clock = 10_000_000
    const store = makeModelsStore({ deepseek: [], zai: [] })
    const mfs = makeMemoryFs()
    const statePath = join(MEMORY_DATA_DIR, STATE_FILENAME)
    // 预置 deepseek 刚成功过（窗内），zai 未成功
    mfs.files.set(statePath, JSON.stringify({ version: 1, providers: { deepseek: { checkedAt: clock - 1000 } } }))
    const zaiUrl = `${TEST_BASE_URLS.zai}/models`
    let zaiFails = true
    const calls: string[] = []
    const fetchCatalog = async (url: string): Promise<unknown> => {
      calls.push(url)
      if (url === zaiUrl && zaiFails) throw new Error('HTTP 401')
      if (url === DEEPSEEK_MODELS_URL) return { data: [{ id: 'ds-new', context_window: 100_000 }] }
      return { data: [{ id: 'glm-new' }] }
    }
    const deps = makeSyncDeps({ store, mfs, fetchCatalog, now: () => clock })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    const r1 = await syncCatalogDiscovery(deps)
    expect(r1.updatedProviders).toEqual([])
    expect(calls).toEqual([zaiUrl]) // deepseek 被 per-provider 节流跳过
    // 失败不落 zai checkedAt，已有 deepseek checkedAt 保留
    const state1 = JSON.parse(mfs.files.get(statePath) ?? '{}') as { version: number; providers: Record<string, { checkedAt: number }> }
    expect(state1.version).toBe(1)
    expect(state1.providers.zai).toBeUndefined()
    expect(state1.providers.deepseek.checkedAt).toBe(clock - 1000)

    // zai 恢复 → 下一轮立即重试成功；deepseek 仍在 1h 窗内不重拉
    zaiFails = false
    clock += 5_000
    const r2 = await syncCatalogDiscovery(deps)
    expect(calls).toEqual([zaiUrl, zaiUrl])
    expect(r2.updatedProviders).toEqual(['zai'])
    const state2 = JSON.parse(mfs.files.get(statePath) ?? '{}') as { providers: Record<string, { checkedAt: number }> }
    expect(state2.providers.zai.checkedAt).toBe(clock)
    expect(warn).toHaveBeenCalled()
  })

  it('in-flight 去重：并发两次 syncCatalogDiscovery 复用同一执行（请求不翻倍）', async () => {
    const store = makeModelsStore({ deepseek: [] })
    const mfs = makeMemoryFs()
    let release!: () => void
    const gate = new Promise<void>(res => { release = res })
    let fetchCount = 0
    const fetchCatalog = async (): Promise<unknown> => {
      fetchCount += 1
      await gate
      return { data: [{ id: 'm-new', context_window: 100_000 }] }
    }
    const deps = makeSyncDeps({ store, mfs, fetchCatalog })
    const p1 = syncCatalogDiscovery(deps)
    const p2 = syncCatalogDiscovery(deps)
    expect(p1).toBe(p2)
    release()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(fetchCount).toBe(1)
    expect(r1).toEqual(r2)
  })

  it('写盘前重读最新 models：网络拉取窗口内并发新增模型不丢、并发锁定条目不覆盖', async () => {
    const store = makeModelsStore({ deepseek: [{ id: 'ds-existing', contextWindow: 100_000 }] })
    const mfs = makeMemoryFs()
    const fetchCatalog = async (): Promise<unknown> => {
      // 拉取窗口内用户手加一个模型（模拟另一个写方已落 models.json）
      const cur = readModelsOf(store, 'deepseek')
      await makeSetProvider(store)('deepseek', { models: [...cur, { id: 'user-added-midflight', contextWindow: 4096 }] })
      return { data: [{ id: 'ds-existing', context_window: 222_000 }, { id: 'ds-brand-new', context_window: 128_000 }] }
    }
    await syncCatalogDiscovery(makeSyncDeps({ store, mfs, fetchCatalog }))
    const ids = readModelsOf(store, 'deepseek').map(m => m.id)
    expect(ids).toContain('user-added-midflight')
    expect(ids).toContain('ds-brand-new')
    expect(readModelsOf(store, 'deepseek').find(m => m.id === 'ds-existing')?.contextWindow).toBe(222_000)
  })

  it('state 写盘失败只 warn：models.json 已写盘的 updatedProviders 不丢、函数不 reject', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const store = makeModelsStore({ deepseek: [] })
    const mfs = makeMemoryFs()
    mfs.failWriteSuffixes.push(STATE_FILENAME)
    const { fetchCatalog } = makeFetchRouter({ [DEEPSEEK_MODELS_URL]: { data: [{ id: 'ok-new', context_window: 128_000 }] } })
    const r = await syncCatalogDiscovery(makeSyncDeps({ store, mfs, fetchCatalog }))
    expect(r.updatedProviders).toEqual(['deepseek'])
    expect(readModelsOf(store, 'deepseek').map(m => m.id)).toEqual(['ok-new'])
    expect(warn.mock.calls.some(args => String(args[0]).includes('state write failed'))).toBe(true)
  })

  it('state 文件为数组或坏 JSON → warn 后按 version:1 空对象重建，JSON 序列化不丢字段', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const store = makeModelsStore({ deepseek: [] })
    const statePath = join(MEMORY_DATA_DIR, STATE_FILENAME)
    const mfs = makeMemoryFs({ [statePath]: '[]' })
    const { fetchCatalog } = makeFetchRouter({ [DEEPSEEK_MODELS_URL]: { data: [{ id: 'ok-1', context_window: 128_000 }] } })
    await syncCatalogDiscovery(makeSyncDeps({ store, mfs, fetchCatalog }))
    const written = JSON.parse(mfs.files.get(statePath) ?? 'null') as Record<string, unknown>
    expect(Array.isArray(written)).toBe(false)
    expect(written.version).toBe(1)
    expect((written.providers as Record<string, { checkedAt: number }>).deepseek.checkedAt).toBeTypeOf('number')
    expect(warn).toHaveBeenCalled()

    mfs.files.set(statePath, '{bad json')
    mfs.io.ensureDir(MEMORY_DATA_DIR)
    await refreshDiscoveryTemplateCache({ fs: mfs.io, dataDir: MEMORY_DATA_DIR, now: () => 5, fetchCatalog: async () => ({ data: [{ model: 'x' }] }) })
    const stateAfter = JSON.parse(mfs.files.get(statePath) ?? 'null') as Record<string, unknown>
    expect(stateAfter.version).toBe(1)
    expect(stateAfter.templateCheckedAt).toBe(5)
  })
})

describe('F4 / F7 模板发现 changed 与实例已有条目保护', () => {
  it('refreshDiscoveryTemplateCache：首次 changed:true，同内容再拉（越过节流）changed:false，内容变 changed:true', async () => {
    let clock = 1_000
    let body: unknown = { data: [{ model: 'm1' }] }
    const mfs = makeMemoryFs()
    const fetchCatalog = async (): Promise<unknown> => body
    const p1 = await refreshDiscoveryTemplateCache({ fs: mfs.io, dataDir: MEMORY_DATA_DIR, now: () => clock, fetchCatalog })
    expect(p1.changed).toBe(true)
    expect(loadDiscoveryTemplateCache(mfs.io, MEMORY_DATA_DIR)?.providers.opendesign.models[0].id).toBe('m1')

    clock += 4_000_000
    const p2 = await refreshDiscoveryTemplateCache({ fs: mfs.io, dataDir: MEMORY_DATA_DIR, now: () => clock, fetchCatalog })
    expect(p2.changed).toBe(false)

    clock += 4_000_000
    body = { data: [{ model: 'm1' }, { model: 'm2' }] }
    const p3 = await refreshDiscoveryTemplateCache({ fs: mfs.io, dataDir: MEMORY_DATA_DIR, now: () => clock, fetchCatalog })
    expect(p3.changed).toBe(true)
    expect(loadDiscoveryTemplateCache(mfs.io, MEMORY_DATA_DIR)?.providers.opendesign.models).toHaveLength(2)
  })

  it('模板拉取失败：旧缓存文件不动、返回 changed:false，不写 templateCheckedAt', async () => {
    const oldCache = { version: 1, checkedAt: 1, providers: { opendesign: { discoveredAt: 1, models: [{ id: 'old' }] } } }
    const cachePath = join(MEMORY_DATA_DIR, CACHE_FILENAME)
    const mfs = makeMemoryFs({ [cachePath]: JSON.stringify(oldCache) })
    const r = await refreshDiscoveryTemplateCache({
      fs: mfs.io,
      dataDir: MEMORY_DATA_DIR,
      now: () => 999_999,
      fetchCatalog: async () => { throw new Error('offline') },
    })
    expect(r.changed).toBe(false)
    expect(mfs.files.get(cachePath)).toBe(JSON.stringify(oldCache))
    expect(mfs.files.has(join(MEMORY_DATA_DIR, STATE_FILENAME))).toBe(false)
  })

  it('F7 实例同步：id-only（zai）已有同 id 未锁条目完全不动；rich（deepseek）已有未锁条目只更新显式字段', async () => {
    const store = makeModelsStore({
      zai: [{ id: 'glm-existing', contextWindow: 77_000, reasoning: false, api: 'openai-completions' }],
      deepseek: [{ id: 'ds-rich-exist', name: 'My Name', contextWindow: 10_000, reasoning: false, api: 'openai-completions' }],
    })
    const mfs = makeMemoryFs()
    const { fetchCatalog } = makeFetchRouter({
      [`${TEST_BASE_URLS.zai}/models`]: { data: [{ id: 'glm-existing' }, { id: 'glm-new-1' }] },
      [DEEPSEEK_MODELS_URL]: { data: [{ id: 'ds-rich-exist', context_window: 555_000 }] },
    })
    await syncCatalogDiscovery(makeSyncDeps({ store, mfs, fetchCatalog }))

    const zaiExisting = readModelsOf(store, 'zai').find(m => m.id === 'glm-existing')!
    expect(zaiExisting.contextWindow).toBe(77_000)
    expect(zaiExisting.reasoning).toBe(false)
    expect(zaiExisting).not.toHaveProperty('discoveredFromCatalog')
    expect(readModelsOf(store, 'zai').some(m => m.id === 'glm-new-1')).toBe(true)

    const dsExisting = readModelsOf(store, 'deepseek').find(m => m.id === 'ds-rich-exist')!
    expect(dsExisting.contextWindow).toBe(555_000)
    expect(dsExisting.name).toBe('My Name') // 官网未显式给 name → 不覆盖
    expect(dsExisting.reasoning).toBe(false) // 缺省不拿 reasoning:true 回填
    expect(dsExisting).not.toHaveProperty('discoveredFromCatalog')
  })
})

describe('双 sync 连续两轮收敛稳态（BL-1：syncBuiltinProviderModels + syncCatalogDiscovery）', () => {
  it('opendesign（taijiExtra）+ deepseek 连续两轮（节流内外）models.json 收敛不振荡', async () => {
    let clock = 1_000_000
    const odSnapIds = getBuiltinTemplateModels('opendesign').map(m => String(m.id))
    const store = makeModelsStore({
      deepseek: [{ id: 'deepseek-flash', contextWindow: 1_000_000 }], // 无标记用户/历史条目
      opendesign: odSnapIds.map(id => ({ id, contextWindow: 128_000 })),
    })
    const mfs = makeMemoryFs()
    const { fetchCatalog } = makeFetchRouter({
      [DEEPSEEK_MODELS_URL]: { data: [{ id: 'deepseek-flash', context_window: 1_000_000 }, { id: 'ds-new-x', context_window: 128_000 }] },
      [`${TEST_BASE_URLS.opendesign}/models`]: { data: [{ id: 'od-new-y', metadata: { context_limit: 64_000 } }] },
    })
    const deps = makeSyncDeps({ store, mfs, fetchCatalog, now: () => clock })
    const extraDeps = {
      configStore: store.configStore,
      setProvider: makeSetProvider(store),
      loadMetadata: () => undefined,
    }

    await syncBuiltinProviderModels(extraDeps)
    await syncCatalogDiscovery(deps)
    const afterRound1 = structuredClone(store.entries)
    const upsertsRound1 = store.upsertCount()

    // 第 2 轮在 1h 节流窗内：discovery 跳过，extraSync 不得把 deepseek 快照灌回
    clock += 60_000
    await syncBuiltinProviderModels(extraDeps)
    await syncCatalogDiscovery(deps)
    expect(store.upsertCount()).toBe(upsertsRound1)
    expect(store.entries).toEqual(afterRound1)

    // 第 3 轮越过节流窗（预置非空 models 让直拉有新条目合成上下文）→ 直拉结果与模板物化稳态收敛
    clock += 4_000_000
    await syncBuiltinProviderModels(extraDeps)
    // 第 3 轮越过 1h 节流窗重新拉取：双 sync 已收敛，零 setProvider 写盘
    const r3 = await syncCatalogDiscovery(deps)
    expect(readModelsOf(store, 'deepseek').filter(m => m.id === 'ds-new-x')).toHaveLength(1)
    expect(readModelsOf(store, 'deepseek').map(m => m.id)).not.toContain('deepseek-v4-pro') // 快照模型不灌入
    expect(odSnapIds.every(id => readModelsOf(store, 'opendesign').some(m => m.id === id))).toBe(true)
    expect(r3.updatedProviders).toEqual([]) // 第 3 轮：deepseek/opendesign 增量已收敛零新增（或 opendesign 模板项由 extraSync 已写）
  })
})

describe('getMergedCatalogModelsWithDiscovery 第三路展示合并（F9 透传富字段 + 回退）', () => {
  it('缓存非空新 id → 透传 name/contextWindow/reasoning 并带展示标记；快照内已知 id 不重复；空缓存原样返回', () => {
    const cache: DiscoveryTemplateCache = {
      version: 1,
      checkedAt: 1,
      providers: {
        opendesign: {
          discoveredAt: 1,
          models: [
            { id: 'brand-new-od-model', name: 'Upstream OD', contextWindow: 222_000, reasoning: true },
            { id: 'deepseek-v4-flash', contextWindow: 1_000_000 },
          ],
        },
      },
    }
    const merged = getMergedCatalogModelsWithDiscovery('opendesign', cache)!
    const extra = merged.find(m => m.id === 'brand-new-od-model')
    expect(extra).toMatchObject({ name: 'Upstream OD', contextWindow: 222_000, reasoning: true, discoveredFromCatalog: true })
    expect(merged.filter(m => m.id === 'deepseek-v4-flash')).toHaveLength(1)

    const allKnown: DiscoveryTemplateCache = {
      version: 1, checkedAt: 1,
      providers: { opendesign: { discoveredAt: 1, models: [{ id: 'deepseek-v4-flash' }] } },
    }
    const sameAsBase = getMergedCatalogModelsWithDiscovery('opendesign', allKnown)!
    expect(sameAsBase.some(m => m.discoveredFromCatalog)).toBe(false)

    expect(getMergedCatalogModelsWithDiscovery('deepseek', cache)).toBeDefined()
    expect(getMergedCatalogModelsWithDiscovery('not-in-snapshot-provider', cache)).toBeUndefined()
  })

  it('合并过程异常（畸形项 getter 抛错）→ catch warn 并回退纯快照 ⊕ overlay', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const badItem = Object.defineProperty({}, 'id', { get() { throw new Error('corrupt item') } })
    const badCache = {
      version: 1, checkedAt: 1,
      providers: { opendesign: { discoveredAt: 1, models: [badItem as { id: string }] } },
    } as DiscoveryTemplateCache
    const out = getMergedCatalogModelsWithDiscovery('opendesign', badCache)!
    expect(out.length).toBeGreaterThan(0)
    expect(out.some(m => m.discoveredFromCatalog)).toBe(false)
    expect(warn.mock.calls.some(args => String(args[0]).includes('discovery template cache merge failed'))).toBe(true)
  })
})
