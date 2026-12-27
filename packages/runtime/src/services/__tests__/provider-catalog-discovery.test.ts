/** @real-impl src/services/provider-catalog-discovery.ts, src/services/ports/config.ts, src/services/provider-config-helper.ts, src/utils/json-store.ts, src/utils/fs-utils.ts */
/**
 * provider-catalog-discovery 服务单测（实例同步通道 + opendesign 模板发现通道，mock 型）。
 *
 * 网络面 = fetch stubGlobal（同步 resolve，无真实等待）；磁盘面 = 每用例独立 mkdtemp
 * 数据目录（TAIJI_AGENT_DATA_DIR stub，getDataDir 每调用读 env，无模块级缓存）——
 * 节流状态文件 / 发现缓存直接按路径预置与断言。无任何 timer 依赖。
 *
 * 覆盖矩阵（任务 D）：节流窗内零网络 / 无凭据跳过 / HTTP 失败与解析失败零写盘 /
 * 锁定条目豁免 + log / 快照收录退位（锁定为唯一判据）/ 新 id 追加写盘 /
 * refreshDiscoveryTemplateCache 成功落缓存与失败保留旧缓存。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IConfigStore } from '../ports/config.js'
import type { SetProviderInput } from '../provider-config-helper.js'
import {
  refreshDiscoveryTemplateCache,
  syncCatalogDiscovery,
  type CatalogDiscoverySyncDeps,
} from '../provider-catalog-discovery.js'

const STATE_FILE = 'provider-catalog-discovery-state.json'
const TEMPLATE_CACHE_FILE = 'provider-catalog-discovery.json'

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'pcd-test-'))
  vi.stubEnv('TAIJI_AGENT_DATA_DIR', dataDir)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

/** 轻量 fake：只实现 sync 链路消费的 IConfigStore 面（getProviderConfig）。 */
function makeConfigStore(providers: Record<string, Record<string, unknown>>): IConfigStore {
  return {
    getProviderConfig: (id: string) => providers[id],
  } as unknown as IConfigStore
}

function makeDeps(overrides: {
  configStore: IConfigStore
  setProvider?: CatalogDiscoverySyncDeps['setProvider']
  readAuthKey?: CatalogDiscoverySyncDeps['readAuthKey']
}) {
  return {
    configStore: overrides.configStore,
    setProvider: overrides.setProvider ?? vi.fn(async () => ({})),
    readAuthKey: overrides.readAuthKey ?? vi.fn(async () => 'sk-test-key'),
  }
}

function stubFetchResponse(body: unknown, ok = true, status = 200): void {
  // body 传 Error 实例 = fetch 直接 reject（网络异常形态，与 HTTP 非 2xx 分开覆盖）
  vi.stubGlobal('fetch', body instanceof Error
    ? vi.fn(async () => { throw body })
    : vi.fn(async () => ({ ok, status, json: async () => body })))
}

function writeStateFile(fields: Record<string, number>): void {
  writeFileSync(join(dataDir, STATE_FILE), JSON.stringify(fields), 'utf-8')
}

/** deepseek rich-openai 实测形状目录（含一个快照外新 id）。 */
function deepseekCatalogBody(): unknown {
  return {
    data: [
      {
        id: 'brand-new-model',
        object: 'model',
        name: 'Brand New',
        context_window: 200_000,
        max_output_tokens: 8_000,
        input_modalities: ['text'],
        effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' },
      },
    ],
  }
}

