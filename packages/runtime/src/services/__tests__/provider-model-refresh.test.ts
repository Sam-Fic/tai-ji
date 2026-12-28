/**
 * provider-model-refresh 单测（默认 mock 档：全内存 DI，零真实文件系统/网络/定时器）。
 * 覆盖：非实例 models.json 写链、实例自有 discoveredModels 写链、绕过 1h 节流、快照 id 过滤、
 * userLocked 豁免、anthropic 端点与 x-api-key 鉴权推导、checkedAt 仅成功落盘、失败零写盘保旧时间。
 */
import { describe, expect, it, vi } from 'vitest'
import type { DiscoveredModelDefinition, ProviderId, ProviderInstance } from '@taiji/shared'
import {
  refreshSingleProviderModels,
  planInstanceDiscoveredModels,
  describeModelFetchError,
} from '../provider-model-refresh.js'
import { readDiscoveryCheckedAtMap } from '../provider-model-refresh.js'
import type { DiscoveryFileIo } from '../provider-catalog-discovery.js'
import { mergeDiscoveredIntoInstanceModels } from '../provider-catalog.js'

function makeMemoryIo(seed?: Record<string, unknown>) {
  const files = new Map<string, unknown>(Object.entries(seed ?? {}))
  const io: DiscoveryFileIo = {
    readJson: (p) => (files.has(p) ? { kind: 'ok', value: files.get(p) } : { kind: 'missing' }),
    writeJsonAtomic: async (p, content) => { files.set(p, JSON.parse(content)) },
    ensureDir: () => undefined,
  }
  return io
}

const DATA_DIR = '/virtual/provider-model-refresh-test'
const STATE_PATH = `${DATA_DIR}/provider-catalog-discovery-state.json`

type RefreshDeps = Parameters<typeof refreshSingleProviderModels>[0]

function baseDeps(overrides: Partial<RefreshDeps> = {}): RefreshDeps {
  return {
    getInstance: () => undefined,
    writeInstanceDiscoveredModels: vi.fn(async () => true),
    getModelsJsonConfig: () => ({ models: [] }),
    writeModelsJsonModels: vi.fn(async () => undefined),
    resolveCredential: async () => ({ key: 'sk-test-key', source: 'auth.json', kind: 'api_key' }),
    resolveBaseUrl: () => 'https://api.deepseek.com',
    fetchCatalog: vi.fn(async () => ({ data: [{ id: 'deepseek-v4-pro' }, { id: 'deepseek-next-x', name: 'DeepSeek Next X' }] })),
    now: () => 1_700_000_000_000,
    fs: makeMemoryIo(),
    dataDir: DATA_DIR,
    ...overrides,
  }
}