describe('syncCatalogDiscovery — 触发与节流', () => {
  it('节流窗内（state.checkedAt 预置为现在）→ 零网络零写盘直接返回', async () => {
    writeStateFile({ checkedAt: Date.now() })
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const deps = makeDeps({ configStore: makeConfigStore({ deepseek: { baseUrl: 'https://api.deepseek.com', api: 'openai-completions', models: [] } }) })

    const result = await syncCatalogDiscovery(deps)

    expect(result.updatedProviders).toEqual([])
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(deps.setProvider).not.toHaveBeenCalled()
  })

  it('无凭据（实例 apiKey 缺失且 auth.json 无 key）→ 跳过零网络', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const deps = makeDeps({
      configStore: makeConfigStore({ deepseek: { baseUrl: 'https://api.deepseek.com', api: 'openai-completions', models: [] } }),
      readAuthKey: vi.fn(async () => undefined),
    })

    const result = await syncCatalogDiscovery(deps)

    expect(result.updatedProviders).toEqual([])
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(deps.setProvider).not.toHaveBeenCalled()
  })

  it('实例未添加（configStore 无该 provider）→ 跳过零网络', async () => {
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)
    const deps = makeDeps({ configStore: makeConfigStore({}) })

    await syncCatalogDiscovery(deps)

    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

describe('syncCatalogDiscovery — 失败不动（零写盘回退）', () => {
  it('HTTP 500 → 该 provider 跳过，零 setProvider 调用、零 checkedAt 落盘', async () => {
    stubFetchResponse({}, false, 500)
    const deps = makeDeps({ configStore: makeConfigStore({ deepseek: { baseUrl: 'https://api.deepseek.com', api: 'openai-completions', models: [] } }) })

    const result = await syncCatalogDiscovery(deps)

    expect(result.updatedProviders).toEqual([])
    expect(deps.setProvider).not.toHaveBeenCalled()
    expect(existsSync(join(dataDir, STATE_FILE))).toBe(false)
  })

  it('解析失败（body 无 data/models 数组）→ 零 setProvider、零写盘（fail-visible 半份不采纳）', async () => {
    stubFetchResponse({ unexpected: 'shape' })
    const deps = makeDeps({ configStore: makeConfigStore({ deepseek: { baseUrl: 'https://api.deepseek.com', api: 'openai-completions', models: [] } }) })

    const result = await syncCatalogDiscovery(deps)

    expect(result.updatedProviders).toEqual([])
    expect(deps.setProvider).not.toHaveBeenCalled()
    expect(existsSync(join(dataDir, STATE_FILE))).toBe(false)
  })
})

describe('syncCatalogDiscovery — 合并写盘与锁定豁免', () => {
  it('新 id 追加写盘：setProvider 收到合并数组，checkedAt 落盘', async () => {
    stubFetchResponse(deepseekCatalogBody())
    const deps = makeDeps({
      configStore: makeConfigStore({
        deepseek: {
          baseUrl: 'https://api.deepseek.com',
          api: 'openai-completions',
          models: [{ id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', contextWindow: 1_000_000 }],
        },
      }),
    })

    const result = await syncCatalogDiscovery(deps)

    expect(result.updatedProviders).toEqual(['deepseek'])
    expect(deps.setProvider).toHaveBeenCalledTimes(1)
    const [providerId, data] = (deps.setProvider as ReturnType<typeof vi.fn>).mock.calls[0] as [string, SetProviderInput]
    expect(providerId).toBe('deepseek')
    const models = data.models as Array<Record<string, unknown>>
    // 快照内未锁条目退位（deepseek-flash ∈ 快照，直拉条目定位 = 临时桥），新 id 追加
    expect(models.map(m => m.id)).toEqual(['brand-new-model'])
    expect(models[0]).toMatchObject({ id: 'brand-new-model', contextWindow: 200_000 })
    // 节流状态只在成功拉取后落盘
    const state = JSON.parse(readFileSync(join(dataDir, STATE_FILE), 'utf-8')) as { checkedAt: number }
    expect(typeof state.checkedAt).toBe('number')
  })

  it('快照收录退位：快照已有 id 的未锁条目被删，锁定条目保留（锁定为唯一判据）', async () => {
    stubFetchResponse({ data: [{ id: 'some-upstream-only', object: 'model' }] })
    const deps = makeDeps({
      configStore: makeConfigStore({
        deepseek: {
          baseUrl: 'https://api.deepseek.com',
          api: 'openai-completions',
          models: [
            { id: 'deepseek-flash', contextWindow: 1_000_000 }, // 快照内、未锁 → 退位删除
            { id: 'deepseek-v4-pro', contextWindow: 1_000_000, userLocked: true }, // 快照内、锁定 → 保留
          ],
        },
      }),
    })

    const result = await syncCatalogDiscovery(deps)

    expect(result.updatedProviders).toEqual(['deepseek'])
    const models = (deps.setProvider as ReturnType<typeof vi.fn>).mock.calls[0][1].models as Array<Record<string, unknown>>
    expect(models.map(m => m.id)).toEqual(['deepseek-v4-pro', 'some-upstream-only'])
    expect(models[0]).toMatchObject({ userLocked: true })
  })

  it('退位 id 不被官网同 id 追加回来（退位不被同轮自我抵消，D10）', async () => {
    // 官网目录含快照内 id（deepseek-flash）+ 快照外新 id：未锁 deepseek-flash 退位后，
    // 不得把官网直拉保守条目重新写回（否则 override 遮蔽 builtin 精修）；快照外新 id
    // 照常追加（带 context_window 富字段，不依赖退位后的 retained 继承）
    stubFetchResponse({
      data: [
        { id: 'deepseek-flash', object: 'model', name: 'Upstream', context_window: 2_000_000 },
        { id: 'brand-new-model', object: 'model', context_window: 200_000 },
      ],
    })
    const deps = makeDeps({
      configStore: makeConfigStore({
        deepseek: {
          baseUrl: 'https://api.deepseek.com',
          api: 'openai-completions',
          models: [{ id: 'deepseek-flash', contextWindow: 1_000_000 }],
        },
      }),
    })

    const result = await syncCatalogDiscovery(deps)

    expect(result.updatedProviders).toEqual(['deepseek'])
    const models = (deps.setProvider as ReturnType<typeof vi.fn>).mock.calls[0][1].models as Array<Record<string, unknown>>
    // 退位 id 不回来；带富字段的新 id 照常追加
    expect(models.map(m => m.id)).toEqual(['brand-new-model'])
  })

  it('锁定条目不被官网覆盖且 log 留痕（官网目录含同 id 新值）', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    // 官网目录声明 deepseek-flash 新 context_window + 一个新 id；deepseek-flash ∈ 快照且锁定
    stubFetchResponse({
      data: [
        { id: 'deepseek-flash', object: 'model', name: 'Upstream Rename', context_window: 2_000_000 },
        { id: 'brand-new-model', object: 'model', context_window: 200_000 },
      ],
    })
    const deps = makeDeps({
      configStore: makeConfigStore({
        deepseek: {
          baseUrl: 'https://api.deepseek.com',
          api: 'openai-completions',
          models: [{ id: 'deepseek-flash', name: 'Mine', contextWindow: 1_000_000, userLocked: true }],
        },
      }),
    })

    const result = await syncCatalogDiscovery(deps)

    expect(result.updatedProviders).toEqual(['deepseek'])
    const models = (deps.setProvider as ReturnType<typeof vi.fn>).mock.calls[0][1].models as Array<Record<string, unknown>>
    const locked = models.find(m => m.id === 'deepseek-flash')
    expect(locked).toMatchObject({ name: 'Mine', contextWindow: 1_000_000, userLocked: true })
    expect(models.some(m => m.id === 'brand-new-model')).toBe(true)
    expect(logSpy.mock.calls.some(args => String(args[0]).includes('locked-skipped'))).toBe(true)
    logSpy.mockRestore()
  })

  it('无变化（目录与现值一致 + 无新 id）→ 零写盘不调 setProvider', async () => {
    // 现值与合成条目逐键一致（含 reasoning / 档位默认表）→ no-op 判定拦住重写盘
    stubFetchResponse({ data: [{ id: 'brand-new-model', object: 'model', context_window: 200_000 }] })
    const deps = makeDeps({
      configStore: makeConfigStore({
        deepseek: {
          baseUrl: 'https://api.deepseek.com',
          api: 'openai-completions',
          models: [{
            id: 'brand-new-model',
            name: 'Brand New',
            contextWindow: 200_000,
            maxTokens: 8000,
            reasoning: true,
            thinkingLevelMap: { low: 'low', high: 'high', max: 'max' },
          }],
        },
      }),
    })

    const result = await syncCatalogDiscovery(deps)

    expect(result.updatedProviders).toEqual([])
    expect(deps.setProvider).not.toHaveBeenCalled()
  })
})

describe('refreshDiscoveryTemplateCache — opendesign 免 key 模板发现', () => {
  const pricesBody = {
    data: [
      { model: 'deepseek-v4.1-flash-1214', pricing: { input: 0.3 } },
      { model: 'kimi-k3.2', pricing: null },
    ],
  }

  function readTemplateCache(): { version: number; providers: Record<string, { models: Array<{ id: string }> }> } {
    return JSON.parse(readFileSync(join(dataDir, TEMPLATE_CACHE_FILE), 'utf-8'))
  }

  it('拉取成功 → 返回缓存 + 落盘 + templateCheckedAt 落盘', async () => {
    stubFetchResponse(pricesBody)

    const cache = await refreshDiscoveryTemplateCache()

    expect(cache?.providers['opendesign']?.models.map(m => m.id)).toEqual(['deepseek-v4.1-flash-1214', 'kimi-k3.2'])
    expect(readTemplateCache().providers['opendesign'].models).toHaveLength(2)
    const state = JSON.parse(readFileSync(join(dataDir, STATE_FILE), 'utf-8')) as { templateCheckedAt: number }
    expect(typeof state.templateCheckedAt).toBe('number')
  })

  it('节流窗内（state.templateCheckedAt 预置）→ 零网络返回现有缓存', async () => {
    writeStateFile({ templateCheckedAt: Date.now() })
    const fetchSpy = vi.fn()
    vi.stubGlobal('fetch', fetchSpy)

    const cache = await refreshDiscoveryTemplateCache()

    expect(cache).toBeUndefined() // 无缓存文件 → undefined（不改不拉）
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('拉取失败 → 返回 undefined，旧缓存文件原样保留（失败不动）', async () => {
    mkdirSync(dataDir, { recursive: true })
    const oldCache = {
      version: 1,
      checkedAt: 1_000,
      providers: { opendesign: { discoveredAt: 1_000, models: [{ id: 'old-model' }] } },
    }
    writeFileSync(join(dataDir, TEMPLATE_CACHE_FILE), JSON.stringify(oldCache), 'utf-8')
    stubFetchResponse(new Error('offline'), true, 200)

    const cache = await refreshDiscoveryTemplateCache()

    expect(cache).toBeUndefined()
    expect(readTemplateCache()).toEqual(oldCache)
    // 失败不落 templateCheckedAt（下次进页立即重试）
    if (existsSync(join(dataDir, STATE_FILE))) {
      const state = JSON.parse(readFileSync(join(dataDir, STATE_FILE), 'utf-8')) as { templateCheckedAt?: number }
      expect(state.templateCheckedAt).toBeUndefined()
    }
  })
})