describe('refreshSingleProviderModels（单 provider 手动强制刷新）', () => {
  it('非实例 catalog 行：追加非快照新模型到 models.json 写链、快照 id 不重复落 override，并写 checkedAt', async () => {
    const deps = baseDeps()
    const r = await refreshSingleProviderModels(deps, 'deepseek')

    expect(r.success).toBe(true)
    expect(r.addedIds).toEqual(['deepseek-next-x'])
    expect(r.lastRefreshAt).toBe(1_700_000_000_000)
    expect(deps.fetchCatalog).toHaveBeenCalledWith(
      'https://api.deepseek.com/models',
      { authorization: 'Bearer sk-test-key' },
    )
    expect(deps.writeModelsJsonModels).toHaveBeenCalledTimes(1)
    const writtenModels = vi.mocked(deps.writeModelsJsonModels).mock.calls[0][1]
    expect(writtenModels.map(m => m.id)).toEqual(['deepseek-next-x'])
    expect(writtenModels[0]).toMatchObject({ id: 'deepseek-next-x', discoveredFromCatalog: true })
    expect(deps.writeInstanceDiscoveredModels).not.toHaveBeenCalled()
    expect(readDiscoveryCheckedAtMap({ fs: deps.fs, dataDir: DATA_DIR }).deepseek).toBe(1_700_000_000_000)
  })

  it('绕过 1h checkedAt 节流窗：上次成功拉取仅 1 分钟前仍立即拉取并推进 checkedAt', async () => {
    const io = makeMemoryIo({ [STATE_PATH]: { version: 1, providers: { deepseek: { checkedAt: 1_700_000_000_000 - 60_000 } } } })
    const deps = baseDeps({ fs: io, now: () => 1_700_000_000_000 })
    const r = await refreshSingleProviderModels(deps, 'deepseek')
    expect(r.success).toBe(true)
    expect(deps.fetchCatalog).toHaveBeenCalledTimes(1)
    expect(r.lastRefreshAt).toBe(1_700_000_000_000)
  })

  it('实例行（后缀实例 deepseek-2）：用 instanceOf base 推导端点/profile，写实例自有 discoveredModels 而非 models.json，条目自带完整定义', async () => {
    const instance: ProviderInstance = { id: 'deepseek-2', instanceOf: 'deepseek' as ProviderId, apiKey: '$DS_KEY', enabled: true }
    const deps = baseDeps({
      getInstance: id => (id === 'deepseek-2' ? instance : undefined),
      getModelsJsonConfig: () => undefined,
      resolveCredential: async id => (id === 'deepseek-2' ? { key: 'inst-key', source: 'instances', kind: 'api_key' } : undefined),
      fetchCatalog: vi.fn(async () => ({ data: [{ id: 'deepseek-v4-pro' }, { id: 'ds-fresh-id-only' }] })),
    })
    const r = await refreshSingleProviderModels(deps, 'deepseek-2')

    expect(r.success).toBe(true)
    expect(r.addedIds).toEqual(['ds-fresh-id-only'])
    expect(deps.fetchCatalog).toHaveBeenCalledWith('https://api.deepseek.com/models', { authorization: 'Bearer inst-key' })
    expect(deps.writeInstanceDiscoveredModels).toHaveBeenCalledTimes(1)
    const [targetId, models] = vi.mocked(deps.writeInstanceDiscoveredModels).mock.calls[0]
    expect(targetId).toBe('deepseek-2')
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({
      id: 'ds-fresh-id-only',
      api: 'openai-completions',
      baseUrl: 'https://api.deepseek.com',
      contextWindow: 1_000_000,
      input: ['text', 'image'],
    })
    // 新实例增量无 base 模型重复 id，models.json 写链完全未被触碰
    expect(deps.writeModelsJsonModels).not.toHaveBeenCalled()
  })

  it('opendesign 实例行：手动刷新对齐 opendesign-models profile，metadata.context_limit 等富字段可解析（不缺省落 rich-openai）', async () => {
    const instance: ProviderInstance = { id: 'opendesign-2', instanceOf: 'opendesign' as ProviderId, apiKey: '$OD_KEY', enabled: true }
    const deps = baseDeps({
      getInstance: id => (id === 'opendesign-2' ? instance : undefined),
      getModelsJsonConfig: () => undefined,
      resolveCredential: async id => (id === 'opendesign-2' ? { key: 'od-key', source: 'instances', kind: 'api_key' } : undefined),
      resolveBaseUrl: () => 'https://amr-link.open-design.ai/v1',
      fetchCatalog: vi.fn(async () => ({
        data: [{ id: 'glm-5.4', metadata: { context_limit: 1_048_576 }, architecture: { input_modalities: ['text', 'image'] } }],
      })),
    })
    const r = await refreshSingleProviderModels(deps, 'opendesign-2')

    expect(r.success).toBe(true)
    expect(deps.fetchCatalog).toHaveBeenCalledWith('https://amr-link.open-design.ai/v1/models', { authorization: 'Bearer od-key' })
    const models = vi.mocked(deps.writeInstanceDiscoveredModels).mock.calls[0][1]
    expect(models[0]).toMatchObject({
      id: 'glm-5.4',
      name: 'glm-5.4',
      contextWindow: 1_048_576,
      input: ['text', 'image'],
    })
  })

  it('anthropic 系 custom 行：anthropic-messages 推导 /v1/models 且用 x-api-key 头；未登记 base 走 rich-openai 解析富字段', async () => {
    const deps = baseDeps({
      getModelsJsonConfig: () => ({ api: 'anthropic-messages', models: [] }),
      resolveBaseUrl: () => 'https://my-anthropic-gateway.example',
      fetchCatalog: vi.fn(async () => ({ data: [{ id: 'custom-claude-x', context_window: 300_000 }] })),
    })
    const r = await refreshSingleProviderModels(deps, 'my-custom')
    expect(r.success).toBe(true)
    expect(deps.fetchCatalog).toHaveBeenCalledWith(
      'https://my-anthropic-gateway.example/v1/models',
      { 'x-api-key': 'sk-test-key' },
    )
    const written = vi.mocked(deps.writeModelsJsonModels).mock.calls[0][1]
    expect(written[0]).toMatchObject({ id: 'custom-claude-x', contextWindow: 300_000 })
  })

  it('HTTP 401 拉取失败：零模型写盘、不更新 checkedAt（旧 checkedAt 保留原值）', async () => {
    const oldTs = 1_699_999_000_000
    const io = makeMemoryIo({ [STATE_PATH]: { version: 1, providers: { deepseek: { checkedAt: oldTs } } } })
    const deps = baseDeps({ fs: io, fetchCatalog: vi.fn(async () => { throw new Error('HTTP 401') }) })
    const r = await refreshSingleProviderModels(deps, 'deepseek')
    expect(r.success).toBe(false)
    expect(r.error).toContain('401')
    expect(r.lastRefreshAt).toBeUndefined()
    expect(deps.writeModelsJsonModels).not.toHaveBeenCalled()
    expect(deps.writeInstanceDiscoveredModels).not.toHaveBeenCalled()
    expect(readDiscoveryCheckedAtMap({ fs: io, dataDir: DATA_DIR }).deepseek).toBe(oldTs)
  })

  it('OAuth 凭据跳过：不发网络请求、不写盘、不更新 checkedAt，错误原因指明凭据类型', async () => {
    const deps = baseDeps({ resolveCredential: async () => ({ key: 'tok', source: 'auth.json', kind: 'oauth' }) })
    const r = await refreshSingleProviderModels(deps, 'kimi-coding')
    expect(r.success).toBe(false)
    expect(r.error).toContain('oauth')
    expect(deps.fetchCatalog).not.toHaveBeenCalled()
    expect(deps.writeModelsJsonModels).not.toHaveBeenCalled()
  })

  it('空模型响应（parseCatalog 零有效条目抛错）与端点不可推导：失败且不写盘', async () => {
    const emptyDeps = baseDeps({ fetchCatalog: vi.fn(async () => ({ data: [] })) })
    const r1 = await refreshSingleProviderModels(emptyDeps, 'deepseek')
    expect(r1.success).toBe(false)
    expect(r1.error).toContain('0 个')
    expect(emptyDeps.writeModelsJsonModels).not.toHaveBeenCalled()

    const noEpDeps = baseDeps({
      getModelsJsonConfig: () => ({ api: 'custom-embeddings-only', models: [] }),
      resolveBaseUrl: () => 'https://embeddings-only.example',
    })
    const r2 = await refreshSingleProviderModels(noEpDeps, 'emb-only')
    expect(r2.success).toBe(false)
    expect(r2.error).toContain('推导')
    expect(noEpDeps.fetchCatalog).not.toHaveBeenCalled()
  })
})

describe('planInstanceDiscoveredModels / mergeDiscoveredIntoInstanceModels（纯合并规则）', () => {
  it('userLocked 实例增量不被 rich 字段覆盖；已有 id 不重复计 addedCount', () => {
    const before = [{
      id: 'ds-fresh-id-only', name: 'User Named', api: 'openai-completions', baseUrl: 'https://api.deepseek.com',
      contextWindow: 64_000, reasoning: false, input: ['text' as const], userLocked: true,
    }]
    const plan = planInstanceDiscoveredModels('deepseek', 'rich-openai', before, [{ id: 'ds-fresh-id-only', name: 'Vendor Renamed' }], { api: 'openai-completions', baseUrl: 'https://api.deepseek.com' })
    expect(plan.addedIds).toEqual([])
    expect(plan.next).toHaveLength(1)
    expect(plan.next[0].name).toBe('User Named')
    expect(plan.next[0].contextWindow).toBe(64_000)
  })

  it('name 兜底只落自身 id，不继承 references[0] 的 name（claude-haiku-5.5 污染事故回归）', () => {
    const before: DiscoveredModelDefinition[] = [
      {
        id: 'claude-haiku-5.5', name: 'claude-haiku-5.5', api: 'openai-completions', baseUrl: 'https://amr-link.open-design.ai/v1',
        contextWindow: 262_000, input: ['text'], reasoning: true, discoveredFromCatalog: true,
      },
    ]
    const { next, addedIds } = planInstanceDiscoveredModels(
      'opendesign',
      'opendesign-models',
      before,
      [{ id: 'deepseek-v4-pro' }],
      { api: 'openai-completions', baseUrl: 'https://amr-link.open-design.ai/v1' },
    )

    expect(addedIds).toEqual(['deepseek-v4-pro'])
    const added = next.find(m => m.id === 'deepseek-v4-pro')
    expect(added?.name).toBe('deepseek-v4-pro')
  })

  it('已有 discovered 条目的继承污染 name 在 rich 刷新时归真为 id', () => {
    const before: DiscoveredModelDefinition[] = [
      {
        id: 'glm-5.4', name: 'claude-haiku-5.5', api: 'openai-completions', baseUrl: 'https://amr-link.open-design.ai/v1',
        contextWindow: 262_000, input: ['text'], reasoning: true, discoveredFromCatalog: true,
      },
    ]
    const { next } = planInstanceDiscoveredModels(
      'opendesign',
      'opendesign-models',
      before,
      [{ id: 'glm-5.4' }],
      { api: 'openai-completions', baseUrl: 'https://amr-link.open-design.ai/v1' },
    )

    expect(next[0]?.name).toBe('glm-5.4')
  })

  it('runtime 展示合并：base 同 id 优先、新 id 追加，且 catalogFetched 标记不影响执行身份', () => {
    const base = [{ id: 'same-id', name: 'Base Name', reasoning: true, input: ['text'], contextWindow: 100_000 }] as Parameters<typeof mergeDiscoveredIntoInstanceModels>[0]
    const merged = mergeDiscoveredIntoInstanceModels(base, [
      { id: 'same-id', name: 'Vendor Name', api: 'openai-completions', baseUrl: 'https://b', contextWindow: 200_000, reasoning: true, input: ['text'] },
      { id: 'extra-id', name: 'Extra', api: 'openai-completions', baseUrl: 'https://b', contextWindow: 300_000, reasoning: true, input: ['text'] },
    ])
    expect(merged.map(m => m.id)).toEqual(['same-id', 'extra-id'])
    expect(merged[0].name).toBe('Base Name')
    expect(merged[1].contextWindow).toBe(300_000)
  })

  it('describeModelFetchError 超时错误映射为可读网络超时提示', () => {
    const err = new Error('timed out')
    err.name = 'TimeoutError'
    expect(describeModelFetchError(err)).toContain('超时')
  })
})
